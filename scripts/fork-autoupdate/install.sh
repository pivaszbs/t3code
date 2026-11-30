#!/bin/zsh
# Sets up the fork's auto-updater (update.sh) as a LaunchAgent that runs every 30 minutes and at login.
# Undo with: launchctl bootout gui/$(id -u)/com.t3code.fork-autoupdate && rm ~/Library/LaunchAgents/com.t3code.fork-autoupdate.plist
set -euo pipefail

LABEL="com.t3code.fork-autoupdate"
BASE="$HOME/Library/Application Support/T3ForkUpdater"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
mkdir -p "$BASE" "$HOME/Library/LaunchAgents"

# The agent runs a copy, so editing or switching branches in this checkout never changes what runs.
cp "$(dirname "$0")/update.sh" "$BASE/update.sh"
cp "$(dirname "$0")/merge-translations.py" "$BASE/merge-translations.py"
chmod +x "$BASE/update.sh"

cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/zsh</string><string>$BASE/update.sh</string></array>
  <key>StartInterval</key><integer>1800</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>$BASE/launchd.log</string>
  <key>StandardErrorPath</key><string>$BASE/launchd.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed $LABEL. Log: $BASE/update.log"
