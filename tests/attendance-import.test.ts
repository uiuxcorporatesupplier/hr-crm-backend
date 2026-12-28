import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { day, makeUser, tokenFor, useProject, type Session } from './helpers.js';

useProject('attendance-import');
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
