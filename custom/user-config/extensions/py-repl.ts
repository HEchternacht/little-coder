// py-repl.ts — `python` REPL + `python_env` manager for a shared scratch env.
//
// The env lives at ~/.config/little-coder/environment (its own uv project), so
// libraries added there persist across calls and across npm updates. Code runs
// via `uv run python -` (piped on stdin); state does NOT persist between calls —
// each call is a fresh interpreter. This is a SCRATCH env for tests/experiments,
// not a home for project code (projects get their own env in their own folder).

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const ENV = join(homedir(), ".config", "little-coder", "environment");
const PYPROJECT = join(ENV, "pyproject.toml");
const VENV = join(ENV, ".venv");

const PYPROJECT_TEMPLATE =
  `[project]\nname = "environment"\nversion = "0.1.0"\n` +
  `requires-python = ">=3.9"\ndependencies = []\n`;

function trunc(s: string, n: number): string {
  s = String(s ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

function run(cmd: string, args: string[], stdin: string, timeoutMs: number): Promise<{ out: string; code: number }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: ENV, shell: true });
    let out = "";
    const timer = setTimeout(() => {
      out += `\n[killed: exceeded ${timeoutMs} ms]`;
      child.kill();
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ out: `${out}\n[spawn error: ${e.message}]`, code: 1 });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ out, code: code ?? 0 });
    });
    child.stdin.end(stdin);
  });
}

// Create the uv project (and venv) if missing. Never clobbers existing deps.
async function ensureEnv(): Promise<void> {
  if (!existsSync(PYPROJECT)) {
    mkdirSync(ENV, { recursive: true });
    writeFileSync(PYPROJECT, PYPROJECT_TEMPLATE);
  }
  if (!existsSync(VENV)) {
    await run("uv", ["venv"], "", 120_000);
  }
}

function result(text: string, exit: number) {
  const body = text.trim() || (exit === 0 ? "(ok)" : `(no output, exit ${exit})`);
  return { content: [{ type: "text", text: body }], details: {}, isError: exit !== 0 };
}

function argError(msg: string) {
  return { content: [{ type: "text", text: msg }], details: {}, isError: true };
}

// Loosen requires-python so switching to an older interpreter is not blocked.
function loosenRequiresPython(): void {
  try {
    const s = readFileSync(PYPROJECT, "utf-8");
    const n = s.replace(/requires-python\s*=\s*"[^"]*"/, 'requires-python = ">=3.9"');
    if (n !== s) writeFileSync(PYPROJECT, n);
  } catch { /* leave as is */ }
}

async function setPython(version: string) {
  if (!version.trim()) return argError("python: give a version, e.g. 3.12 or 3.13");
  loosenRequiresPython();
  const steps: [string, string[]][] = [
    ["uv", ["python", "pin", version]],
    ["uv", ["venv", "--python", version, "--allow-existing"]],
    ["uv", ["sync"]],
  ];
  let out = "";
  for (const [cmd, args] of steps) {
    const r = await run(cmd, args, "", 300_000);
    out += `$ ${cmd} ${args.join(" ")}\n${r.out}\n`;
    if (r.code !== 0) return result(out, r.code);
  }
  return result(`${out}\ninterpreter now ${version}`, 0);
}

async function resetEnv() {
  try {
    rmSync(VENV, { recursive: true, force: true });
  } catch { /* ignore */ }
  writeFileSync(PYPROJECT, PYPROJECT_TEMPLATE);
  const r = await run("uv", ["venv"], "", 120_000);
  return result(`environment wiped (venv recreated, all libraries cleared)\n${r.out}`, r.code);
}

