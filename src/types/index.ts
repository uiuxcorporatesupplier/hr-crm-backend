import type { Permission, Role } from '../config/constants.js';

export interface CurrentUser {
  uid: string;
  email: string;
  displayName: string;
  loginId: string | null;
  mustChangePassword: boolean;
  roles: Role[];
  permissions: ReadonlySet<Permission>;
  employeeId: string | null;
}

export interface CompanySettings {
  companyName: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  currency: string;
  timezone: string;
  /** 0 = Sunday ... 6 = Saturday */
  workingDays: number[];
  officeStart: string;
  officeEnd: string;
  graceMinutes: number;
  halfDayMinutes: number;
  leaveAllowances: { casual: number; sick: number; paid: number };
}

declare module 'fastify' {
  interface FastifyRequest { user: CurrentUser }
  interface FastifyContextConfig {
    /** Reachable without signing in. */
    public?: boolean;
    /** Any active user. */
    signedIn?: boolean;
    /** User needs at least one of these. */
    perm?: Permission | Permission[];
    /** Applies the stricter export rate limit. */
    export?: boolean;
    /** Used only by the first-login password setup endpoints. */
    passwordSetup?: boolean;
  }
}
