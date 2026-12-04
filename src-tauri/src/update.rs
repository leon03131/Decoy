//! Signed self-update from GitHub releases.
//!
//! The release publishes `latest.json` (see scripts/make-release.ps1) next to the installer and the portable zip.
//! Every file is signed with the project's private key (kept offline) and the matching public key is baked into the
//! app (`plugins.updater.pubkey`), so a tampered or foreign file is refused even if the GitHub account were compromised.
//!
//! * installed copy  -> the signed NSIS installer is downloaded, verified and run (per-user, passive mode)
//! * portable copy   -> the signed portable zip is downloaded and extracted. The portable target is the actual exe
//!   (`decoy.exe` for the official zip, or a renamed executable); `<target>.new` is written, flushed and compared
//!   byte-for-byte with the verified archive, the current target is copied to `<target>.old`, then the staged exe is
//!   started with `--complete-portable-update <old pid>` (plus its creation time on current versions) and the old
//!   process exits. The staged process waits for that exact process, retries transient locks, atomically replaces the
//!   target (MoveFileExW) and continues its normal startup. A failure is logged and shown in a message box before the
//!   helper exits, because no WebView exists yet.
//!
//! `recover_portable_artifacts` runs at every portable startup (after `complete_portable_update_if_requested`): it
//! may place a recovery copy only when the target is proven missing (never replacing an existing target), quarantines
//! stale `.new`/`.tmp` artifacts, removes abandoned `.stale-*` quarantine files, and keeps `.old` as the single
//! bounded rollback copy replaced by the next update.
use std::io::{Cursor, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

const COMPLETE_PORTABLE_UPDATE: &str = "--complete-portable-update";
const WAIT_PID_FLAG: &str = "--wait-pid";
/// Optional third/fourth helper arguments: the old process creation time in FILETIME ticks. Legacy updaters pass only
/// the pid, so the helper still has to support the two-argument form.
const HELPER_START_FLAG: &str = "--helper-start";
const LEGACY_WAIT_TIMEOUT_MS: u32 = 5_000;
const OLD_PROCESS_TIMEOUT_MS: u32 = 120_000;
const ATOMIC_REPLACE_TIMEOUT: Duration = Duration::from_secs(60);
/// A sharing/lock violation is transient for the whole `ATOMIC_REPLACE_TIMEOUT`; `ERROR_ACCESS_DENIED` is different:
/// an AV filter or a file pending deletion can deny access briefly, but a read-only file or an ACL denial is
/// permanent. Give access-denied only this short window instead of retrying it for a pointless minute.
const ACCESS_DENIED_GRACE: Duration = Duration::from_secs(5);
const REPLACE_RETRY_DELAY: Duration = Duration::from_millis(300);
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const DETACHED_PROCESS: u32 = 0x0000_0008;
/// Must match the release script's minimum for the published portable `decoy.exe` (1_000_000 bytes).
const MIN_EXE_SIZE: u64 = 1_000_000;
const MAX_EXE_SIZE: u64 = 128 * 1024 * 1024;
/// A fresh `.new` may belong to another process that is in the middle of an update; do not delete it as stale.
const STALE_ARTIFACT_AGE: Duration = Duration::from_secs(15 * 60);
/// Abandoned quarantine files are removed in bounded batches so one huge folder cannot slow startup.
const QUARANTINE_SCAN_LIMIT: usize = 512;
const QUARANTINE_CLEANUP_LIMIT: usize = 32;

#[derive(Default)]
pub struct UpdateState {
    /// One lock for the whole update lifecycle: a check can never race a download or an install, and bytes are only
    /// ever stored together with the `Update` they were verified against.
    slot: tokio::sync::Mutex<UpdateSlot>,
}

#[derive(Default)]
struct UpdateSlot {
    update: Option<Update>,
    bytes: Option<Vec<u8>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    /// true when the files for this update are already downloaded and verified
    ready: bool,
}

fn build_updater(
    app: &AppHandle,
    timeout: Duration,
) -> Result<tauri_plugin_updater::Updater, String> {
    let mut builder = app.updater_builder().timeout(timeout);
    if crate::portable_root().is_some() {
        // the manifest has a separate entry (zip + signature) for portable copies
        builder = builder.target("windows-x86_64-portable");
    }
    // testing hook: point the app at a local manifest (the signature check still applies)
    if let Ok(url) = std::env::var("DECOY_UPDATE_URL") {
        let url = url.parse().map_err(|e| format!("DECOY_UPDATE_URL: {e}"))?;
        builder = builder.endpoints(vec![url]).map_err(|e| e.to_string())?;
    }
    builder.build().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    state: tauri::State<'_, UpdateState>,
) -> Result<Option<UpdateInfo>, String> {
    let mut slot = state.slot.lock().await;
    let found = build_updater(&app, CHECK_TIMEOUT)?
        .check()
        .await
        .map_err(|e| e.to_string())?;
    let Some(update) = found else {
        slot.update = None;
        slot.bytes = None;
        return Ok(None);
    };

    let same_version = slot.update.as_ref().is_some_and(|current| {
        current.version == update.version && current.target == update.target
    });
    if same_version {
        // A release is immutable, but re-checking the cached bytes against the freshly fetched manifest keeps the
        // invariant even if the channel or the published artifacts changed. Invalid bytes are dropped, not reused.
        if slot
            .bytes
            .as_ref()
            .is_some_and(|bytes| update.verify(bytes.as_slice()).is_err())
        {
            slot.bytes = None;
        }
    } else {
        // A different version: the earlier download is useless.
        slot.bytes = None;
    }
    let info = UpdateInfo {
        version: update.version.clone(),
        ready: slot.bytes.is_some(),
    };
    slot.update = Some(update);
    Ok(Some(info))
}

/// Downloads the update and checks its signature. Progress is reported with the `update-progress` event.
#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    state: tauri::State<'_, UpdateState>,
) -> Result<(), String> {
    let mut slot = state.slot.lock().await;
    if slot.bytes.is_some() {
        return Ok(());
    }
    let mut update = slot.update.clone().ok_or("no update to download")?;
    // `Update.timeout` is not inherited from the check request; set a finite download timeout explicitly.
    update.timeout = Some(DOWNLOAD_TIMEOUT);
    let mut downloaded: u64 = 0;
    let handle = app.clone();
    let bytes = update
        .download(
            move |chunk, total| {
                downloaded += chunk as u64;
                let _ = handle.emit(
                    "update-progress",
                    serde_json::json!({ "downloaded": downloaded, "total": total }),
                );
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    slot.bytes = Some(bytes);
    Ok(())
}

/// Starts the downloaded update. Running decoys are stopped first (they cannot survive a restart).
///
/// A successful return means only that the installer was launched or the portable helper was accepted and started;
/// it does not mean the update is installed. On portable copies the helper replaces the exe in the new process after
/// this one exits, so callers must not report completion from the return value alone.
#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: tauri::State<'_, UpdateState>,
) -> Result<(), String> {
    let mut slot = state.slot.lock().await;
    let update = slot.update.clone().ok_or("no update to install")?;
    // Clone instead of take: a failed install leaves the verified bytes available for another attempt.
    let bytes = slot
        .bytes
        .clone()
        .ok_or("the update is not downloaded yet")?;
    // Re-bind the bytes to this exact update (version, target and signature) before touching any running decoy.
    if let Err(e) = update.verify(bytes.as_slice()) {
        slot.bytes = None;
        return Err(format!("the downloaded update is not valid: {e}"));
    }

    let portable = crate::portable_root().is_some();
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        // The app is about to exit; leftover decoys are covered by their parent watchdog, the job object and the
        // next start's sweep. Do not turn a cleanup warning into a failed update.
        if let Err(error) = crate::kill_all(&handle) {
            crate::log_error(&format!("kill all before update: {error}"));
        }
        if portable {
            apply_portable(&handle, bytes.as_slice())
        } else {
            // runs the signed installer and exits the app; the installer starts the new version when it is done
            update.install(bytes).map_err(|e| e.to_string())
        }
    })
    .await
    .map_err(|e| e.to_string())??;

    // Reached after the installer or the portable helper was accepted; the Windows installer normally exits this
    // process first, and the portable helper finishes the replacement in the new process. This is not proof that the
    // update is installed, only that no error was reported while starting or staging it.
    slot.bytes = None;
    slot.update = None;
    Ok(())
}

