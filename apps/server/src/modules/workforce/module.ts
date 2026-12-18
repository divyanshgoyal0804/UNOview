/** Wires the workforce services together. */
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config.js';
import type { Db } from '../../db/db.js';
import { CredentialCipher } from '../../lib/crypto.js';
import type { DeviceService } from '../devices/device-service.js';
import type { EdgeHub } from '../edge/edge-hub.js';
import type { PushService } from '../push/push-service.js';
import { AttendanceService } from './attendance-service.js';
import { BiometricService } from './biometric-service.js';
import { WorkforceConfigService } from './config-service.js';
import { EmployeeService } from './employee-service.js';
import { FaceLearningService } from './face-learning-service.js';
import { FaceReembedService } from './face-reembed-service.js';
import { IngestService } from './ingest-service.js';
import { WorkforceJobs } from './jobs.js';
import { SmtpMailer, type Mailer } from './mailer.js';
import { NotifyService } from './notify-service.js';
import { OccupancyService } from './occupancy-service.js';
import { ReportService } from './report-service.js';
import { localDate } from './time.js';
import { VisitorService } from './visitor-service.js';

export function createWorkforce(deps: {
  db: Db;
  config: AppConfig;
  devices: DeviceService;
  edge: EdgeHub;
  push: PushService;
  log: FastifyBaseLogger;
  mailer?: Mailer | undefined;
  now?: (() => Date) | undefined;
}) {
  const { db, config, edge, log } = deps;
  const now = deps.now ?? (() => new Date());
  const biometricKey = config.BIOMETRIC_ENCRYPTION_KEY || config.CREDENTIAL_ENCRYPTION_KEY;
  const cipher = new CredentialCipher(biometricKey, config.BIOMETRIC_ENCRYPTION_KEY ? config.BIOMETRIC_ENCRYPTION_KEY_PREVIOUS : config.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS);
  const faceAllowed = config.WORKFORCE_FACE_RECOGNITION;
  const mailer = deps.mailer ?? (config.SMTP_URL ? new SmtpMailer(config.SMTP_URL, config.SMTP_FROM) : undefined);

  const attendance = new AttendanceService(db, now);
  const occupancy = new OccupancyService(db, now);
  const reports = new ReportService(db, attendance, occupancy, now);
  const notify = new NotifyService({ db, push: deps.push, log, mailer });
  const configService = new WorkforceConfigService({
    db,
    devices: deps.devices,
    edge,
    cipher,
    log,
    faceAllowed,
    onFaceUnavailable: async (siteId, reason) => {
      const site = (await db.query('SELECT s.name, s.wf_branch_id AS branch_id, b.org_id FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id WHERE s.id = $1', [siteId])).rows[0];
      if (!site) return;
      await notify.notify({ orgId: site.org_id, branchId: site.branch_id, type: 'aiFailure', severity: 'critical', title: 'Face recognition unavailable', body: `${site.name}: ${reason}`, dedupeKey: `face:${siteId}:${Math.floor(now().getTime() / 86_400_000)}` });
    },
  });
  const biometrics = new BiometricService({ db, edge, cipher, config: configService, faceAllowed });
  const ingest = new IngestService({ db, attendance, biometrics, occupancy, notify, log, now });
  const faceLearning = new FaceLearningService({ db, cipher, biometrics, config: configService, ingest, log, now });
  const faceReembed = new FaceReembedService({ db, cipher, edge, config: configService, faceLearning, faceAllowed, log });
  const jobs = new WorkforceJobs({ db, attendance, occupancy, reports, notify, log, now, faceLearning, faceReembed });

  const visitors = new VisitorService(db, now);
  const employees = new EmployeeService(db, () => localDate(now(), config.SITE_TIMEZONE));
  return { attendance, occupancy, reports, notify, config: configService, biometrics, ingest, faceLearning, faceReembed, jobs, visitors, employees, faceAllowed, emailEnabled: Boolean(mailer), now };
}

export type Workforce = ReturnType<typeof createWorkforce>;
