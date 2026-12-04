import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion, useIsPresent } from "framer-motion";
import { api, sortedExes } from "../api";
import { isRtl } from "../i18n-core";
import { useT } from "../i18n";
import { MAX_MINUTES, MIN_MINUTES, useStore } from "../store";
import { Cover, fmtTime, GameIcon, I, Ring, runClock, useNow } from "./ui";

// 16 is the default: quests ask for 15 minutes and Discord needs up to a minute to notice a new game; 0 = infinite
const PRESETS = [10, 16, 30, 60, 0];

const parseMinutes = (raw: string, fallback: number) => {
  const trimmed = raw.trim();
  if (trimmed === "") return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(MIN_MINUTES, Math.min(MAX_MINUTES, Math.round(parsed)));
};

// Ref-counted inert ownership: overlapping dialogs (or a dialog replaced during the exit animation)
// must not unlock the app while the newer one is still open.
const acquireAppInert = (app: HTMLElement) => {
  const depth = Number(app.dataset.modalDepth ?? 0);
  if (depth === 0) app.dataset.modalWasInert = app.hasAttribute("inert") ? "1" : "";
  app.dataset.modalDepth = String(depth + 1);
  app.setAttribute("inert", "");
};

const releaseAppInert = (app: HTMLElement) => {
  const depth = Math.max(0, Number(app.dataset.modalDepth ?? 1) - 1);
  if (depth > 0) {
    app.dataset.modalDepth = String(depth);
    return;
  }
  delete app.dataset.modalDepth;
  if (app.dataset.modalWasInert !== "1") app.removeAttribute("inert");
  delete app.dataset.modalWasInert;
};

