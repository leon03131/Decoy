import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { api, Game, RunInfo } from "./api";
import { detectLang, loadLanguage, resolveLang, translate, Vars } from "./i18n-core";

export type View = "library" | "favorites" | "running" | "settings" | "lab";

interface Settings {
  minutes: number;
  autoStop: boolean;
  notify: boolean;
  closeToTray: boolean;
  showNoExe: boolean;
  /** start the countdown when Discord has noticed the decoy (read from Discord's local log) */
  smartTimer: boolean;
  /** look for new versions on GitHub and download them in the background */
  autoUpdate: boolean;
  /** Lab: allow more decoys than the safe maximum (Discord itself can break far above it) */
  labUnlocked: boolean;
  /** Lab: sort key of the last game launched in alphabetical order ("" = start from the beginning) */
  labLast: string;
  /** Lab: games that failed to start, to retry first on the next run */
  labRetry: string[];
  /** Lab: automatically run wave after wave until the end of the list */
  labAutoWave: boolean;
  /** Lab: duration (minutes, >= 1) of each wave in auto-wave mode */
  labWaveMinutes: number;
}

/** Live state of a running Lab batch or auto-wave session (session-only; survives tab switches). */
export type LabRunState =
  | { phase: "starting"; wave: number; autoWave: boolean }
  | { phase: "launching"; wave: number; autoWave: boolean; done: number; total: number }
  | { phase: "holding"; wave: number; autoWave: boolean; untilMs: number; durationMs: number; total: number }
  | { phase: "cooldown"; wave: number; autoWave: boolean; secondsLeft: number };

/** Set when the Discord guard stopped every decoy because Discord's memory use was ballooning. */
interface GuardEvent {
  memoryMb: number;
  growthMb: number;
  at: number;
}

type UpdateStatus = "idle" | "checking" | "uptodate" | "available" | "downloading" | "ready" | "installing" | "error";

interface UpdateState {
  status: UpdateStatus;
  version?: string;
  /** 0..1 while downloading (undefined when the size is unknown) */
  progress?: number;
  error?: string;
}

interface Toast {
  id: number;
  kind: "ok" | "info" | "error";
  text: string;
}

/** Game with a precomputed lowercase haystack for fast search. */
export interface IndexedGame extends Game {
  hay: string;
  nameLc: string;
}

interface State {
  // persisted
  favorites: string[];
  recent: string[];
  lastExe: Record<string, string>;
  settings: Settings;
  viewMode: "grid" | "list";
  lang: string;
  /** The language that should be persisted; may differ from `lang` for one session after a broken chunk. */
  preferredLang: string;
  secret: boolean;
  /** an update the user postponed with "Later": its banner stays hidden until a manual check or a completed download */
  dismissedUpdate: string | null;
  // session
  update: UpdateState;
  guard: GuardEvent | null;
  labRun: LabRunState | null;
  /** bumped when a language file finishes loading, so translated text re-renders */
  langRev: number;
  games: IndexedGame[];
  fetchedMs: number;
  loading: boolean;
  refreshing: boolean;
  view: View;
  query: string;
  selectedId: string | null;
  running: RunInfo[];
  discordUp: boolean | null;
  toasts: Toast[];

  setView: (v: View) => void;
  setViewMode: (m: "grid" | "list") => void;
  setLang: (code: string) => void;
  setSecret: (v: boolean) => void;
  tr: (key: string, vars?: Vars) => string;
  setQuery: (q: string) => void;
  select: (id: string | null) => void;
  toggleFav: (id: string) => void;
  setSettings: (p: Partial<Settings>) => void;
  setLastExe: (gameId: string, exe: string) => void;
  pushRecent: (id: string) => void;
  toast: (kind: Toast["kind"], text: string) => void;
  dismissToast: (id: number) => void;
  loadGames: () => Promise<void>;
  refreshGames: () => Promise<void>;
  syncRunning: () => Promise<void>;
  setDiscordUp: (v: boolean) => void;
  checkUpdate: (manual?: boolean) => Promise<void>;
  downloadUpdate: () => Promise<void>;
  installUpdate: () => Promise<void>;
  dismissUpdate: () => void;
  tripGuard: (e: Omit<GuardEvent, "at">) => void;
  setLabRun: (labRun: LabRunState | null) => void;
}

