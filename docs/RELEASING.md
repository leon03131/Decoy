# Releasing

A release has these files:

| File | What it is |
|---|---|
| `Decoy_<version>_x64-setup.exe` | NSIS installer. Per-user, no administrator rights, English and Russian. |
| `Decoy_<version>_x64-portable.zip` | Unzip and run. A `portable.txt` file next to `decoy.exe` keeps all data in `.\data`. |
| `latest.json` | The update manifest the app reads (version, notes, download URLs and **signatures**). |
| `SHA256SUMS.txt` | SHA-256 of the installer and the zip. |

Only the four files in the table are release assets. `release/RELEASE_BODY.md` is an input to the GitHub release
body, not an asset and never uploaded; manual `release/RELEASE_NOTES_*.md` files are body inputs too and are never
uploaded or modified by the release script.

## Requirements

- Windows 10/11, PowerShell 5.1 or newer, Node.js **20.19.x or >= 22.12.0** (`engines.node` in `package.json` is
  `^20.19.0 || >=22.12.0`), and the stable Rust toolchain.
- The update-signing private key (see below). CI reads it from the protected `release` environment; a local release
  reads `~/.decoy-signing/decoy.key` unless `DECOY_SIGNING_KEY` points elsewhere.
- A commit with a non-empty `CHANGELOG.md` section for a valid ASCII semantic version and matching versions in
  `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` and
  `package-lock.json`. Version comparisons are case-sensitive; for example `1.2.3-RC.1` and `1.2.3-rc.1` are
  different releases.
- For the release build, the effective Tauri configuration must be exactly `src-tauri/tauri.conf.json`. The preflight
  rejects platform-specific config files (`tauri.windows.conf.json`, `Tauri.windows.toml`, alternate main-config names)
  and inherited `TAURI_CONFIG`/`TAURI_CLI_CONFIG_DEPTH` overrides instead of guessing the merged result.
- A clean git worktree for a local release (see `-AllowDirty` below).

## Repository

The project lives at <https://github.com/leon03131/Decoy>. On GitHub, add a description and topics, and check
that **Actions** are enabled.

- [`ci.yml`](../.github/workflows/ci.yml) runs on every push to `main` and on pull requests. It installs
  dependencies, validates translations and README language bars, builds the frontend, checks Rust formatting,
  runs Clippy with warnings denied, runs `cargo check`, and parses the PowerShell release scripts. It never
  needs signing secrets and does not build installers.
- [`release.yml`](../.github/workflows/release.yml) runs **only for tags matching `v*`**. It repeats the
  translation/README checks, runs the release preflight, builds and signs the release, and attaches the four
  files to a draft GitHub release. A full signed build is therefore tag-only; use the local flow below for
  testing.

## Update signing (one-time setup)

Decoy updates itself from GitHub releases, so a forged "update" would run on every user's PC. To make that impossible,
every update file is **signed** with a private key that only the maintainer has; the matching public key is built into
the app (`plugins.updater.pubkey` in `src-tauri/tauri.conf.json`). The app refuses any update whose signature does not
verify, even if someone gained access to the GitHub account.

```bash
npx tauri signer generate -w ~/.decoy-signing/decoy.key      # already done for this project
```

- The private key lives at `~/.decoy-signing/decoy.key` (outside the repository, **never commit it**). Its public half
  is `decoy.key.pub`, already in `tauri.conf.json`.
- **Back the key up** (password manager, encrypted drive). If it is lost, nobody can ship updates to existing installs:
  you would have to publish a new public key in a new version that people install by hand.
- If the key leaks, treat it like a stolen password: generate a new pair, put the new public key in `tauri.conf.json`,
  release a version signed with the **old** key (so existing installs accept it) that carries the new public key, and
  only then switch to signing with the new key.
- The key has no password right now. To add one, regenerate with `-p <password>` **before** shipping many installs
  (changing the key later has the rotation cost above) and set `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` when releasing.
- Version 0.1.0 had no updater: people on it have to install 0.2.0 by hand once.

### GitHub Actions environment

