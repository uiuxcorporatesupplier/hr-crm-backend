import type { FastifyInstance } from 'fastify';
import { FieldValue, type DocumentData } from 'firebase-admin/firestore';
import { PAYROLL_STATUS } from '../../config/constants.js';
import { db } from '../../config/firebase.js';
import { can, ownEmployeeId } from '../../middleware/access.js';
import { major, sendCsv } from '../../utils/csv.js';
import { dateToTs, monthBounds } from '../../utils/dates.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { listForExport, listQuerySchema, runList, type ListQuery, type Where } from '../../utils/lists.js';
import { audit, createdMeta, encode, getRecord, notify, updatedMeta } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import type { CurrentUser } from '../../types/index.js';
import { getSettings } from '../settings/service.js';
import { activeEmployees } from './attendance.service.js';

const amounts: s.Props = { basicSalary: s.money, allowances: s.money, bonus: s.money, deductions: s.money };
const editable: s.Props = { ...amounts, remarks: s.optText(500) };
const record = s.obj({
  ...s.META, ...s.asOutput(editable), employeeId: s.out.s, employeeName: s.out.s, employeeCode: s.out.s, departmentId: s.out.ns, designationId: s.out.ns,
  month: s.out.s, netSalary: s.out.n, status: s.out.s, paymentDate: s.out.ns, paymentReference: s.out.ns,
});

const col = () => db().collection('payroll');
export const payrollId = (employeeId: string, month: string) => `${employeeId}_${month}`;

export function netSalary(p: { basicSalary: number; allowances: number; bonus: number; deductions: number }): number {
  const net = p.basicSalary + p.allowances + p.bonus - p.deductions;
  if (net < 0) throw badRequest('Deductions cannot be more than the total earnings.');
  return net;
}

/** Employees only see their own statements, and only once they are approved. */
const ownScope = (user: CurrentUser): Where[] => [['employeeId', '==', ownEmployeeId(user)], ['status', 'in', ['approved', 'paid']]];

const newRecord = (employee: DocumentData, month: string, p: { basicSalary: number; allowances: number; bonus: number; deductions: number }, remarks: string | null) => ({
  employeeId: employee.id, employeeName: employee.fullName, employeeCode: employee.employeeCode, departmentId: employee.departmentId ?? null, designationId: employee.designationId ?? null,
  month, ...p, netSalary: netSalary(p), status: 'draft', paymentDate: null, paymentReference: null, remarks,
});

