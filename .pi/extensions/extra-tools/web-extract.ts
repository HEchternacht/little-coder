// Clean-content fetch: GitHub→raw, PDF→text, HTML→readable markdown.
// Keeps webfetch output signal-dense instead of dumping nav chrome or PDF bytes.
//
// websearch / webfetch(prompt) run a provider CASCADE: each provider in the
// configured order is tried; on any failure (no key, 429, quota, timeout, bad
// reply) the next one runs. Failures go to web.log, never into the tool result.
// Order + keys live in web.json (agent config dir); `/web-setup` edits them.

import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, appendFileSync } from "node:fs";

const UA = "little-coder/0.1";
const TIMEOUT_MS = 30_000;
const LLM_TIMEOUT_MS = 90_000; // remote summarizer LLMs / research-style answer APIs
const STRATA_TIMEOUT_MS = 240_000; // local model: prefill + generation is slow on small/offloaded GPUs
const MAX_CHARS = 40_000;
const PAGE_CHARS = 16_000; // cap page text fed to a summarizer LLM to bound prefill
const RAW_CHARS = 12_000; // cap raw search results fed to a summarizer LLM

// ── config ──────────────────────────────────────────────────────────────
// Answer providers (native search+answer and/or fetch+prompt APIs):
//   exa tavily brave linkup parallel perplexity gemini jina kagi firecrawl
// Summarizer LLMs (any OpenAI-compatible endpoint, entries of `llm`): raw search
// results / the cleaned page + the question → answer. Presets below; add more.
// "raw" = no LLM: raw results (rawSearchOrder) / cleaned page (pageOrder).
export const SEARCH_ORDER = [
  "exa", "tavily", "brave", "linkup", "parallel", "perplexity", "gemini", "kagi", "jina",
  "groq", "cerebras", "geminiLlm", "mistral", "openrouter", "github", "nvidia", "huggingface", "sambanova",
  "strata", "raw",
];
export const FETCH_ORDER = [
  "exa", "gemini", "firecrawl", "parallel", "tavily",
  "groq", "cerebras", "geminiLlm", "mistral", "openrouter", "github", "nvidia", "huggingface", "sambanova",
  "strata", "raw",
];
export const RAW_SEARCH_ORDER = ["exa", "tavily", "brave", "serper", "jina", "firecrawl", "linkup", "searxng", "ddg"];
export const PAGE_ORDER = ["local", "jina", "firecrawl", "linkup"];
export const LLM_PRESETS: Record<string, { baseUrl: string; model: string }> = {
  groq: { baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" },
  cerebras: { baseUrl: "https://api.cerebras.ai/v1", model: "gpt-oss-120b" },
  geminiLlm: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.5-flash-lite" },
  mistral: { baseUrl: "https://api.mistral.ai/v1", model: "mistral-small-latest" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", model: "openrouter/free" },
  github: { baseUrl: "https://models.github.ai/inference", model: "openai/gpt-4.1-mini" },
  nvidia: { baseUrl: "https://integrate.api.nvidia.com/v1", model: "meta/llama-3.3-70b-instruct" },
  huggingface: { baseUrl: "https://router.huggingface.co/v1", model: "meta-llama/Llama-3.3-70B-Instruct" },
  sambanova: { baseUrl: "https://api.sambanova.ai/v1", model: "Meta-Llama-3.3-70B-Instruct" },
  strata: { baseUrl: "http://127.0.0.1:8080/v1", model: "qwen3.8-flash-next-coder-iq1_m" },
};
export const KEY_NAMES = [
  "exa", "tavily", "brave", "braveSearch", "linkup", "parallel", "perplexity", "gemini", "jina", "kagi",
  "firecrawl", "serper", ...Object.keys(LLM_PRESETS).filter((n) => n !== "strata"),
];

interface LlmCfg { baseUrl: string; model: string; apiKey?: string }
interface WebConfig {
  keys: Record<string, string | undefined>;
  searchOrder: string[];
  fetchOrder: string[];
  rawSearchOrder: string[];
  pageOrder: string[];
  llm: Record<string, LlmCfg>;
  geminiModel: string;
  searxngUrl?: string;
}

const CONFIG_DIR = process.env.LITTLE_CODER_CONFIG_DIR || join(homedir(), ".config", "little-coder", "agent");

// Placeholder keys ("YOUR_..."), empty strings and missing keys all mean "skip this provider".
function realKey(k: unknown): string | undefined {
  return typeof k === "string" && k.trim() && !/^YOUR_/i.test(k.trim()) ? k.trim() : undefined;
}

// Strata's OpenAI endpoint requires an api key (the run-*-key.bat launchers pass --api-key).
// Read it from little-coder's auth.json (first api_key entry) unless web.json overrides it.
function loadAuthKey(base: string): string | undefined {
  try {
    const auth = JSON.parse(readFileSync(join(base, "auth.json"), "utf-8"));
    for (const v of Object.values(auth) as any[]) {
      if (v?.type === "api_key" && typeof v.key === "string" && v.key) return v.key;
    }
  } catch {
    /* no auth.json */
  }
  return undefined;
}

function list(v: unknown, def: string[]): string[] {
  return Array.isArray(v) && v.length ? v.filter((x) => typeof x === "string") : def;
}

function loadWebConfig(): WebConfig {
  let cfg: any = {};
  try {
    cfg = JSON.parse(readFileSync(join(CONFIG_DIR, "web.json"), "utf-8"));
  } catch {
    // no config file: defaults, env keys
  }
  const keys: Record<string, string | undefined> = {};
  for (const n of KEY_NAMES) {
    keys[n] = realKey(cfg?.keys?.[n]) ?? realKey(process.env[`${n.replace(/([A-Z])/g, "_$1").toUpperCase()}_API_KEY`]);
  }
  keys.exa ??= realKey(cfg?.exaApiKey); // pre-cascade web.json field
  keys.braveSearch ??= keys.brave; // one Brave key may cover both plans
  keys.geminiLlm ??= keys.gemini; // same Google AI Studio key

  // Old single-provider setting: move it to the front of both orders.
  let searchOrder = list(cfg?.searchOrder, SEARCH_ORDER);
  let fetchOrder = list(cfg?.fetchOrder, FETCH_ORDER);
  if (!cfg?.searchOrder && typeof cfg?.provider === "string") {
    const p = cfg.provider === "ddg" ? "raw" : cfg.provider;
    searchOrder = [p, ...searchOrder.filter((x) => x !== p)];
    fetchOrder = [p, ...fetchOrder.filter((x) => x !== p)];
  }

  const llm: Record<string, LlmCfg> = {};
  for (const [n, p] of Object.entries(LLM_PRESETS)) llm[n] = { ...p, apiKey: keys[n] };
  for (const [n, p] of Object.entries((cfg?.llm ?? {}) as Record<string, any>)) {
    llm[n] = {
      baseUrl: (typeof p?.baseUrl === "string" && p.baseUrl.trim()) || llm[n]?.baseUrl || "",
      model: (typeof p?.model === "string" && p.model.trim()) || llm[n]?.model || "",
      apiKey: realKey(p?.apiKey) ?? llm[n]?.apiKey,
    };
  }
  // pre-cascade `strata` block
  if (cfg?.strata) {
    if (typeof cfg.strata.baseUrl === "string" && cfg.strata.baseUrl.trim()) llm.strata.baseUrl = cfg.strata.baseUrl.trim();
    if (typeof cfg.strata.model === "string" && cfg.strata.model.trim()) llm.strata.model = cfg.strata.model.trim();
    llm.strata.apiKey = realKey(cfg.strata.apiKey) ?? llm.strata.apiKey;
  }
  llm.strata.apiKey ??= loadAuthKey(CONFIG_DIR);

  return {
    keys,
    searchOrder,
    fetchOrder,
    rawSearchOrder: list(cfg?.rawSearchOrder, RAW_SEARCH_ORDER),
    pageOrder: list(cfg?.pageOrder, PAGE_ORDER),
    llm,
    geminiModel: (typeof cfg?.geminiModel === "string" && cfg.geminiModel.trim()) || "gemini-2.5-flash",
    searxngUrl: typeof cfg?.searxngUrl === "string" && cfg.searxngUrl.trim() ? cfg.searxngUrl.trim() : undefined,
  };
}

// ── cascade plumbing ────────────────────────────────────────────────────
class Skip extends Error {} // provider not configured: silent, not logged

function logFail(kind: string, name: string, e: unknown) {
  if (e instanceof Skip) return;
  try {
    appendFileSync(join(CONFIG_DIR, "web.log"), `${new Date().toISOString()} ${kind} ${name}: ${(e as Error)?.message ?? e}\n`);
  } catch {
    /* logging must never break the tool */
  }
}

function need(key: string | undefined): string {
  if (!key) throw new Skip();
  return key;
}

async function postJson(url: string, headers: Record<string, string>, body: unknown, timeout = TIMEOUT_MS): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  return res.json();
}

async function getJson(url: string, headers: Record<string, string>): Promise<any> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  return res.json();
}

