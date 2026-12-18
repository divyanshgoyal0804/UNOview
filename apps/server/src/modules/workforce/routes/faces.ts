/** Faces learnt from the cameras: unnamed groups for an admin to name, split, merge or delete, and employees' samples. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../../context.js';
import { parse } from '../../../http.js';
import { branchScope } from '../access.js';
import { loadOrg } from '../org.js';
import { auth, base, guard, idParam, log } from './common.js';

export async function workforceFaceRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const faces = ctx.workforce.faceLearning;

  /** The organisation's face model and the progress of recomputing stored fingerprints after a switch. */
  app.get(`${base}/faces/model-status`, auth, async (req) => {
    const access = await guard(ctx, req, 'config.manage');
    const org = await loadOrg(ctx.db, access.orgId);
    return { model: org.settings.faceModel, edges: await ctx.workforce.faceReembed.edges(access.orgId), reembed: await ctx.workforce.faceReembed.status(access.orgId) };
  });

  app.get(`${base}/faces/groups`, auth, async (req) => {
    const access = await guard(ctx, req, 'events.review');
    const q = parse(z.object({ branchId: z.guid().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0), labelled: z.enum(['all', 'labelled', 'unlabelled']).default('unlabelled') }), req.query);
    return faces.groups(access, { branchIds: branchScope(access, q.branchId), limit: q.limit, offset: q.offset, labelled: q.labelled });
  });

  app.get(`${base}/faces/groups/:id`, auth, async (req) => {
    const access = await guard(ctx, req, 'events.review');
    return faces.group(access, idParam(req));
  });

  app.post(`${base}/faces/groups/:id/assign`, auth, async (req) => {
    const access = await guard(ctx, req, 'events.review');
    const id = idParam(req);
    const { employeeId } = parse(z.object({ employeeId: z.guid() }), req.body);
    const result = await faces.assign(access, id, employeeId);
    await log(ctx, req, access, 'face_group_named', id, { employeeId, samples: result.samples });
    return { ok: true, ...result };
  });

  app.post(`${base}/faces/groups/:id/split`, auth, async (req) => {
    const access = await guard(ctx, req, 'events.review');
    const id = idParam(req);
    const { sampleIds } = parse(z.object({ sampleIds: z.array(z.guid()).min(1).max(500) }), req.body);
    const result = await faces.split(access, id, sampleIds, access.user.id);
    await log(ctx, req, access, 'face_group_split', id, { moved: sampleIds.length, groupId: result.groupId });
    return { ok: true, ...result };
  });

  app.post(`${base}/faces/groups/:id/merge`, auth, async (req) => {
    const access = await guard(ctx, req, 'events.review');
    const id = idParam(req);
    const { groupIds } = parse(z.object({ groupIds: z.array(z.guid()).min(1).max(50) }), req.body);
    await faces.merge(access, id, groupIds);
    await log(ctx, req, access, 'face_group_merged', id, { groupIds });
    return { ok: true };
  });

  app.post(`${base}/faces/groups/:id/label`, auth, async (req) => {
    const access = await guard(ctx, req, 'events.review');
    const id = idParam(req);
    const input = parse(z.object({ label: z.string().trim().min(1).max(80), kind: z.enum(['visitor', 'contractor', 'other']) }), req.body);
    await faces.label(access, id, input, access.user.id);
    await log(ctx, req, access, 'face_group_labelled', id, { label: input.label, kind: input.kind });
    return { ok: true };
  });

  app.delete(`${base}/faces/groups/:id/label`, auth, async (req) => {
    const access = await guard(ctx, req, 'events.review');
    const id = idParam(req);
    await faces.label(access, id, null, access.user.id);
    await log(ctx, req, access, 'face_group_unlabelled', id);
    return { ok: true };
  });

  app.delete(`${base}/faces/groups/:id`, auth, async (req) => {
    const access = await guard(ctx, req, 'events.review');
    const id = idParam(req);
    const deleted = await faces.deleteGroup(access, id);
    await log(ctx, req, access, 'face_group_deleted', id, { deleted });
    return { ok: true, deleted };
  });

  /** One face crop. Every view is written to the audit log. */
  app.get(`${base}/faces/samples/:id/image`, auth, async (req, reply) => {
    const access = await guard(ctx, req, 'events.review');
    const id = idParam(req);
    const jpeg = await faces.sampleImage(access, id);
    await log(ctx, req, access, 'face_sample_view', id);
    return reply.header('Content-Type', 'image/jpeg').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').send(jpeg);
  });

  for (const [action, status] of [['confirm', 'confirmed'], ['reject', 'rejected']] as const) {
    app.post(`${base}/faces/samples/:id/${action}`, auth, async (req) => {
      const access = await guard(ctx, req, 'events.review');
      const id = idParam(req);
      await faces.setSampleStatus(access, id, status);
      await log(ctx, req, access, `face_sample_${status}`, id);
      return { ok: true };
    });
  }

  app.get(`${base}/employees/:id/face-samples`, auth, async (req) => {
    const access = await guard(ctx, req, 'events.review');
    return faces.employeeSamples(access, idParam(req));
  });
}
