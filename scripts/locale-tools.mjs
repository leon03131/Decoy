// Helpers for keeping 170+ translations up to date without re-translating whole files.
//
//   node scripts/locale-tools.mjs delta [--langs de,fr] [--max 40]
//        Writes locale-delta/batch-N.json: the strings that some languages are still missing (English text) plus the
//        list of languages each batch covers. Give a batch to Gemini with the prompt in docs/TRANSLATING.md.
//        --langs accepts a comma-separated list of known locale codes; spaces around codes are ignored.
//        --max must be a positive integer (it is the number of languages per batch).
//        Batch-N files that are no longer needed by this delta are removed; answer-*.json files are never touched.
//   node scripts/locale-tools.mjs apply <answer.json> [--allow-existing] [--partial-ok]
//        Merges Gemini's answer ({ "<code>": { "<key>": "translation" } }) into src/locales, checking {placeholders}.
//        Only real locale files are accepted (en/ru, _meta and unknown codes are rejected), and existing translations
//        are kept unless --allow-existing is given. Unknown keys that already exist in a locale file are preserved.
//        Optional plural variants (key.one, key.few, ...) are accepted when their base key exists in ru.json and are
//        checked against that base key's placeholders. Invalid rows (unknown keys, non-string/empty values, malformed
//        or changed placeholders) make apply fail before writing anything. --partial-ok applies the valid rows and
//        reports the rejected ones.
//   node scripts/locale-tools.mjs invalidate <key> [<key> ...]
//        Removes keys from every language except ru/en. Use it after changing the meaning of an existing string, so the
//        stale translations are not shown (English is used until the new translation arrives). Only keys that exist in
//        ru.json can be invalidated; _meta is never accepted. Invalidating a base key also removes its plural variants.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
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
  writeFileAtomic,
} from "./lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "src", "locales");
const deltaDir = join(root, "locale-delta");
const BOM = "\uFEFF";
const [cmd, ...rest] = process.argv.slice(2);

const die = (message) => {
  console.error(message);
  process.exit(1);
};
const setOwn = (object, key, value) =>
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
const readText = (path) => stripBom(readFileSync(path, "utf8"));

const read = (code) => {
  const text = readText(join(dir, `${code}.json`));
  const duplicates = duplicateJsonKeys(text);
  if (duplicates.length) throw new Error(`duplicate key(s): ${duplicates.join(", ")}`);
  return JSON.parse(text);
};
const codes = () =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name.slice(0, -5));
const known = new Set(codes());

const metaProblem = (meta) => {
  if (!isObject(meta)) return "_meta must be an object";
  if (!has(meta, "name") || typeof meta.name !== "string" || !meta.name.trim()) {
    return "_meta.name must be a non-empty string";
  }
  if (CONTROL.test(meta.name)) return "_meta.name must be a single line without control characters";
  if (has(meta, "rtl") && typeof meta.rtl !== "boolean") return "_meta.rtl must be true or false";
  return null;
};

function localePath(code) {
  if (typeof code !== "string" || !code) throw new Error("locale code must be a non-empty string");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(code)) throw new Error(`unsafe locale code "${code}"`);
  if (!known.has(code)) throw new Error(`unknown locale code "${code}"`);
  const base = resolve(dir);
  const path = resolve(dir, `${code}.json`);
  if (!path.startsWith(base + sep)) throw new Error(`locale path escapes src/locales: "${code}"`);
  return path;
}

function loadLocale(code) {
  const path = localePath(code);
  const text = readText(path);
  const duplicates = duplicateJsonKeys(text);
  if (duplicates.length) throw new Error(`duplicate key(s): ${duplicates.join(", ")}`);
  const data = JSON.parse(text);
  if (!isObject(data)) throw new Error("root must be a JSON object");
  const problem = metaProblem(data._meta);
  if (problem) throw new Error(problem);
  return data;
}

function saveLocale(code, data) {
  const path = localePath(code);
  const bom = readFileSync(path, "utf8").charCodeAt(0) === 0xfeff ? BOM : "";
  writeFileAtomic(path, bom + JSON.stringify(data, null, 2) + "\n");
}

