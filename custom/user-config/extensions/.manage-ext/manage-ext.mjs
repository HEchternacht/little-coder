#!/usr/bin/env node
// little-coder-manage-ext — list / enable / disable little-coder extensions, skills and tools.
//
//   extensions (bundled)  <pkg>/.pi/extensions/<name>/index.ts   <-> index.disabled.ts + stub index.ts  (npm update re-enables)
//   extensions (user)     ~/.config/little-coder/extensions/<x>   <-> extensions/.disabled/<x> + stub <x>
//   skills                <pkg>/skills/<group>/<name>.md          <-> <name>.md.disabled
//   pi skills (pi/<name>) SKILL.md folders pi discovers            <-> "-<path>" in pi's settings.json "skills"
//   tools                 names in ~/.config/little-coder/disabled-tools.json, applied by extensions/manage.ts

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

const HOME_CFG = join(homedir(), ".config", "little-coder");
const USER_EXT = join(HOME_CFG, "extensions");
const USER_OFF = join(USER_EXT, ".disabled");
const TOOLS_OFF = join(HOME_CFG, "disabled-tools.json");
const KNOWN_TOOLS = join(HOME_CFG, "known-tools.json");
const BUILTIN_TOOLS = ["bash", "edit", "find", "grep", "ls", "read", "write"];

function pkgRoot() {
	const npmRoot = execSync("npm root -g", { encoding: "utf8" }).trim();
	const root = join(npmRoot, "little-coder");
	if (!existsSync(root)) throw new Error(`little-coder not found in ${npmRoot}`);
	return root;
}

const isDir = (p) => {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
};
const ls = (d) => (isDir(d) ? readdirSync(d).sort() : []);

// ---- inventory -------------------------------------------------------------------------------------------

// A disabled extension leaves a stub at its launch path: little-coder fixes the extension paths at launch and a
// reload re-opens them, so the path must keep existing. The stub re-exports the real module's named exports (other
// extensions import them, e.g. browser-extract-retention -> ../evidence/index.ts) but exports a no-op default, so the
// extension itself never activates. Reloads import fresh (jiti moduleCache: false): stub <-> real applies on /reload.
const STUB_MARK = "// disabled by little-coder-manage-ext";
const stub = (real) => `${STUB_MARK}\nexport * from "./${real}";\nexport default function () {}\n`;
const noopStub = `${STUB_MARK}\nexport default function () {}\n`;

function bundledExtensions(root) {
	const dir = join(root, ".pi", "extensions");
	const out = [];
	for (const name of ls(dir)) {
		const on = join(dir, name, "index.ts");
		const off = join(dir, name, "index.disabled.ts");
		const legacy = on + ".disabled"; // an older disable (plain rename, no stub)
		if (!existsSync(on) && !existsSync(off) && !existsSync(legacy)) continue;
		const enabled = existsSync(on) && !existsSync(off) && !existsSync(legacy);
		out.push({
			kind: "ext", name, source: "bundled", enabled, files: [existsSync(off) ? off : existsSync(on) ? on : legacy],
			enable: () => {
				const real = existsSync(off) ? off : legacy;
				if (existsSync(on)) rmSync(on);
				renameSync(real, on);
			},
			disable: () => {
				renameSync(on, off);
				writeFileSync(on, stub("index.disabled.ts"));
			},
		});
	}
	return out;
}

function userEntry(dir, entry) {
	const full = join(dir, entry);
	if (isDir(full)) {
		const idx = ["index.ts", "index.js"].map((f) => join(full, f)).find(existsSync);
		return idx ? { name: entry, file: idx } : null;
	}
	const m = entry.match(/^(.*)\.(ts|js|mjs)$/);
	return m ? { name: m[1], file: full } : null;
}

// user extensions: the real file/folder moves to extensions/.disabled/, a no-op stub stays at the launch path
function userExtensions() {
	const out = [];
	const isStub = (f) => {
		try {
			return readFileSync(f, "utf8").startsWith(STUB_MARK);
		} catch {
			return false;
		}
	};
	const offNames = new Set(ls(USER_OFF));
	for (const [dir, enabled] of [[USER_EXT, true], [USER_OFF, false]]) {
		for (const entry of ls(dir)) {
			if (entry.startsWith(".") || entry === "node_modules" || entry === "package.json") continue;
			const e = userEntry(dir, entry);
			if (!e || (enabled && offNames.has(entry) && isStub(e.file))) continue; // a stub: listed via .disabled/
			const live = join(USER_EXT, entry);
			out.push({
				kind: "ext", name: e.name, source: "user", enabled, files: [e.file],
				enable: () => {
					if (existsSync(live)) rmSync(live, { recursive: true });
					renameSync(join(USER_OFF, entry), live);
				},
				disable: () => {
					mkdirSync(USER_OFF, { recursive: true });
					renameSync(live, join(USER_OFF, entry));
					if (isDir(join(USER_OFF, entry))) {
						mkdirSync(live);
						writeFileSync(join(live, basename(e.file)), noopStub);
					} else writeFileSync(live, noopStub);
				},
			});
		}
	}
	return out;
}

