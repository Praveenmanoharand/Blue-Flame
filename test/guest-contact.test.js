'use strict';
// Real event/download/feedback APIs in disposable local data; no real faces or customer data.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),vm=require('node:vm');
const sharp=require('sharp'),{createTransport}=require('./offline-transport');
const data=fs.mkdtempSync(path.join(os.tmpdir(),'pc-contact-flow-'));
for(const k of Object.keys(process.env))if(/^(DATABASE_URL|VERCEL|APP_MODE|S3_|RAZORPAY_|PHOTO_STORAGE|RETENTION_|FREE_TEST_MODE)/.test(k))delete process.env[k];
Object.assign(process.env,{DATA_DIR:data,ADMIN_EMAIL:'contact-flow@example.test',ADMIN_PASSWORD:'fixture-only-password-123',PHOTO_STORAGE:'local'});
const descriptor=Array.from({length:128},(_,i)=>Math.sin(i)*.25);
let handle=require('../server').handle,transport=createTransport(handle),cookie='';
const headers=extra=>({'x-requested-with':'blueflame',cookie,...extra});
async function request(method,url,body,status=200,guest=false){const r=await transport('http://test.invalid'+url,{method,headers:{...headers({'content-type':'application/json'}),...(guest?{cookie:''}:{})},body:body===undefined?undefined:JSON.stringify(body)});assert.equal(r.status,status,method+' '+url);return {json:await r.json(),response:r};}
async function login(){const r=await request('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});cookie=r.response.headers.get('set-cookie').split(';')[0];}
const html=fs.readFileSync(path.join(__dirname,'../public/vowlens.html'),'utf8');
const contact={name:'PicCatchy Test Studio',phone:'+1 202 555 0111',email:'studio@example.test',whatsapp:'+1 202 555 0112',instagram:'test_studio',website:'https://example.test'};
(async()=>{
 await login();const ev=(await request('POST','/api/events',{name:'Guest contact verification'},201)).json.event;
 await request('PUT','/api/events/'+ev.id+'/guest',{contact:{name:contact.name,phone:contact.phone,email:contact.email}});
 await request('PUT','/api/events/'+ev.id+'/guest',{contact:{website:contact.website}},403);
 await request('PATCH','/api/events/'+ev.id,{status:'Live'});
 const free=(await request('GET','/api/e/'+ev.token,undefined,200,true)).json.contact;assert.equal(free.email,contact.email);assert.equal(free.website,'');
 // Promote only this disposable fixture account, without checkout or modifying any real plan.
 await request('PUT','/api/settings',{warn:true}); // flush the local fixture before reloading
 const dbPath=path.join(data,'db.json'),db=JSON.parse(fs.readFileSync(dbPath,'utf8'));db.users.find(u=>u.email===process.env.ADMIN_EMAIL).planOverride='pro';fs.writeFileSync(dbPath,JSON.stringify(db));delete require.cache[require.resolve('../server')];handle=require('../server').handle;transport=createTransport(handle);await login();
 await request('PUT','/api/events/'+ev.id+'/guest',{contact});const guest=(await request('GET','/api/e/'+ev.token,undefined,200,true)).json;assert.deepEqual(guest.contact,{...contact,website:'https://example.test/'});
 const source=await sharp({create:{width:800,height:600,channels:3,background:'#c7ab77'}}).jpeg().toBuffer();const sample=path.join(data,'synthetic-selfie.jpg');fs.writeFileSync(sample,source);
 for(const name of ['fixture-a.jpg','fixture-b.jpg']){const image=name==='fixture-a.jpg'?source:await sharp({create:{width:800,height:600,channels:3,background:'#ad977b'}}).jpeg().toBuffer();const r=await transport('http://test.invalid/api/events/'+ev.id+'/photos',{method:'POST',headers:headers({'content-type':'application/octet-stream','x-filename':name}),body:image});assert.equal(r.status,201);const p=(await r.json()).photo;await request('POST','/api/photos/'+p.id+'/faces',{faces:[{d:descriptor}]});}
 const match=(await request('POST','/api/e/'+ev.token+'/match',{d:descriptor},200,true)).json;assert.equal(match.matchedTotal,2);
 const direct=await transport('http://test.invalid'+match.photos.find(p=>p.name==='fixture-a.jpg').full+'&dl=1');assert.equal(direct.status,200);assert.deepEqual(Buffer.from(await direct.arrayBuffer()),source);
 const zip=await transport('http://test.invalid/api/e/'+ev.token+'/zip',{method:'POST',headers:{'x-requested-with':'blueflame','content-type':'application/json'},body:JSON.stringify({k:match.k,ids:match.photos.map(p=>p.id)})});assert.equal(zip.status,200);assert.equal(Buffer.from(await zip.arrayBuffer()).subarray(0,2).toString(),'PK');
 const feedback=await request('POST','/api/e/'+ev.token+'/feedback',{rating:5,comment:'Synthetic test only',requestId:require('crypto').randomUUID()},201,true);assert.ok(feedback.json.ok);assert.equal((await request('GET','/api/events/'+ev.id+'/feedback')).json.count,1);
 // Execute the actual guest HTML rendering functions using the real public contact response.
 const escape=s=>String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const ctx=vm.createContext({URL,CONTACT:guest.contact,EVENT:guest,esc:escape,T:k=>k});
 vm.runInContext(html.slice(html.indexOf('function safeContactUrl('),html.indexOf('function upd()'))+html.slice(html.indexOf('const igUser='),html.indexOf('let fbSending=')),ctx);
 for(const fn of ['contactHTML()','fbContact()']){const output=vm.runInContext(fn,ctx);for(const value of ['PicCatchy Test Studio','tel:12025550111','mailto:studio@example.test','wa.me/12025550112','test_studio','https://example.test/'])assert.ok(output.includes(value),fn+' missing '+value);}
 ctx.CONTACT={};assert.equal(vm.runInContext('contactHTML()',ctx),'');assert.equal(vm.runInContext('fbContact()',ctx),'');
 assert.match(html,/downloaded\?fbContact\(\):""/);assert.match(html,/resetGuestDownloadState\(\);go\("home"\)/);assert.match(html,/history\.pushState\(\{v:"fb"/);
 console.log('PASS actual Free/Pro contact gates, new Live event, 2 indexed synthetic images, guest match, original and ZIP downloads, feedback, all 6 contact fields in both guest cards, and empty card handling.');
 if(!process.argv.includes('--interactive'))return;
 // Optional local browser fixture. The only simulated step is face extraction; all APIs,
 // download bytes, review actions and guest presentation are the real application.
 const start=html.indexOf('async function faceCode('),end=html.indexOf('async function scanLive(',start);assert.ok(start>0&&end>start);
 const fixture=html.slice(0,start)+'async function faceCode(){return '+JSON.stringify(descriptor)+'}\n'+html.slice(end);
 const local=http.createServer((req,res)=>{if(req.url.split('?')[0]==='/e/'+ev.token){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});return res.end(fixture);}handle(req,res).catch(err=>{console.error(err.message);res.destroy()});});
 await new Promise((resolve,reject)=>{local.once('error',reject);local.listen(8096,'127.0.0.1',resolve)});console.log('Guest UI fixture: http://127.0.0.1:8096/e/'+ev.token);console.log('Synthetic selfie: '+sample);console.log('Only synthetic face extraction is simulated; no production access. Ctrl+C stops.');
})().catch(err=>{console.error(err);process.exitCode=1});
