#!/bin/zsh
# Keeps this fork in sync with pingdotgg/t3code and keeps the fork's build installed as the desktop app.
# Run by the LaunchAgent that install.sh sets up (every 30 minutes); safe to run by hand too.
#
#   1. Sync (at most every SYNC_EVERY_HOURS): fetch the fork and the original repo into a private clone,
#      merge the original's main into the fork's main. A conflict stops here with a notification and a note
#      in CONFLICT.txt; nothing is guessed. A clean merge is checked (typecheck, i18n, lint) and pushed.
#   2. Build: when main has moved since the last build, build the macOS app (unsigned, no update feed,
#      so its own updater stays off and never swaps back to the official build).
#   3. Install: replace /Applications/T3 Code (Beta).app, but only while T3 Code is closed. If it is open,
#      the build waits in pending/ and installs on the first run after you quit it.
#
# Everything lives in ~/Library/Application Support/T3ForkUpdater (log: update.log). Your own checkout is
# never touched. Pass --now to skip the sync interval, --no-sync to only install a pending build.
set -uo pipefail
setopt extended_glob

BASE="$HOME/Library/Application Support/T3ForkUpdater"
REPO="$BASE/t3code"
LOG="$BASE/update.log"
FORK_URL="https://github.com/pivaszbs/t3code.git"
UPSTREAM_URL="https://github.com/pingdotgg/t3code.git"
APP_NAME="T3 Code (Beta).app"
APP_PATH="/Applications/$APP_NAME"
SYNC_EVERY_HOURS=12
FORCE=0; NO_SYNC=0
for arg in "$@"; do
  case "$arg" in
    --now) FORCE=1 ;;
    --no-sync) NO_SYNC=1 ;;
  esac
done

