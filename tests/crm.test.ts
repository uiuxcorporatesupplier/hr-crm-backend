import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { day, makeUser, useProject, type Session } from './helpers.js';

useProject('crm');
const { buildApp } = await import('../src/app.js');
const { db } = await import('../src/config/firebase.js');

const app = await buildApp({ logger: false });
let manager: Session, meera: Session, vikram: Session, hr: Session;
before(async () => {
  [manager, meera, vikram, hr] = await Promise.all([makeUser(app, 'Manager', ['sales_manager']), makeUser(app, 'Meera', ['sales_exec']), makeUser(app, 'Vikram', ['sales_exec']), makeUser(app, 'Hr', ['hr_admin'])]);
});
after(() => app.close());

const create = async (s: Session, url: string, body: object) => {
  const res = await s.call('POST', url, body);
  assert.equal(res.status, 200, res.text);
  return res.body.data.id as string;
};
const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

test('leads: executives only see and touch their own', async () => {
  const mine = await create(meera, '/crm/leads', { fullName: 'Lead Of Meera', source: 'website', estimatedValue: 100_000 });
  const theirs = await create(manager, '/crm/leads', { fullName: 'Lead Of Vikram', source: 'referral', assignedTo: vikram.uid });
  assert.deepEqual((await meera.call('GET', '/crm/leads')).body.data.map((l: any) => l.id), [mine]);
  assert.deepEqual((await meera.call('GET', `/crm/leads?assignedTo=${vikram.uid}`)).body.data.map((l: any) => l.id), [mine], 'filter cannot widen the scope');
  assert.equal((await manager.call('GET', '/crm/leads')).body.meta.total, 2);
  for (const [method, url, body] of [['GET', `/crm/leads/${theirs}`], ['PATCH', `/crm/leads/${theirs}`, { notes: 'x' }], ['DELETE', `/crm/leads/${theirs}`], ['POST', `/crm/leads/${theirs}/convert`]] as const) {
    assert.equal((await meera.call(method, url, body)).status, 404, `${method} ${url}`);
  }
  assert.equal((await meera.call('POST', '/crm/leads', { fullName: 'X', source: 'other', assignedTo: vikram.uid })).status, 403);
  assert.equal((await meera.call('PATCH', `/crm/leads/${mine}`, { assignedTo: vikram.uid })).status, 403);
  assert.equal((await manager.call('PATCH', `/crm/leads/${mine}`, { assignedTo: hr.uid })).status, 400, 'assignee needs CRM access');
  assert.ok(!(await meera.call('GET', '/crm/leads/export')).text.includes('Lead Of Vikram'));
  assert.equal((await meera.call('GET', '/search?q=lead&module=crm')).body.data.length, 1);
  assert.equal((await hr.call('GET', '/search?q=lead&module=crm')).body.data.length, 0);
});

test('leads: conversion creates one customer and contact, exactly once', async () => {
  const id = await create(meera, '/crm/leads', { fullName: 'Nina Shah', companyName: 'Shah Textiles', email: 'nina@shah.test', source: 'direct_inquiry', service: 'Website' });
  const dealId = await create(meera, '/crm/deals', { title: 'Early deal', leadId: id, value: 500 });
  await create(meera, '/crm/activities', { title: 'Intro call', type: 'call', relatedType: 'lead', relatedId: id, dueAt: inHours(2) });
  assert.equal((await meera.call('PATCH', `/crm/leads/${id}`, { status: 'converted' })).status, 400);
  assert.equal((await meera.call('POST', `/crm/leads/${id}/convert`)).status, 409, 'must be qualified first');
  await meera.call('PATCH', `/crm/leads/${id}`, { status: 'qualified' });
  const results = await Promise.all([1, 2, 3].map(() => meera.call('POST', `/crm/leads/${id}/convert`)));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
  const { customerId, contactId } = results.find((r) => r.status === 200)!.body.data;
  assert.equal((await db().collection('customers').where('leadId', '==', id).get()).size, 1);
  const customer = (await meera.call('GET', `/crm/customers/${customerId}`)).body.data;
  assert.deepEqual([customer.name, customer.primaryContactId, customer.primaryContactName], ['Shah Textiles', contactId, 'Nina Shah']);
  assert.equal((await meera.call('GET', `/crm/deals/${dealId}`)).body.data.customerId, customerId);
  assert.equal((await meera.call('GET', `/crm/activities?relatedId=${customerId}`)).body.data[0].title, 'Intro call', 'lead history is kept');
  assert.equal((await meera.call('PATCH', `/crm/leads/${id}`, { status: 'new' })).status, 409);
});

test('customers: contacts follow owner and name; open deals block archiving', async () => {
  const id = await create(manager, '/crm/customers', { name: 'Blue Hills', assignedTo: meera.uid });
  const contact = await create(meera, '/crm/contacts', { fullName: 'First Contact', customerId: id });
  await create(meera, '/crm/contacts', { fullName: 'Second Contact', customerId: id });
  assert.equal((await meera.call('GET', `/crm/customers/${id}`)).body.data.primaryContactId, contact, 'first contact becomes primary');
  assert.equal((await vikram.call('POST', '/crm/contacts', { fullName: 'Sneaky', customerId: id })).status, 404);
  assert.equal((await vikram.call('GET', '/crm/contacts')).body.meta.total, 0);
  const deal = await create(meera, '/crm/deals', { title: 'Hills deal', customerId: id, value: 1000 });
  assert.equal((await meera.call('DELETE', `/crm/customers/${id}`)).status, 409);
  await manager.call('PATCH', `/crm/customers/${id}`, { name: 'Blue Hills Ltd', assignedTo: vikram.uid });
  const contacts = (await vikram.call('GET', `/crm/contacts?customerId=${id}`)).body.data;
  assert.deepEqual(contacts.map((c: any) => [c.fullName, c.customerName]), [['First Contact', 'Blue Hills Ltd'], ['Second Contact', 'Blue Hills Ltd']]);
  assert.equal((await meera.call('GET', `/crm/customers/${id}`)).status, 404, 'previous owner loses access');
  assert.equal((await meera.call('GET', `/crm/deals/${deal}`)).body.data.relatedName, 'Blue Hills Ltd');
  await meera.call('DELETE', `/crm/deals/${deal}`);
  assert.equal((await vikram.call('DELETE', `/crm/customers/${id}`)).status, 200);
});

