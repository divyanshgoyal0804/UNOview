# AuraFace v1 single-edge release

Start with the [setup guide](AURAFACE_SETUP.md) for the installation sequence, UI checks and fresh-install instructions.

Run the numbered sections in order in two persistent Bash sessions. Require explicit approval before any
commit, push, deployment, timer or settings change. Use the Mac Compose central and only the verified
Ubuntu edge. Keep SFace selected until the updated agent acknowledges its gallery. Allow a short central
API and web reconnect and a break in all streams and analytics during the two edge service restarts.
The updater then observes the process for 45 seconds by default. Reserve a maintenance window with
manual attendance available. The model job continues online and has no fixed completion time.

## Release scope

Review by hunk against the approved base. Keep the original workspace intact. This inventory includes
shared files. Isolate the existing inside-camera and hardware decode changes in separately reviewed
prerequisites if needed. Do not silently include them, the prompt, weights, secrets or unrelated edits.
The complete local integration uses 013, 014 and 015 in order. Never renumber or edit an applied migration.

| Directory | Files under review |
| --- | --- |
| root | `.dockerignore`, `.gitignore` |
| `packages/device-sdk/src` | `runtime/rpc.ts`, `workforce/types.ts` |
| `apps/edge-agent/src/workforce` | `config.ts`, `face.ts`, `index.ts`, `models.ts`, `pipeline.ts` |
| `apps/edge-agent/src/analytics` | `scheduler.ts`. Existing VAAPI work in `ffmpeg.ts` and `index.ts` |
| `apps/edge-agent/test` | `face-models.test.ts`, `face-provision.test.ts`, `workforce.test.ts`, VAAPI coverage in `pipeline-ffmpeg.test.ts` |
| `apps/server/src` | `app.ts`, `db/db.ts`, `modules/edge/edge-hub.ts` |
| `apps/server/src/db/migrations` | Existing `013_wf_inner_cameras.sql`, `014_wf_face_reembed.sql` and new `015_wf_model_safety.sql` |
| `apps/server/src/modules/workforce` | `biometric-service.ts`, `config-service.ts`, `employee-service.ts`, `face-groups.ts`, `face-learning-service.ts`, `face-reembed-service.ts`, `ingest-service.ts`, `jobs.ts`, `module.ts`, `routes/admin.ts`, `routes/faces.ts`, `settings.ts`. Review inside-camera logic separately in `attendance-engine.ts`, `attendance-service.ts`, `occupancy-service.ts` and shared files |
| `apps/server/test` | `face-groups.test.ts`, `workforce-face-model.test.ts`, `workforce-helpers.ts`, `workforce-inner.test.ts` |
| `apps/web` | `src/lib/wf.ts`, `src/pages/workforce/Employees.tsx`, `src/pages/workforce/Settings.tsx`, `test/workforce.test.tsx` and separate inside-camera work in `src/pages/workforce/Occupancy.tsx` |
| `scripts/edge` | `benchmark-faces.mjs`, `provision-face-models.mjs`, `install-linux-service.sh`, `setup-unix.sh`, `setup-windows.ps1`, `update.sh` |
| `docs` | `AURAFACE_ROLLOUT.md`, `EDGE_LINUX.md`, `WORKFORCE.md` |

No new npm dependencies. Use the existing lockfile, Node 22+, ONNX Runtime CPU, FFmpeg, curl, Git,
systemd and the existing PostgreSQL 17 Compose service. VAAPI needs driver and render device access.
Allow space for builds, rollback and temporary downloads in addition to the 260,694,151-byte weight.

## 1. Mac — preflight and backup

Set `EDGE_IP` from the verified Tailscale device record, `EXPECTED_ORG` to the full approved UUID
from Workforce, `BACKUP_ROOT` to a mounted private encrypted directory outside Git and `SHA` to the
full reviewed release commit. Stop on any mismatch. Never paste a token or password into the shell
command line, a ticket or chat. Compare the known host fingerprint with the trusted inventory before SSH.
If SSH fails, arrange key access through the normal admin channel. Do not disable host key verification.

