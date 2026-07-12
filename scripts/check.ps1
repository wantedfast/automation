$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$files = Get-ChildItem (Join-Path $root 'tools') -Filter '*.mjs'
foreach ($file in $files) { & node --check $file.FullName; if ($LASTEXITCODE -ne 0) { throw "Syntax check failed: $($file.Name)" } }
Write-Host "Node syntax checks passed: $($files.Count) scripts"
$pattern = @('C:\\Users\\' + 'wangf', 'C:/Users/' + 'GERALT', 'One' + 'Drive', '123.56.' + '166.126') -join '|'
$matches = Get-ChildItem $root -Recurse -File | Where-Object { $_.FullName -notmatch '\\.git\\|test-codex-home-' } | Select-String -Pattern $pattern
if ($matches) { $matches | Format-Table Path,LineNumber,Line -AutoSize; throw 'Found a local path or production endpoint.' }
Write-Host 'Portability scan passed'
