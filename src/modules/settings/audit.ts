import type { FastifyInstance } from 'fastify';
import { sendCsv } from '../../utils/csv.js';
import { listForExport, listQuerySchema, runList, type ListQuery } from '../../utils/lists.js';
import * as s from '../../utils/schema.js';

const item = s.obj({ id: s.out.s, action: s.out.s, entity: s.out.s, entityId: s.out.s, summary: s.out.s, fields: s.out.strings, actorId: s.out.s, actorName: s.out.s, createdAt: s.out.s });

/** Read-only by design: there is no endpoint that edits or removes audit entries. */
export async function auditRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { config: { perm: 'audit.read' }, schema: { querystring: listQuerySchema('auditLogs'), response: s.okList(item) } },
    async (req) => s.sendList(await runList('auditLogs', req.query as ListQuery)));

  app.get('/export', { config: { perm: 'audit.read', export: true }, schema: { querystring: listQuerySchema('auditLogs') } }, async (req, reply) =>
    sendCsv(reply, 'audit-log', [
      ['When', (a) => a.createdAt], ['Who', (a) => a.actorName], ['Action', (a) => a.action], ['Area', (a) => a.entity], ['Summary', (a) => a.summary], ['Changed fields', (a) => a.fields?.join(' ')],
    ], await listForExport('auditLogs', req.query as ListQuery)));
}
