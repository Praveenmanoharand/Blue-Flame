'use strict';
// Isolated adversarial regression: no real accounts, credentials, photos or services.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createTransport}=require('./offline-transport');
for(const k of ['DATABASE_URL','VERCEL','APP_MODE','S3_BUCKET','ADMIN_KEY','RETENTION_RUN_LOCAL','TRUST_PROXY','FIREBASE_WEB_CONFIG'])delete process.env[k];
Object.assign(process.env,{DATA_DIR:fs.mkdtempSync(path.join(os.tmpdir(),'bf-security-')),ADMIN_EMAIL:'owner@test.invalid',ADMIN_PASSWORD:'fixture-password-123',SESSION_SECRET:'synthetic-only-session-secret',PHOTO_STORAGE:'auto'});
let transport=createTransport(require('../server').handle);
async function req(method,url,status,body,cookie,extra={}){
 const r=await transport('http://test.invalid'+url,{method,headers:{'x-requested-with':'blueflame','content-type':'application/json',...(cookie?{cookie}:{}),...extra},body:body===undefined?undefined:JSON.stringify(body)});
 assert.equal(r.status,status,method+' '+url);return r;
}
const login=()=>req('POST','/api/auth/login',200,{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});
const cookieOf=r=>r.headers.get('set-cookie').split(';')[0];
(async()=>{
 const a=cookieOf(await login()),b=cookieOf(await login());assert.notEqual(a,b);
 await req('GET','/api/settings',200,undefined,a);
 await req('GET','/api/settings',401,undefined,'bf_sid=%ZZ');
 await req('GET','/api/settings',401,undefined,a.slice(0,-1)+(a.endsWith('A')?'B':'A'));
 await req('POST','/api/auth/logout',403,undefined,a,{origin:'https://untrusted.invalid'});
 await req('GET','/api/settings',200,undefined,a);
 await req('POST','/api/auth/logout',200,undefined,a,{origin:'http://test.invalid'});
 await req('GET','/api/settings',401,undefined,a);
 await req('GET','/api/settings',200,undefined,b);
 delete require.cache[require.resolve('../server')];transport=createTransport(require('../server').handle);
 await req('GET','/api/settings',401,undefined,a);await req('GET','/api/settings',200,undefined,b);
 console.log('PASS unique sessions, malformed/tampered cookie rejection, cross-origin logout rejection, durable logout replay protection, other device retained.');
 for(const route of ['/.env','/server.js','/data/db.json','/blueflame-admin-12.html','/vowlens-1213.html','/%2e%2e%2fserver.js','/vendor/%2e%2e%2f.env','/package.json'])await req('GET',route,404);
 const pub=await req('GET','/admin',200);assert.equal(pub.headers.get('x-content-type-options'),'nosniff');assert.match(pub.headers.get('permissions-policy'),/microphone=\(\)/);
 await req('GET','/vendor/qrcode.min.js',200);
 console.log('PASS public asset allowlist, sensitive files and backup paths blocked, security headers present.');
 const wrong={email:'missing@test.invalid',password:'wrong'};
 assert.equal((await req('POST','/api/auth/login',401,wrong)).headers.get('set-cookie'),null);
 for(let i=0;i<9;i++)await req('POST','/api/auth/login',401,wrong,undefined,{'x-forwarded-for':'203.0.113.'+i});
 await req('POST','/api/auth/login',429,wrong);
 console.log('PASS login throttling, forged forwarded IP ignored locally and generic invalid credentials.');
 process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
