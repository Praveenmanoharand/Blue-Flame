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
  return { get(k) { refresh(); return byKey.get(k) || null; }, group(k) { refresh(); return byGroup.get(k) || []; } };
}

// Batch overlapping existence reads across guests within one event-loop turn.
// Never retain an answer after the batch finishes; chunks bound SQL parameters.
function batchPresence(load, chunkSize = 2000) {
  let jobs = [], scheduled = false, queuedKeys = 0;
  return keys => {
    if (!keys.length) return Promise.resolve(new Set());
    if (queuedKeys + keys.length > 20000) return load(keys);
    return new Promise((resolve, reject) => {
      jobs.push({keys, resolve, reject}); queuedKeys += keys.length;
      if (scheduled) return;
      scheduled = true;
      setImmediate(async () => {
        const batch = jobs; jobs = []; scheduled = false; queuedKeys = 0;
        try {
          const unique = [...new Set(batch.flatMap(j => j.keys))], found = new Set();
          for (let i=0;i<unique.length;i+=chunkSize) for (const key of await load(unique.slice(i,i+chunkSize))) found.add(key);
          for (const j of batch) j.resolve(new Set(j.keys.filter(k => found.has(k))));
        } catch (e) { for (const j of batch) j.reject(e); }
      });
    });
  };
}

// Acknowledge each write only after its batch is committed by SQL. No fire-and-
// forget buffers, so serverless shutdown cannot discard an acknowledged write.
function batchWrites(write, chunkSize=250) {
  let jobs=[], scheduled=false;
  return value=>new Promise((resolve,reject)=>{
    jobs.push({value,resolve,reject});
    if(scheduled)return;
    scheduled=true;
    setImmediate(async()=>{
      const batch=jobs;jobs=[];scheduled=false;
      for(let i=0;i<batch.length;i+=chunkSize){
        const chunk=batch.slice(i,i+chunkSize);
        try{await write(chunk.map(j=>j.value));for(const j of chunk)j.resolve();}
        catch(e){for(const j of chunk)j.reject(e);}
      }
    });
  });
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

module.exports = { singleFlight, catalogIndex, batchPresence, batchWrites, mapLimit };
