#!/usr/bin/env bash
# UNOview edge machine setup for Linux and macOS (native processes, no Docker).
#
#   CENTRAL_URL=wss://vms.example.com/api/edge/connect EDGE_TOKEN=<agentId>.<secret> scripts/edge/setup-unix.sh
#
# Downloads a pinned MediaMTX release, writes .env.edge (mode 600, random internal MediaMTX
# password), then starts MediaMTX and the edge agent. Run from a checked-out repository
# with Node.js >= 22 installed. Secrets are read from the environment/prompt, never stored in this script.
#
# EDGE_PREPARE_ONLY=1 does everything except start the processes (used by install-linux-service.sh and the
# auto-updater; a systemd service runs MediaMTX and the agent instead).
set -euo pipefail

MEDIAMTX_VERSION="1.21.4"   # keep in sync with docker-compose.yml
# On-edge analytics model: YOLOX-s ONNX (Apache-2.0), official Megvii-BaseDetection/YOLOX release asset.
YOLOX_URL="https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_s.onnx"
YOLOX_SHA256="c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DIR="${EDGE_HOME:-$ROOT/.edge}"
ENV_FILE="$ROOT/.env.edge"

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) echo "unsupported OS: $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arch=amd64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac
# MediaMTX publishes arm64 for Linux as "arm64v8".
[ "$os-$arch" = "linux-arm64" ] && arch=arm64v8

: "${CENTRAL_URL:=}"
: "${EDGE_TOKEN:=}"
# A finished setup keeps its answers in .env.edge; do not ask again on re-runs.
if { [ -z "$CENTRAL_URL" ] || [ -z "$EDGE_TOKEN" ]; } && [ -f "$ENV_FILE" ]; then
  set -a; . "$ENV_FILE"; set +a
fi
[ -n "$CENTRAL_URL" ] || read -r -p "Central URL (wss://.../api/edge/connect): " CENTRAL_URL
[ -n "$EDGE_TOKEN" ] || { read -r -s -p "Edge token (<agentId>.<secret>): " EDGE_TOKEN; echo; }

