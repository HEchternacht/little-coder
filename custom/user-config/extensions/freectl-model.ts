// freectl-model.ts — show which upstream model actually answered when chatting on the
// freectl router (scripts/freectl in the llama.cpp fork). freectl's `default` cascades over
// many free models; it puts the answering model's id in the standard `model` field of every
// response, which pi stores as the assistant message's `responseModel`. This extension puts
// that id in the footer status while the reply streams, and clears it on a model switch.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const PROVIDER = "freectl";
const STATUS_KEY = "freectl-model";

export default function freectlModel(pi: ExtensionAPI) {
	let shown: string | undefined;

	const show = (message: unknown, ctx: ExtensionContext) => {
		const m = message as { role?: string; provider?: string; responseModel?: string };
		if (m?.role !== "assistant" || !m.provider?.startsWith(PROVIDER) || !m.responseModel || m.responseModel === shown) return;
		shown = m.responseModel;
		ctx.ui.setStatus(STATUS_KEY, `via ${shown}`);
	};

	pi.on("message_update", (event, ctx) => show(event.message, ctx));
	pi.on("message_end", (event, ctx) => show(event.message, ctx));
	pi.on("model_select", (event, ctx) => {
		if (!event.model.provider.startsWith(PROVIDER)) {
			shown = undefined;
			ctx.ui.setStatus(STATUS_KEY, undefined);
		}
	});
}
