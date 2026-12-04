// Languages are plain JSON files in src/locales (one file per language, file name = language code).
// Dropping a new xx.json there is all it takes to add a language: no code changes needed.
//
// Only English and Russian ship in the main bundle. Every other language is its own small chunk that is fetched
// when the language is selected, so 170+ languages cost nothing at startup.

import available from "virtual:languages";
import en from "./locales/en.json";
import ru from "./locales/ru.json";

type Dict = Record<string, string>;
type Meta = { name?: string; rtl?: boolean };

// every other language: one small chunk each, fetched when it is selected
const loaders = import.meta.glob(["./locales/*.json", "!./locales/en.json", "!./locales/ru.json"], {
  import: "default",
}) as Record<string, () => Promise<Dict & { _meta?: Meta }>>;

const dicts: Record<string, Dict> = Object.create(null) as Record<string, Dict>;
const strip = ({ _meta, ...rest }: Dict & { _meta?: Meta }): Dict => rest as Dict;
dicts.en = strip(en as unknown as Dict & { _meta?: Meta });
dicts.ru = strip(ru as unknown as Dict & { _meta?: Meta });

interface Language {
  code: string;
  name: string;
  rtl: boolean;
  /** English name, used to find a language by typing it ("German" finds "Deutsch"). */
  english: string;
}

// "standard" keeps adjacent variants together ("Portuguese (Brazil)" / "Portuguese (Portugal)") instead of the
// dialect names ("Brazilian Portuguese" / "European Portuguese"). Older engines may not support `languageDisplay`;
// they fall back to the dialect form, and to the bare language code if even that is unavailable.
const displayNamesFor = (languageDisplay?: "standard" | "dialect"): Intl.DisplayNames | null => {
  try {
    return new Intl.DisplayNames(["en"], languageDisplay ? { type: "language", languageDisplay } : { type: "language" });
  } catch {
    return null;
  }
};
const displayNames = displayNamesFor("standard") ?? displayNamesFor("dialect") ?? displayNamesFor();
const dialectNames = displayNamesFor("dialect");
const displayNameOf = (names: Intl.DisplayNames | null, code: string): string => {
  try {
    const name = names?.of(code);
    return name && name !== code ? name : "";
  } catch {
    return "";
  }
};
const englishName = (code: string) => displayNameOf(displayNames, code) || displayNameOf(dialectNames, code);

export const languages: Language[] = available
  .map((l) => ({ ...l, english: englishName(l.code) }))
  .sort((a, b) => (a.english || a.name).localeCompare(b.english || b.name, "en"));

const availableCodes = new Map(languages.map((l) => [l.code.toLowerCase(), l.code]));

// Legacy and commonly used tags that browsers report but that are not file names in src/locales.
// Own-property lookup below keeps prototype names such as "constructor" from resolving.
const aliases: Record<string, string> = {
  nb: "no",
  nn: "no",
  iw: "he",
  in: "id",
  ji: "yi",
  tl: "fil",
  sh: "sr",
  mo: "ro",
  jw: "jv",
};

// European Portuguese and the African/Asian countries that use it. Everywhere else Portuguese is closer to pt-BR.
const PT_PT_REGIONS = new Set([
  "ad", "al", "at", "ba", "be", "bg", "by", "ch", "cy", "cz", "de", "dk", "ee", "es", "fi", "fo", "fr", "gb", "gg",
  "gi", "gr", "hr", "hu", "ie", "im", "is", "it", "je", "li", "lt", "lu", "lv", "mc", "md", "me", "mk", "mt", "nl",
  "no", "pl", "pt", "ro", "rs", "ru", "se", "si", "sk", "sm", "ua", "va", "xk",
  "ao", "bf", "bi", "bj", "bw", "cd", "cf", "cg", "ci", "cm", "cv", "dj", "dz", "eg", "eh", "er", "et", "ga", "gh",
  "gm", "gn", "gq", "gw", "ke", "km", "lr", "ls", "ly", "ma", "mg", "ml", "mr", "mu", "mw", "mz", "na", "ne", "ng",
  "re", "rw", "sc", "sd", "sh", "sl", "sn", "so", "ss", "st", "sz", "td", "tg", "tn", "tz", "ug", "yt", "za", "zm",
  "zw", "tl", "mo",
]);