test('deals: stage changes persist and closing rules apply', async () => {
  const customerId = await create(vikram, '/crm/customers', { name: 'Vik Customer' });
  assert.equal((await vikram.call('POST', '/crm/deals', { title: 'No party', value: 1 })).status, 400);
  assert.equal((await meera.call('POST', '/crm/deals', { title: 'Not mine', customerId, value: 1 })).status, 404);
  const id = await create(vikram, '/crm/deals', { title: 'Big one', customerId, value: 250_000, expectedCloseDate: day(10) });
  const move = (stage: string, extra = {}) => vikram.call('POST', `/crm/deals/${id}/stage`, { stage, ...extra });
  assert.equal((await move('proposal')).body.data.stage, 'proposal');
  assert.equal((await db().collection('deals').doc(id).get()).data()!.stage, 'proposal');
  assert.equal((await meera.call('POST', `/crm/deals/${id}/stage`, { stage: 'won' })).status, 404);
  assert.equal((await move('lost')).status, 400);
  const lost = (await move('lost', { lostReason: 'Budget' })).body.data;
  assert.ok(lost.closedAt && lost.lostReason === 'Budget');
  const reopened = (await move('negotiation')).body.data;
  assert.deepEqual([reopened.closedAt, reopened.lostReason], [null, null]);
  assert.equal((await move('nonsense')).status, 400);
  assert.ok((await move('won')).body.data.closedAt);
  const board = (await vikram.call('GET', '/crm/deals/board')).body.data;
  assert.deepEqual(board.filter((c: any) => c.total).map((c: any) => [c.stage, c.total, c.value]), [['won', 1, 250_000]]);
});

test('activities: today, upcoming, overdue and completed views', async () => {
  const customerId = await create(vikram, '/crm/customers', { name: 'Follow Up Co' });
  const add = (title: string, dueAt?: string, type = 'call') => vikram.call('POST', '/crm/activities', { title, type, relatedType: 'customer', relatedId: customerId, ...(dueAt ? { dueAt } : {}) });
  assert.equal((await add('No date')).status, 400);
  const late = (await add('Late call', inHours(-30))).body.data.id;
  await add('Next week', inHours(24 * 7), 'meeting');
  await add('Remember this', undefined, 'note');
  const view = async (v: string) => (await vikram.call('GET', `/crm/activities?view=${v}&sort=dueAt:asc`)).body.data.map((a: any) => a.title);
  assert.deepEqual(await view('overdue'), ['Late call']);
  assert.deepEqual(await view('upcoming'), ['Next week']);
  assert.deepEqual(await view('completed'), ['Remember this']);
  assert.equal((await vikram.call('GET', '/notifications')).body.data.reminders.overdue, 1);
  await vikram.call('PATCH', `/crm/activities/${late}`, { status: 'completed' });
  assert.deepEqual(await view('overdue'), []);
  assert.equal((await vikram.call('GET', '/crm/activities/assignees')).body.data.length, 1);
  assert.equal((await manager.call('GET', '/crm/activities/assignees')).body.data.length, 3);
});

test('dashboard and reports match stored records and respect scope', async () => {
  const deals = (await db().collection('deals').where('archived', '==', false).get()).docs.map((d) => d.data());
  const open = deals.filter((d) => !['won', 'lost'].includes(d.stage));
  const sum = (rows: any[]) => rows.reduce((n, d) => n + d.value, 0);
  const all = (await manager.call('GET', '/crm/dashboard')).body.data;
  assert.deepEqual([all.openDeals, all.openValue, all.wonDeals, all.wonThisMonth], [open.length, sum(open), 1, 250_000]);
  assert.equal(all.monthly.length, 6);
  const own = (await meera.call('GET', '/crm/dashboard')).body.data;
  assert.equal(own.wonThisMonth, 0);
  assert.equal(own.openValue, sum(open.filter((d) => d.assignedTo === meera.uid)));

  const report = (await manager.call('GET', `/crm/reports?from=${day(-30)}&to=${day()}`)).body.data;
  assert.equal(report.totals.leads, 3);
  assert.equal(report.totals.conversions, 1);
  assert.equal(report.totals.wonValue, 250_000);
  assert.equal(report.leadsBySource.find((x: any) => x.key === 'referral').count, 1);
  assert.equal(report.performance[0].name, 'Vikram');
  assert.equal((await manager.call('GET', `/crm/reports?from=${day()}&to=${day(-1)}`)).status, 400);
  assert.equal((await manager.call('GET', `/crm/reports?from=${day(-90)}&to=${day(-60)}`)).body.data.totals.leads, 0);
  assert.match((await manager.call('GET', `/crm/reports/export?report=performance&from=${day(-30)}&to=${day()}`)).text, /Vikram,1,0,1,0,2500/);
});
