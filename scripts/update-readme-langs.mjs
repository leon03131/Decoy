// Keeps the language bar at the top of README.md and of every docs/i18n/README.<code>.md in sync.
//
//   node scripts/update-readme-langs.mjs           rewrite the bars (and fix GitHub route links)
//   node scripts/update-readme-langs.mjs --check   change nothing, exit 1 if something is out of date or broken
//
// The bar is a one-line row of the most popular languages plus a collapsible "all languages" list. Names come from
// src/locales/<code>.json (_meta.name) and are escaped for Markdown; a language gets a link when
// docs/i18n/README.<code>.md exists. Local links, reference definitions, query strings and anchors are checked (an
// anchor that cannot be found is a warning, because heading slugs vary between Markdown renderers). Links inside
// fenced code, inline code and HTML comments are ignored. GitHub routes (releases/issues/pulls) must use the same
// "../" depth as the rendered page: two in README.md, four in docs/i18n/README.<code>.md. Unknown arguments are
// rejected before anything is written.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CONTROL, duplicateJsonKeys, has, isObject, stripBom, writeFileAtomic } from "./lib.mjs";

const args = process.argv.slice(2);
const unknownArgs = args.filter((arg) => arg !== "--check");
if (unknownArgs.length) {
  console.error(`unknown argument(s): ${unknownArgs.join(", ")}`);
  console.error("usage: node scripts/update-readme-langs.mjs [--check]");
  process.exit(1);
}
const check = args.includes("--check");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => stripBom(readFileSync(path, "utf8"));

// shown on one line; everything else goes into the collapsible list
const TOP = ["en", "zh-CN", "es", "hi", "ar", "pt-BR", "ru", "ja", "de", "fr"];

// ---- languages
const localesDir = join(root, "src", "locales");
const i18nDir = join(root, "docs", "i18n");
const names = Object.create(null);
const nameProblems = [];
for (const file of readdirSync(localesDir).filter((name) => name.endsWith(".json"))) {
  const code = file.slice(0, -5);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(code)) {
    nameProblems.push(`${file}: locale code is not safe for a Markdown link`);
    continue;
  }
  let data;
  try {
    const text = read(join(localesDir, file));
    const duplicates = duplicateJsonKeys(text);
    if (duplicates.length) {
      nameProblems.push(`${file}: duplicate key(s): ${duplicates.join(", ")}`);
      continue;
    }
    data = JSON.parse(text);
  } catch (error) {
    nameProblems.push(`${file}: invalid JSON (${error.message})`);
    continue;
  }
  const meta = isObject(data) && isObject(data._meta) ? data._meta : null;
  const name = meta && has(meta, "name") ? meta.name : undefined;
  if (typeof name !== "string" || !name.trim()) {
    nameProblems.push(`${file}: _meta.name must be a non-empty string`);
    continue;
  }
  if (CONTROL.test(name)) {
    nameProblems.push(`${file}: _meta.name must be a single line without control characters`);
    continue;
  }
  names[code] = name;
}
if (nameProblems.length) {
  console.log(`${nameProblems.length} locale name problem(s):`);
  nameProblems.slice(0, 40).forEach((problem) => console.log("  " + problem));
  process.exit(1);
}

let display;
try {
  display = new Intl.DisplayNames(["en"], { type: "language" });
} catch {
  display = null;
}
const english = (code) => {
  try {
    const name = display?.of(code);
    return name && name !== code ? name : names[code];
  } catch {
    return names[code];
  }
};

const readmeCodes = new Set(
  readdirSync(i18nDir)
    .map((file) => file.match(/^README\.(.+)\.md$/)?.[1])
    .filter(Boolean),
);
readmeCodes.add("en"); // the root README.md
const all = [...readmeCodes].filter((code) => names[code]).sort((a, b) => english(a).localeCompare(english(b), "en"));
const top = TOP.filter((code) => readmeCodes.has(code) && names[code]);

// ---- bar
const START = "<!-- LANGUAGES:START -->";
const END = "<!-- LANGUAGES:END -->";

