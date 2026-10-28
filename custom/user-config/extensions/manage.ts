// manage.ts — `/manage`: enable/disable extensions, skills and tools from inside little-coder (a front end for
// .manage-ext/manage-ext.mjs, the same tool as the `little-coder-manage-ext` command), then reload.
//   /manage                     toggle list (Enter flips in place, type to filter), Esc when done
//   /manage list|enable|disable …   same arguments as the CLI
// Also turns off the tools listed in ~/.config/little-coder/disabled-tools.json at every session start, and
// records the live tool list in known-tools.json so the CLI can show tools registered at runtime.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { SettingsList } from "@earendil-works/pi-tui";

const CFG = join(homedir(), ".config", "little-coder");
const DISABLED = join(CFG, "disabled-tools.json");
const KNOWN = join(CFG, "known-tools.json");
const CLI = join(CFG, "extensions", ".manage-ext", "manage-ext.mjs");

type Item = { kind: string; name: string; source: string; enabled: boolean };

function cli(args: string[]): Promise<{ ok: boolean; out: string }> {
	return new Promise((res) =>
		execFile(process.execPath, [CLI, ...args], (err, stdout, stderr) =>
			res({ ok: !err, out: (stdout + stderr).trim() }),
		),
	);
}

function readDisabled(): string[] {
	try {
		const v = JSON.parse(readFileSync(DISABLED, "utf8"));
		return Array.isArray(v) ? v : [];
	} catch {
		return [];
	}
}

export default function manage(pi: ExtensionAPI) {
	pi.on("session_start", async () => {
		const known: Record<string, string> = {};
		for (const t of pi.getAllTools()) {
			const p = t.sourceInfo?.path ?? "";
			known[t.name] = !p ? t.sourceInfo?.source ?? "builtin"
				: /^index\.[jt]s$/.test(basename(p)) ? basename(dirname(p))
				: basename(p).replace(/\.[jt]s$/, "");
		}
		try {
			writeFileSync(KNOWN, JSON.stringify(known, null, 2) + "\n");
		} catch {}
		const drop = new Set(existsSync(DISABLED) ? readDisabled() : []);
		if (drop.size) pi.setActiveTools(pi.getActiveTools().filter((t) => !drop.has(t)));
	});

	pi.registerCommand("manage", {
		description: "Enable/disable extensions, skills and tools (no args: pick from a list), then reload",
		getArgumentCompletions: (prefix) =>
			["list", "enable ", "disable "].filter((c) => c.startsWith(prefix)).map((c) => ({ value: c, label: c.trim() })),
		handler: async (args, ctx) => {
			const argv = (args ?? "").trim().split(/\s+/).filter(Boolean);
			const changed: string[] = [];

			if (argv.length) {
				const r = await cli(argv);
				ctx.ui.notify(r.out.replace(/\n?restart little-coder \(or \/reload\) to apply$/, ""), r.ok ? "info" : "error");
				if (!r.ok || !/^(enable|on|disable|off)$/i.test(argv[0])) return;
				changed.push(...[...r.out.matchAll(/^(\S+) -> (?:on|off)$/gm)].map((m) => m[1]));
			} else {
				const r = await cli(["list", "--json"]);
				if (!r.ok) return ctx.ui.notify(r.out, "error");
				const items: Item[] = JSON.parse(r.out);
				let queue = Promise.resolve(); // one CLI call at a time: quick toggles edit the same JSON files
				// a toggle list: Enter/Space flips the item in place (the cursor stays put), typing filters, Esc closes
				await ctx.ui.custom<void>((tui, theme, _kb, done) => {
					const list = new SettingsList(
						items.map((i) => ({
							id: `${i.kind}:${i.name}`, label: `${i.kind}:${i.name}`, description: i.source,
							currentValue: i.enabled ? "on" : "off", values: ["on", "off"],
						})),
						Math.max(8, Math.min(items.length, (process.stdout.rows ?? 30) - 10)),
						getSettingsListTheme(),
						(id, value) => {
							queue = queue.then(() => cli([value === "on" ? "enable" : "disable", id])).then((t) => {
								if (t.ok) changed.push(id);
								else {
									list.updateValue(id, value === "on" ? "off" : "on");
									ctx.ui.notify(t.out, "error");
								}
								tui.requestRender();
							});
						},
						() => done(),
						{ enableSearch: true },
					);
					return {
						render: (w: number) => [theme.fg("accent", theme.bold("Manage: Enter toggles, type to filter, Esc = done")), "", ...list.render(w)],
						invalidate: () => list.invalidate(),
						handleInput: (data: string) => {
							list.handleInput(data);
							tui.requestRender();
						},
					};
				});
				await queue;
			}

			// a disabled extension keeps a stub at its launch path, so a reload applies extension changes too
			if (changed.length) await ctx.reload();
		},
	});
}