// Spanish in the Americas (including US Spanish) uses the es-419 file; Spain keeps es.json.
const ES_419_REGIONS = new Set([
  "419", "ar", "bo", "cl", "co", "cr", "cu", "do", "ec", "gt", "hn", "mx", "ni", "pa", "pe", "pr", "py", "sv", "us",
  "uy", "ve",
]);

/**
 * Maps a browser/BCP-47 tag to a language file that actually exists, or returns null.
 * Handles legacy codes (iw, in, ji, tl), Norwegian (nb/nn), regional Portuguese and Spanish, and BCP-47 extension
 * subtags (es-419-u-nu-latn). Chinese: yue/zh-yue -> zh-HK then zh-TW; cmn/zh-cmn and wuu/zh-wuu -> zh-CN; nan/hak use
 * an explicit script/region and otherwise the generic zh-CN fallback; unknown extlangs return null.
 */
export function resolveLang(tag: string | null | undefined): string | null {
  if (typeof tag !== "string") return null;
  const clean = tag.trim().replace(/_/g, "-");
  if (!clean) return null;
  const lower = clean.toLowerCase();

  const exact = availableCodes.get(lower);
  if (exact) return exact;

  const parts: string[] = [];
  for (const part of lower.split("-").filter(Boolean)) {
    if (part.length === 1) break; // extension or private-use subtag: everything after it is not a language subtag
    parts.push(part);
  }
  const base = parts[0];
  if (!base) return null;
  const rest = parts.slice(1);
  const script = rest.find((p) => p.length === 4 && /^[a-z]+$/.test(p));
  const region = rest.find((p) => p.length === 2 || /^\d{3}$/.test(p));
  const pick = (...codes: string[]): string | null => {
    for (const code of codes) {
      const found = availableCodes.get(code);
      if (found) return found;
    }
    return null;
  };

  const simplified = () => pick("zh-cn", "zh-tw", "zh-hk");
  const traditional = () => pick("zh-tw", "zh-hk", "zh-cn");
  const hongKong = () => pick("zh-hk", "zh-tw", "zh-cn");
  const explicitChinese = (): string | null => {
    if (script === "hans") return simplified();
    if (region === "hk" || region === "mo") return hongKong();
    if (region === "tw") return traditional();
    if (script === "hant") return traditional();
    if (region === "cn" || region === "sg") return simplified();
    return null;
  };
  // yue defaults to Cantonese (Hong Kong, then Taiwan). cmn and wuu always use the Simplified file, even with a
  // script/region suffix ("not arbitrary HK"). nan/hak honor an explicit script/region and otherwise fall back to the
  // documented generic Simplified file. Unknown extlangs return null, never zh-HK.
  const chineseVariant = (form: string): string | null => {
    if (form === "yue") return explicitChinese() ?? hongKong();
    if (form === "cmn" || form === "wuu") return simplified();
    if (form === "nan" || form === "hak") return explicitChinese() ?? simplified();
    return null;
  };

  if (base === "zh" || base === "yue" || base === "cmn" || base === "wuu" || base === "nan" || base === "hak") {
    if (base === "zh") {
      const extlang = rest[0] && rest[0].length === 3 && /^[a-z]+$/.test(rest[0]) ? rest[0] : "";
      return extlang ? chineseVariant(extlang) : explicitChinese() ?? simplified();
    }
    return chineseVariant(base);
  }

  if (base === "pt") {
    const br = availableCodes.get("pt-br") ?? null;
    const pt = availableCodes.get("pt-pt") ?? null;
    if (region === "br") return br ?? pt;
    if (region && (region === "pt" || PT_PT_REGIONS.has(region))) return pt ?? br;
    if (region) return br ?? pt;
    // No region: keep the historical generic fallback (the first pt-* file, currently pt-BR).
  }

  if (base === "es") {
    const latam = availableCodes.get("es-419") ?? null;
    const es = availableCodes.get("es") ?? null;
    if (region === "es") return es ?? latam;
    if (region && ES_419_REGIONS.has(region)) return latam ?? es;
    // Other regions (and no region at all) keep the base es.json file.
  }

  const alias = Object.hasOwn(aliases, base) ? aliases[base] : undefined;
  if (alias) return availableCodes.get(alias) ?? null;

  const baseExact = availableCodes.get(base);
  if (baseExact) return baseExact;

  // A regional, script or extlang variant of a language with a single file (sr-Latn -> sr, en-US-x -> en).
  if (region) {
    const regional = availableCodes.get(`${base}-${region}`);
    if (regional) return regional;
  }
  if (script) {
    const scripted = availableCodes.get(`${base}-${script}`);
    if (scripted) return scripted;
  }
  if (rest[0]) {
    const variant = availableCodes.get(`${base}-${rest[0]}`);
    if (variant) return variant;
  }
  const prefix = languages.find((l) => l.code.toLowerCase().startsWith(base + "-"));
  return prefix?.code ?? null;
}

