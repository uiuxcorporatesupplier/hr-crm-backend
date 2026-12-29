const SEED_ID = 'abior-dev-v2';
if (process.env.NODE_ENV === 'production' || !process.env.FIREBASE_PROJECT_ID?.startsWith('demo-') || !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') || !/^127\.0\.0\.1:\d+$/.test(process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '')) {
  throw new Error('Seed verification is limited to a demo Firebase project with both loopback emulators.');
}
const { auth, db } = await import('../src/config/firebase.js');
const minimum: Record<string, number> = {
  users: 34, departments: 6, designations: 10, employees: 34, employeeSalaries: 34, attendance: 500, attendanceImports: 1,
  leaves: 25, payroll: 100, tasks: 60, holidays: 6, leads: 50, contacts: 40, customers: 25, deals: 35, activities: 40,
  jobs: 1, candidates: 20, lifecycle: 34, reviews: 20, assets: 30, expenses: 25, announcements: 5,
  products: 15, quotations: 20, invoices: 25, payments: 20, projects: 12, tickets: 20, contracts: 15, targets: 5,
  notifications: 40, auditLogs: 100,
};
const counts: Record<string, number> = {};
const missing: string[] = [];
for (const [collection, expected] of Object.entries(minimum)) {
  const result = await db().collection(collection).where('seedId', '==', SEED_ID).count().get();
  counts[collection] = result.data().count;
  if (counts[collection]! < expected) missing.push(`${collection}: expected at least ${expected}, found ${counts[collection]}`);
}
const [users, employees] = await Promise.all([
  db().collection('users').where('seedId', '==', SEED_ID).get(),
  db().collection('employees').where('seedId', '==', SEED_ID).get(),
]);
const userRoles = users.docs.map((doc) => doc.data().roles?.[0]);
for (const [role, expected] of [['ADMIN', 1], ['HR', 3], ['MANAGER', 5], ['EMPLOYEE', 25]] as const) {
  const found = userRoles.filter((value) => value === role).length;
  if (found < expected) missing.push(`users/${role}: expected ${expected}, found ${found}`);
}
for (const doc of users.docs) {
  try {
    const account = await auth().getUser(doc.id);
    if (account.email !== doc.data().email) missing.push(`user ${doc.id} email differs between Firestore and Firebase Authentication`);
  }
  catch { missing.push(`Firebase Authentication user ${doc.id} is missing`); }
  const role = doc.data().roles?.[0], loginId = String(doc.data().loginId ?? ''), prefix = ({ ADMIN: 'ADMIN-', HR: 'HR-', MANAGER: 'MGR-', EMPLOYEE: 'EMP-' } as Record<string, string>)[role];
  if (!loginId) missing.push(`user ${doc.id} has no login ID`);
  else if (!prefix || !loginId.startsWith(prefix)) missing.push(`user ${doc.id} login ID does not match its role`);
  if (String(doc.data().email ?? '').includes('undefined')) missing.push(`user ${doc.id} has a malformed development email`);
}
const employeeIds = new Set(employees.docs.map((doc) => doc.id));
const departmentIds = new Set((await db().collection('departments').where('seedId', '==', SEED_ID).get()).docs.map((doc) => doc.id));
for (const doc of employees.docs) if (!departmentIds.has(doc.data().departmentId)) missing.push(`employee ${doc.id} has no seeded department`);
const linkedUsers = users.docs.filter((doc) => doc.data().employeeId && employeeIds.has(doc.data().employeeId));
if (linkedUsers.length !== 34) missing.push(`account links: expected 34 linked seeded users, found ${linkedUsers.length}`);
const current = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' }).format(new Date());
const [year, currentMonth] = current.split('-').map(Number) as [number, number];
const requiredMonths = [-2, -1, 0].map((offset) => new Date(Date.UTC(year, currentMonth - 1 + offset, 1)).toISOString().slice(0, 7));
const seededPayroll = (await db().collection('payroll').where('seedId', '==', SEED_ID).get()).docs;
for (const month of requiredMonths) if (!seededPayroll.some((doc) => doc.data().month === month)) missing.push(`payroll month ${month} has no seeded records`);
const attendance = await db().collection('attendance').where('seedId', '==', SEED_ID).get();
for (const doc of attendance.docs) if (!employeeIds.has(doc.data().employeeId)) missing.push(`attendance ${doc.id} has no seeded employee`);
const invoices = new Set((await db().collection('invoices').where('seedId', '==', SEED_ID).get()).docs.map((doc) => doc.id));
for (const doc of (await db().collection('payments').where('seedId', '==', SEED_ID).get()).docs) if (!invoices.has(doc.data().invoiceId)) missing.push(`payment ${doc.id} has no seeded invoice`);
console.log(JSON.stringify({ environment: process.env.FIREBASE_PROJECT_ID, seedId: SEED_ID, ok: missing.length === 0, counts, relationships: { employees: employeeIds.size, departments: departmentIds.size, invoices: invoices.size }, issues: missing }, null, 2));
if (missing.length) process.exitCode = 1;
