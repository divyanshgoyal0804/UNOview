/**
 * Switching an organisation's face model. Fingerprints are only comparable within one model, so every stored face
 * crop is fingerprinted again by an edge agent with the new model, in batches, and the groups are re-centred.
 * State lives in wf_face_reembed so that a restart, or an edge that is offline, only delays the work.
 * Photo templates (wf_face_templates) cannot be recomputed (the photographs were never kept): they stay, are not
 * sent to the edge, and the employee is flagged for re-enrolment.
 */
import { FACE_EMBED_CROPS_MAX, type FaceCropInput } from '@unoview/device-sdk';
import type { FastifyBaseLogger } from 'fastify';
import { setTimeout as delay } from 'node:timers/promises';
import { loadOrg } from './org.js';
import { transaction, type Queryable, type Db } from '../../db/db.js';
import type { CredentialCipher } from '../../lib/crypto.js';
import type { EdgeHub } from '../edge/edge-hub.js';
import type { WorkforceConfigService } from './config-service.js';
import { fingerprint } from './face-groups.js';
import type { FaceLearningService } from './face-learning-service.js';

export interface ReembedStatus {
  status: 'pending' | 'running' | 'waiting' | 'done';
  done: number;
  skipped: number;
  total: number;
  error: string | null;
}

function crop(row: { image_enc: string; landmarks: unknown }, cipher: CredentialCipher): FaceCropInput | null {
  let jpegBase64: string;
  try {
    jpegBase64 = cipher.decrypt(row.image_enc);
  } catch {
    return null; // key changed: cannot be fingerprinted
  }
  const pts = row.landmarks;
  const landmarks = Array.isArray(pts) && pts.length === 5 && pts.every((p) =>
    Array.isArray(p) && p.length === 2 && p.every((n) => Number.isFinite(n) && n >= 0 && n < 160)) ? (pts as [number, number][]) : undefined;
  return { jpegBase64, ...(landmarks && { landmarks }) };
}

export class FaceReembedService {
  constructor(
    private readonly deps: {
      db: Db;
      cipher: CredentialCipher;
      edge: EdgeHub;
      config: WorkforceConfigService;
      faceAllowed: boolean;
      faceLearning: Pick<FaceLearningService, 'refreshClusters'>;
      log: FastifyBaseLogger;
    },
  ) {}

  async status(orgId: string): Promise<ReembedStatus | null> {
    const r = (await this.deps.db.query('SELECT status, done, skipped, total, error FROM wf_face_reembed WHERE org_id = $1', [orgId])).rows[0];
    return r ? { status: r.status, done: r.done, skipped: r.skipped, total: r.total, error: r.error } : null;
  }

  /** Called in the same transaction as the locked organisation settings update. */
  async start(c: Queryable, orgId: string, model: string): Promise<void> {
    await c.query(
      `INSERT INTO wf_face_reembed (org_id, model, status, total)
       SELECT $1, $2, 'pending', count(*) FROM wf_face_samples
       WHERE org_id = $1 AND model IS DISTINCT FROM $2 AND status <> 'rejected'
       ON CONFLICT (org_id) DO UPDATE SET model = EXCLUDED.model, status = 'pending', done = 0,
         total = EXCLUDED.total, skipped = 0, error = NULL, lease = NULL, updated_at = now()`, [orgId, model]);
  }

  async resume(orgId?: string): Promise<void> {
    const { rows } = await this.deps.db.query("SELECT org_id FROM wf_face_reembed WHERE status <> 'done' AND ($1::uuid IS NULL OR org_id = $1)", [orgId ?? null]);
    for (const r of rows) void this.run(r.org_id).catch(() => this.deps.log.warn({ orgId: r.org_id }, 'face migration deferred'));
  }

  async resumeSite(siteId: string): Promise<void> {
    const org = (await this.deps.db.query('SELECT b.org_id FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id WHERE s.id = $1', [siteId])).rows[0];
    if (org) await this.resume(org.org_id);
  }

  async edges(orgId: string) {
    const { rows } = await this.deps.db.query(
      `SELECT s.id, s.name FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id
       WHERE b.org_id = $1 AND s.mode = 'edge' ORDER BY s.id`, [orgId]);
    return rows.map(({ id, name }) => {
      const status = this.deps.config.currentStatus(id);
      const online = this.deps.edge.isOnline(id);
      return { name, online, loadedModel: online ? status?.loadedModel ?? null : null,
        reason: online ? status?.faceReason ?? status?.reason ?? null : 'Offline' };
    });
  }