/// True for a normal Windows executable name ending in `.exe` (the only portable update target we support).
fn is_exe_file_name(path: &Path) -> bool {
    path.file_name().is_some_and(|name| {
        name.to_string_lossy()
            .to_ascii_lowercase()
            .ends_with(".exe")
    })
}

/// `.old` is the single bounded rollback copy. It may be replaced by the next update, but never deleted by cleanup.
fn is_rollback_artifact(path: &Path) -> bool {
    path.file_name().is_some_and(|name| {
        name.to_string_lossy()
            .to_ascii_lowercase()
            .ends_with(".exe.old")
    })
}

/// A symlink entry can be renamed/removed without touching its target; this is relevant for stale artifact cleanup.
fn is_symlink_entry(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

/// `<target>` from `<target>.exe.<ext>` for any extension in `extensions`. A user file named `Decoy.new` or
/// `Decoy.old` is NOT treated as an update artifact.
fn exe_artifact_target(path: &Path, extensions: &[&str]) -> Option<PathBuf> {
    let extension = path.extension()?.to_string_lossy();
    if !extensions
        .iter()
        .any(|ext| extension.as_ref().eq_ignore_ascii_case(ext))
    {
        return None;
    }
    let stem = path.file_stem()?;
    if !stem
        .to_string_lossy()
        .to_ascii_lowercase()
        .ends_with(".exe")
    {
        return None;
    }
    Some(path.with_file_name(stem))
}

/// `<target>` from `<target>.exe.new` / `<target>.exe.old`.
fn artifact_target(path: &Path) -> Option<PathBuf> {
    exe_artifact_target(path, &["new", "old"])
}

/// `<target>` from a staged `<target>.exe.new` path.
fn staged_target(path: &Path) -> Option<PathBuf> {
    exe_artifact_target(path, &["new"])
}

fn artifact_path(target: &Path, suffix: &str) -> Result<PathBuf, String> {
    let name = target
        .file_name()
        .ok_or_else(|| format!("{} has no file name", target.display()))?;
    let mut name = name.to_os_string();
    name.push(suffix);
    Ok(target.with_file_name(name))
}

/// Resolves the on-disk exe used by the portable updater. After the helper moves `<target>.new` to `<target>`,
/// Windows may keep reporting the original `.new` path; prefer the real sibling so a later update in the same session
/// targets the file that is actually on disk. Renamed portable builds are supported: the actual exe name is the target.
fn update_exe_path() -> Result<PathBuf, String> {
    let exe = std::env::current_exe()
        .map_err(|e| format!("cannot locate the portable executable: {e}"))?;
    if let Some(target) = artifact_target(&exe) {
        if target.is_file() {
            return Ok(target);
        }
        return Err(format!(
            "{} is missing next to {}",
            target.display(),
            exe.display()
        ));
    }
    Ok(exe)
}

/// Rejects the static cases where the helper would be doomed to fail: a non-file, read-only file or a missing parent.
/// This also runs while the app itself is still using the target, so it deliberately does not test sharing or delete
/// permissions; the helper re-checks those after the old process exits and MoveFileEx remains authoritative.
fn ensure_replaceable(path: &Path) -> Result<(), String> {
    let meta =
        std::fs::metadata(path).map_err(|e| format!("cannot inspect {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a file", path.display()));
    }
    if meta.permissions().readonly() {
        return Err(format!(
            "{} is read-only; the portable update cannot replace it",
            path.display()
        ));
    }
    let parent = path
        .parent()
        .ok_or_else(|| format!("{} has no parent folder", path.display()))?;
    if !parent.is_dir() {
        return Err(format!("{} is not a folder", parent.display()));
    }
    Ok(())
}

/// One-shot best-effort probe: can this process delete/rename the directory entry? The check opens the entry itself
/// for DELETE (never through a link) and, on a file-level denial, its folder for FILE_DELETE_CHILD — MoveFileEx allows
/// either right (see its remarks on ACLs). A write-open would not test DELETE permission, so it is not used here.
/// Modern Windows may allow delete access to a running image, so a running exe is rejected explicitly. A running image
/// may still appear between the probe and the rename; MoveFileEx stays authoritative. The helper's post-exit check
/// uses `wait_until_replaceable` so a transient lock is retried instead of becoming fatal.
fn target_can_be_replaced(path: &Path) -> bool {
    target_can_be_replaced_mode(path, true)
}

/// Strict variant without the parent `FILE_DELETE_CHILD` fallback, used by `cleanup_artifact` so a file-level
/// `ERROR_ACCESS_DENIED` (`STATUS_DELETE_PENDING`, AV minifilter, mapped image) is not masked by folder rights.
fn target_can_be_replaced_strict(path: &Path) -> bool {
    target_can_be_replaced_mode(path, false)
}

fn target_can_be_replaced_mode(path: &Path, allow_parent_fallback: bool) -> bool {
    if std::fs::symlink_metadata(path).is_err() {
        return true; // absent (or already gone): nothing to protect
    }
    !artifact_is_running(path) && probe_delete_access(path, allow_parent_fallback).is_ok()
}

#[derive(Debug)]
struct ProbeError {
    code: u32,
    message: String,
    /// A static condition (folder, read-only attribute) that retrying cannot fix, even though it reuses
    /// `ERROR_ACCESS_DENIED` to keep the call sites simple.
    permanent: bool,
}

/// Checks `FILE_DELETE_CHILD` on `path`'s parent directory, which also allows rename/delete under `MoveFileExW` when
/// file-level `DELETE` is absent from the entry's ACL.
fn probe_parent_delete_child(path: &Path) -> Option<Result<(), ProbeError>> {
    use windows_sys::Win32::Storage::FileSystem::{FILE_DELETE_CHILD, FILE_FLAG_BACKUP_SEMANTICS};

    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())?;
    Some(open_delete_handle(
        parent,
        FILE_DELETE_CHILD,
        FILE_FLAG_BACKUP_SEMANTICS,
    ))
}

