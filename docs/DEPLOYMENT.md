# Deployment

## A. Local deployment (VMS inside the customer network)

### Docker Compose (Linux host recommended)
```bash
cp .env.example .env
# set POSTGRES_PASSWORD, MEDIAMTX_API_PASS, BOOTSTRAP_ADMIN_PASSWORD,
# CREDENTIAL_ENCRYPTION_KEY=$(openssl rand -base64 32), PUBLIC_HOST=<this host's LAN IP>
docker compose -f docker-compose.yml -f docker-compose.host.yml up -d --build   # Linux, full multicast discovery
# or, any OS (bridge network; discovery via subnet sweep / add by address):
docker compose up -d --build
```
Open `http://<host>:8080`. Over plain HTTP set `NODE_ENV=development` or put
the server behind HTTPS and set `COOKIE_SECURE=true` (required for production).

Ports: `8080/tcp` (UI + API), `8189/udp+tcp` (WebRTC media). Nothing else needs to be exposed.

> The Docker images were written and the compose files validated with
> `docker compose config`, but the images have **not been built and run** in
> this development environment (Docker daemon unavailable). Treat the first
> `docker compose up --build` as a verification step.

**Why host networking for discovery:** WS-Discovery uses UDP multicast
`239.255.255.250:3702`, which does not cross a Docker bridge. Docker Desktop
(macOS/Windows) runs containers in a VM, so even host mode will not see the LAN
there. On macOS, run the server natively (below) or use subnet sweeps.

### Native (development / macOS)
```bash
npm install
brew install mediamtx ffmpeg postgresql        # or your distro equivalents
createdb unoview
MTX_AUTHINTERNALUSERS_0_PASS=devpass mediamtx infra/mediamtx/mediamtx.yml &
export DATABASE_URL=postgres:///unoview MEDIAMTX_API_PASS=devpass \
  CREDENTIAL_ENCRYPTION_KEY=$(openssl rand -base64 32) \
  BOOTSTRAP_ADMIN_USERNAME=admin BOOTSTRAP_ADMIN_PASSWORD=change-me-please
npm run dev:server        # API on :8080
npm run dev:web           # UI on :5173 (proxies /api)
```
Keep `CREDENTIAL_ENCRYPTION_KEY` stable across restarts (store it in `.env`), otherwise saved device passwords cannot be decrypted.

**macOS Local Network permission:** macOS blocks multicast from apps that have
not been granted *Local Network* access (System Settings → Privacy & Security →
Local Network). Without it, discovery reports `EHOSTUNREACH` on the interface;
unicast sweeps still work. Grant access to the terminal/IDE that runs the server.

### Try it without hardware
```bash
npm run dev:emulators   # EMULATED ONVIF camera + 4-ch NVR, FFmpeg test patterns (not hardware)
```
Start the server with `DEVICE_ALLOWED_CIDRS=127.0.0.0/8,...` and
`DEVICE_DENIED_CIDRS=169.254.169.254/32` (loopback is denied by default), then
add `http://127.0.0.1:18080/onvif/device_service` and `…:18081/…` with `admin` / `Admin@123`.

## B. Remote / hybrid deployment (edge agent)

> Protocol v2: remote sites now serve WebRTC from a MediaMTX on the edge machine, straight to the browser. The VPN/central-pull diagram below describes the older model; see `docs/REMOTE_ACCESS.md` for the current setup.

```
customer site                                  central (cloud or HQ)
cameras/NVRs ── edge agent ──outbound WSS──▶   UNOview server
                    ▲                           MediaMTX ──pull over VPN──▶ edge RTSP proxy :8555
```
1. In the UI: Settings → Sites → create a remote site. Copy the agent token (shown once).
2. Connect the edge machine and the central media gateway with a VPN
   (prototype: Tailscale; the edge's Tailscale IP is `EDGE_MEDIA_HOST`).
3. On the edge machine:
   ```bash
   docker build -f infra/docker/edge-agent.Dockerfile -t unoview-edge .
   docker run -d --network host --restart unless-stopped \
     -e CENTRAL_URL=wss://vms.example.com/api/edge/connect \
     -e EDGE_TOKEN=<agentId>.<secret> \
     -e EDGE_MEDIA_HOST=100.x.y.z \
     -e RTSP_PROXY_ALLOWED_CLIENTS=<central MediaMTX tailscale IP> \
     unoview-edge
   ```
   (`--network host` so the agent can multicast-discover on the site LAN.)
4. Discover and add devices choosing the remote site. Discovery, ONVIF calls and
   RTSP connections all happen on the edge; camera ports are never exposed.

Security properties: the agent only dials out; the token is per site, stored as
a hash, revocable/rotatable; the edge RTSP proxy only accepts session URLs with
128-bit random ids and can be restricted to the gateway IP.

Production replacement for the VPN: edge-initiated media publish (RTSP/SRT over
TLS to a central ingest), behind the same `createMediaSession` contract — see
IMPLEMENTATION_STATUS.md, remaining tasks.

## HTTPS
Terminate TLS at a reverse proxy (Caddy/nginx/Traefik) forwarding to `:8080`
(enable WebSocket upgrades for `/api/edge/connect`), set `TRUST_PROXY=true`,
`COOKIE_SECURE=true`, `NODE_ENV=production`. WebRTC media (8189) is DTLS-SRTP encrypted end to end.
