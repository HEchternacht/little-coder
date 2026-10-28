// raw-command.ts — `/raw` opens the last request the Strata server answered, unparsed, in Notepad: the prompt
// exactly as the model saw it (chat template, tool-call XML, special tokens) and the model's text before the
// server's tool-call / thinking parsers touched it. The server writes it when started with STRATA_RAW_LOG set
// (the run-*-key.bat launchers in C:\Users\henri\Strata set it to the path below).

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const RAW_LOG = "C:\\Users\\henri\\Strata\\raw-last.txt";

export default function rawCommand(pi: ExtensionAPI) {
	pi.registerCommand("raw", {
		description: "Open the last raw model input/output (before parsing) from the Strata server in Notepad",
		handler: async (_args, ctx) => {
			if (!existsSync(RAW_LOG)) {
				ctx.ui.notify(`No raw log yet: ${RAW_LOG} (start Strata from its run-*-key.bat and send a message)`, "warning");
				return;
			}
			spawn("notepad.exe", [RAW_LOG], { detached: true, stdio: "ignore" }).unref();
			ctx.ui.notify(`Opened raw log (${statSync(RAW_LOG).mtime.toLocaleTimeString()})`, "info");
		},
	});
}