function orderedLocale(data, keys) {
  const ordered = Object.create(null);
  ordered._meta = data._meta;
  const written = new Set();
  const take = (key) => {
    if (written.has(key) || !has(data, key)) return;
    setOwn(ordered, key, data[key]);
    written.add(key);
  };
  for (const key of keys) {
    take(key);
    for (const suffix of PLURAL_SUFFIXES) take(`${key}.${suffix}`);
  }
  for (const key of Object.keys(data)) {
    if (key !== "_meta" && !written.has(key)) setOwn(ordered, key, data[key]);
  }
  return ordered;
}

// A value that is a real translation, as opposed to a missing, empty or broken one.
const translated = (data, key) => has(data, key) && typeof data[key] === "string" && data[key].trim() !== "";

// Optional plural variants: `fav.count.one`, `fav.count.few`, ... They are not base keys, are never required from a
// language, and are validated against the placeholders of their base key. A base is valid only when it is a real own
// ru.json key with a non-empty string value; `_meta` and `_meta.*` are never bases.
const PLURAL_SUFFIXES = ["zero", "one", "two", "few", "many", "other"];
const PLURAL_SUFFIX_SET = new Set(PLURAL_SUFFIXES);
const isMetaKey = (key) => key === "_meta" || key.startsWith("_meta.");
function pluralBaseKey(key, base) {
  const dot = key.lastIndexOf(".");
  if (dot <= 0) return null;
  const suffix = key.slice(dot + 1);
  if (!PLURAL_SUFFIX_SET.has(suffix)) return null;
  const root = key.slice(0, dot);
  if (isMetaKey(root)) return null;
  const rootSuffix = root.slice(root.lastIndexOf(".") + 1);
  if (PLURAL_SUFFIX_SET.has(rootSuffix)) return null; // no nested variants (key.one.one)
  if (!has(base, root)) return null;
  const value = base[root];
  return typeof value === "string" && value.trim() ? root : null;
}

function flagValue(name) {
  const index = rest.indexOf(name);
  if (index === -1) return undefined;
  if (rest.indexOf(name, index + 1) !== -1) die(`${name} is given more than once`);
  const value = rest[index + 1];
  if (value === undefined || value.startsWith("--")) die(`${name} needs a value`);
  return value;
}

function loadReference() {
  let ru;
  let en;
  try {
    ru = read("ru");
    en = read("en");
  } catch (error) {
    die(`could not read src/locales/ru.json or en.json: ${error.message}`);
  }
  if (!isObject(ru)) die("ru.json: root must be a JSON object");
  if (!isObject(en)) die("en.json: root must be a JSON object");
  const problem = metaProblem(ru._meta);
  if (problem) die(`ru.json: ${problem}`);
  for (const key of Object.keys(ru)) {
    if (key !== "_meta" && isMetaKey(key)) die(`ru.json: "${key}" is not a valid translation key`);
  }
  const allKeys = Object.keys(ru).filter((key) => !isMetaKey(key));
  const keys = allKeys.filter((key) => !pluralBaseKey(key, ru));
  for (const key of allKeys) {
    if (typeof ru[key] !== "string" || !ru[key].trim()) die(`ru.json: "${key}" must be a non-empty string`);
    const ruInfo = placeholderInfo(ru[key]);
    if (ruInfo.error) die(`ru.json: invalid placeholder syntax in "${key}": ${ruInfo.error}`);
    const variantBase = pluralBaseKey(key, ru);
    if (variantBase && !samePlaceholders(ru[key], ru[variantBase])) {
      die(`ru.json: placeholders differ in "${key}": expected ${showPlaceholders(ru[variantBase])}, got ${showPlaceholders(ru[key])}`);
    }
    if (has(en, key)) {
      if (typeof en[key] !== "string" || !en[key].trim()) die(`en.json: "${key}" must be a non-empty string when present`);
      const enInfo = placeholderInfo(en[key]);
      if (enInfo.error) die(`en.json: invalid placeholder syntax in "${key}": ${enInfo.error}`);
      if (variantBase && !samePlaceholders(en[key], ru[variantBase])) {
        die(`en.json: placeholders differ in "${key}": expected ${showPlaceholders(ru[variantBase])}, got ${showPlaceholders(en[key])}`);
      }
    }
  }
  return { ru, en, keys, allKeys };
}