/// Absent entries are fine (nothing to replace). A read-only file or folder entry is rejected explicitly: opening a
/// read-only file for DELETE can succeed even though deleting/replacing it is refused. When `allow_parent_fallback`
/// is `false`, file-level `ERROR_ACCESS_DENIED` is returned directly so callers can retry or avoid masking transient
/// locks (`STATUS_DELETE_PENDING`, AV minifilters) behind the parent directory's `FILE_DELETE_CHILD` right.
fn probe_delete_access(path: &Path, allow_parent_fallback: bool) -> Result<(), ProbeError> {
    use windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED;
    use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_FLAG_OPEN_REPARSE_POINT};

    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(ProbeError {
                code: error.raw_os_error().unwrap_or(0) as u32,
                message: error.to_string(),
                permanent: true,
            })
        }
    };
    if meta.is_dir() {
        return Err(ProbeError {
            code: ERROR_ACCESS_DENIED,
            message: "it is a folder, not a file".into(),
            permanent: true,
        });
    }
    if meta.permissions().readonly() {
        return Err(ProbeError {
            code: ERROR_ACCESS_DENIED,
            message: "it is read-only".into(),
            permanent: true,
        });
    }

    match open_delete_handle(path, DELETE, FILE_FLAG_OPEN_REPARSE_POINT) {
        Ok(()) => Ok(()),
        Err(error) if allow_parent_fallback && error.code == ERROR_ACCESS_DENIED => {
            // Renaming also succeeds with FILE_DELETE_CHILD on the parent folder, so a file-level denial alone is not
            // proof of a permanent ACL failure.
            match probe_parent_delete_child(path) {
                Some(Ok(())) => Ok(()),
                Some(Err(parent_error)) if parent_error.code != ERROR_ACCESS_DENIED => {
                    Err(parent_error)
                }
                _ => Err(error),
            }
        }
        Err(error) => Err(error),
    }
}

fn open_delete_handle(path: &Path, access: u32, flags: u32) -> Result<(), ProbeError> {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: `wide` is NUL-terminated and outlives the call; no security attributes or template are used.
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            flags,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        let code = unsafe { GetLastError() };
        if code == ERROR_FILE_NOT_FOUND || code == ERROR_PATH_NOT_FOUND {
            return Ok(()); // the entry disappeared between the metadata check and the open
        }
        return Err(ProbeError {
            code,
            message: std::io::Error::from_raw_os_error(code as i32).to_string(),
            permanent: false,
        });
    }
    // SAFETY: a real handle returned by CreateFileW is closed exactly once.
    unsafe { CloseHandle(handle) };
    Ok(())
}

/// True while an error may still clear on its own. Sharing/lock violations get the full atomic-replace budget;
/// access denied gets only the short AV/pending-delete window, then it is treated as a permanent ACL/attribute deny.
fn replace_error_is_retryable(
    code: u32,
    permanent: bool,
    denied_since: &mut Option<Instant>,
    deadline: Instant,
) -> bool {
    use windows_sys::Win32::Foundation::{
        ERROR_ACCESS_DENIED, ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION,
    };

    if permanent {
        return false;
    }
    let now = Instant::now();
    match code {
        ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION => {
            *denied_since = None;
            now < deadline
        }
        ERROR_ACCESS_DENIED => {
            let since = *denied_since.get_or_insert(now);
            now < deadline && now.duration_since(since) < ACCESS_DENIED_GRACE
        }
        _ => false,
    }
}

/// Waits for a transient lock on a path the helper is about to replace. The bounded policy matches `atomic_move`;
/// a permanent denial (read-only/ACL) fails after the short access-denied grace instead of a pointless 60 s retry.
fn wait_until_replaceable(path: &Path) -> Result<(), String> {
    let deadline = Instant::now() + ATOMIC_REPLACE_TIMEOUT;
    let mut denied_since = None;
    loop {
        // Probe file-level DELETE without parent fallback during retries so parent FILE_DELETE_CHILD never masks
        // transient STATUS_DELETE_PENDING / AV minifilter ERROR_ACCESS_DENIED locks on iteration 0.
        match probe_delete_access(path, false) {
            Ok(()) => return Ok(()),
            Err(error) => {
                if !replace_error_is_retryable(
                    error.code,
                    error.permanent,
                    &mut denied_since,
                    deadline,
                ) {
                    // Once the full access-denied grace has elapsed, allow parent FILE_DELETE_CHILD to defer to the
                    // authoritative MoveFileExW call so legitimate parent-ACL-only delete rights still succeed.
                    if !error.permanent
                        && error.code == windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED
                        && denied_since.is_some_and(|since| since.elapsed() >= ACCESS_DENIED_GRACE)
                        && matches!(probe_parent_delete_child(path), Some(Ok(())))
                    {
                        return Ok(());
                    }
                    let detail = if error.permanent {
                        error.message
                    } else {
                        match error.code {
                            windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED => format!(
                                "{} (waited {} s for a temporary AV/pending-delete lock; deleting/renaming is denied by the file attributes or ACLs)",
                                error.message,
                                ACCESS_DENIED_GRACE.as_secs()
                            ),
                            windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION
                            | windows_sys::Win32::Foundation::ERROR_LOCK_VIOLATION => format!(
                                "{} (still in use after {} s)",
                                error.message,
                                ATOMIC_REPLACE_TIMEOUT.as_secs()
                            ),
                            _ => error.message,
                        }
                    };
                    return Err(format!("{} cannot be replaced: {detail}", path.display()));
                }
                std::thread::sleep(REPLACE_RETRY_DELAY);
            }
        }
    }
}

/// Replaces the portable target with the one from the (already verified) zip and starts the staged helper.
fn apply_portable(app: &AppHandle, zip_bytes: &[u8]) -> Result<(), String> {
    let exe = update_exe_path()?;
    if !is_exe_file_name(&exe) {
        return Err(format!(
            "the portable update requires an .exe target, not {}",
            exe.display()
        ));
    }
    ensure_replaceable(&exe)?;
    let dir = exe.parent().ok_or("cannot find the program folder")?;
    let new_exe = extract_portable_exe(zip_bytes)?;

    // Check the previous backup before spending time on a staged file: a read-only or in-use `.old` would make the
    // helper fail after this process exits. If this very process was started from the backup path (manual .old
    // launch), leave it alone here; the helper refreshes it after this process exits.
    let backup = artifact_path(&exe, ".old")?;
    let backup_is_running = std::env::current_exe()
        .ok()
        .is_some_and(|current| image_path_eq(&current, &backup));
    if !backup_is_running && !target_can_be_replaced(&backup) {
        return Err(format!("{} is in use or protected", backup.display()));
    }

    // Write and verify the staged copy before anything else is touched. The working target stays in place.
    let staged = artifact_path(&exe, ".new")?;
    write_verified_staged(&staged, &new_exe)?;

    // Keep a full copy of the working exe next to it. A copy (not a rename) means the target never disappears if
    // this process fails or is killed in the middle. The previous backup is replaced only after the new copy is ready.
    if !backup_is_running {
        write_backup(&exe, &backup)?;
    }

    // The staged process waits for this exact PID to exit, replaces the target atomically, and only then starts
    // normally. The creation time lets it reject a reused PID; legacy updaters pass only the PID and fall back to an
    // image-name check. This process does not touch either file after spawning the helper.
    let mut helper = Command::new(&staged);
    helper
        .arg(COMPLETE_PORTABLE_UPDATE)
        .arg(std::process::id().to_string());
    if let Some(start) = current_process_start_time().filter(|start| *start != 0) {
        helper.arg(HELPER_START_FLAG).arg(start.to_string());
    }
    helper
        .current_dir(dir)
        .creation_flags(DETACHED_PROCESS)
        .spawn()
        .map_err(|e| format!("cannot start the update helper: {e}"))?;

    app.exit(0);
    Ok(())
}

