// Color work for the datum look: recolors already drawn terminal lines cell by cell. Never changes text or width.
import { visibleWidth } from "@earendil-works/pi-tui";

export type RGB = readonly [number, number, number];
export const BG: RGB = [17, 18, 20], LINE: RGB = [44, 48, 53], LINE2: RGB = [68, 74, 82], TX: RGB = [217, 220, 225];
export const DIM: RGB = [139, 146, 156], DIM2: RGB = [109, 116, 126], AMB: RGB = [255, 176, 60], VIO: RGB = [169, 139, 255];
export const HOT: RGB = [255, 240, 214], GREEN: RGB = [143, 209, 158], RED: RGB = [229, 104, 90];
export const THOUGHT = "38;2;157;143;208"; // the theme's thinkingText

export const clamp = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const ease = (v: number) => 1 - (1 - clamp(v)) ** 3; // close to datum.css's --e
export const mix = (a: RGB, b: RGB, t: number): RGB => {
	const k = clamp(t);
	return [Math.round(a[0] + (b[0] - a[0]) * k), Math.round(a[1] + (b[1] - a[1]) * k), Math.round(a[2] + (b[2] - a[2]) * k)];
};
export const fg = (c: RGB, s: string) => `\x1b[38;2;${c[0]};${c[1]};${c[2]}m${s}\x1b[39m`;
/** Each character of plain `s` in its own color. */
export const each = (s: string, color: (i: number) => RGB) => {
	let out = "", last = "";
	[...s].forEach((ch, i) => {
		const code = color(i).join(";");
		out += (code === last || ch === " " ? "" : `\x1b[38;2;${code}m`) + ch;
		if (ch !== " ") last = code;
	});
	return `${out}\x1b[39m`;
};

const ESC = /\x1b(?:\[[0-9;:]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\))/y;
export const strip = (s: string) => s.replace(/\x1b(?:\[[0-9;:]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\))/g, "");
export const rgbOf = (s: string): RGB | undefined => {
	const m = /38;2;(\d+);(\d+);(\d+)/.exec(s);
	return m ? [+m[1], +m[2], +m[3]] : undefined;
};

// The Datum scheme of Windows Terminal, for lines that use the 16 basic colors.
const BASIC: RGB[] = [[31, 34, 38], [229, 104, 90], [143, 209, 158], [255, 176, 60], [122, 167, 217], [199, 155, 209], [116, 197, 192], [198, 204, 212],
	[109, 116, 126], [255, 138, 120], [174, 229, 186], [255, 207, 128], [163, 197, 236], [220, 187, 228], [154, 223, 218], [242, 244, 247]];
const indexed = (n: number): RGB => {
	if (n < 16) return BASIC[n];
	if (n > 231) return [8 + (n - 232) * 10, 8 + (n - 232) * 10, 8 + (n - 232) * 10];
	const step = (v: number) => (v ? 55 + v * 40 : 0);
	return [step(Math.floor((n - 16) / 36)), step(Math.floor((n - 16) / 6) % 6), step((n - 16) % 6)];
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export interface Cell { fg?: RGB; bg?: RGB; ul?: RGB }

/** Recolors `line`: `cell(x, fg, bg, ch)` returns the colors to change, or nothing. */
export function paint(line: string, cell: (x: number, fg: RGB, bg: RGB | undefined, ch: string) => Cell | undefined): string {
	let out = "", x = 0, i = 0, f: RGB | undefined, b: RGB | undefined, now = "";
	const restore = () => {
		if (now) out += `\x1b[${f ? `38;2;${f.join(";")}` : "39"};${b ? `48;2;${b.join(";")}` : "49"};24;59m`;
		now = "";
	};
	const put = (ch: string, w: number) => {
		const c = cell(x, f ?? TX, b, ch);
		x += w;
		if (!c) {
			restore();
			out += ch;
			return;
		}
		const cf = c.fg ?? f, cb = c.bg ?? b;
		const code = `${cf ? `38;2;${cf.join(";")}` : "39"};${cb ? `48;2;${cb.join(";")}` : "49"};${c.ul ? `4;58:2::${c.ul.join(":")}` : "24;59"}`;
		if (code !== now) out += `\x1b[${(now = code)}m`;
		out += ch;
	};
	while (i < line.length) {
		if (line[i] === "\x1b") {
			ESC.lastIndex = i;
			const m = ESC.exec(line);
			if (m) {
				restore();
				out += m[0];
				i += m[0].length;
				if (m[0].endsWith("m") && m[0][1] === "[") {
					const p = m[0].slice(2, -1).split(";").map(Number); // "58:2::r:g:b" becomes NaN and is skipped
					for (let k = 0; k < p.length; k++) {
						const v = p[k];
						if (v === 0) f = b = undefined;
						else if (v === 39) f = undefined;
						else if (v === 49) b = undefined;
						else if (v === 38 || v === 48) {
							const c: RGB = p[k + 1] === 2 ? [p[k + 2], p[k + 3], p[k + 4]] : indexed(p[k + 2]);
							k += p[k + 1] === 2 ? 4 : 2;
							if (v === 38) f = c;
							else b = c;
						} else if (v === 58) k += p[k + 1] === 2 ? 4 : 2;
						else if (v >= 30 && v <= 37) f = BASIC[v - 30];
						else if (v >= 90 && v <= 97) f = BASIC[v - 82];
						else if (v >= 40 && v <= 47) b = BASIC[v - 40];
					}
				}
				continue;
			}
		}
		let end = line.indexOf("\x1b", i + 1);
		if (end === -1) end = line.length;
		const text = line.slice(i, end);
		if (/^[\x20-\x7e\u2500-\u259f]*$/.test(text)) for (const ch of text) put(ch, 1);
		else for (const { segment } of graphemes.segment(text)) put(segment, visibleWidth(segment));
		i = end;
	}
	restore();
	return out;
}
