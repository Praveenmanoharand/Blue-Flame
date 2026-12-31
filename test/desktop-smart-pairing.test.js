'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{Readable,Writable}=require('node:stream');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'vl-offline-'));
process.env.ADMIN_EMAIL='test@offline.example';
process.env.ADMIN_PASSWORD='offline-password-123';
for(const k of ['DATABASE_URL','S3_BUCKET','VERCEL','APP_MODE'])delete process.env[k];
const {handle}=require('../server');
let cookie='';
async function call(method,url,payload,headers={}){
 const isRaw=Buffer.isBuffer(payload);
 const req=Readable.from(payload===undefined?[]:[isRaw?payload:Buffer.from(JSON.stringify(payload))]);
 Object.assign(req,{method,url,headers:{host:'localhost','x-requested-with':'blueflame',cookie,...(!isRaw?{'content-type':'application/json'}:{}),...headers}});
 const chunks=[];
 const res=new Writable({write(chunk,enc,done){chunks.push(Buffer.from(chunk));done()}});
 res.req=req;res.writeHead=(status,hd)=>{res.statusCode=status;res.headers=hd;return res};
 const finished=new Promise(resolve=>res.on('finish',resolve));
 await handle(req,res);await finished;
 let body;try{body=JSON.parse(Buffer.concat(chunks))}catch{body=Buffer.concat(chunks)}
 return {status:res.statusCode,headers:res.headers,body};
}

