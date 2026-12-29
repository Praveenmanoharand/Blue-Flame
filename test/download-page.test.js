'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),os=require('node:os');
for(const k of ['DATABASE_URL','S3_BUCKET','VERCEL','APP_MODE'])delete process.env[k];
Object.assign(process.env,{DATA_DIR:fs.mkdtempSync(path.join(os.tmpdir(),'pc-download-')),ADMIN_EMAIL:'download@test.invalid',ADMIN_PASSWORD:'download-test-password'});
const origin='http://localhost',fetch=require('./offline-transport').createTransport(require('../server').handle);
const script=fs.readFileSync(path.join(__dirname,'../public/piccatchy-download.js'),'utf8');
async function routes(){
 for(const route of ['/admin/download','/admin/download/','/studio-app/install']){
  const r=await fetch(origin+route),h=await r.text();assert.equal(r.status,200);if(route.startsWith("/studio-app/"))assert.match(h,/rel="manifest" href="\/piccatchy.webmanifest"/);else assert.doesNotMatch(h,/rel="manifest"/);assert.match(h,/id="go"/);assert.match(h,/piccatchy-download.js/);assert.doesNotMatch(h,/\?preview|window\.bip/);
 }
 const normal=await fetch(origin+'/admin/download'),app=await fetch(origin+'/studio-app/install');assert.notEqual(normal.headers.get('etag'),app.headers.get('etag'));assert.doesNotMatch(await normal.text(),/rel="manifest"/);assert.match(await app.text(),/rel="manifest"/);const js=await fetch(origin+'/piccatchy-download.js');assert.equal(js.status,200);assert.equal(js.headers.get('cache-control'),'no-cache');
 const alias=await fetch(origin+'/download');assert.equal(alias.status,302);assert.equal(alias.headers.get('location'),'/admin/download');
 assert.match(await(await fetch(origin+'/admin')).text(),/href="\/admin\/download" data-pwa-download/);
 process.env.APP_MODE='guest';delete require.cache[require.resolve('../server')];const guest=require('./offline-transport').createTransport(require('../server').handle);
 for(const r of ['/download','/admin/download','/studio-app/install','/piccatchy-download.html','/piccatchy-download.js'])assert.equal((await guest(origin+r)).status,404);
}
function harness(platform='Windows',ua='Windows',standalone=false,secure=true,pathname='/studio-app/install',relatedApps){
 const nodes=new Map(),events={},assigned=[],calls=[];
 const node=()=>({textContent:'',disabled:false,hidden:true,open:false,handlers:{},dataset:{},children:[],classList:{add(){},toggle(){}},style:{setProperty(){},removeProperty(){}},setAttribute(k,v){this[k]=v},addEventListener(k,f){this.handlers[k]=f},replaceChildren(...a){this.children=a},focus(){this.focused=true},scrollIntoView(){this.scrolled=true},showModal(){this.open=true},close(){this.open=false;this.handlers.close?.()}});
 const $=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id)};
 const buttons=['win','mac'].map(k=>Object.assign(node(),{dataset:{k}}));
 $('tabs').querySelectorAll=()=>buttons;
 const window={isSecureContext:secure,pcDownloadPrompt:null};
 const mode={matches:standalone,addEventListener(){}};
 const ctx=vm.createContext({window,navigator:{userAgent:ua,platform,maxTouchPoints:0,...(relatedApps?{getInstalledRelatedApps:relatedApps}:{}),serviceWorker:{register:async(...a)=>calls.push(a)}},location:{origin:'https://localhost',pathname,protocol:secure?'https:':'http:',assign:x=>assigned.push(x)},matchMedia:q=>q.includes('display-mode')?mode:{matches:false},addEventListener:(k,f)=>events[k]=f,document:{getElementById:$,createElement:node,querySelectorAll:()=>[]},console});
 vm.runInContext(script,ctx);
 return {window,events,$,buttons,assigned,calls,click:()=>$('go').handlers.click()};
}
(async()=>{
 await routes();
 const browserGuide=harness('Windows','Windows',false,true,'/admin/download');assert.equal(browserGuide.calls.length,0);browserGuide.events.appinstalled();assert.equal(browserGuide.$('ov').open,false);await browserGuide.click();assert.deepEqual(browserGuide.assigned,['/studio-app/install']);
 const oldApp=harness('Windows','Windows',true,true,'/admin/download');assert.equal(oldApp.calls.length,0);await oldApp.click();assert.deepEqual(oldApp.assigned,['/studio-app/install']);
 const w=harness();assert.equal(w.calls[0][0],'/studio-app/piccatchy-sw.js');assert.equal(w.calls[0][1].scope,'/studio-app/');assert.match(w.$('go').textContent,/Windows/);
 await w.click();assert.equal(w.$('guide').scrolled,true);assert.match(w.$('msg').textContent,/browser installation steps/);assert.equal(w.$('ov').open,false);
 w.buttons[1].handlers.click();assert.equal(w.buttons[1]['aria-pressed'],'true');assert.match(w.$('go').textContent,/MacBook/);await w.click();assert.match(w.$('msg').textContent,/on your MacBook/);
 w.buttons[0].handlers.click();let prompts=0;
 w.window.pcDownloadPrompt={prompt:async()=>prompts++,userChoice:Promise.resolve({outcome:'dismissed'})};w.events.pcdownloadready();await w.click();assert.equal(prompts,1);assert.match(w.$('msg').textContent,/cancelled/);assert.equal(w.$('ov').open,false);
 w.window.pcDownloadPrompt={prompt:async()=>prompts++,userChoice:Promise.resolve({outcome:'accepted'})};await w.click();assert.match(w.$('msg').textContent,/accepted/);assert.equal(w.$('ov').open,false);w.events.appinstalled();assert.equal(w.$('ov').open,true);assert.match(w.$('ot').textContent,/installed/);w.$('ox').handlers.click();assert.equal(w.$('ov').hidden,true);assert.equal(w.$('go').focused,true);await w.click();assert.deepEqual(w.assigned,['/studio-app/#/app/overview']);
 const detected=harness('Windows','Windows',false,true,'/studio-app/install',async()=>[{platform:'webapp',id:'https://localhost/admin'}]);await new Promise(r=>setImmediate(r));assert.match(detected.$('go').textContent,/Open studio dashboard/);assert.match(detected.$('msg').textContent,/already installed/);await detected.click();assert.deepEqual(detected.assigned,['/studio-app/#/app/overview']);assert.equal(detected.$('ov').open,false);
 detected.window.pcDownloadPrompt={prompt:async()=>{},userChoice:Promise.resolve({outcome:'dismissed'})};detected.events.pcdownloadready();assert.match(detected.$('go').textContent,/Install for Windows/);
 const wrong=harness('Windows','Windows',false,true,'/studio-app/install',async()=>[{platform:'webapp',id:'https://other.invalid/admin'}]);await new Promise(r=>setImmediate(r));assert.match(wrong.$('go').textContent,/setup options/);
 const rejected=harness('Windows','Windows',false,true,'/studio-app/install',async()=>{throw Error('unsupported')});await new Promise(r=>setImmediate(r));await rejected.click();assert.match(rejected.$('msg').textContent,/browser installation steps/);
 let queries=0;const outside=harness('Windows','Windows',false,true,'/admin/download',async()=>{queries++;return []});await new Promise(r=>setImmediate(r));assert.equal(queries,0);
 const mac=harness('MacIntel','Macintosh');assert.match(mac.$('go').textContent,/MacBook/);await mac.click();assert.match(mac.$('steps').children[1].textContent,/Add to Dock/);
 const mobile=harness('Android','Android');await mobile.click();assert.deepEqual(mobile.assigned,['/admin#/app/overview']);
 const insecure=harness('Windows','Windows',false,false);await insecure.click();assert.match(insecure.$('msg').textContent,/HTTPS/);assert.equal(insecure.calls.length,0);
 const installed=harness('Windows','Windows',true);await installed.click();assert.deepEqual(installed.assigned,['/studio-app/#/app/overview']);
 console.log('PASS desktop installation page: scoped routes and guest isolation, Windows/Mac guide, real prompt, cancellation, accepted vs confirmed, focus, mobile and insecure fallback.');
 process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
