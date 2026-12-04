# Translating Decoy

There are two things to translate: the **app interface** and the **README**. Both are plain text, so a machine
translation (Gemini, ChatGPT, DeepL, ...) followed by a quick human check works well.

Most of the existing translations were produced this way and have not been reviewed by native speakers. If you spot a
wrong or awkward phrase, fixing it is a small pull request (edit the value in `src/locales/<code>.json`).

## 1. The app interface

Every language is one JSON file in [`src/locales`](../src/locales). The file name is the language code
(`en.json`, `de.json`, `pt-BR.json`, `zh-CN.json`, ...). `ru.json` is the reference: it always has every key.

No code changes are needed. Drop the file in, rebuild, and the language appears in **Settings → Language** (the list
is searchable, also by English name). A missing key falls back to English, then Russian, so a partial translation
never breaks the app. Only `en` and `ru` are part of the main bundle; every other language is a small separate file
that is loaded when it is selected.

A key can have optional plural variants (`fav.count.one`, `fav.count.few`, ...). The app picks one with
`Intl.PluralRules` from the `{n}` value; when a language has no variant for that category, its normal base string is
used, so translations keep working while forms are added. English and Russian define the common variants; Polish and
Arabic have `fav.count` and `running.count` as examples. Plain numeric values are formatted with `Intl.NumberFormat`,
and a missing, empty or whitespace-only translation falls back instead of blanking the label.

A locale file is accepted at runtime when it has a valid `_meta.name` and at least one non-empty translation. Broken
or truncated JSON is rejected at runtime. The language-list plugin reports it but does not recover: when Vite loads or
builds that locale chunk (and always in a release build), the malformed JSON fails the build. Run
`npm run check-locales` first.

Text is drawn with Inter plus the fonts that ship with Windows 10/11 (Nirmala UI, Ebrima, Leelawadee UI, Gadugi,
Segoe UI Historic, ...), which cover every script the app currently supports. If a character shows up as an empty box,
open an issue with the language and the Windows version.

### Steps

1. Copy the whole content of `src/locales/en.json` (or `ru.json`).
2. Send it to your translator with the prompt below.
3. Save the answer as `src/locales/<code>.json` — **UTF-8 without BOM**. A leading BOM is accepted and ignored when the
   file is read, but `npm run check-locales` reports it as a warning, so remove it.
4. Validate it:

   ```bash
   npm run check-locales             # missing keys are warnings, broken files are errors
   npm run check-locales -- --strict # missing keys are errors too
   ```

   The script checks every `src/locales/*.json` against `ru.json`. These are errors (exit code 1): invalid JSON,
   duplicate keys in any object, an invalid `_meta`, non-string or empty values, malformed `{placeholders}`, changed
   placeholders, unknown keys, and a wrong `_meta.rtl` for a known right-to-left language. These are warnings (exit
   code 0): missing base keys and a leading UTF-8 BOM. `--strict` turns missing base keys into errors. Unknown
   arguments are rejected with exit code 1.

   A partial translation is allowed: a missing key falls back to English, then Russian, so the language still works
   while it is being translated. `check-locales` only counts missing base keys; optional plural variants (`key.one`,
   `key.few`, ...) never make a language look incomplete.

### Prompt

```
Translate the values of this JSON file into <LANGUAGE> for a desktop app UI (Decoy, a small Windows tool that
keeps a stand-in game process running so Discord shows a game as being played).

Rules:
- Return ONLY valid JSON, no markdown fences, no comments.
- Keep every key exactly as it is. Translate only the values.
- Do NOT translate or change placeholders in curly braces: {date}, {done}, {e}, {gb}, {grew}, {id}, {lang}, {max},
  {n}, {name}, {names}, {p}, {ram}, {total}, {v}.
  Keep each one exactly, including how many times it appears; you may move it to fit the grammar of the language.
  {name} and {names} are different placeholders.
- Keys ending in .zero, .one, .two, .few, .many or .other are optional plural variants of the base key before that
  suffix. Translate them as the matching grammatical form and keep the same placeholders as the base key.
- Keep "exe", "ID", "Discord", "Windows", "Decoy" untranslated.
- Keep UI strings short; buttons and tags must stay compact.
- "_meta.name" must be the language's own name in its own script (for example "Deutsch", "日本語", "العربية").
  For right-to-left languages add "rtl": true inside "_meta".
- "decoy" means a harmless stand-in program, not malware.

JSON:
<paste the file here>
```

### Rules for a locale file

- `_meta.name` is the language's own name, shown in the language list.
- `_meta.rtl` is `true` for right-to-left languages (Arabic, Hebrew, Persian, ...) and absent or `false` for all
  others; `check-locales` enforces both directions for the languages it knows.
- Placeholders must be kept exactly, including repetition. `{name}` and `{names}` are different placeholders; you may
  reorder them inside the sentence.
- Plural variants (`key.zero`, `key.one`, `key.two`, `key.few`, `key.many`, `key.other`) are optional extra keys for
  a base key that exists in `ru.json`. Keep the same placeholders as the base key; a missing variant falls back to the
  base string. Do not invent variants for a language that has no use for them.
- Only keys that exist in `ru.json` (plus optional plural variants of those keys) are allowed; an unknown key is an
  error.
- Save the file as UTF-8 without BOM.

### New or changed strings (keeping 170+ languages up to date)

When the app gets new text, only `ru.json` and `en.json` are written by hand. Every other language shows the English text
for the missing keys until it is translated (or Russian if `en.json` lacks the key), so nothing breaks.
`npm run check-locales` prints how many strings each language is missing; it only fails on real errors, and with
`--strict` it fails on missing keys too.

