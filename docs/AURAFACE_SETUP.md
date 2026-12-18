# Setting up AuraFace v1

UNOview on a Mac with an Ubuntu edge server • Operator guide • 18 December 2026

> **For your current system, start on page 2.** Keep the Mac as central and update the existing Ubuntu service. Page 7 covers a fresh installation only. Do not create a second organisation, replace keys or rerun the installer on your current box.

## What goes where

| Location | Role | What you manage |
| --- | --- | --- |
| Mac | Central server | Docker Compose, PostgreSQL, web interface, settings, backups and encryption keys |
| Ubuntu | Edge server | Camera connections, MediaMTX, video decoding, face detection and recognition |
| Git remote | Release delivery | Reviewed application code, setup scripts and checksums |
| Model hosts | Weight delivery | Ubuntu fetches AuraFace from Hugging Face and YuNet and SFace from OpenCV Zoo |

## How the 261 MB file reaches Ubuntu

The Ubuntu provisioner downloads `glintr100.onnx` directly over HTTPS. It checks the file size and SHA-256 before moving the file into place. A verified local copy is reused on later updates. This keeps the file out of Git and the central Docker image.

Inference runs on Ubuntu. Model downloads do not upload camera images. The Mac stores encrypted workforce records and sends eligible crops back to their original site during a model switch. Keep the edge connected to central for configuration, migration and reporting.

## Your installation sequence

1. **Page 2** • Check the Mac, SSH identity, services and cameras.
2. **Page 3** • Back up, prepare a reviewed release and update in order.
3. **Page 4** • Verify the files on Ubuntu and handle restricted downloads.
4. **Page 5** • Switch the organisation and check employee enrolment.
5. **Page 6** • Test attendance, measure load and practise recovery.

**Companion document** • [Detailed rollout commands](AURAFACE_ROLLOUT.md) in `docs/AURAFACE_ROLLOUT.md`. Use it alongside this guide for the first live upgrade. Its numbered sections are independent of these page numbers.

---

# Check your existing installation

Use two terminals. Keep the Mac terminal open for central commands and the second terminal connected to Ubuntu. Run one block at a time and stop on an unexpected result.

## Mac • Check central

```bash
cd /Users/divyanshgoyal/Desktop/unoview
git status --short --branch
docker compose ps
curl -fsS --max-time 4 http://localhost:8080/api/health
```

Expect a healthy server and database, running MediaMTX and a successful database health response. Open `http://localhost:8080` on the Mac. In Live, confirm that all four cameras show moving video. Record the current organisation, site, camera settings and selected model.

## Mac • Verify the target before SSH

```bash
tailscale status | grep -F unoview-edge-1
ssh-keygen -F 100.76.103.86 | ssh-keygen -lf -
```

Confirm that Tailscale still maps this address to the intended box and compare its SSH host key with your trusted record. If the address or fingerprint changed, verify it with the administrator before proceeding.

```bash
ssh -o StrictHostKeyChecking=yes -o UpdateHostKeys=no \
  -o ForwardAgent=no unoedge1@100.76.103.86
```

> **If you see Permission denied**, check `ssh-add -l` on the Mac and select the correct existing private key with `ssh -i`. If needed, have the administrator install your public key for `unoedge1` from the trusted console. Keep the private key and password off chat. Until login works, stop here.

## Ubuntu • Identify the running service

```bash
hostname -s
cd /home/unoedge1/unoview
systemctl show unoview-edge -p User -p WorkingDirectory -p ActiveState
systemctl is-active unoview-mediamtx
systemctl list-timers --all unoview-edge-update.timer
df -h .
free -h
```

Expect `unoview-edge-1`, the matching checkout and both services active. Record the actual service account and timer state. Investigate discrepancies before starting the upgrade.

---

# Update in the correct order

> **Release gate** • The locally tested changes need a reviewed commit and an approved release before the edge can fetch them. A push to `main` can restart other boxes. Use the dedicated single-box branch described in the command guide.

## 1 • Protect the current system

**Mac and Ubuntu, rollout sections 1–2.** Schedule a quiet period and arrange manual attendance. Record the central image ID, edge commit, timer, camera baseline and full organisation ID. Verify the organisation against the edge site. The previously checked ID began with `78c286d0`.

Back up PostgreSQL to encrypted storage, test the restore in an isolated container and verify key recovery. Protect the Mac `.env`, Ubuntu `.env.edge`, prior binaries and service configuration. Preserve current and previous encryption keys. Changing the biometric key can make existing samples unreadable.

## 2 • Prepare code and models

**Mac, rollout section 3.** Use a clean worktree at the approved commit. Verify its file list, rerun tests and publish only the approved release branch. Keep unrelated changes separate.

