'use strict';
// In-process synthetic S3 transport. No real Tigris credentials or network.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const keep=/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME|APPDATA|LOCALAPPDATA)$/i;
for(const key of Object.keys(process.env))if(!keep.test(key))delete process.env[key];
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pc-mobile-cloud-mock-'));
Object.assign(process.env,{DATA_DIR:dir,PHOTO_STORAGE:'auto',APP_MODE:'both',ADMIN_EMAIL:'mobile@fixture.test',ADMIN_PASSWORD:'fixture-password-123',SESSION_SECRET:crypto.randomBytes(32).toString('hex'),PC_MOBILE_WIRELESS_ENABLED:'1',PC_MOBILE_WIRELESS_TEST_EMAIL:'mobile@fixture.test',S3_BUCKET:'mock-bucket',S3_ENDPOINT:'https://t3.storage.dev',S3_ACCESS_KEY:'synthetic',S3_SECRET_KEY:'synthetic',S3_REGION:'auto'});
fs.writeFileSync(path.join(dir,'db.json'),JSON.stringify({billing:{plan:'studio',status:'active',cycle:'monthly',currentEnd:Date.now()+86400000}}));
const transport=require('./offline-transport').createTransport,objects=new Map();
const etag=b=>'"'+crypto.createHash('md5').update(b).digest('hex')+'"';
global.fetch=transport(async(req,res)=>{
 const k=req.url.split('?')[0],chunks=[];for await(const b of req)chunks.push(b);
 const finish=(status,b)=>{res.writeHead(status);res.end(b);};
 if(req.method==='PUT'&&req.headers['x-amz-copy-source']){
  const source=objects.get(req.headers['x-amz-copy-source']);
  if(!source||etag(source)!==req.headers['x-amz-copy-source-if-match'])return finish(412);
  objects.set(k,Buffer.from(source));return finish(200,'<CopyObjectResult/>');
 }
 if(req.method==='PUT'){objects.set(k,Buffer.concat(chunks));return finish(200);}
 if(req.method==='GET'&&objects.has(k)){const b=objects.get(k);res.writeHead(200,{'Content-Length':b.length,ETag:etag(b)});return res.end(b);}
 if(req.method==='HEAD'&&objects.has(k)){res.writeHead(200,{'Content-Length':objects.get(k).length});return res.end();}
 if(req.method==='DELETE'){objects.delete(k);return finish(204);}
 return finish(404);
});
const api=transport(require('../server').handle);let cookie='';
async function call(method,url,body,status=200,token){
 const r=await api('http://fixture.invalid'+url,{method,headers:{cookie:token?'':cookie,'x-requested-with':'blueflame','content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body)});
 assert.equal(r.status,status,method+' '+url);if(r.headers.get('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];return r;
}
(async()=>{
 await call('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});
 const {event}=await (await call('POST','/api/events',{name:'Synthetic direct mobile transfer'},201)).json();
 const base='/api/events/'+event.id+'/photos';
 const issue=async()=>{const p=await (await call('POST','/api/connect/mobile/pair',{eventId:event.id},201)).json();return (await (await call('POST','/api/connect/mobile/redeem',{pairing:p.pairing})).json()).token;};
 const token=await issue(),other=await issue();
 const bytes=await require('sharp')({create:{width:96,height:64,channels:3,background:'#5544aa'}}).jpeg().toBuffer();
 const hash=crypto.createHash('sha256').update(bytes).digest('hex'),meta={size:bytes.length,hash,mime:'image/jpeg',name:'synthetic.jpg'};
 const pre=await (await call('POST',base+'/presign',meta,200,token)).json();assert.equal(pre.direct,true);assert.equal(new URL(pre.uploadUrl).hostname,"t3.storage.dev");
 const payload={...meta,photoId:pre.photoId,uploadTicket:pre.uploadTicket};
 await call('POST',base+'/complete',payload,503,token); // stage missing: retry required
 await global.fetch(pre.uploadUrl,{method:'PUT',body:bytes});
 await call('POST',base+'/complete',payload,403,other); // ticket bound to device
 const accepted=await (await call('POST',base+'/complete',payload,201,token)).json();
 assert.equal(accepted.photo.src,'Mobile Wi-Fi');assert.equal(accepted.photo.storage,'s3');
 const dup=await (await call('POST',base+'/presign',meta,409,token)).json();assert.equal(dup.error,'duplicate');
 const result=await call('GET','/api/photos/'+accepted.photo.id+'/file');assert.deepEqual(Buffer.from(await result.arrayBuffer()),bytes);
 const list=await (await call('GET',base)).json();assert.equal(list.photos.length,1);
 assert.ok(objects.has('/mock-bucket/'+accepted.photo.id));
 console.log('PASS simulated direct cloud upload, missing-stage retry, device-scoped ticket, exact original bytes and duplicate-safe retry. No real provider contacted.');
 process.exit(0);
})().catch(e=>{console.error(e.message);process.exit(1);});
