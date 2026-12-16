# Face grouping and labelling (stage 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Edge boxes send face crops + fingerprints from real crossings; the server groups unknown faces; admins name groups, split wrong pictures, merge and delete; each employee is matched on the edge against many real camera samples.

**Architecture:** The existing `workforceFaces` edge→central message gains fingerprints and identity. A new `FaceLearningService` stores every crop as a `wf_face_samples` row, puts unknown ones into anonymous `wf_face_clusters`, and records "different people" corrections in `wf_face_negatives`. The config service pushes each employee's confirmed samples to the edge as a new `face.samples` list. The edge matcher compares against all of them, taking the runner-up from a *different* employee.

**Tech Stack:** TypeScript, Fastify, Postgres (pg), zod, React, vitest. Existing: device-sdk protocol types, edge `WorkforceManager`/`CameraPipeline`, `CredentialCipher` (biometric key), `audit()`, `guard(ctx, req, perm)`.

**Spec:** `docs/superpowers/specs/2026-12-16-face-grouping-design.md` (stage 1 = "Edge", "Server", "Admin screen" sections; model switch and trainer are later stages).

## Global Constraints

- Do **not** commit or push: the user commits only when they ask. "Checkpoint" steps mean: run the listed tests, nothing else.
- Protocol stays version 2; every new field is optional, so an older edge or server ignores it.
- Face crops and fingerprints are stored only encrypted with the biometric cipher (`deps.cipher`), never logged, and never returned by an API except crops via the audited image route.
- Fingerprints are base64 little-endian Float32, L2-normalised (same as `FaceTemplate.vector`).
- Everything is gated on the existing settings: recognition on (`biometrics.allowed(settings)`) AND `captureUnknownFaces` on. That setting's UI label becomes "Learn faces from cameras".
- Naming a group requires an `active` employee with an active consent (`wf_consents.withdrawn_at IS NULL`). Google-Form consent is recorded with the existing `method = 'recorded'` plus the form reference; no schema change.
- Monitoring-mode cameras never send faces (unchanged rule).
- Constants (server, `face-groups.ts`):
  - `MATCHED_SHOTS = 2`
  - `MAX_SAMPLES_PER_EMPLOYEE = 40`
  - `MAX_SAMPLES_TOTAL = 20000` per site config
  - `DUPLICATE_SIMILARITY = 0.92`
  - cluster join threshold = `settings.acceptThreshold`
  - merge threshold = `settings.acceptThreshold + 0.05`
  - auto-confirm score = `Math.max(settings.acceptThreshold + 0.15, 0.6)`
- Retention: samples with `employee_id IS NULL` or `status = 'rejected'` are deleted after `retention.facesDays`. Confirmed and pending employee samples live while consent is active and the employee is active.

## Review Focus

1. **Several samples of one employee in the index:** the runner-up must come from a different employee, or every match fails the margin check. Covered in Task 1.
2. **A crop arriving before its event, or a duplicate re-send of the same `workforceFaces`:** must not double-insert or crash. `UNIQUE(event_id, seq)` with `ON CONFLICT DO NOTHING`. Covered in Task 3.
3. **Consent withdrawn or employee deactivated after naming:** their samples must disappear from the edge config at the next push and be deleted. Covered in Task 5.
4. **Merging two groups with a "different people" mark between them,** manually or in the nightly pass: refused or skipped. Covered in Tasks 4 and 5.
5. **Capture switched off while crops are in flight:** they are dropped (the existing behaviour must hold). Covered in Task 3.

---

### Task 1: Protocol fields and multi-sample matcher

**Files:**
- Modify: `packages/device-sdk/src/workforce/types.ts`
- Modify: `apps/edge-agent/src/workforce/matcher.ts`
- Modify: `apps/edge-agent/src/workforce/config.ts` (zod schema for the new optional fields)
- Modify: `apps/edge-agent/src/workforce/pipeline.ts:327` (index built from templates + samples)
- Test: `apps/edge-agent/test/workforce.test.ts`

**Interfaces:**
- Produces, in `types.ts`:
  - `WorkforceConfig.face.samples?: FaceTemplate[]`: extra per-employee camera samples; an employee may appear many times.
  - `WorkforceConfig.capture: { maxShots: number; matchedShots?: number } | null`.
  - `WorkforceFaceShots` adds optional fields:
    - `vectors?: string[]`, parallel to `images`
    - `quality?: number[]`
    - `identity?: IdentityStatus`
    - `employeeId?: string`, for matched or uncertain
    - `score?: number`
    - `model?: string`