export async function payrollRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', { config: { perm: 'hrms.self' }, schema: { querystring: listQuerySchema('payroll'), response: s.okList(record) } },
    async (req) => s.sendList(await runList('payroll', req.query as ListQuery, can(req.user, 'payroll.manage') ? [] : ownScope(req.user))));

  app.get('/export', { config: { perm: 'payroll.manage', export: true }, schema: { querystring: listQuerySchema('payroll') } }, async (req, reply) => {
    const q = req.query as ListQuery;
    const [rows, { currency }] = await Promise.all([listForExport('payroll', q), getSettings()]);
    const money = (key: string) => (r: DocumentData) => major(r[key], currency);
    return sendCsv(reply, `payroll${q.month ? `-${q.month}` : ''}`, [
      ['Month', (r) => r.month], ['Employee ID', (r) => r.employeeCode], ['Employee', (r) => r.employeeName], [`Basic salary (${currency})`, money('basicSalary')],
      ['Allowances', money('allowances')], ['Bonus', money('bonus')], ['Deductions', money('deductions')], ['Net salary', money('netSalary')],
      ['Status', (r) => r.status], ['Payment date', (r) => r.paymentDate], ['Payment reference', (r) => r.paymentReference], ['Remarks', (r) => r.remarks],
    ], rows);
  });

  app.get('/:id', { config: { perm: 'hrms.self' }, schema: { params: s.idParams, response: s.ok(record) } }, async (req) => {
    const item = await getRecord('payroll', (req.params as { id: string }).id, 'Payroll record');
    if (!can(req.user, 'payroll.manage') && (item.employeeId !== ownEmployeeId(req.user) || item.status === 'draft')) throw notFound('Payroll record');
    return s.send(item);
  });

  app.post('/', {
    config: { perm: 'payroll.manage' },
    schema: { body: s.body({ employeeId: s.id, month: s.month, ...editable }, ['employeeId', 'month', 'basicSalary']), response: s.okId },
  }, async (req) => {
    const b = req.body as { employeeId: string; month: string; basicSalary: number; allowances?: number; bonus?: number; deductions?: number; remarks?: string | null };
    const employee = await getRecord('employees', b.employeeId, 'Employee');
    const p = { basicSalary: b.basicSalary, allowances: b.allowances ?? 0, bonus: b.bonus ?? 0, deductions: b.deductions ?? 0 };
    const id = payrollId(b.employeeId, b.month);
    await db().runTransaction(async (tx) => {
      if ((await tx.get(col().doc(id))).exists) throw conflict(`${employee.fullName} already has a payroll record for ${b.month}.`);
      tx.create(col().doc(id), { ...newRecord(employee, b.month, p, b.remarks?.trim() || null), ...createdMeta(req.user) });
      audit(tx, req.user, { action: 'create', entity: 'payroll', entityId: id, summary: `Created ${b.month} payroll for ${employee.fullName}` });
    });
    return s.send({ id });
  });

  // Creates drafts from the stored basic salaries; employees that already have a record for the month are left untouched.
  app.post('/generate', {
    config: { perm: 'payroll.manage' },
    schema: { body: s.body({ month: s.month }, ['month']), response: s.ok(s.obj({ created: s.out.n, existing: s.out.n, withoutSalary: s.out.strings })) },
  }, async (req) => {
    const { month } = req.body as { month: string };
    const { end } = monthBounds(month);
    const [employees, salaries, existing] = await Promise.all([activeEmployees(), db().collection('employeeSalaries').get(), col().where('month', '==', month).select().get()]);
    const salaryOf = new Map(salaries.docs.map((d) => [d.id, d.data().basicSalary as number]));
    const done = new Set(existing.docs.map((d) => d.id));
    const eligible = employees.filter((e) => e.joiningDate <= end && !done.has(payrollId(e.id, month)));
    const ready = eligible.filter((e) => salaryOf.has(e.id));
    for (let i = 0; i < ready.length; i += 200) {
      const batch = db().batch();
      for (const e of ready.slice(i, i + 200)) {
        batch.create(col().doc(payrollId(e.id, month)), { ...newRecord(e, month, { basicSalary: salaryOf.get(e.id)!, allowances: 0, bonus: 0, deductions: 0 }, null), ...createdMeta(req.user) });
      }
      audit(batch, req.user, { action: 'create', entity: 'payroll', entityId: month, summary: `Generated ${month} payroll drafts` });
      await batch.commit();
    }
    return s.send({ created: ready.length, existing: done.size, withoutSalary: eligible.filter((e) => !salaryOf.has(e.id)).map((e) => e.fullName) });
  });

  app.patch('/:id', { config: { perm: 'payroll.manage' }, schema: { params: s.idParams, body: s.patch(editable), response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    const input = encode(req.body as object);
    await db().runTransaction(async (tx) => {
      const current = await getRecord('payroll', id, 'Payroll record', tx);
      if (current.status !== 'draft') throw conflict('Only draft payroll records can be edited. Move the record back to draft first.');
      tx.update(col().doc(id), { ...input, netSalary: netSalary({ ...current, ...input } as never), ...updatedMeta(req.user) });
      audit(tx, req.user, { action: 'update', entity: 'payroll', entityId: id, summary: `Updated ${current.month} payroll of ${current.employeeName}`, fields: Object.keys(input) });
    });
    return s.send({ id });
  });

  const ALLOWED: Record<string, string[]> = { draft: ['approved'], approved: ['draft', 'paid'], paid: [] };
  app.post('/:id/status', {
    config: { perm: 'payroll.manage' },
    schema: { params: s.idParams, body: s.body({ status: s.oneOf(PAYROLL_STATUS), paymentDate: s.date, paymentReference: s.optText(120) }, ['status']), response: s.okId },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const b = req.body as { status: string; paymentDate?: string; paymentReference?: string | null };
    if (b.status === 'paid' && !b.paymentDate) throw badRequest('Enter the payment date.');
    const employeeId = (await getRecord('payroll', id, 'Payroll record')).employeeId;
    const recipients = (await db().collection('users').where('employeeId', '==', employeeId).get()).docs.map((d) => d.id);
    await db().runTransaction(async (tx) => {
      const current = await getRecord('payroll', id, 'Payroll record', tx);
      if (!ALLOWED[current.status]!.includes(b.status)) throw conflict(`A ${current.status} record cannot be changed to ${b.status}.`);
      tx.update(col().doc(id), {
        status: b.status, ...(b.status === 'paid' ? { paymentDate: dateToTs(b.paymentDate!), paymentReference: b.paymentReference?.trim() || null, paidAt: FieldValue.serverTimestamp() } : {}), ...updatedMeta(req.user),
      });
      audit(tx, req.user, { action: `payroll_${b.status}`, entity: 'payroll', entityId: id, summary: `Marked ${current.month} payroll of ${current.employeeName} as ${b.status}` });
      if (b.status === 'paid') notify(tx, recipients, { title: 'Salary paid', body: `Your salary for ${current.month} was marked as paid.`, link: `/hrms/payroll/${id}` });
    });
    return s.send({ id });
  });

  // Drafts are working documents; approved and paid records are permanent.
  app.delete('/:id', { config: { perm: 'payroll.manage' }, schema: { params: s.idParams, response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    await db().runTransaction(async (tx) => {
      const current = await getRecord('payroll', id, 'Payroll record', tx);
      if (current.status !== 'draft') throw conflict('Only draft payroll records can be deleted.');
      tx.delete(col().doc(id));
      audit(tx, req.user, { action: 'delete', entity: 'payroll', entityId: id, summary: `Deleted draft ${current.month} payroll of ${current.employeeName}` });
    });
    return s.send({ id });
  });
}
