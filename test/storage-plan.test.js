'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {createTransport}=require('./offline-transport');
const data=fs.mkdtempSync(path.join(os.tmpdir(),'bf-plan-storage-'));
Object.assign(process.env,{DATA_DIR:data,ADMIN_EMAIL:'storage@test.io',ADMIN_PASSWORD:'storage-password-123',S3_BUCKET:'mock-bucket',S3_ACCESS_KEY:'mock-access',S3_SECRET_KEY:'mock-secret',S3_ENDPOINT:'https://storage.invalid',S3_REGION:'auto',RETENTION_JOB_SECRET:'r2-retention-test-secret'});
for(const k of ['DATABASE_URL','VERCEL','APP_MODE'])delete process.env[k];
Object.assign(process.env,{QUOTA_V3_ENABLED:'1',QUOTA_V3_START_AT:new Date(Date.now()-1000).toISOString()});
const objects=new Map();let tamperCopy=false, failDelete=false,batchFailedKey='',batchCalls=0;
global.fetch=createTransport(async(req,res)=>{
 const k=req.url.split('?')[0];const chunks=[];for await(const chunk of req)chunks.push(chunk);
 const etag=b=>'"'+crypto.createHash('md5').update(b).digest('hex')+'"';
 if(req.method==='PUT'&&req.headers['x-amz-copy-source']){const source=req.headers['x-amz-copy-source'];if(tamperCopy){objects.set(source,Buffer.from('tampered after verification'));tamperCopy=false;}const src=objects.get(source);if(!src||etag(src)!==req.headers['x-amz-copy-source-if-match']){res.writeHead(412);res.end()}else{objects.set(k,Buffer.from(src));res.writeHead(200);res.end('<CopyObjectResult/>')}}
 else if(req.method==='POST'&&req.url.includes('?delete=')){
  batchCalls++;const body=Buffer.concat(chunks);assert.equal(req.headers['content-md5'],crypto.createHash('md5').update(body).digest('base64'));
  const keys=[...body.toString().matchAll(/<Key>([^<]+)<\/Key>/g)].map(m=>m[1]);assert.ok(keys.length<=1000);
  const xml=keys.map(key=>{if(key===batchFailedKey)return '<Error><Key>'+key+'</Key><Code>AccessDenied</Code></Error>';objects.delete('/mock-bucket/'+key);return '<Deleted><Key>'+key+'</Key></Deleted>'}).join('');
  res.writeHead(200);res.end('<DeleteResult>'+xml+'</DeleteResult>');
 }
 else if(req.method==='PUT'){objects.set(k,Buffer.concat(chunks));res.writeHead(200);res.end()}
 else if(req.method==='GET'&&objects.has(k)){const b=objects.get(k);res.writeHead(200,{'Content-Length':b.length,ETag:etag(b)});res.end(b)}
 else if(req.method==='HEAD'&&objects.has(k)){res.writeHead(200,{'Content-Length':objects.get(k).length});res.end()}
 else if(req.method==='DELETE'){if(failDelete){res.writeHead(503);res.end()}else{objects.delete(k);res.writeHead(204);res.end()}}
 else{res.writeHead(404);res.end()}
});
const jpeg=i=>Buffer.concat([Buffer.from([255,216,255,224]),Buffer.from('TEST JPEG fixture #'+i+' xxxxxxxxxxxxxxxxx'),Buffer.from([255,217])]);
async function run(plan){
 const folder=path.join(data,plan);fs.mkdirSync(folder,{recursive:true});
 fs.writeFileSync(path.join(folder,'db.json'),JSON.stringify({billing:{plan,status:'active',cycle:'monthly',currentEnd:Date.now()+86400000}}));
 process.env.DATA_DIR=folder;delete require.cache[require.resolve('../server')];
 const f=createTransport(require('../server').handle);let cookie='';
 const req=async(method,url,b)=>f('http://app.test'+url,{method,headers:{cookie,'x-requested-with':'blueflame','content-type':Buffer.isBuffer(b)?'application/octet-stream':'application/json','x-filename':'test.jpg'},body:b===undefined?undefined:Buffer.isBuffer(b)?b:JSON.stringify(b)});
 const login=await req('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});assert.equal(login.status,200);cookie=login.headers.get('set-cookie').split(';')[0];
 const cap={free:1,pro:4,studio:15}[plan],duration={free:0.25,pro:0.75,studio:1}[plan];
 const ent=(await (await req('GET','/api/billing/status')).json()).features;
 assert.equal(ent.maxActiveEvents,cap);assert.equal(ent.maxPhotosPerEvent,{free:250,pro:2000,studio:10000}[plan]);assert.equal(ent.maxRetentionHours,duration*24);
 const ev=(await (await req('POST','/api/events',{name:'Storage '+plan,retentionDays:duration})).json()).event;
 assert.equal(ev.retention.days,duration);assert.equal(ev.retention.hours,duration*24);
 const extras=[];for(let i=1;i<cap;i++){const r=await req('POST','/api/events',{name:'Quota fixture '+i});assert.equal(r.status,201);extras.push((await r.json()).event.id);}
 assert.equal((await req('POST','/api/events',{name:'Above cap'})).status,403);
 for(const id of extras)assert.equal((await req('DELETE','/api/events/'+id)).status,200);
 if(plan==='pro')assert.equal((await req('POST','/api/events',{name:'Too long',retentionDays:1})).status,403);
 const route='/api/events/'+ev.id+'/photos';
 const content=jpeg(plan);
 const response=await req('POST',route,content);assert.equal(response.status,201);
 const {photo}=await response.json();
 assert.equal(photo.storage,plan==='free'?'local':'s3');
 assert.equal(objects.has('/mock-bucket/'+photo.id),plan!=='free');
 assert.equal(fs.existsSync(path.join(folder,'photos',photo.id)),plan==='free');
 const original=(await (await req('GET','/api/events')).json()).events.find(x=>x.id===ev.id).retention;
 assert.equal(original.expiresAt,original.startedAt+duration*86400000);
 if(plan==='pro'){assert.equal((await req('PUT','/api/events/'+ev.id+'/retention',{days:1})).status,403);assert.equal((await req('PUT','/api/events/'+ev.id+'/retention',{days:0.25})).status,400);}
 const bytes=jpeg(plan+'-direct'),hash=crypto.createHash('sha256').update(bytes).digest('hex');
 const pre=await (await req('POST',route+'/presign',{size:bytes.length,mime:'image/jpeg',hash})).json();
 if(plan==='free'){assert.equal(pre.direct,false);return}
 assert.equal(pre.direct,true);assert.ok(pre.uploadTicket);assert.equal(new URL(pre.uploadUrl).searchParams.get("X-Amz-SignedHeaders"),"content-length;host");
 const readQuota=async()=> (await (await req("GET","/api/billing/status")).json()).quota;assert.equal((await readQuota()).reserved.photos,1);assert.equal((await readQuota()).used.photos,1);
 const payload={photoId:pre.photoId,uploadTicket:pre.uploadTicket,size:bytes.length,mime:'image/jpeg',hash,name:'verified.jpg'};
 assert.equal((await req('POST',route+'/complete',{...payload,uploadTicket:'invalid'})).status,403);
 assert.equal((await req('POST',route+'/complete',payload)).status,503);
 await global.fetch(pre.uploadUrl,{method:'PUT',body:jpeg('bad')});
 assert.equal((await req('POST',route+'/complete',payload)).status,422);
 await global.fetch(pre.uploadUrl,{method:'PUT',body:bytes});
 tamperCopy=true;assert.equal((await req('POST',route+'/complete',payload)).status,503);assert.equal(objects.has('/mock-bucket/'+pre.photoId),false);
 await global.fetch(pre.uploadUrl,{method:'PUT',body:bytes});
 const comp=await req('POST',route+'/complete',payload);assert.equal(comp.status,201);assert.equal((await readQuota()).reserved.photos,0);assert.equal((await readQuota()).used.photos,2);
 // Reusing a still-valid upload URL cannot modify the finalized photo.
 await global.fetch(pre.uploadUrl,{method:'PUT',body:jpeg('replayed')});assert.equal((await req('POST',route+'/complete',payload)).status,409);
 const downloaded=await req('GET','/api/photos/'+pre.photoId+'/file');assert.equal(downloaded.status,200);
 assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),bytes);
 const abandoned=jpeg('abandon-'+plan),abMeta={size:abandoned.length,mime:'image/jpeg',hash:crypto.createHash('sha256').update(abandoned).digest('hex')};
 const ab=await (await req('POST',route+'/presign',abMeta)).json();await global.fetch(ab.uploadUrl,{method:'PUT',body:abandoned});
 const stageKey='/mock-bucket/upload_'+ab.photoId,replayKey='/mock-bucket/upload_'+pre.photoId,untracked='/mock-bucket/upload_p_0000000000000000';
 objects.set(untracked,jpeg('untracked'));const stageJob=()=>f('http://app.test/api/jobs/retention',{headers:{authorization:'Bearer '+process.env.RETENTION_JOB_SECRET}});
 assert.equal((await (await stageJob()).json()).stagingCleanup.deleted,0);assert.ok(objects.has(stageKey));
 const clock=Date.now;let stageNow=clock()+13*60000;Date.now=()=>stageNow;
 try{failDelete=true;let job=await (await stageJob()).json();assert.equal(job.stagingCleanup.failed,2);assert.ok(objects.has(stageKey));failDelete=false;stageNow+=3*60000;
 job=await (await stageJob()).json();assert.equal(job.stagingCleanup.deleted,2);assert.equal(objects.has(stageKey),false);assert.equal(objects.has(replayKey),false);assert.ok(objects.has(untracked));assert.ok(objects.has('/mock-bucket/'+pre.photoId));
 assert.equal((await req('POST',route+'/complete',{...abMeta,photoId:ab.photoId,uploadTicket:ab.uploadTicket})).status,403);
 }finally{Date.now=clock;failDelete=false;objects.delete(untracked);}
 console.log('PASS abandoned and replayed staging cleanup, expiry gate, retry, unrelated key and accepted original preserved.');

 const d=Array(128).fill(.1);for(const id of [photo.id,pre.photoId])assert.equal((await req('POST','/api/photos/'+id+'/faces',{faces:[{d}]})).status,200);
 assert.equal((await req('PATCH','/api/events/'+ev.id,{status:'Live'})).status,200);
 const match=await (await req('POST','/api/e/'+ev.token+'/match',{d})).json();assert.equal(match.photos.length,2);
 const zip=await req('POST','/api/e/'+ev.token+'/zip',{k:match.k,ids:[photo.id,pre.photoId]});assert.equal(zip.status,200);const archive=Buffer.from(await zip.arrayBuffer());assert.equal(archive.readUInt16LE(archive.length-12),2);assert.ok(archive.includes(bytes)&&archive.includes(content));
 const realNow=Date.now;const active=(await (await req('GET','/api/events')).json()).events.find(x=>x.id===ev.id);let t=active.retention.expiresAt;Date.now=()=>t;try{const job=()=>f('http://app.test/api/jobs/retention',{headers:{authorization:'Bearer '+process.env.RETENTION_JOB_SECRET}});failDelete=true;let j=await job();assert.equal(j.status,200);assert.equal((await j.json()).failed,2);assert.ok(objects.has('/mock-bucket/'+photo.id));failDelete=false;t+=5*60000;j=await job();assert.equal(j.status,200);assert.equal((await j.json()).deleted,2);assert.equal(objects.has('/mock-bucket/'+photo.id),false);assert.equal(objects.has('/mock-bucket/'+pre.photoId),false);}finally{Date.now=realNow;failDelete=false;}
 // Manual event deletion must remove the original and both managed variants,
 // while keeping unrelated objects untouched and retryable after a provider failure.
 const manualEvent=(await (await req('POST','/api/events',{name:'Manual cleanup '+plan})).json()).event;
 const manualPhoto=(await (await req('POST','/api/events/'+manualEvent.id+'/photos',jpeg('manual-'+plan))).json()).photo;
 for(const suffix of ['.t','.w']) objects.set('/mock-bucket/'+manualPhoto.id+suffix,jpeg('variant'+suffix));
 objects.set('/mock-bucket/upload_'+manualPhoto.id,jpeg('stale staging'));
 const unrelated='/mock-bucket/p_unrelated_'+plan;objects.set(unrelated,jpeg('other event'));
 failDelete=true;const failed=await req('DELETE','/api/events/'+manualEvent.id);assert.ok(failed.status>=500);failDelete=false;
 assert.ok((await (await req('GET','/api/events')).json()).events.some(v=>v.id===manualEvent.id),'failed deletion must remain retryable');
 assert.equal((await req('DELETE','/api/events/'+manualEvent.id)).status,200);
 for(const suffix of ['','.t','.w'])assert.equal(objects.has('/mock-bucket/'+manualPhoto.id+suffix),false);
 assert.equal(objects.has('/mock-bucket/upload_'+manualPhoto.id),false);
 assert.equal(objects.has(unrelated),true);objects.delete(unrelated);
 console.log('PASS '+plan+' manual event deletion cleans original and variants; failed cloud deletion remains retryable.');
 if(plan==='studio'){
  const big=(await (await req('POST','/api/events',{name:'Queued deletion'})).json()).event,ids=[];
  for(let i=0;i<205;i++){const result=await req('POST','/api/events/'+big.id+'/photos',jpeg('queued-'+i));assert.equal(result.status,201);ids.push((await result.json()).photo.id);}
  for(const id of ids){objects.set('/mock-bucket/'+id+'.t',jpeg('thumb'));objects.set('/mock-bucket/'+id+'.w',jpeg('web'));objects.set('/mock-bucket/upload_'+id, jpeg('stage'));}
  objects.set('/mock-bucket/p_unrelated_batch',jpeg('other event'));
  const queued=await req('DELETE','/api/events/'+big.id);assert.equal(queued.status,202);assert.equal((await queued.json()).cleanupPending,true);
  assert.equal((await req('POST','/api/events/'+big.id+'/photos',jpeg('late'))).status,410);
  const job=()=>f('http://app.test/api/jobs/retention',{headers:{authorization:'Bearer '+process.env.RETENTION_JOB_SECRET}});
  batchFailedKey=ids[0]+'.t';const before=batchCalls;
  const first=await job();assert.equal(first.status,200);const result=await first.json();assert.equal(result.deleted,199);assert.equal(result.failed,1);assert.equal(batchCalls,before+1);
  assert.ok(objects.has('/mock-bucket/'+batchFailedKey));assert.ok((await (await req('GET','/api/events')).json()).events.some(e=>e.id===big.id));
  const originalNow=Date.now;const later=originalNow()+300000;Date.now=()=>later;batchFailedKey='';try{assert.equal((await job()).status,200);}finally{Date.now=originalNow;}
  assert.ok(!(await (await req('GET','/api/events')).json()).events.some(e=>e.id===big.id));
  for(const id of ids)for(const key of [id,id+'.t',id+'.w','upload_'+id])assert.equal(objects.has('/mock-bucket/'+key),false);
  assert.ok(objects.has('/mock-bucket/p_unrelated_batch'));objects.delete('/mock-bucket/p_unrelated_batch');
  console.log('PASS large manual deletion: 800 exact cloud keys per batch, partial failure retained and retried, unrelated object safe, event removed.');
  const studioCookie=cookie,otherEvent=(await (await req('POST','/api/events',{name:'Staff direct upload'})).json()).event,upload='/api/events/'+otherEvent.id+'/photos';
  const member=await req('POST','/api/auth/signup',{email:'staff@test.invalid',password:'staff-password-123',name:'Staff'});assert.equal(member.status,201);const uid=(await member.json()).uid,memberCookie=member.headers.get('set-cookie').split(';')[0];
  const grant=async()=>{cookie=studioCookie;const r=await req('POST','/api/staff/invite',{eventId:otherEvent.id,memberId:uid,role:'uploader'});assert.equal(r.status,201);const g=(await r.json()).grant;cookie=memberCookie;assert.equal((await req('POST','/api/staff/'+g.id+'/accept',{})).status,200);return g;};
  let g=await grant(),data=jpeg('staff-direct'),meta={size:data.length,hash:crypto.createHash('sha256').update(data).digest('hex'),mime:'image/jpeg',name:'staff.jpg'};
  const presign=await req('POST',upload+'/presign',meta);assert.equal(presign.status,200);const pre=await presign.json();assert.equal(pre.direct,true);
  await global.fetch(pre.uploadUrl,{method:'PUT',body:data});
  const payload={...meta,photoId:pre.photoId,uploadTicket:pre.uploadTicket};
  cookie=studioCookie;assert.equal((await req('POST',upload+'/complete',payload)).status,403,'staff ticket bound to actor');
  assert.equal((await req('DELETE','/api/staff/'+g.id)).status,200);
  cookie=memberCookie;assert.equal((await req('POST',upload+'/complete',payload)).status,403,'revoked member cannot finalize');
  g=await grant();assert.equal((await req('POST',upload+'/complete',payload)).status,403,'old grant ticket cannot be reused after re-invite');const pre2=await (await req('POST',upload+'/presign',meta)).json();await global.fetch(pre2.uploadUrl,{method:'PUT',body:data});
  const final=await req('POST',upload+'/complete',{...meta,photoId:pre2.photoId,uploadTicket:pre2.uploadTicket});assert.equal(final.status,201);const uploaded=(await final.json()).photo;
  assert.equal((await req('GET','/api/photos/'+uploaded.id+'/file')).status,403);cookie=studioCookie;assert.deepEqual(Buffer.from(await (await req('GET','/api/photos/'+uploaded.id+'/file')).arrayBuffer()),data);
  console.log('PASS staff direct object upload, actor-bound ticket, revocation before completion and owner-only download.');
 }
}
(async()=>{await run('free');await run('pro');await run('studio');console.log('PASS free local-only storage; paid shared S3 storage; direct upload ticket, missing/corrupt object rejection, verified exact-byte retrieval.');process.exit(0)})().catch(e=>{console.error(e);process.exit(1)});
