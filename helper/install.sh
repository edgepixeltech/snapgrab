#!/bin/sh
# Registers the SnapGrab Helper (native-messaging host) for the current macOS or Linux user.
#   sh helper/install.sh [--extension-id ID]... [--uninstall]
# Chrome-family browsers need the extension's ID: copy it from SnapGrab's popup.
set -e
HOST=dev.snapgrab.helper
DIR=$(cd "$(dirname "$0")" && pwd)
IDS=""
UNINSTALL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --extension-id) IDS="$IDS $2"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) echo "unknown option $1"; exit 1 ;;
  esac
done

# Directory lists are newline-separated (some paths contain spaces).
NL='
'
if [ "$(uname)" = Darwin ]; then
  S="$HOME/Library/Application Support"
  CHROME_DIRS="$S/Google/Chrome/NativeMessagingHosts$NL$S/Chromium/NativeMessagingHosts$NL$S/Microsoft Edge/NativeMessagingHosts$NL$S/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  FIREFOX_DIRS="$S/Mozilla/NativeMessagingHosts"
else
  C="${XDG_CONFIG_HOME:-$HOME/.config}"
  CHROME_DIRS="$C/google-chrome/NativeMessagingHosts$NL$C/chromium/NativeMessagingHosts$NL$C/microsoft-edge/NativeMessagingHosts$NL$C/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  FIREFOX_DIRS="$HOME/.mozilla/native-messaging-hosts"
fi
IFS_SAVE=$IFS

if [ $UNINSTALL = 1 ]; then
  IFS=$NL
  for d in $CHROME_DIRS $FIREFOX_DIRS; do rm -f "$d/$HOST.json"; done
  IFS=$IFS_SAVE
  rm -f "$DIR/snapgrab_helper.sh"
  echo "SnapGrab Helper removed."; exit 0
fi

PY=$(command -v python3 || true)
[ -n "$PY" ] || { echo "python3 not found"; exit 1; }
LAUNCH="$DIR/snapgrab_helper.sh"
printf '#!/bin/sh\nexec "%s" -u "%s/snapgrab_helper.py" "$@"\n' "$PY" "$DIR" > "$LAUNCH"
chmod +x "$LAUNCH"

ORIGINS=""
for id in $IDS; do ORIGINS="$ORIGINS${ORIGINS:+, }\"chrome-extension://$id/\""; done
[ -n "$ORIGINS" ] || echo "Note: no --extension-id given; Chrome-family browsers won't connect until you rerun with the ID from SnapGrab's popup."

IFS=$NL
for d in $CHROME_DIRS; do
  mkdir -p "$d"
  printf '{\n  "name": "%s",\n  "description": "SnapGrab Helper: saves media with yt-dlp",\n  "path": "%s",\n  "type": "stdio",\n  "allowed_origins": [%s]\n}\n' "$HOST" "$LAUNCH" "$ORIGINS" > "$d/$HOST.json"
done
for d in $FIREFOX_DIRS; do
  mkdir -p "$d"
  printf '{\n  "name": "%s",\n  "description": "SnapGrab Helper: saves media with yt-dlp",\n  "path": "%s",\n  "type": "stdio",\n  "allowed_extensions": ["snapgrab@edgepixeltech"]\n}\n' "$HOST" "$LAUNCH" > "$d/$HOST.json"
done
IFS=$IFS_SAVE

echo "SnapGrab Helper registered."
command -v yt-dlp >/dev/null 2>&1 && echo "  yt-dlp: $(command -v yt-dlp)" || echo "  yt-dlp: NOT FOUND (install: pipx install yt-dlp, or your package manager)"
command -v ffmpeg >/dev/null 2>&1 && echo "  ffmpeg: $(command -v ffmpeg)" || echo "  ffmpeg: not found (optional; needed for best quality and MP3)"
echo "Restart the browser, then open the SnapGrab popup to check the helper status."
