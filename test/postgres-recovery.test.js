'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'bf-db-audit-'));
process.env.DATABASE_URL='postgresql://mock.invalid/audit';process.env.ADMIN_EMAIL='audit@example.test';process.env.ADMIN_PASSWORD='audit-password-123';
for(const k of ['S3_BUCKET','VERCEL','APP_MODE'])delete process.env[k];
// Fake only pg's SQL transport, so the real pgkv transaction implementation is exercised.
let rows=new Map(),ts=0,failKey=null,metaCalls=0,commits=0,rollbacks=0,transactionWrites=0;
const pg=require('pg');
const authLimits=new Map();
class Pool {
 constructor(options){assert.equal(options.ssl.rejectUnauthorized,true);assert.equal(new URL(options.connectionString).searchParams.get('sslmode'),'verify-full');}
 on(){}
 async end(){}
 async query(sql,args=[]){return this.execute(rows,sql,args,false)}
 async execute(target,sql,args,inTx){
  if(sql.startsWith('insert into vl_auth_limits')){const [k,at,win,max]=args,old=authLimits.get(k);const row=old&&old.expires>at?{hits:Math.min(old.hits+1,max+1),expires:old.expires}:{hits:1,expires:at+win};authLimits.set(k,row);return {rows:[row]};}
  if(sql.startsWith('delete from vl_auth_limits')){for(const [k,v] of authLimits)if(v.expires<=args[0])authLimits.delete(k);return {rows:[]};}
  if((sql.startsWith('create table')||sql.startsWith('create index'))||sql.startsWith('select eid,'))return {rows:[]};
  if(sql.startsWith('select k,')){metaCalls++;await new Promise(r=>setTimeout(r,3));return {rows:args[0].filter(k=>target.has(k)).map(k=>({k,ts:target.get(k).ts}))}}
  if(sql.startsWith('select v,'))return {rows:target.has(args[0])?[target.get(args[0])]:[]};
  if(sql.startsWith('select v from'))return {rows:target.has(args[0])?[target.get(args[0])]:[]};
  if(sql.startsWith('insert into vl_kv')){
    const [k,v]=args;if(failKey===k){failKey=null;throw Object.assign(Error('injected write error'),{code:'TEST_WRITE_FAILURE'})}
    if(inTx)transactionWrites++;const row={v:Buffer.from(v),ts:++ts};target.set(k,row);return {rows:[row]};
  }
  if(sql.startsWith('insert into vl_blobs')){target.set('blob:'+args[0],{v:Buffer.from(args[1])});return{rows:[]}}
  if(sql.startsWith('delete from')){target.delete(args[0]);return {rows:[]}}
  throw Error('Unexpected SQL: '+sql)
 }
 async connect(){
   let snapshot;
   return {release(){},query:async(sql,args=[])=>{
     if(sql==='begin'){snapshot=new Map(rows);return{rows:[]}}
     if(sql==='commit'){rows=snapshot;commits++;return{rows:[]}}
     if(sql==='rollback'){rollbacks++;return{rows:[]}}
     if(sql.startsWith('set local')||sql.startsWith('select pg_advisory'))return{rows:[]};
     assert.ok(snapshot);return this.execute(snapshot,sql,args,true)
   }}
 }
}
pg.Pool=Pool;
const fetch=require('./offline-transport').createTransport(require('../server').handle);
let cookie='';
async function req(method,p,b){
 const r=await fetch('http://audit.test'+p,{method,headers:{cookie,'x-requested-with':'blueflame','content-type':'application/json'},body:b===undefined?undefined:JSON.stringify(b)});
 return {status:r.status,headers:r.headers,body:await r.json()};
}
(async()=>{
 const login=await req('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD});assert.equal(login.status,200);cookie=login.headers.get('set-cookie').split(';')[0];
 const init=await req('POST','/api/events',{name:'Persistent'});assert.equal(init.status,201);
 failKey='db';const bad=await req('PATCH','/api/events/'+init.body.event.id,{name:'Failed change'});assert.equal(bad.status,503);
 const events=await req('GET','/api/events');assert.equal(events.status,200);assert.equal(events.body.events[0].name,'Persistent');
 const start=metaCalls;const reads=await Promise.all(Array.from({length:100},()=>req('GET','/api/events')));assert.ok(reads.every(x=>x.status===200));assert.equal(metaCalls-start,1);
 const fixed=await req('PATCH','/api/events/'+init.body.event.id,{name:'Retry succeeded'});assert.equal(fixed.status,200);
 assert.equal((await req('GET','/api/events')).body.events[0].name,'Retry succeeded');
 // Direct pgkv atomicity: an error after first write must roll it back.
 const store=await require('../pgkv').open(process.env.DATABASE_URL);
 await store.set('atomic',Buffer.from('old'));failKey='faces';
 await assert.rejects(store.withLock(async()=>{await store.set('atomic',Buffer.from('new'));await store.set('faces',Buffer.from('broken'))}));
 assert.equal((await store.get('atomic')).toString(),'old');assert.ok(commits>0&&rollbacks>=2&&transactionWrites>0);
 const otherStore=await require('../pgkv').open(process.env.DATABASE_URL);
 const at=Date.now();assert.equal(await store.authLimit('fixture',2,1000,at),true);assert.equal(await otherStore.authLimit('fixture',2,1000,at),true);assert.equal(await store.authLimit('fixture',2,1000,at),false);assert.equal(await otherStore.authLimit('fixture',2,1000,at+1001),true);
 console.log('PASS remote TLS verification configuration and shared auth limit across two adapters; window resets.');
 console.log('PASS: real pgkv transaction code on fake SQL transport; failed save returns 503; rollback restores state; retry succeeds; 100 concurrent reads coalesce to one metadata query.');
 process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