(async()=>{
 const login=await call('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});
 assert.equal(login.status,200);cookie=String(login.headers['Set-Cookie']||login.headers['set-cookie']).split(';')[0];
 const ev=(await call('POST','/api/events',{name:'Smart camera test',multi:true,fns:['Reception','Ceremony']})).body.event;
 const session=(await call('POST','/api/connect/sessions',{brand:'canon',model:'m50m2',method:'canon-itu2',eventId:ev.id})).body;
 const url='/api/connect/sessions/'+session.id;
 const issue=(fn='Reception')=>call('POST',url+'/pairing',{function:fn});
 assert.equal((await call('POST',url+'/pairing',{function:''},{cookie:''})).status,401);
 assert.equal((await issue('Unknown function')).status,400);
 const issued=await issue();assert.equal(issued.status,201,JSON.stringify(issued.body));assert.match(issued.body.code,/^[a-f0-9]{64}$/);assert.equal(issued.body.token,undefined);
 const redeem=(code,token='')=>call('POST',url+'/redeem',{code,token},{cookie:''});
 assert.equal((await redeem('a'.repeat(64))).status,404);
 const second=await issue();assert.equal(second.status,201);assert.equal((await redeem(issued.body.code)).status,404);
 const valid=await redeem(second.body.code);assert.equal(valid.status,200,JSON.stringify(valid.body));assert.equal(valid.body.event,ev.id);assert.equal(valid.body.model,'m50m2');assert.equal(valid.body.function,'Reception');assert.match(valid.body.token,/^vlu_[a-f0-9]{40}$/);
 assert.equal((await redeem(second.body.code)).status,404);
 const next=await issue('Ceremony'),results=await Promise.all([redeem(next.body.code,valid.body.token),redeem(next.body.code,valid.body.token)]),again=results.find(x=>x.status===200);assert.deepEqual(results.map(x=>x.status).sort(),[200,404]);assert.equal(again.status,200,JSON.stringify(again.body));assert.equal(again.body.token,valid.body.token);assert.equal(again.body.function,'Ceremony');const atLimit=await issue();assert.equal((await redeem(atLimit.body.code)).status,409);assert.equal((await redeem(atLimit.body.code,valid.body.token)).status,200);
 const auth={cookie:'',authorization:'Bearer '+valid.body.token,'x-connect-session':session.id};
 const jpeg=Buffer.concat([Buffer.from([255,216,255,224]),Buffer.alloc(40,99),Buffer.from([255,217])]);
 assert.equal((await call('POST',url+'/checkin',{eventId:ev.id},auth)).status,200);
 const upload=await call('POST','/api/events/'+ev.id+'/photos',jpeg,{...auth,'x-filename':'smart.jpg','x-function':'Reception'});assert.equal(upload.status,201,JSON.stringify(upload.body));assert.equal((await call('GET',url)).body.state,'photo_received');
 process.env.PC_MTP_ENABLED='1';const mobile=(await call('POST','/api/connect/sessions',{brand:'mobile',method:'mobile-mtp',eventId:ev.id}));assert.equal(mobile.status,201,JSON.stringify(mobile.body));const mu='/api/connect/sessions/'+mobile.body.id;const mp=await call('POST',mu+'/pairing',{function:'Reception'});assert.equal(mp.status,201);process.env.PC_MTP_ENABLED='0';assert.equal((await call('POST',mu+'/redeem',{code:mp.body.code,token:valid.body.token},{cookie:''})).status,404);assert.equal((await call('POST',mu+'/pairing',{})).status,403);process.env.PC_MTP_ENABLED='1';const mr=await call('POST',mu+'/redeem',{code:mp.body.code,token:valid.body.token},{cookie:''});assert.equal(mr.status,200);assert.equal(mr.body.method,'mobile-mtp');assert.equal(mr.body.event,ev.id);assert.equal((await call('POST',mu+'/checkin',{eventId:ev.id},{...auth,'x-connect-session':mobile.body.id})).status,200);const mobileUpload=await call('POST','/api/events/'+ev.id+'/photos',Buffer.concat([jpeg.subarray(0,-2),Buffer.from([1,255,217])]),{...auth,'x-connect-session':mobile.body.id,'x-filename':'mobile.jpg','x-function':'Reception'});assert.equal(mobileUpload.status,201,JSON.stringify(mobileUpload.body));assert.equal((await call('GET',mu)).body.state,'photo_received');console.log('PASS Mobile USB session gate, secure pairing, event binding and verified upload receipt');
 for(const [brand,model,method] of [['canon','r5','canon-wifi'],['nikon','z8','nikon-wifi']]){
 const created=await call('POST','/api/connect/sessions',{brand,model,method,eventId:ev.id});assert.equal(created.status,201);
 const wu='/api/connect/sessions/'+created.body.id;const pair=await call('POST',wu+'/pairing',{function:'Reception'});assert.equal(pair.status,201);
 const paired=await call('POST',wu+'/redeem',{code:pair.body.code,token:valid.body.token},{cookie:''});assert.equal(paired.status,200);assert.equal(paired.body.method,method);
 const wa={...auth,'x-connect-session':created.body.id};assert.equal((await call('POST',wu+'/checkin',{eventId:ev.id},wa)).status,200);
 assert.notEqual((await call('GET',wu)).body.state,'photo_received');
 const result=await call('POST','/api/events/'+ev.id+'/photos',Buffer.concat([jpeg.subarray(0,-2),Buffer.from([brand==='canon'?2:3,255,217])]),{...wa,'x-filename':brand+'-wireless.jpg','x-function':'Reception'});assert.equal(result.status,201);assert.equal((await call('GET',wu)).body.state,'photo_received');
 }
 for(const [brand,model,method] of [['nikon','z50','nikon-wifi'],['canon','unknown','canon-wifi'],['sony','r5','canon-wifi']])assert.equal((await call('POST','/api/connect/sessions',{brand,model,method,eventId:ev.id})).status,400);
 console.log('PASS wireless model gate, secure pairing, authenticated check-in and real API receipt (synthetic JPEGs)');
 const direct=(await call('POST','/api/connect/sessions',{brand:'sony',method:'sony-direct',eventId:ev.id})).body;
 assert.equal((await call('POST','/api/connect/sessions/'+direct.id+'/pairing',{})).status,400);
 const ownerCookie=cookie,other=await call('POST','/api/auth/signup',{email:'other@offline.example',password:'other-test-password-123',name:'Other Studio'},{cookie:''});assert.equal(other.status,201);cookie=String(other.headers['Set-Cookie']||other.headers['set-cookie']).split(';')[0];assert.equal((await issue()).status,404);assert.equal((await call('POST','/api/connect/sessions',{brand:'canon',method:'canon-itu2',eventId:ev.id})).status,404);
 const otherEv=(await call('POST','/api/events',{name:'Other event'})).body.event,otherSession=(await call('POST','/api/connect/sessions',{brand:'canon',method:'canon-itu2',eventId:otherEv.id})).body,otherUrl='/api/connect/sessions/'+otherSession.id,otherToken=(await call('POST','/api/auth/tokens',{label:'Other camera'})).body.token,otherPair=(await call('POST',otherUrl+'/pairing',{})).body;
 assert.equal((await call('POST',otherUrl+'/redeem',{code:otherPair.code,token:valid.body.token},{cookie:''})).status,409);
 assert.equal((await call('POST',otherUrl+'/redeem',{code:otherPair.code,token:otherToken},{cookie:''})).body.token,otherToken);
 assert.equal((await call('POST','/api/events/'+otherEv.id+'/photos',jpeg,auth)).status,403);
 cookie=ownerCookie;const expired=await issue(),realNow=Date.now;try{const future=realNow()+91000;Date.now=()=>future;assert.equal((await redeem(expired.body.code,valid.body.token)).status,404);}finally{Date.now=realNow;}
 const beforeLogout=await issue();assert.equal((await call('POST','/api/auth/logout',{})).status,200);assert.equal((await redeem(beforeLogout.body.code,valid.body.token)).status,404);
 cookie=ownerCookie; // Log back in after the logout test using a fresh admin session.
 const relogin=await call('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD},{cookie:''});assert.equal(relogin.status,200);cookie=String(relogin.headers['Set-Cookie']||relogin.headers['set-cookie']).split(';')[0];
 const beat=()=>call('POST','/api/ingest/heartbeat',{eventId:ev.id,foldersOk:true,queued:0},auth);
 assert.equal((await beat()).status,200);
 assert.equal((await call('POST','/api/events/'+ev.id+'/end',{})).status,200);
 const closed=await beat();assert.equal(closed.status,410);assert.equal(closed.body.code,'CAMERA_EVENT_CLOSED');
 const closedHas=await call('POST','/api/events/'+ev.id+'/has',{hashes:[]},auth);assert.equal(closedHas.status,410);assert.equal(closedHas.body.code,'CAMERA_EVENT_CLOSED');
 const blocked=await call('POST','/api/events/'+ev.id+'/photos',Buffer.concat([jpeg,Buffer.from('other')]),{...auth,'x-filename':'after-end.jpg','x-function':'Reception'});assert.equal(blocked.status,410,JSON.stringify(blocked.body));
 const retained=await call('GET','/api/events/'+ev.id+'/photos');assert.equal(retained.status,200);assert.equal(retained.body.photos.length,4);
 const tk=await call('GET','/api/auth/tokens');assert.equal(tk.body.tokens.find(t=>t.heartbeat.eventId===ev.id).heartbeat.state,'event-closed');
 console.log('PASS server ends camera sessions and blocks post-end uploads without revoking credentials.');
 console.log('PASS secure desktop pairing: expiry, logout, concurrent replay, function selection, plan token cap, tenant isolation, auth, no token in clipboard payload, wrong code, replacement, single-use, retained token, actual verified upload, FTP exclusion');process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
