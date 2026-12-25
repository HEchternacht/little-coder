import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createWriteStream, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

// /voice (or /call): talk to little-coder, optionally hear its replies.
// It only does I/O: what you say is sent exactly as if typed, and the assistant's text (never its thinking,
// never tool output, code blocks skipped) is read aloud. Prompts, tools and thinking are untouched.
// The audio runs in ~/.config/little-coder/voice/voice_bridge.py (shared with the Win+J popup):
// ASR = a remote whisper server, local Parakeet on the CPU when it is unreachable; TTS = local Phonon
// (voice Otávio, CPU), only with read_replies on. Typing anything cuts the speech.

const BRIDGE = join(homedir(), ".config", "little-coder", "voice", "voice_bridge.py");
const PY = process.env.VOICE_PYTHON || "python";
const LOG = join(tmpdir(), "little-coder-voice.log");
const CONF = join(homedir(), ".config", "little-coder", "voice.json");

// /voiceconfig settings. Empty = the default.
type Setting = { help: string; options?: string[] | (() => string[]); number?: boolean };
const SETTINGS: Record<string, Setting> = {
  mode: { help: "semi = hands-free while the AI is idle, hold talk_key to cut in | free = always listening, speaking cuts the AI (best with headphones) | trigger = records only while talk_key is held", options: ["semi", "free", "trigger"] },
  lang: { help: "language you speak (the remote ASR knows pt and en; replies are read in pt)", options: ["pt", "en"] },
  end_silence: { help: "seconds of silence that end what you say", number: true },
  min_level: { help: "mic level that counts as speech (raise it in a noisy room)", number: true },
  barge_level: { help: "free mode: mic level that counts as you over its own voice (raise it if it cuts itself on speakers)", number: true },
  input_device: { help: "microphone", options: () => [""].concat(devices().input) },
  output_device: { help: "speakers", options: () => [""].concat(devices().output) },
  read_replies: { help: "read the assistant's replies aloud (local Phonon, voice Otávio, on the CPU)", options: ["off", "on"] },
  talk_key: { help: "hold it (long_press_ms) to cut the reply and talk now, even while the AI works: what you say interrupts the turn. A plain key (space) works only with the input empty", options: ["space", "alt+m", "f4", "<type a key>"] },
  long_press_ms: { help: "how long to hold talk_key, in ms", number: true },
  mute_key: { help: "mute/unmute the mic (replies are still read). A plain key (home) works only with the input empty", options: ["home", "end", "alt+n", "f5", "<type a key>"] },
};
const DEFAULTS: Record<string, string> = { mode: "trigger", barge_level: "0.05", lang: "pt", end_silence: "0.8", min_level: "0.01", read_replies: "off", talk_key: "space", long_press_ms: "1000", mute_key: "home" };

const load = (): Record<string, string> => {
  try { return { ...DEFAULTS, ...JSON.parse(readFileSync(CONF, "utf8")) }; } catch { return { ...DEFAULTS }; }
};
const save = (c: Record<string, string>) => writeFileSync(CONF, JSON.stringify(c, null, 2));
// "enabled" and "muted" are kept there too, so the next start is as you left it
const remember = (k: "enabled" | "muted", on: boolean) => save({ ...load(), [k]: on ? "on" : "off" });

function devices(): { input: string[]; output: string[] } {
  const r = spawnSync(PY, [BRIDGE, "--devices"], { encoding: "utf8", windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  try { return JSON.parse(r.stdout); } catch { return { input: [], output: [] }; }
}

const STATUS: Record<string, (c: Record<string, string>) => string> = {
  loading: () => "🎙 voice: loading…",
  listening: (c) => c.mode === "trigger" ? `⌨ hold ${c.talk_key} to talk` : `🎙 listening · ${c.mute_key} mutes`,
  opened: () => "🎙 listening now · what you say interrupts",
  busy: (c) => c.mode === "free" ? "🤖 working · speak to interrupt" : `🤖 working · hold ${c.talk_key} to talk`,
  recording: (c) => `🔴 recording · release ${c.talk_key} to send`,
  transcribing: () => "🎙 transcribing…",
  speaking: (c) => c.mode === "free" ? "🔊 speaking · speak to cut in" : `🔊 speaking · hold ${c.talk_key} to cut in`,
  muted: (c) => `🔇 mic muted · ${c.mute_key} unmutes`,
};
// keys without ctrl/alt (space, home) act only with the input empty: there they would type nothing useful
const plain = (k: string) => !/(ctrl|alt|super)\+/.test(k) && !/^f\d+$/.test(k);

// what is worth hearing: the reply text without code (read aloud it is noise)
function speakable(message: any): string {
  const text = (Array.isArray(message.content) ? message.content : [])
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("\n");
  return text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`([^`\n]{1,40})`/g, "$1") // short inline code reads fine (a name, a flag)
    .replace(/`[^`\n]*`/g, " ")
    .trim();
}

