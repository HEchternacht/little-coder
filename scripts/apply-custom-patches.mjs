// postinstall: overlay the patched pi-coding-agent dist files from custom/ onto the
// installed dependency. The patches target pi-coding-agent 0.83.0 exactly (pinned in
// package.json); on any other version they are skipped with a warning.
//   dist/utils/paths.js        MSYS /c/... and /tmp paths -> real Windows paths (file tools)
//   dist/core/tools/bash.js    drive-path backslashes -> forward slashes before Git Bash runs
//   dist/core/tools/edit.js    repair raw newlines inside a JSON-string `edits` (issue #127)
//   dist/modes/interactive/components/assistant-message.js  no bare "Operation aborted" line

import { cpSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const PATCH_VERSION = "0.83.0";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "custom", `pi-coding-agent-${PATCH_VERSION}`);

let pkgDir;
try {
  const require = createRequire(join(root, "package.json"));
  pkgDir = dirname(require.resolve("@earendil-works/pi-coding-agent/package.json"));
} catch {
  console.warn("[little-coder custom] pi-coding-agent not found; patches not applied");
  process.exit(0);
}

const version = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf-8")).version;
if (version !== PATCH_VERSION) {
  console.warn(`[little-coder custom] pi-coding-agent ${version} != ${PATCH_VERSION}; patches skipped`);
  process.exit(0);
}

function files(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

if (existsSync(src)) {
  for (const f of files(src)) {
    const rel = relative(src, f);
    cpSync(f, join(pkgDir, rel));
    console.log(`[little-coder custom] patched pi-coding-agent/${rel.replace(/\\/g, "/")}`);
  }
}
