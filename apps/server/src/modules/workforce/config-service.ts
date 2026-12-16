/**
 * Builds and pushes each edge site's workforce configuration: attendance cameras and, only when facial
 * recognition is enabled, the templates of active, consenting employees who belong to that site or branch.
 */
import type { FaceTemplate, WorkforceCameraConfig, WorkforceConfig, WorkforceStatus } from '@unoview/device-sdk';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../db/db.js';
import type { CredentialCipher } from '../../lib/crypto.js';
import { audit } from '../auth/auth-service.js';
import type { DeviceService } from '../devices/device-service.js';
import type { EdgeHub } from '../edge/edge-hub.js';
import { CONFIG_BYTES_LIMIT, decode, fitSamples, MATCHED_SHOTS, MAX_SAMPLES_PER_EMPLOYEE, pickDiverse, SAMPLE_BYTES_BUDGET } from './face-groups.js';
import { loadOrg } from './org.js';

export const FACE_MODEL = 'sface-2021dec';
/** Keeps one config message within the socket's payload limit. */
const MAX_TEMPLATES = 6000;

export class WorkforceConfigService {
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly deps: {
      db: Db;
      devices: DeviceService;
      edge: EdgeHub;
      cipher: CredentialCipher;
      log: FastifyBaseLogger;
      faceAllowed: boolean;
      /** Recognition is on for the site but its edge cannot do it. */
      onFaceUnavailable?: (siteId: string, reason: string) => Promise<void>;
      debounceMs?: number;
    },
  ) {}

  async build(siteId: string): Promise<WorkforceConfig> {
    const { db } = this.deps;
    const site = (await db.query('SELECT s.wf_branch_id AS branch_id, b.org_id FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id WHERE s.id = $1', [siteId])).rows[0];
    if (!site) return { cameras: [], face: null };
    const org = await loadOrg(db, site.org_id);
    const settings = org.branches.get(site.branch_id)!.settings;
    const { rows } = await db.query(
      `SELECT c.camera_id, c.mode, c.line, c.fps, c.frame_width, c.cooldown_sec, c.min_person_score,
              cam.device_id, cam.channel, cam.main_profile_token, cam.sub_profile_token
       FROM wf_camera_configs c JOIN cameras cam ON cam.id = c.camera_id JOIN devices d ON d.id = cam.device_id
       WHERE d.site_id = $1 AND c.org_id = $2 AND c.enabled AND cam.enabled ORDER BY cam.device_id, cam.channel`,
      [siteId, site.org_id],
    );
    const cameras: WorkforceCameraConfig[] = [];
    for (const r of rows) {
      // Faces need pixels: the main stream is preferred here (rule analytics uses the sub stream).
      const profileToken: string | null = r.main_profile_token ?? r.sub_profile_token;
      if (!profileToken) continue;
      const { ref } = await this.deps.devices.ref(r.device_id);
      cameras.push({
        cameraId: r.camera_id,
        channel: r.channel,
        ref,
        profileToken,
        mode: r.mode,
        line: r.line ?? null,
        fps: r.fps,
        frameWidth: r.frame_width,
        cooldownSec: r.cooldown_sec,
        minPersonScore: r.min_person_score,
      });
    }

    let face: WorkforceConfig['face'] = null;
    if (this.deps.faceAllowed && settings.faceRecognition && cameras.length) {
      face = {
        model: FACE_MODEL,
        acceptThreshold: settings.acceptThreshold,
        reviewThreshold: Math.min(settings.reviewThreshold, settings.acceptThreshold),
        margin: settings.matchMargin,
        minVotes: settings.minVotes,
        minFacePx: settings.minFacePx,
        minSharpness: settings.minSharpness,
        templates: await this.templates(site.org_id, site.branch_id, siteId),
      };
      // Whatever room is left in one edge message (cameras, templates) is shared out to camera samples.
      const used = JSON.stringify({ cameras, face }).length;
      face.samples = await this.samples(site.org_id, site.branch_id, siteId, CONFIG_BYTES_LIMIT - used);
    }
    // Capturing faces of unidentified people is a separate opt-in on top of recognition.
    const capture = face && settings.captureUnknownFaces ? { maxShots: settings.unknownFaceShots, matchedShots: MATCHED_SHOTS } : null;
    return { cameras, face, capture };
  }

  private async templates(orgId: string, branchId: string, siteId: string): Promise<FaceTemplate[]> {
    const { rows } = await this.deps.db.query(
      `SELECT t.employee_id, t.vector_enc FROM wf_face_templates t
       JOIN wf_employees e ON e.id = t.employee_id
       JOIN wf_consents c ON c.id = t.consent_id AND c.withdrawn_at IS NULL
       WHERE e.org_id = $1 AND (e.branch_id = $2 OR e.site_id = $3) AND e.status = 'active' AND e.attendance_method = 'face' AND t.model = $4
       ORDER BY (e.site_id = $3) DESC NULLS LAST, e.id LIMIT $5`,
      [orgId, branchId, siteId, FACE_MODEL, MAX_TEMPLATES + 1],
    );
    if (rows.length > MAX_TEMPLATES) this.deps.log.warn({ siteId, limit: MAX_TEMPLATES }, 'more face templates than one edge can hold; some employees will not be recognised');
    const out: FaceTemplate[] = [];
    for (const r of rows.slice(0, MAX_TEMPLATES)) {
      try {
        out.push({ employeeId: r.employee_id, vector: this.deps.cipher.decrypt(r.vector_enc) });
      } catch {
        this.deps.log.warn({ employeeId: r.employee_id }, 'face template cannot be decrypted (key changed?)');
      }
    }
    return out;
  }

  /**
   * Confirmed camera samples of the employees this site recognises (same rules as templates, minus the photo
   * template): a varied set of at most MAX_SAMPLES_PER_EMPLOYEE each, MAX_SAMPLES_TOTAL in all.
   */
  private async samples(orgId: string, branchId: string, siteId: string, budgetBytes: number): Promise<FaceTemplate[]> {
    const { rows } = await this.deps.db.query(
      `SELECT s.id, s.employee_id, s.vector_enc, s.quality FROM wf_face_samples s
       JOIN wf_employees e ON e.id = s.employee_id
       WHERE e.org_id = $1 AND (e.branch_id = $2 OR e.site_id = $3) AND e.status = 'active' AND e.attendance_method = 'face'
         AND s.status = 'confirmed' AND s.model = $4 AND s.vector_enc IS NOT NULL
         AND EXISTS (SELECT 1 FROM wf_consents c WHERE c.employee_id = e.id AND c.withdrawn_at IS NULL)
       ORDER BY (e.site_id = $3) DESC NULLS LAST, e.id, s.quality DESC, s.captured_at DESC`,
      [orgId, branchId, siteId, FACE_MODEL],
    );
    const byEmployee = new Map<string, { id: string; vector: Float32Array; quality: number; enc: string }[]>();
    for (const r of rows) {
      let plain: string;
      try {
        plain = this.deps.cipher.decrypt(r.vector_enc);
      } catch {
        continue;
      }
      const list = byEmployee.get(r.employee_id) ?? [];
      list.push({ id: r.id, vector: decode(plain), quality: r.quality, enc: plain });
      byEmployee.set(r.employee_id, list);
    }
    const per: [string, string[]][] = [];
    for (const [employeeId, items] of byEmployee) {
      const keep = pickDiverse(items, MAX_SAMPLES_PER_EMPLOYEE);
      const enc = new Map(items.map((it) => [it.id, it.enc]));
      per.push([employeeId, keep.map((id) => enc.get(id)!)]);
    }
    const out = fitSamples(per, Math.min(SAMPLE_BYTES_BUDGET, budgetBytes));
    const offered = per.reduce((n, [, v]) => n + v.length, 0);
    if (out.length < offered) this.deps.log.warn({ siteId, sent: out.length, offered }, 'more face samples than one edge config can carry; each employee keeps their best');
    return out;
  }

  private async saveStatus(siteId: string, status: Partial<WorkforceStatus>): Promise<void> {
    await this.deps.db.query('INSERT INTO wf_edge_health (site_id, status) VALUES ($1, $2) ON CONFLICT (site_id) DO UPDATE SET status = EXCLUDED.status', [siteId, JSON.stringify(status)]);
  }

  async push(siteId: string): Promise<void> {
    if (!this.deps.edge.isOnline(siteId)) return;
    try {
      const config = await this.build(siteId);
      const status = await this.deps.edge.setWorkforceConfig(siteId, config);
      const sent = (config.face?.templates.length ?? 0) + (config.face?.samples?.length ?? 0);
      if (sent) {
        await audit(this.deps.db, { action: 'wf.templates_sent', target: siteId, detail: { count: sent } });
      }
      await this.saveStatus(siteId, status);
      if (config.face && status.faceReason) await this.deps.onFaceUnavailable?.(siteId, status.faceReason);
    } catch (err) {
      // Never include the config (credentials, templates) in logs.
      const message = (err as Error).message.slice(0, 200);
      this.deps.log.info({ siteId, err: message }, 'edge workforce config not delivered');
      await this.saveStatus(siteId, { enabled: false, reason: message }).catch(() => undefined);
    }
  }

  schedule(siteId: string): void {
    clearTimeout(this.timers.get(siteId));
    const t = setTimeout(() => {
      this.timers.delete(siteId);
      void this.push(siteId);
    }, this.deps.debounceMs ?? 300);
    t.unref();
    this.timers.set(siteId, t);
  }

  async scheduleOrg(orgId: string): Promise<void> {
    const { rows } = await this.deps.db.query('SELECT s.id FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id WHERE b.org_id = $1 AND s.mode = $2', [orgId, 'edge']);
    for (const r of rows) this.schedule(r.id);
  }

  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
