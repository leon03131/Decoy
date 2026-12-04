# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [0.4.0] - 2026-12-05

### Added
- Direct numeric input for decoy duration in both **Settings → Default duration** and the game detail panel.
- Infinite mode (`0` / `∞` preset): runs a decoy without a timer until manually stopped, displaying elapsed time (`MM:SS` or `H:MM:SS` once past an hour).
- **Lab → Auto-waves (whole list)**: unattended wave-by-wave runner through the entire alphabetical list with configurable wave duration, automatic inter-wave stop and cooldown (15–60 s based on Discord RAM), adaptive launch pacing when Discord memory grows, and a reminder to disable Discord *Clips* before large runs.

### Changed
- Removed the 240-minute duration ceiling across the UI, Settings, mock backend, Rust backend, and `--launch` CLI (now `0` for infinite up to `1,000,000` minutes).
- Lab runs now live outside the `LabView` component so switching tabs or minimizing to the tray no longer cancels an active batch or auto-wave session.

## [0.3.0] - 2026-12-04

### Added
- A local `decoy.log` with timestamped error messages, rotated once it grows past about 512 KB. It never contains
  Discord log contents and is never sent anywhere.
- Translators can add optional plural forms (`key.one`, `key.few`, ...); numbers in messages use the selected
  language's formatting, and fallback lookups use each fallback language's own plural rules. Regional browser tags now
  resolve to the matching Portuguese, Spanish or Chinese file.
- The game details panel is a real modal dialog (inert background, focus trap and focus restore), and the language
  picker exposes combobox/listbox semantics and full keyboard navigation.

### Changed
- The command line shares the UI's duration range: 16 minutes by default, 1–240 allowed. `--launch` is handed to an
  already running Decoy instead of starting a second copy.
- Portable updates stage and verify `<exe>.new`, keep one `<exe>.old` rollback copy, and use a helper that waits for
  Decoy to exit and replaces the executable atomically. The helper retries transient sharing/lock violations for up
  to a minute, shows a failure in a message box and tries to restart the previous exe; startup cleanup quarantines
  stale `.new`/`.tmp` artifacts and never deletes `.old`.

### Documentation
- Clarified that `npm run build:local` only disables the creation of updater artifacts; the built-in updater stays
  active with the official public key. To keep a local build, turn off *Automatic updates* and do not use *Check
  now*, *Download* or *Restart and update* for an official release.

### Fixed
- Launch, stop and cleanup are coordinated: an in-flight launch cannot delete a file that a new run just created,
  Stop All cancels leftover launches, a surviving run always keeps its timer, and a PID is checked against the
  canonical process image and creation time before it is terminated. Leftover temporary folders and stubs are swept
  more reliably, and the decoy stub now exits cleanly on `WM_DESTROY`.
- Stop deadlines and the 90-second detection fallback now use the monotonic clock, so system-time changes cannot
  shorten or stretch a run. The smart watcher reads a Discord log created during the session from its start, skips only
  history that predates the session, consumes complete lines only, never fast-forwards past a concurrent detection,
  and never restarts a countdown after a late confirmation.
- Lab: a stop from the UI, tray, memory guard or updater cancels a batch that is still starting and is awaited
  before a new batch begins. A game that keeps failing is retried a bounded number of times and then parked for the
  session; retries take at most half of a batch, rounded up (at least one game), and *Start over* clears the retry
  queue, the parked list and the position.
- The installed-game search follows Discord's executable paths relative to the game folder (such as `_retail_/wow.exe`
  and `win64/gmod.exe`) and no longer treats inaccessible system folders like `WindowsApps` as an incomplete scan.
  Opening a game folder accepts only existing local directories and passes the validated canonical path to Explorer.
- Portable update recovery restores `.old` only when the target is proven missing, compares paths across 8.3 short
  and long forms, handles transient file-level access denials properly, and never replaces an existing executable on a
  failed check.
- UI polish: fixed closing the language picker when dragging its scrollbar, `Ctrl+K` focusing search while the game
  details dialog is closing, resetting failed game artwork when refreshed, and hiding clipped Recent cards from tab
  order.

### Security
- CI pins third-party actions to full commit SHAs. The release workflow repeats every quality gate (including a
  direct rustfmt/rustc check of the decoy stub) before using the signing key, and the release scripts verify updater
  signatures and enforce the version, tag and CHANGELOG checks before the draft release is created.

## [0.2.2] - 2026-11-09

### Changed
- **Lab goes through the games in alphabetical order** instead of picking them at random. Each batch continues right
  after the last game of the previous one, the position is remembered between launches, and the tab shows the progress
  with a *Start over* button. Games that are already running are skipped, and the list wraps around at the end.

## [0.2.1] - 2026-11-02

### Fixed
- **Lab could break Discord.** Starting thousands of decoys at once made Discord's renderer balloon past 10 GB of RAM and
  crash in a loop. Now decoys are started gradually, at most 1,000 by default (an explicit switch unlocks more), Discord's
  memory use is shown live, and everything is stopped automatically if that memory jumps. A watchdog in the app does the
  same whenever 50 or more decoys are running, however they were started.

### Added
- A troubleshooting note in the README on how to recover a Discord that got stuck.

## [0.2.0] - 2026-11-01

### Added
- **Automatic updates** from GitHub releases for both the installed and the portable copy. Updates are checked against a
  digital signature before anything is installed, and installing always waits for your click.
- **Smart timer:** the countdown starts when Discord has actually noticed the decoy (read from Discord's local log), and
  a spinner shows the wait. If Discord does not confirm within 90 seconds, the countdown starts anyway.
- **Decoys can no longer be left running.** They exit by themselves when Decoy closes, crashes or is killed from Task
  Manager, and any leftovers are swept at the next start.
- Lab: the limit on the number of decoys is gone. It shows a RAM estimate (about 2 MB each), asks for a second click
  from 1,000 up, and stops early if Windows refuses to start more.
- Tools for keeping the 178 translations up to date (`scripts/locale-tools.mjs`).

### Changed
- The default duration is **16 minutes** (15 for a typical task plus the up to one minute Discord needs to notice a new
  game). Saved settings of 15 are moved to 16.
- Every decoy is now a hard link to a single copy, so thousands of decoys cost no extra disk space or time; starting and
  stopping them no longer freezes the window.
- The Running page draws the first 120 decoys and summarises the rest.

## [0.1.0] - 2026-10-27

First public release.

### Added
- Library of every game in Discord's public detection list, refreshed automatically once a day.
- Fast search by name or executable, grid and list views, favorites, "Recent" row, game artwork.
- Decoy processes with a configurable duration, countdown ring, notification and auto-stop.
- Decoys are created on start and deleted on stop; leftovers are cleaned up on the next launch.
- System tray with quick actions; decoys end together with the app.
- Interface in 178 languages (mostly machine-translated), including right-to-left ones. Each language is a JSON file
  in `src/locales`, loaded on demand; the language picker is searchable. The README is translated too, with a generated
  language bar (`npm run readme-langs`, `npm run check-readmes`) and validation scripts.
- Command line start: `decoy.exe --launch <exe> [minutes]`.
- Two downloads: a branded NSIS installer (per-user, English and Russian) and a portable zip that keeps all data
  next to the exe.
