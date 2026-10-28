# little-coder — HEchternacht setup (branch `henri-setup`)

Fork of [itayinbarr/little-coder](https://github.com/itayinbarr/little-coder) **v1.20.0** with every local change and custom extension, so a fresh Windows machine ends up exactly like the original one.

## Install

Requirements: Windows 10/11, Node.js >= 22.19, Git for Windows (Git Bash), [uv](https://docs.astral.sh/uv/) (for the `python` tool).

```powershell
git clone -b henri-setup https://github.com/HEchternacht/little-coder.git
cd little-coder
powershell -ExecutionPolicy Bypass -File install-custom.ps1
```

The script:
1. `npm install -g github:HEchternacht/little-coder#henri-setup`. Dependencies are pinned to the exact versions of the original install (pi-coding-agent **0.83.0**). The `postinstall` (`scripts/apply-custom-patches.mjs`) overlays the patched pi-coding-agent files from `custom/pi-coding-agent-0.83.0/`.
2. Copies `custom/user-config/` into `~/.config/little-coder/` (existing files kept; `-Force` overwrites, except `web.json` / `models.json`, which are never overwritten).
3. `uv sync` in `~/.config/little-coder/environment` (scratch env of the `python` tool).

Then add your keys (all ship as `YOUR_..._API_KEY` placeholders, which are skipped):
- web search/fetch providers: `~/.config/little-coder/agent/web.json` → `keys`, or in little-coder `/web-setup key <name> <key>`
- model providers: `~/.config/little-coder/models.json` → `apiKey` (and the `freectlCloud` worker URL in web.json)

Restart little-coder fully (not `/reload`) after changing extensions.

Updating: re-run the script with `-SkipNpm` for config only, or without it to reinstall the package. **Do not** `npm i -g little-coder@latest`; that replaces this fork with upstream.

## What differs from upstream 1.20.0

### Package (`.pi/extensions`, `skills`, `bin`, docs)
- **extra-tools** — `webfetch` / `websearch` rewritten (`web-extract.ts`):
  - clean content: GitHub → raw README/file, PDF → text (`unpdf`), HTML → readable markdown (`@mozilla/readability` + `linkedom` + `turndown`), 40K cap;
  - **provider cascade**: `websearch` (search + answer) and `webfetch` with `prompt` (fetch + answer) try providers in order; a missing/placeholder key, 429, quota, timeout or empty reply moves to the next one. Failures go to `~/.config/little-coder/agent/web.log`, never into the model's context;
  - answer providers: exa, tavily, brave, linkup, parallel, perplexity, gemini (Google Search grounding / url_context), kagi, jina (DeepSearch), firecrawl. Any OpenAI-compatible model in web.json `llm` summarizes raw results / the cleaned page (groq, cerebras, geminiLlm, mistral, openrouter, github, nvidia, huggingface, sambanova, cohere, zai, orcarouter, freectl, local strata), then `raw`;
  - the tool row shows `· via <provider>` (UI only).
- bg-shell / subagent replaced by stubs (originals kept as `index.disabled.ts`); shell-session, permission-gate, write-guard, `_shared/shell-resolve.ts` edits; several skill docs disabled (`*.md.disabled`) or rewritten; `bin/little-coder.mjs`, `AGENTS.md`, `.pi/settings.json` tweaks.

### pi-coding-agent 0.83.0 patches (`custom/pi-coding-agent-0.83.0/`)
- `utils/paths.js` — Git-Bash/MSYS paths (`/c/...`, `/tmp`, …) resolve to the real Windows paths in read/write/edit/ls (otherwise writes land in a shadow `C:\c\` tree).
- `core/tools/bash.js` — `C:\...` backslash paths sent to the bash tool become forward slashes.
- `core/tools/edit.js` — repairs raw newlines inside a JSON-string `edits` argument (issue #127).
- `modes/interactive/components/assistant-message.js` — no bare "Operation aborted" line.

### User config (`custom/user-config/` → `~/.config/little-coder/`)
- `extensions/`:
  - `web-setup.ts` — `/web-setup` shows/sets the cascade (`search|fetch|raw|page a,b,c`, `key <name> <key>`, `<name>` to front, `reset`);
  - `py-repl.ts` — `python` (runs code in the scratch uv env) + `python_env` (add/remove libs, switch interpreter);
  - `freectl-model.ts` — footer shows which upstream model answered on the freectl router;
  - `manage.ts`, `raw-command.ts`, `system-command.ts`, `lcraw.ts`, `cyberext.ts`, `compaction-compact-swap.ts`, `dispatch-compact-swap.ts`, `.manage-ext/`, `.disabled/`.
- `agent/web.json` — cascade order from a blind ranking (websearch: linkup > tavily > exa > cohere > geminiLlm > zai > groq > jina > openrouter …; webfetch: openrouter > freectlCloud > groq > cohere > zai > geminiLlm > exa > tavily > firecrawl > gemini …).
- `agent/settings.json`, `agent/config.yml`, `disabled-tools.json`, `known-tools.json`, `environment/` (uv project).

Paths inside some extensions/settings are from the original machine (`C:\Users\henri\...`); adjust them if your user name differs.
