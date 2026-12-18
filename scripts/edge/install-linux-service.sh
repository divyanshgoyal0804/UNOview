#!/usr/bin/env bash
# Turns a Linux machine into an unattended UNOview edge box. Run once, as root, from the checked-out repository:
#
#   sudo CENTRAL_URL=wss://vms.example.com/api/edge/connect EDGE_TOKEN=<agentId>.<secret> scripts/edge/install-linux-service.sh
#
# Afterwards, with nobody logged in:
#   * after a power cut the machine boots (set "Restore on AC power loss: Power On" in the BIOS, see docs/EDGE_LINUX.md),
#     starts MediaMTX and the edge agent, and the agent reconnects to the web interface by itself;
#   * a crashed process is restarted within seconds, forever;
#   * every few minutes the machine checks git for a new version, builds it, restarts, and rolls back if it fails;
#   * logs survive reboots and appear in the web interface under "Edge logs".
#
# Prerequisites it does not install for you: Node.js >= 22, git, curl, ffmpeg (sudo apt install git curl ffmpeg).
# Optional: EDGE_SERVICE_USER (default unoview), EDGE_UPDATE_BRANCH (default main), EDGE_UPDATE_INTERVAL (default 5min),
# EDGE_AUTO_UPDATE=0 to skip the updater.
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
[ "$(uname -s)" = Linux ] && command -v systemctl >/dev/null || { echo "this installer needs Linux with systemd" >&2; exit 1; }
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SVC_USER="${EDGE_SERVICE_USER:-unoview}"
BRANCH="${EDGE_UPDATE_BRANCH:-main}"
INTERVAL="${EDGE_UPDATE_INTERVAL:-5min}"
UNIT_DIR=/etc/systemd/system

for c in node git curl; do command -v "$c" >/dev/null || { echo "missing: $c (Node.js >= 22, git and curl are required)" >&2; exit 1; }; done
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || { echo "Node.js >= 22 is required (found $(node -v))" >&2; exit 1; }
command -v ffmpeg >/dev/null || echo "warning: ffmpeg is not installed; on-edge AI stays off until you run: sudo apt install ffmpeg" >&2
[ -d "$ROOT/.git" ] || echo "warning: $ROOT is not a git checkout; auto-update will do nothing" >&2
NODE_BIN="$(command -v node)"

# Dedicated unprivileged user; it owns the checkout and may read the journal (to ship MediaMTX logs).
id "$SVC_USER" >/dev/null 2>&1 || useradd --system --create-home --home-dir "/var/lib/$SVC_USER" --shell /usr/sbin/nologin "$SVC_USER"
usermod -aG systemd-journal "$SVC_USER" 2>/dev/null || true
# GPU video decoding (VAAPI) needs access to /dev/dri.
for g in render video; do getent group "$g" >/dev/null 2>&1 && { usermod -aG "$g" "$SVC_USER" 2>/dev/null || true; }; done
command -v vainfo >/dev/null 2>&1 || echo "for GPU video decoding: sudo apt install intel-media-va-driver vainfo"
chown -R "$SVC_USER":"$SVC_USER" "$ROOT"
# git refuses to run in a checkout owned by someone else; the service user owns it now.
runuser -u "$SVC_USER" -- git config --global --add safe.directory "$ROOT"

# Download MediaMTX and the models, build, write .env.edge. Starts nothing.
# Only explicit options override the service's existing .env.edge (including opt-outs).
edge_options=()
for key in WORKFORCE_FACE_MODEL_DIR WORKFORCE_FACE_RECOGNITION WORKFORCE_FACE_THREADS ANALYTICS_THREADS EDGE_FACE_MODELS EDGE_HWACCEL; do
  if [ -n "${!key:-}" ]; then edge_options+=("$key=${!key}"); fi
