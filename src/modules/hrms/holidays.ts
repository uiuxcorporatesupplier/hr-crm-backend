import type { FastifyInstance } from 'fastify';
import { db } from '../../config/firebase.js';
import { invalidateHrms } from '../../utils/cache.js';
import { dateToTs } from '../../utils/dates.js';
import { conflict } from '../../utils/errors.js';
import { audit, createdMeta, encode, getRecord, toRecord } from '../../utils/records.js';
import * as s from '../../utils/schema.js';

const fields: s.Props = { name: s.text(120), date: s.date, description: s.optText(500) };
const item = s.obj({ ...s.META, ...s.asOutput(fields) });
const col = () => db().collection('holidays');

/** The date is the document id: one holiday per date, and attendance can look it up directly. */
export async function holidayRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { config: { perm: 'hrms.access' }, schema: { querystring: s.query({ year: { type: 'string', pattern: '^20\\d{2}$' } }, ['year']), response: s.ok(s.arr(item)) } }, async (req) => {
    const { year } = req.query as { year: string };
    const snap = await col().where('date', '>=', dateToTs(`${year}-01-01`)).where('date', '<=', dateToTs(`${year}-12-31`)).orderBy('date').get();
    return s.send(snap.docs.map(toRecord));
  });

  app.post('/', { config: { perm: 'holidays.manage' }, schema: { body: s.body(fields, ['name', 'date']), response: s.okId } }, async (req) => {
    const b = req.body as { name: string; date: string };
    await db().runTransaction(async (tx) => {
      if ((await tx.get(col().doc(b.date))).exists) throw conflict('There is already a holiday on this date.');
      tx.create(col().doc(b.date), { description: null, ...encode(b), ...createdMeta(req.user) });
      audit(tx, req.user, { action: 'create', entity: 'holidays', entityId: b.date, summary: `Added holiday ${b.name.trim()} on ${b.date}` });
    });
    await invalidateHrms();
    return s.send({ id: b.date });
  });

  app.patch('/:id', { config: { perm: 'holidays.manage' }, schema: { params: s.idParams, body: s.patch(fields), response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    const input = encode(req.body as object);
    const target = (req.body as { date?: string }).date ?? id;
    await db().runTransaction(async (tx) => {
      const current = await getRecord('holidays', id, 'Holiday', tx);
      if (target !== id && (await tx.get(col().doc(target))).exists) throw conflict('There is already a holiday on this date.');
      const data = { name: current.name, description: current.description ?? null, ...input, date: dateToTs(target), ...createdMeta(req.user) };
      if (target !== id) tx.delete(col().doc(id));
      tx.set(col().doc(target), data);
      audit(tx, req.user, { action: 'update', entity: 'holidays', entityId: target, summary: `Updated holiday ${data.name} on ${target}` });
    });
    await invalidateHrms();
    return s.send({ id: target });
  });

  app.delete('/:id', { config: { perm: 'holidays.manage' }, schema: { params: s.idParams, response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    const current = await getRecord('holidays', id, 'Holiday');
    const batch = db().batch();
    batch.delete(col().doc(id));
    audit(batch, req.user, { action: 'delete', entity: 'holidays', entityId: id, summary: `Removed holiday ${current.name} on ${id}` });
    await batch.commit();
    await invalidateHrms();
    return s.send({ id });
  });
}
