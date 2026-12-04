import { useRef } from "react";
import { createPortal } from "react-dom";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { AnimatePresence, motion } from "framer-motion";
import { isRtl } from "../i18n-core";
import { useT } from "../i18n";
import { useStore, View } from "../store";
import { I } from "./ui";

export function TitleBar() {
  const t = useT();
  const w = "__TAURI_INTERNALS__" in window
    ? getCurrentWindow()
    : { minimize: () => {}, toggleMaximize: () => {}, close: () => {} };
  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="tb-brand" data-tauri-drag-region>
        <span className="tb-logo">D</span>
        <span data-tauri-drag-region>Decoy</span>
      </div>
      <div className="tb-btns">
        <button onClick={() => w.minimize()} aria-label={t("window.minimize")}><I.min size={15} /></button>
        <button onClick={() => w.toggleMaximize()} aria-label={t("window.maximize")}><I.max size={13} /></button>
        <button className="tb-close" onClick={() => w.close()} aria-label={t("window.close")}><I.close size={15} /></button>
      </div>
    </header>
  );
}

const NAV: { id: View; key: string; icon: (p: { size?: number }) => React.ReactNode }[] = [
  { id: "library", key: "nav.library", icon: I.library },
  { id: "favorites", key: "nav.favorites", icon: (p) => <I.star {...p} /> },
  { id: "running", key: "nav.running", icon: I.pulse },
  { id: "settings", key: "nav.settings", icon: I.settings },
];

const LAB: (typeof NAV)[number] = { id: "lab", key: "nav.lab", icon: I.flask };

export function Sidebar() {
  const t = useT();
  const { view, setView, running, discordUp, secret, setSecret, toast, lang } = useStore();
  const taps = useRef<number[]>([]);

  const open = (id: View) => {
    setView(id);
    // secret: 10 quick taps on Settings reveal the Lab tab
    if (id !== "settings") return;
    const now = Date.now();
    taps.current = [...taps.current.filter((x) => now - x < 3000), now];
    if (taps.current.length >= 10 && !secret) {
      taps.current = [];
      setSecret(true);
      toast("ok", useStore.getState().tr("toast.labUnlocked"));
    }
  };

  return (
    <nav className="sidebar">
      <div className="nav-list">
        {(secret ? [...NAV, LAB] : NAV).map((n) => (
          <button
            key={n.id}
            className={"nav-item" + (n.id === "lab" ? " lab" : "") + (view === n.id ? " active" : "")}
            onClick={() => open(n.id)}
            aria-current={view === n.id ? "page" : undefined}
          >
            {view === n.id && <motion.span layoutId="nav-pill" className="nav-pill" transition={{ type: "spring", stiffness: 600, damping: 44 }} />}
            <span className="nav-ico">{n.icon({ size: 17 })}</span>
            <span className="nav-label">{t(n.key)}</span>
            {n.id === "running" && running.length > 0 && <span className="nav-badge">{running.length.toLocaleString(lang)}</span>}
          </button>
        ))}
      </div>
      <div className={"dstatus " + (discordUp === null ? "" : discordUp ? "up" : "down")}>
        <span className="dstatus-ico"><I.gamepad size={16} /><i /></span>
        <span className="dstatus-text">
          <b>Discord</b>
          <small>{discordUp === null ? t("discord.checking") : discordUp ? t("discord.up") : t("discord.down")}</small>
        </span>
      </div>
    </nav>
  );
}

export function Toasts() {
  const t = useT();
  const { toasts, dismissToast, lang } = useStore();
  const exitX = isRtl(lang) ? -30 : 30;
  // Portaled out of .app so an open dialog's inert app does not disable the live region or its buttons.
  return createPortal(
    <div className="toasts" aria-live="polite" aria-relevant="additions text">
      <AnimatePresence>
        {toasts.map((x) => (
          <motion.div
            key={x.id}
            className={"toast " + x.kind}
            role={x.kind === "error" ? "alert" : undefined}
            aria-atomic="true"
            initial={{ opacity: 0, y: 12, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, x: exitX }}
            transition={{ type: "spring", stiffness: 500, damping: 36 }}
            onClick={() => dismissToast(x.id)}
          >
            <span className="toast-ico">{x.kind === "error" ? <I.warn size={14} /> : <I.check size={14} />}</span>
            <span>{x.text}</span>
            <button
              className="toast-close"
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                dismissToast(x.id);
              }}
              aria-label={t("detail.close")}
            ><I.close size={12} /></button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>,
    document.body,
  );
}
