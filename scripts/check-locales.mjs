// Validates every src/locales/*.json against ru.json.
//   errors   (exit 1): invalid JSON, duplicate keys in any object, an invalid _meta (including a wrong _meta.rtl for a
//                      known right-to-left language), non-string or empty values, malformed {placeholders}, unknown keys,
//                      changed placeholders
//   warnings (exit 0): missing keys and leading UTF-8 BOMs. The app falls back to English for missing keys, so a
//                      partly translated language works; use `node scripts/locale-tools.mjs delta` to get just the
//                      missing strings for translation. Locale files are meant to be UTF-8 without BOM.
// Plural variants (`fav.count.one`, `fav.count.few`, ...) are optional extra keys: they are checked against their base
// key when present, but a language is never reported incomplete just because it lacks them.
// Pass --strict to treat missing base keys as errors too. Unknown arguments are rejected.
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTROL,
  duplicateJsonKeys,
  has,
  isObject,
  placeholderInfo,
  samePlaceholders,
  showPlaceholders,
  stripBom,
} from "./lib.mjs";

const args = process.argv.slice(2);
const unknownArgs = args.filter((arg) => arg !== "--strict");
if (unknownArgs.length) {
  console.error(`unknown argument(s): ${unknownArgs.join(", ")}`);
  console.error("usage: node scripts/check-locales.mjs [--strict]");
  process.exit(1);
}
const strict = args.includes("--strict");
const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "locales");
const files = readdirSync(dir)
  .filter((file) => file.endsWith(".json"))
  .sort();
const PLURAL_SUFFIXES = new Set(["zero", "one", "two", "few", "many", "other"]);
// Languages whose locale files must set `_meta.rtl: true`; every other file must not.
const RTL_BASES = new Set(["ar", "ckb", "dv", "fa", "he", "ps", "sd", "ug", "ur", "yi"]);

// Validates one translation. `expected` is the base string whose placeholders must be preserved; when omitted only
// placeholder syntax is checked (used for ru.json's own base keys).
function checkValue(errors, key, value, expected) {
  if (typeof value !== "string") {
    errors.push(`not a string: ${key}`);
    return;
  }
  if (!value.trim()) {
    errors.push(`empty string: ${key}`);
    return;
  }
  const info = placeholderInfo(value);
  if (info.error) {
    errors.push(`invalid placeholder syntax in ${key}: ${info.error}`);
    return;
  }
  if (expected !== undefined && !samePlaceholders(value, expected)) {
    errors.push(`placeholders differ in ${key}: expected ${showPlaceholders(expected)}, got ${showPlaceholders(value)}`);
  }
}

function metaProblems(data) {
  const errors = [];
  if (!has(data, "_meta")) {
    errors.push("_meta is missing");
    return errors;
  }
  if (!isObject(data._meta)) {
    errors.push("_meta must be an object");
    return errors;
  }
  if (!has(data._meta, "name") || typeof data._meta.name !== "string" || !data._meta.name.trim()) {
    errors.push("_meta.name must be a non-empty string");
  } else if (CONTROL.test(data._meta.name)) {
    errors.push("_meta.name must be a single line without control characters");
  }
  if (has(data._meta, "rtl") && typeof data._meta.rtl !== "boolean") {
    errors.push("_meta.rtl must be true or false");
  }
  return errors;
}

const label = (data) => {
  if (!isObject(data) || !isObject(data._meta) || typeof data._meta.name !== "string" || !data._meta.name.trim()) {
    return "?";
  }
  return data._meta.name.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, "?");
};

if (!files.includes("ru.json")) {
  console.error("✗ src/locales/ru.json is missing");
  process.exit(1);
}

let base;
try {
  base = JSON.parse(stripBom(readFileSync(join(dir, "ru.json"), "utf8")));
} catch (error) {
  console.error(`✗ ru.json: invalid JSON (${error.message})`);
  process.exit(1);
}
if (!isObject(base)) {
  console.error("✗ ru.json: root must be a JSON object");
  process.exit(1);
}
// `fav.count.one` / `fav.count.few` / ... are optional variants of the base key `fav.count`. A suffix is only a
// variant when its base is a real own ru.json key with a non-empty string value (never `_meta` or `_meta.*`).
function pluralBase(key) {
  const dot = key.lastIndexOf(".");
  if (dot <= 0) return null;
  const suffix = key.slice(dot + 1);
  if (!PLURAL_SUFFIXES.has(suffix)) return null;
  const root = key.slice(0, dot);
  if (root === "_meta" || root.startsWith("_meta.")) return null;
  const rootSuffix = root.slice(root.lastIndexOf(".") + 1);
  if (PLURAL_SUFFIXES.has(rootSuffix)) return null; // no nested variants (key.one.one)
  if (!has(base, root)) return null;
  const value = base[root];
  return typeof value === "string" && value.trim() ? root : null;
}

