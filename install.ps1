[CmdletBinding()]
param([string]$CodexHome = (Join-Path $HOME '.codex'), [switch]$Force)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path $PSScriptRoot).Path
foreach ($command in @('node','codex')) {
  if (-not (Get-Command $command -ErrorAction SilentlyContinue)) { throw "Missing command: $command" }
}
$templates = @{'csv.automation.toml.template'='csv';'auction-925.automation.toml.template'='a-9-25-v2-2'}
foreach ($entry in $templates.GetEnumerator()) {
  $dir = Join-Path (Join-Path $CodexHome 'automations') $entry.Value
  $toml = Join-Path $dir 'automation.toml'
  if ((Test-Path $toml) -and -not $Force) { Write-Host "Skipped existing: $toml"; continue }
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $escapedRepo = $repo.Replace('\','\\')
  $content = Get-Content -Raw -Encoding utf8 (Join-Path $repo "automations/$($entry.Key)")
  $rendered = $content.Replace('{{REPO_ROOT}}',$escapedRepo)
  [IO.File]::WriteAllText($toml, $rendered, [Text.UTF8Encoding]::new($false))
  Write-Host "Installed: $toml"
}
Write-Host 'Installation complete. Restart Codex Desktop.'