  async run(orgId: string): Promise<void> {
    const db = this.deps.db;
    // A lease lasts longer than the RPC timeout. No database connection is held over the network.
    const claim = (await db.query(
      `UPDATE wf_face_reembed SET lease = gen_random_uuid(), updated_at = now(), status = 'running', error = NULL
       WHERE org_id = $1 AND status <> 'done' AND (lease IS NULL OR updated_at < now() - interval '5 minutes')
       RETURNING model, lease`, [orgId])).rows[0];
    if (!claim) return;
    const { model, lease } = claim;
    const wait = async (reason: string) => {
      await db.query("UPDATE wf_face_reembed SET status = 'waiting', error = $3, lease = NULL, updated_at = now() WHERE org_id = $1 AND lease = $2", [orgId, lease, reason]);
    };
    const ready = new Map<string, object>();
    try {
      for (;;) {
        const org = await loadOrg(db, orgId);
        if (org.settings.faceModel !== model) return;
        const sites = (await db.query(
          `SELECT s.id, b.id AS branch_id, EXISTS (SELECT 1 FROM wf_camera_configs cc JOIN cameras cam ON cam.id = cc.camera_id
           JOIN devices d ON d.id = cam.device_id WHERE d.site_id = s.id AND cc.org_id = b.org_id AND cc.enabled AND cam.enabled) AS cameras
           FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id WHERE b.org_id = $1 AND s.mode = 'edge'`, [orgId])).rows;
        const allowed = sites.filter((s) => s.cameras && this.deps.faceAllowed && org.branches.get(s.branch_id)?.settings.faceRecognition);
        const online = allowed.filter((s) => this.deps.edge.isOnline(s.id));
        const batch = (await db.query(
          `SELECT s.id, s.site_id, s.image_enc, s.landmarks, s.previous_model, s.previous_vector_enc, s.branch_id
           FROM wf_face_samples s JOIN wf_face_reembed j ON j.org_id = s.org_id AND j.lease = $3
           WHERE s.org_id = $1 AND s.model IS DISTINCT FROM $2 AND s.status <> 'rejected'
             AND (s.employee_id IS NULL OR EXISTS (SELECT 1 FROM wf_employees e JOIN wf_consents k ON k.employee_id = e.id
               WHERE e.org_id = s.org_id AND e.id = s.employee_id AND e.status = 'active' AND k.withdrawn_at IS NULL))
           ORDER BY (s.site_id = ANY($4::uuid[])) DESC, s.site_id, s.id LIMIT $5`,
          [orgId, model, lease, online.map((s) => s.id), FACE_EMBED_CROPS_MAX])).rows;
        if (!batch.length) {
          const finished = await transaction(db, async (c) => {
            if (!await this.lock(c, orgId, model, lease)) return false;
            const groups = await c.query(
              `UPDATE wf_face_clusters SET model = $2,
               suggested_employee_id = CASE WHEN model = $2 THEN suggested_employee_id END,
               suggested_score = CASE WHEN model = $2 THEN suggested_score END
               WHERE org_id = $1 RETURNING id`, [orgId, model]);
            await this.deps.faceLearning.refreshClusters(c, groups.rows.map((g) => g.id));
            return true;
          });
          if (!finished) return;
          for (const site of allowed) {
            const ack = await this.deps.config.push(site.id);
            if (ack?.loadedModel !== model || ack?.faceReason) return wait('Waiting for the site to acknowledge the updated model and gallery');
          }
          await db.query("UPDATE wf_face_reembed SET status = 'done', total = done, lease = NULL, updated_at = now() WHERE org_id = $1 AND lease = $2", [orgId, lease]);
          return;
        }
        const siteId = batch[0]!.site_id;
        const site = online.find((s) => s.id === siteId);
        if (!site) return wait('Waiting for the original site to be online with recognition enabled');
        const rows = batch.filter((r) => r.site_id === siteId);
        if (rows.some((r) => r.branch_id !== site.branch_id)) return wait('Original site assignment changed. Check branch access');
        const connection = this.deps.edge.workforceSession(siteId);
        if (!connection) return wait('Waiting for the site to reconnect');
        if (ready.get(siteId) !== connection) {
          const ack = await this.deps.config.push(siteId);
          if (!ack?.cropRpc || ack.loadedModel !== model || ack.faceReason) return wait('Waiting for a compatible edge with faceEmbedCrops and verified weights');
          ready.set(siteId, connection);
        }

        const results = new Map<string, string | null>();
        const inputs: FaceCropInput[] = [];
        const ids: string[] = [];
        for (const row of rows) {
          if (row.previous_model === model && row.previous_vector_enc &&
              fingerprint(this.deps.cipher.decrypt(row.previous_vector_enc), model)) {
            results.set(row.id, row.previous_vector_enc);
            continue;
          }
          const input = crop(row, this.deps.cipher);
          if (!input) return wait('Could not decrypt stored images. Check biometric key recovery');
          if (input.jpegBase64.length > 100_000) { results.set(row.id, null); continue; }
          inputs.push(input);
          ids.push(row.id);
        }
        if (ids.length) {
          if (!await this.authorised(orgId, siteId, site.branch_id, lease, ids)) return wait('Check camera learning permission, site assignment and consent');
          if (this.deps.edge.workforceSession(siteId) !== connection) return wait('Site reconnected. Rechecking the model');
          const answer = await this.deps.edge.faceEmbedCrops(siteId, inputs, model);
          if (answer?.model !== model || !Array.isArray(answer.vectors) || answer.vectors.length !== ids.length)
            return wait('Invalid faceEmbedCrops response. Check the agent version');
          for (const [i, id] of ids.entries()) {
            const value = answer.vectors[i];
            if (value !== null && !fingerprint(value, model)) return wait('Invalid faceEmbedCrops vector. Check the agent version');
            results.set(id, value === null ? null : this.deps.cipher.encrypt(value!));
          }
        }
        const updated = await transaction(db, async (c) => {
          if (!await this.lock(c, orgId, model, lease)) return false;
          const current = await c.query(`SELECT 1 FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id
            JOIN wf_organisations o ON o.id = b.org_id WHERE s.id = $1 AND b.id = $2 AND o.id = $3
              AND COALESCE(b.settings->>'faceRecognition', o.settings->>'faceRecognition','false') = 'true' FOR SHARE`,
            [siteId, site.branch_id, orgId]);
          if (!current.rowCount) throw new Error('Site changed');
          let done = 0, skipped = 0;
          for (const [id, value] of results) {
            const r = await c.query(
              `UPDATE wf_face_samples s SET previous_vector_enc = s.vector_enc, previous_model = s.model,
                 vector_enc = $3, model = $4, match_score = NULL
               WHERE s.org_id = $1 AND s.id = $2 AND s.site_id = $5 AND s.model IS DISTINCT FROM $4 AND s.status <> 'rejected'
                 AND (s.employee_id IS NULL OR EXISTS (SELECT 1 FROM wf_consents k JOIN wf_employees e ON k.employee_id = e.id
                    WHERE e.id = s.employee_id AND e.org_id = $1 AND e.status = 'active' AND k.withdrawn_at IS NULL))`,
              [orgId, id, value, model, siteId]);
            if (r.rowCount) { done++; if (!value) skipped++; }
          }
          await c.query('UPDATE wf_face_reembed SET done = done + $2, total = greatest(total, done + $2), skipped = skipped + $3, updated_at = now() WHERE lease = $1', [lease, done, skipped]);
          return true;
        });
        if (!updated) return;
        await delay(100);
      }
    } catch {
      await wait('faceEmbedCrops or storage unavailable. Check agent, model files and connectivity');
    }
  }

