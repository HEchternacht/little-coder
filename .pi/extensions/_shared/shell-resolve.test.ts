import { describe, it, expect } from "vitest";
import { resolveShell } from "./shell-resolve.ts";
import { existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { wrapWithParentWatchdog } from "../bg-shell/jobs.ts";

// Promise.race against a timer that self-cancels, so a job that never closes
// fails the assertion instead of hanging the runner (vitest 5 has no
// Promise.timeout).
async function after(ms: number): Promise<"timeout"> {
  await new Promise((_, stop) => {
    const id = setTimeout(() => stop("timeout"), ms);
    (id as any).unref?.();
  });
  return "timeout";
}

describe("resolveShell", () => {
  it("honours an existing override path verbatim", () => {
    const self = process.argv[1];
    const sh = resolveShell(self);
    expect(sh.shell).toBe(self);
    expect(sh.args).toEqual(["-c"]);
    expect(sh.posix).toBe(true);
  });
  it("ignores an override that does not exist rather than throwing", () => {
    const sh = resolveShell("Z:/definitely/not/here/bash.exe");
    expect(existsSync(sh.shell)).toBe(true);
  });
  it("never returns a path Node cannot spawn", () => {
    const sh = resolveShell(null);
    expect(existsSync(sh.shell) || sh.shell === "cmd.exe" || sh.shell === "sh").toBe(true);
  });
  // The regression the two shell tools had: Node does no path translation, so a
  // hardcoded "/bin/bash" ENOENTs on Windows and every command returned exit=-1
  // with no output. Spawning whatever resolveShell picked must actually run.
  it("spawns the shell it resolved", () => {
    const sh = resolveShell(null);
    const res = spawnSync(sh.shell, [...sh.args, "echo shell-resolve-ok"], {
      encoding: "utf-8",
      timeout: 10_000,
      windowsHide: true,
    });
    expect(res.error?.code).not.toBe("ENOENT");
    expect((res.stdout ?? "")).toContain("shell-resolve-ok");
    expect(res.status).toBe(0);
  });
});

// The two tools are loaded by pi's extension loader, not by vitest, so the only
// thing this can prove here is that the modules link: a bad relative import path
// for the resolver, or a syntax error in either tool, fails before any command
// runs.
describe("extension modules link", () => {
  it("bg-shell and shell-session import without throwing", async () => {
    const bg = await import("../bg-shell/index.ts");
    const ss = await import("../shell-session/index.ts");
    expect(Object.keys(bg).length).toBeGreaterThan(0);
    expect(Object.keys(ss).length).toBeGreaterThan(0);
  });
});

// ShellStart's exact spawn shape: detached, its own process group, stdio piped
// back so the wake machinery can read it. A detached child whose pipes Node never
// hands back would silently produce empty logs — on Windows that is the more
// likely failure, since there is no real process group to inherit.
describe("ShellStart spawn shape", () => {
  it("delivers output from a detached watchdog-wrapped job", async () => {
    const sh = resolveShell(null);
    const proc = spawn(
      sh.shell,
      [...sh.args, wrapWithParentWatchdog("echo shell-start-ok", process.pid)],
      { detached: true, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    const lines: string[] = [];
    const onChunk = (buf: Buffer) => lines.push(...buf.toString().split("\n"));
    proc.stdout?.on("data", onChunk);
    proc.stderr?.on("data", onChunk);
    const exited = new Promise<number>((p) => {
      proc.on("close", (code) => p(code ?? 0));
      proc.on("error", () => p(-1));
    });
    const code = await Promise.race([exited, after(15_000)]);
    expect(code).toBe(0);
    expect(lines.join("")).toContain("shell-start-ok");
  });
});
