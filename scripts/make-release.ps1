# Builds everything that goes on a GitHub release into ./release:
#   Decoy_<version>_x64-setup.exe      installer (NSIS), signed for the auto-updater
#   Decoy_<version>_x64-portable.zip   portable build: unzip and run, nothing is installed, signed for the auto-updater
#   latest.json                        the update manifest the app reads (versions, URLs, signatures, notes)
#   SHA256SUMS.txt                     checksums of the two downloads
#   RELEASE_BODY.md                    the GitHub release body (not uploaded)
#
#   powershell -File scripts/make-release.ps1                        full build
#   powershell -File scripts/make-release.ps1 -PreflightOnly         checks only, nothing is built or written
#   powershell -File scripts/make-release.ps1 -SkipBuild -AllowStaleBuild
#                                                                    reuse the last build (src-tauri/target/release)
#   ... -AllowDirty                                                  local only: skip the clean-worktree check
#
# Preflight (always, before anything is built): the effective Tauri configuration is exactly
# src-tauri/tauri.conf.json (platform-specific config files and TAURI_CONFIG/TAURI_CLI_CONFIG_DEPTH overrides are
# rejected); the semantic version and package.json, tauri.conf.json, Cargo.toml, Cargo.lock and package-lock.json
# versions agree exactly (ASCII semver, case-sensitive); plugins.updater.pubkey has a valid minisign structure and
# requireSignedVersion is true; CHANGELOG.md has a non-empty section for the version; a GitHub Actions run uses
# exactly the tag v<version>; the worktree is clean locally; the update-signing key is available.
#
# Updater signatures are verified cryptographically by scripts/verify-update-signature.mjs: minisign/Ed25519 over
# the exact installer and portable-zip bytes, with BLAKE2b-512 for prehashed signatures, against
# plugins.updater.pubkey. The trusted comment must contain exact file:/version: fields and requireSignedVersion is
# enforced. The installed Tauri CLI has no `signer verify` command; this script performs the same check
# tauri-plugin-updater does. Preflight only validates the public key structure; no artifact exists yet, so it does
# not claim any artifact signature was checked. The staged copies and the final files that will be uploaded are
# verified separately.
#
# The worktree baseline hashes tracked changes, the contents of untracked non-ignored files, and selected ignored
# build inputs (root .env* files and node_modules/.package-lock.json). It is compared after the build (-AllowDirty
# permits pre-existing changes, but the build must not change them). Ignored build outputs (dist/, src-tauri/target/,
# release/) are excluded. -AllowDirty does not make the build hermetic and cannot prove that the build matches a
# commit; if the baseline cannot be captured (for example outside git), the post-build check is skipped with a
# warning. -SkipBuild also requires -AllowStaleBuild: it reuses existing build outputs and cryptographically
# verifies their names, metadata and signatures, but cannot prove they match the current sources.
#
# Outputs are prepared in release/.staging and moved into place only after the build, the portable zip and both
# update signatures are complete. Existing generated files are moved to release/.staging/backup first and restored
# if the swap fails. If release/.staging already exists the script refuses to run; inspect and remove it first. Old
# generated artifacts are left alone until the swap. Manual RELEASE_NOTES_*.md files are never deleted or
# overwritten; a hand-written RELEASE_BODY.md without our generated marker is backed up before replacement.
#
# Signing: updates are signed with a private key that never lives in the repository.
#   locally  : ~/.decoy-signing/decoy.key (or the file named by $env:DECOY_SIGNING_KEY)
#   on CI    : $env:TAURI_SIGNING_PRIVATE_KEY holds the key itself (an environment secret in the protected
#              `release` environment); CI never falls back to a local key file
#   $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD is its password (empty if the key has none)
# See docs/RELEASING.md.
param(
    [switch]$SkipBuild,
    [switch]$AllowDirty,
    [switch]$AllowStaleBuild,
    [switch]$PreflightOnly
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
Set-Location -LiteralPath $root

$script:VerifierPath = Join-Path $PSScriptRoot 'verify-update-signature.mjs'
$MinInstallerBytes = 1048576
# Keep in sync with MIN_EXE_SIZE in src-tauri/src/update.rs: the updater rejects a smaller portable exe.
$MinPortableExeBytes = 1000000
$MinPortableZipBytes = 524288

if ($PreflightOnly -and ($SkipBuild -or $AllowStaleBuild)) {
    throw '-PreflightOnly cannot be combined with -SkipBuild or -AllowStaleBuild.'
}
if ($SkipBuild -and -not $AllowStaleBuild) {
    throw '-SkipBuild reuses existing build outputs. Check that they match the current sources, then pass -AllowStaleBuild; or run without -SkipBuild.'
}
if ($AllowStaleBuild -and -not $SkipBuild) {
    throw '-AllowStaleBuild only makes sense together with -SkipBuild.'
}

function Read-JsonFile {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "missing JSON file: $Path" }
    try {
        return Get-Content -LiteralPath $Path -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
    } catch {
        throw "cannot parse $Path as JSON: $($_.Exception.Message)"
    }
}

function Get-JsonMember {
    # ConvertFrom-Json preserves property names, but PowerShell's normal member access is case-insensitive.
    # Tauri's config fields are case-sensitive, so look the exact name up explicitly.
    param($Object, [string]$Name)
    if ($null -eq $Object) { return $null }
    $property = @($Object.PSObject.Properties | Where-Object { $_.Name -ceq $Name } | Select-Object -First 1)
    if ($property.Count -eq 0) { return $null }
    return $property[0].Value
}

function Get-FileSha256Hex {
    param([string]$Path, [string]$Label)
    try {
        $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    } catch {
        throw "cannot read ${Label} for hashing: $($_.Exception.Message)"
    }
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            $hash = $sha.ComputeHash($stream)
        } finally {
            $sha.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
    return [BitConverter]::ToString($hash).Replace('-', '')
}

function Get-ZipEntrySha256 {
    param($Entry)
    $stream = $Entry.Open()
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            $hash = $sha.ComputeHash($stream)
        } finally {
            $sha.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
    return [BitConverter]::ToString($hash).Replace('-', '')
}

function Get-TextSha256Hex {
    param([string]$Text)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        return [BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Text))).Replace('-', '')
    } finally {
        $sha.Dispose()
    }
}

function Assert-NoConfigOverrides {
    # The release reads only src-tauri/tauri.conf.json. Tauri also merges a Windows platform config and the
    # TAURI_CONFIG/TAURI_CLI_CONFIG_DEPTH environment overrides; rejecting them is simpler and safer than trying to
    # reproduce Tauri's JSON Merge Patch and path search in PowerShell.
    param([string]$TauriDir)
    if (-not (Test-Path -LiteralPath $TauriDir -PathType Container)) {
        throw "missing Tauri directory: $TauriDir"
    }
    $forbidden = New-Object System.Collections.Generic.List[string]
    foreach ($file in @(Get-ChildItem -LiteralPath $TauriDir -File -Force -ErrorAction Stop)) {
        $name = $file.Name
        if ($name -imatch '^tauri\.windows\.conf\.(json|json5|jsonc|toml)$' -or
            $name -imatch '^Tauri\.windows\.(toml|json|json5|jsonc)$' -or
            $name -imatch '^tauri\.conf\.(json5|jsonc|toml)$' -or
            $name -imatch '^Tauri\.toml$') {
            $forbidden.Add($name)
        }
    }
    if ($forbidden.Count -gt 0) {
        throw ("The release must use exactly src-tauri/tauri.conf.json, but these alternate/merged config files exist:`n  - " +
            (($forbidden | Sort-Object) -join "`n  - ") +
            "`nRemove them before releasing: this script only supports src-tauri/tauri.conf.json.")
    }
    if (-not [string]::IsNullOrWhiteSpace($env:TAURI_CONFIG)) {
        throw 'TAURI_CONFIG is set, so tauri build would merge an extra configuration. Unset it before releasing.'
    }
    if (-not [string]::IsNullOrWhiteSpace($env:TAURI_CLI_CONFIG_DEPTH)) {
        throw 'TAURI_CLI_CONFIG_DEPTH is set, so the Tauri CLI could read a configuration outside this checkout. Unset it before releasing.'
    }
}

function Get-PackageLockVersions {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "missing package-lock.json: $Path" }
    $Path = (Resolve-Path -LiteralPath $Path -ErrorAction Stop).Path
    # Windows PowerShell 5.1's ConvertFrom-Json rejects package-lock.json because of its empty package key,
    # so let Node read the two root version fields from the exact path passed in.
    $nodeScript = "const fs = require('fs'); const lock = JSON.parse(fs.readFileSync(process.argv[1], 'utf8')); const versions = []; if (typeof lock.version === 'string') versions.push(lock.version); if (lock.packages && lock.packages[''] && typeof lock.packages[''].version === 'string') versions.push(lock.packages[''].version); process.stdout.write(JSON.stringify(versions));"
    $output = @()
    $code = 0
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = @(& node -e $nodeScript $Path 2>&1)
        $code = $LASTEXITCODE
    } catch {
        throw "Node.js is required to read package-lock.json: $($_.Exception.Message)"
    } finally {
        $ErrorActionPreference = $previous
    }
    if ($code -ne 0) {
        throw "cannot read package-lock.json with Node.js (exit code $code): $($output -join ' ')"
    }
    $text = (($output | ForEach-Object { [string]$_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) | Select-Object -Last 1)
    if ([string]::IsNullOrWhiteSpace($text)) { throw 'Node.js returned no version information for package-lock.json.' }
    $text = $text.Trim()
    try {
        $parsed = ConvertFrom-Json -InputObject $text
        $versions = @($parsed | ForEach-Object { $_ })
    } catch {
        throw "cannot parse package-lock.json version information: $($_.Exception.Message)"
    }
    if ($versions.Count -eq 0) { throw 'package-lock.json has no root version.' }
    return $versions
}

