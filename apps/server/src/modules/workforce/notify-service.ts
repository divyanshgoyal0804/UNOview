/**
 * Workforce notifications: stored in-app records (deduplicated by key), then Web Push to the members whose
 * role covers the subject, and e-mail for critical items. Kept apart from camera alerts because they name people.
 */
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../db/db.js';
import type { PushService } from '../push/push-service.js';
import type { Access, WfRole } from './access.js';
import type { Mailer } from './mailer.js';
import { loadOrg } from './org.js';
import type { AlertType } from './settings.js';

export type NotificationType = AlertType | 'dailySummary';
export type Severity = 'info' | 'warning' | 'critical';

const AUDIENCE: Record<NotificationType, WfRole[]> = {
  lateArrival: ['org_admin', 'hr_admin', 'branch_manager'],
  missingCheckout: ['org_admin', 'hr_admin', 'branch_manager'],
  unknownVisitor: ['org_admin', 'security_manager', 'security_guard'],
  visitorOverstay: ['org_admin', 'security_manager', 'security_guard'],
  restrictedZone: ['org_admin', 'security_manager'],
  occupancyLimit: ['org_admin', 'security_manager', 'security_guard'],
  offHoursEntry: ['org_admin', 'security_manager'],
  cameraOffline: ['org_admin', 'security_manager'],
  edgeOffline: ['org_admin', 'security_manager'],
  aiFailure: ['org_admin', 'security_manager'],
  processingFailure: ['org_admin'],
  dailySummary: ['org_admin', 'hr_admin', 'branch_manager', 'security_manager'],
};

export interface NotifyInput {
  orgId: string;
  branchId: string | null;
  type: NotificationType;
  severity: Severity;
  title: string;
  body: string;
  /** The same key is only ever notified once per organisation. */
  dedupeKey: string;
  /** Extra e-mail recipients and attachment (daily summary). */
  email?: { attachments?: { filename: string; content: string }[] };
}

export class NotifyService {
  constructor(
    private readonly deps: { db: Db; push: PushService; log: FastifyBaseLogger; mailer?: Mailer | undefined },
  ) {}

  /** Returns true when a new notification was created. Never throws: notification must not break processing. */
  async notify(input: NotifyInput): Promise<boolean> {
    const { db, log } = this.deps;
    try {
      const org = await loadOrg(db, input.orgId);
      const settings = (input.branchId && org.branches.get(input.branchId)?.settings) || org.settings;
      if (input.type !== 'dailySummary' && !settings.alerts[input.type]) return false;
      const { rows } = await db.query(
        `INSERT INTO wf_notifications (org_id, branch_id, type, severity, title, body, dedupe_key) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (org_id, dedupe_key) DO NOTHING RETURNING id, created_at`,
        [input.orgId, input.branchId, input.type, input.severity, input.title.slice(0, 200), input.body.slice(0, 2000), input.dedupeKey.slice(0, 200)],
      );
      if (!rows[0]) return false;

      const members = await db.query(
        `SELECT user_id FROM wf_members WHERE org_id = $1 AND role = ANY($2::text[])
           AND ($3::uuid IS NULL OR branch_ids IS NULL OR $3::uuid = ANY(branch_ids) OR role = 'org_admin')
           AND ($3::uuid IS NOT NULL OR branch_ids IS NULL OR role = 'org_admin')`,
        [input.orgId, AUDIENCE[input.type], input.branchId],
      );
      void this.deps.push
        .sendToUsers(members.rows.map((r) => r.user_id), {
          title: input.title.slice(0, 120),
          // Names stay out of lock-screen text for people-related alerts.
          body: input.type === 'lateArrival' || input.type === 'missingCheckout' ? 'Open UNOview for details.' : input.body.slice(0, 200),
          severity: input.severity,
          tag: rows[0].id,
          url: '/workforce',
        })
        .catch((err) => log.warn({ err: (err as Error).message }, 'workforce push failed'));

      if (this.deps.mailer && settings.summaryEmails.length && (input.type === 'dailySummary' || input.severity === 'critical')) {
        void this.deps.mailer
          .send({ to: settings.summaryEmails, subject: input.title, text: input.body, ...(input.email?.attachments && { attachments: input.email.attachments }) })
          .catch((err) => log.warn({ err: (err as Error).message }, 'workforce e-mail failed'));
      }
      return true;
    } catch (err) {
      log.warn({ err: (err as Error).message, type: input.type }, 'workforce notification failed');
      return false;
    }
  }

  private visible(access: Access): { where: string; params: unknown[] } {
    const types = (Object.keys(AUDIENCE) as NotificationType[]).filter((t) => AUDIENCE[t].includes(access.role));
    return {
      where: 'n.org_id = $1 AND n.type = ANY($2::text[]) AND ($3::uuid[] IS NULL OR n.branch_id = ANY($3::uuid[]))',
      params: [access.orgId, types, access.branchIds],
    };
  }

  async list(access: Access, limit = 100) {
    const v = this.visible(access);
    const { rows } = await this.deps.db.query(
      `SELECT n.id, n.branch_id, n.type, n.severity, n.title, n.body, n.created_at, (r.user_id IS NOT NULL) AS read
       FROM wf_notifications n LEFT JOIN wf_notification_reads r ON r.notification_id = n.id AND r.user_id = $4
       WHERE ${v.where} ORDER BY n.created_at DESC LIMIT $5`,
      [...v.params, access.user.id, limit],
    );
    return rows.map((r) => ({ id: r.id, branchId: r.branch_id, type: r.type, severity: r.severity, title: r.title, body: r.body, createdAt: r.created_at.toISOString(), read: r.read }));
  }

  async markAllRead(access: Access): Promise<void> {
    const v = this.visible(access);
    await this.deps.db.query(
      `INSERT INTO wf_notification_reads (notification_id, user_id) SELECT n.id, $4 FROM wf_notifications n WHERE ${v.where} ON CONFLICT DO NOTHING`,
      [...v.params, access.user.id],
    );
  }
}
