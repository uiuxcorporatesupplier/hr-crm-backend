/**
 * Declares every filter/sort combination the list endpoints accept.
 * `npm run indexes` derives firestore.indexes.json from this file, so a query can never be exposed
 * without its index. Equality filters are combined by Firestore index merging: one index per
 * (filter, sort) pair is enough for any combination of filters.
 */
export interface ListSpec {
  collection: string;
  filters: string[];
  /** First entry is the default. */
  sorts: string[];
  booleans?: string[];
  search?: boolean;
  archivable?: boolean;
  /** Date field that `from` / `to` apply to; only valid while sorting by that field. */
  range?: string;
}

export const LISTS = {
  employees: { collection: 'employees', filters: ['status', 'departmentId', 'employmentType'], sorts: ['fullName:asc', 'fullName:desc', 'joiningDate:desc', 'joiningDate:asc'], search: true, archivable: true },
  attendance: { collection: 'attendance', filters: ['employeeId', 'status'], sorts: ['date:desc', 'date:asc'], range: 'date' },
  leaves: { collection: 'leaves', filters: ['employeeId', 'status', 'type'], sorts: ['startDate:desc', 'startDate:asc'] },
  payroll: { collection: 'payroll', filters: ['employeeId', 'status', 'month'], sorts: ['month:desc', 'employeeName:asc'] },
  tasks: { collection: 'tasks', filters: ['assigneeId', 'status', 'priority'], sorts: ['dueDate:asc', 'dueDate:desc', 'createdAt:desc'], search: true, archivable: true },
  leads: { collection: 'leads', filters: ['status', 'source', 'assignedTo'], sorts: ['createdAt:desc', 'createdAt:asc', 'estimatedValue:desc', 'estimatedValue:asc'], search: true, archivable: true },
  contacts: { collection: 'contacts', filters: ['customerId', 'assignedTo'], sorts: ['fullName:asc', 'fullName:desc'], search: true, archivable: true },
  customers: { collection: 'customers', filters: ['status', 'assignedTo'], sorts: ['createdAt:desc', 'name:asc', 'name:desc'], search: true, archivable: true },
  deals: { collection: 'deals', filters: ['stage', 'assignedTo', 'customerId', 'leadId'], sorts: ['createdAt:desc', 'value:desc', 'value:asc', 'expectedCloseDate:asc'], search: true, archivable: true },
  activities: { collection: 'activities', filters: ['status', 'type', 'assignedTo', 'relatedId'], sorts: ['dueAt:desc', 'dueAt:asc'], archivable: true, range: 'dueAt' },
  users: { collection: 'users', filters: ['active', 'role'], booleans: ['active'], sorts: ['displayName:asc', 'displayName:desc'], search: true },
  auditLogs: { collection: 'auditLogs', filters: ['entity', 'actorId'], sorts: ['createdAt:desc'] },
} satisfies Record<string, ListSpec>;

export type ListName = keyof typeof LISTS;

/** Indexes needed by dashboards, reports and transactions rather than by a list endpoint. */
export const EXTRA_INDEXES: [collection: string, ...fields: string[]][] = [
  ['notifications', 'userId', 'createdAt:desc'],
  ['leaves', 'status', 'endDate'],
  ['leaves', 'employeeId', 'status', 'endDate'],
  ['deals', 'archived', 'stage', 'value'],
  ['deals', 'archived', 'stage', 'assignedTo', 'value'],
  ['deals', 'archived', 'stage', 'closedAt', 'value'],
  ['deals', 'archived', 'stage', 'assignedTo', 'closedAt', 'value'],
  ['payroll', 'month', 'netSalary'],
];