const index = (games: Game[]): IndexedGame[] =>
  games
    .map((g) => ({
      ...g,
      nameLc: g.name.toLowerCase(),
      hay: (g.name + " " + g.exes.map((e) => e.name).join(" ")).toLowerCase(),
    }))
    // games with usable executables first, then alphabetical (already sorted by the backend)
    .sort((a, b) => Number(b.exes.length > 0) - Number(a.exes.length > 0));

const DEFAULT_SETTINGS: Settings = {
  // 16, not 15: quests ask for 15 minutes of play, and Discord needs up to a minute to notice a new game
  minutes: 16,
  autoStop: true,
  notify: true,
  closeToTray: true,
  showNoExe: false,
  smartTimer: true,
  autoUpdate: true,
  labUnlocked: false,
  labLast: "",
  labRetry: [],
  labAutoWave: false,
  labWaveMinutes: 10,
};

/** 0 means infinite (no timer). */
export const MIN_MINUTES = 0;
/** Overflow-safe ceiling (~1.9 years), matching the Rust backend. */
export const MAX_MINUTES = 1_000_000;
// Bound persisted settings while still keeping retries from several large unlocked Lab batches.
const LAB_RETRY_LIMIT = 5000;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// Match the backend's accepted duration range and store only whole minutes (0 = infinite).
const normalizeMinutes = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, Math.round(value)))
    : DEFAULT_SETTINGS.minutes;

// Auto-wave duration must be at least 1 minute so each wave finishes and advances.
const normalizeWaveMinutes = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.min(MAX_MINUTES, Math.max(1, Math.round(value)))
    : DEFAULT_SETTINGS.labWaveMinutes;

// Deduplicate retry ids and bound the persisted array so settings cannot grow without limit.
const normalizeLabRetry = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= LAB_RETRY_LIMIT) break;
  }
  return out;
};

/** Fills missing settings from the defaults and normalizes bounded fields; other existing values are preserved. */
const mergeSettings = (saved: unknown): Settings => {
  const s = isRecord(saved) ? saved : {};
  const bool = (key: keyof Settings, fallback: boolean) => (typeof s[key] === "boolean" ? (s[key] as boolean) : fallback);
  return {
    minutes: normalizeMinutes(s.minutes),
    autoStop: bool("autoStop", DEFAULT_SETTINGS.autoStop),
    notify: bool("notify", DEFAULT_SETTINGS.notify),
    closeToTray: bool("closeToTray", DEFAULT_SETTINGS.closeToTray),
    showNoExe: bool("showNoExe", DEFAULT_SETTINGS.showNoExe),
    smartTimer: bool("smartTimer", DEFAULT_SETTINGS.smartTimer),
    autoUpdate: bool("autoUpdate", DEFAULT_SETTINGS.autoUpdate),
    labUnlocked: bool("labUnlocked", DEFAULT_SETTINGS.labUnlocked),
    labLast: typeof s.labLast === "string" ? s.labLast : DEFAULT_SETTINGS.labLast,
    labRetry: normalizeLabRetry(s.labRetry),
    labAutoWave: bool("labAutoWave", DEFAULT_SETTINGS.labAutoWave),
    labWaveMinutes: normalizeWaveMinutes(s.labWaveMinutes),
  };
};

let toastId = 1;
const GUARD_DUPLICATE_MS = 5000;

// ---- syncRunning: coalesced snapshots with a bounded trailing refresh
// A storm of run-* events must not start one list_running per event, and an awaiting caller must not wait for the
// storm to end. Every call waits for a snapshot requested after it, or for its own deadline (stale semantics);
// a trailing fetch keeps the final state fresh.
const RUNNING_FETCH_TIMEOUT_MS = 12_000;
const RUNNING_MIN_INTERVAL_MS = 300;
const RUNNING_WAITER_TIMEOUT_MS = 15_000;