/// Pulls exactly one `decoy.exe` entry out of the signed portable zip. Nothing is written to disk here.
fn extract_portable_exe(zip_bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(zip_bytes))
        .map_err(|e| format!("bad update archive: {e}"))?;
    let mut found: Option<Vec<u8>> = None;
    for i in 0..archive.len() {
        let file = archive.by_index(i).map_err(|e| e.to_string())?;
        let Ok(name) = file.name().map(|n| n.replace('\\', "/").to_lowercase()) else {
            continue;
        };
        let is_decoy = name == "decoy.exe" || name.ends_with("/decoy.exe");
        if !is_decoy {
            continue;
        }
        if found.is_some() {
            return Err("the update archive contains more than one decoy.exe".into());
        }
        if name.split('/').any(|part| part == "..") {
            return Err("the update archive contains an unsafe decoy.exe path".into());
        }
        if !file.is_file() {
            return Err("the update archive's decoy.exe is not a regular file".into());
        }
        let declared = file.size();
        if !(MIN_EXE_SIZE..=MAX_EXE_SIZE).contains(&declared) {
            return Err(format!(
                "the update archive's decoy.exe has an unexpected declared size ({declared} bytes)"
            ));
        }
        let mut buf = Vec::with_capacity(declared as usize);
        let mut limited = file.take(MAX_EXE_SIZE + 1);
        limited
            .read_to_end(&mut buf)
            .map_err(|e| format!("cannot read decoy.exe from the update archive: {e}"))?;
        let actual = buf.len() as u64;
        if !(MIN_EXE_SIZE..=MAX_EXE_SIZE).contains(&actual) {
            return Err(format!(
                "the update archive's decoy.exe has an unexpected size ({actual} bytes)"
            ));
        }
        if &buf[..2] != b"MZ" {
            return Err("the update archive does not contain a valid decoy.exe".into());
        }
        found = Some(buf);
    }
    found.ok_or_else(|| "decoy.exe is missing from the update archive".into())
}

/// Writes the verified bytes to `path` through `<path>.tmp`, flushes them, compares the temp file exactly, then
/// atomically swaps it into place. A crash can leave a temp file, but never a partially written final `.new`.
fn write_verified_staged(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let len = bytes.len() as u64;
    if !(MIN_EXE_SIZE..=MAX_EXE_SIZE).contains(&len) {
        return Err(format!(
            "the staged update has an unexpected size ({len} bytes)"
        ));
    }
    let tmp = artifact_path(path, ".tmp")?;
    if path.exists() && !target_can_be_replaced(path) {
        return Err(format!("{} is in use or protected", path.display()));
    }
    if tmp.exists() && !target_can_be_replaced(&tmp) {
        return Err(format!("{} is in use or protected", tmp.display()));
    }
    // The final name must never contain a partial file: remove an old staged file first, then write only the temp.
    remove_stale(path)?;
    remove_stale(&tmp)?;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|e| format!("cannot create {}: {e}", tmp.display()))?;
    let write_result = write_staged_file(&mut file, &tmp, bytes);
    drop(file);
    if let Err(error) = write_result {
        remove_own_artifact(&tmp);
        return Err(error);
    }

    match std::fs::read(&tmp) {
        Ok(written) if written.as_slice() == bytes => {}
        Ok(_) => {
            remove_own_artifact(&tmp);
            return Err(format!(
                "{} does not match the verified update",
                tmp.display()
            ));
        }
        Err(error) => {
            remove_own_artifact(&tmp);
            return Err(format!("cannot read back {}: {error}", tmp.display()));
        }
    }

    if let Err(error) = atomic_replace(&tmp, path) {
        remove_own_artifact(&tmp);
        return Err(format!("cannot stage {}: {error}", path.display()));
    }
    Ok(())
}

fn write_staged_file(file: &mut std::fs::File, path: &Path, bytes: &[u8]) -> Result<(), String> {
    file.write_all(bytes)
        .map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    file.sync_all()
        .map_err(|e| format!("cannot flush {}: {e}", path.display()))
}

/// Std-only integrity hash used to confirm that the file which appeared at the target is the verified staged exe.
/// This is not a security boundary (the updater signature is); it detects truncation/replacement/corruption.
fn file_hash(path: &Path) -> Result<u64, String> {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::Hasher;

    let mut file =
        std::fs::File::open(path).map_err(|e| format!("cannot hash {}: {e}", path.display()))?;
    let mut hasher = DefaultHasher::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buf)
            .map_err(|e| format!("cannot hash {}: {e}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.write(&buf[..read]);
    }
    Ok(hasher.finish())
}

/// Best-effort removal of a file this process created, but only when it is not running/in use.
fn remove_own_artifact(path: &Path) {
    if is_rollback_artifact(path) {
        return;
    }
    if target_can_be_replaced(path) {
        let _ = std::fs::remove_file(path);
    }
}

/// Deletes a leftover file without following links. `NotFound` is fine; every other error is reported.
fn remove_stale(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("cannot clear {}: {e}", path.display())),
    }
}

/// Copies `source` to `backup` through a temporary file and atomically swaps it in, so a failed or interrupted copy
/// never destroys the previous backup or touches the working exe. The temp file is removed on any error.
fn write_backup(source: &Path, backup: &Path) -> Result<(), String> {
    let tmp = artifact_path(backup, ".tmp")?;
    let result = write_backup_inner(source, backup, &tmp);
    if result.is_err() {
        remove_own_artifact(&tmp);
    }
    result
}

fn write_backup_inner(source: &Path, backup: &Path, tmp: &Path) -> Result<(), String> {
    let source_len = std::fs::metadata(source)
        .map_err(|e| format!("cannot inspect {}: {e}", source.display()))?
        .len();
    if tmp.exists() && !target_can_be_replaced(tmp) {
        return Err(format!("{} is in use or protected", tmp.display()));
    }
    remove_stale(tmp)?;
    let mut input = std::fs::File::open(source)
        .map_err(|e| format!("cannot read {}: {e}", source.display()))?;
    let mut output = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(tmp)
        .map_err(|e| format!("cannot create {}: {e}", tmp.display()))?;
    let copied = std::io::copy(&mut input, &mut output)
        .map_err(|e| format!("cannot back up the portable exe: {e}"))?;
    if copied != source_len {
        return Err(format!(
            "the portable exe backup is incomplete ({copied} of {source_len} bytes)"
        ));
    }
    output
        .sync_all()
        .map_err(|e| format!("cannot flush {}: {e}", tmp.display()))?;
    drop(output);
    drop(input);
    atomic_replace(tmp, backup)
}

/// `--complete-portable-update <old pid>` is passed only by apply_portable, as the first argument. Returns `Ok(None)`
/// for every normal launch, including `--launch` calls whose game path happens to contain the flag text.
fn portable_update_pid() -> Result<Option<u32>, String> {
    let mut args = std::env::args_os().skip(1);
    let Some(first) = args.next() else {
        return Ok(None);
    };
    let text = first.to_string_lossy();
    let raw = if text == COMPLETE_PORTABLE_UPDATE {
        args.next()
            .ok_or_else(|| format!("{COMPLETE_PORTABLE_UPDATE} needs the old process id"))?
            .to_string_lossy()
            .into_owned()
    } else if let Some(raw) = text
        .strip_prefix(COMPLETE_PORTABLE_UPDATE)
        .and_then(|rest| rest.strip_prefix('='))
    {
        raw.to_owned()
    } else {
        return Ok(None);
    };
    let pid = raw
        .parse::<u32>()
        .map_err(|_| format!("invalid old process id for {COMPLETE_PORTABLE_UPDATE}: {raw}"))?;
    Ok(Some(pid))
}

/// Creation time of the old process, passed by current `apply_portable`. Absent for legacy updaters; a bad/forged
/// value only changes which process the helper waits for, never what it installs (the staged bytes are already
/// verified).
fn helper_start_from_args() -> Option<u64> {
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        if arg.to_string_lossy() == HELPER_START_FLAG {
            return args
                .next()
                .and_then(|value| value.to_string_lossy().parse().ok())
                .filter(|start| *start != 0);
        }
    }
    None
}