done
runuser -u "$SVC_USER" -- env EDGE_PREPARE_ONLY=1 "${edge_options[@]}" \
  CENTRAL_URL="${CENTRAL_URL:-}" EDGE_TOKEN="${EDGE_TOKEN:-}" PATH="$PATH" bash -c "cd '$ROOT' && npm ci --no-audit --no-fund && npm run build -w @unoview/device-sdk && npm run build -w @unoview/edge-agent && scripts/edge/setup-unix.sh"

ENV_FILE="$ROOT/.env.edge"
[ -f "$ENV_FILE" ] || { echo "$ENV_FILE was not created; set CENTRAL_URL and EDGE_TOKEN and run again" >&2; exit 1; }
# systemd cannot expand variables inside EnvironmentFile, so write the MediaMTX login explicitly (idempotent).
set -a; . "$ENV_FILE"; set +a
add_env() { grep -q "^$1=" "$ENV_FILE" || echo "$1=$2" >> "$ENV_FILE"; }
add_env MTX_AUTHINTERNALUSERS_0_USER "$EDGE_MEDIAMTX_USER"
add_env MTX_AUTHINTERNALUSERS_0_PASS "$EDGE_MEDIAMTX_PASS"
add_env EDGE_LOG_JOURNAL_UNITS "unoview-mediamtx,unoview-edge-update"
add_env EDGE_UPDATE_BRANCH "$BRANCH"
chown "$SVC_USER":"$SVC_USER" "$ENV_FILE"; chmod 600 "$ENV_FILE"

render() { # template destination
  sed -e "s|@ROOT@|$ROOT|g" -e "s|@USER@|$SVC_USER|g" -e "s|@NODE@|$NODE_BIN|g" -e "s|@INTERVAL@|$INTERVAL|g" "$1" > "$2"
}
for u in unoview-mediamtx.service unoview-edge.service; do render "$ROOT/scripts/edge/systemd/$u.in" "$UNIT_DIR/$u"; done

# The updater may restart exactly these two services, nothing else.
SYSTEMCTL="$(command -v systemctl)"
SUDOERS=/etc/sudoers.d/unoview-edge
cat > "$SUDOERS.tmp" <<EOF
$SVC_USER ALL=(root) NOPASSWD: $SYSTEMCTL restart unoview-mediamtx, $SYSTEMCTL restart unoview-edge
EOF
chmod 440 "$SUDOERS.tmp"
visudo -cf "$SUDOERS.tmp" >/dev/null && mv "$SUDOERS.tmp" "$SUDOERS" || { rm -f "$SUDOERS.tmp"; echo "could not validate the sudoers rule" >&2; exit 1; }

# Logs survive a power cut (the default is memory-only on some systems) and cannot fill the disk.
mkdir -p /var/log/journal /etc/systemd/journald.conf.d
printf '[Journal]\nStorage=persistent\nSystemMaxUse=500M\n' > /etc/systemd/journald.conf.d/unoview.conf
systemctl restart systemd-journald || true
# Attendance and alerts depend on a correct clock.
timedatectl set-ntp true 2>/dev/null || true

systemctl daemon-reload
systemctl enable --now unoview-mediamtx.service unoview-edge.service
if [ "${EDGE_AUTO_UPDATE:-1}" != 0 ]; then
  render "$ROOT/scripts/edge/systemd/unoview-edge-update.service.in" "$UNIT_DIR/unoview-edge-update.service"
  render "$ROOT/scripts/edge/systemd/unoview-edge-update.timer.in" "$UNIT_DIR/unoview-edge-update.timer"
  systemctl daemon-reload
  systemctl enable --now unoview-edge-update.timer
fi

echo
echo "Installed. The edge agent starts at every boot and restarts if it crashes."
echo "  status:   systemctl status unoview-edge unoview-mediamtx"
echo "  on this machine: journalctl -u unoview-edge -f     (or open Edge logs in the web interface)"
[ "${EDGE_AUTO_UPDATE:-1}" != 0 ] && echo "  updates:  every $INTERVAL from git branch '$BRANCH' (systemctl list-timers unoview-edge-update.timer)"
echo "Remember the BIOS setting so the machine powers itself on after an outage."