function Get-CargoPackageVersion {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "missing Cargo.toml: $Path" }
    $text = [string](Get-Content -LiteralPath $Path -Raw -Encoding UTF8 -ErrorAction Stop)
    $section = [regex]::Match($text, '(?ms)^[ \t]*\[package\][ \t]*\r?\n(.*?)(?=^[ \t]*\[|\z)')
    if (-not $section.Success) { throw "Cargo.toml has no [package] section: $Path" }
    $match = [regex]::Match($section.Groups[1].Value, '(?m)^[ \t]*version[ \t]*=[ \t]*"([^"]+)"')
    if (-not $match.Success) { throw "Cargo.toml [package] has no version: $Path" }
    return $match.Groups[1].Value
}

function Get-CargoLockPackageVersion {
    param([string]$Path, [string]$PackageName)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "missing Cargo.lock: $Path" }
    $text = [string](Get-Content -LiteralPath $Path -Raw -Encoding UTF8 -ErrorAction Stop)
    $blocks = [regex]::Matches($text, '(?ms)^[ \t]*\[\[package\]\][ \t]*\r?\n(.*?)(?=^[ \t]*\[\[package\]\]|\z)')
    foreach ($block in $blocks) {
        $body = $block.Groups[1].Value
        $nameMatch = [regex]::Match($body, '(?m)^[ \t]*name[ \t]*=[ \t]*"([^"]+)"')
        if (-not $nameMatch.Success -or $nameMatch.Groups[1].Value -cne $PackageName) { continue }
        $versionMatch = [regex]::Match($body, '(?m)^[ \t]*version[ \t]*=[ \t]*"([^"]+)"')
        if (-not $versionMatch.Success) { throw "Cargo.lock package '$PackageName' has no version: $Path" }
        return $versionMatch.Groups[1].Value
    }
    throw "Cargo.lock has no package '$PackageName': $Path"
}

function Get-ChangelogNotes {
    param([string]$Path, [string]$Version)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "missing CHANGELOG.md: $Path" }
    $text = [string](Get-Content -LiteralPath $Path -Raw -Encoding UTF8 -ErrorAction Stop)
    $pattern = "(?ms)^## \[$([regex]::Escape($Version))\][^\r\n]*\r?\n(.*?)(?=^## \[|\z)"
    $match = [regex]::Match($text, $pattern)
    if (-not $match.Success) {
        throw "CHANGELOG.md has no '## [$Version]' section. Add the release notes before building."
    }
    $notes = $match.Groups[1].Value.Trim()
    if ([string]::IsNullOrWhiteSpace($notes)) {
        throw "CHANGELOG.md section '## [$Version]' is empty. The release notes must not be empty."
    }
    return $notes
}

function Assert-File {
    param([string]$Path, [string]$Label)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "missing ${Label}: $Path" }
}

function Assert-FileSize {
    param([string]$Path, [string]$Label, [long]$MinimumBytes)
    Assert-File -Path $Path -Label $Label
    $length = (Get-Item -LiteralPath $Path -Force -ErrorAction Stop).Length
    if ($length -lt $MinimumBytes) {
        throw "$Label is unexpectedly small ($length bytes; expected at least $MinimumBytes): $Path"
    }
}

function Assert-Magic {
    param([string]$Path, [byte[]]$Magic, [string]$Label)
    $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
    try {
        $buffer = New-Object -TypeName 'byte[]' -ArgumentList $Magic.Length
        $read = $stream.Read($buffer, 0, $buffer.Length)
        if ($read -ne $Magic.Length) { throw "$Label is truncated: $Path" }
        for ($i = 0; $i -lt $Magic.Length; $i++) {
            if ($buffer[$i] -ne $Magic[$i]) { throw "$Label has an unexpected file signature: $Path" }
        }
    } finally {
        $stream.Dispose()
    }
}

function Invoke-NodeVerifier {
    # The verifier only needs the public key, but the signing key may be in this process's environment (CI).
    # Hide the private key and its password from the child process; never print either value.
    param([string[]]$Arguments, [string]$Label)
    if (-not (Test-Path -LiteralPath $script:VerifierPath -PathType Leaf)) {
        throw "missing updater signature verifier: $($script:VerifierPath)"
    }
    $output = @()
    $code = 0
    $hadKey = Test-Path Env:TAURI_SIGNING_PRIVATE_KEY
    $savedKey = $env:TAURI_SIGNING_PRIVATE_KEY
    $hadPassword = Test-Path Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD
    $savedPassword = $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY -ErrorAction SilentlyContinue
        Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue
        try {
            $output = @(& node $script:VerifierPath @Arguments 2>&1)
            $code = $LASTEXITCODE
        } catch {
            throw "$Label could not run the updater signature verifier: $($_.Exception.Message)"
        }
    } finally {
        if ($hadKey) {
            $env:TAURI_SIGNING_PRIVATE_KEY = $savedKey
        } else {
            Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY -ErrorAction SilentlyContinue
        }
        if ($hadPassword) {
            $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = $savedPassword
        } else {
            Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue
        }
        $ErrorActionPreference = $previous
    }
    if ($code -ne 0) {
        $detail = (($output | ForEach-Object { [string]$_ }) -join ' ').Trim()
        if ([string]::IsNullOrWhiteSpace($detail)) { $detail = "verifier exited with code $code" }
        throw "$Label verification failed: $detail"
    }
}

function Assert-PublicKeyStructure {
    param([string]$PublicKey)
    Invoke-NodeVerifier -Arguments @('--public-key', $PublicKey, '--check-public-key') -Label 'updater public key'
}

function Assert-UpdateSignature {
    # Cryptographic minisign/Ed25519 verification of the exact file bytes against plugins.updater.pubkey, using
    # scripts/verify-update-signature.mjs. Also requires exact trusted-comment file:/version: fields and enforces
    # requireSignedVersion; this mirrors tauri-plugin-updater's minisign-verify call.
    param([string]$Signature, [string]$FilePath, [string]$FileName, [string]$Version, [string]$Label, [string]$PublicKey)
    if ([string]::IsNullOrWhiteSpace($Signature)) { throw "$Label signature is empty." }
    Assert-File -Path $FilePath -Label "$Label file"
    $arguments = @(
        '--public-key', $PublicKey,
        '--file', $FilePath,
        '--signature', $Signature,
        '--file-name', $FileName,
        '--version', $Version,
        '--require-signed-version'
    )
    Invoke-NodeVerifier -Arguments $arguments -Label "$Label updater signature"
}

function Assert-PeVersion {
    param([string]$Path, [string]$Version, [string]$Label)
    $actual = [string](Get-Item -LiteralPath $Path -Force -ErrorAction Stop).VersionInfo.ProductVersion
    if ([string]::IsNullOrWhiteSpace($actual)) {
        throw "$Label has no ProductVersion metadata; its version cannot be checked."
    }
    $actual = $actual.Trim()
    if ($actual -cne $Version -and $actual -cne "$Version.0") {
        throw "$Label reports version '$actual' but the release version is '$Version' (stale or mismatched build output)."
    }
}

function Enable-ZipSupport {
    if ($null -eq ('System.IO.Compression.ZipFile' -as [type])) {
        Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop
    }
}

