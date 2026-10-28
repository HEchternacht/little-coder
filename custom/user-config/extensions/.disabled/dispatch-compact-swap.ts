// dispatch-compact-swap.ts — switch the active model to the "compact" model
// (the same small/fast model ~/.omp/plugins/omp-compact-swap uses, router id
// "minicpm", MiniCPM5-2B) specifically when the `dispatch` tool
// (.pi/extensions/subagent) or the `review` tool (.pi/extensions/subreviewer)
// fans out sub-coders/sub-reviewers, BEFORE any of them actually run —
// freeing the heavier model/VRAM for their concurrent use. Restores whatever
// model was active before once they finish.
//
// Scoped to `dispatch`/`review` ONLY, deliberately: an earlier version also
// swapped on any 2+ ordinary parallel tool calls in one assistant message
// (e.g. two parallel `websearch` calls), on the theory that any fan-out
// benefits from freeing VRAM the same way. It doesn't — those tools don't
// spawn their own model-backed child processes, so there's nothing for the
// swap to free, and it just adds a pointless model-swap round-trip (and the
// eviction race that comes with --models-max 1) to unrelated work. Only
// `dispatch` and `review` actually spawn N headless child little-coder
// processes that need a model of their own — detected on `tool_call` for
// toolName "dispatch" (field `tasks`) or "review" (field `files`) with more
// than 1 entry; `tool_call` fires before the tool's `execute()` runs, and
// `execute()` is what reads `ctx.model` to decide which model the children
// inherit, so swapping here is what actually makes the children run on
// minicpm. Restored on `tool_execution_end` for that same toolCallId.
//
// Like omp-compact-swap, this fires a /models/load at the router as an
// optimization and never awaits it: the router (--models-max 1) loads
// on-demand anyway when pi's next request names the model.

import { appendFileSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const PROVIDER = "llamacpp";
const COMPACT_MODEL_ID = "minicpm";
const ROUTER_BASE_URL = "http://127.0.0.1:8080";
const ROUTER_API_KEY = "test";
const STATUS_KEY = "dispatch-compact-swap";
const MODEL_LOG = "C:\\Users\\henri\\AppData\\Roaming\\npm\\lc-model.log";
const TAG = "[dispatch-compact-swap]";

function logModel(line: string): void {
	const full = `${new Date().toISOString()} ${line}`;
	try {
		appendFileSync(MODEL_LOG, `${full}\n`);
	} catch {
		// best-effort file logging only
	}
	console.error(`${TAG} ${line}`);
}

function notify(ctx: ExtensionContext, msg: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(`${TAG} ${msg}`, level);
}

function preloadOnRouter(modelId: string): void {
	fetch(`${ROUTER_BASE_URL}/v1/models/load`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${ROUTER_API_KEY}` },
		body: JSON.stringify({ model: modelId }),
	}).catch((e) => {
		logModel(`preload(${modelId}) fetch failed: ${e}`);
	});
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// POST /models/load just kicks off the load and returns immediately — it does
// not wait for it. With --models-max 1, every swap also evicts whichever
// model was previously resident, and letting the agent loop fire its next
// real completion request before that eviction/load has actually settled is
// what produced "500 proxy error: Failed to read connection" right after a
// dispatch's restore: the evicted model's connection can still be mid-read
// when it gets torn down. Polling /models and waiting for the target to
// report "loaded" (or timing out) before returning closes that window.
async function waitModelLoaded(modelId: string, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`${ROUTER_BASE_URL}/v1/models`, {
				headers: { authorization: `Bearer ${ROUTER_API_KEY}` },
			});
			if (res.ok) {
				const body = (await res.json()) as { data?: Array<{ id?: string; status?: { value?: string } }> };
				const entry = body.data?.find((m) => m.id === modelId);
				if (entry?.status?.value === "loaded") return;
			}
		} catch (e) {
			logModel(`waitModelLoaded(${modelId}) poll failed: ${e}`);
		}
		await sleep(150);
	}
	logModel(`waitModelLoaded(${modelId}): timed out after ${timeoutMs}ms, proceeding anyway`);
}

export default function dispatchCompactSwap(pi: ExtensionAPI) {
	let swapped = false;
	let swapOwner: "dispatchTool" | undefined;
	let previousModel: Model<Api> | undefined;
	// The model this session was actually on before any compact-swap ever
	// touched it. Captured on session_start/session change (whatever ctx.model
	// is at that point — the user's real pick). Used as the restore fallback
	// when swapToCompact's "already on compact" branch fires below: without
	// this, a session that starts (or drifts, e.g. a killed process leaving a
	// stale persisted default) already on the compact model can never restore,
	// because previousModel never gets set and swapped never becomes true.
	let sessionHomeModel: Model<Api> | undefined;
	let dispatchToolCallId: string | undefined;

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		sessionHomeModel = ctx.model;
	});

	async function swapToCompact(ctx: ExtensionContext, reason: string): Promise<boolean> {
		const current = ctx.model;
		const compact = ctx.modelRegistry.find(PROVIDER, COMPACT_MODEL_ID);
		if (!compact) {
			logModel(`${reason}: compact model "${COMPACT_MODEL_ID}" not found in registry, skipping swap`);
			return false;
		}
		if (!current) {
			logModel(`${reason}: ctx.model is undefined, skipping swap`);
			return false;
		}
		if (current.provider === PROVIDER && current.id === COMPACT_MODEL_ID) {
			if (sessionHomeModel && !(sessionHomeModel.provider === PROVIDER && sessionHomeModel.id === COMPACT_MODEL_ID)) {
				logModel(`${reason}: already on ${COMPACT_MODEL_ID}, arming restore to session home ${sessionHomeModel.provider}/${sessionHomeModel.id}`);
				previousModel = sessionHomeModel;
				return true;
			}
			logModel(`${reason}: already on ${COMPACT_MODEL_ID}, no-op`);
			return false;
		}

		previousModel = current;
		logModel(`${reason}: swap ${current.provider}/${current.id} -> ${COMPACT_MODEL_ID}`);
		preloadOnRouter(COMPACT_MODEL_ID);
		await waitModelLoaded(COMPACT_MODEL_ID, 15000);
		const ok = await pi.setModel(compact);
		logModel(`setModel(${COMPACT_MODEL_ID}) -> ${ok}`);
		if (ok) {
			ctx.ui.setStatus(STATUS_KEY, `${reason} -> ${COMPACT_MODEL_ID}`);
			notify(ctx, `${reason} — switched to ${COMPACT_MODEL_ID}`);
		} else {
			notify(ctx, `${reason} — setModel(${COMPACT_MODEL_ID}) returned false`, "warning");
		}
		return ok;
	}

	async function restoreFromCompact(ctx: ExtensionContext, reason: string): Promise<void> {
		const prev = previousModel;
		previousModel = undefined;
		ctx.ui.setStatus(STATUS_KEY, undefined);
		if (!prev) return;

		logModel(`${reason}: restore -> ${prev.provider}/${prev.id}`);
		preloadOnRouter(prev.id);
		await waitModelLoaded(prev.id, 15000);
		const ok = await pi.setModel(prev);
		logModel(`setModel(${prev.id}) -> ${ok}`);
		notify(ctx, `${reason} — restored ${prev.id}`);
	}

	// `dispatch`'s own `tasks` fan-out, or `review`'s `files` fan-out — the only triggers.

	pi.on("tool_call", async (event, ctx: ExtensionContext) => {
		if (event.toolName !== "dispatch" && event.toolName !== "review") return;
		const input = event.input as { tasks?: unknown[]; files?: unknown[] };
		const list = event.toolName === "dispatch" ? input?.tasks : input?.files;
		const count = Array.isArray(list) ? list.length : 1;
		logModel(
			`tool_call ${event.toolName}: ${count} item(s) ` +
				`[env: CONCURRENCY=${process.env.LITTLE_CODER_SUBCODER_CONCURRENCY ?? "<unset>"} ` +
				`PERMISSION_MODE=${process.env.LITTLE_CODER_PERMISSION_MODE ?? "<unset>"}]`,
		);
		if (count < 2 || swapped) return;

		const ok = await swapToCompact(ctx, `${event.toolName} (${count} ${event.toolName === "dispatch" ? "sub-coders" : "sub-reviewers"})`);
		if (ok) {
			swapped = true;
			swapOwner = "dispatchTool";
			dispatchToolCallId = event.toolCallId;
		}
	});

	pi.on("tool_execution_end", async (event, ctx: ExtensionContext) => {
		if (swapOwner !== "dispatchTool" || event.toolCallId !== dispatchToolCallId) return;

		swapped = false;
		swapOwner = undefined;
		dispatchToolCallId = undefined;
		await restoreFromCompact(ctx, "dispatch sub-coders done");
	});
}