interface RunningWaiter {
  target: number;
  deadlineAt: number;
  resolve: () => void;
}

let runningSyncActive = false;
let runningSyncQueued = false;
let runningRequestSeq = 0;
let runningLastFetchAt = 0;
let runningSyncWaiters: RunningWaiter[] = [];
let runningDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
let runningDeadlineAt = 0;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function armRunningDeadline() {
  let earliest = Number.POSITIVE_INFINITY;
  for (const waiter of runningSyncWaiters) {
    if (waiter.deadlineAt < earliest) earliest = waiter.deadlineAt;
  }
  if (earliest === Number.POSITIVE_INFINITY) {
    if (runningDeadlineTimer !== null) clearTimeout(runningDeadlineTimer);
    runningDeadlineTimer = null;
    runningDeadlineAt = 0;
    return;
  }
  if (runningDeadlineTimer !== null && runningDeadlineAt <= earliest) return;
  if (runningDeadlineTimer !== null) clearTimeout(runningDeadlineTimer);
  runningDeadlineAt = earliest;
  runningDeadlineTimer = setTimeout(expireRunningWaiters, Math.max(0, earliest - Date.now()));
}

function armNewRunningDeadline(deadlineAt: number) {
  if (runningDeadlineTimer === null) {
    armRunningDeadline();
    return;
  }
  if (deadlineAt >= runningDeadlineAt) return;
  clearTimeout(runningDeadlineTimer);
  runningDeadlineAt = deadlineAt;
  runningDeadlineTimer = setTimeout(expireRunningWaiters, Math.max(0, deadlineAt - Date.now()));
}

function expireRunningWaiters() {
  if (runningDeadlineTimer !== null) clearTimeout(runningDeadlineTimer);
  runningDeadlineTimer = null;
  runningDeadlineAt = 0;
  const now = Date.now();
  const waiting: RunningWaiter[] = [];
  for (const waiter of runningSyncWaiters) {
    // No snapshot arrived in time: resolve with whatever state is current (stale semantics), not as a fresh fetch.
    if (waiter.deadlineAt <= now) waiter.resolve();
    else waiting.push(waiter);
  }
  runningSyncWaiters = waiting;
  if (!runningSyncWaiters.length) runningSyncQueued = false;
  armRunningDeadline();
}

const fetchRunning = async (): Promise<RunInfo[] | null> => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), RUNNING_FETCH_TIMEOUT_MS);
  });
  try {
    return await Promise.race([api.listRunning(), timeout]);
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
};

const resolveRunningWaiters = (through: number) => {
  if (runningSyncWaiters.length) {
    const waiting: RunningWaiter[] = [];
    for (const waiter of runningSyncWaiters) {
      if (waiter.target <= through) waiter.resolve();
      else waiting.push(waiter);
    }
    runningSyncWaiters = waiting;
  }
  if (!runningSyncWaiters.length) runningSyncQueued = false;
  armRunningDeadline();
};

