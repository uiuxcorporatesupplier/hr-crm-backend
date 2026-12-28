import {randomBytes} from 'node:crypto';
import {FieldValue} from 'firebase-admin/firestore';
if(process.env.NODE_ENV==='production'||!process.env.FIREBASE_PROJECT_ID?.startsWith('demo-')||!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST??'')||!/^127\.0\.0\.1:\d+$/.test(process.env.FIREBASE_AUTH_EMULATOR_HOST??''))throw new Error('Sample data requires a demo project and both loopback emulators.');
const {auth,db}=await import('../src/config/firebase.js');
const {buildApp}=await import('../src/app.js');
const {DEFAULT_SETTINGS}=await import('../src/modules/settings/service.js');
const suffix=Date.now().toString(36),email=process.env.SEED_EMAIL??`qa-owner-${suffix}@example.test`,password=process.env.SEED_PASSWORD??randomBytes(18).toString('base64url');
const user=await auth().createUser({email,password,displayName:'QA Owner'});
await db().collection('users').doc(user.uid).create({email,displayName:'QA Owner',roles:['ADMIN'],active:true,employeeId:null,createdAt:FieldValue.serverTimestamp(),updatedAt:FieldValue.serverTimestamp()});
const settings=db().collection('settings').doc('company');if(!(await settings.get()).exists)await settings.create(DEFAULT_SETTINGS);
const base=`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key`;
const login=await fetch(base,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email,password,returnSecureToken:true})});
const result=await login.json() as {idToken?:string;error?:unknown};if(!result.idToken)throw new Error(`Emulator password sign-in failed: ${JSON.stringify(result.error)}`);
const app=await buildApp({logger:false});
type Method='POST'|'PUT'|'PATCH';
async function call(method:Method,path:string,payload?:object){const r=await app.inject({method,url:`/api/v1${path}`,payload,headers:{authorization:`Bearer ${result.idToken}`}});if(r.statusCode!==200)throw new Error(`${method} ${path}: ${r.body}`);return r.json().data;}
const post=async(path:string,payload:object):Promise<string>=>(await call('POST',path,payload)).id;