The release workflow's job references the environment named `release`. Configure it before relying on CI:

1. Open the repository on GitHub and go to **Settings → Environments → release** (create the environment if it does
   not exist).
2. Add **Required reviewers** (and optionally enable **Prevent self-review**). The release job then waits for an
   approval before it can use the environment secrets or build/sign anything.
3. Add these **environment secrets**:
   - `TAURI_SIGNING_PRIVATE_KEY` — the **content** of `decoy.key`;
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` — its password; empty or unset if the key has none.

Naming the environment in `release.yml` does not create protection by itself: if maintainers have not configured the
environment, GitHub creates it with no protection rules when the job first runs. Repository or organization secrets
may be inherited by the job, but they are also available outside the environment and do **not** provide environment
approval or protection. Keep the signing key in the environment (environment secrets) so access is tied to the
required-reviewer gate. Only repository admins can configure environments.

The workflow passes the environment secrets to the release script. CI never falls back to a key file on the runner:
if `TAURI_SIGNING_PRIVATE_KEY` is empty, the preflight fails before anything is built. Whitespace in the key content
is normalized before both the build and the portable-zip signing, and the key is never printed.

### Signature verification

The release script verifies both updater signatures with
[`scripts/verify-update-signature.mjs`](../scripts/verify-update-signature.mjs), which uses only Node.js built-ins. It
parses the minisign public key and signature, checks the key id, verifies the Ed25519 signature over the exact file
bytes (BLAKE2b-512 for prehashed signatures), verifies the global signature over the trusted comment, and then
requires exact `file:<name>` and `version:<version>` fields. The installed Tauri CLI (2.12.4) has **no `signer verify`
command**; this verifier performs the same check `tauri-plugin-updater` performs with `minisign-verify`. It does not
print the public key or signature contents, and the signing key is removed from the verifier's environment.

`plugins.updater.requireSignedVersion` is enabled in `tauri.conf.json`: both the installer and the portable-zip
signature must contain `version:<version>` in the trusted comment, matching `latest.json`. A missing or different
version is rejected. This prevents a tampered manifest from pairing a new version with an older release's signature
(a downgrade attack). Older local artifacts that predate `--app-version` have no `version:` field; they are legacy
only and are rejected by the current script. A new release must be built by the current script, which signs both
downloads with the version. Do not reuse or manually upload old local artifacts.

The verifier checks the staged copies and then the final files in `release/`, so the bytes that are uploaded are the
bytes that were verified. `latest.json` contains three platform entries: `windows-x86_64-nsis` (Tauri's first choice
for an NSIS build), `windows-x86_64` (fallback), and `windows-x86_64-portable` (used by portable installs). Keep all
three; removing the `nsis` entry would make installed NSIS copies fall back or fail to update.

Draft releases are not served by `releases/latest/download/latest.json`, and their assets may not be anonymously
downloadable. For a pre-publication smoke test, download the draft assets manually and install/run them, or point
`DECOY_UPDATE_URL` at a locally hosted signed test manifest over HTTPS (a release build rejects plain HTTP). The real
`releases/latest` endpoint can only be tested after publishing a controlled release.

## Cut a release

1. Set the version everywhere and write the changelog entry:

   ```bash
   node scripts/bump-version.mjs 0.2.3
   ```

   Then edit [`CHANGELOG.md`](../CHANGELOG.md): the `## [0.2.3]` section is required, must not be empty, and becomes
   the update notes users see. Do not tag a commit whose versions or changelog do not match; the release script
   refuses to run.

2. Let Cargo update its lockfile and commit the version/changelog changes. The full build requires a clean git
   worktree, so this is the commit the release artifacts are built from:

   ```bash
   cargo check --manifest-path src-tauri/Cargo.toml   # updates the decoy version in Cargo.lock
   git add package.json package-lock.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock CHANGELOG.md
   git commit -m "Release 0.2.3"
   ```

