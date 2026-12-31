'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),sharp=require('sharp');
const {createRig}=require('../scripts/virtual-camera');
(async()=>{
 const rig=await createRig(3),photos=await Promise.all(rig.dirs.map((_,i)=>rig.capture(i)));
 assert.equal(new Set(photos.map(p=>p.hash)).size,3);
 for(const p of photos){assert.equal((await sharp(p.bytes).metadata()).format,'jpeg');assert.deepEqual(await fs.readFile(p.file),p.bytes);}
 const pending=rig.capture(0,{partialMs:1500});
 await new Promise(r=>setTimeout(r,250));
 const names=await fs.readdir(rig.dirs[0]),partial=names.find(n=>n!==photos[0].name);assert.ok(partial);
 const prefix=await fs.readFile(require('node:path').join(rig.dirs[0],partial));assert.notEqual(prefix.readUInt16BE(prefix.length-2),0xffd9);
 const completed=await pending;assert.deepEqual(await fs.readFile(completed.file),completed.bytes);assert.equal(completed.bytes.readUInt16BE(completed.bytes.length-2),0xffd9);
 const dup=await rig.capture(2,{bytes:photos[0].bytes});assert.equal(dup.hash,photos[0].hash);
 await assert.rejects(()=>rig.capture(-1));await assert.rejects(()=>createRig(9));
 console.log('PASS 3 virtual cameras, valid originals, incomplete-to-complete JPEG, duplicate bytes and bounded options. No network.');
 console.log('Synthetic test files retained in '+rig.root);
})().catch(e=>{console.error(e);process.exitCode=1});
