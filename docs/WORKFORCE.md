# UNOview Workforce Intelligence

Attendance, visitors and premises occupancy from the cameras you already have. This is a module inside
UNOview: same server, database, sign-ins, edge agent and web app.

## 1. How it works

```
CP Plus NVR ──RTSP──▶ edge agent: FFmpeg → person detector (YOLOX-s) → tracker → entry/exit line
                          └─ only if enabled and enrolled: face detector (YuNet) → quality → embedding (SFace or AuraFace) → match
                          │  structured events {camera, time, direction, identity, score}  (no images, no embeddings; face crops of unidentified people only if opted in, see §7)
                          ▼  outbound WSS; queued on disk and re-sent until acknowledged
                     central: verify camera + consent → de-duplicate → attendance, occupancy, alerts, reports
```

The edge reports what it saw. Only the central server decides attendance.

| Piece | Where |
|---|---|
| Server module | `apps/server/src/modules/workforce/` |
| Database | `apps/server/src/db/migrations/007_workforce.sql` (applied on start) |
| Edge module | `apps/edge-agent/src/workforce/` |
| Wire types | `packages/device-sdk/src/workforce/types.ts` |
| Web | `apps/web/src/pages/workforce/` |

The edge protocol stays version 2: older agents keep serving video but do no workforce processing.

## 2. Models

| Model | Purpose | Licence | SHA-256 |
|---|---|---|---|
| YOLOX-s (already used) | people | Apache-2.0 | `c5c2d13e…8063` |
| `face_detection_yunet_2023mar.onnx` | face detection | MIT | `8f2383e4…2fa4` |
| `face_recognition_sface_2021dec.onnx` | face embedding, model `sface-2021dec` (128-d, default) | Apache-2.0 | `0ba9fbfa…4e79` |
| `glintr100.onnx` (AuraFace v1, fal.ai) | face embedding, model `auraface-v1` (512-d, ~261 MB) | Apache-2.0 | `a7933ea5…5c60` |