export type Vars = Record<string, string | number>;

const loading = new Map<string, Promise<void>>();

const isRecordObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// A truncated locale chunk must not be treated as a successful load. A partial translation is fine: a structurally
// valid file with `_meta` and at least one non-empty string loads, and missing keys keep falling back to English.
const isDict = (value: unknown): value is Dict & { _meta?: Meta } => {
  if (!isRecordObject(value) || !Object.hasOwn(value, "_meta")) return false;
  const meta = value._meta;
  if (!isRecordObject(meta) || typeof meta.name !== "string" || !meta.name.trim()) return false;
  let translations = 0;
  for (const [key, entry] of Object.entries(value)) {
    if (key === "_meta") continue;
    if (typeof entry !== "string") return false;
    if (entry.trim()) translations += 1;
  }
  return translations > 0;
};

/**
 * Fetches a language's dictionary (cached). Resolves immediately for languages that are already loaded.
 * Rejects when the code does not exist or its chunk cannot be loaded/parsed, so callers do not silently
 * switch to a language that is not actually in memory.
 */
export function loadLanguage(code: string): Promise<void> {
  const canonical = resolveLang(code);
  if (!canonical) return Promise.reject(new Error(`Unknown language: ${code}`));
  if (Object.hasOwn(dicts, canonical)) return Promise.resolve();

  const load = loaders[`./locales/${canonical}.json`];
  if (!load) return Promise.reject(new Error(`Language file is missing: ${canonical}`));

  let p = loading.get(canonical);
  if (!p) {
    p = Promise.resolve()
      .then(() => load())
      .then((d) => {
        if (!isDict(d)) throw new Error(`Language file is broken: ${canonical}`);
        dicts[canonical] = strip(d);
      })
      .finally(() => loading.delete(canonical));
    loading.set(canonical, p);
  }
  return p;
}

// Plural variants are optional extra keys (`fav.count.one`, `fav.count.few`, ...). The base key is always required;
// a missing variant simply falls back to the base string, so 170+ languages do not need to add forms at once.
const PLURAL_CATEGORIES = ["zero", "one", "two", "few", "many", "other"] as const;
type PluralCategory = (typeof PLURAL_CATEGORIES)[number];

const pluralRulesCache = new Map<string, Intl.PluralRules | null>();
const numberFormatCache = new Map<string, Intl.NumberFormat | null>();

const pluralRules = (lang: string): Intl.PluralRules | null => {
  if (pluralRulesCache.has(lang)) return pluralRulesCache.get(lang) ?? null;
  let rules: Intl.PluralRules | null = null;
  try {
    rules = new Intl.PluralRules(lang);
  } catch {
    rules = null; // an exotic tag Intl does not know: use the one/other fallback below
  }
  pluralRulesCache.set(lang, rules);
  return rules;
};
const numberFormat = (lang: string): Intl.NumberFormat | null => {
  if (numberFormatCache.has(lang)) return numberFormatCache.get(lang) ?? null;
  let format: Intl.NumberFormat | null = null;
  try {
    format = new Intl.NumberFormat(lang);
  } catch {
    format = null;
  }
  numberFormatCache.set(lang, format);
  return format;
};
const pluralCategory = (lang: string, count: number): PluralCategory => {
  const rules = pluralRules(lang);
  if (rules) {
    try {
      const category = rules.select(count);
      if ((PLURAL_CATEGORIES as readonly string[]).includes(category)) return category as PluralCategory;
    } catch {
      // fall through to the English-like rule
    }
  }
  return count === 1 ? "one" : "other";
};