- Produces, in `matcher.ts`: `TemplateIndex.search(v)` returns the same shape, but `second` is the best score of any employee other than `best.employeeId`.

- [ ] **Step 1: Write the failing tests.**
  - `TemplateIndex: runner-up is a different employee`. Entries: A1 = A2 ≈ v (two samples of A) and B orthogonal. Expect `search(v)` to give `employeeId = 'A'` and `second` ≈ the score of B, not A2's.
  - `IdentityVoter matches with several samples per employee`. Use `minVotes: 2`, `margin: 0.05`, 3 samples of A. Expect `matched`.
  - `setConfig uses face.samples for matching`. A config with `templates: []` and `samples: [A]` gives `status.templates === 1` and a track matches A.
- [ ] **Step 2: Run** `npx vitest run apps/edge-agent/test/workforce.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - `search` keeps the best score per employee in one pass, then picks the top two employees.
  - In `setConfig`, build `new TemplateIndex([...face.templates, ...(face.samples ?? [])])`.
  - Face work runs when `templates.length || samples?.length || config.capture`.
  - `WorkforceStatus.templates` = the index size.
- [ ] **Step 4: Run the same command.** Expected: PASS, along with all existing workforce tests.
- [ ] **Step 5: Checkpoint.**

### Task 2: Edge sends crops + fingerprints for unknown, uncertain and matched people

**Files:**
- Modify: `apps/edge-agent/src/workforce/pipeline.ts`:
  - `TrackState.shots` at 47
  - the `identify` shot block at 200–207
  - `send()` at 265–269
- Test: `apps/edge-agent/test/workforce.test.ts` (existing capture tests are the pattern)

**Interfaces:**
- Consumes: Task 1 types.
- Produces: `emitFaces(shots: WorkforceFaceShots)`. Every set carries `vectors` (same length and order as `images`), `quality` (the existing shot score), `identity`, and `model: EMBEDDING_MODEL`. `employeeId` and `score` are set when the voter has a candidate.

- [ ] **Step 1: Write the failing tests.** Change the existing "never keeps images of identified people" test into these:
  - `matched track sends matchedShots crops with fingerprints and employeeId`. With `capture: { maxShots: 6, matchedShots: 2 }`, a matched crossing emits one set with 2 images, 2 vectors, `identity: 'matched'` and the employeeId.
  - `matchedShots 0 or absent sends nothing for matched people`.
  - `unknown track sends up to maxShots, each with a vector`. Assert that `vectors.length === images.length` and that each vector decodes to a unit-length Float32Array.
  - The existing tests for monitoring cameras and `no_face` still send nothing.
- [ ] **Step 2: Run** `npx vitest run apps/edge-agent/test/workforce.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - Shots become `{ jpeg, vector: Float32Array, score }`. Keep the vector from the same `embed` call.
  - Remove "clear on match". Keep collecting until the track stops being processed, sorted by score and capped at `maxShots`.
  - In `send()`, the cap is `who.identity === 'matched' ? capture.matchedShots ?? 0 : capture.maxShots` for matched, unknown and uncertain, and 0 otherwise.
  - Encode vectors with the same base64 float32 encoding the matcher decodes.
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Checkpoint.**

### Task 3: Server storage, ingest and grouping

**Files:**
- Create: `apps/server/src/db/migrations/010_wf_face_samples.sql`
- Create: `apps/server/src/modules/workforce/face-groups.ts` (pure maths)
- Create: `apps/server/src/modules/workforce/face-learning-service.ts`
- Modify: `apps/server/src/modules/workforce/ingest-service.ts`. `faces()`, `faceImage()` and `deleteFaces()` move to the new service; IngestService delegates or is removed from the path.
- Modify: `apps/server/src/modules/workforce/module.ts` (construct `faceLearning`, export it)
- Modify: `apps/server/src/app.ts`. The `onWorkforceFaces` sink calls `workforce.faceLearning.ingest`.
- Modify: `apps/server/src/modules/workforce/routes/premises.ts:101,118,127`. These are the face count, the image and the delete routes; they now read `wf_face_samples` by `(event_id, seq)`.
- Modify: `apps/server/src/modules/workforce/config-service.ts`. `capture` gains `matchedShots: MATCHED_SHOTS`.
- Test: `apps/server/test/face-groups.test.ts` (new, pure), `apps/server/test/workforce-faces.test.ts` (update the table name and add cases)

**Migration 010:**
- `wf_face_clusters`:
  - `id uuid pk`
  - `org_id` → wf_organisations, cascade
  - `branch_id uuid`
  - `model text`
  - `centroid_enc text` (encrypted base64 float32)
  - `size int`
  - `first_seen timestamptz`, `last_seen timestamptz`
  - `suggested_employee_id uuid null` → wf_employees, set null
  - `suggested_score real null`
