'use strict';
// Firebase ID tokens are signed RS256 JWTs. Verify against Google's published
// rotating certificates; do not accept unsigned claims or provider access tokens.
const crypto=require('node:crypto');
const CERT_URL='https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const SUPPORTED=['google.com','microsoft.com'];
function readConfig(env=process.env){
 try{
  const raw=JSON.parse(env.FIREBASE_WEB_CONFIG||'{}');
  const {apiKey,projectId,authDomain,appId}=raw;
  if(!/^[a-z][a-z0-9-]{4,62}$/.test(projectId||'')||authDomain!==projectId+'.firebaseapp.com'||typeof apiKey!=='string'||!/^[A-Za-z0-9_-]{20,100}$/.test(apiKey)||typeof appId!=='string'||!/^1:\d+:web:[a-f0-9]+$/i.test(appId))return null;
  const providers=[...new Set(String(env.FIREBASE_AUTH_PROVIDERS||'').split(',').map(x=>x.trim()).filter(x=>SUPPORTED.includes(x)))];
  if(!providers.length)return null;
  return {web:{apiKey,projectId,authDomain,appId},providers};
 }catch{return null}
}
function invalid(){return Object.assign(new Error('Invalid or expired Firebase sign-in. Please try again.'),{status:401})}
function unavailable(){return Object.assign(new Error('Social sign-in verification temporarily unavailable. Try again.'),{status:503})}
function createVerifier(config,{fetcher=(...args)=>fetch(...args),clock=()=>Date.now()}={}){
 let cache=null,flight=null;
 async function keys(){
  if(cache&&cache.until>clock())return cache.keys;
  if(!flight)flight=(async()=>{
   try{
    const r=await fetcher(CERT_URL,{redirect:'error',signal:AbortSignal.timeout(5000)});
    if(!r.ok)throw Error();
    const values=await r.json();if(!values||typeof values!=='object'||Array.isArray(values))throw Error();
    const map=new Map();for(const [kid,pem] of Object.entries(values)){if(typeof pem!=='string'||pem.length>20000)continue;try{const key=crypto.createPublicKey(pem);if(key.asymmetricKeyType==='rsa')map.set(kid,key)}catch{}}
    if(!map.size)throw Error();
    const maxAge=Number(/(?:^|,\s*)max-age=(\d+)/i.exec(r.headers.get('cache-control')||'')?.[1]||60);
    cache={keys:map,until:clock()+Math.min(86400,Math.max(1,maxAge))*1000};return map;
   }catch{throw unavailable()}
   finally{flight=null}
  })();
  return flight;
 }
 return async function verify(token){
  if(!config)throw unavailable();
  if(typeof token!=='string'||token.length>15000||!/^([A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+$/.test(token))throw invalid();
  const [a,b,c]=token.split('.');let h,p;
  try{h=JSON.parse(Buffer.from(a,'base64url'));p=JSON.parse(Buffer.from(b,'base64url'))}catch{throw invalid()}
  if(!h||!p||h.alg!=='RS256'||typeof h.kid!=='string'||!h.kid||h.kid.length>200||h.crit!==undefined)throw invalid();
  const now=Math.floor(clock()/1000);
  if(p.aud!==config.web.projectId||p.iss!=='https://securetoken.google.com/'+config.web.projectId||typeof p.sub!=='string'||!p.sub||p.sub.length>128||!Number.isInteger(p.exp)||p.exp<=now||!Number.isInteger(p.iat)||p.iat>now+30||p.exp<=p.iat||!Number.isInteger(p.auth_time)||p.auth_time>now+30||now-p.auth_time>300||p.auth_time>p.iat+30)throw invalid();
  const provider=p.firebase?.sign_in_provider,ids=p.firebase?.identities;
  if(!config.providers.includes(provider)||p.firebase?.tenant||!ids||!Array.isArray(ids[provider])||typeof ids[provider][0]!=='string'||!ids[provider][0]||ids[provider][0].length>512)throw invalid();
  const key=(await keys()).get(h.kid);if(!key||!crypto.verify('RSA-SHA256',Buffer.from(a+'.'+b),key,Buffer.from(c,'base64url')))throw invalid();
  const email=typeof p.email==='string'?p.email.trim().toLowerCase():'';
  if(!email||email.length>120||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw invalid();
  // Confirm current account status with Firebase; a signature alone cannot detect revocation.
  let account;
  try {
   const response=await fetcher('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key='+encodeURIComponent(config.web.apiKey),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({idToken:token}),redirect:'error',signal:AbortSignal.timeout(5000)});
   if(response.status===400||response.status===401||response.status===403)throw invalid();
   if(!response.ok)throw unavailable();
   const data=await response.json();
   if(!Array.isArray(data.users)||data.users.length!==1)throw invalid();
   account=data.users[0];
  }catch(e){throw e.status===401?e:unavailable()}
  if(!account||account.localId!==p.sub||account.disabled===true||String(account.email||'').toLowerCase()!==email||account.emailVerified!==p.email_verified)throw invalid();
  if(account.validSince!==undefined&&(!Number.isFinite(Number(account.validSince))||p.auth_time<Number(account.validSince)))throw invalid();
  const identities={};for(const name of SUPPORTED){if(Array.isArray(ids[name]))identities[name]=ids[name].filter(x=>typeof x==='string'&&x.length>0&&x.length<=512)}
  // Recovery of a changed Firebase UID requires the same provider identifier
  // in both the signed token and the current Firebase account lookup.
  const providerConfirmed=Array.isArray(account.providerUserInfo)&&account.providerUserInfo.some(x=>x?.providerId===provider&&(x.rawId||x.federatedId)===ids[provider][0]);
  return {uid:p.sub,provider,subject:ids[provider][0],identities,email,verified:p.email_verified===true,providerConfirmed,name:typeof p.name==='string'?p.name:''};
 };
}
module.exports={readConfig,createVerifier,CERT_URL};