const runRunningSync = async (apply: (runs: RunInfo[]) => void) => {
  try {
    for (;;) {
      // Resolve expired waiters even if a browser delayed the shared deadline timer.
      expireRunningWaiters();
      if (!runningSyncQueued && !runningSyncWaiters.length) break;
      // Keep full list_running calls spaced out even when a burst produces a trailing request.
      const sinceLast = Math.max(0, Date.now() - runningLastFetchAt);
      if (runningLastFetchAt && sinceLast < RUNNING_MIN_INTERVAL_MS) await delay(RUNNING_MIN_INTERVAL_MS - sinceLast);
      expireRunningWaiters();
      if (!runningSyncQueued && !runningSyncWaiters.length) break;
      // Events that arrived during the wait are satisfied by this fetch, so start it with a clean queue.
      runningSyncQueued = false;
      const seq = ++runningRequestSeq;
      runningLastFetchAt = Date.now();
      const list = await fetchRunning();
      let applied = false;
      // Apply the nearest complete snapshot even if more events arrived meanwhile; the trailing fetch refines it.
      if (Array.isArray(list)) {
        try {
          apply(list);
          applied = true;
        } catch {
          /* a subscriber must not break the polling loop */
        }
      }
      if (applied) resolveRunningWaiters(seq);
      // On timeout/error no waiter is treated as satisfied. Keep queued demand so the next fetch retries
      // immediately (the min-interval wait above applies) until the waiters' own deadlines expire.
      if (!runningSyncQueued && !runningSyncWaiters.length) break;
      runningSyncQueued = true;
    }
  } catch {
    /* an unexpected fetch failure must not leave the scheduler active */
  } finally {
    runningSyncActive = false;
    if (runningSyncWaiters.length) {
      // Do not wait for the next App poll: continue now; the min interval is applied at the top of the loop.
      runningSyncQueued = true;
      runningSyncActive = true;
      void runRunningSync(apply);
    } else {
      runningSyncQueued = false;
      armRunningDeadline();
    }
  }
};

const requestRunningSync = (apply: (runs: RunInfo[]) => void): Promise<void> => {
  runningSyncQueued = true;
  // The next fetch starts after this call, so an await gets a snapshot that includes the action that requested it.
  const target = runningRequestSeq + 1;
  const deadlineAt = Date.now() + RUNNING_WAITER_TIMEOUT_MS;
  const done = new Promise<void>((resolve) => runningSyncWaiters.push({ target, deadlineAt, resolve }));
  armNewRunningDeadline(deadlineAt);
  if (!runningSyncActive) {
    runningSyncActive = true;
    void runRunningSync(apply);
  }
  return done;
};

// ---- global stop barrier: App-level stop-operation tracking, independent of any mounted view.
// Backend contract: `run-stopping` carries a unique stop-operation id and is repeated as a heartbeat while
// kill_all runs; `run-stop-settled` carries the same id and is the only terminal event, sent even when some
// processes could not be stopped. `run-stopped` is not the operation terminal: it names only runs that are really
// dead (keyed per run, or "*" only when no run survived), so it can arrive zero or many times per stop. The Lab
// releases its stop barrier on `run-stop-settled`, not on `run-stopped`. Each id has its own deadline, so
// overlapping operations are independent and a lost terminal cannot release a newer operation.
/** Inactivity deadline per operation: every heartbeat refreshes it, so a long kill_all stays active. */
const STOP_SAFETY_MS = 15_000;
/** Bounded memory of settled/expired ids, so late events for them can never open or close a barrier. */
const STOP_ID_MEMORY = 256;

interface ActiveStop {
  timer: ReturnType<typeof setTimeout> | null;
  /** Bumped by every heartbeat; an old timer must not expire a freshly refreshed operation. */
  heartbeatSeq: number;
}

const activeStops = new Map<string, ActiveStop>();
const stopHistory = new Map<string, "settled" | "expired">();
let stopEpoch = 0;
let stopWaiters: Array<() => void> = [];

const releaseStopWaiters = () => {
  const waiters = stopWaiters;
  stopWaiters = [];
  for (const resolve of waiters) resolve();
};

const resolveStopWaitersIfIdle = () => {
  if (!activeStops.size) releaseStopWaiters();
};

const rememberStopId = (id: string, state: "settled" | "expired") => {
  stopHistory.delete(id);
  stopHistory.set(id, state);
  while (stopHistory.size > STOP_ID_MEMORY) {
    const oldest = stopHistory.keys().next().value;
    if (oldest === undefined) break;
    stopHistory.delete(oldest);
  }
};

const clearActiveStop = (id: string): boolean => {
  const active = activeStops.get(id);
  if (!active) return false;
  if (active.timer !== null) clearTimeout(active.timer);
  activeStops.delete(id);
  return true;
};

