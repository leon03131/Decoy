import { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import { api, sortedExes } from "../api";
import { languages } from "../i18n-core";
import { useT } from "../i18n";
import { getStopEpoch, isStopInProgress, useStore, waitForStopsIdle } from "../store";
import Select from "./Select";
import { Cover, fmtTime, GameIcon, I, Ring, runClock, useNow } from "./ui";

/** With thousands of decoys running only the first ones are drawn; the rest are summarised. */
const RUNNING_SHOWN = 120;

export function RunningView() {
  const t = useT();
  const { running, games, syncRunning, select, toast } = useStore();
  const now = useNow(1000);
  const byId = useMemo(() => new Map(games.map((g) => [g.id, g])), [games]);
  const shown = running.length > RUNNING_SHOWN ? running.slice(0, RUNNING_SHOWN) : running;

  const stopAll = async () => {
    try {
      await stopAllDecoys();
      await syncRunning();
      toast("info", t("toast.allStopped"));
    } catch (e) {
      await syncRunning();
      toast("error", String(e));
    }
  };

  return (
    <section className="page">
      <div className="page-head row">
        <div>
          <h1>{t("running.title")}</h1>
          <p>{running.length ? t("running.count", { n: running.length }) : t("running.none")}</p>
        </div>
        {running.length > 0 && (
          <button className="btn danger" onClick={stopAll}>
            <I.stop size={13} />{t("running.stopAll")}
          </button>
        )}
      </div>

      {running.length === 0 ? (
        <div className="empty">
          <div className="empty-ico"><I.pulse size={26} /></div>
          <h3>{t("running.empty.title")}</h3>
          <p>{t("running.empty.text")}</p>
        </div>
      ) : (
        <>
          <div className="run-grid">
            {shown.map((r) => {
              const clock = runClock(r, now);
              const g = byId.get(r.gameId);
              return (
                <motion.div key={r.key} layout={shown.length < 40} className="run-card" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
                  {g && <Cover game={g} className="run-bg" />}
                  <div className="run-veil" />
                  <Ring progress={clock.progress} size={92} stroke={6} waiting={clock.phase === "waiting"}>
                    <div className="ring-time sm">{clock.phase === "waiting" ? "…" : clock.phase === "done" ? "✓" : fmtTime(clock.left)}</div>
                  </Ring>
                  <div className="run-meta">
                    <button className="run-title" type="button" disabled={!g} onClick={() => g && select(g.id)}>
                      {g && <GameIcon game={g} size={26} radius={8} />}
                      <span>{r.gameName}</span>
                    </button>
                    <div className="run-exe">
                      {r.exe} · PID {r.pid}
                      {r.smart && clock.phase === "waiting" && <> · {t("detail.waiting")}</>}
                      {r.detected && <> · ✓ {t("detail.detected")}</>}
                    </div>
                    <button
                      className="btn danger sm"
                      onClick={async () => {
                        try {
                          await api.stop(r.key);
                        } catch (e) {
                          toast("error", String(e));
                        }
                        await syncRunning();
                      }}
                    >
                      <I.stop size={11} />{t("running.stop")}
                    </button>
                  </div>
                </motion.div>
              );
            })}
          </div>
          {running.length > RUNNING_SHOWN && <p className="run-more">{t("running.more", { n: running.length - RUNNING_SHOWN })}</p>}
        </>
      )}
    </section>
  );
}

// measured with 300 real decoys: about 1.6 MB of RAM each (process + window); rounded up
const MB_PER_DECOY = 2;
const LAB_PRESETS = [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
/** The default maximum. Above it Discord itself can break (see the unlock switch). */
const LAB_SAFE_MAX = 1000;
/** From this many decoys on Discord is asked to track a lot of games and may slow down. */
const LAB_CAUTION_FROM = 250;
/** From here on the button needs a second click. */
const LAB_CONFIRM_FROM = 250;
/** Stop a batch early when Windows keeps refusing to start decoys. */
const LAB_MAX_FAILS_IN_A_ROW = 25;
/** Pause between launches: Discord reacts to every new game, so they must not appear all at once. */
const LAB_PACE_MS = 40;
/** A longer breather after every this many decoys. */
const LAB_BREATH_EVERY = 100;
const LAB_BREATH_MS = 600;
/** Re-check Discord's memory every this many launches. */
const LAB_GUARD_EVERY = 25;
/** Stop launching when Discord's memory grew this much (MB) since the batch began, or passes this total. */
const LAB_DISCORD_GROWTH_MB = 1500;
const LAB_DISCORD_TOTAL_MB = 4500;

const fmtRam = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type LabOutcome = "success" | "cancel" | "guard" | "discord" | "error";

interface LabCycle {
  cancelled: boolean;
  done: Promise<void>;
}

/** The batch that is still winding down, shared so Stop All can wait for it before killing decoys. */
let activeLabCycle: LabCycle | null = null;
/** Bumped by Cancel/Stop All so a batch still waiting for the previous one cannot start afterwards. */
let labCancelSeq = 0;
/** An in-flight in-app Stop All; a new batch waits for it so its launches cannot race the kill. */
let labStop: Promise<void> | null = null;
/** Each new batch takes ownership; an older (stuck) batch must not overwrite its cursor or retry settings. */
let labBatchSeq = 0;
/** Round-robin position in the retry list, so one stubborn game cannot always be picked first. */
let labRetryCursor = 0;
/** Consecutive failed attempts per game; after the cap the game is parked instead of retried forever. */
const labRetryAttempts = new Map<string, number>();
/** Games that exhausted their retry budget this session; skipped by both retry and regular picks. */
const labParked = new Set<string>();
/** How many times a persistently failing game is retried before it returns to the regular alphabetical flow. */
const LAB_MAX_RETRIES = 3;
/** Stop All waits only this long for a launching batch; a stuck api.launch must not block the backend stop. */
const LAB_STOP_CYCLE_GRACE_MS = 2000;
/** A batch from an unmounted Lab gets the same bounded grace before a new batch starts. */
const LAB_PREVIOUS_CYCLE_GRACE_MS = 5000;
/** stop_all resolves after run-stop-settled is emitted, but the event can reach JS a little later. */
const LAB_STOP_EVENT_GRACE_MS = 500;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Waits (bounded) until the stop operation requested after `epochBefore` has delivered its terminal event. */
const waitForStopCycle = async (epochBefore: number) => {
  const deadline = Date.now() + LAB_STOP_EVENT_GRACE_MS;
  for (;;) {
    if (getStopEpoch() > epochBefore && !isStopInProgress()) return;
    if (isStopInProgress()) {
      await waitForStopsIdle();
      continue;
    }
    if (Date.now() >= deadline) {
      // The terminal event was lost: the global tracker has its own safety net, but refresh the snapshot now.
      await useStore.getState().syncRunning();
      return;
    }
    await delay(20);
  }
};

const cancelActiveLab = () => {
  labCancelSeq++;
  if (activeLabCycle) activeLabCycle.cancelled = true;
};

/** Waits for an in-app Stop All and/or a backend stop-operation barrier to finish. */
const waitForStops = async () => {
  for (;;) {
    const local = labStop;
    if (local) await local.catch(() => {});
    if (isStopInProgress()) {
      await waitForStopsIdle();
      continue;
    }
    // A newer Stop All started while this one was awaited; wait for it too.
    if (labStop && labStop !== local) continue;
    return;
  }
};

/**
 * Stop All must not race a launch that is already in flight: cancel the batch, let it finish briefly, then stop.
 * The backend increments its own stop epoch, so a launch that crosses the stop is cancelled/cleaned up there
 * even when this side stopped waiting. The operation barrier is owned by App and stays valid across Lab unmounts.
 */
const stopAllDecoys = async () => {
  if (labStop) {
    // A repeated Stop All also cancels launches queued after the first request.
    cancelActiveLab();
    await labStop;
    await waitForStops();
    return;
  }
  cancelActiveLab();
  const cycle = activeLabCycle;
  const epochBefore = getStopEpoch();
  const stop = (async () => {
    // A hung api.launch must not keep the backend stop from being invoked; its own epoch check cleans it up.
    if (cycle) await Promise.race([cycle.done, delay(LAB_STOP_CYCLE_GRACE_MS)]);
    await api.stopAll();
    // The backend emitted run-stopping/run-stop-settled for this operation; do not let a just-opened Lab
    // launch inside the window where the command has resolved but the events have not reached JS yet.
    await waitForStopCycle(epochBefore);
  })();
  labStop = stop;
  try {
    await stop;
    // A concurrent tray/guard/install stop may still be winding down after ours.
    await waitForStopsIdle();
  } finally {
    if (labStop === stop) labStop = null;
  }
};

/** Sort key of the Lab's alphabetical order; the last launched key is stored in settings. */
const labKey = (g: { nameLc: string; id: string }) => g.nameLc + "\u0000" + g.id;

/** Secret tab: starts a batch of decoys at once, going through the alphabetical list batch by batch. The user picks how many, never which games. */
export function LabView() {
  const t = useT();
  const { games, running, settings, setSettings, syncRunning, toast, setSecret, setView, lang } = useStore();
  const eligible = useMemo(() => games.filter((g) => g.exes.length > 0), [games]);
  const alpha = useMemo(() => [...eligible].sort((a, b) => (labKey(a) < labKey(b) ? -1 : 1)), [eligible]);
  const busyIds = useMemo(() => new Set(running.map((r) => r.gameId)), [running]);
  const doneBefore = settings.labLast ? alpha.filter((g) => labKey(g) <= settings.labLast).length : 0;
  // Computed on render (not memoized): launchAll advances the module-level retry cursor, and the hint must match
  // the game the next batch will actually retry first.
  const nextGame = (() => {
    const byId = new Map(alpha.map((g) => [g.id, g]));
    const retries = (settings.labRetry ?? []).flatMap((id) => {
      const g = byId.get(id);
      return g && !busyIds.has(g.id) && !labParked.has(g.id) ? [g] : [];
    });
    if (retries.length) return retries[labRetryCursor % retries.length];
    if (!alpha.length) return undefined;
    const start = doneBefore >= alpha.length ? 0 : doneBefore;
    for (let i = 0; i < alpha.length; i++) {
      const g = alpha[(start + i) % alpha.length];
      if (!busyIds.has(g.id) && !labParked.has(g.id)) return g;
    }
    return undefined;
  })();
  const max = settings.labUnlocked ? eligible.length : Math.min(eligible.length, LAB_SAFE_MAX);
  const [countInput, setCountInput] = useState("25");
  const [armed, setArmed] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [prog, setProg] = useState<{ done: number; total: number } | null>(null);
  const [discordMb, setDiscordMb] = useState<number | null>(null);
  const cycleRef = useRef<LabCycle | null>(null);
  const busyRef = useRef(false);
  const aliveRef = useRef(true);
  const armTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const parsedCount = countInput.trim() === "" ? NaN : Number(countInput);
  const n = Math.max(1, Math.min(Number.isFinite(parsedCount) ? Math.round(parsedCount) : 1, max || 1));
  const busy = launching || !!prog;
  const caution = n >= LAB_CAUTION_FROM;
  const danger = n > LAB_SAFE_MAX;
  const canReset = !!settings.labLast || (settings.labRetry?.length ?? 0) > 0 || labParked.size > 0;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (cycleRef.current) cycleRef.current.cancelled = true;
      cycleRef.current = null;
      if (armTimer.current) clearTimeout(armTimer.current);
    };
  }, []);

  // The tray/CLI/guard/install stops are tracked by App for the whole lifetime of the window, not by this view:
  // opening the Lab during a stop therefore waits for the same barrier instead of missing the events.
  // how much memory Discord uses right now (it is the one that gets hurt by too many decoys)
  useEffect(() => {
    let alive = true;
    const poll = () => api.discordMemory().then((mb) => alive && setDiscordMb(mb)).catch(() => {});
    poll();
    const id = setInterval(poll, 3000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  const launchAll = async () => {
    // A double click must not queue a second batch behind the first one.
    if (busyRef.current) return;
    busyRef.current = true;
    setLaunching(true);
    const cancelSeq = labCancelSeq;
    const batchSeq = ++labBatchSeq;
    const isLatest = () => batchSeq === labBatchSeq;
    try {
      // A batch from an unmounted Lab is still winding down: let it stop before this one starts. The wait is
      // bounded because a stuck api.launch is cleaned up by the backend's stop epoch / Stop All, not by JS.
      const previous = activeLabCycle;
      if (previous) {
        previous.cancelled = true;
        await Promise.race([previous.done, delay(LAB_PREVIOUS_CYCLE_GRACE_MS)]);
      }
      if (!aliveRef.current || cancelSeq !== labCancelSeq) return;

      // Wait for an in-progress tray/guard/install/Stop All, then refresh the running list before choosing games:
      // the snapshot from before the stop may still contain decoys that are already gone.
      let batchEpoch = getStopEpoch();
      for (;;) {
        await waitForStops();
        if (!aliveRef.current || cancelSeq !== labCancelSeq) return;
        batchEpoch = getStopEpoch();
        await useStore.getState().syncRunning();
        if (!aliveRef.current || cancelSeq !== labCancelSeq) return;
        if (batchEpoch === getStopEpoch() && !isStopInProgress()) break;
      }

      let resolveDone!: () => void;
      const cycle: LabCycle = { cancelled: false, done: new Promise<void>((resolve) => (resolveDone = resolve)) };
      activeLabCycle = cycle;
      cycleRef.current = cycle;
      // Any new backend stop invalidates this batch, including one that started while launch was awaiting.
      const stopped = () => cycle.cancelled || !aliveRef.current || getStopEpoch() !== batchEpoch;
      try {
        const startedAt = Date.now();
        const batchSettings = useStore.getState().settings;
        const batchEligible = useStore.getState().games.filter((g) => g.exes.length > 0);
        const batchAlpha = [...batchEligible].sort((a, b) => (labKey(a) < labKey(b) ? -1 : 1));
        const busy = new Set(useStore.getState().running.map((r) => r.gameId));
        // alphabetical, continuing after the last game of the previous batch (wraps around at the end)
        const ordered = batchAlpha.filter((g) => !busy.has(g.id) && !labParked.has(g.id));
        const eligibleById = new Map(batchEligible.map((g) => [g.id, g]));
        const storedRetry = batchSettings.labRetry ?? [];
        const validRetry = [...new Set(storedRetry.filter((id) => eligibleById.has(id)))];
        if (validRetry.length !== storedRetry.length && isLatest()) setSettings({ labRetry: validRetry });
        const retry = new Set(validRetry);
        // a retry that is already running stays queued, but is not launched a second time now
        const retryGames = validRetry.flatMap((id) => {
          const g = eligibleById.get(id);
          return g && !busy.has(g.id) && !labParked.has(g.id) ? [g] : [];
        });
        // At most half of a batch (and at least one game) goes to retries, so a large retry list cannot starve
        // the regular alphabetical flow. With n = 1 the single slot is the retry, which is the desired recovery.
        const retryLimit = Math.min(retryGames.length, Math.max(1, Math.ceil(n / 2)));
        const retryPicked: typeof batchEligible = [];
        if (retryGames.length && retryLimit) {
          const cursor = labRetryCursor % retryGames.length;
          for (let i = 0; i < retryGames.length && retryPicked.length < retryLimit; i++) {
            retryPicked.push(retryGames[(cursor + i) % retryGames.length]);
          }
          labRetryCursor = (cursor + retryPicked.length) % retryGames.length;
        }
        const retryIds = new Set(retryGames.map((g) => g.id));
        const regular = ordered.filter((g) => !retryIds.has(g.id));
        const from = regular.findIndex((g) => labKey(g) > batchSettings.labLast);
        const start = from < 0 ? 0 : from;
        const rotated = regular.slice(start).concat(regular.slice(0, start));
        const pick = [...retryPicked, ...rotated].slice(0, n);
        if (!pick.length) return;

        setProg({ done: 0, total: pick.length });
        const baseMb = await api.discordMemory().catch(() => null);
        let ok = 0;
        let failsInARow = 0;
        let lastError: unknown = null;
        let lastRegularSuccessKey = "";
        let retryDirty = false;
        let outcome: LabOutcome = "success";

        for (let i = 0; i < pick.length; i++) {
          if (stopped()) {
            outcome = "cancel";
            break;
          }
          // the backend guard stopped everything while this batch was running
          const guard = useStore.getState().guard;
          if (guard && guard.at >= startedAt) {
            outcome = "guard";
            break;
          }

          const g = pick[i];
          const wasRetry = retry.has(g.id);
          let failed = false;
          try {
            await api.launch({
              gameId: g.id,
              gameName: g.name,
              exe: sortedExes(g)[0].name,
              minutes: batchSettings.minutes,
              autoStop: batchSettings.autoStop,
              notify: false,
              smart: false, // Discord only reports one "visible" game, so there is nothing to wait for in a batch
              notifyTitle: "",
              notifyBody: "",
            });
            // A launch that crossed a stop is cleaned up by the backend; do not count it or retry it.
            if (stopped()) {
              outcome = "cancel";
              break;
            }
            ok++;
            failsInARow = 0;
            if (aliveRef.current) setProg({ done: ok, total: pick.length });
            // Only a regular alphabetical launch moves the cursor: a retry may be ahead of the cursor and would
            // otherwise skip the games in between.
            if (!wasRetry) lastRegularSuccessKey = labKey(g);
            labRetryAttempts.delete(g.id);
            if (wasRetry && retry.delete(g.id)) retryDirty = true;
          } catch (e) {
            // A launch aborted by Cancel/Stop All is not a failed game: do not queue it for retry.
            if (stopped()) {
              outcome = "cancel";
              break;
            }
            failed = true;
            lastError = e;
            failsInARow++;
            // Bounded retry policy: after a few failures the game is parked for this session and excluded from
            // both retry and regular picks, so a permanently broken game cannot stall the alphabetical flow.
            // "Start over" clears the policy and the retry list.
            const attempts = (labRetryAttempts.get(g.id) ?? 0) + 1;
            if (attempts >= LAB_MAX_RETRIES) {
              labRetryAttempts.delete(g.id);
              labParked.add(g.id);
              if (retry.delete(g.id)) retryDirty = true;
            } else {
              labRetryAttempts.set(g.id, attempts);
              if (!retry.has(g.id)) {
                retry.add(g.id);
                retryDirty = true;
              }
            }
          }
          if (retryDirty) {
            if (isLatest()) setSettings({ labRetry: [...retry] });
            retryDirty = false;
          }

          if (failed && failsInARow >= LAB_MAX_FAILS_IN_A_ROW) {
            outcome = "error";
            if (aliveRef.current) toast("error", t("lab.limit", { n: ok }));
            break;
          }
          if (stopped()) {
            outcome = "cancel";
            break;
          }

          // protect Discord: stop adding decoys as soon as its memory starts to balloon
          if (i % LAB_GUARD_EVERY === LAB_GUARD_EVERY - 1) {
            const now = await api.discordMemory().catch(() => 0);
            if (stopped()) {
              outcome = "cancel";
              break;
            }
            if ((baseMb != null && now - baseMb > LAB_DISCORD_GROWTH_MB) || now > LAB_DISCORD_TOTAL_MB) {
              outcome = "discord";
              break;
            }
          }
          await sleep(i % LAB_BREATH_EVERY === LAB_BREATH_EVERY - 1 ? LAB_BREATH_MS : LAB_PACE_MS);
        }

        // Cancel or the backend guard can arrive while the last launch is still in flight.
        if (outcome === "success" && stopped()) outcome = "cancel";
        if (outcome === "success") {
          const finalGuard = useStore.getState().guard;
          if (finalGuard && finalGuard.at >= startedAt) outcome = "guard";
        }

        if (outcome === "discord") {
          const epochBefore = getStopEpoch();
          try {
            await api.stopAll();
            await waitForStopCycle(epochBefore);
            await waitForStopsIdle();
          } catch (e) {
            if (aliveRef.current) toast("error", String(e));
          }
          const nowMb = await api.discordMemory().catch(() => 0);
          const guardTripped = useStore.getState().guard;
          if (aliveRef.current && (!guardTripped || guardTripped.at < startedAt)) {
            toast("error", t("guard.tripped", { gb: (nowMb / 1024).toFixed(1), grew: (Math.max(0, nowMb - (baseMb ?? nowMb)) / 1024).toFixed(1) }));
          }
        }

        if (outcome === "success" && ok === 0) {
          outcome = "error";
          if (aliveRef.current && lastError) toast("error", String(lastError));
        }

        // the cursor only advances past the last regular launch that really started; failed games stay in retry and go first
        if (lastRegularSuccessKey && isLatest()) {
          const current = useStore.getState().settings.labLast;
          // do not overwrite a reset made after this batch started
          if (current === batchSettings.labLast) setSettings({ labLast: lastRegularSuccessKey });
        }

        await syncRunning();
        if (outcome === "success" && stopped()) outcome = "cancel";
        if (outcome === "success") {
          const lateGuard = useStore.getState().guard;
          if (lateGuard && lateGuard.at >= startedAt) outcome = "guard";
        }
        if (outcome === "success" && aliveRef.current) toast("ok", t("toast.labDone", { n: ok }));
      } finally {
        if (activeLabCycle === cycle) activeLabCycle = null;
        if (cycleRef.current === cycle) cycleRef.current = null;
        if (aliveRef.current) setProg(null);
        resolveDone();
      }
    } finally {
      busyRef.current = false;
      if (aliveRef.current) setLaunching(false);
    }
  };

  const go = () => {
    if (busyRef.current) return;
    setCountInput(String(n));
    // many decoys put real load on Discord: ask once more
    if (n >= LAB_CONFIRM_FROM && !armed) {
      setArmed(true);
      if (armTimer.current) clearTimeout(armTimer.current);
      armTimer.current = setTimeout(() => setArmed(false), 6000);
      return;
    }
    setArmed(false);
    if (armTimer.current) clearTimeout(armTimer.current);
    void launchAll();
  };

  const stopAll = async () => {
    try {
      await stopAllDecoys();
      await syncRunning();
      toast("info", t("toast.allStopped"));
    } catch (e) {
      await syncRunning();
      toast("error", String(e));
    }
  };

  return (
    <section className="page">
      <div className="page-head">
        <h1>{t("lab.title")}</h1>
        <p>{t("lab.subtitle")}</p>
      </div>

      <div className="panel lab">
        <h3>{t("lab.eligible", { n: eligible.length })}</h3>
        <Row title={t("lab.count")} desc={t("lab.count.desc", { n: settings.minutes })}>
          <div className="stepper">
            <button onClick={() => setCountInput(String(Math.max(1, n - Math.max(1, Math.round(n / 10)))))} disabled={busy}>−</button>
            <input
              className="num"
              type="number"
              min={1}
              max={max}
              value={countInput}
              disabled={busy}
              onChange={(e) => setCountInput(e.target.value)}
              onBlur={() => setCountInput(String(n))}
              aria-label={t("lab.count")}
            />
            <button onClick={() => setCountInput(String(Math.min(max, n + Math.max(1, Math.round(n / 10)))))} disabled={busy}>+</button>
          </div>
        </Row>
        <Row
          title={t("lab.progress", { done: doneBefore, total: alpha.length })}
          desc={nextGame ? t("lab.next", { name: nextGame.name }) : ""}
        >
          <button
            className="btn ghost sm"
            onClick={() => {
              // Invalidate any in-flight batch before clearing the shared cursor/retry state. A first batch has
              // batchSettings.labLast === "", so without this it could still pass its "cursor unchanged" guard
              // after the reset and write its old labLast back.
              cancelActiveLab();
              labBatchSeq++;
              // "Start over" also clears the bounded retry policy, not just the alphabetical cursor.
              labRetryAttempts.clear();
              labParked.clear();
              labRetryCursor = 0;
              setSettings({ labLast: "", labRetry: [] });
            }}
            disabled={busy || !canReset}
          >
            {t("lab.reset")}
          </button>
        </Row>
        <div className="lab-presets">
          {LAB_PRESETS.filter((p) => p < max).map((p) => (
            <button key={p} className={"chip" + (n === p ? " on" : "")} onClick={() => setCountInput(String(p))} disabled={busy}>{p.toLocaleString(lang)}</button>
          ))}
          <button className={"chip" + (n === max ? " on" : "")} onClick={() => setCountInput(String(max))} disabled={busy || !max}>{t("lab.all", { n: max })}</button>
        </div>

        <div className={"lab-estimate" + (danger ? " bad" : caution ? " hot" : "")}>
          <I.warn size={15} />
          <div>
            <div>{t("lab.estimate", { n, ram: fmtRam(n * MB_PER_DECOY) })}</div>
            {caution && <div className="lab-risk">{danger ? t("lab.risk.high") : t("lab.risk.mid")}</div>}
            {discordMb != null && discordMb > 0 && <div className="lab-risk">{t("lab.discordRam", { gb: (discordMb / 1024).toFixed(1) })}</div>}
          </div>
        </div>

        {prog ? (
          <div className="lab-prog">
            <div
              className="bar"
              role="progressbar"
              aria-label={t("lab.progress", { done: prog.done, total: prog.total })}
              aria-valuemin={0}
              aria-valuemax={prog.total}
              aria-valuenow={prog.done}
              aria-valuetext={t("lab.launching", { done: prog.done, total: prog.total })}
            ><i style={{ width: `${(prog.done / prog.total) * 100}%` }} /></div>
            <div className="lab-prog-row">
              <span>{t("lab.launching", { done: prog.done, total: prog.total })}</span>
              <button className="btn ghost sm" onClick={() => cancelActiveLab()}>{t("lab.cancel")}</button>
            </div>
          </div>
        ) : (
          <button className={"btn big lab-go " + (armed || danger ? "danger" : "primary")} onClick={go} disabled={busy || !max}>
            <I.play size={14} />{launching ? t("detail.starting") : armed ? t("lab.confirm", { n }) : t("lab.launch", { n })}
          </button>
        )}
        <p className="lab-warn">{t("lab.warn")}</p>

        <Row title={t("lab.unlock", { max: LAB_SAFE_MAX })} desc={t("lab.unlock.desc")}>
          <Toggle
            label={t("lab.unlock", { max: LAB_SAFE_MAX })}
            on={settings.labUnlocked}
            onChange={(v) => {
              setSettings({ labUnlocked: v });
              if (!v) {
                setCountInput((cur) => {
                  const parsed = cur.trim() === "" ? NaN : Number(cur);
                  return Number.isFinite(parsed) && parsed > LAB_SAFE_MAX ? String(LAB_SAFE_MAX) : cur;
                });
              }
            }}
          />
        </Row>
      </div>

      <div className="lab-foot">
        {(running.length > 0 || busy) && (
          <button className="btn danger" onClick={stopAll}>
            <I.stop size={13} />{t("running.stopAll")}{running.length > 0 && <> · {running.length.toLocaleString(lang)}</>}
          </button>
        )}
        <button
          className="btn ghost"
          onClick={() => {
            setSecret(false);
            setView("settings");
            toast("info", t("toast.labHidden"));
          }}
        >
          {t("lab.hide")}
        </button>
      </div>
    </section>
  );
}

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button className={"toggle" + (on ? " on" : "")} onClick={() => onChange(!on)} role="switch" aria-checked={on} aria-label={label}>
      <span />
    </button>
  );
}

