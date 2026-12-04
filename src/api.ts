import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { mockInvoke, mockListen } from "./mock";

const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const invoke = <T>(cmd: string, args?: Record<string, unknown>): Promise<T> =>
  import.meta.env.DEV && !inTauri ? mockInvoke(cmd, args) : tauriInvoke<T>(cmd, args);

type Unlisten = () => void;

/**
 * Listens to a backend event through Tauri, or to the matching simulated event in the browser mock.
 * The returned unsubscribe is safe to call before the async Tauri registration has resolved.
 */
export function onAppEvent<T>(event: string, handler: (payload: T) => void): Unlisten {
  if (!inTauri) return import.meta.env.DEV ? mockListen(event, handler) : () => {};
  let unlisten: UnlistenFn | null = null;
  let disposed = false;
  try {
    void listen<T>(event, (e) => handler(e.payload))
      .then((un) => {
        if (disposed) un();
        else unlisten = un;
      })
      .catch(() => {});
  } catch {
    return () => {};
  }
  return () => {
    disposed = true;
    const un = unlisten;
    unlisten = null;
    un?.();
  };
}

interface Exe {
  name: string;
  launcher: boolean;
}

export interface Game {
  id: string;
  name: string;
  icon: string | null;
  cover: string | null;
  exes: Exe[];
}

export interface GamesPayload {
  games: Game[];
  fetchedMs: number;
  addedCount: number;
  gained: string[];
}

export interface RunInfo {
  key: string;
  gameId: string;
  gameName: string;
  exe: string;
  pid: number;
  startedMs: number;
  durationS: number;
  /** When the countdown began; null while a smart decoy is still waiting for Discord to notice it. */
  countingFromMs: number | null;
  /** Discord confirmed that it saw the decoy. */
  detected: boolean;
  /** The countdown waits for Discord's confirmation. */
  smart: boolean;
}

interface UpdateInfo {
  version: string;
  /** the files are already downloaded and verified */
  ready: boolean;
}

export const api = {
  getGames: () => invoke<GamesPayload>("get_games"),
  refreshGames: () => invoke<GamesPayload>("refresh_games"),
  /** private memory (MB) of all Discord processes together */
  discordMemory: () => invoke<number>("discord_memory"),
  checkUpdate: () => invoke<UpdateInfo | null>("check_update"),
  downloadUpdate: () => invoke<void>("download_update"),
  installUpdate: () => invoke<void>("install_update"),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  launch: (a: { gameId: string; gameName: string; exe: string; minutes: number; autoStop: boolean; notify: boolean; smart: boolean; notifyTitle: string; notifyBody: string }) =>
    invoke<RunInfo>("launch", a),
  stop: (key: string) => invoke<void>("stop", { key }),
  stopAll: () => invoke<void>("stop_all"),
  listRunning: () => invoke<RunInfo[]>("list_running"),
  discordRunning: () => invoke<boolean>("discord_running"),
  setCloseToTray: (value: boolean) => invoke<void>("set_close_to_tray", { value }),
  appInfo: () => invoke<{ version: string; portable: boolean; dataDir: string }>("app_info"),
  setTrayLabels: (show: string, stop: string, quit: string) => invoke<void>("set_tray_labels", { show, stop, quit }),
  openPath: (path: string) => invoke<void>("open_path", { path }),
  findInstalled: (exes: string[]) => invoke<string | null>("find_installed", { exes }),
};

export const iconUrl = (g: Pick<Game, "id" | "icon">, size = 128) =>
  g.icon ? `https://cdn.discordapp.com/app-icons/${g.id}/${g.icon}.png?size=${size}` : null;

export const coverUrl = (g: Pick<Game, "id" | "cover">, size = 512) =>
  g.cover ? `https://cdn.discordapp.com/app-icons/${g.id}/${g.cover}.png?size=${size}` : null;

/** Non-launcher executables first, they are the ones Discord watches for. */
export const sortedExes = (g: Game): Exe[] =>
  [...g.exes].sort((a, b) => Number(a.launcher) - Number(b.launcher));