/// Called at the very start of `run()`, before the single-instance plugin and WebView2 are initialized.
///
/// A staged `<target>.new` is started only by `apply_portable` with `--complete-portable-update <old pid>`. It waits
/// for that exact process, atomically replaces `<target>`, and continues the normal startup. If anything fails before
/// the replacement, the still existing old exe is restarted detached, the failure is logged and shown in a message
/// box, and `Err` is returned, so the user is not left without an application. An internal flag on a normal
/// executable is ignored (`Ok(false)`).
pub(crate) fn complete_portable_update_if_requested() -> Result<bool, String> {
    let result = complete_portable_update();
    if let Err(error) = &result {
        // lib.rs logs the returned error too, but the modal box below can stay open indefinitely: write the log
        // before showing it so the failure is recorded even if the helper is killed while the box is visible.
        crate::log_error(&format!("portable update: {error}"));
        show_helper_failure(error);
    }
    result
}

fn complete_portable_update() -> Result<bool, String> {
    let staged =
        std::env::current_exe().map_err(|e| format!("cannot locate the staged update: {e}"))?;
    let Some(target) = staged_target(&staged) else {
        // Never abort a normal launch because of an internal flag passed to a non-staged exe.
        return Ok(false);
    };

    let old_pid = match portable_update_pid() {
        Ok(Some(pid)) => pid,
        Ok(None) => return Ok(false),
        Err(error) => return fail_update(&target, None, error, true),
    };
    if old_pid == 0 || old_pid == std::process::id() {
        return fail_update(
            &target,
            None,
            format!("invalid {COMPLETE_PORTABLE_UPDATE} process id: {old_pid}"),
            true,
        );
    }

    let staged_len = match verify_executable(&staged, "the staged update") {
        Ok(len) => len,
        Err(error) => return fail_update(&target, Some(old_pid), error, true),
    };
    // The creation time makes a reused PID harmless; legacy updaters pass only the PID and get image validation.
    let old_start = helper_start_from_args();
    if let Err(error) =
        wait_for_previous_process(old_pid, old_start, Some(&target), OLD_PROCESS_TIMEOUT_MS)
    {
        return fail_update(&target, Some(old_pid), error, true);
    }

    if target.exists() {
        // Static invalid/read-only cases first: no point waiting for a lock on a target that cannot be a file.
        match ensure_replaceable(&target) {
            Ok(()) => {}
            Err(error) => return fail_update(&target, Some(old_pid), error, true),
        }
    }
    // A transient AV/sharing lock must not be fatal here: retry it with the same budget as atomic_replace.
    // A permanent read-only/ACL denial fails after the short access-denied grace, not after a pointless minute.
    if let Err(error) = wait_until_replaceable(&target) {
        return fail_update(
            &target,
            Some(old_pid),
            format!("{error}; the portable update was not applied"),
            true,
        );
    }

    let backup = match artifact_path(&target, ".old") {
        Ok(path) => path,
        Err(error) => return fail_update(&target, Some(old_pid), error, true),
    };
    if target.exists() {
        let target_len = match std::fs::metadata(&target) {
            Ok(meta) => meta.len(),
            Err(error) => {
                return fail_update(
                    &target,
                    Some(old_pid),
                    format!("cannot inspect {}: {error}", target.display()),
                    true,
                )
            }
        };
        let backup_ready = verify_executable(&backup, "the portable exe backup")
            .is_ok_and(|len| len == target_len)
            && file_hash(&target).is_ok_and(|target_hash| {
                file_hash(&backup).is_ok_and(|backup_hash| backup_hash == target_hash)
            });
        if !backup_ready {
            // The `.old` copy is refreshed after this process exits too, so it gets the same transient/persistent
            // distinction as the target instead of a one-shot fatal check.
            if let Err(error) = wait_until_replaceable(&backup) {
                return fail_update(
                    &target,
                    Some(old_pid),
                    format!("{error}; the portable update was not applied"),
                    true,
                );
            }
            match write_backup(&target, &backup) {
                Ok(()) => {}
                Err(error) => return fail_update(&target, Some(old_pid), error, true),
            }
        }
    }

    let staged_hash = match file_hash(&staged) {
        Ok(hash) => hash,
        Err(error) => return fail_update(&target, Some(old_pid), error, true),
    };

    // One atomic operation on the same volume. The staged bytes were verified exactly before this process was
    // started; MoveFileEx either replaces the target or leaves it untouched.
    if let Err(error) = atomic_replace(&staged, &target) {
        // If the staged source disappeared, the move likely succeeded despite the reported error. Only accept that
        // when the target still has the staged length and hash; otherwise fail without rolling anything back.
        if !staged.exists() {
            let target_len = std::fs::symlink_metadata(&target)
                .ok()
                .filter(|meta| meta.file_type().is_file())
                .map(|meta| meta.len());
            if target_len == Some(staged_len)
                && file_hash(&target).is_ok_and(|hash| hash == staged_hash)
            {
                return Ok(true);
            }
            return fail_update(&target, Some(old_pid), error, false);
        }
        return fail_update(&target, Some(old_pid), error, true);
    }
    Ok(true)
}

/// Adds recovery information and restarts the old app before returning the fatal helper error to C.
fn fail_update(
    target: &Path,
    old_pid: Option<u32>,
    error: String,
    restore_backup: bool,
) -> Result<bool, String> {
    let recovery = if restore_backup {
        restore_target_if_possible(target)
    } else {
        String::new()
    };
    let restart = restart_old_app(target, old_pid);
    Err(format!("{error}{recovery}{restart}"))
}

/// The helper runs before WebView2, so a plain exit would just make the app disappear. MessageBoxW needs no console
/// and keeps the Windows GUI subsystem intact. The helper is a separate detached process and the restart logic has
/// already run before the dialog is shown.
fn show_helper_failure(error: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, MB_ICONERROR, MB_OK, MB_SETFOREGROUND, MB_TOPMOST,
    };

    let text = format!("Decoy could not complete the portable update.\r\n\r\n{error}");
    let text: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let caption: Vec<u16> = "Decoy update"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: both UTF-16 buffers are NUL-terminated and outlive the modal call; no window handle is required.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            caption.as_ptr(),
            MB_OK | MB_ICONERROR | MB_SETFOREGROUND | MB_TOPMOST,
        );
    }
}

/// If the target is proven missing, restore a valid `.old` with no-replace semantics. An existing target — even an
/// unreadable/locked one — is never replaced based on a verification failure.
fn restore_target_if_possible(target: &Path) -> String {
    if verify_launchable(target, "the portable exe").is_ok() {
        return String::new();
    }
    match std::fs::symlink_metadata(target) {
        Ok(_) => {
            return format!(
                "; target {} exists; backup kept unchanged",
                target.display()
            );
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return format!(
                "; target {} cannot be inspected: {error}; backup kept unchanged",
                target.display()
            );
        }
    }
    let backup = match artifact_path(target, ".old") {
        Ok(path) => path,
        Err(error) => return format!("; {error}"),
    };
    if verify_executable(&backup, "the portable exe backup").is_err() {
        return format!("; no valid backup is available at {}", backup.display());
    }
    match atomic_move_new(&backup, target) {
        Ok(()) => format!("; the previous exe was restored from {}", backup.display()),
        Err(error) => format!(
            "; restoring the previous exe failed: {error} (backup kept at {})",
            backup.display()
        ),
    }
}

fn valid_backup(target: &Path) -> Option<PathBuf> {
    artifact_path(target, ".old")
        .ok()
        .filter(|backup| verify_executable(backup, "the previous exe backup").is_ok())
}

