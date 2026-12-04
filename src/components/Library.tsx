import { useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { isRtl } from "../i18n-core";
import { useT } from "../i18n";
import { IndexedGame, useStore } from "../store";
import { Cover, GameIcon, I } from "./ui";

const CARD_MIN = 232;
const GAP = 16;
const TILE_H = 188;
const LIST_H = 56;
const RECENT_MIN = 250;
const RECENT_GAP = 14;
const RECENT_MAX = 4;

function Fav({ id, name, on, tabIndex, onFocus }: { id: string; name: string; on: boolean; tabIndex: number; onFocus: () => void }) {
  const toggleFav = useStore((s) => s.toggleFav);
  const t = useT();
  return (
    <button
      className={"fav" + (on ? " on" : "")}
      type="button"
      tabIndex={tabIndex}
      onFocus={onFocus}
      onClick={(e) => {
        e.stopPropagation();
        onFocus();
        toggleFav(id);
      }}
      aria-label={`${on ? t("detail.favorite") : t("lib.addFavorite")}: ${name}`}
      aria-pressed={on}
    >
      <I.star size={15} filled={on} />
    </button>
  );
}

function Status({ game, live, id }: { game: IndexedGame; live: boolean; id?: string }) {
  const t = useT();
  if (live) return <span id={id} className="tag live"><i />{t("tag.live")}</span>;
  if (game.exes.length === 0) return <span id={id} className="tag off">{t("tag.noExe")}</span>;
  return <span id={id} className="tag">{t("tag.exeCount", { n: game.exes.length })}</span>;
}

type CardProps = {
  game: IndexedGame;
  tabIndex: number;
  favTabIndex: number;
  onFocus: () => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => void;
};

function Tile({ game, tabIndex, favTabIndex, onFocus, onKeyDown }: CardProps) {
  const { favorites, select, selectedId, running } = useStore();
  const live = running.some((r) => r.gameId === game.id);
  const statusId = useId();
  return (
    <div className={"tile" + (selectedId === game.id ? " selected" : "") + (game.exes.length ? "" : " dim")}>
      <button
        className="tile-open"
        type="button"
        data-game-id={game.id}
        tabIndex={tabIndex}
        onFocus={onFocus}
        onKeyDown={onKeyDown}
        onClick={() => {
          onFocus();
          select(game.id);
        }}
        aria-label={game.name}
        aria-describedby={statusId}
        aria-current={selectedId === game.id ? "true" : undefined}
      >
        <span className="tile-art">
          <Cover game={game} />
          <span className="tile-shade" />
        </span>
        <span className="tile-meta">
          <GameIcon game={game} size={32} radius={9} />
          <span className="tile-text">
            <span className="tile-name" title={game.name}>{game.name}</span>
            <Status game={game} live={live} id={statusId} />
          </span>
        </span>
      </button>
      <Fav id={game.id} name={game.name} on={favorites.includes(game.id)} tabIndex={favTabIndex} onFocus={onFocus} />
    </div>
  );
}

function Row({ game, tabIndex, favTabIndex, onFocus, onKeyDown }: CardProps) {
  const { favorites, select, selectedId, running } = useStore();
  const live = running.some((r) => r.gameId === game.id);
  const statusId = useId();
  const exeId = useId();
  const exe = game.exes[0]?.name;
  return (
    <div className={"lrow" + (selectedId === game.id ? " selected" : "") + (game.exes.length ? "" : " dim")}>
      <button
        className="lrow-open"
        type="button"
        data-game-id={game.id}
        tabIndex={tabIndex}
        onFocus={onFocus}
        onKeyDown={onKeyDown}
        onClick={() => {
          onFocus();
          select(game.id);
        }}
        aria-label={game.name}
        aria-describedby={exe ? `${statusId} ${exeId}` : statusId}
        aria-current={selectedId === game.id ? "true" : undefined}
      >
        <GameIcon game={game} size={36} radius={10} />
        <span className="lrow-name" title={game.name}>{game.name}</span>
        <span id={exeId} className="lrow-exe">{exe ?? "—"}</span>
        <Status game={game} live={live} id={statusId} />
      </button>
      <Fav id={game.id} name={game.name} on={favorites.includes(game.id)} tabIndex={favTabIndex} onFocus={onFocus} />
    </div>
  );
}

function HeroCard({ game }: { game: IndexedGame }) {
  const { select, selectedId, running } = useStore();
  const statusId = useId();
  return (
    <button
      className="hero-card"
      type="button"
      onClick={() => select(game.id)}
      aria-label={game.name}
      aria-describedby={statusId}
      aria-current={selectedId === game.id ? "true" : undefined}
    >
      <Cover game={game} />
      <span className="hero-shade" />
      <span className="hero-body">
        <GameIcon game={game} size={40} radius={11} />
        <span className="hero-text">
          <span className="hero-name">{game.name}</span>
          <Status game={game} live={running.some((r) => r.gameId === game.id)} id={statusId} />
        </span>
      </span>
    </button>
  );
}

function Recent({ ids, fallbackWidth }: { ids: string[]; fallbackWidth: number }) {
  const t = useT();
  const { games } = useStore();
  const rowRef = useRef<HTMLDivElement>(null);
  const [rowWidth, setRowWidth] = useState<number | null>(null);
  const byId = useMemo(() => new Map(games.map((g) => [g.id, g])), [games]);
  const available = useMemo(
    () => ids.map((id) => byId.get(id)).filter((g): g is IndexedGame => !!g).slice(0, RECENT_MAX),
    [ids, byId],
  );
  const hasItems = available.length > 0;

  useLayoutEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    const update = (w: number) => {
      if (w > 0) setRowWidth(w);
    };
    update(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.getBoundingClientRect().width;
      update(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasItems]);

  if (!hasItems) return null;
  const w = rowWidth ?? Math.max(0, fallbackWidth);
  const maxCols = Math.max(1, Math.min(RECENT_MAX, Math.floor((w + RECENT_GAP) / (RECENT_MIN + RECENT_GAP))));
  const list = available.slice(0, maxCols);
  return (
    <section className="recent">
      <h2 className="sec-title">{t("lib.recent")}</h2>
      <div className="recent-row" ref={rowRef}>
        {list.map((g) => <HeroCard key={g.id} game={g} />)}
      </div>
    </section>
  );
}

export default function Library({ favOnly = false }: { favOnly?: boolean }) {
  const t = useT();
  const { games, query, setQuery, favorites, recent, settings, setSettings, viewMode, setViewMode, loading, refreshing, refreshGames, fetchedMs, lang, selectedId } = useStore();
  const deferred = useDeferredValue(query);
  const [activeIdx, setActiveIdx] = useState(0);
  const [focusTick, setFocusTick] = useState(0);
  const pageTitleId = useId();
  const pendingFocus = useRef<string | null>(null);
  const pendingOrigin = useRef<HTMLElement | null>(null);
  const focusedCard = useRef<string | null>(null);
  const cancelPendingFocus = () => {
    pendingFocus.current = null;
    pendingOrigin.current = null;
  };

  const filtered = useMemo(() => {
    const q = deferred.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/) : [];
    const favSet = new Set(favorites);
    let list = games.filter((g) => {
      if (favOnly && !favSet.has(g.id)) return false;
      if (!settings.showNoExe && g.exes.length === 0 && !favSet.has(g.id)) return false;
      return tokens.every((t) => g.hay.includes(t));
    });
    if (q) {
      const rank = (g: IndexedGame) => (g.nameLc.startsWith(q) ? 0 : g.nameLc.includes(q) ? 1 : 2);
      list = list.map((g) => [rank(g), g] as const).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
    }
    return list;
  }, [games, deferred, favOnly, favorites, settings.showNoExe]);

  useEffect(() => {
    if (!filtered.length) {
      setActiveIdx(0);
      return;
    }
    const selected = selectedId ? filtered.findIndex((g) => g.id === selectedId) : -1;
    setActiveIdx((i) => (selected >= 0 ? selected : Math.min(Math.max(0, i), filtered.length - 1)));
  }, [filtered, selectedId]);

  const onCardFocus = (index: number) => {
    setActiveIdx(index);
    const g = filtered[index];
    if (g) focusedCard.current = g.id;
  };

  const favCount = useMemo(() => {
    const favSet = new Set(favorites);
    return games.reduce((n, g) => n + (favSet.has(g.id) ? 1 : 0), 0);
  }, [games, favorites]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollInRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(900);
  const [margin, setMargin] = useState(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const showRecent = !favOnly && !deferred.trim() && recent.length > 0 && !loading;
  useLayoutEffect(() => {
    // distance from the top of the scrollable content to the start of the virtual list
    const measure = () => setMargin((scrollInRef.current?.offsetTop ?? 0) + (listRef.current?.offsetTop ?? 0));
    measure();
    const ro = new ResizeObserver(measure);
    if (scrollInRef.current) ro.observe(scrollInRef.current);
    if (listRef.current) ro.observe(listRef.current);
    return () => ro.disconnect();
  }, [showRecent, width, loading, filtered.length, lang, viewMode, fetchedMs, deferred, favOnly]);

  const list = viewMode === "list";
  const inner = width - 64;
  const cols = list ? 1 : Math.max(1, Math.floor((inner + GAP) / (CARD_MIN + GAP)));
  const rows = Math.ceil(filtered.length / cols);
  const rowH = list ? LIST_H : TILE_H;
  const virt = useVirtualizer({
    count: rows,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowH + (list ? 4 : GAP),
    overscan: 5,
    scrollMargin: margin,
  });

  useEffect(() => {
    // locale changes and real layout offsets can move the list without changing its item count
    virt.measure();
  }, [virt, lang, viewMode, cols, rowH, margin, filtered.length]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [deferred, favOnly]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab" || e.key === "Escape" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k")) {
        cancelPendingFocus();
      }
    };
    const onPointer = (e: PointerEvent) => {
      cancelPendingFocus();
      if (!(e.target instanceof Node) || !listRef.current?.contains(e.target)) focusedCard.current = null;
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointer, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointer, true);
    };
  }, []);

  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      if (!listRef.current?.contains(e.target as Node)) {
        cancelPendingFocus();
        focusedCard.current = null;
      }
    };
    document.addEventListener("focusin", onFocusIn, true);
    return () => document.removeEventListener("focusin", onFocusIn, true);
  }, []);

  const findCard = (id: string) =>
    listRef.current?.querySelector<HTMLButtonElement>(`button[data-game-id="${CSS.escape(id)}"]`) ?? null;

  const focusCard = (raw: number) => {
    if (!filtered.length) return;
    const next = Math.max(0, Math.min(filtered.length - 1, raw));
    const id = filtered[next].id;
    setActiveIdx(next);
    virt.scrollToIndex(Math.floor(next / cols), { align: "auto" });
    const el = findCard(id);
    if (el) {
      cancelPendingFocus();
      el.focus({ preventScroll: true });
    } else {
      pendingFocus.current = id;
      pendingOrigin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setFocusTick((n) => n + 1);
    }
  };

  useEffect(() => {
    const id = pendingFocus.current;
    if (!id) return;
    let raf = 0;
    let tries = 0;
    const tryFocus = () => {
      if (pendingFocus.current !== id) return;
      const active = document.activeElement;
      const origin = pendingOrigin.current;
      if (!document.hasFocus() || (active && active !== document.body && active !== origin)) {
        cancelPendingFocus();
        return;
      }
      const el = findCard(id);
      if (el) {
        cancelPendingFocus();
        el.focus({ preventScroll: true });
        return;
      }
      if (tries++ < 20) {
        raf = requestAnimationFrame(tryFocus);
        return;
      }
      cancelPendingFocus();
      const fallback = listRef.current?.querySelector<HTMLButtonElement>("button[data-game-id]");
      if (fallback) {
        fallback.focus({ preventScroll: true });
        return;
      }
      document.getElementById("search")?.focus();
    };
    raf = requestAnimationFrame(tryFocus);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIdx, focusTick, filtered, cols, viewMode, margin]);

  useEffect(() => {
    const id = focusedCard.current;
    if (!id || filtered.some((g) => g.id === id)) return;
    const active = document.activeElement;
    const lost = !active || active === document.body || active === document.documentElement || !document.contains(active);
    if (!lost) {
      focusedCard.current = null;
      return;
    }
    focusedCard.current = null;
    if (!filtered.length) {
      document.getElementById("search")?.focus();
      return;
    }
    focusCard(activeIdx);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered, activeIdx]);

  const onCardKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = filtered.length - 1;
    if (last < 0) return;
    const rtl = isRtl(lang);
    const rowStart = Math.floor(index / cols) * cols;
    const rowEnd = Math.min(last, rowStart + cols - 1);
    let next: number | null = null;
    if (e.key === "ArrowRight") {
      next = list ? index + (rtl ? -1 : 1) : (rtl ? Math.max(index - 1, rowStart) : Math.min(index + 1, rowEnd));
    } else if (e.key === "ArrowLeft") {
      next = list ? index + (rtl ? 1 : -1) : (rtl ? Math.min(index + 1, rowEnd) : Math.max(index - 1, rowStart));
    } else if (e.key === "ArrowDown") {
      next = index + (list ? 1 : cols);
    } else if (e.key === "ArrowUp") {
      next = index - (list ? 1 : cols);
    } else if (e.key === "Home") {
      next = 0;
    } else if (e.key === "End") {
      next = last;
    } else {
      return;
    }
    e.preventDefault();
    if (next >= 0 && next <= last) focusCard(next);
  };

  const updated = fetchedMs ? new Date(fetchedMs).toLocaleString(lang, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—";

  const virtualItems = virt.getVirtualItems();
  const clampedActive = filtered.length ? Math.min(Math.max(0, activeIdx), filtered.length - 1) : 0;
  const startRow = virt.range?.startIndex ?? virtualItems[0]?.index ?? 0;
  const endRow = virt.range?.endIndex ?? virtualItems[virtualItems.length - 1]?.index ?? startRow;
  const activeRendered = virtualItems.some((v) => clampedActive >= v.index * cols && clampedActive < v.index * cols + cols);
  const activeVisible =
    activeRendered &&
    clampedActive >= startRow * cols &&
    clampedActive < (endRow + 1) * cols;
  const fallbackRow = virtualItems.some((v) => v.index === startRow) ? startRow : (virtualItems[0]?.index ?? 0);
  const fallbackIdx = filtered.length ? Math.min(fallbackRow * cols, filtered.length - 1) : 0;
  const rovingIdx = activeVisible ? clampedActive : fallbackIdx;

  return (
    <section className="library">
      <div className="scroll" ref={scrollRef} onWheelCapture={cancelPendingFocus}>
      <div className="topbar">
        <div className="search">
          <I.search size={17} />
          <input id="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("lib.search")} aria-label={t("lib.search")} spellCheck={false} autoComplete="off" />
          {query ? (
            <button className="clear" onClick={() => setQuery("")} aria-label={t("lib.clear")}><I.close size={14} /></button>
          ) : (
            <kbd>Ctrl K</kbd>
          )}
        </div>
        <div className="seg" role="group" aria-labelledby={pageTitleId}>
          <button className={!list ? "on" : ""} onClick={() => setViewMode("grid")} aria-label={t("lib.viewGrid")} title={t("lib.viewGrid")} aria-pressed={!list}><I.library size={16} /></button>
          <button className={list ? "on" : ""} onClick={() => setViewMode("list")} aria-label={t("lib.viewList")} title={t("lib.viewList")} aria-pressed={list}><I.list size={16} /></button>
        </div>
        <button className="icon-btn" onClick={refreshGames} disabled={refreshing} title={t("lib.refreshTitle", { date: updated })} aria-label={t("lib.refresh")}>
          <span className={refreshing ? "spin" : ""}><I.refresh size={16} /></span>
        </button>
      </div>

        <div className="scroll-in" ref={scrollInRef}>
          {!favOnly && (
            <header className="page-head">
              <h1 id={pageTitleId}>{t("lib.title")}</h1>
              <p>{loading ? t("lib.loading") : t("lib.subtitle", { n: games.filter((g) => g.exes.length).length, date: updated })}</p>
            </header>
          )}
          {favOnly && (
            <header className="page-head">
              <h1 id={pageTitleId}>{t("fav.title")}</h1>
              <p>{favCount ? t("fav.count", { n: favCount }) : t("fav.hint")}</p>
            </header>
          )}

          {showRecent && <Recent ids={recent} fallbackWidth={inner} />}

          <div className="sec-head">
            <h2 className="sec-title">{deferred.trim() ? t("lib.results") : favOnly ? t("lib.games") : t("lib.all")} <span>{loading ? "" : filtered.length.toLocaleString(lang)}</span></h2>
            <label className="check">
              <input type="checkbox" checked={settings.showNoExe} onChange={(e) => setSettings({ showNoExe: e.target.checked })} />
              <i />
              <span>{t("lib.showNoExe")}</span>
            </label>
          </div>

          {loading ? (
            <div className="skeleton-grid">{Array.from({ length: 12 }).map((_, i) => <div key={i} className="tile skeleton" />)}</div>
          ) : filtered.length === 0 ? (
            <div className="empty">
              <div className="empty-ico"><I.search size={26} /></div>
              <h3>{favOnly ? t("fav.empty.title") : t("lib.empty.title")}</h3>
              <p>{favOnly ? t("fav.empty.text") : t("lib.empty.text")}</p>
            </div>
          ) : (
            <div ref={listRef} style={{ height: virt.getTotalSize(), position: "relative" }}>
              {virtualItems.map((vr) => (
                <div
                  key={vr.key}
                  className="vrow"
                  style={{ transform: `translateY(${vr.start - margin}px)`, height: rowH, gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gap: GAP }}
                >
                  {filtered.slice(vr.index * cols, vr.index * cols + cols).map((g, j) => {
                    const index = vr.index * cols + j;
                    const active = index === rovingIdx;
                    return list ? (
                      <Row
                        key={g.id}
                        game={g}
                        tabIndex={active ? 0 : -1}
                        favTabIndex={active ? 0 : -1}
                        onFocus={() => onCardFocus(index)}
                        onKeyDown={(e) => onCardKeyDown(e, index)}
                      />
                    ) : (
                      <Tile
                        key={g.id}
                        game={g}
                        tabIndex={active ? 0 : -1}
                        favTabIndex={active ? 0 : -1}
                        onFocus={() => onCardFocus(index)}
                        onKeyDown={(e) => onCardKeyDown(e, index)}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
