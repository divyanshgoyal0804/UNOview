# Remote access and remote sites

UNOview has two kinds of sites:

* **local** - cameras reachable from the central server. Media flows camera -> central MediaMTX -> browser (WebRTC, HLS fallback). Unchanged.
* **edge** (remote) - cameras on another network (a shop, a warehouse). An **edge agent** and its own **MediaMTX** run on a machine there.
  The agent dials out to central; the central server only relays signalling. Video flows camera -> edge MediaMTX -> **browser directly** (WebRTC), never through central.

```
camera/NVR --RTSP--> edge agent RTSP proxy (127.0.0.1:8555) --> edge MediaMTX --WebRTC (UDP/TCP 8189)--> browser
                          ^ outbound WSS (device + media RPC, WHEP signalling)
                      central server
```

Remote sites are WebRTC only. HLS requests for their cameras return `409 REMOTE_WEBRTC_ONLY` and the player shows a message instead of retrying.

## 1. Put central behind a tunnel / reverse proxy

Run the central server where the browser and the edge can both reach it over HTTPS, for example behind a Cloudflare Tunnel or Caddy/nginx:

* Terminate TLS at the proxy; allow WebSocket upgrades for `/api/edge/connect`.
* `TRUST_PROXY=true` (so rate limits and logs see real client IPs).
* `COOKIE_SECURE=true` and `NODE_ENV=production`; set `ALLOWED_ORIGINS=https://vms.example.com`.
* Only signalling goes through the tunnel. Media does not, so the tunnel needs no UDP.

## 2. Browser ICE servers

`GET /api/media/ice-servers` (signed-in users) returns the servers the player passes to `RTCPeerConnection`:

| Variable | Default | |
|---|---|---|
| `WEBRTC_STUN_URLS` | `stun:stun.l.google.com:19302` | comma-separated STUN URLs |
| `TURN_URLS` | none | comma-separated `turn:`/`turns:` URLs |
| `TURN_SHARED_SECRET` | none | coturn `use-auth-secret` secret. Credentials are time-limited (1 h): username `<unix-expiry>:<userId>`, credential `base64(HMAC-SHA1(secret, username))`. |

Without TURN, WebRTC works when the browser can reach the edge's UDP/TCP 8189 (same LAN, or the edge is reachable through its NAT).
For strict NATs run a coturn server with `use-auth-secret` and `static-auth-secret=<TURN_SHARED_SECRET>`, and add a TURN entry to the edge's `webrtcICEServers2` (see `infra/mediamtx/edge.yml`).

## 3. Create the remote site and token

1. As admin: Settings -> Sites -> add a site with mode **edge** (or `POST /api/sites {"name": "...", "mode": "edge"}`).
2. Issue the agent token: `POST /api/sites/:id/edge-agent {"name": "wh-agent"}`. The token (`<agentId>.<secret>`) is shown once.
3. Add the site's cameras/NVR by choosing that site when adding devices; probing runs on the edge.

## 4. Set up the edge machine

Native processes, **not Docker** (Docker Desktop breaks WebRTC UDP on Windows and macOS). Requires Node.js >= 20.6 and a repository checkout.

* Windows: `$env:CENTRAL_URL='wss://vms.example.com/api/edge/connect'; $env:EDGE_TOKEN='<token>'; powershell -ExecutionPolicy Bypass -File scripts\edge\setup-windows.ps1`
* Linux/macOS: `CENTRAL_URL=wss://vms.example.com/api/edge/connect EDGE_TOKEN=<token> scripts/edge/setup-unix.sh`

The script downloads MediaMTX v1.21.4 (checksum-verified), writes `.env.edge` with a random internal MediaMTX password, starts MediaMTX with `infra/mediamtx/edge.yml`, then starts the agent. The MediaMTX API and WHEP ports listen on `127.0.0.1` only.

Edge environment variables:

| Variable | Default | |
|---|---|---|
| `EDGE_MEDIA_HOST` | `127.0.0.1` | address the edge MediaMTX uses to pull from the agent's RTSP proxy (same machine) |
| `EDGE_MEDIAMTX_API_URL` | `http://127.0.0.1:9997` | |
| `EDGE_MEDIAMTX_WEBRTC_URL` | `http://127.0.0.1:8889` | |
| `EDGE_MEDIAMTX_USER` / `EDGE_MEDIAMTX_PASS` | `unoview` / required | media is disabled (with a warning) if no password is set |
| `MTX_WEBRTCADDITIONALHOSTS` | - | public/LAN IP to advertise as an ICE candidate, if interface detection is not enough |

**Firewall:** allow `mediamtx` through the OS firewall when prompted (Windows Defender prompts on first start). UDP and TCP 8189 must be reachable from viewers' browsers (or use TURN).

> Running the edge box unattended on Linux (starts after a power cut, restarts on crashes, updates itself from git)? See [EDGE_LINUX.md](EDGE_LINUX.md).

## Reading the edge machine's logs from the web interface

An edge box usually has no screen or keyboard you can reach, so its logs come to you: **Edge logs** in the left menu (admins only), or **Settings → Sites → Logs**.

- It shows the agent's own log, plus MediaMTX and any systemd services you name. Live tail, filter by level and source, search, pause, load older lines, download as text.
- `setup-unix.sh` writes MediaMTX output to `.edge/mediamtx.log` and the agent follows that file. On a systemd install, set `EDGE_LOG_JOURNAL_UNITS=mediamtx,unoview-edge` instead (the agent's user needs permission to read the journal, e.g. the `systemd-journal` group).
- Passwords, bearer tokens and `scheme://user:pass@` credentials are removed on the edge **before** a line is sent. Redaction is pattern-based: do not rely on it for secrets you print yourself.
- Limits: the edge keeps up to 3000 unsent lines while central is unreachable (oldest dropped first, and a "N lines were dropped" line says so) and sends at most about 400 lines per second; central stores 72 hours by default (`EDGE_LOG_RETENTION_HOURS`). Lines are delivered best-effort, so a crash can lose the last second; the agent logs uncaught errors and flushes before exiting.
- There is deliberately **no remote shell**. A browser terminal on the box would give anyone who steals an admin session full control of the machine and the customer's network. For actions such as restart, add specific allow-listed commands rather than a shell.

## 5. Moving an NVR to the remote site

Devices belong to a site. To move an NVR to the remote site, remove it and add it again with the remote site selected (there is no site-change endpoint), so probes, live and playback run through that site's edge agent and MediaMTX. Playback on remote sites is also WebRTC only.

## Security notes

* The edge never listens for the WAN except the WebRTC ICE port; RTSP proxy and MediaMTX API/WHEP are loopback only.
* Browsers only see `/api/media/whep/<opaque id>`; the edge session location and MediaMTX credentials stay server-side.
* Camera credentials never leave the edge.
* Protocol version 2: agents and central must both be updated together; a version mismatch is refused.