function nonEmpty(s: unknown, what: string): string {
  const t = typeof s === "string" ? s.trim() : "";
  if (!t) throw new Error(`${what} returned nothing`);
  return t;
}

function withSources(answer: string, src: Array<{ title?: string; url?: string }>): string {
  const lines = src.filter((s) => s?.url).slice(0, 10).map((s, i) => `[${i + 1}] ${s.title || s.url}\n${s.url}`);
  return lines.length ? `${answer}\n\n## Sources\n${lines.join("\n")}` : answer;
}

// Stream a chat completion from an OpenAI-compatible endpoint. onText gets the
// whole answer so far. Strata: thinking OFF, and the summarizer runs as its own
// conversation (fixed system prompt → distinct cache prefix), so Strata parks/
// restores the main coding conversation when started with --conversation-cache-slots >= 2.
async function llmChat(name: string, llm: LlmCfg | undefined, system: string, user: string, onText?: (t: string) => void): Promise<string> {
  if (!llm?.baseUrl || !llm.model) throw new Skip();
  const local = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(llm.baseUrl); // local servers need no key
  if (!local && !llm.apiKey) throw new Skip();
  const res = await fetch(`${llm.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(llm.apiKey ? { Authorization: `Bearer ${llm.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: llm.model,
      stream: true,
      temperature: 0.3,
      max_tokens: name === "strata" ? 1200 : 4096, // remote models may reason first; the budget covers thinking + answer
      ...(name === "strata" ? { reasoning: false, chat_template_kwargs: { enable_thinking: false } } : {}), // Strata: thinking off (server.py:4682)
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
    signal: AbortSignal.timeout(local ? STRATA_TIMEOUT_MS : LLM_TIMEOUT_MS),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const data = t.slice(5).trim();
      if (data === "[DONE]") continue;
      try {
        // The answer streams as delta.content; thinking (delta.reasoning_content /
        // delta.reasoning) is dropped.
        const delta = JSON.parse(data)?.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta) {
          out += delta;
          onText?.(out);
        }
      } catch {
        // ignore keep-alive / non-JSON lines
      }
    }
  }
  out = out.trim();
  if (!out) throw new Error("no answer content");
  return out;
}