// Language names are free-form text; escape the characters that would break a Markdown link label.
const escaped = (text) => text.replace(/[\\`*_[\]<>|&~]/g, "\\$&");

function bar(current, isRoot) {
  const href = (code) =>
    code === "en" ? (isRoot ? "README.md" : "../../README.md") : isRoot ? `docs/i18n/README.${code}.md` : `README.${code}.md`;
  const link = (code) => (code === current ? `**${escaped(names[code])}**` : `[${escaped(names[code])}](${href(code)})`);
  // a language outside the top list still appears first in its own README
  const head = top.includes(current) ? top : [current, ...top];
  return [
    START,
    head.map(link).join(" · "),
    "",
    "<details>",
    `<summary>🌐 All languages (${all.length})</summary>`,
    "",
    all.map(link).join(" · "),
    "",
    "</details>",
    END,
  ].join("\n");
}

// ---- anchors
// Not a full CommonMark parser: enough GitHub-compatible slugging to catch anchors that point nowhere.
const slugCache = new Map();
const slug = (text) =>
  text
    .replace(/<[^>]*>/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[^\p{L}\p{N}\p{M}_ -]/gu, "")
    .replace(/ /g, "-");
const slugVariants = (text) => {
  const base = text.normalize("NFC").toLowerCase();
  return new Set([
    slug(base),
    slug(base.normalize("NFD").replace(/\p{M}+/gu, "")),
    slug(base.normalize("NFKC")),
  ]);
};
const headingSlugs = (path) => {
  if (slugCache.has(path)) return slugCache.get(path);
  const slugs = new Set();
  let text;
  try {
    text = read(path);
  } catch {
    slugCache.set(path, slugs);
    return slugs;
  }
  let fenceChar = null;
  let fenceLength = 0;
  for (const line of text.split("\n")) {
    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceChar) {
      if (fence && fence[1][0] === fenceChar && fence[1].length >= fenceLength && /^\s{0,3}[`~]+\s*$/.test(line)) {
        fenceChar = null;
      }
      continue;
    }
    if (fence) {
      fenceChar = fence[1][0];
      fenceLength = fence[1].length;
      continue;
    }
    const heading = line.match(/^\s{0,3}#{1,6}(?:\s+|$)(.*?)\s*#*\s*$/);
    if (heading) for (const variant of slugVariants(heading[1])) slugs.add(variant);
  }
  slugCache.set(path, slugs);
  return slugs;
};
const anchorExists = (path, fragment) => {
  const slugs = headingSlugs(path);
  for (const variant of slugVariants(fragment)) if (slugs.has(variant)) return true;
  return false;
};

// ---- files
const targets = [{ file: join(root, "README.md"), code: "en", isRoot: true }];
for (const code of [...readmeCodes].filter((code) => code !== "en")) {
  targets.push({ file: join(i18nDir, `README.${code}.md`), code, isRoot: false });
}

const problems = [];
const warnings = [];

