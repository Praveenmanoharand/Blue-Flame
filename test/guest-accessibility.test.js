'use strict';
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const html=fs.readFileSync(require('node:path').join(__dirname,'../public/vowlens.html'),'utf8');
// Exercise the actual refresh controller: notifications are capability-wide,
// not based on the currently loaded page, and hidden-tab races cannot consume a revision.
async function liveNotificationTest(){
 const notices=[],connection={hidden:true},document={hidden:false,body:{dataset:{s:'res'}}};
 let hideOnMatch=true,matchCalls=0;
 const c=vm.createContext({document,liveBusy:false,fnBusy:false,busy:false,downloadPlan:null,fnRequest:0,DESC:[0],TOKEN:'event',TICKET:'old',matchedTotal:2,lastRev:1,fnSel:'',GUEST_PAGE:1,photos:[{id:'a'}],sel:new Set([0]),fav:new Set([0]),FN_COUNTS:{},FN_TOTAL:2,nextOffset:null,
  $:id=>id==='lb'?{classList:{contains:()=>false}}:connection,asPhoto:x=>x,pageState:r=>{c.matchedTotal=r.matchedTotal;},grid:()=>{},upd:()=>{},toast:n=>notices.push(n),T:(key,args)=>args?.n,confetti:()=>{},
  gapi:async(method,path,body)=>{if(method==='GET')return {rev:2};matchCalls++;assert.equal(body.previousK,'old');if(hideOnMatch)document.hidden=true;return {k:'new',rev:2,photos:[{id:'a'}],matchedTotal:3,total:3,newMatches:1,newIds:[],nextOffset:1};}});
 const start=html.indexOf('async function liveRefresh()'),end=html.indexOf('async function stampWatermark',start);assert.ok(start>=0&&end>start);vm.runInContext(html.slice(start,end),c);
 await c.liveRefresh();assert.equal(c.lastRev,1);assert.equal(c.TICKET,'old');assert.equal(notices.length,0);
 document.hidden=false;hideOnMatch=false;await c.liveRefresh();assert.equal(c.lastRev,2);assert.equal(c.TICKET,'new');assert.deepEqual(notices,[1]);assert.equal(c.photos[0].isNew,false);assert.ok(c.sel.has(0)&&c.fav.has(0));
 await c.liveRefresh();assert.equal(matchCalls,2);assert.deepEqual(notices,[1]);
 console.log('PASS live notification controller: hidden-tab race, off-page match count, preserved selection and no duplicate notice.');
}
liveNotificationTest().catch(e=>{console.error(e);process.exitCode=1;});
const guestInitStart=html.indexOf('const GUEST_DEMO='),guestInitEnd=html.indexOf('const DEMO_MATCHES=',guestInitStart);
assert.ok(guestInitStart>=0&&guestInitEnd>guestInitStart);
function guestInit(protocol,search,config){return vm.runInNewContext(html.slice(guestInitStart,guestInitEnd)+'\n;({demo:GUEST_DEMO,event:EVENT,contact:CONTACT})',{location:{protocol,search},URLSearchParams,localStorage:{getItem:()=>JSON.stringify(config)}})}
const staleGuestConfig={event:{name:'Stale event',date:'Yesterday'},contact:{name:'Stale contact'}};
for(const [protocol,search] of [['https:',''],['http:','?x=1']]){const s=guestInit(protocol,search,staleGuestConfig);assert.equal(s.event.name,'Guest photos');assert.equal(s.event.date,'');assert.equal(s.contact.name,'')}
for(const [protocol,search] of [['https:','?demo=1'],['file:','']]){const s=guestInit(protocol,search,staleGuestConfig);assert.equal(s.event.name,'Stale event');assert.equal(s.contact.name,'Stale contact')}
assert.equal(guestInit('https:','?demo=1',null).event.name,'Priya & Arun Wedding');
const lines=html.split('\n').filter(x=>/^const I=|^I.ta=|^Object.assign\(I.en|^Object.assign\(I.ta/.test(x));
const ctx=vm.createContext({});vm.runInContext(lines.join('\n')+'\nthis.dict=I',ctx);
for(const k of Object.keys(ctx.dict.en)){assert.ok(ctx.dict.ta[k],'Missing Tamil key '+k);assert.deepEqual((ctx.dict.ta[k].match(/\{\w+\}/g)||[]).sort(),(ctx.dict.en[k].match(/\{\w+\}/g)||[]).sort(),'Placeholder mismatch '+k);}
for(const match of html.matchAll(/data-(?:aria-)?i="([\w]+)"/g))assert.ok(ctx.dict.en[match[1]]&&ctx.dict.ta[match[1]],'Untranslated control '+match[1]);
const start=html.indexOf('function liftLowLightPixels('),end=html.indexOf('async function faceCode',start);
vm.runInContext(html.slice(start,end),ctx);
const dark=new Uint8ClampedArray([18,20,22,255,0,0,0,128,255,255,255,64]);ctx.dark=dark;vm.runInContext('liftLowLightPixels(dark)',ctx);assert.ok(dark[0]>18&&dark[1]>20&&dark[2]>22);assert.equal(dark[3],255);assert.equal(dark[7],128);assert.equal(dark[8],255);
assert.match(html,/aria-labelledby="lbN" aria-hidden="true" inert/);
// Empty-state retry buttons must not inherit a 130px vertical flex basis.
assert.match(html,/\.none \.cb\{flex-direction:row;align-items:center\}/);
assert.match(html,/#retry,#bootRetry\{flex:0 1 auto;width:100%;max-width:220px;min-height:48px;padding:12px 20px\}/);
// Download dock has independent rows, accessible native selects and safe spacing.
assert.match(html,/<div class="bar" id="bar"><div class="quality-row" id="qualityRow" hidden><label for="guestQuality" data-i="qualityTitle"/);
assert.match(html,/<div class="select-shell language-select"><select id="guestLang" aria-label="Language"/);
assert.match(html,/\.bar\{[^}]*display:grid;grid-template-columns:minmax\(0,1fr\) minmax\(0,1.28fr\)/);
assert.match(html,/\.quality-row\{grid-column:1\/-1;/);
assert.match(html,/\.bar \.gb:disabled\{opacity:1;color:var\(--control-muted\)/);
assert.match(html,/\$\("qualityRow"\)\.hidden=!LIVE;\$\("guestQuality"\)\.hidden=!LIVE/);
assert.match(html,/--guest-dock-space",\(dock.offsetHeight\+28\)/);
assert.match(html,/\.ph.ld:not\(\.failed\)\{min-height:0\}/);
assert.doesNotMatch(html,/<select id="(?:guestLang|guestQuality)"[^>]*style=/);
// Disabling Tamil heading animation must not leave the reveal at opacity zero.
const tamilHeading=html.match(/html\[lang=ta\] h1\{([^}]*animation:none[^}]*)\}/)?.[1]||'';
assert.match(tamilHeading,/opacity:1/);
assert.match(tamilHeading,/transform:none/);
assert.match(tamilHeading,/-webkit-text-fill-color:var\(--ink\)/);
assert.match(html,/#dt:empty\{display:none\}/);
assert.match(html,/\$\("dt"\)\.textContent=String\(EVENT.date\|\|""\)\.trim\(\)/);
assert.ok(ctx.dict.ta.h1.trim());
const urlStart=html.indexOf('function safeContactUrl('),urlEnd=html.indexOf('function contactHTML(',urlStart);
const urlContext=vm.createContext({URL});vm.runInContext(html.slice(urlStart,urlEnd),urlContext);
for(const bad of ['javascript:alert(1)','JaVaScRiPt:alert(1)','data:text/html,test','https://user:pass@example.com'])assert.equal(vm.runInContext('safeContactUrl('+JSON.stringify(bad)+')',urlContext),'');
assert.equal(vm.runInContext('safeContactUrl("example.com")',urlContext),'https://example.com/');
assert.match(html,/const GUEST_PAGE=24;/);
// Exercise the real accessibility controller with a small DOM model.
let active,handler;const nodes=new Map();
const node=(id,cls=[])=>{const classes=new Set(cls);return {id,inert:false,isConnected:true,attrs:{},classList:{contains:x=>classes.has(x),add:x=>classes.add(x),remove:x=>classes.delete(x)},setAttribute(k,v){this.attrs[k]=v},querySelector(){return null},querySelectorAll(){return this.items||[]},getClientRects(){return [1]},focus(){active=this},closest(){return this.inert?this:null},contains(x){return this.items?.includes(x)||x===this}}};
for(const id of ['s_home','s_cam','s_scan','s_res','lb','fbw','bar','top','lbX','stars','rating','next','photo'])nodes.set(id,node(id,id==='bar'?['on']:[]));
nodes.get('stars').firstElementChild=nodes.get('rating');nodes.get('lb').items=[nodes.get('lbX'),nodes.get('next')];nodes.get('fbw').items=[nodes.get('rating')];
const body={dataset:{s:'res'}};active=nodes.get('photo');
const doc={body,get activeElement(){return active},querySelectorAll:k=>k==='.scr'?['s_home','s_cam','s_scan','s_res'].map(id=>nodes.get(id)):[],querySelector:()=>nodes.get('top'),addEventListener:(type,fn)=>{if(type==='keydown')handler=fn}};
const a=html.indexOf('let guestModal=null'),b=html.indexOf('const guestA11yObserver',a),ui=vm.createContext({$:id=>nodes.get(id),document:doc});vm.runInContext(html.slice(a,b),ui);
const sync=()=>vm.runInContext('syncGuestAccessibility()',ui);sync();assert.equal(nodes.get('s_home').inert,true);assert.equal(nodes.get('s_res').inert,false);
nodes.get('lb').classList.add('on');sync();assert.equal(nodes.get('s_res').inert,true);assert.equal(active,nodes.get('lbX'));active=nodes.get('next');let prevented=false;handler({key:'Tab',preventDefault(){prevented=true}});assert.ok(prevented);assert.equal(active,nodes.get('lbX'));
nodes.get('lb').classList.remove('on');sync();assert.equal(active,nodes.get('photo'));assert.equal(nodes.get('s_res').inert,false);
console.log('PASS all guest dictionary control keys and placeholders, synthetic low-light luminance fallback, modal isolation, focus trap and restoration.');

// Simulate image loading deterministically, including fast swipe, cached neighbor,
// slow-network opt-out and expiry. No real guest photos or credentials are used.
{
 const timers=new Map(),requests=[],images=[],els=new Map();let activeImg,seq=0,now=10000,updates=0;
 const cls=()=>{const c=new Set();return {add:x=>c.add(x),remove:x=>c.delete(x),contains:x=>c.has(x),toggle(x,v){v?c.add(x):c.delete(x)}}};
 function el(id){return {id,hidden:false,textContent:'',dataset:{},classList:cls(),removeAttribute(k){delete this[k]},children:[]};}
 class FakeImage{constructor(){this.classList=cls();this.hidden=false;this._src='';images.push(this)}set src(v){this._src=v;requests.push(v)}get src(){return this._src}removeAttribute(k){if(k==='src')this._src='';else delete this[k]}replaceWith(n){activeImg=n}}
 for(const id of ['lb','lbi','lbPreviewStatus','lbPreviewMessage','lbPreviewRetry','grid'])els.set(id,el(id));activeImg=new FakeImage();activeImg.id='lbImg';
 const photos=Array.from({length:5},(_,i)=>({id:String(i),url:'/thumb/'+i,view:'/view/'+i,full:'/original/'+i}));els.get('grid').children=photos.map(p=>({dataset:{url:p.url},firstElementChild:{complete:true,naturalWidth:480,naturalHeight:320,src:p.url}}));
 const network={saveData:false,effectiveType:'4g'},document={hidden:false,addEventListener(){},createElement(){return {getContext:()=>({drawImage(){}}),toDataURL:()=> 'data:image/jpeg;base64,THUMB'}}};
 const context=vm.createContext({I:{en:{},ta:{}},LIVE:true,EVENT:{watermark:true},previewExpiresAt:90000,photos,cur:0,fnBusy:false,T:k=>k,wmLabel:()=>'',upd:()=>updates++,$:id=>id==='lbImg'?activeImg:els.get(id),Image:FakeImage,Date:{now:()=>now},navigator:{connection:network},document,history:{state:null,pushState(s){this.state=s},back(){}},addEventListener(){},setTimeout(fn,ms){timers.set(++seq,{fn,ms});return seq},clearTimeout:id=>timers.delete(id)});
 const start=html.indexOf('Object.assign(I.en,{previewLoading:'),end=html.indexOf('/* ============ events ============ */',start);vm.runInContext(html.slice(start,end),context);const run=x=>vm.runInContext(x,context);const pending=url=>images.findLast(i=>i.src===url&&i.onload);const flush=ms=>{for(const [id,t] of [...timers])if(t.ms===ms){timers.delete(id);t.fn()}};
 run('openLb(0)');assert.equal(activeImg.src,'data:image/jpeg;base64,THUMB','display loaded thumbnail immediately');assert.ok(els.get('lbPreviewStatus').hidden===false);const first=pending('/view/0');assert.ok(first);first.onload();assert.equal(activeImg,first);assert.equal(els.get('lbPreviewStatus').hidden,true);flush(150);const next=pending('/view/1');assert.ok(next);assert.equal(next.fetchPriority,'low');next.onload();const before=requests.filter(x=>x.startsWith('/view/')).length;run('step(1)');assert.equal(activeImg,next,'next uses preloaded decoded image');assert.equal(requests.filter(x=>x.startsWith('/view/')).length,before,'no repeat request for preloaded navigation');run('step(-1)');assert.equal(activeImg,first,'previous reuses decoded image');run('step(1);step(1)');const old=pending('/view/2');assert.ok(old);const late=old.onload;run('step(1)');const current=pending('/view/3');late();assert.notEqual(activeImg,old,'late result must not replace the current image');current.onload();assert.equal(activeImg,current);assert.ok(run('lbPreviews.size')<=3);assert.ok(requests.every(x=>!x.startsWith('/original/')),'lightbox never requests full original');
 network.saveData=true;run('releaseLightbox();openLb(0)');pending('/view/0').onload();const prefBefore=requests.length;flush(150);assert.equal(requests.length,prefBefore,'data saver avoids speculative image loads');run('releaseLightbox()');assert.equal(run('lbPreviews.size'),0);assert.equal(activeImg.src,'');now=100000;run('openLb(1)');assert.equal(activeImg.src,'');assert.equal(els.get('lbPreviewMessage').textContent,'previewExpired');assert.ok(updates>0);
 console.log('PASS lightbox: instant thumbnail, preloaded next/previous with no repeat preview request, stale load isolation, bounded memory, data saver, expiry, no original fetch.');
}

// Camera overlay must retain readable text on any video background, including
// pending permission, low light, good light, and permission denied states.
{
 const css=html.match(/<style id="piccatchy-camera-contrast">([\s\S]*?)<\/style>/)?.[1]||'';
 assert.match(css,/#s_cam #hint\{background:#FFFDFB;color:#2D2A26/);
 assert.match(css,/#s_cam #hint::before,#s_cam #hint::after\{display:none\}/);
 assert.match(css,/#s_cam #hint:empty\{display:none\}/);
 assert.match(css,/#s_cam #deny\{background:#FFFDFB;color:#2D2A26/);
 assert.match(html,/id="hint" role="status" aria-live="polite" aria-atomic="true"/);
 async function checkCameraHint(){
  let text='',writes=0,brightness=200,tick,resolveCamera,rejectCamera,lang='en',stopped=0,screen;
  const els={hint:{hidden:true,get textContent(){return text},set textContent(v){writes++;text=v}},deny:{hidden:true},vid:{readyState:2,srcObject:null,play:async()=>{}}};
  const cam=()=>new Promise((resolve,reject)=>{resolveCamera=resolve;rejectCamera=reject;});
  const env=vm.createContext({$:id=>els[id],T:k=>ctx.dict[lang][k],I:ctx.dict,go:s=>{screen=s},toast(){},window:{isSecureContext:true},navigator:{mediaDevices:{getUserMedia:cam}},document:{createElement:()=>({getContext:()=>({drawImage(){},getImageData:()=>({data:new Uint8ClampedArray(24*24*4).fill(brightness)})})})},setInterval:fn=>{tick=fn;return 1},clearInterval(){},stream:null,hT:null});
  vm.runInContext(html.slice(html.indexOf('let cameraRequest=0;'),html.indexOf('function capture(){')),env);
  const run=s=>vm.runInContext(s,env);
  const opening=run('openCam()');
  assert.equal(screen,'cam');assert.equal(els.hint.hidden,false);assert.equal(text,ctx.dict.en.h0,'guidance visible before permission resolves');
  resolveCamera({getTracks:()=>[{stop(){stopped++}}]});await opening;
  assert.equal(text,ctx.dict.en.h0);
  brightness=10;tick();assert.equal(text,ctx.dict.en.hd);
  const oldWrites=writes;tick();assert.equal(writes,oldWrites,'unchanged live status is not announced repeatedly');
  lang='ta';tick();assert.equal(text,ctx.dict.ta.hd);
  brightness=200;tick();assert.equal(text,ctx.dict.ta.h0);
  const denied=run('openCam()');rejectCamera(Object.assign(new Error('denied'),{name:'NotAllowedError'}));await denied;
  assert.equal(els.hint.hidden,true);assert.equal(els.deny.hidden,false);assert.ok(stopped>0);
  console.log('PASS camera guidance: explicit contrast, permission pending, low/good light, Tamil, no duplicate status, denial fallback.');
 }
 checkCameraHint().catch(err=>{console.error(err);process.exitCode=1;});
}

// Exercise the real download retry function without a browser, network or
// multi-second timers. A busy queue must not synchronize every guest retry.
(async()=>{
 const start=html.indexOf('async function fetchDownload('),end=html.indexOf('async function liveDl(',start);assert.ok(start>=0&&end>start);
 const source=html.slice(start,end)+'\nfetchDownload';
 const fake=(status,retry=0)=>new Response(status===200?'photo':JSON.stringify({error:'fixture'}),{status,headers:{'Retry-After':String(retry)}});
 async function run(responses){let calls=0;const waits=[];const math=Object.create(Math);math.random=()=>.5;
  const fn=vm.runInNewContext(source,{T:k=>k,AbortController,Uint8Array,Math:math,fetch:async()=>responses[calls++],setTimeout:(f,ms)=>{if(ms!==90000){waits.push(ms);queueMicrotask(f);}return 1;},clearTimeout(){}});
  let result,error;try{result=await fn('/fixture');}catch(e){error=e;}return {calls,waits,result,error};
 }
 const ok=await run([fake(503,3),fake(503,3),fake(200)]);assert.equal(ok.calls,3);assert.deepEqual(ok.waits,[3250,3250]);assert.equal(await ok.result.text(),'photo');
 const forbidden=await run([fake(403)]);assert.equal(forbidden.calls,1);assert.equal(forbidden.error.status,403);assert.deepEqual(forbidden.waits,[]);
 const long=await run([fake(429,60)]);assert.equal(long.calls,1);assert.equal(long.error.status,429);assert.deepEqual(long.waits,[]);
 const exhausted=await run([fake(503,3),fake(503,3),fake(503,3)]);assert.equal(exhausted.calls,3);assert.equal(exhausted.error.status,503);
 console.log('PASS download retry: Retry-After honored, jittered waits, bounded attempts, no retry on privacy denial or long cooldown.');
})().catch(err=>{console.error(err);process.exitCode=1;});