- `wf_face_samples`:
  - `id uuid pk default gen_random_uuid()`
  - `org_id`, `branch_id`, `site_id` → sites, cascade
  - `camera_id uuid`
  - `event_id uuid`, `seq smallint`, `UNIQUE (event_id, seq)`
  - `captured_at timestamptz`
  - `image_enc text NOT NULL`
  - `vector_enc text NULL` (null only for migrated snapshots)
  - `model text NULL`
  - `quality real`
  - `match_score real NULL`
  - `cluster_id uuid NULL` → wf_face_clusters, `ON DELETE SET NULL`
  - `employee_id uuid NULL` → wf_employees, cascade
  - `status text NOT NULL CHECK (status IN ('pending','confirmed','rejected'))`
  - `source text NOT NULL DEFAULT 'camera'`
  - `created_at`
  - Indexes on `(org_id, captured_at)`, `(cluster_id)`, `(employee_id, status)`.
- `wf_face_negatives`:
  - `a uuid`, `b uuid`, both → wf_face_samples, cascade
  - `CHECK (a < b)`, `PRIMARY KEY (a, b)`
  - `created_by uuid`, `created_at`
- `INSERT INTO wf_face_samples (…) SELECT … FROM wf_face_snapshots` with `status 'pending'` and a null vector, then `DROP TABLE wf_face_snapshots`.

**Interfaces:**
- Produces, in `face-groups.ts`:
  - `decode(b64: string): Float32Array`
  - `encode(v: Float32Array): string`
  - `cosine(a, b): number`
  - `mean(vs: Float32Array[]): Float32Array` (normalised)
  - `nearest(v, clusters: {id: string; centroid: Float32Array}[]): {id: string; score: number} | null`
  - `pickDiverse(items: {id: string; vector: Float32Array; quality: number}[], cap: number, dup = DUPLICATE_SIMILARITY): string[]`. Highest quality first; skip an item with cosine ≥ dup to an already-picked one.
  - `mergePairs(clusters, threshold, forbidden: Set<string>): [string, string][]`. Greedy, best first; never pairs `forbidden` keys (`${min}|${max}` of the cluster ids); each cluster at most once per pass.
  - The constants listed in Global Constraints.
- Produces, in `face-learning-service.ts`, `class FaceLearningService` with `{ db, cipher, biometrics, config: WorkforceConfigService, log, now }` and:
  - `ingest(siteId: string, raw: unknown): Promise<number>`. It keeps today's checks: camera in this site's org, age and skew, and recognition + `captureUnknownFaces`. Then:
    - `matched`: rows get `employee_id` and `match_score`. `status` is `'confirmed'` if score ≥ auto-confirm, else `'pending'`. Trim to `MATCHED_SHOTS`. Schedule a config push only when something got confirmed.
    - `unknown` / `uncertain`: trim to `unknownFaceShots`. The set's mean vector goes to the nearest cluster of the same org, branch and model if `score ≥ acceptThreshold`. The centroid becomes `normalise(centroid*size + mean*n)`, and `size += n`. Otherwise a new cluster is created. For `uncertain`, set `suggested_employee_id` and `suggested_score` if absent or lower.
    - A set without `vectors` (old edge) is stored with a null vector and no cluster.
  - `faceImage(access, eventId, seq): Promise<Buffer>` and `deleteFaces(access, eventId): Promise<number>`: same behaviour as today, on the new table.

- [ ] **Step 1: Write the failing pure tests** in `face-groups.test.ts`:
  - `nearest` picks the highest cosine.
  - `pickDiverse` drops a near-duplicate and respects the cap and the quality order.
  - `mergePairs` merges the close pair, skips a forbidden pair, and uses each cluster once.
- [ ] **Step 2: Write the failing integration tests** in `workforce-faces.test.ts`. Rename table references to `wf_face_samples`, keep the existing cases, and add:
  - `two unknown sightings of the same face join one group; a different face starts another`. Send vectors v, v+noise and w. Expect 2 clusters with sizes 2·n and n.
  - `a matched set above the auto-confirm score is stored confirmed for that employee; below it, pending`.
  - `a re-sent set is not duplicated`.
  - `an old-edge set without vectors is stored, ungrouped`.