```bash
set -euo pipefail
umask 077
root=/Users/divyanshgoyal/Desktop/unoview
cd "$root"
tailscale status | grep -F unoview-edge-1
ssh-keygen -F "${EDGE_IP:?}" | ssh-keygen -lf -
docker compose ps
curl -fsS --max-time 4 http://localhost:8080/api/health
df -h . "${BACKUP_ROOT:?}"
docker system df
cid=$(docker compose ps -q server)
project=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$cid")
old=$(docker inspect -f '{{.Image}}' "$cid")
test "$project" = unoview
backup=$(mktemp -d "$BACKUP_ROOT/uno.XXXXXXXX")
docker image inspect -f '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$old" | tee "$backup/previous-image"
docker image save -o "$backup/server.tar" "$old"
install -m 600 .env "$backup/central.env"
cmp .env "$backup/central.env"
db() { docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -U unoview -d unoview "$@"; }
ORG=$(db -Atc "SELECT DISTINCT b.org_id FROM wf_branches b JOIN sites s ON s.wf_branch_id=b.id JOIN edge_agents a ON a.site_id=s.id WHERE a.agent_hostname='unoview-edge-1' AND NOT a.revoked")
test "$ORG" = "${EXPECTED_ORG:?}"
snapshot() {
  db -v org="$ORG" <<'SQL'
BEGIN READ ONLY;
SELECT max(version) FROM schema_migrations;
SELECT coalesce(settings->>'faceModel','sface-2021dec') AS selected,settings->>'faceRecognition' AS recognition FROM wf_organisations WHERE id=:'org';
SELECT count(*) AS active FROM wf_employees WHERE org_id=:'org' AND status='active';
SELECT count(*) AS crops,count(DISTINCT employee_id) FILTER (WHERE status='confirmed') AS with_camera FROM wf_face_samples WHERE org_id=:'org';
SELECT count(*) AS groups,count(label) AS labelled FROM wf_face_clusters WHERE org_id=:'org';
SELECT t.model,count(*) FROM wf_face_templates t JOIN wf_employees e ON e.id=t.employee_id WHERE e.org_id=:'org' GROUP BY 1;
SELECT b.id AS branch,s.id AS site,cc.mode,cc.frame_width,cc.fps,
 coalesce(b.settings->>'minFacePx',o.settings->>'minFacePx','60') AS min_px,
 coalesce(b.settings->>'captureUnknownFaces',o.settings->>'captureUnknownFaces','false') AS capture,count(*)
 FROM wf_camera_configs cc JOIN wf_organisations o ON o.id=cc.org_id JOIN cameras c ON c.id=cc.camera_id
 JOIN devices d ON d.id=c.device_id JOIN sites s ON s.id=d.site_id JOIN wf_branches b ON b.id=s.wf_branch_id AND b.org_id=o.id
 WHERE cc.org_id=:'org' AND cc.enabled GROUP BY 1,2,3,4,5,6,7;
SELECT identity,count(*) FROM wf_events WHERE org_id=:'org' AND occurred_at BETWEEN now()-interval '3 hours' AND now()
 AND source='camera' AND direction IN ('in','out') GROUP BY 1;
COMMIT;
SQL
}
snapshot | tee "$backup/baseline"
docker compose exec -T postgres pg_dump -U unoview -d unoview -Fc > "$backup/central.dump"
docker compose exec -T postgres pg_restore -l < "$backup/central.dump" > "$backup/contents"
(cd "$backup" && shasum -a 256 central.dump server.tar > hashes && shasum -a 256 -c hashes)
(
  check=$(docker run --rm -d --network none -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine)
  trap 'docker stop "$check" >/dev/null' EXIT
  for i in {1..60}; do
    if docker exec "$check" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
    sleep 1
  done
  docker exec -i "$check" pg_restore -U postgres -d postgres --no-owner --no-privileges --exit-on-error < "$backup/central.dump"
  docker exec "$check" psql -U postgres -Atc 'SELECT max(version),(SELECT count(*) FROM wf_face_samples),(SELECT count(*) FROM wf_events) FROM schema_migrations'
)
ssh -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ForwardAgent=no "unoedge1@$EDGE_IP"
```

Reconcile restore counts against the same snapshot or account for new events. Confirm recovery of the
effective current and previous `CREDENTIAL_ENCRYPTION_KEY` and `BIOMETRIC_ENCRYPTION_KEY` through the
approved vault, including any process overrides. The biometric key can default to the credential key.
Verify locally against the protected configuration without displaying values. Stop if recovery is uncertain.
Record the deployed image ID even if no revision label exists. Check each of the four streams and manual
attendance before changing releases. Observe the existing retention policy for backups.

## 2. Ubuntu edge — preflight

Run inside the trusted SSH session. Inspect the actual updater and installer locally. The installer can
change file ownership, groups, network-related settings and units. Do not rerun it. Verify the updater
user, environment file, branch, signature policy, timer interval and configured paths before proceeding.
Set `EDGE_BACKUP_ROOT` to a protected encrypted directory outside the repository.

