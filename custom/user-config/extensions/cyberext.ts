// cyberext.ts — CyberExt: one tool per Windows-native web-pentest CLI (no
// Docker, no WSL). Each binary is its own tool (nuclei, ffuf, dalfox, katana,
// httpx, nmap); all share a single `args` param. Use only on authorized targets.
//
// ctx.exec() spawns with shell:false, which on Windows won't resolve a bare
// `nuclei` to nuclei.exe or run scoop/go-bin binaries — so we spawn through the
// shell ourselves, quoting each arg, and let PATHEXT find the binary.

import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// name -> { what it does, install hint shown only when missing }.
const TOOLS: Record<string, { use: string; install: string }> = {
	nuclei: { use: "templated scan: XSS/CSRF/misconfig/CVE", install: "scoop install nuclei" },
	ffuf: { use: "fuzz dirs/params/vhosts -> entry points", install: "scoop install ffuf" },
	dalfox: { use: "dedicated XSS scanner", install: "go install github.com/hahwul/dalfox/v2@latest" },
	katana: { use: "crawler -> endpoint/entry-point discovery", install: "go install github.com/projectdiscovery/katana/cmd/katana@latest" },
	httpx: { use: "HTTP probe + tech fingerprint", install: "go install github.com/projectdiscovery/httpx/cmd/httpx@latest" },
	nmap: { use: "port/service scan", install: "scoop install nmap" },
};
// Pin binaries whose name collides on PATH: the Python `httpx` CLI shadows the
// ProjectDiscovery prober, so force the go\bin build when present.
const PINNED: Record<string, string> = { httpx: `${homedir()}\\go\\bin\\httpx.exe` };
// Flags always injected (deduped) for a tool: each tool's own silent/no-banner
// flag to drop the ASCII banner + version/dashboard notices, plus -no-stdin so
// httpx/nuclei never block on stdin. (katana has no -no-stdin flag.)
const FORCED: Record<string, string[]> = {
	httpx: ["-silent", "-no-stdin"],
	nuclei: ["-silent", "-no-stdin"],
	katana: ["-silent"],
	ffuf: ["-s"],
	dalfox: ["-S"],
};
// Residual boilerplate to drop line-by-line after stripping ANSI colors.
const ANSI = /\x1b\[[0-9;]*m/g;
const NOISE = [/projectdiscovery\.io/i, /^\s*\[INF\].*version/i, /^\s*\[WRN\].*(dashboard|stdin)/i];
const SPILL_CHARS = 6000; // above this, condense + write full output to a temp file
const HEAD_LINES = 40; // signal lines kept inline when spilling
// Per-tool "signal" filter for the inline summary when output is big. Tools not
// listed here (httpx, katana, ffuf) emit one result per line -> deduped instead.
const KEEP: Record<string, RegExp> = {
	nmap: /\bopen\b|Nmap scan report|Host is up/i,
	nuclei: /\[(critical|high|medium)\]/i,
	dalfox: /\[(POC|VULN|INFO|G)\]/i,
};
const SEV = ["critical", "high", "medium", "low", "info"]; // nuclei severity order
// Checked when `where` misses, so a tool installed after this process started
// (new dir not yet on our PATH, e.g. a fresh scoop\shims) still resolves.
const FALLBACK_DIRS = [`${homedir()}\\scoop\\shims`, `${homedir()}\\go\\bin`];

function quote(a: string): string {
	return `"${a.replace(/"/g, '""')}"`;
}

// Resolve a binary on PATH via `where` (exit-code based, so it works on any
// Windows locale). Returns the first match's full path, or null if absent.
function which(tool: string): Promise<string | null> {
	return new Promise((resolve) => {
		const p = spawn(`where ${quote(tool)}`, { shell: true, windowsHide: true });
		let out = "";
		p.stdout?.on("data", (d) => {
			out += d.toString();
		});
		const fallback = () => {
			for (const d of FALLBACK_DIRS) {
				const c = `${d}\\${tool}.exe`;
				if (existsSync(c)) return c;
			}
			return null;
		};
		p.on("error", () => resolve(fallback()));
		p.on("close", (code) => resolve((code === 0 ? out.split(/\r?\n/)[0].trim() : "") || fallback()));
	});
}

function run(bin: string, args: string[], timeout: number, signal?: AbortSignal): Promise<{ out: string; code: number | null }> {
	return new Promise((resolve) => {
		const line = [quote(bin), ...args.map(quote)].join(" ");
		// stdin: "ignore" closes the child's stdin so tools that read targets from
		// stdin (httpx, nuclei, …) get EOF and run instead of blocking forever.
		const p = spawn(line, { shell: true, windowsHide: true, signal, timeout, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		const grab = (d: Buffer) => {
			out += d.toString();
		};
		p.stdout?.on("data", grab);
		p.stderr?.on("data", grab);
		p.on("error", (e) => resolve({ out: out + String(e), code: null }));
		p.on("close", (code) => resolve({ out, code }));
	});
}

export function clean(s: string): string {
	return s
		.replace(ANSI, "")
		.split(/\r?\n/)
		.filter((l) => !NOISE.some((r) => r.test(l)))
		.join("\n")
		.trim();
}

// Reduce a big output to its signal lines for the inline summary: a per-tool
// KEEP filter, else dedupe; nuclei lines get sorted critical->info.
export function condense(name: string, lines: string[]): string[] {
	const keep = KEEP[name];
	const sig = keep ? lines.filter((l) => keep.test(l)) : [...new Set(lines.filter((l) => l.trim()))];
	if (name === "nuclei") {
		const rank = (l: string) => {
			const m = l.match(/\[(critical|high|medium|low|info)\]/i);
			return m ? SEV.indexOf(m[1].toLowerCase()) : SEV.length;
		};
		sig.sort((a, b) => rank(a) - rank(b));
	}
	return sig;
}

export default function cyberExt(pi: ExtensionAPI) {
	for (const [name, { use, install }] of Object.entries(TOOLS)) {
		pi.registerTool(
			defineTool({
				name,
				label: name,
				description: `${name}: ${use}. Run on an AUTHORIZED target. args = raw CLI flags, e.g. ["-u","https://host"].`,
				promptSnippet: `${name} — ${use} (authorized targets only)`,
				parameters: Type.Object({
					args: Type.Array(Type.String(), { description: "CLI args as an array" }),
					timeout: Type.Optional(Type.Number({ description: "ms, default 180000" })),
				}),
				async execute(_id, params, signal) {
					const { args, timeout } = params;
					const bin = PINNED[name] && existsSync(PINNED[name]) ? PINNED[name] : await which(name);
					if (!bin) {
						return { content: [{ type: "text", text: `${name} not found on PATH. Install: ${install}` }], details: { tool: name, missing: true } };
					}
					const forced = (FORCED[name] ?? []).filter((f) => !(args ?? []).includes(f));
					const full = [...forced, ...(args ?? [])];
					const { out, code } = await run(bin, full, timeout ?? 180000, signal);
					const cleaned = clean(out) || "(no output)";
					const header = `$ ${name} ${full.join(" ")}\n[exit ${code}]\n`;
					if (cleaned.length <= SPILL_CHARS) {
						return { content: [{ type: "text", text: header + cleaned }], details: { tool: name, code } };
					}
					// Too big: write full cleaned output to a temp file (not cwd), and
					// inline only the condensed signal + a grep hint for the rest.
					const lines = cleaned.split("\n");
					const file = join(tmpdir(), `cyberext-${name}-${Date.now()}.txt`);
					writeFileSync(file, cleaned);
					const sig = condense(name, lines);
					const shown = sig.slice(0, HEAD_LINES);
					const more = sig.length > HEAD_LINES ? `\n…(+${sig.length - HEAD_LINES} more signal lines)` : "";
					const hint = `[${sig.length} signal of ${lines.length} total lines]\nFull output: ${file}\nSearch it: grep -i "PATTERN" "${file}"   (PowerShell: Select-String PATTERN "${file}")`;
					return { content: [{ type: "text", text: `${header}${shown.join("\n")}${more}\n\n${hint}` }], details: { tool: name, code, file, lines: lines.length, signal: sig.length } };
				},
			}),
		);
	}
}
