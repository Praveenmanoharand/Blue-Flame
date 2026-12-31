'use strict';
const {createUploader}=require('./core');
function createResolver({origin,gatewaySecret,storageOrigins=new Set(),request=fetch,queue}){
 const u=new URL(origin);if(!(u.protocol==='https:'||u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname))||u.username||u.password||u.pathname!=='/'||u.search||u.hash||typeof gatewaySecret!=='string'||gatewaySecret.length<32||gatewaySecret.length>256)throw Error('Invalid gateway settings');
 async function resolve(username,password){
  if(!/^pc_[a-f0-9]{20}$/.test(username)||!/^vls_[a-f0-9]{48}$/.test(password))return null;
  const r=await request(u.origin+'/api/connect/sftp/auth',{method:'POST',headers:{Authorization:'Bearer '+password,'X-PC-SFTP-Gateway':gatewaySecret,'X-Requested-With':'blueflame','Content-Type':'application/json'},body:JSON.stringify({username}),redirect:'error',signal:AbortSignal.timeout(10000)});
  if([401,403,404,410].includes(r.status))return null;if(!r.ok)throw Object.assign(Error('Gateway authentication unavailable'),{status:r.status});
  const j=await r.json();if(!/^e_[\w-]{4,64}$/.test(j.event)||!/^t_[a-f0-9]+$/.test(j.credentialId)||!Number.isSafeInteger(j.expires)||j.expires<=Date.now()||j.expires>Date.now()+86400000||!Number.isSafeInteger(j.maxBytes)||j.maxBytes<=0||j.maxBytes>25000000||typeof j.fn!=='string')throw Error('Invalid gateway binding');
  const c={origin:u.origin,event:j.event,token:password,gatewaySecret,fn:j.fn,expires:j.expires,maxBytes:j.maxBytes,storageOrigins};const upstream=createUploader(c,request);
  const uploader=queue?{authorize:()=>upstream.authorize(),upload:(name,bytes)=>queue.submit({username,password,credentialId:j.credentialId,event:j.event,expires:j.expires,name},bytes,()=>upstream.upload(name,bytes))}:upstream;
  return {c,uploader,upstream,credentialId:j.credentialId};
 }
 return resolve;
}
module.exports={createResolver};
