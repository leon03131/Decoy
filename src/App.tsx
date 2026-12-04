import { useEffect } from "react";
import { AnimatePresence, MotionConfig } from "framer-motion";
import { api, onAppEvent } from "./api";
import { isRtl, loadLanguage } from "./i18n-core";
import { noteStopSettled, noteStopStarted, useStore } from "./store";
import { Sidebar, TitleBar, Toasts } from "./components/Shell";
import Library from "./components/Library";
import DetailPanel from "./components/DetailPanel";
import UpdateBanner from "./components/UpdateBanner";
import { LabView, RunningView, SettingsView } from "./components/Views";

export default function App() {
  const { view, selectedId, select, lang, langRev } = useStore();

  // the language saved from the last run is not loaded yet (only en/ru ship in the main bundle)
  useEffect(() => {
    let cancelled = false;
    const start = useStore.getState().lang;
    void loadLanguage(start)
      .then(() => {
        if (!cancelled) useStore.setState((s) => ({ langRev: s.langRev + 1 }));
      })
      .catch(() => {
        if (cancelled) return;
        const s = useStore.getState();
        if (s.lang !== start) return; // the user already picked another language while this one was loading
        const text = s.tr("toast.langError", { lang: start });
        s.toast("error", text === "toast.langError" ? `Could not switch the language to ${start}` : text);
        // Fall back to English for this session only; keep the preferred language persisted for the next start.
        if (start !== "en")
          useStore.setState((cur) =>
            cur.lang === start ? { lang: "en", preferredLang: start, langRev: cur.langRev + 1 } : {},
          );
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // keep <html lang/dir> in sync with the chosen language
  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = isRtl(lang) ? "rtl" : "ltr";
    const tr = useStore.getState().tr;
    api.setTrayLabels(tr("tray.show"), tr("tray.stop"), tr("tray.quit")).catch(() => {});
  }, [lang, langRev]);

  useEffect(() => {
    let disposed = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let progressTimer: ReturnType<typeof setTimeout> | null = null;
    let lastProgressAt = 0;
    let pendingProgress: { value: number | undefined } | null = null;

    // update-progress can fire for every chunk. Coalesce it, but write a final 100% immediately.
    const flushProgress = () => {
      progressTimer = null;
      const next = pendingProgress;
      pendingProgress = null;
      if (!next || disposed) return;
      const cur = useStore.getState().update;
      if (cur.status !== "downloading") return;
      lastProgressAt = Date.now();
      useStore.setState({ update: { ...cur, progress: next.value } });
    };
    const queueProgress = (value: number | undefined) => {
      pendingProgress = { value };
      if (value === 1) {
        if (progressTimer) {
          clearTimeout(progressTimer);
          progressTimer = null;
        }
        flushProgress();
        return;
      }
      const elapsed = Date.now() - lastProgressAt;
      if (elapsed >= 100) flushProgress();
      else if (!progressTimer) progressTimer = setTimeout(flushProgress, 100 - elapsed);
    };

    // Subscribe before the first loads/syncs so events that arrive early are not missed.
    const unsubs: Array<() => void> = [];
    const add = <T,>(event: string, handler: (payload: T) => void) => {
      unsubs.push(
        onAppEvent<T>(event, (payload) => {
          if (!disposed) handler(payload);
        }),
      );
    };
    let lastDone = 0;
    add<string>("run-finished", () => {
      // a batch can finish all at once: show the toast only once per few seconds
      const s = useStore.getState();
      if (Date.now() - lastDone > 5000) s.toast("ok", s.tr("toast.timeUp"));
      lastDone = Date.now();
      void s.syncRunning();
    });
    // Stop operations: `run-stopping` carries a unique id and repeats as a heartbeat; `run-stopped` names only
    // processes that are really gone (keyed per dead run, or "*" only when none survived) and never closes the
    // operation itself. The terminal is exactly one `run-stop-settled` with the same id, sent even when some
    // processes could not be stopped. The Lab releases its stop barrier on `run-stop-settled`, not on `run-stopped`.
    // This App-level subscription keeps the barrier alive across view unmounts.
    add<string>("run-stopping", (id) => {
      if (typeof id === "string" && id) noteStopStarted(id);
      void useStore.getState().syncRunning();
    });
    add<string>("run-stop-settled", (id) => {
      if (typeof id === "string" && id) noteStopSettled(id);
      void useStore.getState().syncRunning();
    });
    add<string>("run-stopped", () => {
      void useStore.getState().syncRunning();
    });
    add<string>("run-detected", () => {
      void useStore.getState().syncRunning();
    });
    add<{ memoryMb: number; growthMb: number }>("guard-tripped", (payload) => {
      if (!Number.isFinite(payload?.memoryMb) || !Number.isFinite(payload?.growthMb)) return;
      useStore.getState().tripGuard(payload);
    });
    add<{ downloaded: number; total: number | null }>("update-progress", (payload) => {
      if (typeof payload?.downloaded !== "number" || !Number.isFinite(payload.downloaded)) return;
      const total = payload.total;
      const ratio =
        typeof total === "number" && Number.isFinite(total) && total > 0
          ? Math.min(1, Math.max(0, payload.downloaded / total))
          : undefined;
      queueProgress(ratio);
    });

    void useStore.getState().loadGames();
    void useStore.getState().syncRunning();
    api.setCloseToTray(useStore.getState().settings.closeToTray).catch(() => {});

    const checkDiscord = () => {
      void api
        .discordRunning()
        .then((v) => {
          if (!disposed) useStore.getState().setDiscordUp(v);
        })
        .catch(() => {});
    };
    checkDiscord();
    const discordTimer = setInterval(checkDiscord, 10000);

    // with thousands of decoys running the list is large, so it is refreshed less often
    const pollRunning = () => {
      void useStore
        .getState()
        .syncRunning()
        .catch(() => {})
        .finally(() => {
          if (!disposed) schedulePoll();
        });
    };
    const schedulePoll = () => {
      if (disposed) return;
      pollTimer = setTimeout(pollRunning, useStore.getState().running.length > 300 ? 15000 : 4000);
    };
    schedulePoll();

    // updates: look shortly after start, then every 6 hours (the setting is read each time)
    const maybeCheck = () => {
      if (!disposed && useStore.getState().settings.autoUpdate) void useStore.getState().checkUpdate(false).catch(() => {});
    };
    const updateSoon = setTimeout(maybeCheck, 5000);
    const updateEvery = setInterval(maybeCheck, 6 * 3600 * 1000);

    let searchFocusTimer: ReturnType<typeof setTimeout> | null = null;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        useStore.getState().setView("library");
        if (searchFocusTimer) clearTimeout(searchFocusTimer);
        searchFocusTimer = setTimeout(() => {
          searchFocusTimer = null;
          document.getElementById("search")?.focus();
        }, 30);
      } else if (e.key === "Escape") select(null);
    };
    window.addEventListener("keydown", onKey);

    return () => {
      disposed = true;
      if (pollTimer) clearTimeout(pollTimer);
      if (progressTimer) clearTimeout(progressTimer);
      if (searchFocusTimer) clearTimeout(searchFocusTimer);
      clearInterval(discordTimer);
      clearTimeout(updateSoon);
      clearInterval(updateEvery);
      window.removeEventListener("keydown", onKey);
      for (const un of unsubs) un();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <MotionConfig reducedMotion="user">
      <div className="app">
        <TitleBar />
        <div className="body">
          <Sidebar />
          <main className="main">
            <UpdateBanner />
            {view === "library" && <Library />}
            {view === "favorites" && <Library favOnly />}
            {view === "running" && <RunningView />}
            {view === "settings" && <SettingsView />}
            {view === "lab" && <LabView />}
            <AnimatePresence>{selectedId && (view === "library" || view === "favorites" || view === "running") && <DetailPanel key={selectedId} gameId={selectedId} />}</AnimatePresence>
          </main>
        </div>
        <Toasts />
      </div>
    </MotionConfig>
  );
}
