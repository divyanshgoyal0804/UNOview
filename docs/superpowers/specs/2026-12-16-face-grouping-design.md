# Face grouping, admin labelling and a stronger face model — design

Date: 2026-12-16. Status: draft for approval.

## Why

Enrolment today is a few phone photos averaged into one fingerprint per employee. Phone selfies look
nothing like a ceiling camera (angle, light, resolution, compression), so matches are weak. Instead the
system should learn people from the cameras themselves: collect faces from real crossings, group the
ones that look like the same person, and let an admin put a name on each group. When a group mixes two
people, the admin marks the wrong pictures. Every confirmation and correction makes recognition better,
"day by day".

## Goals

- Faces from real camera crossings are grouped automatically into "probably the same person".
- An admin reviews a group, names it as an employee, and removes pictures that don't belong.
- Each employee is recognised against many real camera samples, not one photo average.
- Admin feedback also trains a small correction layer every night on the server, which ships to the
  edge boxes only when it measurably beats the current one.
- A stronger, commercially usable face model (AuraFace) replaces SFace, after the app shows on your own
  labelled faces that it is better.

## Non-goals

- Retraining the whole face network. With tens of people it would overfit (good on your staff, worse at
  telling strangers apart) and every update would mean re-sending a 260 MB model and recomputing everything.
- Identifying visitors. Unnamed groups stay anonymous and expire.
- Using the edge box's built-in Intel GPU (needs a separate OpenVINO program; not worth it yet).

## Anti-goals (would be failures even if it works)

- Accuracy getting worse after a nightly update. A new layer is published only if it scores better on
  held-out labelled faces; otherwise the old one stays.
- A wrong label silently spreading: one bad confirmation must not let a stranger be marked present as
  an employee. Removals take effect at the next config push, and auto-added samples need a high score.
- Unbounded storage of faces of people nobody named.

## Constraints

- Matching stays on the edge (real time, works offline). The edge box is an i5 6th gen, CPU only.
- Consent: the client collects it via Google Form. The app keeps its rule that a person can only be
  recognised while they have an active consent record; naming a group requires one, and the consent
  form gets a "Google Form" method with the response reference.
- Face pictures and fingerprints are personal data: encrypted with the biometric key, access-checked,
  audited, deleted on consent withdrawal and by retention.
- Must keep working with photo enrolment (kept as an optional extra, not the main path).

## Face model research (Dec 2026)

| Model | Licence (weights) | Notes |
|---|---|---|
| SFace (current, OpenCV Zoo) | Apache-2.0 | small MobileFaceNet, 128-d, fast |
| **AuraFace v1 (fal.ai)** | **Apache-2.0, trained for commercial use** | ResNet100 ArcFace-style, 512-d, ONNX (~261 MB), same 112×112 alignment. CFP-FP 95.2, AgeDB 96.1, CPLFW 90.9 (ArcFace: 98.9 / 98.4 / 93.4) |
| InsightFace ArcFace / buffalo_l | non-commercial only | best accuracy, needs a paid licence |
| LVFace (ByteDance 2025) | code MIT, weights non-commercial | |
| Detector: YuNet (current) | MIT | keep; SCRFD weights are non-commercial |

Pick: **AuraFace** recogniser + **YuNet** detector. It's the strongest model found that may be used
commercially. Its training data is described only as "commercial", so the licence risk is lower than the
alternatives, not zero. Speed on the i5: roughly 150–250 ms per face. Fine for people walking in,
because only a few frames per person are embedded.

## Approaches considered

1. **Better sample sets only:** many camera fingerprints per person, no training. Most of the gain, no GPU.
2. **(Chosen) 1 + nightly correction layer:** a tiny learned layer (512×512, ~1 MB) trained on the
   server GPU from confirmed groups ("same person") and corrections ("different people"). Gated by a
   held-out test; versioned; shipped in the edge config.
3. **Full model retraining:** rejected for now (see non-goals). Revisit at thousands of labelled people.

## Design

### Edge