export default function pyRepl(pi: ExtensionAPI) {
  pi.registerTool(
    defineTool({
      name: "python",
      label: "Python",
      description:
        `Run Python in a shared SCRATCH uv environment at ${ENV}. Use it for quick tests, ` +
        `experiments, checking a value or an output's type, calculations, data crunching, and ` +
        `one-off scripts. NOT for a project's own code — code that belongs to a project needs its ` +
        `own environment in the project folder (\`uv init\` / \`uv venv\` there), not this shared env.\n\n` +
        `DO EVERY MATH CALCULATION WITH THIS TOOL. Never compute arithmetic in your head. ` +
        `Write the calculation as Python code and run it, then report the printed result. ` +
        `Let the language compute the answer — do not guess or estimate it.\n\n` +
        `Each call is a FRESH interpreter — state does not carry over, so put every import, def, and ` +
        `print in one \`code\` block and print what you want back.\n\n` +
        `To add / remove / change libraries or the Python version, use the \`python_env\` tool. ` +
        `Do NOT run \`pip install\` through \`bash\` — that installs into the system Python, which this ` +
        `tool does not use, so the import will fail. Libraries added via \`python_env\` persist across calls.`,
      parameters: Type.Object({
        code: Type.String({ description: "Python source to execute (multi-line ok)" }),
        timeout: Type.Optional(Type.Number({ description: "ms, default 120000" })),
      }),
      async execute(_id, { code, timeout }) {
        await ensureEnv();
        const { out, code: exit } = await run("uv", ["run", "python", "-"], code, timeout ?? 120_000);
        const text = out.trim() || (exit === 0 ? "(no output)" : `(no output, exit ${exit})`);
        return { content: [{ type: "text", text }], details: {}, isError: exit !== 0 };
      },
      renderCall(args, theme, context) {
        const t = context.lastComponent ?? new Text("", 0, 0);
        const name = theme.fg("toolTitle", theme.bold("python"));
        const preview = theme.fg("accent", trunc(args?.code ?? "", 72));
        t.setText(`${name} ${preview}`);
        return t;
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "python_env",
      label: "Python env",
      description:
        `Manage the libraries and interpreter of the \`python\` REPL's shared SCRATCH environment at ` +
        `${ENV}. This is for the quick-test/experiment env only — a project's real dependencies belong ` +
        `in that project's own environment, not here.\n\n` +
        `actions (\`action\`):\n` +
        `- \`list\`            — show installed packages\n` +
        `- \`add\`    packages — add libraries; version pins ok (\`requests==2.31\`, \`numpy>=2\`, \`ruff@latest\`)\n` +
        `- \`remove\` packages — remove libraries\n` +
        `- \`sync\`            — reconcile the env with pyproject.toml\n` +
        `- \`python\` version  — switch interpreter version (e.g. \`3.12\`, \`3.13\`); recorded libs are reinstalled\n` +
        `- \`reset\`           — wipe the env completely (delete the venv, clear all libraries)\n\n` +
        `\`packages\` is a space-separated string (add/remove). \`version\` is for \`python\`. ` +
        `Added libraries persist across \`python\` calls; import them normally.`,
      parameters: Type.Object({
        action: Type.String({ description: "list | add | remove | sync | python | reset" }),
        packages: Type.Optional(Type.String({ description: "space-separated packages for add/remove" })),
        version: Type.Optional(Type.String({ description: "interpreter version for action=python, e.g. 3.12" })),
      }),
      async execute(_id, { action, packages, version }) {
        await ensureEnv();
        const act = String(action ?? "").trim();
        const pkgs = String(packages ?? "").trim();
        const splitPkgs = pkgs ? pkgs.split(/\s+/) : [];

        switch (act) {
          case "list": {
            const r = await run("uv", ["pip", "list"], "", 60_000);
            return result(r.out, r.code);
          }
          case "add": {
            if (!splitPkgs.length) return argError("add: give one or more packages");
            const r = await run("uv", ["add", ...splitPkgs], "", 300_000);
            return result(r.out, r.code);
          }
          case "remove": {
            if (!splitPkgs.length) return argError("remove: give one or more packages");
            const r = await run("uv", ["remove", ...splitPkgs], "", 300_000);
            return result(r.out, r.code);
          }
          case "sync": {
            const r = await run("uv", ["sync"], "", 300_000);
            return result(r.out, r.code);
          }
          case "python":
            return setPython(String(version ?? ""));
          case "reset":
            return resetEnv();
          default:
            return argError(`unknown action '${act}'. use: list | add | remove | sync | python | reset`);
        }
      },
      renderCall(args, theme, context) {
        const t = context.lastComponent ?? new Text("", 0, 0);
        const name = theme.fg("toolTitle", theme.bold("python_env"));
        const detail = trunc(`${args?.action ?? ""} ${args?.packages ?? args?.version ?? ""}`, 60);
        t.setText(`${name} ${theme.fg("accent", detail)}`);
        return t;
      },
    }),
  );
}
