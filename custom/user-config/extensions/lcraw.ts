// lcraw.ts — `/lcraw`: dump the FULL current little-coder session to Notepad for audit — the assembled system
// prompt (AGENTS.md doctrine + skills + per-tool guidance), every active tool's schema as the model may call it,
// and the whole resolved conversation (user/assistant/tool-result messages, verbatim). Unlike `/raw` (which reads
// the Strata server's last single request), this is little-coder's own view and works with any provider.

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildSessionContext, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";

const OUT = join(homedir(), ".config", "little-coder", "lcraw-last.txt");

function renderContent(content: unknown): string {
	if (content == null) return "";
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return JSON.stringify(content, null, 2);
	return content
		.map((b: any) => {
			if (b?.type === "text" && typeof b.text === "string") return b.text;
			if (b?.type === "thinking" && typeof b.thinking === "string") return `[thinking]\n${b.thinking}`;
			return JSON.stringify(b, null, 2);
		})
		.join("\n");
}

export default function lcraw(pi: ExtensionAPI) {
	pi.registerCommand("lcraw", {
		description: "Dump the session (system prompt, tool schemas, messages) to Notepad for audit. `/lcraw full` dumps every entry incl. pre-compaction history.",
		handler: async (args, ctx) => {
			const full = (args ?? "").trim().toLowerCase() === "full";
			const out: string[] = [];
			const bar = (t: string) => `\n\n===== ${t} =====\n`;

			out.push(`little-coder session audit — ${new Date().toLocaleString()}`);
			out.push(`mode: ${full ? "FULL (all entries, compaction-summarized history included verbatim)" : "active (compaction-collapsed view the model sees now)"}`);
			out.push(`cwd: ${ctx.cwd}`);
			out.push(`model: ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "(none)"}`);

			out.push(bar("SYSTEM PROMPT — instructions the model always sees (AGENTS.md + skills + tool guidance)"));
			out.push(ctx.getSystemPrompt());

			const active = new Set(pi.getActiveTools());
			const tools = pi.getAllTools().filter((t) => active.has(t.name));
			out.push(bar(`TOOLS — ${tools.length} the model may call (name, description, parameter schema)`));
			for (const t of tools) {
				out.push(JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }, null, 2));
				out.push("");
			}

			let messages: any[] = [];
			try {
				messages = full
					? ctx.sessionManager.getEntries().flatMap(sessionEntryToContextMessages)
					: buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).messages;
			} catch (e) {
				out.push(`(could not resolve messages: ${(e as Error).message})`);
			}
			out.push(bar(`CONVERSATION — ${messages.length} messages, oldest first, verbatim${full ? " (FULL: every entry, pre-compaction included)" : ""}`));
			messages.forEach((m, i) => {
				out.push(`\n--- [${i}] ${m.role ?? m.type ?? "?"} ---`);
				out.push(renderContent(m.content));
			});

			const text = out.join("\n").replace(/\r?\n/g, "\r\n"); // CRLF for Notepad
			try {
				writeFileSync(OUT, text);
			} catch (e) {
				ctx.ui.notify(`lcraw: write failed: ${(e as Error).message}`, "error");
				return;
			}
			spawn("notepad.exe", [OUT], { detached: true, stdio: "ignore" }).unref();
			ctx.ui.notify(`lcraw${full ? " full" : ""}: ${messages.length} msgs, ${tools.length} tools, system prompt -> ${OUT}`, "info");
		},
	});
}
