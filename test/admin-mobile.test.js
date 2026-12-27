'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const html=fs.readFileSync(path.join(__dirname,'../public/blueflame-admin.html'),'utf8');
const sidebar=html.match(/<aside[^>]+id="side"[\s\S]*?<\/aside>/)[0];
assert.deepEqual([...sidebar.matchAll(/data-v="(\w+)"/g)].map(m=>m[1]),['overview','events','proofing','photos','connect','qr','guest','downloads','mod','settings','billing','help']);
const nav=html.match(/<nav[^>]+id="mobileNav"[\s\S]*?<\/nav>/)[0];
const views=[...nav.matchAll(/data-go="(\w+)" data-mobile-view="\1"/g)].map(m=>m[1]);
assert.deepEqual(views,['overview','events','photos','qr']);
for(const width of [980,600,360])assert.match(html,new RegExp('@media\\(max-width:'+width+'px\\)'));
assert.match(html,/viewport-fit=cover/);assert.match(html,/id="vt" tabindex="-1"/);
const classList=()=>{const s=new Set();return {contains:k=>s.has(k),add:k=>s.add(k),remove:k=>s.delete(k),toggle(k,v){if(v)s.add(k);else s.delete(k)}}};
const document={body:{classList:classList(),dataset:{r:'app'}},activeElement:null,addEventListener(k,f){this[k]=f},querySelectorAll(){return buttons}};
function node(){return {attrs:{},classList:classList(),dataset:{},inert:false,setAttribute(k,v){this.attrs[k]=v},removeAttribute(k){delete this.attrs[k]},addEventListener(k,f){this[k]=f},focus(){document.activeElement=this},getClientRects(){return [1]}}}
const buttons=views.map(view=>Object.assign(node(),{dataset:{mobileView:view}})),nodes=new Map(),$=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id)};
const last=node();$('side').querySelectorAll=()=>[$('mobileMenuClose'),last];
const media={matches:true,addEventListener(k,f){this[k]=f}};
const ctx=vm.createContext({$,document,window:{matchMedia:q=>{assert.equal(q,'(max-width: 720px), (max-width: 980px) and (pointer: coarse), (max-width: 980px) and (pointer: none)');return media}}});
const start=html.indexOf('/* Mobile navigation uses'),end=html.indexOf('function route(){',start);
assert.ok(start>=0&&end>start);vm.runInContext(html.slice(start,end),ctx);
const open=()=>document.body.classList.contains('mobile-menu-open');
const state=expected=>{assert.equal(open(),expected);assert.equal($('mobileMore').attrs['aria-expanded'],String(expected));assert.equal($('mainContent').inert,expected);assert.equal($('mobileNav').inert,expected);assert.equal($('side').attrs['aria-modal'],expected?'true':undefined)};
$('mobileMore').click();state(true);assert.equal(document.activeElement,$('mobileMenuClose'));
function key(k,shiftKey=false){let prevented=false;document.keydown({key:k,shiftKey,preventDefault(){prevented=true},stopImmediatePropagation(){}});assert.ok(prevented)}
key('Tab',true);assert.equal(document.activeElement,last);key('Tab');assert.equal(document.activeElement,$('mobileMenuClose'));
key('Escape');state(false);assert.equal(document.activeElement,$('mobileMore'));
$('mobileMore').click();$('mobileMenuBackdrop').click();state(false);
$('mobileMore').click();$('mobileMenuClose').click();state(false);
$('mobileMore').click();media.matches=false;media.change();state(false);$('mobileMore').click();state(false);
media.matches=true;document.body.dataset.r='login';$('mobileMore').click();state(false);
document.body.dataset.r='app';$('mobileMore').click();assert.equal(vm.runInContext('closeMobileMenu(false)',ctx),true);state(false);
$('mainContent').inert=true;assert.equal(vm.runInContext('closeMobileMenu(false)',ctx),false);assert.equal($('mainContent').inert,true);$('mainContent').inert=false;
for(const view of [...views,'settings','connect','billing','downloads','proofing']){vm.runInContext('syncMobileNav('+JSON.stringify(view)+')',ctx);for(const b of buttons){assert.equal(b.classList.contains('on'),b.dataset.mobileView===view);assert.equal(b.attrs['aria-current'],b.dataset.mobileView===view?'page':undefined)}assert.equal($('mobileMore').classList.contains('on'),!views.includes(view))}
assert.match(html,/function route\(\)\{const mobileMenuWasOpen=closeMobileMenu\(false\)/);assert.match(html,/if\(mobileMenuWasOpen\)\$\("vt"\)\.focus/);
console.log('PASS mobile admin: 12 routes, five navigation items, active state, modal focus, Escape, backdrop, close, desktop resize and account-page guard.');

// The public landing page and all studio views share one SPA document.
// Hide both the WebGL flame and its CSS fallback, without changing other effects.
assert.match(html,/body\[data-r=app\] #flame\{visibility:hidden\}/);
assert.match(html,/body\[data-r=app\] \.aur\{display:none\}/);
assert.match(html,/\.aur\{[^}]*animation:sway 22s/);
assert.match(html,/\.ln,\.vl\{[^}]*animation:wv 7s/);
const flameCode=html.slice(html.indexOf('function initFlame(MX)'),html.indexOf('initFlame(1);')+'initFlame(1);'.length);
let draws=0,frame;
const canvas={style:{},clientWidth:1280,clientHeight:400,getContext:()=>gl};
const gl=new Proxy({getShaderParameter:()=>true,drawArrays(){draws++}},{get:(target,key)=>key in target?target[key]:(()=>({}))});
const flameDocument={body:{dataset:{r:'home'},classList:classList()},hidden:false,getElementById:id=>id==='flame'?canvas:null};
vm.runInNewContext(flameCode,{document:flameDocument,window:{flameHold:0},matchMedia:()=>({matches:false}),performance:{now:()=>0},addEventListener(){},requestAnimationFrame:cb=>{frame=cb},innerWidth:1280,innerHeight:800,scrollY:0});
assert.equal(draws,1);
frame(50);assert.equal(draws,2);assert.equal(canvas.style.opacity,1);
flameDocument.body.dataset.r='app';
for(const view of [...sidebar.matchAll(/data-v="(\w+)"/g)].map(m=>m[1])){
  flameDocument.body.dataset.v=view;
  frame(100+draws*50);
  assert.equal(draws,2,view+' must not render the flame');
  assert.equal(canvas.style.opacity,0);
}
flameDocument.body.dataset.r='home';frame(500);assert.equal(draws,3);assert.equal(canvas.style.opacity,1);
console.log('PASS flame: dashboard WebGL and fallback hidden, no dashboard redraws, landing animation resumes, liquid lettering retained.');
