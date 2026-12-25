// datum/ — little-coder in the look of Datum (graphite, amber, thin lines, square), with violet for the model's thinking.
//   amber = you and action, violet = thinking, green/red = result. The palette itself is the theme agent/themes/datum.json.
//
// How it draws: pi's own components keep doing the work; their render() is wrapped and the finished lines are recolored
// (paint.ts). Rules that keep it smooth:
//   - animations change colors only, never text or height;
//   - a line that scrolled off the screen is frozen as it was last drawn (pi clears and redraws the whole terminal when
//     such a line changes);
//   - frames are drawn only while something moves: 30/s for short transitions, 15/s while the model works, none when idle.
// The originals are kept on globalThis, so /reload does not wrap twice, and with S.on = false (/manage) they run as before.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import {
	AssistantMessageComponent, CustomEditor, type ExtensionAPI, FooterComponent, ToolExecutionComponent, UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Loader, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { AMB, BG, clamp, DIM, DIM2, each, ease, fg, GREEN, HOT, LINE, LINE2, mix, paint, RED, type RGB, rgbOf, strip, THOUGHT, TX, VIO } from "./paint.ts";

type Phase = "read" | "think" | "write" | "call" | "run";
const fresh = () => ({
	on: false, tui: undefined as any, remote: false,
	until: 0, timer: undefined as any, wake: undefined as any,
	frame: 0, rowFrame: 0, prev: [] as string[], fx: new Set<string>(), prevFx: new Set<string>(), frozen: new Set<string>(),
	data: new WeakMap<object, any>(),
	born: 0, started: false, project: "",
	busy: false, since: 0, phase: "read" as Phase, tools: new Map<string, string>(), hue: { from: AMB, to: AMB, t: 0 },
	turn: { tools: 0, tokens: 0, stop: "" }, recap: undefined as undefined | { text: string; color: RGB; t: number },
	loading: undefined as undefined | string, held: undefined as undefined | string,
	live: {} as { read?: number; total?: number; rate?: string; tps?: string; made?: string }, spark: [] as number[], statsText: "",
	sent: 0, keys: [] as { x: number; t: number }[], gauge: { from: 0, to: 0, t: 0 }, totals: { at: 0, text: "" }, title: "",
});
const G = globalThis as any;
const S: ReturnType<typeof fresh> = (G[Symbol.for("datum.state")] ??= fresh());
const ORIG: Record<string, any> = (G[Symbol.for("datum.originals")] ??= {
	user: UserMessageComponent.prototype.render, assistant: AssistantMessageComponent.prototype.render, tool: ToolExecutionComponent.prototype.render,
	editor: CustomEditor.prototype.render, footer: FooterComponent.prototype.render, loader: Loader.prototype.render,
});

// ---- clock -----------------------------------------------------------------------------------------------

const working = () => S.busy || S.loading !== undefined;
function step() {
	S.timer = undefined;
	if (!S.on) return;
	S.tui?.requestRender();
	if (S.busy) setTitle("◐◓◑◒"[Math.floor(Date.now() / 300) % 4]);
	schedule();
}
function schedule() {
	if (S.timer || !S.on) return;
	const moving = Date.now() < S.until;
	if (moving || working()) S.timer = setTimeout(step, S.remote ? 125 : moving ? 33 : 66); // a browser mirrors this screen over the network
}
/** Draw frames for the next `ms`. */
const kick = (ms: number) => {
	S.until = Math.max(S.until, Date.now() + ms);
	schedule();
};
const setTitle = (mark: string) => {
	const title = `${mark} EchterBot · ${S.project}`.trim();
	if (title !== S.title) S.tui?.terminal.setTitle((S.title = title));
};
const setPhase = (phase: Phase) => {
	const to = phase === "think" ? VIO : AMB;
	if (to !== S.hue.to) S.hue = { from: hue(), to, t: Date.now() };
	S.phase = phase;
};
const hue = () => mix(S.hue.from, S.hue.to, ease((Date.now() - S.hue.t) / 500));