export default function DetailPanel({ gameId }: { gameId: string }) {
  const t = useT();
  const { games, select, favorites, toggleFav, running, settings, lastExe, setLastExe, pushRecent, syncRunning, toast, lang } = useStore();
  const slide = isRtl(lang) ? -48 : 48; // the panel enters from the inline-end side
  const game = useMemo(() => games.find((g) => g.id === gameId), [games, gameId]);
  const exes = useMemo(() => (game ? sortedExes(game) : []), [game]);
  const gameIdKey = game?.id ?? null;
  const exeKey = useMemo(() => exes.map((e) => e.name).join("\u0000"), [exes]);
  const isPresent = useIsPresent();
  const present = !!game && isPresent;

  useEffect(() => {
    if (!game && isPresent) select(null);
  }, [game, isPresent, select]);

  const [exe, setExe] = useState<string>("");
  const [minutes, setMinutes] = useState(settings.minutes);
  const [minutesInput, setMinutesInput] = useState(String(settings.minutes));
  const [busy, setBusy] = useState(false);
  const [installed, setInstalled] = useState<string | null | undefined>(undefined);
  const now = useNow(1000);
  const installedReq = useRef(0);
  const lastGameId = useRef<string | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const titleId = useId();

  useEffect(() => {
    if (!game) {
      lastGameId.current = null;
      return;
    }
    const remembered = lastExe[game.id];
    const valid = (name: string) => exes.some((e) => e.name === name);
    if (lastGameId.current !== game.id) {
      lastGameId.current = game.id;
      setExe(exes.find((e) => e.name === remembered)?.name ?? exes[0]?.name ?? "");
      setMinutes(settings.minutes);
      setMinutesInput(String(settings.minutes));
    } else {
      setExe((prev) => (valid(prev) ? prev : exes.find((e) => e.name === remembered)?.name ?? exes[0]?.name ?? ""));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [game, exes]);

  useEffect(() => {
    if (!gameIdKey) return;
    const names = exeKey ? exeKey.split("\u0000") : [];
    const req = ++installedReq.current;
    setInstalled(undefined);
    if (!names.length) {
      setInstalled(null);
      return;
    }
    api
      .findInstalled(names)
      .then((path) => {
        if (installedReq.current === req) setInstalled(path);
      })
      .catch(() => {
        if (installedReq.current === req) setInstalled(null);
      });
    return () => {
      if (installedReq.current === req) installedReq.current++;
    };
  }, [gameIdKey, exeKey]);

  // Real modal: the panel is portaled to <body> so the fixed layer can cover the titlebar and sidebar,
  // and the app behind it is inert for as long as the dialog is present (released immediately on exit).
  useEffect(() => {
    if (!present) return;
    const root = panelRef.current;
    if (!root) return;
    const app = document.querySelector<HTMLElement>(".app");
    // Capture the invoker before inert blurs it: focus must return to that element when the dialog closes.
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let skipRestore = false;
    root.focus({ preventScroll: true });
    if (app) acquireAppInert(app);

    // The invoker can be gone (favorite removed, run stopped): focus a stable anchor instead of <body>.
    const focusFallback = () => {
      const search = document.getElementById("search");
      if (search instanceof HTMLElement) {
        search.focus({ preventScroll: true });
        return;
      }
      const nav = document.querySelector<HTMLElement>(".nav-item.active") ?? document.querySelector<HTMLElement>(".nav-item");
      nav?.focus({ preventScroll: true });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        // App's global Ctrl+K handler closes the dialog and moves focus to #search.
        skipRestore = true;
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        select(null);
        return;
      }
      if (e.key !== "Tab" || !root) return;
      const items = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.getAttribute("aria-hidden") !== "true");
      if (!items.length) {
        e.preventDefault();
        root.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      // A focused button can become disabled (e.g. Start while busy): keep Tab inside the dialog.
      if (!active || !items.includes(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      if (app) releaseAppInert(app);
      if (skipRestore) return;
      // Do not steal focus from a newer panel/tile during the exit animation or a view switch.
      const active = document.activeElement;
      const inside = active instanceof Node && root.contains(active);
      if (active && active !== document.body && active !== document.documentElement && !inside) return;
      if (previous && previous !== document.body && previous !== document.documentElement && document.contains(previous)) {
        previous.focus({ preventScroll: true });
        return;
      }
      focusFallback();
    };
  }, [select, present]);

  if (!game) return null;

  const fav = favorites.includes(game.id);
  const run =
    running.find((r) => r.gameId === game.id && r.exe === exe)
    ?? running.find((r) => r.gameId === game.id);
  const selectedExe = run?.exe ?? (exes.some((e) => e.name === exe) ? exe : exes[0]?.name ?? "");
  const clock = run ? runClock(run, now) : null;
  const left = clock?.left ?? 0;
  const elapsed = clock?.elapsed ?? 0;
  const progress = clock?.progress ?? 0;
  const waiting = clock?.phase === "waiting";
  const infinite = clock?.phase === "infinite";
  const done = clock?.phase === "done";
  const ringSeconds = waiting ? (clock?.waited ?? 0) : infinite ? elapsed : left;
  const longTime = ringSeconds >= 3600;
  const applyMinutes = (val: number) => {
    const clamped = Math.max(MIN_MINUTES, Math.min(MAX_MINUTES, Math.round(val)));
    setMinutes(clamped);
    setMinutesInput(String(clamped));
  };
  const shorter = Math.max(MIN_MINUTES, minutes - 1);
  const longer = Math.min(MAX_MINUTES, minutes + 1);

  const start = async () => {
    if (busy || !selectedExe) return;
    const mins = parseMinutes(minutesInput, minutes);
    applyMinutes(mins);
    setBusy(true);
    try {
      await api.launch({
        gameId: game.id,
        gameName: game.name,
        exe: selectedExe,
        minutes: mins,
        autoStop: settings.autoStop,
        notify: settings.notify,
        smart: settings.smartTimer,
        notifyTitle: t("notify.title"),
        notifyBody: mins === 0 ? "" : t("notify.body", { name: game.name, n: mins }),
      });
      setLastExe(game.id, selectedExe);
      pushRecent(game.id);
      await syncRunning();
      toast("ok", mins === 0 ? t("toast.launchedInf", { name: game.name }) : t("toast.launched", { name: game.name, n: mins }));
    } catch (e) {
      toast("error", String(e));
    } finally {
      setBusy(false);
    }
  };

  const halt = async () => {
    if (!run || busy) return;
    setBusy(true);
    try {
      await api.stop(run.key);
      toast("info", t("toast.stopped"));
    } catch (e) {
      toast("error", String(e));
    } finally {
      try {
        await syncRunning();
      } finally {
        setBusy(false);
      }
    }
  };

  const openInstalled = async () => {
    if (!installed) return;
    try {
      await api.openPath(installed);
    } catch (e) {
      toast("error", String(e));
    }
  };



  return createPortal(
    <>
      <motion.div
        className="scrim"
        aria-hidden="true"
        style={isPresent ? undefined : { pointerEvents: "none" }}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        onClick={isPresent ? () => select(null) : undefined}
      />
      <motion.aside
        className="detail"
        role="dialog"
        aria-modal="true"
        aria-hidden={!isPresent || undefined}
        aria-labelledby={titleId}
        tabIndex={-1}
        ref={panelRef}
        style={isPresent ? undefined : { pointerEvents: "none" }}
        initial={{ x: slide, opacity: 0 }}
        animate={{ x: 0, opacity: 1 }}
        exit={{ x: slide, opacity: 0 }}
        transition={{ type: "spring", stiffness: 520, damping: 42 }}
      >
        <div className="detail-cover">
          <Cover game={game} />
          <div className="detail-fade" />
          <div className="detail-top">
            <button className="icon-btn glass" onClick={() => toggleFav(game.id)} aria-label={`${fav ? t("detail.favorite") : t("lib.addFavorite")}: ${game.name}`} aria-pressed={fav} data-on={fav}><I.star size={16} filled={fav} /></button>
            <button className="icon-btn glass" onClick={() => select(null)} aria-label={t("detail.close")}><I.close size={16} /></button>
          </div>
        </div>

        <div className="detail-body">
          <div className="detail-title">
            <GameIcon game={game} size={56} radius={15} />
            <div>
              <h2 id={titleId}>{game.name}</h2>
              <div className="hero-sub">{t("detail.id", { id: game.id })}</div>
            </div>
          </div>

          {exes.length === 0 && (
            <div className="notice">
              <I.warn size={17} />
              <div>
                <b>{t("detail.noExe.title")}</b>
                <p>{t("detail.noExe.text")}</p>
              </div>
            </div>
          )}

          {exes.length > 0 && (
            <>
              <div className="field-label">{t("detail.process")}</div>
              <div className="exe-list" role="group" aria-label={t("detail.process")}>
                {exes.map((e) => (
                  <button
                    key={e.name}
                    className={"exe" + (selectedExe === e.name ? " on" : "")}
                    onClick={() => setExe(e.name)}
                    disabled={!!run}
                    aria-pressed={selectedExe === e.name}
                  >
                    <span className="radio" />
                    <span className="exe-name">{e.name}</span>
                    {e.launcher && <span className="tag">{t("tag.launcher")}</span>}
                  </button>
                ))}
              </div>

              {!run && (
                <>
                  <div className="field-label">
                    <span>{t("detail.duration")}</span>
                    <span className="field-hint">{t("detail.zeroInfinite")}</span>
                  </div>
                  <div className="presets" role="group" aria-label={t("detail.duration")}>
                    {PRESETS.map((m) => (
                      <button
                        key={m}
                        className={"chip" + (minutes === m ? " on" : "")}
                        onClick={() => applyMinutes(m)}
                        aria-pressed={minutes === m}
                        aria-label={m === 0 ? t("detail.infinite") : undefined}
                        title={m === 0 ? t("detail.infinite") : undefined}
                      >
                        {m === 0 ? "∞" : t("detail.minutes", { n: m })}
                      </button>
                    ))}
                    <div className="stepper">
                      <button
                        type="button"
                        aria-label={`${t("detail.duration")}: − ${shorter === 0 ? t("detail.infinite") : t("detail.minutes", { n: shorter })}`}
                        onClick={() => applyMinutes(shorter)}
                      >−</button>
                      <input
                        className="num"
                        type="number"
                        min={MIN_MINUTES}
                        max={MAX_MINUTES}
                        value={minutesInput}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setMinutesInput(raw);
                          const trimmed = raw.trim();
                          if (trimmed !== "") {
                            const parsed = Number(trimmed);
                            if (Number.isFinite(parsed)) {
                              setMinutes(Math.max(MIN_MINUTES, Math.min(MAX_MINUTES, Math.round(parsed))));
                            }
                          }
                        }}
                        onBlur={() => applyMinutes(parseMinutes(minutesInput, minutes))}
                        aria-label={t("detail.duration")}
                      />
                      <button
                        type="button"
                        aria-label={`${t("detail.duration")}: + ${t("detail.minutes", { n: longer })}`}
                        onClick={() => applyMinutes(longer)}
                      >+</button>
                    </div>
                  </div>
                </>
              )}
            </>
          )}

          {run && (
            <div className="run-box">
              <div className="run-exe">{run.exe} · PID {run.pid}</div>
              <Ring progress={progress} waiting={waiting} infinite={infinite}>
                {waiting ? (
                  <>
                    <div className={"ring-time" + (longTime ? " long" : "")}>{fmtTime(clock!.waited)}</div>
                    <div className="ring-cap">{t("detail.waiting")}</div>
                  </>
                ) : infinite ? (
                  <>
                    <div className={"ring-time" + (longTime ? " long" : "")}>{fmtTime(elapsed)}</div>
                    <div className="ring-cap">∞ · {t("detail.elapsed")}</div>
                  </>
                ) : (
                  <>
                    <div className={"ring-time" + (!done && longTime ? " long" : "")}>{done ? t("detail.done") : fmtTime(left)}</div>
                    <div className="ring-cap">{done ? t("detail.timeUp") : t("detail.left")}</div>
                  </>
                )}
              </Ring>
              {run.smart && (
                <div className={"detect-note" + (run.detected ? " ok" : "")}>
                  {waiting ? t("detail.waitingNote") : run.detected ? <><I.check size={13} />{t("detail.detected")}</> : t("detail.assumed")}
                </div>
              )}
              <div className="run-note">{done ? t("detail.noteDone") : t("detail.noteRunning")}</div>
            </div>
          )}

          {(run || exes.length > 0) && (
            <div className="actions">
              {run ? (
                <button className="btn danger big" onClick={halt} disabled={busy}><I.stop size={14} />{t("detail.stop")}</button>
              ) : (
                <button className="btn primary big" onClick={start} disabled={busy || !selectedExe}>
                  <I.play size={14} />{busy ? t("detail.starting") : t("detail.start")}
                </button>
              )}
              {installed && (
                <button className="btn ghost big" onClick={openInstalled}>
                  <I.folder size={16} />{t("detail.openFolder")}
                </button>
              )}
            </div>
          )}
          {exes.length > 0 && installed === undefined && <div className="hint">{t("detail.finding")}</div>}
          {exes.length > 0 && installed === null && <div className="hint">{t("detail.notInstalled")}</div>}
        </div>
      </motion.aside>
    </>,
    document.body,
  );
}