/// Starts the previous app detached after a pre-replacement failure. The target is tried even if it could not be read
/// for verification (for example an AV read lock); the validated `.old` backup is the fallback. The helper exits right
/// after this, so the user keeps an application.
fn restart_old_app(target: &Path, old_pid: Option<u32>) -> String {
    let target_plausible = verify_launchable(target, "the previous exe").is_ok()
        || std::fs::metadata(target).is_ok_and(|meta| {
            meta.is_file() && (MIN_EXE_SIZE..=MAX_EXE_SIZE).contains(&meta.len())
        });
    if target_plausible {
        match spawn_previous(target, old_pid) {
            Ok(()) => {
                return format!(
                    "; the previous version was restarted from {}",
                    target.display()
                )
            }
            Err(error) => {
                if let Some(backup) = valid_backup(target) {
                    return match spawn_previous(&backup, old_pid) {
                        Ok(()) => format!(
                            "; the previous version was restarted from {} (target launch failed: {error})",
                            backup.display()
                        ),
                        Err(backup_error) => format!(
                            "; the previous version could not be restarted: target: {error}; backup: {backup_error}"
                        ),
                    };
                }
                return format!("; the previous version could not be restarted: {error}");
            }
        }
    }
    if let Some(backup) = valid_backup(target) {
        return match spawn_previous(&backup, old_pid) {
            Ok(()) => format!(
                "; the previous version was restarted from {}",
                backup.display()
            ),
            Err(error) => {
                format!(
                    "; the previous version could not be restarted from {}: {error}",
                    backup.display()
                )
            }
        };
    }
    format!(
        "; the previous version was not restarted: {} is missing or invalid",
        target.display()
    )
}

fn spawn_previous(program: &Path, wait_pid: Option<u32>) -> std::io::Result<()> {
    let mut command = Command::new(program);
    // Omit `--wait-pid` when no previous app PID is known so the restarted app never blocks on this helper's
    // modal error dialog.
    if let Some(pid) = wait_pid {
        command.arg(WAIT_PID_FLAG).arg(pid.to_string());
    }
    if let Some(dir) = program.parent() {
        command.current_dir(dir);
    }
    command.creation_flags(DETACHED_PROCESS).spawn().map(|_| ())
}

/// Canonical target executable used to validate the image of a `--wait-pid` predecessor.
pub(crate) fn expected_previous_image() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .map(|current| artifact_target(&current).unwrap_or(current))
}

/// Waits for the old instance. When `expected_start` is available (current `apply_portable`), a mismatching creation
/// time proves the PID was reused and the old process has already exited. Legacy updaters pass only the PID: the
/// helper then validates that the image is the target, its `.old` or its `.new` sibling before waiting. A failed image
/// query is not fatal; the handle-based wait (instead of a later PID lookup) already avoids most reuse races.
pub(crate) fn wait_for_previous_process(
    pid: u32,
    expected_start: Option<u64>,
    expected_image: Option<&Path>,
    timeout_ms: u32,
) -> Result<(), String> {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    };

    // SAFETY: plain Win32 calls; the handle is closed on every path.
    unsafe {
        let mut handle = OpenProcess(
            PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
            0,
            pid,
        );
        let mut open_error = GetLastError();
        if handle.is_null() && open_error == ERROR_ACCESS_DENIED {
            // Identity is best-effort; waiting still works with SYNCHRONIZE alone, as in previous versions.
            handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            open_error = GetLastError();
        }
        if handle.is_null() {
            if open_error == ERROR_INVALID_PARAMETER {
                return Ok(()); // no such process: the old instance has already finished
            }
            return Err(format!(
                "cannot wait for the previous Decoy process (pid {pid}): {}",
                std::io::Error::from_raw_os_error(open_error as i32)
            ));
        }

        if let Some(expected) = expected_start {
            match crate::process_start_time(handle) {
                Some(actual) if actual != expected => {
                    CloseHandle(handle);
                    crate::log_error(&format!(
                        "portable update: pid {pid} now belongs to another process (start time mismatch); not waiting for it"
                    ));
                    return Ok(());
                }
                None => crate::log_error(&format!(
                    "portable update: cannot read the start time of pid {pid}; waiting for the handle"
                )),
                Some(_) => {}
            }
        } else if let Some(expected) = expected_image {
            if let Ok(image) = crate::process_image_path(handle) {
                if !is_plausible_previous_image(&image, expected) {
                    CloseHandle(handle);
                    crate::log_error(&format!(
                        "portable update: pid {pid} is {} instead of {}; treating the old process as already exited",
                        image.display(),
                        expected.display()
                    ));
                    return Ok(());
                }
            }
        }

        let result = WaitForSingleObject(handle, timeout_ms);
        let failure =
            (result != WAIT_OBJECT_0 && result != WAIT_TIMEOUT).then(std::io::Error::last_os_error);
        CloseHandle(handle);
        match result {
            WAIT_OBJECT_0 => Ok(()),
            WAIT_TIMEOUT => Err(format!(
                "the previous Decoy process (pid {pid}) is still running after {} s",
                timeout_ms / 1000
            )),
            _ => Err(format!(
                "waiting for the previous Decoy process (pid {pid}) failed: {}",
                failure.unwrap_or_else(std::io::Error::last_os_error)
            )),
        }
    }
}

fn current_process_start_time() -> Option<u64> {
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    // SAFETY: GetCurrentProcess returns a pseudo-handle that must not be closed and is valid for querying times.
    unsafe { crate::process_start_time(GetCurrentProcess()) }
}

/// True when `path` is the executable image of a running process (for example a helper blocked in its message box).
/// Modern Windows may allow delete/rename access to a running image, so the delete probe alone is not enough to keep
/// cleanup from quarantining an exe that is still executing.
fn artifact_is_running(path: &Path) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    let target_key = image_path_key(path);
    for (pid, _) in crate::list_processes() {
        if pid <= 4 {
            continue;
        }
        // SAFETY: every non-null handle returned by OpenProcess is closed before the iteration ends.
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            continue;
        }
        let matched = crate::process_image_path(handle)
            .is_ok_and(|image| image_path_key(&image) == target_key);
        // SAFETY: `handle` is non-null and closed exactly once.
        unsafe { CloseHandle(handle) };
        if matched {
            return true;
        }
    }
    false
}

/// A legacy old instance can legitimately run from the target or from a manually launched rollback copy. The staged
/// `.new` path is accepted too; the comparison is only a sanity check, never an authorization decision.
fn is_plausible_previous_image(image: &Path, target: &Path) -> bool {
    if image_path_eq(image, target) {
        return true;
    }
    [".old", ".new"].iter().any(|suffix| {
        artifact_path(target, suffix).is_ok_and(|expected| image_path_eq(image, &expected))
    })
}

fn image_path_key(path: &Path) -> String {
    if let Some(key) = crate::canonical_key(path) {
        return key;
    }
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        if let Some(long_parent) = crate::long_path(parent) {
            return crate::path_key(&long_parent.join(name));
        }
    }
    crate::path_key(path)
}

fn image_path_eq(a: &Path, b: &Path) -> bool {
    image_path_key(a) == image_path_key(b)
}

/// Atomic rename/replace on one volume. Sharing/lock violations (AV, an indexer, another instance) are retried for up
/// to a minute; access denied gets only the short AV/pending-delete grace, because a read-only file or an ACL denial
/// would otherwise waste the full minute and still fail.
fn atomic_replace(from: &Path, to: &Path) -> Result<(), String> {
    atomic_move(from, to, true)
}

/// No-replace move used for recovery: it succeeds only when the destination does not exist.
fn atomic_move_new(from: &Path, to: &Path) -> Result<(), String> {
    atomic_move(from, to, false)
}