YuNet and SFace come from [OpenCV Zoo](https://github.com/opencv/opencv_zoo) at commit `48b10fa5`. The setup
scripts verify them, and the agent verifies them again before loading. They run on CPU through
`onnxruntime-node`. Have the licence and training-data position of the face model reviewed before
commercial use.

The [fal recognition file](https://huggingface.co/fal/AuraFace-v1/raw/main/glintr100.onnx) is
260694151 bytes with SHA-256 `a7933ea5330113b01c9b60351d8f4c33003f145d8470ac5f0e52ee2effe25c60`.
The provisioner pins commit `94ee6ceb788a98a88807db884ae1f00d7e070d23`. The local ONNX graph takes
`data` float32 [dynamic batch, 3, 112, 112] and returns `1333` float32 [1, 512]. Use one face at a time.
The first operators are Conv, PRelu and BatchNormalization. None of the first eight subtract or multiply
the input. Following the [ArcFace reference](https://github.com/deepinsight/insightface/blob/master/python-package/insightface/model_zoo/arcface_onnx.py),
align the five YuNet landmarks to the 112 pixel template, then use planar RGB `(x - 127.5) / 127.5`.
JPEG decoding and FFmpeg already provide RGB. YuNet alone uses BGR. SFace continues to take RGB 0–255.
Both outputs are L2 normalised. The real ONNX regression independently prepares a translated, textured
JPEG from RGBA and checks every normalised output against direct inference to within 0.00001.
Neither model detects spoofing.

### Changing the organisation model

Use **Workforce → Settings → Privacy → Face recognition model**. Existing organisations use SFace.
Only the organisation can choose the model. See [the controlled rollout](AURAFACE_ROLLOUT.md)
before switching. Never infer readiness from the saved radio button.

1. Verify both models on every relevant site. Review the per-site loaded model in Privacy. A missing
   acknowledgement or an unavailable model needs investigation even if video and counting work.
2. Saving a new model creates a durable job alongside the settings change. Only the original site
   processes its crops. Each authenticated `faceEmbedCrops` request carries up to 32 images. The
   edge processes one at a time and yields to live analysis. The edge uses valid crop-relative
   landmarks or requires a single plausible YuNet detection on the 160×160 JPEG.
3. `GET /api/wf/orgs/:orgId/faces/model-status` reports the selection, per-connection acknowledgements
   and the job. Pending or running work resumes on reconnect or a one-minute tick. An abandoned lease
   expires after five minutes. Waiting includes a reason. A failed RPC or invalid response leaves the
   batch untouched. Processed includes skipped images. A skipped crop has no active vector. Its original
   image, membership and encrypted alternate remain under the existing deletion and retention rules.
   Completion requires updated configurations to be acknowledged at participating sites.
4. Confirmed samples and photo templates are filtered by model, employee eligibility and location.
   Each model can have its own photo template. A person with only an incompatible template needs new
   photos in Employees. Compatible confirmed camera samples can be used without another photo.
5. Selecting SFace again invalidates old work. Previously verified SFace vectors are restored from
   encrypted alternates, and other eligible images are recomputed. Recheck skipped counts and site
   acknowledgements. Withdrawal and deletion remove both models' data.

### Decision policy

SFace retains existing overrides. Defaults are 0.45 accept, 0.363 review, 0.05 runner-up margin and
two agreeing frames. Grouping uses accept, nightly merging adds 0.05, and auto-confirmation requires
the greater of accept plus 0.15 and 0.60. Near-duplicate sample filtering uses 0.92.

AuraFace is **review only**. The independent starting values `auraReviewThreshold` 0.40,
`auraMargin` 0.08 and `auraMinVotes` 2 are provisional. Margin and votes can settle a track early.
Even a unanimous match requires a human decision. A crossing with a candidate enters Review sightings.
An inside sighting requires confirmation before attendance. General monitoring remains excluded.
One crop set starts one group, with no automatic joining, merging or employee learning. Only manually
confirmed samples enter the gallery. Diversity filtering uses 0.995 for near-identical vectors.
These settings do not establish accuracy. The automatic matching and grouping descriptions below
apply to SFace. The two models share the per-branch effective face size and sharpness gates.

## 3. Setup

### Central server

Update as usual (`docker compose up -d --build`); the migration runs on start. Optional `.env` entries:

| Variable | Default | Meaning |
|---|---|---|
| `WORKFORCE_FACE_RECOGNITION` | `true` | `false` disables facial recognition for everyone. Organisations must opt in even when `true`. |
| `BIOMETRIC_ENCRYPTION_KEY` / `_PREVIOUS` | the credential key | Separate AES-256 key for face templates. **Set it before the first enrollment**: adding it later makes existing templates unreadable (re-enroll). |
| `SMTP_URL`, `SMTP_FROM` | unset | E-mail for daily summaries and critical workforce notices. |

### Windows edge laptop

```powershell
cd unoview
git pull
npm ci
powershell -ExecutionPolicy Bypass -File scripts\edge\setup-windows.ps1
```

The script now also downloads the face models into `models\` (YuNet and SFace ~37 MB, AuraFace ~261 MB; `EDGE_FACE_MODELS=sface` in the environment skips AuraFace). Optional entries in `.env.edge`:

| Variable | Default | Meaning |
|---|---|---|
| `WORKFORCE_FACE_RECOGNITION` | on | `false`: this machine never processes faces. |
| `WORKFORCE_FACE_MODEL_DIR` | `models` | Where the face models are. |
| `WORKFORCE_FACE_THREADS` | 2 | CPU threads for face models. |
| `WORKFORCE_OUTBOX_FILE` | `.edge/workforce-outbox.jsonl` | Unsent events (ids, times, directions; no biometrics). |
| `ANALYTICS_THREADS` | min(4, cores) | CPU threads for person detection. |

Linux/macOS: `setup-unix.sh` downloads the models too (`EDGE_FACE_MODELS=all|sface|auraface`, default `all`), but only builds when `apps/edge-agent/dist` is
missing, so after an update run `npm ci && npm run build -w @unoview/device-sdk -w @unoview/edge-agent` first.

### Capacity

Person detection took about **129 ms per frame** on the development Mac, shared with rule analytics. An
attendance camera analyses every frame (default 4 per second) while someone is in view. Plan for **one or
two busy doorways per laptop**, watch *Settings → Edge health* and the CPU, and lower the frame rate or add
an edge machine if needed. Overloaded machines drop frames, which loses fast walkers.

## 4. Configure (in this order)

1. **Workforce Intelligence** → create the organisation (platform admin).
2. *Settings → Branches and sites*: add branches (with time zones) and assign the edge site to a branch.
   Optionally add buildings, floors and zones with capacities and restricted flags.
3. *Shifts*: create shifts, holidays and leave. *Departments*: add departments.
4. *Employees*: add or import (CSV/XLSX). Columns: Employee ID, Full name, Branch (required); Department,
   Designation, Shift, Email, Phone, Joining date, Manager ID, Username.
5. *Settings → Cameras*: choose the doorway cameras. Set entry / exit / bidirectional / monitoring and draw
   the line; the arrow must point the way people walk **in**. For rooms with people at desks use
   **Inside camera** (see below).
6. *Settings → Access*: give sign-ins a workforce role. Create those users with the VMS role **viewer** so
   they get no camera access.
7. Face recognition (optional): *Settings → Privacy* → review the notice → switch on. For each employee:
   consent (they give it under *My attendance*, or HR records a signed form), then enroll 1–5 photos.
   Enrollment needs an online edge agent.

### Inside cameras (mode `inner`)

Door cameras miss faces, and in a room of 50 people you cannot draw a line. An *Inside camera* needs no line: it
tracks everyone in view and tries to recognise each person, wherever they stand or sit. A person who stays
unrecognised (facing away) is tried again every 30 seconds for as long as they are in view.

How it counts:

- Every recognised, confident (matched) sighting on an inside camera at the premises boundary is evidence that the
  person is inside at that time. Strangers, uncertain matches, suppressed or rejected sightings never count.
- A sighting while the person is considered outside (or before any entry) opens a session at the sighting time; a
  sighting while inside extends the day. If the day ends with no exit, it is closed at the last sighting instead of
  being left *incomplete*, so someone seen only by inside cameras from 09:40 to 17:55 has first in 09:40, last out
  17:55 and about 8h15 of work. A bare door entry with no later sighting is still *incomplete*.
- Sightings are face matches, so they are verified evidence. Late and early are computed against the shift as usual.
- The mode is read when attendance is calculated: switching a camera back to *General monitoring* stops its past
  sightings counting at the next recalculation.
- Inside cameras are not door cameras: they are ignored for door coverage, camera-gap detection and the door-based
  occupancy figures. *Occupancy* shows a separate **In view on inside cameras (estimate)** figure, the sum of people
  currently in view of the branch's online inside cameras. Two cameras can see the same person, so it is an estimate.

Trial a verified room camera separately at 1920 width, 2–4 fps, with `inner` mode. Preserve actual door
lines. Minimum face size is an organisation setting with possible branch overrides. A change to 40 px
affects other cameras inheriting that value. Assess all affected doors before testing it. Smaller faces
may reduce reliability. YuNet confidence starts at 0.7.

### Roles

| Role | Can |
|---|---|
| Platform admin (VMS `admin`) | Create organisations, assign sites, everything below |
| Organisation admin | All configuration, all branches |
| HR admin | Employees, consent/enrollment, attendance, corrections, shifts, reports |
| Branch manager | Employees, attendance, visitors, occupancy and reports of assigned branches (read) |
| Security manager | Visitors and approvals, occupancy, sighting review, manual check-in, health |
| Security guard | Register, check in/out visitors; head counts without names |
| Employee | Own attendance, correction requests, own consent |

**Tenancy scope:** organisations isolate workforce data. The video side of UNOview is still single-tenant:
platform admins and VMS operators see every camera, whichever organisation its site belongs to.

## 5. Attendance rules

* Entry and exit come only from a **line crossing** on a premises entry/exit camera, or from a person
  recording it. Inside sightings follow the separate rules above. Internal doors move people between zones only.
* `matched` needs the configured number of agreeing frames, score ≥ accept threshold and a margin over the
  runner-up. `uncertain` waits in *Attendance → Review sightings* and does not count until confirmed.
* Status: present, late, half day, incomplete (missing check-out or check-in), on leave, holiday, weekly
  off, pending verification, "not yet arrived", and "no record" (absent).
* "No record" is only declared when evidence is complete. A camera-tracked employee is *pending
  verification* instead if cameras had gaps, unidentified people entered, or they were never enrolled.
* Time on premises is presence, not proof of work. Net working time deducts the unpaid break unless the
  person was already outside that long. Outside time shows "Unknown" when an exit or entry was missed.
* Overnight shifts belong to the day they start; events from 4 h before the start count to that shift.
* Corrections never edit raw events; they are stored separately with reason, requester and approver.
* Editing a shift's hours changes how days computed afterwards are judged (today, yesterday, corrections).

## 6. Occupancy

Head count = entries − exits. Identified people are a labelled subset. If an identified person leaves
unrecognised, the count stays right and the screen says some listed names may have left. Unidentified
counts reset daily (default 03:00); identified people expire after 16 h. Security can set the unidentified
count or mark a person as left. A reception check-in and the camera crossing within 10 minutes count once.
Each site shows **Live / Partly live / Not live / Manual only** with the last update time.

## 7. Privacy and security

* Off by default; explicit, versioned consent; withdrawal deletes the template at once; manual attendance
  is always available; enrollment is never automatic or part of import.
* Enrollment photos are passed to the edge for feature extraction and discarded. Camera frames are never
  stored or sent. Unless "Learn faces from cameras" is on (below), unknown people's embeddings exist only
  in memory during comparison.
* **Learning faces from cameras (separate opt-in, off by default, needs recognition on):** Settings →
  Privacy → "Learn faces from cameras". For each person who crosses an entry/exit line, the edge keeps the
  clearest face crops (160×160 JPEG) with their face fingerprints in memory and sends them after the crossing
  event or as a separate sighting on a configured camera, including monitoring and inside cameras. 5–10 for someone it did not recognise (unknown or uncertain), 2 for an employee it did. Never written to the edge disk (a short in-memory queue of 30 sets, 30 minutes, while
  central is unreachable). Central stores crops and fingerprints encrypted with the biometric key.
  * Unrecognised faces are grouped by person (one group per person, as far as the fingerprints can tell).
    In **Workforce → Faces**, people with *events.review* (org admin, HR admin, security manager) open a
    group and name it ("This is…", or "Yes, it's …" when the camera had a guess), split off pictures of
    someone else ("Not the same person", which also records that those people differ), merge two groups
    of one person, or delete a group. Naming needs an **active employee with active consent** (record a
    Google Form or paper consent as *recorded* with the form reference); it switches them to face attendance.
  * A group of someone who is not an employee (courier, cleaner, contractor, regular visitor) can be
    **labelled** ("Label as…", kind visitor/contractor/other). Labelled groups leave the "To review" queue,
    keep collecting pictures from the cameras, and are kept past `facesDays` retention, limited to their 100
    most recent pictures. Merging keeps the label (two different labels cannot be merged); naming a labelled
    group as an employee still works.
  * Named pictures, plus pictures from confident matches (score ≥ max(accept threshold + 0.15, 0.6)), are
    the employee's *confirmed camera samples*. Each edge receives up to 40 varied samples per employee
    (near-duplicates skipped) and matches a face against all of them, so recognition learns the real
    cameras rather than phone photos. Less confident matches wait on the employee's page ("Camera face
    pictures") to be confirmed or removed; removed pictures are never matched against.
  * Every picture view is in the audit log. Groups nobody names, and removed pictures, are deleted after
    *retention.facesDays* (default 7, at most 90). An employee's samples are deleted when consent is
    withdrawn, the template is deleted, or the employee is deactivated or archived. Groups that are clearly
    one person are merged automatically with each retention run, never across a "not the same person" mark.
  * Switching the setting off stops new pictures at once; stored ones stay until deleted or expired. This
    photographs everyone who crosses, **including employees who declined face recognition**: say so on the
    entrance notice, and get advice before using it.
* **Recognise by clothing within a day (on by default, only effective while recognition is on):** Settings →
  Privacy → "Recognise by clothing within a day" (`appearanceLinking`, `appearanceThreshold`, default 0.9,
  range 0.7–0.99). With every crossing the edge sends a coarse clothing-colour signature (56 numbers, not a
  face template). When an entry or exit had no usable face (identity *no face* or *unknown*), central
  compares it with face-recognised sightings of employees on any camera of the same branch within 6 hours.
  If exactly one employee is similar enough (and clearly better than the runner-up, margin 0.03), the
  crossing is attributed to them: it counts for attendance, but is marked *matched by clothing* and stays
  **pending verification** until someone confirms it in Review. Limits: same day only; clothing colours
  only, so people in similar or uniform clothes will not be linked (ambiguous matches are left alone);
  a wrong link is possible, which is why it is never silent. Rejecting it releases the crossing.
* Templates: AES-256-GCM at rest, never returned by any API, sent to the site's edge over the
  authenticated socket, held in memory only, dropped after 24 h without contact.
* Central re-checks consent on every event and strips the identity otherwise.
* Role checks and organisation/branch filtering are enforced on the server. Biometric actions, exports,
  corrections and configuration changes are written to the audit log. Sensitive routes are rate limited.
* Retention (configurable): unnamed face groups 7 days, unidentified sightings 30 days, entry/exit records 365, visitor details 180
  (then anonymised), summaries 730, notifications 90. Daily attendance records are kept.
* Turning recognition off for an organisation stops all matching and sending of templates; the encrypted
  templates stay until consent is withdrawn or the employee leaves.
* The visitor QR holds only a random code.

**Legal:** biometric attendance is personal data under India's Digital Personal Data Protection Act, 2023
and its rules, and may be subject to labour and sector rules. Get advice on notice, consent in an employment
context, purpose limitation, retention, data-principal requests and breach reporting. These technical
controls do not by themselves make a deployment compliant. Put a camera notice at every covered entrance.

## 8. API

All under `/api/wf`, session cookie, errors as `{error:{code,message,details?}}`. Other organisations
answer 404. `O` = `/orgs/:orgId`.

| Area | Endpoints |
|---|---|
| Session | `GET /me` |
| Organisation | `POST /orgs` · `PATCH O` · `GET O/structure` · `POST O/branches` · `PATCH O/branches/:id` · `PUT O/sites/:id` · `POST/DELETE O/locations` · `POST/DELETE O/departments` · `POST/PUT/DELETE O/shifts` · `POST/DELETE O/holidays` · `GET/POST/DELETE O/leaves` · `GET/PUT/DELETE O/members` · `PUT/DELETE O/cameras/:id` |
| Employees | `GET/POST O/employees` · `GET/PATCH O/employees/:id` · `POST O/employees/:id/status` · `PUT/GET O/employees/:id/photo` · `POST O/employees/import` |
| Biometrics | `POST/DELETE O/employees/:id/consent` · `POST/DELETE O/employees/:id/enrollment` |
| Attendance | `GET O/attendance?date\|from&to&branchId&departmentId&status&q` · `GET O/employees/:id/attendance` · `POST O/attendance/record` · `POST O/employees/:id/corrections` · `GET O/corrections` · `POST O/corrections/:id/decide` · `GET O/export/attendance?format=csv\|xlsx` |
| Self | `GET O/self` · `GET O/self/attendance` · `POST/DELETE O/self/consent` · `POST O/self/corrections` |
| Visitors | `GET/POST O/visits` · `POST O/visits/pass` · `POST O/visits/:id/{approve,reject,checkin,checkout,cancel}` · `GET O/hosts` |
| Sightings | `GET O/events?filter=all\|pending\|unidentified` · `POST O/events/:id/review` · `GET O/events/:id/faces/:seq` (JPEG, audited) · `DELETE O/events/:id/faces` |
| Faces | `GET O/faces/groups?branchId&limit&offset` · `GET/DELETE O/faces/groups/:id` · `POST O/faces/groups/:id/{assign,split,merge}` · `POST/DELETE O/faces/groups/:id/label` (`labelled=all|labelled|unlabelled` on the list) · `GET O/faces/samples/:id/image` (JPEG, audited) · `POST O/faces/samples/:id/{confirm,reject}` · `GET O/employees/:id/face-samples` |
| Occupancy | `GET O/occupancy` · `GET O/occupancy/history` · `POST O/occupancy/corrections` · `POST O/occupancy/mark-left` |
| Analytics, reports | `GET O/overview` · `GET O/analytics` · `GET/POST O/reports` · `GET O/reports/:id` · `GET O/reports/:id/download?format=csv\|xlsx\|txt` |
| Operations | `GET O/health` · `GET O/notifications` · `POST O/notifications/read` |

Edge integration uses the existing `/api/edge/connect` WebSocket: RPC `setWorkforceConfig`, `faceExtract`, `faceEmbedCrops`.
messages `workforce` (events), `workforceAck`, `workforceHealth`, `workforceFaces` (opt-in face crops, best effort).
`workforceFaces` carries `images` plus, from agents that learn faces, `vectors` (one fingerprint per image),
`quality`, `identity`, `employeeId`, `score` and `model`; older agents send images only (stored, never grouped).
The config's `capture` is `{maxShots, matchedShots}` and `face.samples` lists confirmed camera samples
(an employee appears many times; the runner-up in matching is always a different employee). Both are
optional, so older agents and servers ignore them.

## 9. Real-world test with the CP Plus NVR and Windows edge laptop

Use a few consenting test people. Write down what actually happens; compare it with what UNOview records.

**Prepare**
1. Mount or choose a doorway camera about 2–2.5 m high facing people as they come in, evenly lit, no strong
   backlight. A face should be at least ~80 px tall at the line, and feet should be visible there.
2. In the NVR, set that channel's **main stream** to 1080p (H.264 if possible) to limit decoding cost.
3. Update server and laptop (section 3). The laptop window should not say face recognition is unavailable.
4. Add the NVR to the edge site if it is not there already (setup.md part 4). Confirm live view works.
5. Configure organisation, branch, shift starting a few minutes from now, 3–5 employees, the camera line.

**Counting first (face recognition off)**

6. *Settings → Edge health*: the camera shows "Arriving" within about a minute.
7. One person walks in, then out, ten times. Check *Attendance → Review sightings → All*: count correct,
   missed, and wrong-direction events. Wrong direction: redraw the line with the other arrow.
8. Two or three people together, ten times. Record misses.
9. Stand in the doorway without crossing: no events.

**Attendance with recognition**

10. Switch recognition on; record consent and enroll two people (not everyone).
11. Each walks in. Expect `matched` for the enrolled, `Unidentified` for others, within a few seconds.
12. Try side-on, with a mask, in dim light. Expect *uncertain* or *unidentified*, never the wrong name. If
    a wrong name appears, raise the accept threshold and re-test before continuing.
13. Hold up a printed photo of an enrolled person. It may well be accepted: there is no liveness check.
    Decide whether the entrance needs supervision.
14. Check late arrival, check-out, premises time and the employee's history.
15. Withdraw one person's consent; walk in again; expect "Unidentified".

**Visitors, occupancy, failures**

16. Register a visitor, print the pass, check in by code, check out. Occupancy changes accordingly.
17. Unplug the laptop's internet for 10 minutes while walking through; reconnect. The events appear once,
    with their original times. (Do not restart the agent while offline: it cannot restart cameras until it
    reconnects.)
18. Unplug the camera: within a few minutes a notification appears and occupancy says it is not live.
19. *Reports → Generate summary*; compare with your notes. Export attendance to Excel.
20. Run a full working day and note CPU use, inference time and any dropped events.

## 10. Known limitations

* **No liveness or anti-spoofing.** A good photo or screen may be accepted.
* **Accuracy is unmeasured on your cameras.** Thresholds are starting points; scores are cosine
  similarities, not probabilities. Occlusion is only caught indirectly by detector confidence.
* **Counting is approximate**: people close together, carried objects, steep top-down views and fast
  walkers cause misses.
* Nothing here has been run on CP Plus hardware or Windows yet.
* After an edge **restart while central is unreachable**, cameras resume only on reconnect (camera
  credentials are never saved on the edge). Queued events survive. Events older than 7 days are refused.
* Restricted-zone alerts fire for **unidentified** people entering through a configured camera; visitors are
  only identified by a person, so there is no automatic visitor-specific restriction alert.
* The "unidentified person" alert (off by default) also fires for employees who are not enrolled.
* Zone occupancy only covers people who crossed a camera line with a location; others show as "Zone not known".
* QR passes are read with a USB scanner or typed; the web app does not scan with a camera.
* Leave is a simple internal list; there is no external HR integration.
* Pre-registered visitors who never arrive stay "Expected" until cancelled or anonymised.