```bash
set -euo pipefail
umask 077
test "$(hostname -s)" = unoview-edge-1
cd /home/unoedge1/unoview
svc=$(systemctl show -p User --value unoview-edge)
test -n "$svc" && test "$svc" != root || exit 1
test "$(systemctl show -p User --value unoview-edge-update)" = "$svc"
test "$(systemctl show -p WorkingDirectory --value unoview-edge)" = "$PWD"
as_edge() { sudo -u "$svc" -H "$@"; }
systemctl show unoview-edge unoview-mediamtx unoview-edge-update -p User -p WorkingDirectory -p MainPID -p ActiveState -p EnvironmentFiles
systemctl list-timers --all unoview-edge-update.timer
systemctl is-active --quiet unoview-edge
systemctl is-active --quiet unoview-mediamtx
as_edge git status --short --branch --untracked-files=all
test -z "$(as_edge git status --porcelain --untracked-files=all)"
as_edge git rev-parse HEAD
as_edge node --version
as_edge id
as_edge stat -c '%U %G %a' .env.edge
as_edge grep -E '^(EDGE_UPDATE_BRANCH|EDGE_UPDATE_REQUIRE_SIGNED|WORKFORCE_FACE_RECOGNITION|WORKFORCE_FACE_MODEL_DIR|EDGE_FACE_MODELS|WORKFORCE_FACE_THREADS|ANALYTICS_THREADS|EDGE_HWACCEL)=' .env.edge || true
df -h . "${EDGE_BACKUP_ROOT:?}"
free -h
lscpu | grep -E 'Model name|CPU.s.:'
ip -brief link
edgebackup=$(sudo mktemp -d "$EDGE_BACKUP_ROOT/uno.XXXXXXXX")
sudo cp -p .env.edge "$edgebackup/env.edge"
sudo cmp .env.edge "$edgebackup/env.edge"
sudo cp -a apps/edge-agent/dist "$edgebackup/agent-dist"
sudo cp -a packages/device-sdk/dist "$edgebackup/sdk-dist"
as_edge git rev-parse HEAD | sudo tee "$edgebackup/prior-sha"
timer=$(systemctl is-active unoview-edge-update.timer || true)
printf '%s\n' "$timer" | sudo tee "$edgebackup/timer"
if [ "$timer" = active ]; then sudo systemctl stop unoview-edge-update.timer; fi
while systemctl show -p ActiveState --value unoview-edge-update | grep -Eq '^(activating|active|deactivating)$'; do sleep 3; done
test "$(as_edge git rev-parse HEAD)" = "$(sudo cat "$edgebackup/prior-sha")"
```

If the timer was stopped, restore it in section 7 even if the release aborts. If an updater was already
running, repeat the preflight and backup after it finishes. Confirm no recognition opt-out, no unexpected
unit overrides and sufficient disk on the actual model volume. Verify the current build against the recorded
release and service start time. A checkout SHA alone cannot identify a running process.

## 3. Mac — isolate the approved revision

Use a fresh release worktree and a protected one-off remote branch that no timer follows. Freeze that ref
for the duration. Confirm the signed release if required. Rerun build, typecheck, focused and full tests
in the clean release using only an isolated test database and verified test weights before pushing.
Require separate approval for the push. Do not advance `main`.

```bash
cd "$root"
test "$(git rev-parse --verify "${SHA:?}^{commit}")" = "$SHA"
branch="canary/auraface-$SHA"
release=$(mktemp -d "$HOME/uno-release.XXXXXXXX")
git worktree add --detach "$release" "$SHA"
git -C "$release" log -1 --oneline
git diff --name-status 6d4554c "$SHA"
test -z "$(git -C "$release" status --porcelain --untracked-files=all)"
test -z "$(git ls-remote --heads origin "refs/heads/$branch")"
git push origin "$SHA:refs/heads/$branch"
```

## 4. Ubuntu edge — stage weights without restarting

Set `SHA` to the same approved full commit. Check origin, the diff, fast-forward ancestry and configured
signature requirements before executing the reviewed file. Use the edge service account. Check the existing
model selection first. Resolve a deliberate opt-out with the owner before requesting both models.

