'use strict';
const assert=require('node:assert/strict');
const {batchResults,batchReadMap,batchPresence,catalogIndex}=require('../scalability');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
 let current=0,peak=0,calls=0,release;
 const gate=new Promise(r=>{release=r;});
 const enqueue=batchResults(async values=>{calls++;current++;peak=Math.max(peak,current);await gate;await pause(1);current--;return values.map(value=>({ok:true,value}));},{chunkSize:2,maxPending:4});
 const jobs=[1,2,3,4].map(enqueue);await assert.rejects(enqueue(5),e=>e.code==='DB_QUEUE_FULL');release();assert.deepEqual(await Promise.all(jobs),[1,2,3,4]);assert.equal(calls,2);assert.equal(peak,1);assert.equal(await enqueue(6),6);
 let fail=true;const retry=batchResults(async values=>{if(fail){fail=false;throw Error('fixture failure');}return values.map(value=>({ok:true,value}));},{chunkSize:2});
 assert.ok((await Promise.allSettled([retry(1),retry(2)])).every(r=>r.status==='rejected'));assert.equal(await retry(3),3);
 let reads=0;const look=batchReadMap(async keys=>{reads++;return new Map(keys.map(k=>[k,k.toUpperCase()]));},2);
 const got=await Promise.all([look(['a','b']),look(['b','c']),look(['a'])]);assert.equal(reads,2);assert.deepEqual([...got[1]],[['b','B'],['c','C']]);
 let chunks=[];const present=batchPresence(async keys=>{chunks.push(keys.length);return new Set(keys.filter(k=>k!=='x'));},2);
 const matches=await Promise.all([present(['a','b','x']),present(['b','c']),present(['a'])]);assert.deepEqual([...matches[0]],['a','b']);assert.ok(chunks.every(n=>n<=2));assert.equal(chunks.reduce((a,b)=>a+b,0),4);
 const rows=[{id:'1',token:'a'},{id:'2',token:'a'}],idx=catalogIndex(()=>rows,r=>r.id,r=>r.token);
 assert.equal(idx.group('a').length,2);rows[0].token='b';idx.invalidate();assert.equal(idx.group('a').length,1);assert.equal(idx.group('b')[0].id,'1');
 console.log('PASS bounded batch admission, one active drain, retry recovery, deduplicated reads, chunk bounds and token-index invalidation.');
})().catch(e=>{console.error(e);process.exitCode=1});
