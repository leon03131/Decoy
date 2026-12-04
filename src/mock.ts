// Dev-only stand-in for the Rust backend so the UI can be previewed in a plain browser.
import type { Game, GamesPayload, RunInfo } from "./api";

type MockHandler = (payload: unknown) => void;
const eventHandlers = new Map<string, Set<MockHandler>>();

// Mirrors the backend's AppHandle::emit for the events the UI subscribes to.
const emit = (event: string, payload: unknown) => {
  const handlers = eventHandlers.get(event);
  if (!handlers) return;
  for (const handler of [...handlers]) {
    try {
      handler(payload);
    } catch {
      /* a broken UI listener must not break the mock backend */
    }
  }
};

export function mockListen<T>(event: string, handler: (payload: T) => void): () => void {
  let handlers = eventHandlers.get(event);
  if (!handlers) {
    handlers = new Set();
    eventHandlers.set(event, handlers);
  }
  const entry: MockHandler = (payload) => handler(payload as T);
  handlers.add(entry);
  return () => {
    const current = eventHandlers.get(event);
    if (!current) return;
    current.delete(entry);
    if (!current.size) eventHandlers.delete(event);
  };
}

const names = [
  "Where Winds Meet", "NTE: Neverness to Everness", "ARKNIGHTS: ENDFIELD", "Call of Duty: Modern Warfare 4", "Once Human",
  "Resident Evil Requiem", "Nekome: Nazi Hunter", "EA Sports FC 27", "Counter-Strike 2", "Dota 2", "Valorant", "Fortnite",
  "War Thunder", "Cyberpunk 2077", "Squad", "Half-Life: Alyx", "NieR:Automata", "Haste", "PAYDAY 2", "PRAGMATA",
  "Genshin Impact", "Honkai: Star Rail", "Zenless Zone Zero", "Minecraft", "Roblox", "Apex Legends", "Rust", "Terraria",
  "Stardew Valley", "Hades II", "Elden Ring", "Baldur's Gate 3", "Palworld", "Helldivers 2", "Warframe", "Destiny 2",
  "Rocket League", "Overwatch 2", "League of Legends", "Path of Exile 2", "Lethal Company", "Content Warning", "Phasmophobia",
  "Black Myth: Wukong", "Hollow Knight: Silksong", "Schedule I", "R.E.P.O.", "Peak", "Mouthwashing", "Balatro",
];

const games: Game[] = names.map((name, i) => ({
  id: String(1000 + i),
  name,
  icon: null,
  cover: null,
  exes: i === 7 ? [] : [{ name: name.toLowerCase().replace(/[^a-z0-9]+/g, "") + ".exe", launcher: false }, ...(i % 4 === 0 ? [{ name: "launcher.exe", launcher: true }] : [])],
}));

// a few real Discord ids so icons and covers can be previewed
const real: Record<string, [string, string, string]> = {
  "Where Winds Meet": ["1437509662303059998", "54b48542501564ce5e9837f7fa3171a5", "14adf4179a6f1f7d6c5f0bd2f925d030"],
  "Call of Duty: Modern Warfare 4": ["1511443377927880775", "cd03f4a5ad670a01f554c6a2832e2db7", "b84dc72f3c50792e031f4ee8337452ee"],
  "Once Human": ["1260340082150346932", "ec8a566bcaad1d21e45e728e1307ab1a", "18535f5756286c51c7ba28b12d70fb13"],
  "Cyberpunk 2077": ["787443973538971748", "023b9ec72cd60e31e25bca878c77984a", "f4fcdc6c261a90bab370c0368f27c30c"],
  Roblox: ["363445589247131668", "f2b60e350a2097289b3b0b877495e55f", "82f092687242e81976b955927df9cd24"],
};
for (const g of games) {
  const r = real[g.name];
  if (r) [g.id, g.icon, g.cover] = r;
}

let running: RunInfo[] = [];
let nextPid = 4242;
let runTokenSeq = 0;
let stopEpoch = 0;
let stopIdSeq = 0;
let mockReadyVersion: string | null = null;
const detectionTimers = new Map<string, ReturnType<typeof setTimeout>>();
const runTokens = new Map<string, number>();
const autoStop = new Map<string, boolean>();

const nextStopId = () => `mock-stop-${++stopIdSeq}`;

const clearRunTimer = (key: string) => {
  const timer = detectionTimers.get(key);
  if (timer !== undefined) clearTimeout(timer);
  detectionTimers.delete(key);
  runTokens.delete(key);
};

const removeRun = (key: string, finished: boolean): boolean => {
  if (!running.some((r) => r.key === key)) return false;
  running = running.filter((r) => r.key !== key);
  clearRunTimer(key);
  autoStop.delete(key);
  if (finished) emit("run-finished", key);
  emit("run-stopped", key);
  return true;
};

const clearAllRuns = () => {
  // Mirrors the backend kill_all: launches still waiting in the mock IPC delay are cancelled.
  stopEpoch += 1;
  for (const timer of detectionTimers.values()) clearTimeout(timer);
  detectionTimers.clear();
  runTokens.clear();
  autoStop.clear();
  running = [];
};

interface MockStopOptions {
  /** Extra heartbeats with the same stop id, simulating a long kill_all cleanup. */
  heartbeats?: number;
  heartbeatMs?: number;
}

/**
 * One stop operation: a unique id, optional repeated heartbeats with that id, then `run-stop-settled` with the
 * same id. `run-stopped` is emitted per dead run only, never as the operation terminal.
 */
