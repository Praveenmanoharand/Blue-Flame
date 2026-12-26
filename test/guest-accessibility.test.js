'use strict';
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const html=fs.readFileSync(require('node:path').join(__dirname,'../public/vowlens.html'),'utf8');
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
