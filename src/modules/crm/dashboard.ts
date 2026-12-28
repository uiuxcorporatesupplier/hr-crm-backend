import type { FastifyInstance } from 'fastify';
import { AggregateField, Timestamp, type Query } from 'firebase-admin/firestore';
import { OPEN_STAGES } from '../../config/constants.js';
import { db } from '../../config/firebase.js';
import { can, crmScope } from '../../middleware/access.js';
import { CACHE, cached } from '../../utils/cache.js';
import { addMonths, dateIn, zonedToInstant } from '../../utils/dates.js';
import type { Where } from '../../utils/lists.js';
import { toRecord } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import { getSettings } from '../settings/service.js';
import { viewWhere } from './activities.js';

const apply = (q: Query, where: Where[]) => where.reduce((acc, [f, op, v]) => acc.where(f, op, v), q);
const active = (collection: string, scope: Where[]) => apply(db().collection(collection).where('archived', '==', false), scope);
const count = async (q: Query) => (await q.count().get()).data().count;
const totals = async (q: Query) => (await q.aggregate({ count: AggregateField.count(), value: AggregateField.sum('value') }).get()).data();

const stageTotal = s.obj({ stage: s.out.s, count: s.out.n, value: s.out.n });
const monthTotal = s.obj({ month: s.out.s, count: s.out.n, value: s.out.n });

export async function monthRange(month: string): Promise<[Timestamp, Timestamp]> {
  const { timezone } = await getSettings();
  const at = (m: string) => Timestamp.fromDate(zonedToInstant(`${m}-01`, '00:00', timezone));
  return [at(month), at(addMonths(month, 1))];
}

async function loadSummary(scope: Where[]) {
  const month = dateIn((await getSettings()).timezone).slice(0, 7);
  const months = [-5, -4, -3, -2, -1, 0].map((n) => addMonths(month, n));
  const [totalLeads, newLeads, activeCustomers, lost, pipeline, monthly, wonDeals] = await Promise.all([
    count(active('leads', scope)),
    count(active('leads', scope).where('status', '==', 'new')),
    count(active('customers', scope).where('status', '==', 'active')),
    count(active('deals', scope).where('stage', '==', 'lost')),
    Promise.all(OPEN_STAGES.map(async (stage) => ({ stage, ...(await totals(active('deals', scope).where('stage', '==', stage))) }))),
    Promise.all(months.map(async (m) => {
      const [from, to] = await monthRange(m);
      return { month: m, ...(await totals(active('deals', scope).where('stage', '==', 'won').where('closedAt', '>=', from).where('closedAt', '<', to))) };
    })),
    count(active('deals', scope).where('stage', '==', 'won')),
  ]);
  return {
    totalLeads, newLeads, activeCustomers, openDeals: pipeline.reduce((n, p) => n + p.count, 0), openValue: pipeline.reduce((n, p) => n + p.value, 0),
    wonDeals, lostDeals: lost, wonThisMonth: monthly.at(-1)!.value, pipeline, monthly,
  };
}

const followUp = s.obj({ id: s.out.s, title: s.out.s, type: s.out.s, relatedName: s.out.s, relatedId: s.out.s, relatedType: s.out.s, dueAt: s.out.s, assignedToName: s.out.s });

export async function crmDashboardRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', {
    config: { perm: 'crm.access' },
    schema: {
      response: s.ok(s.obj({
        totalLeads: s.out.n, newLeads: s.out.n, activeCustomers: s.out.n, openDeals: s.out.n, openValue: s.out.n, wonDeals: s.out.n, lostDeals: s.out.n, wonThisMonth: s.out.n,
        overdueCount: s.out.n, upcomingCount: s.out.n, pipeline: s.arr(stageTotal) as never, monthly: s.arr(monthTotal) as never,
        upcoming: s.arr(followUp) as never, overdue: s.arr(followUp) as never,
        recentDeals: s.arr(s.obj({ id: s.out.s, title: s.out.s, relatedName: s.out.s, value: s.out.n, stage: s.out.s, assignedToName: s.out.s })) as never,
        recentActivities: s.arr(s.obj({ id: s.out.s, title: s.out.s, type: s.out.s, relatedName: s.out.s, status: s.out.s, assignedToName: s.out.s, updatedAt: s.out.ns, createdAt: s.out.s })) as never,
      })),
    },
  }, async (req) => {
    const scope = crmScope(req.user);
    // The cache key names the data scope, so a salesperson can never read totals cached for a manager.
    const key = CACHE.crm(can(req.user, 'crm.all') ? 'all' : req.user.uid);
    const [upcomingWhere, overdueWhere] = await Promise.all([viewWhere('upcoming'), viewWhere('overdue')]);
    const upcoming = apply(active('activities', scope), upcomingWhere), overdue = apply(active('activities', scope), overdueWhere);
    const [summary, upcomingDocs, overdueDocs, upcomingCount, overdueCount, deals, recent] = await Promise.all([
      cached(key, 60, () => loadSummary(scope)),
      upcoming.orderBy('dueAt', 'asc').limit(5).get(), overdue.orderBy('dueAt', 'asc').limit(5).get(), count(upcoming), count(overdue),
      active('deals', scope).orderBy('createdAt', 'desc').limit(5).get(),
      active('activities', scope).where('status', '==', 'completed').orderBy('dueAt', 'desc').limit(5).get(),
    ]);
    return s.send({
      ...summary, upcomingCount, overdueCount, upcoming: upcomingDocs.docs.map(toRecord), overdue: overdueDocs.docs.map(toRecord),
      recentDeals: deals.docs.map(toRecord), recentActivities: recent.docs.map(toRecord),
    });
  });
}