**Ubuntu, rollout section 4.** Confirm the timer was paused in section 2 and any running update has finished. Fetch the approved revision as the service user. The staging command runs its provisioner before the checkout changes. Verify the three model files using the checks on page 4.

## 3 • Deploy central first

**Mac, rollout section 5.** Build and replace only the server in the existing Compose project from the clean release. The web app is included. Check health, the Privacy selector and migrations `013`, `014` and `015`. Leave SFace selected.

## 4 • Update the Ubuntu services

**Ubuntu, rollout section 6.** Run the existing updater once against the approved branch. Expect the camera feeds to reconnect during the MediaMTX and agent restarts. The default 45-second process check is only the first check.

**Pass before switching** • The running release matches the approved revision, all four streams play, camera counters advance, the original configuration is intact and every participating edge reports **Loaded sface-2021dec**. Resolve missing acknowledgements first.

**Close the maintenance window** • Restore the previous timer state even after an aborted release. Use the Ubuntu close-out block in rollout section 7. Track branch integration so future fast-forward updates can resume.

---

# Verify the models on Ubuntu

Use these commands once the reviewed scripts exist in the installed checkout. For the first upgrade, use rollout section 4 to stage the files before updating the checkout.

## Check the service account and files

```bash
cd /home/unoedge1/unoview
svc=$(systemctl show -p User --value unoview-edge)
printf 'Service user: %s\n' "$svc"
```

Confirm the account is the expected unprivileged user. Check the configured model directory and verify existing weights without downloading anything.

```bash
as_edge() { sudo -u "$svc" -H "$@"; }
as_edge node --version
dir=$(as_edge node --env-file=.env.edge -p \
  "process.env.WORKFORCE_FACE_MODEL_DIR || 'models'")
as_edge node scripts/edge/provision-face-models.mjs --verify-only
```

## If files are missing

With permission for both embedders and no local recognition opt-out, run the following as the service user. This works even if the auto-updater sees no new Git commit.

```bash
as_edge env EDGE_FACE_MODELS=all node scripts/edge/provision-face-models.mjs
as_edge env EDGE_FACE_MODELS=all node \
  scripts/edge/provision-face-models.mjs --verify-only
as_edge stat -c %s "$dir/glintr100.onnx"
as_edge sha256sum "$dir/glintr100.onnx"
```

Expect **Verified yunet**, **Verified sface** and **Verified auraface**. The last two commands must match the exact byte count and digest below.

```text
260694151
a7933ea5330113b01c9b60351d8f4c33003f145d8470ac5f0e52ee2effe25c60
```

