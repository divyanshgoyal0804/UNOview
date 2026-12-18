#!/usr/bin/env bash
# UNOview edge auto-updater. Run by the unoview-edge-update.timer (every few minutes) as the unprivileged service user.
#
# Fetches EDGE_UPDATE_BRANCH (default: main) and, when it has new commits:
#   1. fast-forwards only (never merges, never force-resets to something that is not a descendant),
#   2. optionally requires a signed commit (EDGE_UPDATE_REQUIRE_SIGNED=1),
#   3. reinstalls dependencies when the lockfile changed, rebuilds, refreshes models/MediaMTX,
#   4. restarts the services and watches the agent for EDGE_UPDATE_HEALTH_SECONDS (default 45),
#   5. if the new version fails to build or does not stay up, rolls back to the previous commit and
#      remembers the bad commit so it is not retried until a newer one arrives.
# Everything is logged to the journal (shipped to the web interface as unit "unoview-edge-update").
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATE="${EDGE_HOME:-$ROOT/.edge}"
BRANCH="${EDGE_UPDATE_BRANCH:-main}"
HEALTH="${EDGE_UPDATE_HEALTH_SECONDS:-45}"
# Restarting services needs root; the installer allows exactly these two restarts via sudoers.
SUDO="${EDGE_UPDATE_SUDO-sudo -n}"
SERVICES=(unoview-mediamtx unoview-edge)
log() { echo "update: $*"; }

mkdir -p "$STATE"
cd "$ROOT"

# One run at a time.
exec 9>"$STATE/update.lock"
if command -v flock >/dev/null; then flock -n 9 || { log "another update is running"; exit 0; }; fi

git fetch --quiet origin "$BRANCH" || { log "cannot reach the git remote; will retry"; exit 0; }
current="$(git rev-parse HEAD)"
target="$(git rev-parse "origin/$BRANCH")"
[ "$current" != "$target" ] || exit 0

if [ -f "$STATE/bad-commit" ] && [ "$(cat "$STATE/bad-commit")" = "$target" ]; then
  log "skipping ${target:0:10}: it failed before and is still the newest commit"
  exit 0
fi
if ! git merge-base --is-ancestor "$current" "$target"; then
  log "refusing ${target:0:10}: it is not a fast-forward of ${current:0:10} (history was rewritten?)"
  exit 1
fi
if [ "${EDGE_UPDATE_REQUIRE_SIGNED:-}" = 1 ] && ! git verify-commit "$target" >/dev/null 2>&1; then
  log "refusing ${target:0:10}: the commit is not signed by a trusted key"
  exit 1
fi

if ! git diff --quiet || ! git diff --cached --quiet; then
  log "local edits present, refusing unattended update"
  exit 1
fi
log "updating ${current:0:10} -> ${target:0:10}"
git merge --ff-only --quiet "$target"

restart_all() { for s in "${SERVICES[@]}"; do $SUDO systemctl restart "$s"; done; }

build() {
  # Dependencies only when the lockfile moved; the build every time.
  # (No `set -e` effect here: the function runs inside `if`, so every step reports failure explicitly.)
  if ! git diff --quiet "$1" HEAD -- package-lock.json; then npm ci --no-audit --no-fund || return 1; fi
  npm run build -w @unoview/device-sdk >/dev/null || return 1
  npm run build -w @unoview/edge-agent >/dev/null || return 1
  EDGE_PREPARE_ONLY=1 "$ROOT/scripts/edge/setup-unix.sh" >/dev/null || return 1
}

rollback() {
  log "rolling back to ${current:0:10}"
  echo "$target" > "$STATE/bad-commit"
  git reset --hard --quiet "$current"
  build "$target" || log "rebuild of the previous version failed; check the machine"
  restart_all || true
}

if ! build "$current"; then
  log "build failed for ${target:0:10}"
  rollback
  exit 1
fi

restart_all
sleep "${EDGE_UPDATE_SETTLE_SECONDS:-3}"
pid="$(systemctl show -p MainPID --value unoview-edge)"
deadline=$((SECONDS + HEALTH))
while [ "$SECONDS" -lt "$deadline" ]; do
  if ! systemctl is-active --quiet unoview-edge || [ "$(systemctl show -p MainPID --value unoview-edge)" != "$pid" ]; then
    log "the new version did not stay up"
    rollback
    exit 1
  fi
  sleep "${EDGE_UPDATE_POLL_SECONDS:-3}"
done
rm -f "$STATE/bad-commit"
log "updated to ${target:0:10} and healthy"
