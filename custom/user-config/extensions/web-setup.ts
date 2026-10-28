// web-setup.ts — `/web-setup` edits the websearch/webfetch provider cascade in the
// shared web.json (agent config dir) that the bundled extra-tools web-extract.ts reads.
// Each tool tries providers in order; a failing/unconfigured one (no key, placeholder
// "YOUR_..." key, 429, quota, timeout) is skipped silently (logged to web.log).
//   /web-setup                         show orders + which providers have keys
//   /web-setup search a,b,c            websearch order   (answer providers, llm names, raw)
//   /web-setup fetch a,b,c             webfetch+prompt order (answer providers, llm names, raw)
//   /web-setup raw a,b,c               raw search sources that llm summarizers read
//   /web-setup page a,b,c              page sources (webfetch without prompt, llm summarizers)
//   /web-setup key <name> <apikey>     set a key
//   /web-setup <name>                  move <name> to the front of search and fetch
//   /web-setup reset                   default orders
// strata = local Strata summarizer: start Strata with `--conversation-cache-slots 2+`.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DIR = process.env.LITTLE_CODER_CONFIG_DIR || join(homedir(), ".config", "little-coder", "agent");
const FILE = join(DIR, "web.json");

// Mirrors the defaults in extra-tools/web-extract.ts.
const LLMS = ["groq", "cerebras", "geminiLlm", "mistral", "openrouter", "github", "nvidia", "huggingface", "sambanova", "strata"];
const DEFAULTS: Record<string, string[]> = {
  search: ["exa", "tavily", "brave", "linkup", "parallel", "perplexity", "gemini", "kagi", "jina", ...LLMS, "raw"],
  fetch: ["exa", "gemini", "firecrawl", "parallel", "tavily", ...LLMS, "raw"],
  raw: ["exa", "tavily", "brave", "serper", "jina", "firecrawl", "linkup", "searxng", "ddg"],
  page: ["local", "jina", "firecrawl", "linkup"],
};
const FIELD: Record<string, string> = { search: "searchOrder", fetch: "fetchOrder", raw: "rawSearchOrder", page: "pageOrder" };

const isKey = (k: unknown) => typeof k === "string" && !!k.trim() && !/^YOUR_/i.test(k.trim());

export default function webSetup(pi: ExtensionAPI) {
  pi.registerCommand("web-setup", {
    description: "Web provider cascade: /web-setup [search|fetch|raw|page a,b,c | key <name> <key> | <name> | reset]",
    handler: async (args, ctx) => {
      let cfg: any = {};
      try {
        cfg = JSON.parse(readFileSync(FILE, "utf-8"));
      } catch {
        /* no file yet */
      }
      cfg.keys ??= {};
      const custom = Object.keys(cfg.llm ?? {});
      const known = (kind: string) => new Set([...DEFAULTS[kind], ...(kind === "search" || kind === "fetch" ? custom : [])]);
      const ready = (n: string, kind: string) => {
        if (n === "raw" || n === "ddg" || n === "local" || n === "strata") return true;
        if (n === "searxng") return !!cfg.searxngUrl;
        if (n === "jina" && kind === "page") return true; // Jina Reader is keyless
        if (n === "geminiLlm") return isKey(cfg.keys.geminiLlm) || isKey(cfg.keys.gemini);
        return isKey(cfg.keys[n]) || isKey(cfg.llm?.[n]?.apiKey) || (n === "exa" && isKey(cfg.exaApiKey));
      };
      const show = (kind: string) => {
        const order: string[] = cfg[FIELD[kind]] ?? DEFAULTS[kind];
        return `${kind}: ` + order.map((n) => (ready(n, kind) ? n : `(${n})`)).join(" > ");
      };
      const save = (msg: string) => {
        try {
          mkdirSync(DIR, { recursive: true });
          writeFileSync(FILE, JSON.stringify(cfg, null, 2));
        } catch (e) {
          ctx.ui.notify(`web-setup: write failed: ${(e as Error).message}`, "error");
          return;
        }
        ctx.ui.notify(msg, "info");
      };

      const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
      const cmd = parts[0] ?? "";
      if (!cmd) {
        ctx.ui.notify([show("search"), show("fetch"), show("raw"), show("page"), "(name) = no key yet, skipped"].join("\n"), "info");
        return;
      }
      if (FIELD[cmd]) {
        const names = parts.slice(1).join(",").split(",").map((s) => s.trim()).filter(Boolean);
        const bad = names.filter((n) => !known(cmd).has(n));
        if (!names.length || bad.length) {
          ctx.ui.notify(`${cmd}: unknown ${bad.join(", ") || "(empty)"}. Known: ${[...known(cmd)].join(", ")}`, "error");
          return;
        }
        cfg[FIELD[cmd]] = names;
        save(show(cmd));
        return;
      }
      if (cmd === "key") {
        const [name, key] = parts.slice(1);
        if (!name || !key) {
          ctx.ui.notify("usage: /web-setup key <name> <apikey>", "error");
          return;
        }
        cfg.keys[name] = key;
        save(`key set: ${name}`);
        return;
      }
      if (cmd === "reset") {
        for (const f of Object.values(FIELD)) delete cfg[f];
        save("orders reset to defaults");
        return;
      }
      const name = cmd === "ddg" ? "raw" : cmd;
      if (!known("search").has(name) && !known("fetch").has(name)) {
        ctx.ui.notify(`unknown "${cmd}". Use: /web-setup [search|fetch|raw|page a,b,c | key <name> <key> | <name> | reset]`, "error");
        return;
      }
      for (const kind of ["search", "fetch"]) {
        if (!known(kind).has(name)) continue;
        const order: string[] = cfg[FIELD[kind]] ?? DEFAULTS[kind];
        cfg[FIELD[kind]] = [name, ...order.filter((n) => n !== name)];
      }
      save(`${name} first${name === "strata" ? " — start Strata with --conversation-cache-slots 2+" : ""}\n${show("search")}\n${show("fetch")}`);
    },
  });
}
