import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { day, makeUser, useProject, type Session } from './helpers.js';
useProject('operations');
const {buildApp}=await import('../src/app.js');
const {db}=await import('../src/config/firebase.js');
const app=await buildApp({logger:false});
let owner:Session,hr:Session,employee:Session,exec:Session,other:Session,employeeId:string,customerId:string;
const create=async(key:string,body:object,user=owner)=>{const res=await user.call('POST',`/operations/${key}`,body);assert.equal(res.status,200,JSON.stringify(res.body));return res.body.data.id as string;};
const state=async(key:string,id:string,status:string,extra:object={},user=owner)=>{const r=await user.call('POST',`/operations/${key}/${id}/status`,{status,...extra});assert.equal(r.status,200,JSON.stringify(r.body));};
const read=async(key:string,id:string)=>{const r=await owner.call('GET',`/operations/${key}/${id}`);assert.equal(r.status,200,JSON.stringify(r.body));return r.body.data;};
before(async()=>{
  [owner,hr,exec,other]=await Promise.all([makeUser(app,'OpsOwner',['owner']),makeUser(app,'OpsHr',['hr_admin']),makeUser(app,'OpsExec',['sales_exec']),makeUser(app,'OpsOther',['sales_exec'])]);
  employeeId=(await owner.call('POST','/hrms/employees',{fullName:'Ops Employee',joiningDate:'2025-01-01',employmentType:'full_time'})).body.data.id;
  employee=await makeUser(app,'OpsEmployee',['employee'],employeeId);
  customerId=(await exec.call('POST','/crm/customers',{name:'Operations customer'})).body.data.id;
});
after(()=>app.close());
test('operations: permissions, schema validation, ownership and catalog',async()=>{
  assert.equal((await employee.call('GET','/operations/jobs')).status,403);
  assert.equal((await exec.call('POST','/operations/products',{title:'No permission'})).status,403);
  assert.equal((await owner.call('POST','/operations/jobs',{title:'Incomplete'})).status,400);
  const id=await create('projects',{title:'Private',customerId,startDate:day(),endDate:day(5),checklist:[{title:'Deliver',done:false}]},exec);
  assert.equal((await other.call('GET',`/operations/projects/${id}`)).status,404);
  assert.equal((await other.call('PATCH',`/operations/projects/${id}`,{title:'Hijacked'})).status,404);
  assert.equal((await other.call('GET','/operations/projects')).body.data.length,0);
  assert.ok((await employee.call('GET','/operations/catalog')).body.data.every((x:any)=>['reviews','expenses','announcements'].includes(x.key)));
});
test('recruitment: opening, candidate progression and closed opening protection',async()=>{
  const jobId=await create('jobs',{title:'Developer',description:'Build the product'});
  const candidate=await create('candidates',{title:'Candidate',email:'candidate@example.test',jobId});
  for(const status of ['screening','interview','offered','hired'])await state('candidates',candidate,status);
  assert.equal((await read('candidates',candidate)).status,'hired');
  await state('jobs',jobId,'closed');
  assert.equal((await owner.call('POST','/operations/candidates',{title:'Late',email:'late@example.test',jobId})).status,400);
});
test('lifecycle: completion requires every checklist task',async()=>{
  const id=await create('lifecycle',{title:'Welcome',employeeId,kind:'onboarding',dueDate:day(4),checklist:[{title:'Orientation',done:false}]});
  await state('lifecycle',id,'in_progress');
  assert.equal((await owner.call('POST',`/operations/lifecycle/${id}/status`,{status:'completed'})).status,400);
  assert.equal((await owner.call('PATCH',`/operations/lifecycle/${id}`,{checklist:[{title:'Orientation',done:true}]})).status,200);
  await state('lifecycle',id,'completed');
});
test('performance: private reviews, submission requirements and employee acknowledgment',async()=>{
  const id=await create('reviews',{title:'Review',employeeId,startDate:day(-30),endDate:day(),goals:'Improve service'});
  assert.equal((await owner.call('POST',`/operations/reviews/${id}/status`,{status:'submitted'})).status,400);
  assert.equal((await owner.call('PATCH',`/operations/reviews/${id}`,{rating:6})).status,400);
  assert.equal((await owner.call('PATCH',`/operations/reviews/${id}`,{rating:4,feedback:'Targets met'})).status,200);
  await state('reviews',id,'submitted');await state('reviews',id,'acknowledged',{},employee);
  assert.equal((await read('reviews',id)).status,'acknowledged');
});
test('assets: unique asset tags, assignment and return',async()=>{
  const id=await create('assets',{title:'Laptop',serialNumber:'TEST-ASSET-1'});
  assert.equal((await owner.call('POST','/operations/assets',{title:'Duplicate',serialNumber:'TEST-ASSET-1'})).status,409);
  await state('assets',id,'assigned',{employeeId});
  assert.equal((await owner.call('DELETE',`/operations/assets/${id}`)).status,409);
  await state('assets',id,'returned');assert.equal((await read('assets',id)).employeeId,null);
});
test('expenses: employee submission, restricted approval and reimbursement',async()=>{
  const id=await create('expenses',{title:'Travel',employeeId,date:day(),amount:12000,receiptReference:'R-1'},employee);
  assert.equal((await employee.call('POST',`/operations/expenses/${id}/status`,{status:'approved'})).status,403);
  await state('expenses',id,'approved',{},hr);await state('expenses',id,'reimbursed',{reason:'Bank reference'},hr);
  assert.equal((await employee.call('PATCH',`/operations/expenses/${id}`,{amount:20000})).status,409);
});
test('announcements: only published, unexpired notices reach employees',async()=>{
  const id=await create('announcements',{title:'Company update',body:'Team meeting',expiryDate:day(5)});
  assert.equal((await employee.call('GET',`/operations/announcements/${id}`)).status,404);
  await state('announcements',id,'published');assert.equal((await employee.call('GET',`/operations/announcements/${id}`)).status,200);
  assert.ok((await employee.call('GET','/operations/reminders')).body.data.some((x:any)=>x.id===id));
  await state('announcements',id,'withdrawn');assert.equal((await employee.call('GET',`/operations/announcements/${id}`)).status,404);
});
test('catalog: products and services persist and managers control changes',async()=>{
  const id=await create('products',{title:'Consulting',sku:'SERVICE-1',kind:'service',unitPrice:50000});
  assert.equal((await exec.call('GET',`/operations/products/${id}`)).body.data.unitPrice,50000);
  await state('products',id,'inactive');assert.equal((await read('products',id)).status,'inactive');
});
test('quotation: exact totals, locked acceptance and one invoice conversion',async()=>{
  const id=await create('quotations',{title:'Proposal',customerId,expiryDate:day(10),lines:[{description:'Service',quantity:2,unitPrice:10000}],discount:1000,taxBps:1800});
  const q=await read('quotations',id);assert.equal(q.total,22420);assert.equal(q.tax,3420);
  await state('quotations',id,'sent');await state('quotations',id,'accepted');
  assert.equal((await owner.call('PATCH',`/operations/quotations/${id}`,{discount:2000})).status,409);
  await state('quotations',id,'invoiced',{dueDate:day(20)});
  assert.ok((await read('quotations',id)).invoiceId);
  assert.equal((await owner.call('POST',`/operations/quotations/${id}/status`,{status:'invoiced',dueDate:day(20)})).status,409);
});
test('invoices and payments: concurrent overpayments, duplicates, reversals and immutable payment history',async()=>{
  const invoiceId=await create('invoices',{title:'Invoice',customerId,dueDate:day(5),lines:[{description:'Work',quantity:1,unitPrice:10000}]});
  await state('invoices',invoiceId,'issued');
  const payment={title:'Receipt',invoiceId,date:day(),amount:8000};
  const results=await Promise.all(['REF-A','REF-B'].map(reference=>owner.call('POST','/operations/payments',{...payment,reference})));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,400]);
  const success=results.find(r=>r.status===200)!,id=success.body.data.id;
  const reference = results[0] === success ? 'REF-A' : 'REF-B';
  assert.equal((await read('payments',id)).reference,reference);
  assert.equal((await owner.call('POST','/operations/payments',{...payment,amount:1000,reference:` ${reference} `})).status,409);
  assert.equal((await read('invoices',invoiceId)).balance,2000);
  assert.equal((await owner.call('PATCH',`/operations/payments/${id}`,{amount:500})).status,409);
  assert.equal((await owner.call('DELETE',`/operations/payments/${id}`)).status,409);
  await state('payments',id,'reversed',{reason:'Incorrect bank entry'});
  assert.equal((await read('invoices',invoiceId)).balance,10000);
  await create('payments',{...payment,amount:10000,reference:'REF-FINAL'});
  assert.equal((await read('invoices',invoiceId)).status,'paid');
  assert.equal((await owner.call('POST',`/operations/invoices/${invoiceId}/status`,{status:'void',reason:'Invalid'})).status,409);
});
test('offboarding closes the linked account and cannot disable an owner',async()=>{
  const createExit = async (id:string) => {
    const exit = await create('lifecycle',{title:'Return equipment',employeeId:id,kind:'offboarding',dueDate:day(),checklist:[{title:'Equipment returned',done:true}]});
    await state('lifecycle',exit,'in_progress');
    return exit;
  };
  const add = async (fullName:string) => (await owner.call('POST','/hrms/employees',{fullName,joiningDate:day(),employmentType:'full_time'})).body.data.id;
  const staffId=await add('Departing employee');
  const staff=await makeUser(app,'Departing',['employee'],staffId);
  await state('lifecycle',await createExit(staffId),'completed');
  assert.equal((await db().collection('employees').doc(staffId).get()).data()?.status,'inactive');
  assert.equal((await db().collection('users').doc(staff.uid).get()).data()?.active,false);
  assert.ok([401,403].includes((await staff.call('GET','/auth/me')).status));
  const ownerId=await add('Protected owner');
  const protectedUser=await makeUser(app,'Protected',['owner'],ownerId);
  const exit=await createExit(ownerId);
  assert.equal((await hr.call('POST',`/operations/lifecycle/${exit}/status`,{status:'completed'})).status,409);
  assert.equal((await protectedUser.call('GET','/auth/me')).status,200);
});
test('projects: milestones must be complete before delivery',async()=>{
  const id=await create('projects',{title:'Delivery',customerId,startDate:day(),endDate:day(5),checklist:[{title:'Handover',done:true}]});
  await state('projects',id,'in_progress');await state('projects',id,'completed');assert.equal((await read('projects',id)).status,'completed');
});
test('support: resolution and reopen workflow',async()=>{
  const id=await create('tickets',{title:'Issue',customerId,priority:'high',description:'Broken screen'});
  await state('tickets',id,'in_progress');assert.equal((await owner.call('POST',`/operations/tickets/${id}/status`,{status:'resolved'})).status,400);
  await owner.call('PATCH',`/operations/tickets/${id}`,{resolution:'Replaced screen'});await state('tickets',id,'resolved');await state('tickets',id,'closed');await state('tickets',id,'open');
});
test('contracts: date validation and due renewal reminders',async()=>{
  const id=await create('contracts',{title:'Agreement',customerId,startDate:day(-5),endDate:day(20),renewalDate:day(),value:10000,terms:'Monthly support'});
  await state('contracts',id,'active');assert.ok((await owner.call('GET','/operations/reminders')).body.data.some((x:any)=>x.id===id));
  assert.equal((await owner.call('PATCH',`/operations/contracts/${id}`,{endDate:day(-10)})).status,400);
});
test('targets: achievements derive from owned won deals',async()=>{
  const id=await create('targets',{title:'Monthly goal',assignedTo:exec.uid,startDate:day(-1),endDate:day(10),targetValue:10000});
  const deal=(await exec.call('POST','/crm/deals',{title:'Target deal',customerId,value:7500})).body.data.id;
  await exec.call('POST',`/crm/deals/${deal}/stage`,{stage:'won'});
  const list=await exec.call('GET','/operations/targets');const target=list.body.data.find((x:any)=>x.id===id);
  assert.equal(target.achievedValue,7500);assert.equal(target.achievementPercent,75);
});
test('import: validation and atomic writes, filtering, pagination, archive, CSV and HR reports',async()=>{
  const invalid=await owner.call('POST','/operations/jobs/import',{rows:[{title:'Valid',description:'A'},{title:'Invalid'}]});assert.equal(invalid.status,400);
  assert.equal((await owner.call('GET','/operations/jobs?search=Valid')).body.meta.total,0);
  assert.equal((await owner.call('POST','/operations/jobs/import',{rows:[{title:'Import One',description:'A'},{title:'Import Two',description:'B'}]})).status,200);
  const page=await owner.call('GET','/operations/jobs?search=Import&limit=1');assert.equal(page.body.meta.total,2);assert.ok(page.body.meta.nextCursor);
  assert.equal((await owner.call('GET','/operations/jobs/export')).status,200);
  const id=page.body.data[0].id;assert.equal((await owner.call('DELETE',`/operations/jobs/${id}`)).status,200);assert.equal((await owner.call('POST',`/operations/jobs/${id}/restore`)).status,200);
  assert.equal((await owner.call('GET',`/operations/hr-report?from=${day(-30)}&to=${day()}`)).status,200);
  assert.ok((await db().collection('auditLogs').where('entity','==','jobs').get()).size>0);
});
test('candidate documents: private upload, exact download, checks and deletion',async()=>{
  const {tokenFor}=await import('./helpers.js');
  const jobId=await create('jobs',{title:'Driver',description:'Deliver goods'});
  const candidate=await create('candidates',{title:'Doc Candidate',email:'docs@example.test',jobId});
  const otherCandidate=await create('candidates',{title:'Other Candidate',email:'other-docs@example.test',jobId});
  const root=`/operations/candidates/${candidate}/documents`;
  const send=async(user:Session,type:string,name:string,contents:Buffer,url=root)=>{
    const edge='----test-boundary';
    const payload=Buffer.concat([Buffer.from(`--${edge}\r\nContent-Disposition: form-data; name="type"\r\n\r\n${type}\r\n--${edge}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),contents,Buffer.from(`\r\n--${edge}--\r\n`)]);
    const res=await app.inject({method:'POST',url:`/api/v1${url}`,payload,headers:{'content-type':`multipart/form-data; boundary=${edge}`,authorization:`Bearer ${tokenFor(user.uid)}`}});
    return {status:res.statusCode,body:res.json()};
  };
  const pdf=(size:number)=>{const b=Buffer.alloc(size);for(let i=0;i<size;i++)b[i]=i*31%251;b.write('%PDF-1.7\n');return b;};
  // Several parts, just under the limit.
  const large=pdf(5*1024*1024-10);
  const saved=await send(hr,'resume','..\\रिज्यूमे final.exe',large);
  assert.equal(saved.status,200,JSON.stringify(saved.body));
  const id=saved.body.data.id;
  const list=await hr.call('GET',root);
  assert.equal(list.body.data.length,1);
  assert.equal(list.body.data[0].fileName,'रिज्यूमे final.pdf');
  assert.equal(list.body.data[0].size,large.length);
  const got=await app.inject({method:'GET',url:`/api/v1${root}/${id}`,headers:{authorization:`Bearer ${tokenFor(owner.uid)}`}});
  assert.equal(got.statusCode,200);
  assert.ok(got.rawPayload.equals(large));
  assert.match(String(got.headers['content-disposition']),/^attachment;/);
  assert.equal(got.headers['x-content-type-options'],'nosniff');

  assert.equal((await send(hr,'resume','big.pdf',pdf(5*1024*1024+1))).status,413);
  assert.equal((await send(hr,'resume','page.pdf',Buffer.from('<script>alert(1)</script>'))).status,400);
  assert.equal((await send(hr,'resume','empty.pdf',Buffer.alloc(0))).status,400);
  assert.equal((await send(hr,'unknown','a.pdf',pdf(100))).status,400);
  assert.equal((await send(hr,'resume','a.pdf',pdf(100),'/operations/candidates/missing/documents')).status,404);
  for(const user of [employee,exec]) {
    assert.equal((await user.call('GET',root)).status,403);
    assert.equal((await user.call('GET',`${root}/${id}`)).status,403);
    assert.equal((await user.call('DELETE',`${root}/${id}`)).status,403);
    assert.equal((await send(user,'resume','a.pdf',pdf(100))).status,403);
  }
  assert.equal((await app.inject({method:'GET',url:`/api/v1${root}/${id}`})).statusCode,401);
  assert.equal((await hr.call('GET',`/operations/candidates/${otherCandidate}/documents/${id}`)).status,404);
  assert.equal((await hr.call('DELETE',`/operations/candidates/${otherCandidate}/documents/${id}`)).status,404);

  for(let i=1;i<15;i++) assert.equal((await send(hr,'other',`${i}.pdf`,pdf(50))).status,200);
  assert.equal((await send(hr,'other','too-many.pdf',pdf(50))).status,409);
  assert.equal((await hr.call('DELETE',`${root}/${id}`)).status,200);
  assert.equal((await db().collection('candidateDocumentParts').where('documentId','==',id).get()).size,0);
  assert.equal((await hr.call('GET',`${root}/${id}`)).status,404);
  await owner.call('DELETE',`/operations/candidates/${candidate}`);
  assert.equal((await send(hr,'other','archived.pdf',pdf(50))).status,409);
  const log=await owner.call('GET','/audit-logs?entity=candidateDocuments&limit=100');
  assert.ok(log.body.data.some((x:any)=>x.action==='delete'&&x.entityId===id));
});