3. Run the preflight only:

   ```powershell
   powershell -File scripts/make-release.ps1 -PreflightOnly
   ```

   It checks that the effective Tauri configuration is exactly `src-tauri/tauri.conf.json` (no platform-specific or
   alternate main config, no inherited `TAURI_CONFIG`/`TAURI_CLI_CONFIG_DEPTH`), the ASCII semantic version and all
   five version fields (`package.json`, `tauri.conf.json`, `Cargo.toml`, `Cargo.lock`, `package-lock.json`,
   case-sensitive), the updater public key's minisign structure, `plugins.updater.requireSignedVersion = true`, the
   non-empty `CHANGELOG.md` section, the clean worktree, and the signing key. It writes nothing. No artifact exists
   yet, so the preflight does **not** verify artifact signatures; those are checked after each artifact is created.
   In GitHub Actions it also requires `GITHUB_REF_NAME` to be exactly `v<version>`. The local preflight still needs
   the signing key because a real release needs it. To check the metadata before committing, add `-AllowDirty`; run
   the actual build only on the clean commit.

4. Build everything into `release/`:

   ```powershell
   powershell -File scripts/make-release.ps1
   ```

   This builds the NSIS installer and the portable zip, signs both for the updater, writes `latest.json`,
   `SHA256SUMS.txt` and `RELEASE_BODY.md`. All files are prepared in `release/.staging`; if that directory already
   exists, the script refuses to run (it may be left over from an interrupted run, so inspect and remove it first).
   The portable zip is checked entry-by-entry: `decoy.exe` must be at least 1,000,000 bytes (the same minimum as
   `MIN_EXE_SIZE` in the updater), and the `decoy.exe`, `LICENSE.txt` and `portable.txt` bytes are hashed against the
   staged/source files. The results are moved into `release/` only after the build and both signatures succeed.
   Existing generated files are first moved to `release/.staging/backup`; if any part of the swap fails, new files are
   removed and the old generated files are restored. After the swap, the installer and zip hashes are compared again
   with the staged hashes and both updater signatures are verified against the final files. A hand-written
   `RELEASE_BODY.md` follows its `.bak` policy described below, and `RELEASE_NOTES_*.md` files are never moved or
   deleted. If the rollback itself fails, the error names the backup path and the staging directory is kept for
   manual recovery. On success the staging/backup directory is removed, which discards the old generated artifacts.

5. Inspect `release/`. `latest.json` must point at the same `v<version>` tag, list the three platform entries, use an
   exact RFC3339 UTC `pub_date`, and contain signatures for the two downloads. `SHA256SUMS.txt` contains exactly the
   installer and the zip. Test the installer and the portable build before publishing. Do not upload artifacts left in
   `release/` by an older run or checkout: older locally built artifacts may have no `version:` field (for example
   from before `--app-version`), and old `SHA256SUMS.txt` files may use different line endings. The current
   `requireSignedVersion` updater and release tooling expect the current script's output, so rebuild before attaching
   anything. The script records the worktree baseline before the build: tracked changes, the **contents** of untracked
   non-ignored files, and selected ignored build inputs (root `.env*` files and `node_modules/.package-lock.json`) are
   hashed, and it fails if the build changes them. Ignored build outputs (`dist/`, `src-tauri/target/`, `release/`) are
   excluded. With `-AllowDirty`, pre-existing changes are allowed, but the build must still leave that baseline
   unchanged. If it changes, commit or revert it and rerun the preflight and build before tagging. `-AllowDirty` does
   not make the build hermetic and cannot prove the output matches a commit; if the baseline cannot be captured (for
   example outside git), the post-build check is skipped with a warning.

