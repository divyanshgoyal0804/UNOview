/**
 * Consent and face templates. A template exists only while there is an active consent; enrollment photographs
 * are forwarded to a site's edge agent for feature extraction and are never stored or logged.
 */
import { fingerprint } from './face-groups.js';
import { transaction, type Db } from '../../db/db.js';
import type { CredentialCipher } from '../../lib/crypto.js';
import { badRequest, conflict, notFound, unavailable } from '../../lib/errors.js';
import { audit } from '../auth/auth-service.js';
import type { EdgeHub } from '../edge/edge-hub.js';
import { type WorkforceConfigService } from './config-service.js';
import { loadOrg } from './org.js';

export function decodeVector(b64: string): Float32Array {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 16 || buf.length % 4) throw new Error('invalid embedding');
  const out = new Float32Array(buf.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
}

export function encodeVector(v: Float32Array): string {
  const buf = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => buf.writeFloatLE(x, i * 4));
  return buf.toString('base64');
}

function normalise(v: Float32Array): Float32Array {
  const len = Math.hypot(...v) || 1;
  return v.map((x) => x / len);
}

const dot = (a: Float32Array, b: Float32Array) => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);

export class BiometricService {
  constructor(
    private readonly deps: { db: Db; edge: EdgeHub; cipher: CredentialCipher; config: WorkforceConfigService; faceAllowed: boolean },
  ) {}

  private async employee(orgId: string, employeeId: string) {
    const { rows } = await this.deps.db.query('SELECT id, branch_id, site_id, status FROM wf_employees WHERE id = $1 AND org_id = $2', [employeeId, orgId]);
    if (!rows[0]) throw notFound('employee');
    return rows[0] as { id: string; branch_id: string; site_id: string | null; status: string };
  }

  allowed(settings: { faceRecognition: boolean }): boolean {
    return this.deps.faceAllowed && settings.faceRecognition;
  }

  async enabledFor(orgId: string, branchId?: string): Promise<boolean> {
    if (!this.deps.faceAllowed) return false;
    const org = await loadOrg(this.deps.db, orgId);
    return ((branchId && org.branches.get(branchId)?.settings) || org.settings).faceRecognition;
  }

  async status(orgId: string, employeeId: string) {
    const employee = await this.employee(orgId, employeeId);
    const [consents, template, org, camera] = await Promise.all([
      this.deps.db.query('SELECT version, method, reference, granted_at, withdrawn_at FROM wf_consents WHERE employee_id = $1 ORDER BY granted_at DESC LIMIT 20', [employeeId]),
      this.deps.db.query('SELECT model, samples, updated_at FROM wf_face_templates WHERE employee_id = $1 ORDER BY updated_at DESC', [employeeId]),
      loadOrg(this.deps.db, orgId),
      this.deps.db.query("SELECT model, vector_enc FROM wf_face_samples WHERE employee_id = $1 AND org_id = $2 AND branch_id = $3 AND status = 'confirmed' AND vector_enc IS NOT NULL", [employeeId, orgId, employee.branch_id]),
    ]);
    const active = consents.rows.find((c) => !c.withdrawn_at);
    const t = template.rows.find((r) => r.model === org.settings.faceModel) ?? template.rows[0];
    const cameraSamples = camera.rows.filter((r) => {
      if (r.model !== org.settings.faceModel) return false;
      try { return !!fingerprint(this.deps.cipher.decrypt(r.vector_enc), r.model); } catch { return false; }
    }).length;
    return {
      consent: active ? ('granted' as const) : consents.rows.length ? ('withdrawn' as const) : ('none' as const),
      consentVersion: active?.version ?? null,
      currentVersion: org.settings.consentVersion,
      consentText: org.settings.consentText,
      history: consents.rows.map((c) => ({ version: c.version, method: c.method, reference: c.reference, grantedAt: c.granted_at.toISOString(), withdrawnAt: c.withdrawn_at?.toISOString() ?? null })),
      enrolled: Boolean(t),
      enrolledAt: t?.updated_at.toISOString() ?? null,
      samples: t?.samples ?? 0,
      /** Face model of the photo template, and the one the organisation uses now. A template of another model is not sent to the edge. */
      templateModel: (t?.model as string | undefined) ?? null,
      currentModel: org.settings.faceModel,
      needsReenrolment: Boolean(t) && t!.model !== org.settings.faceModel && cameraSamples === 0,
      /** Confirmed camera pictures this person is also recognised by. */
      cameraSamples,
    };
  }