async function httpGet(url: string, accept?: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, {
      headers: accept ? { "User-Agent": UA, Accept: accept } : { "User-Agent": UA },
      redirect: "follow",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

// github.com/{o}/{r}[/] → README via raw API; /blob/{ref}/{path} → raw file.
function githubRaw(url: string): { url: string; accept?: string } | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.hostname !== "github.com") return undefined;
  const p = u.pathname.replace(/^\/+|\/+$/g, "").split("/");
  if (p.length === 2) {
    return { url: `https://api.github.com/repos/${p[0]}/${p[1]}/readme`, accept: "application/vnd.github.raw+json" };
  }
  if (p.length >= 4 && p[2] === "blob") {
    return { url: `https://raw.githubusercontent.com/${p[0]}/${p[1]}/${p.slice(3).join("/")}` };
  }
  return undefined; // issues/PRs/tree → fall through to readable HTML
}

async function pdfToText(buf: ArrayBuffer): Promise<string> {
  const { getDocumentProxy, extractText } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  const { text } = await extractText(pdf, { mergePages: true });
  return text;
}

async function htmlToMarkdown(html: string): Promise<string> {
  try {
    const { parseHTML } = await import("linkedom");
    const { Readability } = await import("@mozilla/readability");
    const { default: TurndownService } = await import("turndown");
    const { document } = parseHTML(html);
    const article = new Readability(document as any).parse();
    const body = article?.content;
    if (body) {
      const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
      const md = td.turndown(body).trim();
      const title = article?.title ? `# ${article.title}\n\n` : "";
      if (md) return title + md;
    }
  } catch {
    // fall through to crude strip
  }
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function fetchClean(url: string): Promise<string> {
  const gh = githubRaw(url);
  const target = gh?.url ?? url;
  const res = await httpGet(target, gh?.accept);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);

  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const isPdf = ct.includes("pdf") || target.toLowerCase().endsWith(".pdf");

  let text: string;
  if (isPdf) {
    text = await pdfToText(await res.arrayBuffer());
  } else if (ct.includes("html")) {
    text = await htmlToMarkdown(await res.text());
  } else {
    text = await res.text(); // raw markdown (github), json, plain text
  }

  text = text.trim();
  if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS) + `\n\n[truncated at ${MAX_CHARS} chars]`;
  return text;
}

