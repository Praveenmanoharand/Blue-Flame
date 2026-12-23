'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict'),{performance}=require('node:perf_hooks');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'bf-audit-'));
process.env.ADMIN_EMAIL='audit@example.test';process.env.ADMIN_PASSWORD='audit-password-123';
for(const k of ['DATABASE_URL','S3_BUCKET','VERCEL','APP_MODE','TRUST_PROXY'])delete process.env[k];
const call=require('./offline-transport').createTransport(require('../server').handle);
let cookie='';
async function req(method,url,body,headers={}){
  const res=await call('http://audit.test'+url,{method,headers:{'x-requested-with':'blueflame',cookie,'content-type':Buffer.isBuffer(body)?'application/octet-stream':'application/json',...headers},body:body===undefined?undefined:Buffer.isBuffer(body)?body:JSON.stringify(body)});
  return {res,body:await res.json().catch(()=>null)};
}
const good=async(...args)=>{const x=await req(...args);assert.ok(x.res.ok,args[1]+' '+x.res.status+' '+JSON.stringify(x.body));return x.body};
const jpeg=i=>Buffer.concat([Buffer.from([255,216,255,224]),Buffer.from('JFIF software fixture '+i),Buffer.from([255,217])]);
const descriptor=Array.from({length:128},(_,i)=>Math.sin(i*1.7)*.5);
(async()=>{
  const html=fs.readFileSync(path.join(__dirname,'../public/blueflame-admin.html'),'utf8');
  const start=html.indexOf('brands:[',html.indexOf('const cameras='));
  const end=html.indexOf('methods:{',start);
  const brands=vm.runInNewContext('('+html.slice(start+7,end).trim().replace(/,$/,'')+')',{T:a=>a,G:'https://helpguide.sony.net/'});
  const l=await req('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});assert.equal(l.res.status,200);cookie=l.res.headers.get('set-cookie').split(';')[0];
  const {event:e}=await good('POST','/api/events',{name:'Audit camera matrix'});
  const {token}=await good('POST','/api/auth/tokens',{label:'Matrix test'});
  let sessions=0,models=0,sony=0,uploaded=0;
  for(const b of brands)for(const m of b.models){
    models++;if(b.id==='sony')sony++;
    let s;
    for(const method of m.methods){
      const session=await good('POST','/api/connect/sessions',{brand:b.id,model:m.id,method,eventId:e.id});
      assert.equal(session.model,m.id);assert.equal(session.method,method);
      assert.equal((await good('GET','/api/connect/sessions/'+session.id)).state,'waiting');sessions++;
      if(!s||method==='card')s=session;
    }
    const {photo}=await good('POST','/api/events/'+e.id+'/photos',jpeg(++uploaded),{cookie:'',authorization:'Bearer '+token,'x-connect-session':s.id,'x-source':b.name,'x-filename':m.id+'.jpg'});
    const status=await good('GET','/api/connect/sessions/'+s.id);
    assert.equal(status.state,'photo_received');assert.equal(status.photoUrl,'/api/photos/'+photo.id+'/file');
    const downloaded=await call('http://audit.test'+status.photoUrl,{headers:{cookie}});assert.equal(downloaded.status,200);assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),jpeg(uploaded));
    await good('POST','/api/photos/'+photo.id+'/faces',{faces:[{d:descriptor}]});
  }
  console.log('PASS camera catalog: '+models+' listed models ('+sony+' Sony), '+sessions+' configured method/session checks, '+uploaded+' synthetic JPEG upload and exact-byte retrieval checks.');
  await good('PATCH','/api/events/'+e.id,{status:'Live'});
  const guest='/api/e/'+e.token;
  // Frontend script parsing and local model assets.
  let scripts=0;
  for(const file of ['blueflame-admin.html','vowlens.html','proof.html']){
    const source=fs.readFileSync(path.join(__dirname,'../public',file),'utf8');
    for(const m of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)){
      if(/\bsrc\s*=|application\/ld\+json|application\/json/i.test(m[1]))continue;
      if(m[2].trim()){new vm.Script(m[2],{filename:file});scripts++;}
    }
  }
  console.log('PASS '+scripts+' inline application scripts parse.');
  for(const filename of ['tiny_face_detector','face_landmark_68','face_recognition']){
    const base=path.join(__dirname,'../public/models');
    const manifest=JSON.parse(fs.readFileSync(path.join(base,filename+'_model-weights_manifest.json')));
    for(const group of manifest)for(const p of group.paths)assert.ok(fs.statSync(path.join(base,p)).size>0);
  }
  console.log('PASS all three bundled face-model manifests reference present weights.');
  for(const n of [100,500,1000]){
    const start=performance.now();let durations=[];
    const responses=await Promise.all(Array.from({length:n},async()=>{const t=performance.now();const r=await req('GET',guest+'/rev',undefined,{cookie:''});durations.push(performance.now()-t);return r.res.status}));
    const ms=performance.now()-start;assert.ok(responses.every(x=>x===200));durations.sort((a,b)=>a-b);
    console.log(JSON.stringify({workload:'revision poll',concurrent:n,success:n,elapsedMs:Math.round(ms),requestsPerSec:Math.round(n*1000/ms),p95Ms:Math.round(durations[Math.ceil(n*.95)-1])}));
  }
  for(const n of [25,100,200]){
    const start=performance.now();let durations=[];
    const responses=await Promise.all(Array.from({length:n},async()=>{const t=performance.now();const r=await req('POST',guest+'/match',{d:descriptor},{cookie:''});durations.push(performance.now()-t);assert.equal(r.res.status,200);assert.equal(r.body.photos.length,models);return r.res.status}));
    const ms=performance.now()-start;durations.sort((a,b)=>a-b);
    console.log(JSON.stringify({workload:'face descriptor match',photos:models,concurrent:n,success:responses.length,elapsedMs:Math.round(ms),requestsPerSec:Math.round(n*1000/ms),p95Ms:Math.round(durations[Math.ceil(n*.95)-1])}));
  }
  // Regression: a large selection must not be silently truncated at 150.
  while(uploaded<151){
    const {photo}=await good('POST','/api/events/'+e.id+'/photos',jpeg(++uploaded),{cookie:'',authorization:'Bearer '+token,'x-filename':'extra-'+uploaded+'.jpg'});
    await good('POST','/api/photos/'+photo.id+'/faces',{faces:[{d:descriptor}]});
  }
  const match=await good('POST',guest+'/match',{d:descriptor},{cookie:''});
  assert.equal(match.photos.length,151);
  const ids=match.photos.map(p=>p.id);
  const z=await call('http://audit.test'+guest+'/zip',{method:'POST',headers:{'x-requested-with':'blueflame','content-type':'application/json'},body:JSON.stringify({k:match.k,ids})});
  assert.equal(z.status,200);const zip=Buffer.from(await z.arrayBuffer());
  assert.equal(zip.readUInt32LE(zip.length-22),0x06054b50);assert.equal(zip.readUInt16LE(zip.length-12),151);
  const proof='/api/proof/'+e.proofing.token;
  await good('PUT','/api/events/'+e.id+'/proofing',{targetCount:1,allowExtras:false});
  assert.equal((await req('POST',proof+'/select',{selectedIds:ids.slice(0,2)},{cookie:''})).res.status,400);
  assert.equal((await req('POST',proof+'/select',{selectedIds:['not-a-photo']},{cookie:''})).res.status,409);
  const selection=await good('POST',proof+'/select',{selectedIds:[ids[0],ids[0]]},{cookie:''});assert.equal(selection.count,1);
  await good('POST',proof+'/submit',{selectedIds:[ids[0]]},{cookie:''});
  assert.equal((await req('POST',proof+'/submit',{selectedIds:[ids[0]]},{cookie:''})).res.status,409);
  console.log('PASS complete 151-entry ZIP; proof selection cap, unknown ID, deduplication, and repeated submission checks.');
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
