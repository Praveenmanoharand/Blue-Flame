'use strict';
// Read-only diagnostic. Prints only counts and storage state; no secrets,
// event tokens, face descriptors, names or photo contents.
const fs=require('node:fs'),path=require('node:path');
const {Pool}=require('pg');
async function main(){
 if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL not configured.');
 const url=process.env.DATABASE_URL;
 const pool=new Pool({connectionString:url,ssl:/localhost|127\.0\.0\.1|sslmode=disable/i.test(url)?undefined:{rejectUnauthorized:false},connectionTimeoutMillis:10000,max:1});
 try{
  const meta=await pool.query("select v from vl_kv where k='db'");
  if(!meta.rows.length)throw new Error('No shared metadata found.');
  const db=JSON.parse(meta.rows[0].v.toString());
  const rows=await pool.query('select k,octet_length(v) as bytes from vl_blobs');
  const blobs=new Map(rows.rows.map(r=>[r.k,Number(r.bytes)]));
  const folder=path.join(process.env.DATA_DIR||path.join(__dirname,'..','data'),'photos');
  console.log('Database connection OK; PHOTO_STORAGE='+String(process.env.PHOTO_STORAGE||'(default)'));
  console.log('Total shared bytes:',[...blobs.values()].reduce((a,b)=>a+b,0));
  const active=(db.events||[]).filter(e=>e.status==='Live'&&!e.revoked);
  for(const [i,event] of active.entries()){
   const photos=(db.photos||[]).filter(p=>p.eid===event.id),has=(p,s='')=>blobs.has(p.id+s),onDisk=p=>/^p_[a-f0-9]{16}$/.test(p.id)&&fs.existsSync(path.join(folder,p.id));
   console.log(JSON.stringify({liveEvent:i+1,photos:photos.length,postgresRecords:photos.filter(p=>p.storage==='postgres').length,originalsInDatabase:photos.filter(p=>has(p)).length,thumbnailsInDatabase:photos.filter(p=>has(p,'.t')).length,webInDatabase:photos.filter(p=>has(p,'.w')).length,originalsOnLaptop:photos.filter(onDisk).length,missingEverywhere:photos.filter(p=>!has(p)&&!onDisk(p)&&p.storage!=='s3').length}));
  }
  if(!active.length)console.log('No active events found.');
 }finally{await pool.end()}
}
main().catch(e=>{console.error('Diagnostic stopped:',e.code||e.message);process.exitCode=1;});