6. Tag the commit and push:

   ```bash
   git tag v0.2.3
   git push origin v0.2.3
   ```

   The release workflow checks out the tag, runs the same preflight, rebuilds from clean sources, and attaches
   exactly these four files to a **draft** release: the installer, the portable zip, `latest.json` and
   `SHA256SUMS.txt`. It also fails if the build changed tracked files, untracked non-ignored file contents, or hashed
   ignored build inputs (for example `Cargo.lock` or a modified `.env`), so the tag must contain the lockfile update.
   `fail_on_unmatched_files` applies to those four asset paths only; the release body is read separately from
   `body_path`, so a missing body file fails the action but is not an uploaded asset. The check makes the workflow fail
   if any expected asset is missing, so an old or extra file cannot silently slip in.

   The job references the protected `release` environment. A required reviewer must approve it before the job starts,
   so the signing secrets are only available after that approval; see
   [GitHub Actions environment](#github-actions-environment).

   You can also create the release by hand and attach the four files from the local `release/` directory. Keep the
   file names exactly as they are: `latest.json` points to them by name.

   Installed copies find the update as soon as the release is **published** (not while it is a draft), because the app
   reads `https://github.com/leon03131/Decoy/releases/latest/download/latest.json`. Test the files manually before
   publishing; the draft itself is not an updater endpoint.

7. **VirusTotal links.** Small unsigned programs are sometimes flagged by antivirus engines, so link the scan reports
   in the release notes. Upload the installer and the zip at <https://www.virustotal.com>, or open the report straight
   from the hash in `SHA256SUMS.txt`:

   ```
   https://www.virustotal.com/gui/file/<sha256>
   ```

   Add a table or a line per file to the notes, then publish.

## Release script flags

| Flag | Effect |
|---|---|
| `-PreflightOnly` | Run the effective-config/version/public-key/tag/worktree/signing-key/CHANGELOG checks and exit. Nothing is built or written, and no artifact signature is checked because no artifact exists yet. Cannot be combined with `-SkipBuild` or `-AllowStaleBuild`. |
| `-AllowDirty` | Local only: allow a dirty worktree. The script hashes tracked changes, untracked non-ignored file contents, and selected ignored build inputs (root `.env*`, `node_modules/.package-lock.json`), then fails if the build changes that baseline. It is a change detector, not a hermetic-build proof. |
| `-SkipBuild` | Reuse the existing `src-tauri/target/release` build instead of running `tauri build`. Requires `-AllowStaleBuild`. |
| `-AllowStaleBuild` | Explicit acknowledgement that `-SkipBuild` outputs are reused. The script still checks exact file names, executable `ProductVersion` metadata and cryptographically verifies both updater signatures with exact file/version fields, but it cannot prove the build matches the current sources. Use it only directly after a successful build. |

A normal release never needs `-SkipBuild`. If you use it, the installer, `decoy.exe` and the installer `.sig` must
already exist; missing or mismatched artifacts fail before `release/` is touched.

## Release notes and the release body

- The `## [<version>]` section of `CHANGELOG.md` is mandatory. Its text is embedded in `latest.json`, which is what
  the in-app updater shows.
- If `release/RELEASE_NOTES_v<version>.md` exists, it is used **as-is** for the GitHub release body (and copied to
  `release/RELEASE_BODY.md`). The script never writes to or deletes `RELEASE_NOTES_*.md`.
- Otherwise `release/RELEASE_BODY.md` is generated from the `CHANGELOG.md` section and starts with a
  `<!-- generated by scripts/make-release.ps1 -->` marker. A generated body is replaced in place on the next run.
- If `release/RELEASE_BODY.md` exists without that marker and differs from the new body, the script moves it to
  `release/RELEASE_BODY.md.bak-<timestamp>-<id>` and prints a warning before writing the new body. A hand-written
  `RELEASE_BODY.md` is therefore preserved, but it is not an official manual-notes input: use
  `RELEASE_NOTES_v<version>.md` for that. `RELEASE_BODY.md` and its backups are body inputs, never uploaded assets.
- The release workflow uses `release/RELEASE_NOTES_v<version>.md` when it is present in its workspace, and otherwise
  the generated `release/RELEASE_BODY.md`. A normal tag checkout is clean and `release/` is ignored, so CI normally
  uses the generated body; edit the draft release on GitHub if you want to paste longer manual notes there.

## Building locally without the signing key

```bash
npm run build:local
```

builds an installer without update signing (`src-tauri/tauri.local.conf.json`), for development and for contributors.
This is not a release: it does not produce `latest.json`, update signatures or the portable release zip.

## How the app updates itself

- At startup (after 5 s) and every 6 hours the app downloads `latest.json` and compares its `version` with its own.
  *Settings → Automatic updates* turns this off; *Check now* forces a check.
- A newer version is downloaded in the background and checked against the signature. A banner offers
  **Restart and update**; nothing is installed without the click. Running decoys stop when the app restarts.
- **Installed copy:** the signed installer is run in passive mode (per-user, no administrator prompt) and starts the new
  version.
- **Portable copy:** the signed zip is downloaded and its single `decoy.exe` is extracted. The new exe is written to
  `decoy.exe.new.tmp`, flushed, compared byte-for-byte with the verified archive, and atomically renamed to
  `decoy.exe.new`. The current `decoy.exe` is copied to `decoy.exe.old` through `decoy.exe.old.tmp` while the working
  exe stays in place. The old instance starts the staged `decoy.exe.new` with
  `--complete-portable-update <old pid> --helper-start <start time>` and exits. The helper verifies its own staged
  binary, waits for the old process, refreshes `decoy.exe.old` if needed, records the staged file's hash, and
  atomically replaces `decoy.exe` (`MoveFileExW`), then continues normal startup. If `MoveFileExW` returns an error
  after `decoy.exe.new` has already disappeared, the helper checks whether `decoy.exe` matches the staged size and hash
  and continues if so; otherwise it fails without overwriting an existing `decoy.exe`. On a pre-replacement failure
  (when `decoy.exe.new` is still in place), `decoy.exe.old` is restored only if `decoy.exe` is proven missing, and the
  previous version is restarted. `portable.txt` and the `data` folder are left alone. This needs write access to the
  folder.
- Testing hook: the environment variable `DECOY_UPDATE_URL` points the app at another manifest (the signature check
  still applies, and a release build only accepts `https` URLs).

## The installer

The installer is an NSIS script generated by Tauri. What is customized, and where:

| What | Where |
|---|---|
| Sidebar (Welcome/Finish) and header bitmaps | `src-tauri/windows/sidebar.bmp`, `header.bmp`, generated by `scripts/make-installer-art.ps1` |
| Welcome and Finish page texts (English + Russian) | `src-tauri/windows/hooks.nsh` |
| Languages, install mode (per-user), icons | `bundle.windows.nsis` in `src-tauri/tauri.conf.json` |
| License text installed next to the app | `bundle.resources` (`LICENSE.txt`) |

To redo the artwork, edit `scripts/make-installer-art.ps1` and run it; the bitmaps must stay 24-bit BMP
(sidebar 164x314, header 150x57). The script renders both images to temporary files and swaps them in together, so a
failure leaves the previous pair in place instead of a mixed set.

To add an installer language, add it to `languages` in `tauri.conf.json` and add its `LangString` lines (Windows language
id, for example `1031` for German) to `hooks.nsh`.

The empty `NSIS_HOOK_PREINSTALL`, `NSIS_HOOK_POSTINSTALL`, `NSIS_HOOK_PREUNINSTALL` and `NSIS_HOOK_POSTUNINSTALL`
macros in `hooks.nsh` are intentional extension points: an empty macro is a no-op. Keep them (or fill them with real
code) when extending the installer.

The installer is not code signed (the update signature above is a different thing), so Windows SmartScreen shows a
warning on first run. Code signing needs a certificate; see the Tauri documentation on Windows code signing.

## Portable mode

`decoy.exe` switches to portable mode when a file named `portable` or `portable.txt` sits next to it. Then the game
list, settings and the WebView cache live in `.\data` and nothing is written to the user profile. The settings page shows
a "Portable" badge when it is active. During an update the folder can briefly contain `decoy.exe.new.tmp`,
`decoy.exe.new`, `decoy.exe.old.tmp`, and (during stale-artifact cleanup) `.stale-*` quarantine files; `decoy.exe.old`
is kept as a single bounded rollback copy until the next update replaces it (or recovery moves it into place if
`decoy.exe` is missing), so leave it alone.
