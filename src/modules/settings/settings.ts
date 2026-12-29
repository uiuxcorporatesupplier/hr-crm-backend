import type { FastifyInstance } from 'fastify';
import { AggregateField, FieldValue } from 'firebase-admin/firestore';
import { COLLECTIONS, OPEN_STAGES } from '../../config/constants.js';
import { db } from '../../config/firebase.js';
import type { CompanySettings } from '../../types/index.js';
import { CACHE, invalidate, invalidateCrm, invalidateHrms } from '../../utils/cache.js';
import { dateIn, isTimeZone } from '../../utils/dates.js';
import { badRequest, conflict } from '../../utils/errors.js';
import { audit, createdMeta, encode, getRecord, toRecord, updatedMeta } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import { viewWhere } from '../crm/activities.js';
import { monthRange } from '../crm/dashboard.js';
import { getSettings, settingsRef } from './service.js';

const allowance = { type: 'number', minimum: 0, maximum: 366, multipleOf: 1 };
const fields: s.Props = {
  companyName: s.text(120), email: s.optEmail, phone: s.optText(30), address: s.optText(500),
  currency: { type: 'string', pattern: '^[A-Z]{3}$' }, timezone: s.text(60),
  workingDays: { type: 'array', items: s.int(0, 6), minItems: 1, uniqueItems: true },
  officeStart: s.time, officeEnd: s.time, graceMinutes: s.int(0, 240), halfDayMinutes: s.int(30, 720),
  leaveAllowances: s.body({ casual: allowance, sick: allowance, paid: allowance }, ['casual', 'sick', 'paid']),
};
export const settingsOutput = s.obj({
  ...s.asOutput(fields), workingDays: s.out.numbers, leaveAllowances: s.obj({ casual: s.out.n, sick: s.out.n, paid: s.out.n }) as never,
});

