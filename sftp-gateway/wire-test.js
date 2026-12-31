'use strict';
// Actual SSH/SFTP wire protocol on loopback, disposable local app catalog.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {Client,utils}=require('ssh2'),{start}=require('./server'),{config,createUploader}=require('./core');
const root=path.resolve(os.tmpdir()),dir=fs.mkdtempSync(path.join(root,'pc-sftp-test-'));
for(const k of Object.keys(process.env))if(!/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME|APPDATA|LOCALAPPDATA)$/i.test(k))delete process.env[k];
Object.assign(process.env,{DATA_DIR:dir,APP_MODE:'both',PHOTO_STORAGE:'local',ADMIN_EMAIL:'sftp@test.example',ADMIN_PASSWORD:'fixture-password-123',SESSION_SECRET:crypto.randomBytes(32).toString('hex')});
global.fetch=async()=>{throw Error('External requests forbidden');};
const transport=require('../test/offline-transport').createTransport(require('../server').handle),origin='http://127.0.0.1:18191';
let cookie='',gateway,client,block=false,failNext=false;
const password=crypto.randomBytes(24).toString('hex');
const key=crypto.generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'pkcs1',format:'pem'}}).privateKey;
const expected=utils.parseKey(key).getPublicSSH();
async function req(method,route,body,status=200){const r=await transport(origin+route,{method,headers:{cookie,'x-requested-with':'blueflame','content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});assert.equal(r.status,status,`${method} ${route}: ${await r.clone().text()}`);return r;}
async function openClient(pass=password){return new Promise((resolve,reject)=>{const c=new Client();c.once('error',reject);c.once('ready',()=>resolve(c));c.connect({host:'127.0.0.1',port:gateway.port,username:'camera-test',password:pass,hostVerifier:k=>Buffer.from(k).equals(expected),readyTimeout:5000});});}
const invoke=(obj,method,...args)=>new Promise((resolve,reject)=>obj[method](...args,(e,v)=>e?reject(e):resolve(v)));
async function upload(sftp,name,bytes){const h=await invoke(sftp,'open',name,'w');for(let offset=0;offset<bytes.length;offset+=2048){const chunk=bytes.subarray(offset,offset+2048);await invoke(sftp,'write',h,chunk,0,chunk.length,offset);}await invoke(sftp,'close',h);}
async function disconnect(){if(!client)return;const c=client;client=null;await new Promise(resolve=>{c.once('close',resolve);c.end();});}
async function main(){
 const login=await req('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});cookie=login.headers.get('set-cookie').split(';')[0];
 const ev=(await (await req('POST','/api/events',{name:'SFTP fixture'},201)).json()).event,route='/api/events/'+ev.id;
 const token=await (await req('POST','/api/auth/tokens',{label:'SFTP fixture'},201)).json();
 const c=config({PC_SFTP_API_ORIGIN:origin,PC_SFTP_EVENT:ev.id,PC_SFTP_UPLOAD_TOKEN:token.token,PC_SFTP_USER:'camera-test',PC_SFTP_PASSWORD:password,PC_SFTP_EXPIRES_AT:new Date(Date.now()+600000).toISOString(),PC_SFTP_MAX_BYTES:'100000'});
 const guarded=async(url,init)=>{assert.equal(new URL(url).origin,origin);if(block&&url.includes('/upload-quota'))return Response.json({allowed:false});if(failNext&&url.endsWith('/photos')){failNext=false;return Response.json({error:'temporary failure'},{status:503});}return transport(url,init);};
 const uploader=createUploader(c,guarded);gateway=await start({c,hostKey:key,uploader});
 await assert.rejects(openClient('incorrect-password'));
 client=await openClient();await assert.rejects(invoke(client,'exec','whoami'));await disconnect();client=await openClient();const sftp=await invoke(client,'sftp');
 const sharp=require('sharp');const jpeg=async()=>sharp(crypto.randomBytes(96*96*3),{raw:{width:96,height:96,channels:3}}).jpeg().toBuffer();const a=await jpeg(),b=await jpeg();
 const photos=async()=>(await (await req('GET',route+'/photos')).json()).photos;
 await assert.rejects(invoke(sftp,'open','../escape.jpg','w'));await assert.rejects(invoke(sftp,'open','/read.jpg','r'));
 await upload(sftp,'/first.jpg',a);let list=await photos();assert.equal(list.length,1);assert.deepEqual(fs.readFileSync(path.join(dir,'photos',list[0].id)),a);
 await upload(sftp,'/duplicate.jpg',a);assert.equal((await photos()).length,1);
 console.log('PASS encrypted SFTP, pinned host key, bad password, shell/path/read refusal, byte-exact JPEG and deduplication');
 const h=await invoke(sftp,'open','overflow.jpg','w');await assert.rejects(invoke(sftp,'write',h,Buffer.from([1]),0,1,100001));await assert.rejects(invoke(sftp,'close',h));
 block=true;await assert.rejects(upload(sftp,'quota.jpg',b));block=false;assert.equal((await photos()).length,1);
 failNext=true;await assert.rejects(upload(sftp,'retry.jpg',b));assert.equal((await photos()).length,1);await upload(sftp,'retry.jpg',b);assert.equal((await photos()).length,2);
 const partial=await invoke(sftp,'open','partial.jpg','w');await invoke(sftp,'write',partial,a,0,3,0);await disconnect();assert.equal((await photos()).length,2);
 console.log('PASS overflow, quota rejection, upstream failure/resend, partial disconnect without commit');
 await req('DELETE','/api/auth/tokens/'+token.id);await assert.rejects(openClient());
 console.log('PASS revoked credential denied by existing application API');
 const cloudConfig={...c,storageOrigins:new Set(['https://storage.invalid'])};let puts=0;
 const fake=async(url,init)=>{if(url.endsWith('/has'))return Response.json({have:[]});if(url.includes('/upload-quota'))return Response.json({allowed:true});if(url.endsWith('/photos/presign'))return Response.json({direct:true,uploadUrl:'https://storage.invalid/upload?signature=fake',photoId:'p_abc123',uploadTicket:'fixture'});if(url.startsWith('https://storage.invalid/')){assert.equal(init.method,'PUT');assert.equal(init.headers,undefined);assert.deepEqual(init.body,a);puts++;return new Response(null,{status:200});}if(url.endsWith('/photos/complete')){assert.equal(JSON.parse(init.body).uploadTicket,'fixture');return Response.json({photo:{id:'p_abc123'}},{status:201});}throw Error('Unexpected request');};
 assert.equal((await createUploader(cloudConfig,fake).upload('cloud.jpg',a)).id,'p_abc123');await assert.rejects(createUploader({...cloudConfig,storageOrigins:new Set()},fake).upload('cloud.jpg',a));assert.equal(puts,1);
 console.log('PASS simulated presigned storage routing and unapproved host refusal (no cloud traffic)');
}
const watchdog=setTimeout(()=>{console.error('SFTP fixture timeout');process.exit(1);},30000);
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{try{await disconnect();await gateway?.close();}finally{clearTimeout(watchdog);if(path.dirname(path.resolve(dir))===root&&path.basename(dir).startsWith('pc-sftp-test-'))fs.rmSync(dir,{recursive:true,force:true});process.exit(process.exitCode||0);}});
