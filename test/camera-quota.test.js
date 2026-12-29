'use strict';
// Isolated real watcher; no network, credentials, or production source folders.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-camera-quota-')),folder=path.join(root,'camera');fs.mkdirSync(folder);process.chdir(root);
const jpeg=s=>Buffer.concat([Buffer.from([255,216,255,224]),Buffer.from('JFIF'+s+'x'.repeat(40)),Buffer.from([255,217])]);
let uploads=[],blocked=true,attempts=0,probes=0,cloud=false,presigns=0;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms=12000){const end=Date.now()+ms;while(Date.now()<end){if(fn())return;await wait(50)}throw Error('Timed out');}
const interval=global.setInterval;global.setInterval=(fn,ms,...args)=>interval(fn,ms===20000?500:ms,...args);
global.fetch=async(url,init={})=>{
 const p=new URL(url).pathname,json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
 if(p==='/api/health')return json(200,{dbOk:true,maxDirectUpload:4200000,s3:cloud});
 if(p==='/api/events')return json(200,{events:[{id:'event1',name:'Wedding',status:'Live'}]});
 if(p.endsWith('/has'))return json(200,{have:[]});
 if(p.endsWith('/upload-quota')){probes++;assert.ok(Number(new URL(url).searchParams.get('bytes'))>0);return json(200,{allowed:!blocked});}
 if(p.endsWith('/presign')){presigns++;if(blocked)return json(403,{code:'MONTHLY_QUOTA_REACHED',error:'Monthly allowance reached'});return json(200,{direct:false});}
 if(p.endsWith('/photos')){attempts++;if(blocked)return json(403,{code:'MONTHLY_QUOTA_REACHED',error:'Monthly allowance reached'});uploads.push(decodeURIComponent(init.headers['X-Filename']));return json(201,{photo:{id:'p1'}});}
 return json(200,{ok:true});
};
(async()=>{
 process.argv=[process.execPath,path.join(__dirname,'../watch-folder.js'),'--server','http://camera.test','--token','test-token','--event','Wedding','--watch',folder,'--concurrency','1'];
 require('../watch-folder');await wait(700);
 fs.writeFileSync(path.join(folder,'first.jpg'),jpeg('first'));await until(()=>probes>0);
 const previousAttempts=attempts;fs.writeFileSync(path.join(folder,'second.jpg'),jpeg('second'));await wait(2600);assert.equal(attempts,previousAttempts);assert.equal(uploads.length,0);
 blocked=false;await until(()=>uploads.length===2);assert.deepEqual(uploads.sort(),['first.jpg','second.jpg']);
 cloud=true;await wait(800);blocked=true;fs.writeFileSync(path.join(folder,'third.jpg'),jpeg('third'));await until(()=>presigns>0);const firstPresigns=presigns,firstProbes=probes;await until(()=>probes>firstProbes);await wait(1500);assert.equal(presigns,firstPresigns);
 blocked=false;await until(()=>uploads.includes('third.jpg'));
 for(const name of uploads)assert.ok(fs.existsSync(path.join(folder,name)));
 console.log('PASS camera quota: normal and presigned upload pause, read-only probe, automatic resume and original files retained');process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});