// Every date is relative to today, so the dashboards always have something current to show.
const today=new Intl.DateTimeFormat('en-CA',{timeZone:DEFAULT_SETTINGS.timezone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const day=(by:number)=>new Date(Date.parse(`${today}T00:00:00Z`)+by*86_400_000).toISOString().slice(0,10);
const at=(by:number,time:string)=>`${day(by)}T${time}:00+05:30`;
const month=(by:number)=>{const [y,m]=today.split('-').map(Number) as [number,number];return new Date(Date.UTC(y,m-1+by,1)).toISOString().slice(0,7);};
const rupees=(n:number)=>n*100;

const departments:Record<string,string>={},designations:Record<string,string>={};
for(const name of ['Management','Sales','Operations','Accounts'])departments[name]=await post('/settings/departments',{name});
for(const name of ['Director','Sales Executive','Operations Manager','Store Executive','Accountant'])designations[name]=await post('/settings/designations',{name});

// Invented people and companies. Phone numbers and addresses are deliberately not real.
const staff:[string,string,string,number,number][]=[['Sample Owner','Management','Director',150000,-900],['Aarav Sample','Sales','Sales Executive',42000,-500],['Diya Sample','Sales','Sales Executive',38000,-320],['Kabir Sample','Operations','Operations Manager',65000,-700],['Meera Sample','Operations','Store Executive',28000,-200],['Rohan Sample','Operations','Store Executive',26000,-90],['Ananya Sample','Accounts','Accountant',48000,-410],['Vivaan Sample','Sales','Sales Executive',35000,-12]];
const employees:string[]=[];
for(const [fullName,department,designation,salary,joined] of staff)employees.push(await post('/hrms/employees',{fullName,email:`${fullName.split(' ')[0]!.toLowerCase()}@example.test`,phone:'00000 00000',joiningDate:day(joined),employmentType:'full_time',departmentId:departments[department],designationId:designations[designation],workLocation:'Main office',basicSalary:rupees(salary)}));
const employeeId=employees[0]!;
await db().collection('users').doc(user.uid).update({employeeId,employeeName:'Sample Owner'});

for(let by=-6;by<=0;by++){if([0,6].includes(new Date(`${day(by)}T00:00:00Z`).getUTCDay()))continue;
  for(let e=1;e<employees.length;e++){if((e-by)%7===0)continue;const late=(e+by+7)%4===0;await call('PUT','/hrms/attendance/correction',{employeeId:employees[e],date:day(by),status:'present',checkIn:late?'09:35':'08:55',checkOut:by===0?undefined:'18:05',reason:'Sample data'});}}
const leave=(e:number,type:string,from:number,to:number,reason:string)=>post('/hrms/leaves',{employeeId:employees[e],type,startDate:day(from),endDate:day(to),reason});
await leave(2,'casual',9,11,'Family function');await leave(5,'sick',2,4,'Medical appointment');
await call('POST',`/hrms/leaves/${await leave(3,'paid',16,20,'Annual holiday')}/decision`,{decision:'approved',remarks:'Approved'});
for(const [title,e,due,priority,status] of [['Prepare monthly stock count',4,3,'high','in_progress'],['Send price list to new customers',1,1,'medium','pending'],['Collect pending delivery receipts',5,-1,'high','pending'],['Close last month accounts',6,5,'medium','pending'],['Update product catalogue',2,-4,'low','completed'],['Review supplier rates',0,2,'medium','pending']] as const)await post('/hrms/tasks',{title,assigneeId:employees[e],dueDate:day(due),priority,status});
for(const [name,by] of [['Company foundation day',24],['Annual stock-taking day',52]] as const)await post('/hrms/holidays',{name,date:day(by)});
await call('POST','/hrms/payroll/generate',{month:month(-1)});await call('POST','/hrms/payroll/generate',{month:month(0)});
for(const row of (await app.inject({method:'GET',url:`/api/v1/hrms/payroll?month=${month(-1)}&limit=50`,headers:{authorization:`Bearer ${result.idToken}`}})).json().data){await call('POST',`/hrms/payroll/${row.id}/status`,{status:'approved'});await call('POST',`/hrms/payroll/${row.id}/status`,{status:'paid',paymentDate:`${month(0)}-01`,paymentReference:'SAMPLE'});}

const customers:string[]=[];
for(const [name,industry,services,contact] of [['Sample Tech Park','IT services','Office furniture, stationery','Nisha Demo'],['Sample City Hospital','Healthcare','Housekeeping supplies','Arjun Demo'],['Sample Public School','Education','Stationery, furniture','Kavya Demo'],['Sample Grand Hotel','Hospitality','Pantry and housekeeping supplies','Dev Demo']] as const){
  const id=await post('/crm/customers',{name,industry,services,email:'purchase@example.test',phone:'00000 00000',address:'Sample address'});customers.push(id);
  await post('/crm/contacts',{fullName:contact,customerId:id,designation:'Purchase manager',email:'contact@example.test'});}
const customerId=customers[0]!;
const leads:string[]=[];
for(const [fullName,companyName,source,status,value] of [['Isha Demo','Sample Logistics','website','new',120000],['Manav Demo','Sample Bank Branch','referral','contacted',340000],['Tara Demo','Sample Coaching Centre','direct_inquiry','qualified',85000],['Yash Demo','Sample Builders','cold_outreach','new',560000],['Riya Demo','Sample Pharmacy','social_media','lost',40000],['Neel Demo','Sample Retail Stores','referral','qualified',210000]] as const)leads.push(await post('/crm/leads',{fullName,companyName,source,status,service:'Corporate supplies',estimatedValue:rupees(value),nextFollowUpDate:status==='lost'?undefined:day(3)}));
// [title, customer, value, stage, months ago it closed]
for(const [title,c,value,stage,ago] of [['Workstation chairs',0,480000,'negotiation',0],['Annual stationery contract',2,260000,'proposal',0],['Housekeeping supplies',1,175000,'discussion',0],['Pantry supplies',3,90000,'new_opportunity',0],['Conference room furniture',0,320000,'won',0],['Classroom desks',2,410000,'won',1],['Cleaning equipment',1,150000,'won',2],['Welcome kits',3,230000,'won',3],['Office partition work',0,190000,'won',4],['Uniform supply',1,120000,'lost',1]] as const){
  const id=await post('/crm/deals',{title,customerId:customers[c],value:rupees(value),expectedCloseDate:day(20),service:'Corporate supplies'});
  if(stage!=='new_opportunity')await call('POST',`/crm/deals/${id}/stage`,{stage,lostReason:stage==='lost'?'Price was too high':undefined});
  // The API always closes a deal now; earlier months are set directly so the sales chart has history.
  if(ago)await db().collection('deals').doc(id).update({closedAt:new Date(`${month(-ago)}-15T06:30:00Z`)});}
for(const [title,type,relatedType,relatedId,dueAt,status] of [['Call about chair samples','call','customer',customers[0],at(1,'11:00'),'pending'],['Site visit','meeting','customer',customers[1],at(3,'15:00'),'pending'],['Send revised quotation','email','customer',customers[2],at(-1,'12:00'),'pending'],['First call','call','lead',leads[1],at(2,'10:30'),'pending'],['Discussed requirements','meeting','lead',leads[2],at(-3,'16:00'),'completed'],['Delivery feedback','note','customer',customers[3],at(-2,'13:00'),'completed']] as const)await post('/crm/activities',{title,type,relatedType,relatedId,dueAt,status});

for(const [title,sku,unitPrice] of [['Ergonomic office chair','CHAIR-01',6500],['A4 paper, box of 10 reams','PAPER-A4',2400],['Housekeeping kit','HK-KIT',1800]] as const)await post('/operations/products',{title,sku:`${sku}-${suffix}`,kind:'product',unitPrice:rupees(unitPrice)});
await post('/operations/quotations',{title:'Chairs and desks',customerId,expiryDate:day(20),taxBps:1800,discount:0,lines:[{description:'Ergonomic office chair',quantity:20,unitPrice:rupees(6500)}]});
const invoiceId=await post('/operations/invoices',{title:'Conference room furniture',customerId,dueDate:day(15),taxBps:1800,discount:0,lines:[{description:'Conference table',quantity:1,unitPrice:rupees(85000)},{description:'Chair',quantity:12,unitPrice:rupees(6500)}]});
await call('POST',`/operations/invoices/${invoiceId}/status`,{status:'issued'});
await post('/operations/payments',{title:'Advance',invoiceId,date:today,amount:rupees(50000),reference:`SAMPLE-${suffix}`});
await post('/operations/jobs',{title:'Sales executive',description:'A sample opening.'});
await post('/operations/tickets',{title:'Two chairs damaged in delivery',customerId,priority:'high',description:'Sample complaint.',dueDate:day(2)});
await app.close();
console.log(JSON.stringify({environment:'emulator only',email,password:process.env.SEED_PASSWORD?'(as given)':password,note:'Sample data on this computer only. No production accounts were changed.'}));process.exit(0);
