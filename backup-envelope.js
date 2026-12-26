'use strict';
const fs=require('node:fs'),fsp=fs.promises,crypto=require('node:crypto'),path=require('node:path'),{pipeline}=require('node:stream/promises');
const MAGIC=Buffer.from('PCBACK01'),HEADER=36,TAG=16;
const keyFor=(secret,salt)=>{if(typeof secret!=='string'||secret.length<24)throw Error('Backup passphrase must be at least 24 characters');return crypto.scryptSync(secret,salt,32,{N:32768,r:8,p:1,maxmem:64*1024*1024});};
async function transformFile(mode,input,output,secret){
 if(!['encrypt','decrypt'].includes(mode))throw Error('Invalid backup mode');
 if(path.resolve(input)===path.resolve(output))throw Error('Separate input and output required');
 const temp=output+'.'+crypto.randomBytes(12).toString('hex')+'.partial';
 let key,handle;
 try{
  if(mode==='encrypt'){
   const header=Buffer.concat([MAGIC,crypto.randomBytes(16),crypto.randomBytes(12)]);
   key=keyFor(secret,header.subarray(8,24));const cipher=crypto.createCipheriv('aes-256-gcm',key,header.subarray(24));cipher.setAAD(header);
   await fsp.writeFile(temp,header,{flag:'wx',mode:0o600});
   await pipeline(fs.createReadStream(input),cipher,fs.createWriteStream(temp,{flags:'a'}));
   await fsp.appendFile(temp,cipher.getAuthTag());
  }else{
   handle=await fsp.open(input,'r');const stat=await handle.stat(),header=Buffer.alloc(HEADER),tag=Buffer.alloc(TAG);
   if(stat.size<HEADER+TAG)throw Error('Truncated backup');await handle.read(header,0,HEADER,0);await handle.read(tag,0,TAG,stat.size-TAG);
   if(!header.subarray(0,8).equals(MAGIC))throw Error('Unknown backup format');
   key=keyFor(secret,header.subarray(8,24));const cipher=crypto.createDecipheriv('aes-256-gcm',key,header.subarray(24));cipher.setAAD(header);cipher.setAuthTag(tag);
   if(stat.size===HEADER+TAG){cipher.final();await fsp.writeFile(temp,Buffer.alloc(0),{flag:'wx',mode:0o600});}
   else await pipeline(handle.createReadStream({start:HEADER,end:stat.size-TAG-1,autoClose:false}),cipher,fs.createWriteStream(temp,{flags:'wx',mode:0o600}));
  }
  // Publish only authenticated, complete data; atomically refuse to overwrite an existing archive.
  await fsp.link(temp,output);
 }finally{key?.fill(0);await handle?.close().catch(()=>{});await fsp.unlink(temp).catch(()=>{});}
}
module.exports={transformFile};
