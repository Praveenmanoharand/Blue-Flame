'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm'),sharp=require('sharp');
const {createTransport}=require('./offline-transport');
const root=path.join(__dirname,'..'),read=name=>fs.readFileSync(path.join(root,'public',name),'utf8');
const data=fs.mkdtempSync(path.join(os.tmpdir(),'pc-pwa-'));
for(const key of ['DATABASE_URL','S3_BUCKET','VERCEL','APP_MODE','SUPER_ADMIN_EXCLUSIVE_HOST','RETENTION_RUN_LOCAL'])delete process.env[key];
Object.assign(process.env,{DATA_DIR:data,ADMIN_EMAIL:'pwa@test.invalid',ADMIN_PASSWORD:'pwa-test-password-123'});
const origin='https://test.invalid';
async function assets(){
 let fetch=createTransport(require('../server').handle);
 const response=await fetch(origin+'/admin'),html=await response.text();
 assert.equal(response.status,200);assert.doesNotMatch(html,/rel="manifest" href="\/piccatchy.webmanifest"/);assert.match(html,/data-pwa-install/);assert.match(html,/id="pc-pwa-dialog"/);
 assert.equal((await fetch(origin+'/guest')).status,200);assert.doesNotMatch(await (await fetch(origin+'/guest')).text(),/piccatchy\.webmanifest|data-pwa-install|piccatchy-sw/);
 assert.doesNotMatch(await (await fetch(origin+'/super-admin')).text(),/piccatchy\.webmanifest|piccatchy-sw/);
 const m=await fetch(origin+'/piccatchy.webmanifest');assert.equal(m.status,200);assert.match(m.headers.get('content-type'),/application\/manifest\+json/);assert.equal(m.headers.get('cache-control'),'no-cache');
 const release=await fetch(origin+'/api/app/version');assert.equal(release.status,200);assert.equal(release.headers.get('cache-control'),'no-store');const version=await release.json();assert.match(version.id,/^[a-f0-9]{16}$/);assert.ok((await (await fetch(origin+'/admin')).text()).includes('name="piccatchy-release" content="'+version.id+'"'));assert.equal((await (await fetch(origin+'/api/app/version')).json()).id,version.id);
 const manifest=await m.json();assert.equal(manifest.id,'/admin');assert.deepEqual(manifest.related_applications,[{platform:'webapp',url:'/piccatchy.webmanifest',id:'http://test.invalid/admin'}]);const other=await(await fetch('http://localhost:8099/piccatchy.webmanifest')).json();assert.equal(other.related_applications[0].id,'http://localhost:8099/admin');assert.equal(other.id,manifest.id);assert.equal(manifest.scope,'/studio-app/');assert.equal(manifest.display,'standalone');assert.equal(manifest.start_url,'/studio-app/#/app/overview');assert.ok(manifest.shortcuts.every(s=>s.url.startsWith('/studio-app/#/app/')));
 for(const i of manifest.icons){const res=await fetch(origin+i.src);assert.equal(res.status,200);assert.match(res.headers.get('content-type'),/image\/png/);const meta=await sharp(Buffer.from(await res.arrayBuffer())).metadata();assert.equal(meta.width+'x'+meta.height,i.sizes);}
 const webApp=await fetch(origin+'/studio-app/');assert.equal(webApp.status,200);const appHtml=await webApp.text();assert.match(appHtml,/id="pc-pwa-dialog"/);assert.match(appHtml,/rel="manifest" href="\/piccatchy.webmanifest"/);assert.notEqual(response.headers.get("etag"),webApp.headers.get("etag"));assert.doesNotMatch(await (await fetch(origin+"/admin")).text(),/rel="manifest"/);assert.equal((await fetch(origin+'/studio-app?ref=abc')).headers.get('location'),'/studio-app/?ref=abc');assert.ok(!new URL('/admin',origin).pathname.startsWith(manifest.scope));assert.ok(!new URL('/admin/download',origin).pathname.startsWith(manifest.scope));assert.ok(!new URL('/live',origin).pathname.startsWith(manifest.scope));
 const legacySW=await fetch(origin+'/piccatchy-sw.js');assert.equal(legacySW.headers.get('service-worker-allowed'),'/admin');
 const sw=await fetch(origin+'/studio-app/piccatchy-sw.js');assert.equal(sw.status,200);assert.equal(sw.headers.get('service-worker-allowed'),'/studio-app/');assert.equal(sw.headers.get('cache-control'),'no-cache');assert.match(sw.headers.get('content-type'),/javascript/);
 for(const p of ['/piccatchy-pwa.js','/piccatchy-pwa.css','/piccatchy-offline.html']){const r=await fetch(origin+p);assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-cache');}
 const offlineHtml=await (await fetch(origin+'/piccatchy-offline.html')).text();assert.match(offlineHtml,/<meta name="theme-color" content="#F8F6F3">/);assert.match(offlineHtml,/color-scheme:light/);assert.match(offlineHtml,/--card:#FFFDFB/);assert.match(offlineHtml,/class="offline-mark"/);assert.match(offlineHtml,/Try studio again/);assert.match(offlineHtml,/location.reload\(\)/);assert.doesNotMatch(offlineHtml,/<(?:link[^>]+rel="stylesheet"|img[^>]+src=|script[^>]+src=)|#6553B7/i);
 assert.equal((await fetch(origin+'/api/events')).status,401);assert.equal((await fetch(origin+'/piccatchy-secret.js')).status,404);assert.equal((await fetch(origin+'/logo%20images/PicCatchy-Icon.png')).status,404);
 const vercel=JSON.parse(fs.readFileSync(path.join(root,'vercel.json'),'utf8'));assert.match(vercel.functions['api/index.js'].includeFiles,/public\/\*\.webmanifest/);assert.ok(vercel.headers.find(h=>h.source==='/studio-app/piccatchy-sw.js').headers.some(h=>h.key==='Service-Worker-Allowed'&&h.value==='/studio-app/'));
 process.env.VERCEL='1';process.env.ROOT_IS_GUEST='1';delete require.cache[require.resolve('../server')];fetch=createTransport(require('../server').handle);assert.doesNotMatch(await (await fetch(origin+'/')).text(),/piccatchy\.webmanifest/);assert.doesNotMatch(await (await fetch(origin+'/admin')).text(),/piccatchy\.webmanifest/);assert.match(await (await fetch(origin+'/studio-app/')).text(),/piccatchy\.webmanifest/);assert.equal((await fetch(origin+'/piccatchy.webmanifest')).status,200);
 process.env.APP_MODE='guest';delete require.cache[require.resolve('../server')];fetch=createTransport(require('../server').handle);for(const p of ['/admin','/studio-app/','/studio-app/install','/studio-app/piccatchy-sw.js','/piccatchy-sw.js','/piccatchy.webmanifest','/piccatchy-pwa.js','/api/app/version'])assert.equal((await fetch(origin+p)).status,404);
 console.log('PASS PWA HTTP routes, manifest MIME and icon sizes, admin-only scope, Vercel packaging, guest and owner isolation');
}
async function worker(){
 const handlers={},stored=new Map(),deleted=[],network=[];let claimed=0,skipped=0,offline=false;const cache={addAll:async reqs=>{for(const r of reqs){assert.equal(r.credentials,'omit');assert.equal(r.cache,'reload');stored.set(new URL(r.url).pathname,new Response(new URL(r.url).pathname==='/piccatchy-offline.html'?read('piccatchy-offline.html'):'static '+new URL(r.url).pathname));}},match:async p=>stored.get(p)?.clone()};
 const keys=['unrelated-cache','piccatchy-studio-offline-v0','piccatchy-studio-offline-v1','piccatchy-studio-offline-v2','piccatchy-studio-offline-v3','piccatchy-studio-offline-v4','piccatchy-studio-offline-v5'];
 const context=vm.createContext({URL,Request,Response,self:{location:{origin,pathname:'/studio-app/piccatchy-sw.js'},addEventListener:(n,f)=>handlers[n]=f,clients:{claim:async()=>{claimed++}},skipWaiting:async()=>{skipped++}},caches:{open:async()=>cache,keys:async()=>keys,delete:async k=>{deleted.push(k)}},fetch:async req=>{network.push(req.url);if(offline)throw Error('offline');return new Response('network live');}});
 vm.runInContext(read('piccatchy-sw.js'),context);
 const call=async(name,params={})=>{let task;handlers[name]({...params,waitUntil:p=>{task=p}});await task;};
 await call('install');assert.deepEqual([...stored.keys()],['/piccatchy-offline.html','/piccatchy-app-192.png']);assert.equal(skipped,0);
 await call('activate');assert.deepEqual(deleted,['piccatchy-studio-offline-v0','piccatchy-studio-offline-v1','piccatchy-studio-offline-v2','piccatchy-studio-offline-v3','piccatchy-studio-offline-v4']);assert.equal(claimed,1);
 const request=(url,extra={})=>({url:origin+url,method:'GET',mode:'navigate',destination:'document',...extra});
 async function intercept(r){let p;handlers.fetch({request:r,respondWith:v=>{p=v}});return p?await p:null;}
 assert.equal(await (await intercept(request('/studio-app/'))).text(),'network live');
 assert.equal(await (await intercept(request('/studio-app/?ref=XYZ'))).text(),'network live');
 offline=true;const fallback=await (await intercept(request('/studio-app/'))).text();assert.equal(fallback,read('piccatchy-offline.html'));assert.match(fallback,/--page:#F8F6F3/);
 for(const r of [request('/admin'),request('/admin/download'),request('/live'),request('/api/billing/status'),request('/api/events'),request('/api/e/abc/zip'),request('/super-admin'),request('/guest'),request('/e/abc'),request('/admin',{method:'POST'}),request('/admin',{mode:'cors'}),request('/admin',{url:'https://checkout.razorpay.com/admin'}),request('/piccatchy-app-192.png?x=1',{destination:'image',mode:'cors'})])assert.equal(await intercept(r),null,r.url);
 assert.equal(await (await intercept(request('/piccatchy-app-192.png',{destination:'image',mode:'cors'}))).text(),'static /piccatchy-app-192.png');
 assert.equal(stored.size,2);
 await call('message',{data:{type:'PIC_CATCHY_ACTIVATE_UPDATE'},source:{url:origin+'/guest'}});assert.equal(skipped,0);
 await call('message',{data:{type:'PIC_CATCHY_ACTIVATE_UPDATE'},source:{url:origin+'/studio-app/#/app/overview'}});assert.equal(skipped,1);
 console.log('PASS PWA worker: explicit public cache only, fresh online navigation, offline fallback, no API/photo/download/guest/owner/payment caching, scoped update');
}
async function ui(early=false){
 const nodes=new Map(),events={},docEvents={},workerEvents={},mediaEvents={};let reloads=0,registered,posted;
 function el(){return {hidden:false,disabled:false,open:false,textContent:'',handlers:{},addEventListener(k,f){this.handlers[k]=f;},showModal(){this.open=true;},close(){this.open=false;this.handlers.close?.();},focus(){this.focused=true;}};}
 const $=id=>{if(!nodes.has(id))nodes.set(id,el());return nodes.get(id);};
 const install=el(),badge=el(),update=el(),close=el(),dialog=$('pc-pwa-dialog');
 const reg={waiting:null,installing:null,addEventListener(k,f){this[k]=f;},update:async()=>{}};
 const mode={matches:false,addEventListener(k,f){mediaEvents[k]=f;}};
 const ctx=vm.createContext({URL,URLSearchParams,Date,setTimeout:()=>{},location:{origin,pathname:'/studio-app/',protocol:'https:',href:origin+'/studio-app/',search:'',hash:'',reload:()=>reloads++,assign(){}},history:{replaceState(){}},window:{isSecureContext:true,matchMedia:()=>mode,addEventListener:(k,f)=>{events[k]=f}},navigator:{serviceWorker:{register:async(...a)=>{registered=a;return reg},addEventListener:(k,f)=>workerEvents[k]=f}},document:{getElementById:$,querySelectorAll:s=>s.includes('data-pwa-install]')?[install]:s.includes('data-pwa-installed]')?[badge]:s.includes('data-pwa-update]')?[update]:[close],addEventListener:(k,f)=>docEvents[k]=f}});
 let earlyPrompted=0;if(early)ctx.window.pcStudioPrompt={prompt:async()=>earlyPrompted++,userChoice:Promise.resolve({outcome:'dismissed'})};
 vm.runInContext(read('piccatchy-pwa.js'),ctx);await new Promise(resolve=>setImmediate(resolve));
 assert.equal(registered[0],'/studio-app/piccatchy-sw.js');assert.equal(registered[1].scope,'/studio-app/');assert.equal(registered[1].updateViaCache,'none');assert.equal(update.hidden,true);assert.equal(badge.hidden,true);
 install.handlers.click();assert.equal(dialog.open,true);if(early){assert.equal($('pc-pwa-native').hidden,false);await $('pc-pwa-native').handlers.click();assert.equal(earlyPrompted,1);assert.equal(ctx.window.pcStudioPrompt,null);assert.equal($('pc-pwa-native').hidden,true);}else{assert.equal($('pc-pwa-native').hidden,true);assert.match($('pc-pwa-status').textContent,/browser menu/);}
 let prevented=false,prompted=0;events.beforeinstallprompt({preventDefault:()=>prevented=true,prompt:async()=>prompted++,userChoice:Promise.resolve({outcome:'dismissed'})});assert.equal(prevented,true);assert.equal($('pc-pwa-native').hidden,false);
 await $('pc-pwa-native').handlers.click();assert.equal(prompted,1);assert.match($('pc-pwa-status').textContent,/cancelled/);assert.equal($('pc-pwa-native').hidden,true);
 close.handlers.click();assert.equal(dialog.open,false);assert.equal(install.focused,true);
 events.beforeinstallprompt({preventDefault(){},prompt:async()=>events.appinstalled(),userChoice:Promise.resolve({outcome:'accepted'})});install.handlers.click();await $('pc-pwa-native').handlers.click();assert.equal(install.hidden,true);assert.match($('pc-pwa-status').textContent,/Installed/);
 mode.matches=true;mediaEvents.change();assert.equal(badge.hidden,false);
 const installing={state:'installing',addEventListener(k,f){this[k]=f}};reg.installing=installing;reg.updatefound();reg.waiting={postMessage:v=>posted=v};installing.state='installed';installing.statechange();assert.equal(update.hidden,false);
 workerEvents.controllerchange();assert.equal(reloads,0);update.handlers.click();assert.equal($('pc-pwa-update-view').hidden,false);$('pc-pwa-confirm-update').handlers.click();assert.equal(posted.type,'PIC_CATCHY_ACTIVATE_UPDATE');workerEvents.controllerchange();assert.equal(reloads,1);
 console.log('PASS PWA UI: native prompt, cancel/installed states, manual instructions, focus restoration and explicitly approved update reload');
}
async function releaseUI(){
 const nodes=new Map(),events={},docEvents={},intervals={},store=new Map();let reloads=0,clock=1000,reason='',confirmed=false,online=true,release='aaaaaaaaaaaaaaaa';
 function el(){return {hidden:false,disabled:false,open:false,textContent:'',handlers:{},addEventListener(k,f){this.handlers[k]=f;},showModal(){this.open=true;},close(){this.open=false;this.handlers.close?.();},focus(){},replaceChildren(){},append(){}};}
 const $=id=>{if(!nodes.has(id))nodes.set(id,el());return nodes.get(id)},update=el(),auto=$('pc-pwa-auto');
 const storage={getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)};
 const reg={waiting:null,installing:null,addEventListener(){},update:async()=>{}};
 const nav={get onLine(){return online},serviceWorker:{register:async()=>reg,addEventListener:(k,f)=>events[k]=f}};
 const ctx=vm.createContext({URL,URLSearchParams,AbortSignal,Date:class extends Date{static now(){return clock}},setTimeout:()=>{},setInterval:(f,ms)=>intervals[ms]=f,localStorage:storage,sessionStorage:storage,
 location:{origin,pathname:'/studio-app/',protocol:'https:',href:origin+'/studio-app/',search:'',hash:'',reload:()=>reloads++,assign(){}},history:{replaceState(){}},window:{isSecureContext:true,matchMedia:()=>({matches:false}),addEventListener:(k,f)=>events[k]=f,piccatchyUpdateBlockReason:()=>reason,confirm:()=>confirmed},
 navigator:nav,fetch:async()=>({ok:true,json:async()=>({id:release,version:release,changes:['Example']})}),document:{hidden:false,querySelector:()=>({content:'aaaaaaaaaaaaaaaa'}),createElement:el,getElementById:$,querySelectorAll:s=>s==='[data-pwa-update]'?[update]:[],addEventListener:(k,f)=>docEvents[k]=f}});
 vm.runInContext(read('piccatchy-pwa.js'),ctx);const tick=()=>new Promise(r=>setImmediate(r));await tick();
 assert.equal(auto.checked,false);assert.equal(update.hidden,true);
 release='bbbbbbbbbbbbbbbb';await $('pc-pwa-check').handlers.click();await tick();assert.equal(update.hidden,false);
 clock+=20000;intervals[3000]();assert.equal(reloads,0,'manual default');
 update.handlers.click();reason='Photos are uploading';$('pc-pwa-confirm-update').handlers.click();assert.equal(reloads,0);assert.match($('pc-pwa-update-status').textContent,/uploading/);
 $('pc-pwa-dialog').close();auto.checked=true;auto.handlers.change();assert.equal(store.get('piccatchy-auto-update-v1'),'1');
 interval();clock+=20000;interval();assert.equal(reloads,0,'busy blocks auto');
 reason='';online=false;interval();clock+=20000;interval();assert.equal(reloads,0,'offline blocks auto');
 online=true;docEvents.input({isTrusted:true,target:{matches:()=>true}});interval();clock+=20000;interval();assert.equal(reloads,0,'edits block auto');
 update.handlers.click();$('pc-pwa-confirm-update').handlers.click();assert.equal(reloads,0,'manual requires edit consent');$('pc-pwa-dialog').close();
 confirmed=true;$('pc-pwa-resume').handlers.click();interval();clock+=16000;interval();assert.equal(reloads,1,'idle auto updates even without a changed worker');
 assert.equal(store.get('piccatchy-pending-update-v1'),release);events.controllerchange();assert.equal(reloads,1,'other client controller change never reloads');
 function interval(){intervals[3000]();}
 console.log('PASS release-aware PWA updates: manual default, version-only update, busy/offline/edit safety, opt-in idle auto reload and no unsolicited controller reload');
}
(async()=>{await assets();await worker();await ui();await ui(true);await releaseUI();process.exit(0);})().catch(e=>{console.error(e);process.exit(1)});
