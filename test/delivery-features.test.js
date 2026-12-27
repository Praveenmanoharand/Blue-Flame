'use strict';
const assert=require('node:assert/strict'),fs=require('fs'),os=require('os'),path=require('path'),vm=require('vm');
const sharp=require('sharp'),{compressPhoto}=require('../delivery-compression');
const {createTransport}=require('./offline-transport');
const data=fs.mkdtempSync(path.join(os.tmpdir(),'pc-features-'));
for(const k of ['DATABASE_URL','VERCEL','APP_MODE','S3_BUCKET','RETENTION_EMAIL_ENABLED','RETENTION_RUN_LOCAL','PHOTO_STORAGE'])delete process.env[k];
Object.assign(process.env,{DATA_DIR:data,ADMIN_EMAIL:'features@test.invalid',ADMIN_PASSWORD:'features-password-123',PHOTO_STORAGE:'auto'});
let fetch=createTransport(require('../server').handle);
let cookie='';
async function req(method,url,b,status=200,actor=cookie){
 const r=await fetch('http://test.invalid'+url,{method,headers:{cookie:actor,'x-requested-with':'blueflame','content-type':'application/json'},body:b===undefined?undefined:JSON.stringify(b)});
 const json=await r.json();assert.equal(r.status,status,method+' '+url+' '+JSON.stringify(json));return [json,r];
}
(async()=>{
 const original=await sharp({create:{width:3000,height:2000,channels:3,background:'#1484a0'}}).png({compressionLevel:0}).toBuffer();
 const before=Buffer.from(original),compressed=await compressPhoto(original,4200000);
 assert.deepEqual(original,before);assert.ok(compressed.length<original.length);assert.ok(compressed.length<=4200000);const meta=await sharp(compressed).metadata();assert.equal(meta.width,1600);assert.equal(meta.format,'jpeg');
 await assert.rejects(compressPhoto(Buffer.from('bad'),4200000));
 console.log('PASS smart delivery compression: smaller valid JPEG, original unmodified, invalid file rejected');
 const [,auth]=await req('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});cookie=auth.headers.get('set-cookie').split(';')[0];
 const [created]=await req('POST','/api/events',{name:'Features test'},201);const ev=created.event,route='/api/e/'+ev.token;
 await req('POST',route+'/visit',{consent:true},410,'');
 await req('PATCH','/api/events/'+ev.id,{status:'Live'});
 await req('POST',route+'/visit',{consent:false},400,'');await req('POST',route+'/visit',{consent:true},200,'');
 await req('POST',route+'/feedback',{rating:2.5},400,'');
 const requestId=require('crypto').randomUUID();
 const [one]=await req('POST',route+'/feedback',{rating:5,comment:'Nice',requestId},201,'');
 const [two]=await req('POST',route+'/feedback',{rating:5,comment:'Nice',requestId},200,'');assert.equal(one.feedback.id,two.feedback.id);
 const [reviews]=await req('GET','/api/events/'+ev.id+'/feedback');assert.equal(reviews.count,1);assert.equal(reviews.average,5);
 const [events]=await req('GET','/api/events');assert.equal(events.events[0].analytics.visits,1);
 const [usage]=await req('GET','/api/storage/usage?eventId='+ev.id);assert.equal(usage.eventUsage.visits,1);assert.deepEqual(usage.eventAlerts,[]);
 await req('GET','/api/storage/usage',undefined,401,'');
 const [,signup]=await req('POST','/api/auth/signup',{email:'other@test.invalid',password:'other-password-123',name:'Other'},201,'');
 const other=signup.headers.get('set-cookie')?.split(';')[0];assert.ok(other);
 await req('GET','/api/events/'+ev.id+'/feedback',undefined,403,other);await req('GET','/api/storage/usage?eventId='+ev.id,undefined,404,other);
 await req('PATCH','/api/events/'+ev.id,{status:'Ended'});await req('POST',route+'/visit',{consent:true},410,'');
 console.log('PASS event analytics, feedback idempotency, rating validation and tenant isolation');
 // Seed isolated metadata at the exact free-tier threshold; no actual photo files.
 await req('PUT','/api/settings',{warn:true},200,other); // durable write before fixture reload
 const dbPath=path.join(data,'db.json'),fixture=JSON.parse(fs.readFileSync(dbPath,'utf8'));
 for(let i=0;i<200;i++)fixture.photos.push({id:'p_'+i.toString(16).padStart(16,'0'),eid:ev.id,ownerId:fixture.events.find(x=>x.id===ev.id).ownerId,name:'fixture.jpg',size:10,mime:'image/jpeg',storage:'local',faces:null,t:false,w:false,created:Date.now()});
 fs.writeFileSync(dbPath,JSON.stringify(fixture));delete require.cache[require.resolve('../server')];fetch=createTransport(require('../server').handle);
 const [near]=await req('GET','/api/storage/usage');assert.equal(near.eventAlerts[0].count,200);assert.equal(near.eventAlerts[0].limit,250);
 const [,otherLogin]=await req('POST','/api/auth/login',{email:'other@test.invalid',password:'other-password-123'},200,'');const otherAfter=otherLogin.headers.get('set-cookie').split(';')[0];
 const [isolated]=await req('GET','/api/storage/usage',undefined,200,otherAfter);assert.deepEqual(isolated.eventAlerts,[]);
 await req('PUT','/api/settings',{warn:false});const [muted]=await req('GET','/api/storage/usage');assert.deepEqual(muted.eventAlerts,[]);
 console.log('PASS storage alerts: 80% of free event photo quota, tenant isolation and warning preference');
 const admin=fs.readFileSync(path.join(__dirname,'../public/blueflame-admin.html'),'utf8'),guest=fs.readFileSync(path.join(__dirname,'../public/vowlens.html'),'utf8');
 const fn=admin.slice(admin.indexOf('async function smartDeliveryPhoto('),admin.indexOf('async function prepare(f)'));
 const ctx=vm.createContext({tb:async()=>({size:300})});vm.runInContext(fn,ctx);ctx.f={size:500};ctx.pr={web:{size:200},canvas:{}};
 assert.equal(await vm.runInContext('smartDeliveryPhoto(f,pr,1000,false)',ctx),ctx.f);assert.equal(await vm.runInContext('smartDeliveryPhoto(f,pr,1000,true)',ctx),ctx.pr.web);
 assert.match(guest,/await gapi\("POST","\/api\/e\/"\+token\+"\/feedback"/);assert.match(admin,/addEventListener\("online"/);
 console.log('PASS browser compression chooses original unless requested or required by cap; feedback awaits server; online resume wired');
 process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
