// strata-model.ts — follow the model PolyStrata has loaded: its name, context window, effort levels and vision come
// from the server's /props instead of models.json (which stays as the starting point while the server is down).
// Watches /health every 3 s, and checks again before each message. Only for provider "strata"; never mid-reply.
// Loads after server-wait.ts (file order), so the check before a message runs once the model is loaded.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const KEY = process.env.PS_API_KEY || "test";
// the last effort used with each model, so a model with fewer levels does not change the others
const EFFORTS = process.env.LC_EFFORTS_FILE || join(homedir(), ".config", "little-coder", "efforts.json");
const saved = (): Record<string, any> => {
  try { return JSON.parse(readFileSync(EFFORTS, "utf8")); } catch { return {}; }
};
const remember = (id: string, level: string) => writeFileSync(EFFORTS, JSON.stringify({ ...saved(), [id]: level }, null, 2));
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

async function get(baseUrl: string, path: string): Promise<any> {
  try {
    const r = await fetch(new URL(path, baseUrl), { headers: { Authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(2000) });
    return r.ok ? await r.json() : undefined;
  } catch {
    return undefined;
  }
}

/** The effort names the loaded model takes ("none" = thinking off). */
function efforts(props: any): string[] {
  const listed = props.reasoning_effort?.supported_efforts;
  if (listed?.length) return listed;
  const template = String(props.chat_template ?? "");
  if (template.includes("reasoning_effort")) return ["none", "low", "medium", "high"];
  return ["none", "high"]; // a plain on/off switch
}

function describe(props: any) {
  const id = props.model_alias, contextWindow = props.default_generation_settings.n_ctx, takes = efforts(props);
  const file = String(props.model_path ?? "").split(/[\\/]/).pop()!.replace(/(-\d+-of-\d+)?\.gguf$/i, "");
  return {
    id,
    name: file ? `${id} (${file})` : id,
    reasoning: true,
    thinkingLevelMap: Object.fromEntries(LEVELS.map((l) => [l, takes.includes(l === "off" ? "none" : l) ? (l === "off" ? "none" : l) : null])),
    input: (props.modalities?.vision ? ["text", "image"] : ["text"]) as ("text" | "image")[],
    contextWindow,
    maxTokens: Math.min(32768, Math.floor(contextWindow / 2)),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

export default function (pi: ExtensionAPI) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let applied = ""; // what the registered model was built from
  let running: Promise<void> | undefined;

  async function sync(ctx: any, canApply: () => boolean) {
    const now = ctx.model;
    if (now?.provider !== "strata") return;
    const h = await get(now.baseUrl, "/health");
    if (!h?.loaded) return;
    const seen = JSON.stringify([h.model, h.max_context, h.images]);
    if (seen === applied && now.id === h.model) return;
    const props = await get(now.baseUrl, "/props");
    if (!props?.model_alias || !(props.default_generation_settings?.n_ctx > 0) || !canApply()) return;

    const live = describe(props);
    const level = (now.id !== live.id && saved()[live.id]) || pi.getThinkingLevel();
    if (ctx.hasUI && now.id !== live.id) remember(now.id, pi.getThinkingLevel());
    const others = ctx.modelRegistry.getAll().filter((m: any) => m.provider === "strata" && m.id !== live.id);
    pi.registerProvider("strata", { baseUrl: now.baseUrl, apiKey: KEY, api: "openai-completions", models: [...others, live] });
    if (now.id !== live.id) await pi.setModel(ctx.modelRegistry.find("strata", live.id));
    pi.setThinkingLevel(level); // pi moves it to the nearest level this model has
    applied = seen;
    const levels = LEVELS.filter((l) => live.thinkingLevelMap[l]).join("/");
    ctx.ui?.notify?.(
      `PolyStrata: ${live.id} · context ${live.contextWindow.toLocaleString("en-US")} · effort ${pi.getThinkingLevel()} (${levels}) · vision ${props.modalities?.vision ? "on" : "off"}`,
      "info",
    );
  }
  /** One at a time: the timer and a message can ask together. */
  const once = (ctx: any, canApply: () => boolean) => (running ??= sync(ctx, canApply).finally(() => (running = undefined)));

  pi.on("session_start", (_e, ctx) => {
    if (!ctx.hasUI) return;
    clearInterval(timer);
    const mine = setInterval(() => {
      if (ctx.isIdle()) once(ctx, () => timer === mine && ctx.isIdle()).catch(() => {});
    }, 3000);
    timer = mine;
  });
  pi.on("input", async (_e, ctx) => {
    if (!ctx.isIdle()) return; // queued while a reply runs
    await running?.catch(() => {});
    await once(ctx, () => true);
  });
  pi.on("thinking_level_select", (e, ctx) => {
    if (ctx.hasUI && ctx.model?.provider === "strata") remember(ctx.model.id, e.level);
  });
  pi.on("session_shutdown", () => {
    clearInterval(timer);
    timer = undefined;
  });
}
