#!/bin/sh
# Run agentdeck in the background on macOS as a launchd agent: starts at login,
# restarts if it crashes, logs to ~/Library/Logs/agentdeck.log.
#
#   sh scripts/service.sh install     build, install and start the service
#   sh scripts/service.sh uninstall   stop it and remove it
#   sh scripts/service.sh restart     rebuild and restart (after git pull)
#   sh scripts/service.sh status      show whether it is running
#   sh scripts/service.sh logs        follow the log
set -eu

LABEL="local.agentdeck"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/agentdeck.log"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
DOMAIN="gui/$(id -u)"

if [ "$(uname)" != "Darwin" ]; then
  echo "This script uses launchd and only works on macOS. Run 'npm start' instead." >&2
  exit 1
fi

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

install() {
  NPM="$(command -v npm || true)"
  if [ -z "$NPM" ]; then
    echo "npm not found on PATH." >&2
    exit 1
  fi
  if ! command -v claude >/dev/null 2>&1; then
    echo "Warning: 'claude' is not on PATH; the dashboard will not see live agent state." >&2
  fi

  mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
  # launchd starts with a bare PATH, so save the current one: it is how the
  # service finds node, claude, git and gh.
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$NPM")</string>
    <string>start</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml_escape "$REPO")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$(xml_escape "$PATH")</string>
    <key>PORT</key><string>$(xml_escape "${PORT:-4000}")</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$(xml_escape "$LOG")</string>
  <key>StandardErrorPath</key><string>$(xml_escape "$LOG")</string>
</dict>
</plist>
EOF

  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  launchctl bootstrap "$DOMAIN" "$PLIST"
  echo "Installed $LABEL. It builds on first start, then serves http://localhost:${PORT:-4000}"
  echo "Logs: $LOG"
}

uninstall() {
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Removed $LABEL."
}

restart() {
  if [ ! -f "$PLIST" ]; then
    echo "Not installed. Run: npm run service:install" >&2
    exit 1
  fi
  launchctl kickstart -k "$DOMAIN/$LABEL"
  echo "Restarting $LABEL (it rebuilds first). Logs: $LOG"
}

status() {
  if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
    # top-level keys only (one leading tab); nested sections repeat "state"
    launchctl print "$DOMAIN/$LABEL" | grep -E "^$(printf '\t')(state|pid|last exit code) ="
  else
    echo "Not installed."
  fi
}

case "${1:-}" in
  install) install ;;
  uninstall) uninstall ;;
  restart) restart ;;
  status) status ;;
  logs) touch "$LOG"; exec tail -f "$LOG" ;;
  *)
    echo "Usage: sh scripts/service.sh {install|uninstall|restart|status|logs}" >&2
    exit 1
    ;;
esac
