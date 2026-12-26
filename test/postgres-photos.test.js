'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createTransport}=require('./offline-transport');
const folder=fs.mkdtempSync(path.join(os.tmpdir(),'bf-pg-photos-'));
Object.assign(process.env,{DATA_DIR:folder,DATABASE_URL:'postgres://mock.invalid/test',PHOTO_STORAGE:'postgres',ADMIN_EMAIL:'pgphoto@test.io',ADMIN_PASSWORD:'photo-password-123',SESSION_SECRET:'test-session-secret-for-pg-photos',RETENTION_JOB_SECRET:'pg-retention-test-secret'});
for(const k of ['VERCEL','APP_MODE','S3_BUCKET'])delete process.env[k];
// Test real pgkv logic with an isolated fake SQL backend, no production database.
let failBlobKey=null,blockDuringRead=null,warningBytes=null,rows=new Map(),ts=0,commits=0,presenceCalls=0,blobReads=0,ticketReadCalls=0;const counts=new Map(),usage=new Map();
const authLimits=new Map();
class Pool {
 on(){} async end(){}
 async query(sql,args=[]){return this.execute(rows,sql,args)}
 async execute(target,sql,args){
  if(sql.startsWith('insert into vl_auth_limits')&&Array.isArray(args[0])){const [keys,ns,ats,max,win]=args;return {rows:keys.map((k,i)=>{const prev=authLimits.get(k),n=ns[i],at=ats[i];const row=prev&&prev.expires>at?{hits:Math.min(prev.hits+n,max+n),expires:prev.expires}:{hits:n,expires:at+win};authLimits.set(k,row);return {k,hits:row.hits,expires:row.expires};})};}
    if(sql.startsWith('insert into vl_auth_limits')){const [k,at,win,max]=args,old=authLimits.get(k);const row=old&&old.expires>at?{hits:Math.min(old.hits+1,max+1),expires:old.expires}:{hits:1,expires:at+win};authLimits.set(k,row);return {rows:[row]};}
  if(sql.startsWith('delete from vl_auth_limits')){for(const [k,v] of authLimits)if(v.expires<=args[0])authLimits.delete(k);return {rows:[]};}
  if((sql.startsWith('create table')||sql.startsWith('create index')))return {rows:[]};
  if(sql.startsWith('insert into vl_guest_counts')){for(let i=0;i<args[0].length;i++){const [eid,searches,matches,single,zip]=args.map(a=>a[i]);const old=counts.get(eid)||{eid,searches:0,matches:0,single:0,zip:0};counts.set(eid,{eid,searches:old.searches+searches,matches:old.matches+matches,single:old.single+single,zip:old.zip+zip});}return {rows:[]};}
  if(sql.startsWith('select eid,'))return {rows:args[0].map(id=>counts.get(id)).filter(Boolean)};
  if(sql.startsWith('select k, octet_length'))return {rows:args[0].filter(k=>target.has('blob:'+k)).map(k=>({k,bytes:target.get('blob:'+k).v.length}))};
  if(sql.startsWith('insert into vl_uploader_usage')){usage.set(args[0],args[1]);return {rows:[]}};
  if(sql.startsWith('select tid,'))return {rows:args[0].filter(k=>usage.has(k)).map(tid=>({tid,used:usage.get(tid)}))};
  if(sql.includes("case when $3::boolean")&&sql.includes("where k in ('db','faces')")){return {rows:['db','faces'].map((k,i)=>{const row=target.get(k);if(!row)return null;const changed=args[2]||row.ts>args[i];return {k,ts:row.ts,v:changed?row.v:null};}).filter(Boolean)};}
    if(sql.startsWith('select k, v from vl_kv')){ticketReadCalls++;return {rows:args[0].map(k=>{const row=target.get(k);return row?{k,v:row.v}:null;}).filter(Boolean)};}
    if(sql.startsWith('select k,'))return {rows:args[0].filter(k=>target.has(k)).map(k=>({k,ts:target.get(k).ts}))};
  if(sql.startsWith('select k from vl_blobs')){presenceCalls++;return {rows:args[0].filter(k=>target.has('blob:'+k)).map(k=>({k}))}};
  if(sql.startsWith('select v,'))return {rows:target.has(args[0])?[target.get(args[0])]:[]};
  if(sql.startsWith('select coalesce(sum'))return {rows:[{bytes:args[0]===''&&warningBytes!==null?warningBytes:[...target].filter(([k])=>k.startsWith('blob:')&&k!=='blob:'+args[0]).reduce((n,[,v])=>n+v.v.length,0)}]};
  if(sql.startsWith('select v from')){if(sql.includes('vl_blobs')){blobReads++;if(blockDuringRead===args[0]){blockDuringRead=null;const d=JSON.parse(target.get('db').v.toString());d.photos.find(p=>p.id===args[0]).priv=true;target.set('db',{v:Buffer.from(JSON.stringify(d)),ts:++ts});}}const k=(sql.includes('vl_blobs')?'blob:':'')+args[0];return {rows:target.has(k)?[target.get(k)]:[]}}
  if(sql.startsWith('insert into vl_kv')&&Array.isArray(args[0])){args[0].forEach((k,i)=>target.set(k,{v:Buffer.from(args[1][i]),ts:++ts}));return {rows:[]};}
  if(sql.startsWith('insert into')){if(failBlobKey&&sql.includes('vl_blobs')){failBlobKey=null;throw Error('Injected blob write error');}const key=(sql.includes('vl_blobs')?'blob:':'')+args[0],row={v:Buffer.from(args[1]),ts:++ts};target.set(key,row);return {rows:[row]}}
  if(sql.startsWith('delete from')){target.delete((sql.includes('vl_blobs')?'blob:':'')+args[0]);return {rows:[]}}
  throw Error('Unexpected SQL: '+sql);
 }
 async connect(){let snapshot;return {release(){},query:async(sql,args=[])=>{if(sql==='begin'){snapshot=new Map(rows);return{rows:[]}}if(sql==='commit'){commits++;rows=snapshot;return{rows:[]}}if(sql==='rollback'||sql.startsWith('set local')||sql.startsWith('select pg_advisory'))return{rows:[]};return this.execute(snapshot,sql,args)}}}
}
require('pg').Pool=Pool;
const jpeg=tag=>Buffer.concat([Buffer.from([255,216,255,224]),Buffer.from('fake JPEG data '+tag),Buffer.from([255,217])]);
let transport=createTransport(require('../server').handle),cookie='';
const req=(method,url,b)=>transport('http://test.invalid'+url,{method,headers:{cookie,'x-requested-with':'blueflame','content-type':Buffer.isBuffer(b)?'application/octet-stream':'application/json','x-filename':'test.jpg'},body:b===undefined?undefined:Buffer.isBuffer(b)?b:JSON.stringify(b)});
const j=async(method,url,b,status=200)=>{const r=await req(method,url,b);assert.equal(r.status,status);return r.json()};
(async()=>{
 const login=await req('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});assert.equal(login.status,200);cookie=login.headers.get('set-cookie').split(';')[0];
 const {event}=await j('POST','/api/events',{name:'Temporary PG'},201);
 const {photo}=await j('POST',`/api/events/${event.id}/photos`,jpeg('original'),201);assert.equal(photo.storage,'postgres');
 assert.equal(fs.existsSync(path.join(folder,'photos',photo.id)),false);
 await j('POST',`/api/photos/${photo.id}/thumb`,jpeg('thumb'));
 await j('POST',`/api/photos/${photo.id}/web`,jpeg('preview'));
 const d=Array(128).fill(0.1);
 await j('POST',`/api/photos/${photo.id}/faces`,{faces:[{d}]});
 await j('PATCH',`/api/events/${event.id}`,{status:'Live'});
 // Simulate old metadata with actual laptop-only photographs and a missing DB
 // original. Recovery must preserve the existing ID, owner and face index.
 const shared=await require('../pgkv').open(process.env.DATABASE_URL);
 await shared.withLock(async()=>{const db=JSON.parse((await shared.get('db')).toString());db.photos.find(p=>p.id===photo.id).storage='local';db.events.find(e=>e.id===event.id).stats={searches:7,matches:5,single:3,zip:2};await shared.set('db',Buffer.from(JSON.stringify(db)));for(const s of ['', '.t','.w'])await shared.delBlob(photo.id+s);});
 fs.writeFileSync(path.join(folder,'photos',photo.id),jpeg('original'));fs.writeFileSync(path.join(folder,'photos',photo.id+'.t'),jpeg('thumb'));fs.writeFileSync(path.join(folder,'photos',photo.id+'.w'),jpeg('preview'));
 const hash=require('crypto').createHash('sha256').update(jpeg('original')).digest('hex');
 assert.deepEqual((await j('POST',`/api/events/${event.id}/has`,{hashes:[hash]})).have,[]);
 await require('../server').recoverLiveLaptopPhotos();assert.deepEqual(await shared.getBlob(photo.id),jpeg('original'));
 assert.deepEqual((await j('POST',`/api/events/${event.id}/has`,{hashes:[hash]})).have,[hash]);
 await shared.withLock(async()=>{await shared.delBlob(photo.id);});
 assert.deepEqual((await j('POST',`/api/events/${event.id}/has`,{hashes:[hash]})).have,[]);
 const recovered=await j('POST',`/api/events/${event.id}/photos`,jpeg('original'),201);assert.equal(recovered.photo.id,photo.id);assert.equal(recovered.recovered,true);
 // New hosted guest instance cannot see any laptop directory or in-memory state.
 process.env.VERCEL='1';process.env.APP_MODE='guest';process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'bf-pg-guest-'));
 delete require.cache[require.resolve('../server')];transport=createTransport(require('../server').handle);cookie='';
 assert.equal((await j('GET','/api/e/'+event.token)).downloadQuality,'original');
 const match=await j('POST',`/api/e/${event.token}/match`,{d});assert.equal(match.photos.length,1);
 for(const [url,tag] of [[match.photos[0].thumb,'thumb'],[match.photos[0].view,'preview'],[match.photos[0].full,'original']]){
  const r=await req('GET',url);assert.equal(r.status,200);assert.deepEqual(Buffer.from(await r.arrayBuffer()),jpeg(tag));
 }
 const before=commits,start=performance.now(),beforePresence=presenceCalls;
 const burst=await Promise.all(Array.from({length:100},()=>j('POST',`/api/e/${event.token}/match`,{d})));
 assert.ok(burst.every(m=>m.photos.length===1));assert.equal(new Set(burst.map(m=>m.k)).size,100);assert.equal(commits,before,'guest matches must not lock/rewrite the catalog');assert.equal(presenceCalls-beforePresence,1,'overlapping existence checks must batch');
 delete require.cache[require.resolve('../server')];transport=createTransport(require('../server').handle);const coldTickets=ticketReadCalls;
 const beforeReads=blobReads;const thumbs=await Promise.all(burst.map(m=>req('GET',m.photos[0].thumb)));assert.ok(thumbs.every(r=>r.status===200));assert.equal(blobReads-beforeReads,1,'concurrent identical thumbnail reads must coalesce');assert.equal(ticketReadCalls-coldTickets,1,'cold instance must load distinct guest tickets in one batch');
 assert.equal((await shared.getGuestCounts([event.id])).get(event.id).searches,101);
 console.log('PASS 100 concurrent PostgreSQL-backed match requests on mock SQL in '+Math.round(performance.now()-start)+' ms, no catalog transactions.');
 const single=await req('GET',match.photos[0].full+'&dl=1');assert.equal(single.status,200);assert.equal((await shared.getGuestCounts([event.id])).get(event.id).single,1);
 const deny=await req('GET',`/api/e/${event.token}/p/${photo.id}?k=invalid&s=f`);assert.equal(deny.status,403);
 const zip=await req('POST',`/api/e/${event.token}/zip`,{k:match.k,ids:[photo.id]});assert.equal(zip.status,200);const archive=Buffer.from(await zip.arrayBuffer());assert.equal(archive.readUInt32LE(0),0x04034b50);assert.ok(archive.includes(jpeg('original')));assert.equal((await shared.getGuestCounts([event.id])).get(event.id).zip,1);
 blockDuringRead=photo.id;const racing=await req('GET',match.photos[0].full);assert.equal(racing.status,404,'private change during storage read must block delivery');
 await shared.withLock(async()=>{const d=JSON.parse((await shared.get('db')).toString());d.photos.find(p=>p.id===photo.id).priv=false;await shared.set('db',Buffer.from(JSON.stringify(d)));});
 // Simulate the missing-variant production case with a real synthetic large JPEG.
 const sharp=require('sharp'),raw=require('crypto').randomBytes(1800*1200*3);
 const original=await sharp(raw,{raw:{width:1800,height:1200,channels:3}}).jpeg({quality:90}).toBuffer();
 await shared.withLock(async()=>{await shared.delBlob(photo.id+'.t');await shared.delBlob(photo.id+'.w');await shared.putBlob(photo.id,original);});
 const coldPreviewStart=performance.now();const fallback=await req('GET',match.photos[0].thumb);assert.equal(fallback.status,200);const coldPreviewMs=performance.now()-coldPreviewStart;
 const resized=Buffer.from(await fallback.arrayBuffer()),dims=await sharp(resized).metadata();
 assert.ok(Math.max(dims.width,dims.height)<=480);assert.ok(resized.length<original.length/5);assert.equal(fallback.headers.get('content-type'),'image/jpeg');
 const cachedReads=blobReads,warmPreviewStart=performance.now();const compressedPreview=await req('GET',match.photos[0].thumb+'&quality=compressed');assert.equal(compressedPreview.status,200);const warmPreviewMs=performance.now()-warmPreviewStart;console.log('Generated preview local timings (mock SQL): cold '+coldPreviewMs.toFixed(1)+' ms, warm '+warmPreviewMs.toFixed(1)+' ms');assert.equal(blobReads,cachedReads,'warm generated preview does not reread original bytes');assert.deepEqual(Buffer.from(await compressedPreview.arrayBuffer()),resized);assert.ok(match.previewExpiresAt>Date.now());
 const originalResponse=await req('GET',match.photos[0].full);assert.equal(originalResponse.status,200);assert.deepEqual(Buffer.from(await originalResponse.arrayBuffer()),original);
 blockDuringRead=photo.id;assert.equal((await req('GET',match.photos[0].view)).status,404,'policy recheck also applies to generated web previews');assert.equal((await req('GET',match.photos[0].thumb)).status,404,'cached thumbnails must still fail authorization after photo becomes private');
 await shared.withLock(async()=>{const data=JSON.parse((await shared.get('db')).toString());data.photos.find(p=>p.id===photo.id).priv=false;await shared.set('db',Buffer.from(JSON.stringify(data)));});
 console.log('PASS generated thumbnail fallback: '+original.length+' original bytes -> '+resized.length+' preview bytes; full resolution and privacy preserved.');

 await shared.withLock(async()=>{await shared.delBlob(photo.id);});
 const missing=await req('POST',`/api/e/${event.token}/match`,{d});assert.equal(missing.status,503);assert.match((await missing.json()).error,/sync the files/);
 const kv=await require('../pgkv').open(process.env.DATABASE_URL);await assert.rejects(kv.withLock(()=>kv.putBlobLimited('too-big',Buffer.alloc(100),10)),e=>e.code==='PHOTO_STORAGE_LIMIT');assert.equal(await kv.getBlob('too-big'),null);
 // Admin sees legacy plus independent counters from the hosted guest server.
 delete process.env.VERCEL;delete process.env.APP_MODE;process.env.DATA_DIR=folder;delete require.cache[require.resolve('../server')];transport=createTransport(require('../server').handle);
 const relogin=await req('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});assert.equal(relogin.status,200);cookie=relogin.headers.get('set-cookie').split(';')[0];
 const stats=await j('GET','/api/stats');assert.equal(stats.searches,108);assert.equal(stats.matches,106);assert.deepEqual(stats.dl,{single:4,zip:3});
 assert.equal(stats.storageWarning,false);
 const realNow=Date.now;let fakeNow=realNow()+31000;Date.now=()=>fakeNow;
 warningBytes=80*1024*1024-1;assert.equal((await j('GET','/api/stats')).storageWarning,false);
 fakeNow+=31000;warningBytes=80*1024*1024;assert.equal((await j('GET','/api/stats')).storageWarning,true);
 await j('PUT','/api/settings',{warn:false});assert.equal((await j('GET','/api/stats')).storageWarning,null);
 await j('PUT','/api/settings',{warn:true});assert.equal((await j('GET','/api/stats')).storageWarning,true);
 fakeNow+=31000;warningBytes=0;assert.equal((await j('GET','/api/stats')).storageWarning,false);
 Date.now=realNow;warningBytes=null;console.log('PASS Shared PostgreSQL photo storage warning: 80% threshold, toggle and recovery.');
 const tok=await j('POST','/api/auth/tokens',{label:'Camera'},201);const usedBefore=commits;
 const camera=await transport('http://test.invalid/api/events',{headers:{authorization:'Bearer '+tok.token}});assert.equal(camera.status,200);assert.equal(commits,usedBefore);assert.ok((await j('GET','/api/auth/tokens')).tokens[0].used>0);
 const list=await j('GET','/api/events');assert.deepEqual(list.events[0].stats,{searches:108,matches:106,single:4,zip:3});
 // Compression policy must not silently return originals if a preview blob goes missing.
 await shared.withLock(async()=>{await shared.putBlob(photo.id,jpeg('original'));await shared.delBlob(photo.id+'.w');});
 assert.equal((await req('GET',match.photos[0].full+'&quality=compressed')).status,503);
 assert.equal((await req('POST','/api/e/'+event.token+'/zip',{k:match.k,ids:[photo.id],quality:'compressed'})).status,503);
 console.log('PASS compressed guest requests never fall back to original bytes on missing PostgreSQL variants.');
 await shared.withLock(async()=>{const d=JSON.parse((await shared.get('db')).toString());d.events.find(e=>e.id===event.id).guest.downloadQuality='compressed';await shared.set('db',Buffer.from(JSON.stringify(d)));});
 assert.equal((await j('GET','/api/e/'+event.token)).downloadQuality,'compressed');assert.equal((await req('GET',match.photos[0].full)).status,503);
 // Expiry closes an already-issued ticket; cleanup deletes all DB variants and faces, not camera backups.
 await shared.withLock(async()=>{const d=JSON.parse((await shared.get('db')).toString());const e=d.events.find(e=>e.id===event.id);e.retention.expiresAt=Date.now()-1;await shared.set('db',Buffer.from(JSON.stringify(d)));await shared.putBlob(photo.id,jpeg('original'));await shared.putBlob(photo.id+'.t',jpeg('thumb'));});
 assert.equal((await req('GET',match.photos[0].full)).status,410);
 const job=await transport('http://test.invalid/api/jobs/retention',{headers:{authorization:'Bearer '+process.env.RETENTION_JOB_SECRET}});assert.equal(job.status,200);assert.equal((await job.json()).deleted,1);
 for(const suffix of ['', '.t','.w'])assert.equal(await shared.getBlob(photo.id+suffix),null);
 assert.equal((await j('GET','/api/events')).events[0].retention.state,'purged');
 assert.equal((await j('GET','/api/stats')).faces,0);assert.equal(fs.existsSync(path.join(folder,'photos',photo.id)),true);
 console.log('PASS PostgreSQL retention purge and preserved migrated backup.');
 console.log('PASS PostgreSQL original, thumbnail, web and ZIP from separate guest server; no local file dependency; ticket checks; storage limit.');
 // Batch camera bytes, admission backpressure, atomic quota and face writes.
 const {event:nextEvent}=await j('POST','/api/events',{name:'Upload load fixture'},201),uploadPath='/api/events/'+nextEvent.id+'/photos';
 const begin=performance.now(),commitBefore=commits;let todo=Array.from({length:100},(_,i)=>i),accepted=[],retries=0;
 while(todo.length){const results=await Promise.all(todo.map(async i=>({i,response:await req('POST',uploadPath,jpeg('batch-'+i))})));todo=[];for(const {i,response} of results){if(response.status===503){todo.push(i);retries++;}else{assert.equal(response.status,201);accepted.push((await response.json()).photo);}}assert.ok(retries<1000,'bounded retry count');}
 assert.equal(accepted.length,100);assert.equal(new Set(accepted.map(p=>p.id)).size,100);assert.ok(commits-commitBefore<30,'upload batches reduce catalog commits');console.log(JSON.stringify({verifiedUploads:accepted.length,retryResponses:retries,commits:commits-commitBefore,elapsedMs:Math.round(performance.now()-begin),fixtureBytes:'synthetic small JPEGs'}));
 const faceBefore=commits;const faceResults=await Promise.all(accepted.map(p=>req('POST','/api/photos/'+p.id+'/faces',{faces:[{d}]})));assert.ok(faceResults.every(r=>r.status===200));assert.ok(commits-faceBefore<=5);assert.equal((await j('GET','/api/stats')).faces,100);
 const beforeFault=commits;failBlobKey=true;const fault=await Promise.all([req('POST',uploadPath,jpeg('fault-a')),req('POST',uploadPath,jpeg('fault-b'))]);assert.ok(fault.every(r=>r.status===503));assert.equal(commits,beforeFault);assert.equal((await j('GET',uploadPath)).photos.length,100);
 // Cache the quota total only inside a locked transaction; replacements and
 // deletions must not overcount or bypass the cap.
 const quotaBase=await shared.getBlobTotalBytes();await shared.withLock(async()=>{await shared.putBlobLimited('quota-a',Buffer.alloc(10),quotaBase+20);await shared.putBlobLimited('quota-b',Buffer.alloc(10),quotaBase+20);await assert.rejects(shared.putBlobLimited('quota-c',Buffer.alloc(1),quotaBase+20));await shared.putBlobLimited('quota-a',Buffer.alloc(5),quotaBase+20);await shared.putBlobLimited('quota-c',Buffer.alloc(5),quotaBase+20);await shared.delBlob('quota-b');await shared.putBlobLimited('quota-d',Buffer.alloc(10),quotaBase+20);});assert.equal(await shared.getBlobTotalBytes(),quotaBase+20);
 console.log('PASS batched uploads, face writes, atomic rollback, quota replacements and retries.');process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
