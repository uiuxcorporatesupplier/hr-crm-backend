import { randomBytes } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';

const SEED_ID = 'abior-dev-v2';
const loopback = (value: string | undefined) => /^127\.0\.0\.1:\d+$/.test(value ?? '');
if (process.env.NODE_ENV === 'production' || !process.env.FIREBASE_PROJECT_ID?.startsWith('demo-') || !loopback(process.env.FIRESTORE_EMULATOR_HOST) || !loopback(process.env.FIREBASE_AUTH_EMULATOR_HOST)) {
  throw new Error('Sample data requires a demo project and both loopback Firebase emulators.');
}

const { auth, db } = await import('../src/config/firebase.js');
const { buildApp } = await import('../src/app.js');
const { DEFAULT_SETTINGS } = await import('../src/modules/settings/service.js');
const { COLLECTIONS } = await import('../src/config/constants.js');
const email = process.env.SEED_EMAIL ?? 'seed-admin@example.test';
const temporaryPassword = process.env.SEED_PASSWORD ?? `Dev${randomBytes(18).toString('base64url')}7!`;
let admin, adminWasCreated = false, adminPasswordSet = false;
try { admin = await auth().getUserByEmail(email); }
catch (error) {
  if ((error as { code?: string }).code !== 'auth/user-not-found') throw error;
  admin = await auth().createUser({ email, password: temporaryPassword, displayName: 'Development Admin' });
  adminWasCreated = true;
}
const users = db().collection('users');
const adminRef = users.doc(admin.uid);
if (!(await adminRef.get()).exists) await adminRef.create({
  email, displayName: 'Development Admin', loginId: 'ADMIN-0001', roles: ['ADMIN'], active: true, employeeId: null,
  employeeName: null, mustChangePassword: false, seedPasswordVersion: 2, seedId: SEED_ID,
  seedKey: 'users:admin', createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
});
else {
  const current = (await adminRef.get()).data();
  if (current?.seedId === SEED_ID && (current.seedPasswordVersion !== 2 || process.env.SEED_RESET_ADMIN_PASSWORD === 'true')) { await auth().updateUser(admin.uid, { password: temporaryPassword }); adminPasswordSet = true; }
  else if (current?.seedId !== SEED_ID && current?.mustChangePassword) throw new Error('Use a dedicated SEED_EMAIL account to run the demo seed; the existing account is still in first-login setup.');
  await adminRef.set({ seedId: SEED_ID, seedKey: 'users:admin', mustChangePassword: false, seedPasswordVersion: 2 }, { merge: true });
}
adminPasswordSet ||= adminWasCreated;
await db().runTransaction(async (tx) => {
  const counter = db().collection('settings').doc('counters'), current = Number((await tx.get(counter)).data()?.LOGIN_ADMIN ?? 0);
  if (current < 1) tx.set(counter, { LOGIN_ADMIN: 1 }, { merge: true });
});
const settingsRef = db().collection('settings').doc('company');
if (!(await settingsRef.get()).exists) await settingsRef.create(DEFAULT_SETTINGS);

const baselines = new Map<string, Set<string>>();
for (const collection of COLLECTIONS) baselines.set(collection, new Set((await db().collection(collection).select().get()).docs.map((doc) => doc.id)));
const app = await buildApp({ logger: false });
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH';
const exchangeUrl = `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo-key`;
const serviceToken = await auth().createCustomToken(admin.uid);
const exchange = await fetch(exchangeUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: serviceToken, returnSecureToken: true }) });
const session = await exchange.json() as { idToken?: string };
if (!session.idToken) throw new Error('Could not obtain a Firebase emulator development session.');

