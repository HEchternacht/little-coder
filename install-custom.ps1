# Installs this little-coder fork globally and copies the custom user config
# (extensions, settings, web cascade, python env) into ~/.config/little-coder.
# Existing config files are kept unless -Force; key-bearing files (web.json,
# models.json) are never overwritten if present.
#   powershell -ExecutionPolicy Bypass -File install-custom.ps1 [-Force] [-SkipNpm]
param([switch]$Force, [switch]$SkipNpm)
$ErrorActionPreference = "Stop"

$repo = "github:HEchternacht/little-coder#henri-setup"
$src = Join-Path $PSScriptRoot "custom\user-config"
$dst = Join-Path $HOME ".config\little-coder"

if (-not $SkipNpm) {
    Write-Host "npm install -g $repo"
    npm install -g $repo
    if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
}

$keyFiles = @("agent\web.json", "models.json")
Get-ChildItem $src -Recurse -File -Force | ForEach-Object {
    $rel = $_.FullName.Substring($src.Length + 1)
    $out = Join-Path $dst $rel
    $exists = Test-Path $out
    if ($exists -and ($keyFiles -contains $rel)) { Write-Host "keep   $rel (has your keys)"; return }
    if ($exists -and -not $Force) { Write-Host "keep   $rel (use -Force to overwrite)"; return }
    New-Item -ItemType Directory -Force (Split-Path $out) | Out-Null
    Copy-Item $_.FullName $out -Force
    Write-Host "copied $rel"
}

# python REPL scratch env (py-repl.ts) - needs uv on PATH
$envDir = Join-Path $dst "environment"
if (Get-Command uv -ErrorAction SilentlyContinue) {
    Push-Location $envDir
    try { uv sync } finally { Pop-Location }
} else {
    Write-Host "uv not found: install it (https://docs.astral.sh/uv/) then run 'uv sync' in $envDir"
}

Write-Host ""
Write-Host "Done. Put your API keys in $dst\agent\web.json and $dst\models.json (or /web-setup key <name> <key>)."
