/** Public application roles. Legacy values are normalized at authentication boundaries during migration. */
export const ROLES = ['ADMIN', 'HR', 'MANAGER', 'EMPLOYEE'] as const;
export type Role = (typeof ROLES)[number];
export const LEGACY_ROLES = ['owner', 'hr_admin', 'sales_manager', 'employee', 'sales_exec'] as const;
export type LegacyRole = (typeof LEGACY_ROLES)[number];

export function normalizeRole(role: string): Role | null {
  if ((ROLES as readonly string[]).includes(role)) return role as Role;
  if (role === 'owner') return 'ADMIN';
  if (role === 'hr_admin') return 'HR';
  if (role === 'sales_manager' || role === 'sales_exec') return 'MANAGER';
  if (role === 'employee') return 'EMPLOYEE';
  return null;
}

export type Permission =
  | 'employees.manage' | 'salary.manage' | 'attendance.manage' | 'leaves.manage' | 'payroll.manage'
  | 'tasks.manage' | 'holidays.manage' | 'hrms.access' | 'hrms.self'
  | 'crm.access' | 'crm.all'
  | 'company.manage' | 'users.manage' | 'audit.read' | 'data.export';

const HR: Permission[] = ['hrms.access', 'employees.manage', 'salary.manage', 'attendance.manage', 'leaves.manage', 'payroll.manage', 'tasks.manage', 'holidays.manage'];

/** Single source of truth for what each role can do. `hrms.self` and `crm.access` alone are record-scoped. */
export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  ADMIN: [...HR, 'hrms.self', 'crm.access', 'crm.all', 'company.manage', 'users.manage', 'audit.read', 'data.export'],
  HR: [...HR, 'hrms.self'],
  // Team HRMS scope is granted only after manager-to-team checks are wired into those routes.
  MANAGER: ['crm.access', 'crm.all'],
  EMPLOYEE: ['hrms.access', 'hrms.self'],
};

export const EMPLOYEE_STATUS = ['active', 'inactive'] as const;
export const EMPLOYMENT_TYPES = ['full_time', 'part_time', 'contract', 'intern'] as const;
export const ATTENDANCE_STATUS = ['present', 'absent', 'half_day', 'leave', 'holiday', 'day_off'] as const;
export const LEAVE_TYPES = ['casual', 'sick', 'paid', 'unpaid'] as const;
export const LEAVE_STATUS = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export const PAYROLL_STATUS = ['draft', 'approved', 'paid'] as const;
export const TASK_STATUS = ['pending', 'in_progress', 'completed'] as const;
export const PRIORITIES = ['low', 'medium', 'high'] as const;
export const LEAD_SOURCES = ['website', 'referral', 'social_media', 'direct_inquiry', 'cold_outreach', 'other'] as const;
export const LEAD_STATUS = ['new', 'contacted', 'qualified', 'converted', 'lost'] as const;
export const CUSTOMER_STATUS = ['active', 'inactive'] as const;
export const DEAL_STAGES = ['new_opportunity', 'discussion', 'proposal', 'negotiation', 'won', 'lost'] as const;
export const OPEN_STAGES = ['new_opportunity', 'discussion', 'proposal', 'negotiation'] as const;
export const ACTIVITY_TYPES = ['call', 'meeting', 'email', 'follow_up', 'note'] as const;
export const ACTIVITY_STATUS = ['pending', 'completed'] as const;

export const COLLECTIONS = [
  'users', 'employees', 'employeeSalaries', 'departments', 'designations', 'attendance', 'leaves', 'leaveBalances',
  'payroll', 'tasks', 'holidays', 'leads', 'contacts', 'customers', 'deals', 'activities', 'notifications', 'auditLogs', 'attendanceImports', 'settings', 'jobs', 'candidates', 'candidateDocuments', 'candidateDocumentParts', 'lifecycle', 'reviews', 'assets', 'expenses', 'announcements', 'products', 'quotations', 'invoices', 'payments', 'projects', 'tickets', 'contracts', 'targets',
] as const;
