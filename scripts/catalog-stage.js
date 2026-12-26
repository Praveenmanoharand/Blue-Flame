'use strict';
// Run only against a restored, isolated staging copy. Defaults to validation without writes.
const fs=require('node:fs'),path=require('node:path'),{Client}=require('pg'),{normalize}=require('../catalog-normalize');
async function main(){
 const raw=process.env.STAGING_DATABASE_URL;
 if(!raw||process.env.ALLOW_CATALOG_STAGING_MIGRATION!=='1')throw Error('Explicit staging authorization required');
 const url=new URL(raw),name=decodeURIComponent(url.pathname.slice(1));
 if(!/^piccatchy_stage_[a-z0-9_]+$/.test(name)||raw===process.env.DATABASE_URL)throw Error('Separate piccatchy_stage_* database required');
 const local=['localhost','127.0.0.1','[::1]'].includes(url.hostname);url.searchParams.delete('ssl');url.searchParams.set('sslmode',local?'disable':'verify-full');
 const client=new Client({connectionString:url.toString(),ssl:local?false:{rejectUnauthorized:true},connectionTimeoutMillis:10000});
 try{
  await client.connect();await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ'+(process.argv.includes('--apply')?'':' READ ONLY'));
  const actual=(await client.query('select current_database() as name')).rows[0].name;if(actual!==name)throw Error('Unexpected database');
  const {rows}=await client.query("select k,v from vl_kv where k in ('db','faces')");
  const values=new Map(rows.map(r=>[r.k,r.v]));if(!values.has('db'))throw Error('No staging snapshot');
  const n=normalize(JSON.parse(values.get('db').toString('utf8')),values.get('faces')||Buffer.alloc(0));
  if(process.argv.includes('--apply')){
   await client.query(fs.readFileSync(path.join(__dirname,'catalog-staging.sql'),'utf8').replace(/^\ufeff/,''));
   // Chunked inserts avoid a network round trip per photo or face; all rows
   // remain within the same transaction and existing tenant FK constraints.
   const chunkSize=500;
   for(let i=0;i<n.events.length;i+=chunkSize){const b=n.events.slice(i,i+chunkSize);await client.query("insert into pc_catalog_v4_staging.events select * from unnest($1::text[],$2::text[],$3::jsonb[])",[b.map(e=>e.ownerId),b.map(e=>e.id),b.map(e=>JSON.stringify(e))]);}
   for(let i=0;i<n.photos.length;i+=chunkSize){const b=n.photos.slice(i,i+chunkSize);await client.query("insert into pc_catalog_v4_staging.photos select * from unnest($1::text[],$2::text[],$3::text[],$4::jsonb[])",[b.map(x=>x.ownerId),b.map(x=>x.record.eid),b.map(x=>x.record.id),b.map(x=>JSON.stringify(x.record))]);}
   for(let i=0;i<n.faces.length;i+=chunkSize){const b=n.faces.slice(i,i+chunkSize);await client.query("insert into pc_catalog_v4_staging.faces select * from unnest($1::text[],$2::text[],$3::text[],$4::integer[],$5::bytea[])",[b.map(f=>f.ownerId),b.map(f=>f.eid),b.map(f=>f.pid),b.map(f=>f.index),b.map(f=>f.descriptor)]);}

   for(const table of ['events','photos','faces']){
    const r=await client.query('select count(*)::int as count from pc_catalog_v4_staging.'+table);
    if(r.rows[0].count!==n.summary[table])throw Error('Staging row count mismatch');
   }
  }
  await client.query('COMMIT');console.log(JSON.stringify({events:n.summary.events,photos:n.summary.photos,faces:n.summary.faces,applied:process.argv.includes('--apply')}));
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{await client.end().catch(()=>{});}
}
main().catch(()=>{console.error('Staging validation failed. No schema cutover performed; check isolated database and snapshot consistency.');process.exitCode=1;});