const armStopExpiry = (id: string) => {
  const active = activeStops.get(id);
  if (!active) return;
  if (active.timer !== null) clearTimeout(active.timer);
  active.heartbeatSeq += 1;
  const seq = active.heartbeatSeq;
  active.timer = setTimeout(() => {
    const live = activeStops.get(id);
    // A heartbeat re-armed this id: this timer belongs to an older deadline.
    if (!live || live.heartbeatSeq !== seq) return;
    activeStops.delete(id);
    rememberStopId(id, "expired");
    resolveStopWaitersIfIdle();
    // Only this operation was dropped; still refresh in case its terminal was lost.
    void useStore.getState().syncRunning();
  }, STOP_SAFETY_MS);
};

/** Increments whenever a new backend stop operation begins; a batch launched against an older epoch must stop. */
export const getStopEpoch = () => stopEpoch;

/** True while at least one stop operation is active. */
export const isStopInProgress = () => activeStops.size > 0;

/** Resolves once no stop operation is active. Each operation has its own bounded safety expiry. */
export const waitForStopsIdle = (): Promise<void> => {
  if (!activeStops.size) return Promise.resolve();
  return new Promise<void>((resolve) => stopWaiters.push(resolve));
};

/** First event or a heartbeat for a stop operation. A known id only extends its own deadline. */
export const noteStopStarted = (id: string) => {
  if (typeof id !== "string" || !id) return;
  if (activeStops.has(id)) {
    armStopExpiry(id);
    return;
  }
  // A heartbeat for a settled/expired operation must not resurrect it and block newer launches.
  if (stopHistory.has(id)) return;
  activeStops.set(id, { timer: null, heartbeatSeq: 0 });
  stopEpoch += 1;
  armStopExpiry(id);
};

/** Terminal event for exactly this operation. Late/duplicate ids are ignored without affecting other stops. */
export const noteStopSettled = (id: string) => {
  if (typeof id !== "string" || !id) return;
  if (clearActiveStop(id)) {
    rememberStopId(id, "settled");
  } else if (!stopHistory.has(id)) {
    // A terminal for an operation we never saw (or one that expired): remember it so a stale heartbeat cannot
    // reopen a barrier; it must not close or decrement any newer operation.
    rememberStopId(id, "settled");
  }
  resolveStopWaitersIfIdle();
};

// ---- games: request ids so a slow, older load cannot overwrite a newer catalog
let gamesSeq = 0;
let gamesApplied = 0;
let loadSeq = 0;

// ---- language: only the last selected language may become active
let langRequestId = 0;

// ---- update download: prevents overlapping download commands regardless of UI state
let downloadInFlight = false;
// Invalidates late check_update responses after a newer check/download/install action.
let checkUpdateId = 0;

const initialLang = detectLang();

