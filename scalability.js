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

module.exports = { singleFlight, catalogIndex, batchPresence, batchWrites, batchResults, batchReadMap, queueFull, mapLimit };
