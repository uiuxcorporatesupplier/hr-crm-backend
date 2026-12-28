import type { FastifyInstance } from 'fastify';
import type { DocumentData } from 'firebase-admin/firestore';
import type { ListName } from '../../config/lists.js';
import { can, crmScope } from '../../middleware/access.js';
import { runList, type Where } from '../../utils/lists.js';
import * as s from '../../utils/schema.js';

type Result = { type: string; id: string; title: string; subtitle: string; link: string };

export async function searchRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', {
    config: { signedIn: true },
    schema: {
      querystring: s.query({ q: { type: 'string', minLength: 2, maxLength: 60 }, module: s.oneOf(['hrms', 'crm']) }, ['q', 'module']),
      response: s.ok(s.arr(s.obj({ type: s.out.s, id: s.out.s, title: s.out.s, subtitle: s.out.s, link: s.out.s }))),
    },
  }, async (req) => {
    const { q, module } = req.query as { q: string; module: 'hrms' | 'crm' };
    const find = async (name: ListName, scope: Where[], map: (r: DocumentData) => Result) => (await runList(name, { search: q, limit: '5' }, scope)).items.map(map);
    const searches: Promise<Result[]>[] = [];
    if (module === 'hrms') {
      if (can(req.user, 'employees.manage')) searches.push(find('employees', [], (e) => ({ type: 'Employee', id: e.id, title: e.fullName, subtitle: e.employeeCode, link: `/hrms/employees/${e.id}` })));
      if (can(req.user, 'tasks.manage') || req.user.employeeId) {
        searches.push(find('tasks', can(req.user, 'tasks.manage') ? [] : [['assigneeId', '==', req.user.employeeId]], (t) => ({ type: 'Task', id: t.id, title: t.title, subtitle: t.assigneeName, link: `/hrms/tasks?search=${encodeURIComponent(t.title)}` })));
      }
    } else if (can(req.user, 'crm.access')) {
      searches.push(
        find('customers', crmScope(req.user), (c) => ({ type: 'Customer', id: c.id, title: c.name, subtitle: c.customerCode, link: `/crm/customers/${c.id}` })),
        find('leads', crmScope(req.user), (l) => ({ type: 'Lead', id: l.id, title: l.fullName, subtitle: l.companyName ?? l.leadCode, link: `/crm/leads?open=${l.id}` })),
        find('contacts', crmScope(req.user), (c) => ({ type: 'Contact', id: c.id, title: c.fullName, subtitle: c.customerName, link: `/crm/customers/${c.customerId}?tab=contacts` })),
        find('deals', crmScope(req.user), (d) => ({ type: 'Deal', id: d.id, title: d.title, subtitle: d.relatedName, link: `/crm/deals?open=${d.id}` })),
      );
    }
    return s.send((await Promise.all(searches)).flat());
  });
}
