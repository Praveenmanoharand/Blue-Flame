'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {createTransport}=require('./offline-transport');
const data=fs.mkdtempSync(path.join(os.tmpdir(),'bf-plan-storage-'));
Object.assign(process.env,{DATA_DIR:data,ADMIN_EMAIL:'storage@test.io',ADMIN_PASSWORD:'storage-password-123',S3_BUCKET:'mock-bucket',S3_ACCESS_KEY:'mock-access',S3_SECRET_KEY:'mock-secret',S3_ENDPOINT:'https://storage.invalid',S3_REGION:'auto'});
for(const k of ['DATABASE_URL','VERCEL','APP_MODE'])delete process.env[k];
const objects=new Map();
global.fetch=createTransport(async(req,res)=>{
 const k=req.url.split('?')[0];const chunks=[];for await(const chunk of req)chunks.push(chunk);
 if(req.method==='PUT'){objects.set(k,Buffer.concat(chunks));res.writeHead(200);res.end()}
 else if(req.method==='GET'&&objects.has(k)){const b=objects.get(k);res.writeHead(200,{'Content-Length':b.length});res.end(b)}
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
 const ev=(await (await req('POST','/api/events',{name:'Storage '+plan})).json()).event;
 const route='/api/events/'+ev.id+'/photos';
 const content=jpeg(plan);
 const response=await req('POST',route,content);assert.equal(response.status,201);
 const {photo}=await response.json();
 assert.equal(photo.storage,plan==='free'?'local':'s3');
 assert.equal(objects.has('/mock-bucket/'+photo.id),plan!=='free');
 assert.equal(fs.existsSync(path.join(folder,'photos',photo.id)),plan==='free');
 const bytes=jpeg(plan+'-direct'),hash=crypto.createHash('sha256').update(bytes).digest('hex');
 const pre=await (await req('POST',route+'/presign',{size:bytes.length,mime:'image/jpeg',hash})).json();
 if(plan==='free'){assert.equal(pre.direct,false);return}
 assert.equal(pre.direct,true);assert.ok(pre.uploadTicket);
 const payload={photoId:pre.photoId,uploadTicket:pre.uploadTicket,size:bytes.length,mime:'image/jpeg',hash,name:'verified.jpg'};
 assert.equal((await req('POST',route+'/complete',{...payload,uploadTicket:'invalid'})).status,403);
 assert.equal((await req('POST',route+'/complete',payload)).status,503);
 await global.fetch(pre.uploadUrl,{method:'PUT',body:jpeg('bad')});
 assert.equal((await req('POST',route+'/complete',payload)).status,422);
 await global.fetch(pre.uploadUrl,{method:'PUT',body:bytes});
 const comp=await req('POST',route+'/complete',payload);assert.equal(comp.status,201);
 const downloaded=await req('GET','/api/photos/'+pre.photoId+'/file');assert.equal(downloaded.status,200);
 assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),bytes);
}
(async()=>{await run('free');await run('pro');console.log('PASS free local-only storage; paid shared S3 storage; direct upload ticket, missing/corrupt object rejection, verified exact-byte retrieval.');process.exit(0)})().catch(e=>{console.error(e);process.exit(1)});
