import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { Text } from "@earendil-works/pi-tui";
import { globFiles, renderGlobOutcome } from "./glob.ts";
import { fetchWeb, webSearch } from "./web-extract.ts";

// Which web provider answered each webfetch/websearch call, by tool call id. Shown on
// the tool row for the user only; never part of the tool result the model sees.
const viaById = new Map<string, string>();

// onText streams the answer; onProvider re-renders the row with the provider name.
function webCallbacks(id: string, onUpdate: ((r: any) => void) | undefined) {
  let last = "";
  const push = () => onUpdate?.({ content: [{ type: "text", text: last }], details: {} });
  return {
    onText: (t: string) => { last = t; push(); },
    onProvider: (p: string) => { viaById.set(id, p); push(); },
  };
}

function via(theme: any, id: string): string {
  const v = viaById.get(id);
  return v ? theme.fg("dim", ` · via ${v}`) : "";
}

function trunc(s: string, n: number): string {
  s = String(s ?? "");
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

// Ports of tools.py::_glob, _webfetch, _websearch. Pi ships its own grep/find,
// so those are not re-registered here.
export default function (pi: ExtensionAPI) {
  // ── glob ────────────────────────────────────────────────────────────────
  pi.registerTool({
    name: "glob",
    label: "Glob",
    description:
      "Find files matching a glob pattern. Returns a sorted list of matching paths (up to 100). " +
      "Common dependency/build/cache dirs (node_modules, .git, dist, …) are skipped, and the walk " +
      "is bounded — for a focused search, pass a `path` rather than globbing a whole home directory.",
    parameters: Type.Object({
      pattern: Type.String({ description: "Glob pattern e.g. **/*.py" }),
      path: Type.Optional(Type.String({ description: "Base directory (default: cwd)" })),
    }),
    async execute(_id, { pattern, path }) {
      try {
        const base = path || process.cwd();
        // Bounded walk: prunes heavy dirs and caps total entries scanned so a
        // recursive glob from a huge root can't exhaust the process heap.
        const outcome = await globFiles(pattern, { base });
        return {
          content: [{ type: "text", text: renderGlobOutcome(outcome) }],
          details: {},
        };
      } catch (e) {
        return {
          content: [{ type: "text", text: `Error: ${(e as Error).message}` }],
          details: {},
          isError: true,
        };
      }
    },
  });

  // ── webfetch ────────────────────────────────────────────────────────────
  pi.registerTool({
    name: "webfetch",
    label: "WebFetch",
    description:
      "Fetch a URL as clean text. GitHub repo/file URLs resolve to raw content, PDFs are " +
      "extracted to text, and HTML is reduced to readable markdown (nav/boilerplate removed). " +
      "Capped at 40K chars. Optional `prompt`: return a focused answer about the page instead " +
      "of its full content. Use `prompt` when you want a specific fact or data point; drop it " +
      "when you want to read the whole page.",
    parameters: Type.Object({
      url: Type.String({ description: "URL to fetch" }),
      prompt: Type.Optional(Type.String({ description: "Question to answer about the page (optional)" })),
    }),
    async execute(_id, { url, prompt }, _signal, onUpdate) {
      try {
        const { onText, onProvider } = webCallbacks(_id, onUpdate);
        const text = await fetchWeb(url, prompt, onText, onProvider);
        return { content: [{ type: "text", text }], details: {} };
      } catch (e) {
        return {
          content: [{ type: "text", text: `Error: ${(e as Error).message}` }],
          details: {},
          isError: true,
        };
      }
    },
    renderCall(args, theme, context) {
      const t = context.lastComponent ?? new Text("", 0, 0);
      const name = theme.fg("toolTitle", theme.bold("webfetch"));
      const url = theme.fg("accent", trunc(args?.url ?? "", 70));
      const prompt = args?.prompt ? theme.fg("dim", ` — ${trunc(args.prompt, 50)}`) : "";
      t.setText(`${name} ${url}${prompt}${via(theme, context.toolCallId)}`);
      return t;
    },
  });

  // ── websearch ───────────────────────────────────────────────────────────
  pi.registerTool({
    name: "websearch",
    label: "WebSearch",
    description: "Search the web and return a sourced answer (or ranked results) as Markdown.",
    parameters: Type.Object({
      query: Type.String({ description: "Search query" }),
    }),
    async execute(_id, { query }, _signal, onUpdate) {
      try {
        const { onText, onProvider } = webCallbacks(_id, onUpdate);
        const out = await webSearch(query, onText, onProvider);
        return { content: [{ type: "text", text: out }], details: {} };
      } catch (e) {
        return {
          content: [{ type: "text", text: `Error: ${(e as Error).message}` }],
          details: {},
          isError: true,
        };
      }
    },
    renderCall(args, theme, context) {
      const t = context.lastComponent ?? new Text("", 0, 0);
      const name = theme.fg("toolTitle", theme.bold("websearch"));
      const query = theme.fg("accent", trunc(args?.query ?? "", 80));
      t.setText(`${name} ${query}${via(theme, context.toolCallId)}`);
      return t;
    },
  });
}
