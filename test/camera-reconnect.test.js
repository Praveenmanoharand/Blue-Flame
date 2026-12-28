'use strict';
// Real watcher, synthetic HTTP outage and actual temporary source folder.
const fs=require('fs'),os=require('os'),path=require('path'),assert=require('node:assert/strict');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-camera-reconnect-')),folder=path.join(root,'camera');fs.mkdirSync(folder);process.chdir(root);
const jpeg=s=>Buffer.concat([Buffer.from([255,216,255,224]),Buffer.from(s),Buffer.from([255,217])]);
fs.writeFileSync(path.join(folder,'old.jpg'),jpeg('old'));
let uploads=[],offline=true,attempts=0;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms=15000){const end=Date.now()+ms;while(Date.now()<end){if(fn())return;await wait(100)}throw Error('Timed out')}
global.fetch=async(url,init={})=>{
 const p=new URL(url).pathname,json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
 if(offline){attempts++;return json(503,{error:'offline'});}
 if(p==='/api/health')return json(200,{dbOk:true,maxDirectUpload:4200000});
 if(p==='/api/events')return json(200,{events:[{id:'event1',name:'Wedding',status:'Live'}]});
 if(p.endsWith('/has'))return json(200,{have:[]});
 if(p.endsWith('/photos')){uploads.push(decodeURIComponent(init.headers['X-Filename']));return json(201,{photo:{id:'p1'}});}
 return json(200,{ok:true});
};
(async()=>{
 process.argv=[process.execPath,path.join(__dirname,'../watch-folder.js'),'--server','http://camera.test','--token','test-token','--event','Wedding','--watch',folder];
 require('../watch-folder');
 await until(()=>attempts>0);
 fs.writeFileSync(path.join(folder,'during-outage.jpg'),jpeg('one'));
 offline=false;await until(()=>uploads.includes('during-outage.jpg'));assert.ok(!uploads.includes('old.jpg'));
 const previous=attempts;offline=true;fs.writeFileSync(path.join(folder,'while-live-offline.jpg'),jpeg('three'));await until(()=>attempts>previous);offline=false;await until(()=>uploads.includes('while-live-offline.jpg'));
 const held=folder+'-offline';fs.renameSync(folder,held);await wait(1200);fs.renameSync(held,folder);fs.writeFileSync(path.join(folder,'after-reconnect.jpg'),jpeg('two'));
 await until(()=>uploads.includes('after-reconnect.jpg'));assert.deepEqual(uploads.sort(),['after-reconnect.jpg','during-outage.jpg','while-live-offline.jpg']);
 assert.ok(fs.existsSync(path.join(folder,'during-outage.jpg')));
 console.log('PASS camera recovery: start offline, retry HTTP, preserve baseline, resume queued photos, reconnect folder, retain originals');
 process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