- Model choice comes in the workforce config (`face.model`: `sface-2021dec` | `auraface-v1`). The setup
  scripts and updater download AuraFace pinned by SHA-256; the agent refuses mismatched files.
- For **every** usable track (not only unknown ones), keep the best few aligned 112×112 face crops and
  their fingerprints. Send them after the crossing (extends today's `workforceFaces` message with
  `vectors` and `identity`). Unknown tracks: up to `unknownFaceShots`. Matched tracks: up to 2, so known
  people keep collecting real camera samples.
- Matching: against **all** samples of each employee (nearest sample, then the existing accept/review
  thresholds, margin and votes), instead of one average.
- If a correction layer is in the config, apply it to each fingerprint before matching
  (`v' = normalise(W·v + b)`). Stored and transmitted fingerprints are always the raw ones.

### Server

- `wf_face_samples`: one row per face crop: org, site, camera, event, time, encrypted crop, encrypted
  raw fingerprint, model, quality, `cluster_id`, `employee_id` (null until named), `source`
  (`camera` / `photo`), `status` (`pending` / `confirmed` / `rejected`).
  Replaces `wf_face_snapshots` (migrated).
- `wf_face_clusters`: anonymous groups. A new sample joins the nearest group if it's close enough,
  otherwise starts one. A nightly pass merges groups that are clearly the same person, and never merges
  across a "different people" mark.
- `wf_face_negatives`: "these two samples are different people" pairs from admin corrections.
- Employee recognition set = their confirmed samples (cap ~50, chosen for diversity across cameras and
  time), pushed to the edge in place of the single template. Matched camera samples with a very high
  score are auto-confirmed. Lower scores wait for review.
- Retention: unnamed groups and their samples are deleted after `retention.facesDays`. Named samples are
  kept while consent is active, and deleted on withdrawal along with everything else.

### Admin screen ("Faces" tab in Workforce)

- A grid of unnamed groups, biggest and most recent first. Each card shows the best picture, a count,
  the cameras and the last seen time.
- Open a group to see all pictures. Actions:
  - **This is…**: pick an employee (only employees with active consent).
  - **Not this person**: select pictures to split them off. This records "different people" marks.
  - **Merge with…**: another group or an employee.
  - **Delete**.
- On an employee's page: their samples, with "remove" (which records a correction).
- Every view and action is audited, as with face snapshots today.

### Nightly trainer (server GPU)

- A new `trainer` container (Python + PyTorch; uses CUDA if present, CPU otherwise, since the layer is
  tiny).
- Input: confirmed samples' raw fingerprints by employee, plus the negative pairs.
- Training: a residual linear layer initialised to "no change", with a contrastive/ArcFace-style loss,
  a few minutes per night.
- Test: 20% of labelled samples held out per person. Success means fewer wrong matches at the same
  acceptance rate.
- Publish only if better than the current layer, and better than no layer at all. Each layer is
  versioned and stored. The config service ships the latest published one, and an admin can roll back.

### Switching models (SFace → AuraFace)

- The server re-embeds all stored crops with the candidate model (onnxruntime on the server; GPU if
  available) and reports "current: X% correct, candidate: Y% correct" on your own labelled faces.
- An admin presses **Switch**: fingerprints are recomputed, configs are pushed, and edges load the new
  model. Nobody has to re-label anything. The correction layer is retrained per model.

## Left to the builder

- Exact grouping thresholds and the auto-confirm score (start conservative; make them settings).
- The sample diversity rule and the cap.
- AuraFace pre-processing details (channel order and normalisation), to be verified against the
  reference pipeline.
- Trainer hyper-parameters.

## Calls I made (check these)

- AuraFace + YuNet as the model pair; SFace stays the default until the comparison says switch.
- Known people's camera samples are collected too (2 per crossing), not only strangers'.
- Photo enrolment is kept as an optional extra.
- The server stores aligned face crops of named employees for as long as their consent is active, so
  models can be switched without re-labelling.
- Matching moves from one average fingerprint to nearest-of-many samples.