/** Lines still in motion, so that they can be frozen when they scroll away. */
const track = (lines: string[]) => {
	for (const l of lines) S.fx.add(l);
	return lines;
};
function renderScreen(this: any, width: number): string[] {
	S.frame++;
	S.prevFx = S.fx;
	S.fx = new Set();
	const lines: string[] = Object.getPrototypeOf(this).render.call(this, width);
	if (this.previousWidth !== width) S.frozen.clear();
	else
		for (let i = Math.min(this.previousViewportTop, lines.length, S.prev.length) - 1; i >= 0; i--) {
			const was = S.prev[i];
			if (lines[i] !== was && (S.prevFx.has(was) || S.fx.has(lines[i]) || S.frozen.has(was)) && strip(lines[i]) === strip(was)) {
				S.frozen.add(was);
				lines[i] = was;
			}
		}
	S.prev = lines.slice();
	return lines;
}

/** While the model works, every token redraws the screen: parts that only move with time keep their last drawing for `ms`. */
const paced = <T>(d: any, name: string, ms: number, key: string, make: () => T): T => {
	const was = d[name], now = Date.now();
	if (S.busy && was && was.key === key && now - was.at < (S.remote ? ms * 4 : ms)) return was.value;
	const value = make();
	d[name] = { key, at: now, value };
	return value;
};

// ---- panels: your messages, tools ------------------------------------------------------------------------

const PREFIX = /^(?:\x1b\[[0-9;]*m|\x1b\]133;[^\x07]*\x07)*/;
/** The colored block inside `lines`, without its blank first and last row, and with a bar in the first column. */
function panel(lines: string[]): { lines: string[]; from: number; to: number } {
	const colored = (l: string) => /\x1b\[48;/.test(PREFIX.exec(l)![0]);
	const from = lines.findIndex(colored);
	if (from === -1) return { lines, from: 0, to: 0 };
	let to = from;
	while (to < lines.length && colored(lines[to])) to++;
	const blank = (l: string) => strip(l).trim() === "";
	const marks = (l: string) => (l.match(/\x1b\]133;[^\x07]*\x07/g) ?? []).join("");
	let body = lines.slice(from, to);
	if (body.length > 2 && blank(body[0])) body = [marks(body[0]) + body[1], ...body.slice(2)];
	if (body.length > 1 && blank(body.at(-1)!)) body = [...body.slice(0, -2), marks(body.at(-1)!) + body.at(-2)!];
	body = body.map((l) => {
		const pre = PREFIX.exec(l)![0];
		return l[pre.length] === " " ? `${pre}▎${l.slice(pre.length + 1)}` : l;
	});
	return { lines: [...lines.slice(0, from), ...body, ...lines.slice(to)], from, to: from + body.length };
}

interface Look { moving: boolean; cell: Parameters<typeof paint>[1] extends (...a: any) => infer R ? (x: number, row: number, rows: number, fg: RGB, bg?: RGB, ch?: string) => R : never }
/** Draws `src` as a panel. A settled one is drawn once and kept until pi changes it. */
function drawPanel(d: any, src: string[], key: string, look: Look): string[] {
	if (!look.moving && d.key === key && d.src?.length === src.length && d.src.every((l: string, i: number) => l === src[i])) return d.out;
	const p = panel(src);
	const out = p.lines.map((l, i) => (i < p.from || i >= p.to ? l : paint(l, (x, f, b, ch) => look.cell(x, i - p.from, p.to - p.from, f, b, ch))));
	if (look.moving) return track(out);
	Object.assign(d, { key, src, out });
	return out;
}
const dataOf = (c: object) => {
	let d = S.data.get(c);
	if (!d) S.data.set(c, (d = { born: S.busy ? Date.now() : 0 })); // 0: from a resumed session, no entrance
	return d;
};
/** Entrance: the row lights up from left to right, like a Datum menu item. */
const enter = (age: number, x: number, f: RGB, b?: RGB) => {
	const k = ease((age - x * 3) / 260);
	return { fg: mix(BG, f, k), bg: b && mix(BG, b, ease((age - x * 1.5) / 200)) };
};

function renderUser(this: any, width: number): string[] {
	const src = ORIG.user.call(this, width);
	if (!S.on) return src;
	const d = dataOf(this), age = Date.now() - d.born, moving = age < 260 + width * 3;
	return drawPanel(d, src, "user", {
		moving,
		cell: (x, _row, _rows, f, b) => (x === 0 ? { fg: moving ? mix(HOT, AMB, age / 500) : AMB } : moving ? enter(age, x, f, b) : undefined),
	});
}

