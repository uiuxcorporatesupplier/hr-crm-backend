import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { FieldValue, Timestamp, type Transaction } from 'firebase-admin/firestore';
import { db } from '../../config/firebase.js';
import { ApiError, badRequest, conflict } from '../../utils/errors.js';
import { audit, createdMeta, toRecord, updatedMeta } from '../../utils/records.js';
import { addDays, dateIn, dateToTs, zonedToInstant } from '../../utils/dates.js';
import { invalidateHrms } from '../../utils/cache.js';
import { approvedLeaves, attendanceId, lateness, workResult } from './attendance.service.js';
import { getSettings } from '../settings/service.js';
import * as s from '../../utils/schema.js';
import { MAX_ROWS, dateValue, parseClock, parseMapping, statuses, statusValue, text, type RawRow } from './attendance-sheet.js';
import { extractSheet } from './attendance-extraction.js';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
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
  lateMinutes: number;
  existingVersion: string | null;
  repeated: boolean;
}

interface EmployeeOption { id: string; employeeCode: string; fullName: string; email: string | null; joiningDate: string }


async function employeeOptions(tx?: Transaction, ids?: string[]): Promise<EmployeeOption[]> {
  const employees = db().collection('employees');
  const snap = tx && ids
    ? {docs: (await tx.getAll(...[...new Set(ids)].map(id=>employees.doc(id)))).filter(d=>d.get('status')==='active' && d.get('archived')===false)}
    : await employees.where('archived','==',false).where('status','==','active').select('employeeCode','fullName','email','joiningDate').get();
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



const matchText = (s?:string|null) => s?.trim().toLowerCase().replace(/\s+/g,' ') ?? '';

function chooseEmployee(row: RawRow, employees: EmployeeOption[], internal: boolean): { employee: EmployeeOption | null; messages: string[] } {
  const id = row.employeeId?.trim();
  const email = matchText(row.employeeEmail);
  const name = matchText(row.employeeName);
  const matches = employees.filter(e=>id ? e.id===id || (!internal && matchText(e.employeeCode)===matchText(id))
    : email ? matchText(e.email)===email : Boolean(name && matchText(e.fullName)===name));
  if (!matches.length) return {employee:null,messages:['Employee could not be matched. Select an existing employee.']};
  if (matches.length>1) return {employee:null,messages:['Multiple employees match. Select the correct employee.']};
  const employee = matches[0];
  if ((email && email!==matchText(employee.email)) || (name && name!==matchText(employee.fullName))) {
    return {employee:null,messages:['The employee details disagree. Verify the employee.']};
  }
  return {employee,messages:[]};
}

type Options = { month?:string; review:boolean; employees:EmployeeOption[]; internal?:boolean; tx?:Transaction };
async function validateRows(rows:RawRow[], options:Options):Promise<ImportRow[]> {
  const {tx,review} = options;
  const settings = await getSettings();
  const current = dateIn(settings.timezone);
  const dates = rows.map(row=>dateValue(row.date,options.month));
  const range = dates.filter((d):d is string=>Boolean(d)).sort();
  const leaveRows = range.length ? await approvedLeaves(range[0],range.at(-1)!,undefined,tx) : [];
  const selected = rows.map(row=>chooseEmployee(row,options.employees,!!options.internal));
  const keys = selected.map(({employee},i)=>employee && dates[i] ? attendanceId(employee.id,dates[i]!) : null);
  const refs = [...new Set(keys.filter((k):k is string=>!!k))].map(k=>db().collection('attendance').doc(k));
  const versions = new Map<string,string>();
  for (let i=0;i<refs.length;i+=200) {
    const chunk = refs.slice(i,i+200);
    const snapshots = tx ? await tx.getAll(...chunk) : await db().getAll(...chunk);
    for (const snap of snapshots) if (snap.updateTime) versions.set(snap.id,snap.updateTime.seconds+'-'+snap.updateTime.nanoseconds);
  }
  const seen = new Map<string,string>();
  return rows.map((raw,i)=>{
    const {employee,messages} = selected[i];
    messages.push(...(raw.problems ?? []));
    const date = dates[i], key = keys[i];
    const checkIn = parseClock(raw.checkIn), checkOut = parseClock(raw.checkOut);
    const status = statusValue(raw.status);
    const worked = status==='present'||status==='half_day';
    const remarks = text(raw.remarks);
    let workingMinutes = raw.workingMinutes ?? null;
    let lateMinutes = 0;
    if (!date) messages.push('Enter a valid attendance date.');
    if (date && date>current) messages.push('Attendance cannot be in the future.');
    if (employee && date && date<employee.joiningDate) messages.push('Date is before the employee joined.');
    if (!status) messages.push('Choose a supported attendance status.');
    if (raw.checkIn && !checkIn) messages.push('Invalid check-in time.');
    if (raw.checkOut && !checkOut) messages.push('Invalid check-out time.');
    if (worked && !checkIn) messages.push('Enter a check-in time.');
    if (checkOut && !checkIn) messages.push('Check-out requires a check-in.');
    if (remarks && remarks.length>500) messages.push('Shorten remarks to 500 characters.');
    if (!worked && status && (checkIn || checkOut || workingMinutes)) messages.push('Remove times and hours for a non-working status.');
    if (workingMinutes!==null && (!Number.isInteger(workingMinutes)||workingMinutes<0||workingMinutes>960)) {
      messages.push('Working time must be 0 to 960 whole minutes.');
      workingMinutes = null;
    }
    if (date && checkIn) {
      const start = zonedToInstant(date,checkIn,settings.timezone);
      const end = checkOut ? zonedToInstant(checkOut<checkIn ? addDays(date,1):date,checkOut,settings.timezone) : null;
      if ((end ?? start).valueOf() > Date.now()) messages.push('Attendance times cannot be in the future.');
      lateMinutes = lateness(start,settings).lateMinutes;
      if (end) {
        const minutes = workResult(start,end,settings).workedMinutes;
        if (minutes<=0 || minutes>960) messages.push('Check-out must be after check-in and within 16 hours.');
        else {
          if (workingMinutes!==null && minutes!==workingMinutes) messages.push('Hours disagree with the times. Verify the calculated duration.');
          workingMinutes = minutes;
        }
      }
    }
    if (employee && date) {
      const onLeave = leaveRows.some(l=>l.employeeId===employee.id && l.startDate<=date && l.endDate>=date);
      if (status==='leave' && !onLeave) messages.push('No approved leave exists for this employee and date.');
      if (onLeave && status!=='leave') messages.push('This date has an approved leave conflict.');
    }
    const repeated = !!key && seen.has(key);
    const existingVersion = key ? versions.get(key) ?? null : null;
    if (key) {
      const signature = JSON.stringify([status,checkIn,checkOut,workingMinutes,remarks]);
      if (repeated && seen.get(key)!==signature) messages.push('Conflicting rows for this employee and date. Correct or remove one.');
      seen.set(key,signature);
    }
    const state = messages.length ? 'invalid' : repeated || existingVersion ? 'duplicate' : review ? 'review' : 'valid';
    return {rowNumber:raw.rowNumber,employeeId:employee?.id ?? null,employeeCode:employee?.employeeCode ?? text(raw.employeeId),
      employeeName:employee?.fullName ?? text(raw.employeeName),employeeEmail:employee?.email ?? text(raw.employeeEmail),date,checkIn,checkOut,
      status,workingMinutes,remarks,state,messages,lateMinutes,existingVersion,repeated};
  });
}

function summarize(rows:ImportRow[]) {
  const count = (state:ImportRow['state'])=>rows.filter(r=>r.state===state).length;
  return {total:rows.length,valid:count('valid'),invalid:count('invalid'),duplicate:count('duplicate'),
    unknownEmployees:rows.filter(r=>!r.employeeId).length,manualReview:count('review')};
}

const rowFields = {
  rowNumber:s.int(1,100000), employeeId:s.optId, date:s.optDate, checkIn:s.optTime, checkOut:s.optTime,
  status:s.oneOf(statuses), workingMinutes:{type:['integer','null'],minimum:0,maximum:960},
  remarks:s.optText(500), existingVersion:s.optText(40),
};
const required = ['rowNumber','employeeId','date','status'];
const rowArray = (editable=false)=>({type:'array',minItems:1,maxItems:MAX_ROWS,items:s.body(editable
  ? {...rowFields,status:{anyOf:[rowFields.status,{type:'null'}]}} : rowFields,required)});
type Input = Pick<ImportRow,'rowNumber'|'employeeId'|'date'|'status'|'checkIn'|'checkOut'|'remarks'|'workingMinutes'|'existingVersion'>;
const asRaw = (row:Input):RawRow=>({rowNumber:row.rowNumber,employeeId:row.employeeId ?? undefined,date:row.date ?? undefined,checkIn:row.checkIn ?? undefined,
  checkOut:row.checkOut ?? undefined,status:row.status ?? undefined,workingMinutes:row.workingMinutes ?? undefined,remarks:row.remarks ?? undefined});
const manage = {perm:'attendance.manage'} as const;

export async function attendanceImportRoutes(app:FastifyInstance):Promise<void> {
  app.post('/import/preview',{config:manage,bodyLimit:MAX_FILE_BYTES + 1024*1024},async req=>{
    if (!req.isMultipart()) throw badRequest('Choose an attendance file.');
    let file: {name:string;mime:string;buffer:Buffer} | undefined;
    const fields = new Map<string,string>();
    // Read the complete multipart stream so metadata after the file is not lost.
    for await (const part of req.parts({limits:{files:1,fields:4,fileSize:MAX_FILE_BYTES,fieldSize:8192}})) {
      if (part.type==='file') {
        const buffer = await part.toBuffer();
        if (part.file.truncated) throw new ApiError(413,'FILE_TOO_LARGE','The file must be 10 MB or smaller.');
        file = {name:part.filename.slice(0,255),mime:part.mimetype,buffer};
      } else if (typeof part.value==='string') fields.set(part.fieldname,part.value);
    }
    if (!file) throw badRequest('Choose an attendance file.');
    const month = text(fields.get('month')) ?? undefined;
    if (month && !/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)) throw badRequest('Choose a valid attendance month.');
    const mapping = parseMapping(text(fields.get('mapping')));
    const extracted = await extractSheet(file.buffer,file.mime,month,mapping);
    if (!extracted.rows.length) throw badRequest('No attendance rows found. Check the month and column mapping or use the CSV template.');
    if (extracted.rows.length>MAX_ROWS) throw badRequest('Imports are limited to 2,000 rows.');
    const employees = await employeeOptions();
    const rows = await validateRows(extracted.rows,{month,review:extracted.review,employees});
    const importId = (extracted.review?'att_scan_':'att_') + randomBytes(16).toString('hex');
    return s.send({importId,fileName:file.name,fileType:extracted.type,rows,summary:summarize(rows),employees,
      mappingRequired:rows.some(r=>!r.employeeId),extractedForReview:extracted.review});
  });

  app.post('/import/validate',{config:manage,schema:{body:s.body({rows:rowArray(true)},['rows'])}},async req=>{
    const {rows:input} = req.body as {rows:Input[]};
    const rows = await validateRows(input.map(asRaw),{review:false,employees:await employeeOptions(),internal:true});
    return s.send({rows,summary:summarize(rows)});
  });

  app.post('/import/confirm',{config:manage,schema:{body:s.body({
    importId:s.id,fileName:s.optText(255),fileType:s.oneOf(['csv','pdf','image']),duplicateMode:s.oneOf(['skip','update']),
    updateConfirmed:s.bool,reviewConfirmed:s.bool,rows:rowArray(),
  },['importId','duplicateMode','rows'])}},async req=>{
    const body = req.body as {importId:string;fileName?:string;fileType?:string;duplicateMode:'skip'|'update';updateConfirmed?:boolean;reviewConfirmed?:boolean;rows:Input[]};
    const {importId,duplicateMode} = body;
    if ((body.fileType==='image'||importId.startsWith('att_scan_')) && !body.reviewConfirmed) throw badRequest('Review and confirm the scanned rows before saving.');
    if (duplicateMode==='update' && !body.updateConfirmed) throw badRequest('Confirm updates to existing attendance records.');
    if (body.rows.some(r=>!r.employeeId||!r.date||!r.status)) throw badRequest('Choose an employee, date and status for every row.');
    const input = body.rows.map(asRaw);
    const ids = input.map(r=>r.employeeId!);
    const hash = createHash('sha256').update(JSON.stringify([req.user.uid,body.fileName,body.fileType,duplicateMode,input])).digest('hex');
    const importRef = db().collection('attendanceImports').doc(importId);
    // Store the result, history and audit in the same commit as the records.
    // A retry after a lost response must never overwrite the first import receipt.
    const result = await db().runTransaction(async tx=>{
      const receipt = (await tx.get(importRef)).data();
      if (receipt) {
        if (receipt.requestHash!==hash) throw conflict('This import has already been confirmed. Start a new preview.');
        return {importId,imported:receipt.successfullyImported,skipped:receipt.skippedRecords,failed:receipt.failedRecords,total:receipt.totalRecords};
      }
      const employees = await employeeOptions(tx,ids);
      const rows = await validateRows(input,{review:false,employees,internal:true,tx});
      const invalid = rows.filter(row=>row.state==='invalid');
      if (invalid.length) throw badRequest('Row '+invalid[0].rowNumber+' needs correction. '+invalid[0].messages[0]);
      const settings = await getSettings();
      const employeeUids = await linkedUserIds(ids);
      let imported = 0, updated = 0;
      for (const [index,row] of rows.entries()) {
        if (row.repeated || (row.existingVersion && duplicateMode==='skip')) continue;
        if (duplicateMode==='update' && (body.rows[index].existingVersion ?? null)!==row.existingVersion)
          throw conflict('Attendance changed since the preview. Recheck the rows before updating.');
        const employeeId = row.employeeId!, date = row.date!;
        const ref = db().collection('attendance').doc(attendanceId(employeeId,date));
        const start = row.checkIn ? zonedToInstant(date,row.checkIn,settings.timezone) : null;
        const end = start && row.checkOut ? zonedToInstant(row.checkOut < row.checkIn! ? addDays(date,1) : date,row.checkOut,settings.timezone) : null;
        const values = {employeeId,employeeUid:employeeUids.get(employeeId) ?? null,employeeName:row.employeeName,date:dateToTs(date),status:row.status,
          checkInAt:start && Timestamp.fromDate(start),checkOutAt:end && Timestamp.fromDate(end),workedMinutes:row.workingMinutes,
          late:row.lateMinutes>0,lateMinutes:row.lateMinutes,source:'IMPORT',importId,correctionReason:row.remarks ?? 'Imported attendance'};
        if (row.existingVersion) {
          tx.update(ref,{...values,...updatedMeta(req.user)});
          updated++;
        } else tx.create(ref,{...values,...createdMeta(req.user)});
        imported++;
      }
      const total = rows.length, skipped = total-imported;
      tx.create(importRef,{importId,requestHash:hash,fileName:body.fileName ?? null,fileType:body.fileType ?? null,importedBy:req.user.uid,
        importedAt:FieldValue.serverTimestamp(),totalRecords:total,successfullyImported:imported,updatedRecords:updated,
        skippedRecords:skipped,failedRecords:0,status:'completed'});
      audit(tx,req.user,{action:'attendance_import',entity:'attendanceImports',entityId:importId,
        summary:'Imported '+imported+' attendance records including '+updated+' updates. Skipped '+skipped+'.',
        fields:['fileName','totalRecords','successfullyImported','updatedRecords','skippedRecords','failedRecords']});
      return {importId,imported,skipped,failed:0,total};
    });
    await invalidateHrms();
    return s.send(result);
  });

  app.get('/import/history',{config:manage,schema:{querystring:s.query({limit:{type:'string',pattern:'^([1-9]|[1-9][0-9]|100)$'}})}},async req=>{
    const limit = Number((req.query as {limit?:string}).limit ?? 50);
    const snap = await db().collection('attendanceImports').orderBy('importedAt','desc').limit(limit).get();
    return s.send(snap.docs.map(doc=>{
      const row = toRecord(doc);
      delete row.requestHash;
      return row;
    }));
  });
}