const baseKeys = Object.keys(base).filter(
  (key) => key !== "_meta" && !key.startsWith("_meta.") && !pluralBase(key),
);
const baseKeySet = new Set(baseKeys);

function rtlProblem(file, data) {
  if (!isObject(data) || !isObject(data._meta)) return null;
  const lang = file.slice(0, -5).toLowerCase().split("-")[0];
  const shouldRtl = RTL_BASES.has(lang);
  const isRtl = data._meta.rtl === true;
  if (shouldRtl && !isRtl) return `_meta.rtl must be true for ${lang}`;
  if (!shouldRtl && isRtl) return `_meta.rtl must not be true for ${lang}`;
  return null;
}

let bad = 0;
let incomplete = 0;
const missingCounts = [];
const warnings = [];

for (const file of files) {
  let text;
  let data;
  let hasBom = false;
  try {
    const raw = readFileSync(join(dir, file), "utf8");
    hasBom = raw.charCodeAt(0) === 0xfeff;
    text = stripBom(raw);
    data = JSON.parse(text);
  } catch (error) {
    bad++;
    console.log(`✗ ${file}: invalid JSON (${error.message})`);
    continue;
  }
  if (hasBom) warnings.push(`${file}: leading UTF-8 BOM (accepted, but locale files should be UTF-8 without BOM)`);

  const errors = [];
  const duplicates = duplicateJsonKeys(text);
  if (duplicates.length) errors.push(`duplicate key(s): ${duplicates.join(", ")}`);
  if (!isObject(data)) {
    errors.push("root must be a JSON object");
  } else {
    errors.push(...metaProblems(data));
    const rtl = rtlProblem(file, data);
    if (rtl) errors.push(rtl);
  }

  let missing = 0;
  if (file === "ru.json") {
    for (const key of baseKeys) {
      if (!has(data, key) || typeof data[key] !== "string" || !data[key].trim()) {
        errors.push(`not a non-empty string: ${key}`);
        continue;
      }
      const info = placeholderInfo(data[key]);
      if (info.error) errors.push(`invalid placeholder syntax in ${key}: ${info.error}`);
    }
    for (const key of Object.keys(data)) {
      if (key === "_meta" || baseKeySet.has(key)) continue;
      const variantBase = pluralBase(key);
      if (!variantBase) errors.push(`unknown key: ${key}`);
      else checkValue(errors, key, data[key], base[variantBase]);
    }
  } else if (isObject(data)) {
    for (const key of baseKeys) {
      if (!has(data, key)) {
        missing++;
        if (strict) errors.push(`missing key: ${key}`);
        continue;
      }
      checkValue(errors, key, data[key], base[key]);
    }
    for (const key of Object.keys(data)) {
      if (key === "_meta" || baseKeySet.has(key)) continue;
      const variantBase = pluralBase(key);
      if (!variantBase) errors.push(`unknown key: ${key}`);
      else checkValue(errors, key, data[key], base[variantBase]);
    }
  }

  if (missing > 0) {
    incomplete++;
    missingCounts.push(missing);
  }
  if (errors.length) {
    bad++;
    console.log(`✗ ${file} (${label(data)}): ${errors.length} problem(s)`);
    errors.slice(0, 15).forEach((problem) => console.log("    " + problem));
    if (errors.length > 15) console.log(`    ... and ${errors.length - 15} more`);
  }
}

console.log(`\n${files.length} language file(s) checked, ${bad} with errors, ${incomplete} incomplete.`);
if (missingCounts.length) {
  const min = Math.min(...missingCounts);
  const max = Math.max(...missingCounts);
  const range = min === max ? `${min}` : `${min}-${max}`;
  console.log(`${incomplete} language(s) are missing ${range} newer string(s) (shown in English until translated).`);
  console.log("  list them:  node scripts/locale-tools.mjs delta");
}
if (warnings.length) {
  console.log(`\n${warnings.length} warning(s):`);
  warnings.slice(0, 40).forEach((warning) => console.log("  " + warning));
  if (warnings.length > 40) console.log(`  ... and ${warnings.length - 40} more`);
}
process.exit(bad ? 1 : 0);
