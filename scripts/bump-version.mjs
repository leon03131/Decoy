// Sets the app version in every place that has one:  node scripts/bump-version.mjs 0.2.0
// Files: package.json, package-lock.json (root and packages[""]), src-tauri/tauri.conf.json, src-tauri/Cargo.toml,
// and the decoy package in src-tauri/Cargo.lock.
// Every file must already have the requested version or share the same previous version (so partial bumps recover).
// All new texts are computed and staged before the first target is replaced. If staging, replacing or the final
// verification fails, the already-replaced files are restored, so a failed bump does not leave mixed versions.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { has, isObject, removeQuiet, renameWithRetry, stripBom, tempPath, writeFileAtomic } from "./lib.mjs";

const target = process.argv[2];
const usage = "usage: node scripts/bump-version.mjs <major.minor.patch>   e.g. 0.2.0";
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
if (typeof target !== "string" || target !== target.trim() || !SEMVER.test(target)) {
  console.error(usage);
  process.exit(1);
}
if (process.argv.length > 3) {
  console.error(usage);
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const die = (message) => {
  console.error(`✗ ${message}`);
  process.exit(1);
};
const skipWhitespace = (text, index) => {
  while (index < text.length && /\s/.test(text[index])) index++;
  return index;
};

function rollbackCommitted(committed) {
  const failures = [];
  for (const entry of [...committed].reverse()) {
    try {
      writeFileAtomic(entry.path, entry.original);
    } catch (error) {
      failures.push(`${entry.file}: ${error.message}`);
    }
  }
  return failures;
}

function endOfString(text, index) {
  index++;
  while (index < text.length) {
    if (text[index] === "\\") index += 2;
    else if (text[index] === '"') return index + 1;
    else index++;
  }
  throw new Error("unterminated string");
}

function skipValue(text, index) {
  const char = text[index];
  if (char === '"') return endOfString(text, index);
  if (char === "{" || char === "[") {
    let depth = 0;
    while (index < text.length) {
      const current = text[index];
      if (current === '"') {
        index = endOfString(text, index);
        continue;
      }
      if (current === "{" || current === "[") depth++;
      else if (current === "}" || current === "]") {
        depth--;
        index++;
        if (depth === 0) return index;
        continue;
      }
      index++;
    }
    throw new Error("unterminated object or array");
  }
  while (index < text.length && text[index] !== "," && text[index] !== "}" && text[index] !== "]") index++;
  return index;
}

function findMemberValueStart(text, objectStart, key) {
  if (text[objectStart] !== "{") throw new Error("expected an object");
  let index = objectStart + 1;
  while (index < text.length) {
    index = skipWhitespace(text, index);
    if (text[index] === "}") return -1;
    if (text[index] !== '"') throw new Error("expected a key");
    const keyStart = index;
    index = endOfString(text, index);
    const property = JSON.parse(text.slice(keyStart, index));
    index = skipWhitespace(text, index);
    if (text[index] !== ":") throw new Error("expected :");
    index = skipWhitespace(text, index + 1);
    if (property === key) return index;
    index = skipValue(text, index);
    index = skipWhitespace(text, index);
    if (text[index] === ",") {
      index++;
      continue;
    }
    if (text[index] === "}") return -1;
    throw new Error("expected , or }");
  }
  throw new Error("unterminated object");
}

function firstObjectStart(text) {
  let index = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  index = skipWhitespace(text, index);
  if (text[index] !== "{") throw new Error("root must be a JSON object");
  return index;
}

function versionSpan(text, objectStart) {
  const valueStart = findMemberValueStart(text, objectStart, "version");
  if (valueStart === -1) return null;
  if (text[valueStart] !== '"') return { error: '"version" is not a string' };
  const valueEnd = endOfString(text, valueStart);
  let value;
  try {
    value = JSON.parse(text.slice(valueStart, valueEnd));
  } catch {
    return { error: '"version" is not a valid JSON string' };
  }
  return { start: valueStart + 1, end: valueEnd - 1, value };
}

function cargoVersionSpan(text) {
  const header = /^(?:\uFEFF)?[ \t]*\[package\][ \t]*\r?$/m.exec(text);
  if (!header) return null;
  const sectionStart = header.index + header[0].length;
  const nextHeader = /^[ \t]*\[/gm;
  nextHeader.lastIndex = sectionStart;
  const next = nextHeader.exec(text);
  const sectionEnd = next ? next.index : text.length;
  const block = text.slice(sectionStart, sectionEnd);
  const matches = [...block.matchAll(/^([ \t]*version[ \t]*=[ \t]*")([^"]*)(")/gm)];
  if (!matches.length) return null;
  if (matches.length > 1) return { error: "more than one version in [package]" };
  const match = matches[0];
  const start = sectionStart + match.index + match[1].length;
  return { start, end: start + match[2].length, value: match[2] };
}

// Finds version = "..." in the [[package]] block whose name is "decoy". Cargo.lock is TOML, but its package blocks
// are flat key/value groups, so a line scan is enough and keeps the rest of the file byte-for-byte unchanged.
function cargoLockVersionSpan(text) {
  const lines = text.split("\n");
  let inPackage = false;
  let name = null;
  let span = null;
  let offset = 0;
  const finish = () => (inPackage && name === "decoy" && span ? span : null);

  for (let i = 0; i < lines.length; i++) {
    const lineOffset = offset;
    const original = lines[i];
    offset += original.length + 1;
    let line = original.endsWith("\r") ? original.slice(0, -1) : original;
    if (i === 0) line = line.replace(/^\uFEFF/, "");

    if (/^[ \t]*\[\[package\]\][ \t]*$/.test(line)) {
      const found = finish();
      if (found) return found;
      inPackage = true;
      name = null;
      span = null;
      continue;
    }
    if (/^[ \t]*\[/.test(line)) {
      const found = finish();
      if (found) return found;
      inPackage = false;
      name = null;
      span = null;
      continue;
    }
    if (!inPackage) continue;

    const nameMatch = line.match(/^[ \t]*name[ \t]*=[ \t]*"([^"]*)"[ \t]*$/);
    if (nameMatch) name = nameMatch[1];
    const versionMatch = line.match(/^([ \t]*version[ \t]*=[ \t]*")([^"]*)(")/);
    if (versionMatch) {
      const start = lineOffset + versionMatch[1].length;
      span = { start, end: start + versionMatch[2].length, value: versionMatch[2] };
    }
  }
  return finish();
}

function versionsIn(file, text) {
  if (file === "src-tauri/Cargo.toml") {
    const span = cargoVersionSpan(text);
    if (!span) throw new Error('"version" was not found in [package]');
    if (span.error) throw new Error(span.error);
    return [{ label: "[package]", span }];
  }
  if (file === "src-tauri/Cargo.lock") {
    const span = cargoLockVersionSpan(text);
    if (!span) throw new Error('the [[package]] block for "decoy" or its version was not found');
    return [{ label: 'package "decoy"', span }];
  }

  let data;
  try {
    data = JSON.parse(stripBom(text));
  } catch (error) {
    throw new Error(`invalid JSON (${error.message})`);
  }
  if (!isObject(data)) throw new Error("root must be a JSON object");
  const rootStart = firstObjectStart(text);
  const rootSpan = versionSpan(text, rootStart);
  if (!rootSpan) throw new Error('"version" was not found');
  if (rootSpan.error) throw new Error(rootSpan.error);
  if (data.version !== rootSpan.value) throw new Error("could not locate the root version");

  if (file === "package-lock.json") {
    if (!isObject(data.packages) || !has(data.packages, "") || !isObject(data.packages[""])) {
      throw new Error('packages[""] is missing');
    }
    const packagesStart = findMemberValueStart(text, rootStart, "packages");
    if (packagesStart === -1 || text[packagesStart] !== "{") throw new Error('could not locate "packages"');
    const emptyStart = findMemberValueStart(text, packagesStart, "");
    if (emptyStart === -1 || text[emptyStart] !== "{") throw new Error('could not locate packages[""]');
    const emptySpan = versionSpan(text, emptyStart);
    if (!emptySpan) throw new Error('"version" was not found in packages[""]');
    if (emptySpan.error) throw new Error(emptySpan.error);
    if (data.packages[""].version !== emptySpan.value) throw new Error('could not locate the version in packages[""]');
    return [
      { label: "root", span: rootSpan },
      { label: 'packages[""]', span: emptySpan },
    ];
  }
  return [{ label: "root", span: rootSpan }];
}

function replaceSpans(text, spans) {
  let result = text;
  for (const span of [...spans].sort((a, b) => b.start - a.start)) {
    if (result.slice(span.start, span.end) !== span.value) {
      throw new Error("the version moved while the file was being edited");
    }
    result = result.slice(0, span.start) + target + result.slice(span.end);
  }
  return result;
}

const files = [
  "package.json",
  "package-lock.json",
  "src-tauri/tauri.conf.json",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
];
const texts = new Map();
for (const file of files) {
  try {
    texts.set(file, readFileSync(join(root, file), "utf8"));
  } catch (error) {
    die(`could not read ${file}: ${error.message}`);
  }
}

const extracted = [];
for (const file of files) {
  let versions;
  try {
    versions = versionsIn(file, texts.get(file));
  } catch (error) {
    die(`${file}: ${error.message}`);
  }
  for (const { label, span } of versions) {
    if (!span.value || span.value !== span.value.trim() || !SEMVER.test(span.value)) {
      die(`${file} (${label}): "version" is not a valid semantic version: ${span.value}`);
    }
    extracted.push({ file, label, span });
  }
}

// Infer the previous version from the first tracked entry that is not already at `target` so a partial bump can
// still recover even when package.json was already updated to `target`. All non-target entries must agree.
let expected = null;
const plans = [];
for (const { file, label, span } of extracted) {
  if (span.value === target) {
    plans.push({ file, label, span, action: "already" });
    continue;
  }
  if (expected === null) expected = span.value;
  if (span.value === expected) plans.push({ file, label, span, action: "replace" });
  else die(`${file} (${label}): found version ${span.value}, expected ${expected} or already ${target}`);
}

const byFile = new Map();
for (const plan of plans) {
  if (!byFile.has(plan.file)) byFile.set(plan.file, []);
  byFile.get(plan.file).push(plan);
}

// Compute every replacement before writing the first file.
const outputs = new Map();
for (const file of files) {
  const replace = (byFile.get(file) ?? []).filter((plan) => plan.action === "replace");
  if (!replace.length) continue;
  try {
    outputs.set(file, {
      after: replaceSpans(texts.get(file), replace.map((plan) => plan.span)),
      old: [...new Set(replace.map((plan) => plan.span.value))].join(", "),
    });
  } catch (error) {
    die(`${file}: ${error.message}`);
  }
}

// Stage every new text first. Until all temp files exist, no target file is touched.
const staged = [];
for (const file of files) {
  const output = outputs.get(file);
  if (!output) continue;
  const path = join(root, file);
  const temp = tempPath(path);
  try {
    writeFileSync(temp, output.after);
  } catch (error) {
    removeQuiet(temp);
    for (const entry of staged) removeQuiet(entry.temp);
    die(`could not stage ${file}: ${error.message}; no files were changed`);
  }
  staged.push({ file, path, original: texts.get(file), temp, old: output.old });
}

// Replace the targets. If one rename fails, restore every target that was already replaced.
const committed = [];
try {
  for (const entry of staged) {
    renameWithRetry(entry.temp, entry.path);
    committed.push(entry);
  }
} catch (error) {
  const failedFile = staged[committed.length]?.file ?? "a version file";
  for (const entry of staged) {
    if (!committed.includes(entry)) removeQuiet(entry.temp);
  }
  const failures = rollbackCommitted(committed);
  if (failures.length > 0) {
    console.error(`✗ could not write ${failedFile}: ${error.message}`);
    console.error('✗ rollback failed; these files may still have the new version:');
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  die(`could not write ${failedFile}: ${error.message}; rolled back all changes`);
}

// Re-read every file: the bump is only successful if all versions now match the requested one. A verification
// failure rolls the whole bump back, so it cannot leave a partial release.
let failed = false;
for (const file of files) {
  let versions;
  try {
    versions = versionsIn(file, readFileSync(join(root, file), "utf8"));
  } catch (error) {
    console.error(`✗ ${file}: ${error.message}`);
    failed = true;
    continue;
  }
  for (const { label, span } of versions) {
    if (span.value !== target) {
      console.error(`✗ ${file} (${label}): version is ${span.value}, expected ${target}`);
      failed = true;
    }
  }
}
if (failed) {
  const failures = rollbackCommitted(committed);
  if (failures.length > 0) {
    console.error('✗ the versions are not consistent and rollback failed; these files may still have the new version:');
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  die('the versions did not verify; rolled back all changes');
}

for (const entry of committed) console.log(`✓ ${entry.file}: ${entry.old} -> ${target}`);
for (const file of files) {
  if (!outputs.has(file)) console.log(`= ${file}: already ${target}`);
}

console.log(`\nAll tracked versions are ${target}.`);
console.log(`Next: update CHANGELOG.md, commit, then  git tag v${target} && git push origin v${target}`);
