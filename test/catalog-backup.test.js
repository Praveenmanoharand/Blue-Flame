'use strict';
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {normalize}=require('../catalog-normalize'),{transformFile}=require('../backup-envelope');
(async()=>{
 const db={events:[{id:'event1',ownerId:'u1'},{id:'event2',ownerId:'u2'}],photos:[{id:'p1',eid:'event1',faces:1},{id:'p2',eid:'event2',faces:0}]};
 const f=Buffer.alloc(560);f.write('p1',0);f.write('event1',32);for(let j=0;j<128;j++)f.writeFloatLE(j/128,48+4*j);
 const n=normalize(db,f);assert.equal(n.summary.faces,1);assert.equal(n.faces[0].ownerId,'u1');
 const invalid=Buffer.from(f);invalid.fill(0,32,48);invalid.write('event2',32);assert.throws(()=>normalize(db,invalid),/cross-event/);
 assert.throws(()=>normalize({...db,photos:[{...db.photos[0],ownerId:'u2'},db.photos[1]]},f),/Cross-tenant/);assert.throws(()=>normalize(db,f.subarray(1)),/Invalid/);assert.throws(()=>normalize({...db,photos:[...db.photos,{id:'oops',eid:'nonexistent'}]},f),/orphan/);
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'pc-backup-')),source=path.join(dir,'synthetic.dump'),enc=path.join(dir,'encrypted'),out=path.join(dir,'restored'),bad=path.join(dir,'tampered'),no=path.join(dir,'no');
 const fixture=Buffer.concat([Buffer.from(JSON.stringify(db)),f,crypto.randomBytes(65536)]),secret='fixture-secret-not-for-production-1234';
 try{
  await fs.writeFile(source,fixture);await transformFile('encrypt',source,enc,secret);await transformFile('decrypt',enc,out,secret);assert.deepEqual(await fs.readFile(out),fixture);
  await assert.rejects(transformFile('decrypt',enc,no,'incorrect-passphrase-for-testing'));await assert.rejects(fs.stat(no),{code:'ENOENT'});
  const corrupt=await fs.readFile(enc);corrupt[50]^=1;await fs.writeFile(bad,corrupt);await assert.rejects(transformFile('decrypt',bad,no,secret));await assert.rejects(fs.stat(no),{code:'ENOENT'});
  await assert.rejects(transformFile('encrypt',source,enc,secret));assert.deepEqual(await fs.readFile(out),fixture);
  console.log('PASS normalized snapshot integrity, tenant relationships, encrypted fixture round trip, wrong-key and tamper rejection, overwrite protection.');
 }finally{for(const file of [source,enc,out,bad])await fs.unlink(file).catch(()=>{});await fs.rmdir(dir);}
})().catch(e=>{console.error(e);process.exitCode=1});