// ── raw page sources (pageOrder): text a summarizer LLM answers from ──────
const pageSources: Record<string, (url: string, cfg: WebConfig) => Promise<string>> = {
  local: (url) => fetchClean(url),
  // Jina Reader renders JS pages; works keyless (low rate limit), a key raises it.
  jina: async (url, cfg) => {
    const res = await fetch(`https://r.jina.ai/${url}`, {
      headers: { Accept: "text/plain", ...(cfg.keys.jina ? { Authorization: `Bearer ${cfg.keys.jina}` } : {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    return nonEmpty(await res.text(), "jina reader");
  },
  firecrawl: async (url, cfg) => {
    const d = await postJson("https://api.firecrawl.dev/v2/scrape", { Authorization: `Bearer ${need(cfg.keys.firecrawl)}` },
      { url, formats: ["markdown"], onlyMainContent: true });
    return nonEmpty(d?.data?.markdown, "firecrawl scrape");
  },
  linkup: async (url, cfg) => {
    const d = await postJson("https://api.linkup.so/v1/fetch", { Authorization: `Bearer ${need(cfg.keys.linkup)}` }, { url });
    return nonEmpty(d?.markdown, "linkup fetch");
  },
};

// First page source that works, memoized per tool call (several summarizers share it).
function pageGetter(url: string, cfg: WebConfig, used: { name?: string }): () => Promise<string> {
  let p: Promise<string> | undefined;
  return () =>
    (p ??= (async () => {
      for (const n of cfg.pageOrder) {
        const src = pageSources[n];
        if (!src) continue;
        try {
          const text = await src(url, cfg);
          used.name = n;
          return text;
        } catch (e) {
          logFail("page", n, e);
        }
      }
      throw new Error("no page source worked");
    })());
}

// ── raw search sources (rawSearchOrder): ranked results, no LLM ───────────
type Hit = { title?: string; url?: string; text?: string };
function fmtHits(hits: Hit[]): string {
  if (!hits.length) throw new Error("no results");
  return hits
    .slice(0, 8)
    .map((r) => `**${r.title || r.url}**\n${r.url}\n${(r.text || "").replace(/\s+/g, " ").trim().slice(0, 500)}`)
    .join("\n\n");
}

async function ddgSearch(query: string): Promise<string> {
  const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible)" },
    redirect: "follow",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.text();
  const titleRe = /class="result__title"[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snippetRe = /class="result__snippet"[^>]*>([\s\S]*?)<\/div>/g;
  const titles: Array<{ link: string; title: string }> = [];
  const snippets: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = titleRe.exec(body)) && titles.length < 8) titles.push({ link: m[1], title: m[2].replace(/<[^>]+>/g, "").trim() });
  while ((m = snippetRe.exec(body)) && snippets.length < 8) snippets.push(m[1].replace(/<[^>]+>/g, "").trim());
  return fmtHits(titles.map((t, i) => ({ title: t.title, url: t.link, text: snippets[i] })));
}

const rawSearchSources: Record<string, (q: string, cfg: WebConfig) => Promise<string>> = {
  exa: async (q, cfg) => {
    const d = await postJson("https://api.exa.ai/search", { "x-api-key": need(cfg.keys.exa) },
      { query: q, numResults: 8, contents: { text: { maxCharacters: 500 } } });
    return fmtHits((d?.results ?? []).map((r: any) => ({ title: r.title, url: r.url, text: r.text })));
  },
  tavily: async (q, cfg) => {
    const d = await postJson("https://api.tavily.com/search", { Authorization: `Bearer ${need(cfg.keys.tavily)}` }, { query: q, max_results: 8 });
    return fmtHits((d?.results ?? []).map((r: any) => ({ title: r.title, url: r.url, text: r.content })));
  },
  brave: async (q, cfg) => {
    const d = await getJson(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=8`,
      { Accept: "application/json", "X-Subscription-Token": need(cfg.keys.braveSearch) });
    return fmtHits((d?.web?.results ?? []).map((r: any) => ({ title: r.title, url: r.url, text: r.description?.replace(/<[^>]+>/g, "") })));
  },
  serper: async (q, cfg) => {
    const d = await postJson("https://google.serper.dev/search", { "X-API-KEY": need(cfg.keys.serper) }, { q, num: 8 });
    return fmtHits((d?.organic ?? []).map((r: any) => ({ title: r.title, url: r.link, text: r.snippet })));
  },
  jina: async (q, cfg) => {
    const d = await getJson(`https://s.jina.ai/?q=${encodeURIComponent(q)}`,
      { Accept: "application/json", "X-Respond-With": "no-content", Authorization: `Bearer ${need(cfg.keys.jina)}` });
    return fmtHits((d?.data ?? []).map((r: any) => ({ title: r.title, url: r.url, text: r.description || r.content })));
  },
  firecrawl: async (q, cfg) => {
    const d = await postJson("https://api.firecrawl.dev/v2/search", { Authorization: `Bearer ${need(cfg.keys.firecrawl)}` }, { query: q, limit: 8 });
    const web = Array.isArray(d?.data) ? d.data : d?.data?.web ?? [];
    return fmtHits(web.map((r: any) => ({ title: r.title, url: r.url, text: r.description })));
  },
  linkup: async (q, cfg) => {
    const d = await postJson("https://api.linkup.so/v1/search", { Authorization: `Bearer ${need(cfg.keys.linkup)}` },
      { q, depth: "fast", outputType: "searchResults", maxResults: 8 });
    return fmtHits((d?.results ?? []).map((r: any) => ({ title: r.name, url: r.url, text: r.content })));
  },
  // Self-hosted SearXNG (enable JSON output in its settings.yml); keyless.
  searxng: async (q, cfg) => {
    if (!cfg.searxngUrl) throw new Skip();
    const d = await getJson(`${cfg.searxngUrl.replace(/\/+$/, "")}/search?q=${encodeURIComponent(q)}&format=json`, { Accept: "application/json" });
    return fmtHits((d?.results ?? []).map((r: any) => ({ title: r.title, url: r.url, text: r.content })));
  },
  ddg: (q) => ddgSearch(q),
};

// First raw source that works, memoized per tool call.
function rawGetter(query: string, cfg: WebConfig, used: { name?: string }): () => Promise<string> {
  let p: Promise<string> | undefined;
  return () =>
    (p ??= (async () => {
      for (const n of cfg.rawSearchOrder) {
        const src = rawSearchSources[n];
        if (!src) continue;
        try {
          const text = await src(query, cfg);
          used.name = n;
          return text;
        } catch (e) {
          logFail("raw", n, e);
        }
      }
      throw new Error("no raw search source worked");
    })());
}

// ── search+answer providers ────────────────────────────────────────────────
const SEARCH_SYS = "You answer a query using only the web search results below. Direct answer only, cite result titles/URLs where useful. No preamble, no postamble.";
const FETCH_SYS = "You answer a question about a web page using only the page content below. Direct answer only, grounded in the page. No preamble, no postamble.";

function geminiText(d: any): { text: string; src: Hit[] } {
  const c = d?.candidates?.[0];
  const text = nonEmpty((c?.content?.parts ?? []).map((p: any) => p?.text ?? "").join(""), "gemini");
  const src = (c?.groundingMetadata?.groundingChunks ?? []).map((g: any) => ({ title: g?.web?.title, url: g?.web?.uri }));
  return { text, src };
}

function parallelText(d: any): string {
  if (typeof d?.output_text === "string" && d.output_text.trim()) return d.output_text.trim();
  const parts = (d?.output ?? [])
    .filter((o: any) => o?.type === "message")
    .flatMap((o: any) => o?.content ?? [])
    .map((c: any) => c?.text ?? "");
  return nonEmpty(parts.join(""), "parallel");
}

type SearchFn = (q: string, cfg: WebConfig, raw: () => Promise<string>, onText?: (t: string) => void) => Promise<string>;
const searchProviders: Record<string, SearchFn> = {
  exa: async (q, cfg) => {
    const d = await postJson("https://api.exa.ai/answer", { "x-api-key": need(cfg.keys.exa) }, { query: q, text: false });
    return withSources(nonEmpty(d?.answer, "exa answer"), d?.citations ?? []);
  },
  tavily: async (q, cfg) => {
    const d = await postJson("https://api.tavily.com/search", { Authorization: `Bearer ${need(cfg.keys.tavily)}` },
      { query: q, include_answer: "advanced", max_results: 6 });
    return withSources(nonEmpty(d?.answer, "tavily answer"), d?.results ?? []);
  },
  // Brave Answers plan (OpenAI-style, model "brave").
  brave: async (q, cfg) => {
    const d = await postJson("https://api.search.brave.com/res/v1/chat/completions", { "x-subscription-token": need(cfg.keys.brave) },
      { model: "brave", stream: false, messages: [{ role: "user", content: q }] }, LLM_TIMEOUT_MS);
    return nonEmpty(d?.choices?.[0]?.message?.content, "brave answer");
  },
  linkup: async (q, cfg) => {
    const d = await postJson("https://api.linkup.so/v1/search", { Authorization: `Bearer ${need(cfg.keys.linkup)}` },
      { q, depth: "standard", outputType: "sourcedAnswer" }, LLM_TIMEOUT_MS);
    return withSources(nonEmpty(d?.answer, "linkup answer"), (d?.sources ?? []).map((s: any) => ({ title: s.name, url: s.url })));
  },
  parallel: async (q, cfg) => {
    const d = await postJson("https://api.parallel.ai/v1/responses", { Authorization: `Bearer ${need(cfg.keys.parallel)}` },
      { model: "parallel", input: q, reasoning: { effort: "low" } }, LLM_TIMEOUT_MS);
    return parallelText(d);
  },
  perplexity: async (q, cfg) => {
    const d = await postJson("https://api.perplexity.ai/chat/completions", { Authorization: `Bearer ${need(cfg.keys.perplexity)}` },
      { model: "sonar", messages: [{ role: "system", content: "Be precise and concise." }, { role: "user", content: q }] }, LLM_TIMEOUT_MS);
    const src: Hit[] = d?.search_results ?? (d?.citations ?? []).map((u: string) => ({ url: u }));
    return withSources(nonEmpty(d?.choices?.[0]?.message?.content, "perplexity"), src);
  },
  // Gemini + Google Search grounding.
  gemini: async (q, cfg) => {
    const d = await postJson(`https://generativelanguage.googleapis.com/v1beta/models/${cfg.geminiModel}:generateContent`,
      { "x-goog-api-key": need(cfg.keys.gemini) },
      { contents: [{ parts: [{ text: q }] }], tools: [{ google_search: {} }] }, LLM_TIMEOUT_MS);
    const { text, src } = geminiText(d);
    return withSources(text, src);
  },
  kagi: async (q, cfg) => {
    const d = await postJson("https://kagi.com/api/v0/fastgpt", { Authorization: `Bot ${need(cfg.keys.kagi)}` }, { query: q }, LLM_TIMEOUT_MS);
    return withSources(nonEmpty(d?.data?.output, "kagi fastgpt"), d?.data?.references ?? []);
  },
  // Jina DeepSearch (searches + reads pages, slow).
  jina: async (q, cfg) => {
    const d = await postJson("https://deepsearch.jina.ai/v1/chat/completions", { Authorization: `Bearer ${need(cfg.keys.jina)}` },
      { model: "jina-deepsearch-v1", stream: false, reasoning_effort: "low", messages: [{ role: "user", content: q }] }, LLM_TIMEOUT_MS);
    return nonEmpty(d?.choices?.[0]?.message?.content, "jina deepsearch");
  },
  raw: (_q, _cfg, raw) => raw(),
};

// ── fetch+prompt providers ─────────────────────────────────────────────────
type FetchFn = (url: string, q: string, cfg: WebConfig, page: () => Promise<string>, onText?: (t: string) => void) => Promise<string>;
const fetchProviders: Record<string, FetchFn> = {
  exa: async (url, q, cfg) => {
    // Force a tight answer: no preamble/postamble cuts fluff and helps stay under Exa's length cap.
    const d = await postJson("https://api.exa.ai/contents", { "x-api-key": need(cfg.keys.exa) },
      { urls: [url], summary: { query: `${q}\n\nNo preamble, no postamble, direct answer only.` } });
    const summary = nonEmpty(d?.results?.[0]?.summary, "exa summary");
    // Exa caps summary output (~2.9K chars) and cuts mid-sentence on demanding
    // prompts. When that happens, tell the caller the answer is partial and how
    // to get the whole page: call webfetch again on the same url without `prompt`.
    const truncated = summary.length >= 2400 && !/[.!?)\]"'’]$/.test(summary);
    if (truncated) {
      return `${summary}\n\n[Summary hit its length cap and was cut off. For the full page, call webfetch again with the same url and no \`prompt\` argument.]`;
    }
    return summary;
  },
  // Gemini URL context tool: the model reads the page itself.
  gemini: async (url, q, cfg) => {
    const d = await postJson(`https://generativelanguage.googleapis.com/v1beta/models/${cfg.geminiModel}:generateContent`,
      { "x-goog-api-key": need(cfg.keys.gemini) },
      { contents: [{ parts: [{ text: `${FETCH_SYS}\n\nURL: ${url}\n\nQuestion: ${q}` }] }], tools: [{ url_context: {} }] }, LLM_TIMEOUT_MS);
    return geminiText(d).text;
  },
  // Firecrawl scrape with LLM JSON extraction.
  firecrawl: async (url, q, cfg) => {
    const d = await postJson("https://api.firecrawl.dev/v2/scrape", { Authorization: `Bearer ${need(cfg.keys.firecrawl)}` }, {
      url,
      onlyMainContent: true,
      formats: [{ type: "json", prompt: `Answer from the page: ${q}`, schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] } }],
    }, LLM_TIMEOUT_MS);
    return nonEmpty(d?.data?.json?.answer, "firecrawl json");
  },
  parallel: async (url, q, cfg) => {
    const d = await postJson("https://api.parallel.ai/v1/responses", { Authorization: `Bearer ${need(cfg.keys.parallel)}` },
      { model: "parallel", input: `Read ${url} and answer using that page only: ${q}`, reasoning: { effort: "low" } }, LLM_TIMEOUT_MS);
    return parallelText(d);
  },
  // Tavily extract: page chunks ranked by the question (excerpts, not a written answer).
  tavily: async (url, q, cfg) => {
    const d = await postJson("https://api.tavily.com/extract", { Authorization: `Bearer ${need(cfg.keys.tavily)}` },
      { urls: [url], query: q, chunks_per_source: 5 });
    return `Excerpts of ${url} most relevant to the question:\n\n${nonEmpty(d?.results?.[0]?.raw_content, "tavily extract")}`;
  },
  raw: (_url, _q, _cfg, page) => page(),
};

