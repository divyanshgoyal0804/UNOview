# UNOview — ONVIF video management system (prototype)

UNOview discovers ONVIF cameras, NVRs and DVRs, authenticates to them, reads their
capabilities and media profiles, shows live video in the browser over WebRTC
(LL-HLS fallback), and searches and plays back recordings — through ONVIF Profile G,
or through the CP Plus/Dahua and Hikvision web APIs for recorders without ONVIF.
It is built for continuous monitoring: health checks, self-recovering streams and
playback that resumes after network drops. A separately deployable edge agent brings remote sites in
over an outbound connection. First hardware target: CP Plus cameras and NVRs.

> **Hardware status:** all features are tested with protocol fixtures, an ONVIF
> emulator and real media binaries — **not yet with a physical CP Plus device**.
> See [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md) and
> [docs/HARDWARE_TEST_CHECKLIST.md](docs/HARDWARE_TEST_CHECKLIST.md).

## Stack
Node.js 22+/TypeScript · Fastify · PostgreSQL · `onvif` (agsh) · in-house WS-Discovery and RTSP replay proxy · MediaMTX (WebRTC/HLS gateway) · React 19 + Vite + Tailwind 4 · Vitest.

## Quick start (development, no hardware needed)
Prerequisites: Node ≥ 22, PostgreSQL, MediaMTX, FFmpeg (`brew install postgresql mediamtx ffmpeg`).

```bash
npm install
createdb unoview

# 1. media gateway
MTX_AUTHINTERNALUSERS_0_PASS=devpass mediamtx infra/mediamtx/mediamtx.yml &

# 2. emulated devices (camera :18080, 4-channel NVR :18081; admin / Admin@123) — NOT hardware
npm run dev:emulators &

# 3. server (loopback allowed only so the emulators are reachable)
export DATABASE_URL=postgres:///unoview MEDIAMTX_API_PASS=devpass \
  CREDENTIAL_ENCRYPTION_KEY=$(openssl rand -base64 32) \
  BOOTSTRAP_ADMIN_USERNAME=admin BOOTSTRAP_ADMIN_PASSWORD=change-me-please \
  DEVICE_ALLOWED_CIDRS=127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16 \
  DEVICE_DENIED_CIDRS=169.254.169.254/32
npm run dev:server

# 4. UI
npm run dev:web    # http://localhost:5173
```
Sign in, open **Discovery → Add by address**, add `http://127.0.0.1:18081/onvif/device_service`.

With real devices, drop the loopback CIDR settings and use **Discovery → Search network**.

## Docker
```bash
cp .env.example .env   # fill in the secrets
docker compose up -d --build                                                      # any OS
docker compose -f docker-compose.yml -f docker-compose.host.yml up -d --build     # Linux: LAN multicast discovery
```
Details, remote sites and HTTPS: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Install on a Windows laptop

This runs the web app, API, database and media gateway in Docker Desktop. It is
intended for a trusted home or office LAN; do not expose this HTTP setup directly
to the internet.

### Prerequisites

* Windows 10 (22H2 or later) or Windows 11, 64-bit, with hardware virtualization enabled.
* Git for Windows.
* Docker Desktop for Windows, using the WSL 2 backend and Linux containers. Start Docker Desktop and wait until it reports that the engine is running.

### Install and start

Open PowerShell and run:

```powershell
git clone https://github.com/divyanshgoyal0804/UNOview.git
cd UNOview
Copy-Item .env.example .env

# Generate the encryption key required by the server.
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$key = [Convert]::ToBase64String($bytes)
$rng.Dispose()
(Get-Content .env) -replace '^CREDENTIAL_ENCRYPTION_KEY=.*$', "CREDENTIAL_ENCRYPTION_KEY=$key" |
  Set-Content .env -Encoding ascii
```

Find the laptop's IPv4 address with `ipconfig` (use the active Wi-Fi or Ethernet
adapter). Open the environment file:

```powershell
notepad .env
```

Set unique values for `POSTGRES_PASSWORD`, `MEDIAMTX_API_PASS`, and
`BOOTSTRAP_ADMIN_PASSWORD` (the latter will be your UNOview sign-in password).
Keep `NODE_ENV=development` and `COOKIE_SECURE=false` for this local HTTP setup.
Set `PUBLIC_HOST` to the laptop's IPv4 address so browsers can establish WebRTC
video connections; for example, `PUBLIC_HOST=192.168.1.25`. Save the file.

Start the services:

```powershell
docker compose up -d --build
docker compose ps
```

When the server is running, open **http://localhost:8080** and sign in using
`BOOTSTRAP_ADMIN_USERNAME` and `BOOTSTRAP_ADMIN_PASSWORD` from `.env`. The first
startup may take a few minutes while Docker downloads and builds the images.

### Connect cameras

The laptop must be on a network that can reach the cameras/NVRs. In UNOview,
open **Discovery → Add by address** and enter the device's ONVIF service URL
(commonly `http://<camera-ip>/onvif/device_service`). You can also use
**Discovery → Search network** with **Also probe subnet** for a small CIDR such
as `192.168.1.0/24`.

Docker Desktop on Windows does not pass ONVIF's UDP multicast discovery through
to the LAN. Automatic multicast search may therefore not find devices; adding
them by address or using the unicast subnet probe is the supported workaround.
If video does not connect, confirm `PUBLIC_HOST` is the laptop's current LAN
IPv4 address and that the camera and laptop can reach each other. For viewing
from another device on the LAN, allow inbound TCP port `8080` and TCP/UDP port
`8189` through Windows Firewall on a **Private** network. Do not port-forward
these ports to the public internet.

### Stop and restart

```powershell
docker compose down       # stop services; database data is retained
docker compose up -d      # start again
```

Avoid `docker compose down -v` unless you intend to permanently delete the
database volume. Keep `.env` and its `CREDENTIAL_ENCRYPTION_KEY` safe and
unchanged: the key is needed to decrypt saved device credentials.

## Commands
| Command | What it does |
|---|---|
| `npm test` | All automated tests (needs local PostgreSQL) |
| `npm run typecheck` / `npm run build` | Type-check / build every workspace |
| `npm run test:e2e` | Real-binary media pipeline check (MediaMTX + FFmpeg + PostgreSQL, emulated device) |
| `npm run discover -- [--sweep 192.168.1.0/24] [--iface en0]` | WS-Discovery from the command line |
| `ONVIF_PASSWORD=… npm run probe -- --url http://<ip>/onvif/device_service --rtsp --out ./hw-reports` | Hardware probe report for the checklist |
| `npm run dev:emulators` | Emulated camera + NVR with test patterns |

## Documentation
* [Architecture](docs/ARCHITECTURE.md) — modules, adapter interface, media and replay design, library evaluation, security model
* [API](docs/API.md)
* [Database schema](docs/DATABASE.md)
* [Configuration](docs/CONFIGURATION.md) — every environment variable
* [Deployment](docs/DEPLOYMENT.md) — local, Docker, edge/remote, HTTPS
* [Implementation status](docs/IMPLEMENTATION_STATUS.md) — what is done, how it was verified, test results, limitations, remaining tasks
* [Hardware test checklist (CP Plus)](docs/HARDWARE_TEST_CHECKLIST.md)

## Workforce Intelligence

Camera-assisted attendance, visitor management and premises occupancy, with optional consent-based face
recognition processed on the edge. See [docs/WORKFORCE.md](docs/WORKFORCE.md).
