# UNOview setup guide

How to run the whole system: the central server, the edge laptop at the site, a shareable link,
CP Plus alerts, AI rules, PTZ and phone notifications.

```
 Viewers (phone / laptop, anywhere)
        │  https://your-link  (website, login, alerts — no video)
        ▼
 CENTRAL SERVER  (Docker: website + database + alerts)
        ▲  the edge laptop dials out to it (wss://your-link/api/edge/connect)
        │
 EDGE LAPTOP at the site  (edge agent + video server + AI)
        │  office network
        ▼
 CP Plus NVR + cameras

 Video goes directly: edge laptop ──▶ viewer's browser (never through the central server)
```

---

## Part 1 — Central server

The central server runs in Docker (currently on the Mac). It hosts the website, logins, rules, alerts and notifications.

### 1.1 First install (only if starting from scratch)

1. Install Docker Desktop.
2. Copy `.env.example` to `.env` and fill in at least `POSTGRES_PASSWORD`, `CREDENTIAL_ENCRYPTION_KEY`,
   `MEDIAMTX_API_PASS`, `BOOTSTRAP_ADMIN_USERNAME`, `BOOTSTRAP_ADMIN_PASSWORD`.
   Keep `CREDENTIAL_ENCRYPTION_KEY` safe and never change it — saved camera passwords cannot be decrypted without it.
3. Start it:
   ```sh
   docker compose up -d --build
   ```
4. Open http://localhost:8080 and sign in with the bootstrap admin. Change its password.

### 1.2 Updating after code changes

```sh
git pull
docker compose up -d --build
docker compose up -d --force-recreate server   # makes sure the new version is the one running
```

Check it: `docker compose ps` shows `unoview-server-1 ... (healthy)`.
The central server and the edge agent must run the **same version** — update both together.

---

## Part 2 — A link anyone can open (HTTPS)

Without this step the system works only on the office network (`http://<server-ip>:8080`), and phone
notifications / "install as app" will not work (browsers require HTTPS for them).

### 2.1 Create the HTTPS link with Cloudflare Tunnel (free)

On the machine running the central server:

1. Install cloudflared: macOS `brew install cloudflared`, Windows `winget install Cloudflare.cloudflared`.
2. Pick one:
   - **Quick test (link changes every restart):**
     ```sh
     cloudflared tunnel --url http://localhost:8080
     ```
     It prints a link like `https://random-words.trycloudflare.com`.
   - **Permanent link (recommended):** add your domain to Cloudflare (free plan), then
     ```sh
     cloudflared tunnel login
     cloudflared tunnel create unoview
     cloudflared tunnel route dns unoview vms.yourdomain.com
     cloudflared tunnel run --url http://localhost:8080 unoview
     ```
     Your link is `https://vms.yourdomain.com`. Install it as a service (`cloudflared service install`) so it survives reboots.

### 2.2 Tell the server it is behind HTTPS

Edit `.env` on the server:

```
NODE_ENV=production
COOKIE_SECURE=true
TRUST_PROXY=true
ALLOWED_ORIGINS=https://vms.yourdomain.com
```