```bash
branch="canary/auraface-${SHA:?}"
as_edge git fetch --quiet origin "refs/heads/$branch:refs/remotes/origin/$branch"
test "$(as_edge git rev-parse "origin/$branch")" = "$SHA"
as_edge git merge-base --is-ancestor HEAD "$SHA"
as_edge git diff --name-status HEAD "$SHA"
if as_edge grep -Eq "^EDGE_UPDATE_REQUIRE_SIGNED=['\"]?1" .env.edge; then as_edge git verify-commit "$SHA"; fi
as_edge bash -eu -o pipefail -s -- "$SHA" <<'STAGE'
tmp=$(mktemp --suffix=.mjs "$PWD/scripts/edge/.aura.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
git show "$1:scripts/edge/provision-face-models.mjs" > "$tmp"
EDGE_FACE_MODELS=all node "$tmp"
EDGE_FACE_MODELS=all node "$tmp" --verify-only
dir=$(node --env-file=.env.edge -p "process.env.WORKFORCE_FACE_MODEL_DIR || 'models'")
cd "$dir"
test "$(stat -c %s glintr100.onnx)" = 260694151
echo 'a7933ea5330113b01c9b60351d8f4c33003f145d8470ac5f0e52ee2effe25c60  glintr100.onnx' | sha256sum -c -
STAGE
```

Require positive verification of YuNet, SFace and AuraFace. A disabled message is a stop condition.
Repeat on each separately approved participating site before switching the organisation.
Test headless decode as the service user in a quiet window. This probe uses synthetic HEVC Main video.

```bash
as_edge test -r /dev/dri/renderD128
as_edge test -w /dev/dri/renderD128
as_edge vainfo --display drm --device /dev/dri/renderD128
as_edge ffmpeg -hide_banner -v error -f lavfi -i testsrc2=size=1920x1080:rate=4 -frames:v 8 \
  -c:v libx265 -x265-params pools=1:frame-threads=1 -pix_fmt yuv420p -f hevc - |
  as_edge ffmpeg -hide_banner -v verbose -hwaccel vaapi -hwaccel_device /dev/dri/renderD128 \
  -hwaccel_output_format vaapi -f hevc -i - -vf hwdownload,format=nv12 -f null -
```

Require eight decoded frames with VAAPI surfaces. A missing software encoder makes the test inconclusive.
If unsupported, record CPU fallback and reassess capacity. Do not change drivers or permissions during this
rollout. Confirm live use separately with the active decoder logs and GPU video engine counters.

## 5. Mac — deploy the central image with SFace retained

The Compose file loads `.env` relative to its own directory. Use the original protected file for that
purpose. The reviewed `.dockerignore` excludes it. Verify the existing project uses these exact Compose
files and the same effective environment before proceeding. If any overrides exist, reproduce them first.

```bash
ln -s "$root/.env" "$release/.env"
central() { docker compose -p "$project" --env-file "$root/.env" -f "$release/docker-compose.yml" "$@"; }
test "$(central ps -q server)" = "$cid"
test -z "$(git -C "$release" status --porcelain --untracked-files=all)"
central up -d --no-deps --build server
base=http://localhost:8080
curl -fsS --retry 20 --retry-connrefused --retry-delay 2 "$base/api/health"
central ps
central exec -T server sh -c 'test -s /app/apps/web/dist/index.html && grep -ql auraface-v1 /app/apps/web/dist/assets/*.js'
docker inspect -f '{{.Image}} {{.State.StartedAt}}' "$(central ps -q server)" | tee "$backup/new-image"
printf '%s\n' "$SHA" > "$backup/new-sha"
db -c 'SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 4'
snapshot
```

Check database health, migrations 013–015 and the **Workforce → Settings → Privacy** selector.
Stay on SFace while any older edge remains. Compare all sites and streams with the baseline.

## 6. Ubuntu edge — update and measure

Run the existing updater in a one-off systemd unit with its environment file and service account.
This keeps the configured branch and timer intact. Confirm the existing unit matches this invocation.
The updater fetches the named ref again. It may restore its previous revision automatically on a failed
build or crash. Use only a clean, backed-up checkout. Stop if the protected ref changes.