const stopEverything = async ({ heartbeats = 0, heartbeatMs = 0 }: MockStopOptions = {}) => {
  const id = nextStopId();
  emit("run-stopping", id);
  const stoppedKeys = running.map((r) => r.key);
  clearAllRuns();
  for (const key of stoppedKeys) emit("run-stopped", key);
  const beats = Number.isFinite(heartbeats) ? Math.max(0, Math.floor(heartbeats)) : 0;
  const interval = Number.isFinite(heartbeatMs) ? Math.max(0, Math.floor(heartbeatMs)) : 0;
  for (let i = 0; i < beats; i++) {
    await new Promise((r) => setTimeout(r, interval));
    emit("run-stopping", id);
  }
  emit("run-stop-settled", id);
};

// list_running is the only observation point in the browser mock: drop finished runs when it is polled.
const sweep = () => {
  const now = Date.now();
  for (const r of [...running]) {
    if (!autoStop.get(r.key) || r.countingFromMs === null || r.durationS <= 0) continue;
    if (now - r.countingFromMs >= r.durationS * 1000) removeRun(r.key, true);
  }
};

const mockUpdateVersion = (): string | null => {
  const flag = localStorage.getItem("mockUpdate");
  if (!flag || flag === "0") return null;
  return flag === "1" ? "9.9.9" : flag;
};

export async function mockInvoke(cmd: string, args: any = {}): Promise<any> {
  const requestEpoch = stopEpoch;
  await new Promise((r) => setTimeout(r, 120));
  switch (cmd) {
    case "get_games":
    case "refresh_games":
      return { games, fetchedMs: Date.now() - 3600_000, addedCount: 0, gained: [] } satisfies GamesPayload;
    case "launch": {
      // Match the backend: an integer 0..1_000_000 (0 = infinite), not a silently clamped value.
      const minutes = args.minutes;
      if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 0 || minutes > 1_000_000) {
        throw new Error("duration must be an integer from 0 to 1000000 minutes (0 = infinite)");
      }
      // Stop All (or a simulated install restart) increments the epoch; a launch delayed across it is cancelled.
      if (requestEpoch !== stopEpoch) throw new Error("launch cancelled: all decoys were stopped");
      sweep();
      const key = `${args.gameId}|${args.exe}`;
      const existing = running.find((r) => r.key === key);
      // A repeated launch returns the run that is already there; its timer and parameters stay untouched.
      if (existing) return existing;

      const started = Date.now();
      const info: RunInfo = {
        key,
        gameId: args.gameId,
        gameName: args.gameName,
        exe: args.exe,
        pid: nextPid++,
        startedMs: started,
        durationS: minutes * 60,
        countingFromMs: args.smart ? null : started,
        detected: false,
        smart: !!args.smart,
      };
      running = [...running, info];
      autoStop.set(key, !!args.autoStop);

      if (args.smart) {
        runTokenSeq += 1;
        const token = runTokenSeq;
        runTokens.set(key, token);
        // pretend Discord notices a smart decoy after a few seconds
        const timer = setTimeout(() => {
          if (runTokens.get(key) !== token) return; // stopped or replaced by a newer run
          detectionTimers.delete(key);
          running = running.map((r) => (r.key === key ? { ...r, detected: true, countingFromMs: Date.now() } : r));
          emit("run-detected", key);
        }, 8000);
        detectionTimers.set(key, timer);
      }
      return info;
    }
    case "discord_memory":
      return 980;
    case "check_update":
      // preview the banner in a plain browser: localStorage.setItem('mockUpdate', '1')
      {
        const version = mockUpdateVersion();
        return version ? { version, ready: mockReadyVersion === version } : null;
      }
    case "download_update": {
      const version = mockUpdateVersion();
      if (!version) throw new Error("no update to download");
      // Chunked progress, like the real downloader's update-progress events.
      const total = 3_000_000;
      for (const ratio of [0.25, 0.5, 0.75, 1]) {
        await new Promise((r) => setTimeout(r, 80));
        emit("update-progress", { downloaded: Math.round(total * ratio), total });
      }
      mockReadyVersion = version;
      return;
    }
    case "install_update": {
      const version = mockUpdateVersion();
      if (!version) throw new Error("no update to install");
      if (mockReadyVersion !== version) throw new Error("the update is not downloaded yet");
      // Simulate the restart after installation: decoys stop under a unique stop operation, and the same version
      // is not offered again. The store calls syncRunning() right after, so the browser UI refreshes without a poll.
      await stopEverything();
      mockReadyVersion = null;
      localStorage.removeItem("mockUpdate");
      return;
    }
    case "open_url":
      return;
    case "stop":
      removeRun(args.key, false);
      return;
    case "stop_all":
      // Tests can pass heartbeats/heartbeatMs to simulate a kill_all longer than the per-id safety window.
      await stopEverything({
        heartbeats: typeof args.heartbeats === "number" ? args.heartbeats : 0,
        heartbeatMs: typeof args.heartbeatMs === "number" ? args.heartbeatMs : 0,
      });
      return;
    case "list_running":
      sweep();
      // The backend sorts by started_ms; do the same so the UI order is stable.
      return running.slice().sort((a, b) => a.startedMs - b.startedMs);
    case "discord_running":
      return true;
    case "set_close_to_tray":
    case "set_tray_labels":
    case "open_path":
      return;
    case "app_info":
      return { version: "dev", portable: false, dataDir: "C:\\Users\\you\\AppData\\Local\\app.decoy.desktop" };
    case "find_installed":
      return args.exes?.[0]?.startsWith("where") ? "Z:\\Steam\\steamapps\\common\\Where Winds Meet" : null;
    default:
      throw new Error(`mock: unknown command "${cmd}"`);
  }
}