// Callers sometimes pass an already localized number (`toLocaleString`). Strip this locale's group separators so
// Intl.PluralRules still gets the value; actual numbers are formatted again below.
const numericValue = (value: unknown, lang: string): number | undefined => {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  let text = value.trim();
  if (!text) return undefined;
  const separators = new Set([" ", "\u00a0", "\u202f", "\u2009", "\u066c"]);
  const format = numberFormat(lang);
  let decimal = ".";
  if (format) {
    try {
      for (const part of format.formatToParts(12345)) if (part.type === "group") separators.add(part.value);
      decimal = format.formatToParts(1.5).find((part) => part.type === "decimal")?.value ?? ".";
    } catch {
      // keep the common separators above
    }
  }
  for (const separator of separators) text = text.split(separator).join("");
  // Accept the Arabic decimal separator even when the current formatter emits latn digits/separators.
  for (const mark of new Set([decimal, "\u066b"])) if (mark !== ".") text = text.split(mark).join(".");
  // NumberFormat may emit Arabic-Indic or Persian digits; normalize them before the numeric test.
  let normalized = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char >= "0" && char <= "9") normalized += char;
    else if (code >= 0x0660 && code <= 0x0669) normalized += String(code - 0x0660);
    else if (code >= 0x06f0 && code <= 0x06f9) normalized += String(code - 0x06f0);
    else if (char === "\u2212") normalized += "-";
    else normalized += char;
  }
  text = normalized;
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isFinite(number) ? number : undefined;
};

const countValue = (vars: Vars, lang: string): number | undefined => {
  for (const name of ["n", "count"]) {
    if (!Object.hasOwn(vars, name)) continue;
    const count = numericValue(vars[name], lang);
    if (count !== undefined) return count;
  }
  return undefined;
};

const formatVar = (lang: string, value: string | number): string => {
  if (typeof value !== "number") return value;
  if (!Number.isFinite(value)) return String(value);
  const format = numberFormat(lang);
  return format ? format.format(value) : String(value);
};

const own = (dict: Dict | undefined, key: string): string | undefined => {
  if (!dict || !Object.hasOwn(dict, key)) return undefined;
  const value = dict[key];
  return typeof value === "string" && value.trim() ? value : undefined;
};

// Per language, a plural variant wins over its base key; a language without the variant keeps its base translation.
const lookup = (dict: Dict | undefined, lang: string, key: string, count: number | undefined): string | undefined => {
  if (!dict) return undefined;
  const category = count === undefined ? null : pluralCategory(lang, count);
  return (category ? own(dict, `${key}.${category}`) : undefined) ?? own(dict, key);
};

/** Looks the key up in the chosen language, then English, then Russian, finally returns the key itself. */
export function translate(lang: string, key: string, vars?: Vars): string {
  const current = Object.hasOwn(dicts, lang) ? dicts[lang] : undefined;
  const count = vars ? countValue(vars, lang) : undefined;
  let s =
    lookup(current, lang, key, count) ??
    lookup(dicts.en, "en", key, count) ??
    lookup(dicts.ru, "ru", key, count) ??
    key;
  if (vars) {
    // Function replacer, not a replacement string: `$&`, `$1` and similar sequences in a translation must stay literal.
    s = s.replace(/\{(\w+)\}/g, (match, name: string) => {
      if (!Object.hasOwn(vars, name)) return match;
      const value: unknown = vars[name];
      if (typeof value !== "string" && typeof value !== "number") return match;
      return formatVar(lang, value);
    });
  }
  return s;
}

/** Best supported language from the browser's ordered language list. */
export function detectLang(): string {
  if (typeof navigator === "undefined") return "en";
  const candidates: string[] = [];
  if (Array.isArray(navigator.languages)) candidates.push(...navigator.languages);
  if (typeof navigator.language === "string") candidates.push(navigator.language);
  for (const tag of candidates) {
    const code = resolveLang(tag);
    if (code) return code;
  }
  return availableCodes.get("en") ?? "en";
}

export const isRtl = (lang: string) => {
  const code = resolveLang(lang) ?? lang;
  return languages.find((l) => l.code === code)?.rtl ?? false;
};
