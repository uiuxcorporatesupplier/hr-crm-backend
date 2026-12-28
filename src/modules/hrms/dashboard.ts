import type { FastifyInstance } from 'fastify';
import { AggregateField, type DocumentData } from 'firebase-admin/firestore';
import { db } from '../../config/firebase.js';
import { can } from '../../middleware/access.js';
import { CACHE, cached } from '../../utils/cache.js';
import { addDays, dateIn, dateToTs, eachDay } from '../../utils/dates.js';
import { toRecord } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import { getSettings } from '../settings/service.js';
import { activeEmployees, loadContext, resolveDay, summarize } from './attendance.service.js';

const count = async (q: FirebaseFirestore.Query) => (await q.count().get()).data().count;

const chartDay = s.obj({ date: s.out.s, onTime: s.out.n, late: s.out.n });
const summary: s.Props = {
  totalEmployees: s.out.n, presentToday: s.out.n, absentToday: s.out.n, onLeaveToday: s.out.n, pendingLeaves: s.out.n, pendingTasks: s.out.n, weekly: s.arr(chartDay) as never,
};

/** Counts only: safe to cache because the key is read exclusively behind attendance.manage. */
async function loadSummary() {
  const settings = await getSettings();
  const today = dateIn(settings.timezone);
  const [employees, context, pendingLeaves, pending, inProgress, weekly] = await Promise.all([
    activeEmployees(), loadContext(today, today, settings, today),
    count(db().collection('leaves').where('status', '==', 'pending')),
    count(db().collection('tasks').where('archived', '==', false).where('status', '==', 'pending')),
    count(db().collection('tasks').where('archived', '==', false).where('status', '==', 'in_progress')),
    Promise.all(eachDay(addDays(today, -6), today).map(async (date) => {
      const day = db().collection('attendance').where('date', '==', dateToTs(date)).where('status', 'in', ['present', 'half_day']);
      const [total, late] = await Promise.all([count(day), count(day.where('late', '==', true))]);
      return { date, onTime: total - late, late };
    })),
  ]);
  const totals = summarize(employees.map((e) => resolveDay(e, today, context)));
  return { totalEmployees: employees.length, presentToday: totals.present + totals.halfDay, absentToday: totals.absent, onLeaveToday: totals.leave, pendingLeaves, pendingTasks: pending + inProgress, weekly };
}

const upcomingHolidays = async (today: string) =>
  (await db().collection('holidays').where('date', '>=', dateToTs(today)).orderBy('date').limit(5).get()).docs.map(toRecord);

const holiday = s.obj({ id: s.out.s, name: s.out.s, date: s.out.s });

export async function hrmsDashboardRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', {
    config: { perm: 'attendance.manage' },
    schema: {
      response: s.ok(s.obj({
        ...summary, payrollMonth: s.out.s, payrollTotal: s.out.nn, holidays: s.arr(holiday) as never,
        leaveRequests: s.arr(s.obj({ id: s.out.s, employeeName: s.out.s, type: s.out.s, startDate: s.out.s, endDate: s.out.s, days: s.out.n })) as never,
        recentEmployees: s.arr(s.obj({ id: s.out.s, fullName: s.out.s, employeeCode: s.out.s, designationId: s.out.ns, joiningDate: s.out.s })) as never,
        recentActivity: s.arr(s.obj({ id: s.out.s, summary: s.out.s, actorName: s.out.s, createdAt: s.out.s })) as never,
      })),
    },
  }, async (req) => {
    const settings = await getSettings();
    const today = dateIn(settings.timezone);
    const month = today.slice(0, 7);
    // Names and payroll are read live and never written to Redis.
    const [counts, holidays, leaves, recent, activity, payroll] = await Promise.all([
      cached(CACHE.hrms, 60, loadSummary),
      upcomingHolidays(today),
      db().collection('leaves').where('status', '==', 'pending').orderBy('startDate', 'asc').limit(5).get(),
      db().collection('employees').where('archived', '==', false).orderBy('joiningDate', 'desc').limit(5).get(),
      db().collection('auditLogs').where('entity', 'in', ['employees', 'attendance', 'leaves', 'tasks', 'holidays']).orderBy('createdAt', 'desc').limit(6).get(),
      can(req.user, 'payroll.manage') ? db().collection('payroll').where('month', '==', month).aggregate({ total: AggregateField.sum('netSalary') }).get() : null,
    ]);
    return s.send({
      ...counts, holidays, payrollMonth: month, payrollTotal: payroll ? payroll.data().total : null,
      leaveRequests: leaves.docs.map(toRecord), recentEmployees: recent.docs.map(toRecord), recentActivity: activity.docs.map(toRecord),
    });
  });

  // What an employee without HR permissions sees on the same page.
  app.get('/me', {
    config: { perm: 'hrms.access' },
    schema: {
      response: s.ok(s.obj({
        linked: s.out.b, openTasks: s.out.n, overdueTasks: s.out.n, holidays: s.arr(holiday) as never,
        tasks: s.arr(s.obj({ id: s.out.s, title: s.out.s, dueDate: s.out.s, priority: s.out.s, status: s.out.s })) as never,
      })),
    },
  }, async (req) => {
    const today = dateIn((await getSettings()).timezone);
    const holidays = await upcomingHolidays(today);
    if (!req.user.employeeId) return s.send({ linked: false, openTasks: 0, overdueTasks: 0, holidays, tasks: [] });
    const snap = await db().collection('tasks').where('archived', '==', false).where('assigneeId', '==', req.user.employeeId).where('status', 'in', ['pending', 'in_progress']).orderBy('dueDate', 'asc').limit(100).get();
    const tasks: DocumentData[] = snap.docs.map(toRecord);
    return s.send({ linked: true, openTasks: tasks.length, overdueTasks: tasks.filter((t) => t.dueDate < today).length, holidays, tasks: tasks.slice(0, 5) });
  });
}