  private async lock(c: Queryable, org: string, model: string, lease: string): Promise<boolean> {
    const active = await c.query("SELECT 1 FROM wf_organisations WHERE id = $1 AND settings->>'faceModel' = $2 FOR SHARE", [org, model]);
    if (!active.rowCount) return false;
    return !!(await c.query('SELECT 1 FROM wf_face_reembed WHERE org_id = $1 AND lease = $2 AND model = $3 FOR UPDATE', [org, lease, model])).rowCount;
  }

  private async authorised(org: string, site: string, branch: string, lease: string, ids: string[]): Promise<boolean> {
    const check = await this.deps.db.query(
      `SELECT s.id FROM wf_face_samples s JOIN sites t ON t.id = s.site_id AND t.wf_branch_id = s.branch_id
       JOIN wf_branches b ON b.id = t.wf_branch_id AND b.org_id = s.org_id
       JOIN wf_organisations o ON o.id = b.org_id JOIN wf_face_reembed j ON j.org_id = o.id AND j.lease = $4
       WHERE o.id = $1 AND t.id = $2 AND b.id = $3 AND t.mode = 'edge' AND s.id = ANY($5::uuid[]) AND s.status <> 'rejected'
         AND COALESCE(b.settings->>'faceRecognition', o.settings->>'faceRecognition', 'false') = 'true'
         AND COALESCE(b.settings->>'captureUnknownFaces', o.settings->>'captureUnknownFaces', 'false') = 'true'
         AND (s.employee_id IS NULL OR EXISTS (SELECT 1 FROM wf_consents k WHERE k.employee_id = s.employee_id AND k.withdrawn_at IS NULL))`,
      [org, site, branch, lease, ids]);
    return check.rowCount === ids.length;
  }
}
