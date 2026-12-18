/**
 * Learning faces from the cameras. The edge sends face crops with fingerprints after each crossing; samples of
 * people it identified go to that employee, everyone else's go into anonymous groups that an admin names.
 * Crops and fingerprints are encrypted with the biometric key and never logged.
 */
import type { FastifyBaseLogger } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { Db } from '../../db/db.js';
import type { CredentialCipher } from '../../lib/crypto.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { inBranch, type Access } from './access.js';
import type { BiometricService } from './biometric-service.js';
import type { WorkforceConfigService } from './config-service.js';
import { fingerprint, autoConfirmScore, cosine, decode, DUPLICATE_SIMILARITY, MAX_LABELLED_SAMPLES, MAX_SAMPLES_PER_EMPLOYEE, pickDiverse, validFingerprint, encode, MATCHED_SHOTS, mean, MERGE_EXTRA, mergePairs, nearest, pairKey } from './face-groups.js';
import { MAX_AGE_MS, MAX_SKEW_MS, type IngestService } from './ingest-service.js';
import { loadOrg } from './org.js';

/** Five [x, y] points within reach of the 160 px crop, or null. */
function usableLandmarks(v: unknown): [number, number][] | null {
  if (!Array.isArray(v) || v.length !== 5) return null;
  const ok = v.every((p) => Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= -320 && n <= 480));
  return ok ? (v as [number, number][]) : null;
}

const vectorB64 = z.string().min(16).max(8192).regex(/^[A-Za-z0-9+/]+=*$/);

const faceShotsSchema = z
  .object({
    eventId: z.guid(),
    cameraId: z.guid(),
    at: z.iso.datetime(),
    // JPEG only (base64 of FF D8 starts with "/9j/"), small: the edge sends 160x160 crops.
    images: z.array(z.string().max(100_000).regex(/^\/9j\/[A-Za-z0-9+/]+=*$/)).min(1).max(10),
    vectors: z.array(vectorB64).max(10).optional(),
    quality: z.array(z.number().min(0).max(1e9)).max(10).optional(),
    // Checked per picture (see usableLandmarks): a bad entry loses only that picture's landmarks, never the set.
    landmarks: z.array(z.unknown()).max(10).optional(),
    identity: z.enum(['matched', 'uncertain', 'unknown', 'no_face', 'not_evaluated']).optional(),
    employeeId: z.guid().optional(),
    score: z.number().min(-1).max(1).optional(),
    model: z.string().max(100).optional(),
  })
  .refine((s) => !s.vectors || s.vectors.length === s.images.length, 'one fingerprint per image');

export class FaceLearningService {
  /** Grouping is serialised per organisation so two sets of one person cannot start two groups at once. */
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(
    private readonly deps: {
      db: Db;
      cipher: CredentialCipher;
      biometrics: BiometricService;
      config: WorkforceConfigService;
      ingest: IngestService;
      log: FastifyBaseLogger;
      now: () => Date;
    },
  ) {}

