import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { parse as parseCsv } from 'csv-parse/sync';
import { PDFParse } from 'pdf-parse';
import { createWorker } from 'tesseract.js';
import { loadImage } from '@napi-rs/canvas';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { db } from '../../config/firebase.js';
import { ApiError, badRequest } from '../../utils/errors.js';
import { audit, createdMeta, toRecord, updatedMeta } from '../../utils/records.js';
import { addDays, dateIn, dateToTs, zonedToInstant } from '../../utils/dates.js';
import { invalidateHrms } from '../../utils/cache.js';
import { approvedLeaves, attendanceId, lateness, workResult } from './attendance.service.js';
import { getSettings } from '../settings/service.js';
import * as s from '../../utils/schema.js';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_ROWS = 2000;
const MAX_PDF_PAGES = 50;
const MAX_IMAGE_PIXELS = 40_000_000;
const SUPPORTED = new Set(['text/csv', 'application/csv', 'application/vnd.ms-excel', 'text/plain', 'application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const statuses = ['present', 'absent', 'leave', 'half_day', 'holiday', 'day_off'] as const;
const statusMap: Record<string, typeof statuses[number]> = {
  p: 'present', present: 'present', presentday: 'present', a: 'absent', absent: 'absent', l: 'leave', leave: 'leave', hd: 'half_day', halfday: 'half_day',
  h: 'holiday', holiday: 'holiday', wo: 'day_off', weeklyoff: 'day_off', dayoff: 'day_off',
};

interface RawRow {
  employeeId?: string;
  employeeEmail?: string;
  employeeName?: string;
  date?: string;
  checkIn?: string;
  checkOut?: string;
  status?: string;
  workingMinutes?: number;
  remarks?: string;
  rowNumber: number;
}

export interface ImportRow {
  rowNumber: number;
  employeeId: string | null;
  employeeCode: string | null;
  employeeName: string | null;
  employeeEmail: string | null;
  date: string | null;
  checkIn: string | null;
  checkOut: string | null;
  status: typeof statuses[number] | null;
  workingMinutes: number | null;
  remarks: string | null;
  state: 'valid' | 'invalid' | 'duplicate' | 'review';
  messages: string[];
}

interface EmployeeOption { id: string; employeeCode: string; fullName: string; email: string | null; joiningDate: string }

const normalize = (value: unknown) => String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const text = (value: unknown) => String(value ?? '').trim() || null;

function inferType(buffer: Buffer, mimetype: string): 'csv' | 'pdf' | 'image' {
  if (!SUPPORTED.has(mimetype)) throw badRequest('The uploaded MIME type is not supported.');
  if (buffer.subarray(0, 5).toString() === '%PDF-') return 'pdf';
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image';
  if (buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image';
  if (buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP') return 'image';
  if (mimetype === 'text/csv' || mimetype === 'application/csv' || mimetype === 'application/vnd.ms-excel' || mimetype === 'text/plain') {
    if (buffer.includes(0)) throw badRequest('The uploaded CSV contains binary data.');
    return 'csv';
  }
  throw badRequest('The file content does not match a supported CSV, PDF or image format.');
}

function headerKey(value: string): string {
  const key = normalize(value);
  if (['employeeid', 'empid', 'employee no', 'employeenumber', 'empcode', 'employeecode'].map(normalize).includes(key)) return 'employeeId';
  if (['employeeemail', 'email', 'emailid'].map(normalize).includes(key)) return 'employeeEmail';
  if (['employeename', 'name', 'staffname', 'employee'].map(normalize).includes(key)) return 'employeeName';
  if (['date', 'attendanceDate', 'day'].map(normalize).includes(key)) return 'date';
  if (['checkin', 'intime', 'starttime', 'in'].map(normalize).includes(key)) return 'checkIn';
  if (['checkout', 'outtime', 'endtime', 'out'].map(normalize).includes(key)) return 'checkOut';
  if (['status', 'attendance', 'attendanceStatus', 'mark'].map(normalize).includes(key)) return 'status';
  if (['workingMinutes', 'workingHours', 'totalHours', 'hoursWorked', 'duration'].map(normalize).includes(key)) return 'workingMinutes';
  if (['remarks', 'remark', 'note', 'notes', 'comment'].map(normalize).includes(key)) return 'remarks';
  return '';
}

function dateValue(value: unknown, month?: string): string | null {
  const raw = text(value);
  if (!raw) return null;
  if (/^20\d{2}-\d{2}-\d{2}$/.test(raw)) return raw;
  let match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/.exec(raw);
  if (match) {
    const [, first, second, year] = match;
    const y = year!.length === 2 ? `20${year}` : year;
    const day = Number(first) > 12 ? Number(first) : Number(second);
    const mon = Number(first) > 12 ? Number(second) : Number(first);
    return `${y}-${String(mon).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  match = /^(\d{1,2})$/.exec(raw);
  if (match && month) return `${month}-${raw.padStart(2, '0')}`;
  return null;
}

function parseClock(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  const match = /(?:^|\s)([01]?\d|2[0-3]):([0-5]\d)(?:\s|$)/.exec(raw);
  return match ? `${match[1]!.padStart(2, '0')}:${match[2]}` : null;
}

function parseDuration(value: unknown): number | null {
  const raw = text(value);
  if (!raw) return null;
  const clock = /^(\d{1,3}):([0-5]\d)$/.exec(raw);
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
  const labelled = /^(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+)\s*m)?$/i.exec(raw);
  if (labelled && (labelled[1] || labelled[2])) return Math.round(Number(labelled[1] ?? 0) * 60 + Number(labelled[2] ?? 0));
  const number = Number(raw);
  if (!Number.isFinite(number) || number < 0) return null;
  return number <= 24 ? Math.round(number * 60) : Math.round(number);
}

function statusValue(value: unknown): typeof statuses[number] | null {
  const raw = normalize(value);
  return statusMap[raw] ?? null;
}

function rowFromObject(row: Record<string, unknown>, rowNumber: number, mapping?: Record<string, string>): RawRow {
  const keys = Object.keys(row);
  const by = (field: string) => mapping?.[field] ? row[mapping[field]!] : row[keys.find(k => headerKey(k) === field) ?? ''];
  return { rowNumber, employeeId: text(by('employeeId')) ?? undefined, employeeEmail: text(by('employeeEmail')) ?? undefined, employeeName: text(by('employeeName')) ?? undefined, date: text(by('date')) ?? undefined, checkIn: text(by('checkIn')) ?? undefined, checkOut: text(by('checkOut')) ?? undefined, status: text(by('status')) ?? undefined, workingMinutes: parseDuration(by('workingMinutes')) ?? undefined, remarks: text(by('remarks')) ?? undefined };
}

function parseCsvRows(textValue: string, month: string | undefined, mapping?: Record<string, string>): RawRow[] {
  const table = parseCsv(textValue, { columns: true, skip_empty_lines: true, bom: true, relax_column_count: true, trim: true }) as Record<string, unknown>[];
  if (!table.length) throw badRequest('The CSV has no data rows.');
  const headers = Object.keys(table[0]!);
  const hasDate = headers.some(h => headerKey(h) === 'date');
  const dateColumns = headers.filter(h => !headerKey(h) && (/^\d{1,2}$/.test(h.trim()) || dateValue(h, month)));
  const rows: RawRow[] = [];
  table.forEach((record, index) => {
    if (hasDate || mapping?.date) rows.push(rowFromObject(record, index + 2, mapping));
    else if (dateColumns.length) {
      const base = rowFromObject(record, index + 2, mapping);
      for (const column of dateColumns) {
        const cell = text(record[column]);
        if (!cell) continue;
        const clockMatches = cell.match(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g) ?? [];
        const cellStatus = cell.split(/\s+/).map(statusValue).find(Boolean);
        rows.push({ ...base, date: dateValue(column, month) ?? undefined, checkIn: clockMatches[0], checkOut: clockMatches[1], status: cellStatus ?? (clockMatches.length ? undefined : cell), rowNumber: index + 2 });
      }
    } else rows.push(rowFromObject(record, index + 2, mapping));
  });
  return rows;
}

async function ocr(buffer: Buffer): Promise<string> {
  let worker: Awaited<ReturnType<typeof createWorker>> | null = null;
  try {
    worker = await createWorker('eng');
    const result = await Promise.race([worker.recognize(buffer), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('OCR timed out.')), 45_000))]);
    return result.data.text;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw badRequest('The file could not be read by the local OCR engine.');
  } finally {
    if (worker) await worker.terminate();
  }
}

async function extractText(buffer: Buffer, type: 'pdf' | 'image'): Promise<{ text: string; review: boolean; pages: number }> {
  if (type === 'image') {
    let image;
    try { image = await loadImage(buffer); } catch { throw badRequest('The image file is invalid or unreadable.'); }
    if (image.width * image.height > MAX_IMAGE_PIXELS) throw badRequest('The image resolution is too large.');
    return { text: await ocr(buffer), review: true, pages: 1 };
  }
  const parser = new PDFParse({ data: buffer });
  try {
    const info = await parser.getInfo();
    if (info.total > MAX_PDF_PAGES) throw badRequest(`PDF files are limited to ${MAX_PDF_PAGES} pages.`);
    const result = await parser.getText();
    let output = result.text;
    let review = false;
    if (output.trim().length < 20) {
      const screenshots = await parser.getScreenshot({ first: Math.min(info.total, 3), scale: 1.5, imageBuffer: true });
      const parts: string[] = [];
      for (const page of screenshots.pages) parts.push(await ocr(Buffer.from(page.data)));
      output = parts.join('\n');
      review = true;
    }
    return { text: output, review, pages: info.total };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw badRequest('The PDF file is invalid or unreadable.');
  } finally {
    await parser.destroy();
  }
}

function parseTextRows(value: string, type: 'csv' | 'pdf' | 'image', month?: string, mapping?: Record<string, string>): { rows: RawRow[]; review: boolean } {
  if (type === 'csv') return { rows: parseCsvRows(value, month, mapping), review: false };
  const lines = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const rows: RawRow[] = [];
  for (const [index, line] of lines.entries()) {
    const parts = line.split(/\s{2,}|\s*,\s*|\t/).map(x => x.trim()).filter(Boolean);
    const tokens = line.split(/\s+/).filter(Boolean);
    const compactDate = tokens.find(x => dateValue(x, month));
    if (parts.length < 2 && compactDate) {
      const dateIndex = tokens.indexOf(compactDate);
      const clocks = tokens.filter(x => parseClock(x)).map(x => parseClock(x)!);
      const status = tokens.map(statusValue).find(Boolean) ?? undefined;
      const beforeDate = tokens.slice(0, dateIndex);
      rows.push({ rowNumber: index + 1, employeeId: beforeDate[0], employeeName: beforeDate.slice(1).join(' ') || beforeDate[0], date: compactDate, checkIn: clocks[0], checkOut: clocks[1], status });
      continue;
    }
    if (parts.length < 2 || /employee|date|status/i.test(line) && index === 0) continue;
    const date = parts.find(x => dateValue(x, month));
    const clocks = parts.flatMap(x => x.match(/(?:^|\s)(?:[01]?\d|2[0-3]):[0-5]\d/g) ?? []).map(x => x.trim());
    const status = parts.map(statusValue).find(Boolean) ?? undefined;
    const nonMeta = parts.filter(x => x !== date && !clocks.includes(x) && !statusValue(x));
    rows.push({ rowNumber: index + 1, employeeId: nonMeta[0], employeeName: nonMeta.slice(1).join(' ') || nonMeta[0], date: date ?? undefined, checkIn: clocks[0], checkOut: clocks[1], status, remarks: type === 'image' ? 'OCR extracted. Review before saving.' : undefined });
  }
  return { rows, review: type === 'image' };
}

async function employeeOptions(): Promise<EmployeeOption[]> {
  const snap = await db().collection('employees').where('archived', '==', false).where('status', '==', 'active').limit(MAX_ROWS).get();
  return snap.docs.map(doc => {
    const record = toRecord(doc);
    return { id: doc.id, employeeCode: String(record.employeeCode ?? ''), fullName: String(record.fullName ?? ''), email: (record.email as string | null) ?? null, joiningDate: String(record.joiningDate ?? '') };
  });
}

async function linkedUserIds(employeeIds: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const unique = [...new Set(employeeIds)];
  for (let offset = 0; offset < unique.length; offset += 30) {
    const chunk = unique.slice(offset, offset + 30);
    if (!chunk.length) continue;
    const snap = await db().collection('users').where('employeeId', 'in', chunk).select('employeeId', 'active').get();
    for (const user of snap.docs) {
      const employeeId = user.get('employeeId') as string | null;
      if (employeeId && user.get('active') !== false && !result.has(employeeId)) result.set(employeeId, user.id);
    }
  }
  return result;
}

function chooseEmployee(row: RawRow, employees: EmployeeOption[]): { employee: EmployeeOption | null; messages: string[] } {
  const id = normalize(row.employeeId);
  const email = normalize(row.employeeEmail);
  const name = normalize(row.employeeName);
  const byId = employees.filter(e => normalize(e.id) === id || normalize(e.employeeCode) === id);
  if (id && byId.length === 1) return { employee: byId[0]!, messages: [] };
  if (id && byId.length > 1) return { employee: null, messages: ['Employee ID is ambiguous.'] };
  if (email) {
    const byEmail = employees.filter(e => normalize(e.email) === email);
    if (byEmail.length === 1) return { employee: byEmail[0]!, messages: [] };
  }
  if (name) {
    const byName = employees.filter(e => normalize(e.fullName) === name);
    if (byName.length === 1) return { employee: byName[0]!, messages: [] };
    if (byName.length > 1) return { employee: null, messages: ['Employee name matches more than one employee.'] };
  }
  return { employee: null, messages: ['Employee could not be matched. Select an existing employee.'] };
}

function dateRange(rows: RawRow[], month?: string): [string, string] {
  const dates = rows.map(r => r.date ? dateValue(r.date, month) : null).filter((x): x is string => Boolean(x)).sort();
  return [dates[0] ?? '9999-12-31', dates.at(-1) ?? '0001-01-01'];
}

async function validateRows(rawRows: RawRow[], options: { month?: string; review: boolean; employees: EmployeeOption[] }): Promise<ImportRow[]> {
  const settings = await getSettings();
  const current = dateIn(settings.timezone);
  const rows = rawRows.slice(0, MAX_ROWS);
  const [from, to] = dateRange(rows, options.month);
  const leaveRows = from <= to ? await approvedLeaves(from, to) : [];
  const leaveFor = (employeeId: string, date: string) => leaveRows.some(l => l.employeeId === employeeId && l.startDate <= date && l.endDate >= date);
  const selectedEmployees = rows.map(row => chooseEmployee(row, options.employees));
  const refs = rows.map((row, index) => {
    const date = dateValue(row.date, options.month);
    const employee = selectedEmployees[index]!.employee;
    return employee && date ? db().collection('attendance').doc(attendanceId(employee.id, date)) : null;
  }).filter((x): x is FirebaseFirestore.DocumentReference => Boolean(x));
  const existing = new Set<string>();
  for (let i = 0; i < refs.length; i += 200) for (const snap of await db().getAll(...refs.slice(i, i + 200))) if (snap.exists) existing.add(snap.id);
  const seen = new Set<string>();
  return rows.map((raw, index) => {
    const selected = selectedEmployees[index]!;
    const messages = [...selected.messages];
    const employee = selected.employee;
    const date = dateValue(raw.date, options.month);
    const checkIn = parseClock(raw.checkIn);
    const checkOut = parseClock(raw.checkOut);
    const status = statusValue(raw.status);
    if (!date) messages.push('Enter a valid attendance date.');
    if (date && date > current) messages.push('Attendance cannot be in the future.');
    if (employee && date && date < employee.joiningDate) messages.push('Attendance date is before the employee joined.');
    if (!status) messages.push('Attendance status is missing or unsupported.');
    if (status && (status === 'present' || status === 'half_day') && !checkIn) messages.push('Check-in is required for this status.');
    if (checkOut && !checkIn) messages.push('Check-out requires a check-in.');
    let workedMinutes: number | null = raw.workingMinutes ?? null;
    if (workedMinutes !== null && (workedMinutes < 0 || workedMinutes > 16 * 60)) messages.push('Working hours must be between 0 and 16 hours.');
    if (employee && date && checkIn) {
      try {
        const checkInDate = zonedToInstant(date, checkIn, settings.timezone);
        const checkOutDate = checkOut ? zonedToInstant(checkOut < checkIn ? addDays(date, 1) : date, checkOut, settings.timezone) : null;
        if (checkOutDate && checkOutDate.getTime() <= checkInDate.getTime()) messages.push('Check-out must be after check-in.');
        if (checkOutDate && checkOutDate.getTime() - checkInDate.getTime() > 16 * 3_600_000) messages.push('Check-out must be within 16 hours.');
        if ((checkOutDate ?? checkInDate).getTime() > Date.now()) messages.push('Attendance times cannot be in the future.');
        if (checkOutDate && messages.length === selected.messages.length) workedMinutes = workResult(checkInDate, checkOutDate, settings).workedMinutes;
      } catch { messages.push('Attendance time is invalid.'); }
    }
    if (employee && date && status === 'leave' && !leaveFor(employee.id, date)) messages.push('No approved leave exists for this employee and date.');
    if (employee && date && (status === 'present' || status === 'half_day') && leaveFor(employee.id, date)) messages.push('This date has an approved leave conflict.');
    const key = employee && date ? attendanceId(employee.id, date) : null;
    const duplicate = key ? existing.has(key) || seen.has(key) : false;
    if (key) seen.add(key);
    const state = messages.length ? (options.review ? 'review' : 'invalid') : duplicate ? 'duplicate' : 'valid';
    return { rowNumber: raw.rowNumber, employeeId: employee?.id ?? null, employeeCode: employee?.employeeCode ?? text(raw.employeeId), employeeName: employee?.fullName ?? text(raw.employeeName), employeeEmail: employee?.email ?? text(raw.employeeEmail), date, checkIn, checkOut, status, workingMinutes: workedMinutes, remarks: text(raw.remarks), state, messages };
  });
}

const importRowSchema = s.body({ rowNumber: s.int(1, 100000), employeeId: s.optId, date: s.optDate, checkIn: s.optTime, checkOut: s.optTime, status: s.oneOf(statuses), workingMinutes: { type: ['number', 'null'], minimum: 0, maximum: 960 }, remarks: s.optText(500) }, ['rowNumber', 'employeeId', 'date', 'status']);

export async function attendanceImportRoutes(app: FastifyInstance): Promise<void> {
  app.post('/import/preview', { config: { perm: 'attendance.manage' }, bodyLimit: MAX_FILE_BYTES + 1024 * 1024 }, async req => {
    const file = await req.file({ limits: { files: 1, fileSize: MAX_FILE_BYTES, fields: 4 } });
    if (!file) throw badRequest('Choose an attendance file.');
    const buffer = await file.toBuffer();
    const type = inferType(buffer, file.mimetype);
    const fields = file.fields as Record<string, { value?: string } | undefined>;
    const month = text(fields.month?.value) ?? undefined;
    if (month && !/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)) throw badRequest('Choose a valid attendance month.');
    let mapping: Record<string, string> | undefined;
    const mappingText = text(fields.mapping?.value);
    if (mappingText) { try { mapping = JSON.parse(mappingText) as Record<string, string>; } catch { throw badRequest('Column mapping must be valid JSON.'); } }
    let extracted = '';
    let review = false;
    if (type === 'csv') extracted = buffer.toString('utf8');
    else ({ text: extracted, review } = await extractText(buffer, type));
    const parsed = parseTextRows(extracted, type, month, mapping);
    review ||= parsed.review;
    if (!parsed.rows.length) throw badRequest('No attendance rows could be extracted. Use the preview mapping fields or a CSV template.');
    if (parsed.rows.length > MAX_ROWS) throw badRequest(`Imports are limited to ${MAX_ROWS} rows.`);
    const employees = await employeeOptions();
    const rows = await validateRows(parsed.rows, { month, review, employees });
    const summary = { total: rows.length, valid: rows.filter(r => r.state === 'valid').length, invalid: rows.filter(r => r.state === 'invalid').length, duplicate: rows.filter(r => r.state === 'duplicate').length, unknownEmployees: rows.filter(r => !r.employeeId).length, manualReview: rows.filter(r => r.state === 'review').length };
    return { success: true, data: { importId: `att_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`, fileName: file.filename.slice(0, 255), fileType: type, rows, summary, employees, mappingRequired: rows.some(r => !r.employeeId), extractedForReview: review } };
  });

  app.post('/import/confirm', { config: { perm: 'attendance.manage' }, schema: { body: s.body({ importId: s.text(100), fileName: s.optText(255), fileType: s.oneOf(['csv', 'pdf', 'image']), duplicateMode: s.oneOf(['skip', 'update']), rows: { type: 'array', minItems: 1, maxItems: MAX_ROWS, items: importRowSchema } }, ['importId', 'duplicateMode', 'rows']) } }, async req => {
    const body = req.body as { importId: string; fileName?: string | null; fileType?: string; duplicateMode: 'skip' | 'update'; rows: Array<ImportRow & { employeeId: string; date: string; status: typeof statuses[number] }> };
    const employees = await employeeOptions();
    const raw: RawRow[] = body.rows.map(row => ({ rowNumber: row.rowNumber, employeeId: row.employeeId ?? undefined, date: row.date ?? undefined, checkIn: row.checkIn ?? undefined, checkOut: row.checkOut ?? undefined, status: row.status ?? undefined, workingMinutes: row.workingMinutes ?? undefined, remarks: row.remarks ?? undefined }));
    const validated = await validateRows(raw, { review: false, employees });
    const invalid = validated.filter(row => row.state === 'invalid' || row.state === 'review' || !row.employeeId || !row.date || !row.status);
    if (invalid.length) throw badRequest(`${invalid.length} row(s) need correction before import.`);
    const settings = await getSettings();
    const employeeUids = await linkedUserIds(validated.flatMap(row => row.employeeId ? [row.employeeId] : []));
    let imported = 0;
    let skipped = 0;
    const records = validated.filter((row): row is ImportRow & { employeeId: string; date: string; status: typeof statuses[number] } => Boolean(row.employeeId && row.date && row.status));
    const deduplicated: typeof records = [];
    const submittedIds = new Set<string>();
    for (const row of records) {
      const key = attendanceId(row.employeeId, row.date);
      if (submittedIds.has(key)) { skipped++; continue; }
      submittedIds.add(key);
      deduplicated.push(row);
    }
    for (let offset = 0; offset < deduplicated.length; offset += 200) {
      const chunk = deduplicated.slice(offset, offset + 200);
      const result = await db().runTransaction(async tx => {
        const refs = chunk.map(row => db().collection('attendance').doc(attendanceId(row.employeeId, row.date)));
        const snapshots = await tx.getAll(...refs);
        let importedInTransaction = 0;
        let skippedInTransaction = 0;
        for (const [index, row] of chunk.entries()) {
          const ref = refs[index]!;
          const existing = snapshots[index]!;
          if (existing.exists && body.duplicateMode === 'skip') { skippedInTransaction++; continue; }
          const employee = employees.find(e => e.id === row.employeeId)!;
          const checkIn = row.checkIn ? zonedToInstant(row.date, row.checkIn, settings.timezone) : null;
          const checkOut = checkIn && row.checkOut ? zonedToInstant(row.checkOut < row.checkIn! ? addDays(row.date, 1) : row.date, row.checkOut, settings.timezone) : null;
          const values = { employeeId: employee.id, employeeUid: employeeUids.get(employee.id) ?? null, employeeName: employee.fullName, date: dateToTs(row.date), status: row.status, checkInAt: checkIn ? Timestamp.fromDate(checkIn) : null, checkOutAt: checkOut ? Timestamp.fromDate(checkOut) : null, workedMinutes: row.workingMinutes, ...(checkIn ? lateness(checkIn, settings) : { late: false, lateMinutes: 0 }), source: 'IMPORT', importId: body.importId, correctionReason: row.remarks ?? 'Imported attendance' };
          if (existing.exists) tx.update(ref, { ...values, ...updatedMeta(req.user) }); else tx.create(ref, { ...values, ...createdMeta(req.user) });
          importedInTransaction++;
        }
        return { imported: importedInTransaction, skipped: skippedInTransaction };
      });
      imported += result.imported;
      skipped += result.skipped;
    }
    const importRef = db().collection('attendanceImports').doc(body.importId);
    await importRef.set({ importId: body.importId, fileName: body.fileName ?? null, fileType: body.fileType ?? null, importedBy: req.user.uid, importedAt: FieldValue.serverTimestamp(), totalRecords: records.length, successfullyImported: imported, skippedRecords: skipped, failedRecords: invalid.length, status: invalid.length ? 'partial' : 'completed' });
    const writer = db().batch();
    audit(writer, req.user, { action: 'attendance_import', entity: 'attendanceImports', entityId: body.importId, summary: `Imported ${imported} attendance records`, fields: ['fileName', 'totalRecords', 'successfullyImported', 'skippedRecords', 'failedRecords'] });
    await writer.commit();
    await invalidateHrms();
    return { success: true, data: { importId: body.importId, imported, skipped, failed: invalid.length, total: records.length } };
  });

  app.get('/import/history', { config: { perm: 'attendance.manage' } }, async req => {
    const limit = Math.min(Number((req.query as { limit?: string }).limit ?? 50), 100);
    const snap = await db().collection('attendanceImports').orderBy('importedAt', 'desc').limit(limit).get();
    return { success: true, data: snap.docs.map(toRecord) };
  });
}
