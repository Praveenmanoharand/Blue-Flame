'use strict';
// In-process, offline concurrency check; synthetic bytes and a disposable local catalog only.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {performance}=require('node:perf_hooks');
const {createTransport}=require('./offline-transport');
const root=path.resolve(os.tmpdir()),dir=fs.mkdtempSync(path.join(root,'pc-delivery-load-'));
const keep=/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME|APPDATA|LOCALAPPDATA)$/i;
for(const k of Object.keys(process.env))if(!keep.test(k))delete process.env[k];
Object.assign(process.env,{DATA_DIR:dir,APP_MODE:'both',PHOTO_STORAGE:'local',ADMIN_EMAIL:'delivery-load@example.test',ADMIN_PASSWORD:'fixture-password-123',SESSION_SECRET:crypto.randomBytes(32).toString('hex')});
const now=Date.now();
fs.writeFileSync(path.join(dir,'db.json'),JSON.stringify({billing:{plan:'studio',status:'active',cycle:'monthly',currentStart:now,currentEnd:now+30*86400000}}));
global.fetch=async()=>{throw Error('External network prohibited in fixture');};
const transport=createTransport(require('../server').handle);
let cookie='';
async function request(method,url,body,status=200,headers={}){
 const raw=Buffer.isBuffer(body);
 const r=await transport('http://delivery.test'+url,{method,headers:{cookie,'x-requested-with':'blueflame','content-type':raw?'application/octet-stream':'application/json',...headers},body:body===undefined?undefined:raw?body:JSON.stringify(body)});
 const accepted=Array.isArray(status)?status:[status];assert.ok(accepted.includes(r.status),`${method} ${url.split('?')[0]}: ${r.status} ${accepted.includes(r.status)?'':await r.clone().text()}`);return r;
}
const json=async(...args)=>(await request(...args)).json();
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
async function batch(label,n,fn){const start=performance.now(),times=[];const result=await Promise.all(Array.from({length:n},async(_,i)=>{const t=performance.now(),v=await fn(i);times.push(performance.now()-t);return v;}));times.sort((a,b)=>a-b);console.log(JSON.stringify({label,requests:n,elapsedMs:Math.round(performance.now()-start),p95Ms:Math.round(times[Math.ceil(n*.95)-1]),rssMiB:Math.round(process.memoryUsage().rss/1048576)}));return result;}
(async()=>{
 const login=await request('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});cookie=login.headers.get('set-cookie').split(';')[0];
 const ev=(await json('POST','/api/events',{name:'Synthetic delivery load'},201)).event,route='/api/events/'+ev.id,guest='/api/e/'+ev.token;
 const session=await json('POST','/api/connect/sessions',{brand:'canon',method:'canon-itu2',eventId:ev.id},201);
 const pair=await json('POST','/api/connect/sessions/'+session.id+'/pairing',{},201);
 const redeemed=await json('POST','/api/connect/sessions/'+session.id+'/redeem',{code:pair.code,token:''},200,{cookie:''});
 const auth={cookie:'',authorization:'Bearer '+redeemed.token,'x-connect-session':session.id};
 const sharp=require('sharp');
 const originals=await Promise.all(Array.from({length:12},()=>sharp(crypto.randomBytes(640*480*3),{raw:{width:640,height:480,channels:3}}).jpeg({quality:90}).toBuffer()));
 let retries=0;
 const photos=await batch('12 concurrent camera-token uploads (local bytes, bounded retries)',12,async i=>{for(let attempt=0;attempt<5;attempt++){const r=await request('POST',route+'/photos',originals[i],[201,503],{...auth,'x-filename':`fixture-${i}.jpg`});const j=await r.json();if(r.status===201)return j.photo;assert.match(j.error,/upload queue busy/i);retries++;await new Promise(resolve=>setTimeout(resolve,100*(attempt+1)));}throw Error('Upload exhausted bounded retries');});
 console.log(JSON.stringify({uploadQueueRetries:retries}));
 assert.equal(new Set(photos.map(p=>p.id)).size,12);
 const d=Array.from({length:128},(_,i)=>Math.sin(i*.7)*.15);
 for(const photo of photos)await json('POST','/api/photos/'+photo.id+'/faces',{faces:[{d}]});
 await json('PATCH',route,{status:'Live'});
 const matches=await batch('20 guest face searches plus 20 dashboard reads',20,async()=>{const [m,a]=await Promise.all([json('POST',guest+'/match',{d},200,{cookie:''}),json('GET','/api/events')]);assert.equal(m.photos.length,12);assert.equal(a.events.length,1);return m;});
 const byId=new Map(photos.map((p,i)=>[p.id,originals[i]]));
 const downloadRetries={original:0,zip:0};
 async function download(kind,method,url,body){for(let attempt=0;attempt<6;attempt++){const r=await request(method,url,body,[200,503],{cookie:''});if(r.status===200)return Buffer.from(await r.arrayBuffer());assert.match((await r.json()).error,/download queue is busy/i);assert.equal(r.headers.get('retry-after'),'3');downloadRetries[kind]++;await new Promise(resolve=>setTimeout(resolve,100*(attempt+1)));}throw Error(kind+' exhausted bounded retries');}
 await Promise.all([
  batch('12 concurrent original downloads',12,async i=>{const p=matches[i].photos[i];assert.equal(hash(await download('original','GET',p.full+'&dl=1')),hash(byId.get(p.id)));}),
  batch('8 concurrent ZIP downloads, 12 original photos each',8,async i=>{const m=matches[i+12],zip=await download('zip','POST',guest+'/zip',{k:m.k,ids:m.photos.map(p=>p.id)});assert.equal(zip.readUInt32LE(0),0x04034b50);for(const original of originals)assert.ok(zip.includes(original),'ZIP must contain exact original bytes');})
 ]);
 console.log(JSON.stringify({downloadQueueRetries:downloadRetries}));
 // A new match can be beyond the currently visible page; the count must use
 // the full prior capability, and a non-matching upload must not trigger it.
 const first=await json('POST',guest+'/match',{d,pageSize:1},200,{cookie:''});
 const late=await json('POST',route+'/photos',await sharp({create:{width:64,height:64,channels:3,background:'#aa3421'}}).jpeg().toBuffer(),201,{...auth,'x-filename':'new-match.jpg'});
 await json('POST','/api/photos/'+late.photo.id+'/faces',{faces:[{d}]});
 const other=await json('POST',route+'/photos',await sharp({create:{width:64,height:64,channels:3,background:'#eea332'}}).jpeg().toBuffer(),201,{...auth,'x-filename':'non-match.jpg'});
 await json('POST','/api/photos/'+other.photo.id+'/faces',{faces:[{d:d.map(x=>x+0.8)}]});
 const fresh=await json('POST',guest+'/match',{d,previousK:first.k,pageSize:1},200,{cookie:''});
 assert.equal(fresh.newMatches,1);assert.equal(fresh.matchedTotal,13);assert.ok(fresh.rev>first.rev);assert.ok(fresh.newIds.every(id=>id===late.photo.id));
 const unchanged=await json('POST',guest+'/match',{d,previousK:fresh.k},200,{cookie:''});assert.equal(unchanged.newMatches,0);
 const stale=await json('POST',guest+'/match',{d,previousK:'0'.repeat(32)},200,{cookie:''});assert.equal(stale.newMatches,null);assert.deepEqual(stale.newIds,[]);
 console.log('PASS live match notifications: paginated previous results, new true match, unrelated photo, duplicate and invalid previous ticket.');
 await json('DELETE',route);assert.equal(fs.readdirSync(path.join(dir,'photos')).length,0);
 console.log('PASS concurrent camera upload, guest matching, dashboard reads, byte-exact originals/ZIPs and event cleanup; synthetic local fixture, not production capacity.');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{if(path.dirname(path.resolve(dir))===root&&path.basename(dir).startsWith('pc-delivery-load-'))fs.rmSync(dir,{recursive:true,force:true});process.exit(process.exitCode||0);});