function renderTool(this: any, width: number): string[] {
	const src = ORIG.tool.call(this, width);
	if (!S.on || src.length === 0) return src;
	const d = dataOf(this), now = Date.now(), open = this.isPartial && S.busy, failed = Boolean(this.result?.isError);
	if (open) d.open = true;
	else if (d.open) {
		d.open = false;
		d.ended = now;
		kick(900);
	}
	const age = now - d.born, since = now - (d.ended ?? 0), settling = since < 900;
	const result = failed ? RED : GREEN, entering = age < 220 + width * 3;
	return drawPanel(d, src, failed ? "failed" : "ok", {
		moving: open || settling || entering,
		cell: (x, row, rows, f, b) => {
			if (x === 0) {
				if (open && !this.executionStarted) return { fg: VIO }; // the model is still writing the call
				if (open) return { fg: mix(mix(LINE2, AMB, 0.45), AMB, 0.5 + 0.5 * Math.cos(6.28 * (now / 1100 - row / 6))) }; // light runs down
				return { fg: failed ? RED : settling ? mix(GREEN, LINE2, since / 900) : LINE2 };
			}
			if (entering) return enter(age, x, f, b);
			if (settling) return { bg: b && mix(b, result, 0.22 * (1 - ease((since - x * 3) / 600)) * clamp((since - x * 3) / 60)) };
			if (open && this.executionStarted && row === rows - 1) { // Datum's waiting line: a thin light along the bottom edge
				const light = sweep(x, width, now / 1100);
				if (light > 0.06) return { ul: mix(b ?? BG, AMB, light) };
			}
			return undefined;
		},
	});
}
/** Datum's `.wait`: a light 45% wide that crosses the control; 0..1 at column x. */
const sweep = (x: number, width: number, turns: number) => {
	const size = Math.max(8, width * 0.45), head = (turns % 1) * (width + size) - size / 2;
	return clamp(1 - Math.abs(x - head) / (size / 2)) ** 1.5;
};

// ---- the model's text ------------------------------------------------------------------------------------

const INK_MS = 650;
/** New text comes out glowing and cools down; thinking gets a violet rail. */
function renderAssistant(this: any, width: number): string[] {
	const src: string[] = ORIG.assistant.call(this, width);
	if (!S.on || src.length === 0) return src;
	const d = dataOf(this), now = Date.now();
	let length = 0;
	for (const c of this.lastMessage?.content ?? []) length += c.type === "text" ? c.text.length : c.type === "thinking" ? c.thinking.length : 0;
	d.log ??= [[d.born ? 0 : length, d.born || 0]];
	if (length > d.log.at(-1)[0]) {
		d.log.push([length, now]);
		if (!S.busy) kick(INK_MS);
	}
	while (d.log.length > 1 && now - d.log[1][1] > INK_MS) d.log.shift();
	const thinking = (l: string) => l.includes(THOUGHT) && l[PREFIX.exec(l)![0].length] === " ";
	let left = now - d.log.at(-1)[1] < INK_MS ? length - d.log[0][0] : 0; // characters still warm, counted from the end
	if (left <= 0 && d.src?.length === src.length && d.src.every((l: string, i: number) => l === src[i])) return d.out;
	const out = src.slice(), warm: string[] = [];
	const railed = (l: string) => {
		const at = PREFIX.exec(l)![0].length;
		return `${l.slice(0, at)}${fg(mix(LINE2, VIO, 0.7), "▏")}${l.slice(at + 1)}`;
	};
	let at = length;
	for (let i = src.length - 1; i >= 0; i--) {
		const thought = thinking(src[i]);
		if (left > 0) {
			const count = strip(src[i]).replace(/\s/g, "").length;
			let n = at - count, k = d.log.length - 1;
			out[i] = paint(src[i], (_x, f, _b, ch) => {
				if (ch === " ") return undefined;
				n++;
				while (k > 0 && d.log[k - 1][0] >= n) k--;
				while (k < d.log.length - 1 && d.log[k][0] < n) k++;
				const age = now - d.log[k][1];
				return age < INK_MS && n > d.log[0][0] ? { fg: mix(thought ? [226, 214, 255] : AMB, f, ease(age / INK_MS)) } : undefined;
			});
			at -= count;
			left -= count;
			if (thought) out[i] = railed(out[i]);
			warm.push(out[i]);
		} else if (thought) out[i] = railed(src[i]);
	}
	track(warm);
	if (warm.length === 0) Object.assign(d, { src, out });
	else d.src = undefined;
	return out;
}

// ---- input box -------------------------------------------------------------------------------------------