  private serial<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(orgId) ?? Promise.resolve()).catch(() => undefined).then(fn);
    this.chains.set(orgId, next);
    return next;
  }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.deps.db.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  private vec(enc: string): Float32Array {
    return decode(this.deps.cipher.decrypt(enc));
  }

  /**
   * Store the crops of one crossing, only if the camera belongs to this site's organisation and that branch has
   * learning switched on right now (a setting turned off while pictures were in flight drops them).
   */
  async ingest(siteId: string, raw: unknown): Promise<number> {
    const parsed = faceShotsSchema.safeParse(raw);
    if (!parsed.success) return 0;
    const shot = parsed.data;
    const camera = (await this.deps.ingest.cameras(siteId)).get(shot.cameraId);
    if (!camera) return 0;
    const at = new Date(shot.at);
    const age = this.deps.now().getTime() - at.getTime();
    if (age > MAX_AGE_MS || age < -MAX_SKEW_MS) return 0;
    const org = await loadOrg(this.deps.db, camera.org_id);
    const settings = org.branches.get(camera.branch_id)?.settings;
    if (!settings || !settings.captureUnknownFaces || !this.deps.biometrics.allowed(settings)) return 0;
    // Fingerprints of another model than the organisation's (a set in flight while the model was switched) are not comparable.
    if ((shot.model ?? 'sface-2021dec') !== org.settings.faceModel || (shot.vectors && !shot.model)) return 0;

    const aura = org.settings.faceModel === 'auraface-v1';
    const matched = !aura && shot.identity === 'matched' && shot.employeeId;
    if (matched && !shot.vectors) return 0;
    const n = Math.min(shot.images.length, matched ? MATCHED_SHOTS : settings.unknownFaceShots);
    let vectors: Float32Array[] | null = null;
    if (shot.vectors && shot.model) {
      // A bad fingerprint would be sent to every edge of the branch: refuse the whole set.
      try {
        vectors = shot.vectors.slice(0, n).map(decode);
      } catch {
        return 0;
      }
      if (!vectors.every((v) => validFingerprint(v, shot.model!))) return 0;
    }
    const model = vectors ? shot.model! : null;
    const confirmed = !aura && Boolean(matched) && shot.score !== undefined && shot.score >= autoConfirmScore(settings.acceptThreshold);

    let novel = false;
    return this.serial(camera.org_id, () =>
      this.tx(async (c) => {
        const current = await c.query(`SELECT 1 FROM wf_organisations o JOIN wf_branches b ON b.org_id = o.id
          JOIN sites t ON t.wf_branch_id = b.id WHERE o.id = $1 AND t.id = $2 AND b.id = $3
          AND COALESCE(o.settings->>'faceModel','sface-2021dec') = $4
          AND COALESCE(b.settings->>'captureUnknownFaces', o.settings->>'captureUnknownFaces','false') = 'true'
          AND COALESCE(b.settings->>'faceRecognition', o.settings->>'faceRecognition','false') = 'true' FOR SHARE`,
          [camera.org_id, siteId, camera.branch_id, org.settings.faceModel]);
        if (!current.rowCount) return 0;
        if (matched) {
          // Same rules as recognising them at all: active, on face attendance, with consent right now.
          const emp = (
            await c.query(
              `SELECT 1 FROM wf_employees e WHERE e.id = $1 AND e.org_id = $2 AND e.status = 'active' AND e.attendance_method = 'face'
                 AND e.branch_id = $3 AND (e.site_id IS NULL OR e.site_id = $4)
                 AND EXISTS (SELECT 1 FROM wf_consents k WHERE k.employee_id = e.id AND k.withdrawn_at IS NULL FOR SHARE) FOR SHARE`,
              [shot.employeeId, camera.org_id, camera.branch_id, siteId],
            )
          ).rows[0];
          if (!emp) return 0;
        }
        let stored = 0;
        const ids: string[] = [];
        const inserted: Float32Array[] = [];
        for (let seq = 0; seq < n; seq++) {
          const r = await c.query(
            `INSERT INTO wf_face_samples (org_id, branch_id, site_id, camera_id, event_id, seq, captured_at, image_enc, vector_enc, model, quality, match_score, employee_id, status, landmarks)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT (event_id, seq) DO NOTHING RETURNING id`,
            [
              camera.org_id,
              camera.branch_id,
              siteId,
              shot.cameraId,
              shot.eventId,
              seq,
              at,
              this.deps.cipher.encrypt(shot.images[seq]!),
              vectors ? this.deps.cipher.encrypt(encode(vectors[seq]!)) : null,
              model,
              shot.quality?.[seq] ?? 0,
              shot.score ?? null,
              matched ? shot.employeeId : null,
              confirmed ? 'confirmed' : 'pending',
              usableLandmarks(shot.landmarks?.[seq]) ? JSON.stringify(shot.landmarks![seq]) : null,
            ],
          );
          if (r.rows[0]) {
            stored++;
            ids.push(r.rows[0].id);
            if (vectors) inserted.push(vectors[seq]!);
          }
        }
        if (matched) {
          // Only a picture that adds something new is worth rebuilding the edge config for.
          if (stored && confirmed && inserted.length) {
            const known = (
              await c.query(
                "SELECT vector_enc FROM wf_face_samples WHERE employee_id = $1 AND status = 'confirmed' AND model = $2 AND vector_enc IS NOT NULL AND NOT (id = ANY($3::uuid[])) ORDER BY captured_at DESC LIMIT 500",
                [shot.employeeId, model, ids],
              )
            ).rows.map((r) => this.vec(r.vector_enc));
            novel = inserted.some((v) => !known.some((k) => cosine(k, v) >= DUPLICATE_SIMILARITY));
          } else novel = stored > 0 && confirmed;
          return stored;
        }
        if (!stored || !vectors) return stored;

        // Unknown or uncertain: the set is one person, so it joins (or starts) one group as a whole.
        const setMean = mean(inserted);
        if (!validFingerprint(setMean, model!)) return stored;
        const { rows } = aura ? { rows: [] } : await c.query(
          'SELECT id, centroid_enc, size, suggested_score FROM wf_face_clusters WHERE org_id = $1 AND branch_id = $2 AND model = $3 AND centroid_enc IS NOT NULL FOR UPDATE',
          [camera.org_id, camera.branch_id, model],
        );
        const clusters = rows.map((r) => ({ id: r.id as string, centroid: this.vec(r.centroid_enc), size: r.size as number, suggested: r.suggested_score as number | null }));
        const hit = aura ? null : nearest(setMean, clusters.filter((k) => validFingerprint(k.centroid, model!)));
        // The edge's guess counts only if it names an employee of this organisation.
        const guess = (shot.identity === 'uncertain' || (aura && shot.identity === 'matched')) && shot.employeeId && shot.score !== undefined
          ? (await c.query('SELECT 1 FROM wf_employees WHERE id = $1 AND org_id = $2 AND branch_id = $3 AND (site_id IS NULL OR site_id = $4)', [shot.employeeId, camera.org_id, camera.branch_id, siteId])).rows[0]
          : undefined;
        const suggestion = guess ? { id: shot.employeeId!, score: shot.score! } : null;
        let clusterId: string;
        if (hit && hit.score >= settings.acceptThreshold) {
          const cl = clusters.find((x) => x.id === hit.id)!;
          const centroid = mean([cl.centroid, setMean], [cl.size, ids.length]);
          clusterId = cl.id;
          await c.query(
            `UPDATE wf_face_clusters SET centroid_enc = $2, size = size + $3, last_seen = GREATEST(last_seen, $4), first_seen = LEAST(first_seen, $4),
               suggested_employee_id = CASE WHEN $5::uuid IS NOT NULL AND (suggested_score IS NULL OR $6 > suggested_score) THEN $5::uuid ELSE suggested_employee_id END,
               suggested_score = CASE WHEN $5::uuid IS NOT NULL AND (suggested_score IS NULL OR $6 > suggested_score) THEN $6 ELSE suggested_score END
             WHERE id = $1`,
            [clusterId, this.deps.cipher.encrypt(encode(centroid)), ids.length, at, suggestion?.id ?? null, suggestion?.score ?? null],
          );
        } else {
          clusterId = (
            await c.query(
              `INSERT INTO wf_face_clusters (org_id, branch_id, model, centroid_enc, size, first_seen, last_seen, suggested_employee_id, suggested_score)
               VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8) RETURNING id`,
              [camera.org_id, camera.branch_id, model, this.deps.cipher.encrypt(encode(setMean)), ids.length, at, suggestion?.id ?? null, suggestion?.score ?? null],
            )
          ).rows[0].id;
        }
        await c.query('UPDATE wf_face_samples SET cluster_id = $1 WHERE id = ANY($2::uuid[])', [clusterId, ids]);
        return stored;
      }),
    ).then(async (stored) => {
      if (novel) await this.deps.config.scheduleOrg(camera.org_id);
      return stored;
    });
  }

  /** One stored face crop of a crossing, for someone allowed to review this organisation's sightings in that branch. */
  async faceImage(access: Access, eventId: string, seq: number): Promise<Buffer> {
    const r = (await this.deps.db.query('SELECT branch_id, image_enc FROM wf_face_samples WHERE event_id = $1 AND seq = $2 AND org_id = $3', [eventId, seq, access.orgId])).rows[0];
    if (!r || !inBranch(access, r.branch_id)) throw notFound('picture');
    return Buffer.from(this.deps.cipher.decrypt(r.image_enc), 'base64');
  }

  /** Delete a crossing's crops; groups they belonged to shrink, and empty groups go. */
  async deleteFaces(access: Access, eventId: string): Promise<number> {
    return this.tx(async (c) => {
      const r = await c.query(
        'DELETE FROM wf_face_samples WHERE event_id = $1 AND org_id = $2 AND ($3::uuid[] IS NULL OR branch_id = ANY($3::uuid[])) RETURNING cluster_id',
        [eventId, access.orgId, access.branchIds],
      );
      const clusters = [...new Set(r.rows.map((x) => x.cluster_id).filter(Boolean))];
      if (clusters.length) await this.refreshClusters(c, clusters);
      return r.rowCount ?? 0;
    });
  }

  /** Recompute size and centroid of groups from their samples; delete groups left empty. */
  async refreshClusters(c: PoolClient, ids: string[]): Promise<void> {
    for (const id of ids) {
      const k = (await c.query('SELECT model, org_id FROM wf_face_clusters WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!k) continue;
      const { rows } = await c.query('SELECT model, vector_enc, status FROM wf_face_samples WHERE cluster_id = $1 AND org_id = $2', [id, k.org_id]);
      if (!rows.length) {
        await c.query('DELETE FROM wf_face_clusters WHERE id = $1', [id]);
        continue;
      }
      const valid: Float32Array[] = [];
      for (const row of rows) {
        if (row.model !== k.model || !row.vector_enc || row.status === 'rejected') continue;
        try {
          const v = fingerprint(this.deps.cipher.decrypt(row.vector_enc), k.model);
          if (v) valid.push(v);
        } catch { /* A damaged vector must not erase group membership. */ }
      }
      const centroid = mean(valid);
      const encrypted = validFingerprint(centroid, k.model) ? this.deps.cipher.encrypt(encode(centroid)) : null;
      await c.query('UPDATE wf_face_clusters SET size = $2, centroid_enc = $3 WHERE id = $1', [id, valid.length, encrypted]);
    }
  }

  // ---------------- admin review ----------------

  private async cluster(access: Access, id: string, c: { query: Db['query'] } = this.deps.db): Promise<{ id: string; branch_id: string; model: string }> {
    const r = (await c.query('SELECT id, branch_id, model FROM wf_face_clusters WHERE id = $1 AND org_id = $2', [id, access.orgId])).rows[0];
    if (!r || !inBranch(access, r.branch_id)) throw notFound('group');
    return r;
  }

  private async suggestion(orgId: string, employeeId: string | null, score: number | null) {
    if (!employeeId) return null;
    const e = (await this.deps.db.query('SELECT full_name FROM wf_employees WHERE id = $1 AND org_id = $2', [employeeId, orgId])).rows[0];
    return e ? { employeeId, name: e.full_name as string, score: score === null ? null : Math.round(score * 1000) / 1000 } : null;
  }

  /** Groups (by default the unlabelled work queue), biggest and most recent first. */
  async groups(access: Access, opts: { branchIds: string[] | null; limit: number; offset: number; labelled?: 'all' | 'labelled' | 'unlabelled' }) {
    const filter = { all: '', labelled: ' AND k.label IS NOT NULL', unlabelled: ' AND k.label IS NULL' }[opts.labelled ?? 'unlabelled'];
    const where = `k.org_id = $1 AND ($2::uuid[] IS NULL OR k.branch_id = ANY($2::uuid[]))${filter}`;
    const { rows } = await this.deps.db.query(
      `SELECT k.id, k.size, k.label, k.label_kind, k.first_seen, k.last_seen, k.suggested_employee_id, k.suggested_score, e.full_name AS suggested_name,
              (SELECT s.id FROM wf_face_samples s WHERE s.cluster_id = k.id ORDER BY s.quality DESC, s.captured_at DESC LIMIT 1) AS cover,
              (SELECT array_agg(DISTINCT cam.name) FROM wf_face_samples s JOIN cameras cam ON cam.id = s.camera_id WHERE s.cluster_id = k.id) AS cameras
       FROM wf_face_clusters k LEFT JOIN wf_employees e ON e.id = k.suggested_employee_id AND e.org_id = k.org_id
       WHERE ${where} ORDER BY k.size DESC, k.last_seen DESC LIMIT $3 OFFSET $4`,
      [access.orgId, opts.branchIds, opts.limit, opts.offset],
    );
    const total = (await this.deps.db.query(`SELECT count(*)::int AS n FROM wf_face_clusters k WHERE ${where}`, [access.orgId, opts.branchIds])).rows[0].n as number;
    return {
      total,
      groups: rows.map((r) => ({
        id: r.id as string,
        size: r.size as number,
        coverSampleId: r.cover as string | null,
        cameras: (r.cameras ?? []) as string[],
        label: (r.label ?? null) as string | null,
        labelKind: (r.label_kind ?? null) as string | null,
        firstSeen: (r.first_seen as Date).toISOString(),
        lastSeen: (r.last_seen as Date).toISOString(),
        suggestion: r.suggested_name ? { employeeId: r.suggested_employee_id as string, name: r.suggested_name as string, score: r.suggested_score as number } : null,
      })),
    };
  }

  async group(access: Access, id: string) {
    await this.cluster(access, id);
    const k = (await this.deps.db.query('SELECT size, label, label_kind, suggested_employee_id, suggested_score FROM wf_face_clusters WHERE id = $1', [id])).rows[0];
    const { rows } = await this.deps.db.query(
      `SELECT s.id, s.captured_at, s.quality, cam.name AS camera_name FROM wf_face_samples s LEFT JOIN cameras cam ON cam.id = s.camera_id
       WHERE s.cluster_id = $1 ORDER BY s.quality DESC, s.captured_at DESC LIMIT 500`,
      [id],
    );
    return {
      id,
      size: k.size as number,
      label: (k.label ?? null) as string | null,
      labelKind: (k.label_kind ?? null) as string | null,
      suggestion: await this.suggestion(access.orgId, k.suggested_employee_id, k.suggested_score),
      samples: rows.map((r) => ({ id: r.id as string, capturedAt: (r.captured_at as Date).toISOString(), cameraName: (r.camera_name ?? null) as string | null, quality: r.quality as number })),
    };
  }

  /** Name a group as a known person who is not an employee (or clear it with null). */
  async label(access: Access, groupId: string, input: { label: string; kind: 'visitor' | 'contractor' | 'other' } | null, userId: string): Promise<void> {
    await this.cluster(access, groupId);
    const text = input?.label.trim() ?? null;
    if (input && (!text || text.length > 80)) throw badRequest('the label must be 1 to 80 characters');
    await this.deps.db.query(
      'UPDATE wf_face_clusters SET label = $2, label_kind = $3, labelled_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END, labelled_by = CASE WHEN $2::text IS NULL THEN NULL ELSE $4::uuid END WHERE id = $1',
      [groupId, text, input?.kind ?? null, userId],
    );
  }

  async sampleImage(access: Access, sampleId: string): Promise<Buffer> {
    const r = (await this.deps.db.query('SELECT branch_id, image_enc FROM wf_face_samples WHERE id = $1 AND org_id = $2', [sampleId, access.orgId])).rows[0];
    if (!r || !inBranch(access, r.branch_id)) throw notFound('picture');
    return Buffer.from(this.deps.cipher.decrypt(r.image_enc), 'base64');
  }

  /** Name a group: its samples become the employee's confirmed samples. Needs an active employee with active consent. */
  async assign(access: Access, groupId: string, employeeId: string): Promise<{ samples: number }> {
    const k = await this.cluster(access, groupId);
    const e = (await this.deps.db.query('SELECT status, branch_id FROM wf_employees WHERE id = $1 AND org_id = $2', [employeeId, access.orgId])).rows[0];
    if (!e || !inBranch(access, e.branch_id)) throw badRequest('unknown employee');
    if (e.status !== 'active') throw badRequest('only an active employee can be named');
    const consent = (await this.deps.db.query('SELECT 1 FROM wf_consents WHERE employee_id = $1 AND withdrawn_at IS NULL', [employeeId])).rows[0];
    if (!consent) throw badRequest('this employee has no active consent; record it first');
    const n = await this.serial(access.orgId, () =>
      this.tx(async (c) => {
        await this.cluster(access, k.id, c);
        if (!(await c.query('SELECT 1 FROM wf_consents WHERE employee_id = $1 AND withdrawn_at IS NULL FOR SHARE', [employeeId])).rowCount)
          throw conflict('consent was withdrawn');
        const r = await c.query("UPDATE wf_face_samples SET employee_id = $2, status = 'confirmed', cluster_id = NULL WHERE cluster_id = $1", [k.id, employeeId]);
        await c.query('DELETE FROM wf_face_clusters WHERE id = $1', [k.id]);
        await c.query("UPDATE wf_employees SET attendance_method = 'face', updated_at = now() WHERE id = $1", [employeeId]);
        return r.rowCount ?? 0;
      }),
    );
    await this.deps.config.scheduleOrg(access.orgId);
    return { samples: n };
  }

  /** "Not the same person": the chosen samples become a group of their own, marked as different from the rest. */
  async split(access: Access, groupId: string, sampleIds: string[], userId: string): Promise<{ groupId: string }> {
    const k = await this.cluster(access, groupId);
    return this.serial(access.orgId, () =>
      this.tx(async (c) => {
        const all = (await c.query('SELECT id FROM wf_face_samples WHERE cluster_id = $1', [k.id])).rows.map((r) => r.id as string);
        const moving = [...new Set(sampleIds)].filter((id) => all.includes(id));
        if (!moving.length || moving.length === all.length) throw badRequest('choose some, but not all, of the group’s pictures');
        const first = (await c.query('SELECT first_seen, last_seen FROM wf_face_clusters WHERE id = $1', [k.id])).rows[0];
        const created = (
          await c.query(
            `INSERT INTO wf_face_clusters (org_id, branch_id, model, centroid_enc, size, first_seen, last_seen) VALUES ($1,$2,$3,'',0,$4,$5) RETURNING id`,
            [access.orgId, k.branch_id, k.model, first.first_seen, first.last_seen],
          )
        ).rows[0].id as string;
        await c.query('UPDATE wf_face_samples SET cluster_id = $2 WHERE id = ANY($1::uuid[])', [moving, created]);
        const staying = all.filter((id) => !moving.includes(id));
        const pairs: [string, string][] = [];
        for (const a of moving) for (const b of staying) if (pairs.length < 2000) pairs.push(a < b ? [a, b] : [b, a]);
        for (let i = 0; i < pairs.length; i += 500) {
          const chunk = pairs.slice(i, i + 500);
          await c.query(
            `INSERT INTO wf_face_negatives (a, b, created_by) SELECT x.a, x.b, $3 FROM unnest($1::uuid[], $2::uuid[]) AS x(a, b) ON CONFLICT DO NOTHING`,
            [chunk.map((p) => p[0]), chunk.map((p) => p[1]), userId],
          );
        }
        await c.query('INSERT INTO wf_face_cluster_negatives (a, b) VALUES (LEAST($1::uuid, $2::uuid), GREATEST($1::uuid, $2::uuid)) ON CONFLICT DO NOTHING', [k.id, created]);
        await this.refreshClusters(c, [k.id, created]);
        await this.refreshSeen(c, [k.id, created]);
        return { groupId: created };
      }),
    );
  }

  /** Merge groups into `targetId`, unless an admin marked any of their pictures as different people. */
  async merge(access: Access, targetId: string, sourceIds: string[]): Promise<void> {
    const target = await this.cluster(access, targetId);
    const sources = [...new Set(sourceIds)].filter((id) => id !== targetId);
    for (const id of sources) {
      const k = await this.cluster(access, id);
      if (k.branch_id !== target.branch_id || k.model !== target.model) throw badRequest('groups from different branches cannot be merged');
    }
    if (!sources.length) return;
    await this.serial(access.orgId, () =>
      this.tx(async (c) => {
        const blocked = await c.query(
          `SELECT 1 FROM wf_face_negatives n JOIN wf_face_samples x ON x.id = n.a JOIN wf_face_samples y ON y.id = n.b
           WHERE (x.cluster_id = $1 AND y.cluster_id = ANY($2::uuid[])) OR (y.cluster_id = $1 AND x.cluster_id = ANY($2::uuid[])) LIMIT 1`,
          [targetId, sources],
        );
        const marked = await c.query('SELECT 1 FROM wf_face_cluster_negatives WHERE (a = $1 AND b = ANY($2::uuid[])) OR (b = $1 AND a = ANY($2::uuid[])) LIMIT 1', [targetId, sources]);
        if (blocked.rows.length || marked.rows.length) throw conflict('these groups were marked as different people');
        const labels = (await c.query('SELECT id, label, label_kind, labelled_at, labelled_by FROM wf_face_clusters WHERE id = ANY($1::uuid[]) AND label IS NOT NULL', [[targetId, ...sources]])).rows;
        if (new Set(labels.map((l) => `${l.label}|${l.label_kind}`)).size > 1) throw conflict('these groups carry different labels');
        const carried = labels.find((l) => l.id === targetId) ?? labels[0];
        await this.repointMarks(c, targetId, sources);
        await c.query('UPDATE wf_face_samples SET cluster_id = $1 WHERE cluster_id = ANY($2::uuid[])', [targetId, sources]);
        if (carried) await c.query('UPDATE wf_face_clusters SET label = $2, label_kind = $3, labelled_at = $4, labelled_by = $5 WHERE id = $1', [targetId, carried.label, carried.label_kind, carried.labelled_at, carried.labelled_by]);
        await c.query(
          `UPDATE wf_face_clusters t SET first_seen = LEAST(t.first_seen, s.f), last_seen = GREATEST(t.last_seen, s.l)
           FROM (SELECT min(first_seen) AS f, max(last_seen) AS l FROM wf_face_clusters WHERE id = ANY($2::uuid[])) s WHERE t.id = $1`,
          [targetId, sources],
        );
        await c.query('DELETE FROM wf_face_clusters WHERE id = ANY($1::uuid[])', [sources]);
        await this.refreshClusters(c, [targetId]);
      }),
    );
  }

  async deleteGroup(access: Access, groupId: string): Promise<number> {
    const k = await this.cluster(access, groupId);
    return this.serial(access.orgId, () =>
      this.tx(async (c) => {
        const r = await c.query('DELETE FROM wf_face_samples WHERE cluster_id = $1', [k.id]);
        await c.query('DELETE FROM wf_face_clusters WHERE id = $1', [k.id]);
        return r.rowCount ?? 0;
      }),
    );
  }

  async employeeSamples(access: Access, employeeId: string) {
    const e = (await this.deps.db.query('SELECT branch_id FROM wf_employees WHERE id = $1 AND org_id = $2', [employeeId, access.orgId])).rows[0];
    if (!e || !inBranch(access, e.branch_id)) throw notFound('employee');
    const { rows } = await this.deps.db.query(
      `SELECT s.id, s.captured_at, s.status, s.match_score, cam.name AS camera_name FROM wf_face_samples s LEFT JOIN cameras cam ON cam.id = s.camera_id
       WHERE s.employee_id = $1 ORDER BY s.captured_at DESC LIMIT 500`,
      [employeeId],
    );
    return {
      samples: rows.map((r) => ({
        id: r.id as string,
        capturedAt: (r.captured_at as Date).toISOString(),
        cameraName: (r.camera_name ?? null) as string | null,
        status: r.status as 'pending' | 'confirmed' | 'rejected',
        matchScore: r.match_score as number | null,
      })),
    };
  }

  /** Confirm or reject one of an employee's samples. Rejected samples are never matched against. */
  async setSampleStatus(access: Access, sampleId: string, status: 'confirmed' | 'rejected'): Promise<void> {
    const r = (await this.deps.db.query('SELECT branch_id FROM wf_face_samples WHERE id = $1 AND org_id = $2 AND employee_id IS NOT NULL', [sampleId, access.orgId])).rows[0];
    if (!r || !inBranch(access, r.branch_id)) throw notFound('picture');
    await this.deps.db.query('UPDATE wf_face_samples SET status = $2 WHERE id = $1', [sampleId, status]);
    await this.deps.config.scheduleOrg(access.orgId);
  }

  /** Before groups `sources` are merged into `target`, their "different people" marks move to `target`. */
  private async repointMarks(c: PoolClient, target: string, sources: string[]): Promise<void> {
    await c.query(
      `INSERT INTO wf_face_cluster_negatives (a, b)
       SELECT LEAST($1::uuid, o), GREATEST($1::uuid, o) FROM (
         SELECT CASE WHEN a = ANY($2::uuid[]) THEN b ELSE a END AS o FROM wf_face_cluster_negatives WHERE a = ANY($2::uuid[]) OR b = ANY($2::uuid[])
       ) x WHERE o <> $1::uuid AND NOT (o = ANY($2::uuid[]))
       ON CONFLICT DO NOTHING`,
      [target, sources],
    );
  }

  /** first/last seen from the samples themselves. */
  private async refreshSeen(c: PoolClient, ids: string[]): Promise<void> {
    await c.query(
      `UPDATE wf_face_clusters k SET first_seen = s.f, last_seen = s.l
       FROM (SELECT cluster_id, min(captured_at) AS f, max(captured_at) AS l FROM wf_face_samples WHERE cluster_id = ANY($1::uuid[]) GROUP BY cluster_id) s
       WHERE k.id = s.cluster_id`,
      [ids],
    );
  }

  // ---------------- housekeeping ----------------

  /**
   * Employees collect two pictures per confident crossing, forever. Keep a varied set of at most `keep`
   * confirmed pictures each (the edge uses the best MAX_SAMPLES_PER_EMPLOYEE of them); returns how many were deleted.
   */
  async pruneEmployeeSamples(orgId: string, keep = 4 * MAX_SAMPLES_PER_EMPLOYEE): Promise<number> {
    const { rows: over } = await this.deps.db.query(
      `SELECT s.employee_id, s.model FROM wf_face_samples s WHERE s.org_id = $1 AND s.status = 'confirmed' AND s.employee_id IS NOT NULL
       GROUP BY s.employee_id, s.model HAVING count(*) > $2`,
      [orgId, keep],
    );
    let deleted = 0;
    for (const { employee_id: employeeId, model } of over) {
      const { rows } = await this.deps.db.query(
        "SELECT id, vector_enc, quality FROM wf_face_samples WHERE employee_id = $1 AND status = 'confirmed' AND vector_enc IS NOT NULL AND model = $2 ORDER BY captured_at DESC",
        [employeeId, model],
      );
      const kept = new Set(pickDiverse(rows.map((r) => ({ id: r.id as string, vector: this.vec(r.vector_enc), quality: r.quality as number })), keep, model === 'auraface-v1' ? 0.995 : undefined));
      const drop = rows.map((r) => r.id as string).filter((id) => !kept.has(id));
      if (drop.length) deleted += (await this.deps.db.query('DELETE FROM wf_face_samples WHERE id = ANY($1::uuid[])', [drop])).rowCount ?? 0;
    }
    return deleted;
  }

  /** Recount and re-centre every group of the organisation (after retention removed old pictures). */
  /** Labelled groups are kept past retention, but only their MAX_LABELLED_SAMPLES most recent pictures; returns how many were deleted. */
  async pruneLabelledGroups(orgId: string, keep = MAX_LABELLED_SAMPLES): Promise<number> {
    const r = await this.deps.db.query(
      `DELETE FROM wf_face_samples WHERE id IN (
         SELECT id FROM (SELECT s.id, row_number() OVER (PARTITION BY s.cluster_id ORDER BY s.captured_at DESC, s.id) AS rn
           FROM wf_face_samples s JOIN wf_face_clusters k ON k.id = s.cluster_id WHERE k.org_id = $1 AND k.label IS NOT NULL) x WHERE x.rn > $2)`,
      [orgId, keep],
    );
    return r.rowCount ?? 0;
  }

  async refreshOrg(orgId: string): Promise<void> {
    await this.serial(orgId, () =>
      this.tx(async (c) => {
        const ids = (await c.query('SELECT id FROM wf_face_clusters WHERE org_id = $1', [orgId])).rows.map((r) => r.id as string);
        await this.refreshClusters(c, ids);
        await this.refreshSeen(c, ids);
      }),
    );
  }

  /**
   * Merge groups that are clearly one person (closer than the accept threshold + MERGE_EXTRA), per branch and
   * model, never across a "different people" mark. One pass; returns how many merges were made.
   */
  async mergeGroups(orgId: string): Promise<number> {
    const org = await loadOrg(this.deps.db, orgId);
    if (org.settings.faceModel === 'auraface-v1' ||
        (await this.deps.db.query("SELECT 1 FROM wf_face_reembed WHERE org_id = $1 AND status <> 'done'", [orgId])).rowCount) return 0;
    return this.serial(orgId, () =>
      this.tx(async (c) => {
        const { rows } = await c.query('SELECT id, branch_id, model, centroid_enc FROM wf_face_clusters WHERE org_id = $1 AND model = $2 AND centroid_enc IS NOT NULL FOR UPDATE', [orgId, org.settings.faceModel]);
        const forbidden = new Set(
          (
            await c.query(
              `SELECT DISTINCT x.cluster_id AS a, y.cluster_id AS b FROM wf_face_negatives n
               JOIN wf_face_samples x ON x.id = n.a JOIN wf_face_samples y ON y.id = n.b
               WHERE x.org_id = $1 AND x.cluster_id IS NOT NULL AND y.cluster_id IS NOT NULL`,
              [orgId],
            )
          ).rows.map((r) => pairKey(r.a, r.b)),
        );
        // Two groups carrying different labels are different people.
        const labelled = (await c.query('SELECT id, label, label_kind FROM wf_face_clusters WHERE org_id = $1 AND label IS NOT NULL', [orgId])).rows;
        for (const x of labelled) for (const y of labelled) if (x.id < y.id && (x.label !== y.label || x.label_kind !== y.label_kind)) forbidden.add(pairKey(x.id, y.id));
        for (const r of (await c.query('SELECT n.a, n.b FROM wf_face_cluster_negatives n JOIN wf_face_clusters k ON k.id = n.a WHERE k.org_id = $1', [orgId])).rows) forbidden.add(pairKey(r.a, r.b));
        const buckets = new Map<string, { id: string; centroid: Float32Array }[]>();
        for (const r of rows) {
          const key = `${r.branch_id}|${r.model}`;
          const list = buckets.get(key) ?? [];
          list.push({ id: r.id, centroid: this.vec(r.centroid_enc) });
          buckets.set(key, list);
        }
        let merged = 0;
        for (const [key, clusters] of buckets) {
          const threshold = (org.branches.get(key.split('|')[0]!)?.settings ?? org.settings).acceptThreshold + MERGE_EXTRA;
          for (const [a, b] of mergePairs(clusters, threshold, forbidden)) {
            await this.repointMarks(c, a, [b]);
            await c.query('UPDATE wf_face_samples SET cluster_id = $1 WHERE cluster_id = $2', [a, b]);
            await c.query(
              `UPDATE wf_face_clusters t SET first_seen = LEAST(t.first_seen, s.first_seen), last_seen = GREATEST(t.last_seen, s.last_seen),
                 suggested_employee_id = COALESCE(t.suggested_employee_id, s.suggested_employee_id), suggested_score = COALESCE(t.suggested_score, s.suggested_score),
                 label = COALESCE(t.label, s.label), label_kind = COALESCE(t.label_kind, s.label_kind),
                 labelled_at = CASE WHEN t.label IS NULL THEN s.labelled_at ELSE t.labelled_at END, labelled_by = CASE WHEN t.label IS NULL THEN s.labelled_by ELSE t.labelled_by END
               FROM wf_face_clusters s WHERE t.id = $1 AND s.id = $2`,
              [a, b],
            );
            await c.query('DELETE FROM wf_face_clusters WHERE id = $1', [b]);
            await this.refreshClusters(c, [a]);
            merged++;
          }
        }
        return merged;
      }),
    );
  }
}
