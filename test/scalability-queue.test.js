'use strict';
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const {batchResults,batchReadMap,batchPresence,catalogIndex,coalesceSmallReads,bestFaceMatches,ticketIdPage}=require('../scalability');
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
 const share=coalesceSmallReads({maxPending:1,maxBytes:8});let opens=0;
 const open=async()=>{opens++;await pause(2);return {size:4,stream:Readable.from([Buffer.from('test')])};};
 const small=await Promise.all([share('a',open),share('a',open),share('a',open)]);assert.equal(opens,1);assert.ok(small.every(x=>x.buffer.toString()==='test'));
 await share('a',open);assert.equal(opens,2,'no retained result after flight');
 const big=async()=>{opens++;await pause(2);return {size:9,stream:Readable.from([Buffer.from('123456789')])};};
 const large=await Promise.all([share('large',big),share('large',big)]);assert.notEqual(large[0].stream,large[1].stream);assert.equal(opens,4);for(const l of large)l.stream.destroy();
 const capped=await Promise.all([share('a',open),share('b',open)]);assert.ok(capped[0].buffer);assert.ok(capped[1].stream);capped[1].stream.destroy();
 await assert.rejects(share('bad',async()=>({size:1,stream:Readable.from([Buffer.from('oversize')])})),/Invalid preview length/);assert.equal((await share('bad',open)).buffer.toString(),'test');
 console.log('PASS thumbnail coalescing: one small read, distinct large streams, admission bound, malformed size rejected, retry and no persistent cache.');
 // Compare exact scoring/ranking against the previous full threshold scan.
 const gallery=Array.from({length:96},(_,i)=>({pid:'photo'+Math.floor(i/3),d:Float32Array.from({length:128},(_,j)=>Math.sin(i*7+j)*.12)}));
 const visible=pid=>pid==='photo3'||pid==='photo7'?null:{id:pid};
 const query=Array(128).fill(0);gallery.push({pid:'perfect',d:Float32Array.from(query)},{pid:'perfect',d:Float32Array.from(query)});
 for(const desc of [query,Array.from({length:128},(_,i)=>Math.sin(i)*.03),Array.from({length:128},(_,i)=>Math.cos(i)*.1)])for(const threshold of [.48,.55,.62,1.2]){
   const expected=new Map();for(const face of gallery){let score=0;for(let i=0;i<128;i++){const x=face.d[i]-desc[i];score+=x*x;}if(score<=threshold*threshold&&(!expected.has(face.pid)||score<expected.get(face.pid))&&visible(face.pid))expected.set(face.pid,score);}
   const got=bestFaceMatches(gallery,desc,threshold*threshold,visible);assert.deepEqual([...got].map(([id,m])=>[id,m.score]),[...expected]);
   assert.deepEqual([...got].sort((a,b)=>a[1].score-b[1].score).map(x=>x[0]),[...expected].sort((a,b)=>a[1]-b[1]).map(x=>x[0]));
 }
 const boundary=[{pid:'edge',d:Float32Array.from({length:128},(_,i)=>i===0?.5:0)}];assert.equal(bestFaceMatches(boundary,query,.25,visible).get('edge').score,.25);
 // Large gallery fixture: shared synthetic vectors keep laptop memory low.
 // Count descriptor work rather than making noisy wall-clock speed claims.
 const exact=Float32Array.from(query),near=Float32Array.from({length:128},()=>.02),far=Float32Array.from({length:128},()=>.2);
 const largeFaces=[];let oldReads=0,newReads=0;
 for(let i=0;i<10000;i++){const pid='large'+i;for(const d of [i%2===0?exact:near,far])largeFaces.push({pid,d});}
 const counted=(faces,inc)=>faces.map(f=>({pid:f.pid,d:new Proxy(f.d,{get(target,key){inc();return target[key];}})}));
 const old=new Map();for(const f of counted(largeFaces,()=>oldReads++)){let score=0;for(let i=0;i<128;i++){const x=f.d[i]-query[i];score+=x*x;if(score>.55*.55)break;}if(score<=.55*.55&&(!old.has(f.pid)||score<old.get(f.pid)))old.set(f.pid,score);}
 const optimized=bestFaceMatches(counted(largeFaces,()=>newReads++),query,.55*.55,pid=>({id:pid}));assert.deepEqual([...optimized].map(([id,m])=>[id,m.score]),[...old]);assert.ok(newReads<oldReads);
 console.log(JSON.stringify({syntheticGalleryPhotos:10000,faceRecords:20000,oldDescriptorReads:oldReads,optimizedDescriptorReads:newReads}));
 const ids=new Set(Array.from({length:10000},(_,i)=>'p'+i));
 for(const offset of [0,1,299,300,9999,10000,20000,-1,Infinity,NaN])for(const size of [1,30,300,999]){
   const page=ticketIdPage(ids,offset,size),oldOffset=Math.min(ids.size,Math.max(0,Math.floor(Number(offset)||0))),oldSize=Math.max(1,Math.min(300,Math.floor(Number(size)||300)));
   assert.deepEqual(page,{items:[...ids].slice(oldOffset,oldOffset+oldSize),offset:oldOffset,pageSize:oldSize,matchedTotal:ids.size,nextOffset:oldOffset+oldSize<ids.size?oldOffset+oldSize:null});
 }
 console.log('PASS exact face-score/rank equivalence, hidden photos, threshold boundary, 10,000-ID bounded page equivalence.');
 console.log('PASS bounded batch admission, one active drain, retry recovery, deduplicated reads, chunk bounds and token-index invalidation.');
})().catch(e=>{console.error(e);process.exitCode=1});