const PLACEHOLDER = "Ask anything";
function renderEditor(this: any, width: number): string[] {
	const lines: string[] = ORIG.editor.call(this, width);
	if (!S.on || width < 10) return lines;
	const d = dataOf(this), now = Date.now(), text: string = this.getText();
	const isBorder = (l: string) => /^─{3}/.test(strip(l)) && visibleWidth(l) === width;
	const bottom = lines.findLastIndex(isBorder);

	const color = rgbOf(this.borderColor("─")) ?? LINE2; // effort, or shell mode after "!"
	if (!d.color || d.color.join() !== color.join()) {
		if (d.color) kick(450);
		Object.assign(d, { old: d.color ?? color, color, turned: d.color ? now : 0 });
	}
	const row = lines.findIndex((l) => l.includes("\x1b[7m"));
	const cx = row === -1 ? 0 : visibleWidth(lines[row].slice(0, lines[row].indexOf("\x1b[7m")));
	if (d.text !== undefined && d.text !== text && text !== "") {
		S.keys = [...S.keys.slice(-5), { x: cx, t: now }];
		kick(380);
	}
	d.text = text;

	const half = width / 2, turned = ease((now - d.turned) / 450) * (half + 6), wave = (now - S.sent) / 650, tint = hue();
	const border = (y: 0 | 1) => (x: number) => {
		const out = Math.abs(x - half);
		// Brightest in the middle, down to a Datum line at the ends. A new effort color opens from the middle.
		let c = mix(mix(LINE2, out < turned ? d.color : d.old, 0.62), LINE, (out / half) ** 2 * 0.85);
		for (const k of S.keys) c = mix(c, d.color, 0.9 * (1 - ease((now - k.t) / 380)) * Math.exp(-(((x - k.x) / 7) ** 2)));
		if (wave < 1) c = mix(c, HOT, (1 - wave) * Math.exp(-(((out - ease(wave) * half) / 7) ** 2))); // sent: a wave runs outward
		if (working()) { // one light circles the box: right along the top, back along the bottom
			const pos = y === 0 ? x : 2 * width - x, head = ((now / (S.busy ? 2200 : 3600)) % 1) * 2 * width;
			const behind = (head - pos + 2 * width) % (2 * width);
			c = mix(c, tint, clamp(1 - behind / (width * 0.7)) ** 2);
			if (behind < 2) c = HOT;
		}
		return [c[0] & 252, c[1] & 252, c[2] & 252] as RGB; // equal neighbors share one code: less to send
	};
	const draw = (i: number, y: 0 | 1) => {
		lines[i] = paced(d, `border${y}`, 60, `${lines[i]}${S.keys.at(-1)?.t}`, () => each(strip(lines[i]), border(y)));
	};
	if (isBorder(lines[0])) draw(0, 0);
	if (bottom > 0) draw(bottom, 1);
	if (row !== -1) {
		lines[row] = lines[row].replace(/\x1b\[7m([\s\S]*?)\x1b\[0m/, (_m, ch) => `\x1b[48;2;${AMB.join(";")};38;2;${BG.join(";")}m${ch}\x1b[0m`);
		const hint = `\x1b[0m ${PLACEHOLDER}`; // right after the cursor, in place of the spaces there
		if (text === "") lines[row] = lines[row].replace(`\x1b[0m${" ".repeat(PLACEHOLDER.length + 1)}`, () => hint.replace(PLACEHOLDER, fg(LINE2, PLACEHOLDER)));
	}
	return lines;
}

// ---- the row above the input: working, loading, done -----------------------------------------------------

const time = (ms: number) => {
	const s = Math.max(0, Math.floor(ms / 1000));
	return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
};
const n = (v: number) => v.toLocaleString("en-US");
const bars = (tint: RGB) => {
	const t = Date.now() / 1000;
	const h = [0, 1, 2, 3, 4].map((i) => 0.5 + 0.32 * Math.sin(t * 5.2 + i * 1.1) + 0.18 * Math.sin(t * 8.3 + i * 2.3));
	return each(h.map((v) => "▁▂▃▄▅▆▇"[Math.round(clamp(v) * 6)]).join(""), (i) => mix(mix(tint, LINE2, 0.45), tint, h[i]));
};
/** A band of light crossing the word. */
const shine = (s: string, tint: RGB) => {
	const head = ((Date.now() / 1500) % 1) * (s.length + 14) - 7;
	return each(s, (i) => mix(mix(tint, TX, 0.25), HOT, Math.exp(-(((i - head) / 2.6) ** 2)) * 0.9));
};
/** A thin bar; half cells keep it smooth. */
const thinBar = (part: number, width: number, from: RGB, to: RGB) => {
	const halves = Math.round(clamp(part) * width * 2), full = halves >> 1;
	return each("━".repeat(full) + (halves & 1 ? "╸" : ""), (i) => mix(from, to, i / width)) + fg(LINE, "─".repeat(width - full - (halves & 1)));
};
const sides = (left: string, right: string, width: number) => {
	const room = width - visibleWidth(left) - visibleWidth(right);
	return room >= 1 ? left + " ".repeat(room) + right : truncateToWidth(left, width, "");
};
const workingRow = (width: number): string => paced(rowWidget, "row", 60, `${width}${S.phase}${S.tools.size}`, () => drawWorkingRow(width));
function drawWorkingRow(width: number): string {
	const tint = hue(), tools = [...new Set(S.tools.values())];
	const label = { read: "Reading", think: "Thinking", write: "Writing", call: "Writing the call", run: `Running ${tools.length === 1 ? tools[0] : `${S.tools.size} tools`}` }[S.phase];
	let more = "";
	if (S.phase === "read" && S.live.total) {
		const size = Math.min(28, Math.max(8, width - 60));
		more = `${thinBar((S.live.read ?? 0) / S.live.total, size, VIO, AMB)} ${fg(DIM, `${n(S.live.read ?? 0)} / ${n(S.live.total)}${S.live.rate ? ` · ${S.live.rate} t/s` : ""}`)}`;
	} else if ((S.phase === "think" || S.phase === "write" || S.phase === "call") && S.live.tps) more = fg(DIM, `${S.live.tps} t/s · ${S.live.made} tokens`);
	return sides(` ${bars(tint)}  ${shine(label, tint)}  ${fg(DIM2, time(Date.now() - S.since))}  ${more}`, fg(DIM2, "esc stops "), width);
}
function renderLoader(this: any, width: number): string[] {
	if (!S.on || !this.kind) return ORIG.loader.call(this, width);
	S.rowFrame = S.frame;
	if (this.kind === "working" && /^Working/.test(this.message)) return ["", workingRow(width)];
	const tint = this.kind === "retry" ? AMB : VIO;
	kick(100);
	return ["", truncateToWidth(` ${bars(tint)}  ${shine(strip(this.message), tint)}`, width, "")];
}
/** Takes the place of pi's status row when that is empty, at the same height, so nothing jumps. */
const rowWidget = {
	invalidate() {},
	render(width: number): string[] {
		if (!S.on || S.rowFrame === S.frame) return [];
		if (S.busy) return [workingRow(width), ""];
		if (S.loading !== undefined) {
			const held = S.held !== undefined ? fg(DIM, ` · your message is sent when it is ready: ${fg(TX, S.held.replace(/\s+/g, " ").slice(0, 60))}`) : "";
			return [truncateToWidth(` ${bars(AMB)}  ${shine("Loading the model", AMB)}  ${fg(DIM2, S.loading)}${held}`, width, fg(DIM2, "…")), ""];
		}
		if (!S.recap) return [];
		const age = Date.now() - S.recap.t, [mark, ...rest] = S.recap.text;
		const text = each(rest.join(""), (i) => mix(mix(BG, TX, ease((age - i * 8) / 300)), DIM2, ease((age - 1200) / 1200)));
		return [truncateToWidth(` ${fg(mix(HOT, S.recap.color, age / 500), mark)}${text}`, width, ""), ""];
	},
};
const setRecap = (text: string, color: RGB) => {
	S.recap = { text, color, t: Date.now() };
	kick(2500);
};

// ---- footer ----------------------------------------------------------------------------------------------

const short = (v: number) => (v < 1000 ? `${v}` : v < 10_000 ? `${(v / 1000).toFixed(1)}k` : v < 1e6 ? `${Math.round(v / 1000)}k` : `${(v / 1e6).toFixed(1)}M`);
const clip = (s: string, width: number) => (s.length > width ? `…${s.slice(-(width - 1))}` : s); // paths: the end matters
const tilde = (dir: string) => {
	const rel = relative(homedir(), dir);
	return rel === "" ? "~" : rel.startsWith("..") || /^[A-Za-z]:/.test(rel) ? dir : `~${sep}${rel}`;
};
/** Reads what server-wait.ts and strata-stats.ts put in the status line. */
function readStatuses(all: ReadonlyMap<string, string>) {
	const loading = strip(all.get("server-wait") ?? "").match(/\d+s/)?.[0];
	if (loading === undefined && S.loading !== undefined) {
		setRecap(`✓ Model ready · ${S.loading}`, GREEN);
		S.held = undefined;
	}
	const began = loading !== undefined && S.loading === undefined;
	S.loading = loading;
	if (began) schedule();
	const text = strip(all.get("strata-stats") ?? "");
	if (text === S.statsText) return;
	S.statsText = text;
	const num = (s?: string) => (s ? Number(s.replace(/,/g, "")) : undefined);
	const pp = /pp ([\d,]+)\/([\d,]+)(?: @ (\d+) t\/s)?/.exec(text), gen = /▶ \S+ ([\d.]+) t\/s · ([\d,]+)/.exec(text);
	S.live = { read: num(pp?.[1]), total: num(pp?.[2]), rate: pp?.[3], tps: gen?.[1], made: gen?.[2] };
	if (gen) S.spark = [...S.spark.slice(-15), Number(gen[1])];
}
function renderFooter(this: any, width: number): string[] {
	return S.on ? paced(dataOf(this), "footer", 120, `${width}`, () => drawFooter.call(this, width)) : ORIG.footer.call(this, width);
}
function drawFooter(this: any, width: number): string[] {
	const session = this.session, state = session.state, now = Date.now(), statuses: ReadonlyMap<string, string> = this.footerData.getExtensionStatuses();
	readStatuses(statuses);

	const branch = this.footerData.getGitBranch(), name = session.sessionManager.getSessionName();
	const where = (room: number) => `${fg(DIM, clip(tilde(session.sessionManager.getCwd()), Math.max(12, room - visibleWidth(`${branch ? `  on ${branch}` : ""}${name ? `  · ${name}` : ""}`))))}${branch ? fg(DIM2, "  on ") + fg(VIO, branch) : ""}${name ? fg(DIM2, "  · ") + fg(DIM, name) : ""}`;
	const level = state.model?.reasoning ? state.thinkingLevel || "off" : undefined;
	const effort = level && (rgbOf((ctxTheme?.getThinkingBorderColor(level) ?? String)("x")) ?? DIM);
	const provider = this.footerData.getAvailableProviderCount() > 1 && state.model ? fg(DIM2, `${state.model.provider}/`) : "";
	const model = `${provider}${fg(TX, state.model?.id ?? "no model")}${effort ? `  ${fg(effort, "◆")} ${fg(DIM, level)}` : ""}`;

	const usage = session.getContextUsage(), size = usage?.contextWindow ?? state.model?.contextWindow ?? 0, percent = usage?.percent ?? null;
	const g = S.gauge, at = () => g.from + (g.to - g.from) * ease((now - g.t) / 700);
	if (percent !== null && Math.abs(percent - g.to) > 0.05) {
		S.gauge = { from: at(), to: percent, t: now };
		kick(700);
	}
	const shown = S.gauge.from + (S.gauge.to - S.gauge.from) * ease((now - S.gauge.t) / 700);
	const hot = shown > 90 ? RED : shown > 70 ? [255, 207, 128] as RGB : AMB;
	if (now - S.totals.at > 1000) { // walks the whole session: not on every frame
		let input = 0, output = 0, cached = 0, cost = 0;
		for (const e of session.sessionManager.getEntries()) {
			const u = e.type === "message" ? (e.message as any).usage : (e as any).usage;
			if (!u) continue;
			input += u.input ?? 0; output += u.output ?? 0; cached += u.cacheRead ?? 0; cost += u.cost?.total ?? 0;
		}
		const part = (mark: string, v: number) => (v ? `  ${fg(DIM2, mark)} ${fg(DIM, short(v))}` : "");
		S.totals = { at: now, text: `${part("in", input)}${part("cached", cached)}${part("out", output)}${cost ? `  ${fg(DIM, `$${cost.toFixed(3)}`)}` : ""}` };
	}
	const gauge = `${fg(DIM2, "context")} ${thinBar(shown / 100, Math.min(24, Math.max(6, Math.floor(width / 6))), VIO, hot)} ${fg(shown > 70 ? hot : TX, percent === null ? "?" : `${shown.toFixed(1)}%`)} ${fg(DIM2, `of ${short(size)}${this.autoCompactEnabled ? " · auto" : ""}`)}`;
	const top = Math.max(1, ...S.spark), fresh = S.busy && S.live.tps;
	const spark = S.spark.length > 1
		? `${each(S.spark.map((v) => "▁▂▃▄▅▆▇"[Math.round((v / top) * 6)]).join(""), (i) => mix(mix(VIO, AMB, i / 15), LINE2, fresh ? 0 : 0.55))} ${fg(fresh ? TX : DIM2, `${S.spark.at(-1)} t/s`)}`
		: "";
	const lines = [sides(where(width - visibleWidth(model) - 2), model, width), sides(gauge + S.totals.text, spark, width)];
	let extra = [...statuses].filter(([key]) => key !== "server-wait").sort(([a], [b]) => a.localeCompare(b)).map(([, t]) => t.replace(/\s+/g, " ").trim()).join("  ");
	if (S.busy) extra = extra.replace(/\x1b\[36m(?:⏳|▶)[^\x1b]*\x1b\[39m(?:\x1b\[2m · \x1b\[22m)?/, ""); // the row above the input shows this part
	for (const less of [/ ?\x1b\[2m ?\([^)]*\)\x1b\[22m/g, /\x1b\[2mexperts.*?VRAM\x1b\[22m\x1b\[2m · \x1b\[22m/, /\x1b\[2mdraft.*?\x1b\[2m · \x1b\[22m/])
		if (visibleWidth(extra) > width) extra = extra.replace(less, ""); // too long: the least useful parts go first
	if (extra) lines.push(paint(truncateToWidth(extra, width, "…"), (_x, f) => ({ fg: f === TX ? DIM : f.join() === "116,197,192" ? AMB : f })));
	return lines.map((l) => truncateToWidth(l, width, ""));
}

// ---- start screen ----------------------------------------------------------------------------------------

const PIXELS: Record<string, string> = {
	E: "####..##.#..###", C: "####..#..#..###", H: "#.##.#####.##.#", T: "###.#..#..#..#.",
	R: "####.###.#.##.#", B: "##.#.###.#.###.", O: "####.##.##.####",
};
const LOGO = (() => {
	const rows = Array.from({ length: 6 }, () => "");
	for (const ch of "ECHTERBOT") {
		const w = PIXELS[ch].length / 5;
		for (let y = 0; y < 6; y++) rows[y] += `${y < 5 ? PIXELS[ch].slice(y * w, (y + 1) * w) : ".".repeat(w)}.`;
	}
	return [0, 2, 4].map((y) => [...rows[y]].map((a, x) => (a === "#" ? (rows[y + 1][x] === "#" ? "█" : "▀") : rows[y + 1][x] === "#" ? "▄" : " ")).join("").trimEnd());
})();
const LOGO_W = Math.max(...LOGO.map((l) => l.length));
/** little-coder's version: pi runs from inside its folder. */
function version(): string {
	for (let dir = dirname(process.argv[1]); dir !== dirname(dir); dir = dirname(dir))
		try {
			const p = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			if (p.name === "little-coder") return `v${p.version}`;
		} catch {}
	return "";
}
function startScreen(cwd: string) {
	const facts = [version(), tilde(cwd), ""];
	const hints = [["/", "commands"], ["!", "shell"], ["shift+tab", "effort"], ["ctrl+o", "expand"], ["alt+v", "image"]];
	return {
		invalidate() {},
		render(width: number): string[] {
			if (!S.on || width < LOGO_W + 4) return [];
			const moving = !S.started && S.tui.previousViewportTop === 0, age = moving ? Date.now() - S.born : 1e9;
			const front = (age / 750) * (LOGO_W + 8), pass = ((age - 2500) % 6000) / 1300 * (LOGO_W + 20) - 10; // first drawn, then a light passes every 6 s
			const pixel = (x: number): RGB => {
				const base = mix(AMB, VIO, x / LOGO_W);
				if (!moving) return base;
				if (x > front) return BG;
				const lit = mix(HOT, base, ease((front - x) / 16));
				return age > 2500 ? mix(lit, HOT, 0.85 * Math.exp(-(((x - pass) / 3) ** 2))) : lit;
			};
			const late = (delay: number, c: RGB) => (moving ? mix(BG, c, ease((age - delay) / 350)) : c);
			const lines = [
				"",
				...LOGO.map((l, y) => {
					const room = width - LOGO_W - 5, fact = facts[y];
					return ` ${each(l.padEnd(LOGO_W), pixel)}${room > 12 && fact ? `   ${fg(late(450 + y * 90, y ? DIM : DIM2), clip(fact, room))}` : ""}`;
				}),
				"",
				truncateToWidth(` ${hints.map(([k, what], i) => `${fg(late(600 + i * 70, AMB), k)} ${fg(late(600 + i * 70, DIM2), what)}`).join("   ")}`, width, ""),
				"",
			];
			return moving ? track(lines) : lines;
		},
	};
}
/** The light on the logo, while nothing was sent yet: 1.4 s of frames every 6 s, for two minutes. */
function idleLight(left = 20) {
	clearTimeout(S.wake);
	const next = S.born + 2500 + Math.ceil(Math.max(0, Date.now() - S.born - 2500) / 6000) * 6000 - Date.now();
	if (left > 0 && S.on && !S.started)
		S.wake = setTimeout(() => {
			kick(1400);
			setTimeout(() => idleLight(left - 1), 1500).unref?.();
		}, next).unref?.();
}

// ---- wiring ----------------------------------------------------------------------------------------------

let ctxTheme: any;
UserMessageComponent.prototype.render = renderUser;
AssistantMessageComponent.prototype.render = renderAssistant;
ToolExecutionComponent.prototype.render = renderTool;
CustomEditor.prototype.render = renderEditor;
FooterComponent.prototype.render = renderFooter;
Loader.prototype.render = renderLoader;

export default function datum(pi: ExtensionAPI) {
	pi.on("session_start", (_e, ctx) => {
		if (ctx.mode !== "tui") return;
		clearTimeout(S.timer);
		Object.assign(S, fresh(), { on: true, born: Date.now(), project: basename(ctx.cwd) || ctx.cwd });
		ctxTheme = ctx.ui.theme;
		ctx.ui.setHeader((tui) => {
			S.tui = tui;
			return startScreen(ctx.cwd);
		});
		S.tui.render = renderScreen;
		ctx.ui.setWidget("datum", () => rowWidget);
		ctx.ui.setWorkingIndicator({ frames: ["·"] }); // no timer of its own: this file's clock draws
		setTitle("");
		kick(1300);
		idleLight();
	});
	pi.on("session_shutdown", () => {
		if (!S.on) return;
		S.on = false;
		clearTimeout(S.timer);
		clearTimeout(S.wake);
		S.tui.terminal.setProgress(false);
		delete S.tui.render;
	});
	pi.events.on("rc:remote", (d: any) => { S.remote = Boolean(d?.active); });

	pi.on("input", (e) => {
		if (S.loading !== undefined) S.held = e.text;
		S.sent = Date.now();
		kick(700);
	});
	pi.on("agent_start", () => {
		if (!S.on) return;
		if (!S.busy) Object.assign(S, { since: Date.now(), turn: { tools: 0, tokens: 0, stop: "" } });
		Object.assign(S, { busy: true, started: true, held: undefined, recap: undefined, spark: [] });
		S.tools.clear();
		setPhase("read");
		S.tui.terminal.setProgress(true); // the moving ring on the tab and in the taskbar
		schedule();
	});
	pi.on("message_update", (e) => {
		const type = e.assistantMessageEvent.type;
		if (type.startsWith("thinking")) setPhase("think");
		else if (type.startsWith("text")) setPhase("write");
		else if (type.startsWith("toolcall")) setPhase("call");
	});
	pi.on("message_end", (e) => {
		const m = e.message as any;
		if (m.role !== "assistant") return;
		S.turn.tokens += m.usage?.output ?? 0;
		S.turn.stop = m.stopReason;
	});
	pi.on("tool_execution_start", (e) => {
		S.turn.tools++;
		S.tools.set(e.toolCallId, e.toolName);
		setPhase("run");
	});
	pi.on("tool_execution_end", (e) => {
		S.tools.delete(e.toolCallId);
		if (S.tools.size === 0) setPhase("read");
	});
	pi.on("agent_end", () => {
		if (!S.on) return;
		S.busy = false;
		S.tui.terminal.setProgress(false);
		const took = time(Date.now() - S.since), { tools, tokens, stop } = S.turn;
		const facts = `${tools ? ` · ${tools} tool${tools === 1 ? "" : "s"}` : ""}${tokens ? ` · ${n(tokens)} tokens` : ""}`;
		if (stop === "aborted") setRecap(`■ Stopped after ${took}${facts}`, AMB);
		else if (stop === "error") setRecap(`✕ Failed after ${took}${facts}`, RED);
		else setRecap(`✓ ${took}${facts}`, GREEN);
		setTitle(stop === "error" ? "✕" : "✓");
	});
}
