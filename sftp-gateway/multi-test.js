'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {Client,utils}=require('ssh2'),{start}=require('./server'),{createResolver}=require('./registry'),{openQueue}=require('./queue');
const root=path.resolve(os.tmpdir()),dir=fs.mkdtempSync(path.join(root,'pc-sftp-multi-')),spool=path.join(dir,'spool'),key=crypto.randomBytes(32),gatewaySecret=crypto.randomBytes(32).toString('hex');
for(const k of Object.keys(process.env))if(!/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME|APPDATA|LOCALAPPDATA)$/i.test(k))delete process.env[k];
const hostKey=crypto.generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'pkcs1',format:'pem'}}).privateKey,publicKey=utils.parseKey(hostKey).getPublicSSH();
Object.assign(process.env,{DATA_DIR:dir,APP_MODE:'both',PHOTO_STORAGE:'local',ADMIN_EMAIL:'a@sftp.test',ADMIN_PASSWORD:'fixture-password-123',SESSION_SECRET:crypto.randomBytes(32).toString('hex'),PC_SFTP_ENABLED:'1',PC_SFTP_GATEWAY_SECRET:gatewaySecret,PC_SFTP_PUBLIC_HOST:'sftp.example.test',PC_SFTP_FINGERPRINT:'SHA256:'+crypto.createHash('sha256').update(publicKey).digest('base64').replace(/=+$/,''),PC_SFTP_CERTIFIED_MODELS:'ILCE-7M5'});
global.fetch=async()=>{throw Error('No external network');};
const transport=require('../test/offline-transport').createTransport(require('../server').handle),origin='http://127.0.0.1:18191';
let gateway,fail=false;const clients=new Set();
async function req(actor,method,p,b,status=200,extra={}){const headers={'X-Requested-With':'blueflame','Content-Type':Buffer.isBuffer(b)?'application/octet-stream':'application/json',...extra};if(actor?.cookie)headers.cookie=actor.cookie;if(actor?.token)headers.Authorization='Bearer '+actor.token;const r=await transport(origin+p,{method,headers,body:b===undefined?undefined:Buffer.isBuffer(b)?b:JSON.stringify(b)});assert.equal(r.status,status,`${method} ${p}: ${r.status}`);return r;}
const json=async(...a)=>(await req(...a)).json();
const request=async(url,init)=>{assert.equal(new URL(url).origin,origin);if(fail&&url.endsWith('/photos'))throw Error('Synthetic upstream offline');return transport(url,init);};
const invoke=(obj,m,...a)=>new Promise((resolve,reject)=>obj[m](...a,(e,v)=>e?reject(e):resolve(v)));
async function clientFor(d){return new Promise((resolve,reject)=>{const c=new Client();clients.add(c);c.once('close',()=>clients.delete(c));c.once('error',reject);c.once('ready',()=>resolve(c));c.connect({host:'127.0.0.1',port:gateway.port,username:d.username,password:d.password,hostVerifier:k=>Buffer.from(k).equals(publicKey),readyTimeout:5000});});}
async function upload(sftp,name,bytes){const h=await invoke(sftp,'open',name,'w');for(let offset=0;offset<bytes.length;offset+=2048){const b=bytes.subarray(offset,offset+2048);await invoke(sftp,'write',h,b,0,b.length,offset);}await invoke(sftp,'close',h);}
async function stop(){await Promise.all([...clients].map(c=>new Promise(resolve=>{c.once('close',resolve);c.end();})));if(gateway){await gateway.close();gateway=null;}}
async function main(){
 const a={cookie:(await req(null,'POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD})).headers.get('set-cookie').split(';')[0]},b={cookie:(await req(null,'POST','/api/auth/signup',{email:'b@sftp.test',password:'fixture-password-456',name:'Other Studio'},201)).headers.get('set-cookie').split(';')[0]};
 const ea=(await json(a,'POST','/api/events',{name:'A wedding'},201)).event,eb=(await json(b,'POST','/api/events',{name:'B wedding'},201)).event;
 const route='/api/connect/sftp',ra='/api/events/'+ea.id,rb='/api/events/'+eb.id;
 await req(a,'POST',route,{model:'ILCE-7M4',eventId:ea.id},400);await req(a,'POST',route,{model:'ILCE-7M5',eventId:eb.id},404);
 const da=await json(a,'POST',route,{model:'ILCE-7M5',eventId:ea.id},201),db=await json(b,'POST',route,{model:'ILCE-7M5',eventId:eb.id},201);
 assert.notEqual(da.password,db.password);assert.equal((await json(a,'GET',route)).credentials.length,1);assert.equal((await json(a,'GET',route)).credentials[0].id,da.id);assert.ok(!JSON.stringify(await json(a,'GET',route)).includes(da.password));
 await req(a,'POST',route,{model:'ILCE-7M5',eventId:ea.id},409);await req(a,'POST','/api/auth/tokens',{label:'extra camera'},403);
 const ga={token:da.password},headers={'X-PC-SFTP-Gateway':gatewaySecret};await req(ga,'GET',ra+'/upload-quota?bytes=1',undefined,401);await req(ga,'GET',rb+'/upload-quota?bytes=1',undefined,403,headers);await req(ga,'GET','/api/events',undefined,403,headers);await req(ga,'POST',route+'/auth',{username:db.username},401,headers);
 await req(b,'DELETE','/api/auth/tokens/'+da.id,undefined,403);
 const queue=await openQueue({dir:spool,key}),resolver=createResolver({origin,gatewaySecret,request,queue});gateway=await start({hostKey,resolveCredentials:resolver});
 const ca=await clientFor(da),cb=await clientFor(db),sa=await invoke(ca,'sftp'),sb=await invoke(cb,'sftp');
 await assert.rejects(clientFor(da)); // A second simultaneous session cannot monopolize a credential.
 const jpg=async()=>require('sharp')(crypto.randomBytes(96*96*3),{raw:{width:96,height:96,channels:3}}).jpeg().toBuffer(),pa=await jpg(),pb=await jpg(),pc=await jpg();
 await Promise.all([upload(sa,'same.jpg',pa),upload(sb,'same.jpg',pb)]);
 assert.ok(gateway.stats().peakTransfers<=2);assert.equal(gateway.stats().accepted,2);
 const photos=async(actor,r)=>(await json(actor,'GET',r+'/photos')).photos;
 const aa=await photos(a,ra),bb=await photos(b,rb);assert.equal(aa.length,1);assert.equal(bb.length,1);assert.deepEqual(fs.readFileSync(path.join(dir,'photos',aa[0].id)),pa);assert.deepEqual(fs.readFileSync(path.join(dir,'photos',bb[0].id)),pb);
 assert.ok((await json(a,'GET',route)).credentials[0].lastPhotoAt);assert.ok((await json(b,'GET',route)).credentials[0].lastPhotoAt);
 console.log('PASS two independent photographers, real concurrent SFTP, exact event isolation, shared plan token cap, certified models only, gateway secret, one-time credentials, revoke isolation');
 fail=true;await assert.rejects(upload(sa,'recover.jpg',pc));assert.equal((await photos(a,ra)).length,1);const jobs=fs.readdirSync(spool);assert.equal(jobs.length,1);const encrypted=fs.readFileSync(path.join(spool,jobs[0]));assert.ok(!encrypted.includes(da.password)&&!encrypted.includes(pc));await stop();
 fail=false;const reopened=await openQueue({dir:spool,key}),recovery=createResolver({origin,gatewaySecret,request,queue:reopened});await reopened.drain(recovery,()=>null);assert.equal(fs.readdirSync(spool).length,1);assert.equal((await photos(a,ra)).length,1);let released=0;await reopened.drain(recovery,()=>()=>{released++;});assert.equal(released,1);assert.equal(fs.readdirSync(spool).length,0);assert.equal((await photos(a,ra)).length,2);assert.equal((await photos(b,rb)).length,1);
 console.log('PASS encrypted persistent queue survives gateway restart, verified retry removes spool, no cross-event recovery');
 const bound=await recovery(db.username,db.password);fail=true;await assert.rejects(bound.uploader.upload('revoked.jpg',await jpg()));await req(b,'DELETE','/api/auth/tokens/'+db.id);fail=false;await reopened.drain(recovery);assert.equal(fs.readdirSync(spool).length,0);assert.equal((await photos(b,rb)).length,1);
 console.log('PASS revoked credential purges queued data instead of uploading');
 await req(a,'PATCH',ra,{status:'Ended'});assert.equal(await recovery(da.username,da.password),null);console.log('PASS ended event invalidates direct SFTP authorization');
}
const timer=setTimeout(()=>{console.error('SFTP multi fixture timeout');process.exit(1);},45000);
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{try{await stop();}finally{clearTimeout(timer);if(path.dirname(path.resolve(dir))===root&&path.basename(dir).startsWith('pc-sftp-multi-'))fs.rmSync(dir,{recursive:true,force:true});process.exit(process.exitCode||0);}});
