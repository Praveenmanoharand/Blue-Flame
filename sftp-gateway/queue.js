'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const MAX_FILE=25000000,MAX_JOB=MAX_FILE+4096;
const digest=b=>crypto.createHash('sha256').update(b).digest('hex');
const permanent=e=>[400,401,403,404,410,413,415,422].includes(e?.status);
async function openQueue({dir,key,maxBytes=100000000,maxJobs=16}){
 if(!path.isAbsolute(dir)||!Buffer.isBuffer(key)||key.length!==32||!Number.isSafeInteger(maxBytes)||maxBytes<MAX_JOB||!Number.isSafeInteger(maxJobs)||maxJobs<1)throw Error('Invalid encrypted queue settings');
 await fs.mkdir(dir,{recursive:true,mode:0o700});if((await fs.lstat(dir)).isSymbolicLink())throw Error('Queue directory must not be a symlink');
 const active=new Set();let gate=Promise.resolve(),draining=false;
 const isJob=n=>/^[a-f0-9]{64}\.job$/.test(n),file=id=>path.join(dir,id+'.job');
 const locked=fn=>{const p=gate.then(fn);gate=p.catch(()=>{});return p;};
 function seal(meta,bytes){const header=Buffer.from(JSON.stringify(meta));if(header.length>2048)throw Error('Invalid queue metadata');const len=Buffer.alloc(4);len.writeUInt32BE(header.length);const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv),encrypted=Buffer.concat([cipher.update(len),cipher.update(header),cipher.update(bytes),cipher.final()]);return Buffer.concat([iv,cipher.getAuthTag(),encrypted]);}
 function unseal(raw){const decipher=crypto.createDecipheriv('aes-256-gcm',key,raw.subarray(0,12));decipher.setAuthTag(raw.subarray(12,28));const b=Buffer.concat([decipher.update(raw.subarray(28)),decipher.final()]);const n=b.readUInt32BE();if(n>2048||n+4>=b.length)throw Error('Invalid queue record');return {meta:JSON.parse(b.subarray(4,4+n)),bytes:b.subarray(4+n)};}
 async function remove(id){await fs.unlink(file(id)).catch(e=>{if(e.code!=='ENOENT')throw e;});}
 async function store(id,meta,bytes){return locked(async()=>{
  const list=(await fs.readdir(dir)).filter(isJob);if(list.includes(id+'.job'))return;
  const blob=seal(meta,bytes);let total=0;for(const n of list){const st=await fs.lstat(path.join(dir,n));if(!st.isFile()||st.isSymbolicLink())throw Error('Invalid spool file');total+=st.size;}
  if(list.length>=maxJobs||total+blob.length>maxBytes)throw Error('Recovery queue full; retry from camera');
  const tmp=path.join(dir,id+'.'+crypto.randomBytes(8).toString('hex')+'.tmp');try{const fd=await fs.open(tmp,'wx',0o600);try{await fd.writeFile(blob);await fd.sync();}finally{await fd.close();}await fs.rename(tmp,file(id));}catch(e){await fs.unlink(tmp).catch(()=>{});throw e;}
 });}
 async function submit(meta,bytes,upload){if(!Buffer.isBuffer(bytes)||bytes.length>MAX_FILE||bytes.length<4||meta.expires<=Date.now())throw Error('Invalid recovery input');const id=digest(Buffer.from(meta.credentialId+':'+digest(bytes)));if(active.has(id))throw Error('Transfer already in progress; retry');active.add(id);try{await store(id,meta,bytes);try{const receipt=await upload();if(!receipt?.id&&!receipt?.duplicate)throw Error('No verified receipt');await remove(id);return receipt;}catch(e){if(permanent(e))await remove(id);throw e;}}finally{active.delete(id);}}
 async function drain(resolve,take=()=>()=>{}){if(draining)return;draining=true;try{for(const name of (await fs.readdir(dir)).filter(isJob)){
  const id=name.slice(0,-4);if(active.has(id))continue;const release=take();if(!release)break;active.add(id);try{const st=await fs.lstat(file(id));if(!st.isFile()||st.isSymbolicLink()||st.size>MAX_JOB)continue;let job;try{job=unseal(await fs.readFile(file(id)));}catch{continue;} // Do not delete records with an incorrect encryption key.
   const {meta,bytes}=job;if(meta.expires<=Date.now()){await remove(id);continue;}const binding=await resolve(meta.username,meta.password);if(!binding||binding.credentialId!==meta.credentialId||binding.c.event!==meta.event){await remove(id);continue;}const r=await binding.upstream.upload(meta.name,bytes);if(r?.id||r?.duplicate)await remove(id);
  }catch(e){if(permanent(e))await remove(id);}finally{active.delete(id);release();}
 }}finally{draining=false;}}
 return {submit,drain};
}
module.exports={openQueue};