  async grant(orgId: string, employeeId: string, input: { method: 'self' | 'recorded'; reference?: string | undefined; version: string; userId: string; ip?: string }): Promise<void> {
    const e = await this.employee(orgId, employeeId);
    if (e.status !== 'active') throw badRequest('only an active employee can give consent');
    if (!(await this.enabledFor(orgId, e.branch_id))) throw badRequest('facial recognition is disabled');
    const org = await loadOrg(this.deps.db, orgId);
    if (input.version !== org.settings.consentVersion) throw conflict('the consent notice has changed; read the current version first');
    if (input.method === 'recorded' && !input.reference) throw badRequest('a reference to the signed consent form is required');
    try {
      await this.deps.db.query('INSERT INTO wf_consents (employee_id, version, method, reference, granted_by) VALUES ($1,$2,$3,$4,$5)', [employeeId, input.version, input.method, input.reference ?? null, input.userId]);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw conflict('consent is already recorded');
      throw err;
    }
    await audit(this.deps.db, { userId: input.userId, action: 'wf.consent_granted', target: employeeId, detail: { version: input.version, method: input.method }, ip: input.ip });
  }

  /** Withdrawal deletes the template immediately and moves the employee to manual attendance. */
  async withdraw(orgId: string, employeeId: string, userId: string, ip?: string): Promise<void> {
    await this.employee(orgId, employeeId);
    const client = await this.deps.db.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE wf_consents SET withdrawn_at = now(), withdrawn_by = $2 WHERE employee_id = $1 AND withdrawn_at IS NULL', [employeeId, userId]);
      await client.query('DELETE FROM wf_face_templates WHERE employee_id = $1', [employeeId]);
      await client.query('DELETE FROM wf_face_samples WHERE employee_id = $1', [employeeId]);
      await client.query("UPDATE wf_employees SET attendance_method = 'manual', updated_at = now() WHERE id = $1", [employeeId]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    await audit(this.deps.db, { userId, action: 'wf.consent_withdrawn', target: employeeId, ip });
    await this.deps.config.scheduleOrg(orgId);
  }

  async deleteTemplate(orgId: string, employeeId: string, userId: string, ip?: string): Promise<void> {
    await this.employee(orgId, employeeId);
    await this.deps.db.query('DELETE FROM wf_face_templates WHERE employee_id = $1', [employeeId]);
    await this.deps.db.query('DELETE FROM wf_face_samples WHERE employee_id = $1', [employeeId]);
    await this.deps.db.query("UPDATE wf_employees SET attendance_method = 'manual', updated_at = now() WHERE id = $1", [employeeId]);
    await audit(this.deps.db, { userId, action: 'wf.template_deleted', target: employeeId, ip });
    await this.deps.config.scheduleOrg(orgId);
  }

  async enroll(orgId: string, employeeId: string, images: string[], userId: string, ip?: string): Promise<{ samples: number }> {
    const e = await this.employee(orgId, employeeId);
    if (e.status !== 'active') throw badRequest('only an active employee can be enrolled');
    if (!(await this.enabledFor(orgId, e.branch_id))) throw badRequest('facial recognition is disabled');
    const consent = (await this.deps.db.query('SELECT id FROM wf_consents WHERE employee_id = $1 AND withdrawn_at IS NULL', [employeeId])).rows[0];
    if (!consent) throw badRequest('record the employee’s consent before enrollment');

    const { rows: sites } = await this.deps.db.query(
      `SELECT s.id, s.wf_branch_id AS branch_id FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id WHERE b.org_id = $1 AND s.mode = 'edge'
       AND s.wf_branch_id = $2 AND ($3::uuid IS NULL OR s.id = $3)`,
      [orgId, e.branch_id, e.site_id],
    );
    const site = sites.find((s) => this.deps.edge.isOnline(s.id));
    if (!site) throw unavailable('enrollment needs an online edge agent in this organisation (face processing happens on the edge)');

    const model = (await loadOrg(this.deps.db, orgId)).settings.faceModel;
    const status = this.deps.config.currentStatus(site.id);
    if (status?.loadedModel !== model || status.faceReason) {
      const ready = await this.deps.config.push(site.id);
      if (!ready?.enabled || ready.faceReason || (ready.loadedModel !== model && (model !== 'sface-2021dec' || ready.cropRpc)))
        throw unavailable('Selected face model is not ready on this site');
    }
    const vectors: Float32Array[] = [];
    for (let i = 0; i < images.length; i++) {
      const result = await this.deps.edge.faceExtract(site.id, images[i]!);
      if (!result?.ok || !result.vector) throw badRequest(`photo ${i + 1}: ${result?.reason ?? 'no usable face'}`);
      if (result.model !== model) throw badRequest('the edge agent runs a different face model; update it');
      const vector = fingerprint(result.vector, model);
      if (!vector) throw badRequest('edge returned an invalid face vector');
      vectors.push(vector);
    }

    const org = await loadOrg(this.deps.db, orgId);
    const settings = org.branches.get(e.branch_id)!.settings;
    const review = model === 'auraface-v1' ? settings.auraReviewThreshold : settings.reviewThreshold;
    const accept = model === 'auraface-v1' ? review : settings.acceptThreshold;
    if (vectors.some((v) => dot(v, vectors[0]!) < review)) throw badRequest('the photos do not appear to show the same person');
    const mean = new Float32Array(vectors[0]!.length);
    for (const v of vectors) v.forEach((x, i) => (mean[i]! += x));
    const template = normalise(mean);

    const others = await this.deps.db.query(
      `SELECT t.employee_id, t.vector_enc FROM wf_face_templates t JOIN wf_employees x ON x.id = t.employee_id WHERE x.org_id = $1 AND t.employee_id <> $2 AND t.model = $3`,
      [orgId, employeeId, model],
    );
    for (const r of others.rows) {
      const other = fingerprint(this.deps.cipher.decrypt(r.vector_enc), model);
      if (other && dot(template, other) >= accept) {
        await audit(this.deps.db, { userId, action: 'wf.enroll_duplicate', target: employeeId, detail: { matches: r.employee_id }, ip });
        throw conflict('this face is too similar to another enrolled employee; check that the photos are of the right person');
      }
    }

    // The consent may have been withdrawn while the edge was working: insert only against a still-active one.
    await transaction(this.deps.db, async (c) => {
      const current = await c.query(
        `SELECT 1 FROM wf_employees e JOIN wf_consents k ON k.employee_id = e.id
         JOIN wf_organisations o ON o.id = e.org_id JOIN wf_branches b ON b.id = e.branch_id AND b.org_id = o.id
         JOIN sites s ON s.wf_branch_id = b.id AND (e.site_id IS NULL OR s.id = e.site_id)
         WHERE e.id = $1 AND k.id = $2 AND k.withdrawn_at IS NULL AND e.status = 'active' AND o.id = $3 AND s.id = $4
           AND COALESCE(o.settings->>'faceModel','sface-2021dec') = $5
           AND COALESCE(b.settings->>'faceRecognition', o.settings->>'faceRecognition','false') = 'true' FOR SHARE`,
        [employeeId, consent.id, orgId, site.id, model]);
      if (!current.rowCount) throw conflict('consent, site or face model changed during enrollment');
      await c.query(
        `INSERT INTO wf_face_templates (employee_id, consent_id, vector_enc, model, samples, updated_at)
         VALUES ($1,$2,$3,$4,$5,now())
         ON CONFLICT (employee_id, model) DO UPDATE SET consent_id = EXCLUDED.consent_id, vector_enc = EXCLUDED.vector_enc,
           samples = EXCLUDED.samples, updated_at = now()`,
        [employeeId, consent.id, this.deps.cipher.encrypt(encodeVector(template)), model, vectors.length]);
      await c.query("UPDATE wf_employees SET attendance_method = 'face', updated_at = now() WHERE id = $1", [employeeId]);
    });
    await audit(this.deps.db, { userId, action: 'wf.enrolled', target: employeeId, detail: { samples: vectors.length }, ip });
    await this.deps.config.scheduleOrg(orgId);
    return { samples: vectors.length };
  }
}