fn atomic_move(from: &Path, to: &Path, replace: bool) -> Result<(), String> {
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    if replace {
        // Static failures must not consume the retry budget.
        match std::fs::symlink_metadata(to) {
            Ok(meta) if meta.is_dir() => {
                return Err(format!("cannot replace {}: it is a folder", to.display()))
            }
            Ok(meta) if meta.permissions().readonly() => {
                return Err(format!("cannot replace {}: it is read-only", to.display()))
            }
            _ => {}
        }
    }

    let mut flags = MOVEFILE_WRITE_THROUGH;
    if replace {
        flags |= MOVEFILE_REPLACE_EXISTING;
    }
    let from_w: Vec<u16> = from
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let to_w: Vec<u16> = to
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let deadline = Instant::now() + ATOMIC_REPLACE_TIMEOUT;
    let mut denied_since = None;
    let last_error = loop {
        // SAFETY: both paths are NUL-terminated UTF-16 buffers that outlive the call.
        let ok = unsafe { MoveFileExW(from_w.as_ptr(), to_w.as_ptr(), flags) };
        if ok != 0 {
            return Ok(());
        }
        let error = std::io::Error::last_os_error();
        let code = error.raw_os_error().unwrap_or(0) as u32;
        // A no-replace move must never spin for a destination that already exists (including a dangling link).
        if !replace && std::fs::symlink_metadata(to).is_ok() {
            break error.to_string();
        }
        if !replace_error_is_retryable(code, false, &mut denied_since, deadline) {
            break error.to_string();
        }
        std::thread::sleep(REPLACE_RETRY_DELAY);
    };
    let action = if replace { "replace" } else { "move" };
    Err(format!("cannot {action} {}: {last_error}", to.display()))
}

fn verify_executable(path: &Path, what: &str) -> Result<u64, String> {
    // symlink_metadata: never follow a link here. A staged/backup file must be a regular file, not a reparse point.
    let meta =
        std::fs::symlink_metadata(path).map_err(|e| format!("{what} cannot be inspected: {e}"))?;
    if !meta.file_type().is_file() {
        return Err(format!("{what} is not a regular file"));
    }
    verify_exe_size_and_magic(path, &meta, what)
}

/// Same checks, but follows a symlink: used for the target/launch path, where a link can be part of the installation.
fn verify_launchable(path: &Path, what: &str) -> Result<u64, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("{what} cannot be inspected: {e}"))?;
    if !meta.is_file() {
        return Err(format!("{what} is not a file"));
    }
    verify_exe_size_and_magic(path, &meta, what)
}

fn verify_exe_size_and_magic(
    path: &Path,
    meta: &std::fs::Metadata,
    what: &str,
) -> Result<u64, String> {
    let len = meta.len();
    if !(MIN_EXE_SIZE..=MAX_EXE_SIZE).contains(&len) {
        return Err(format!("{what} has an unexpected size ({len} bytes)"));
    }
    let mut file = std::fs::File::open(path).map_err(|e| format!("{what} cannot be read: {e}"))?;
    let mut magic = [0u8; 2];
    file.read_exact(&mut magic)
        .map_err(|e| format!("{what} cannot be read: {e}"))?;
    if &magic != b"MZ" {
        return Err(format!("{what} is not a valid Windows executable"));
    }
    Ok(len)
}

/// Called by C for the first instance in `setup`, after `complete_portable_update_if_requested` (helper completion
/// stays early in `run`). All artifact paths are next to the actual exe, so this does not depend on being before
/// single-instance/WebView2.
///
/// Portable mode only. An **existing** target is never replaced, even when it is temporarily unreadable/locked or
/// fails verification; it is logged and left untouched. A recovery copy is placed only when the target directory
/// entry is proven missing. Stale `.new`/`.tmp` artifacts are quarantined, never deleted by direct path, and abandoned
/// `.stale-*` quarantine names are removed in a bounded pass. `.old` is the single bounded rollback copy; cleanup
/// never deletes it, the next update replaces it, and it may only be moved to a proven-missing target as restoration.
pub(crate) fn recover_portable_artifacts() -> Result<(), String> {
    if crate::portable_root().is_none() {
        return Ok(());
    }
    // Legacy updater launches the new copy with --wait-pid before C's own wait block. Wait here before touching any
    // artifact; if the old process does not exit, leave everything for the next startup and let C handle startup.
    // There is no start time in this flow, but the old image is normally this target (or its `.old` rollback copy).
    let expected_image = expected_previous_image();
    if let Some(pid) = wait_pid_from_args() {
        match wait_for_previous_process(
            pid,
            None,
            expected_image.as_deref(),
            LEGACY_WAIT_TIMEOUT_MS,
        ) {
            Ok(()) => {}
            Err(error) => {
                crate::log_error(&format!(
                    "portable update recovery: waiting for pid {pid}: {error}"
                ));
                return Ok(());
            }
        }
    }
    let current = std::env::current_exe()
        .map_err(|e| format!("cannot locate the portable executable: {e}"))?;
    let target = artifact_target(&current).unwrap_or_else(|| current.clone());
    if !is_exe_file_name(&target) {
        // A user executable like Decoy.new/Decoy.old is not our artifact and must never be renamed/cleaned here.
        return Ok(());
    }
    let staged = artifact_path(&target, ".new")?;
    let staged_tmp = artifact_path(&staged, ".tmp")?;
    let backup = artifact_path(&target, ".old")?;
    let backup_tmp = artifact_path(&backup, ".tmp")?;
    let current_is_target = image_path_eq(&current, &target);
    let special_start = has_complete_flag() || has_wait_pid_flag();

    let target_entry = std::fs::symlink_metadata(&target);
    let target_missing = target_entry
        .as_ref()
        .err()
        .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound);
    let inspect_error = target_entry
        .as_ref()
        .err()
        .filter(|error| error.kind() != std::io::ErrorKind::NotFound)
        .map(|error| error.to_string());

    let target_verify = verify_launchable(&target, "the portable exe");
    if target_verify.is_ok() {
        if current_is_target && !special_start {
            cleanup_artifact(&staged);
            cleanup_artifact(&staged_tmp);
            cleanup_artifact(&backup_tmp);
            cleanup_stale_quarantines(&target);
            // `.old` is intentionally never removed by cleanup: one bounded rollback copy, replaced by the next
            // update (or moved to a proven-missing target as restoration).
        }
        return Ok(());
    }

    if !target_missing {
        // The target entry exists but cannot be verified. Never replace it based on a temporary/unreadable state.
        let verify_error = target_verify
            .err()
            .map_or_else(String::new, |error| format!(": {error}"));
        crate::log_error(&format!(
            "portable update recovery: {} exists but cannot be verified{verify_error}{}; leaving it untouched",
            target.display(),
            inspect_error.map_or_else(String::new, |error| format!(" ({error})"))
        ));
        if current_is_target || current.exists() {
            return Ok(());
        }
        return Err(format!(
            "{} exists but cannot be verified and the current image is not accessible",
            target.display()
        ));
    }

    // Proven missing (no directory entry): only now may a recovery copy be moved into place. Never use replace
    // semantics here; if the target appears concurrently, the move fails and nothing is replaced.
    if artifact_target(&current).is_some()
        && current.exists()
        && verify_executable(&current, "the running exe").is_ok()
    {
        return move_into_missing(&current, &target);
    }
    if verify_executable(&backup, "the portable exe backup").is_ok() {
        return move_into_missing(&backup, &target);
    }
    if verify_executable(&staged, "the staged update").is_ok() {
        return move_into_missing(&staged, &target);
    }
    if current.exists() {
        crate::log_error(&format!(
            "portable update recovery: no usable .old/.new for {}; continuing from {}",
            target.display(),
            current.display()
        ));
        return Ok(());
    }
    Err(format!(
        "{} is missing and no valid .old/.new copy is available",
        target.display()
    ))
}

