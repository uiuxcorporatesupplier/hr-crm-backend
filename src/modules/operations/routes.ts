import type { FastifyInstance } from 'fastify';
import { FieldValue, type DocumentData, type Transaction, type Query } from 'firebase-admin/firestore';
import { normalizeRole } from '../../config/constants.js';
import { auth, db } from '../../config/firebase.js';
import { can, assertCrmAccess, ownEmployeeId } from '../../middleware/access.js';
import type { CurrentUser } from '../../types/index.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';
import { audit, createdMeta, updatedMeta, encode, getRecord, toRecord, notify } from '../../utils/records.js';
import { invalidateHrms } from '../../utils/cache.js';
import { sendCsv } from '../../utils/csv.js';
import { dateIn } from '../../utils/dates.js';
import { getSettings } from '../settings/service.js';
import * as s from '../../utils/schema.js';
import { RESOURCES, fieldsOf, lineSchema, checklistSchema, type Resource } from './catalog.js';

const LIMIT = 2000;
const manager = (u: CurrentUser) => can(u,'employees.manage');
const collection = (r: Resource) => db().collection(r.key);
function access(u: CurrentUser,r: Resource,d: DocumentData): void {
  if(!can(u,r.read)) throw forbidden();
  if(r.module==='crm' && !r.publicRead) assertCrmAccess(u,d,r.title);
  if(r.employeeScoped && !manager(u) && d.employeeId!==ownEmployeeId(u)) throw notFound(r.title);
  if(r.key==='announcements' && !manager(u) && (d.status!=='published' || d.archived || (d.expiryDate && d.expiryDate<new Date().toISOString().slice(0,10)))) throw notFound('Announcement');
}
async function bounded(q: Query): Promise<DocumentData[]> {
  const snap = await q.limit(LIMIT+1).get();
  if(snap.size>LIMIT) throw badRequest('This view exceeds 2,000 records. Contact the administrator to narrow or archive records.');
  return snap.docs.map(toRecord);
}
async function records(u:CurrentUser,r:Resource):Promise<DocumentData[]> {
  let q:Query=collection(r);
  if(r.module==='crm' && !r.publicRead && !can(u,'crm.all')) q=q.where('assignedTo','==',u.uid);
  if(r.employeeScoped && !manager(u)) q=q.where('employeeId','==',ownEmployeeId(u));
  let rows=await bounded(q);
  if(r.key==='announcements' && !manager(u)) rows=rows.filter(d=>d.status==='published' && !d.archived && (!d.expiryDate || d.expiryDate>=new Date().toISOString().slice(0,10)));
  if(r.key==='targets') {
    let deals:Query=db().collection('deals');
    if(!can(u,'crm.all')) deals=deals.where('assignedTo','==',u.uid);
    const all=await bounded(deals);
    rows=rows.map(t=>{const actual=all.filter(d=>!d.archived && d.stage==='won' && d.assignedTo===t.assignedTo && d.closedAt?.slice(0,10)>=t.startDate && d.closedAt?.slice(0,10)<=t.endDate).reduce((n,d)=>n+d.value,0);return {...t,achievedValue:actual,achievementPercent:t.targetValue?Math.round(actual/t.targetValue*100):0};});
  }
  return rows;
}
export function totals(d:DocumentData) {
  const subtotal=(d.lines as {quantity:number;unitPrice:number}[]).reduce((n,l)=>n+l.quantity*l.unitPrice,0);
  const discount=d.discount??0,taxBps=d.taxBps??0;
  if(!Number.isSafeInteger(subtotal) || subtotal>1_000_000_000_000 || discount>subtotal) throw badRequest('Invalid line totals or discount.');
  const tax=Math.round((subtotal-discount)*taxBps/10000),total=subtotal-discount+tax;
  if(total<=0 || total>1_000_000_000_000) throw badRequest('The total must be positive and within the supported amount.');
  return {subtotal,discount,taxBps,tax,total};
}
async function validate(tx:Transaction,u:CurrentUser,r:Resource,d:DocumentData,previous?:DocumentData) {
  if(d.startDate && d.endDate && d.endDate<d.startDate) throw badRequest('End date must follow start date.');
  if(d.rating!=null && (d.rating<1 || d.rating>5)) throw badRequest('Rating must be between 1 and 5.');
  if(r.key==='expenses' && d.amount<=0) throw badRequest('Expense amount must be positive.');
  if(r.key==='contracts' && (d.renewalDate<d.startDate || d.renewalDate>d.endDate)) throw badRequest('Renewal reminder must fall within the contract dates.');
  const related:Record<string,DocumentData>={};
  for(const field of r.fields.filter(f=>f.relation && d[f.name])) {
    const source=field.relation==='salespeople'?'users':field.relation!;
    const linked=await getRecord(source,d[field.name],field.label,tx);
    if(linked.archived || linked.archivedAt || linked.active===false || (source==='employees' && linked.status!=='active')) throw badRequest(`${field.label} must be active.`);
    if(source==='customers' || source==='invoices') assertCrmAccess(u,linked,field.label);
    if(source==='users' && !linked.roles.some((role:string)=>['ADMIN','MANAGER'].includes(normalizeRole(role) ?? ''))) throw badRequest('Choose an active salesperson.');
    if(source==='jobs' && linked.status!=='open' && (!previous || previous.jobId!==d.jobId)) throw badRequest('Choose an open job.');
    related[field.name]=linked;
    d[`${field.name}Label`]=linked.fullName??linked.name??linked.displayName??linked.title;
  }
  if(r.employeeScoped && !manager(u) && d.employeeId!==ownEmployeeId(u)) throw forbidden();
  if(r.module==='crm' && !r.publicRead) {
    d.assignedTo=related.customerId?.assignedTo??related.invoiceId?.assignedTo??d.assignedTo??u.uid;
    if(!can(u,'crm.all') && d.assignedTo!==u.uid) throw forbidden();
  }
  if(r.lines) Object.assign(d,totals(d));
  if(r.key==='assets') {
    const existing=await tx.get(collection(r).where('serialNumber','==',d.serialNumber));
    if(existing.docs.some(x=>x.id!==previous?.id)) throw conflict('Asset tag already exists.');
    if(d.employeeId && d.status!=='assigned') throw badRequest('Use Assign to issue an asset to an employee.');
  }
  if(r.key==='payments') {
    if(previous) throw conflict('Payments are immutable. Reverse a payment to correct it.');
    const invoice=related.invoiceId!;
    if(!['issued','part_paid'].includes(invoice.status)) throw conflict('Payments require an issued, unpaid invoice.');
    if(d.amount<=0 || d.amount>invoice.total-(invoice.paidAmount??0)) throw badRequest('Payment must be positive and cannot exceed the invoice balance.');
    d.reference = d.reference.trim();
    if (!d.reference) throw badRequest('Enter the payment reference.');
    const duplicate=await tx.get(collection(r).where('reference','==',d.reference));
    if(!duplicate.empty) throw conflict('Payment reference already exists.');
    d.customerId=invoice.customerId;
  }
  return related;
}
const output=(r:Resource)=>s.obj({...s.META,...s.ARCHIVE,...s.asOutput(fieldsOf(r)), status:s.out.s,reference:s.out.s,assignedTo:s.out.s,invoiceId:s.out.ns,customerId:s.out.ns,subtotal:s.out.n,tax:s.out.n,total:s.out.n,paidAmount:s.out.n,balance:s.out.n,achievedValue:s.out.n,achievementPercent:s.out.n,decisionReason:s.out.ns,...Object.fromEntries(r.fields.filter(f=>f.relation).map(f=>[`${f.name}Label`,s.out.ns])),...(r.lines?{lines:s.arr(lineSchema)}:{}),...(r.checklist?{checklist:s.arr(checklistSchema)}:{})});
const query=s.query({search:s.optText(60),status:s.optText(30),archived:s.oneOf(['true','false']),sort:s.optText(60),limit:{type:'string',pattern:'^(100|[1-9][0-9]?)$'},cursor:{type:'string',pattern:'^\\d{1,5}$'}});
function filtered(rows:DocumentData[],q:Record<string,string>) {
  const result=rows.filter(d=>Boolean(d.archived)===(q.archived==='true') && (!q.status||d.status===q.status) && (!q.search||[d.title,d.reference,...Object.keys(d).filter(k=>k.endsWith('Label')).map(k=>d[k])].join(' ').toLowerCase().includes(q.search.toLowerCase())));
  const [field,direction]=(q.sort??'createdAt:desc').split(':');
  if(!['createdAt','title','status','dueDate','amount','total'].includes(field!) || !['asc','desc'].includes(direction!)) throw badRequest('Unsupported sort.');
  return result.sort((a,b)=>{const x=a[field!]??'',y=b[field!]??'';return ((typeof x==='number'?x-y:String(x).localeCompare(String(y)))||a.id.localeCompare(b.id))*(direction==='desc'?-1:1);});
}
export async function operationRoutes(app:FastifyInstance) {
  app.get('/catalog',{config:{signedIn:true}},async req=>s.send(RESOURCES.filter(r=>can(req.user,r.read)).map(r=>({...r,canWrite:can(req.user,r.write),canManage:r.module==='hrms'?manager(req.user):can(req.user,'crm.all')}))));
  app.get('/options/:source',{config:{signedIn:true},schema:{params:s.body({source:s.oneOf(['employees','customers','jobs','invoices','salespeople'])},['source'])}},async req=>{
    const source=(req.params as {source:string}).source;
    if(source==='employees' && !can(req.user,'hrms.access') && !can(req.user,'users.manage')) throw forbidden();
    if(source==='jobs' && !manager(req.user)) throw forbidden();
    if(['customers','invoices','salespeople'].includes(source) && !can(req.user,'crm.access')) throw forbidden();
    let q:Query=db().collection(source==='salespeople'?'users':source);
    if(['customers','invoices'].includes(source) && !can(req.user,'crm.all')) q=q.where('assignedTo','==',req.user.uid);
    if(source==='employees' && !manager(req.user)) q=q.where('__name__','==',ownEmployeeId(req.user));
    const rows=await bounded(q);
    return s.send(rows.filter(d=>!d.archived && d.active!==false && (source!=='salespeople'||d.roles.some((r:string)=>['ADMIN','MANAGER'].includes(normalizeRole(r) ?? '')))).map(d=>({id:d.id,name:d.fullName??d.name??d.displayName??`${d.reference}: ${d.title}`})));
  });
  for(const r of RESOURCES) {
    const base=`/${r.key}`,props=fieldsOf(r),required=r.fields.filter(f=>f.required).map(f=>f.name);
    if(r.lines) required.push('lines');if(r.checklist) required.push('checklist');
    const schema=s.body(props,required);
    app.get(base,{config:{perm:r.read},schema:{querystring:query,response:s.okList(output(r))}},async req=>{
      const q=req.query as Record<string,string>,rows=filtered(await records(req.user,r),q),offset=Number(q.cursor??0),limit=Number(q.limit??20);
      return s.sendList({items:rows.slice(offset,offset+limit).map(d=>({...d,balance:d.total==null?undefined:d.total-(d.paidAmount??0)})),meta:{total:rows.length,limit,nextCursor:offset+limit<rows.length?String(offset+limit):null}});
    });
    app.get(`${base}/export`,{config:{perm:r.read,export:true},schema:{querystring:query}},async(req,reply)=>sendCsv(reply,r.key,[['Reference',d=>d.reference],...r.fields.map(f=>[f.label,(d:DocumentData)=>d[`${f.name}Label`]??d[f.name]] as [string,(d:DocumentData)=>unknown]),['Status',d=>d.status],['Total (minor units)',d=>d.total],['Paid (minor units)',d=>d.paidAmount]],filtered(await records(req.user,r),req.query as Record<string,string>)));
    async function createMany(u:CurrentUser,inputs:DocumentData[]) {
      const refs=inputs.map(()=>collection(r).doc());
      await db().runTransaction(async tx=>{
        const prepared=[];
        for(let i=0;i<inputs.length;i++) {
          const reference = r.key === 'payments' ? inputs[i]!.reference : `${r.key.slice(0,3).toUpperCase()}-${refs[i]!.id.slice(0,10)}`;
          const d={assignedTo:u.uid,...inputs[i],status:r.initial,archived:false,reference} as DocumentData;
          const related=await validate(tx,u,r,d);
          prepared.push({d,related});
        }
        for(let i=0;i<prepared.length;i++) {
          const {d,related}=prepared[i]!;
          tx.create(refs[i]!,{...encode(d),...(r.key==='invoices'?{paidAmount:0}:{}),archivedAt:null,...createdMeta(u)});
          if(r.key==='payments') {const inv=related.invoiceId!,paid=(inv.paidAmount??0)+d.amount;tx.update(db().collection('invoices').doc(d.invoiceId),{paidAmount:paid,status:paid===inv.total?'paid':'part_paid',...updatedMeta(u)});}
          audit(tx,u,{action:'create',entity:r.key,entityId:refs[i]!.id,summary:`Created ${r.title} record`,fields:Object.keys(inputs[i]!)});
        }
      });return refs.map(ref=>ref.id);
    }
    app.post(base,{config:{perm:r.write},schema:{body:schema,response:s.okId}},async req=>s.send({id:(await createMany(req.user,[req.body as DocumentData]))[0]}));
    if(!['payments','assets'].includes(r.key)) app.post(`${base}/import`,{config:{perm:'data.export'},schema:{body:s.body({rows:{type:'array',minItems:1,maxItems:50,items:schema}},['rows'])}},async req=>s.send({ids:await createMany(req.user,(req.body as {rows:DocumentData[]}).rows)}));
    app.get(`${base}/:id`,{config:{perm:r.read},schema:{params:s.idParams,response:s.ok(output(r))}},async req=>{const d=await getRecord(r.key,(req.params as {id:string}).id,r.title);access(req.user,r,d);return s.send({...d,balance:d.total==null?undefined:d.total-(d.paidAmount??0)});});
    app.patch(`${base}/:id`,{config:{perm:r.write},schema:{params:s.idParams,body:s.patch(props),response:s.okId}},async req=>{
      const {id}=req.params as {id:string};
      await db().runTransaction(async tx=>{
        const current=await getRecord(r.key,id,r.title,tx);access(req.user,r,current);
        if(current.archived) throw conflict('Restore the record before editing.');
        if(['payments'].includes(r.key) || (['quotations','invoices','reviews'].includes(r.key)&&current.status!=='draft') || (r.key==='expenses'&&current.status!=='submitted') || (['lifecycle','projects'].includes(r.key)&&current.status==='completed')) throw conflict('This record is locked at its current status.');
        const d={...current,...req.body as object};await validate(tx,req.user,r,d,current);
        delete d.id;delete d.createdAt;delete d.updatedAt;
        tx.update(collection(r).doc(id),{...encode(d),...updatedMeta(req.user)});
        audit(tx,req.user,{action:'update',entity:r.key,entityId:id,summary:`Updated ${r.title} record`,fields:Object.keys(req.body as object)});
      });return s.send({id});
    });
    app.post(`${base}/:id/status`,{config:{perm:r.read},schema:{params:s.idParams,body:s.body({status:s.oneOf(r.statuses),reason:s.optText(500),employeeId:s.optId,dueDate:s.optDate},['status']),response:s.okId}},async req=>{
      const {id}=req.params as {id:string},b=req.body as {status:string;reason?:string;employeeId?:string;dueDate?:string};
      const disable = await db().runTransaction(async tx=>{
        const affected:string[]=[];
        const d=await getRecord(r.key,id,r.title,tx);access(req.user,r,d);
        if(d.archived || !r.transitions[d.status]?.includes(b.status)) throw conflict('This status transition is not allowed.');
        if(r.key==='reviews' && b.status==='acknowledged') {if(d.employeeId!==req.user.employeeId && !can(req.user,'company.manage'))throw forbidden();}
        else if(r.module==='hrms' ? !manager(req.user) : !can(req.user,r.write)) throw forbidden();
        if(r.key==='expenses' && d.employeeId===req.user.employeeId && !can(req.user,'company.manage')) throw forbidden('You cannot approve your own expense.');
        if(['rejected','reversed','void','cancelled'].includes(b.status) && !b.reason?.trim()) throw badRequest('Enter a reason.');
        if(r.checklist && b.status==='completed' && !d.checklist.every((x:{done:boolean})=>x.done)) throw badRequest('Complete every checklist item first.');
        if(r.key==='reviews' && b.status==='submitted' && (!d.rating || !d.feedback?.trim())) throw badRequest('Rating and feedback are required.');
        if(r.key==='tickets' && b.status==='resolved' && !d.resolution?.trim()) throw badRequest('Enter a resolution first.');
        if(r.key==='invoices' && b.status==='void' && d.paidAmount>0) throw conflict('Reverse payments before voiding.');
        const change:DocumentData={status:b.status,decisionReason:b.reason??null,...updatedMeta(req.user)};
        let invoice:DocumentData|undefined;
        if(r.key==='payments') invoice=await getRecord('invoices',d.invoiceId,'Invoice',tx);
        if(r.key==='assets') {
          if(b.status==='assigned') {if(!b.employeeId)throw badRequest('Choose an employee.');const emp=await getRecord('employees',b.employeeId,'Employee',tx);if(emp.archived||emp.status!=='active')throw badRequest('Employee must be active.');change.employeeId=b.employeeId;change.employeeIdLabel=emp.fullName;}
          else {change.employeeId=null;change.employeeIdLabel=null;}
        }
        const recipients=d.employeeId?(await tx.get(db().collection('users').where('employeeId','==',d.employeeId))).docs:[];
        if(r.key==='lifecycle' && d.kind==='offboarding' && b.status==='completed') {
          if (recipients.some(x => x.id === req.user.uid || x.data().roles.some((role: string) => normalizeRole(role) === 'ADMIN')))
            throw conflict('An owner must reassign the account before offboarding an owner or yourself.');
          const assets=await tx.get(db().collection('assets').where('employeeId','==',d.employeeId));
          if(assets.docs.some(x=>x.data().status==='assigned')) throw conflict('Return assigned assets before completing offboarding.');
        }
        if(r.key==='quotations' && b.status==='invoiced') {
          if(!b.dueDate) throw badRequest('An invoice due date is required.');
          const ref=db().collection('invoices').doc();
          tx.create(ref,{title:d.title,customerId:d.customerId,customerIdLabel:d.customerIdLabel,assignedTo:d.assignedTo,lines:d.lines,...totals(d),dueDate:encode({dueDate:b.dueDate}).dueDate,status:'draft',paidAmount:0,quotationId:id,reference:`INV-${ref.id.slice(0,10)}`,archived:false,archivedAt:null,...createdMeta(req.user)});change.invoiceId=ref.id;
        }
        if(invoice) {const paid=invoice.paidAmount-d.amount;if(paid<0)throw conflict('Invoice balance is inconsistent.');tx.update(db().collection('invoices').doc(d.invoiceId),{paidAmount:paid,status:paid===0?'issued':'part_paid',...updatedMeta(req.user)});}
        if(r.key==='lifecycle' && d.kind==='offboarding' && b.status==='completed') {
          tx.update(db().collection('employees').doc(d.employeeId),{status:'inactive',...updatedMeta(req.user)});
          for(const user of recipients) {tx.update(user.ref,{active:false,sessionsValidAfter:FieldValue.serverTimestamp(),...updatedMeta(req.user)});affected.push(user.id);}
        }
        tx.update(collection(r).doc(id),change);
        audit(tx,req.user,{action:'status_change',entity:r.key,entityId:id,summary:`${r.title}: ${d.status} to ${b.status}`,fields:['status']});
        notify(tx,recipients.map(x=>x.id).filter(x=>x!==req.user.uid),{title:`${r.title} updated`,body:`Status: ${b.status}`,link:`/${r.module}/${r.key}`});
        return affected;
      });
      if (r.key === 'lifecycle' && b.status === 'completed') await invalidateHrms();
      for(const uid of new Set(disable)){await auth().updateUser(uid,{disabled:true});await auth().revokeRefreshTokens(uid);}
      return s.send({id});
    });
    for(const restore of [false,true]) app.route({method:restore?'POST':'DELETE',url:`${base}/:id${restore?'/restore':''}`,config:{perm:r.write},schema:{params:s.idParams,response:s.okId},handler:async req=>{
      const {id}=req.params as {id:string};await db().runTransaction(async tx=>{
        const d=await getRecord(r.key,id,r.title,tx);access(req.user,r,d);
        if(['payments'].includes(r.key) || (r.key==='invoices'&&d.status!=='draft') || (r.key==='assets'&&d.status==='assigned') || (r.key==='expenses'&&d.status!=='submitted')) throw conflict('This record must be retained in its current status.');
        tx.update(collection(r).doc(id),{archived:!restore,archivedAt:restore?null:FieldValue.serverTimestamp(),...updatedMeta(req.user)});
        audit(tx,req.user,{action:restore?'restore':'archive',entity:r.key,entityId:id,summary:`${restore?'Restored':'Archived'} ${r.title} record`});
      });return s.send({id});
    }});
  }
  app.get('/hr-report',{config:{perm:'employees.manage'},schema:{querystring:s.query({from:s.date,to:s.date},['from','to'])}},async req=>{
    const {from,to}=req.query as {from:string;to:string};if(to<from || Date.parse(to)-Date.parse(from)>731*86400000)throw badRequest('Choose a period of up to two years.');
    const all=await Promise.all(['employees','attendance','leaves','payroll','tasks'].map(c=>bounded(db().collection(c))));
    const [employees,attendance,leaves,payroll,tasks]=all as DocumentData[][];
    const within=(value:string)=>value>=from&&value<=to;
    const counts=(rows:DocumentData[],key:string)=>Object.entries(rows.reduce((a:Record<string,number>,d)=>{a[d[key]??'unassigned']=(a[d[key]??'unassigned']??0)+1;return a;},{})).map(([name,count])=>({name,count}));
    return s.send({from,to,headcount:counts(employees!.filter(d=>!d.archived),'status'),departments:counts(employees!.filter(d=>!d.archived),'departmentId'),attendance:counts(attendance!.filter(d=>within(d.date)),'status'),leaves:counts(leaves!.filter(d=>d.startDate<=to&&d.endDate>=from),'status'),payroll:payroll!.filter(d=>within(`${d.month}-01`)).reduce((a,d)=>({records:a.records+1,total:a.total+d.netSalary,paid:a.paid+(d.status==='paid'?d.netSalary:0)}),{records:0,total:0,paid:0}),tasks:counts(tasks!.filter(d=>!d.archived&&within(d.dueDate)),'status')});
  });
  app.get('/reminders',{config:{signedIn:true}},async req=>{
    const today=dateIn((await getSettings()).timezone),items:DocumentData[]=[];
    for(const key of ['announcements','contracts','tickets','invoices']){const r=RESOURCES.find(x=>x.key===key)!;if(!can(req.user,r.read))continue;for(const d of await records(req.user,r)){if(d.archived)continue;const due=d.renewalDate??d.dueDate;if(key==='announcements'&&d.status==='published'&&(!d.expiryDate||d.expiryDate>=today)||due&&due<=today&&['active','open','in_progress','issued','part_paid'].includes(d.status))items.push({id:d.id,title:d.title,status:d.status,date:due,link:`/${r.module}/${key}`});}}
    return s.send(items);
  });
}
