'use strict';

// In-flight only: no TTL or stale authorization decisions. Bound retained keys.
function singleFlight(limit = 512) {
  const pending = new Map();
  return (key, load) => {
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= limit) return Promise.resolve().then(load);
    const task = Promise.resolve().then(load).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  };
}

// Share only simultaneous, small, known-length object reads. No persistent
// image cache, no authorization sharing, and never share a readable stream.
// An oversized/unknown-length object remains streamed by the first caller;
// other callers obtain independent streams. Bounds apply per process.
function coalesceSmallReads({maxPending=32,maxBytes=256*1024}={}) {
  const pending=new Map();
  return async (key,open)=>{
    const existing=pending.get(key);
    if(existing){const result=await existing;return result?.stream?open():result;}
    if(pending.size>=maxPending)return open();
    const task=Promise.resolve().then(async()=>{
      const obj=await open();
      if(!obj?.stream||!Number.isSafeInteger(obj.size)||obj.size<=0||obj.size>maxBytes)return obj;
      const chunks=[];let size=0;
      try{
        for await(const chunk of obj.stream){const buf=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);size+=buf.length;if(size>obj.size||size>maxBytes)throw Error('Invalid preview length');chunks.push(buf);}
        if(size!==obj.size)throw Error('Invalid preview length');
        return {buffer:Buffer.concat(chunks,size),size};
      }catch(err){obj.stream.destroy();throw err;}
    }).finally(()=>pending.delete(key));
    pending.set(key,task);return task;
  };
}

// Exact squared-Euclidean matching. Once a photo already has a qualifying
// face, a later face only needs to beat that score. Partial sums cannot
// decrease, so stopping early preserves the threshold and stable ranking.
// No query or face-result cache is retained across guests.
function bestFaceMatches(faces,descriptor,thresholdSquared,visiblePhoto) {
  const matches=new Map();
  for(const face of faces){
    const previous=matches.get(face.pid);
    if(previous?.score===0)continue;
    const cutoff=previous?previous.score:thresholdSquared;
    let score=0;
    for(let i=0;i<128;i++){
      const diff=face.d[i]-descriptor[i];score+=diff*diff;
      if(score>cutoff)break;
    }
    if(score<=thresholdSquared&&(!previous||score<previous.score)){
      const photo=previous?.photo||visiblePhoto(face.pid);
      if(photo)matches.set(face.pid,{photo,score});
    }
  }
  return matches;
}

// Do not materialize a 10,000-ID ticket just to return its next 300 entries.
// Preserve insertion order and offsets, including hidden entries (filtering
// the public metadata remains the caller's responsibility).
function ticketIdPage(ids,offset=0,limit=300){
  const total=ids.size,safeOffset=Math.min(total,Math.max(0,Math.floor(Number(offset)||0))),pageSize=Math.max(1,Math.min(300,Math.floor(Number(limit)||300)));
  const items=[];let index=0;
  if(safeOffset<total)for(const id of ids){if(index++<safeOffset)continue;items.push(id);if(items.length>=pageSize)break;}
  return {items,offset:safeOffset,pageSize,matchedTotal:total,nextOffset:safeOffset+pageSize<total?safeOffset+pageSize:null};
}

// Catalog arrays are appended to or replaced; references point to the live rows,
// so privacy, moderation and other in-place updates are never cached separately.
function catalogIndex(getRows, key, group) {
  let source, length = -1, byKey, byGroup;
  function refresh() {
    const rows = getRows();
    if (source === rows && length === rows.length) return;
    source = rows; length = rows.length; byKey = new Map(); byGroup = new Map();
    for (const row of rows) {
      byKey.set(key(row), row);
      if (group) { const k = group(row); if (!byGroup.has(k)) byGroup.set(k, []); byGroup.get(k).push(row); }
    }
  }
  return { invalidate(){source=null;length=-1;}, get(k) { refresh(); return byKey.get(k) || null; }, group(k) { refresh(); return byGroup.get(k) || []; } };
}

// Batch overlapping existence reads across guests within one event-loop turn.
// Never retain an answer after the batch finishes; chunks bound SQL parameters.
function batchPresence(load,chunkSize=2000){
 const enqueue=batchResults(async groups=>{
   const unique=new Set();for(const keys of groups)for(const key of keys)unique.add(key);
   const keys=[...unique],found=new Set();for(let i=0;i<keys.length;i+=chunkSize)for(const key of await load(keys.slice(i,i+chunkSize)))found.add(key);
   return groups.map(group=>({ok:true,value:new Set(group.filter(key=>found.has(key)))}));
 },{chunkSize:512,maxPending:4096});
 return keys=>keys.length?enqueue(keys):Promise.resolve(new Set());
}

// Acknowledge each write only after its batch is committed by SQL. No fire-and-
// forget buffers, so serverless shutdown cannot discard an acknowledged write.
function queueFull(){return Object.assign(new Error('Database queue is busy; retry shortly'),{code:'DB_QUEUE_FULL'});}
// One bounded draining lane, not a new pool-filling task per event loop turn.
// Results resolve only after commit; failures are propagated to every affected request.
function batchResults(write, {chunkSize=250,maxPending=4096,delayMs=0}={}) {
  let jobs=[], running=false, active=0;
  const start=()=>delayMs?setTimeout(drain,delayMs):setImmediate(drain);
  async function drain(){
    while(jobs.length){
      const chunk=jobs.splice(0,chunkSize);active=chunk.length;
      try{
        const results=await write(chunk.map(j=>j.value));
        if(!Array.isArray(results)||results.length!==chunk.length)throw Error('Invalid batch result');
        for(let i=0;i<chunk.length;i++){const r=results[i];if(r.ok)chunk[i].resolve(r.value);else chunk[i].reject(r.error);}
      }catch(e){for(const j of chunk)j.reject(e);}
      finally{active=0;}
    }
    running=false;
  }
  return value=>{
    if(jobs.length+active>=maxPending)return Promise.reject(queueFull());
    const p=new Promise((resolve,reject)=>jobs.push({value,resolve,reject}));
    if(!running){running=true;start();}
    return p;
  };
}
function batchWrites(write,chunkSize=250){
  return batchResults(async values=>{await write(values);return values.map(()=>({ok:true}));},{chunkSize});
}
// Batched independent lookups retain no data after the query finishes.
function batchReadMap(load,chunkSize=1000){
  return batchResults(async groups=>{
    const unique=new Set();for(const group of groups)for(const key of group)unique.add(key);const keys=[...unique],out=new Map();
    for(let i=0;i<keys.length;i+=chunkSize)for(const [key,value] of await load(keys.slice(i,i+chunkSize)))out.set(key,value);
    return groups.map(group=>({ok:true,value:new Map(group.filter(k=>out.has(k)).map(k=>[k,out.get(k)]))}));
  },{chunkSize:512,maxPending:4096});
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length); let next = 0, failure;
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, async () => {
    while (!failure && next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch (e) { failure = e; }
    }
  }));
  if (failure) throw failure;
  return out;
}

module.exports = { singleFlight, coalesceSmallReads, bestFaceMatches, ticketIdPage, catalogIndex, batchPresence, batchWrites, batchResults, batchReadMap, queueFull, mapLimit };
