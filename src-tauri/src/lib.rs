use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_notification::NotificationExt;

mod update;

const STUB: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/stub.exe"));
const DETECTABLE_URL: &str = "https://discord.com/api/v9/applications/detectable";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// `FILE_ATTRIBUTE_REPARSE_POINT` marks a junction, symlink or mount point: never followed inside the stub folder.
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
/// How long a "smart" decoy waits for Discord to notice it before the countdown starts anyway.
const DETECT_TIMEOUT_MS: u64 = 90_000;
/// A stub that cannot create its window exits immediately. The run is registered before this check, so it only
/// decides the launch result; Discord's watcher and the file guard already see the process while it waits.
const POST_SPAWN_GRACE_MS: u64 = 75;
/// How long one stop waits for its process to die before keeping the run registered and reporting a failure.
const STOP_WAIT_MS: u64 = 2_000;
/// Stop All re-emits its `run-stopping` id at most this often while it is still working.
const STOP_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(3);
/// How close a process creation time must be to a launch time before a pid is trusted as that decoy.
const PROCESS_START_TOLERANCE_MS: u64 = 10_000;
/// A failed auto-stop is retried a few times with the same run identity, never in a tight loop.
const AUTO_STOP_RETRY_DELAY: Duration = Duration::from_secs(10);
const AUTO_STOP_RETRIES: u32 = 3;
/// Maximum catch-up read per log per poll.
const LOG_CATCHUP_MAX_BYTES: u64 = 4 * 1024 * 1024;
/// find_installed stops walking after this, so a card cannot hang on a huge/odd directory tree.
const FIND_SCAN_DEADLINE: Duration = Duration::from_secs(3);
/// Overall budget for retrying file cleanup in one stop/list/launch operation.
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);
/// Stop All waits this long for an in-flight launch to leave place/spawn, then relies on the epoch.
const STOP_ALL_OPS_TIMEOUT: Duration = Duration::from_secs(10);
/// The UI and the CLI share one duration range. `0` means no timer (runs until stopped).
const MIN_MINUTES: u64 = 0;
/// Overflow-safe upper bound (~1.9 years) so monotonic deadlines and JS millisecond math never overflow.
const MAX_MINUTES: u64 = 1_000_000;
const DEFAULT_MINUTES: u64 = 16;

// ---------------------------------------------------------------- types

#[derive(Serialize, Deserialize, Clone)]
struct Exe {
    name: String,
    launcher: bool,
}

#[derive(Serialize, Deserialize, Clone)]
struct Game {
    id: String,
    name: String,
    icon: Option<String>,
    #[serde(default)]
    cover: Option<String>,
    exes: Vec<Exe>,
}

#[derive(Deserialize)]
struct RawExe {
    name: String,
    os: String,
    #[serde(default)]
    is_launcher: bool,
}

#[derive(Deserialize)]
struct RawGame {
    id: String,
    name: String,
    icon_hash: Option<String>,
    cover_image_hash: Option<String>,
    #[serde(default)]
    executables: Vec<RawExe>,
}

/// Bump when the shape of the cached game list changes, so old caches are re-downloaded.
const CACHE_VERSION: u32 = 2;

#[derive(Serialize, Deserialize)]
struct Cache {
    #[serde(default)]
    version: u32,
    fetched_ms: u64,
    games: Vec<Game>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GamesPayload {
    games: Vec<Game>,
    fetched_ms: u64,
    added_count: usize,
    gained: Vec<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RunInfo {
    key: String,
    game_id: String,
    game_name: String,
    exe: String,
    pid: u32,
    started_ms: u64,
    duration_s: u64,
    /// When the countdown began. `None` while a smart decoy is still waiting for Discord to notice it.
    counting_from_ms: Option<u64>,
    /// Discord confirmed that it saw this decoy.
    detected: bool,
    /// The countdown waits for Discord's confirmation (read from Discord's local log).
    smart: bool,
}

struct Running {
    info: RunInfo,
    child: Child,
    /// the decoy exe on disk; removed again as soon as the process ends
    path: PathBuf,
    /// Lexical identity of that path (`path_key`): ASCII case folding, both separators, no verbatim prefix.
    path_key: String,
    /// Canonical long on-disk identity (`canonical_key`), when it could be resolved. The file guard accepts either
    /// this or the lexical key, so a run is not hidden by an 8.3 or differently written spelling.
    canonical_key: Option<String>,
    /// Stop epoch that this entry survived when a discarded launch could not be terminated; `None` for normal runs.
    survivor_of: Option<u64>,
    /// Complete path spellings Discord may report for this decoy (`decoy_needles`): the long on-disk path and, when
    /// the volume has one, its 8.3 form. Matching any of them is a full-path match.
    needles: Vec<String>,
    /// True while a countdown task is scheduled for this exact run; at most one task per run.
    timer: bool,
    /// When the countdown began, on the monotonic clock. `RunInfo::counting_from_ms` is the same moment as a
    /// wall-clock value for the UI; all timer arithmetic uses this field, so a system clock change cannot move a
    /// deadline.
    counting_since: Option<Instant>,
}

struct AppState {
    running: Mutex<HashMap<String, Running>>,
    /// Serializes placing a decoy file with removing it (and with registering a survivor), so a cleanup can never
    /// delete a file a new launch or survivor just made.
    stub_ops: Mutex<()>,
    /// Bumped whenever every decoy is stopped; a launch that began earlier is cancelled instead of slipping past it.
    stop_epoch: AtomicU64,
    /// Monotonic id source for stop operations (`run-stopping` / `run-stop-settled` pairing).
    stop_seq: AtomicU64,
    /// Launches that are between reading the stop epoch and being registered or fully discarded. Stop All waits for
    /// this to drain before deciding that nothing else can appear.
    launches: LaunchTracker,
    job: usize,
    close_to_tray: AtomicBool,
    /// Ensures shutdown `kill_all_bounded` runs once across tray Quit and `RunEvent::Exit`.
    shutdown_cleaned: AtomicBool,
    tray_items: Mutex<Option<[tauri::menu::MenuItem<tauri::Wry>; 3]>>,
}

/// Counts launches that are still deciding their outcome, and lets a stop wait (bounded) until none is left.
struct LaunchTracker {
    pending: Mutex<usize>,
    /// Signalled whenever `pending` reaches zero.
    idle: Condvar,
}

impl LaunchTracker {
    fn new() -> Self {
        Self {
            pending: Mutex::new(0),
            idle: Condvar::new(),
        }
    }

    /// Counts one launch. Keep the guard until the launch is registered, fully discarded (a survivor registration is
    /// part of the discard) or has returned an error — every early return drops it automatically.
    fn begin(&self) -> LaunchGuard<'_> {
        *lock(&self.pending) += 1;
        LaunchGuard { tracker: self }
    }

    /// Waits (bounded) until no launch is pending. `false` means launches were still pending after `timeout`.
    fn wait_idle(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut pending = lock(&self.pending);
        loop {
            if *pending == 0 {
                return true;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            let (guard, _) = self
                .idle
                .wait_timeout(pending, left)
                .unwrap_or_else(|e| e.into_inner());
            pending = guard;
        }
    }
}

/// RAII count of one launch (see [`LaunchTracker`]); dropping it always decrements, so no early return can leak it.
struct LaunchGuard<'a> {
    tracker: &'a LaunchTracker,
}

impl Drop for LaunchGuard<'_> {
    fn drop(&mut self) {
        let mut pending = lock(&self.tracker.pending);
        *pending = pending.saturating_sub(1);
        if *pending == 0 {
            self.tracker.idle.notify_all();
        }
    }
}

// ---------------------------------------------------------------- helpers

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn lock_timeout<'a, T>(mutex: &'a Mutex<T>, timeout: Duration) -> Option<MutexGuard<'a, T>> {
    let deadline = Instant::now() + timeout;
    loop {
        match mutex.try_lock() {
            Ok(guard) => return Some(guard),
            Err(std::sync::TryLockError::Poisoned(p)) => return Some(p.into_inner()),
            Err(std::sync::TryLockError::WouldBlock) => {
                if Instant::now() >= deadline {
                    return None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }
}

/// Dedicated heartbeat of one stop operation: it emits `run-stopping` with the same id immediately and then every
/// `STOP_HEARTBEAT_INTERVAL` from its own thread, so a stop that is blocked in a cleanup or a process wait still keeps
/// its id alive. No lock of ours is held while emitting; the stop operation calls [`StopHeartbeat::stop`] (or drops it)
/// and the thread ends immediately through the condition variable — no fixed shutdown delay.
struct StopHeartbeat {
    state: Arc<(Mutex<bool>, Condvar)>,
    handle: Option<JoinHandle<()>>,
}

impl StopHeartbeat {
    /// Emits the start marker and spawns the heartbeat thread. The closure is invoked with the id on each heartbeat.
    fn start(id: String, emit: impl Fn(&str) + Send + 'static) -> Self {
        emit(&id);
        let state = Arc::new((Mutex::new(false), Condvar::new()));
        let thread_state = Arc::clone(&state);
        let handle = std::thread::spawn(move || {
            let (lock, cv) = &*thread_state;
            loop {
                {
                    let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                    if *guard {
                        return;
                    }
                    let (guard, _) = cv
                        .wait_timeout(guard, STOP_HEARTBEAT_INTERVAL)
                        .unwrap_or_else(|e| e.into_inner());
                    if *guard {
                        return;
                    }
                }
                emit(&id);
            }
        });
        Self {
            state,
            handle: Some(handle),
        }
    }

    /// Stops and joins the heartbeat thread; returns as soon as the thread is gone (never waits a full interval).
    fn stop(&mut self) {
        let Some(handle) = self.handle.take() else {
            return;
        };
        {
            let (lock, cv) = &*self.state;
            *lock.lock().unwrap_or_else(|e| e.into_inner()) = true;
            cv.notify_all();
        }
        let _ = handle.join();
    }
}

impl Drop for StopHeartbeat {
    fn drop(&mut self) {
        self.stop();
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn last_error() -> u32 {
    unsafe { windows_sys::Win32::Foundation::GetLastError() }
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = (if z >= 0 { z } else { z - 146_096 }) / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m as u32, d as u32)
}

fn timestamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0) as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// `<data folder>\decoy.log` in portable mode, `%LOCALAPPDATA%\app.decoy.desktop\decoy.log` otherwise.
fn log_file() -> Option<&'static PathBuf> {
    static LOG: OnceLock<Option<PathBuf>> = OnceLock::new();
    LOG.get_or_init(|| {
        let dir = match portable_root() {
            Some(p) => p.clone(),
            None => PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("app.decoy.desktop"),
        };
        Some(dir.join("decoy.log"))
    })
    .as_ref()
}

static LOG_LOCK: Mutex<()> = Mutex::new(());

/// Minimal local error log. Nothing is sent anywhere and Discord log contents are never passed here.
pub(crate) fn log_error(message: &str) {
    let Some(path) = log_file() else { return };
    let _guard = lock(&LOG_LOCK);
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if fs::metadata(path)
        .map(|m| m.len() > 512 * 1024)
        .unwrap_or(false)
    {
        let old = path.with_extension("log.old");
        let _ = fs::remove_file(&old);
        let _ = fs::rename(path, &old);
    }
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(
            f,
            "[{}] {}",
            timestamp(),
            message.replace(['\r', '\n'], " ")
        );
    }
}

/// Async contexts must not block a runtime worker on file I/O, so the log write runs on a blocking thread.
async fn log_error_async(message: String) {
    let _ = tauri::async_runtime::spawn_blocking(move || log_error(&message)).await;
}

/// Portable mode: a file named `portable` or `portable.txt` next to decoy.exe keeps ALL data (game list, settings,
/// WebView cache) in `<exe folder>\data` instead of the user profile.
pub(crate) fn portable_root() -> Option<&'static PathBuf> {
    static ROOT: OnceLock<Option<PathBuf>> = OnceLock::new();
    ROOT.get_or_init(|| {
        let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
        ["portable", "portable.txt"]
            .iter()
            .any(|n| dir.join(n).is_file())
            .then(|| dir.join("data"))
    })
    .as_ref()
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = match portable_root() {
        Some(p) => p.clone(),
        None => app.path().app_local_data_dir().map_err(|e| e.to_string())?,
    };
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: String,
    portable: bool,
    data_dir: String,
}

#[tauri::command]
fn app_info(app: AppHandle) -> Result<AppInfo, String> {
    Ok(AppInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        portable: portable_root().is_some(),
        data_dir: data_dir(&app)?.to_string_lossy().to_string(),
    })
}

fn stubs_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("stubs"))
}

fn cache_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("games.json"))
}

fn read_cache(app: &AppHandle) -> Option<Cache> {
    let raw = fs::read(cache_path(app).ok()?).ok()?;
    let cache: Cache = serde_json::from_slice(&raw).ok()?;
    (cache.version == CACHE_VERSION).then_some(cache)
}

fn rel_path(exe: &str) -> Option<PathBuf> {
    let mut p = PathBuf::new();
    for part in exe.split(['/', '\\']) {
        // Win32 ignores trailing dots and spaces in a name, so "Game." and "Game" are one entry and ".stub." would
        // alias the protected master. Normalize before the component is interpreted or made safe.
        let part = part.trim().trim_end_matches(['.', ' ']);
        // "", "." and ".." (the last two collapse to "" here) are never components of a decoy path.
        if part.is_empty() || part == "." || part == ".." {
            continue;
        }
        let clean: String = part
            .chars()
            .map(|c| {
                if "<>:\"|?*".contains(c) || c.is_control() {
                    '_'
                } else {
                    c
                }
            })
            .collect();
        // A device name would make the file operations address a device instead of a file in the stub folder.
        if is_reserved_device(&clean) {
            return None;
        }
        p.push(clean);
    }
    if p.as_os_str().is_empty() {
        None
    } else {
        Some(p)
    }
}

/// Windows device names are reserved in every directory, with or without an extension ("NUL.txt" is still NUL), and
/// include the ISO-8859-1 superscript digits. Creating or launching such a name would address a device.
fn is_reserved_device(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    // the device is recognized by the part before the first dot
    let base = lower.split('.').next().unwrap_or("");
    if matches!(
        base,
        "con" | "prn" | "aux" | "nul" | "conin$" | "conout$" | "clock$"
    ) {
        return true;
    }
    let mut chars = base.chars();
    let prefix: String = chars.by_ref().take(3).collect();
    if prefix != "com" && prefix != "lpt" {
        return false;
    }
    matches!(chars.next(), Some(c) if matches!(c, '1'..='9' | '¹' | '²' | '³'))
        && chars.next().is_none()
}

fn hide_cmd(cmd: &mut Command) -> &mut Command {
    cmd.creation_flags(CREATE_NO_WINDOW)
}