```bash
test -z "$(as_edge git status --porcelain --untracked-files=all)"
test "$(as_edge git ls-remote --heads origin "refs/heads/$branch" | cut -f1)" = "$SHA"
unit="unoview-aura-${SHA:0:12}-$(date +%s)"
sudo systemd-run --wait --collect --unit="$unit" --uid="$svc" --working-directory="$PWD" \
  --property="EnvironmentFile=$PWD/.env.edge" --property=RuntimeMaxSec=20min \
  /usr/bin/env EDGE_UPDATE_BRANCH="$branch" /bin/bash "$PWD/scripts/edge/update.sh"
sudo journalctl -u "$unit" --no-pager -o cat | grep '^update:'
test "$(as_edge git rev-parse HEAD)" = "$SHA"
sudo cmp .env.edge "$edgebackup/env.edge"
as_edge env EDGE_FACE_MODELS=all node scripts/edge/provision-face-models.mjs --verify-only
check_services() {
  systemctl is-active --quiet unoview-edge
  systemctl is-active --quiet unoview-mediamtx
  systemctl show unoview-edge unoview-mediamtx -p MainPID -p ExecMainStartTimestamp -p NRestarts
  pid=$(systemctl show -p MainPID --value unoview-edge)
  test "$(sudo readlink "/proc/$pid/cwd")" = "$PWD"
  stat -c '%y %n' apps/edge-agent/dist/main.js packages/device-sdk/dist/index.js
  ps -p "$pid" -o pid,etime,%cpu,rss
}
check_services
sudo journalctl -u unoview-edge --since '10 minutes ago' -o cat --no-pager |
  grep -Eo 'video decoding: (Intel GPU \(VAAPI\)|CPU)|hardware video decoding unavailable, using CPU' || true
if command -v intel_gpu_top >/dev/null; then sudo timeout 10 intel_gpu_top -l -s 1000 || test "$?" = 124; fi
for model in sface-2021dec auraface-v1; do
  for threads in 1 2; do
    as_edge env WORKFORCE_FACE_THREADS="$threads" nice -n 10 node scripts/edge/benchmark-faces.mjs "$model"
  done
done
```

Compare build timestamps with the new PID start, checkout and updater outcome. The benchmark loads real
CPU sessions in a separate process. Record p50, p95, embeddings per second, CPU and RSS for each thread
count. Avoid competing with live work during peaks. Stop the benchmark if video or frame lag degrades.
Check all four channels in Live, central reconnection, new health reports, counting, queue depth, decoded
frame lag and face quality reasons for at least five minutes before and after activation. Use the per-minute
`workforce timing` and `workforce face check` records locally. Never export raw logs, camera URLs or RPCs.
Tune for sustained processed frames and bounded lag on all four feeds. Select thread changes separately.

## 7. Mac — activate or reverse, then verify

Use a local organisation administrator. In **Workforce → Settings → Privacy**, verify every participating
edge is online with **Loaded sface-2021dec**, no error and the approved release. Confirm the organisation
and supported camera learning permissions. Resolve any unverified site first. The following functions
provide the same settings change through the supported API. Run locally with shell tracing disabled.

```bash
set +x
cookie=$(mktemp)
trap 'rm -f "$cookie"' EXIT
python3 -c 'import getpass,json; print(json.dumps(dict(username=getpass.getpass("Username "),password=getpass.getpass("Password "))))' |
  curl -fsS -c "$cookie" -H 'Content-Type: application/json' --data-binary @- "$base/api/auth/login" -o /dev/null
orgapi="$base/api/wf/orgs/$ORG"
model_status() { curl -fsS -b "$cookie" "$orgapi/faces/model-status" | python3 -m json.tool; }
select_model() {
  test "$ORG" = "$EXPECTED_ORG" || return 1
  case "$1" in auraface-v1|sface-2021dec) ;; *) return 1 ;; esac
  curl -fsS -X PATCH -b "$cookie" -H 'Content-Type: application/json' \
    --data "{\"settings\":{\"faceModel\":\"$1\"}}" "$orgapi"
}
counts() {
  db -v org="$ORG" <<'SQL'
BEGIN READ ONLY;
SELECT model,status,done,total,skipped,updated_at FROM wf_face_reembed WHERE org_id=:'org';
SELECT model,status,count(*),count(vector_enc) AS available,count(previous_vector_enc) AS alternates
 FROM wf_face_samples WHERE org_id=:'org' GROUP BY 1,2;
SELECT model,count(*),count(label) AS labelled,count(centroid_enc) AS centroids FROM wf_face_clusters WHERE org_id=:'org' GROUP BY 1;
SELECT t.model,count(*) AS photos,count(*) FILTER (WHERE t.model=coalesce(o.settings->>'faceModel','sface-2021dec')
 AND e.status='active' AND e.attendance_method='face' AND c.withdrawn_at IS NULL) AS eligible
 FROM wf_face_templates t JOIN wf_employees e ON e.id=t.employee_id JOIN wf_organisations o ON o.id=e.org_id
 JOIN wf_consents c ON c.id=t.consent_id AND c.employee_id=e.id WHERE e.org_id=:'org' GROUP BY 1;
SELECT face_model,identity,review,count(*) FROM wf_events WHERE org_id=:'org' AND source='camera'
 AND occurred_at>now()-interval '15 minutes' GROUP BY 1,2,3;
COMMIT;
SQL
}
model_status
counts
```

