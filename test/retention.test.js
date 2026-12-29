'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createTransport}=require('./offline-transport'),R=require('../retention');
const folder=fs.mkdtempSync(path.join(os.tmpdir(),'bf-retention-'));
const start=Date.now();let clock=start;Date.now=()=>clock;
Object.assign(process.env,{DATA_DIR:folder,ADMIN_EMAIL:'retention@test.io',ADMIN_PASSWORD:'retention-password-123',RETENTION_JOB_SECRET:'retention-test-only-secret',PHOTO_STORAGE:'auto'});
for(const k of ['DATABASE_URL','VERCEL','APP_MODE','S3_BUCKET','RETENTION_EMAIL_API_KEY','RETENTION_EMAIL_FROM'])delete process.env[k];
const jpeg=tag=>Buffer.concat([Buffer.from([255,216,255,224]),Buffer.from('fixture jpeg '+tag),Buffer.from([255,217])]);
const source=path.join(folder,'camera-original.jpg');fs.writeFileSync(source,jpeg('original'));
let transport=createTransport(require('../server').handle),cookie='';
async function req(method,url,b,expected=200,auth=true){
 const headers={cookie:auth?cookie:'','x-requested-with':'blueflame','content-type':Buffer.isBuffer(b)?'application/octet-stream':'application/json','x-filename':'original.jpg'};
 if(url.startsWith('/api/jobs/retention')&&auth)headers.authorization='Bearer '+process.env.RETENTION_JOB_SECRET;
 const r=await transport('http://test.invalid'+url,{method,headers,body:b===undefined?undefined:Buffer.isBuffer(b)?b:JSON.stringify(b)});
 assert.equal(r.status,expected,method+' '+url+' expected '+expected+' got '+r.status);return r;
}
const j=async(...args)=>(await req(...args)).json();
async function login(){const r=await req('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});cookie=r.headers.get('set-cookie').split(';')[0];}
(async()=>{
 assert.deepEqual(R.choices(0.25),[0.25]);assert.deepEqual(R.choices(0.75),[0.75]);assert.deepEqual(R.choices(1),[1]);
 const draft=R.create(30);R.start(draft,0.25,clock);assert.equal(draft.days,0.25);assert.equal(draft.expiresAt,clock+0.25*R.DAY);R.start(draft,1,clock+1000);assert.equal(draft.expiresAt,clock+0.25*R.DAY);
 await login();
 await j('GET','/api/jobs/retention/status',undefined,401,false);
 const initialJob=await j('GET','/api/jobs/retention/status');assert.equal(initialJob.hosted.state,'never-run');assert.equal(initialJob.notificationChannel,'in-app');
 await j('POST','/api/events',{name:'Invalid',retentionDays:0.75},403);
 await j('POST','/api/events',{name:'Invalid',retentionDays:1},403);
 await j('POST','/api/events',{name:'Invalid',retentionDays:8},400);
 const {event}=await j('POST','/api/events',{name:'Free wedding',retentionDays:0.25},201);
 assert.equal(event.retention.state,'pending');assert.equal(event.retention.expiresAt,null);
 const p='/api/events/'+event.id,guest='/api/e/'+event.token;
 await j('POST',p+'/photos',Buffer.from('bad'),415);
 assert.equal((await j('GET','/api/events')).events[0].retention.startedAt,null);
 clock+=R.DAY;await login();
 const {photo}=await j('POST',p+'/photos',jpeg('original'),201);
 const first=clock,deadline=first+0.25*R.DAY;
 await j('POST','/api/photos/'+photo.id+'/thumb',jpeg('thumb'));
 await j('POST','/api/photos/'+photo.id+'/web',jpeg('web'));
 const d=Array(128).fill(.1);await j('POST','/api/photos/'+photo.id+'/faces',{faces:[{d}]});
 await j('PATCH',p,{status:'Live'});
 const match=await j('POST',guest+'/match',{d});assert.equal(match.photos.length,1);
 await req('GET',match.photos[0].full);
 await j('PUT',p+'/retention',{days:0.75},403);
 clock=deadline-3*3600000;await login();
 await j('POST',p+'/photos',jpeg('second'),201);
 assert.equal((await j('GET','/api/events')).events[0].retention.expiresAt,deadline);
 await j('GET','/api/jobs/retention',undefined,401,false);
 // A logged-in photographer sees the reminder without the scheduled worker. No deletion takes place.
 const lazy=await j('GET','/api/notifications/retention');assert.equal(lazy.unread,1);assert.equal(lazy.channel,'in-app');assert.ok(fs.existsSync(path.join(folder,'photos',photo.id)));
 // Mock email delivery: no real provider or mail. First attempt fails, then succeeds once.
 const originalFetch=global.fetch;let calls=0;const keys=[];
 process.env.RETENTION_EMAIL_API_KEY='test-only';process.env.RETENTION_EMAIL_FROM='PicCatchy <test@example.test>';
 global.fetch=async (url,opts)=>{assert.equal(url,'https://api.resend.com/emails');assert.deepEqual(JSON.parse(opts.body).to,[process.env.ADMIN_EMAIL]);keys.push(opts.headers['Idempotency-Key']);return {ok:++calls>1};};
 // Even with credentials present, email is disabled unless explicitly enabled.
 delete process.env.RETENTION_EMAIL_ENABLED;await j('GET','/api/jobs/retention');assert.equal(calls,0);
 process.env.RETENTION_EMAIL_ENABLED='1';
 await j('GET','/api/jobs/retention');await j('GET','/api/jobs/retention');assert.equal(calls,1);
 clock+=5*60000;await j('GET','/api/jobs/retention');await j('GET','/api/jobs/retention');assert.equal(calls,2);assert.equal(keys[0],keys[1]);
 delete process.env.RETENTION_EMAIL_ENABLED;delete process.env.RETENTION_EMAIL_API_KEY;delete process.env.RETENTION_EMAIL_FROM;global.fetch=originalFetch;
 let n=await j('GET','/api/notifications/retention');assert.equal(n.unread,1);assert.equal(n.notifications[0].kind,'3h');
 // Other photographer cannot read or alter owner notifications or retention.
 const noticeId=n.notifications[0].id;await j('POST','/api/notifications/retention/dismiss',{id:noticeId},409);
 const ownerCookie=cookie;const signup=await req('POST','/api/auth/signup',{email:'other@test.io',name:'Other',password:'other-password-123'},201);
 cookie=signup.headers.get('set-cookie').split(';')[0];await j('POST','/api/notifications/retention/dismiss',{id:noticeId},404);
 assert.equal((await j('GET','/api/notifications/retention')).unread,0);
 await j('PUT',p+'/retention',{days:0.25},403);cookie=ownerCookie;
 await j('POST','/api/notifications/retention/read',{all:true});assert.equal((await j('GET','/api/notifications/retention')).unread,0);
 clock=deadline-3600000;await login();await j('GET','/api/jobs/retention');
 assert.deepEqual((await j('GET','/api/notifications/retention')).notifications.map(n=>n.kind),['1h','3h']);
 clock=deadline;await req('GET',guest,undefined,410);await req('GET',match.photos[0].full,undefined,410);
 await j('POST',guest+'/match',{d},410);await j('POST',guest+'/zip',{k:match.k,ids:[photo.id]},410);
 await j('GET','/api/proof/'+event.proofing.token,undefined,410);
 await j('POST',p+'/photos',jpeg('late'),410);await j('POST',p+'/go-live',{},410);
 // An actual unlink failure retains metadata and retries; other photos can purge.
 const unlink=fs.promises.unlink;let fail=true;fs.promises.unlink=async file=>{if(fail&&file===path.join(folder,'photos',photo.id))throw Object.assign(Error('test'),{code:'EACCES'});return unlink(file);};
 const result=await j('GET','/api/jobs/retention');assert.equal(result.failed,1);assert.equal(result.deleted,1);
 assert.equal((await j('GET','/api/jobs/retention/status')).hosted.state,'degraded');
 assert.equal((await j('GET','/api/events')).events[0].retention.state,'expired');
 assert.ok(fs.existsSync(path.join(folder,'photos',photo.id)));
 fail=false;clock+=5*60000;await j('GET','/api/jobs/retention');fs.promises.unlink=unlink;
 const done=(await j('GET','/api/events')).events[0];assert.equal(done.retention.state,'purged');assert.equal(done.retention.deleted,2);assert.equal(done.stats.searches,1);
 assert.equal(fs.existsSync(path.join(folder,'photos',photo.id)),false);assert.equal(fs.existsSync(source),true);
 assert.equal((await j('GET','/api/notifications/retention')).notifications.filter(n=>n.kind==='purged').length,1);
 await j('POST','/api/notifications/retention/read',{id:noticeId});await j('POST','/api/notifications/retention/dismiss',{id:noticeId});assert.equal((await j('POST','/api/notifications/retention/dismiss',{id:noticeId})).count,0);assert.ok(!(await j('GET','/api/notifications/retention')).notifications.some(n=>n.id===noticeId));await j('POST','/api/notifications/retention/read',{all:true});await j('POST','/api/notifications/retention/dismiss',{allRead:true});assert.equal((await j('GET','/api/notifications/retention')).notifications.length,0);
 await j('GET','/api/jobs/retention');
 // Reload from disk to verify durable expiry, notices, faces and history.
 await new Promise(resolve=>setTimeout(resolve,300)); // drain the previous server's deferred disk saves before simulating restart
 delete require.cache[require.resolve('../server')];transport=createTransport(require('../server').handle);
 assert.equal((await j('GET','/api/notifications/retention')).notifications.length,0,'dismissed notices stay dismissed after restart');assert.equal((await j('GET','/api/events')).events[0].retention.state,'purged');assert.equal((await j('GET','/api/stats')).faces,0);
 const status=await j('GET','/api/jobs/retention/status');assert.equal(status.hosted.state,'healthy');assert.equal(status.hosted.lastRun.ok,true);assert.equal(status.notificationChannel,'in-app');
 // Legacy photos are not deleted on installation; explicit enrollment starts a fresh window.
 const catalog=JSON.parse(fs.readFileSync(path.join(folder,'db.json'),'utf8'));const old=catalog.events.find(e=>e.id===event.id);
 old.id='e_0000000001';old.token='a'.repeat(24);old.status='Live';delete old.retention;
 const legacyPhoto={...photo,id:'p_0000000000000001',eid:old.id,storage:'local',created:clock-100*R.DAY};
 catalog.photos.push(legacyPhoto);fs.writeFileSync(path.join(folder,'photos',legacyPhoto.id),jpeg('legacy'));fs.writeFileSync(path.join(folder,'db.json'),JSON.stringify(catalog));
 await new Promise(resolve=>setTimeout(resolve,300)); // drain the previous server's deferred disk saves before simulating restart
 delete require.cache[require.resolve('../server')];transport=createTransport(require('../server').handle);
 await j('GET','/api/jobs/retention');assert.ok(fs.existsSync(path.join(folder,'photos',legacyPhoto.id)));
 const lp='/api/events/'+old.id;
 await j('POST',lp+'/photos',jpeg('new legacy'),409);await j('PUT',lp+'/retention',{days:0.25},409);
 const enrolled=(await j('PUT',lp+'/retention',{days:0.25,enrollLegacy:true})).event;assert.equal(enrolled.retention.expiresAt,clock+0.25*R.DAY);
 await j('POST',lp+'/photos',jpeg('new legacy'),201);
 console.log('PASS retention: strict free cap, first-upload clock, warnings, tenant isolation, expiry gates, durable retry/purge, original source safe, restart.');
 process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
