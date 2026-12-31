'use strict';
// Actual watcher + actual local API with isolated database and synthetic JPEGs.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),{spawn}=require('node:child_process'),crypto=require('node:crypto');
const {createRig}=require('../scripts/virtual-camera');
const keep=/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME|APPDATA|LOCALAPPDATA)$/i;
for(const k of Object.keys(process.env))if(!keep.test(k))delete process.env[k];
const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-virtual-api-'));
Object.assign(process.env,{DATA_DIR:root,PHOTO_STORAGE:'local',APP_MODE:'both',ADMIN_EMAIL:'virtual@fixture.test',ADMIN_PASSWORD:'fixture-password-123',SESSION_SECRET:crypto.randomBytes(32).toString('hex')});
fs.writeFileSync(path.join(root,'db.json'),JSON.stringify({billing:{plan:'studio',status:'active',cycle:'monthly',currentEnd:Date.now()+86400000}}));
const {handle}=require('../server');const children=[];let server,rig,cookie='',base,offline=false;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label,ms=30000){const end=Date.now()+ms;while(Date.now()<end){if(await fn())return;await wait(250);}throw Error('Timeout '+label+'\n'+children.map(c=>c.output).join('\n'));}
async function api(method,url,b,code=200,token){const r=await fetch(base+url,{method,headers:{cookie:token?'':cookie,'x-requested-with':'blueflame','content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:b===undefined?undefined:JSON.stringify(b)});assert.equal(r.status,code,method+' '+url);if(r.headers.get('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];return r.json();}
function launch(device,dir,event){const stop=path.join(root,'stop-'+children.length);const c=spawn(process.execPath,[path.resolve(__dirname,'../watch-folder.js'),'--watch',dir+'=Virtual-'+children.length,'--session',device.session,'--quality','original'],{cwd:root,env:{...process.env,VOWLENS_SERVER:base,VOWLENS_TOKEN:device.token,VOWLENS_EVENT:event,PICCATCHY_CONNECT_STOP_FILE:stop}});c.output='';c.stop=()=>fs.writeFileSync(stop,'1');c.stdout.on('data',d=>c.output+=d);c.stderr.on('data',d=>c.output+=d);children.push(c);return c;}
(async()=>{
 rig=await createRig(3);const old=await rig.capture(0);
 server=http.createServer((req,res)=>{if(offline&&req.headers.authorization){res.writeHead(503,{'content-type':'application/json'});return res.end('{"error":"simulated outage"}');}Promise.resolve(handle(req,res)).catch(()=>{if(!res.headersSent)res.writeHead(500);res.end();});});await new Promise(r=>server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+server.address().port;
 await api('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});const {event}=await api('POST','/api/events',{name:'Virtual Camera Test'},201),url='/api/events/'+event.id;
 const devices=[];for(let i=0;i<3;i++){const s=await api('POST','/api/connect/sessions',{brand:'canon',model:'r5',method:'canon-wifi',eventId:event.id},201);const p=await api('POST','/api/connect/sessions/'+s.id+'/pairing',{},201);const d=await api('POST','/api/connect/sessions/'+s.id+'/redeem',{code:p.code});devices.push(d);launch(d,rig.dirs[i],event.id);}
 await until(()=>children.every(c=>c.output.includes('Waiting for NEW')),'three watchers ready');
 const captures=await Promise.all([rig.capture(0,{partialMs:3500}),rig.capture(1),rig.capture(2)]);
 const photos=()=>api('GET',url+'/photos').then(x=>x.photos);
 await until(async()=>(await photos()).length===3,'concurrent arrival');
 const dup=await rig.capture(1,{bytes:captures[0].bytes});await until(()=>children[1].output.includes('Duplicate'),'duplicate rejection');assert.equal((await photos()).length,3);
 offline=true;const pending=await rig.capture(2);await until(()=>children[2].output.includes('Upload problem'),'network failure');offline=false;await until(async()=>(await photos()).length===4,'outage recovery');
 const held=rig.dirs[0]+'-disconnected';fs.renameSync(rig.dirs[0],held);await wait(1800);fs.renameSync(held,rig.dirs[0]);const reconnected=await rig.capture(0);await until(async()=>(await photos()).length===5,'folder reconnect');
 const pics=await photos();assert.ok(!pics.some(p=>p.name===old.name||p.name===dup.name));for(const c of [...captures,pending,reconnected]){assert.ok(pics.some(p=>p.name===c.name));assert.deepEqual(fs.readFileSync(c.file),c.bytes);}
 const monitor=await api('GET','/api/connect/devices');assert.equal(monitor.used,3);assert.equal(monitor.devices.reduce((n,d)=>n+d.photos,0),5);
 await api('POST',url+'/end',{});const stopped=await rig.capture(1);await until(()=>children[1].exitCode!==null,'closed event stops watcher');assert.equal((await photos()).length,5);assert.ok(fs.existsSync(stopped.file));
 console.log('PASS 3 independent virtual cameras, real JPEG capture, real watcher/API, duplicate rejection, simulated outage recovery, folder reconnect, device attribution, original retention and closed-event stop. Synthetic local storage only.');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{for(const c of children)if(c.exitCode===null)c.stop();await wait(1000);for(const c of children)if(c.exitCode===null)c.kill();if(server){server.closeAllConnections();server.close();}console.log('Disposable fixture folders retained in '+root+' and '+(rig?.root||'none'));process.exit(process.exitCode||0);});
