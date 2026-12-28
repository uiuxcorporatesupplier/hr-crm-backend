import type { FastifyInstance } from 'fastify';
import { Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { DEAL_STAGES, LEAD_SOURCES, LEAD_STATUS } from '../../config/constants.js';
import { db } from '../../config/firebase.js';
import { major, sendCsv, type Column } from '../../utils/csv.js';
import { addDays, addMonths, dateIn, zonedToInstant } from '../../utils/dates.js';
import { badRequest } from '../../utils/errors.js';
import * as s from '../../utils/schema.js';
import { getSettings } from '../settings/service.js';

const MAX_DAYS = 731;
const REPORTS = ['leads-by-source', 'leads-by-status', 'conversions', 'deals-by-stage', 'won-lost', 'performance'] as const;
type Range = { from: string; to: string };

/** Leads and new deals are counted by creation date; conversions and won/lost by the date they happened. */
async function build({ from, to }: Range) {
  if (to < from) throw badRequest('The end date must be on or after the start date.');
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > MAX_DAYS) throw badRequest('Choose a period of two years or less.');
  const { timezone, currency } = await getSettings();
  const start = Timestamp.fromDate(zonedToInstant(from, '00:00', timezone)), end = Timestamp.fromDate(zonedToInstant(addDays(to, 1), '00:00', timezone));
  const within = async (collection: string, field: string, ...select: string[]): Promise<DocumentData[]> =>
    (await db().collection(collection).where(field, '>=', start).where(field, '<', end).select('archived', ...select).get()).docs.map((d) => d.data()).filter((d) => !d.archived);
  const [leads, converted, deals, closed] = await Promise.all([
    within('leads', 'createdAt', 'source', 'status', 'assignedTo', 'assignedToName'),
    within('leads', 'convertedAt', 'convertedAt', 'assignedTo', 'assignedToName'),
    within('deals', 'createdAt', 'stage', 'value'),
    within('deals', 'closedAt', 'stage', 'value', 'closedAt', 'assignedTo', 'assignedToName'),
  ]);

  const months: string[] = [];
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = addMonths(m, 1)) months.push(m);
  const monthOf = (ts: Timestamp) => dateIn(timezone, ts.toDate()).slice(0, 7);
  const sum = (rows: DocumentData[]) => rows.reduce((n, d) => n + (d.value ?? 0), 0);
  const won = closed.filter((d) => d.stage === 'won'), lost = closed.filter((d) => d.stage === 'lost');

  const people = new Map<string, { name: string; leads: number; conversions: number; won: number; lost: number; wonValue: number }>();
  const person = (d: DocumentData) => {
    if (!people.has(d.assignedTo)) people.set(d.assignedTo, { name: d.assignedToName, leads: 0, conversions: 0, won: 0, lost: 0, wonValue: 0 });
    return people.get(d.assignedTo)!;
  };
  leads.forEach((l) => { person(l).leads++; });
  converted.forEach((l) => { person(l).conversions++; });
  won.forEach((d) => { const p = person(d); p.won++; p.wonValue += d.value; });
  lost.forEach((d) => { person(d).lost++; });

  return {
    currency,
    leadsBySource: LEAD_SOURCES.map((source) => ({ key: source, count: leads.filter((l) => l.source === source).length })),
    leadsByStatus: LEAD_STATUS.map((status) => ({ key: status, count: leads.filter((l) => l.status === status).length })),
    dealsByStage: DEAL_STAGES.map((stage) => { const rows = deals.filter((d) => d.stage === stage); return { key: stage, count: rows.length, value: sum(rows) }; }),
    monthly: months.map((month) => {
      const w = won.filter((d) => monthOf(d.closedAt) === month), l = lost.filter((d) => monthOf(d.closedAt) === month);
      return { month, conversions: converted.filter((x) => monthOf(x.convertedAt) === month).length, won: w.length, lost: l.length, wonValue: sum(w), lostValue: sum(l) };
    }),
    performance: [...people.values()].sort((a, b) => b.wonValue - a.wonValue || a.name.localeCompare(b.name)),
    totals: { leads: leads.length, conversions: converted.length, won: won.length, lost: lost.length, wonValue: sum(won), lostValue: sum(lost) },
  };
}

const range: s.Props = { from: s.date, to: s.date };
const bucket = s.obj({ key: s.out.s, count: s.out.n, value: s.out.n });

export async function reportRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', {
    config: { perm: 'crm.all' },
    schema: {
      querystring: s.query(range, ['from', 'to']),
      response: s.ok(s.obj({
        leadsBySource: s.arr(bucket) as never, leadsByStatus: s.arr(bucket) as never, dealsByStage: s.arr(bucket) as never,
        monthly: s.arr(s.obj({ month: s.out.s, conversions: s.out.n, won: s.out.n, lost: s.out.n, wonValue: s.out.n, lostValue: s.out.n })) as never,
        performance: s.arr(s.obj({ name: s.out.s, leads: s.out.n, conversions: s.out.n, won: s.out.n, lost: s.out.n, wonValue: s.out.n })) as never,
        totals: s.obj({ leads: s.out.n, conversions: s.out.n, won: s.out.n, lost: s.out.n, wonValue: s.out.n, lostValue: s.out.n }) as never,
      })),
    },
  }, async (req) => s.send(await build(req.query as Range)));

  app.get('/export', { config: { perm: 'crm.all', export: true }, schema: { querystring: s.query({ ...range, report: s.oneOf(REPORTS) }, ['from', 'to', 'report']) } }, async (req, reply) => {
    const q = req.query as Range & { report: (typeof REPORTS)[number] };
    const r = await build(q);
    const money = (v: number) => major(v, r.currency);
    const file = `${q.report}-${q.from}-to-${q.to}`;
    const byCount: Column<{ key: string; count: number }>[] = [['Category', (x) => x.key], ['Leads', (x) => x.count]];
    switch (q.report) {
      case 'leads-by-source': return sendCsv(reply, file, byCount, r.leadsBySource);
      case 'leads-by-status': return sendCsv(reply, file, byCount, r.leadsByStatus);
      case 'conversions': return sendCsv(reply, file, [['Month', (m) => m.month], ['Converted leads', (m) => m.conversions]], r.monthly);
      case 'deals-by-stage': return sendCsv(reply, file, [['Stage', (d) => d.key], ['Deals', (d) => d.count], [`Value (${r.currency})`, (d) => money(d.value)]], r.dealsByStage);
      case 'won-lost': return sendCsv(reply, file, [['Month', (m) => m.month], ['Won deals', (m) => m.won], [`Won value (${r.currency})`, (m) => money(m.wonValue)], ['Lost deals', (m) => m.lost], [`Lost value (${r.currency})`, (m) => money(m.lostValue)]], r.monthly);
      case 'performance': return sendCsv(reply, file, [['Salesperson', (p) => p.name], ['Leads', (p) => p.leads], ['Conversions', (p) => p.conversions], ['Won deals', (p) => p.won], ['Lost deals', (p) => p.lost], [`Won value (${r.currency})`, (p) => money(p.wonValue)]], r.performance);
    }
  });
}
