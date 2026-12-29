import { parse as parseCsv } from 'csv-parse/sync';
import { badRequest, ApiError } from '../../utils/errors.js';
import { ATTENDANCE_STATUS } from '../../config/constants.js';

export const MAX_ROWS = 2000;
export const statuses = ATTENDANCE_STATUS;
const statusMap: Record<string, typeof statuses[number]> = {
  p: 'present', present: 'present', presentday: 'present', a: 'absent', absent: 'absent', l: 'leave', leave: 'leave', hd: 'half_day', halfday: 'half_day',
  h: 'holiday', holiday: 'holiday', wo: 'day_off', woi: 'day_off', 'wo-i': 'day_off', weeklyoff: 'day_off', dayoff: 'day_off', na: 'absent',
};

export interface RawRow {
  employeeId?: string;
  employeeEmail?: string;
  employeeName?: string;
  date?: string;
  checkIn?: string;
  checkOut?: string;
  status?: string;
  workingMinutes?: number;
  problems?: string[];
  remarks?: string;
  rowNumber: number;
}


const normalize = (value: unknown) => String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
export const text = (value: unknown) => String(value ?? '').trim() || null;


function headerKey(value: string): string {
  const key = normalize(value);
  if (['employeeid', 'empid', 'staffid', 'employeenumber', 'staffcode', 'employee no', 'employeenumber', 'empcode', 'employeecode'].map(normalize).includes(key)) return 'employeeId';
  if (['employeeemail', 'email', 'emailid'].map(normalize).includes(key)) return 'employeeEmail';
  if (['employeename', 'name', 'staffname', 'employee'].map(normalize).includes(key)) return 'employeeName';
  if (['date', 'attendanceDate', 'day'].map(normalize).includes(key)) return 'date';
  if (['checkin', 'intime', 'starttime', 'in'].map(normalize).includes(key)) return 'checkIn';
  if (['checkout', 'outtime', 'endtime', 'out'].map(normalize).includes(key)) return 'checkOut';
  if (['status', 'attendance', 'attendanceStatus', 'mark'].map(normalize).includes(key)) return 'status';
  if (['workingMinutes','workedMinutes','hours', 'workingHours', 'totalHours', 'hoursWorked', 'duration'].map(normalize).includes(key)) return 'workingMinutes';
  if (['remarks', 'remark', 'note', 'notes', 'comment'].map(normalize).includes(key)) return 'remarks';
  return '';
}



/** Indian exports use day first. Accept unambiguous month-first dates and ISO as well. */
export function dateValue(value: unknown, month?: string): string | null {
  const raw = text(value);
  if (!raw) return null;
  let iso = raw;
  const match = /^(\d{1,2})[./-](\d{1,2})[./-](\d{2}|\d{4})$/.exec(raw);
  if (match) {
    const [, a, b, year] = match;
    const [day, mon] = Number(b) > 12 ? [b, a] : [a, b];
    iso = [year.length === 2 ? '20' + year : year, mon.padStart(2, '0'), day.padStart(2, '0')].join('-');
  } else if (month && /^\d{1,2}$/.test(raw)) iso = month + '-' + raw.padStart(2, '0');
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(iso)) return null;
  const d = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(d.valueOf()) && d.toISOString().slice(0, 10) === iso ? iso : null;
}

export function parseClock(value: unknown): string | null {
  const match = /^(\d{1,2}):([0-5]\d)(?::[0-5]\d)?\s*(am|pm)?$/i.exec(text(value) ?? '');
  if (!match) return null;
  let hours = Number(match[1]);
  if (match[3]) {
    if (hours < 1 || hours > 12) return null;
    hours = hours % 12 + (match[3].toLowerCase() === 'pm' ? 12 : 0);
  }
  return hours < 24 ? String(hours).padStart(2,'0') + ':' + match[2] : null;
}

function parseDuration(raw: string, minutes: boolean): number | null {
  const clock = /^(\d{1,3}):([0-5]\d)$/.exec(raw);
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
  const labelled = /^(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+)\s*m)?$/i.exec(raw);
  if (labelled && (labelled[1] || labelled[2])) return Math.round(Number(labelled[1] ?? 0) * 60 + Number(labelled[2] ?? 0));
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return null;
  return minutes ? Number(raw) : Math.round(Number(raw) * 60);
}