- [ ] **Step 3: Run** `npx vitest run apps/server/test/face-groups.test.ts apps/server/test/workforce-faces.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement** the migration, `face-groups.ts` and the service; rewire the module, app and premises routes. Clustering runs inside one transaction per set, with `SELECT … FOR UPDATE` on the chosen cluster.
- [ ] **Step 5: Run the same command, then** `npx vitest run apps/server/test/workforce-edge.test.ts`. Expected: PASS. The real-agent stranger test still stores pictures.
- [ ] **Step 6: Checkpoint.**

### Task 4: Admin API for groups and samples

**Files:**
- Modify: `apps/server/src/modules/workforce/face-learning-service.ts`
- Create: `apps/server/src/modules/workforce/routes/faces.ts`, registered in `app.ts` next to `workforcePremisesRoutes`
- Test: `apps/server/test/workforce-face-groups.test.ts` (new; uses `createWorld`, `w.edge.raw` like workforce-faces.test.ts)

**Interfaces.** These are service methods. Every one takes `access: Access`, enforces `inBranch`, and writes an `audit` with the named action.
- `groups(access, { branchId?, limit=50, offset=0 })` returns `{ groups: { id, size, coverSampleId, cameras: string[], firstSeen, lastSeen, suggestion: { employeeId, name, score } | null }[], total }`. Ordered by `size DESC, last_seen DESC`. The cover is the highest-quality sample.
- `group(access, id)` returns `{ id, size, suggestion, samples: { id, capturedAt, cameraName, quality }[] }`.
- `sampleImage(access, sampleId)` returns `Buffer`. Audit `wf.face_sample_view`.
- `assign(access, groupId, employeeId, userId)`. It refuses with 400 `'this employee has no active consent'` or `'only an active employee can be named'`. Otherwise, in one transaction, the group's samples get `employee_id`, `status 'confirmed'` and `cluster_id NULL`; the cluster is deleted; and the employee gets `attendance_method = 'face'`. Then `config.scheduleOrg`. Audit `wf.face_group_named`.
- `split(access, groupId, sampleIds, userId)` returns `{ groupId: string }`. The given samples move to a new cluster, and both centroids and sizes are recomputed from their samples. Negatives are inserted for moved×remaining pairs, capped at 2000 rows. It refuses if `sampleIds` is empty or is every sample. Audit `wf.face_group_split`.
- `merge(access, targetId, sourceIds, userId)`. It refuses with 409 `'these groups were marked as different people'` if any negative links their samples. Audit `wf.face_group_merged`.
- `deleteGroup(access, id, userId)` deletes the cluster and its samples. Audit `wf.face_group_deleted`.
- `employeeSamples(access, employeeId)` returns `{ samples: { id, capturedAt, cameraName, status, matchScore }[] }`.
- `confirmSample(access, id, userId)` / `rejectSample(access, id, userId)`. Status becomes `confirmed` / `rejected`, then `config.scheduleOrg`. Audit `wf.face_sample_confirmed` / `wf.face_sample_rejected`.

**Routes** (all `guard(ctx, req, 'events.review')`, under `base` = the workforce org prefix):
- `GET faces/groups`, `GET faces/groups/:id`
- `POST faces/groups/:id/assign {employeeId}`
- `POST faces/groups/:id/split {sampleIds: uuid[] (1..500)}`
- `POST faces/groups/:id/merge {groupIds: uuid[] (1..50)}`
- `DELETE faces/groups/:id`
- `GET faces/samples/:id/image`: `image/jpeg`, `Cache-Control: no-store`
- `POST faces/samples/:id/confirm`, `POST faces/samples/:id/reject`
- `GET employees/:id/face-samples`

- [ ] **Step 1: Write the failing tests:**
  - `lists groups biggest first with a cover and cameras`.
  - `naming a group needs consent; with consent the samples move to the employee and the edge receives them`. Assert that the last `w.edge.configs` `face.samples` contains that employee.
  - `split records different-people marks and a later merge of the two is refused`.
  - `reject removes a sample from the edge config`.
  - `a user without events.review gets 403; another org's group gives 404`.
  - `image view is audited`.