function Row({ title, desc, children }: { title: string; desc?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="set-row">
      <div>
        <div className="set-title">{title}</div>
        {desc && <div className="set-desc">{desc}</div>}
      </div>
      <div>{children}</div>
    </div>
  );
}

export function SettingsView() {
  const t = useT();
  const { settings, setSettings, refreshGames, refreshing, fetchedMs, games, running, lang, setLang, update, checkUpdate, downloadUpdate, installUpdate, toast } = useStore();
  const [info, setInfo] = useState<{ version: string; portable: boolean; dataDir: string } | null>(null);
  useEffect(() => {
    api.appInfo().then(setInfo).catch(() => {});
  }, []);

  const updateStatus =
    update.status === "checking" ? t("update.checking")
    : update.status === "uptodate" ? t("update.uptodate")
    : update.status === "available" ? t("update.available", { v: update.version ?? "" })
    : update.status === "downloading" ? t("update.downloading", { v: update.version ?? "", p: "" }).replace(/\s*[%٪％]/, "").trim()
    : update.status === "ready" ? t("update.ready", { v: update.version ?? "" })
    : update.status === "installing" ? t("update.installing")
    : update.status === "error" ? t("update.error", { e: update.error ?? "" })
    : "";
  const updateBusy = update.status === "checking" || update.status === "downloading" || update.status === "installing";
  const progress = update.progress;
  const updatePercent =
    update.status !== "downloading" ? null
    : typeof progress === "number" && Number.isFinite(progress) ? Math.min(100, Math.max(0, Math.round(progress * 100)))
    : 0;
  const updateError =
    update.error && (update.status === "available" || update.status === "ready")
      ? t("update.error", { e: update.error })
      : "";
  const updateDesc = (
    <>
      {t("update.current", { v: info?.version ?? "…" })}
      {updateStatus && " · "}
      <span aria-live="polite" aria-atomic="true">{updateStatus}{updateError && <span className="set-warn"> · {updateError}</span>}</span>
      {updatePercent != null && (
        <>
          {" · "}
          <span
            className="set-percent"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={updatePercent}
            aria-label={t("update.downloading", { v: update.version ?? "", p: updatePercent })}
          >{updatePercent}%</span>
        </>
      )}
      {update.status === "ready" && running.length > 0 && (
        <> · <span className="set-warn">{t("update.running", { n: running.length })}</span></>
      )}
    </>
  );

  const openDataDir = async () => {
    if (!info) return;
    try {
      await api.openPath(info.dataDir);
    } catch (e) {
      toast("error", String(e));
    }
  };

  return (
    <section className="page">
      <div className="page-head">
        <h1>{t("settings.title")}</h1>
        <p>
          Decoy {info?.version ?? ""}
          {info?.portable && <span className="tag" style={{ marginInlineStart: 10 }}>{t("settings.portable")}</span>}
        </p>
      </div>

      <div className="panel">
        <h3>{t("settings.general")}</h3>
        <Row title={t("settings.language")} desc={t("settings.language.desc")}>
          <Select
            value={lang}
            onChange={setLang}
            searchPlaceholder={t("settings.language")}
            emptyText={t("lib.empty.title")}
            options={languages.map((l) => ({ value: l.code, label: l.name, hint: l.english && l.english !== l.name ? l.english : undefined }))}
          />
        </Row>
        <Row title={t("settings.updates")} desc={updateDesc}>
          <div className="set-actions">
            {(update.status === "available" || (update.status === "error" && update.version)) && (
              <button className="btn primary" onClick={() => void downloadUpdate()}>{t("update.download")}</button>
            )}
            {update.status === "ready" && (
              <button className="btn primary" onClick={() => void installUpdate()}><I.download size={16} />{t("update.restart")}</button>
            )}
            <button className="btn ghost" onClick={() => void checkUpdate(true)} disabled={updateBusy}>
              <span className={update.status === "checking" ? "spin" : ""}><I.refresh size={16} /></span>{t("settings.checkNow")}
            </button>
          </div>
        </Row>
        <Row title={t("settings.autoUpdate")} desc={t("settings.autoUpdate.desc")}>
          <Toggle label={t("settings.autoUpdate")} on={settings.autoUpdate} onChange={(v) => setSettings({ autoUpdate: v })} />
        </Row>
      </div>

      <div className="panel">
        <h3>{t("settings.stubs")}</h3>
        <Row title={t("settings.defaultTime")} desc={t("settings.defaultTime.desc")}>
          <div className="stepper">
            <button onClick={() => setSettings({ minutes: Math.max(1, settings.minutes - 1) })}>−</button>
            <span>{settings.minutes.toLocaleString(lang)}</span>
            <button onClick={() => setSettings({ minutes: Math.min(240, settings.minutes + 1) })}>+</button>
          </div>
        </Row>
        <Row title={t("settings.smartTimer")} desc={t("settings.smartTimer.desc")}>
          <Toggle label={t("settings.smartTimer")} on={settings.smartTimer} onChange={(v) => setSettings({ smartTimer: v })} />
        </Row>
        <Row title={t("settings.autoStop")} desc={t("settings.autoStop.desc")}>
          <Toggle label={t("settings.autoStop")} on={settings.autoStop} onChange={(v) => setSettings({ autoStop: v })} />
        </Row>
        <Row title={t("settings.notify")} desc={t("settings.notify.desc")}>
          <Toggle label={t("settings.notify")} on={settings.notify} onChange={(v) => setSettings({ notify: v })} />
        </Row>
        <Row title={t("settings.tray")} desc={t("settings.tray.desc")}>
          <Toggle label={t("settings.tray")} on={settings.closeToTray} onChange={(v) => setSettings({ closeToTray: v })} />
        </Row>
      </div>

      <div className="panel">
        <h3>{t("settings.db")}</h3>
        <Row
          title={t("settings.source")}
          desc={t("settings.source.desc", { n: games.length, date: fetchedMs ? new Date(fetchedMs).toLocaleString(lang) : "—" })}
        >
          <button className="btn ghost" onClick={refreshGames} disabled={refreshing}>
            <span className={refreshing ? "spin" : ""}><I.refresh size={16} /></span>{t("settings.refresh")}
          </button>
        </Row>
        <Row title={t("settings.showNoExe")} desc={t("settings.showNoExe.desc")}>
          <Toggle label={t("settings.showNoExe")} on={settings.showNoExe} onChange={(v) => setSettings({ showNoExe: v })} />
        </Row>
      </div>

      <div className="panel">
        <h3>{t("settings.files")}</h3>
        <Row title={t("settings.dataDir")} desc={info ? (info.portable ? t("settings.dataDir.portable") + " " : "") + info.dataDir : t("settings.dataDir.desc")}>
          <button className="btn ghost" onClick={openDataDir} disabled={!info}><I.folder size={16} />{t("settings.open")}</button>
        </Row>
      </div>

      <p className="legal">{t("settings.legal")}</p>
    </section>
  );
}
