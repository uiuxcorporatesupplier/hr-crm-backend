import type { FastifyInstance } from 'fastify';
import type { DocumentData, Transaction } from 'firebase-admin/firestore';
import { EMPLOYEE_STATUS, EMPLOYMENT_TYPES } from '../../config/constants.js';
import { db } from '../../config/firebase.js';
import { can, employeeScope, requirePermission } from '../../middleware/access.js';
import { invalidateHrms } from '../../utils/cache.js';
import { major, sendCsv } from '../../utils/csv.js';
import { badRequest, conflict } from '../../utils/errors.js';
import { listForExport, listQuerySchema, runList, type ListQuery } from '../../utils/lists.js';
import { audit, createdMeta, encode, getRecord, nextCode, notify, propagate, updatedMeta } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import { searchTokens } from '../../utils/search.js';
import { archiveRoutes } from '../archive.js';
import { getSettings, namesOf } from '../settings/service.js';

const fields: s.Props = {
  employeeCode: s.text(30), fullName: s.text(120), email: s.optEmail, phone: s.optText(30),
  departmentId: s.optId, designationId: s.optId, joiningDate: s.date, employmentType: s.oneOf(EMPLOYMENT_TYPES),
  reportingManagerId: s.optId, workLocation: s.optText(120), status: s.oneOf(EMPLOYEE_STATUS),
  emergencyContactName: s.optText(120), emergencyContactPhone: s.optText(30), internalNotes: s.optText(2000),
};
const { internalNotes: _private, ...publicFields } = s.asOutput(fields);
const listItem = s.obj({ ...s.META, ...s.ARCHIVE, ...publicFields });
const detail = s.obj({ ...s.META, ...s.ARCHIVE, ...s.asOutput(fields), reportingManagerName: s.out.ns });

const col = () => db().collection('employees');
const tokens = (e: DocumentData) => searchTokens(e.fullName, e.employeeCode, e.email, e.phone);

async function assertCodeFree(tx: Transaction, code: string, exceptId?: string): Promise<void> {
  const same = await tx.get(col().where('employeeCode', '==', code).limit(2));
  if (same.docs.some((d) => d.id !== exceptId)) throw conflict(`Employee ID ${code} is already in use.`);
}

async function assertManager(id: string | null | undefined, employeeId?: string): Promise<void> {
  if (!id) return;
  if (id === employeeId) throw badRequest('An employee cannot report to themselves.');
  await getRecord('employees', id, 'Reporting manager');
}

/** A departed employee's login must be switched off by the owner; make sure somebody is told. */
async function remindAboutLogin(employee: DocumentData): Promise<void> {
  const [linked, owners] = await Promise.all([
    db().collection('users').where('employeeId', '==', employee.id).get(),
    db().collection('users').where('roles', 'array-contains-any', ['ADMIN', 'owner']).get(),
  ]);
  if (!linked.docs.some((d) => d.data().active)) return;
  const batch = db().batch();
  notify(batch, owners.docs.map((d) => d.id), { title: 'Login still active', body: `${employee.fullName} is no longer active but can still sign in. Review their account.`, link: '/settings?tab=users' });
  await batch.commit();
}