To translate just the missing strings, for all languages at once:

```bash
node scripts/locale-tools.mjs delta               # writes locale-delta/batch-1.json, batch-2.json, ... (git-ignored)
# send each batch to Gemini with the prompt below, save the answers as answer-1.json, ...
node scripts/locale-tools.mjs apply answer-1.json # merges it in, checking every {placeholder}
npm run check-locales
```

`delta` compares every other language with `ru.json` and writes the missing strings, with their English text, into
`locale-delta/batch-N.json`. Use `--langs de,fr` to limit it to some languages and `--max 15` for smaller batches
(shorter answers; the default is 40 languages per batch). `--langs` takes a comma-separated list; spaces around codes
are ignored, and `en`/`ru` cannot be translated. Stale `batch-N.json` files that the run no longer needs are deleted;
with `--langs`, only batches whose languages are all in the selection are removed. `answer-*.json` files are never
touched.

`apply` is run as `node scripts/locale-tools.mjs apply <answer.json> [--allow-existing] [--partial-ok]`. It takes an
answer shaped as `{ "<code>": { "<key>": "translation" } }` and writes only the languages it lists. It is strict by
default: an unknown key, an empty or non-string value, malformed `{placeholders}`, or a placeholder
that differs from `ru.json` makes it fail before any locale file is written. Optional plural variants are accepted
when their base key exists in `ru.json`, and their placeholders are checked against that base key. Existing
translations are kept unless `--allow-existing` is given. `--partial-ok` applies the valid rows and reports the
rejected ones instead of failing the whole answer. `en` and `ru` are reference locales and are rejected, as are
`_meta` and unknown language codes. Unknown keys that already exist in a locale file are preserved.

`delta`, `apply` and `invalidate` exit with code 1 on a fatal error and 0 on success. Without `--partial-ok`, invalid
answer rows are fatal; with it, they are skipped and the run still succeeds with a warning.

```
Translate the English texts under "strings" into every language listed under "languages" (code -> its own name) for a
desktop app UI (Decoy, a small Windows tool that keeps a stand-in game process running so Discord shows a game as
being played; a "decoy" is a harmless stand-in program).

For every language, translate exactly the keys listed for it under "needs".

Rules:
- Answer with ONLY valid JSON, no markdown fences: { "<language code>": { "<key>": "<translation>", ... }, ... }
- Do NOT change {placeholders}: {date}, {done}, {e}, {gb}, {grew}, {id}, {lang}, {max}, {n}, {name}, {names}, {p},
  {ram}, {total}, {v}. Keep each one exactly, including how many times it appears; you may move it inside the sentence.
  {name} and {names} are different placeholders.
- Keep "exe", "ID", "Discord", "Windows", "Decoy", "GitHub", "RAM" untranslated; keep the strings short.

JSON:
<paste locale-delta/batch-N.json here>
```

If you change the *meaning* of an existing English/Russian string, remove its old translations so they are not shown
stale, then run the delta again: `node scripts/locale-tools.mjs invalidate <key> [<key> ...]`. Only keys present in
`ru.json` can be invalidated; invalidating a base key also removes its plural variants.

## 2. The README

Translated READMEs live in `docs/i18n/README.<code>.md`. Every README starts with a language bar between the
`<!-- LANGUAGES:START -->` and `<!-- LANGUAGES:END -->` comments. **Do not write the bar by hand:** it is generated.

After adding or changing a translated README, run:

```bash
npm run readme-langs    # rewrites the language bar of every README (and fixes relative GitHub links)
npm run check-readmes   # verifies the bars and that every relative link and image exists
```

The bar shows the ten most spoken languages in a row and everything else in a collapsible list; the names come from
`_meta.name` in the locale files, so a README only needs the matching `src/locales/<code>.json`. To change which
languages are in the top row, edit `TOP` in `scripts/update-readme-langs.mjs`. If a README's language is not in that
top ten, its own language is prepended to the row, so the current language is always the first entry; the root
README has no prepended entry.

`check-readmes` ignores links inside fenced/inline code and HTML comments, and verifies that GitHub routes such as
`../../releases` use the right `../` depth for the file (two for the root README, four under `docs/i18n`). Footnote
definitions (`[^1]: ...`) are notes, not links, so both checking and the write-mode repair ignore them.

### Prompt

```
Translate this README.md into <LANGUAGE>.

Rules:
- Return ONLY the translated Markdown.
- Keep the structure, headings order, tables, badges, HTML comments and code blocks unchanged.
  Do not translate code, commands, file names, paths or URLs.
- Keep "Decoy", "Discord", "Tauri", "Rust" and other product names as they are.
- The file will be saved in docs/i18n/, two folders below the repository root, so make relative links work from
  there: "LICENSE" becomes "../../LICENSE", "CONTRIBUTING.md" becomes "../../CONTRIBUTING.md",
  "docs/TRANSLATING.md" becomes "../TRANSLATING.md", "src/locales" becomes "../../src/locales",
  the image "app-icon.png" becomes "../../app-icon.png" and "docs/screenshots/x.jpg" becomes "../screenshots/x.jpg".
- Translate the alt text of images and the captions under the screenshots.
- Anchors to headings must match the translated headings.
- Keep the two lines "<!-- LANGUAGES:START -->" and "<!-- LANGUAGES:END -->" exactly as they are and put nothing
  between them (the language bar is generated by a script afterwards).

README:
<paste README.md here>
```

The two files of a new language (`src/locales/<code>.json` and `docs/i18n/README.<code>.md`) use the same code.
Then run `npm run readme-langs`: it adds the language to the bar of every README so they all link to each other.
