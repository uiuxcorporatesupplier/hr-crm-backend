import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { env } from './config/env.js';
import { registerErrors } from './plugins/errors.js';
import { registerSecurity } from './plugins/security.js';
import { authRoutes } from './modules/auth/routes.js';
import { activityRoutes } from './modules/crm/activities.js';
import { contactRoutes } from './modules/crm/contacts.js';
import { customerRoutes } from './modules/crm/customers.js';
import { crmDashboardRoutes } from './modules/crm/dashboard.js';
import { dealRoutes } from './modules/crm/deals.js';
import { leadRoutes } from './modules/crm/leads.js';
import { reportRoutes } from './modules/crm/reports.js';
import { attendanceRoutes } from './modules/hrms/attendance.js';
import { hrmsDashboardRoutes } from './modules/hrms/dashboard.js';
import { employeeRoutes } from './modules/hrms/employees.js';
import { holidayRoutes } from './modules/hrms/holidays.js';
import { leaveRoutes } from './modules/hrms/leaves.js';
import { payrollRoutes } from './modules/hrms/payroll.js';
import { taskRoutes } from './modules/hrms/tasks.js';
import { auditRoutes } from './modules/settings/audit.js';
import { notificationRoutes } from './modules/settings/notifications.js';
import { searchRoutes } from './modules/settings/search.js';
import { settingsRoutes } from './modules/settings/settings.js';
import { candidateDocumentRoutes } from './modules/operations/candidate-documents.js';
import { operationRoutes } from './modules/operations/routes.js';
import { userRoutes } from './modules/users/routes.js';

export async function buildApp(options: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    trustProxy: env.trustProxy,
    bodyLimit: 11 * 1024 * 1024,
    logger: options.logger === false ? false : { level: 'info', redact: ['req.headers.authorization', 'req.headers.cookie', 'req.body.password', 'req.body.temporaryPassword'] },
    // Strict validation: wrong types and unknown fields are rejected instead of being coerced or dropped.
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false, allErrors: true, allowUnionTypes: true } },
  });

  await app.register(helmet);
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 4 } });
  await app.register(cors, { origin: env.corsOrigins, methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'], exposedHeaders: ['content-disposition'], maxAge: 600 });
  registerErrors(app);
  registerSecurity(app);
  app.addHook('onSend', async (_req, reply) => { reply.header('cache-control', 'no-store'); });

  await app.register(async (api) => {
    api.get('/health', { config: { public: true } }, async () => ({ success: true, data: { status: 'ok' } }));
    await api.register(authRoutes, { prefix: '/auth' });
    await api.register(operationRoutes, { prefix: '/operations' });
    await api.register(candidateDocumentRoutes, { prefix: '/operations/candidates' });
    await api.register(userRoutes, { prefix: '/users' });
    await api.register(settingsRoutes, { prefix: '/settings' });
    await api.register(notificationRoutes, { prefix: '/notifications' });
    await api.register(auditRoutes, { prefix: '/audit-logs' });
    await api.register(searchRoutes, { prefix: '/search' });

    await api.register(hrmsDashboardRoutes, { prefix: '/hrms/dashboard' });
    await api.register(employeeRoutes, { prefix: '/hrms/employees' });
    await api.register(attendanceRoutes, { prefix: '/hrms/attendance' });
    await api.register(leaveRoutes, { prefix: '/hrms/leaves' });
    await api.register(payrollRoutes, { prefix: '/hrms/payroll' });
    await api.register(taskRoutes, { prefix: '/hrms/tasks' });
    await api.register(holidayRoutes, { prefix: '/hrms/holidays' });

    await api.register(crmDashboardRoutes, { prefix: '/crm/dashboard' });
    await api.register(leadRoutes, { prefix: '/crm/leads' });
    await api.register(contactRoutes, { prefix: '/crm/contacts' });
    await api.register(customerRoutes, { prefix: '/crm/customers' });
    await api.register(dealRoutes, { prefix: '/crm/deals' });
    await api.register(activityRoutes, { prefix: '/crm/activities' });
    await api.register(reportRoutes, { prefix: '/crm/reports' });
  }, { prefix: '/api/v1' });

  return app;
}
