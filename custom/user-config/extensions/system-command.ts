// system-command.ts — `/system` opens little-coder's AGENTS.md (the doctrine system prompt, in the installed npm
// package) in Notepad for editing. `npm root -g` locates the install, so it follows wherever little-coder lives.

import { execSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function systemCommand(pi: ExtensionAPI) {
	pi.registerCommand("system", {
		description: "Open little-coder's AGENTS.md (the system prompt) from the npm package in Notepad",
		handler: async (_args, ctx) => {
			let agents: string;
			try {
				agents = join(execSync("npm root -g", { encoding: "utf8" }).trim(), "little-coder", "AGENTS.md");
			} catch (e) {
				ctx.ui.notify(`system: npm root -g failed: ${(e as Error).message}`, "error");
				return;
			}
			if (!existsSync(agents)) {
				ctx.ui.notify(`system: not found: ${agents}`, "error");
				return;
			}
			spawn("notepad.exe", [agents], { detached: true, stdio: "ignore" }).unref();
			ctx.ui.notify(`Opened ${agents}`, "info");
		},
	});
}
