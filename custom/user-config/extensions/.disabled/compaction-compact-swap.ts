// compaction-compact-swap.ts — run context compaction's summarization call on
// the "compact" model (router id "minicpm", MiniCPM5-2B — same one
// dispatch-compact-swap.ts frees VRAM for) instead of whatever big/slow model
// the user is chatting on.
//
// Why NOT pi.setModel() here: AgentSession.compact()/_autoCompact() capture
// `this.model` into `requestModel` BEFORE emitting "session_before_compact"
// and awaiting it (dist/core/agent-session.js) — so swapping ctx.model inside
// this handler is always too late; the summarization call already has the old
// model. The only lever this hook actually has is its `compaction` return
// value: returning `{ compaction }` makes AgentSession use it verbatim and
// skip `_runDefaultCompaction` entirely. So this extension calls pi's own
// exported `compact()` directly, with the minicpm model, and hands back the
// result. The user's active chat model (ctx.model) is never touched — only
// the router's loaded weights are swapped for the duration of this one call,
// then swapped back so the user's next turn doesn't stall or fail.
//
// Independent of dispatch-compact-swap.ts (which swaps ctx.model for the
// `dispatch`/`review` tools' sub-agent fan-out — a different mechanism since
// those run as separate child processes, not this in-process hook).

import { appendFileSync } from "node:fs";
import { compact } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const PROVIDER = "llamacpp";
const COMPACT_MODEL_ID = "minicpm";
const ROUTER_BASE_URL = "http://127.0.0.1:8080";
const ROUTER_API_KEY = "test";
const MODEL_LOG = "C:\\Users\\henri\\AppData\\Roaming\\npm\\lc-model.log";
const TAG = "[compaction-compact-swap]";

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

// --models-max 1 evicts the previously-loaded model on every /models/load, so
// both the swap-in (before compact()) and the swap-back (after, to the user's
// actual chat model) must wait for the target to report "loaded" before
// proceeding, or the next request can hit a model mid-teardown.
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

export default function compactionCompactSwap(pi: ExtensionAPI) {
	pi.on("session_before_compact", async (event, ctx: ExtensionContext) => {
		const compactModel = ctx.modelRegistry.find(PROVIDER, COMPACT_MODEL_ID);
		const current = ctx.model;
		if (!compactModel) {
			logModel(`compaction (${event.reason}): compact model "${COMPACT_MODEL_ID}" not found in registry, using default path`);
			return undefined;
		}

		logModel(`compaction (${event.reason}): summarizing on ${COMPACT_MODEL_ID} (chat model stays ${current?.provider}/${current?.id})`);
		preloadOnRouter(COMPACT_MODEL_ID);
		await waitModelLoaded(COMPACT_MODEL_ID, 15000);

		try {
			const result = await compact(
				event.preparation,
				compactModel,
				ROUTER_API_KEY,
				undefined,
				event.customInstructions,
				event.signal,
			);
			notify(ctx, `compaction (${event.reason}) — summarized using ${COMPACT_MODEL_ID}`);
			return { compaction: result };
		} catch (e) {
			logModel(`compact() on ${COMPACT_MODEL_ID} failed: ${e}, falling back to default path`);
			notify(ctx, `compaction (${event.reason}) — ${COMPACT_MODEL_ID} summarization failed, using default model`, "warning");
			return undefined;
		} finally {
			// Restore whatever the user's chat model actually is on the router, so
			// their next turn isn't stuck waiting on a reload or hitting minicpm.
			if (current) {
				preloadOnRouter(current.id);
				await waitModelLoaded(current.id, 15000);
				logModel(`compaction (${event.reason}): router restored -> ${current.provider}/${current.id}`);
			}
		}
	});

	pi.on("session_compact", (event) => {
		logModel(`compaction (${event.reason}) done, fromExtension=${event.fromExtension}`);
	});
}
