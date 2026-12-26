'use strict';
const {createHash}=require('node:crypto');
const digest=b=>createHash('sha256').update(b).digest('hex');
// Strictly validate the old on-disk format. Never repair or drop rows silently.
function normalize(catalog,faceBytes){
 if(!catalog||!Array.isArray(catalog.events)||!Array.isArray(catalog.photos)||!Buffer.isBuffer(faceBytes)||faceBytes.length%560)throw Error('Invalid legacy snapshot');
 const eventMap=new Map(),photoMap=new Map(),faces=[],counts=new Map();
 for(const e of catalog.events){if(typeof e.id!=='string'||!e.id||typeof e.ownerId!=='string'||!e.ownerId||eventMap.has(e.id))throw Error('Invalid or duplicate event ownership');eventMap.set(e.id,e);}
 for(const p of catalog.photos){if(typeof p.id!=='string'||!p.id||photoMap.has(p.id)||!eventMap.has(p.eid))throw Error('Invalid or orphan photo');if(p.ownerId&&p.ownerId!==eventMap.get(p.eid).ownerId)throw Error("Cross-tenant photo ownership");photoMap.set(p.id,p);}
 for(let o=0;o<faceBytes.length;o+=560){
  const pid=faceBytes.toString('utf8',o,o+32).replace(/\0+$/,''),eid=faceBytes.toString('utf8',o+32,o+48).replace(/\0+$/,'');
  if(photoMap.get(pid)?.eid!==eid)throw Error('Orphan or cross-event face descriptor');
  const raw=faceBytes.subarray(o+48,o+560);
  for(let i=0;i<128;i++)if(!Number.isFinite(raw.readFloatLE(i*4)))throw Error('Invalid descriptor value');
  const index=counts.get(pid)||0;counts.set(pid,index+1);faces.push({pid,eid,ownerId:eventMap.get(eid).ownerId,index,descriptor:Buffer.from(raw)});
 }
 for(const p of photoMap.values())if(p.faces!==null&&p.faces!==undefined&&p.faces!==(counts.get(p.id)||0))throw Error('Face count mismatch');
 return {events:[...eventMap.values()],photos:[...photoMap.values()].map(p=>({record:p,ownerId:eventMap.get(p.eid).ownerId})),faces,summary:{events:eventMap.size,photos:photoMap.size,faces:faces.length,faceDigest:digest(faceBytes)}};
}
module.exports={normalize};
