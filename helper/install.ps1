<#
  Registers the SnapGrab Helper (native-messaging host) for the current Windows user.
  Writes only to this folder and to HKCU (no admin rights needed).

    powershell -ExecutionPolicy Bypass -File helper\install.ps1
    powershell -ExecutionPolicy Bypass -File helper\install.ps1 -ExtensionId abcdefghijklmnopabcdefghijklmnop
    powershell -ExecutionPolicy Bypass -File helper\install.ps1 -Uninstall

  Chrome-family browsers only let listed extension IDs talk to the helper. The ID of an
  unpacked extension is derived from its folder path, so the installer works it out;
  pass -ExtensionId (as shown in SnapGrab's popup) if you loaded it from somewhere else.
#>
param(
  [string[]]$ExtensionId = @(),
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$HostName = 'dev.snapgrab.helper'
$HelperDir = $PSScriptRoot
$ExtDir = Split-Path -Parent $HelperDir
$FirefoxId = 'snapgrab@edgepixeltech'

# Registry locations each browser reads native-messaging hosts from.
$ChromeKeys = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts',
  'HKCU:\Software\Chromium\NativeMessagingHosts',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts',
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts',
  'HKCU:\Software\Vivaldi\NativeMessagingHosts'
)
$FirefoxKeys = @('HKCU:\Software\Mozilla\NativeMessagingHosts')

if ($Uninstall) {
  foreach ($k in $ChromeKeys + $FirefoxKeys) {
    if (Test-Path "$k\$HostName") { Remove-Item "$k\$HostName" -Recurse -Force }
  }
  foreach ($f in 'snapgrab_helper.bat', "$HostName.chrome.json", "$HostName.firefox.json") {
    if (Test-Path (Join-Path $HelperDir $f)) { Remove-Item (Join-Path $HelperDir $f) -Force }
  }
  Write-Host 'SnapGrab Helper removed.'
  return
}

# --- Python -----------------------------------------------------------------
$python = $null
try { $python = (& py -3 -c 'import sys; print(sys.executable)' 2>$null | Select-Object -Last 1) } catch {}
if (-not $python) {
  $cmd = Get-Command python -ErrorAction SilentlyContinue |
    Where-Object { $_.Source -notmatch '\\WindowsApps\\' } | Select-Object -First 1
  if ($cmd) { $python = (& $cmd.Source -c 'import sys; print(sys.executable)' | Select-Object -Last 1) }
}
if (-not $python -or -not (Test-Path $python)) {
  throw 'Python 3 was not found. Install it from https://www.python.org/ (tick "Add python.exe to PATH") and run this again.'
}

# --- Launcher + host manifests ------------------------------------------------
$bat = Join-Path $HelperDir 'snapgrab_helper.bat'
Set-Content -Path $bat -Encoding ASCII -Value "@echo off`r`n`"$python`" -u `"%~dp0snapgrab_helper.py`" %*"

function Get-UnpackedId([string]$path) {
  # Chromium: an unpacked extension's ID is SHA-256 of its UTF-16 path, first 32 hex digits mapped 0-f -> a-p.
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $hash = $sha.ComputeHash([System.Text.Encoding]::Unicode.GetBytes($path))
  -join ($hash[0..15] | ForEach-Object { '{0:x2}' -f $_ } | ForEach-Object { $_.ToCharArray() } |
    ForEach-Object { [char]([int][char]'a' + [Convert]::ToInt32([string]$_, 16)) })
}
$variants = @($ExtDir, ($ExtDir.Substring(0, 1).ToLower() + $ExtDir.Substring(1)), ($ExtDir.Substring(0, 1).ToUpper() + $ExtDir.Substring(1))) | Select-Object -Unique
$ids = @($ExtensionId) + ($variants | ForEach-Object { Get-UnpackedId $_ }) |
  Where-Object { $_ -match '^[a-p]{32}$' } | Select-Object -Unique

$chromeManifest = [ordered]@{
  name = $HostName
  description = 'SnapGrab Helper: saves media with yt-dlp'
  path = $bat
  type = 'stdio'
  allowed_origins = @($ids | ForEach-Object { "chrome-extension://$_/" })
}
$firefoxManifest = [ordered]@{
  name = $HostName
  description = 'SnapGrab Helper: saves media with yt-dlp'
  path = $bat
  type = 'stdio'
  allowed_extensions = @($FirefoxId)
}
$chromeJson = Join-Path $HelperDir "$HostName.chrome.json"
$firefoxJson = Join-Path $HelperDir "$HostName.firefox.json"
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText($chromeJson, ($chromeManifest | ConvertTo-Json -Depth 4), $utf8)
[IO.File]::WriteAllText($firefoxJson, ($firefoxManifest | ConvertTo-Json -Depth 4), $utf8)

foreach ($k in $ChromeKeys) {
  New-Item -Path "$k\$HostName" -Force | Out-Null
  Set-Item -Path "$k\$HostName" -Value $chromeJson
}
foreach ($k in $FirefoxKeys) {
  New-Item -Path "$k\$HostName" -Force | Out-Null
  Set-Item -Path "$k\$HostName" -Value $firefoxJson
}

# --- Report ------------------------------------------------------------------------
Write-Host "SnapGrab Helper registered for Chrome, Edge, Brave, Vivaldi, Chromium and Firefox."
Write-Host "  Python:        $python"
Write-Host "  Chrome IDs:    $($ids -join ', ')"
$check = & $python -c "import json,sys; sys.path.insert(0, r'$HelperDir'); import snapgrab_helper as h; c=h.load_config(); y=h.find_ytdlp(c); print(json.dumps({'ytdlp': ' '.join(y) if y else None, 'ffmpeg': h.find_ffmpeg(c), 'downloads': str(h.downloads_dir(c))}))"
$info = $check | ConvertFrom-Json
if ($info.ytdlp) { Write-Host "  yt-dlp:        $($info.ytdlp)" } else { Write-Host '  yt-dlp:        NOT FOUND - install it:  winget install yt-dlp.yt-dlp' -ForegroundColor Yellow }
if ($info.ffmpeg) { Write-Host "  ffmpeg:        $($info.ffmpeg)" } else { Write-Host '  ffmpeg:        not found (optional; needed for best quality and MP3):  winget install yt-dlp.FFmpeg' -ForegroundColor Yellow }
Write-Host "  Saves into:    $($info.downloads)"
Write-Host 'Restart the browser (or reload SnapGrab), then open the SnapGrab popup to check the helper status.'