function batchLanguages(file) {
  try {
    const data = JSON.parse(readText(join(deltaDir, file)));
    if (isObject(data) && isObject(data.languages)) return Object.keys(data.languages);
  } catch {
    // an unreadable batch is only removed by a full (unfiltered) delta
  }
  return null;
}

function cleanupBatches(written, only) {
  const removed = [];
  let failed = false;
  if (!existsSync(deltaDir)) return { removed, failed };
  const selected = only ? new Set(only) : null;
  for (const file of readdirSync(deltaDir)) {
    if (!/^batch-\d+\.json$/.test(file) || written.has(file)) continue;
    if (selected) {
      const languages = batchLanguages(file);
      if (!languages || !languages.every((code) => selected.has(code))) continue;
    }
    try {
      unlinkSync(join(deltaDir, file));
      removed.push(file);
      console.log(`removed stale locale-delta/${file}`);
    } catch (error) {
      failed = true;
      console.error(`could not remove stale locale-delta/${file}: ${error.message}`);
    }
  }
  return { removed, failed };
}

if (cmd === "delta") {
  const allowedFlags = new Set(["--langs", "--max"]);
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith("--")) {
      if (!allowedFlags.has(rest[i])) die(`delta: unknown option ${rest[i]}`);
      i++; // the value is validated by flagValue()
    } else {
      die(`delta: unexpected argument "${rest[i]}"`);
    }
  }
  const rawMax = flagValue("--max");
  let perBatch = 40;
  if (rawMax !== undefined) {
    if (!/^[1-9]\d*$/.test(rawMax)) die("--max must be a positive integer, for example --max 40");
    perBatch = Number(rawMax);
    if (!Number.isSafeInteger(perBatch) || perBatch < 1) die("--max must be a finite positive integer");
  }
  const rawLangs = flagValue("--langs");
  let only = null;
  if (rawLangs !== undefined) {
    const parts = rawLangs.split(",").map((part) => part.trim()).filter(Boolean);
    if (!parts.length) die("--langs needs at least one locale code");
    only = [];
    for (const code of parts) {
      if (code === "en" || code === "ru") die(`--langs: "${code}" is a reference locale and cannot be translated`);
      if (!known.has(code)) die(`--langs: unknown locale code "${code}"`);
      if (!only.includes(code)) only.push(code);
    }
  }

  const { ru, en, keys } = loadReference();
  const selected = only ?? codes().filter((code) => code !== "en" && code !== "ru");
  const missing = Object.create(null);
  const loaded = new Map();
  for (const code of selected) {
    let data;
    try {
      data = loadLocale(code);
    } catch (error) {
      die(`${code}.json: ${error.message}`);
    }
    loaded.set(code, data);
    const absent = keys.filter((key) => !translated(data, key));
    if (absent.length) missing[code] = absent;
  }
  const langs = Object.keys(missing);
  if (!langs.length) {
    console.log(only ? "Every selected language is complete." : "Every language is complete.");
    const cleanup = cleanupBatches(new Set(), only);
    if (cleanup.failed) {
      const changed = cleanup.removed.map((name) => `locale-delta/${name}`);
      console.error(`Changed files: ${changed.join(", ") || "none"}`);
      process.exit(1);
    }
    process.exit(0);
  }

  const english = (key) => (has(en, key) ? en[key] : ru[key]);
  mkdirSync(deltaDir, { recursive: true });
  const written = new Set();
  let batch = 0;
  for (let i = 0; i < langs.length; i += perBatch) {
    const group = langs.slice(i, i + perBatch);
    const union = [...new Set(group.flatMap((code) => missing[code]))].sort((a, b) => keys.indexOf(a) - keys.indexOf(b));
    const file = `batch-${++batch}.json`;
    const output = {
      _readme:
        "Translate every value of `strings` (English) into each language in `languages`. Keep {placeholders} unchanged. Answer with JSON only: { \"<code>\": { \"<key>\": \"translation\" } } for every language and every key listed under `needs`.",
      languages: Object.fromEntries(group.map((code) => [code, loaded.get(code)._meta.name])),
      strings: Object.fromEntries(union.map((key) => [key, english(key)])),
      needs: Object.fromEntries(group.map((code) => [code, missing[code]])),
    };
    try {
      writeFileAtomic(join(deltaDir, file), JSON.stringify(output, null, 2) + "\n");
    } catch (error) {
      const changed = [...written].map((name) => `locale-delta/${name}`);
      die(`could not write locale-delta/${file}: ${error.message}. Changed files: ${changed.join(", ") || "none"}`);
    }
    written.add(file);
    console.log(`locale-delta/${file}: ${group.length} language(s), ${union.length} string(s)`);
  }

  const cleanup = cleanupBatches(written, only);
  if (cleanup.failed) {
    const changed = [...written].map((name) => `locale-delta/${name}`).concat(cleanup.removed.map((name) => `locale-delta/${name}`));
    console.error(`Changed files: ${changed.join(", ") || "none"}`);
    process.exit(1);
  }
  console.log(
    `\nNext: send each batch to Gemini (see docs/TRANSLATING.md), save its answer, then  node scripts/locale-tools.mjs apply <answer.json>`,
  );
} else if (cmd === "apply") {
  let file;
  let allowExisting = false;
  let partialOk = false;
  for (const arg of rest) {
    if (arg === "--allow-existing") allowExisting = true;
    else if (arg === "--partial-ok") partialOk = true;
    else if (arg.startsWith("--")) die(`apply: unknown option ${arg}`);
    else if (file) die("usage: node scripts/locale-tools.mjs apply <answer.json> [--allow-existing] [--partial-ok]");
    else file = arg;
  }
  if (!file) die("usage: node scripts/locale-tools.mjs apply <answer.json> [--allow-existing] [--partial-ok]");
  if (!existsSync(file) || !statSync(file).isFile()) die(`answer file not found: ${file}`);

  let answerText = stripBom(readFileSync(file, "utf8")).trim();
  answerText = answerText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""); // tolerate a markdown fence
  let answer;
  try {
    answer = JSON.parse(answerText);
  } catch (error) {
    die(`answer is not valid JSON: ${error.message}`);
  }
  const duplicateKeys = duplicateJsonKeys(answerText);
  if (duplicateKeys.length) die(`answer has duplicate key(s): ${duplicateKeys.join(", ")}`);
  if (!isObject(answer)) die("answer must be a JSON object: { \"<code>\": { \"<key>\": \"translation\" } }");

  const { ru, keys, allKeys } = loadReference();
  // A key is known when it exists in ru.json or is a plural variant of a base key that exists in ru.json, even when
  // that exact variant is not present in ru.json (for example ar `fav.count.zero` or `notify.body.two`) and never
  // for `_meta`/`_meta.*` or a base whose value is not a non-empty string.
  const knownKey = (key) => allKeys.includes(key) || pluralBaseKey(key, ru) !== null;
  const entries = [];
  for (const [code, strings] of Object.entries(answer)) {
    if (code === "en" || code === "ru") die(`answer must not translate "${code}": it is a reference locale`);
    if (code === "_meta") die("answer must not contain _meta");
    if (code.startsWith("_")) die(`answer key "${code}" is not a locale code`);
    if (!known.has(code)) die(`answer contains unknown locale code "${code}"`);
    try {
      localePath(code);
    } catch (error) {
      die(error.message);
    }
    if (!isObject(strings)) die(`answer["${code}"] must be an object of strings`);
    if (has(strings, "_meta")) die(`answer["${code}"] must not contain _meta`);
    entries.push([code, strings]);
  }
  if (!entries.length) die("answer contains no languages");

  // Load every target file before the first write, so a broken locale never causes a partial apply.
  const current = new Map();
  for (const [code] of entries) {
    try {
      current.set(code, loadLocale(code));
    } catch (error) {
      die(`${code}.json: ${error.message}`);
    }
  }

  const plans = [];
  for (const [code, strings] of entries) {
    const data = current.get(code);
    const plan = { code, data, changes: [], invalid: [], existing: [], unchanged: 0, added: 0, updated: 0 };
    for (const [key, value] of Object.entries(strings)) {
      if (!knownKey(key)) {
        plan.invalid.push([key, "unknown key (not in ru.json)"]);
        continue;
      }
      if (typeof value !== "string") {
        plan.invalid.push([key, "value is not a string"]);
        continue;
      }
      if (!value.trim()) {
        plan.invalid.push([key, "value is an empty string"]);
        continue;
      }
      const info = placeholderInfo(value);
      if (info.error) {
        plan.invalid.push([key, `invalid placeholder syntax: ${info.error}`]);
        continue;
      }
      const variantBase = pluralBaseKey(key, ru);
      const expected = variantBase ? ru[variantBase] : ru[key];
      if (!samePlaceholders(value, expected)) {
        plan.invalid.push([key, `placeholders differ: expected ${showPlaceholders(expected)}, got ${showPlaceholders(value)}`]);
        continue;
      }
      if (translated(data, key) && data[key] === value) {
        plan.unchanged++;
        continue;
      }
      if (translated(data, key) && !allowExisting) {
        plan.existing.push(key);
        continue;
      }
      plan.changes.push([key, value]);
    }
    plans.push(plan);
  }

  const invalidTotal = plans.reduce((total, plan) => total + plan.invalid.length, 0);
  if (invalidTotal && !partialOk) {
    for (const plan of plans) {
      for (const [key, reason] of plan.invalid.slice(0, 20)) console.log(`  rejected ${plan.code}/${key}: ${reason}`);
      if (plan.invalid.length > 20) console.log(`  ... and ${plan.invalid.length - 20} more rejected in ${plan.code}`);
    }
    die(`answer contains ${invalidTotal} invalid row(s); no locale file was written. Use --partial-ok to apply only valid rows.`);
  }

  let addedTotal = 0;
  let updatedTotal = 0;
  let unchangedTotal = 0;
  let existingTotal = 0;
  let written = 0;
  const changedFiles = [];
  const problemLanguages = [];
  const notes = [];

  for (const plan of plans) {
    const { code, data } = plan;
    for (const [key, value] of plan.changes) {
      if (has(data, key)) plan.updated++;
      else plan.added++;
      setOwn(data, key, value);
    }
    const unknown = Object.keys(data).filter((key) => key !== "_meta" && !knownKey(key));
    if (unknown.length) {
      notes.push(`${code}.json keeps ${unknown.length} unknown key(s) not in ru.json: ${unknown.slice(0, 8).join(", ")}${unknown.length > 8 ? ", ..." : ""}`);
    }
    const absent = keys.filter((key) => !translated(data, key));
    if (plan.changes.length) {
      try {
        saveLocale(code, orderedLocale(data, keys));
      } catch (error) {
        die(`could not write ${code}.json: ${error.message}. Changed files: ${changedFiles.join(", ") || "none"}`);
      }
      changedFiles.push(`${code}.json`);
      written++;
    }
    addedTotal += plan.added;
    updatedTotal += plan.updated;
    unchangedTotal += plan.unchanged;
    existingTotal += plan.existing.length;
    if (plan.invalid.length) problemLanguages.push(code);
    console.log(
      `${code}: +${plan.added} added, ${plan.updated} replaced, ${plan.unchanged} unchanged, ${plan.existing.length} existing kept, ${plan.invalid.length} rejected, ${absent.length} still missing`,
    );
    if (absent.length) {
      console.log(`    still missing: ${absent.slice(0, 8).join(", ")}${absent.length > 8 ? `, ... (${absent.length} total)` : ""}`);
    }
    for (const [key, reason] of plan.invalid.slice(0, 10)) console.log(`    rejected ${code}/${key}: ${reason}`);
    if (plan.invalid.length > 10) console.log(`    ... and ${plan.invalid.length - 10} more rejected in ${code}`);
    if (plan.existing.length) {
      console.log(
        `    kept existing: ${plan.existing.slice(0, 8).join(", ")}${plan.existing.length > 8 ? `, ... (${plan.existing.length} total)` : ""}`,
      );
    }
  }

  for (const note of notes) console.log(`note: ${note}`);
  console.log(
    `\n${written} file(s) written: ${addedTotal} added, ${updatedTotal} replaced, ${unchangedTotal} unchanged, ${existingTotal} existing kept, ${invalidTotal} rejected.`,
  );
  if (!written) console.log("No locale file was rewritten.");
  if (invalidTotal) {
    console.log(
      `Warning: --partial-ok skipped ${invalidTotal} invalid row(s) in ${problemLanguages.join(", ")}. See the rejected rows above.`,
    );
  }
  console.log("Now run: npm run check-locales");
} else if (cmd === "invalidate") {
  if (!rest.length) die("usage: node scripts/locale-tools.mjs invalidate <key> [<key> ...]");
  const { ru, allKeys } = loadReference();
  const knownKey = (key) => allKeys.includes(key) || pluralBaseKey(key, ru) !== null;
  const invalid = [...new Set(rest)].filter((key) => key === "_meta" || !knownKey(key));
  if (invalid.length) {
    die(`unknown key(s): ${invalid.join(", ")}. Only base keys that exist in ru.json (or their plural variants) can be invalidated.`);
  }

  const targets = codes().filter((code) => code !== "ru" && code !== "en");
  const loaded = new Map();
  for (const code of targets) {
    try {
      loaded.set(code, loadLocale(code));
    } catch (error) {
      die(`${code}.json: ${error.message}`);
    }
  }

  const unique = [...new Set(rest)];
  // Invalidating a base key must also drop all six plural variants, including variants that exist only in a target
  // locale (ar zero/two, en-only forms, ...), not just the variants that happen to be present in ru.json.
  const remove = [];
  for (const key of unique) {
    remove.push(key);
    if (!pluralBaseKey(key, ru)) {
      for (const suffix of PLURAL_SUFFIXES) remove.push(`${key}.${suffix}`);
    }
  }
  const removeKeys = [...new Set(remove)];
  const perKey = Object.create(null);
  for (const key of removeKeys) perKey[key] = 0;
  let removed = 0;
  const changedFiles = [];
  for (const [code, data] of loaded) {
    let changed = false;
    for (const key of removeKeys) {
      if (!has(data, key)) continue;
      delete data[key];
      perKey[key]++;
      removed++;
      changed = true;
    }
    if (changed) {
      try {
        saveLocale(code, data);
      } catch (error) {
        die(`could not write ${code}.json: ${error.message}. Changed files: ${changedFiles.join(", ") || "none"}`);
      }
      changedFiles.push(`${code}.json`);
    }
  }
  console.log(
    `${removed} translation(s) removed from ${changedFiles.length} file(s) (${unique.join(", ")}); they fall back to English until retranslated.`,
  );
  for (const key of unique) {
    const variants = PLURAL_SUFFIXES.map((suffix) => `${key}.${suffix}`).filter((variant) => removeKeys.includes(variant));
    const total = [key, ...variants].reduce((sum, variant) => sum + (perKey[variant] ?? 0), 0);
    const removedVariants = variants.some((variant) => (perKey[variant] ?? 0) > 0);
    console.log(`  ${key}: ${total} translation(s) removed${removedVariants ? " (including plural variants)" : ""}`);
  }
} else {
  console.log("commands: delta [--langs de,fr] [--max 40] | apply <file> [--allow-existing] [--partial-ok] | invalidate <key...>");
  console.log("(see the comment at the top of this file)");
  if (cmd) process.exitCode = 1;
}
