# Translations

One JSON file per language, named after the language code (`en.json`, `de.json`, `pt-BR.json`, ...).
Drop a new file here and the language shows up in Settings → Language, no code changes needed.
`ru.json` is the reference and always contains every key; missing keys fall back to English, then Russian, so a
partial translation is allowed and never breaks the app. A file is loaded when it has a valid `_meta.name` and at
least one non-empty translation. Broken or truncated JSON is rejected at runtime; the language-list plugin reports it
but does not recover, and the malformed chunk fails when Vite loads/builds it (always in a release build). Run
`npm run check-locales` first.

Check every file against `ru.json` with:

```bash
npm run check-locales             # missing keys are warnings
npm run check-locales -- --strict # missing keys are errors
```

The checker exits with code 1 on invalid JSON, duplicate keys, a bad `_meta`, empty or non-string values, unknown keys
and malformed or changed `{placeholders}`. It also enforces `_meta.rtl`: known right-to-left languages must set it to
`true`, and all other languages must not. A leading UTF-8 BOM is accepted but reported as a warning (exit code 0);
save files as UTF-8 **without BOM**.

Placeholders in use: `{date}`, `{done}`, `{e}`, `{gb}`, `{grew}`, `{id}`, `{lang}`, `{max}`, `{n}`, `{name}`, `{names}`,
`{p}`, `{ram}`, `{total}`, `{v}`. Keep them exactly, including how many times each one appears; `{name}` and `{names}`
are different placeholders. Only keys that exist in `ru.json` are allowed.

A base key may have optional plural variants (`fav.count.one`, `fav.count.few`, `fav.count.many`, `fav.count.other`,
...). They are selected with `Intl.PluralRules` from `{n}`; a language without a variant falls back to its base string,
and validators never require variants or count them as missing. Check them against the base key's placeholders.

For new strings, `node scripts/locale-tools.mjs delta` writes the missing strings to `locale-delta/batch-N.json`, and
`node scripts/locale-tools.mjs apply <answer.json>` merges an answer back. `apply` is strict by default: existing
translations are kept unless `--allow-existing` is given, and `--partial-ok` skips invalid rows instead of failing the
whole answer. It accepts optional plural variants and checks them against their base key. Both commands exit with
code 1 on a fatal error and 0 on success.

Full guide and a ready-made translation prompt: [docs/TRANSLATING.md](../../docs/TRANSLATING.md).
