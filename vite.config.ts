import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const LOCALES = path.resolve(import.meta.dirname, "src/locales");

/**
 * `virtual:languages`: the list of available languages ({ code, name, rtl }) read from src/locales at build time.
 * Importing the names from the JSON files themselves would pull every translation into the main bundle; this keeps
 * each language as its own lazily loaded chunk.
 */
function languagesPlugin(): Plugin {
  const id = "virtual:languages";
  const resolved = "\0" + id;
  // Read each locale only to build the language picker. A malformed file is reported here, but this is not a recovery:
  // the import.meta.glob locale chunk still goes through Vite and fails the build/load downstream. Run
  // `npm run check-locales` to catch it before building.
  const read = () => {
    const result: { code: string; name: string; rtl: boolean }[] = [];
    for (const f of fs.readdirSync(LOCALES).filter((name) => name.endsWith(".json"))) {
      const code = f.slice(0, -".json".length);
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(path.join(LOCALES, f), "utf8").replace(/^﻿/, ""));
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error("root must be a JSON object");
        }
        const meta = (parsed as { _meta?: unknown })._meta;
        if (typeof meta !== "object" || meta === null || Array.isArray(meta)) throw new Error("_meta is missing");
        const name = (meta as { name?: unknown }).name;
        if (typeof name !== "string" || !name.trim()) throw new Error("_meta.name must be a non-empty string");
        let translations = 0;
        for (const [key, value] of Object.entries(parsed)) {
          if (key === "_meta") continue;
          if (typeof value !== "string") throw new Error(`${key} is not a string`);
          if (value.trim()) translations += 1;
        }
        if (!translations) throw new Error("no non-empty translations");
        result.push({ code, name, rtl: (meta as { rtl?: unknown }).rtl === true });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(
          `[decoy-languages] invalid locale ${f}: ${detail}. This warning is not a recovery: the locale chunk still fails the Vite build/load; run npm run check-locales.`,
        );
      }
    }
    return result;
  };
  return {
    name: "decoy-languages",
    resolveId: (source) => (source === id ? resolved : undefined),
    load(loadId) {
      if (loadId !== resolved) return undefined;
      for (const f of fs.readdirSync(LOCALES)) this.addWatchFile(path.join(LOCALES, f));
      return `export default ${JSON.stringify(read())};`;
    },
  };
}

export default defineConfig({
  plugins: [react(), languagesPlugin()],
  clearScreen: false,
  // 127.0.0.1 on purpose: "localhost" can resolve to IPv6 (::1) only, which breaks on machines without IPv6
  server: { host: "127.0.0.1", port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  build: { target: "es2022", chunkSizeWarningLimit: 1200 },
});
