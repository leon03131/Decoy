// Shared helpers for the Node.js maintenance scripts in scripts/.
// scripts/verify-update-signature.mjs stays standalone with no local imports.
import { renameSync, unlinkSync, writeFileSync } from "node:fs";

export const CONTROL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
export const stripBom = (text) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
export const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
export const has = (object, key) => Object.hasOwn(object, key);

let tempSerial = 0;
export function tempPath(path) {
  return `${path}.tmp-${process.pid}-${++tempSerial}`;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function renameWithRetry(from, to) {
  // Windows can return EPERM/EBUSY/EACCES for a rename over an existing file while an antivirus, indexer or another
  // process briefly holds it. Retry those codes so transient locks do not abort bulk updates or version bumps.
  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!["EPERM", "EBUSY", "EACCES"].includes(error.code) || attempt === 5) throw error;
      sleepSync(50 * (attempt + 1));
    }
  }
  throw lastError;
}

export function removeQuiet(path) {
  try {
    unlinkSync(path);
  } catch {
    // the temp file was never created or is already gone
  }
}

export function writeFileAtomic(path, text) {
  const temp = tempPath(path);
  try {
    writeFileSync(temp, text);
    renameWithRetry(temp, path);
  } catch (error) {
    removeQuiet(temp);
    throw error;
  }
}

function endOfJsonString(text, index) {
  index++;
  while (index < text.length) {
    if (text[index] === "\\") index += 2;
    else if (text[index] === '"') return index + 1;
    else index++;
  }
  return index;
}

// Finds duplicate keys in any JSON object without a parser dependency. Walks the text as a token stream, so
// braces, commas and quotes inside string values cannot confuse it, and reports the path of each duplicate.
export function duplicateJsonKeys(text) {
  const duplicates = [];
  const stack = [];
  const childPath = (frame, key) => (frame.path ? `${frame.path}.${key}` : key);
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      const start = index;
      index = endOfJsonString(text, index);
      const parent = stack[stack.length - 1];
      if (parent && parent.type === "object" && parent.expectKey) {
        let key;
        try {
          key = JSON.parse(text.slice(start, index));
        } catch {
          continue;
        }
        if (parent.seen.has(key)) duplicates.push(childPath(parent, key));
        else parent.seen.add(key);
        parent.pendingKey = key;
        parent.expectKey = false;
      } else if (parent && parent.type === "object") {
        parent.pendingKey = null;
      }
      continue;
    }
    if (char === "{" || char === "[") {
      const parent = stack[stack.length - 1];
      const path = parent
        ? parent.type === "object"
          ? childPath(parent, parent.pendingKey ?? "?")
          : `${parent.path}[]`
        : "";
      if (parent && parent.type === "object") parent.pendingKey = null;
      stack.push({
        type: char === "{" ? "object" : "array",
        path,
        seen: new Set(),
        expectKey: char === "{",
        pendingKey: null,
      });
      index++;
      continue;
    }
    if (char === "}" || char === "]") {
      stack.pop();
      index++;
      continue;
    }
    if (char === ",") {
      const parent = stack[stack.length - 1];
      if (parent && parent.type === "object") parent.expectKey = true;
      index++;
      continue;
    }
    if (char === ":") {
      index++;
      continue;
    }
    if (!/\s/.test(char)) {
      const parent = stack[stack.length - 1];
      if (parent && parent.type === "object") parent.pendingKey = null;
    }
    index++;
  }
  return duplicates;
}

// A placeholder is a single {name} pair. Nested or unbalanced braces are an error, so "{{name}}" is not " {name} ".
export function placeholderInfo(value) {
  const text = String(value);
  const list = [];
  let index = 0;
  while (index < text.length) {
    if (text[index] === "{") {
      let end = index + 1;
      while (end < text.length && text[end] !== "}") end++;
      if (end >= text.length) return { list, error: "unclosed {" };
      const name = text.slice(index + 1, end);
      if (!/^\w+$/.test(name)) return { list, error: `invalid placeholder {${name}}` };
      list.push(name);
      index = end + 1;
      continue;
    }
    if (text[index] === "}") return { list, error: "unmatched }" };
    index++;
  }
  return { list, error: null };
}

const placeholderCounts = (list) => {
  const counts = new Map();
  for (const name of list) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
};

export function samePlaceholders(left, right) {
  const a = placeholderInfo(left);
  const b = placeholderInfo(right);
  if (a.error || b.error) return false;
  const countsA = placeholderCounts(a.list);
  const countsB = placeholderCounts(b.list);
  if (countsA.size !== countsB.size) return false;
  for (const [name, count] of countsA) if (countsB.get(name) !== count) return false;
  return true;
}

export function showPlaceholders(value) {
  const info = placeholderInfo(value);
  if (info.error) return `invalid (${info.error})`;
  return info.list.length ? info.list.map((name) => `{${name}}`).join(", ") : "none";
}
