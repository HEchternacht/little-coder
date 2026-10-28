// The shell that ShellSession and ShellStart actually spawn.
//
// Both tools hardcoded "/bin/bash" in the `shell` option of execSync/spawn.
// Node does no path translation: on Windows nothing exists at /bin/bash, so the
// spawn died ENOENT before the command ever ran — every call returned exit=-1
// with an empty body ("[spawn error] spawn /bin/bash ENOENT"). pi's own `bash`
// tool works because it resolves the shell through getShellConfig, so these two
// tools resolve the same way: Git Bash in its known locations, then bash on PATH,
// then (Windows only) cmd.exe; POSIX falls back to sh. LITTLE_CODER_SHELL wins
// outright when the path exists, so a user with a non-Git bash does not have to
// hope PATH lookup finds it.

import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

export interface ShellSpec {
  shell: string;
  args: string[];
  /** True when the shell understands bash job control (`kill`, `$!`, `{ … }`). */
  posix: boolean;
}

function firstExisting(candidates: string[]): string | null {
  for (const c of candidates) if (c && existsSync(c)) return c;
  return null;
}

// `where` on Windows, `which` elsewhere — a PATH lookup needs no shell either
// way, so neither tool depends on a shell existing to find one.
function findOnPath(program: string): string | null {
  const win = process.platform === "win32";
  const res = spawnSync(
    win ? "where" : "which",
    win ? [`${program}.exe`] : [program],
    { encoding: "utf-8", timeout: 5000, windowsHide: true },
  );
  if (res.status !== 0 || !res.stdout) return null;
  const match = res.stdout.trim().split(/\r?\n/).find((line) => existsSync(line));
  return match ?? null;
}

export function resolveShell(override?: string | null): ShellSpec {
  if (override && existsSync(override)) {
    return { shell: override, args: ["-c"], posix: true };
  }
  if (process.platform === "win32") {
    const gitBash = firstExisting([
      process.env.ProgramFiles && `${process.env.ProgramFiles}\\Git\\bin\\bash.exe`,
      process.env["ProgramFiles(x86)"] && `${process.env["ProgramFiles(x86)"]}\\Git\\bin\\bash.exe`,
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    ]);
    if (gitBash) return { shell: gitBash, args: ["-c"], posix: true };
    // C:\Windows\System32\bash.exe is legacy WSL bash: it takes the command on
    // stdin with -s and rejects Windows-style paths, so a plain `-c` spawn of
    // it fails on anything that mentions a Windows path. Skip it; cmd.exe is a
    // worse but honest fallback that at least runs.
    const onPath = findOnPath("bash");
    if (onPath && !/^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/i.test(onPath)) {
      return { shell: onPath, args: ["-c"], posix: true };
    }
    return { shell: process.env.COMSPEC ?? "cmd.exe", args: ["/d", "/c"], posix: false };
  }
  if (existsSync("/bin/bash")) return { shell: "/bin/bash", args: ["-c"], posix: true };
  const bash = findOnPath("bash");
  if (bash) return { shell: bash, args: ["-c"], posix: true };
  return { shell: "sh", args: ["-c"], posix: true };
}