/// Removes `\\?\` and `\\?\UNC\` prefixes anywhere in the text (a path may be embedded after `visibleGame=`), turning
/// `\\?\UNC\srv\share` into `\\srv\share`. A prefix is only recognized when it is not part of a run of escaped
/// backslashes (`\\\\?\\` must be unescaped first), so the callers may run this before and after collapsing. The `UNC`
/// part is matched case-insensitively.
fn strip_verbatim(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        let at_prefix = bytes[i] == b'\\'
            && i + 3 < bytes.len()
            && bytes[i + 1] == b'\\'
            && bytes[i + 2] == b'?'
            && bytes[i + 3] == b'\\'
            && (i == 0 || bytes[i - 1] != b'\\');
        if at_prefix {
            let rest = &text[i + 4..];
            if rest.len() >= 4 && rest.as_bytes()[..4].eq_ignore_ascii_case(b"unc\\") {
                out.push_str("\\\\");
                i += 8;
            } else {
                i += 4;
            }
            continue;
        }
        let ch = text[i..].chars().next().unwrap_or('\\');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Collapses escaped path separators (`\\` → `\`) without ever turning a UNC prefix into a single slash. A run of
/// backslashes that starts the text or immediately follows `visiblegame=` is the UNC prefix when it has two or more
/// backslashes (two plain or four escaped ones) and stays doubled; every other run collapses in pairs. Single
/// separators are kept, so both escaped (`C:\\Games`) and unescaped (`C:\Games`) log text work.
fn unescape_log_separators(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            let ch = text[i..].chars().next().unwrap_or('\\');
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        let start = i;
        while i < bytes.len() && bytes[i] == b'\\' {
            i += 1;
        }
        let run = i - start;
        let at_path_start = start == 0 || text[..start].ends_with("visiblegame=");
        let kept = if at_path_start && run >= 2 {
            2
        } else {
            run.div_ceil(2)
        };
        for _ in 0..kept {
            out.push('\\');
        }
    }
    out
}

/// One canonical form for matching Discord's log: ASCII-lowercase (the same rule everywhere; NTFS does not fold
/// Unicode lookalikes such as KELVIN SIGN), backslashes, escaped separators collapsed, verbatim prefixes removed. A UNC
/// path keeps its leading `\\`, at the text start and after `visibleGame=`. Anything the normalization cannot reproduce
/// (escaped/non-ASCII path forms) simply does not match and the smart timer falls back to its timeout.
fn normalize_log_line(line: &str) -> String {
    let text = line.to_ascii_lowercase().replace('/', "\\");
    let text = strip_verbatim(&text);
    strip_verbatim(&unescape_log_separators(&text))
}

/// True when `c` could continue a file name (so a full-path match must not end here).
fn is_name_char(c: char) -> bool {
    !c.is_ascii() || c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '~' | '$')
}

/// True when `haystack` contains `needle` as a **whole** path: neither neighbour may continue a name, so a needle for
/// `game.exe` never matches `game.exe2` and a glued prefix cannot match either.
fn contains_path(haystack: &str, needle: &str) -> bool {
    haystack.match_indices(needle).any(|(i, _)| {
        let before = haystack[..i].chars().next_back();
        let after = haystack[i + needle.len()..].chars().next();
        before.is_none_or(|c| !is_name_char(c)) && after.is_none_or(|c| !is_name_char(c))
    })
}

/// Path text with a verbatim prefix removed, both separators unified and trailing dots/spaces trimmed per component
/// (Win32 ignores those, so they are not part of a name). Case is preserved: see `canonical_key`.
fn identity_text(path: &Path) -> String {
    let text = strip_verbatim(&path.to_string_lossy().replace('/', "\\"));
    text.split('\\')
        .map(|part| part.trim_end_matches(['.', ' ']))
        .collect::<Vec<_>>()
        .join("\\")
}

/// Lexical identity used by the file guard and the `.stub` master check: the path text with a verbatim prefix
/// removed, separators unified and **ASCII** case folded only. NTFS ignores ASCII case, but its upcase table is not
/// Unicode lowercase (KELVIN SIGN and "k" are different names), so no Unicode folding is applied anywhere.
pub(crate) fn path_key(path: &Path) -> String {
    identity_text(path).to_ascii_lowercase()
}

/// Canonical identity of an existing decoy file: the long path Windows resolves for it (8.3 names expanded, verbatim
/// prefix removed) folded with **ASCII** case only. Used by the file guard and the image check before a pid is
/// terminated. `None` when the long form cannot be resolved; callers must then refuse to act instead of guessing.
pub(crate) fn canonical_key(path: &Path) -> Option<String> {
    long_path(path).map(|long| identity_text(&long).to_ascii_lowercase())
}

/// Long form of an existing path. `None` when Windows cannot resolve it (the API fails for a missing file).
pub(crate) fn long_path(path: &Path) -> Option<PathBuf> {
    use windows_sys::Win32::Storage::FileSystem::GetLongPathNameW;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut buf = vec![0u16; 32_768];
    let len =
        unsafe { GetLongPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) } as usize;
    (len > 0 && len < buf.len()).then(|| PathBuf::from(String::from_utf16_lossy(&buf[..len])))
}

/// 8.3 form of a path. Windows returns the input unchanged when the volume has no short names, so callers compare it
/// with the long form. `None` when the call fails.
fn short_path(path: &Path) -> Option<PathBuf> {
    use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut buf = vec![0u16; 32_768];
    let len =
        unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) } as usize;
    (len > 0 && len < buf.len()).then(|| PathBuf::from(String::from_utf16_lossy(&buf[..len])))
}

/// Complete path spellings Discord may report for this decoy: the long on-disk path and, when the volume exposes a
/// distinct 8.3 name, the short path. Every entry is a full path, so a match can only be this file — never another
/// Decoy instance or a real game that merely sits under a folder called `stubs`.
///
/// The needles are folded with ASCII case only, exactly like the log text (NTFS never folds Unicode lookalikes such as
/// KELVIN SIGN), and are matched as whole paths. If Discord writes the path in a form that does not survive that
/// normalization (escaped/non-ASCII path, an unexpected alias), nothing matches and a smart decoy falls back to its
/// detection timeout — it can never report a false detection.
fn decoy_needles(path: &Path) -> Vec<String> {
    let long = long_path(path).unwrap_or_else(|| path.to_path_buf());
    let mut out = vec![path_key(&long)];
    if let Some(short) = short_path(path) {
        let key = path_key(&short);
        if !out.contains(&key) {
            out.push(key);
        }
    }
    out
}

/// A reparse point (junction, symlink, mount point) inside the stub folder must never be followed.
fn is_reparse(meta: &fs::Metadata) -> bool {
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

/// True when `path` exists as a real directory and is not a junction/symlink/reparse point.
fn is_plain_dir(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.is_dir() && !is_reparse(&m))
        .unwrap_or(false)
}

/// Ensures `<data folder>\stubs` exists as a real directory and returns it.
///
/// The root itself is checked on every place/cleanup, not just its children: a junction planted at `stubs` would
/// redirect the decoy file, its launch and its later deletion into a foreign folder. The data folder above it is the
/// app's own storage (a user-redirected profile is legitimate), so it is not rejected for being a link.
fn ensure_stub_root(app: &AppHandle) -> Result<PathBuf, String> {
    let root = stubs_dir(app)?;
    match fs::symlink_metadata(&root) {
        Ok(m) if m.is_dir() && !is_reparse(&m) => Ok(root),
        Ok(_) => Err("Каталог заглушек указывает через ссылку".into()),
        Err(e) if e.kind() == ErrorKind::NotFound => {
            // only the last component is created here; `stubs_dir` already created the data folder
            match fs::create_dir(&root) {
                Ok(()) => {}
                Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
                Err(e) => return Err(format!("Не удалось создать каталог заглушек: {e}")),
            }
            // re-read: the new entry must be a plain directory, not something that appeared concurrently
            match fs::symlink_metadata(&root) {
                Ok(m) if m.is_dir() && !is_reparse(&m) => Ok(root),
                _ => Err("Некорректный каталог заглушек".into()),
            }
        }
        Err(e) => Err(format!("Не удалось создать каталог заглушек: {e}")),
    }
}

/// Creates `dir` below `root` one component at a time and refuses any existing reparse point, so a junction planted
/// in the stub folder cannot make a decoy — or its later cleanup — reach a file outside the root.
fn create_plain_dir(root: &Path, dir: &Path) -> Result<(), String> {
    // the root is checked first: `strip_prefix` below only proves the lexical relationship
    if !is_plain_dir(root) {
        return Err("Некорректный каталог заглушек".into());
    }
    let rel = dir
        .strip_prefix(root)
        .map_err(|_| "Некорректный путь заглушки".to_string())?;
    let mut cur = root.to_path_buf();
    for comp in rel.components() {
        cur.push(comp);
        match fs::symlink_metadata(&cur) {
            Ok(m) if m.is_dir() && !is_reparse(&m) => {}
            Ok(_) => return Err("Некорректный путь заглушки".into()),
            Err(e) if e.kind() == ErrorKind::NotFound => {
                if let Err(create) = fs::create_dir(&cur) {
                    // appeared meanwhile: accept only a real directory, never a link
                    if !is_plain_dir(&cur) {
                        return Err(if fs::symlink_metadata(&cur).is_ok() {
                            String::from("Некорректный путь заглушки")
                        } else {
                            format!("Не удалось создать каталог заглушки: {create}")
                        });
                    }
                }
            }
            Err(e) => return Err(format!("Не удалось создать каталог заглушки: {e}")),
        }
    }
    Ok(())
}

/// True while `root` and every component of `dir` below it are real directories. A component that is already gone
/// counts as safe (there is nothing left to remove there); a junction or symlink does not, because removing through
/// it would leave the stub root. The root itself is part of the check: a junction at `stubs` must not be followed.
fn plain_below_root(root: &Path, dir: &Path) -> bool {
    match fs::symlink_metadata(root) {
        Ok(m) => {
            if !m.is_dir() || is_reparse(&m) {
                return false;
            }
        }
        // the root is already gone: there is nothing left to delete through it
        Err(e) if e.kind() == ErrorKind::NotFound => return true,
        Err(_) => return false,
    }
    let Ok(rel) = dir.strip_prefix(root) else {
        return false;
    };
    let mut cur = root.to_path_buf();
    for comp in rel.components() {
        cur.push(comp);
        match fs::symlink_metadata(&cur) {
            Ok(m) if m.is_dir() && !is_reparse(&m) => {}
            Ok(_) => return false,
            Err(e) if e.kind() == ErrorKind::NotFound => return true,
            Err(_) => return false,
        }
    }
    true
}

// ---------------------------------------------------------------- job object / processes

fn assign_to_job(job: usize, child: &Child) -> Option<String> {
    use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
    if job == 0 {
        return None;
    }
    static WARNED: AtomicBool = AtomicBool::new(false);
    let ok = unsafe { AssignProcessToJobObject(job as _, child.as_raw_handle() as _) };
    if ok == 0 && !WARNED.swap(true, Ordering::Relaxed) {
        return Some(format!(
            "AssignProcessToJobObject({}): {}",
            child.id(),
            last_error()
        ));
    }
    None
}

fn make_job() -> usize {
    use windows_sys::Win32::System::JobObjects::*;
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            log_error("CreateJobObjectW failed");
            return 0;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
        {
            log_error(&format!("SetInformationJobObject failed: {}", last_error()));
        }
        job as usize
    }
}

/// All running processes as (pid, exe file name).
pub(crate) fn list_processes() -> Vec<(u32, String)> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::*;
    let mut out = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return out;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                out.push((
                    entry.th32ProcessID,
                    String::from_utf16_lossy(&entry.szExeFile[..len]),
                ));
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
    }
    out
}

/// Still running? A failed status query is not evidence of death, so an unreadable process is treated as alive:
/// it must stay registered (and keep its file) instead of being reported stopped.
fn child_alive(child: &mut Child) -> bool {
    !matches!(child.try_wait(), Ok(Some(_)))
}

fn wait_for_child(child: &mut Child, timeout_ms: u64) -> bool {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) => {}
            Err(_) => return false,
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Full executable path of an open process handle (`PROCESS_QUERY_LIMITED_INFORMATION`), or the Win32 error code
/// captured immediately before releasing the buffer.
pub(crate) fn process_image_path(
    handle: windows_sys::Win32::Foundation::HANDLE,
) -> Result<PathBuf, u32> {
    use windows_sys::Win32::System::Threading::QueryFullProcessImageNameW;
    let mut buf = vec![0u16; 32_768];
    let mut len = buf.len() as u32;
    // SAFETY: the handle is open for query access and `buf`/`len` describe its full capacity.
    let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
    if ok == 0 {
        return Err(last_error());
    }
    Ok(PathBuf::from(String::from_utf16_lossy(
        &buf[..len as usize],
    )))
}

/// Raw `ftCreationTime` ticks (100 ns intervals since 1601-01-01) of a process; `None` when it cannot be read.
pub(crate) fn process_start_time(handle: windows_sys::Win32::Foundation::HANDLE) -> Option<u64> {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::GetProcessTimes;
    let mut creation = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let mut exit = creation;
    let mut kernel = creation;
    let mut user = creation;
    // SAFETY: the handle is open for query access; all FILETIME pointers are valid for the call.
    let ok = unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) };
    (ok != 0).then_some(((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64)
}

/// Kills every process that was started from inside `dir`: decoys left behind by a crashed or killed Decoy, or by an
/// older version that had no watchdog. Only exes below the decoy folder are touched.
fn sweep_leftover_stubs(dir: &Path) -> usize {
    let mut prefix = canonical_key(dir).unwrap_or_else(|| path_key(dir));
    while prefix.ends_with('\\') {
        prefix.pop();
    }
    // Never let a short or root path match unrelated processes (and never a sibling like "stubs-old").
    if prefix.len() < 4 {
        return 0;
    }
    let prefix = format!("{prefix}\\");
    // Windows reports a *virtualised* path for apps with a redirected AppData (MSIX/sandboxed launchers), so an
    // installed copy also matches by its own folder name. A portable copy matches by its exact folder only.
    let by_name = portable_root()
        .is_none()
        .then_some("\\app.decoy.desktop\\stubs\\");
    let me = std::process::id();
    let mut killed = 0;
    for (pid, _) in list_processes() {
        if pid <= 4 || pid == me {
            continue;
        }
        if terminate_if_in_stubs(pid, &prefix, by_name) {
            killed += 1;
        }
    }
    killed
}

/// Opens the process once, checks its image and terminates that same handle (so a reused pid cannot be hit).
fn terminate_if_in_stubs(pid: u32, prefix: &str, by_name: Option<&str>) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };
    unsafe {
        let h = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
            0,
            pid,
        );
        if h.is_null() {
            return false;
        }
        let mut hit = false;
        if let Ok(image) = process_image_path(h) {
            let img = canonical_key(&image).unwrap_or_else(|| path_key(&image));
            hit = img.starts_with(prefix) || by_name.is_some_and(|n| img.contains(n));
        }
        if hit {
            if TerminateProcess(h, 1) == 0 {
                let err = last_error();
                if WaitForSingleObject(h, 0) == 0x102 {
                    log_error(&format!("sweep: TerminateProcess({pid}) failed: {err}"));
                }
                hit = false;
            } else {
                WaitForSingleObject(h, 2_000);
            }
        }
        CloseHandle(h);
        hit
    }
}

// ---------------------------------------------------------------- decoy files

/// Places the decoy exe at `path`. The first copy is written once as `.stub`; every decoy is a hard link to it, so
/// thousands of decoys cost no extra disk space or write time (falls back to copying where links are impossible).
///
/// The caller holds `stub_ops`, which serializes this with `cleanup_stub`. Nothing is trusted because of a name or a
/// previous session: an existing candidate and the shared master are read and compared with `STUB` every time, and a
/// directory, a symlink or a foreign/old exe is replaced, never launched. The read costs ~120 KB per launch, which is
/// accepted for the simplicity and soundness it buys.
fn place_stub(app: &AppHandle, path: &Path) -> Result<(), String> {
    let root = ensure_stub_root(app)?;
    if !path.starts_with(&root) {
        return Err("Некорректный путь заглушки".into());
    }
    let master = root.join(".stub");
    // One canonical identity: ".STUB", ".stub." and ".stub" are the same NTFS file, and copying it onto itself fails.
    if path_key(&master) == path_key(path) {
        return Err("Некорректное имя exe".into());
    }
    let parent = path.parent().ok_or("Некорректный путь заглушки")?;
    // One component at a time: an existing junction below the root is refused instead of followed.
    create_plain_dir(&root, parent)?;

    if is_stub_file(path) {
        return Ok(());
    }
    if fs::symlink_metadata(path).is_ok() {
        remove_stub_path(path)?;
    }
    if !is_stub_file(&master) {
        if fs::symlink_metadata(&master).is_ok() {
            remove_stub_path(&master)?;
        }
        fs::write(&master, STUB).map_err(|e| format!("Не удалось записать заглушку: {e}"))?;
    }
    if fs::hard_link(&master, path).is_err() {
        fs::copy(&master, path).map_err(|e| format!("Не удалось создать заглушку: {e}"))?;
    }
    Ok(())
}

/// True when `path` is exactly our stub: a regular file (never followed through a link) whose bytes equal `STUB`.
fn is_stub_file(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            meta.file_type().is_file()
                && !is_reparse(&meta)
                && meta.len() == STUB.len() as u64
                && fs::read(path)
                    .map(|bytes| bytes.as_slice() == STUB)
                    .unwrap_or(false)
        }
        Err(_) => false,
    }
}

/// Removes exactly `path`: a file, or an *empty* directory (also handles a directory symlink). Never recurses.
fn remove_stub_path(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => {
            if fs::remove_dir(path).is_ok() {
                Ok(())
            } else {
                Err(format!("Не удалось заменить {}: {e}", path.display()))
            }
        }
    }
}

/// Deletes a decoy exe (and any folders that became empty) once nothing is running from it any more.
fn cleanup_stub(
    app: &AppHandle,
    path: &Path,
    bounded: bool,
    deadline: Instant,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let wait = if bounded {
        Duration::ZERO
    } else {
        deadline.saturating_duration_since(Instant::now())
    };
    let Some(_ops) = lock_timeout(&state.stub_ops, wait) else {
        return Err("не удалось получить блокировку файловой очистки".into());
    };
    // `stubs_dir` is recomputed without creating anything: the checks below must use the current root, not one
    // remembered by a caller.
    let Ok(root) = stubs_dir(app) else {
        return Ok(());
    };
    // Refuse to delete through a link. `plain_below_root` checks the root itself as well: a junction planted at
    // `stubs` (rather than below it) must not redirect this deletion either.
    if !path.starts_with(&root) {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        if !plain_below_root(&root, parent) {
            return Err(format!(
                "путь заглушки проходит через ссылку: {}",
                path.display()
            ));
        }
    }

    // A live run registered at this file must keep it. A launch cannot insert while this holds `stub_ops`, and a
    // survivor registration takes the same lock, so no entry can appear behind this check. Ownership is accepted when
    // either identity matches: the lexical `path_key` (ASCII case, separators) or the canonical long path, which is
    // what makes an 8.3 or differently written spelling of the same file count as the owner.
    let key = path_key(path);
    let long_key = canonical_key(path);
    let mut last: Option<std::io::Error> = None;
    let mut removed = false;
    loop {
        {
            let map = lock(&state.running);
            let owned = map.values().any(|r| {
                r.path_key == key
                    || long_key
                        .as_ref()
                        .is_some_and(|long| r.canonical_key.as_ref() == Some(long))
            });
            if owned {
                return Ok(());
            }
        }
        match fs::remove_file(path) {
            Ok(()) => {
                removed = true;
                break;
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {
                removed = true;
                break;
            }
            Err(e) => {
                last = Some(e);
                if bounded || Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
    if !removed {
        let msg = last
            .map(|e| e.to_string())
            .unwrap_or_else(|| "неизвестная ошибка".into());
        return Err(format!("Не удалось удалить {}: {msg}", path.display()));
    }

    let mut dir = path.parent();
    while let Some(d) = dir {
        if d == root.as_path() || !d.starts_with(&root) {
            break;
        }
        match fs::symlink_metadata(d) {
            Ok(m) if m.is_dir() && !is_reparse(&m) => {}
            // never step over a junction: the empty parent above it is not ours to prune
            _ => break,
        }
        match fs::remove_dir(d) {
            Ok(()) => dir = d.parent(),
            Err(_) => break, // not empty yet: another decoy of this folder is still being removed
        }
    }
    if lock(&state.running).is_empty() {
        // last decoy gone: remove the shared copy and the folder too
        let master = root.join(".stub");
        match fs::remove_file(&master) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => log_error(&format!("remove {}: {e}", master.display())),
        }
        match fs::remove_dir(&root) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(_) => {} // still holds files of runs that are being cleaned up
        }
    }
    Ok(())
}

fn kill_child(child: &mut Child, pid: u32) -> Option<String> {
    match child.try_wait() {
        Ok(Some(_)) => None,
        Ok(None) => child
            .kill()
            .err()
            .map(|e| format!("не удалось остановить процесс {pid}: {e}")),
        Err(e) => {
            let _ = child.kill();
            Some(format!("не удалось проверить процесс {pid}: {e}"))
        }
    }
}

/// Ends the run's process: the child handle first, then a verified-by-image pid fallback when that handle cannot be
/// queried or used. A failed status query is never treated as death. `Err` means the process is still alive or could
/// not be proven dead, so the caller must keep it represented.
fn end_process(r: &mut Running, wait_ms: u64) -> Result<(), String> {
    match r.child.try_wait() {
        Ok(Some(_)) => return Ok(()),
        Ok(None) => {
            if let Err(e) = r.child.kill() {
                log_error(&format!("stop warning {}: {e}", r.info.pid));
            }
        }
        // A broken child handle says nothing about the process; the pid fallback below decides.
        Err(e) => log_error(&format!("stop warning {}: {e}", r.info.pid)),
    }
    if wait_for_child(&mut r.child, wait_ms) {
        return Ok(());
    }
    let Some(expected) = r.canonical_key.as_deref() else {
        // Without a canonical identity of our own file there is nothing safe to compare the pid's image with.
        return Err(format!("процесс {} не завершился", r.info.pid));
    };
    terminate_verified(r.info.pid, expected, r.info.started_ms, wait_ms)
}

/// `ftCreationTime` of a process, in milliseconds since the Unix epoch; `None` when it cannot be read.
fn process_creation_ms(h: windows_sys::Win32::Foundation::HANDLE) -> Option<u64> {
    let ticks = process_start_time(h)?;
    // FILETIME counts 100 ns intervals since 1601-01-01; the Unix epoch offset is 11644473600 s.
    let ms = (ticks as u128 / 10_000).saturating_sub(11_644_473_600_000u128);
    Some(ms.min(u64::MAX as u128) as u64)
}

/// Terminates the process with this pid only when both its image and its creation time prove it is the decoy that was
/// started at `started_ms`: the image must resolve to the same canonical long path as `expected`, and the process
/// creation time must be within `PROCESS_START_TOLERANCE_MS` of the launch. A reused pid never passes both, and when
/// any identity cannot be established nothing is killed. Waits up to `wait_ms` for the process to die.
fn terminate_verified(
    pid: u32,
    expected: &str,
    started_ms: u64,
    wait_ms: u64,
) -> Result<(), String> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };
    const WAIT_OBJECT_0: u32 = 0;
    unsafe {
        let h = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
            0,
            pid,
        );
        if h.is_null() {
            return Err(format!(
                "не удалось открыть процесс {pid}: {}",
                last_error()
            ));
        }
        let image = match process_image_path(h) {
            Ok(image) => image,
            Err(err) => {
                CloseHandle(h);
                return Err(format!("не удалось прочитать путь процесса {pid}: {err}"));
            }
        };
        let image_key = canonical_key(&image);
        if image_key.as_deref() != Some(expected) {
            CloseHandle(h);
            return Err(format!("процесс {pid} больше не является заглушкой"));
        }
        // Same image path is not enough: a recycled pid must also have been created around our launch time.
        let created = process_creation_ms(h);
        let same_start = created
            .is_some_and(|created| created.abs_diff(started_ms) <= PROCESS_START_TOLERANCE_MS);
        if !same_start {
            CloseHandle(h);
            return Err(format!("pid {pid} принадлежит другому процессу"));
        }
        if TerminateProcess(h, 1) == 0 {
            let err = last_error();
            // it may have exited between the checks and the call
            let dead = WaitForSingleObject(h, 0) == WAIT_OBJECT_0;
            CloseHandle(h);
            return if dead {
                Ok(())
            } else {
                Err(format!("не удалось остановить процесс {pid}: {err}"))
            };
        }
        let dead = WaitForSingleObject(h, wait_ms as u32) == WAIT_OBJECT_0;
        CloseHandle(h);
        if dead {
            Ok(())
        } else {
            Err(format!("процесс {pid} не завершился"))
        }
    }
}

/// Removes the decoy file of a run whose process is confirmed gone. A file that cannot be removed yet is only a
/// warning: the next start's sweep retries, and it says nothing about the process.
fn cleanup_run_file(app: &AppHandle, r: &Running, bounded: bool, deadline: Instant) {
    if let Err(e) = cleanup_stub(app, &r.path, bounded, deadline) {
        log_error(&format!("cleanup warning {}: {e}", r.path.display()));
    }
}

/// Kills `r` and waits for it to die, then removes its file. `Err` means the process is still alive, so the caller
/// must keep it represented; file-cleanup failures are warnings only.
fn end_run_until(
    app: &AppHandle,
    r: &mut Running,
    cleanup_deadline: Instant,
) -> Result<(), String> {
    end_process(r, STOP_WAIT_MS)?;
    cleanup_run_file(app, r, false, cleanup_deadline);
    Ok(())
}

/// Kills a run that was never registered (the launch was aborted before its insert) and removes its file. A process
/// that survives is not dropped: it is registered under a collision-free key, stays visible and stoppable, and gets
/// its own countdown task. `survivor_of` is the stop epoch the survivor is attributed to.
fn discard_run(app: &AppHandle, mut r: Running, setup: &TimerSetup, survivor_of: u64) {
    match end_run_until(app, &mut r, Instant::now() + CLEANUP_TIMEOUT) {
        Ok(()) => {}
        Err(e) => {
            log_error(&format!("launch: {e}"));
            register_survivor(app, r, setup, survivor_of);
        }
    }
}

fn take_running_if(app: &AppHandle, key: &str, pid: u32, started_ms: u64) -> Option<Running> {
    let state = app.state::<AppState>();
    let mut map = lock(&state.running);
    let same = map
        .get(key)
        .map(|r| r.info.pid == pid && r.info.started_ms == started_ms)
        .unwrap_or(false);
    if same {
        map.remove(key)
    } else {
        None
    }
}

/// Stops the run registered under `key` and takes its entry out of the map once the process is confirmed dead.
///
/// The entry is kept while the kill is attempted: `list_running`, the Discord watcher and the file guard therefore
/// keep seeing a process that still exists, and a process that survives stays registered and retryable (`Err`).
/// `ident` restricts the stop to one specific run; `Ok(None)` means the key is not registered (any more).
fn stop_registered(
    app: &AppHandle,
    key: &str,
    ident: Option<(u32, u64)>,
) -> Result<Option<Running>, String> {
    let state = app.state::<AppState>();
    let mut map = lock(&state.running);
    let Some(r) = map.get_mut(key) else {
        return Ok(None);
    };
    if ident.is_some_and(|(pid, started)| r.info.pid != pid || r.info.started_ms != started) {
        return Ok(None);
    }
    // One short, fixed wait, with the map held: removal becomes atomic with death, so no other thread can report
    // this run stopped, clean its file, or start a duplicate while the process is dying. A handle failure falls back
    // to the image-verified pid path inside `end_process`.
    if let Err(e) = end_process(r, STOP_WAIT_MS) {
        log_error(&format!("stop {key}: {e}"));
        return Err(e);
    }
    Ok(map.remove(key))
}

fn cleanup_previous(app: &AppHandle, previous: Vec<Running>, context: &str, emit_stopped: bool) {
    let mut keys: Vec<String> = Vec::new();
    if emit_stopped {
        for r in &previous {
            if !keys.contains(&r.info.key) {
                keys.push(r.info.key.clone());
            }
        }
    }
    let deadline = Instant::now() + CLEANUP_TIMEOUT;
    for mut r in previous {
        if let Err(e) = end_run_until(app, &mut r, deadline) {
            log_error(&format!("{context} previous cleanup: {e}"));
        }
    }
    if !keys.is_empty() {
        let state = app.state::<AppState>();
        let to_emit: Vec<String> = {
            let map = lock(&state.running);
            keys.into_iter().filter(|k| !map.contains_key(k)).collect()
        };
        for key in to_emit {
            let _ = app.emit("run-stopped", &key);
        }
    }
}

/// Stops every decoy. Two passes (terminate all, then wait and clean up), so thousands of decoys end quickly.
/// File-cleanup failures are logged as warnings (the next start's sweep retries). `Err` means at least one process
/// was still alive — a target that could not be killed, or a survivor that belongs to this very stop: its entry stays
/// registered (with its timer), so it is still visible and can be stopped again.
///
/// Every operation has one decimal id: `run-stopping` carries it (a dedicated thread repeats it every few seconds
/// while the operation works), `run-stopped` names only processes that are really gone, and exactly one terminal
/// `run-stop-settled` with the same id closes the attempt even when some survived, so a UI stop barrier can finish
/// and re-sync. Before deciding, the terminal waits (bounded by `STOP_ALL_OPS_TIMEOUT`) for launches that are still
/// deciding their outcome, so a launch aborted by this stop cannot register a survivor after the inspection. The
/// all-clear `run-stopped "*"` is only sent when no launch is pending and no live run exists; runs that appeared
/// after this stop's epoch are left to their own stop. The stop epoch is bumped once by the operation, never by a
/// heartbeat.
pub(crate) fn kill_all(app: &AppHandle) -> Result<(), String> {
    kill_all_mode(app, false)
}

fn kill_all_bounded(app: &AppHandle) -> Result<(), String> {
    kill_all_mode(app, true)
}

/// Counts the runs that still have a live process, and how many of them are survivors attributed to `epoch`.
fn live_runs(app: &AppHandle, epoch: u64) -> (usize, usize) {
    let state = app.state::<AppState>();
    let mut map = lock(&state.running);
    let mut live = 0;
    let mut survivors = 0;
    for r in map.values_mut() {
        if child_alive(&mut r.child) {
            live += 1;
            if r.survivor_of == Some(epoch) {
                survivors += 1;
            }
        }
    }
    (live, survivors)
}

fn kill_all_mode(app: &AppHandle, bounded: bool) -> Result<(), String> {
    let state = app.state::<AppState>();
    // The id is claimed before the first emission; a heartbeat never changes it and never touches the stop epoch.
    let stop_id = format!("{}", state.stop_seq.fetch_add(1, Ordering::SeqCst) + 1);
    let mut beat = {
        let app = app.clone();
        let id = stop_id.clone();
        StopHeartbeat::start(id, move |id| {
            let _ = app.emit("run-stopping", id);
        })
    };
    // Stop All waits a finite time for an in-flight launch to leave place/spawn; if it is still busy, the epoch
    // below cancels it and its own final check kills the child. Never block forever on a filesystem call.
    let ops_timeout = if bounded {
        Duration::ZERO
    } else {
        STOP_ALL_OPS_TIMEOUT
    };
    let ops = lock_timeout(&state.stub_ops, ops_timeout);
    if ops.is_none() && !bounded {
        log_error("stop all: timed out waiting for a launch; cancelling it via the stop epoch");
    }
    // Snapshot the runs and cancel launches that are still in flight. Nothing is removed here: a process that cannot
    // be stopped must not disappear from `list_running`, the watcher or the file guard, and its timer keeps running.
    // The epoch value returned by the bump identifies survivors that belong to this very stop.
    let this_epoch = state.stop_epoch.fetch_add(1, Ordering::SeqCst) + 1;
    let targets: Vec<(String, u32, u64)> = {
        let map = lock(&state.running);
        map.iter()
            .map(|(k, r)| (k.clone(), r.info.pid, r.info.started_ms))
            .collect()
    };
    drop(ops);
    // Pass 1: terminate everything, so thousands of decoys die in parallel. A brief lock per run never stalls the UI
    // for long, and the identity check makes sure a newer run at the same key is never touched.
    for (key, pid, started) in &targets {
        let mut map = lock(&state.running);
        if let Some(r) = map
            .get_mut(key)
            .filter(|r| r.info.pid == *pid && r.info.started_ms == *started)
        {
            if let Some(e) = kill_child(&mut r.child, r.info.pid) {
                log_error(&format!("kill all: {e}"));
            }
            // A broken child handle gets the same image-verified pid fallback as a single stop; pass 2 confirms it.
            if r.child.try_wait().is_err() {
                if let Some(expected) = r.canonical_key.as_deref() {
                    let _ = terminate_verified(r.info.pid, expected, r.info.started_ms, 0);
                }
            }
        }
    }
    if bounded {
        // One short grace for all processes together, so some files can be removed without waiting per process.
        std::thread::sleep(Duration::from_millis(50));
    }
    let cleanup_deadline = if bounded {
        Instant::now()
    } else {
        Instant::now() + CLEANUP_TIMEOUT
    };
    let mut stopped_keys: Vec<String> = Vec::new();
    let mut fatal: Vec<String> = Vec::new();
    let mut fatal_total = 0usize;
    // Pass 2: take each run out of the map only once its process is confirmed dead.
    for (key, pid, started) in &targets {
        let removed = {
            let mut map = lock(&state.running);
            match map.get_mut(key) {
                Some(r) if r.info.pid == *pid && r.info.started_ms == *started => {
                    // Shutdown must stay bounded: never wait for a process that is still terminating. The job
                    // object, the decoys' parent watchdog and the next start's sweep guarantee it cannot outlive
                    // Decoy. Outside shutdown, a broken handle is retried through the image-verified pid path.
                    let problem = if bounded {
                        if matches!(r.child.try_wait(), Ok(Some(_))) {
                            None
                        } else {
                            Some(format!("процесс {pid} не завершился"))
                        }
                    } else {
                        end_process(r, STOP_WAIT_MS).err()
                    };
                    match problem {
                        None => map.remove(key),
                        Some(msg) => {
                            fatal_total += 1;
                            if fatal.len() < 5 {
                                fatal.push(msg);
                            }
                            None
                        }
                    }
                }
                // stopped by a concurrent `stop`/timer, or a newer run took the key: not ours any more
                _ => None,
            }
        };
        if let Some(r) = removed {
            stopped_keys.push(key.clone());
            // File cleanup failure must not block an update: log it and let the next start's sweep finish.
            cleanup_run_file(app, &r, bounded, cleanup_deadline);
        }
    }
    // Truthful completion: wait (bounded) for launches that are still between reading the epoch and being registered
    // or fully discarded — a discarded launch may register its survivor only after its kill attempt, and that survivor
    // belongs to this stop. The heartbeat thread keeps running during the wait, and no lock of ours is held here.
    let drain_timeout = if bounded {
        Duration::ZERO
    } else {
        STOP_ALL_OPS_TIMEOUT
    };
    let launches_settled = state.launches.wait_idle(drain_timeout);
    let (live, survivors_of_this_stop) = live_runs(app, this_epoch);
    if !launches_settled {
        fatal_total += 1;
        fatal.push("часть запусков ещё не завершилась".into());
    }
    // A new run that appeared after the epoch, or any other survivor, must never be covered by the all-clear
    // wildcard; a survivor that belongs to this very stop is a failure of this operation.
    if survivors_of_this_stop > 0 {
        fatal_total += survivors_of_this_stop;
        fatal.push(format!(
            "{survivors_of_this_stop} заглушек пережили остановку"
        ));
    }
    // The heartbeat must be gone before the terminal event (no more `run-stopping` after `run-stop-settled`).
    beat.stop();
    // `run-stopped` means "these processes are gone": the wildcard is only allowed when they all are, otherwise the
    // runs that really stopped are named and the survivors stay listed.
    if fatal_total == 0 && live == 0 {
        let _ = app.emit("run-stopped", "*");
    } else {
        for key in &stopped_keys {
            let _ = app.emit("run-stopped", key);
        }
    }
    // Exactly one terminal signal for this stop id, outside every lock and regardless of partial failure: the stop
    // barrier can close and re-sync, while the keyed `run-stopped` events above stay truthful.
    let _ = app.emit("run-stop-settled", &stop_id);
    if fatal_total == 0 {
        Ok(())
    } else {
        let msg = if fatal_total <= fatal.len() {
            fatal.join("; ")
        } else {
            format!(
                "{fatal_total} процессов не удалось остановить: {}",
                fatal.join("; ")
            )
        };
        log_error(&format!("kill all: {msg}"));
        Err(msg)
    }
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn send_notification(app: &AppHandle, title: &str, body: &str) {
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        log_error(&format!("notification: {e}"));
    }
}

fn notify_error(app: &AppHandle, message: &str) {
    let body: String = message.chars().take(180).collect();
    send_notification(app, "Decoy", &body);
}

// ---------------------------------------------------------------- game database

async fn fetch_games() -> Result<Vec<Game>, String> {
    let client = reqwest::Client::builder()
        .user_agent("Decoy/0.1")
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|e| e.to_string())?;
    let raw: Vec<RawGame> = client
        .get(DETECTABLE_URL)
        .send()
        .await
        .map_err(|e| format!("Не удалось скачать базу: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Discord ответил ошибкой: {e}"))?
        .json()
        .await
        .map_err(|e| format!("Не удалось разобрать базу: {e}"))?;

    let mut games: Vec<Game> = raw
        .into_iter()
        .map(|r| Game {
            id: r.id,
            name: r.name,
            icon: r.icon_hash.filter(|s| !s.is_empty()),
            cover: r.cover_image_hash.filter(|s| !s.is_empty()),
            exes: r
                .executables
                .into_iter()
                .filter(|e| e.os == "win32")
                .map(|e| Exe {
                    name: e.name.trim_start_matches('>').to_string(),
                    launcher: e.is_launcher,
                })
                .collect(),
        })
        .collect();
    games.sort_by_key(|g| g.name.to_lowercase());
    Ok(games)
}

fn write_cache_bytes(app: &AppHandle, json: &[u8]) -> Result<(), String> {
    let path = cache_path(app)?;
    let tmp = path.with_file_name("games.json.tmp");
    {
        let mut f = fs::File::create(&tmp).map_err(|e| format!("Не удалось записать базу: {e}"))?;
        f.write_all(json)
            .map_err(|e| format!("Не удалось записать базу: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("Не удалось записать базу: {e}"))?;
    }
    let mut last = String::new();
    for attempt in 0..3 {
        match fs::rename(&tmp, &path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = e.to_string();
                if attempt < 2 {
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
    }
    let _ = fs::remove_file(&tmp);
    Err(format!("Не удалось сохранить базу: {last}"))
}

async fn refresh_games_impl(app: &AppHandle) -> Result<GamesPayload, String> {
    static REFRESH: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    let _guard = REFRESH
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;

    let cache_app = app.clone();
    let old = tauri::async_runtime::spawn_blocking(move || read_cache(&cache_app))
        .await
        .ok()
        .flatten();
    let games = fetch_games().await?;
    if games.is_empty() {
        return Err("Discord вернул пустой список игр".into());
    }
    if !games.iter().any(|g| !g.exes.is_empty()) {
        return Err("Discord вернул неполный список игр".into());
    }
    let old_len = old.as_ref().map(|c| c.games.len()).unwrap_or(0);
    // A good cache is never replaced by a clearly partial answer.
    if old_len > 0 && games.len().saturating_mul(2) < old_len {
        return Err(format!(
            "Discord вернул неполный список игр ({} из {old_len})",
            games.len()
        ));
    }

    let old_counts: HashMap<String, usize> = old
        .as_ref()
        .map(|c| {
            c.games
                .iter()
                .map(|g| (g.id.clone(), g.exes.len()))
                .collect()
        })
        .unwrap_or_default();
    let mut added_count = 0;
    let mut gained: Vec<String> = vec![];
    if !old_counts.is_empty() {
        for g in &games {
            match old_counts.get(&g.id) {
                None => added_count += 1,
                Some(0) if !g.exes.is_empty() => gained.push(g.name.clone()),
                _ => {}
            }
        }
    }
    gained.truncate(20);

    let fetched_ms = now_ms();
    let cache = Cache {
        version: CACHE_VERSION,
        fetched_ms,
        games,
    };
    let json = serde_json::to_vec(&cache).map_err(|e| format!("Не удалось сохранить базу: {e}"))?;
    // A bad cache file is a warning, not a reason to throw away the fresh catalog just downloaded.
    let write_app = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = write_cache_bytes(&write_app, &json) {
            log_error(&format!("games cache write: {e}"));
        }
    })
    .await;
    Ok(GamesPayload {
        games: cache.games,
        fetched_ms,
        added_count,
        gained,
    })
}

#[tauri::command]
async fn get_games(app: AppHandle) -> Result<GamesPayload, String> {
    let cache_app = app.clone();
    let cached = tauri::async_runtime::spawn_blocking(move || read_cache(&cache_app))
        .await
        .ok()
        .flatten();
    if let Some(c) = cached.filter(|c| !c.games.is_empty()) {
        return Ok(GamesPayload {
            games: c.games,
            fetched_ms: c.fetched_ms,
            added_count: 0,
            gained: vec![],
        });
    }
    let res = refresh_games_impl(&app).await;
    if let Err(e) = &res {
        log_error_async(format!("get_games: {e}")).await;
    }
    res
}

#[tauri::command]
async fn refresh_games(app: AppHandle) -> Result<GamesPayload, String> {
    let res = refresh_games_impl(&app).await;
    if let Err(e) = &res {
        log_error_async(format!("refresh_games: {e}")).await;
    }
    res
}

// ---------------------------------------------------------------- decoys

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn launch(
    app: AppHandle,
    game_id: String,
    game_name: String,
    exe: String,
    minutes: u64,
    auto_stop: bool,
    notify: bool,
    smart: bool,
    notify_title: String,
    notify_body: String,
) -> Result<RunInfo, String> {
    let res = tauri::async_runtime::spawn_blocking(move || {
        let res = launch_inner(
            &app,
            game_id,
            game_name,
            exe,
            minutes,
            auto_stop,
            notify,
            smart,
            notify_title,
            notify_body,
        );
        if let Err(e) = &res {
            log_error(&format!("launch: {e}"));
        }
        res
    })
    .await
    .map_err(|e| e.to_string())?;
    res
}

/// Result of the short post-spawn check, decided on the registered run itself.
enum PostSpawn {
    /// Registered and still running: the launch succeeded.
    Alive,
    /// A concurrent stop (or Stop All) removed the run and now owns its process.
    Gone,
    /// The stub exited by itself right after it was started.
    Exited(Option<i32>),
    /// The process state could not be read. The run stays registered and is stopped through the normal path, so a
    /// live process is never dropped and the launch is never reported as a success.
    Unknown(String),
}

#[allow(clippy::too_many_arguments)]
fn launch_inner(
    app: &AppHandle,
    game_id: String,
    game_name: String,
    exe: String,
    minutes: u64,
    auto_stop: bool,
    notify: bool,
    smart: bool,
    notify_title: String,
    notify_body: String,
) -> Result<RunInfo, String> {
    if !(MIN_MINUTES..=MAX_MINUTES).contains(&minutes) {
        return Err(format!(
            "Длительность должна быть от {MIN_MINUTES} до {MAX_MINUTES} минут (0 — бесконечно)"
        ));
    }
    let duration_s = minutes
        .checked_mul(60)
        .ok_or("Слишком большая длительность")?;
    let rel = rel_path(&exe).ok_or("Некорректное имя exe")?;
    // a smart decoy needs Discord's log to know when the game was noticed; without it, fall back to a plain timer
    let smart = smart && !discord_logs().is_empty();
    let state = app.state::<AppState>();
    let key = format!("{game_id}|{exe}");
    // Counted until this launch is registered or fully discarded: a stop waits for these before it decides that
    // nothing else can appear, so an aborted launch cannot register a survivor after the stop's inspection. The guard
    // is dropped on every return path (RAII), including the ones below.
    let mut in_flight = Some(state.launches.begin());
    let start_epoch = state.stop_epoch.load(Ordering::SeqCst);
    let mut previous_dead: Vec<Running> = Vec::new();

    // Preliminary check without `stub_ops`: fast duplicate return and dead-entry removal.
    {
        let mut map = lock(&state.running);
        if state.stop_epoch.load(Ordering::SeqCst) != start_epoch {
            return Err("Запуск отменён: все заглушки были остановлены".into());
        }
        if let Some(existing) = map.get_mut(&key) {
            if child_alive(&mut existing.child) {
                return Ok(existing.info.clone());
            }
        }
        if let Some(r) = map.remove(&key) {
            previous_dead.push(r);
        }
    }

    // `stub_ops` covers placing, spawning and registering the run, so a cleanup can never remove the file between
    // writing it and making its process visible. This path never holds `running` across the post-spawn sleep; only a
    // stop holds it across its bounded kill wait (`STOP_WAIT_MS`), which is what keeps removal atomic with death.
    let ops = lock(&state.stub_ops);

    // Recheck after acquiring `stub_ops`: another launch may have inserted or removed this key meanwhile.
    let mut existing_info: Option<RunInfo> = None;
    {
        let mut map = lock(&state.running);
        if state.stop_epoch.load(Ordering::SeqCst) != start_epoch {
            drop(map);
            drop(ops);
            cleanup_previous(app, std::mem::take(&mut previous_dead), "launch", true);
            return Err("Запуск отменён: все заглушки были остановлены".into());
        }
        if let Some(existing) = map.get_mut(&key) {
            if child_alive(&mut existing.child) {
                existing_info = Some(existing.info.clone());
            }
        }
        if existing_info.is_none() {
            if let Some(r) = map.remove(&key) {
                previous_dead.push(r);
            }
        }
    }
    if let Some(info) = existing_info {
        drop(ops);
        cleanup_previous(app, std::mem::take(&mut previous_dead), "launch", false);
        return Ok(info);
    }

    let path = match stubs_dir(app) {
        Ok(root) => root.join(&rel),
        Err(e) => {
            drop(ops);
            cleanup_previous(app, std::mem::take(&mut previous_dead), "launch", true);
            return Err(e);
        }
    };
    let parent = match path.parent() {
        Some(p) => p.to_path_buf(),
        None => {
            drop(ops);
            cleanup_previous(app, std::mem::take(&mut previous_dead), "launch", true);
            return Err("Некорректный путь заглушки".into());
        }
    };
    if let Err(e) = place_stub(app, &path) {
        drop(ops);
        cleanup_previous(app, std::mem::take(&mut previous_dead), "launch", true);
        return Err(e);
    }

    // `--parent`: the decoy exits by itself when this process ends, however it ends
    let mut cmd = Command::new(&path);
    hide_cmd(&mut cmd)
        .current_dir(&parent)
        .arg("--parent")
        .arg(std::process::id().to_string());
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            drop(ops);
            if let Err(cleanup) = cleanup_stub(app, &path, true, Instant::now()) {
                log_error(&format!("launch cleanup: {cleanup}"));
            }
            cleanup_previous(app, std::mem::take(&mut previous_dead), "launch", true);
            return Err(format!("Не удалось запустить заглушку: {e}"));
        }
    };
    let spawned = Instant::now();
    if let Some(e) = assign_to_job(state.job, &child) {
        log_error(&format!("launch: {e}"));
    }

    let started_ms = now_ms();
    let info = RunInfo {
        key: key.clone(),
        game_id,
        game_name,
        exe,
        pid: child.id(),
        started_ms,
        duration_s,
        counting_from_ms: if smart { None } else { Some(started_ms) },
        detected: false,
        smart,
    };
    let file_key = path_key(&path);
    let long_key = canonical_key(&path);
    let needles = decoy_needles(&path);
    let mut pending = Some(Running {
        info: info.clone(),
        child,
        path,
        path_key: file_key,
        canonical_key: long_key,
        survivor_of: None,
        needles,
        timer: false,
        counting_since: if smart { None } else { Some(spawned) },
    });
    // Everything the countdown task needs; kept after this launch so a survivor can still get exactly one timer.
    let setup = TimerSetup {
        auto_stop,
        notify,
        notify_title,
        notify_body,
        spawned,
    };

    // Register the run before the post-spawn check. From the moment the process exists, `stop`, `list_running`,
    // Discord's watcher and the file guard must see it: otherwise a `visibleGame` line written during the grace is
    // read for an unknown exe, and a cleanup cannot tell that the file now belongs to a live process.
    // `stub_ops` is still held, so the insert is atomic with placing the file.
    let mut aborted: Option<String> = None;
    {
        let mut map = lock(&state.running);
        if state.stop_epoch.load(Ordering::SeqCst) != start_epoch {
            aborted = Some("Запуск отменён: все заглушки были остановлены".into());
        } else if map.contains_key(&key) {
            aborted = Some("Заглушка уже запущена".into());
        } else if let Some(run) = pending.take() {
            map.insert(key.clone(), run);
        }
    }
    drop(ops);
    if let Some(msg) = aborted {
        if let Some(run) = pending {
            // The survivor is attributed to the current stop epoch: if a Stop All is in progress, it must see this
            // live process as a failure of that operation (it never had a chance to kill it). The launch stays counted
            // until the discard is complete, so the stop cannot inspect the map before the survivor is registered.
            let survivor_of = state.stop_epoch.load(Ordering::SeqCst);
            discard_run(app, run, &setup, survivor_of);
        }
        drop(in_flight.take());
        cleanup_previous(app, std::mem::take(&mut previous_dead), "launch", true);
        return Err(msg);
    }
    // The run is registered (or fully discarded above): from now on the map is the truth for stop operations.
    drop(in_flight.take());

    // A stub that cannot create its window exits at once instead of leaving a windowless process behind. The check
    // is made on the registered entry, so a concurrent stop (which removes the entry) is never reported as success.
    std::thread::sleep(Duration::from_millis(POST_SPAWN_GRACE_MS));
    let (stopped, post_spawn, dead_run) = {
        let mut map = lock(&state.running);
        let stopped = state.stop_epoch.load(Ordering::SeqCst) != start_epoch;
        let post_spawn = match map.get_mut(&key) {
            Some(r) if r.info.pid == info.pid && r.info.started_ms == started_ms => {
                match r.child.try_wait() {
                    Ok(None) => PostSpawn::Alive,
                    Ok(Some(status)) => PostSpawn::Exited(status.code()),
                    // Unreadable state is not evidence of death: the entry stays registered.
                    Err(e) => PostSpawn::Unknown(e.to_string()),
                }
            }
            // a concurrent stop (or Stop All before this insert) removed the run and owns its process now
            _ => PostSpawn::Gone,
        };
        // Only a confirmed exit is taken out here; anything else keeps the entry (and any live process) in place.
        let dead_run = if matches!(post_spawn, PostSpawn::Exited(_)) {
            map.remove(&key)
        } else {
            None
        };
        (stopped, post_spawn, dead_run)
    };
    if stopped {
        if let Some(run) = dead_run {
            cleanup_run_file(app, &run, false, Instant::now() + CLEANUP_TIMEOUT);
            let _ = app.emit("run-stopped", &key);
        } else if matches!(post_spawn, PostSpawn::Alive | PostSpawn::Unknown(_)) {
            // Stop All began after registration and either failed to kill the process (leaving it registered) or is
            // still terminating it. Ensure a surviving decoy gets its single countdown task; if Stop All removes it
            // next, the timer sees it gone and exits cleanly.
            spawn_run_timer(app, key, &info, &setup);
        }
        cleanup_previous(app, std::mem::take(&mut previous_dead), "launch", false);
        return Err("Запуск отменён: заглушка остановлена".into());
    }
    if let Some(run) = dead_run {
        // The stub exited by itself: only its file is left to remove. The launch reports the exit code, and the keyed
        // stopped event covers the short window in which the run was visible.
        cleanup_run_file(app, &run, false, Instant::now() + CLEANUP_TIMEOUT);
        let _ = app.emit("run-stopped", &key);
        cleanup_previous(app, std::mem::take(&mut previous_dead), "launch", false);
        return Err(match &post_spawn {
            PostSpawn::Exited(Some(code)) => {
                format!("Заглушка завершилась сразу после запуска (код {code})")
            }
            _ => "Заглушка завершилась сразу после запуска".to_string(),
        });
    }
    if matches!(post_spawn, PostSpawn::Gone) {
        cleanup_previous(app, std::mem::take(&mut previous_dead), "launch", false);
        return Err("Запуск отменён: заглушка остановлена".into());
    }
    if let PostSpawn::Unknown(e) = &post_spawn {
        // The process state could not be read. The run stays registered and is stopped through the same path as any
        // other run: a confirmed death is cleaned up and announced, and a process that survives keeps its entry and
        // gets its one countdown task, so nothing live is ever left without a timer or dropped from `list_running`.
        match stop_registered(app, &key, Some((info.pid, started_ms))) {
            Ok(Some(r)) => {
                cleanup_run_file(app, &r, false, Instant::now() + CLEANUP_TIMEOUT);
                let _ = app.emit("run-stopped", &key);
            }
            Ok(None) => {} // already stopped elsewhere
            Err(err) => {
                log_error(&format!("launch verify {key}: {err}"));
                spawn_run_timer(app, key.clone(), &info, &setup);
            }
        }
        cleanup_previous(app, std::mem::take(&mut previous_dead), "launch", false);
        return Err(format!("Не удалось проверить запущенную заглушку: {e}"));
    }

    // Exactly one countdown task for this run, with the identity check inside.
    spawn_run_timer(app, key, &info, &setup);

    // Old dead entries are cleaned after the timer is scheduled: cleanup may block for seconds and must not delay it.
    cleanup_previous(app, std::mem::take(&mut previous_dead), "launch", false);
    Ok(info)
}

/// Everything the countdown task needs besides the run identity. Cloned when a survivor needs its own timer.
#[derive(Clone)]
struct TimerSetup {
    auto_stop: bool,
    notify: bool,
    notify_title: String,
    notify_body: String,
    /// Spawn time of the decoy process (monotonic), used for Discord's confirmation timeout.
    spawned: Instant,
}

/// Marks a countdown task as scheduled for this exact run. `false` means the run is gone, was replaced, or already
/// has a timer, so a run can never have two.
fn claim_timer(app: &AppHandle, key: &str, pid: u32, started_ms: u64) -> bool {
    let state = app.state::<AppState>();
    let mut map = lock(&state.running);
    match map.get_mut(key) {
        Some(r) if r.info.pid == pid && r.info.started_ms == started_ms => {
            if r.timer {
                false
            } else {
                r.timer = true;
                true
            }
        }
        _ => false,
    }
}

/// Clears the countdown mark, but only on the same run: a newer run at this key owns its own mark.
fn release_timer(app: &AppHandle, key: &str, pid: u32, started_ms: u64) {
    let state = app.state::<AppState>();
    let mut map = lock(&state.running);
    if let Some(r) = map
        .get_mut(key)
        .filter(|r| r.info.pid == pid && r.info.started_ms == started_ms)
    {
        r.timer = false;
    }
}

/// True while the key still holds this exact run and its process is alive.
fn identity_alive(app: &AppHandle, key: &str, pid: u32, started_ms: u64) -> bool {
    let state = app.state::<AppState>();
    let mut map = lock(&state.running);
    match map.get_mut(key) {
        Some(r) if r.info.pid == pid && r.info.started_ms == started_ms => {
            child_alive(&mut r.child)
        }
        _ => false,
    }
}

/// Schedules the one countdown task for this run. `false` when nothing was scheduled (gone, replaced, or already
/// scheduled).
fn spawn_run_timer(app: &AppHandle, key: String, info: &RunInfo, setup: &TimerSetup) -> bool {
    if !claim_timer(app, &key, info.pid, info.started_ms) {
        return false;
    }
    let h = app.clone();
    let pid = info.pid;
    let started = info.started_ms;
    let secs = info.duration_s;
    let setup = setup.clone();
    tauri::async_runtime::spawn(async move {
        run_timer(h, key, pid, started, secs, setup).await;
    });
    true
}

/// Keeps a live process that could not be stopped visible and retryable: it is stored under a collision-free key (so a
/// newer run that owns the original key is never overwritten), its `RunInfo.key` follows that key for
/// `stop`/`list_running`, and it gets exactly one countdown/retry task.
///
/// `stub_ops` is taken before the map, exactly like `cleanup_stub`, so a cleanup cannot decide "no live owner" and
/// delete the file while the survivor is being inserted. Lock order everywhere is `stub_ops` → `running`; nothing
/// takes them the other way round.
fn register_survivor(app: &AppHandle, mut r: Running, setup: &TimerSetup, survivor_of: u64) {
    static SURVIVOR_SEQ: AtomicU64 = AtomicU64::new(0);
    let state = app.state::<AppState>();
    let _ops = lock(&state.stub_ops);
    let base = r.info.key.clone();
    let mut map = lock(&state.running);
    let key = loop {
        let candidate = format!(
            "{base}\u{1f}survivor{}",
            SURVIVOR_SEQ.fetch_add(1, Ordering::Relaxed) + 1
        );
        if !map.contains_key(&candidate) {
            break candidate;
        }
    };
    r.info.key = key.clone();
    r.survivor_of = Some(survivor_of);
    let info = r.info.clone();
    map.insert(key.clone(), r);
    drop(map);
    drop(_ops);
    spawn_run_timer(app, key, &info, setup);
}

/// The countdown task of one run. It ends when the run is gone; a failed auto-stop is retried a bounded number of
/// times with the same identity (never a tight loop), and the timer mark is cleared on every exit so a later
/// schedule for this run cannot duplicate it.
async fn run_timer(h: AppHandle, k: String, pid: u32, started: u64, secs: u64, setup: TimerSetup) {
    let st = h.state::<AppState>();
    let spawned = setup.spawned;
    // 1) a smart decoy waits for Discord to notice it, then 2) the countdown runs from that moment.
    // `counting_since` is monotonic (`RunInfo` keeps the wall-clock copy for the UI), so a system clock change can
    // neither shorten nor stretch the countdown.
    loop {
        let now_state = {
            let mut map = lock(&st.running);
            match map.get_mut(&k) {
                Some(r) if r.info.pid == pid && r.info.started_ms == started => {
                    Some((r.counting_since, child_alive(&mut r.child)))
                }
                _ => None,
            }
        };
        let Some((since, alive)) = now_state else {
            release_timer(&h, &k, pid, started);
            return; // stopped meanwhile
        };
        if !alive {
            let Some(r) = take_running_if(&h, &k, pid, started) else {
                release_timer(&h, &k, pid, started);
                return;
            };
            report_early_exit(&h, &k, r).await;
            release_timer(&h, &k, pid, started);
            return;
        }
        if let Some(since) = since {
            if secs == 0 {
                // `0` means no timer (infinite): stay alive until stopped, polling liveness periodically.
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
            if let Some(deadline) = since.checked_add(Duration::from_secs(secs)) {
                let now = Instant::now();
                if now < deadline {
                    // wake regularly so a stub that died on its own is noticed long before the timer ends
                    tokio::time::sleep((deadline - now).min(Duration::from_secs(5))).await;
                    continue;
                }
                break;
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        // Discord never confirmed the decoy: the timeout is measured on the monotonic clock from the spawn.
        if spawned.elapsed() > Duration::from_millis(DETECT_TIMEOUT_MS) {
            let mut map = lock(&st.running);
            if let Some(r) = map.get_mut(&k).filter(|r| {
                r.info.pid == pid && r.info.started_ms == started && r.counting_since.is_none()
            }) {
                r.info.counting_from_ms = Some(now_ms()); // count anyway
                r.counting_since = Some(Instant::now());
            }
        }
    }

    // A process that died must never get a time-up, and a run that was stopped meanwhile ends here without a word.
    let mut gone = false;
    let finished = {
        let mut map = lock(&st.running);
        match map.get_mut(&k) {
            Some(r) if r.info.pid == pid && r.info.started_ms == started => {
                if child_alive(&mut r.child) {
                    None
                } else {
                    map.remove(&k)
                }
            }
            _ => {
                gone = true;
                None
            }
        }
    };
    if gone {
        release_timer(&h, &k, pid, started);
        return;
    }
    if let Some(r) = finished {
        report_early_exit(&h, &k, r).await;
        release_timer(&h, &k, pid, started);
        return;
    }

    let _ = h.emit("run-finished", &k);
    if setup.notify {
        let h2 = h.clone();
        let title = setup.notify_title.clone();
        let body = setup.notify_body.clone();
        if let Err(e) = tauri::async_runtime::spawn_blocking(move || {
            send_notification(&h2, &title, &body);
        })
        .await
        {
            log_error_async(format!("run {k} notify: {e}")).await;
        }
    }
    if setup.auto_stop {
        // Bounded delayed retries with the same identity: an alive process must not lose its timer just because one
        // kill attempt failed. The pause and the fixed attempt count keep this from becoming a tight loop, and no
        // second task is spawned — this task keeps the timer mark for the whole series.
        for attempt in 0..=AUTO_STOP_RETRIES {
            if attempt > 0 {
                tokio::time::sleep(AUTO_STOP_RETRY_DELAY).await;
                if !identity_alive(&h, &k, pid, started) {
                    break;
                }
            }
            let h2 = h.clone();
            let k2 = k.clone();
            let res = tauri::async_runtime::spawn_blocking(move || {
                stop_registered(&h2, &k2, Some((pid, started)))
            })
            .await;
            match res {
                Ok(Ok(Some(r))) => {
                    cleanup_run_file(&h, &r, false, Instant::now() + CLEANUP_TIMEOUT);
                    let _ = h.emit("run-stopped", &k);
                    break;
                }
                Ok(Ok(None)) => break, // stopped elsewhere, or a newer run took the key
                Ok(Err(e)) => {
                    log_error_async(format!("auto-stop {k} (attempt {}): {e}", attempt + 1)).await;
                }
                Err(e) => {
                    log_error_async(format!("auto-stop task {k}: {e}")).await;
                    break;
                }
            }
        }
    }
    release_timer(&h, &k, pid, started);
}

/// A stub can die long before its timer ends (window creation failure, external kill). Report it as stopped,
/// clean up its file, and never emit a "time up" notification for it. Only called for a process already observed
/// as dead, so it never removes the file of a still-running run.
async fn report_early_exit(h: &AppHandle, key: &str, r: Running) {
    let h2 = h.clone();
    let k = key.to_string();
    let res = tauri::async_runtime::spawn_blocking(move || {
        log_error(&format!("run {k}: процесс завершился раньше времени"));
        cleanup_run_file(&h2, &r, false, Instant::now() + CLEANUP_TIMEOUT);
        let _ = h2.emit("run-stopped", &k);
    })
    .await;
    if let Err(e) = res {
        log_error_async(format!("run early-exit task: {e}")).await;
    }
}

/// Stops one decoy. `Err` means the process is still alive and still listed by `list_running`; `run-stopped` is
/// emitted only once it is really gone, never for a failed attempt. A single stop is not a stop-set, so it does not
/// emit `run-stop-settled`; that terminal event belongs to `stop_all`.
#[tauri::command]
async fn stop(app: AppHandle, key: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || match stop_registered(&app, &key, None) {
        Ok(Some(r)) => {
            cleanup_run_file(&app, &r, false, Instant::now() + CLEANUP_TIMEOUT);
            let _ = app.emit("run-stopped", &key);
            Ok(())
        }
        // already stopped (or expired): stopping is idempotent
        Ok(None) => Ok(()),
        // The process is still alive and is still registered: report the failure without a false `run-stopped`.
        Err(e) => {
            log_error(&format!("stop {key}: {e}"));
            Err(e)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn stop_all(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || kill_all(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_running(app: AppHandle) -> Result<Vec<RunInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (mut v, dead) = {
            let state = app.state::<AppState>();
            let mut map = lock(&state.running);
            let mut dead_keys: Vec<String> = Vec::new();
            for (k, r) in map.iter_mut() {
                if !child_alive(&mut r.child) {
                    dead_keys.push(k.clone());
                }
            }
            // Remove and keep the whole `Running`, so its file is cleaned up after the lock is released.
            let dead: Vec<(String, Running)> = dead_keys
                .into_iter()
                .filter_map(|k| map.remove(&k).map(|r| (k, r)))
                .collect();
            (
                map.values()
                    .map(|r| r.info.clone())
                    .collect::<Vec<RunInfo>>(),
                dead,
            )
        };
        let cleanup_deadline = Instant::now() + CLEANUP_TIMEOUT;
        for (key, r) in dead {
            log_error(&format!("run {key}: процесс завершился; очистка"));
            cleanup_run_file(&app, &r, false, cleanup_deadline);
            let _ = app.emit("run-stopped", &key);
        }
        v.sort_by_key(|r| r.started_ms);
        v
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn discord_running() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(|| {
        list_processes().iter().any(|(_, name)| {
            let n = name.to_ascii_lowercase();
            n == "discord.exe" || n == "discordptb.exe" || n == "discordcanary.exe"
        })
    })
    .await
    .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- Discord guard

/// Private memory (MB) used by all Discord processes together.
fn discord_memory_mb() -> u64 {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    let mut total: u64 = 0;
    for (pid, name) in list_processes() {
        let n = name.to_ascii_lowercase();
        if !(n == "discord.exe" || n == "discordptb.exe" || n == "discordcanary.exe") {
            continue;
        }
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                continue;
            }
            let mut c: PROCESS_MEMORY_COUNTERS_EX = std::mem::zeroed();
            c.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
            if K32GetProcessMemoryInfo(h, &mut c as *mut _ as *mut _, c.cb) != 0 {
                total += c.PrivateUsage as u64;
            }
            CloseHandle(h);
        }
    }
    total / (1024 * 1024)
}

#[tauri::command]
async fn discord_memory() -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(discord_memory_mb)
        .await
        .map_err(|e| e.to_string())
}

/// From this many running decoys on, Discord's memory use is watched.
const GUARD_MIN_DECOYS: usize = 50;
/// Stop everything when Discord's memory grew by more than this (MB) since the watch began...
const GUARD_GROWTH_MB: u64 = 2048;
/// ...or when Discord uses more than this (MB) in total. (Normal use is about 1 GB.)
const GUARD_TOTAL_MB: u64 = 5120;

fn env_mb(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

/// Every running game is tracked and reported by Discord itself, so a very large number of decoys can push Discord
/// into a runaway state (5,000 decoys once drove its renderer past 10 GB and into a crash loop). While many decoys run,
/// this watches Discord's memory and stops all decoys the moment it starts to balloon.
fn start_discord_guard(app: AppHandle) {
    std::thread::spawn(move || {
        let growth_limit = env_mb("DECOY_GUARD_GROWTH_MB", GUARD_GROWTH_MB); // overridable for tests
        let total_limit = env_mb("DECOY_GUARD_TOTAL_MB", GUARD_TOTAL_MB);
        let mut baseline: Option<u64> = None;
        loop {
            std::thread::sleep(Duration::from_secs(4));
            let count = {
                let state = app.state::<AppState>();
                let running = lock(&state.running);
                running.len()
            };
            if count < GUARD_MIN_DECOYS {
                baseline = None;
                continue;
            }
            let now = discord_memory_mb();
            let base = *baseline.get_or_insert(now);
            let growth = now.saturating_sub(base);
            if now > total_limit || growth > growth_limit {
                log_error(&format!(
                    "discord guard tripped: {count} decoys, {now} MB, +{growth} MB"
                ));
                let _ = kill_all(&app);
                baseline = None;
                let _ = app.emit(
                    "guard-tripped",
                    serde_json::json!({ "memoryMb": now, "growthMb": growth }),
                );
            }
        }
    });
}

// ---------------------------------------------------------------- Discord notices a decoy

/// Discord's renderer logs (stable, PTB, Canary). Only the path fragment of the game that Discord shows as
/// "playing" is looked at, to learn the moment it noticed a decoy. Nothing from the file is stored or sent.
fn discord_logs() -> Vec<PathBuf> {
    let Ok(appdata) = std::env::var("APPDATA") else {
        return vec![];
    };
    ["discord", "discordptb", "discordcanary"]
        .iter()
        .map(|d| {
            Path::new(&appdata)
                .join(d)
                .join("logs")
                .join("renderer_js.log")
        })
        .filter(|p| p.is_file())
        .collect()
}

fn apply_detections(app: &AppHandle, found: &[(String, u32, u64)]) {
    if found.is_empty() {
        return;
    }
    let state = app.state::<AppState>();
    let mut newly_detected: Vec<String> = Vec::new();
    {
        let mut map = lock(&state.running);
        let now = now_ms();
        for (key, pid, started) in found {
            if let Some(r) = map
                .get_mut(key)
                .filter(|r| r.info.pid == *pid && r.info.started_ms == *started)
            {
                if !r.info.detected {
                    r.info.detected = true;
                    newly_detected.push(key.clone());
                }
                // a late confirmation must not restart an already-running countdown
                if r.counting_since.is_none() {
                    r.info.counting_from_ms = Some(now);
                    r.counting_since = Some(Instant::now());
                }
            }
        }
    }
    for key in newly_detected {
        let _ = app.emit("run-detected", &key);
    }
}

/// Where the watcher stands in one Discord log: a byte position plus the creation time of the file it belongs to.
/// Only these numbers are kept — never log text.
#[derive(Clone, Copy)]
enum LogCursor {
    /// The file existed before the first poll; `len` and `created` are its size and creation time then. Old content
    /// is skipped, but lines written after the snapshot are read.
    AtSnapshot { len: u64, created: u64 },
    /// The file existed before the first poll but could not be measured then; the first look skips what is there.
    UnmeasuredOld,
    /// Position in the current incarnation of the file.
    Reading { offset: u64, created: u64 },
}

/// Background thread: tails Discord's log and marks waiting ("smart") decoys as detected when Discord reports the
/// decoy's full path as the visible game, which starts their countdown.
///
/// Only byte offsets and file creation times are kept — never a line of Discord's log, which stays on this machine
/// and is not stored or sent anywhere. The rules that keep the positions trustworthy:
/// * the (path, size, creation time) snapshot is taken before the first poll. A log that already existed then is
///   skipped up to that size, so an old `visibleGame` line for the same exe cannot be mistaken for a fresh detection,
///   while a line written between the snapshot and the first poll is still read;
/// * a log that appears later was created during this session and is read from its start (a decoy Discord notices
///   while the log is being created must not wait for the whole fallback timeout);
/// * a changed creation time or a shorter file means Discord rotated or truncated the log, so the position restarts
///   at 0; the creation time catches a rotation whose new file is already longer than the old position;
/// * an offset only moves past complete lines, so a line that is still being written is read again instead of being
///   consumed half-way and never matched.
///
/// A detection needs the decoy's **complete** path (long on-disk form, plus the volume's 8.3 form when it has one) and
/// a path boundary on both sides, so a real game under a folder called `stubs`, a game whose name merely starts with
/// the decoy's name (`game.exe2`) or another Decoy instance cannot be mistaken for this run. Both the needle and the
/// log text are folded with ASCII case only — NTFS never folds Unicode lookalikes such as KELVIN SIGN — and verbatim
/// prefixes and escaped separators are normalized by the same helpers. If Discord writes the path in a form the
/// normalization cannot reproduce (escaped/non-ASCII path, an unexpected alias), nothing matches and the smart decoy
/// falls back to its detection timeout instead of reporting a false detection.
fn start_discord_watcher(app: AppHandle) {
    use std::io::{Read, Seek, SeekFrom};
    // Taken before any run can be registered and before the first sleep: the watcher is started from setup.
    let mut logs: HashMap<PathBuf, LogCursor> = discord_logs()
        .into_iter()
        .map(|p| {
            let cursor = match fs::metadata(&p) {
                Ok(m) => LogCursor::AtSnapshot {
                    len: m.len(),
                    created: m.creation_time(),
                },
                Err(_) => LogCursor::UnmeasuredOld,
            };
            (p, cursor)
        })
        .collect();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(1000));
        // Measure log sizes and creation times before snapshotting `waiting`: if a smart decoy is registered and
        // Discord logs `visibleGame=` concurrently, `waiting` sees that run whenever `len` can already contain its
        // line, so `offset` is never fast-forwarded past a fresh detection.
        let measured: Vec<(PathBuf, u64, u64)> = discord_logs()
            .into_iter()
            .filter_map(|log| {
                // A transient failure says nothing about the content: keep the cursor, otherwise old lines would be
                // re-read and an old detection could be taken for a fresh one. A file that disappears keeps its
                // cursor too; if it comes back, its creation time decides whether it is the same incarnation.
                let meta = fs::metadata(&log).ok()?;
                Some((log, meta.len(), meta.creation_time()))
            })
            .collect();
        // Each waiting run carries every full-path spelling Discord may log for it (long on-disk path and, when the
        // volume has one, its 8.3 form). A match is therefore always a complete path: a real game under a folder
        // called "stubs" or another Decoy instance cannot be mistaken for this run.
        let waiting: Vec<(String, u32, u64, Vec<String>)> = {
            let state = app.state::<AppState>();
            let map = lock(&state.running);
            map.values()
                .filter(|r| r.info.smart && !r.info.detected)
                .map(|r| {
                    (
                        r.info.key.clone(),
                        r.info.pid,
                        r.info.started_ms,
                        r.needles.clone(),
                    )
                })
                .collect::<Vec<_>>()
        };
        for (log, len, created) in measured {
            let offset = match logs.get(&log).copied() {
                // did not exist at the snapshot: everything in it was written during this session
                None => 0,
                Some(LogCursor::AtSnapshot {
                    len: at,
                    created: was,
                }) => {
                    if was != created || len < at {
                        0 // replaced or truncated since the snapshot: what is there now is new
                    } else {
                        at // only what was written after the snapshot
                    }
                }
                Some(LogCursor::UnmeasuredOld) => len, // old content of unknown size: skip it
                Some(LogCursor::Reading {
                    offset,
                    created: was,
                }) => {
                    if was != created || len < offset {
                        0 // rotated/replaced or truncated in place
                    } else {
                        offset
                    }
                }
            };
            // Record the position before reading, so a failed open/read does not re-derive a different start.
            logs.insert(log.clone(), LogCursor::Reading { offset, created });
            if len == offset {
                continue;
            }
            if waiting.is_empty() {
                logs.insert(
                    log.clone(),
                    LogCursor::Reading {
                        offset: len,
                        created,
                    },
                );
                continue;
            }
            let from = offset.max(len.saturating_sub(LOG_CATCHUP_MAX_BYTES));
            let skipped = from > offset;
            let Ok(mut f) = fs::File::open(&log) else {
                continue;
            };
            let mut buf = Vec::with_capacity((len - from) as usize);
            if f.seek(SeekFrom::Start(from)).is_err()
                || f.take(len - from).read_to_end(&mut buf).is_err()
            {
                continue;
            }
            // A forced skip starts in the middle of a line: that fragment is useless, drop it.
            let start = if skipped {
                buf.iter()
                    .position(|&b| b == b'\n')
                    .map_or(buf.len(), |i| i + 1)
            } else {
                0
            };
            // Consume complete lines only; the trailing fragment is read again once its newline arrives.
            let end = buf[start..]
                .iter()
                .rposition(|&b| b == b'\n')
                .map_or(start, |i| start + i + 1);
            if end > start {
                let text = String::from_utf8_lossy(&buf[start..end]);
                let mut found: Vec<(String, u32, u64)> = Vec::new();
                for line in text.lines() {
                    if !line.contains("visibleGame=") || line.contains("visibleGame=null") {
                        continue;
                    }
                    let normalized = normalize_log_line(line);
                    for (key, pid, started, needles) in &waiting {
                        if !found.iter().any(|(k, _, _)| k == key)
                            && needles.iter().any(|n| contains_path(&normalized, n))
                        {
                            found.push((key.clone(), *pid, *started));
                        }
                    }
                }
                apply_detections(&app, &found);
            }
            // Advance by what was actually read (not by the metadata snapshot: a growing file must not leave a gap).
            // A single line longer than the catch-up cap is skipped instead of being re-read forever.
            let next = if end == start && buf.len() as u64 >= LOG_CATCHUP_MAX_BYTES {
                from.saturating_add(buf.len() as u64)
            } else {
                from.saturating_add(end as u64)
            };
            logs.insert(
                log.clone(),
                LogCursor::Reading {
                    offset: next,
                    created,
                },
            );
        }
    });
}

#[tauri::command]
fn set_close_to_tray(state: State<AppState>, value: bool) {
    state.close_to_tray.store(value, Ordering::Relaxed);
}

#[tauri::command]
fn set_tray_labels(state: State<AppState>, show: String, stop: String, quit: String) {
    if let Some(items) = lock(&state.tray_items).as_ref() {
        let _ = items[0].set_text(show);
        let _ = items[1].set_text(stop);
        let _ = items[2].set_text(quit);
    }
}

fn explorer_exe() -> Result<PathBuf, String> {
    use windows_sys::Win32::System::SystemInformation::GetWindowsDirectoryW;
    let mut buf = [0u16; 1024];
    let len = unsafe { GetWindowsDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if len == 0 || len >= buf.len() {
        return Err("Не удалось определить системный каталог".into());
    }
    let exe = PathBuf::from(String::from_utf16_lossy(&buf[..len])).join("explorer.exe");
    if !exe.is_file() {
        return Err("explorer.exe не найден".into());
    }
    Ok(exe)
}

fn is_unc_path(path: &Path) -> bool {
    let text = path.to_string_lossy();
    if text.starts_with("\\\\?\\UNC\\") || text.starts_with("\\\\.\\UNC\\") {
        return true;
    }
    let full: &str = &text;
    let text = full.strip_prefix("\\\\?\\").unwrap_or(full);
    text.starts_with("\\\\") || text.starts_with("//")
}

/// Opens a folder in Explorer. Only existing local directories are accepted: no files, no UNC shares and no
/// PATH lookup (Explorer is started by its absolute system path).
#[tauri::command]
async fn open_path(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_path_inner(&path))
        .await
        .map_err(|e| e.to_string())?
}

fn open_path_inner(path: &str) -> Result<(), String> {
    let raw = path.trim();
    if raw.is_empty() {
        return Err("Путь не указан".into());
    }
    if raw.replace('/', "\\").starts_with("\\\\") {
        return Err("Сетевые пути не поддерживаются".into());
    }
    let dir = Path::new(raw);
    if !dir.is_absolute() {
        return Err("Нужен абсолютный путь к каталогу".into());
    }
    if !dir.is_dir() {
        return Err("Каталог не найден".into());
    }
    // Resolve junctions/symlinks too: a local-looking path can point at a UNC share or a mapped network drive.
    let canonical = fs::canonicalize(dir).map_err(|e| format!("Каталог недоступен: {e}"))?;
    if !canonical.is_dir() {
        return Err("Каталог не найден".into());
    }
    if is_unc_path(&canonical) || path_drive_type(&canonical) == Some(DRIVE_REMOTE) {
        return Err("Сетевые пути не поддерживаются".into());
    }
    // Pass the validated canonical path (stripped of `\\?\` when it carries a drive letter) so Explorer does not
    // mis-handle forward slashes, reject a verbatim prefix, or re-resolve junctions after validation.
    let target = {
        use std::os::windows::ffi::OsStringExt;
        let wide: Vec<u16> = canonical.as_os_str().encode_wide().collect();
        let verbatim = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
        let body = wide.strip_prefix(&verbatim).unwrap_or(&wide);
        let has_drive = body.len() >= 2
            && u8::try_from(body[0]).is_ok_and(|b| b.is_ascii_alphabetic())
            && body[1] == b':' as u16;
        if has_drive {
            PathBuf::from(std::ffi::OsString::from_wide(body))
        } else {
            PathBuf::from(raw.replace('/', "\\"))
        }
    };
    Command::new(explorer_exe()?)
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Не удалось открыть каталог: {e}"))
}

// ---------------------------------------------------------------- locate an installed copy

fn norm(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

const DRIVE_REMOVABLE: u32 = 2;
const DRIVE_FIXED: u32 = 3;
const DRIVE_REMOTE: u32 = 4;

fn is_local_drive(drive_type: u32) -> bool {
    drive_type == DRIVE_FIXED || drive_type == DRIVE_REMOVABLE
}

fn drive_type_for_letter(letter: u8) -> u32 {
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    let root = [letter as u16, b':' as u16, b'\\' as u16, 0];
    unsafe { GetDriveTypeW(root.as_ptr()) }
}

/// Drive type of `C:\...` (also accepts a verbatim `\\?\C:\...` path); `None` for UNC/relative paths.
fn path_drive_type(path: &Path) -> Option<u32> {
    let text = path.to_string_lossy();
    let full: &str = &text;
    let text = full.strip_prefix("\\\\?\\").unwrap_or(full);
    let bytes = text.as_bytes();
    (bytes.len() >= 2 && bytes[1] == b':')
        .then(|| drive_type_for_letter(bytes[0].to_ascii_uppercase()))
}

/// Fixed and removable local drives only; remote/optical/nonexistent drives are skipped.
fn game_roots(deadline: Instant) -> (Vec<PathBuf>, bool) {
    let mut v: Vec<PathBuf> = vec![];
    let mut complete = true;
    for l in b'A'..=b'Z' {
        if Instant::now() >= deadline {
            complete = false;
            break;
        }
        if !is_local_drive(drive_type_for_letter(l)) {
            continue;
        }
        let d = format!("{}:\\", l as char);
        for sub in [
            "Games",
            "Games\\Steam\\steamapps\\common",
            "Steam\\steamapps\\common",
            "SteamLibrary\\steamapps\\common",
            "Program Files",
            "Program Files (x86)",
            "XboxGames",
            "Epic Games",
            "Games\\Epic Games",
        ] {
            let p = Path::new(&d).join(sub);
            match fs::metadata(&p) {
                Ok(m) if m.is_dir() => v.push(p),
                Ok(_) => {}
                Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::PermissionDenied) => {
                }
                Err(_) => complete = false,
            }
        }
    }
    for vdf in [
        r"C:\Program Files (x86)\Steam\steamapps\libraryfolders.vdf",
        r"C:\Games\Steam\steamapps\libraryfolders.vdf",
    ] {
        if Instant::now() >= deadline {
            complete = false;
            break;
        }
        match fs::read_to_string(vdf) {
            Ok(text) => {
                for line in text.lines() {
                    if Instant::now() >= deadline {
                        complete = false;
                        break;
                    }
                    if !line.trim().starts_with("\"path\"") {
                        continue;
                    }
                    let Some(p) = line.split('"').nth(3) else {
                        continue;
                    };
                    let p = PathBuf::from(p.replace("\\\\", "\\"))
                        .join("steamapps")
                        .join("common");
                    if path_drive_type(&p).map(is_local_drive).unwrap_or(false) {
                        match fs::metadata(&p) {
                            Ok(m) if m.is_dir() => v.push(p),
                            Ok(_) => {}
                            Err(e)
                                if matches!(
                                    e.kind(),
                                    ErrorKind::NotFound | ErrorKind::PermissionDenied
                                ) => {}
                            Err(_) => complete = false,
                        }
                    }
                }
            }
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::PermissionDenied) => {}
            Err(_) => complete = false,
        }
    }
    v.sort();
    v.dedup();
    (v, complete)
}

/// `Err(())` means the walk was incomplete (deadline, budget or an I/O error other than `PermissionDenied`); a
/// negative answer must not be cached.
fn walk_for_file(
    dir: &Path,
    file: &str,
    depth: u32,
    budget: &mut u32,
    deadline: Instant,
) -> Result<Option<PathBuf>, ()> {
    if Instant::now() >= deadline {
        return Err(());
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::PermissionDenied => return Ok(None),
        Err(_) => return Err(()),
    };
    let mut subdirs = vec![];
    let mut complete = true;
    for entry in entries {
        if *budget == 0 || Instant::now() >= deadline {
            return Err(());
        }
        let entry = match entry {
            Ok(e) => e,
            Err(e) if e.kind() == ErrorKind::PermissionDenied => continue,
            Err(_) => {
                complete = false;
                continue;
            }
        };
        *budget -= 1;
        let p = entry.path();
        let is_dir = match fs::metadata(&p) {
            Ok(m) => m.is_dir(),
            Err(e) if e.kind() == ErrorKind::PermissionDenied => continue,
            Err(_) => {
                complete = false;
                continue;
            }
        };
        if is_dir {
            subdirs.push(p);
        } else if p
            .file_name()
            .map(|n| n.to_string_lossy().eq_ignore_ascii_case(file))
            .unwrap_or(false)
        {
            return Ok(Some(dir.to_path_buf()));
        }
    }
    if depth > 0 {
        for d in subdirs {
            if Instant::now() >= deadline {
                return Err(());
            }
            match walk_for_file(&d, file, depth - 1, budget, deadline) {
                Ok(Some(found)) => return Ok(Some(found)),
                Ok(None) => {}
                Err(()) => complete = false,
            }
        }
    }
    if complete {
        Ok(None)
    } else {
        Err(())
    }
}

struct FoundDir {
    path: Option<PathBuf>,
    checked: Instant,
}

static FIND_CACHE: OnceLock<Mutex<HashMap<String, FoundDir>>> = OnceLock::new();
static FIND_SCAN: Mutex<()> = Mutex::new(());
/// A negative answer is cached briefly, so opening the same card again does not walk the disks again.
const FIND_NEGATIVE_TTL: Duration = Duration::from_secs(300);

fn find_cache_key(exes: &[String]) -> String {
    let mut v: Vec<String> = exes.iter().map(|e| e.to_lowercase()).collect();
    v.sort();
    v.dedup();
    v.join("\u{1f}")
}

fn cached_find(cache: &Mutex<HashMap<String, FoundDir>>, key: &str) -> Option<Option<PathBuf>> {
    let c = lock(cache);
    let hit = c.get(key)?;
    let fresh = match &hit.path {
        Some(p) => p.is_dir(),
        None => hit.checked.elapsed() < FIND_NEGATIVE_TTL,
    };
    fresh.then(|| hit.path.clone())
}

/// True when `dir/<rel>` is a file. `complete` stays false after an I/O error other than "not found" or
/// "permission denied" (such as `Program Files\WindowsApps`), so a negative answer is never cached from an incomplete
/// scan while permanently restricted system folders do not defeat negative caching.
fn rel_is_file(dir: &Path, rel: &str, complete: &mut bool) -> bool {
    match fs::metadata(dir.join(Path::new(rel))) {
        Ok(m) => m.is_file(),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::PermissionDenied) => false,
        Err(_) => {
            *complete = false;
            false
        }
    }
}

/// Returns `(folder, complete)`. `complete == false` means a deadline, budget or I/O error stopped the scan
/// early, so a negative answer must not be cached.
fn scan_installed(exes: &[String]) -> (Option<PathBuf>, bool) {
    let deadline = Instant::now() + FIND_SCAN_DEADLINE;
    let (roots, mut complete) = game_roots(deadline);
    if roots.is_empty() {
        return (None, complete);
    }
    let mut budget: u32 = 60_000;
    for exe in exes {
        if Instant::now() >= deadline {
            return (None, false);
        }
        let parts: Vec<&str> = exe
            .split(['/', '\\'])
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "." && *s != "..")
            .collect();
        let Some(file) = parts.last().copied() else {
            continue;
        };
        // Discord's exe paths are relative to the install folder, but the first component is not always the folder
        // name: "GameName/Binaries/Win64/Game.exe" repeats it, while "_retail_/wow.exe", "_beta_/wow-64.exe" and
        // "win64/gmod.exe" start with a subfolder of the install folder.
        let has_hint = parts.len() > 1 && !parts[0].ends_with(':');
        let hint = has_hint.then(|| norm(parts[0]));
        let full_rel = has_hint.then(|| parts.join("\\"));
        let rest = if has_hint {
            parts[1..].join("\\")
        } else {
            String::new()
        };
        for root in &roots {
            if Instant::now() >= deadline {
                return (None, false);
            }
            let rd = match fs::read_dir(root) {
                Ok(rd) => rd,
                Err(e) if e.kind() == ErrorKind::PermissionDenied => continue,
                Err(_) => {
                    complete = false;
                    continue;
                }
            };
            for child in rd {
                if Instant::now() >= deadline {
                    return (None, false);
                }
                let child = match child {
                    Ok(c) => c,
                    Err(e) if e.kind() == ErrorKind::PermissionDenied => continue,
                    Err(_) => {
                        complete = false;
                        continue;
                    }
                };
                let p = child.path();
                let is_dir = match fs::metadata(&p) {
                    Ok(m) => m.is_dir(),
                    Err(e) if e.kind() == ErrorKind::PermissionDenied => continue,
                    Err(_) => {
                        complete = false;
                        continue;
                    }
                };
                if !is_dir {
                    continue;
                }
                match hint.as_deref() {
                    Some(h) => {
                        // "GameName/Binaries/Win64/Game.exe": the first component is the install folder itself, and
                        // the rest of the path must really exist below it (not just a same-named folder).
                        let named = norm(&child.file_name().to_string_lossy()) == h
                            && rel_is_file(&p, &rest, &mut complete);
                        // "_retail_/wow.exe": the whole relative path is below the install folder, so any folder
                        // under a game root that contains it is the install folder.
                        let under = full_rel
                            .as_deref()
                            .is_some_and(|rel| rel_is_file(&p, rel, &mut complete));
                        if named || under {
                            return (Some(p), true);
                        }
                    }
                    None => {
                        if budget == 0 {
                            complete = false;
                            continue;
                        }
                        match walk_for_file(&p, file, 2, &mut budget, deadline) {
                            Ok(Some(found)) => return (Some(found), true),
                            Ok(None) => {}
                            Err(()) => complete = false,
                        }
                    }
                }
            }
        }
    }
    (None, complete && budget > 0)
}

#[tauri::command]
async fn find_installed(exes: Vec<String>) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        if exes.is_empty() {
            return None;
        }
        let key = find_cache_key(&exes);
        let cache = FIND_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        if let Some(hit) = cached_find(cache, &key) {
            return hit.map(|p| p.to_string_lossy().to_string());
        }
        // one scan at a time; a second request for the same list sees the cache filled by the first
        let _scan = lock(&FIND_SCAN);
        if let Some(hit) = cached_find(cache, &key) {
            return hit.map(|p| p.to_string_lossy().to_string());
        }
        let (found, complete) = scan_installed(&exes);
        if found.is_some() || complete {
            let entry = FoundDir {
                path: found.clone(),
                checked: Instant::now(),
            };
            let mut c = lock(cache);
            if c.len() > 256 {
                c.clear();
            }
            c.insert(key, entry);
        }
        found.map(|p| p.to_string_lossy().to_string())
    })
    .await
    .ok()
    .flatten()
}

// ---------------------------------------------------------------- CLI

fn parse_minutes(raw: &str) -> Result<u64, String> {
    let minutes: u64 = raw.trim().parse().map_err(|_| {
        format!(
            "Минуты должны быть целым числом от {MIN_MINUTES} до {MAX_MINUTES} (0 — бесконечно)"
        )
    })?;
    if !(MIN_MINUTES..=MAX_MINUTES).contains(&minutes) {
        return Err(format!(
            "Минуты должны быть от {MIN_MINUTES} до {MAX_MINUTES} (0 — бесконечно)"
        ));
    }
    Ok(minutes)
}

fn parse_launch_args(argv: &[String]) -> Result<Option<(String, u64)>, String> {
    let Some(i) = argv.iter().position(|a| a == "--launch") else {
        return Ok(None);
    };
    let exe = argv
        .get(i + 1)
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && !s.starts_with("--"))
        .ok_or("--launch требует путь к exe")?;
    let minutes = match argv.get(i + 2) {
        Some(raw) => parse_minutes(raw)?,
        None => DEFAULT_MINUTES,
    };
    Ok(Some((exe.to_string(), minutes)))
}

struct CliCandidate {
    score: usize,
    launcher: bool,
    id: String,
    name: String,
}

fn cli_fallback(exe: &str) -> (String, String) {
    let stem = Path::new(exe)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("game");
    (format!("cli:{}", stem.to_lowercase()), stem.to_string())
}

/// Resolves a real game id/name from the cached Discord catalog, so a CLI decoy is not an anonymous `cli` entry.
/// For a bare executable name, non-launcher entries win; an ambiguous match falls back to `cli:<stem>`.
fn resolve_cli_game(app: &AppHandle, exe: &str) -> (String, String) {
    let user = exe.replace('/', "\\").to_lowercase();
    let bare = !user.contains('\\') && !user.contains(':');
    let file = user.rsplit('\\').next().unwrap_or("").to_string();
    let mut candidates: Vec<CliCandidate> = Vec::new();
    if let Some(cache) = read_cache(app) {
        for g in &cache.games {
            for e in &g.exes {
                let rel = e.name.replace('/', "\\").to_lowercase();
                let rel = rel.trim_start_matches('\\');
                if rel.is_empty() {
                    continue;
                }
                let score = if bare {
                    if rel.rsplit('\\').next().unwrap_or(rel) == file.as_str() {
                        1
                    } else {
                        continue;
                    }
                } else {
                    let suffix = format!("\\{rel}");
                    if user.as_str() == rel {
                        rel.len() + 1
                    } else if user.ends_with(&suffix) {
                        suffix.len()
                    } else {
                        continue;
                    }
                };
                candidates.push(CliCandidate {
                    score,
                    launcher: e.launcher,
                    id: g.id.clone(),
                    name: g.name.clone(),
                });
            }
        }
    }
    if candidates.is_empty() {
        return cli_fallback(exe);
    }
    let max_score = candidates.iter().map(|c| c.score).max().unwrap_or(0);
    let at_max: Vec<CliCandidate> = candidates
        .into_iter()
        .filter(|c| c.score == max_score)
        .collect();
    let non_launchers: Vec<&CliCandidate> = at_max.iter().filter(|c| !c.launcher).collect();
    let chosen: Vec<&CliCandidate> = if non_launchers.is_empty() {
        at_max.iter().collect()
    } else {
        non_launchers
    };
    if let Some(first) = chosen.first() {
        if chosen.iter().all(|c| c.id == first.id) {
            return (first.id.clone(), first.name.clone());
        }
    }
    cli_fallback(exe)
}

fn try_cli_launch(app: &AppHandle, argv: &[String]) {
    let parsed = match parse_launch_args(argv) {
        Ok(v) => v,
        Err(e) => {
            log_error(&format!("CLI: {e}"));
            notify_error(app, &e);
            show_main(app);
            return;
        }
    };
    let Some((exe, minutes)) = parsed else { return };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let cache_app = app.clone();
        let has_cache = tauri::async_runtime::spawn_blocking(move || {
            read_cache(&cache_app)
                .map(|c| !c.games.is_empty())
                .unwrap_or(false)
        })
        .await
        .unwrap_or(false);
        if !has_cache {
            match tokio::time::timeout(Duration::from_secs(5), refresh_games_impl(&app)).await {
                Ok(Ok(_)) => {}
                Ok(Err(e)) => log_error_async(format!("CLI games catalog: {e}")).await,
                Err(_) => log_error_async("CLI games catalog: timeout".to_string()).await,
            }
        }
        let launch_app = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let (game_id, game_name) = resolve_cli_game(&launch_app, &exe);
            // CLI follows the UI's default smart timer: wait for Discord to notice the decoy, with the same fallback.
            let result = launch_inner(
                &launch_app,
                game_id,
                game_name,
                exe.clone(),
                minutes,
                true,
                false,
                true,
                String::new(),
                String::new(),
            );
            if let Err(e) = result {
                log_error(&format!("CLI --launch {exe}: {e}"));
                notify_error(&launch_app, &e);
                show_main(&launch_app);
            }
        })
        .await;
    });
}

// ---------------------------------------------------------------- app

/// Opens a link from the project's GitHub repository in the default browser (nothing else is allowed).
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let allowed = url == "https://github.com/leon03131/Decoy"
        || url.starts_with("https://github.com/leon03131/Decoy/");
    if !allowed {
        return Err("Можно открыть только ссылки на репозиторий проекта".into());
    }
    Command::new(explorer_exe()?)
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Не удалось открыть ссылку: {e}"))
}

pub fn run() {
    // A portable update stages the new exe and asks the freshly started copy to finish the replacement before the
    // single-instance lock and the WebView2 data folder are touched.
    if let Err(e) = update::complete_portable_update_if_requested() {
        log_error(&format!("portable update: {e}"));
        std::process::exit(1);
    }

    // Legacy 0.2.2 update flow and failed-helper restarts: wait for the previous Decoy process before taking the
    // single-instance lock, validating its image so a reused PID cannot stall startup.
    if let Some(pid) = update::wait_pid_from_args() {
        let expected = update::expected_previous_image();
        if let Err(e) = update::wait_for_previous_process(pid, None, expected.as_deref(), 20_000) {
            log_error(&format!("wait-pid {pid}: {e}"));
        }
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // The second process only reports its argv; a real launch is executed by this (first) instance.
            if argv.iter().any(|a| a == "--launch") {
                try_cli_launch(app, &argv);
            } else {
                show_main(app);
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(update::UpdateState::default())
        .manage(AppState {
            running: Mutex::new(HashMap::new()),
            stub_ops: Mutex::new(()),
            stop_epoch: AtomicU64::new(0),
            stop_seq: AtomicU64::new(0),
            launches: LaunchTracker::new(),
            job: make_job(),
            close_to_tray: AtomicBool::new(true),
            shutdown_cleaned: AtomicBool::new(false),
            tray_items: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            discord_memory,
            update::check_update,
            update::download_update,
            update::install_update,
            open_url,
            get_games,
            refresh_games,
            launch,
            stop,
            stop_all,
            list_running,
            discord_running,
            set_close_to_tray,
            set_tray_labels,
            app_info,
            open_path,
            find_installed
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let state = window.app_handle().state::<AppState>();
                if state.close_to_tray.load(Ordering::Relaxed) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            // Only the first instance reaches setup (single-instance has already been initialized), so a second
            // process cannot clean up update artifacts behind the running one.
            if let Err(e) = update::recover_portable_artifacts() {
                log_error(&format!("portable update recovery: {e}"));
                // The current exe is already running; recovery is best-effort cleanup and must not block startup.
            }

            // The main window is created here (not from the config) so portable mode can point WebView2 at a
            // data folder next to the exe.
            let cfg = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
                .ok_or_else(|| "main window config is missing".to_string())?;
            let mut window = tauri::WebviewWindowBuilder::from_config(app.handle(), &cfg)?;
            if let Some(root) = portable_root() {
                window = window.data_directory(root.join("webview"));
            }
            window.build()?;

            let show = MenuItemBuilder::with_id("show", "Открыть Decoy").build(app)?;
            let stop_item =
                MenuItemBuilder::with_id("stop", "Остановить все заглушки").build(app)?;
            let quit = MenuItemBuilder::with_id("quit", "Выйти").build(app)?;
            let menu = MenuBuilder::new(app)
                .items(&[&show, &stop_item, &quit])
                .build()?;
            {
                let state = app.state::<AppState>();
                *lock(&state.tray_items) = Some([show.clone(), stop_item.clone(), quit.clone()]);
            }
            TrayIconBuilder::new()
                .icon(
                    app.default_window_icon()
                        .cloned()
                        .ok_or_else(|| "the window icon is missing".to_string())?,
                )
                .tooltip("Decoy")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, ev| match ev.id().as_ref() {
                    "show" => show_main(app),
                    "stop" => {
                        // never block the event loop with thousands of kill/wait/delete calls
                        let app = app.clone();
                        std::thread::spawn(move || {
                            let _ = kill_all(&app);
                        });
                    }
                    "quit" => {
                        let state = app.state::<AppState>();
                        if !state.shutdown_cleaned.swap(true, Ordering::SeqCst) {
                            let app = app.clone();
                            std::thread::spawn(move || {
                                let _ = kill_all_bounded(&app);
                                app.exit(0);
                            });
                        }
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, ev| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = ev
                    {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;

            // Leftovers from a crash, a kill or an older version: decoys only exist while Decoy runs. Kill any decoy
            // process still alive below the decoy folder (the decoys' own watchdog and the job object normally
            // make that impossible; this is the third layer), then wipe the folder.
            if let Ok(dir) = stubs_dir(app.handle()) {
                // Only a real folder is swept and wiped. A junction planted at `stubs` must not make the startup
                // sweep search (or the final wipe delete) a foreign directory; cleanups refuse to work through it,
                // so such a folder is left untouched and reported.
                match fs::symlink_metadata(&dir) {
                    Ok(m) if m.is_dir() && !is_reparse(&m) => {
                        sweep_leftover_stubs(&dir);
                        match fs::remove_dir_all(&dir) {
                            Ok(()) => {}
                            Err(e) if e.kind() == ErrorKind::NotFound => {}
                            Err(e) => {
                                log_error(&format!("startup sweep: remove {}: {e}", dir.display()))
                            }
                        }
                    }
                    Ok(_) => log_error("startup sweep: каталог заглушек указывает через ссылку"),
                    Err(e) if e.kind() == ErrorKind::NotFound => {}
                    Err(e) => log_error(&format!("startup sweep: {}: {e}", dir.display())),
                }
            }
            start_discord_watcher(app.handle().clone());
            start_discord_guard(app.handle().clone());

            // `decoy.exe --launch <exe path> [minutes]` starts a decoy right away (handy for scripts and tests)
            let args: Vec<String> = std::env::args_os()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            try_cli_launch(app.handle(), &args);
            Ok(())
        })
        .build(tauri::generate_context!());

    let app = match app {
        Ok(app) => app,
        Err(e) => {
            log_error(&format!("startup: {e}"));
            std::process::exit(1);
        }
    };

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            let state = handle.state::<AppState>();
            if !state.shutdown_cleaned.swap(true, Ordering::SeqCst) {
                // bounded: the job object, the decoys' parent watchdog and the next start's sweep are the guarantees
                let _ = kill_all_bounded(handle);
            }
        }
    });
}