function skills(root) {
	const base = join(root, "skills");
	const out = [];
	for (const group of ls(base)) {
		for (const f of ls(join(base, group))) {
			const m = f.match(/^(.*)\.md(\.disabled)?$/);
			if (!m) continue;
			const on = join(base, group, m[1] + ".md");
			const off = on + ".disabled";
			out.push({
				kind: "skill", name: `${group}/${m[1]}`, source: group, enabled: !m[2], files: [],
				enable: () => renameSync(off, on),
				disable: () => renameSync(on, off),
			});
		}
	}
	return out;
}

// pi's own skills (SKILL.md folders, or plain .md files at the root of a .pi skills dir), found where pi looks:
// <agentDir>/skills and ~/.agents/skills (user), <cwd>/.pi/skills and every .agents/skills up to the git root
// (project). Disabled with pi's own "-<path>" override in the matching settings.json, so the files stay put and
// other agents reading ~/.agents/skills are unaffected.
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
const posix = (p) => p.replace(/\\/g, "/");

function piSkillDirs() {
	const cwd = process.cwd();
	const user = join(AGENT_DIR, "settings.json");
	const project = join(cwd, ".pi", "settings.json");
	const dirs = [
		{ dir: join(AGENT_DIR, "skills"), rootMd: true, scope: "user", settings: user },
		{ dir: join(homedir(), ".agents", "skills"), rootMd: false, scope: "user", settings: user },
		{ dir: join(cwd, ".pi", "skills"), rootMd: true, scope: "project", settings: project },
	];
	for (let d = cwd; ; d = dirname(d)) {
		const s = join(d, ".agents", "skills");
		if (posix(s) !== posix(join(homedir(), ".agents", "skills"))) dirs.push({ dir: s, rootMd: false, scope: "project", settings: project });
		if (existsSync(join(d, ".git")) || dirname(d) === d) break;
	}
	return dirs;
}

function skillEntries(dir, rootMd, top = true) {
	if (existsSync(join(dir, "SKILL.md"))) return [{ path: posix(dir), name: basename(dir) }];
	const out = [];
	for (const e of ls(dir)) {
		if (e.startsWith(".") || e === "node_modules") continue;
		const full = join(dir, e);
		if (isDir(full)) out.push(...skillEntries(full, rootMd, false));
		else if (top && rootMd && e.endsWith(".md")) out.push({ path: posix(full), name: e.slice(0, -3) });
	}
	return out;
}

const readJson = (p) => {
	try {
		return JSON.parse(readFileSync(p, "utf8"));
	} catch {
		return {};
	}
};
function setSkillOverride(settingsPath, path, off) {
	const s = readJson(settingsPath);
	const rest = (Array.isArray(s.skills) ? s.skills : []).filter((x) => x !== "-" + path);
	s.skills = off ? [...rest, "-" + path] : rest;
	if (!s.skills.length) delete s.skills;
	mkdirSync(dirname(settingsPath), { recursive: true });
	writeFileSync(settingsPath, JSON.stringify(s, null, 2));
}

function piSkills() {
	const out = [];
	for (const { dir, rootMd, scope, settings } of piSkillDirs()) {
		const off = new Set((readJson(settings).skills ?? []).filter((x) => typeof x === "string" && x.startsWith("-")).map((x) => x.slice(1)));
		for (const e of skillEntries(dir, rootMd)) {
			out.push({
				kind: "skill", name: `pi/${e.name}`, source: `pi ${scope}: ${posix(dir).replace(posix(homedir()), "~")}`,
				enabled: !off.has(e.path), files: [],
				enable: () => setSkillOverride(settings, e.path, false),
				disable: () => setSkillOverride(settings, e.path, true),
			});
		}
	}
	return out;
}

const readOffTools = () => {
	try {
		const v = JSON.parse(readFileSync(TOOLS_OFF, "utf8"));
		return Array.isArray(v) ? v : [];
	} catch {
		return [];
	}
};
const writeOffTools = (list) => writeFileSync(TOOLS_OFF, JSON.stringify([...new Set(list)].sort(), null, 2) + "\n");