/** Deep-merges persisted settings over the defaults, so fields added later are never lost on upgrade. */
const mergePersisted = (persisted: unknown, current: State): State => {
  const p = isRecord(persisted) ? persisted : {};
  // Storage keeps the preferred language under "lang"; `lang` itself may be a session-only fallback.
  const currentPreferred = current.preferredLang || current.lang;
  const preferred = resolveLang(typeof p.lang === "string" ? p.lang : currentPreferred) ?? currentPreferred;
  return {
    ...current,
    favorites: Array.isArray(p.favorites) ? p.favorites.filter((x): x is string => typeof x === "string") : current.favorites,
    recent: Array.isArray(p.recent) ? p.recent.filter((x): x is string => typeof x === "string") : current.recent,
    lastExe: isRecord(p.lastExe)
      ? Object.fromEntries(Object.entries(p.lastExe).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
      : current.lastExe,
    // Only the persisted keys are merged; session state such as a stale "installing" status is never restored.
    settings: mergeSettings(p.settings === undefined ? current.settings : p.settings),
    viewMode: p.viewMode === "grid" || p.viewMode === "list" ? p.viewMode : current.viewMode,
    lang: preferred,
    preferredLang: preferred,
    secret: typeof p.secret === "boolean" ? p.secret : current.secret,
    dismissedUpdate: typeof p.dismissedUpdate === "string" ? p.dismissedUpdate : current.dismissedUpdate,
  };
};

/** The exact slice written to localStorage; also used to give the custom storage a concrete type. */
type PersistedState = Pick<
  State,
  "favorites" | "recent" | "lastExe" | "settings" | "viewMode" | "lang" | "secret" | "dismissedUpdate"
>;

// Persist middleware writes on every set (including the 4-second running poll and update progress). The
// serialized payload is usually unchanged, so skip identical writes while keeping every real change immediate.
const writtenPayloads = new Map<string, string>();
const persistStorage =
  typeof localStorage === "undefined"
    ? undefined
    : createJSONStorage<PersistedState>(() => ({
        getItem: (name) => localStorage.getItem(name),
        setItem: (name, value) => {
          if (writtenPayloads.get(name) === value) return;
          // Record only after a successful write: a quota error must not make a later retry skip persistence.
          localStorage.setItem(name, value);
          writtenPayloads.set(name, value);
        },
        removeItem: (name) => {
          writtenPayloads.delete(name);
          localStorage.removeItem(name);
        },
      }));

export const useStore = create<State>()(
  persist(
    (set, get) => ({
      favorites: [],
      recent: [],
      lastExe: {},
      settings: { ...DEFAULT_SETTINGS, labRetry: [] },
      dismissedUpdate: null,
      update: { status: "idle" },
      guard: null,
      labRun: null,
      viewMode: "grid",
      lang: initialLang,
      preferredLang: initialLang,
      secret: false,
      langRev: 0,
      games: [],
      fetchedMs: 0,
      loading: true,
      refreshing: false,
      view: "library",
      query: "",
      selectedId: null,
      running: [],
      discordUp: null,
      toasts: [],

      setView: (view) => set({ view, selectedId: null }),
      setViewMode: (viewMode) => set({ viewMode }),
      // switch only once the file is in memory, so the UI never flashes through English
      setLang: (requested) => {
        const id = ++langRequestId;
        const code = resolveLang(requested);
        if (!code) {
          const s = get();
          const text = s.tr("toast.langError", { lang: requested });
          s.toast("error", text === "toast.langError" ? `Could not switch the language to ${requested}` : text);
          return;
        }
        void loadLanguage(code)
          .then(() => {
            if (id !== langRequestId) return; // a newer language was selected meanwhile
            set((s) => ({ lang: code, preferredLang: code, langRev: s.langRev + 1 }));
          })
          .catch(() => {
            if (id !== langRequestId) return;
            const s = get();
            const text = s.tr("toast.langError", { lang: code });
            s.toast("error", text === "toast.langError" ? `Could not switch the language to ${code}` : text);
          });
      },
      setSecret: (secret) => set({ secret }),
      tr: (key, vars) => translate(get().lang, key, vars),
      setQuery: (query) => set({ query }),
      select: (selectedId) => set({ selectedId }),
      toggleFav: (id) =>
        set((s) => ({ favorites: s.favorites.includes(id) ? s.favorites.filter((x) => x !== id) : [...s.favorites, id] })),
      setSettings: (p) => {
        const settings = { ...get().settings, ...p };
        if (p.minutes !== undefined) settings.minutes = normalizeMinutes(p.minutes);
        if (p.labRetry !== undefined) settings.labRetry = normalizeLabRetry(p.labRetry);
        if (p.labWaveMinutes !== undefined) settings.labWaveMinutes = normalizeWaveMinutes(p.labWaveMinutes);
        set({ settings });
        if (p.closeToTray !== undefined) api.setCloseToTray(p.closeToTray).catch(() => {});
      },
      setLastExe: (gameId, exe) => set((s) => ({ lastExe: { ...s.lastExe, [gameId]: exe } })),
      pushRecent: (id) => set((s) => ({ recent: [id, ...s.recent.filter((x) => x !== id)].slice(0, 30) })),
      toast: (kind, text) => {
        const id = toastId++;
        set((s) => ({ toasts: [...s.toasts, { id, kind, text }].slice(-4) }));
        setTimeout(() => get().dismissToast(id), kind === "error" ? 7000 : 4500);
      },
      dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

      loadGames: async () => {
        const load = ++loadSeq;
        const seq = ++gamesSeq;
        set({ loading: true });
        try {
          const p = await api.getGames();
          const curMs = get().fetchedMs;
          // Latest data wins: an older cache must never replace a newer catalog, even if its request started later.
          if (p.fetchedMs < curMs || (p.fetchedMs === curMs && seq < gamesApplied)) return;
          gamesApplied = Math.max(gamesApplied, seq);
          set({ games: index(p.games), fetchedMs: p.fetchedMs });
          // refresh in the background when the cache is older than a day
          if (load === loadSeq && Date.now() - p.fetchedMs > 24 * 3600 * 1000) void get().refreshGames();
        } catch (e) {
          if (load === loadSeq && seq >= gamesApplied) get().toast("error", String(e));
        } finally {
          if (load === loadSeq) set({ loading: false });
        }
      },

      refreshGames: async () => {
        if (get().refreshing) return;
        const seq = ++gamesSeq;
        set({ refreshing: true });
        try {
          const p = await api.refreshGames();
          const curMs = get().fetchedMs;
          if (p.fetchedMs >= curMs && (p.fetchedMs > curMs || seq >= gamesApplied)) {
            gamesApplied = Math.max(gamesApplied, seq);
            set({ games: index(p.games), fetchedMs: p.fetchedMs });
            const { tr } = get();
            if (p.gained.length)
              get().toast("ok", tr("toast.refreshGained", { n: p.gained.length, names: p.gained.slice(0, 3).join(", ") + (p.gained.length > 3 ? "…" : "") }));
            else if (p.addedCount) get().toast("ok", tr("toast.refreshAdded", { n: p.addedCount }));
            else get().toast("info", tr("toast.refreshUpToDate"));
          }
        } catch (e) {
          // A user-triggered refresh failed: report it even if a newer catalog load has started meanwhile.
          get().toast("error", String(e));
        } finally {
          set({ refreshing: false });
        }
      },

      syncRunning: () => requestRunningSync((running) => set({ running })),
      setDiscordUp: (discordUp) => set({ discordUp }),

      // ---- updates (signed, from GitHub releases; see src-tauri/src/update.rs)
      checkUpdate: async (manual = false) => {
        const before = get().update;
        // A manual check is also the way to bring back a ready update hidden with "Later".
        if (manual) set({ dismissedUpdate: null });
        if (before.status === "checking" || before.status === "downloading" || before.status === "installing") return;
        // A downloaded update stays ready and installable; only a manual check may re-validate it.
        if (!manual && before.status === "ready") return;
        const checkId = ++checkUpdateId;
        set({ update: { ...before, status: "checking", error: undefined } });
        try {
          const info = await api.checkUpdate();
          if (checkId !== checkUpdateId) return; // a download/install/newer check superseded this one
          if (!info) {
            set({ update: { status: "uptodate" } });
            if (manual) get().toast("ok", get().tr("update.uptodate"));
            return;
          }
          if (info.ready) {
            // An automatic check must not reveal a version the user hid with "Later". A manual check already
            // cleared the dismissal above; a completed new download clears it in downloadUpdate().
            set({ update: { version: info.version, status: "ready", progress: 1 } });
            return;
          }
          if (get().settings.autoUpdate) {
            set({ update: { version: info.version, status: "downloading", progress: 0 } });
            await get().downloadUpdate();
          } else {
            // With automatic downloads off, a manual check only reports the version; the banner has a Download button.
            set({ update: { version: info.version, status: "available" } });
          }
        } catch (e) {
          if (checkId !== checkUpdateId) return;
          const keep =
            before.status === "ready" ||
            before.status === "available" ||
            (before.status === "error" && !!before.version);
          if (keep) set({ update: manual ? { ...before, error: String(e) } : before });
          else set({ update: { status: "error", error: String(e) } });
          if (manual) get().toast("error", get().tr("update.error", { e: String(e) }));
        }
      },

      downloadUpdate: async () => {
        if (downloadInFlight) return;
        const cur = get().update;
        if (!cur.version || cur.status === "checking" || cur.status === "ready" || cur.status === "installing") return;
        ++checkUpdateId;
        downloadInFlight = true;
        set({ update: { ...cur, status: "downloading", progress: 0, error: undefined } });
        try {
          await api.downloadUpdate();
          set({
            update: { version: cur.version, status: "ready", progress: 1 },
            // "Later" during a download may hide the progress bar, but a finished download must be actionable again.
            dismissedUpdate: null,
          });
        } catch (e) {
          // A failed download must stay actionable even if the user hid this version with "Later" earlier.
          set((s) => ({ update: { ...s.update, status: "error", error: String(e), progress: undefined }, dismissedUpdate: null }));
          get().toast("error", get().tr("update.error", { e: String(e) }));
        } finally {
          downloadInFlight = false;
        }
      },

      installUpdate: async () => {
        const cur = get().update;
        if (cur.status !== "ready" || !cur.version) return;
        ++checkUpdateId;
        set({ update: { ...cur, status: "installing", error: undefined }, dismissedUpdate: null });
        try {
          // A resolved call only means the installer or the staged portable helper was accepted and started, not
          // that the update is installed: the portable replacement finishes in the helper/new process after this
          // app exits. Returning only clears the Installing state; it is not evidence that the install completed.
          await api.installUpdate();
          // If the call returned, do not leave the UI stuck on "Installing" forever.
          set({ update: { status: "uptodate" } });
          // Installing stops every decoy; refresh immediately instead of waiting for the next poll/event.
          void get().syncRunning();
        } catch (e) {
          // Keep the verified files and the install action available for a retry.
          set((s) => ({ update: { ...s.update, status: "ready", progress: 1, error: String(e) } }));
          void get().syncRunning();
          get().toast("error", get().tr("update.error", { e: String(e) }));
        }
      },

      dismissUpdate: () => set((s) => ({ dismissedUpdate: s.update.version ?? null })),

      tripGuard: (e) => {
        const now = Date.now();
        const prev = get().guard;
        const duplicate =
          !!prev && now - prev.at < GUARD_DUPLICATE_MS && prev.memoryMb === e.memoryMb && prev.growthMb === e.growthMb;
        set({ guard: { ...e, at: now } });
        if (!duplicate) {
          get().toast("error", get().tr("guard.tripped", { gb: (e.memoryMb / 1024).toFixed(1), grew: (e.growthMb / 1024).toFixed(1) }));
        }
        void get().syncRunning();
      },
      setLabRun: (labRun) => set({ labRun }),
    }),
    {
      name: "decoy-state",
      version: 3,
      ...(persistStorage ? { storage: persistStorage } : {}),
      // v1 -> v2: the default duration became 16 minutes (quests need 15, Discord needs up to a minute to notice the game)
      // v2 -> v3: Lab retry list added; settings are deep-merged so every newly added field gets its default
      migrate: (persisted, version) => {
        const p = isRecord(persisted) ? persisted : {};
        const settings = mergeSettings(p.settings);
        if (version < 2 && settings.minutes === 15) settings.minutes = 16;
        return { ...p, settings } as never;
      },
      merge: (persisted, current) => mergePersisted(persisted, current),
      // Persist the preferred language (not the session-only English fallback used after a broken chunk).
      partialize: (s): PersistedState => ({ favorites: s.favorites, recent: s.recent, lastExe: s.lastExe, settings: s.settings, viewMode: s.viewMode, lang: s.preferredLang || s.lang, secret: s.secret, dismissedUpdate: s.dismissedUpdate }),
    },
  ),
);