command -v node >/dev/null || { echo "Node.js >= 22 is required" >&2; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || { echo "Node.js >= 22 is required (found $(node -v))" >&2; exit 1; }

mkdir -p "$DIR"
BIN="$DIR/mediamtx"
if [ ! -x "$BIN" ] || ! "$BIN" --version 2>/dev/null | grep -q "$MEDIAMTX_VERSION"; then
  archive="mediamtx_v${MEDIAMTX_VERSION}_${os}_${arch}.tar.gz"
  base="https://github.com/bluenviron/mediamtx/releases/download/v${MEDIAMTX_VERSION}"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  echo "Downloading MediaMTX v${MEDIAMTX_VERSION} (${os}/${arch})..."
  curl -fsSL "$base/$archive" -o "$tmp/$archive"
  if curl -fsSL "$base/checksums.sha256" -o "$tmp/checksums.sha256" 2>/dev/null; then
    (cd "$tmp" && grep " $archive\$" checksums.sha256 | { shasum -a 256 -c - 2>/dev/null || sha256sum -c -; })
  else
    echo "warning: checksums.sha256 not available; skipping verification" >&2
  fi
  tar -xzf "$tmp/$archive" -C "$tmp" mediamtx
  install -m 755 "$tmp/mediamtx" "$BIN"
fi

# --- On-edge analytics: model (SHA-256 verified) and FFmpeg. Analytics switches itself off, with a log line, if either is missing.
MODEL="$ROOT/models/yolox_s.onnx"
sha256_of() { if command -v shasum >/dev/null; then shasum -a 256 "$1" | cut -d' ' -f1; else sha256sum "$1" | cut -d' ' -f1; fi; }
mkdir -p "$ROOT/models"
if [ ! -f "$MODEL" ] || [ "$(sha256_of "$MODEL")" != "$YOLOX_SHA256" ]; then
  echo "Downloading the YOLOX-s analytics model (~36 MB)..."
  mtmp="$(mktemp)"
  if curl -fsSL "$YOLOX_URL" -o "$mtmp" && [ "$(sha256_of "$mtmp")" = "$YOLOX_SHA256" ]; then
    install -m 644 "$mtmp" "$MODEL"
  else
    echo "warning: could not download/verify the analytics model; analytics will stay off. Expected SHA-256 $YOLOX_SHA256" >&2
  fi
  rm -f "$mtmp"
fi
# --- Workforce face recognition models from the OpenCV Zoo (YuNet: MIT, SFace: Apache-2.0), pinned commit and SHA-256.
# Optional: without them people are still counted but never identified. Set WORKFORCE_FACE_RECOGNITION=false to skip.
ZOO="https://media.githubusercontent.com/media/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models"
fetch_model() { # url sha256 destination
  [ -f "$3" ] && [ "$(sha256_of "$3")" = "$2" ] && return 0
  local t; t="$(mktemp)"
  if curl -fsSL "$1" -o "$t" && [ "$(sha256_of "$t")" = "$2" ]; then install -m 644 "$t" "$3"
  else echo "warning: could not download/verify $(basename "$3"); face recognition will stay off" >&2; fi
  rm -f "$t"
}
if [ "${WORKFORCE_FACE_RECOGNITION:-true}" != "false" ]; then
  echo "Checking the face models (~37 MB on first run)..."
  fetch_model "$ZOO/face_detection_yunet/face_detection_yunet_2023mar.onnx" 8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4 "$ROOT/models/face_detection_yunet_2023mar.onnx"
  fetch_model "$ZOO/face_recognition_sface/face_recognition_sface_2021dec.onnx" 0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79 "$ROOT/models/face_recognition_sface_2021dec.onnx"
fi
if [ -n "${FFMPEG_PATH:-}" ] || command -v ffmpeg >/dev/null; then
  echo "FFmpeg: ${FFMPEG_PATH:-$(command -v ffmpeg)}"
elif [ "$os" = darwin ] && command -v brew >/dev/null; then
  echo "Installing FFmpeg with Homebrew..."
  brew install ffmpeg || echo "warning: brew install ffmpeg failed; analytics will stay off until FFmpeg is installed" >&2
else
  echo "warning: FFmpeg not found; on-edge analytics will stay off." >&2
  if [ "$os" = darwin ]; then echo "         Install it with:  brew install ffmpeg" >&2
  else echo "         Install it with:  sudo apt install ffmpeg   (or your distribution's package), or set FFMPEG_PATH" >&2; fi
fi

if [ ! -f "$ENV_FILE" ]; then
  umask 077
  pass="$(openssl rand -base64 24 | tr -d '/+=\n')"
  cat > "$ENV_FILE" <<EOF
CENTRAL_URL=$CENTRAL_URL
EDGE_TOKEN=$EDGE_TOKEN
EDGE_MEDIA_HOST=127.0.0.1
RTSP_PROXY_LISTEN_HOST=127.0.0.1
EDGE_MEDIAMTX_API_URL=http://127.0.0.1:9997
EDGE_MEDIAMTX_WEBRTC_URL=http://127.0.0.1:8889
EDGE_MEDIAMTX_USER=unoview
EDGE_MEDIAMTX_PASS=$pass
# Public/LAN address browsers should use to reach WebRTC ICE (optional):
# MTX_WEBRTCADDITIONALHOSTS=
# DEVICE_ALLOWED_CIDRS=192.168.0.0/16,10.0.0.0/8
EOF
  echo "Wrote $ENV_FILE (mode 600)"
else
  echo "Using existing $ENV_FILE"
fi

if [ ! -f "$ROOT/apps/edge-agent/dist/main.js" ]; then
  echo "Building the edge agent..."
  (cd "$ROOT" && npm ci && npm run build -w @unoview/device-sdk && npm run build -w @unoview/edge-agent)
fi

if [ "${EDGE_PREPARE_ONLY:-}" = 1 ]; then
  echo "Prepared (MediaMTX, models, build). Not starting anything because EDGE_PREPARE_ONLY=1."
  exit 0
fi

set -a; . "$ENV_FILE"; set +a
export MTX_AUTHINTERNALUSERS_0_USER="$EDGE_MEDIAMTX_USER" MTX_AUTHINTERNALUSERS_0_PASS="$EDGE_MEDIAMTX_PASS"

# MediaMTX output goes to the terminal AND a file the agent follows, so it shows up in the web interface (Edge logs).
# The file starts empty on every run, so it cannot grow without bound across restarts.
mkdir -p "$ROOT/.edge"
MTX_LOG="$ROOT/.edge/mediamtx.log"
: > "$MTX_LOG"
export EDGE_LOG_FILES="${EDGE_LOG_FILES:-$MTX_LOG}"
"$BIN" "$ROOT/infra/mediamtx/edge.yml" > >(tee -a "$MTX_LOG") 2>&1 &
MTX_PID=$!
trap 'kill $MTX_PID 2>/dev/null || true' EXIT INT TERM
echo "MediaMTX started (pid $MTX_PID). Allow UDP/TCP 8189 if the OS asks. Starting the edge agent..."
cd "$ROOT" && node apps/edge-agent/dist/main.js
