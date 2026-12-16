/**
 * Consent and face templates. A template exists only while there is an active consent; enrollment photographs
 * are forwarded to a site's edge agent for feature extraction and are never stored or logged.
 */
import type { Db } from '../../db/db.js';
import type { CredentialCipher } from '../../lib/crypto.js';
import { badRequest, conflict, notFound, unavailable } from '../../lib/errors.js';
import { audit } from '../auth/auth-service.js';
import type { EdgeHub } from '../edge/edge-hub.js';
import { FACE_MODEL, type WorkforceConfigService } from './config-service.js';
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
    const { rows } = await this.deps.db.query('SELECT id, branch_id, status FROM wf_employees WHERE id = $1 AND org_id = $2', [employeeId, orgId]);
    if (!rows[0]) throw notFound('employee');
    return rows[0] as { id: string; branch_id: string; status: string };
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
    await this.employee(orgId, employeeId);
    const [consents, template, org, camera] = await Promise.all([
      this.deps.db.query('SELECT version, method, reference, granted_at, withdrawn_at FROM wf_consents WHERE employee_id = $1 ORDER BY granted_at DESC LIMIT 20', [employeeId]),
      this.deps.db.query('SELECT model, samples, updated_at FROM wf_face_templates WHERE employee_id = $1', [employeeId]),
      loadOrg(this.deps.db, orgId),
      this.deps.db.query("SELECT count(*)::int AS n FROM wf_face_samples WHERE employee_id = $1 AND status = 'confirmed'", [employeeId]),
    ]);
    const active = consents.rows.find((c) => !c.withdrawn_at);
    const t = template.rows[0];
    return {
      consent: active ? ('granted' as const) : consents.rows.length ? ('withdrawn' as const) : ('none' as const),
      consentVersion: active?.version ?? null,
      currentVersion: org.settings.consentVersion,
      consentText: org.settings.consentText,
      history: consents.rows.map((c) => ({ version: c.version, method: c.method, reference: c.reference, grantedAt: c.granted_at.toISOString(), withdrawnAt: c.withdrawn_at?.toISOString() ?? null })),
      enrolled: Boolean(t),
      enrolledAt: t?.updated_at.toISOString() ?? null,
      samples: t?.samples ?? 0,
      /** Confirmed camera pictures this person is also recognised by. */
      cameraSamples: camera.rows[0].n as number,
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
       ORDER BY (s.wf_branch_id = $2) DESC`,
      [orgId, e.branch_id],
    );
    const site = sites.find((s) => this.deps.edge.isOnline(s.id));
    if (!site) throw unavailable('enrollment needs an online edge agent in this organisation (face processing happens on the edge)');

    const vectors: Float32Array[] = [];
    for (let i = 0; i < images.length; i++) {
      const result = await this.deps.edge.faceExtract(site.id, images[i]!);
      if (!result.ok || !result.vector) throw badRequest(`photo ${i + 1}: ${result.reason ?? 'no usable face'}`);
      if (result.model !== FACE_MODEL) throw badRequest('the edge agent runs a different face model; update it');
      vectors.push(normalise(decodeVector(result.vector)));
    }

    const org = await loadOrg(this.deps.db, orgId);
    const accept = org.settings.acceptThreshold;
    if (vectors.some((v) => dot(v, vectors[0]!) < org.settings.reviewThreshold)) throw badRequest('the photos do not appear to show the same person');
    const mean = new Float32Array(vectors[0]!.length);
    for (const v of vectors) v.forEach((x, i) => (mean[i]! += x));
    const template = normalise(mean);

    const others = await this.deps.db.query(
      `SELECT t.employee_id, t.vector_enc FROM wf_face_templates t JOIN wf_employees x ON x.id = t.employee_id WHERE x.org_id = $1 AND t.employee_id <> $2`,
      [orgId, employeeId],
    );
    for (const r of others.rows) {
      if (dot(template, decodeVector(this.deps.cipher.decrypt(r.vector_enc))) >= accept) {
        await audit(this.deps.db, { userId, action: 'wf.enroll_duplicate', target: employeeId, detail: { matches: r.employee_id }, ip });
        throw conflict('this face is too similar to another enrolled employee; check that the photos are of the right person');
      }
    }

    // The consent may have been withdrawn while the edge was working: insert only against a still-active one.
    const stored = await this.deps.db.query(
      `INSERT INTO wf_face_templates (employee_id, consent_id, vector_enc, model, samples, updated_at)
       SELECT $1, c.id, $3, $4, $5, now() FROM wf_consents c WHERE c.id = $2 AND c.withdrawn_at IS NULL
       ON CONFLICT (employee_id) DO UPDATE SET consent_id = EXCLUDED.consent_id, vector_enc = EXCLUDED.vector_enc, model = EXCLUDED.model, samples = EXCLUDED.samples, updated_at = now()`,
      [employeeId, consent.id, this.deps.cipher.encrypt(encodeVector(template)), FACE_MODEL, vectors.length],
    );
    if (!stored.rowCount) throw conflict('consent was withdrawn during enrollment');
    await this.deps.db.query("UPDATE wf_employees SET attendance_method = 'face', updated_at = now() WHERE id = $1", [employeeId]);
    await audit(this.deps.db, { userId, action: 'wf.enrolled', target: employeeId, detail: { samples: vectors.length }, ip });
    await this.deps.config.scheduleOrg(orgId);
    return { samples: vectors.length };
  }
}
