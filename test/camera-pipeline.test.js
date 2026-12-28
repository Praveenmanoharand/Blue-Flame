'use strict';
// Actual watcher + FTP inbox + backend handler, with HTTP transport replaced in-process.
// No camera, external service, TCP listener or existing project data is needed.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Readable,Writable}=require('node:stream'),{finished}=require('node:stream/promises');
const {CameraFileSystem}=require('../camera-ftp-filesystem');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'blueflame-pipeline-')),usb=path.join(root,'usb'),ftp=path.join(root,'ftp');
fs.mkdirSync(usb);fs.mkdirSync(ftp);process.chdir(root);
process.env.DATA_DIR=path.join(root,'data');process.env.ADMIN_EMAIL='camera@offline.example';process.env.ADMIN_PASSWORD='offline-camera-password';
for(const k of ['DATABASE_URL','S3_BUCKET','VERCEL','APP_MODE'])delete process.env[k];
const {handle}=require('../server');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let transient=0;
global.fetch=async(url,options={})=>{
  const p=new URL(url,'http://camera.test');
  const headers=Object.fromEntries(new Headers(options.headers));
  if(options.method==='POST'&&p.pathname.endsWith('/photos')&&headers['x-source']==='Sony-USB'&&!transient++){
    return new Response(JSON.stringify({error:'busy'}),{status:503});
  }
  const req=Readable.from(options.body===undefined?[]:[Buffer.isBuffer(options.body)?options.body:Buffer.from(options.body)]);
  Object.assign(req,{method:options.method||'GET',url:p.pathname+p.search,headers:{host:'camera.test','x-requested-with':'blueflame',...headers}});
  const chunks=[];
  const res=new Writable({write(chunk,enc,done){chunks.push(Buffer.from(chunk));done()}});
  res.req=req;res.writeHead=(status,hd)=>{res.statusCode=status;res.headers=hd;return res};
  const done=finished(res);await handle(req,res);await done;
  return new Response(Buffer.concat(chunks),{status:res.statusCode,headers:res.headers});
};
const j=async(method,p,data,cookie='')=>{const res=await fetch('http://camera.test'+p,{method,headers:{cookie,'content-type':'application/json'},...(data===undefined?{}:{body:JSON.stringify(data)})});assert.ok(res.ok,p+' '+res.status);return res.json()};
const jpeg=n=>Buffer.from([255,216,255,224,0,16,74,70,73,70,0,0,1,1,n,255,217]);
(async()=>{
 const login=await fetch('http://camera.test/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD})});
 assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0];
 const fn="Reception's $gallery";const event=(await j('POST','/api/events',{name:'Sony pipeline',multi:true,fns:[fn]},cookie)).event;
 const session=await j('POST','/api/connect/sessions',{brand:'sony',model:'a7m5',method:'sony-both',eventId:event.id},cookie);
 const {token}=await j('POST','/api/auth/tokens',{label:'Sony test'},cookie);
 process.argv=[process.execPath,path.join(__dirname,'../watch-folder.js'),'--server','http://camera.test','--token',token,'--event',event.id,'--session',session.id,'--function-hex',Buffer.from(fn,'utf8').toString('hex'),'--watch',usb+'=Sony-USB','--watch',ftp+'=Sony-FTP','--backfill'];
 require('../watch-folder');
 const partial=path.join(usb,'DSC00001.jpg');fs.writeFileSync(partial,jpeg(1).subarray(0,-2));
 await sleep(3200);
 assert.equal((await j('GET','/api/events/'+event.id+'/pending',undefined,cookie)).photos.length,0);
 fs.writeFileSync(partial,jpeg(1));
 for(let i=0;i<30;i++){await sleep(500);const st=await j('GET','/api/connect/sessions/'+session.id,undefined,cookie);if(st.state==='partial'){assert.ok(st.receipts.folder);assert.equal(st.receipts.ftp,undefined);break}if(i===29)throw Error('USB receipt never arrived');}
 const simulated=await j('POST','/api/connect/sessions/'+session.id+'/simulate',{},cookie);assert.equal(simulated.state,'partial');
 const receiver=new CameraFileSystem({}, {root:ftp});
 const {stream}=await receiver.write('DSC00002.JPG');const done=finished(stream);stream.end(jpeg(1));await done;
 let status;
 for(let i=0;i<30;i++){await sleep(500);status=await j('GET','/api/connect/sessions/'+session.id,undefined,cookie);if(status.state==='photo_received')break}
 assert.equal(status.state,'photo_received');assert.ok(status.receipts.folder&&status.receipts.ftp);assert.ok(status.diagnostics.uploaderAt>0);assert.equal(status.diagnostics.transfer,true);
 assert.equal(status.receipts.folder.photoId,status.receipts.ftp.photoId,'identical camera JPEG must yield both receipts without a duplicate photo');
 assert.equal((await j('GET','/api/events/'+event.id+'/pending',undefined,cookie)).photos.length,1);
 const second=await receiver.write('DSC00002.JPG');const done2=finished(second.stream);second.stream.end(jpeg(2));await done2;
 let photos=[];
 for(let i=0;i<30;i++){await sleep(500);photos=(await j('GET','/api/events/'+event.id+'/pending',undefined,cookie)).photos;if(photos.length===2)break}
 assert.equal(photos.length,2);const gallery=(await j("GET","/api/events/"+event.id+"/photos",undefined,cookie)).photos;assert.equal(gallery.length,2);assert.ok(gallery.every(p=>p.fn===fn),"function retained without shell interpolation");assert.ok(transient>=2);
 fs.writeFileSync(path.join(usb,'duplicate.jpg'),jpeg(2));
 await sleep(3500);
 assert.equal((await j('GET','/api/events/'+event.id+'/pending',undefined,cookie)).photos.length,2);
 console.log('PASS Sony A7 V combined workflow: one identical JPEG from both transfer paths verifies both receipts, additional FTP JPEG stored, partial file held, 503 retried, duplicates not stored.');
 process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
