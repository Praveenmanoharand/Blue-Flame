'use strict';
// Signed synthetic Firebase JWTs; no actual Firebase project, database or provider access.
const assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createTransport}=require('./offline-transport');
const {readConfig,createVerifier,CERT_URL}=require('../firebase-auth');
const folder=fs.mkdtempSync(path.join(os.tmpdir(),'bf-social-'));
for(const k of ['DATABASE_URL','VERCEL','APP_MODE','S3_BUCKET','ADMIN_KEY','RETENTION_RUN_LOCAL'])delete process.env[k];
const config={apiKey:'AIzaTestPublicKeyNotARealCredential',authDomain:'blueflame-test.firebaseapp.com',projectId:'blueflame-test',appId:'1:12345678:web:abc123'};
Object.assign(process.env,{DATA_DIR:folder,ADMIN_EMAIL:'owner@test.invalid',ADMIN_PASSWORD:'existing-password-1234',SESSION_SECRET:'social-test-only-secret',PHOTO_STORAGE:'auto',FIREBASE_WEB_CONFIG:JSON.stringify(config),FIREBASE_AUTH_PROVIDERS:'google.com,microsoft.com'});
const {privateKey,publicKey}=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
let certRequests=0,accountOverride={};global.fetch=async(url,init)=>{if(url.startsWith('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=')){const claims=JSON.parse(Buffer.from(JSON.parse(init.body).idToken.split('.')[1],'base64url'));return {ok:true,json:async()=>({users:[{localId:claims.sub,email:claims.email,emailVerified:claims.email_verified,validSince:String(claims.auth_time),...accountOverride}]})}}assert.equal(url,CERT_URL);certRequests++;return{ok:true,headers:new Headers({'cache-control':'public, max-age=3600'}),json:async()=>({test:publicKey.export({type:'spki',format:'pem'})})}};
let clock=Date.now();Date.now=()=>clock;
const enc=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
function sign({email='new@test.invalid',uid='firebase-new',provider='google.com',subject='google-id',verified=true,identities,claims={},header={}}={}){
 const t=Math.floor(clock/1000),h=enc({alg:'RS256',kid:'test',...header}),p=enc({aud:config.projectId,iss:'https://securetoken.google.com/'+config.projectId,sub:uid,iat:t,exp:t+3600,auth_time:t,email,email_verified:verified,name:'Test Studio',firebase:{sign_in_provider:provider,identities:identities||{[provider]:[subject],email:[email]}},...claims});return h+'.'+p+'.'+crypto.sign('RSA-SHA256',Buffer.from(h+'.'+p),privateKey).toString('base64url');
}
const verifier=createVerifier(readConfig());
let transport=createTransport(require('../server').handle);
async function req(method,url,b,status=200,cookie){const r=await transport('http://test.invalid'+url,{method,headers:{'x-requested-with':'blueflame','content-type':'application/json',...(cookie?{cookie}: {})},body:b===undefined?undefined:JSON.stringify(b)});assert.equal(r.status,status,method+' '+url+' returned '+r.status+' expected '+status);return r;}
const j=async(...a)=>(await req(...a)).json(),cookieOf=r=>r.headers.get('set-cookie').split(';')[0];
const social=(idToken,status=200,password)=>req('POST','/api/auth/firebase',{idToken,...(password!==undefined?{password}:{})},status);
(async()=>{
 assert.equal(readConfig({}),null);assert.equal(readConfig({...process.env,FIREBASE_WEB_CONFIG:JSON.stringify({...config,authDomain:'evil.invalid'})}),null);
 const good=sign();assert.equal((await verifier(good)).uid,'firebase-new');
 const t=Math.floor(clock/1000);
 for(const bad of [sign({claims:{aud:'wrong-project'}}),sign({claims:{iss:'https://attacker.invalid'}}),sign({claims:{exp:t-1}}),sign({claims:{iat:t+100}}),sign({claims:{auth_time:t-301}}),sign({provider:'password'}),sign({header:{alg:'none'}}),sign({header:{kid:'unknown'}}),good.slice(0,-10)+'AAAAAAAAAA'])await assert.rejects(verifier(bad),e=>e.status===401);
 accountOverride={disabled:true};await assert.rejects(verifier(good),e=>e.status===401);accountOverride={validSince:String(t+1)};await assert.rejects(verifier(good),e=>e.status===401);accountOverride={};
 assert.equal(certRequests,1,'cache certs across verification');
 console.log('PASS signed Firebase JWT: signature, audience, issuer, expiry, freshness, provider allowlist, unknown kid, tamper and cert caching.');
 assert.equal((await j('GET','/api/auth/social-config')).config.projectId,config.projectId);
 const ownerLogin=await req('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD},200);const ownerCookie=cookieOf(ownerLogin),owner=(await ownerLogin.json()).uid;
 const oldEvent=(await j('POST','/api/events',{name:'Existing wedding'},201,ownerCookie)).event;
 const ownerToken=sign({email:process.env.ADMIN_EMAIL,uid:'firebase-owner',subject:'google-owner'});
 const required=await social(ownerToken,409);assert.equal((await required.json()).code,'SOCIAL_LINK_REQUIRED');assert.equal(required.headers.get('set-cookie'),null);
 await social(ownerToken,401,'wrong-pass');
 const linked=await social(ownerToken,200,process.env.ADMIN_PASSWORD),linkedCookie=cookieOf(linked);assert.equal((await linked.json()).uid,owner);
 assert.equal((await j('GET','/api/events',undefined,200,linkedCookie)).events[0].id,oldEvent.id);
 assert.equal((await j('GET','/api/auth/me',undefined,200,linkedCookie)).passwordEnabled,true);
 const repeat=await social(ownerToken);assert.equal((await repeat.json()).uid,owner);
 // Same mailbox but different Firebase UID cannot silently replace linked identity.
 await social(sign({email:process.env.ADMIN_EMAIL,uid:'attacker',subject:'other-google'}),409);
 await social(sign({email:'different@test.invalid',uid:'attacker',subject:'google-owner'}),409);
 await social(sign({email:'unverified@test.invalid',uid:'unverified',verified:false}),403);
 const created=await social(good,201),newCookie=cookieOf(created),newUid=(await created.json()).uid;
 assert.notEqual(newUid,owner);assert.equal((await j('GET','/api/auth/me',undefined,200,newCookie)).passwordEnabled,false);
 assert.deepEqual((await j('GET','/api/events',undefined,200,newCookie)).events,[]);
 assert.equal((await j('GET','/api/billing/status',undefined,200,newCookie)).plan,'free');
 await req('POST','/api/auth/password',{old:'x',new:'another-password-1234'},403,newCookie);
 await req('POST','/api/auth/login',{email:'new@test.invalid',password:''},401);
 await req('POST','/api/auth/signup',{email:'new@test.invalid',password:'another-password-1234'},409);
 const microsoft=sign({email:'ms@test.invalid',uid:'ms-uid',provider:'microsoft.com',subject:'ms-subject'});
 const ms=await social(microsoft,201);assert.notEqual((await ms.json()).uid,newUid);
 // Firebase-linked second provider: requires same UID, email and original provider subject.
 await social(sign({uid:'firebase-new',provider:'microsoft.com',subject:'new-ms'}),409);
 const second=await social(sign({uid:'firebase-new',provider:'microsoft.com',subject:'new-ms',identities:{'google.com':['google-id'],'microsoft.com':['new-ms']}}));assert.equal((await second.json()).uid,newUid);
 await social(sign({uid:'firebase-new',provider:'microsoft.com',subject:'different-ms',identities:{'google.com':['google-id'],'microsoft.com':['different-ms']}}),409);
 clock+=601000;
 const raceToken=sign({email:'race-social@test.invalid',uid:'race-social',subject:'race'});
 const headers={'x-requested-with':'blueflame','content-type':'application/json'};
 const race=await Promise.all([1,2].map(()=>transport('http://test.invalid/api/auth/firebase',{method:'POST',headers,body:JSON.stringify({idToken:raceToken})})));
 assert.deepEqual(race.map(r=>r.status).sort(),[200,201]);assert.equal((await race[0].json()).uid,(await race[1].json()).uid);
 const disk=JSON.parse(fs.readFileSync(path.join(folder,'db.json'),'utf8'));assert.equal(disk.users.filter(u=>u.email==='race-social@test.invalid').length,1);
 console.log('PASS Google and Microsoft login, explicit password linking, preserved owner event, Free plan, identity conflict, unverified email, social-only password blocked, durable concurrent signup.');
 delete process.env.FIREBASE_WEB_CONFIG;delete require.cache[require.resolve('../server')];transport=createTransport(require('../server').handle);
 assert.equal((await j('GET','/api/auth/social-config')).enabled,false);await social(sign(),503);
 const existing=await req('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});assert.equal((await existing.json()).uid,owner);
 console.log('PASS feature disabled safely, existing password login retained.');process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});

