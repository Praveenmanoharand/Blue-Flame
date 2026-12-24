'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createTransport}=require('./offline-transport');
const folder=fs.mkdtempSync(path.join(os.tmpdir(),'bf-pg-photos-'));
Object.assign(process.env,{DATA_DIR:folder,DATABASE_URL:'postgres://mock.invalid/test',PHOTO_STORAGE:'postgres',ADMIN_EMAIL:'pgphoto@test.io',ADMIN_PASSWORD:'photo-password-123',SESSION_SECRET:'test-session-secret-for-pg-photos',RETENTION_JOB_SECRET:'pg-retention-test-secret'});
for(const k of ['VERCEL','APP_MODE','S3_BUCKET'])delete process.env[k];
// Test real pgkv logic with an isolated fake SQL backend, no production database.
let warningBytes=null,rows=new Map(),ts=0,commits=0,presenceCalls=0,blobReads=0;const counts=new Map(),usage=new Map();
const authLimits=new Map();
class Pool {
 on(){} async end(){}
 async query(sql,args=[]){return this.execute(rows,sql,args)}
 async execute(target,sql,args){
  if(sql.startsWith('insert into vl_auth_limits')){const [k,at,win,max]=args,old=authLimits.get(k);const row=old&&old.expires>at?{hits:Math.min(old.hits+1,max+1),expires:old.expires}:{hits:1,expires:at+win};authLimits.set(k,row);return {rows:[row]};}
  if(sql.startsWith('delete from vl_auth_limits')){for(const [k,v] of authLimits)if(v.expires<=args[0])authLimits.delete(k);return {rows:[]};}
  if((sql.startsWith('create table')||sql.startsWith('create index')))return {rows:[]};
  if(sql.startsWith('insert into vl_guest_counts')){for(let i=0;i<args[0].length;i++){const [eid,searches,matches,single,zip]=args.map(a=>a[i]);const old=counts.get(eid)||{eid,searches:0,matches:0,single:0,zip:0};counts.set(eid,{eid,searches:old.searches+searches,matches:old.matches+matches,single:old.single+single,zip:old.zip+zip});}return {rows:[]};}
  if(sql.startsWith('select eid,'))return {rows:args[0].map(id=>counts.get(id)).filter(Boolean)};
  if(sql.startsWith('select k, octet_length'))return {rows:args[0].filter(k=>target.has('blob:'+k)).map(k=>({k,bytes:target.get('blob:'+k).v.length}))};
  if(sql.startsWith('insert into vl_uploader_usage')){usage.set(args[0],args[1]);return {rows:[]}};
  if(sql.startsWith('select tid,'))return {rows:args[0].filter(k=>usage.has(k)).map(tid=>({tid,used:usage.get(tid)}))};
  if(sql.startsWith('select k,'))return {rows:args[0].filter(k=>target.has(k)).map(k=>({k,ts:target.get(k).ts}))};
  if(sql.startsWith('select k from vl_blobs')){presenceCalls++;return {rows:args[0].filter(k=>target.has('blob:'+k)).map(k=>({k}))}};
  if(sql.startsWith('select v,'))return {rows:target.has(args[0])?[target.get(args[0])]:[]};
  if(sql.startsWith('select coalesce(sum'))return {rows:[{bytes:args[0]===''&&warningBytes!==null?warningBytes:[...target].filter(([k])=>k.startsWith('blob:')&&k!=='blob:'+args[0]).reduce((n,[,v])=>n+v.v.length,0)}]};
  if(sql.startsWith('select v from')){if(sql.includes('vl_blobs'))blobReads++;const k=(sql.includes('vl_blobs')?'blob:':'')+args[0];return {rows:target.has(k)?[target.get(k)]:[]}}
  if(sql.startsWith('insert into vl_kv')&&Array.isArray(args[0])){args[0].forEach((k,i)=>target.set(k,{v:Buffer.from(args[1][i]),ts:++ts}));return {rows:[]};}
  if(sql.startsWith('insert into')){const key=(sql.includes('vl_blobs')?'blob:':'')+args[0],row={v:Buffer.from(args[1]),ts:++ts};target.set(key,row);return {rows:[row]}}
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
 const match=await j('POST',`/api/e/${event.token}/match`,{d});assert.equal(match.photos.length,1);
 for(const [url,tag] of [[match.photos[0].thumb,'thumb'],[match.photos[0].view,'preview'],[match.photos[0].full,'original']]){
  const r=await req('GET',url);assert.equal(r.status,200);assert.deepEqual(Buffer.from(await r.arrayBuffer()),jpeg(tag));
 }
 const before=commits,start=performance.now(),beforePresence=presenceCalls;
 const burst=await Promise.all(Array.from({length:100},()=>j('POST',`/api/e/${event.token}/match`,{d})));
 assert.ok(burst.every(m=>m.photos.length===1));assert.equal(new Set(burst.map(m=>m.k)).size,100);assert.equal(commits,before,'guest matches must not lock/rewrite the catalog');assert.equal(presenceCalls-beforePresence,1,'overlapping existence checks must batch');
 const beforeReads=blobReads;const thumbs=await Promise.all(burst.map(m=>req('GET',m.photos[0].thumb)));assert.ok(thumbs.every(r=>r.status===200));assert.equal(blobReads-beforeReads,1,'concurrent identical thumbnail reads must coalesce');
 assert.equal((await shared.getGuestCounts([event.id])).get(event.id).searches,101);
 console.log('PASS 100 concurrent PostgreSQL-backed match requests on mock SQL in '+Math.round(performance.now()-start)+' ms, no catalog transactions.');
 const single=await req('GET',match.photos[0].full+'&dl=1');assert.equal(single.status,200);assert.equal((await shared.getGuestCounts([event.id])).get(event.id).single,1);
 const deny=await req('GET',`/api/e/${event.token}/p/${photo.id}?k=invalid&s=f`);assert.equal(deny.status,403);
 const zip=await req('POST',`/api/e/${event.token}/zip`,{k:match.k,ids:[photo.id]});assert.equal(zip.status,200);const archive=Buffer.from(await zip.arrayBuffer());assert.equal(archive.readUInt32LE(0),0x04034b50);assert.ok(archive.includes(jpeg('original')));assert.equal((await shared.getGuestCounts([event.id])).get(event.id).zip,1);
 await shared.withLock(async()=>{await shared.delBlob(photo.id+'.t');});
 const fallback=await req('GET',match.photos[0].thumb);assert.equal(fallback.status,200);assert.deepEqual(Buffer.from(await fallback.arrayBuffer()),jpeg('original'));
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
 // Expiry closes an already-issued ticket; cleanup deletes all DB variants and faces, not camera backups.
 await shared.withLock(async()=>{const d=JSON.parse((await shared.get('db')).toString());const e=d.events.find(e=>e.id===event.id);e.retention.expiresAt=Date.now()-1;await shared.set('db',Buffer.from(JSON.stringify(d)));await shared.putBlob(photo.id,jpeg('original'));await shared.putBlob(photo.id+'.t',jpeg('thumb'));});
 assert.equal((await req('GET',match.photos[0].full)).status,410);
 const job=await transport('http://test.invalid/api/jobs/retention',{headers:{authorization:'Bearer '+process.env.RETENTION_JOB_SECRET}});assert.equal(job.status,200);assert.equal((await job.json()).deleted,1);
 for(const suffix of ['', '.t','.w'])assert.equal(await shared.getBlob(photo.id+suffix),null);
 assert.equal((await j('GET','/api/events')).events[0].retention.state,'purged');
 assert.equal((await j('GET','/api/stats')).faces,0);assert.equal(fs.existsSync(path.join(folder,'photos',photo.id)),true);
 console.log('PASS PostgreSQL retention purge and preserved migrated backup.');
 console.log('PASS PostgreSQL original, thumbnail, web and ZIP from separate guest server; no local file dependency; ticket checks; storage limit.');process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