Only with activation approval, select **AuraFace v1 → Save privacy settings** or run the following once.

```bash
select_model auraface-v1
model_status
counts
```

Refresh `model_status` and `counts` during the migration. Require **Loaded auraface-v1** on every
participating site and **Finished** with `done = total` and no error. Investigate every skip. Processed
includes skipped, and retention, withdrawal and new sightings can change counts. Reconcile model, active
gallery, cluster membership, labels and employee coverage. In Employees check re-enrolment prompts and
obtain new photos only with valid consent. Never infer success from the saved selection alone.

Check the four streams, frame counters and people counts under load. With an authorised consenting
participant, record a known crossing and an uncertain example. Verify the suggested identity requires
human review, a rejection gives no confirmed attendance, a correct confirmation produces the expected
entry or exit once, and manual attendance still works. Confirm monitoring never creates attendance and
any approved inside camera produces sightings without fictional door crossings.

### Mac rollback

On model errors, growing lag or queues, lost streams, missing groups or unsafe attendance behaviour,
keep manual attendance available and switch back immediately, even mid-job.

```bash
select_model sface-2021dec
model_status
counts
snapshot
curl -fsS "$base/api/health"
```

The reverse job supersedes the previous lease. It restores retained encrypted SFace vectors and
recomputes missing ones from eligible crops. Keep the compatible central and edge versions until the
job has finished and every site acknowledges SFace and its refreshed gallery. Recheck skips, active
templates, groups, streams, review and a consenting test crossing. If the API is down, restore service
with the reviewed schema-compatible build first. After 015 the primary key for photo templates includes
the model. The old server's `ON CONFLICT (employee_id)` is incompatible. Do not downgrade the database
or overwrite live attendance from the dump. For disaster recovery restore separately, validate keys,
then reconcile intervening writes under a separately approved recovery plan. If the edge binary needs
replacement, apply a reviewed fast-forward corrective commit via sections 3, 4 and 6.

```bash
curl -fsS -b "$cookie" -X POST "$base/api/auth/logout" -o /dev/null
```

### Ubuntu edge — close the window on success, failure or rollback

```bash
if [ "$(sudo cat "$edgebackup/timer")" = active ]; then sudo systemctl start unoview-edge-update.timer; fi
systemctl list-timers --all unoview-edge-update.timer
systemctl show unoview-edge-update -p Result -p ExecMainStatus
sudo cmp .env.edge "$edgebackup/env.edge"
if declare -F check_services >/dev/null; then check_services; fi
```

If an earlier step stopped the session, reconnect, recover the protected backup path and restore the
recorded timer state first. Leave its original interval and branch in place. A canary ahead of or
divergent from `main` will reject non-fast-forward updates until the approved release is integrated by
ancestry. Track that explicitly before resuming normal fleet updates. Never force the checkout backwards.

## Separate capture and calibration trial

Check the aggregate camera configuration again. If the four cameras already analyse at 1920 and 4 fps,
keep that width and start there. With separate approval identify one genuine room view by inspection,
save its settings, use `inner` at 1920 and compare 2 versus 4 fps over comparable occupied periods.
Keep real door lines and monitoring roles. Measure no detection, small or cut-off faces, pose, exposure,
blur and obstruction separately. Check optics, angle, lighting and motion before relaxing quality gates.
The minimum face size is inherited from organisation or branch settings and affects multiple cameras.
Only test 40 px in an isolated scope or with explicit approval for the whole affected set. Revert the
trial settings and compare capture, latency and throughput.

Keep AuraFace review-only pending authorised validation. Use the same consented, labelled sightings
for both models, enrol from separate tracks or days, exclude near-duplicates, and reserve distinct
calibration and test sets. Count unique tracks, usable captures per crossing and excluded examples by
reason. Report false accepts per impostor attempt, false rejects per genuine attempt, wrong identities
and reviews per usable attempt with raw numerators and denominators. Report proposed automatic decisions
separately from actual manual outcomes. Re-evaluate score, runner-up margin and agreement thresholds
on held-out data. Leave automatic attendance, learning and merging disabled for AuraFace until validated.
