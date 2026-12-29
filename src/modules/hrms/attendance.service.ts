import { Timestamp, type DocumentData, type Transaction } from 'firebase-admin/firestore';
import { db } from '../../config/firebase.js';
import type { CompanySettings } from '../../types/index.js';
import { dateToTs, eachDay, minutesOfDay, parseTime, weekday } from '../../utils/dates.js';
import { toRecord } from '../../utils/records.js';

export type DayStatus = 'present' | 'half_day' | 'absent' | 'leave' | 'holiday' | 'day_off' | 'upcoming' | 'not_joined';
export interface Day {
  date: string; status: DayStatus; checkInAt: string | null; checkOutAt: string | null; workedMinutes: number | null;
  late: boolean; lateMinutes: number; note: string | null; source: string | null;
}

export const attendanceId = (employeeId: string, date: string) => `${employeeId}_${date}`;

export function lateness(checkIn: Date, s: CompanySettings): { late: boolean; lateMinutes: number } {
  const after = minutesOfDay(checkIn, s.timezone) - parseTime(s.officeStart);
  return after > s.graceMinutes ? { late: true, lateMinutes: after } : { late: false, lateMinutes: 0 };
}

export function workResult(checkIn: Date, checkOut: Date, s: CompanySettings): { workedMinutes: number; status: 'present' | 'half_day' } {
  const workedMinutes = Math.floor((checkOut.getTime() - checkIn.getTime()) / 60_000);
  return { workedMinutes, status: workedMinutes < s.halfDayMinutes ? 'half_day' : 'present' };
}

interface Context { records: Map<string, DocumentData>; leaves: DocumentData[]; holidays: Map<string, string>; settings: CompanySettings; today: string }

/** Recorded attendance wins; otherwise the day's status is derived from holidays, working days and approved leave. */
export function resolveDay(employee: { id: string; joiningDate: string }, date: string, c: Context): Day {
  const blank = { date, checkInAt: null, checkOutAt: null, workedMinutes: null, late: false, lateMinutes: 0, note: null, source: null };
  const record = c.records.get(attendanceId(employee.id, date));
  if (record) {
    return { date, status: record.status, checkInAt: record.checkInAt ?? null, checkOutAt: record.checkOutAt ?? null, workedMinutes: record.workedMinutes ?? null,
      late: Boolean(record.late), lateMinutes: record.lateMinutes ?? 0, note: record.correctionReason ?? null, source: record.source };
  }
  if (date < employee.joiningDate) return { ...blank, status: 'not_joined' };
  const holiday = c.holidays.get(date);
  if (holiday) return { ...blank, status: 'holiday', note: holiday };
  if (!c.settings.workingDays.includes(weekday(date))) return { ...blank, status: 'day_off' };
  const leave = c.leaves.find((l) => l.employeeId === employee.id && l.startDate <= date && l.endDate >= date);
  if (leave) return { ...blank, status: 'leave', note: leave.type };
  return { ...blank, status: date > c.today ? 'upcoming' : 'absent' };
}

export function summarize(days: Day[]) {
  const count = (status: DayStatus) => days.filter((d) => d.status === status).length;
  return {
    present: count('present'), halfDay: count('half_day'), absent: count('absent'), leave: count('leave'), holiday: count('holiday'),
    late: days.filter((d) => d.late).length, workedMinutes: days.reduce((sum, d) => sum + (d.workedMinutes ?? 0), 0),
  };
}

export async function holidaysBetween(from: string, to: string): Promise<Map<string, string>> {
  const snap = await db().collection('holidays').where('date', '>=', dateToTs(from)).where('date', '<=', dateToTs(to)).get();
  return new Map(snap.docs.map((d) => [d.id, d.data().name as string]));
}

export async function approvedLeaves(from: string, to: string, employeeId?: string, tx?: Transaction): Promise<DocumentData[]> {
  let q = db().collection('leaves').where('status', '==', 'approved').where('endDate', '>=', dateToTs(from));
  if (employeeId) q = q.where('employeeId', '==', employeeId);
  return (await (tx ? tx.get(q) : q.get())).docs.map(toRecord).filter((l) => l.startDate <= to);
}

/** Loads everything resolveDay needs for a period, in a fixed number of queries. */
export async function loadContext(from: string, to: string, settings: CompanySettings, today: string, employeeId?: string): Promise<Context> {
  let q = db().collection('attendance').where('date', '>=', dateToTs(from)).where('date', '<=', dateToTs(to));
  if (employeeId) q = q.where('employeeId', '==', employeeId);
  const [records, leaves, holidays] = await Promise.all([q.get(), approvedLeaves(from, to, employeeId), holidaysBetween(from, to)]);
  return { records: new Map(records.docs.map((d) => [d.id, toRecord(d)])), leaves, holidays, settings, today };
}

export async function activeEmployees(): Promise<(DocumentData & { id: string; joiningDate: string; fullName: string; employeeCode: string })[]> {
  const snap = await db().collection('employees').where('archived', '==', false).where('status', '==', 'active').orderBy('fullName', 'asc')
    .select('fullName', 'employeeCode', 'departmentId', 'joiningDate').get();
  return snap.docs.map(toRecord) as never;
}

export const daysFor = (employee: { id: string; joiningDate: string }, from: string, to: string, c: Context) => eachDay(from, to).map((d) => resolveDay(employee, d, c));

/** Working days in a range: excludes weekly offs and company holidays. */
export async function countWorkingDays(from: string, to: string, settings: CompanySettings): Promise<number> {
  const holidays = await holidaysBetween(from, to);
  return eachDay(from, to).filter((d) => settings.workingDays.includes(weekday(d)) && !holidays.has(d)).length;
}

export const now = () => Timestamp.now();
