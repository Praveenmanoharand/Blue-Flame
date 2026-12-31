'use strict';
// Explicit live Tigris smoke through the real PicCatchy APIs, with an isolated LOCAL catalog.
// No production SQL, billing, customer files, bucket listing, or arbitrary object keys.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {createTransport}=require('../test/offline-transport'),{createStore}=require('../s3');
const source=process.env,endpoint='https://t3.storage.dev',bucket='piccatchy-photos-live';
const cfg={endpoint,bucket,region:source.S3_REGION||'auto',accessKey:source.S3_ACCESS_KEY,secretKey:source.S3_SECRET_KEY,prefix:'piccatchy-api-smoke-'+crypto.randomBytes(12).toString('hex')+'/'};
if(source.S3_BUCKET!==bucket||source.S3_ENDPOINT?.replace(/\/$/,'')!==endpoint||!cfg.accessKey||!cfg.secretKey){console.error('Expected configured live Tigris target. No secrets printed.');process.exit(1);}
const sftpMode=['--sftp-check','--sftp-run'].includes(process.argv[2]);
if(process.argv[2]==='--check'||process.argv[2]==='--sftp-check'){if(sftpMode)require.resolve('../sftp-gateway/node_modules/ssh2');console.log('PASS isolated '+(sftpMode?'SFTP/':'')+'API test configuration; no network request');process.exit(0);}
if(!['--run','--sftp-run'].includes(process.argv[2])){console.error('Use --run or --sftp-run to authorize isolated cloud object operations.');process.exit(1);}
// Resolve and create the temporary directory while Windows still has its OS environment.
const tempRoot=os.tmpdir();
const env=Object.fromEntries(['SystemRoot','windir','PATH','TEMP','TMP','USERPROFILE','TMPDIR'].filter(k=>source[k]).map(k=>[k,source[k]]));
const dir=fs.mkdtempSync(path.join(tempRoot,'pc-tigris-api-smoke-')),at=Date.now();
for(const k of Object.keys(source))delete source[k];
Object.assign(source,env,{DATA_DIR:dir,ADMIN_EMAIL:'smoke@example.test',ADMIN_PASSWORD:'fixture-'+crypto.randomBytes(16).toString('hex'),PHOTO_STORAGE:'auto',APP_MODE:'both',S3_BUCKET:bucket,S3_ENDPOINT:endpoint,S3_REGION:cfg.region,S3_ACCESS_KEY:cfg.accessKey,S3_SECRET_KEY:cfg.secretKey,S3_PREFIX:cfg.prefix,QUOTA_V3_ENABLED:'1',QUOTA_V3_START_AT:new Date(at-1000).toISOString(),RETENTION_JOB_SECRET:crypto.randomBytes(32).toString('hex')});
let hostKey,publicKey,gatewaySecret,Client;
if(sftpMode){const ssh=require('../sftp-gateway/node_modules/ssh2');Client=ssh.Client;hostKey=crypto.generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'pkcs1',format:'pem'}}).privateKey;publicKey=ssh.utils.parseKey(hostKey).getPublicSSH();gatewaySecret=crypto.randomBytes(32).toString('hex');Object.assign(source,{PC_SFTP_ENABLED:'1',PC_SFTP_PUBLIC_HOST:'sftp.example.test',PC_SFTP_FINGERPRINT:'SHA256:'+crypto.createHash('sha256').update(publicKey).digest('base64').replace(/=+$/,''),PC_SFTP_GATEWAY_SECRET:gatewaySecret,PC_SFTP_CERTIFIED_MODELS:'ILCE-7M5'});}
fs.writeFileSync(path.join(dir,'db.json'),JSON.stringify({billing:{plan:'studio',status:'active',cycle:'monthly',currentStart:at,currentEnd:at+30*86400000}}));
const nativeFetch=global.fetch,seen=new Set(),root='/'+bucket+'/'+cfg.prefix;
const validName=k=>/^(?:upload_)?p_[a-f0-9]{16}(?:\.t|\.w)?$/.test(k);
global.fetch=async(input,init={})=>{const u=new URL(input),name=u.pathname.slice(root.length),method=init.method||'GET';if(u.origin!==endpoint||!u.pathname.startsWith(root)||!validName(name)||!['GET','PUT','HEAD','DELETE'].includes(method))throw Error('Out-of-scope smoke request');if(method==='PUT')seen.add(name);return nativeFetch(input,{...init,redirect:'error',signal:AbortSignal.timeout(45000)});};
const store=createStore(cfg), f=createTransport(require('../server').handle);let cookie='',phase='login',passed=false,cleanup=true;
let lastHttp=null;
async function req(method,url,b,expected=200,headers={}){const r=await f('http://app.test'+url,{method,headers:{cookie,'x-requested-with':'blueflame','content-type':Buffer.isBuffer(b)?'application/octet-stream':'application/json','x-filename':'fixture.jpg',...headers},body:b===undefined?undefined:Buffer.isBuffer(b)?b:JSON.stringify(b)});lastHttp={actual:r.status,expected};assert.equal(r.status,expected);return r;}
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
(async()=>{try{
 cookie=(await req('POST','/api/auth/login',{email:source.ADMIN_EMAIL,password:source.ADMIN_PASSWORD})).headers.get('set-cookie').split(';')[0];
 const health=await (await req('GET','/api/health')).json();assert.equal(health.photoStorage,'shared');assert.equal(health.plan,'studio');console.log('PASS authenticated Studio routes use shared storage, isolated catalog');
 phase='upload';const ev=(await (await req('POST','/api/events',{name:'Isolated synthetic smoke'},201)).json()).event,route='/api/events/'+ev.id+'/photos';
 const jpeg=await require('sharp')({create:{width:800,height:600,channels:3,background:'#c09763'}}).jpeg({quality:90}).toBuffer();const meta={size:jpeg.length,mime:'image/jpeg',hash:sha(jpeg)};
 let pre;
 if(sftpMode){
  const cred=await (await req('POST','/api/connect/sftp',{eventId:ev.id,model:'ILCE-7M5'},201)).json();
  const {createResolver}=require('../sftp-gateway/registry'),{start}=require('../sftp-gateway/server');
  const local='http://127.0.0.1:18191',request=(url,init)=>new URL(url).origin===local?f(url,init):fetch(url,init);
  const resolver=createResolver({origin:local,gatewaySecret,request,storageOrigins:new Set([endpoint])});const gateway=await start({hostKey,resolveCredentials:resolver});const client=new Client(),invoke=(obj,m,...a)=>new Promise((resolve,reject)=>obj[m](...a,(e,v)=>e?reject(e):resolve(v)));
  try{await new Promise((resolve,reject)=>{client.once('error',reject);client.once('ready',resolve);client.connect({host:'127.0.0.1',port:gateway.port,username:cred.username,password:cred.password,hostVerifier:k=>Buffer.from(k).equals(publicKey),readyTimeout:5000});});const sftp=await invoke(client,'sftp'),h=await invoke(sftp,'open','synthetic.jpg','w');for(let off=0;off<jpeg.length;off+=2048){const chunk=jpeg.subarray(off,off+2048);await invoke(sftp,'write',h,chunk,0,chunk.length,off);}await invoke(sftp,'close',h);const list=(await (await req('GET',route)).json()).photos;assert.equal(list.length,1);pre={photoId:list[0].id};assert.ok(seen.has('upload_'+pre.photoId));assert.ok(seen.has(pre.photoId));console.log('PASS real encrypted SFTP → event credential → Tigris signed PUT → verified promotion');}finally{client.end();await gateway.close();}
 }else{pre=await (await req('POST',route+'/presign',meta)).json();assert.equal(pre.direct,true);const put=await fetch(pre.uploadUrl,{method:'PUT',body:jpeg});assert.ok(put.ok);await put.body?.cancel();await req('POST',route+'/complete',{...meta,photoId:pre.photoId,uploadTicket:pre.uploadTicket,name:'synthetic.jpg'},201);}
 const quota=(await (await req('GET','/api/billing/status')).json()).quota;assert.equal(quota.used.photos,1);assert.equal(quota.reserved.photos,0);console.log('PASS signed upload, verified promotion, exact monthly quota accounting');
 phase='guest';const d=Array(128).fill(.1);await req('POST','/api/photos/'+pre.photoId+'/faces',{faces:[{d}]});await req('PATCH','/api/events/'+ev.id,{status:'Live'});
 const m=await (await req('POST','/api/e/'+ev.token+'/match',{d},200,{cookie:''})).json();assert.equal(m.photos.length,1);
 const guest=await req('GET',m.photos[0].full+'&dl=1',undefined,200,{cookie:''});assert.equal(sha(Buffer.from(await guest.arrayBuffer())),meta.hash);
 const zip=Buffer.from(await (await req('POST','/api/e/'+ev.token+'/zip',{k:m.k,ids:[pre.photoId]},200,{cookie:''})).arrayBuffer());assert.equal(zip.readUInt32LE(0),0x04034b50);assert.ok(zip.includes(jpeg));console.log('PASS actual guest match, byte-identical original and ZIP delivery');
 phase='cleanup';await req('DELETE','/api/events/'+ev.id);assert.equal(await store.stat(pre.photoId),null);assert.equal(await store.stat('upload_'+pre.photoId),null);
 const job=await (await req('GET','/api/jobs/retention',undefined,200,{authorization:'Bearer '+source.RETENTION_JOB_SECRET})).json();assert.equal(job.ok,true);assert.equal(job.failed,0);console.log('PASS event deletion and authenticated local scheduler');passed=true;
 }catch{console.error('FAIL at '+phase+(lastHttp&&lastHttp.actual!==lastHttp.expected?' (API HTTP '+lastHttp.actual+', expected '+lastHttp.expected+')':'')+' (provider data omitted)');}finally{for(const name of seen){try{await store.del(name);if(await store.stat(name))cleanup=false;}catch{cleanup=false;}}if(cleanup)console.log('PASS all touched cloud objects absent');else console.error('Cleanup needs inspection of test prefix '+cfg.prefix);if(!passed||!cleanup)process.exitCode=1;}
})();