function tools(exts) {
	const off = new Set(readOffTools());
	const providers = new Map(BUILTIN_TOOLS.map((t) => [t, "builtin"]));
	const reg = /registerTool\(\s*\{[\s\S]{0,400}?\bname:\s*["'`]([^"'`]+)["'`]/g;
	for (const ext of exts) {
		const dir = ext.source === "bundled" ? join(ext.files[0], "..") : null;
		const files = dir ? ls(dir).filter((f) => /\.ts(\.disabled)?$/.test(f) && !f.includes(".test.")).map((f) => join(dir, f)) : ext.files;
		for (const f of files) {
			for (const m of readFileSync(f, "utf8").matchAll(reg)) {
				if (!providers.has(m[1])) providers.set(m[1], `${ext.name}${ext.enabled ? "" : " (ext disabled)"}`);
			}
		}
	}
	// tools registered at runtime (e.g. cyberext's loop), as recorded by the manage extension on session start
	try {
		for (const [t, src] of Object.entries(JSON.parse(readFileSync(KNOWN_TOOLS, "utf8")))) if (!providers.has(t)) providers.set(t, src);
	} catch {}
	for (const t of off) if (!providers.has(t)) providers.set(t, "unknown");
	return [...providers].sort(([a], [b]) => a.localeCompare(b)).map(([name, source]) => ({
		kind: "tool", name, source, enabled: !off.has(name) && !source.endsWith("(ext disabled)"),
		enable: () => writeOffTools(readOffTools().filter((t) => t !== name)),
		disable: () => writeOffTools([...readOffTools(), name]),
	}));
}

function inventory() {
	const root = pkgRoot();
	const exts = [...bundledExtensions(root), ...userExtensions()];
	return [...exts, ...skills(root), ...piSkills(), ...tools(exts)];
}

// ---- commands --------------------------------------------------------------------------------------------

const KINDS = { ext: "ext", exts: "ext", extension: "ext", extensions: "ext", skill: "skill", skills: "skill", tool: "tool", tools: "tool" };
const TITLES = { ext: "EXTENSIONS", skill: "SKILLS", tool: "TOOLS" };

function list(items, kind) {
	for (const k of kind ? [kind] : ["ext", "skill", "tool"]) {
		const rows = items.filter((i) => i.kind === k);
		console.log(`\n${TITLES[k]} (${rows.filter((r) => r.enabled).length}/${rows.length} on)`);
		const w = Math.max(...rows.map((r) => r.name.length));
		for (const r of rows) console.log(`  ${r.enabled ? "[on] " : "[off]"} ${r.name.padEnd(w)}  ${r.source}`);
	}
}

function resolve(items, arg) {
	const m = arg.match(/^(\w+):(.+)$/);
	const kind = m && KINDS[m[1].toLowerCase()];
	const name = (kind ? m[2] : arg).toLowerCase();
	const pool = kind ? items.filter((i) => i.kind === kind) : items;
	let hits = pool.filter((i) => i.name.toLowerCase() === name);
	// a bare skill name ("bash") matches "tools/bash" when nothing matches exactly
	if (!hits.length) hits = pool.filter((i) => i.kind === "skill" && i.name.toLowerCase().endsWith("/" + name));
	if (hits.length === 1) return hits[0];
	if (!hits.length) throw new Error(`no extension, skill or tool named "${arg}" (see: little-coder-manage-ext list)`);
	throw new Error(`"${arg}" is ambiguous: ${hits.map((h) => `${h.kind}:${h.name}`).join(", ")} — add the prefix`);
}

function toggle(items, args, on) {
	if (!args.length) throw new Error(`usage: little-coder-manage-ext ${on ? "enable" : "disable"} <name> [...]`);
	for (const arg of args) {
		const it = resolve(items, arg);
		const label = `${it.kind}:${it.name}`;
		if (it.enabled === on) {
			console.log(`${label} already ${on ? "on" : "off"}`);
			continue;
		}
		(on ? it.enable : it.disable)();
		console.log(`${label} -> ${on ? "on" : "off"}`);
		if (it.kind === "ext" && it.name === "manage" && !on) console.log("  note: disabled tools are back on (and /manage gone) until manage is re-enabled");
		if (it.kind === "ext" && it.source === "bundled") console.log("  note: an npm update of little-coder resets bundled extensions");
	}
	console.log("restart little-coder (or /reload) to apply");
}

const HELP = `little-coder-manage-ext — enable/disable little-coder extensions, skills and tools

  list [ext|skill|tool] [--json]   show everything (or one kind) with on/off state
  enable  <name> [...]        turn on
  disable <name> [...]        turn off

Names: as shown by list. Prefix ext: / skill: / tool: when a name is ambiguous
(e.g. tool:bash vs skill:tools/bash). Changes apply on restart or /reload.`;

try {
	const [cmd, ...args] = process.argv.slice(2);
	switch ((cmd ?? "").toLowerCase()) {
		case "list":
		case "ls": {
			const json = args.includes("--json");
			const rest = args.filter((a) => a !== "--json");
			const kind = rest[0] && KINDS[rest[0].toLowerCase()];
			if (rest[0] && !kind) throw new Error(`unknown kind "${rest[0]}" (ext, skill, tool)`);
			const items = inventory();
			if (json) console.log(JSON.stringify(items.filter((i) => !kind || i.kind === kind).map(({ kind, name, source, enabled }) => ({ kind, name, source, enabled }))));
			else list(items, kind);
			break;
		}
		case "enable":
		case "on":
			toggle(inventory(), args, true);
			break;
		case "disable":
		case "off":
			toggle(inventory(), args, false);
			break;
		default:
			console.log(HELP);
			if (cmd && !["help", "-h", "--help"].includes(cmd)) process.exitCode = 1;
	}
} catch (e) {
	console.error(`error: ${e.message}`);
	process.exitCode = 1;
}