export default function (pi: ExtensionAPI) {
  let bridge: ChildProcess | undefined;
  let ui: any;
  let muted = false;
  let state: string | undefined;
  let inDialog = false; // /voiceconfig open: its text inputs need the space key
  let busy = false; // the AI is working: no hands-free listening (only after a long-press)
  let opened = false; // long-pressed: listening for one utterance that interrupts the turn
  // rc-pi (rc-extension): keys typed in a browser never trigger voice (talk/mute keys are PC-only), and while a
  // browser controls this session the PC mic stays muted. The browser has its own mic button.
  let remoteActive = false;
  const fromBrowser = () => Date.now() - ((globalThis as any).__rcPi?.injectedAt ?? 0) < 60;
  pi.events.on("rc:remote", (d: any) => { remoteActive = !!d?.active; tell({ mute: muted || remoteActive }); });

  const status = (s?: string) => {
    state = s;
    let shown = s;
    if (s === "listening") shown = opened ? "opened" : muted && load().mode !== "trigger" ? "muted" : busy ? "busy" : s;
    // its own line under the editor: the footer status line is taken by the server stats
    const text = shown && (STATUS[shown]?.(load()) ?? shown);
    ui?.setWidget("voice-status", text ? [text] : undefined, { placement: "belowEditor" });
  };
  const tell = (m: object) => {
    if (!bridge?.stdin?.writable) return;
    bridge.stdin.write(JSON.stringify(m) + "\n");
  };

  function stop() {
    if (!bridge) return;
    bridge.stdin?.end(); // the bridge exits when its stdin closes
    bridge.kill();
    bridge = undefined;
    recording = false;
    status(undefined);
    ui?.setWidget("voice", undefined);
  }

  function start(ctx: any) {
    ui = ctx.ui;
    muted = load().muted === "on";
    const started = Date.now();
    opened = false;
    status("loading");
    const log = createWriteStream(LOG, { flags: "a" });
    const c = load();
    const child = spawn(PY, ["-u", BRIDGE], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", VOICE_CONFIG: JSON.stringify(c) },
    });
    bridge = child;
    if (busy) tell({ listen: false });
    if (muted || remoteActive) tell({ mute: true });
    child.stderr!.pipe(log);
    child.on("error", (e) => { ui?.notify(`voice: ${e.message}`, "error"); if (bridge === child) stop(); });
    child.on("exit", (code) => {
      if (bridge !== child) return;
      bridge = undefined;
      status(undefined);
      ui?.setWidget("voice", undefined);
      if (Date.now() - started > 30_000) { // crashed after working a while: come back (not a loop on a startup error)
        ui?.notify(`voice crashed (exit ${code}), restarting; log: ${LOG}`, "warning");
        start(ctx);
      } else ui?.notify(`voice stopped (exit ${code}); log: ${LOG}`, "warning");
    });
    createInterface({ input: child.stdout! }).on("line", (line) => {
      let m: any;
      try { m = JSON.parse(line); } catch { return; }
      if (m.ev === "partial") { // live transcript while you talk, above the editor (local ASR only)
        const w = Math.max(20, (process.stdout.columns || 100) - 6);
        const lines = ("🎙 " + m.text).match(new RegExp(`.{1,${w}}(\\s|$)`, "g")) || [];
        ui?.setWidget("voice", lines.slice(-4).map((l: string) => l.trimEnd()));
        return;
      }
      ui?.setWidget("voice", undefined);
      if (m.ev === "listening") opened = !!m.opened;
      if (m.ev === "heard") {
        const text = String(m.text || "").trim();
        const interrupt = !!m.open;
        opened = false;
        status("listening");
        if (!text) return;
        if (ctx.isIdle()) pi.sendUserMessage(text);
        else if (!interrupt) pi.sendUserMessage(text, { deliverAs: "followUp" });
        else void interruptWith(ctx, text);
      } else if (m.ev === "ready") {
        ui?.notify(`voice on: ${m.asr}${m.tts ? ` + ${m.tts} (${m.voice})` : ""}. /voice again to turn off.`, "info");
      } else if (m.ev === "error") {
        ui?.notify(`voice: ${m.message}`, "error");
      } else {
        status(m.ev);
      }
    });
  }

  // a long-press utterance: stop the turn and send it now (not queued as steer/followUp)
  async function interruptWith(ctx: any, text: string) {
    ctx.abort();
    for (let t = 0; !ctx.isIdle() && t < 100; t++) await new Promise((r) => setTimeout(r, 100));
    if (ctx.isIdle()) pi.sendUserMessage(text);
    else pi.sendUserMessage(text, { deliverAs: "steer" }); // could not stop in 10 s: at least it gets there
  }

  const command = {
    description: "Voice mode: speak instead of typing, hear the replies (toggle)",
    handler: async (args: string, ctx: any) => {
      const on = args.trim() === "on" || (args.trim() !== "off" && !bridge);
      remember("enabled", on);
      if (!on) stop();
      else if (!bridge) start(ctx);
    },
  };
  pi.registerCommand("voice", command);
  pi.registerCommand("call", command);

  // /voiceconfig            -> menu
  // /voiceconfig key value  -> set directly (value "" or "default" clears it)
  const configure = {
    description: "Voice settings: mode, language, mic, reading replies, silence timing…",
    getArgumentCompletions: (prefix: string) =>
      Object.keys(SETTINGS).filter((k) => k.startsWith(prefix.trim())).map((k) => ({ value: k, label: k, description: SETTINGS[k].help })),
    handler: async (args: string, ctx: any) => {
      inDialog = true;
      try { await configMenu(args, ctx); } finally { inDialog = false; }
    },
  };
  async function configMenu(args: string, ctx: any) {
    {
      const c = load();
      const set = (k: string, v: string | undefined) => {
        if (v === undefined) return false;
        v = v.trim();
        if (v === "" || v === "default") delete c[k];
        else if (SETTINGS[k].number && !(Number(v) > 0)) { ctx.ui.notify(`${k}: needs a number > 0`, "error"); return false; }
        else c[k] = v;
        return true;
      };
      const [key, ...rest] = args.trim().split(/\s+/);
      let changed = false;
      if (key) {
        if (!SETTINGS[key]) return ctx.ui.notify(`unknown setting: ${key}. One of: ${Object.keys(SETTINGS).join(", ")}`, "error");
        changed = set(key, rest.join(" "));
      } else {
        for (;;) {
          const rows = Object.keys(SETTINGS).map((k) => `${k} = ${c[k] ?? "(default)"}`);
          const pick = await ctx.ui.select("Voice settings (Esc = done)", rows);
          if (!pick) break;
          const k = pick.split(" = ")[0];
          const s = SETTINGS[k];
          const opts = typeof s.options === "function" ? s.options() : s.options;
          let v: string | undefined;
          if (opts) {
            v = await ctx.ui.select(`${k}: ${s.help}`, opts.map((o) => o || "(default)"));
            if (v === "(default)") v = "";
            if (v === "<type a key>") v = await ctx.ui.input(`${k}: e.g. alt+m, ctrl+shift+v, f4`, c[k] ?? "");
          } else {
            v = await ctx.ui.input(`${k}: ${s.help}`, c[k] ?? "");
          }
          changed = set(k, v) || changed;
        }
      }
      if (!changed) return;
      save(c);
      if (bridge) { stop(); start(ctx); ctx.ui.notify("voice settings saved; voice restarted", "info"); }
      else ctx.ui.notify(`voice settings saved (${CONF})`, "info");
      status(state);
    }
  }
  pi.registerCommand("voiceconfig", configure);
  pi.registerCommand("callconfig", configure);

  // talk key: barge-in over the reply being read (the mic is otherwise closed while it speaks); mute key: mic off/on.
  // Raw key handler: read from voice.json on every key, so a new key works at once.
  // talk key: held long_press_ms -> cut the reply, listen now (the utterance interrupts the turn).
  // A held key arrives as repeated presses (or kitty repeat events), so "held" = events without a gap.
  let pressAt = 0, lastEv = 0, fired = false;
  let recording = false, sawRepeat = false, pttTimer: any;
  function pttEnd() {
    clearTimeout(pttTimer);
    if (!recording) return;
    recording = false;
    tell({ ptt: "end" });
  }
  function onKey(data: string, ctx: any) {
    if (inDialog || fromBrowser()) return undefined;
    const c = load();
    const key = [c.talk_key, c.mute_key].find((k) => k && matchesKey(data, k as any));
    if (!key) return undefined;
    if (!bridge) { // voice off: only a ctrl/alt talk key turns it on; space and home just type
      if (key !== c.talk_key || plain(key) || isKeyRelease(data)) return undefined;
      remember("enabled", true);
      start(ctx);
      return { consume: true };
    }
    if (plain(key) && (ctx.ui.getEditorText?.() ?? "") !== "") return undefined; // just typing
    if (key === c.mute_key) {
      if (!isKeyRelease(data) && !isKeyRepeat(data)) { muted = !muted; remember("muted", muted); tell({ mute: muted || remoteActive }); status(state); }
      return { consume: true };
    }
    const now = Date.now();
    if (c.mode === "trigger") { // record while held: release event, or (terminals without them) the repeats stop
      if (isKeyRelease(data)) { pttEnd(); return { consume: true }; }
      if (!recording) { recording = true; sawRepeat = false; tell({ ptt: "start" }); status("recording"); }
      else sawRepeat = true;
      clearTimeout(pttTimer);
      pttTimer = setTimeout(pttEnd, sawRepeat ? 250 : 700); // Windows starts repeating after ~500 ms
      return { consume: true };
    }
    if (isKeyRelease(data)) { pressAt = 0; return { consume: true }; }
    if (!pressAt || now - lastEv > 600) { pressAt = now; fired = false; }
    lastEv = now;
    if (!fired && now - pressAt >= (Number(c.long_press_ms) || 1000)) {
      fired = true;
      muted = false;
      opened = true;
      tell({ open: true });
      status("listening");
    }
    return { consume: true };
  }
  let unsub: (() => void) | undefined;
  pi.on("session_start", async (_e: any, ctx: any) => {
    unsub?.();
    unsub = ctx.ui?.onTerminalInput?.((data: string) => onKey(data, ctx));
    if (!bridge && load().enabled !== "off") start(ctx); // up from the start, unless /voice turned it off; hold talk_key to talk
  });

  // the AI working: no hands-free listening (its own voice, or you thinking aloud, would become messages)
  pi.on("agent_start", async () => { busy = true; tell({ listen: false }); if (state === "listening") status(state); });
  pi.on("agent_settled", async () => { busy = false; tell({ listen: true }); if (state === "listening") status(state); });

  // read the reply sentence by sentence while it streams, not after it ends.
  // consumed = how much of the reply's text (text blocks only: never thinking) was already sent to be spoken.
  let consumed = 0;
  const replyText = (message: any) =>
    (Array.isArray(message?.content) ? message.content : []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
  const mayRead = () => bridge && !opened && !recording && load().read_replies !== "off"; // cutting in: not over you
  function readUpTo(text: string, end: number) {
    const chunk = speakable({ content: [{ type: "text", text: text.slice(consumed, end) }] });
    consumed = end;
    if (chunk && /\w/.test(chunk)) tell({ say: chunk });
  }
  pi.on("message_start", async (event: any) => {
    if (event.message?.role === "assistant") consumed = 0;
  });
  pi.on("message_update", async (event: any) => {
    if (event.message?.role !== "assistant" || !mayRead()) return;
    const text = replyText(event.message);
    // the last sentence end (". " "! " "? " or a line break) with at least ~30 chars to say, outside a ``` block
    let cut = -1;
    for (const m of text.slice(consumed).matchAll(/[.!?…:;](?=\s)|\n/g)) {
      const end = consumed + m.index! + 1;
      if ((text.slice(0, end).match(/```/g) || []).length % 2 === 0 && end - consumed >= 30) cut = end;
    }
    if (cut > 0) readUpTo(text, cut);
  });
  pi.on("message_end", async (event: any) => {
    if (event.message?.role !== "assistant" || !mayRead() || event.message.stopReason === "aborted") return;
    readUpTo(replyText(event.message), replyText(event.message).length);
  });

  // typing (or a new message) cuts what is still being read
  pi.on("input", async (event: any) => {
    if (bridge && event.source === "interactive") tell({ stop: true });
    return { action: "continue" };
  });

  pi.on("session_shutdown", async () => { stop(); unsub?.(); unsub = undefined; });
}