async function call(method: Method, path: string, payload?: object): Promise<any> {
  let response: Awaited<ReturnType<typeof app.inject>> | undefined;
  for (let attempt = 0; attempt < 4; attempt++) {
    response = await app.inject({ method, url: `/api/v1${path}`, payload, headers: { authorization: `Bearer ${session.idToken}` } });
    if (response.statusCode !== 429) break;
    if (attempt === 3) break;
    const retryAfter = Number(response.headers['retry-after'] ?? 60);
    await new Promise((resolve) => setTimeout(resolve, Math.max(1000, retryAfter * 1000 + 250)));
  }
  if (!response || response.statusCode !== 200) throw new Error(`${method} ${path} failed (${response?.statusCode ?? 'unknown'}): ${response?.body ?? ''}`);
  return response.json().data;
}
function collectionFor(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts[0] === 'operations' ? parts[1]! : parts[0] === 'settings' ? parts[1]! : parts[1]!;
}
async function post(path: string, payload: Record<string, unknown>, key: string): Promise<string> {
  const collection = collectionFor(path), seedKey = `${path}:${key}`;
  const prior = await db().collection(collection).where('seedKey', '==', seedKey).limit(1).get();
  if (!prior.empty) return prior.docs[0]!.id;
  if (path === '/hrms/leaves' && typeof payload.employeeId === 'string') {
    const earlier = await db().collection('leaves').where('employeeId', '==', payload.employeeId).get();
    const seeded = earlier.docs.find((doc) => doc.data().seedId === SEED_ID);
    if (seeded) { await seeded.ref.set({ seedId: SEED_ID, seedKey }, { merge: true }); return seeded.id; }
  }
  // Adopt records from the earlier emulator-only seed command, whose QA owner email was timestamped.
  const field = ['email', 'sku', 'serialNumber', 'name', 'fullName', 'title'].find((name) => typeof payload[name] === 'string');
  if (field) {
    const matches = await db().collection(collection).where(field, '==', payload[field]).limit(5).get();
    for (const doc of matches.docs) {
      const creator = doc.data().createdBy;
      if (typeof creator !== 'string') continue;
      const actor = (await users.doc(creator).get()).data();
      if (actor?.seedId === SEED_ID || String(actor?.email ?? '').startsWith('qa-owner-')) {
        await doc.ref.set({ seedId: SEED_ID, seedKey }, { merge: true });
        return doc.id;
      }
    }
  }
  const created = await call('POST', path, payload);
  const id = String(created.id);
  await db().collection(collection).doc(id).set({ seedId: SEED_ID, seedKey }, { merge: true });
  return id;
}
async function ensureAccount(name: string, accountEmail: string, role: 'HR' | 'MANAGER' | 'EMPLOYEE', employeeId: string): Promise<string> {
  const byEmail = await users.where('email', '==', accountEmail).limit(1).get();
  const existing = byEmail.empty ? await users.where('employeeId', '==', employeeId).limit(1).get() : byEmail;
  if (!existing.empty) {
    const uid = existing.docs[0]!.id;
    if (existing.docs[0]!.data().email !== accountEmail && existing.docs[0]!.data().seedId === SEED_ID) {
      await auth().updateUser(uid, { email: accountEmail });
      await users.doc(uid).update({ email: accountEmail });
    }
    if (existing.docs[0]!.data().seedId === SEED_ID && process.env.SEED_RESET_ADMIN_PASSWORD === 'true') {
      await auth().updateUser(uid, { password: temporaryPassword });
      await users.doc(uid).update({ mustChangePassword: true, passwordChangeRequiredAt: FieldValue.serverTimestamp() });
    }
    await call('PATCH', `/users/${uid}`, { roles: [role], employeeId, active: true });
    await users.doc(uid).set({ seedId: SEED_ID, seedKey: `users:${accountEmail}` }, { merge: true });
    return uid;
  }
  const created = await call('POST', '/users', { displayName: name, email: accountEmail, roles: [role], employeeId, active: true, temporaryPassword });
  await users.doc(created.id).set({ seedId: SEED_ID, seedKey: `users:${accountEmail}` }, { merge: true });
  newAccounts.push({ loginId: created.loginId, email: accountEmail });
  return String(created.id);
}

