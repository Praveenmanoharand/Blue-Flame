'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const html=fs.readFileSync(path.join(__dirname,'../public/blueflame-admin.html'),'utf8');
let scripts=0;
for(const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)){
 if(/\bsrc\s*=|type\s*=\s*["']application\/ld\+json/i.test(m[1])||!m[2].trim())continue;
 new vm.Script(m[2]);scripts++;
}
assert.ok(scripts);
const nodes=new Map(),$=id=>{if(!nodes.has(id))nodes.set(id,{value:'',checked:false,hidden:false,innerHTML:'',textContent:'',attrs:{},focus(){this.focused=true},addEventListener(){},setAttribute(k,v){this.attrs[k]=v},removeAttribute(k){delete this.attrs[k]}});return nodes.get(id)};
const local=new Map(),calls=[],toasts=[];let fail=false,updated=0;
const ctx=vm.createContext({$,planFeat:()=>false,setInterval:()=>0,BACK:true,authed:true,CURRENT_UID:'uA',sessionEpoch:0,settingsReady:false,clearSocialPending(){},statsPrefetchP:null,window:{},SET:{},GUEST_BASE_LOCKED:false,GUEST_ORIGIN:'https://original.test',location:{origin:'https://admin.test'},URL,
 ST:{get:(k,v)=>local.has(k)?local.get(k):v,set:(k,v)=>local.set(k,v)},events:[{id:'e_a',name:'Same',status:'Live',multi:true,fns:['Ceremony']},{id:'e_b',name:'Same',status:'Draft',multi:true,fns:['Reception']}],
 api:async(m,p,b)=>{calls.push({m,p,b});if(fail)throw Error('mock failure');if(p==='/api/staff')return {accountId:'uA',canInvite:false,managed:[],shared:[]};if(p==='/api/auth/tokens')return m==='GET'?{tokens:[]}:{token:'vlu_test_only_token'};return {settings:b,guestBaseUrl:b?.base||'https://fixed.test',guestBaseLocked:!('base' in (b||{}))}},
 withBusy:async(_,__,fn)=>fn(),toast:s=>toasts.push(s),handlePlanErr:e=>toasts.push(e.message),logA(){},loadEvents:async()=>{updated++},
 esc:s=>String(s),ask(){},navigator:{} });
const run=code=>vm.runInContext(code,ctx);run('const studioContext=()=>({epoch:sessionEpoch,owner:CURRENT_UID});const assertStudio=c=>{if(!authed||c.epoch!==sessionEpoch||c.owner!==CURRENT_UID)throw Error("Account session changed")};');
const a=html.indexOf('async function bTokens(){'),b=html.indexOf('/* moderation, downloads, settings */',a);
run(html.slice(a,b));
const sa=html.indexOf("let studioWatermarkLogo=''"),sb=html.indexOf('function applyBackUI(){',sa);run(html.slice(sa,sb));
const start=html.indexOf('let qsel=0;const base='),end=html.indexOf('\n',start);run(html.slice(start,end));
(async()=>{
 run('applySettingsResponse({settings:{name:"Studio A",base:"https://saved.test",warn:true},guestBaseUrl:"https://saved.test",guestBaseLocked:false});bLoadSet()');
 await new Promise(r=>setImmediate(r));
 assert.equal($('profile_initial').textContent,'S');assert.equal(run('profileInitial("","praveen@example.test")'),'P');assert.equal(run('profileInitial("தமிழ்","")'),'த');assert.equal($('s_name').value,'Studio A');assert.equal($('s_base').value,'https://saved.test');assert.equal($('s_warn').checked,true);assert.equal($('s_det').value,608);
 $('s_name').value='Changed name';$('s_det').value='416';$('s_base').value='https://changed.test/e/';$('s_warn').checked=false;
 await run('bSaveSet()');assert.equal(calls.at(-1).b.name,'Changed name');assert.equal(calls.at(-1).b.base,'https://changed.test');assert.equal(calls.at(-1).b.warn,false);assert.equal(local.get('vl_det'),416);assert.equal(run('base()'),'https://changed.test/e/');assert.equal(updated,1);
 $('s_det').value='512';fail=true;await run('bSaveSet()');assert.equal(local.get('vl_det'),416,'failed save must not change indexing');fail=false;
 const count=calls.length;$('s_base').value='https://changed.test/e/token';await run('bSaveSet()');assert.equal(calls.length,count);assert.equal($('s_base').attrs['aria-invalid'],'true');
 run('applySettingsResponse({settings:{name:"Studio A",base:"https://other.test",warn:true},guestBaseUrl:"https://fixed.test",guestBaseLocked:true});bLoadSet()');await new Promise(r=>setImmediate(r));
 assert.equal($('s_base').readOnly,true);assert.equal($('s_base').value,'https://fixed.test');assert.equal(run('base()'),'https://fixed.test/e/');await run('bSaveSet()');assert.equal(Object.hasOwn(calls.at(-1).b,'base'),false);
 // Same event name, explicit selected ID and its own function.
 $('tk_event').value='e_b';$('tk_event').onchange();assert.match($('tk_fn').innerHTML,/Reception/);assert.doesNotMatch($('tk_fn').innerHTML,/Ceremony/);
 $('tk_fn').value='Reception';await $('tk_new').onclick();assert.match($('tk_out').innerHTML,/--event "e_b"/);assert.match($('tk_out').innerHTML,/--function "Reception"/);
 // Open passes only a fixed protocol URL; all private fields remain in the clipboard.
 let copiedPair;ctx.navigator={clipboard:{writeText:async value=>{copiedPair=value}}};await $('tk_open').onclick();const pairing=JSON.parse(copiedPair);assert.equal(pairing.event,'e_b');assert.equal(pairing.function,'Reception');assert.equal(pairing.server,'https://admin.test');assert.equal(pairing.token,'vlu_test_only_token');assert.ok(Math.abs(Date.now()-Number(pairing.issued))<5000);assert.equal(ctx.location.href,'piccatchy-connect://pair');
 ctx.location.href='unchanged';$('tk_event').value='e_a';$('tk_event').onchange();copiedPair=undefined;await $('tk_open').onclick();assert.equal(copiedPair,undefined);assert.equal(ctx.location.href,'unchanged');
 $('tk_event').value='e_b';$('tk_event').onchange();$('tk_fn').value='Reception';ctx.navigator={clipboard:{writeText:async()=>{throw Error('blocked')}}};ctx.document={execCommand:()=>false};$('tk_pair_text').select=()=>{};await $('tk_open').onclick();assert.equal(ctx.location.href,'unchanged');assert.equal($('tk_pair_box').hidden,false);assert.equal(JSON.parse($('tk_pair_text').value).event,'e_b');
 $('p_o').value='secret';$('p_n').value='new-secret';run('resetSettingsPrivate()');assert.equal($('tk_out').innerHTML,'');assert.equal($('p_o').value,'');assert.equal($('p_n').value,'');assert.equal($('profile_initial').textContent,'?');assert.equal($('profile_email').textContent,'');assert.equal($('profile_image').hidden,true);
 // A stale avatar save cannot repaint another account even when returning to the same UID.
 let finishPhoto;ctx.api=()=>new Promise(r=>{finishPhoto=r});run('CURRENT_UID="uA";authed=true;settingsReady=true;accountProfile={name:"First",email:"first@test.invalid",avatar:"data:image/jpeg;base64,AAAA"};paintProfile()');assert.equal($('profile_image').hidden,false);const photoSave=run('updateProfilePhoto(null)');run('resetSettingsPrivate();CURRENT_UID="uB";authed=true;settingsReady=true;accountProfile={name:"Second",email:"second@test.invalid",avatar:""};paintProfile()');finishPhoto({profile:{name:'First',email:'first@test.invalid',avatar:'data:image/jpeg;base64,AAAA'}});await photoSave;assert.equal($('profile_initial').textContent,'S');assert.equal($('profile_email').textContent,'second@test.invalid');assert.equal($('profile_image').hidden,true);
 // Logo controls: plan guard, load, upload/remove, and stale response protection.
 ctx.planFeat=()=>true;ctx.api=async(m,url,body)=>{assert.equal(url,'/api/branding/watermark');return {logo:m==='GET'?'data:image/webp;base64,AAAA':body.logo?'data:image/webp;base64,BBBB':''}};await run('loadWatermarkLogo()');assert.equal($('wm_sample_logo').hidden,false);assert.equal($('wm_choose').textContent,'Replace logo');ctx.createImageBitmap=async()=>({width:1280,height:640,close(){}});ctx.DataView=DataView;ctx.logoBytes=Uint8Array.from([137,80,78,71,13,10,26,10,0,0,0,0,73,69,78,68,0,0,0,0]).buffer;ctx.document={createElement:()=>({getContext:()=>({drawImage(){}}),toDataURL:()=> 'data:image/png;base64,AAAA'})};await run('changeWatermarkLogo({type:"image/png",size:1000,arrayBuffer:async()=>logoBytes})');assert.equal($('wm_sample_logo').src,'data:image/webp;base64,BBBB');await run('changeWatermarkLogo(null)');assert.equal($('wm_sample_logo').hidden,true);assert.equal($('wm_remove').hidden,true);await run('changeWatermarkLogo({type:"image/svg+xml",size:20})');assert.match($('wm_status').textContent,/Choose a PNG/);let resolveLogo;ctx.api=()=>new Promise(r=>{resolveLogo=r});const staleLogo=run('loadWatermarkLogo(true)');run('resetSettingsPrivate();CURRENT_UID="uC";authed=true');resolveLogo({logo:'data:image/webp;base64,AAAA'});await staleLogo;assert.equal($('wm_sample_logo').hidden,true);ctx.planFeat=()=>false;run('paintWatermarkLogo()');assert.equal($('wm_choose').disabled,true);console.log('PASS watermark UI: upload, remove, preview, invalid file, plan guard, stale account response.');
 // Old token/settings results must be ignored even when switching back to the same account.
 let resolveOld;ctx.api=()=>new Promise(r=>{resolveOld=r});
 run('CURRENT_UID="uA";authed=true');const oldTokenList=run('bTokens()');
 run('resetSettingsPrivate();CURRENT_UID="uA";authed=true');resolveOld({tokens:[{id:"old-token",label:"Old account secret"}]});await oldTokenList;assert.equal($('tk_list').innerHTML,'');
 let fetchResolve,fetchHeaders,clears=0,navs=[];
 const actual=vm.createContext({BACK:true,authed:true,CURRENT_UID:'uA',sessionEpoch:1,XH:{},netStart(){},netEnd(){},setTimeout,clearTimeout,fetch:(p,o)=>{fetchHeaders=o.headers;return new Promise(r=>{fetchResolve=r})},clearAdminSession(){clears++;actual.sessionEpoch++;actual.authed=false},toast(){},nav:p=>navs.push(p)});
 const apiA=html.indexOf('async function api(m,p,b,raw,opts){'),apiB=html.indexOf('function supportSafeText(v)',apiA);vm.runInContext(html.slice(apiA,apiB),actual);
 const response=(status,body)=>({status,ok:status>=200&&status<300,json:async()=>body,headers:{get(){return null}}});
 const old=vm.runInContext('api("GET","/api/events")',actual);assert.equal(fetchHeaders['X-BlueFlame-Studio'],'uA');actual.sessionEpoch++;actual.CURRENT_UID='uB';fetchResolve(response(200,{events:['old']}));await assert.rejects(old,/Account session changed/);
 const old401=vm.runInContext('api("GET","/api/stats")',actual);actual.sessionEpoch++;fetchResolve(response(401,{}));await assert.rejects(old401,/Account session changed/);assert.equal(clears,0,'late 401 must not sign out new user');
 const conflict=vm.runInContext('api("PUT","/api/settings",{name:"stale"})',actual);assert.equal(fetchHeaders['X-BlueFlame-Studio'],'uB');fetchResolve(response(409,{code:'STUDIO_SESSION_CHANGED',error:'Studio session changed'}));await assert.rejects(conflict,/Studio session changed/);assert.equal(clears,1);assert.deepEqual(navs,['/login']);
 console.log('PASS account switch: late success/401 ignored, same-account old token list discarded, expected studio header and cross-tab session conflict handled.');
 console.log('PASS '+scripts+' admin inline scripts parse; settings load/save/validation, server-locked QR base, indexing save, selected camera event/function, logout secret clearing.');
})().catch(e=>{console.error(e);process.exitCode=1});