function Assert-PortableZip {
    # Structure, entry sizes and, when the expected hashes are supplied, the exact entry bytes. Binding the entry
    # bytes to the staged/source hashes is what proves the published zip carries the executable and license that
    # were verified, not just files with the right names and plausible sizes.
    param([string]$Path, [string]$Folder, [string]$ExeSha256, [string]$LicenseSha256, [string]$PortableTextSha256)
    Enable-ZipSupport
    $archive = [System.IO.Compression.ZipFile]::OpenRead($Path)
    try {
        $entries = @($archive.Entries)
        $expected = @("$Folder/decoy.exe", "$Folder/LICENSE.txt", "$Folder/portable.txt")
        # .NET on Windows reports entry names with backslashes even though the zip itself uses slashes.
        $names = @($entries | ForEach-Object { ([string]$_.FullName).Replace('\', '/') })
        foreach ($expectedName in $expected) {
            $count = @($names | Where-Object { $_ -ceq $expectedName }).Count
            if ($count -ne 1) {
                throw "portable zip must contain exactly one $expectedName (found $count)."
            }
        }
        $extra = @($names | Where-Object { $expected -cnotcontains $_ })
        if ($extra.Count -gt 0) { throw "portable zip contains unexpected entries: $($extra -join ', ')" }
        foreach ($entry in $entries) {
            if ($entry.Length -le 0) { throw "portable zip entry is empty: $($entry.FullName)" }
        }
        $exeEntry = @($entries | Where-Object { ([string]$_.FullName).Replace('\', '/') -ceq "$Folder/decoy.exe" })[0]
        if ($exeEntry.Length -lt $MinPortableExeBytes) {
            throw "portable zip decoy.exe is unexpectedly small ($($exeEntry.Length) bytes; expected at least $MinPortableExeBytes)."
        }
        if (-not [string]::IsNullOrWhiteSpace($ExeSha256)) {
            $actual = Get-ZipEntrySha256 -Entry $exeEntry
            if ($actual -cne $ExeSha256) {
                throw 'portable zip decoy.exe bytes do not match the verified portable executable.'
            }
        }
        if (-not [string]::IsNullOrWhiteSpace($LicenseSha256)) {
            $licenseEntry = @($entries | Where-Object { ([string]$_.FullName).Replace('\', '/') -ceq "$Folder/LICENSE.txt" })[0]
            $actual = Get-ZipEntrySha256 -Entry $licenseEntry
            if ($actual -cne $LicenseSha256) {
                throw 'portable zip LICENSE.txt bytes do not match the repository LICENSE.'
            }
        }
        if (-not [string]::IsNullOrWhiteSpace($PortableTextSha256)) {
            $textEntry = @($entries | Where-Object { ([string]$_.FullName).Replace('\', '/') -ceq "$Folder/portable.txt" })[0]
            $actual = Get-ZipEntrySha256 -Entry $textEntry
            if ($actual -cne $PortableTextSha256) {
                throw 'portable zip portable.txt bytes do not match the generated portable marker.'
            }
        }
    } finally {
        $archive.Dispose()
    }
}

function Get-ManifestPubDateRaw {
    # PowerShell 7.2+ ConvertFrom-Json converts ISO-8601 JSON strings into DateTime objects. Read the exact raw
    # JSON property text instead, anchored to a complete property line, so the check behaves the same on Windows
    # PowerShell 5.1 and PowerShell 7. Exactly one "pub_date" line is required; a missing or duplicate property
    # cannot silently pass. Its indentation must match the first top-level property, which rejects nested values.
    param([string]$RawJson)
    $pubDatePattern = '(?m)^([ \t]*)"pub_date"[ \t]*:[ \t]*"((?:[^"\\]|\\.)*)"[ \t]*,?[ \t]*\r?$'
    $pubDates = @([regex]::Matches($RawJson, $pubDatePattern))
    if ($pubDates.Count -ne 1) {
        throw ('latest.json must contain exactly one top-level "pub_date" string property (found {0}).' -f $pubDates.Count)
    }
    $rootIndent = [regex]::Match($RawJson, '\A(?:\uFEFF)?\s*\{\s*\r?\n([ \t]*)"')
    if (-not $rootIndent.Success) {
        throw 'latest.json must be a pretty-printed JSON object with one property per line.'
    }
    if ($pubDates[0].Groups[1].Value -cne $rootIndent.Groups[1].Value) {
        throw 'latest.json pub_date must be a top-level property, not a nested one.'
    }
    return $pubDates[0].Groups[2].Value
}

function Assert-UpdateManifest {
    param(
        [string]$Path,
        [string]$Version,
        [string]$SetupName,
        [string]$ZipName,
        [string]$Notes,
        [string]$PublicKey,
        [string]$SetupPath,
        [string]$ZipPath
    )
    $manifest = Read-JsonFile -Path $Path
    $manifestVersion = Get-JsonMember -Object $manifest -Name 'version'
    if (-not ($manifestVersion -is [string]) -or $manifestVersion -cne $Version) {
        throw "latest.json version '$manifestVersion' does not match the release version '$Version'."
    }
    $manifestNotes = Get-JsonMember -Object $manifest -Name 'notes'
    if (-not ($manifestNotes -is [string]) -or [string]::IsNullOrWhiteSpace($manifestNotes)) {
        throw 'latest.json has empty notes.'
    }
    if ($manifestNotes.Trim() -cne $Notes) {
        throw 'latest.json notes do not match the CHANGELOG.md section for this version.'
    }
    # Do not use $manifest.pub_date here: PowerShell 7.2+ has already turned it into DateTime. The raw JSON text
    # is the only cross-version source of truth; it also rejects duplicate/missing properties and nested values.
    $rawManifest = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 -ErrorAction Stop
    $pubDate = Get-ManifestPubDateRaw -RawJson $rawManifest
    if ($pubDate -cnotmatch '\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z\z') {
        throw "latest.json pub_date is not an exact RFC3339 UTC timestamp: '$pubDate'."
    }
    try {
        $parsedPubDate = [DateTime]::ParseExact(
            $pubDate,
            'yyyy-MM-ddTHH:mm:ssZ',
            [System.Globalization.CultureInfo]::InvariantCulture,
            [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
        )
        if ($parsedPubDate.ToString('yyyy-MM-ddTHH:mm:ssZ', [System.Globalization.CultureInfo]::InvariantCulture) -cne $pubDate) {
            throw 'round-trip mismatch'
        }
    } catch {
        throw "latest.json pub_date is not a valid RFC3339 UTC timestamp: '$pubDate'."
    }
    $platforms = Get-JsonMember -Object $manifest -Name 'platforms'
    if ($null -eq $platforms -or $platforms -is [array]) { throw 'latest.json has no platforms object.' }

    # Tauri's updater looks for windows-x86_64-<installer> first (nsis for an NSIS build) and falls back to
    # windows-x86_64; portable builds explicitly request windows-x86_64-portable. All three entries are live.
    $expectedPlatforms = @('windows-x86_64', 'windows-x86_64-nsis', 'windows-x86_64-portable')
    $actualPlatforms = @($platforms.PSObject.Properties.Name)
    $missingPlatforms = @($expectedPlatforms | Where-Object { $actualPlatforms -cnotcontains $_ })
    $extraPlatforms = @($actualPlatforms | Where-Object { $expectedPlatforms -cnotcontains $_ })
    if ($missingPlatforms.Count -gt 0) { throw "latest.json is missing platforms: $($missingPlatforms -join ', ')" }
    if ($extraPlatforms.Count -gt 0) { throw "latest.json has unexpected platforms: $($extraPlatforms -join ', ')" }

    $base = "https://github.com/leon03131/Decoy/releases/download/v$Version"
    $setupEntry = Get-JsonMember -Object $platforms -Name 'windows-x86_64'
    $nsisEntry = Get-JsonMember -Object $platforms -Name 'windows-x86_64-nsis'
    $portableEntry = Get-JsonMember -Object $platforms -Name 'windows-x86_64-portable'
    if ($null -eq $setupEntry -or $null -eq $nsisEntry -or $null -eq $portableEntry) {
        throw 'latest.json platform entries are not objects.'
    }

    $setupUrl = Get-JsonMember -Object $setupEntry -Name 'url'
    $nsisUrl = Get-JsonMember -Object $nsisEntry -Name 'url'
    $portableUrl = Get-JsonMember -Object $portableEntry -Name 'url'
    if (-not ($setupUrl -is [string]) -or $setupUrl -cne "$base/$SetupName") {
        throw "latest.json windows-x86_64 URL is not the v$Version installer URL."
    }
    if (-not ($nsisUrl -is [string]) -or $nsisUrl -cne "$base/$SetupName") {
        throw "latest.json windows-x86_64-nsis URL is not the v$Version installer URL."
    }
    if (-not ($portableUrl -is [string]) -or $portableUrl -cne "$base/$ZipName") {
        throw "latest.json windows-x86_64-portable URL is not the v$Version portable URL."
    }

    $setupSignature = Get-JsonMember -Object $setupEntry -Name 'signature'
    $nsisSignature = Get-JsonMember -Object $nsisEntry -Name 'signature'
    $portableSignature = Get-JsonMember -Object $portableEntry -Name 'signature'
    Assert-UpdateSignature -Signature ([string]$setupSignature) -FilePath $SetupPath -FileName $SetupName -Version $Version -Label 'installer' -PublicKey $PublicKey
    Assert-UpdateSignature -Signature ([string]$nsisSignature) -FilePath $SetupPath -FileName $SetupName -Version $Version -Label 'installer (nsis)' -PublicKey $PublicKey
    Assert-UpdateSignature -Signature ([string]$portableSignature) -FilePath $ZipPath -FileName $ZipName -Version $Version -Label 'portable zip' -PublicKey $PublicKey
}

function Invoke-Native {
    param([string]$Label, [string]$FilePath, [string[]]$ArgumentList)
    $previous = $ErrorActionPreference
    # Native tools such as tauri print progress to stderr; with 'Stop' Windows PowerShell treats that as a failure.
    $ErrorActionPreference = 'Continue'
    try {
        & $FilePath @ArgumentList
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previous
    }
    if ($code -ne 0) { throw "$Label failed (exit code $code)." }
}

function Invoke-GitCapture {
    # Captures Git stdout and stderr separately while decoding output as UTF-8 so non-ASCII paths are not mangled
    # under Windows PowerShell 5.1's default OEM console codepage, and Git stderr warnings never pollute stdout.
    param([string[]]$Arguments)
    $raw = @()
    $code = 0
    $previousErrorAction = $ErrorActionPreference
    $previousOutputEncoding = $null
    $restoreOutputEncoding = $false
    $ErrorActionPreference = 'Continue'
    try {
        try {
            $previousOutputEncoding = [Console]::OutputEncoding
            [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
            $restoreOutputEncoding = $true
        } catch {
            # Some non-interactive hosts have no attached console handle.
        }
        $raw = @(& git -C $root @Arguments 2>&1)
        $code = $LASTEXITCODE
    } finally {
        if ($restoreOutputEncoding -and $null -ne $previousOutputEncoding) {
            try { [Console]::OutputEncoding = $previousOutputEncoding } catch { }
        }
        $ErrorActionPreference = $previousErrorAction
    }
    $stdout = @($raw | Where-Object { -not ($_ -is [System.Management.Automation.ErrorRecord]) } | ForEach-Object { [string]$_ })
    $stderr = @($raw | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } | ForEach-Object { [string]$_ })
    return [pscustomobject]@{
        ExitCode = $code
        StdOut   = $stdout
        StdErr   = $stderr
    }
}

function Assert-CleanWorktree {
    try {
        $result = Invoke-GitCapture -Arguments @('status', '--porcelain', '--untracked-files=normal')
    } catch {
        throw "cannot check the git worktree (is git installed?): $($_.Exception.Message). Use -AllowDirty to skip this check."
    }
    if ($result.ExitCode -ne 0) {
        $detail = if ($result.StdErr.Count -gt 0) { $result.StdErr -join ' ' } else { $result.StdOut -join ' ' }
        throw "git status failed (exit code $($result.ExitCode)): $detail. Use -AllowDirty to skip this check."
    }
    $dirty = @($result.StdOut | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($dirty.Count -gt 0) {
        $preview = ($dirty | Select-Object -First 10) -join '; '
        throw "the git worktree is not clean: $preview. Commit or stash the changes, or pass -AllowDirty for a local build."
    }
}

function Get-UntrackedFilesState {
    # git status only lists untracked paths. Hash their contents too, otherwise a build could modify an existing
    # untracked file without changing a single status line.
    try {
        $result = Invoke-GitCapture -Arguments @('ls-files', '--others', '--exclude-standard', '-z')
    } catch {
        throw "cannot list untracked files: $($_.Exception.Message)"
    }
    if ($result.ExitCode -ne 0) {
        $detail = if ($result.StdErr.Count -gt 0) { $result.StdErr -join ' ' } else { $result.StdOut -join ' ' }
        throw "git ls-files failed (exit code $($result.ExitCode)): $detail"
    }
    $text = ($result.StdOut -join '')
    $paths = @($text -split "`0" | Where-Object { $_ -cne '' })
    $entries = New-Object System.Collections.Generic.List[object]
    foreach ($relative in $paths) {
        $full = [System.IO.Path]::Combine($root, ($relative -replace '/', '\'))
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
            throw "untracked file disappeared while recording the baseline: $relative"
        }
        $entries.Add([pscustomobject]@{
            Name = $relative
            Hash = (Get-FileSha256Hex -Path $full -Label "untracked file $relative")
        })
    }
    return @($entries | Sort-Object Name)
}

function Get-IgnoredBuildInputsState {
    # These ignored files can change what the build produces. Hash them without printing their contents. Build
    # outputs (dist/, src-tauri/target/, release/) stay excluded: they are not inputs.
    $entries = New-Object System.Collections.Generic.List[object]
    $envFiles = @(Get-ChildItem -LiteralPath $root -File -Force -ErrorAction Stop |
        Where-Object { $_.Name -ilike '.env*' } |
        Sort-Object Name)
    foreach ($file in $envFiles) {
        $entries.Add([pscustomobject]@{
            Name = $file.Name
            Hash = (Get-FileSha256Hex -Path $file.FullName -Label "ignored build input $($file.Name)")
        })
    }
    $npmLock = Join-Path $root 'node_modules\.package-lock.json'
    if (Test-Path -LiteralPath $npmLock -PathType Leaf) {
        $entries.Add([pscustomobject]@{
            Name = 'node_modules/.package-lock.json'
            Hash = (Get-FileSha256Hex -Path $npmLock -Label 'ignored build input node_modules/.package-lock.json')
        })
    }
    return @($entries | Sort-Object Name)
}

function Get-HashEntryChanges {
    param($Before, $After)
    $changed = New-Object System.Collections.Generic.List[string]
    foreach ($beforeEntry in @($Before)) {
        if ($null -eq $beforeEntry) { continue }
        $afterEntry = @($After | Where-Object { $_.Name -ceq $beforeEntry.Name })
        if ($afterEntry.Count -eq 0 -or $afterEntry[0].Hash -cne $beforeEntry.Hash) {
            $changed.Add($beforeEntry.Name)
        }
    }
    foreach ($afterEntry in @($After)) {
        if ($null -eq $afterEntry) { continue }
        $beforeEntry = @($Before | Where-Object { $_.Name -ceq $afterEntry.Name })
        if ($beforeEntry.Count -eq 0) { $changed.Add($afterEntry.Name) }
    }
    return @($changed | Sort-Object -Unique)
}

function Get-TrackedState {
    # Status includes tracked changes and untracked non-ignored paths; the untracked contents and selected ignored
    # build inputs are hashed below. Ignored build outputs stay excluded.
    try {
        $statusResult = Invoke-GitCapture -Arguments @('status', '--porcelain', '--untracked-files=normal')
        $diffResult = $null
        if ($statusResult.ExitCode -eq 0) {
            $diffResult = Invoke-GitCapture -Arguments @('diff', '--no-ext-diff', '--no-color', '--binary', 'HEAD')
        }
    } catch {
        throw "cannot inspect git worktree changes: $($_.Exception.Message)"
    }
    if ($statusResult.ExitCode -ne 0) {
        $detail = if ($statusResult.StdErr.Count -gt 0) { $statusResult.StdErr -join ' ' } else { $statusResult.StdOut -join ' ' }
        throw "git status failed (exit code $($statusResult.ExitCode)): $detail"
    }
    if ($diffResult.ExitCode -ne 0) {
        $detail = if ($diffResult.StdErr.Count -gt 0) { $diffResult.StdErr -join ' ' } else { $diffResult.StdOut -join ' ' }
        throw "git diff failed (exit code $($diffResult.ExitCode)): $detail"
    }
    $statusLines = @($statusResult.StdOut |
        Where-Object { -not [string]::IsNullOrWhiteSpace($_) } |
        Sort-Object)
    $diffText = ($diffResult.StdOut -join "`n")
    $untracked = @(Get-UntrackedFilesState)
    $ignoredInputs = @(Get-IgnoredBuildInputsState)
    $untrackedText = (($untracked | ForEach-Object { "$($_.Name)`0$($_.Hash)" }) -join "`n")
    $ignoredInputsText = (($ignoredInputs | ForEach-Object { "$($_.Name)`0$($_.Hash)" }) -join "`n")
    return [pscustomobject]@{
        Status = $statusLines
        DiffHash = (Get-TextSha256Hex -Text $diffText)
        Untracked = $untracked
        UntrackedHash = (Get-TextSha256Hex -Text $untrackedText)
        IgnoredInputs = $ignoredInputs
        IgnoredInputsHash = (Get-TextSha256Hex -Text $ignoredInputsText)
    }
}

function Assert-NoNewTrackedChanges {
    param($Baseline, [string]$Label = 'The build')
    if ($null -eq $Baseline) { return }
    $after = Get-TrackedState
    $problems = New-Object System.Collections.Generic.List[string]
    if (($after.Status -join "`n") -cne ($Baseline.Status -join "`n") -or $after.DiffHash -cne $Baseline.DiffHash) {
        $new = @($after.Status | Where-Object { $Baseline.Status -cnotcontains $_ })
        $gone = @($Baseline.Status | Where-Object { $after.Status -cnotcontains $_ })
        if ($new.Count -gt 0) { $problems.Add("new or changed git status entries: $($new -join '; ')") }
        if ($gone.Count -gt 0) { $problems.Add("git status entries that disappeared: $($gone -join '; ')") }
        if ($new.Count -eq 0 -and $gone.Count -eq 0) { $problems.Add('tracked file contents changed') }
    }
    if ($after.UntrackedHash -cne $Baseline.UntrackedHash) {
        $changed = @(Get-HashEntryChanges -Before $Baseline.Untracked -After $after.Untracked)
        $problems.Add("untracked non-ignored files changed: $($changed -join ', ')")
    }
    if ($after.IgnoredInputsHash -cne $Baseline.IgnoredInputsHash) {
        $changed = @(Get-HashEntryChanges -Before $Baseline.IgnoredInputs -After $after.IgnoredInputs)
        $problems.Add("ignored build inputs changed: $($changed -join ', ')")
    }
    if ($problems.Count -gt 0) {
        throw ("$Label changed tracked files, untracked non-ignored files, or hashed ignored build inputs: " +
            ($problems -join '; ') + ". Commit or revert those changes and rerun; release/ has not been touched.")
    }
}

function Invoke-SwapRollback {
    param($Moved, $Backups, [string]$ManualBodyBackup, [string]$BodyDestination)
    $errors = New-Object System.Collections.Generic.List[string]

    # Remove files that were moved into release/. Untracked new files with no previous version must disappear too.
    foreach ($path in $Moved) {
        if (Test-Path -LiteralPath $path) {
            try {
                Remove-Item -LiteralPath $path -Force -ErrorAction Stop
            } catch {
                $errors.Add("cannot remove new release file ${path}: $($_.Exception.Message)")
            }
        }
    }

    # Restore every generated file that was moved to .staging/backup. Copy (not move) so a failed restore
    # still leaves the backup in place; the staging directory is only deleted after a fully successful rollback.
    foreach ($entry in $Backups) {
        if (-not (Test-Path -LiteralPath $entry.BackupPath -PathType Leaf)) {
            $errors.Add("backup is missing: $($entry.BackupPath)")
            continue
        }
        try {
            if (Test-Path -LiteralPath $entry.Destination) {
                $destinationItem = Get-Item -LiteralPath $entry.Destination -Force -ErrorAction Stop
                if ($destinationItem.PSIsContainer) { throw "destination is a directory: $($entry.Destination)" }
            }
            Copy-Item -LiteralPath $entry.BackupPath -Destination $entry.Destination -Force -ErrorAction Stop
        } catch {
            $errors.Add("cannot restore $($entry.Destination): $($_.Exception.Message)")
        }
    }

    # A hand-written RELEASE_BODY.md was moved to a .bak file outside staging. Restore a copy, but leave the
    # manual backup itself untouched.
    if ($ManualBodyBackup) {
        if (-not (Test-Path -LiteralPath $ManualBodyBackup -PathType Leaf)) {
            $errors.Add("manual body backup is missing: $ManualBodyBackup")
        } else {
            try {
                if (Test-Path -LiteralPath $BodyDestination) {
                    $bodyItem = Get-Item -LiteralPath $BodyDestination -Force -ErrorAction Stop
                    if ($bodyItem.PSIsContainer) { throw "destination is a directory: $BodyDestination" }
                }
                Copy-Item -LiteralPath $ManualBodyBackup -Destination $BodyDestination -Force -ErrorAction Stop
            } catch {
                $errors.Add("cannot restore manual RELEASE_BODY.md from ${ManualBodyBackup}: $($_.Exception.Message)")
            }
        }
    }

    return $errors
}

# ---- preflight: effective config, versions, changelog, tag/worktree, signing key
Assert-NoConfigOverrides -TauriDir (Join-Path $root 'src-tauri')

$package = Read-JsonFile -Path (Join-Path $root 'package.json')
$packageVersion = Get-JsonMember -Object $package -Name 'version'
if (-not ($packageVersion -is [string]) -or [string]::IsNullOrWhiteSpace($packageVersion)) {
    throw 'package.json has no version string.'
}
if ($packageVersion -cne $packageVersion.Trim()) {
    throw "package.json version '$packageVersion' has leading or trailing whitespace."
}
$version = $packageVersion
# Strict ASCII Semantic Versioning 2.0.0. .NET's \d also matches Unicode digits, hence [0-9]. Comparisons below are
# case-sensitive because prerelease identifiers are case-sensitive.
$semverPattern = '\A(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z'
if ($version -cnotmatch $semverPattern) {
    throw "package.json version '$version' is not a valid ASCII semantic version."
}

$tauri = Read-JsonFile -Path (Join-Path $root 'src-tauri\tauri.conf.json')
$tauriVersionValue = Get-JsonMember -Object $tauri -Name 'version'
if (-not ($tauriVersionValue -is [string])) {
    throw 'src-tauri/tauri.conf.json has no version string.'
}
$tauriVersion = $tauriVersionValue
$cargoVersion = Get-CargoPackageVersion -Path (Join-Path $root 'src-tauri\Cargo.toml')
$cargoLockVersion = Get-CargoLockPackageVersion -Path (Join-Path $root 'src-tauri\Cargo.lock') -PackageName 'decoy'
$lockVersions = @(Get-PackageLockVersions -Path (Join-Path $root 'package-lock.json'))
if ($lockVersions.Count -eq 0) { throw 'package-lock.json has no root version.' }

$versionProblems = New-Object System.Collections.Generic.List[string]
if ($tauriVersion -cne $version) { $versionProblems.Add("src-tauri/tauri.conf.json: $tauriVersion") }
if ($cargoVersion -cne $version) { $versionProblems.Add("src-tauri/Cargo.toml: $cargoVersion") }
if ($cargoLockVersion -cne $version) { $versionProblems.Add("src-tauri/Cargo.lock: $cargoLockVersion") }
foreach ($lockVersion in $lockVersions) {
    if ($lockVersion -cne $version) { $versionProblems.Add("package-lock.json: $lockVersion") }
}
if ($versionProblems.Count -gt 0) {
    throw ("Version mismatch: package.json has $version, but:`n  - " + ($versionProblems -join "`n  - ") + "`nRun scripts/bump-version.mjs <version>, then cargo check --manifest-path src-tauri/Cargo.toml so Cargo.lock picks up the version, and commit the result before releasing.")
}

$bundleConfig = Get-JsonMember -Object $tauri -Name 'bundle'
if ($null -eq $bundleConfig) { throw 'src-tauri/tauri.conf.json has no bundle object.' }
$createUpdaterArtifacts = Get-JsonMember -Object $bundleConfig -Name 'createUpdaterArtifacts'
if (-not ($createUpdaterArtifacts -is [bool]) -or -not $createUpdaterArtifacts) {
    throw 'src-tauri/tauri.conf.json must set bundle.createUpdaterArtifacts = true, otherwise the installer has no update signature.'
}
$targets = Get-JsonMember -Object $bundleConfig -Name 'targets'
if ($null -ne $targets -and (@($targets) -cnotcontains 'nsis')) {
    throw 'src-tauri/tauri.conf.json must keep the nsis bundle target: the release script packages that installer.'
}
$plugins = Get-JsonMember -Object $tauri -Name 'plugins'
if ($null -eq $plugins) { throw 'src-tauri/tauri.conf.json has no plugins object.' }
$updater = Get-JsonMember -Object $plugins -Name 'updater'
if ($null -eq $updater) { throw 'src-tauri/tauri.conf.json has no plugins.updater object.' }
$pubkeyValue = Get-JsonMember -Object $updater -Name 'pubkey'
if (-not ($pubkeyValue -is [string]) -or [string]::IsNullOrWhiteSpace($pubkeyValue)) {
    throw 'src-tauri/tauri.conf.json has no updater public key; users could not verify the release.'
}
$pubkey = $pubkeyValue
$requireSignedVersion = Get-JsonMember -Object $updater -Name 'requireSignedVersion'
if (-not ($requireSignedVersion -is [bool]) -or -not $requireSignedVersion) {
    throw 'src-tauri/tauri.conf.json must set plugins.updater.requireSignedVersion = true; otherwise a tampered manifest could pair a new version with an older signature.'
}
Assert-PublicKeyStructure -PublicKey $pubkey
Write-Host 'Updater public key: valid minisign structure (artifact signatures are checked after the build).' -ForegroundColor Cyan

$notes = Get-ChangelogNotes -Path (Join-Path $root 'CHANGELOG.md') -Version $version

$isCi = $env:GITHUB_ACTIONS -ceq 'true'
if ($isCi) {
    $refName = [string]$env:GITHUB_REF_NAME
    if ([string]::IsNullOrWhiteSpace($refName) -and $env:GITHUB_REF -clike 'refs/tags/*') {
        $refName = $env:GITHUB_REF.Substring(10)  # strip refs/tags/
    }
    if ([string]::IsNullOrWhiteSpace($refName)) {
        throw 'GitHub Actions did not provide GITHUB_REF_NAME/GITHUB_REF. Run the release workflow on a tag.'
    }
    if ($env:GITHUB_REF_TYPE -and $env:GITHUB_REF_TYPE -cne 'tag') {
        throw "GitHub Actions is building ref type '$($env:GITHUB_REF_TYPE)'; releases must run on a tag."
    }
    if ($env:GITHUB_REF -and $env:GITHUB_REF -cnotlike 'refs/tags/*') {
        throw "GitHub Actions is building '$($env:GITHUB_REF)'; releases must run on a tag."
    }
    $expectedTag = "v$version"
    if ($refName -cne $expectedTag) {
        throw "Release tag '$refName' does not match version $version (expected '$expectedTag'). Tag the commit v$version."
    }
    Write-Host "GitHub Actions tag: $refName" -ForegroundColor Cyan
} else {
    if ($AllowDirty) {
        Write-Warning 'The clean-worktree check is skipped because -AllowDirty was passed.'
    } else {
        Assert-CleanWorktree
    }
}

if ([string]::IsNullOrWhiteSpace($env:TAURI_SIGNING_PRIVATE_KEY)) {
    if ($isCi) {
        throw 'TAURI_SIGNING_PRIVATE_KEY is empty. Add the update-signing key as an environment secret named TAURI_SIGNING_PRIVATE_KEY in the protected release environment (Settings -> Environments -> release). CI never falls back to a local key file. See docs/RELEASING.md.'
    }
    $keyFile = if ($env:DECOY_SIGNING_KEY) { $env:DECOY_SIGNING_KEY } else { Join-Path $HOME '.decoy-signing\decoy.key' }
    if (-not (Test-Path -LiteralPath $keyFile -PathType Leaf)) {
        throw "Update-signing key not found at $keyFile. Set DECOY_SIGNING_KEY to another file or put the key content in TAURI_SIGNING_PRIVATE_KEY. See docs/RELEASING.md."
    }
    $keyFile = (Resolve-Path -LiteralPath $keyFile -ErrorAction Stop).Path
    $env:TAURI_SIGNING_PRIVATE_KEY = ([string](Get-Content -LiteralPath $keyFile -Raw -Encoding UTF8 -ErrorAction Stop)).Trim()
    if ([string]::IsNullOrWhiteSpace($env:TAURI_SIGNING_PRIVATE_KEY)) {
        throw "The update-signing key file is empty: $keyFile"
    }
    Write-Host "Signing key: $keyFile"
} else {
    Write-Host 'Signing key: TAURI_SIGNING_PRIVATE_KEY'
}
if ($null -eq $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) { $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = '' }

$keyValue = ($env:TAURI_SIGNING_PRIVATE_KEY -replace '\s', '')
if ($keyValue -cnotmatch '^[A-Za-z0-9+/=]+$') {
    throw 'TAURI_SIGNING_PRIVATE_KEY must contain the key itself, not a path. Read the key file and put its content in the secret; see docs/RELEASING.md.'
}
if ($keyValue.Length -lt 100) {
    throw 'TAURI_SIGNING_PRIVATE_KEY does not look like a Tauri private key (too short). Use the content of the key file. See docs/RELEASING.md.'
}
$env:TAURI_SIGNING_PRIVATE_KEY = $keyValue

if ($PreflightOnly) {
    Write-Host "Preflight OK: Decoy $version, tag v$version, $($notes.Length) characters of release notes." -ForegroundColor Green
    Write-Host 'No artifact exists yet, so no artifact signature was checked; preflight validated the public key structure only.' -ForegroundColor Cyan
    return
}

# Capture the worktree baseline before the build. A clean tree (or CI checkout) must stay clean; -AllowDirty may
# start dirty, but the build must not change any tracked path, untracked non-ignored file content, or hashed ignored
# build input. This is a change detector, not a hermetic-build proof: ignored files outside the hashed set, external
# tools and environment can still affect the build.
$trackedBaseline = $null
try {
    $trackedBaseline = Get-TrackedState
} catch {
    if ($isCi -or -not $AllowDirty) { throw }
    Write-Warning "Cannot capture the worktree baseline; the post-build git check is skipped because -AllowDirty was passed: $($_.Exception.Message)"
}
if ($null -ne $trackedBaseline -and ($isCi -or -not $AllowDirty) -and $trackedBaseline.Status.Count -gt 0) {
    throw "The git worktree is not clean before the build: $($trackedBaseline.Status -join '; '). Commit or stash the changes."
}

# ---- build (or verify the existing one)
$bundle = Join-Path $root 'src-tauri\target\release'
$setupName = "Decoy_${version}_x64-setup.exe"
$installer = Join-Path $bundle "bundle\nsis\$setupName"
$installerSig = "$installer.sig"
$portableExe = Join-Path $bundle 'decoy.exe'

if (-not $SkipBuild) {
    Write-Host "Building Decoy $version..." -ForegroundColor Cyan
    Invoke-Native -Label 'tauri build' -FilePath 'npm' -ArgumentList @('run', 'tauri', 'build')
} else {
    Write-Warning '-SkipBuild: reusing existing build outputs. Their names, metadata and updater signatures are cryptographically checked, but freshness against the current sources is not.'
}

$trackedLabel = if ($SkipBuild) { 'The release step' } else { 'The build' }
Assert-NoNewTrackedChanges -Baseline $trackedBaseline -Label $trackedLabel

Assert-File -Path $installer -Label 'installer'
Assert-File -Path $installerSig -Label 'installer signature'
Assert-File -Path $portableExe -Label 'portable decoy.exe'
Assert-FileSize -Path $installer -Label 'installer' -MinimumBytes $MinInstallerBytes
Assert-FileSize -Path $portableExe -Label 'portable decoy.exe' -MinimumBytes $MinPortableExeBytes
Assert-Magic -Path $installer -Magic @(0x4D, 0x5A) -Label 'installer'
Assert-Magic -Path $portableExe -Magic @(0x4D, 0x5A) -Label 'portable decoy.exe'
Assert-PeVersion -Path $installer -Version $version -Label 'installer'
Assert-PeVersion -Path $portableExe -Version $version -Label 'portable decoy.exe'

$sigSetup = ([string](Get-Content -LiteralPath $installerSig -Raw -Encoding UTF8 -ErrorAction Stop)).Trim()
Assert-UpdateSignature -Signature $sigSetup -FilePath $installer -FileName $setupName -Version $version -Label 'installer' -PublicKey $pubkey

# ---- release directory and manual notes (never deleted or overwritten)
$out = [System.IO.Path]::GetFullPath((Join-Path $root 'release'))
if (Test-Path -LiteralPath $out) {
    $outItem = Get-Item -LiteralPath $out -Force -ErrorAction Stop
    if (-not $outItem.PSIsContainer) { throw "release path is not a directory: $out" }
    if (($outItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "release path is a reparse point; refusing to clean or replace files there: $out"
    }
} else {
    [System.IO.Directory]::CreateDirectory($out) | Out-Null
}

$manualNotes = Join-Path $out "RELEASE_NOTES_v$version.md"
$generatedBodyMarker = '<!-- generated by scripts/make-release.ps1 -->'
$manualNotesHash = $null
if (Test-Path -LiteralPath $manualNotes) {
    if (-not (Test-Path -LiteralPath $manualNotes -PathType Leaf)) {
        throw "manual release notes path is not a file: $manualNotes"
    }
    if ([string]::IsNullOrWhiteSpace((Get-Content -LiteralPath $manualNotes -Raw -Encoding UTF8 -ErrorAction Stop))) {
        throw "manual release notes are empty: $manualNotes"
    }
    $manualNotesHash = (Get-FileHash -LiteralPath $manualNotes -Algorithm SHA256 -ErrorAction Stop).Hash
}
$notesBefore = @(Get-ChildItem -LiteralPath $out -File -Force -ErrorAction Stop |
    Where-Object { $_.Name -clike 'RELEASE_NOTES_*.md' } |
    ForEach-Object { $_.Name } | Sort-Object)

$staging = Join-Path $out '.staging'
if (Test-Path -LiteralPath $staging) {
    throw "staging directory already exists: $staging. It may be left over from an interrupted run; inspect it and remove it before retrying."
}
[System.IO.Directory]::CreateDirectory($staging) | Out-Null

$backupDir = Join-Path $staging 'backup'
$bodyDestination = Join-Path $out 'RELEASE_BODY.md'
$moved = New-Object System.Collections.Generic.List[string]
$backups = New-Object System.Collections.Generic.List[object]
$manualBodyBackup = $null
$swapStarted = $false

$portableText = @"
Decoy $version - portable

This file switches Decoy to portable mode: the game list, settings and the browser
cache are kept in the "data" folder next to decoy.exe, and nothing is written to your
user profile. Delete this file to use the normal locations again.

Requirements: Windows 10/11 (64-bit) with the WebView2 runtime (included in Windows 11).
Updates: Decoy checks GitHub for new versions and can replace decoy.exe in this folder
by itself (verified by a digital signature). Your "data" folder is never touched.
To remove Decoy, close it (also from the tray) and delete this folder.
"@

try {
    # ---- installer: copy and verify the bytes that will be published
    $setupStaged = Join-Path $staging $setupName
    Copy-Item -LiteralPath $installer -Destination $setupStaged -ErrorAction Stop
    $setupSourceHash = Get-FileSha256Hex -Path $installer -Label 'installer'
    $setupStagedHash = Get-FileSha256Hex -Path $setupStaged -Label 'staged installer'
    if ($setupSourceHash -cne $setupStagedHash) { throw "the installer copy does not match the build output: $setupStaged" }

    # ---- portable: decoy.exe + LICENSE + the "portable.txt" marker that switches on portable mode
    $folder = "Decoy_${version}_x64-portable"
    $portableStage = Join-Path $staging $folder
    [System.IO.Directory]::CreateDirectory($portableStage) | Out-Null
    $portableStageExe = Join-Path $portableStage 'decoy.exe'
    $portableStageLicense = Join-Path $portableStage 'LICENSE.txt'
    $portableStageText = Join-Path $portableStage 'portable.txt'
    Copy-Item -LiteralPath $portableExe -Destination $portableStageExe -ErrorAction Stop
    Copy-Item -LiteralPath (Join-Path $root 'LICENSE') -Destination $portableStageLicense -ErrorAction Stop
    [System.IO.File]::WriteAllText($portableStageText, $portableText, (New-Object System.Text.UTF8Encoding($false)))

    $exeSourceHash = Get-FileSha256Hex -Path $portableExe -Label 'portable decoy.exe'
    $exeStagedHash = Get-FileSha256Hex -Path $portableStageExe -Label 'staged portable decoy.exe'
    if ($exeSourceHash -cne $exeStagedHash) { throw 'the portable decoy.exe copy does not match the build output.' }
    $licenseSourceHash = Get-FileSha256Hex -Path (Join-Path $root 'LICENSE') -Label 'LICENSE'
    $licenseStagedHash = Get-FileSha256Hex -Path $portableStageLicense -Label 'staged LICENSE.txt'
    if ($licenseSourceHash -cne $licenseStagedHash) { throw 'the portable LICENSE.txt copy does not match the repository LICENSE.' }
    $portableTextHash = Get-FileSha256Hex -Path $portableStageText -Label 'staged portable.txt'

    $zipName = "$folder.zip"
    $zipStaged = Join-Path $staging $zipName
    Enable-ZipSupport
    [System.IO.Compression.ZipFile]::CreateFromDirectory($portableStage, $zipStaged, [System.IO.Compression.CompressionLevel]::Optimal, $true)
    Remove-Item -LiteralPath $portableStage -Recurse -Force -ErrorAction Stop
    Assert-FileSize -Path $zipStaged -Label 'portable zip' -MinimumBytes $MinPortableZipBytes
    Assert-Magic -Path $zipStaged -Magic @(0x50, 0x4B, 0x03, 0x04) -Label 'portable zip'
    Assert-PortableZip -Path $zipStaged -Folder $folder -ExeSha256 $exeStagedHash -LicenseSha256 $licenseStagedHash -PortableTextSha256 $portableTextHash
    $zipStagedHash = Get-FileSha256Hex -Path $zipStaged -Label 'staged portable zip'

    # sign the zip (writes <zip>.sig); the installer was signed by `tauri build`
    Invoke-Native -Label 'signing the portable zip' -FilePath 'npx' -ArgumentList @('--no-install', 'tauri', 'signer', 'sign', '--app-version', $version, $zipStaged)
    if (-not (Test-Path -LiteralPath "$zipStaged.sig" -PathType Leaf)) {
        throw "signing the portable zip produced no signature: $zipStaged.sig"
    }
    $sigPortable = ([string](Get-Content -LiteralPath "$zipStaged.sig" -Raw -Encoding UTF8 -ErrorAction Stop)).Trim()
    Assert-UpdateSignature -Signature $sigPortable -FilePath $zipStaged -FileName $zipName -Version $version -Label 'portable zip' -PublicKey $pubkey
    Remove-Item -LiteralPath "$zipStaged.sig" -Force -ErrorAction Stop

    # ---- release body: manual notes win, otherwise a generated body from the CHANGELOG
    $bodyStaged = Join-Path $staging 'RELEASE_BODY.md'
    if ($null -ne $manualNotesHash) {
        Copy-Item -LiteralPath $manualNotes -Destination $bodyStaged -ErrorAction Stop
        $bodyHash = (Get-FileHash -LiteralPath $bodyStaged -Algorithm SHA256 -ErrorAction Stop).Hash
        if ($bodyHash -cne $manualNotesHash) { throw 'the manual release notes changed while being copied.' }
    } else {
        $body = "$generatedBodyMarker`n# Decoy $version`n`n$notes`n"
        [System.IO.File]::WriteAllText($bodyStaged, $body, (New-Object System.Text.UTF8Encoding($false)))
    }
    if ([string]::IsNullOrWhiteSpace((Get-Content -LiteralPath $bodyStaged -Raw -Encoding UTF8 -ErrorAction Stop))) {
        throw "the release body is empty: $bodyStaged"
    }

    # ---- update manifest (the notes are the CHANGELOG section of this version)
    $base = "https://github.com/leon03131/Decoy/releases/download/v$version"
    # Keep pub_date as a string: ConvertTo-Json serializes strings as JSON strings, and Assert-UpdateManifest
    # validates the raw ...Z text rather than the DateTime that PowerShell 7.2+ ConvertFrom-Json would produce.
    $pubDate = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [System.Globalization.CultureInfo]::InvariantCulture)
    $installerEntry = [ordered]@{ signature = $sigSetup; url = "$base/$setupName" }
    $manifest = [ordered]@{
        version   = $version
        notes     = $notes
        pub_date  = $pubDate
        platforms = [ordered]@{
            'windows-x86_64'          = $installerEntry
            'windows-x86_64-nsis'     = $installerEntry
            'windows-x86_64-portable' = [ordered]@{ signature = $sigPortable; url = "$base/$zipName" }
        }
    }
    $manifestPath = Join-Path $staging 'latest.json'
    [System.IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
    Assert-UpdateManifest -Path $manifestPath -Version $version -SetupName $setupName -ZipName $zipName -Notes $notes -PublicKey $pubkey -SetupPath $setupStaged -ZipPath $zipStaged

    # ---- checksums of exactly the two downloads (never a wildcard over release/)
    $sumsLines = @()
    foreach ($download in @(
        [pscustomobject]@{ Path = $setupStaged; Name = $setupName; Minimum = $MinInstallerBytes },
        [pscustomobject]@{ Path = $zipStaged; Name = $zipName; Minimum = $MinPortableZipBytes }
    )) {
        Assert-FileSize -Path $download.Path -Label $download.Name -MinimumBytes $download.Minimum
        $hash = (Get-FileHash -LiteralPath $download.Path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
        if ($hash -cnotmatch '^[0-9a-f]{64}$') { throw "unexpected SHA-256 value for $($download.Name): $hash" }
        $sumsLines += ('{0}  {1}' -f $hash, $download.Name)
    }
    $sumsPath = Join-Path $staging 'SHA256SUMS.txt'
    [System.IO.File]::WriteAllText($sumsPath, (($sumsLines -join "`n") + "`n"), [System.Text.Encoding]::ASCII)
    $sumsCheck = @(Get-Content -LiteralPath $sumsPath -Encoding ASCII -ErrorAction Stop | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($sumsCheck.Count -ne 2) { throw "SHA256SUMS.txt must contain exactly the two new downloads, found $($sumsCheck.Count) lines." }

    # ---- staging must contain exactly the expected top-level files
    $expectedStaged = @($setupName, $zipName, 'latest.json', 'SHA256SUMS.txt', 'RELEASE_BODY.md')
    $stagedFiles = @(Get-ChildItem -LiteralPath $staging -File -Force -ErrorAction Stop)
    $actualStaged = @($stagedFiles | ForEach-Object { $_.Name })
    $missingStaged = @($expectedStaged | Where-Object { $actualStaged -cnotcontains $_ })
    $extraStaged = @($actualStaged | Where-Object { $expectedStaged -cnotcontains $_ })
    if ($missingStaged.Count -gt 0) { throw "staging is missing: $($missingStaged -join ', ')" }
    if ($extraStaged.Count -gt 0) { throw "staging contains unexpected files: $($extraStaged -join ', ')" }
    $stagedDirs = @(Get-ChildItem -LiteralPath $staging -Directory -Force -ErrorAction Stop)
    if ($stagedDirs.Count -gt 0) { throw "staging contains unexpected directories: $($stagedDirs.Name -join ', ')" }

    if ($null -ne $manualNotesHash) {
        $nowHash = (Get-FileHash -LiteralPath $manualNotes -Algorithm SHA256 -ErrorAction Stop).Hash
        if ($nowHash -cne $manualNotesHash) { throw "the manual release notes changed during packaging: $manualNotes" }
    }

    # ---- transactional swap: pre-check targets, back up old generated files, then move the new outputs
    $generatedPattern = '^Decoy_.+_x64-(setup\.exe|portable\.zip)(\.sig)?$'
    foreach ($file in $stagedFiles) {
        $destination = Join-Path $out $file.Name
        if (Test-Path -LiteralPath $destination) {
            $existing = Get-Item -LiteralPath $destination -Force -ErrorAction Stop
            if ($existing.PSIsContainer) { throw "cannot replace a directory with a release file: $destination" }
        }
    }

    $backupTargets = [System.Collections.Generic.Dictionary[string,string]]::new([System.StringComparer]::Ordinal)
    foreach ($name in $expectedStaged) {
        if ($name -ceq 'RELEASE_BODY.md') { continue }
        $path = Join-Path $out $name
        if (Test-Path -LiteralPath $path -PathType Leaf) { $backupTargets[$name] = $path }
    }
    foreach ($file in @(Get-ChildItem -LiteralPath $out -File -Force -ErrorAction Stop | Where-Object { $_.Name -cmatch $generatedPattern })) {
        if (-not $backupTargets.ContainsKey($file.Name)) { $backupTargets[$file.Name] = $file.FullName }
    }

    [System.IO.Directory]::CreateDirectory($backupDir) | Out-Null
    $swapStarted = $true

    # RELEASE_BODY.md is generated, but never discard a hand-written one silently: only files carrying our
    # generated marker are backed up and replaced; anything else is moved to a manual .bak and left untouched.
    if (Test-Path -LiteralPath $bodyDestination -PathType Leaf) {
        $existingBodyHash = (Get-FileHash -LiteralPath $bodyDestination -Algorithm SHA256 -ErrorAction Stop).Hash
        $newBodyHash = (Get-FileHash -LiteralPath $bodyStaged -Algorithm SHA256 -ErrorAction Stop).Hash
        $existingBodyText = [string](Get-Content -LiteralPath $bodyDestination -Raw -Encoding UTF8 -ErrorAction Stop)
        if ($existingBodyHash -cne $newBodyHash -and -not $existingBodyText.StartsWith($generatedBodyMarker, [System.StringComparison]::Ordinal)) {
            $backupName = 'RELEASE_BODY.md.bak-' +
                [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss', [System.Globalization.CultureInfo]::InvariantCulture) + '-' +
                [guid]::NewGuid().ToString('N').Substring(0, 8)
            $backupPath = Join-Path $out $backupName
            Move-Item -LiteralPath $bodyDestination -Destination $backupPath -ErrorAction Stop
            $manualBodyBackup = $backupPath
            Write-Warning "Existing release/RELEASE_BODY.md was not generated by this script; backed it up to $backupName."
        } else {
            $backupTargets['RELEASE_BODY.md'] = $bodyDestination
        }
    }

    foreach ($name in @($backupTargets.Keys | Sort-Object)) {
        $source = $backupTargets[$name]
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "expected generated file disappeared before backup: $source" }
        $backupPath = Join-Path $backupDir $name
        Move-Item -LiteralPath $source -Destination $backupPath -ErrorAction Stop
        $backups.Add([pscustomobject]@{ Name = $name; BackupPath = $backupPath; Destination = $source })
    }

    foreach ($file in $stagedFiles) {
        $destination = Join-Path $out $file.Name
        Move-Item -LiteralPath $file.FullName -Destination $destination -Force -ErrorAction Stop
        $moved.Add($destination)
        Assert-File -Path $destination -Label "release file $($file.Name)"
    }

    $remainingStale = @(Get-ChildItem -LiteralPath $out -File -Force -ErrorAction Stop | Where-Object {
        $_.Name -cmatch $generatedPattern -and $expectedStaged -cnotcontains $_.Name
    })
    if ($remainingStale.Count -gt 0) { throw "stale release files remain: $($remainingStale.Name -join ', ')" }

    # ---- final checks on the files that will actually be uploaded
    $setupFinal = Join-Path $out $setupName
    $zipFinal = Join-Path $out $zipName
    $manifestFinal = Join-Path $out 'latest.json'
    $sumsFinal = Join-Path $out 'SHA256SUMS.txt'
    $setupFinalHash = Get-FileSha256Hex -Path $setupFinal -Label 'final installer'
    $zipFinalHash = Get-FileSha256Hex -Path $zipFinal -Label 'final portable zip'
    if ($setupFinalHash -cne $setupStagedHash) { throw 'the final installer bytes differ from the verified staged copy.' }
    if ($zipFinalHash -cne $zipStagedHash) { throw 'the final portable zip bytes differ from the verified staged copy.' }
    Assert-FileSize -Path $setupFinal -Label 'installer' -MinimumBytes $MinInstallerBytes
    Assert-FileSize -Path $zipFinal -Label 'portable zip' -MinimumBytes $MinPortableZipBytes
    Assert-FileSize -Path $manifestFinal -Label 'latest.json' -MinimumBytes 128
    Assert-FileSize -Path $sumsFinal -Label 'SHA256SUMS.txt' -MinimumBytes 128
    Assert-Magic -Path $setupFinal -Magic @(0x4D, 0x5A) -Label 'installer'
    Assert-Magic -Path $zipFinal -Magic @(0x50, 0x4B, 0x03, 0x04) -Label 'portable zip'
    Assert-PeVersion -Path $setupFinal -Version $version -Label 'installer'
    Assert-PortableZip -Path $zipFinal -Folder $folder -ExeSha256 $exeStagedHash -LicenseSha256 $licenseStagedHash -PortableTextSha256 $portableTextHash
    # Verifies both manifest signatures against these exact final files, with exact file:/version: fields.
    Assert-UpdateManifest -Path $manifestFinal -Version $version -SetupName $setupName -ZipName $zipName -Notes $notes -PublicKey $pubkey -SetupPath $setupFinal -ZipPath $zipFinal

    $sums = @(Get-Content -LiteralPath $sumsFinal -Encoding ASCII -ErrorAction Stop | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($sums.Count -ne 2) { throw "SHA256SUMS.txt must contain exactly two lines, found $($sums.Count)." }
    $hashes = [System.Collections.Generic.Dictionary[string,string]]::new([System.StringComparer]::Ordinal)
    foreach ($line in $sums) {
        $match = [regex]::Match($line.Trim(), '^([0-9a-f]{64})  (.+)$')
        if (-not $match.Success) { throw "unexpected SHA256SUMS.txt line: $line" }
        if ($hashes.ContainsKey($match.Groups[2].Value)) { throw "SHA256SUMS.txt repeats $($match.Groups[2].Value)." }
        $hashes[$match.Groups[2].Value] = $match.Groups[1].Value
    }
    if ($hashes.Count -ne 2 -or -not $hashes.ContainsKey($setupName) -or -not $hashes.ContainsKey($zipName)) {
        throw "SHA256SUMS.txt does not list exactly $setupName and $zipName."
    }
    foreach ($name in @($setupName, $zipName)) {
        $actualHash = (Get-FileSha256Hex -Path (Join-Path $out $name) -Label "final $name").ToLowerInvariant()
        if ($hashes[$name] -cne $actualHash) { throw "SHA256SUMS.txt has an outdated hash for $name." }
    }

    $notesAfter = @(Get-ChildItem -LiteralPath $out -File -Force -ErrorAction Stop |
        Where-Object { $_.Name -clike 'RELEASE_NOTES_*.md' } |
        ForEach-Object { $_.Name } | Sort-Object)
    if (($notesBefore -join "`n") -cne ($notesAfter -join "`n")) {
        throw 'manual RELEASE_NOTES_*.md files changed or disappeared during the release.'
    }
    if ($null -ne $manualNotesHash) {
        $finalNotesHash = (Get-FileHash -LiteralPath $manualNotes -Algorithm SHA256 -ErrorAction Stop).Hash
        if ($finalNotesHash -cne $manualNotesHash) { throw "the manual release notes were modified: $manualNotes" }
    }
} catch {
    $failure = $_
    if ($swapStarted) {
        $rollbackErrors = @()
        try {
            $rollbackErrors = @(Invoke-SwapRollback -Moved $moved -Backups $backups -ManualBodyBackup $manualBodyBackup -BodyDestination $bodyDestination)
        } catch {
            $rollbackErrors = @("rollback crashed: $($_.Exception.Message)")
        }
        if ($rollbackErrors.Count -gt 0) {
            $kept = @($backupDir)
            if ($manualBodyBackup) { $kept += $manualBodyBackup }
            throw ("Release failed: " + $failure.Exception.Message + "`nRollback failed:`n  - " +
                ($rollbackErrors -join "`n  - ") + "`nBackups kept at: " + ($kept -join ', '))
        }
        if (Test-Path -LiteralPath $staging) {
            try {
                Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction Stop
            } catch {
                throw "Release failed: $($failure.Exception.Message)`nRollback restored the previous files, but the staging directory could not be removed: $($_.Exception.Message)`nStaging and any remaining backups: $backupDir"
            }
        }
        throw $failure
    }

    if (Test-Path -LiteralPath $staging) {
        try {
            Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction Stop
        } catch {
            throw "Release failed: $($failure.Exception.Message)`nAdditionally, the staging directory could not be removed: $($_.Exception.Message)"
        }
    }
    throw $failure
}

if (Test-Path -LiteralPath $staging) {
    # The backup copy of the previous generated files is inside .staging; a successful release discards it.
    try {
        Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction Stop
    } catch {
        throw "The release files are in place, but the staging/backup directory could not be removed: $($_.Exception.Message)`nStaging: $staging"
    }
}

Write-Host ''
Write-Host "Release files in $out" -ForegroundColor Cyan
Get-ChildItem -LiteralPath $out -File -Force -ErrorAction Stop | Sort-Object Name | ForEach-Object {
    '{0,-40} {1,8:N2} MB' -f $_.Name, ($_.Length / 1MB)
}
Write-Host ''
Write-Host "Updater manifest: v$version" -ForegroundColor Green