- [ ] **Step 2: Run** `npx vitest run apps/server/test/workforce-face-groups.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the service methods and routes.
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Checkpoint.**

### Task 5: Samples in the edge config, withdrawal, retention and the nightly merge

**Files:**
- Modify: `apps/server/src/modules/workforce/config-service.ts` (new `samples()` next to `templates()`)
- Modify: `apps/server/src/modules/workforce/biometric-service.ts`. `withdraw` and `deleteTemplate` also `DELETE FROM wf_face_samples WHERE employee_id = $1`.
- Modify: `apps/server/src/modules/workforce/employee-service.ts:238`. The same delete runs where templates are deleted.
- Modify: `apps/server/src/modules/workforce/jobs.ts`, `purge()`:
  - Delete samples with `employee_id IS NULL OR status = 'rejected'` older than `facesDays`.
  - Delete samples of employees who are not active or have no active consent.
  - Delete clusters with no samples.
  - Then call `faceLearning.mergeGroups(orgId)`.
- Modify: `face-learning-service.ts`. Add `mergeGroups(orgId): Promise<number>`, using `mergePairs` with `acceptThreshold + 0.05` and forbidden pairs from negatives, per branch and model.
- Test: `apps/server/test/workforce-face-groups.test.ts`

**Interfaces:**
- Consumes: `pickDiverse` and the constants (Task 3), and the `assign`/`reject` flows (Task 4).
- Produces: `WorkforceConfig.face.samples`. Per eligible employee, these are the confirmed, current-model, non-null-vector samples, picked by `pickDiverse` up to `MAX_SAMPLES_PER_EMPLOYEE`, with a site total of `MAX_SAMPLES_TOTAL`. An employee is eligible under the same rules as `templates()`, minus the template requirement. Audit `wf.templates_sent` counts templates + samples.

- [ ] **Step 1: Write the failing tests:**
  - `edge receives at most 40 diverse samples per employee`. Use 60 confirmed samples: 30 duplicates of one vector and 30 distinct.
  - `withdrawing consent deletes the samples and the next config has none`.
  - `retention deletes unnamed groups after facesDays but keeps named samples`. Advance `w.clock` and call `jobs.purge`.
  - `the nightly merge joins two close groups unless marked different`.
- [ ] **Step 2: Run** `npx vitest run apps/server/test/workforce-face-groups.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run apps/server/test/workforce-face-groups.test.ts apps/server/test/workforce-faces.test.ts apps/server/test/workforce-edge.test.ts`. Expected: PASS.
- [ ] **Step 5: Checkpoint.**

### Task 6: Web — Faces tab, employee samples, settings copy

**Files:**
- Modify: `apps/web/src/lib/wf.ts`:
  - Add types `WfFaceGroup`, `WfFaceGroupDetail`, `WfFaceSample`, and client calls for every Task 4 route.
  - Add a tab `{ path: 'faces', label: 'Faces', show: can('events.review') }` after Attendance.
- Create: `apps/web/src/pages/workforce/Faces.tsx`
- Modify: `apps/web/src/pages/workforce/Layout.tsx` (route `faces`)
- Modify: `apps/web/src/pages/workforce/Employees.tsx`, `EmployeeDetailPage`. Add a "Camera face samples" card: a thumbnail grid, a status badge, and Confirm (for pending) / Remove.
- Modify: `apps/web/src/pages/workforce/Settings.tsx`. Rename the privacy panel to "Learn faces from cameras", with copy saying that pictures and fingerprints of everyone who crosses (2 per crossing for known people) are kept for grouping, and that unnamed groups are deleted after N days.

**Faces page behaviour:**
- A grid of group cards: cover image, "N pictures", camera names, "last seen", and "Looks like {name}" when there's a suggestion. Paged by 50.
- Opening a group shows a dialog with all pictures, each selectable. Actions:
  - **This is…** (employee picker; employees without consent are disabled, with the reason)
  - **Not the same person** (split the selected pictures)
  - **Merge with…** (group picker)
  - **Delete** (confirm first)
- Show errors from the API (consent, merge refused) inline.
- When there are no groups, the empty state says: "No faces yet. Faces appear here after people walk past an entry/exit camera with 'Learn faces from cameras' on."
- Images use `<img src>` on the image route, as Attendance review does today.

- [ ] **Step 1: Implement.**
- [ ] **Step 2: Run** `npx tsc -p apps/web --noEmit` and `npm run build`. Expected: exit 0.
- [ ] **Step 3: Check in the running app** (the `run` skill): seed groups through the edge test path or the dev stack, open Workforce → Faces, then name, split, merge and delete a group, and confirm the employee page shows the samples.
- [ ] **Step 4: Checkpoint.**

### Task 7: Docs and full verification

**Files:**
- Modify: `docs/WORKFORCE.md`:
  - §7 becomes "Learning faces from cameras" (the flow, the settings, retention and the consent rule).
  - The API table gets the Task 4 routes.
  - The protocol section gets the new `workforceFaces` and `face.samples` fields.

- [ ] **Step 1: Update the docs.**
- [ ] **Step 2: Run** `npm run typecheck && npm test && npm run build`. Expected: typecheck clean, all test files pass, build ok. Report the counts.
- [ ] **Step 3: Checkpoint.** Report to the user and ask whether to commit.
