import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { day, makeUser, tokenFor, useProject, type Session } from './helpers.js';

import { createCanvas, PDFDocument, type SKRSContext2D } from '@napi-rs/canvas';
import { startFakeUpstash } from './fake-upstash.js';
import { dateToTs } from '../src/utils/dates.js';

useProject('attendance-import');
const redis = await startFakeUpstash();
after(()=>redis.close());
process.env.UPSTASH_REDIS_REST_URL=redis.url;
process.env.UPSTASH_REDIS_REST_TOKEN='local-test';
const { buildApp } = await import('../src/app.js');
const { db } = await import('../src/config/firebase.js');
const app = await buildApp({ logger: false });
let owner: Session;
let employeeUser: Session;
let employeeId: string;

function multipart(fields: Record<string, string>, fileName: string, mimetype: string, contents: string | Buffer) {
  const boundary = '----attendance-import-test';
  const fieldsPart = Object.entries(fields).map(([name, value]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  const filePart = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: ${mimetype}\r\n\r\n`);
  const closePart = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { body: Buffer.concat([...fieldsPart, filePart, typeof contents === 'string' ? Buffer.from(contents) : contents, closePart]), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

function previewFile(fields: Record<string, string>, fileName: string, mimetype: string, contents: string | Buffer) {
  const payload = multipart(fields, fileName, mimetype, contents);
  return app.inject({
    method: 'POST',
    url: '/api/v1/hrms/attendance/import/preview',
    payload: payload.body,
    headers: { ...payload.headers, authorization: `Bearer ${tokenFor(owner.uid)}` },
  });
}

function previewCsv(contents: string, fields: Record<string, string> = {}) {
  return previewFile(fields, 'attendance.csv', 'text/csv', contents);
}

function textPdf(text: string): Buffer {
  const stream = 'BT /F1 12 Tf 72 720 Td (' + text + ') Tj ET\n';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '5 0 obj\n<< /Length ' + String(Buffer.byteLength(stream)) + ' >>\nstream\n' + stream + 'endstream\nendobj\n',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(pdf, 'binary'));
    pdf += object;
  }
  const xref = Buffer.byteLength(pdf, 'binary');
  pdf += 'xref\n0 ' + String(objects.length + 1) + '\n0000000000 65535 f \n';
  pdf += offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n ').join('\n');
  pdf += '\ntrailer\n<< /Size ' + String(objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + String(xref) + '\n%%EOF';
  return Buffer.from(pdf, 'binary');
}

function importRows(rows: any[]) {
  return rows.map(({ rowNumber, employeeId, date, checkIn, checkOut, status, remarks }) => ({ rowNumber, employeeId, date, checkIn, checkOut, status, remarks }));
}

before(async () => {
  owner = await makeUser(app, 'ImportOwner', ['owner']);
  const created = await owner.call('POST', '/hrms/employees', {
    fullName: 'Import Employee', employeeCode: 'EMP-IMPORT', joiningDate: '2025-01-01',
    employmentType: 'full_time', email: 'import.employee@example.test',
  });
  assert.equal(created.status, 200, created.text);
  employeeId = created.body.data.id;
  employeeUser = await makeUser(app, 'ImportEmployee', ['employee'], employeeId);
});

after(() => app.close());

test('attendance import previews CSV rows, matches employees and confirms into Firestore', async () => {
  const date = day(-2);
  const preview = await previewCsv(`Employee ID,Date,Check In,Check Out,Status,Remarks\nEMP-IMPORT,${date},09:05,18:00,P,Uploaded sheet`);
  assert.equal(preview.statusCode, 200, preview.body);
  const previewData = preview.json().data;
  assert.equal(previewData.summary.valid, 1, JSON.stringify(previewData));
  assert.equal(previewData.rows[0].employeeId, employeeId);
  assert.equal(previewData.rows[0].state, 'valid');

  const confirmed = await owner.call('POST', '/hrms/attendance/import/confirm', {
    importId: previewData.importId, fileName: previewData.fileName, fileType: previewData.fileType,
    duplicateMode: 'skip', rows: importRows(previewData.rows),
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.deepEqual(confirmed.body.data, { importId: previewData.importId, imported: 1, skipped: 0, failed: 0, total: 1 });

  const stored = await db().collection('attendance').doc(`${employeeId}_${date}`).get();
  assert.equal(stored.exists, true);
  assert.equal(stored.get('source'), 'IMPORT');
  assert.equal(stored.get('importId'), previewData.importId);
  assert.equal(stored.get('employeeUid'), employeeUser.uid);
  assert.equal(stored.get('correctionReason'), 'Uploaded sheet');

  const duplicate = await owner.call('POST', '/hrms/attendance/import/confirm', {
    importId: `${previewData.importId}-retry`, fileName: previewData.fileName, fileType: previewData.fileType,
    duplicateMode: 'skip', rows: importRows(previewData.rows),
  });
  assert.equal(duplicate.status, 200, duplicate.text);
  assert.equal(duplicate.body.data.skipped, 1);
  const history = await db().collection('attendanceImports').doc(`${previewData.importId}-retry`).get();
  assert.equal(history.get('skippedRecords'), 1);
});

test('attendance import rejects unauthorized users and flags unknown employees', async () => {
  const unauthorized = await employeeUser.call('POST', '/hrms/attendance/import/preview', {});
  assert.equal(unauthorized.status, 403);

  const unknown = await previewCsv(`Employee ID,Date,Status\nEMP-NOT-FOUND,${day(-1)},A`);
  assert.equal(unknown.statusCode, 200, unknown.body);
  const data = unknown.json().data;
  assert.equal(data.summary.unknownEmployees, 1);
  assert.equal(data.summary.invalid, 1);
  assert.match(data.rows[0].messages[0], /could not be matched/i);
});

test('attendance import supports monthly sheets, manual mapping and text PDFs', async () => {
  const monthly = await previewCsv('Employee ID,Employee Name,01,02\nEMP-IMPORT,Import Employee,A,WO\n', { month: '2026-11' });
  assert.equal(monthly.statusCode, 200, monthly.body);
  const monthlyData = monthly.json().data;
  assert.equal(monthlyData.summary.valid, 2);
  assert.deepEqual(monthlyData.rows.map((row: any) => row.date), ['2026-11-01', '2026-11-02']);
  assert.deepEqual(monthlyData.rows.map((row: any) => row.status), ['absent', 'day_off']);

  const mapped = await previewCsv('Staff,When,Mark\nEMP-IMPORT,' + day(-3) + ',A\n', {
    mapping: JSON.stringify({ employeeId: 'Staff', date: 'When', status: 'Mark' }),
  });
  assert.equal(mapped.statusCode, 200, mapped.body);
  assert.equal(mapped.json().data.summary.valid, 1);

  const pdf = await previewFile({}, 'attendance.pdf', 'application/pdf', textPdf('EMP-IMPORT ' + day(-2) + ' 09:05 18:00 P'));
  assert.equal(pdf.statusCode, 200, pdf.body);
  const pdfData = pdf.json().data;
  assert.equal(pdfData.extractedForReview, false);
  assert.equal(pdfData.rows[0].employeeId, employeeId);
  assert.equal(pdfData.rows[0].status, 'present');
});

test('attendance import rejects malformed content and invalid dates before extraction', async () => {
  const invalid = await previewCsv('Employee ID,Date,Status\nEMP-IMPORT,not-a-date,A');
  assert.equal(invalid.statusCode, 200, invalid.body);
  assert.equal(invalid.json().data.summary.invalid, 1);
  assert.match(invalid.json().data.rows[0].messages[0], /valid attendance date/i);

  const mismatched = await previewFile({}, 'not-a-pdf.pdf', 'application/pdf', 'Employee ID,Date,Status\nEMP-IMPORT,2026-11-01,A');
  assert.equal(mismatched.statusCode, 400, mismatched.body);
  const fakeImage = await previewFile({}, 'not-an-image.png', 'image/png', 'not image bytes');
  assert.equal(fakeImage.statusCode, 400, fakeImage.body);
});

test('Indian calendar dates, AM/PM and duration distinguish invalid values from empty fields', async () => {
  const preview = await previewCsv([
    'Employee ID,Date,Check In,Check Out,Status,Working Minutes',
    'EMP-IMPORT,05/12/2025,9:15 AM,5:45 PM,P,510',
    'EMP-IMPORT,2025-02-30,,,A,',
    'EMP-IMPORT,2025-12-06,09:00,27:12,P,',
    'EMP-IMPORT,2025-12-07,09:00,17:00,A,',
    'EMP-IMPORT,2025-12-08,09:00,09:20,HD,20',
    'EMP-IMPORT,2025-12-09,09:00,17:00,P,abc',
    'EMP-IMPORT,2025-12-10,09:00,17:00,P,10',
  ].join('\n'));
  assert.equal(preview.statusCode, 200, preview.body);
  const { rows } = preview.json().data;
  assert.equal(rows[0].date, '2025-12-05');
  assert.equal(rows[0].checkOut, '17:45');
  assert.equal(rows[0].workingMinutes, 510);
  assert.equal(rows[0].lateMinutes, 15);
  assert.equal(rows[4].workingMinutes, 20);
  assert.deepEqual(rows.map((r: any) => r.state), ['valid','invalid','invalid','invalid','valid','invalid','invalid']);
});

test('wrong IDs, punctuation in emails and inconsistent names cannot redirect attendance', async () => {
  const preview = await previewCsv([
    'Employee ID,Employee Name,Email,Date,Status',
    'UNKNOWN,Import Employee,,2025-12-11,A',
    ',,importemployee@example.test,2025-12-12,A',
    'EMP-IMPORT,Someone Else,,2025-12-13,A',
    ',,IMPORT.EMPLOYEE@example.test,2025-12-14,A',
  ].join('\n'));
  assert.equal(preview.statusCode, 200);
  const {rows} = preview.json().data;
  assert.deepEqual(rows.map((r: any) => r.employeeId), [null, null, null, employeeId]);
});

test('CSV errors remain useful 400s and invalid metadata is rejected', async () => {
  for (const result of [
    await previewCsv('Employee ID,Date,Status\n"unclosed'),
    await previewCsv('Employee ID,Date,Date,Status\nEMP-IMPORT,2025-11-12,2025-12-13,A'),
    await previewCsv('Employee ID,Date,Status\nEMP-IMPORT,2025-12-13,A', { mapping: '[]' }),
    await previewFile({}, 'wrong.csv', 'text/csv', textPdf('EMP-IMPORT 2025-12-15 09:00 18:00 P')),
  ]) assert.equal(result.statusCode, 400, result.body);
});

test('conflicting repeated rows require a decision before any attendance is written', async () => {
  const r = await previewCsv('Employee ID,Date,Status\nEMP-IMPORT,2025-11-10,A\nEMP-IMPORT,2025-11-10,WO');
  assert.equal(r.statusCode, 200);
  const { rows, importId } = r.json().data;
  assert(rows.some((row: any) => row.state === 'invalid'));
  const res = await owner.call('POST', '/hrms/attendance/import/confirm', {importId, duplicateMode:'skip', rows:importRows(rows)});
  assert.equal(res.status, 400);
  assert.equal((await db().collection('attendance').doc(employeeId + '_2025-11-10').get()).exists, false);
});

const root = '/hrms/attendance/import/';
test('HR corrects a mapped monthly row and sees only confirmed hours in Daily, Monthly, export, history and audit', async()=>{
  const hr = await makeUser(app,'ImportHR',['HR']);
  const date = '2025-10-17';
  const ref = db().collection('attendance').doc(employeeId+'_'+date);
  const fields = {month:'2025-10',mapping:JSON.stringify({employeeId:'Badge'})};
  const file = multipart(fields,'sheet.csv','text/csv','Badge,17,18\nNOTREGISTERED,P,WO');
  const preview = await app.inject({method:'POST',url:'/api/v1'+root+'preview',payload:file.body,headers:{...file.headers,authorization:'Bearer '+tokenFor(hr.uid)}});
  assert.equal(preview.statusCode,200,preview.body);
  const data = preview.json().data;
  assert.equal(data.summary.unknownEmployees,2);
  const edited = importRows(data.rows).map((r,i)=>({...r,employeeId,...(i===0?{checkIn:'21:00',checkOut:'05:00'}:{})}));
  const validated = await hr.call('POST',root+'validate',{rows:edited});
  assert.equal(validated.status,200,validated.text);
  assert.equal(validated.body.data.summary.valid,2);
  assert.equal(validated.body.data.rows[0].workingMinutes,480);
  assert.equal((await ref.get()).exists,false);
  assert.equal((await db().collection('attendanceImports').doc(data.importId).get()).exists,false);
  const payload = {importId:data.importId,fileName:data.fileName,fileType:data.fileType,duplicateMode:'skip',rows:edited};
  await hr.call('GET','/hrms/dashboard');
  const key = 'dashboard:hrms:summary';
  assert(redis.store.has(key));
  const confirm = await hr.call('POST',root+'confirm',payload);
  assert.equal(confirm.status,200,confirm.text);
  assert.equal(confirm.body.data.imported,2);
  assert(!redis.store.has(key));
  assert.equal((await ref.get()).get('workedMinutes'),480);
  const daily = await hr.call('GET','/hrms/attendance/daily?date='+date);
  assert.equal(daily.body.data.rows.find((e:any)=>e.employeeId===employeeId).workedMinutes,480);
  const monthly = await hr.call('GET','/hrms/attendance/monthly-summary?month=2025-10');
  assert.equal(monthly.body.data.find((e:any)=>e.employeeId===employeeId).workedMinutes,480);
  const own = await employeeUser.call('GET','/hrms/attendance/monthly?month=2025-10');
  assert.equal(own.body.data.days[17].status,'day_off');
  const csv = await hr.call('GET','/hrms/attendance/export?month=2025-10');
  assert.match(csv.text,/2025-10-17.*EMP-IMPORT.*21:00.*05:00/);
  const retry = await hr.call('POST',root+'confirm',payload);
  assert.deepEqual(retry.body.data,confirm.body.data);
  const mismatch = await hr.call('POST',root+'confirm',{...payload,rows:edited.slice(1)});
  assert.equal(mismatch.status,409);
  const history = await hr.call('GET',root+'history?limit=5');
  assert.equal(history.body.data[0].successfullyImported,2);
  assert.equal(history.body.data[0].importedBy,hr.uid);
  assert.equal(history.body.data[0].requestHash,undefined);
  const audit = await db().collection('auditLogs').where('entityId','==',data.importId).get();
  assert.equal(audit.size,1);
  assert.equal(audit.docs[0].get('actorId'),hr.uid);
});

test('updates need explicit approval and reject a stale preview without overwriting a later correction',async()=>{
  const date='2025-10-17';
  const csv='Employee ID,Date,Status,Check In,Check Out\nEMP-IMPORT,'+date+',P,09:30,18:30';
  const payload = async()=>{
    const data=(await previewCsv(csv)).json().data;
    assert.equal(data.summary.duplicate,1);
    return {importId:data.importId,duplicateMode:'update',rows:importRows(data.rows).map((r,i)=>({...r,existingVersion:data.rows[i].existingVersion}))};
  };
  const first=await payload(), stale=await payload();
  assert.equal((await owner.call('POST',root+'confirm',first)).status,400);
  const corrected=await owner.call('POST',root+'confirm',{...first,updateConfirmed:true});
  assert.equal(corrected.status,200,corrected.text);
  assert.equal((await owner.call('POST',root+'confirm',{...stale,updateConfirmed:true})).status,409);
  const stored=await db().collection('attendance').doc(employeeId+'_'+date).get();
  assert.equal(stored.get('workedMinutes'),540);
  assert.equal(stored.get('lateMinutes'),30);
  assert.equal(stored.get('importId'),first.importId);
  assert.equal((await db().collection('attendanceImports').doc(first.importId).get()).get('updatedRecords'),1);
});

test('employee, manager and anonymous requests cannot access import operations', async()=>{
  const manager=await makeUser(app,'ImportManager',['MANAGER']);
  for (const op of ['preview','validate','confirm','history']){
    const method=op==='history'?'GET':'POST';
    for (const session of [manager,employeeUser]) assert.equal((await session.call(method,root+op)).status,403);
    assert.equal((await app.inject({method,url:'/api/v1'+root+op})).statusCode,401);
  }
  assert.equal((await employeeUser.call('GET','/hrms/attendance/monthly?month=2025-10&employeeId=other')).status,403);
});

test('a newly approved leave blocks the entire import, including earlier valid rows', async()=>{
  const date='2025-09-17';
  const data=(await previewCsv('Employee ID,Date,Status\nEMP-IMPORT,2025-09-16,A\nEMP-IMPORT,'+date+',A')).json().data;
  assert.equal(data.summary.valid,2);
  await db().collection('leaves').add({employeeId,status:'approved',startDate:dateToTs(date),endDate:dateToTs(date),type:'paid'});
  const resp=await owner.call('POST',root+'confirm',{importId:data.importId,duplicateMode:'skip',rows:importRows(data.rows)});
  assert.equal(resp.status,400);
  assert.match(resp.text,/leave conflict/);
  assert.equal((await db().collection('attendance').doc(employeeId+'_2025-09-16').get()).exists,false);
  assert.equal((await db().collection('attendanceImports').doc(data.importId).get()).exists,false);
  const leave=await previewCsv('Employee ID,Date,Status\nEMP-IMPORT,'+date+',L');
  assert.equal(leave.json().data.summary.valid,1);
});

function scan(dayNumber:number) {
  const c=createCanvas(1400,130),ctx=c.getContext('2d');
  ctx.fillStyle='white';
  ctx.fillRect(0,0,c.width,c.height);
  ctx.fillStyle='black';
  ctx.font='44px Arial';
  ctx.fillText('EMP-1234 2025-12-'+dayNumber+' 09:00 18:00 P',40,80);
  return c;
}

test('local OCR handles PNG, JPEG, WebP and four scanned PDF pages, requiring review before save',async()=>{
  const e=await owner.call('POST','/hrms/employees',{fullName:'Scan Test',employeeCode:'EMP-1234',joiningDate:'2025-01-01',employmentType:'full_time'});
  assert.equal(e.status,200,e.text);
  const image=scan(10);
  const pdf=new PDFDocument();
  for (let day=10;day<=13;day++) {
    const page=pdf.beginPage(700,65) as SKRSContext2D;
    page.drawImage(scan(day),0,0,700,65);
    pdf.endPage();
  }
  const fixtures:[string,Buffer][]=[['image/png',image.encodeSync('png')],['image/jpeg',image.encodeSync('jpeg',98)],['image/webp',image.encodeSync('webp',98)],['application/pdf',pdf.close()]];
  for (const [mime,file] of fixtures) {
    const res=await previewFile({},'sheet.'+mime.split('/')[1],mime,file);
    assert.equal(res.statusCode,200,mime+' '+res.body);
    const data=res.json().data;
    assert.equal(data.extractedForReview,true);
    assert.equal(data.summary.manualReview,mime==='application/pdf'?4:1,JSON.stringify(data.rows));
    data.rows.forEach((r:any,i:number)=>{
      assert.equal(r.employeeId,e.body.data.id);
      assert.equal(r.date,'2025-12-'+(10+i));
      assert.equal(r.workingMinutes,540);
    });
    const payload={importId:data.importId,fileType:data.fileType,duplicateMode:'skip',rows:importRows(data.rows)};
    assert.equal((await owner.call('POST',root+'confirm',payload)).status,400);
    if (mime==='application/pdf'){
      const saved=await owner.call('POST',root+'confirm',{...payload,reviewConfirmed:true});
      assert.equal(saved.status,200,saved.text);
      assert.equal(saved.body.data.imported,4);
    }
  }
});

test('upload limits, corrupted documents, invalid months and oversize batches return client errors', async()=>{
  const big=await previewFile({},'big.csv','text/csv',Buffer.alloc(10*1024*1024+1,65));
  assert.equal(big.statusCode,413,big.body);
  const invalid=await previewFile({},'bad.pdf','application/pdf','%PDF-bad');
  assert.equal(invalid.statusCode,400,invalid.body);
  assert.equal((await previewCsv('Employee ID,01\nEMP-IMPORT,P',{month:'2025-13'})).statusCode,400);
  const many=await previewCsv('Employee ID,Date,Status\n'+'EMP-IMPORT,2025-09-14,A\n'.repeat(2001));
  assert.equal(many.statusCode,400);
  const tooManyPages=new PDFDocument();
  for(let i=0;i<51;i++){tooManyPages.beginPage(10,10);tooManyPages.endPage();}
  assert.equal((await previewFile({},'long.pdf','application/pdf',tooManyPages.close())).statusCode,400);
});