Then `docker compose up -d --force-recreate server`.
(With `COOKIE_SECURE=true`, sign-in only works through the https link, not through http://localhost.)

### 2.3 Sharing it with people

There is no public view without a login — each person gets their own account:

1. Settings → Users → add a user (role **viewer** for customers, **operator** for staff).
2. Settings → Camera access → choose which cameras they can see live, play back, and move (PTZ).
3. Send them the link and their login.

---

## Part 3 — Edge laptop at the site

The laptop sits on the same network as the NVR. It streams video straight to viewers and runs the AI.

**Laptop requirements:** Intel i5/i7, 16 GB RAM, Windows 10/11 64-bit (macOS/Linux also work).
Use **wired Ethernet**, keep it **plugged in**, and turn **sleep off** (Settings → System → Power → Sleep: Never).
Do not run the edge in Docker — Docker on Windows/macOS breaks the direct video connection.

### 3.1 Create the site and its token (on the website, as admin)

1. Settings → **Sites and edge agents** → enter a site name (e.g. "Head office") → **Create site and token**.
2. Copy the token shown (looks like `xxxxxxxx.yyyyyyyy...`). It is shown **only once**. (Lost it? Use **New token**.)

### 3.2 Install on the laptop (Windows)

Open **PowerShell** and run:

```powershell
winget install Git.Git
winget install OpenJS.NodeJS.LTS
```

Close and reopen PowerShell, then:

```powershell
git clone <your UNOview repository URL> unoview
cd unoview

$env:CENTRAL_URL = 'wss://vms.yourdomain.com/api/edge/connect'
$env:EDGE_TOKEN  = '<the token from step 3.1>'
powershell -ExecutionPolicy Bypass -File scripts\edge\setup-windows.ps1
```

- `CENTRAL_URL` is your link from Part 2 with `https://` replaced by `wss://` and `/api/edge/connect` added.
  Office-network-only test: `ws://<central-server-ip>:8080/api/edge/connect`.
- The script downloads the video server (MediaMTX) and the AI model (YOLOX-s), installs FFmpeg with winget if missing,
  builds the edge agent and starts it.
- When **Windows Defender Firewall** asks about `mediamtx.exe`, click **Allow** (private and public networks).
  This is the port video is sent from (UDP/TCP 8189).

On macOS/Linux instead: install Node.js 20.6+ and FFmpeg (`brew install node ffmpeg`), then
`CENTRAL_URL=... EDGE_TOKEN=... scripts/edge/setup-unix.sh`.

### 3.3 Check it is connected

- In the PowerShell window you should see `connected to central` (and analytics lines once AI rules exist).
- On the website, Settings → Sites shows the site as an edge agent that is online.

### 3.4 Starting it again after a reboot

```powershell
cd unoview
powershell -ExecutionPolicy Bypass -File scripts\edge\setup-windows.ps1
```

Downloads are skipped when already present; it just starts everything. (Tip: create a Windows Task Scheduler task
"At log on" running that command so it starts automatically.)

---

## Part 4 — Add the CP Plus NVR to the site

A device belongs to one site. If the NVR was added before the edge existed, **delete it and add it again** under the edge site.

1. Discovery → **Add device** (manual).
2. Site: the edge site. Connect using: **CP Plus / Dahua NVR or DVR (no ONVIF needed)**.
3. Address `192.168.0.200`, Web port `80`, RTSP port `554`, the NVR username and password.
   (Use the "manual" add — adding from the discovery list connects with ONVIF instead.)
4. All channels appear as cameras. Open Live to check video.

**Use a dedicated NVR user for UNOview** (e.g. `unoview`) with live view, playback, PTZ and event permissions —
not the main admin. If a password is wrong, UNOview stops trying instead of locking the account; fix it under
Devices → the NVR → credentials.

---

## Part 5 — PTZ cameras

1. Open a PTZ camera (Live → click the tile, or Overview → the camera).
2. Use the arrow pad (press and hold), zoom +/−, speed slider, focus/iris, and presets (go / save / delete).
   Arrow keys work when the pad is selected. In fullscreen, open the PTZ overlay from the corner.
3. If a PTZ camera shows no controls: as admin, open the camera and switch **PTZ** on (auto-detection through the NVR is not guaranteed).
4. To let a non-admin move cameras: Settings → Camera access → tick **PTZ** for that camera.

Safety: if the connection drops while a camera is moving, it is stopped automatically within 1.5 seconds.

---

## Part 6 — Alerts from the NVR's own AI

UNOview listens to the NVR's events automatically once the NVR is added. The NVR only sends what is **switched on in the NVR itself**:

1. Open the NVR web page (http://192.168.0.200) → Event / AI / Smart settings (names differ by firmware).
2. Turn on what you want per channel: Smart Motion Detection (person/vehicle), Tripwire (line crossing),
   Intrusion, Loitering, Abandoned/Missing object, Video Tampering, Video Loss, disk alarms.
3. Draw the lines/areas there (NVR-side analytics use the NVR's own drawings).

Then in UNOview → **Alert rules** (as admin):

- Already on: **Camera tampered**, **Video lost**, **Recorder storage problem** (critical, always).
- Already created but **off**: **Person after hours** (22:00–06:00). Switch it on and adjust the schedule.
- Create more: **Source: device**, pick event kinds (person, vehicle, line crossing, intrusion …), cameras,
  severity, schedule, cooldown (how long before the same rule+camera can alert again), and Notify on/off.

---

## Part 7 — AI on the edge laptop (our own detection)

Works on cameras of the edge site. Detects **people** and **vehicles** (car, bicycle, motorcycle, bus, truck).

1. Alert rules → **New rule** → **Source: analytics**.
2. Choose cameras, object types (person / vehicle), and draw on the camera picture:
   - **Area** — alert when someone enters the area (click points, then Close area).
   - **Line** — alert when someone crosses the line, in the chosen direction.
   - **Stay at least (seconds)** — loitering; 30 seconds or more.
3. Set a schedule (e.g. 22:00–06:00), severity, cooldown, Notify → Save.

The laptop analyses each camera's low-resolution sub-stream at about 2 frames per second, only when something moves.
Every 60 seconds the edge window logs per-camera numbers (frames analysed, inference time, events) — use these to see
how many cameras the laptop can handle. Alerts from the AI include a snapshot with the detection box drawn.

If the edge window says analytics is off: FFmpeg or the model is missing — run the setup script again.

---

## Part 8 — Notifications on phones and computers

Notifications need the HTTPS link from Part 2.

- **Android (Chrome):** open the link → sign in → **Notifications** (sidebar, or More on the phone) →
  **Enable on this device** → Allow. Press **Send test**.
- **iPhone/iPad (iOS 16.4+):** open the link in **Safari** → Share → **Add to Home Screen** → open UNOview from the
  new icon → sign in → Notifications → Enable → Allow. (It does not work from a normal Safari tab.)
- **Computer (Chrome/Edge/Firefox):** same as Android.

On the Notifications page each person sets: minimum severity, which sites/cameras, and quiet hours
(critical alerts still come through). Signing out stops notifications on that device.

In the app: new alerts pop up live, the Alerts tab shows a badge, and each alert has a snapshot,
Acknowledge / Resolve, and **View recording** (opens playback 10 seconds before the event).

---

## Workforce Intelligence (attendance, visitors, occupancy)

Update the server and the edge laptop (run the setup script again: it also downloads the face models), then follow
[docs/WORKFORCE.md](docs/WORKFORCE.md) — configuration, privacy, and a step-by-step test on the CP Plus NVR.

---

## Part 9 — Troubleshooting

| Problem | What to do |
|---|---|
| Video says it cannot connect from outside the office (works on office Wi-Fi) | The viewer's network blocks the direct connection. Allow `mediamtx.exe` in the laptop firewall; try another network. Lasting fix: a TURN relay server (coturn on a cheap VPS) and set `TURN_URLS` + `TURN_SHARED_SECRET` on the server — see docs/REMOTE_ACCESS.md. |
| Edge window keeps saying "reconnecting" | Check `CENTRAL_URL` (must start with `wss://` for the https link) and that the tunnel is running. A "protocol version" error means the server and edge run different versions — update both. |
| Site shows offline | The laptop is asleep, off, or lost internet. |
| "device rejected credentials" | Wrong NVR username/password, or that NVR user lacks permissions. Fix under Devices → credentials. |
| No NVR alerts | The event is not switched on in the NVR, the rule is off/outside its schedule, or you are inside the cooldown. |
| No phone notifications | Must use the https link; on iPhone it must be opened from the Home Screen icon; check Notifications settings and quiet hours; press Send test. |
| Cannot sign in after enabling HTTPS settings | With `COOKIE_SECURE=true` sign in only through the https link. |

More detail: `docs/REMOTE_ACCESS.md`, `docs/CONFIGURATION.md`, `docs/DEPLOYMENT.md`.
