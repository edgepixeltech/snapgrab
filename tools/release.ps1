# Builds SnapGrab release files into D:\snapgrab\dist.
#   powershell -ExecutionPolicy Bypass -File tools\release.ps1          -> unsigned builds only
#   $env:WEB_EXT_API_KEY='user:...'; $env:WEB_EXT_API_SECRET='...'
#   powershell -ExecutionPolicy Bypass -File tools\release.ps1 -Sign    -> also a Mozilla-signed .xpi
# Keys come from addons.mozilla.org > Developer Hub > Manage API Keys. They are read from the
# environment only and never written to disk.
param([switch]$Sign)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$dist = Join-Path $root 'dist'
$version = (Get-Content (Join-Path $root 'manifest.json') -Raw | ConvertFrom-Json).version
New-Item -ItemType Directory -Force $dist | Out-Null

$common = @('tools/**', 'dist/**', '**/__pycache__/**', '.git/**', '.gitignore', '.gitattributes', 'updates.json')
# Files install.ps1 / install.sh generate on each machine: never shipped.
$helperGenerated = @('helper/helper_log.txt', 'helper/snapgrab_helper.bat', 'helper/dev.snapgrab.helper.*.json', 'helper/helper_config.json')
$helperSources = @('install.ps1', 'install.sh', 'snapgrab_helper.py')

Push-Location $root
try {
  # 1. Chrome/Edge zip: extension + helper/ inside it (install.ps1 derives the unpacked
  #    extension ID from the folder above helper/, so the two must sit together).
  & npx --yes web-ext@10.9.0 build --source-dir . --artifacts-dir $dist --overwrite-dest `
      --filename "snapgrab-$version-chromium.zip" --ignore-files @($common + $helperGenerated)
  if ($LASTEXITCODE) { throw 'web-ext build failed' }

  # 2. Helper zip for Firefox users (Firefox identifies SnapGrab by its fixed ID, so any folder works)
  $helperZip = Join-Path $dist "snapgrab-helper-$version.zip"
  if (Test-Path $helperZip) { Remove-Item $helperZip }
  Compress-Archive -Path ($helperSources | ForEach-Object { Join-Path $root "helper\$_" }) -DestinationPath $helperZip

  $ignore = $common + @('helper/**', 'README.md')

  # 3. Mozilla signing (unlisted: not on the AMO store, installable in release Firefox)
  if ($Sign) {
    if (-not $env:WEB_EXT_API_KEY -or -not $env:WEB_EXT_API_SECRET) {
      throw 'Set WEB_EXT_API_KEY and WEB_EXT_API_SECRET first.'
    }
    & npx --yes web-ext@10.9.0 sign --source-dir . --artifacts-dir $dist --channel unlisted `
        --ignore-files @ignore
    if ($LASTEXITCODE) { throw 'web-ext sign failed' }
    $xpi = Get-ChildItem $dist -Filter '*.xpi' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    Move-Item -Force $xpi.FullName (Join-Path $dist "snapgrab-$version.xpi")
  }
} finally { Pop-Location }

Get-ChildItem $dist | Select-Object Name, Length
