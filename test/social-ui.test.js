'use strict';
const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const html=fs.readFileSync(path.join(__dirname,'../public/blueflame-admin.html'),'utf8');
for(const k of ['l','s'])for(const id of ['social','google','microsoft','link','verify'])assert.match(html,new RegExp('id="'+k+'_'+id+'"[^>]*hidden'));
const nodes=new Map(),$=id=>{if(!nodes.has(id))nodes.set(id,{hidden:true,value:'',textContent:'',focus(){this.focused=true}});return nodes.get(id)};
let mode='success',calls=[],providerUsed,signouts=0,verified=0,verificationSent=0,navs=0,holdResolve;
const sdk={GoogleAuthProvider:class{constructor(){this.provider='google.com'}setCustomParameters(){}},OAuthProvider:class{constructor(provider){this.provider=provider}setCustomParameters(){}},signOut:async()=>{signouts++},signInWithPopup:async(auth,p)=>{providerUsed=p.provider;if(mode==='hold')await new Promise(r=>holdResolve=r);if(mode==='popup')throw Object.assign(Error(),{code:'auth/popup-closed-by-user'});return{user:{emailVerified:mode!=='unverified',getIdToken:async()=>{verified++;return 'mock-firebase-token'}}}},sendEmailVerification:async()=>{verificationSent++}};
const ctx=vm.createContext({$,Date,console,sessionEpoch:1,authed:false,BACK:true,passwordEnabled:true,toast(){},api:async(m,p,b)=>{calls.push({m,p,b});if(mode==='link'&&!b.password)throw Object.assign(Error('Confirm password'),{status:409,code:'SOCIAL_LINK_REQUIRED'});return {uid:'studio-id',passwordEnabled:mode==='link'}},beginAdminSession(uid,can){assert.equal(uid,'studio-id');ctx.authed=true;ctx.sessionEpoch++;ctx.passwordEnabled=can},applyBackUI(){},afterLogin:async()=>{},postLogin(){navs++},sdk});
const a=html.indexOf('/* Firebase is only the upstream identity provider;'),b=html.indexOf('async function bLogin(){',a);vm.runInContext(html.slice(a,b),ctx);
const run=code=>vm.runInContext(code,ctx);
run('firebaseClient={auth:{},sdk,providers:["google.com","microsoft.com"]}');
(async()=>{
 await run('socialSignIn("l","google.com")');assert.equal(providerUsed,'google.com');assert.equal(calls[0].b.idToken,'mock-firebase-token');assert.equal(navs,1);assert.equal(ctx.passwordEnabled,false);assert.ok(signouts>=2);
 run('paintPasswordMode()');assert.equal($('p_o').hidden,true);assert.equal($('social_password_note').hidden,false);
 ctx.authed=false;mode='link';await run('socialSignIn("s","microsoft.com")');assert.equal(providerUsed,'microsoft.com');assert.equal($('s_link').hidden,false);assert.equal($('s_link_pw').focused,true);assert.equal(ctx.authed,false);
 $('s_link_pw').value='existing-password';await run('confirmSocialLink("s")');assert.equal(calls.at(-1).b.password,'existing-password');assert.equal($('s_link_pw').value,'');assert.equal($('s_link').hidden,true);assert.equal(ctx.authed,true);assert.equal(ctx.passwordEnabled,true);
 ctx.authed=false;mode='unverified';const count=calls.length;await run('socialSignIn("l","microsoft.com")');assert.equal(calls.length,count);assert.equal($('l_verify').hidden,false);assert.equal(verificationSent,0);await run('sendSocialVerification("l")');assert.equal(verificationSent,1);assert.equal($('l_verify').hidden,true);
 mode='popup';await run('socialSignIn("l","google.com")');assert.match($('l_m').textContent,/window closed/);assert.equal(ctx.authed,false);
 mode='hold';const pending=run('socialSignIn("l","google.com")');await new Promise(r=>setImmediate(r));assert.ok(holdResolve);ctx.sessionEpoch++;holdResolve();await pending;assert.equal(calls.length,count,'late popup must not issue session');assert.equal(ctx.authed,false);
 run('firebaseClient.providers=["google.com"]');mode='success';await run('socialSignIn("l","microsoft.com")');assert.equal(calls.length,count,'disabled provider must not invoke OAuth');assert.equal(navs,2);
 console.log('PASS social UI: both providers, signed-token exchange, password linking, social-only password display, explicit verification email, popup cancellation, stale session and disabled provider.');
})().catch(e=>{console.error(e);process.exitCode=1});