export async function settingsRoutes(app: FastifyInstance): Promise<void> {
  // The login page shows the company name and logo, nothing else.
  app.get('/public', { config: { public: true }, schema: { response: s.ok(s.obj({ companyName: s.out.s, logo: s.out.ns })) } }, async () => {
    const [{ companyName }, branding] = await Promise.all([getSettings(), db().collection('settings').doc('branding').get()]);
    return s.send({ companyName, logo: branding.data()?.logo ?? null });
  });

  app.patch('/', { config: { perm: 'company.manage' }, schema: { body: s.patch(fields), response: s.ok(settingsOutput) } }, async (req) => {
    const b = req.body as Partial<CompanySettings>;
    if (b.timezone && !isTimeZone(b.timezone)) throw badRequest('Choose a valid timezone.');
    if (b.currency && !Intl.supportedValuesOf('currency').includes(b.currency)) throw badRequest('Choose a valid currency.');
    const merged = { ...(await getSettings()), ...b };
    if (merged.officeEnd <= merged.officeStart) throw badRequest('Office closing time must be after the opening time.');
    const batch = db().batch();
    batch.set(settingsRef(), { ...encode(b), ...updatedMeta(req.user) }, { merge: true });
    audit(batch, req.user, { action: 'update', entity: 'settings', entityId: 'company', summary: 'Updated company settings', fields: Object.keys(b) });
    await batch.commit();
    await Promise.all([invalidate(CACHE.settings), invalidateHrms(), invalidateCrm()]);
    return s.send(await getSettings());
  });

  app.put('/logo', {
    config: { perm: 'company.manage' },
    schema: { body: s.body({ logo: { type: ['string', 'null'], maxLength: 280_000, pattern: '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$' } }, ['logo']), response: s.ok(s.obj({ logo: s.out.ns })) },
  }, async (req) => {
    const { logo } = req.body as { logo: string | null };
    const batch = db().batch();
    batch.set(db().collection('settings').doc('branding'), { logo, ...updatedMeta(req.user) });
    audit(batch, req.user, { action: 'update', entity: 'settings', entityId: 'branding', summary: logo ? 'Changed the company logo' : 'Removed the company logo' });
    await batch.commit();
    return s.send({ logo });
  });

  for (const [collection, label, field] of [['departments', 'Department', 'departmentId'], ['designations', 'Designation', 'designationId']] as const) {
    const col = () => db().collection(collection);
    const nameFree = async (name: string, exceptId?: string) => {
      const same = await col().where('nameKey', '==', name.trim().toLowerCase()).get();
      if (same.docs.some((d) => d.id !== exceptId && !d.data().archivedAt)) throw conflict(`${label} "${name.trim()}" already exists.`);
    };
    const nameBody = s.body({ name: s.text(80) }, ['name']);
    // HR adds these while adding an employee; renaming and removing stay with the owner.
    app.post(`/${collection}`, { config: { perm: 'employees.manage' }, schema: { body: nameBody, response: s.okId } }, async (req) => {
      const name = (req.body as { name: string }).name.trim();
      await nameFree(name);
      const ref = col().doc();
      const batch = db().batch();
      batch.create(ref, { name, nameKey: name.toLowerCase(), archivedAt: null, ...createdMeta(req.user) });
      audit(batch, req.user, { action: 'create', entity: collection, entityId: ref.id, summary: `Added ${label.toLowerCase()} ${name}` });
      await batch.commit();
      return s.send({ id: ref.id });
    });
    app.patch(`/${collection}/:id`, { config: { perm: 'company.manage' }, schema: { params: s.idParams, body: nameBody, response: s.okId } }, async (req) => {
      const { id } = req.params as { id: string };
      const name = (req.body as { name: string }).name.trim();
      await getRecord(collection, id, label);
      await nameFree(name, id);
      const batch = db().batch();
      batch.update(col().doc(id), { name, nameKey: name.toLowerCase(), ...updatedMeta(req.user) });
      audit(batch, req.user, { action: 'update', entity: collection, entityId: id, summary: `Renamed ${label.toLowerCase()} to ${name}` });
      await batch.commit();
      return s.send({ id });
    });
    app.delete(`/${collection}/:id`, { config: { perm: 'company.manage' }, schema: { params: s.idParams, response: s.okId } }, async (req) => {
      const { id } = req.params as { id: string };
      const current = await getRecord(collection, id, label);
      const used = await db().collection('employees').where(field, '==', id).where('archived', '==', false).limit(1).get();
      if (!used.empty) throw conflict(`${label} "${current.name}" is still assigned to employees.`);
      const batch = db().batch();
      batch.update(col().doc(id), { archivedAt: FieldValue.serverTimestamp(), ...updatedMeta(req.user) });
      audit(batch, req.user, { action: 'archive', entity: collection, entityId: id, summary: `Removed ${label.toLowerCase()} ${current.name}` });
      await batch.commit();
      return s.send({ id });
    });
  }

  app.get('/overview', {
    config: { perm: 'company.manage' },
    schema: { response: s.ok(s.obj({ employees: s.out.n, activeCustomers: s.out.n, pendingTasks: s.out.n, upcomingFollowUps: s.out.n, openDeals: s.out.n, wonThisMonth: s.out.n })) },
  }, async () => {
    const live = (c: string) => db().collection(c).where('archived', '==', false);
    const count = async (q: FirebaseFirestore.Query) => (await q.count().get()).data().count;
    const [from, to] = await monthRange(dateIn((await getSettings()).timezone).slice(0, 7));
    let followUps: FirebaseFirestore.Query = live('activities');
    for (const [f, op, v] of await viewWhere('upcoming')) followUps = followUps.where(f, op, v);
    const [employees, activeCustomers, pendingTasks, upcomingFollowUps, openDeals, won] = await Promise.all([
      count(live('employees').where('status', '==', 'active')), count(live('customers').where('status', '==', 'active')), count(live('tasks').where('status', 'in', ['pending', 'in_progress'])), count(followUps),
      count(live('deals').where('stage', 'in', [...OPEN_STAGES])),
      live('deals').where('stage', '==', 'won').where('closedAt', '>=', from).where('closedAt', '<', to).aggregate({ value: AggregateField.sum('value') }).get(),
    ]);
    return s.send({ employees, activeCustomers, pendingTasks, upcomingFollowUps, openDeals, wonThisMonth: won.data().value });
  });

  // Complete company data as one JSON file. Streamed collection by collection to keep memory flat.
  app.get('/export', { config: { perm: 'data.export', export: true } }, async (req, reply) => {
    const batch = db().batch();
    audit(batch, req.user, { action: 'export', entity: 'settings', entityId: 'all', summary: 'Exported all company data (JSON)' });
    await batch.commit();
    async function* chunks() {
      yield `{"exportedAt":"${new Date().toISOString()}"`;
      for (const name of COLLECTIONS) {
        // File contents would make this export huge. They are in the backup, and can be downloaded one by one.
        if (name === 'candidateDocumentParts') continue;
        yield `,"${name}":[`;
        let first = true;
        for await (const doc of db().collection(name).stream() as AsyncIterable<unknown>) {
          const { searchTokens: _s, ...record } = toRecord(doc as never);
          yield `${first ? '' : ','}${JSON.stringify(record)}`;
          first = false;
        }
        yield ']';
      }
      yield '}';
    }
    const { Readable } = await import('node:stream');
    return reply.header('content-type', 'application/json; charset=utf-8').header('content-disposition', 'attachment; filename="company-data.json"').send(Readable.from(chunks()));
  });
}