mkdir -p "$BASE"
export PATH="$HOME/.local/share/vite-plus/bin:/opt/homebrew/bin:$HOME/.cargo/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
exec >>"$LOG" 2>&1
log() { print -r -- "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }
notify() {
  /usr/bin/osascript -e "display notification \"${2//\"/\\\"}\" with title \"${1//\"/\\\"}\"" >/dev/null 2>&1 || true
}
# Keep the log to the last ~4000 lines.
if [[ -f "$LOG" ]] && (( $(wc -l <"$LOG") > 5000 )); then
  tail -n 4000 "$LOG" >"$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi

# One run at a time; a lock older than 4 hours is from a run that died.
LOCK="$BASE/lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  if [[ -n "$(find "$LOCK" -maxdepth 0 -mmin +240 2>/dev/null)" ]]; then
    rm -rf "$LOCK"; mkdir "$LOCK" || exit 0
  else
    exit 0
  fi
fi
trap 'rm -rf "$LOCK"' EXIT

# pgrep -f takes a regex: escape the app name's parentheses and dots so "(Beta)" matches literally.
t3_running() { /usr/bin/pgrep -f "${APP_NAME//(#m)[().]/\\$MATCH}/Contents/MacOS/" >/dev/null 2>&1; }

install_pending() {
  local pending="$BASE/pending/$APP_NAME"
  [[ -d "$pending" ]] || return 0
  if t3_running; then
    return 0
  fi
  log "installing $(cat "$BASE/pending/commit" 2>/dev/null)"
  rm -rf "$BASE/previous"; mkdir -p "$BASE/previous"
  if [[ -d "$APP_PATH" ]]; then
    /usr/bin/ditto "$APP_PATH" "$BASE/previous/$APP_NAME" || { log "could not back up the current app"; return 1; }
    rm -rf "$APP_PATH" || { log "could not remove the current app"; return 1; }
  fi
  if ! /usr/bin/ditto "$pending" "$APP_PATH"; then
    log "install failed; restoring the previous app"
    [[ -d "$BASE/previous/$APP_NAME" ]] && /usr/bin/ditto "$BASE/previous/$APP_NAME" "$APP_PATH"
    notify "T3 Code fork update failed" "The previous version is still installed. See update.log."
    return 1
  fi
  /usr/bin/xattr -dr com.apple.quarantine "$APP_PATH" 2>/dev/null || true
  cp "$BASE/pending/commit" "$BASE/installed-commit" 2>/dev/null || true
  rm -rf "$BASE/pending"
  log "installed"
  notify "T3 Code updated" "Your fork's build ($(cut -c1-10 "$BASE/installed-commit" 2>/dev/null)) is installed."
}

# A build waiting from an earlier run goes in first, if T3 Code is closed.
install_pending
(( NO_SYNC )) && exit 0

git_auth=(-c credential.helper= -c "credential.helper=!gh auth git-credential")

if [[ ! -d "$REPO/.git" ]]; then
  log "cloning the fork"
  git "${git_auth[@]}" clone --quiet "$FORK_URL" "$REPO" || { log "clone failed"; exit 1; }
  git -C "$REPO" remote add upstream "$UPSTREAM_URL"
fi
cd "$REPO" || exit 1

# Sync at most every SYNC_EVERY_HOURS (unless --now).
STAMP="$BASE/last-sync"
if (( ! FORCE )) && [[ -f "$STAMP" ]] && [[ -z "$(find "$STAMP" -mmin +$((SYNC_EVERY_HOURS * 60)) 2>/dev/null)" ]]; then
  exit 0
fi
log "sync: fetching"
if ! { git "${git_auth[@]}" fetch --quiet --prune origin && git "${git_auth[@]}" fetch --quiet --prune upstream; }; then
  log "fetch failed (offline?)"; exit 0
fi
touch "$STAMP"
git checkout --quiet -B main origin/main && git reset --quiet --hard origin/main && git clean -fdq

if git merge-base --is-ancestor upstream/main HEAD; then
  log "sync: fork already has everything from the original"
  rm -f "$BASE/CONFLICT.txt"
else
  behind=$(git rev-list --count HEAD..upstream/main)
  log "sync: merging $behind new commits from the original"
  merged_catalogs=()
  if ! git -c user.name="T3 fork updater" -c user.email="noreply@users.noreply.github.com" \
      merge --quiet --no-verify --no-edit -m "Merge pingdotgg/t3code main (automatic)" upstream/main; then
    # Translation catalogs conflict on nearly every merge and resolve mechanically; anything else waits for you.
    merged_catalogs=($(/usr/bin/python3 "$BASE/merge-translations.py"))
    (( ${#merged_catalogs} )) && log "sync: combined ${#merged_catalogs} translation catalogs"
  fi
  if [[ -n "$(git diff --name-only --diff-filter=U)" ]]; then
    conflicted=$(git diff --name-only --diff-filter=U)
    git merge --abort
    {
      print -r -- "Automatic merge of $behind commits from pingdotgg/t3code stopped on a conflict ($(date))."
      print -r -- "Merge by hand in your checkout: git fetch upstream && git merge upstream/main"
      print -r -- ""; print -r -- "$conflicted"
    } >"$BASE/CONFLICT.txt"
    log "sync: conflict in: ${conflicted//$'\n'/, }"
    notify "T3 Code fork needs a hand merge" "$behind new commits conflict with your changes. See CONFLICT.txt in T3ForkUpdater."
    exit 0
  fi
  if [[ -f .git/MERGE_HEAD ]]; then
    git -c user.name="T3 fork updater" -c user.email="noreply@users.noreply.github.com" \
      commit --quiet --no-verify --no-edit || { log "sync: could not commit the merge"; git merge --abort; exit 1; }
  fi
  rm -f "$BASE/CONFLICT.txt"
  log "sync: merged; installing dependencies and checking"
  if ! vp i --frozen-lockfile >/dev/null 2>&1 && ! vp i >/dev/null 2>&1; then
    log "sync: dependency install failed; not pushing"; notify "T3 Code fork update stopped" "Installing dependencies failed after the merge. See update.log."; exit 1
  fi
  if (( ${#merged_catalogs} )); then
    # Fork strings whose feature upstream replaced are now unused; drop them from every catalog.
    dropped=$(vp run i18n:check 2>&1 | /usr/bin/python3 "$BASE/merge-translations.py" --drop-stale)
    [[ -n "$dropped" ]] && log "sync: dropped unused translation keys: ${dropped//$'\n'/, }"
    vp fmt apps/*/src/i18n/translations/*.json >/dev/null 2>&1
    git add apps/*/src/i18n/translations
    git -c user.name="T3 fork updater" -c user.email="noreply@users.noreply.github.com" \
      commit --quiet --no-verify -m "Format merged translation catalogs" >/dev/null 2>&1 || true
  fi
  changed=($(git diff --name-only --diff-filter=AM upstream/main -- 'apps/*.ts' 'apps/*.tsx' 'packages/*.ts' 'packages/*.tsx'))
  if ! vp run typecheck >"$BASE/check.log" 2>&1 || ! vp run i18n:check >>"$BASE/check.log" 2>&1 \
      || ! vp lint "${changed[@]}" >>"$BASE/check.log" 2>&1; then
    log "sync: checks failed after the merge; not pushing (see check.log)"
    notify "T3 Code fork update stopped" "The merged code fails its checks. See check.log in T3ForkUpdater."
    exit 1
  fi
  if ! git "${git_auth[@]}" push --quiet origin HEAD:main; then
    log "sync: push failed; will retry next run"; exit 1
  fi
  log "sync: pushed $(git rev-parse --short HEAD)"
fi

# Build when main moved since the last build or install.
head=$(git rev-parse HEAD)
built=$(cat "$BASE/pending/commit" 2>/dev/null || cat "$BASE/installed-commit" 2>/dev/null || true)
if [[ "$head" == "$built" ]]; then
  exit 0
fi
log "build: $head"
vp i --frozen-lockfile >/dev/null 2>&1 || vp i >/dev/null 2>&1
rm -rf release
if ! vp run dist:desktop:dmg:arm64 >"$BASE/build.log" 2>&1; then
  log "build failed (see build.log)"; notify "T3 Code fork build failed" "See build.log in T3ForkUpdater."; exit 1
fi
zip=$(ls release/*arm64*.zip 2>/dev/null | head -1)
if [[ -z "$zip" ]]; then
  log "build produced no zip"; exit 1
fi
rm -rf "$BASE/pending" && mkdir -p "$BASE/pending"
/usr/bin/ditto -x -k "$zip" "$BASE/pending" || { log "unzip failed"; exit 1; }
[[ -d "$BASE/pending/$APP_NAME" ]] || { log "no $APP_NAME in the build"; rm -rf "$BASE/pending"; exit 1; }
print -r -- "$head" >"$BASE/pending/commit"
log "build: ready"
if t3_running; then
  notify "T3 Code update ready" "Your fork's new build installs the next time T3 Code is closed."
fi
install_pending
