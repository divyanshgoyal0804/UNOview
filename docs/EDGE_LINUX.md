# Edge machine on Linux: unattended, self-starting, self-updating

For a box that sits in a cupboard, has no screen, and must come back by itself after a power cut.

## Which Linux

**Ubuntu Server 24.04 LTS**, the plain server installer, with no desktop (no GUI). Reasons: supported until 2029, the packages this needs (Node.js 22, FFmpeg, git) are current, and a desktop would only use RAM and CPU the AI needs. Debian 12 also works. Install **OpenSSH server** when the installer asks, so you can reach it from your own computer if you ever need to; for normal use the web interface's **Edge logs** page is enough.

Install the prerequisites (Node.js 22 comes from NodeSource or `nvm`; Ubuntu's own `nodejs` package is too old):

```bash
sudo apt update && sudo apt install -y git curl ffmpeg ca-certificates
node -v   # must be v22 or newer
```

## Install the service

```bash
sudo git clone <your repo url> /opt/unoview
cd /opt/unoview
sudo CENTRAL_URL=wss://your-central/api/edge/connect EDGE_TOKEN=<agentId>.<secret> scripts/edge/install-linux-service.sh
```

(The token comes from Settings → Sites → "Create site and token".) The script creates an unprivileged `unoview` user, downloads and verifies MediaMTX and the models, builds the agent, and installs three things:

| Unit | Job |
|---|---|
| `unoview-mediamtx` | local video gateway, restarted if it dies |
| `unoview-edge` | the agent; starts after the network is up, restarted forever if it crashes |
| `unoview-edge-update.timer` | every 5 minutes, checks git for a new version |

Check it: `systemctl status unoview-edge unoview-mediamtx`, or open **Edge logs** in the web interface.

## Power cut → comes back by itself

Two parts, and only the first is outside software:

1. **BIOS/UEFI: set "Restore on AC Power Loss" (sometimes "After Power Failure" or "AC Back") to "Power On".** Without it, many PCs stay off after an outage no matter what Linux does. Do this once, on the machine, and test it by pulling the plug and putting it back.
2. The installer enables the services at boot, so once the PC powers on, MediaMTX and the agent start, the agent dials out to central, and central pushes the camera configuration again. Nobody needs to log in.

Also worth doing: a small **UPS** (a sudden cut can corrupt the disk; a UPS lets it shut down cleanly), and keep the router and the NVR on power that returns on its own too. The agent retries with growing delays, so it connects as soon as the network is back, and attendance events wait in its on-disk queue meanwhile.

## Auto-update from git

When you push to the branch (default `main`), within about 5 minutes each box:

1. fetches it and fast-forwards (it refuses history that was rewritten);
2. reinstalls dependencies only if `package-lock.json` changed, then rebuilds;
3. restarts the services and watches the agent for 45 seconds;
4. **if the build fails or the agent does not stay up, rolls back to the previous version** and remembers the bad commit so it does not loop; a newer commit is tried again.

Progress shows up in **Edge logs** under the source `journal:unoview-edge-update`.

Settings (in `.env.edge`): `EDGE_UPDATE_BRANCH`, `EDGE_UPDATE_REQUIRE_SIGNED=1` (only accept commits signed by a key in that user's GPG keyring), and the installer options `EDGE_UPDATE_INTERVAL=15min` or `EDGE_AUTO_UPDATE=0` to turn it off.

**Think about this before you enable it on customer sites.** Auto-update means *anyone who can push to that branch runs code on every customer's edge box and inside their network*. So:

- Use a separate branch for boxes (for example `release`), protect it on GitHub, require pull requests, and merge to it only when you have tested. Set `EDGE_UPDATE_BRANCH=release`.
- If the repository is private, give each box a **read-only deploy key** (or a fine-grained read-only token); never a key that can push. Set it up as the `unoview` user, e.g. `sudo -u unoview git -C /opt/unoview remote set-url origin git@github.com:OWNER/REPO.git`.
- A change that breaks only at runtime, not at startup, is not caught by the rollback. Test on one box first.
- The health check is "stays running for 45 seconds", not "connected to central". Watch Edge logs after a release.

## Limits

- Tested here: the update logic (against a real git remote, with stubbed `npm` and `systemctl`: update, lockfile change, build failure, crash loop, rewritten history, unsigned commits, unreachable remote). **Not tested on a real Linux machine:** the installer, the systemd units, boot-after-power-loss, and shipping the MediaMTX journal. Treat the first install as a trial, and read the output.
- Updating the Node.js or FFmpeg versions themselves is not part of this; use the OS's normal updates (`unattended-upgrades` is a good idea for security patches).
