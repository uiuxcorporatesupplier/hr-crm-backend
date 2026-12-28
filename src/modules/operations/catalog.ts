import type { Permission } from '../../config/constants.js';
import * as s from '../../utils/schema.js';
export interface Field { name: string; label: string; type: string; required?: boolean; options?: string[]; relation?: string }
export interface Resource { key: string; title: string; module: 'hrms' | 'crm'; read: Permission; write: Permission; fields: Field[]; statuses: string[]; initial: string; transitions: Record<string, string[]>; employeeScoped?: boolean; publicRead?: boolean; lines?: boolean; checklist?: boolean }
const f = (name: string, label: string, type = 'text', required = false, relation?: string): Field => ({ name, label, type, required, relation });
const employee = f('employeeId', 'Employee', 'relation', true, 'employees');
const customer = f('customerId', 'Customer', 'relation', true, 'customers');
const notes = f('notes', 'Notes', 'textarea');
const title = f('title', 'Title', 'text', true);
function resource(key: string, title: string, module: 'hrms' | 'crm', fields: Field[], statuses: string[], transitions: Record<string, string[]>, extra: Partial<Resource> = {}): Resource {
  return { key, title, module, read: module === 'hrms' ? 'employees.manage' : 'crm.access', write: module === 'hrms' ? 'employees.manage' : 'crm.access', fields, statuses, initial: statuses[0]!, transitions, ...extra };
}
export const RESOURCES: Resource[] = [
  resource('jobs', 'Recruitment: job openings', 'hrms', [title, f('department', 'Department'), f('description', 'Job description', 'textarea', true), f('closingDate', 'Closing date', 'date')], ['open','closed'], {open:['closed'],closed:['open']}),
  resource('candidates', 'Recruitment: candidates', 'hrms', [f('title','Candidate name','text',true),f('email','Email','email',true),f('jobId','Job opening','relation',true,'jobs'),f('interviewAt','Interview time','datetime'),notes], ['applied','screening','interview','offered','hired','rejected'], {applied:['screening','rejected'],screening:['interview','rejected'],interview:['offered','rejected'],offered:['hired','rejected'],hired:[],rejected:['applied']}),
  resource('lifecycle', 'Onboarding & offboarding', 'hrms', [title,employee,{...f('kind','Process','select',true),options:['onboarding','offboarding']},f('dueDate','Due date','date',true),notes], ['pending','in_progress','completed'], {pending:['in_progress'],in_progress:['completed'],completed:[]},{checklist:true}),
  resource('reviews', 'Employee performance', 'hrms', [title,employee,f('startDate','Period start','date',true),f('endDate','Period end','date',true),f('goals','Goals','textarea',true),f('rating','Rating (1 to 5)','number'),f('feedback','Feedback','textarea')], ['draft','submitted','acknowledged'], {draft:['submitted'],submitted:['acknowledged'],acknowledged:[]},{read:'hrms.self',employeeScoped:true}),
  resource('assets', 'Company assets', 'hrms', [title,f('serialNumber','Asset tag / serial','text',true),f('employeeId','Assigned employee','relation',false,'employees'),f('purchaseDate','Purchase date','date'),f('value','Purchase value','money'),notes], ['available','assigned','returned','retired'], {available:['assigned','retired'],assigned:['returned'],returned:['assigned','retired'],retired:[]}),
  resource('expenses', 'Expenses & reimbursements', 'hrms', [title,employee,f('date','Expense date','date',true),f('amount','Amount','money',true),f('receiptReference','Receipt reference','text',true),notes], ['submitted','approved','rejected','reimbursed'], {submitted:['approved','rejected'],approved:['reimbursed'],rejected:[],reimbursed:[]},{read:'hrms.self',write:'hrms.self',employeeScoped:true}),
  resource('announcements', 'Company announcements', 'hrms', [title,f('body','Announcement','textarea',true),f('expiryDate','Expiry date','date')], ['draft','published','withdrawn'], {draft:['published'],published:['withdrawn'],withdrawn:['published']},{read:'hrms.access',publicRead:true}),
  resource('products', 'Products & services', 'crm', [title,f('sku','Product / service code','text',true),{...f('kind','Type','select',true),options:['product','service']},f('unitPrice','Unit price','money',true),f('description','Description','textarea')], ['active','inactive'], {active:['inactive'],inactive:['active']},{write:'crm.all',publicRead:true}),
  resource('quotations', 'Quotations', 'crm', [title,customer,f('expiryDate','Valid until','date',true),f('discount','Discount','money'),f('taxBps','Tax in basis points (1800 = 18%)','number'),notes], ['draft','sent','accepted','rejected','invoiced'], {draft:['sent'],sent:['accepted','rejected'],accepted:['invoiced'],rejected:[],invoiced:[]},{lines:true}),
  resource('invoices', 'Invoices', 'crm', [title,customer,f('dueDate','Due date','date',true),f('discount','Discount','money'),f('taxBps','Tax in basis points (1800 = 18%)','number'),notes], ['draft','issued','part_paid','paid','void'], {draft:['issued','void'],issued:['void'],part_paid:[],paid:[],void:[]},{lines:true}),
  resource('payments', 'Payment tracking', 'crm', [title,f('invoiceId','Invoice','relation',true,'invoices'),f('date','Payment date','date',true),f('amount','Amount','money',true),f('reference','Payment reference','text',true),notes], ['recorded','reversed'], {recorded:['reversed'],reversed:[]}),
  resource('projects', 'Client projects', 'crm', [title,customer,f('startDate','Start date','date',true),f('endDate','Due date','date',true),f('budget','Budget','money'),notes], ['planned','in_progress','completed','cancelled'], {planned:['in_progress','cancelled'],in_progress:['completed','cancelled'],completed:[],cancelled:[]},{checklist:true}),
  resource('tickets', 'Support & complaints', 'crm', [title,customer,{...f('priority','Priority','select',true),options:['low','medium','high']},f('description','Problem','textarea',true),f('resolution','Resolution','textarea'),f('dueDate','Response due','date')], ['open','in_progress','resolved','closed'], {open:['in_progress'],in_progress:['resolved'],resolved:['closed','in_progress'],closed:['open']}),
  resource('contracts', 'Contracts & renewals', 'crm', [title,customer,f('startDate','Start date','date',true),f('endDate','End date','date',true),f('renewalDate','Renewal reminder','date',true),f('value','Contract value','money',true),f('terms','Terms','textarea',true)], ['draft','active','expired','cancelled'], {draft:['active','cancelled'],active:['expired','cancelled'],expired:['active'],cancelled:[]}),
  resource('targets', 'Sales targets & achievements', 'crm', [title,f('assignedTo','Salesperson','relation',true,'salespeople'),f('startDate','Period start','date',true),f('endDate','Period end','date',true),f('targetValue','Won deal value target','money',true)], ['active','closed'], {active:['closed'],closed:[]},{write:'crm.all'}),
];
export const lineSchema = s.body({ description:s.text(200),quantity:s.int(1,100000),unitPrice:s.money },['description','quantity','unitPrice']);
export const checklistSchema = s.body({title:s.text(200),done:s.bool},['title','done']);
export function fieldsOf(r: Resource): s.Props {
  const props: s.Props = {};
  for (const field of r.fields) {
    props[field.name] = field.type === 'relation' ? (field.required?s.id:s.optId) : field.type === 'date' ? (field.required?s.date:s.optDate) : field.type === 'datetime' ? s.optInstant : field.type === 'money' ? s.money : field.type === 'number' ? s.int(0,10000) : field.type === 'email' ? s.email : field.type === 'select' ? s.oneOf(field.options!) : (field.required?s.text(field.type==='textarea'?4000:200):s.optText(field.type==='textarea'?4000:200));
  }
  if(r.lines) props.lines={type:'array',items:lineSchema,minItems:1,maxItems:50};
  if(r.checklist) props.checklist={type:'array',items:checklistSchema,minItems:1,maxItems:50};
  return props;
}