export function statusValue(value: unknown): typeof statuses[number] | null {
  const raw = normalize(value);
  return Object.hasOwn(statusMap, raw) ? statusMap[raw]! : null;
}

const fields = ['employeeId','employeeName','employeeEmail','date','checkIn','checkOut','status','workingMinutes','remarks'];
export function parseMapping(input: string | null): Record<string,string> {
  if (!input) return {};
  let parsed;
  try { parsed = JSON.parse(input); } catch { throw badRequest('Column mapping must be valid JSON.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      Object.entries(parsed).some(([key, value]) => !fields.includes(key) || typeof value !== 'string')) {
    throw badRequest('Choose a valid mapping for each column.');
  }
  return parsed;
}

const clocksIn = (cell: string) => cell.match(/\b\d{1,2}:\d{2}(?::\d{2})?(?:[ \t]*(?:am|pm))?\b/gi) ?? [];
const dateColumn = (s: string) => /^\d{1,2}$|^20\d\d-\d\d-\d\d$|^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/.test(s);
function parseTable(table: string[][], month?: string, mapping: Record<string,string> = {}): RawRow[] {
  const headers = table[0]?.map(h => h.trim());
  if (!headers?.length || table.length < 2) throw badRequest('The sheet has no data rows.');
  if (headers.length > 128 || headers.some(h => !h) || new Set(headers).size !== headers.length)
    throw badRequest('Use unique, non-empty column headings and at most 128 columns.');
  const columns = new Map<string,number>();
  for (const field of fields) {
    const index = mapping[field] ? headers.indexOf(mapping[field]) : headers.findIndex(h => headerKey(h) === field);
    if (mapping[field] && index < 0) throw badRequest('A mapped heading was not found. Check column mapping.');
    if (index >= 0) {
      if ([...columns.values()].includes(index)) throw badRequest('Use each column only once.');
      columns.set(field,index);
    }
  }
  const days = columns.has('date') ? [] : headers.flatMap((h,i) => dateColumn(h) && ![...columns.values()].includes(i) ? [i] : []);
  if (days.some(i => /^\d{1,2}$/.test(headers[i])) && !month) throw badRequest('Choose the attendance month for numbered day columns.');
  const rows: RawRow[] = [];
  for (const [i, record] of table.slice(1).entries()) {
    if (record.length > headers.length) throw badRequest('Too many values in row ' + (i+2) + '. Check the CSV delimiter or quotes.');
    const read = (field: string) => text(record[columns.get(field) ?? -1]) ?? undefined;
    const base: RawRow = { rowNumber:i+2, employeeId:read('employeeId'), employeeName:read('employeeName'), employeeEmail:read('employeeEmail'), remarks:read('remarks') };
    if (days.length) {
      for (const j of days) {
        const cell = text(record[j]);
        if (!cell) continue;
        const clocks = clocksIn(cell);
        const status = statusValue(cell) ?? cell.split(/[\s,|]+/).map(statusValue).find(Boolean) ?? cell;
        rows.push({...base, date:headers[j], status, checkIn:clocks[0], checkOut:clocks[1],
          problems:clocks.length > 2 ? ['Review the extra times in this cell.'] : []});
      }
    } else {
      const hours = read('workingMinutes');
      const duration = hours ? parseDuration(hours, /min/i.test(headers[columns.get('workingMinutes')!])) : null;
      rows.push({...base, date:read('date'), checkIn:read('checkIn'), checkOut:read('checkOut'), status:read('status'),
        workingMinutes:duration ?? undefined, problems:hours && duration === null ? ['Invalid working hours.'] : []});
    }
    if (rows.length > MAX_ROWS) throw badRequest('Imports are limited to 2,000 rows.');
  }
  return rows;
}

export function csvRows(input: string, month?: string, mapping?: Record<string,string>): RawRow[] {
  try {
    const delimiter = input.split(/\r?\n/,1)[0].includes('\t') ? '\t' : input.split(/\r?\n/,1)[0].includes(';') && !input.split(/\r?\n/,1)[0].includes(',') ? ';' : ',';
    const table = parseCsv(input, {delimiter, skip_empty_lines:true, bom:true, relax_column_count_less:true, trim:true,
      max_record_size:64 * 1024, to:MAX_ROWS+2}) as string[][];
    if (table.length > MAX_ROWS+1) throw badRequest('Imports are limited to 2,000 source rows.');
    return parseTable(table,month,mapping);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw badRequest('Invalid CSV. Check delimiters, quotes and column counts.');
  }
}

/** Prefer a table with explicit headings. Unstructured pages are always editable. */
export function pageRows(input:string, month?:string): RawRow[] {
  const lines = input.split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
  const cells = lines.map(line=>line.split(/\s{2,}|\s*,\s*|\t/).map(s=>s.trim()));
  const start = cells.findIndex(row=>row.some(h=>headerKey(h).startsWith('employee')) && row.some(h=>headerKey(h)==='date'||dateColumn(h)));
  if (start >= 0 && cells.slice(start+1).every(r=>r.length === cells[start].length)) return parseTable(cells.slice(start),month);
  const rows: RawRow[] = [];
  for (const [index,line] of lines.entries()) {
    if (index === start || /^(?:employee|emp|staff)[\s_]+(?:id|code|name).*\b(?:date|status)\b/i.test(line)) continue;
    const tokens = line.split(/[\s,|]+/).filter(Boolean);
    const pos = tokens.findIndex(t=>dateColumn(t) && t.length>2);
    const clocks = clocksIn(line);
    const status = tokens.slice(pos+1).map(statusValue).find(Boolean);
    if (pos < 0 && !clocks.length && !status) continue;
    const before = tokens.slice(0,pos<0 ? 1 : pos);
    const first = before[0] ?? '';
    const email = before.find(t=>t.includes('@'));
    const id = !first.includes('@') && (before.length===1 || /[\d_-]/.test(first)) ? first : undefined;
    const name = before.filter(t=>t!==id && t!==email).join(' ');
    rows.push({ rowNumber:index+1,employeeId:id,employeeName:name || undefined,employeeEmail:email,
      date:tokens[pos],status:status ?? undefined,checkIn:clocks[0],checkOut:clocks[1],
      problems:clocks.length>2?['Review the extra times in this row.']:[] });
  }
  return rows;
}

/** Secureye/ONtime monthly punch report: one employee block followed by 30
 * day cells, where a cell is either a status token or one/two clock tokens. */
export function punchReportRows(input: string, month?: string): RawRow[] {
  const lines = input.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const starts = lines.map((line, i) => /^(\d+)\s+[A-Za-z]/.test(line) ? i : -1).filter(i => i >= 0);
  // A scanned page has no employee lines here; it must reach OCR even without a month.
  if (!starts.length) return [];
  if (!month) throw badRequest('Choose the attendance month for numbered day columns.');
  const rows: RawRow[] = [];
  const clock = /^\d{1,2}:\d{2}$/;
  const marker = /^(?:A|NA|WO-I|WO)$/i;
  for (let n = 0; n < starts.length; n++) {
    const block = lines.slice(starts[n], starts[n + 1] ?? lines.length).join(' ');
    const head = /^(\d+)\s+/.exec(block);
    if (!head) continue;
    const employeeId = head[1]!;
    const rest = block.slice(head[0].length);
    const firstData = rest.search(/(?:\d{1,2}:\d{2}|\b(?:A|NA|WO-I|WO)\b)/i);
    if (firstData < 0) continue;
    const employeeName = rest.slice(0, firstData).trim();
    const tokens = rest.slice(firstData).split(/\s+/).filter(Boolean);
    let pos = 0;
    for (let day = 1; day <= 31 && pos < tokens.length; day++) {
      const first = tokens[pos++];
      if (!first) break;
      let status: string | undefined;
      let checkIn: string | undefined;
      let checkOut: string | undefined;
      if (marker.test(first)) status = first;
      else if (clock.test(first)) {
        checkIn = first;
        if (clock.test(tokens[pos] ?? '')) checkOut = tokens[pos++];
        status = 'present';
      } else continue;
      rows.push({ rowNumber: rows.length + 1, employeeId, employeeName,
        date: dateValue(String(day), month) ?? undefined, checkIn, checkOut, status });
    }
  }
  return rows;
}