> **If verification fails**, keep SFace selected. Check free space, directory ownership, curl and outbound HTTPS including redirect destinations. Compare with the [publisher record](https://huggingface.co/fal/AuraFace-v1/raw/main/glintr100.onnx). Never change the expected digest to accept a different file.

**Restricted network** • If permitted, transfer the verified Mac file over trusted SSH to a private staging directory. Have the service owner check its digest and size on Ubuntu, then install it atomically in the configured directory and rerun verification. No Git LFS is needed.

---

# Activate AuraFace and enrol staff

## Before saving

Sign in with permission to manage the intended organisation. Go to **Workforce → Settings → Branches and sites** and verify the edge assignment. Check **Settings → Cameras** for enabled cameras and the expected roles. Leave live camera settings unchanged during this switch.

> **Scope** • This switch affects the entire organisation. Verify every participating edge first. If another branch is offline or still on an older agent, keep SFace selected.

## Change the model once

1. Open **Workforce → Settings → Privacy**. Verify the saved model and each connected site’s loaded model.
2. Check the existing consent notice and face recognition permission. Camera crop collection has a separate opt-in. Do not enable it solely to clear a warning.
3. Select **AuraFace v1**, press **Save privacy settings** and confirm the switch. Keep the edge connected while it processes stored crops.
4. Reopen Privacy and check the site and migration status together.

| What you see | What it means or what to do |
| --- | --- |
| Saved model | The organisation choice was recorded. Check the loaded model separately. |
| Loaded auraface-v1 | This edge acknowledged the selected model. Check every site. |
| Queued or Processing | Existing eligible camera images are being re-embedded. Leave services running. |
| Waiting to retry | Read the reason. Check site connectivity, agent version, permissions and verified files. |
| Finished | Reconcile processed, total and skipped counts. Skipped images cannot be used for matching. |

## Check employee records

Open **Workforce → Employees** and select an employee. Confirm active consent and the number of compatible camera pictures. A compatible confirmed camera sample may already be enough.

If you see **Enrol again for the current face model**, use **Enrollment photos** and submit one to five well-lit photos showing that person alone, facing the camera. Select **Enrol again**. The profile photo button is separate.

Existing photo templates cannot be converted because original enrolment photos are discarded. SFace templates remain available for rollback. Continue manual attendance for anyone without active consent or a usable enrolment.

---

# Test performance and recovery

## Ubuntu • Measure the installed hardware

Use the Ubuntu terminal and `as_edge` function from page 4. Run the synthetic benchmark in a quiet period after the updated agent has been built. Stop if it affects streams.

```bash
as_edge test -r /dev/dri/renderD128 && as_edge test -w /dev/dri/renderD128
as_edge vainfo --display drm --device /dev/dri/renderD128
for model in sface-2021dec auraface-v1; do
  for threads in 1 2; do
    as_edge env WORKFORCE_FACE_THREADS="$threads" nice -n 10 \
      node scripts/edge/benchmark-faces.mjs "$model"
  done
done
```

Record median and p95 latency, embeddings per second, CPU and memory. The benchmark runs in a separate process. Keep `EDGE_HWACCEL=auto`. Verify actual VAAPI video decoding with the eight-frame test in rollout section 4 and live GPU activity. Face inference uses the CPU.

## Mac • Check live operation

1. Watch all four feeds for at least five minutes. Inspect **Edge logs** for `workforce timing` and `workforce face check`. Check frame lag, queue depth and quality rejections under normal traffic.
2. Have an authorised consenting participant cross a real door line. Find the candidate in **Review sightings**. Verify that a rejected suggestion cannot confirm attendance, then confirm a correct example and check the attendance record for duplicates.
3. Verify manual attendance too. Keep AuraFace review-only until labelled, held-out sightings establish false match, false reject and review rates.

**If no face is detected** • Check lighting, pose, motion blur, obstruction and face size. The last baseline already showed 1920 px and 4 fps on every camera. Test a genuine inside view separately. A 40 px minimum changes the effective branch or organisation setting and can affect multiple cameras.

## Roll back if the system degrades

Go to **Workforce → Settings → Privacy**, select **SFace** and save. This supersedes an unfinished job. Wait for **Loaded sface-2021dec** and **Finished**, check skips and repeat the stream and attendance tests. Restore the prior timer schedule.

> **Keep the compatible server running.** Migration 015 changed the template key. An older server can fail against this schema. Follow rollout section 7 if the UI is unavailable. Never overwrite new attendance with an old backup.

---

# Appendix • Fresh installation only

Use this page for a new, empty installation. A replacement for a failed production machine requires recovery of its database, keys and site identity. Follow the recovery plan for that case.

## Mac • Create central once

Use a clean checkout of the approved release with Docker Desktop running. In the repository root, create the configuration only if it does not already exist.

```bash
umask 077
test -e .env || cp .env.example .env
```

Edit `.env` privately. Replace the sample database, MediaMTX and bootstrap admin passwords. Set `PUBLIC_HOST` to the reachable Mac address. Generate the credential encryption key with `openssl rand -base64 32` and store it securely. If using a separate biometric key, generate it independently before the first enrolment. Back up the file securely.

```bash
docker compose up -d --build
docker compose ps
curl -fsS http://localhost:8080/api/health
```

Configure HTTPS with WebSocket forwarding before remote use. See [Remote access](REMOTE_ACCESS.md). Sign in as administrator, open **Settings → Sites**, create an edge site and save the one-time agent token in a secure place.

## Ubuntu • Install the new edge once

Use Ubuntu Server 24.04 with SSH and a system-wide Node.js 22+ installation including npm. Set `REPO_URL` and `RELEASE_BRANCH` to the approved repository and protected release branch. Provide read-only Git access for the service user.

```bash
sudo apt update
sudo apt install -y git curl ffmpeg ca-certificates vainfo
node -v
npm -v
sudo git clone --branch "${RELEASE_BRANCH:?}" "${REPO_URL:?}" /opt/unoview
cd /opt/unoview
sudo env EDGE_UPDATE_BRANCH="$RELEASE_BRANCH" EDGE_FACE_MODELS=all \
  scripts/edge/install-linux-service.sh
```

At the prompts, enter the reachable central URL such as `wss://vms.example.com/api/edge/connect` and the one-time token. Replace the example hostname. The installer creates `.env.edge` and starts the services. Keep browser-to-edge WebRTC connectivity available over UDP or TCP 8189 on the approved network.

**Finish in the UI** • Add devices to the edge site. Create the workforce organisation, link its branch and site, set shifts and employees, and configure camera roles and door lines. Follow pages 4–6 using `/opt/unoview` for the new checkout. See [Workforce setup](WORKFORCE.md) and [Linux services](EDGE_LINUX.md).