/// Moves a recovery source to a target proven missing. No-replace semantics; a failure is logged and leaves the
/// current process running without touching any existing target.
fn move_into_missing(source: &Path, target: &Path) -> Result<(), String> {
    match atomic_move_new(source, target) {
        Ok(()) => Ok(()),
        Err(error) => {
            crate::log_error(&format!(
                "portable update recovery: cannot move {} to missing {}: {error}; target left untouched",
                source.display(),
                target.display()
            ));
            Ok(())
        }
    }
}

/// Quarantines a stale artifact with an atomic no-replace rename, then deletes only the quarantined name. A path that
/// was freshly replaced between inspection and rename is never deleted; it is restored when possible, or left in
/// quarantine with a log entry. `.old` is the single rollback copy and is never cleaned.
fn cleanup_artifact(path: &Path) {
    if is_rollback_artifact(path) {
        return;
    }
    if std::fs::symlink_metadata(path).is_err() {
        return;
    }
    if artifact_is_fresh(path) {
        return; // a fresh .new can still be used to continue an update
    }
    if artifact_is_running(path) {
        crate::log_error(&format!(
            "portable update cleanup: {} is the image of a running process; keeping it",
            path.display()
        ));
        return;
    }
    let symlink = is_symlink_entry(path);
    if !symlink && !target_can_be_replaced_strict(path) {
        crate::log_error(&format!(
            "portable update cleanup: {} is in use or cannot be removed; keeping it",
            path.display()
        ));
        return;
    }

    let Some(quarantine) = quarantine_path(path) else {
        crate::log_error(&format!(
            "portable update cleanup: cannot create a quarantine name for {}",
            path.display()
        ));
        return;
    };
    if let Err(error) = atomic_move_new(path, &quarantine) {
        crate::log_error(&format!(
            "portable update cleanup: cannot quarantine {}: {error}",
            path.display()
        ));
        return;
    }

    // The path may have been replaced between the stale check and the rename. Never delete a fresh/running file.
    let quarantine_symlink = is_symlink_entry(&quarantine);
    if artifact_is_fresh(&quarantine)
        || (!quarantine_symlink && !target_can_be_replaced_strict(&quarantine))
    {
        match std::fs::symlink_metadata(path) {
            Err(_) => {
                if let Err(error) = atomic_move_new(&quarantine, path) {
                    crate::log_error(&format!(
                        "portable update cleanup: cannot restore quarantined {}: {error}",
                        path.display()
                    ));
                }
            }
            Ok(_) => {
                crate::log_error(&format!(
                    "portable update cleanup: {} changed while being quarantined; keeping {}",
                    path.display(),
                    quarantine.display()
                ));
            }
        }
        return;
    }

    if let Err(error) = remove_stale(&quarantine) {
        crate::log_error(&format!("portable update cleanup: {error}"));
    }
}

fn quarantine_path(path: &Path) -> Option<PathBuf> {
    let name = path.file_name()?;
    let stamp = SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |age| age.as_nanos());
    for attempt in 0..10 {
        let mut candidate_name = name.to_os_string();
        candidate_name.push(format!(".stale-{}-{stamp}-{attempt}", std::process::id()));
        let candidate = path.with_file_name(candidate_name);
        if std::fs::symlink_metadata(&candidate).is_err() {
            return Some(candidate);
        }
    }
    None
}

/// Removes abandoned `.stale-*` files left by earlier cleanup passes. Only names produced by `quarantine_path` for a
/// `.new`/`.tmp` artifact of this target are eligible; `.old` itself, fresh files and files still in use are never
/// touched. The scan and the number of removals per startup are bounded.
fn cleanup_stale_quarantines(target: &Path) {
    let (Some(dir), Some(target_name)) = (target.parent(), target.file_name()) else {
        return;
    };
    let target_name = target_name.to_string_lossy().to_ascii_lowercase();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut scanned = 0usize;
    let mut cleaned = 0usize;
    for entry in entries.flatten() {
        scanned += 1;
        if scanned > QUARANTINE_SCAN_LIMIT || cleaned >= QUARANTINE_CLEANUP_LIMIT {
            break;
        }
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if !is_quarantine_name(&name, &target_name) {
            continue;
        }
        let path = entry.path();
        if artifact_is_fresh(&path) || artifact_is_running(&path) {
            continue;
        }
        let symlink = is_symlink_entry(&path);
        if !symlink && !target_can_be_replaced(&path) {
            crate::log_error(&format!(
                "portable update cleanup: quarantined {} is in use or cannot be removed; keeping it",
                path.display()
            ));
            continue;
        }
        match remove_stale(&path) {
            Ok(()) => cleaned += 1,
            Err(error) => crate::log_error(&format!("portable update cleanup: {error}")),
        }
    }
}

/// Exactly the three names `quarantine_path` can create for this target:
/// `<target>.new.stale-{pid}-{stamp}-{attempt}`, `<target>.new.tmp.stale-...` and `<target>.old.tmp.stale-...`.
/// The whole suffix must match, not just end with `.new`/`.tmp`, so lookalikes such as `decoy.exebak.new.stale-1-2-3`
/// or `decoy.exex.new.stale-1-2-3` are rejected. `.old` itself is never matched, and the numeric suffix is validated.
fn is_quarantine_name(name: &str, target_name: &str) -> bool {
    let Some(rest) = name.strip_prefix(target_name) else {
        return false;
    };
    let suffix = if let Some(suffix) = rest.strip_prefix(".new.stale-") {
        suffix
    } else if let Some(suffix) = rest.strip_prefix(".new.tmp.stale-") {
        suffix
    } else if let Some(suffix) = rest.strip_prefix(".old.tmp.stale-") {
        suffix
    } else {
        return false;
    };
    let numeric = |part: Option<&str>| {
        part.is_some_and(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
    };
    let mut parts = suffix.split('-');
    numeric(parts.next())
        && numeric(parts.next())
        && numeric(parts.next())
        && parts.next().is_none()
}

/// A recent `.new`/`.tmp` path entry may belong to an update that is still in progress; keep it for now.
fn artifact_is_fresh(path: &Path) -> bool {
    let Ok(modified) = std::fs::symlink_metadata(path).and_then(|meta| meta.modified()) else {
        return false;
    };
    match SystemTime::now().duration_since(modified) {
        Ok(age) => age < STALE_ARTIFACT_AGE,
        Err(_) => true, // timestamp in the future: treat as fresh instead of deleting it
    }
}

fn has_complete_flag() -> bool {
    std::env::args_os().skip(1).take(1).any(|arg| {
        let text = arg.to_string_lossy();
        text == COMPLETE_PORTABLE_UPDATE
            || text
                .strip_prefix(COMPLETE_PORTABLE_UPDATE)
                .is_some_and(|rest| rest.starts_with('='))
    })
}

fn has_wait_pid_flag() -> bool {
    std::env::args_os()
        .skip(1)
        .any(|arg| arg.to_string_lossy() == WAIT_PID_FLAG)
}

pub(crate) fn wait_pid_from_args() -> Option<u32> {
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        if arg.to_string_lossy() == WAIT_PID_FLAG {
            return args
                .next()
                .and_then(|pid| pid.to_string_lossy().parse().ok())
                .filter(|&pid| pid != 0 && pid != std::process::id());
        }
    }
    None
}