const newAccounts: { loginId: string; email: string }[] = [];
const dayZero = new Intl.DateTimeFormat('en-CA', { timeZone: DEFAULT_SETTINGS.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const day = (offset: number) => new Date(Date.parse(`${dayZero}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
const at = (offset: number, time: string) => `${day(offset)}T${time}:00+05:30`;
const month = (offset: number) => { const [year, value] = dayZero.split('-').map(Number) as [number, number]; return new Date(Date.UTC(year, value - 1 + offset, 1)).toISOString().slice(0, 7); };
const rupees = (value: number) => value * 100;

const departmentNames = ['Management', 'Sales', 'Operations', 'Accounts', 'Customer Success', 'Procurement'];
const designationNames = ['Director', 'HR Specialist', 'Sales Manager', 'Sales Executive', 'Operations Manager', 'Store Executive', 'Accountant', 'Support Specialist', 'Procurement Officer', 'Project Coordinator'];
const departments: Record<string, string> = {}, designations: Record<string, string> = {};
for (const name of departmentNames) departments[name] = await post('/settings/departments', { name }, name);
for (const name of designationNames) designations[name] = await post('/settings/designations', { name }, name);

const names = ['Sample Owner', 'Aarav Sample', 'Diya Sample', 'Kabir Sample', 'Meera Sample', 'Rohan Sample', 'Ananya Sample', 'Vivaan Sample', ...Array.from({ length: 26 }, (_, index) => `Employee ${String(index + 9).padStart(2, '0')} Sample`)];
const salaries = [150000, 42000, 38000, 65000, 28000, 26000, 48000, 35000];
const employeeIds: string[] = [];
for (let index = 0; index < names.length; index++) {
  const fullName = names[index]!;
  const emailPart = index < 8 ? ['sample', 'aarav', 'diya', 'kabir', 'meera', 'rohan', 'ananya', 'vivaan'][index]! : `staff${String(index + 1).padStart(2, '0')}`;
  const department = index === 0 ? departmentNames[0]! : index <= 3 ? departmentNames[1]! : index <= 8 ? departmentNames[2 + ((index - 4) % 4)]! : departmentNames[(index - 9) % 6]!;
  const designation = designationNames[index === 0 ? 0 : index <= 3 ? 1 : index <= 8 ? index - 2 : (index - 9) % 9 + 1]!;
  const managerId = index >= 9 ? employeeIds[4 + ((index - 9) % 5)]! : index >= 4 && index <= 8 ? employeeIds[0]! : null;
  const employeeId = await post('/hrms/employees', {
    fullName, email: `${emailPart}@example.test`, phone: '00000 00000', joiningDate: day(-900 + index * 17), employmentType: index % 11 === 0 ? 'contract' : 'full_time',
    departmentId: departments[department], designationId: designations[designation], reportingManagerId: managerId, workLocation: 'Sample office', basicSalary: rupees(salaries[index] ?? 30000 + index * 500),
  }, `employee:${emailPart}@example.test`);
  employeeIds.push(employeeId);
}
for (let index = 0; index < employeeIds.length; index++) {
  if (!(await db().collection('employeeSalaries').doc(employeeIds[index]!).get()).exists) {
    await call('PUT', `/hrms/employees/${employeeIds[index]}/salary`, { basicSalary: rupees(salaries[index] ?? 30000 + index * 500) });
  }
}
await users.doc(admin.uid).update({ employeeId: employeeIds[0], employeeName: names[0], departmentId: departments.Management });
const hrUids: string[] = [], managerUids: string[] = [], employeeUids: string[] = [];
const namedEmails = ['sample', 'aarav', 'diya', 'kabir', 'meera', 'rohan', 'ananya', 'vivaan'];
const accountEmail = (index: number) => index < namedEmails.length ? `${namedEmails[index]}@example.test` : `staff${String(index + 1).padStart(2, '0')}@example.test`;
for (let index = 1; index <= 3; index++) hrUids.push(await ensureAccount(names[index]!, accountEmail(index), 'HR', employeeIds[index]!));
for (let index = 4; index <= 8; index++) managerUids.push(await ensureAccount(names[index]!, accountEmail(index), 'MANAGER', employeeIds[index]!));
for (let index = 9; index < names.length; index++) employeeUids.push(await ensureAccount(names[index]!, `staff${String(index + 1).padStart(2, '0')}@example.test`, 'EMPLOYEE', employeeIds[index]!));

// Thirty days of real API-written attendance records, with weekends omitted.
const joinedDates = await Promise.all(employeeIds.map(async (id) => {
  const value = (await db().collection('employees').doc(id).get()).data()?.joiningDate;
  return value instanceof Date ? value.toISOString().slice(0, 10) : value && typeof value === 'object' && 'toDate' in value ? (value as { toDate: () => Date }).toDate().toISOString().slice(0, 10) : String(value ?? day(0));
}));
for (let offset = -29; offset <= 0; offset++) {
  const date = day(offset), weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (weekday === 0 || weekday === 6) continue;
  for (let index = 0; index < employeeIds.length; index++) {
    if (date < joinedDates[index]!) continue;
    const id = `${employeeIds[index]}_${date}`;
    if ((await db().collection('attendance').doc(id).get()).exists) continue;
    const late = (index + offset + 29) % 6 === 0;
    await call('PUT', '/hrms/attendance/correction', { employeeId: employeeIds[index], date, status: index % 23 === 0 ? 'half_day' : 'present', checkIn: late ? '09:35' : '08:55', checkOut: offset === 0 ? undefined : '18:05', reason: 'Fictional development attendance' });
  }
}
const importId = `${SEED_ID}-attendance-history`;
if (!(await db().collection('attendanceImports').doc(importId).get()).exists) {
  let importOffset = -1, importDate = day(importOffset);
  while ([0, 6].includes(new Date(`${importDate}T00:00:00Z`).getUTCDay())) importDate = day(--importOffset);
  await call('POST', '/hrms/attendance/import/confirm', { importId, fileName: 'development-sample.csv', fileType: 'csv', duplicateMode: 'skip', rows: [{ rowNumber: 2, employeeId: employeeIds[0], date: importDate, status: 'present', checkIn: '09:00', checkOut: '18:00', workingMinutes: 540, remarks: 'Fictional development import history.' }] });
  await db().collection('attendanceImports').doc(importId).set({ seedId: SEED_ID, seedKey: importId }, { merge: true });
}

const leaveIds: string[] = [];
for (let index = 0; index < 25; index++) {
  const employeeId = employeeIds[9 + index];
  let startOffset = index < 8 ? 7 + index * 2 : -25 + index;
  while ([0, 6].includes(new Date(`${day(startOffset)}T00:00:00Z`).getUTCDay())) startOffset++;
  const start = day(startOffset), end = day(startOffset + 1);
  const id = await post('/hrms/leaves', { employeeId, type: ['casual', 'sick', 'paid', 'unpaid'][index % 4], startDate: start, endDate: end, reason: `Fictional sample leave ${index + 1}` }, `leave:${employeeId}:${start}`);
  leaveIds.push(id);
  if (index % 3 !== 0 && (await db().collection('leaves').doc(id).get()).data()?.status === 'pending') await call('POST', `/hrms/leaves/${id}/decision`, { decision: index % 3 === 1 ? 'approved' : 'rejected', remarks: 'Development sample review' });
}
for (let index = 0; index < 60; index++) await post('/hrms/tasks', {
  title: `Development task ${String(index + 1).padStart(2, '0')}`, assigneeId: employeeIds[9 + (index % 25)], dueDate: day(index % 20 - 8), priority: ['low', 'medium', 'high'][index % 3], status: index % 5 === 0 ? 'completed' : index % 4 === 0 ? 'in_progress' : 'pending', description: 'Fictional work item for development and API verification.',
}, `task:${index + 1}`);
for (const [index, name] of ['Company foundation day', 'Annual inventory review', 'Regional team day', 'Customer service workshop', 'Procurement planning', 'Year end close'].entries()) await post('/hrms/holidays', { name, date: day(20 + index * 35) }, `holiday:${name}`);
for (let offset = -2; offset <= 0; offset++) await call('POST', '/hrms/payroll/generate', { month: month(offset) });
const payrollMonths = [-2, -1, 0].map(month), seedEmployeeSet = new Set(employeeIds);
const historicalPayroll = await db().collection('payroll').where('month', 'in', payrollMonths).get();
for (const doc of historicalPayroll.docs) if (seedEmployeeSet.has(doc.data().employeeId) && doc.data().seedId !== SEED_ID) await doc.ref.set({ seedId: SEED_ID, seedKey: `payroll:${doc.data().employeeId}:${doc.data().month}` }, { merge: true });
const payroll = await app.inject({ method: 'GET', url: `/api/v1/hrms/payroll?limit=100&sort=month:desc`, headers: { authorization: `Bearer ${session.idToken}` } });
for (const row of payroll.json().data as { id: string; month: string; status: string }[]) {
  const old = row.month < month(0);
  if (old && row.status === 'draft') { await call('POST', `/hrms/payroll/${row.id}/status`, { status: 'approved' }); await call('POST', `/hrms/payroll/${row.id}/status`, { status: 'paid', paymentDate: `${row.month}-28`, paymentReference: `DEV-${row.month}` }); }
}

const customerIds: string[] = [];
for (let index = 0; index < 25; index++) {
  const name = `Sample Customer ${String(index + 1).padStart(2, '0')}`;
  customerIds.push(await post('/crm/customers', { name, industry: ['IT services', 'Healthcare', 'Education', 'Hospitality', 'Retail'][index % 5], services: 'Fictional corporate supplies and services', email: `purchase${index + 1}@example.test`, phone: '00000 00000', address: `Sample address ${index + 1}`, assignedTo: managerUids[index % managerUids.length] }, `customer:${index + 1}`));
}
const leadIds: string[] = [];
for (let index = 0; index < 50; index++) leadIds.push(await post('/crm/leads', {
  fullName: `Demo Lead ${String(index + 1).padStart(2, '0')}`, companyName: `Sample Prospect ${String(index + 1).padStart(2, '0')}`, source: ['website', 'referral', 'social_media', 'direct_inquiry', 'cold_outreach'][index % 5], status: ['new', 'contacted', 'qualified'][index % 3], service: 'Fictional company supplies', estimatedValue: rupees(35000 + index * 2300), assignedTo: managerUids[index % managerUids.length], nextFollowUpDate: day(index % 14),
}, `lead:${index + 1}`));
for (let index = 0; index < 40; index++) await post('/crm/contacts', { fullName: `Demo Contact ${String(index + 1).padStart(2, '0')}`, customerId: customerIds[index % customerIds.length], designation: 'Purchase contact', email: `contact${index + 1}@example.test`, phone: '00000 00000' }, `contact:${index + 1}`);
const dealIds: string[] = [];
for (let index = 0; index < 35; index++) {
  const customerId = customerIds[index % customerIds.length];
  const id = await post('/crm/deals', { title: `Sample deal ${String(index + 1).padStart(2, '0')}`, customerId, value: rupees(80000 + index * 6500), expectedCloseDate: day(10 + index % 35), service: 'Fictional supplies', assignedTo: managerUids[index % managerUids.length] }, `deal:${index + 1}`);
  dealIds.push(id);
  const data = (await db().collection('deals').doc(id).get()).data();
  const stage = index % 8 === 0 ? 'won' : index % 9 === 0 ? 'lost' : ['new_opportunity', 'discussion', 'proposal', 'negotiation'][index % 4];
  if (data?.stage !== stage) await call('POST', `/crm/deals/${id}/stage`, { stage, lostReason: stage === 'lost' ? 'Fictional budget change' : undefined });
}
for (let index = 0; index < 40; index++) await post('/crm/activities', {
  title: `Sample follow up ${String(index + 1).padStart(2, '0')}`, type: ['call', 'meeting', 'email', 'follow_up'][index % 4], relatedType: index % 2 ? 'customer' : 'lead', relatedId: index % 2 ? customerIds[index % customerIds.length] : leadIds[index % leadIds.length], assignedTo: managerUids[index % managerUids.length], dueAt: at(index - 20, index % 2 ? '11:00' : '15:00'), status: index % 5 === 0 ? 'completed' : 'pending', notes: 'Fictional CRM activity.',
}, `activity:${index + 1}`);

const products: string[] = [];
for (let index = 0; index < 15; index++) products.push(await post('/operations/products', { title: `Sample product ${String(index + 1).padStart(2, '0')}`, sku: `DEV-SKU-${String(index + 1).padStart(3, '0')}`, kind: index % 3 ? 'product' : 'service', unitPrice: rupees(800 + index * 150), description: 'Fictional catalog item.' }, `product:${index + 1}`));
const jobIds: string[] = [];
jobIds.push(await post('/operations/jobs', { title: 'Sample Sales Executive', department: 'Sales', description: 'Fictional sample role for the development environment.', closingDate: day(45) }, 'job:sales-executive'));
for (let index = 0; index < 20; index++) await post('/operations/candidates', { title: `Sample Candidate ${String(index + 1).padStart(2, '0')}`, email: `candidate${index + 1}@example.test`, jobId: jobIds[0], notes: 'Fictional candidate record.' }, `candidate:${index + 1}`);
for (let index = 0; index < 34; index++) await post('/operations/lifecycle', { title: `Sample onboarding ${String(index + 1).padStart(2, '0')}`, employeeId: employeeIds[index], kind: 'onboarding', dueDate: day(5 + index % 20), checklist: [{ title: 'Welcome and orientation', done: index % 2 === 0 }, { title: 'Equipment handover', done: false }] }, `lifecycle:${index + 1}`);
for (let index = 0; index < 20; index++) await post('/operations/reviews', { title: `Sample performance review ${String(index + 1).padStart(2, '0')}`, employeeId: employeeIds[index + 9], startDate: day(-90), endDate: day(-1), goals: 'Fictional development review goals.', rating: 3 + (index % 3), feedback: 'Fictional feedback for the development environment.' }, `review:${index + 1}`);
for (let index = 0; index < 30; index++) await post('/operations/assets', { title: `Sample company asset ${String(index + 1).padStart(2, '0')}`, serialNumber: `DEV-ASSET-${String(index + 1).padStart(3, '0')}`, purchaseDate: day(-180 - index), value: rupees(2500 + index * 500), notes: 'Fictional demo asset.' }, `asset:${index + 1}`);
for (let index = 0; index < 25; index++) await post('/operations/expenses', { title: `Sample expense ${String(index + 1).padStart(2, '0')}`, employeeId: employeeIds[index + 9], date: day(-index), amount: rupees(500 + index * 125), receiptReference: `DEV-RECEIPT-${index + 1}`, notes: 'Fictional expense request.' }, `expense:${index + 1}`);
for (let index = 0; index < 5; index++) {
  const id = await post('/operations/announcements', { title: `Sample company announcement ${index + 1}`, body: 'Fictional company update for local development.', expiryDate: day(30 + index * 10) }, `announcement:${index + 1}`);
  const record = (await db().collection('announcements').doc(id).get()).data();
  if (record?.status === 'draft') await call('POST', `/operations/announcements/${id}/status`, { status: 'published' });
}
const quotationIds: string[] = [];
for (let index = 0; index < 20; index++) quotationIds.push(await post('/operations/quotations', { title: `Sample quotation ${String(index + 1).padStart(2, '0')}`, customerId: customerIds[index], expiryDate: day(30 + index), taxBps: 1800, discount: 0, lines: [{ description: products[index % products.length], quantity: 2 + index % 5, unitPrice: rupees(5000 + index * 250) }] }, `quotation:${index + 1}`));
const invoiceIds: string[] = [];
for (let index = 0; index < 25; index++) {
  const id = await post('/operations/invoices', { title: `Sample invoice ${String(index + 1).padStart(2, '0')}`, customerId: customerIds[index], dueDate: day(20 + index), taxBps: 1800, discount: 0, lines: [{ description: products[index % products.length], quantity: 1 + index % 4, unitPrice: rupees(7000 + index * 350) }] }, `invoice:${index + 1}`);
  invoiceIds.push(id);
  const record = (await db().collection('invoices').doc(id).get()).data();
  if (record?.status === 'draft') await call('POST', `/operations/invoices/${id}/status`, { status: 'issued' });
}
for (let index = 0; index < 20; index++) await post('/operations/payments', { title: `Sample payment ${String(index + 1).padStart(2, '0')}`, invoiceId: invoiceIds[index], date: day(-index % 5), amount: rupees(1000 + index * 250), reference: `DEV-PAYMENT-${String(index + 1).padStart(3, '0')}` }, `payment:${index + 1}`);
for (let index = 0; index < 12; index++) await post('/operations/projects', { title: `Sample client project ${String(index + 1).padStart(2, '0')}`, customerId: customerIds[index], startDate: day(-20 + index), endDate: day(30 + index), budget: rupees(80000 + index * 5000), notes: 'Fictional client project.', checklist: [{ title: 'Requirements review', done: true }, { title: 'Delivery review', done: false }] }, `project:${index + 1}`);
for (let index = 0; index < 20; index++) await post('/operations/tickets', { title: `Sample support ticket ${String(index + 1).padStart(2, '0')}`, customerId: customerIds[index], priority: ['low', 'medium', 'high'][index % 3], description: 'Fictional support request.', dueDate: day(index % 14) }, `ticket:${index + 1}`);
for (let index = 0; index < 15; index++) await post('/operations/contracts', { title: `Sample contract ${String(index + 1).padStart(2, '0')}`, customerId: customerIds[index], startDate: day(-180), endDate: day(180 + index), renewalDate: day(150 + index), value: rupees(50000 + index * 10000), terms: 'Fictional sample contract terms.' }, `contract:${index + 1}`);
for (let index = 0; index < 5; index++) await post('/operations/targets', { title: `Sample sales target ${index + 1}`, assignedTo: managerUids[index], startDate: day(-30), endDate: day(60), targetValue: rupees(500000 + index * 100000) }, `target:${index + 1}`);

const seededEmployeeIds = new Set(employeeIds);
for (const employeeId of employeeIds) {
  const salary = db().collection('employeeSalaries').doc(employeeId);
  if ((await salary.get()).exists) await salary.set({ seedId: SEED_ID, seedKey: `salary:${employeeId}` }, { merge: true });
}
const currentAttendance = await db().collection('attendance').get();
let attendanceBatch = db().batch(), attendanceWrites = 0;
for (const doc of currentAttendance.docs) {
  const data = doc.data(), raw = data.date;
  const date = raw && typeof raw === 'object' && 'toDate' in raw ? (raw as { toDate: () => Date }).toDate().toISOString().slice(0, 10) : String(raw ?? '');
  if (seededEmployeeIds.has(data.employeeId) && date >= day(-29) && date <= day(0) && data.seedId !== SEED_ID) {
    attendanceBatch.set(doc.ref, { seedId: SEED_ID }, { merge: true }); attendanceWrites++;
    if (attendanceWrites === 450) { await attendanceBatch.commit(); attendanceBatch = db().batch(); attendanceWrites = 0; }
  }
}
if (attendanceWrites) await attendanceBatch.commit();

// Label every document created by this seed run so reset can only remove these records.
for (const collection of COLLECTIONS) {
  const snap = await db().collection(collection).get(), baseline = baselines.get(collection)!;
  let batch = db().batch(), writes = 0;
  for (const doc of snap.docs) if (!baseline.has(doc.id) && doc.data().seedId !== SEED_ID) {
    batch.set(doc.ref, { seedId: SEED_ID }, { merge: true }); writes++;
    if (writes === 450) { await batch.commit(); batch = db().batch(); writes = 0; }
  }
  if (writes) await batch.commit();
}
await app.close();
await adminRef.update({ mustChangePassword: true, passwordChangeRequiredAt: FieldValue.serverTimestamp() });
console.log(JSON.stringify({ environment: process.env.FIREBASE_PROJECT_ID, seedId: SEED_ID, idempotent: true, records: Object.fromEntries(await Promise.all(COLLECTIONS.map(async (name) => [name, (await db().collection(name).where('seedId', '==', SEED_ID).count().get()).data().count]))), developmentAccounts: { admin: email, loginId: 'ADMIN-0001', newAccounts: newAccounts.map((account) => ({ loginId: account.loginId, email: account.email })), password: adminPasswordSet || newAccounts.length ? temporaryPassword : 'existing account; set SEED_PASSWORD if needed' } }));
process.exit(0);
