import type { FastifyInstance } from 'fastify';
import { AggregateField, FieldValue, type DocumentData } from 'firebase-admin/firestore';
import { DEAL_STAGES, OPEN_STAGES } from '../../config/constants.js';
import { db } from '../../config/firebase.js';
import { assertCrmAccess, crmScope } from '../../middleware/access.js';
import type { CurrentUser } from '../../types/index.js';
import { invalidateCrm } from '../../utils/cache.js';
import { major, sendCsv } from '../../utils/csv.js';
import { badRequest, conflict } from '../../utils/errors.js';
import { listForExport, listQuerySchema, runList, type ListQuery } from '../../utils/lists.js';
import { audit, createdMeta, encode, getRecord, notify, toRecord, updatedMeta } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import { searchTokens } from '../../utils/search.js';
import { archiveRoutes } from '../archive.js';
import { getSettings } from '../settings/service.js';
import { getOwned, resolveAssignee } from './shared.js';

const fields: s.Props = {
  title: s.text(200), customerId: s.optId, leadId: s.optId, value: s.money, expectedCloseDate: s.optDate, assignedTo: s.id, service: s.optText(160), notes: s.optText(4000),
};
const item = s.obj({ ...s.META, ...s.ARCHIVE, ...s.asOutput(fields), relatedName: s.out.s, assignedToName: s.out.s, stage: s.out.s, closedAt: s.out.ns, lostReason: s.out.ns });
const col = () => db().collection('deals');
const isClosed = (stage: string) => stage === 'won' || stage === 'lost';
const BOARD_LIMIT = 100;

/** A deal belongs to exactly one customer or, before conversion, one lead. */
async function resolveParty(user: CurrentUser, b: { customerId?: string | null; leadId?: string | null }) {
  if (Boolean(b.customerId) === Boolean(b.leadId)) throw badRequest('Choose either a customer or a lead for this deal.');
  if (b.customerId) {
    const c = await getOwned(user, 'customers', b.customerId, 'Customer');
    return { customerId: c.id as string, leadId: null, relatedName: c.name as string };
  }
  const l = await getOwned(user, 'leads', b.leadId!, 'Lead');
  if (l.status === 'converted') throw conflict('This lead was converted. Choose the customer instead.');
  return { customerId: null, leadId: l.id as string, relatedName: l.fullName as string };
}

