'use strict';
// Isolated API stress benchmark: no real database, object store, user or deployment.
// Uses the production handler, pgkv, auth and matching code, with a bounded mock
// eight-client SQL pool, 3 ms per SQL operation, and simulated R2 object latency.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {performance}=require('node:perf_hooks');
const {createTransport}=require('./offline-transport');
const tempRoot=path.resolve(os.tmpdir()),dir=fs.mkdtempSync(path.join(tempRoot,'bf-scale-v2-'));
process.on('exit',()=>{if(path.dirname(path.resolve(dir))===tempRoot&&path.basename(dir).startsWith('bf-scale-v2-')){try{fs.rmSync(dir,{recursive:true,force:true});}catch{console.warn('Synthetic scale fixture cleanup could not complete');}}});
// Retain only OS essentials and benchmark controls; never inherit production keys.
for(const k of Object.keys(process.env))if(!/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME|APPDATA|LOCALAPPDATA|SCALE_STUDIOS|SCALE_PHOTOS|SCALE_GUESTS|SCALE_DISTRIBUTED)$/i.test(k))delete process.env[k];
const positive=(name,fallback,min,max)=>Math.max(min,Math.min(max,Math.floor(Number(process.env[name])||fallback)));
const SECRET='isolated-scale-test-secret',STUDIOS=positive('SCALE_STUDIOS',100,2,500),PHOTOS=positive('SCALE_PHOTOS',100,20,500),GUESTS=positive('SCALE_GUESTS',1000,2,3000);
Object.assign(process.env,{DATA_DIR:dir,DATABASE_URL:'postgres://mock.invalid/scale',PHOTO_STORAGE:'auto',VERCEL:'1',APP_MODE:'both',SESSION_SECRET:SECRET,ADMIN_EMAIL:'studio0@example.test',ADMIN_PASSWORD:'fixture-password-123',S3_BUCKET:'mock-scale',S3_ACCESS_KEY:'fixture',S3_SECRET_KEY:'fixture',S3_ENDPOINT:'https://scale.invalid',S3_REGION:'auto',PG_POOL_MAX:'8',R2_DIRECT_PREVIEWS:'0',GUEST_MATCH_IP_PER_MIN:String(Math.min(3000,Math.max(1500,GUESTS+100))),CATALOG_BATCH_SIZE:'32',CATALOG_BATCH_WRITES:'1',GUEST_DISTRIBUTED_LIMITS:process.env.SCALE_DISTRIBUTED==='1'?'1':'0'});
const hex=(n,len)=>n.toString(16).padStart(len,'0');
const desc=Array.from({length:128},(_,i)=>Math.sin(i*.7)*.15);
const catalog={secret:SECRET,users:[],events:[],photos:[],reports:[],tokens:[],connectSessions:{},settings:{},billingPerStudioV1:true};
const faces=Buffer.alloc(STUDIOS*PHOTOS*2*560);let offset=0;
for(let i=0;i<STUDIOS;i++){
  const uid='u_'+hex(i+1,12),eid='e_'+hex(i+1,10),token=hex(i+1,24),email=`studio${i}@example.test`;
  catalog.users.push({id:uid,email,sv:1,customPw:true,pw:'fixture',name:`Studio ${i}`,billing:{plan:'pro',status:'active',currentEnd:Date.now()+86400000}});
  catalog.events.push({id:eid,ownerId:uid,name:`Wedding ${i}`,status:'Live',token,rev:1,guest:{name:`Wedding ${i}`,strictness:'balanced',contact:{}},stats:{searches:0,matches:0,single:0,zip:0},proofing:{token:'proof_'+eid}});
  for(let j=0;j<PHOTOS;j++){
    const id='p_'+hex(i*PHOTOS+j+1,16);
    catalog.photos.push({id,eid,ownerId:uid,name:id+'.jpg',mime:'image/jpeg',size:2e6,storage:'s3',faces:2,t:j!==PHOTOS-1,w:j!==PHOTOS-1,priv:j===0,blocked:j===1,created:Date.now()});
    for(let n=0;n<2;n++){
      faces.write(id,offset,32);faces.write(eid,offset+32,16);
      for(let k=0;k<128;k++)faces.writeFloatLE(j<10&&n===0?desc[k]:.7+desc[k],offset+48+k*4);
      offset+=560;
    }
  }
}
catalog.admin={email:catalog.users[0].email,pw:'fixture',sv:1,customPw:true,envSig:crypto.createHash('sha256').update(process.env.ADMIN_EMAIL+'\0'+process.env.ADMIN_PASSWORD).digest('hex')};
// Seed auth and face metadata without creating 10,000 real objects or accounts.
fs.writeFileSync(path.join(dir,'db.json'),JSON.stringify(catalog));
let ts=2, queries=0, catalogReads=0, faceReads=0, commits=0, peakClients=0,ticketReads=0;
let blobSizeQueries=0;const blobSizes=new Map([['blob-a',32],['blob-b',64],['blob-empty',0]]);
const rows=new Map([['db',{v:Buffer.from(JSON.stringify(catalog)),ts:1}],['faces',{v:faces,ts:2}]]),counts=new Map();
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const authLimits=new Map();
class Pool{
  constructor(opts){this.max=opts.max;this.active=0;this.wait=[];}
  on(){} async end(){}
  async take(){if(this.active>=this.max)await new Promise(r=>this.wait.push(r));else{this.active++;peakClients=Math.max(peakClients,this.active);}}
  give(){const next=this.wait.shift();if(next)next();else this.active--;}
  async execute(sql,args=[],writes=null){
    queries++;await delay(3);
    const view=k=>writes?.get(k)||rows.get(k);
    if(sql.startsWith('insert into vl_auth_limits')&&Array.isArray(args[0])){const [keys,ns,ats,max,win]=args;return {rows:keys.map((k,i)=>{const prev=authLimits.get(k),n=ns[i],at=ats[i];const row=prev&&prev.expires>at?{hits:Math.min(prev.hits+n,max+n),expires:prev.expires}:{hits:n,expires:at+win};authLimits.set(k,row);return {k,hits:row.hits,expires:row.expires};})};}
    if(sql.startsWith('insert into vl_auth_limits')){const [k,at,win,max]=args,old=authLimits.get(k);const row=old&&old.expires>at?{hits:Math.min(old.hits+1,max+1),expires:old.expires}:{hits:1,expires:at+win};authLimits.set(k,row);return {rows:[row]};}
  if(sql.startsWith('delete from vl_auth_limits')){for(const [k,v] of authLimits)if(v.expires<=args[0])authLimits.delete(k);return {rows:[]};}
  if((sql.startsWith('create table')||sql.startsWith('create index')))return {rows:[]};
    if(sql.includes("case when $3::boolean")&&sql.includes("where k in ('db','faces')")){return {rows:['db','faces'].map((k,i)=>{const row=view(k);if(!row)return null;const changed=args[2]||row.ts>args[i];if(changed&&k==='db')catalogReads++;if(changed&&k==='faces')faceReads++;return {k,ts:row.ts,v:changed?row.v:null};}).filter(Boolean)};}
    if(sql.startsWith('select k, v from vl_kv')){ticketReads+=args[0].filter(k=>k.startsWith('tk_')).length;return {rows:args[0].map(k=>{const row=view(k);return row?{k,v:row.v}:null;}).filter(Boolean)};}
    if(sql.startsWith('select k, octet_length(v) as bytes from vl_blobs')){blobSizeQueries++;return {rows:args[0].filter(k=>blobSizes.has(k)).map(k=>({k,bytes:blobSizes.get(k)}))};}
    if(sql.startsWith('select k,'))return {rows:args[0].filter(k=>view(k)).map(k=>({k,ts:view(k).ts}))};
    if(sql.startsWith('select v,')){if(args[0]==='db')catalogReads++;if(args[0]==='faces')faceReads++;return {rows:view(args[0])?[view(args[0])]:[]};}
    if(sql.startsWith('select v from'))return {rows:view(args[0])?[view(args[0])]:[]};
    if(sql.startsWith('insert into vl_kv')&&Array.isArray(args[0])){args[0].forEach((k,i)=>(writes||rows).set(k,{v:Buffer.from(args[1][i]),ts:++ts}));return {rows:[]};}
    if(sql.startsWith('insert into vl_kv')){const row={v:Buffer.from(args[1]),ts:++ts};(writes||rows).set(args[0],row);return {rows:[row]};}
    if(sql.startsWith('insert into vl_guest_counts')){for(let i=0;i<args[0].length;i++){const [eid,searches,matches,single,zip]=args.map(a=>a[i]),old=counts.get(eid)||{eid,searches:0,matches:0,single:0,zip:0};counts.set(eid,{eid,searches:old.searches+searches,matches:old.matches+matches,single:old.single+single,zip:old.zip+zip});}return {rows:[]};}
    if(sql.startsWith('select eid,'))return {rows:args[0].map(k=>counts.get(k)).filter(Boolean)};
    if(sql==='begin'||sql.startsWith('set local')||sql.startsWith('select pg_advisory')||sql==='rollback')return {rows:[]};
    if(sql==='commit'){for(const [k,v] of writes)rows.set(k,v);commits++;return {rows:[]};}
    throw Error('Unexpected SQL '+sql);
  }
  async query(sql,args){await this.take();try{return await this.execute(sql,args)}finally{this.give();}}
  async connect(){await this.take();const writes=new Map();return {release:()=>this.give(),query:(sql,args)=>this.execute(sql,args,writes)};}
}
require('pg').Pool=Pool;
const thumb=Buffer.alloc(32*1024,41);thumb[0]=255;thumb[1]=216;thumb[thumb.length-2]=255;thumb[thumb.length-1]=217;
let objectReads=0,objectHeads=0,objectReadGate=null;
global.fetch=async (url,init)=>{assert.equal(new URL(url).origin,'https://scale.invalid');const head=init?.method==='HEAD';if(head)objectHeads++;else objectReads++;if(objectReadGate){const gate=objectReadGate;gate.started();await gate.wait;}await delay(head?20:5);return new Response(head?null:thumb,{headers:{'content-length':thumb.length,'content-type':'image/jpeg'}});};
const transport=createTransport(require('../server').handle);
const cookie=i=>{const u=catalog.users[i],p=Buffer.from(JSON.stringify({em:u.email,uid:u.id,sv:1,exp:Date.now()+3600000})).toString('base64url');return 'bf_sid='+p+'.'+crypto.createHmac('sha256',SECRET).update(p).digest('base64url');};
const request=(method,url,body,i=null)=>transport('https://app.invalid'+url,{method,headers:{'x-requested-with':'blueflame','content-type':'application/json','x-forwarded-for':'192.0.2.1',...(i===null?{}:{cookie:cookie(i)})},body:body===undefined?undefined:JSON.stringify(body)});
const json=async(...args)=>{const r=await request(...args);assert.equal(r.status,200,`${args[0]} ${args[1]}`);return r.json();};
function report(label,start,durations){durations.sort((a,b)=>a-b);const result={label,requests:durations.length,elapsedMs:Math.round(performance.now()-start),p95Ms:Math.round(durations[Math.ceil(durations.length*.95)-1]),maxMs:Math.round(durations.at(-1)),sqlQueries:queries,peakClients,rssMiB:Math.round(process.memoryUsage().rss/1048576)};console.log(JSON.stringify(result));return result;}
async function timed(f,durations){const t=performance.now(),out=await f();durations.push(performance.now()-t);return out;}
(async()=>{
  await json('GET','/api/health'); // warm initialization outside the measured burst
  const sizeStore=await require('../pgkv').open(process.env.DATABASE_URL);
  const sizeResults=await Promise.all([sizeStore.getBlobSizes(['blob-a','missing','blob-empty']),sizeStore.getBlobSizes(['blob-b','blob-a'])]);
  assert.deepEqual([...sizeResults[0]],[['blob-a',32],['blob-empty',0]]);assert.deepEqual([...sizeResults[1]],[['blob-b',64],['blob-a',32]]);assert.equal(blobSizeQueries,1);
  blobSizes.set('blob-a',48);assert.equal((await sizeStore.getBlobSizes(['blob-a'])).get('blob-a'),48);assert.equal(blobSizeQueries,2);
  await sizeStore.close();
  console.log('PASS overlapping PostgreSQL blob metadata requests: one query for two callers, exact scoped results, no stale cache.');
  let start=performance.now(),guestTimes=[],adminTimes=[];
  const [matches,admins]=await Promise.all([
    Promise.all(Array.from({length:GUESTS},(_,i)=>timed(()=>json('POST','/api/e/'+catalog.events[i%STUDIOS].token+'/match',{d:desc}),guestTimes))),
    Promise.all(Array.from({length:STUDIOS},(_,i)=>timed(()=>json('GET','/api/events',undefined,i),adminTimes)))
  ]);
  assert.ok(matches.every(m=>m.photos.length===8));assert.equal(new Set(matches.map(m=>m.k)).size,GUESTS);
  admins.forEach((a,i)=>assert.deepEqual(a.events.map(e=>e.id),[catalog.events[i].id]));
  const active=await json('GET','/api/events/active?studio='+catalog.users[0].id);assert.equal(active.events.length,1);assert.equal(active.events[0].photos,PHOTOS-2);
  const proofing=await json('GET','/api/events/'+catalog.events[0].id+'/proofing',undefined,0);assert.equal(proofing.totalPhotos,PHOTOS-1);
  assert.equal(commits,0,'read/guest work must not lock the catalog');
  report(GUESTS+' guest face searches, shared IP, mixed with '+STUDIOS+' authenticated studio reads',start,guestTimes);report(STUDIOS+' authenticated studio dashboard reads during guest burst',start,adminTimes);
  start=performance.now();let d=[];
  await Promise.all(matches.map(m=>timed(async()=>{const r=await request('GET',m.photos[0].thumb);assert.equal(r.status,200);assert.equal((await r.arrayBuffer()).byteLength,thumb.length);},d)));
  report(GUESTS+' authenticated-by-ticket thumbnail fetches (32 KiB each, mock R2)',start,d);assert.ok(objectReads<=GUESTS);console.log(JSON.stringify({thumbnailRequests:GUESTS,objectReads,avoidedDuplicateReads:GUESTS-objectReads}));
  const beforeShared=objectReads;
  await Promise.all(Array.from({length:8},async()=>{const r=await request('GET',matches[0].photos[0].thumb);assert.equal(r.status,200);assert.equal((await r.arrayBuffer()).byteLength,thumb.length);}));
  assert.equal(objectReads-beforeShared,1,'simultaneous requests for one thumbnail should share one object read');
  const beforeRetry=objectReads;assert.equal((await request('GET',matches[0].photos[0].thumb)).status,200);assert.equal(objectReads-beforeRetry,1,'no persistent photo cache');
  const pending=await json('GET','/api/ingest/pending',undefined,0);assert.deepEqual(pending.photos.map(p=>p.id),[catalog.photos[PHOTOS-1].id]);
  const cross=await request('GET','/api/events/'+catalog.events[1].id+'/photos',undefined,0);assert.equal(cross.status,403);
  const other=await request('GET',matches[1].photos[0].thumb.replace(/k=[a-f0-9]+/,'k='+matches[0].k));assert.equal(other.status,403);
  const event0='/api/e/'+catalog.events[0].token,coldKey='ab'.repeat(16),badKey='cd'.repeat(16),expiredKey='ef'.repeat(16),ordered=matches[0].photos.map(p=>p.id);
  rows.set('tk_'+coldKey,{v:Buffer.from(JSON.stringify({t:catalog.events[0].token,ids:ordered,exp:Date.now()+60000})),ts:++ts});
  rows.set('tk_'+badKey,{v:Buffer.from(JSON.stringify({t:catalog.events[0].token,ids:ordered})),ts:++ts});
  rows.set('tk_'+expiredKey,{v:Buffer.from(JSON.stringify({t:catalog.events[0].token,ids:ordered,exp:Date.now()-1})),ts:++ts});
  const beforeTickets=ticketReads, pages=await Promise.all(Array.from({length:20},(_,i)=>json('POST',event0+'/page',{k:coldKey,offset:i%3,pageSize:2})));
  assert.equal(ticketReads-beforeTickets,1,'overlapping cold ticket requests should read one record');
  pages.forEach((p,i)=>{assert.deepEqual(p.photos.map(x=>x.id),ordered.slice(i%3,i%3+2));assert.equal(p.matchedTotal,ordered.length);});
  assert.equal((await request('POST',event0+'/page',{k:badKey})).status,403);assert.equal((await request('POST',event0+'/page',{k:expiredKey})).status,403);
  assert.equal((await request('POST','/api/e/'+catalog.events[1].token+'/page',{k:coldKey})).status,403);
  assert.equal([...counts.values()].reduce((n,c)=>n+c.searches,0),GUESTS);
  const stats=await json('GET','/api/stats',undefined,0);assert.equal(stats.photos,PHOTOS);assert.deepEqual(stats.perEvent.map(e=>[e.id,e.photos]),[[catalog.events[0].id,PHOTOS]]);
  const zipIds=ordered.slice(0,3),beforeHeads=objectHeads,beforeGets=objectReads;
  const zipResponses=await Promise.all([matches[0].k,coldKey].map(k=>request('POST',event0+'/zip',{k,ids:zipIds})));
  for(const r of zipResponses){assert.equal(r.status,200);const bytes=Buffer.from(await r.arrayBuffer());assert.equal(bytes.readUInt32LE(bytes.length-22),0x06054b50);assert.equal(bytes.readUInt16LE(bytes.length-12),zipIds.length);assert.ok(bytes.includes(thumb));}
  assert.equal(objectHeads-beforeHeads,zipIds.length,'concurrent ZIPs should share HEAD metadata');assert.equal(objectReads-beforeGets,zipIds.length*2,'each ZIP streams its own originals');
  const headsAfter=objectHeads;assert.equal((await request('POST',event0+'/zip',{k:coldKey,ids:zipIds})).status,200);assert.equal(objectHeads-headsAfter,zipIds.length,'ZIP HEAD must not persist after request');
  console.log('PASS independent ZIPs: '+zipIds.length+' HEADs instead of '+zipIds.length*2+', individual GET streams, fresh metadata on retry.');
  start=performance.now();d=[];
  await Promise.all(Array.from({length:STUDIOS},(_,i)=>timed(()=>json('PATCH','/api/events/'+catalog.events[i].id,{name:'Updated '+i},i),d)));
  report(STUDIOS+' simultaneous photographer catalog writes (transaction batching)',start,d);
  assert.ok(commits<=Math.ceil(STUDIOS/32)+2,'catalog writes should use a bounded number of batched commits');console.log(JSON.stringify({catalogCommits:commits,studioWrites:STUDIOS}));assert.equal(faceReads,1,'unchanged face catalog should not reload during writes');
  const saved=JSON.parse(rows.get('db').v.toString());assert.ok(saved.events.every((e,i)=>e.name==='Updated '+i));
  // A policy change during ZIP preflight must still block delivery.
  let headStarted,releaseHead;const headReady=new Promise(r=>{headStarted=r;}),headWait=new Promise(r=>{releaseHead=r;});objectReadGate={started:headStarted,wait:headWait};
  const zipPrivate=ordered[3],beforePrivateGets=objectReads,privateZip=request('POST',event0+'/zip',{k:coldKey,ids:[zipPrivate]});
  await headReady;try{await json('PATCH','/api/photos/'+zipPrivate,{priv:true},0);}finally{objectReadGate=null;releaseHead();}
  assert.equal((await privateZip).status,409);assert.equal(objectReads,beforePrivateGets,'privacy changes during HEAD must prevent original delivery');
  // Access can change while a shared object read is in flight. Both guests
  // must be denied independently, even though the storage bytes were shared.
  let readStarted,releaseRead;const started=new Promise(r=>{readStarted=r;}),wait=new Promise(r=>{releaseRead=r;});objectReadGate={started:readStarted,wait};
  const pendingThumb=matches[0].photos[1],shared=[request('GET',pendingThumb.thumb),request('GET',pendingThumb.thumb)];
  await started;try{await json('PATCH','/api/photos/'+pendingThumb.id,{priv:true},0);}finally{objectReadGate=null;releaseRead();}
  for(const r of await Promise.all(shared))assert.equal(r.status,404,'shared bytes must not bypass updated privacy');
  process.env.R2_DIRECT_PREVIEWS='1';const direct=await request('GET',matches[0].photos[0].thumb);assert.equal(direct.status,302);const signed=new URL(direct.headers.get('location'));assert.equal(signed.origin,'https://scale.invalid');assert.equal(signed.searchParams.get('X-Amz-Expires'),'60');
  await json('PATCH','/api/photos/'+matches[0].photos[0].id,{priv:true},0);const hidden=await request('GET',matches[0].photos[0].thumb);assert.equal(hidden.status,404);
  console.log('PASS all '+STUDIOS+' studios and '+GUESTS+' guests; '+(STUDIOS*PHOTOS)+' photos / '+(STUDIOS*PHOTOS*2)+' synthetic descriptors; no cross-tenant or cross-ticket access; unchanged face catalog loaded once before writes; '+catalogReads+' catalog reads. Simulated dependencies, not hosted capacity.');
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