export async function employeeRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { config: { perm: 'employees.manage' }, schema: { querystring: listQuerySchema('employees'), response: s.okList(listItem) } },
    async (req) => s.sendList(await runList('employees', req.query as ListQuery)));

  // Compact id/name list for pickers.
  app.get('/options', { config: { perm: 'employees.manage' }, schema: { response: s.ok(s.arr(s.obj({ id: s.out.s, name: s.out.s, code: s.out.s }))) } }, async () => {
    const snap = await col().where('archived', '==', false).where('status', '==', 'active').orderBy('fullName', 'asc').select('fullName', 'employeeCode').limit(1000).get();
    return s.send(snap.docs.map((d) => ({ id: d.id, name: d.data().fullName, code: d.data().employeeCode })));
  });

  app.get('/export', { config: { perm: 'employees.manage', export: true }, schema: { querystring: listQuerySchema('employees') } }, async (req, reply) => {
    const [rows, departments, designations] = await Promise.all([listForExport('employees', req.query as ListQuery), namesOf('departments'), namesOf('designations')]);
    return sendCsv(reply, 'employees', [
      ['Employee ID', (e) => e.employeeCode], ['Full name', (e) => e.fullName], ['Email', (e) => e.email], ['Phone', (e) => e.phone],
      ['Department', (e) => departments.get(e.departmentId)], ['Designation', (e) => designations.get(e.designationId)],
      ['Joining date', (e) => e.joiningDate], ['Employment type', (e) => e.employmentType], ['Work location', (e) => e.workLocation], ['Status', (e) => e.status],
    ], rows);
  });

  app.post('/', {
    config: { perm: 'employees.manage' },
    schema: { body: s.body({ ...fields, basicSalary: s.money }, ['fullName', 'joiningDate', 'employmentType']), response: s.okId },
  }, async (req) => {
    const { basicSalary, employeeCode, ...rest } = req.body as DocumentData;
    if (basicSalary !== undefined) requirePermission(req.user, 'salary.manage');
    await assertManager(rest.reportingManagerId);
    const ref = col().doc();
    await db().runTransaction(async (tx) => {
      const generated = employeeCode ? null : await nextCode(tx, 'EMP');
      const code = generated?.code ?? String(employeeCode).trim();
      await assertCodeFree(tx, code);
      generated?.commit();
      const data = { ...encode(rest), employeeCode: code, status: rest.status ?? 'active' } as DocumentData;
      tx.create(ref, { ...data, searchTokens: tokens(data), archived: false, archivedAt: null, ...createdMeta(req.user) });
      if (basicSalary !== undefined) tx.create(db().collection('employeeSalaries').doc(ref.id), { basicSalary, ...createdMeta(req.user) });
      audit(tx, req.user, { action: 'create', entity: 'employees', entityId: ref.id, summary: `Added employee ${data.fullName} (${code})` });
    });
    await invalidateHrms();
    return s.send({ id: ref.id });
  });

  app.get('/:id', { config: { perm: 'hrms.self' }, schema: { params: s.idParams, response: s.ok(detail) } }, async (req) => {
    const id = employeeScope(req.user, 'employees.manage', (req.params as { id: string }).id)!;
    const employee = await getRecord('employees', id, 'Employee');
    if (employee.reportingManagerId) employee.reportingManagerName = (await col().doc(employee.reportingManagerId).get()).data()?.fullName ?? null;
    if (!can(req.user, 'employees.manage')) delete employee.internalNotes;
    return s.send(employee);
  });

  app.patch('/:id', { config: { perm: 'employees.manage' }, schema: { params: s.idParams, body: s.patch(fields), response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    const input = encode(req.body as object);
    await assertManager(input.reportingManagerId, id);
    const before = await db().runTransaction(async (tx) => {
      const current = await getRecord('employees', id, 'Employee', tx);
      if (input.employeeCode && input.employeeCode !== current.employeeCode) await assertCodeFree(tx, input.employeeCode, id);
      const merged = { ...current, ...input };
      tx.update(col().doc(id), { ...input, searchTokens: tokens(merged), ...updatedMeta(req.user) });
      audit(tx, req.user, { action: 'update', entity: 'employees', entityId: id, summary: `Updated employee ${merged.fullName}`, fields: Object.keys(input) });
      return current;
    });
    if (input.fullName && input.fullName !== before.fullName) {
      await Promise.all([
        propagate('tasks', 'assigneeId', id, { assigneeName: input.fullName }),
        propagate('leaves', 'employeeId', id, { employeeName: input.fullName }),
      ]);
    }
    if (input.status === 'inactive' && before.status === 'active') await remindAboutLogin({ ...before, ...input });
    await invalidateHrms();
    return s.send({ id });
  });

  archiveRoutes(app, {
    collection: 'employees', label: 'Employee', perm: 'employees.manage', nameOf: (e) => e.fullName,
    after: async (e) => { await invalidateHrms(); if (!e.archived) await remindAboutLogin(e); },
  });

  // Salary lives in its own collection and is only ever returned here.
  app.get('/:id/salary', { config: { perm: 'hrms.self' }, schema: { params: s.idParams, response: s.ok(s.obj({ basicSalary: s.out.nn, updatedAt: s.out.ns })) } }, async (req) => {
    const id = employeeScope(req.user, 'salary.manage', (req.params as { id: string }).id)!;
    const snap = await db().collection('employeeSalaries').doc(id).get();
    return s.send({ basicSalary: snap.data()?.basicSalary ?? null, updatedAt: snap.data()?.updatedAt?.toDate().toISOString() ?? null });
  });

  app.put('/:id/salary', { config: { perm: 'salary.manage' }, schema: { params: s.idParams, body: s.body({ basicSalary: s.money }, ['basicSalary']), response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    const employee = await getRecord('employees', id, 'Employee');
    const batch = db().batch();
    batch.set(db().collection('employeeSalaries').doc(id), { basicSalary: (req.body as { basicSalary: number }).basicSalary, ...updatedMeta(req.user) }, { merge: true });
    audit(batch, req.user, { action: 'salary_change', entity: 'employees', entityId: id, summary: `Changed basic salary of ${employee.fullName}`, fields: ['basicSalary'] });
    await batch.commit();
    return s.send({ id });
  });

  app.get('/export/salaries', { config: { perm: 'salary.manage', export: true } }, async (_req, reply) => {
    const [employees, salaries, settings] = await Promise.all([listForExport('employees', {}), db().collection('employeeSalaries').get(), getSettings()]);
    const byId = new Map(salaries.docs.map((d) => [d.id, d.data().basicSalary as number]));
    return sendCsv(reply, 'employee-salaries', [
      ['Employee ID', (e) => e.employeeCode], ['Full name', (e) => e.fullName], [`Basic salary (${settings.currency})`, (e) => major(byId.get(e.id), settings.currency)],
    ], employees);
  });
}