export async function dealRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { config: { perm: 'crm.access' }, schema: { querystring: listQuerySchema('deals'), response: s.okList(item) } },
    async (req) => s.sendList(await runList('deals', req.query as ListQuery, crmScope(req.user))));

  // All open deals plus the most recently closed ones, for the Kanban board.
  app.get('/board', { config: { perm: 'crm.access' }, schema: { response: s.ok(s.arr(s.obj({ stage: s.out.s, total: s.out.n, value: s.out.n, deals: s.arr(item) as never }))) } }, async (req) => {
    const columns = await Promise.all(DEAL_STAGES.map(async (stage) => {
      let q = col().where('archived', '==', false).where('stage', '==', stage);
      for (const [field, op, value] of crmScope(req.user)) q = q.where(field, op, value);
      const [snap, totals] = await Promise.all([q.orderBy('createdAt', 'desc').limit(isClosed(stage) ? 20 : BOARD_LIMIT).get(), q.aggregate({ total: AggregateField.count(), value: AggregateField.sum('value') }).get()]);
      return { stage, total: totals.data().total, value: totals.data().value, deals: snap.docs.map(toRecord) };
    }));
    return s.send(columns);
  });

  app.get('/export', { config: { perm: 'crm.access', export: true }, schema: { querystring: listQuerySchema('deals') } }, async (req, reply) => {
    const [rows, { currency }] = await Promise.all([listForExport('deals', req.query as ListQuery, crmScope(req.user)), getSettings()]);
    return sendCsv(reply, 'deals', [
      ['Title', (d) => d.title], ['Customer / lead', (d) => d.relatedName], [`Value (${currency})`, (d) => major(d.value, currency)], ['Stage', (d) => d.stage], ['Expected close', (d) => d.expectedCloseDate],
      ['Closed at', (d) => d.closedAt], ['Assigned to', (d) => d.assignedToName], ['Service', (d) => d.service], ['Lost reason', (d) => d.lostReason], ['Notes', (d) => d.notes],
    ], rows);
  });

  app.post('/', { config: { perm: 'crm.access' }, schema: { body: s.body({ ...fields, stage: s.oneOf(OPEN_STAGES) }, ['title', 'value']), response: s.okId } }, async (req) => {
    const b = req.body as DocumentData;
    const [party, assignee] = await Promise.all([resolveParty(req.user, b), resolveAssignee(req.user, b.assignedTo)]);
    const ref = col().doc();
    const batch = db().batch();
    batch.create(ref, {
      stage: 'new_opportunity', ...encode(b), ...party, ...assignee, closedAt: null, lostReason: null,
      searchTokens: searchTokens(b.title, party.relatedName), archived: false, archivedAt: null, ...createdMeta(req.user),
    });
    audit(batch, req.user, { action: 'create', entity: 'deals', entityId: ref.id, summary: `Created deal "${b.title.trim()}" for ${party.relatedName}` });
    if (assignee.assignedTo !== req.user.uid) notify(batch, [assignee.assignedTo], { title: 'New deal assigned', body: b.title.trim(), link: '/crm/deals' });
    await batch.commit();
    await invalidateCrm(assignee.assignedTo);
    return s.send({ id: ref.id });
  });

  app.get('/:id', { config: { perm: 'crm.access' }, schema: { params: s.idParams, response: s.ok(item) } },
    async (req) => s.send(await getOwned(req.user, 'deals', (req.params as { id: string }).id, 'Deal')));

  app.patch('/:id', { config: { perm: 'crm.access' }, schema: { params: s.idParams, body: s.patch(fields), response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    const input = encode(req.body as object);
    const existing = await getOwned(req.user, 'deals', id, 'Deal');
    const changesParty = ('customerId' in input && (input.customerId ?? null) !== existing.customerId) || (!existing.customerId && 'leadId' in input && input.leadId !== existing.leadId);
    // Converted deals keep a leadId for history; the customer is what counts from then on.
    const party = changesParty ? await resolveParty(req.user, { customerId: input.customerId, leadId: input.customerId ? null : input.leadId }) : null;
    delete input.customerId; delete input.leadId;
    const assignee = input.assignedTo ? await resolveAssignee(req.user, input.assignedTo) : null;
    await db().runTransaction(async (tx) => {
      const current = await getRecord('deals', id, 'Deal', tx);
      assertCrmAccess(req.user, current, 'Deal');
      const merged: DocumentData = { ...current, ...input, ...party };
      tx.update(col().doc(id), { ...input, ...party, ...assignee, searchTokens: searchTokens(merged.title, merged.relatedName), ...updatedMeta(req.user) });
      audit(tx, req.user, { action: 'update', entity: 'deals', entityId: id, summary: `Updated deal "${merged.title}"`, fields: Object.keys(req.body as object) });
      if (assignee && assignee.assignedTo !== current.assignedTo && assignee.assignedTo !== req.user.uid) notify(tx, [assignee.assignedTo], { title: 'Deal assigned to you', body: merged.title, link: '/crm/deals' });
    });
    await invalidateCrm(existing.assignedTo, assignee?.assignedTo);
    return s.send({ id });
  });

  app.post('/:id/stage', {
    config: { perm: 'crm.access' },
    schema: { params: s.idParams, body: s.body({ stage: s.oneOf(DEAL_STAGES), lostReason: s.optText(500) }, ['stage']), response: s.ok(item) },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const { stage, lostReason } = req.body as { stage: string; lostReason?: string | null };
    if (stage === 'lost' && !lostReason?.trim()) throw badRequest('Enter the reason this deal was lost.');
    const before = await db().runTransaction(async (tx) => {
      const current = await getRecord('deals', id, 'Deal', tx);
      assertCrmAccess(req.user, current, 'Deal');
      if (current.archived) throw conflict('Restore this deal before changing its stage.');
      if (current.stage === stage) return current;
      tx.update(col().doc(id), { stage, closedAt: isClosed(stage) ? FieldValue.serverTimestamp() : null, lostReason: stage === 'lost' ? lostReason!.trim() : null, ...updatedMeta(req.user) });
      audit(tx, req.user, { action: 'stage_change', entity: 'deals', entityId: id, summary: `Moved deal "${current.title}" from ${current.stage} to ${stage}`, fields: ['stage'] });
      return current;
    });
    await invalidateCrm(before.assignedTo);
    return s.send(await getRecord('deals', id, 'Deal'));
  });

  archiveRoutes(app, {
    collection: 'deals', label: 'Deal', perm: 'crm.access', nameOf: (d) => `"${d.title}"`,
    check: (user, d) => assertCrmAccess(user, d, 'Deal'), after: (d) => invalidateCrm(d.assignedTo),
  });
}