// Mark characters that are not prose: fenced code blocks, inline code spans and HTML comments. Links inside them are
// examples, not navigation, so they are neither validated nor rewritten.
function protectedMask(text) {
  const mask = new Uint8Array(text.length);
  const mark = (start, end) => {
    for (let i = Math.max(0, start); i < Math.min(mask.length, end); i++) mask[i] = 1;
  };
  let offset = 0;
  let fenceChar = null;
  let fenceLength = 0;
  for (const line of text.split("\n")) {
    const lineEnd = offset + line.length;
    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceChar) {
      mark(offset, lineEnd);
      if (fence && fence[1][0] === fenceChar && fence[1].length >= fenceLength && /^\s{0,3}[`~]+\s*$/.test(line)) {
        fenceChar = null;
      }
    } else if (fence) {
      fenceChar = fence[1][0];
      fenceLength = fence[1].length;
      mark(offset, lineEnd);
    }
    offset = lineEnd + 1;
  }
  for (const match of text.matchAll(/<!--[\s\S]*?-->/g)) mark(match.index, match.index + match[0].length);
  // A code span opens with N backticks and closes with the next run of exactly N backticks outside protected text.
  for (let i = 0; i < text.length; i++) {
    if (mask[i] || text[i] !== "`") continue;
    let open = 1;
    while (text[i + open] === "`") open++;
    let j = i + open;
    while (j < text.length) {
      if (mask[j] || text[j] !== "`") {
        j++;
        continue;
      }
      let close = 1;
      while (text[j + close] === "`") close++;
      if (close === open) {
        mark(i, j + close);
        i = j + close - 1;
        break;
      }
      j += close;
    }
  }
  return mask;
}

function proseOnly(text) {
  const mask = protectedMask(text);
  let out = "";
  for (let i = 0; i < text.length; i++) out += mask[i] && text[i] !== "\n" ? " " : text[i];
  return out;
}

// Directory depth relative to the repository root; GitHub routes need two more "../" segments than that.
function fileDepth(file) {
  const relDir = relative(root, dirname(file));
  return relDir ? relDir.split(/[\\/]/).filter(Boolean).length : 0;
}

function checkTarget(rel, file, raw, isMarkdownLink) {
  if (/^(?:https?:|mailto:)/i.test(raw) || raw.startsWith("//")) return;

  const hash = raw.indexOf("#");
  if (hash !== -1 && raw.indexOf("#", hash + 1) !== -1) {
    problems.push(`${rel}: link has more than one #: ${raw}`);
    return;
  }
  const pathPart = hash === -1 ? raw : raw.slice(0, hash);
  const fragmentPart = hash === -1 ? null : raw.slice(hash + 1);
  if (pathPart.includes("?")) {
    problems.push(`${rel}: local link has a query string: ${raw}`);
    return;
  }

  let target;
  let fragment = fragmentPart;
  try {
    target = decodeURIComponent(pathPart);
    if (fragment !== null) fragment = decodeURIComponent(fragment);
  } catch {
    problems.push(`${rel}: invalid percent-encoding in link: ${raw}`);
    return;
  }
  if (fragment !== null) {
    if (fragment === "") {
      problems.push(`${rel}: empty anchor in link: ${raw}`);
      return;
    }
    if (/[\s\u0000-\u001f\u007f]/.test(fragment)) {
      problems.push(`${rel}: anchor contains whitespace or control characters: ${raw}`);
      return;
    }
  }

  const githubRoute = target.match(/^((?:\.\.\/)+)(releases|issues|pulls)(?:\/|$)/);
  if (githubRoute) {
    const expected = fileDepth(file) + 2;
    const depth = githubRoute[1].match(/\.\.\//g)?.length ?? 0;
    if (depth !== expected) {
      problems.push(`${rel}: GitHub route must start with ${expected} "../" segments (found ${depth}): ${raw}`);
    }
    return;
  }
  if (/^(?:releases|issues|pulls)(?:\/|$)/.test(target)) {
    problems.push(`${rel}: GitHub route is missing its "../" prefix: ${raw}`);
    return;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) {
    problems.push(`${rel}: unsupported link scheme: ${raw}`);
    return;
  }

  const abs = target ? resolve(dirname(file), target) : file;
  if (!(abs === root || abs.startsWith(root + sep))) {
    problems.push(`${rel}: link points outside the repository: ${raw}`);
    return;
  }
  let stats;
  try {
    stats = statSync(abs);
  } catch {
    problems.push(`${rel}: broken link ${raw}`);
    return;
  }
  if (!stats.isFile() && !(isMarkdownLink && stats.isDirectory())) {
    problems.push(`${rel}: link target is not a file: ${raw}`);
    return;
  }
  if (fragment !== null && stats.isFile() && /\.md$/i.test(abs) && !anchorExists(abs, fragment)) {
    warnings.push(`${rel}: anchor #${fragment} was not found in ${abs.slice(root.length + 1)}`);
  }
}

function checkLinks(rel, file, text) {
  const prose = proseOnly(text);
  // Inline links and images, including `<angle bracket destinations>` and an optional title.
  for (const match of prose.matchAll(/\]\(\s*(?:<([^<>\n]+)>|([^()\s]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)/g)) {
    checkTarget(rel, file, match[1] ?? match[2], true);
  }
  for (const match of prose.matchAll(/(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const target = match[1] ?? match[2];
    if (target) checkTarget(rel, file, target, false);
  }
  // Reference definitions: [label]: target, with an optional angle-bracket destination or title.
  for (const match of prose.matchAll(/^[ \t]{0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|(\S+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*$/gm)) {
    if (match[1].startsWith("^")) continue; // a footnote definition, not a link
    if (match[2] ?? match[3]) checkTarget(rel, file, match[2] ?? match[3], true);
  }
}

// Write-mode repair for every GitHub-route syntax the checker understands: inline links/images, reference
// definitions and HTML href/src attributes. Each pass recomputes protectedMask, because earlier replacements can
// change string lengths. --check never calls this, so it stays a read-only validator.
function rewriteGithubRoutes(text, prefix) {
  const patterns = [
    /(\]\(\s*<?)(?:\.\.\/)+(releases|issues|pulls)(?![A-Za-z0-9._-])/g,
    // Reference definitions only. Footnote definitions (`[^1]: ...`) are notes, not links, so checkLinks skips
    // them and this write-mode repair must skip them too; otherwise --check and write mode would disagree.
    /^([ \t]{0,3}\[(?!\^)[^\]]+\]:[ \t]*<?)(?:\.\.\/)+(releases|issues|pulls)(?![A-Za-z0-9._-])/gm,
    /((?:href|src)\s*=\s*["'])(?:\.\.\/)+(releases|issues|pulls)(?![A-Za-z0-9._-])/gi,
  ];
  for (const pattern of patterns) {
    const mask = protectedMask(text);
    text = text.replace(pattern, (match, lead, route, offset) => {
      for (let i = offset; i < offset + match.length; i++) if (mask[i]) return match;
      return lead + prefix + route;
    });
  }
  return text;
}

const updates = [];
for (const target of targets) {
  const rel = target.file.slice(root.length + 1);
  if (!names[target.code]) {
    problems.push(`${rel}: no src/locales/${target.code}.json for this language`);
    continue;
  }
  const raw = readFileSync(target.file, "utf8");
  const bom = raw.charCodeAt(0) === 0xfeff ? "\uFEFF" : "";
  let text = stripBom(raw);
  const crlf = text.includes("\r\n");
  if (crlf) text = text.replace(/\r\n/g, "\n");
  const original = text;

  if (text.split(START).length - 1 !== 1 || text.split(END).length - 1 !== 1) {
    problems.push(`${rel}: LANGUAGES:START / LANGUAGES:END must each appear exactly once`);
    continue;
  }
  const start = text.indexOf(START);
  const end = text.indexOf(END);
  if (end < start) {
    problems.push(`${rel}: LANGUAGES:END comes before LANGUAGES:START`);
    continue;
  }
  text = text.slice(0, start) + bar(target.code, target.isRoot) + text.slice(end + END.length);

  // GitHub route links (releases, issues) are relative to the *rendered page*: translations sit two folders deeper.
  // Repair every supported syntax outside code/comments, and only in write mode; --check validates the file as it is.
  if (!check) text = rewriteGithubRoutes(text, "../".repeat(fileDepth(target.file) + 2));

  if (text !== original) {
    if (check) problems.push(`${rel}: out of date (run: npm run readme-langs)`);
    else updates.push({ file: target.file, rel, text, bom, crlf });
  }

  checkLinks(rel, target.file, text);
}

let changed = 0;
const changedFiles = [];
if (!check) {
  for (const update of updates) {
    const output = update.bom + (update.crlf ? update.text.replace(/\n/g, "\r\n") : update.text);
    try {
      writeFileAtomic(update.file, output);
    } catch (error) {
      console.error(`✗ ${update.rel}: ${error.message}`);
      console.error(`Changed files: ${changedFiles.join(", ") || "none"}`);
      process.exit(1);
    }
    changedFiles.push(update.rel);
    changed++;
  }
}

console.log(`${targets.length} README files, ${all.length} languages (${top.length} on the main line)`);
if (!check) console.log(changed ? `updated ${changed} file(s)` : "everything was already up to date");
if (warnings.length) {
  console.log(`\n${warnings.length} warning(s):`);
  warnings.slice(0, 40).forEach((warning) => console.log("  " + warning));
  if (warnings.length > 40) console.log(`  ... and ${warnings.length - 40} more`);
}
if (problems.length) {
  if (!check && changedFiles.length) console.log(`changed files: ${changedFiles.join(", ")}`);
  console.log(`\n${problems.length} problem(s):`);
  problems.slice(0, 40).forEach((problem) => console.log("  " + problem));
  if (problems.length > 40) console.log(`  ... and ${problems.length - 40} more`);
  process.exit(1);
}
if (check) console.log("✓ language bars and links are up to date");