// ── entry points ─────────────────────────────────────────────────────────
// Last resort when every provider failed: still say something short, never a stack of errors.
const ALL_FAILED = "No web result: every configured provider failed (details in web.log).";

// webfetch entry. No prompt: cleaned page (pageOrder). With prompt: fetchOrder cascade;
// names in `llm` answer from the cleaned page. onText gets the streamed answer so far;
// onProvider names the provider being tried, then the one that answered (UI only).
export async function fetchWeb(
  url: string,
  prompt?: string,
  onText?: (t: string) => void,
  onProvider?: (label: string) => void,
): Promise<string> {
  const cfg = loadWebConfig();
  const used: { name?: string } = {};
  const page = pageGetter(url, cfg, used);
  const rawPage = async () => {
    try {
      const text = capped(await page());
      onProvider?.(`page ${used.name}`);
      return text;
    } catch {
      onProvider?.("none");
      return ALL_FAILED;
    }
  };
  const q = prompt?.trim();
  if (!q) return rawPage();
  for (const n of cfg.fetchOrder) {
    try {
      const fn = fetchProviders[n];
      if (fn) {
        onProvider?.(`${n}…`);
        const out = await fn(url, q, cfg, page, onText);
        onProvider?.(n === "raw" ? `page ${used.name}` : n);
        return out;
      }
      if (cfg.llm[n]) {
        onProvider?.(`${n}…`);
        const text = (await page()).slice(0, PAGE_CHARS);
        const out = await llmChat(n, cfg.llm[n], FETCH_SYS, `Question: ${q}\n\nPage content:\n${text}`, onText);
        onProvider?.(`${n} (page ${used.name})`);
        return out;
      }
    } catch (e) {
      logFail("fetch", n, e);
    }
  }
  return rawPage();
}

