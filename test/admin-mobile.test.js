'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const html=fs.readFileSync(path.join(__dirname,'../public/blueflame-admin.html'),'utf8');
const sidebar=html.match(/<aside[^>]+id="side"[\s\S]*?<\/aside>/)[0];
assert.deepEqual([...sidebar.matchAll(/data-v="(\w+)"/g)].map(m=>m[1]),['overview','events','proofing','photos','connect','qr','guest','downloads','mod','settings','billing','help']);
for(const id of ['profile_trigger','side_profile_name','side_profile_update'])assert.ok(sidebar.includes('id="'+id+'"'),id+' should be in sidebar');
for(const id of ['plan_pill','hdtag','lo']){assert.ok(!sidebar.includes('id="'+id+'"'),id+' should not clutter sidebar');assert.equal(html.split('id="'+id+'"').length,2,id+' must stay available in account settings');}
assert.doesNotMatch(sidebar,/retention_bell|View website|side-utility/,'website and notifications belong only in the header');
assert.doesNotMatch(sidebar,/data-pwa-install|data-pwa-update/);
assert.match(html,/#side\.lg\{background:#fff!important/);
assert.match(sidebar,/<nav class="side-menu"[\s\S]*data-v="overview"[\s\S]*data-v="help"[\s\S]*<\/nav>\s*<section class="side-account"/);
assert.match(html,/#side\.lg\{[^\r\n]+overflow:hidden!important/);
assert.match(html,/\.side-menu\{[^\r\n]+overflow-y:auto[^\r\n]+overscroll-behavior:none/);
assert.match(html,/html:has\(body\[data-r=app\]\),body\[data-r=app\]\{overscroll-behavior-y:none\}/);
assert.match(html,/\.studio-header\.ah\.lg::before[^\r\n]+content:none!important/);
const header=html.slice(html.indexOf('<div class="ah lg soft studio-header">'),html.indexOf('<div id="pc-pwa-legacy"'));
assert.doesNotMatch(header,/profile_trigger|plan_pill|id="lo"/);
assert.match(header,/id="vt"[^>]*><\/h2><div class="studio-header-actions">[\s\S]*?class="header-utility header-website" href="\/admin#\/" target="_blank" rel="noopener"[\s\S]*?class="header-utility header-bell" id="retention_bell"/);
for(const id of ['retention_bell','header_notice_count'])assert.equal(html.split('id="'+id+'"').length,2,id+' must be unique');
assert.match(html,/\.studio-header-actions\{[^}]*margin-inline-start:auto/);
assert.match(html,/\.header-bell\{width:44px/);
assert.match(html,/\.header-bell \.header-notice-label\{[^}]*clip-path:inset\(50%\)/);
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
// The owner-provided admin design explicitly disables the decorative flame everywhere.
assert.match(html,/body\[data-r=app\] #flame\{visibility:hidden\}/);
assert.match(html,/body\[data-r=app\] \.aur\{display:none\}/);
assert.match(html,/\.aur\{[^}]*animation:sway 22s/);
assert.match(html,/\.ln,\.vl\{[^}]*animation:wv 7s/);
const flameCode=html.slice(html.indexOf('function initFlame(MX)'),html.indexOf('initFlame(1);')+'initFlame(1);'.length);
let draws=0,frame;
const canvas={style:{},clientWidth:1280,clientHeight:400,getContext:()=>gl};
const gl=new Proxy({getShaderParameter:()=>true,drawArrays(){draws++}},{get:(target,key)=>key in target?target[key]:(()=>({}))});
const flameDocument={body:{dataset:{r:'home'},classList:classList()},hidden:false,getElementById:id=>id==='flame'?canvas:null};
const flameContext=vm.createContext({document:flameDocument,window:{flameHold:0},matchMedia:()=>({matches:false}),performance:{now:()=>0},addEventListener(){},requestAnimationFrame:cb=>{frame=cb},innerWidth:1280,innerHeight:800,scrollY:0});
assert.match(html,/\.orb,\.aur,\.grain,#flame,\.spk\{display:none!important\}/);
for(const route of ['home','login','signup','pricing','app']){
  flameDocument.body.dataset.r=route;
  vm.runInContext(flameCode,flameContext);
  assert.equal(draws,0,route+' must not render the decorative flame');
  assert.equal(frame,undefined,route+' must not schedule decorative frames');
}
console.log('PASS flame: owner-provided static admin design preserved, no decorative WebGL draws or frame scheduling.');

// Auth forms must use the same accessible toggle and hide Edge's native reveal.
const authCss=html.match(/<style id="piccatchy-auth-password-fix">([\s\S]*?)<\/style>/)?.[1]||'';
assert.match(authCss,/#l_p::-ms-reveal,#s_p::-ms-reveal\{display:none!important\}/);
assert.match(authCss,/#l_p,#s_p\{padding-inline-end:88px!important\}/);
const authNodes=new Map();
for(const prefix of ['l','s']){
 authNodes.set(prefix+'_p',{type:'password',value:'synthetic-only'});
 authNodes.set(prefix+'_s',{attrs:{},setAttribute(k,v){this.attrs[k]=v}});
 assert.match(html,new RegExp('id="'+prefix+'_s" aria-controls="'+prefix+'_p" aria-pressed="false"'));
}
const authStart=html.indexOf('for(const prefix of ["l","s"]){'),authEnd=html.indexOf('function validateLoginFields()',authStart);
assert.ok(authStart>=0&&authEnd>authStart);
vm.runInContext(html.slice(authStart,authEnd),vm.createContext({$:id=>authNodes.get(id)}));
for(const prefix of ['l','s']){
 const input=authNodes.get(prefix+'_p'),button=authNodes.get(prefix+'_s');
 button.onclick();assert.equal(input.type,'text');assert.equal(button.textContent,'Hide');assert.equal(button.attrs['aria-pressed'],'true');
 button.onclick();assert.equal(input.type,'password');assert.equal(button.textContent,'Show');assert.equal(button.attrs['aria-pressed'],'false');assert.equal(input.value,'synthetic-only');
}
console.log('PASS signup and login: one toggle, reserved input space, show/hide, value preserved, accessible state.');

// Test the actual scheduler guard without a live event, or in a hidden tab.
const guardStart=html.indexOf('let flowFrame=0;'),guardEnd=html.indexOf('function frame(t)',guardStart);
assert.ok(guardStart>=0&&guardEnd>guardStart);
let frames=0;const flowContext=vm.createContext({paused:false,root:{offsetParent:{}},document:{hidden:false},app:true,pks:[],last:0,performance:{now:()=>0},requestAnimationFrame(){return ++frames;},frame(){}});
vm.runInContext(html.slice(guardStart,guardEnd),flowContext);
const wake=()=>vm.runInContext('wakeFlow()',flowContext);
wake();assert.equal(frames,0,'no idle app frames');
flowContext.pks.push({});flowContext.document.hidden=true;wake();assert.equal(frames,0,'no hidden app frames');
flowContext.document.hidden=false;flowContext.root.offsetParent=null;wake();assert.equal(frames,0,'no frames for hidden route');
flowContext.root.offsetParent={};wake();wake();assert.equal(frames,1,'one frame for visible activity, no duplicate schedule');
assert.match(html,/if\(!secs.length\)return;[\s\S]*?\$\("nxWall"\)\.innerHTML/);
console.log('PASS admin performance: legacy hidden gallery skipped, idle/hidden workflow frames suppressed, active frame deduplicated.');

// The stats API can return grouped downloads; the pipeline must render a number.
const statsStart=html.indexOf('function setRealStats(st)'),statsEnd=html.indexOf('function pulse()',statsStart);
assert.ok(statsStart>=0&&statsEnd>statsStart);
const countLabel={textContent:''};
const statsContext=vm.createContext({cnts:{},NODES:[{id:'dl'}],nd:{dl:{querySelector:()=>countLabel}},LAB:{dl:n=>n+' saved'},gauges(){}});
vm.runInContext(html.slice(statsStart,statsEnd),statsContext);
for(const [stats,expected] of [[{dl:{single:2,zip:3}},'5 saved'],[{dl:0},'0 saved'],[{dl:null},'0 saved'],[{dl:7},'7 saved']]){
 statsContext.stats=stats;vm.runInContext('setRealStats(stats)',statsContext);assert.equal(countLabel.textContent,expected);
}
console.log('PASS pipeline: grouped and legacy download counts render as numbers.');
