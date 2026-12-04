import { useEffect, useId, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { useT } from "../i18n";
import { I } from "./ui";

interface Option {
  value: string;
  label: string;
  /** Secondary text shown dimmed on the right and matched by the search (e.g. the English name). */
  hint?: string;
}

const SEARCH_FROM = 10; // show the search box when there are more options than this

/** Dropdown in the app's own style (the native <select> popup is drawn by the system and cannot be themed). */
export default function Select({
  value,
  options,
  onChange,
  label,
  searchPlaceholder = "Search",
  emptyText = "No matches",
}: {
  value: string;
  options: Option[];
  onChange: (v: string) => void;
  /** Accessible name of the picker. Defaults to the language setting, today's only caller. */
  label?: string;
  searchPlaceholder?: string;
  emptyText?: string;
}) {
  const t = useT();
  const name = label ?? t("settings.language");
  const baseId = useId();
  const listId = `${baseId}-listbox`;
  const labelId = `${baseId}-label`;
  const valueId = `${baseId}-value`;
  const optionId = (optionValue: string) => `${baseId}-option-${encodeURIComponent(optionValue)}`;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const blurTimer = useRef<number | null>(null);
  const current = options.find((o) => o.value === value);
  const searchable = options.length > SEARCH_FROM;

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => (o.label + " " + (o.hint ?? "") + " " + o.value).toLowerCase().includes(q));
  }, [options, query]);

  const clampedActive = shown.length ? Math.min(Math.max(0, active), shown.length - 1) : 0;
  const activeId = open && shown[clampedActive] ? optionId(shown[clampedActive].value) : undefined;

  useEffect(() => {
    setActive((a) => (shown.length ? Math.min(Math.max(0, a), shown.length - 1) : 0));
  }, [shown.length]);

  useEffect(() => {
    return () => {
      if (blurTimer.current !== null) window.clearTimeout(blurTimer.current);
    };
  }, []);

  useEffect(() => {
    if (blurTimer.current !== null) {
      window.clearTimeout(blurTimer.current);
      blurTimer.current = null;
    }
    if (!open) return;
    setQuery("");
    setActive(Math.max(0, options.findIndex((o) => o.value === value)));
    const away = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // keep the highlighted row visible while moving with the arrow keys / after the list opens
  useEffect(() => {
    if (!open) return;
    list.current?.querySelector<HTMLElement>(".sel-opt.active")?.scrollIntoView({ block: "nearest" });
  }, [open, active, shown]);

  const pick = (v: string) => {
    onChange(v);
    setOpen(false);
    trigger.current?.focus();
  };

  const onKey = (e: React.KeyboardEvent) => {
    const typing = (e.target as HTMLElement).tagName === "INPUT";
    if (!open) {
      if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(e.key)) {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!shown.length) return;
      setActive((a) => Math.min(shown.length - 1, Math.max(0, a) + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!shown.length) return;
      setActive((a) => Math.max(0, Math.min(shown.length - 1, a) - 1));
    } else if (e.key === "Enter" || (e.key === " " && !typing)) {
      e.preventDefault();
      if (shown[clampedActive]) pick(shown[clampedActive].value);
    }
  };

  return (
    <div
      className="sel"
      ref={root}
      onKeyDown={onKey}
      onBlur={(e) => {
        const next = e.relatedTarget as Node | null;
        if (next && root.current?.contains(next)) return;
        // Focus can land on <body> when a non-focusable part of the menu receives a click.
        // Let the click finish, then close only if focus really left the widget; otherwise
        // the menu would stay open with Escape unreachable.
        if (blurTimer.current !== null) window.clearTimeout(blurTimer.current);
        blurTimer.current = window.setTimeout(() => {
          blurTimer.current = null;
          const active = document.activeElement;
          if (active && root.current?.contains(active)) return;
          setOpen(false);
        }, 0);
      }}
    >
      <span id={labelId} className="sr-only">{name}</span>
      <button
        ref={trigger}
        className={"sel-btn" + (open ? " open" : "")}
        onClick={() => setOpen((o) => !o)}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeId}
        aria-labelledby={`${labelId} ${valueId}`}
      >
        <span id={valueId}>{current?.label ?? value}</span>
        <span className="sel-chev"><I.chevron size={14} /></span>
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            className="sel-menu"
            initial={{ opacity: 0, y: -6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.12 }}
            onMouseDown={(e) => {
              // Clicking the menu's own padding must not blur the control and close it.
              if (e.target === e.currentTarget) e.preventDefault();
            }}
          >
            {searchable && (
              <div
                className="sel-search"
                onMouseDown={(e) => {
                  // Same for the search icon and padding; the input itself keeps native focus handling.
                  if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
                }}
              >
                <I.search size={14} />
                <input
                  autoFocus
                  role="searchbox"
                  aria-controls={listId}
                  aria-autocomplete="list"
                  aria-activedescendant={activeId}
                  aria-labelledby={labelId}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setActive(0);
                  }}
                  placeholder={searchPlaceholder}
                  spellCheck={false}
                  autoComplete="off"
                />
              </div>
            )}
            <ul
              ref={list}
              id={listId}
              role="listbox"
              aria-labelledby={labelId}
              className="sel-list"
              onMouseDown={(e) => {
                // Clicking or dragging the list's scrollbar must not blur the search input and close the menu.
                if (e.target === e.currentTarget) e.preventDefault();
              }}
            >
              {shown.map((o, i) => (
                <li
                  key={o.value}
                  id={optionId(o.value)}
                  role="option"
                  aria-selected={o.value === value}
                  className={"sel-opt" + (i === clampedActive ? " active" : "") + (o.value === value ? " chosen" : "")}
                  onMouseEnter={() => setActive(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(o.value)}
                >
                  <span className="sel-opt-label">{o.label}</span>
                  {o.hint ? <span className="sel-opt-hint">{o.hint}</span> : null}
                  {o.value === value && <I.check size={14} />}
                </li>
              ))}
            </ul>
            {shown.length === 0 && (
              <div
                className="sel-empty"
                role="status"
                onMouseDown={(e) => e.preventDefault()}
              >{emptyText}</div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