// websearch entry. searchOrder cascade; names in `llm` summarize raw results
// (rawSearchOrder). onText gets the streamed answer so far; onProvider names the
// provider being tried, then the one that answered (UI only).
export async function webSearch(query: string, onText?: (t: string) => void, onProvider?: (label: string) => void): Promise<string> {
  const cfg = loadWebConfig();
  const used: { name?: string } = {};
  const raw = rawGetter(query, cfg, used);
  for (const n of cfg.searchOrder) {
    try {
      const fn = searchProviders[n];
      if (fn) {
        onProvider?.(`${n}…`);
        const out = await fn(query, cfg, raw, onText);
        onProvider?.(n === "raw" ? `raw ${used.name}` : n);
        return out;
      }
      if (cfg.llm[n]) {
        onProvider?.(`${n}…`);
        const results = (await raw()).slice(0, RAW_CHARS);
        const out = await llmChat(n, cfg.llm[n], SEARCH_SYS, `Query: ${query}\n\nSearch results:\n${results}`, onText);
        onProvider?.(`${n} (results ${used.name})`);
        return out;
      }
    } catch (e) {
      logFail("search", n, e);
    }
  }
  try {
    const out = await raw();
    onProvider?.(`raw ${used.name}`);
    return out;
  } catch {
    onProvider?.("none");
    return "No results found";
  }
}

function capped(text: string): string {
  return text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) + `\n\n[truncated at ${MAX_CHARS} chars]` : text;
}
