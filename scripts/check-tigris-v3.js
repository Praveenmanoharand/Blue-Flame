'use strict';
// Explicit opt-in; this uses only two random keys in the live bucket, never lists it.
const crypto=require('node:crypto');
const {createStore}=require('../s3');
const e=process.env,mode=process.argv[2];
const valid=e.S3_BUCKET==='piccatchy-photos-live'&&e.S3_ENDPOINT?.replace(/\/$/,'')==='https://t3.storage.dev'&&!!e.S3_ACCESS_KEY&&!!e.S3_SECRET_KEY;
if(!valid){console.error('Expected live Tigris bucket, endpoint and credentials. No keys printed.');process.exit(1);}
if(mode==='--check'){console.log('Configuration matches live Tigris target; no network request made.');process.exit(0);}
if(mode!=='--run'){console.log('Use --check for configuration or --run for an isolated 25 MB live object test.');process.exit(1);}
const prefix='piccatchy-v3-smoke-'+crypto.randomBytes(12).toString('hex')+'/';
const id='p_'+crypto.randomBytes(8).toString('hex'),stage='upload_'+id;
const endpoint='https://t3.storage.dev',bucket=e.S3_BUCKET;
const nativeFetch=global.fetch;
const allowed=new Set([stage,id].map(n=>'/'+bucket+'/'+prefix+n));
global.fetch=(url,init={})=>{const u=new URL(url);if(u.origin!==endpoint||!allowed.has(u.pathname)||!['PUT','GET','HEAD','DELETE'].includes(init.method||'GET'))throw Error('Smoke object scope violation');return nativeFetch(url,{...init,redirect:'error',signal:AbortSignal.timeout(45000)});};
const store=createStore({endpoint,bucket,prefix,region:e.S3_REGION||'auto',accessKey:e.S3_ACCESS_KEY,secretKey:e.S3_SECRET_KEY});
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
(async()=>{let step='upload',ok=false,clean=true;try{
 const data=crypto.randomBytes(25_000_000),digest=hash(data);
 const url=store.presignPut(stage,{contentLength:data.length,expires:300});
 const wrong=await fetch(url,{method:'PUT',body:Buffer.from('x')});await wrong.body?.cancel();if(wrong.ok)throw Error('Wrong-length upload accepted');if(![400,403].includes(wrong.status))throw Error('Unexpected wrong-length response');
 const put=await fetch(url,{method:'PUT',body:data});await put.body?.cancel();if(!put.ok)throw Error('Signed upload failed');console.log('PASS signed PUT and wrong-size rejection');
 step='verify';const obj=await store.open(stage);if(!obj||obj.size!==data.length||!obj.etag)throw Error('Missing stage');const h=crypto.createHash('sha256');for await(const chunk of obj.stream)h.update(chunk);if(h.digest('hex')!==digest)throw Error('Stage hash mismatch');
 step='promote';await store.copyVerified(stage,id,obj.etag);console.log('PASS verified server-side copy');
 step='download';const get=await fetch(store.presignGet(id));if(!get.ok||hash(Buffer.from(await get.arrayBuffer()))!==digest)throw Error('Signed download mismatch');console.log('PASS exact 25 MB signed download');ok=true;
 }catch{console.error('FAIL at '+step+' (credentials and signed URLs omitted)');}
 finally{for(const key of [stage,id]){try{await store.del(key);if(await store.stat(key))clean=false;}catch{clean=false;}}if(clean)console.log('PASS isolated objects deleted and absent');else console.error('Cleanup unconfirmed; inspect only prefix '+prefix);if(!ok||!clean)process.exitCode=1;}
})();
