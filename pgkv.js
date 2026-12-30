'use strict';
/* PostgreSQL key-value persistence (needs: npm install pg). Stores the app state and face codes in one small table,
   so Postgres gives you durability, backups and managed hosting, with advisory locking for serverless concurrency. */
module.exports.open = async url => {
  const { singleFlight, batchPresence, batchWrites, batchReadMap, batchResults, queueFull } = require('./scalability');
  let pg; try { pg = require('pg'); } catch (e) { throw new Error('DATABASE_URL is set but the "pg" package is missing. Run: npm install pg'); }
  // Remote database connections must authenticate the server certificate and hostname.
  // pg parses URL SSL options after the supplied object, so enforce verify-full in both.
  const parsed=new URL(url);
  const local=['localhost','127.0.0.1','[::1]'].includes(parsed.hostname.toLowerCase());
  const useSsl=process.env.PGSSL==='1'||!local||['require','verify-ca','verify-full'].includes(parsed.searchParams.get('sslmode'));
  if(useSsl){
    parsed.searchParams.delete('ssl');parsed.searchParams.set('sslmode','verify-full');
    // Supabase uses a provider CA for its shared database pooler. Only trust
    // the official bundled CA for Supabase hosts, never the peer's own cert.
    const hostname=parsed.hostname.toLowerCase();
    const supabase=hostname.endsWith('.pooler.supabase.com')||/^db\.[a-z0-9-]+\.supabase\.co$/.test(hostname);
    if(supabase&&!parsed.searchParams.has('sslrootcert')){
      const ca=require('node:path').join(__dirname,'certs','supabase-ca.crt');
      if(require('node:fs').existsSync(ca))parsed.searchParams.set('sslrootcert',ca);
    }
  }
  else {parsed.searchParams.delete('ssl');parsed.searchParams.set('sslmode','disable');}
  const max = Math.max(2, Math.min(32, Number(process.env.PG_POOL_MAX) || (process.env.VERCEL?4:8)));
  const pool = new pg.Pool({ connectionString: parsed.toString(), max: Math.floor(max), connectionTimeoutMillis: 20000, idleTimeoutMillis: process.env.VERCEL?30000:300000, keepAlive: true, ssl: useSsl ? { rejectUnauthorized: true } : false });
  pool.on('error', err => console.error('[Storage] idle PostgreSQL connection error:', err.code || 'connection lost'));
  /* Queue background writes locally. Each withLock() holds a pool client while it waits for the
     Postgres advisory lock, so letting several run at once can exhaust this pool (the lock holder
     then waits forever for a client to read/write state). One at a time keeps a client free. */
  let lockChain = Promise.resolve();
  const tx = new (require('node:async_hooks').AsyncLocalStorage)();const quotaTotals=new WeakMap();
  const maxPending=Math.max(128,Math.min(4096,Number(process.env.PG_MAX_PENDING)||2048));let pendingQueries=0;
  const query=async(...args)=>{const client=tx.getStore();if(client)return client.query(...args);if(pendingQueries>=maxPending)throw queueFull();pendingQueries++;try{return await pool.query(...args);}finally{pendingQueries--;}};
  const readBlob = async k => { const r=await query('select v from vl_blobs where k=$1',[k]); return r.rows[0] ? r.rows[0].v : null; };
  const readPresence = async keys => { if(!keys.length)return new Set(); const r=await query('select k from vl_blobs where k = any($1::text[])',[keys]); return new Set(r.rows.map(row=>row.k)); };
  const blobFlight = singleFlight(256), presenceBatch = batchPresence(readPresence);
  const writeCountBatch=async items=>{
    const sums=new Map();
    for(const {eid,d} of items){const v=sums.get(eid)||[0,0,0,0];['searches','matches','single','zip'].forEach((k,i)=>v[i]+=d[k]||0);sums.set(eid,v);}
    const entries=[...sums].sort((a,b)=>a[0].localeCompare(b[0]));
    await query('insert into vl_guest_counts (eid, searches, matches, single, zip) select eid, searches, matches, single, zip from unnest($1::text[],$2::bigint[],$3::bigint[],$4::bigint[],$5::bigint[]) as u(eid,searches,matches,single,zip) order by eid on conflict (eid) do update set searches=vl_guest_counts.searches+excluded.searches, matches=vl_guest_counts.matches+excluded.matches, single=vl_guest_counts.single+excluded.single, zip=vl_guest_counts.zip+excluded.zip',[entries.map(e=>e[0]),...Array.from({length:4},(_,i)=>entries.map(e=>e[1][i]))]);
  };
  const countBatch=batchWrites(writeCountBatch);
  const writeTicketBatch=async items=>{
    await query('insert into vl_kv (k,v,updated) select k,v,clock_timestamp() from unnest($1::text[],$2::bytea[]) as u(k,v) on conflict (k) do update set v=excluded.v,updated=greatest(clock_timestamp(),vl_kv.updated+interval \'1 microsecond\')',[items.map(x=>x.k),items.map(x=>x.buf)]);
  };
  const ticketBatch=batchWrites(writeTicketBatch);
  const readGuestCounts=async ids=>{if(!ids.length)return new Map();const r=await query('select eid, searches, matches, single, zip from vl_guest_counts where eid=any($1::text[])',[ids]);return new Map(r.rows.map(row=>[row.eid,row]));};
  const countReads=batchReadMap(readGuestCounts);
  const readTickets=async keys=>{const r=await query('select k, v from vl_kv where k = any($1::text[])',[keys]);return new Map(r.rows.map(row=>[row.k,row.v]));};
  const ticketReads=batchReadMap(readTickets);
  const readBlobSizes=async keys=>{
    if(!keys.length)return new Map();
    const r=await query('select k, octet_length(v) as bytes from vl_blobs where k = any($1::text[])',[keys]);
    return new Map(r.rows.map(row=>[row.k,Number(row.bytes)]));
  };
  const blobSizeReads=batchReadMap(readBlobSizes);
  // Atomic per-key admission for high-volume guest requests. Sorted keys
  // avoid lock-order inversion; earliest request time is conservative at a
  // window boundary. Keep individual auth/password checks on the old path.
  const guestLimitBatch=batchResults(async requests=>{
    const groups=new Map(),out=new Array(requests.length);
    for(let i=0;i<requests.length;i++){const req=requests[i],policy=req.max+':'+req.win;if(!groups.has(policy))groups.set(policy,{max:req.max,win:req.win,keys:new Map()});const group=groups.get(policy),item=group.keys.get(req.k)||{indices:[],at:req.at};item.at=Math.min(item.at,req.at);item.indices.push(i);group.keys.set(req.k,item);}
    for(const group of groups.values()){
      const entries=[...group.keys].sort((a,b)=>a[0].localeCompare(b[0]));
      const args=[entries.map(([k])=>k),entries.map(([,v])=>v.indices.length),entries.map(([,v])=>v.at),group.max,group.win];
      const result=await query("insert into vl_auth_limits (k,hits,expires) select k,n,request_at+$5::bigint from unnest($1::text[],$2::integer[],$3::bigint[]) as u(k,n,request_at) order by k on conflict(k) do update set hits=case when vl_auth_limits.expires<=excluded.expires-$5::bigint then excluded.hits else least(vl_auth_limits.hits+excluded.hits,$4::integer+excluded.hits) end, expires=case when vl_auth_limits.expires<=excluded.expires-$5::bigint then excluded.expires else vl_auth_limits.expires end returning k,hits,expires",args);
      const returned=new Map(result.rows.map(row=>[row.k,{hits:Number(row.hits),expires:Number(row.expires)}]));
      for(const [key,item] of entries){const row=returned.get(key),hits=row?.hits;if(!Number.isSafeInteger(hits)||hits<item.indices.length||!Number.isSafeInteger(row?.expires))throw Error('Invalid shared limit result');const allowed=Math.max(0,Math.min(item.indices.length,group.max-(hits-item.indices.length)));item.indices.forEach((i,j)=>out[i]={ok:true,value:j<allowed&&requests[i].at<row.expires});}
    }
    return out;
  },{chunkSize:250,maxPending:4096});

  try {
    await pool.query('create table if not exists vl_kv (k text primary key, v bytea not null, updated timestamptz default now())');
    await pool.query("create index if not exists vl_guest_tickets_updated on vl_kv (updated) where k ~ '^tk_[0-9a-f]{32}$'");
    await pool.query('create table if not exists vl_blobs (k text primary key, v bytea not null, created timestamptz default now())');
    await pool.query('create table if not exists vl_guest_counts (eid text primary key, searches bigint not null default 0, matches bigint not null default 0, single bigint not null default 0, zip bigint not null default 0)');
    await pool.query('create table if not exists vl_uploader_usage (tid text primary key, used bigint not null)');
    await pool.query('create table if not exists vl_auth_limits (k text primary key, hits integer not null, expires bigint not null)');
    await pool.query('create index if not exists vl_auth_limits_expiry on vl_auth_limits (expires)');
    await pool.query('create table if not exists vl_camera_heartbeat (tid text primary key, at bigint not null, event_id text not null, folders_ok boolean not null, queued integer not null)');
    await pool.query('create table if not exists vl_service_errors (bucket bigint primary key, errors bigint not null)');
  } catch (err) {
    await pool.end().catch(() => {});
    if (!err.message && Array.isArray(err.errors) && err.errors.length) {
      err.message = err.errors.map(e => e.message).filter(Boolean).join('; ');
    }
    throw err;
  }
  return {
    kind: 'postgres',
    async authLimit(k,max,win,at){
      // A single atomic upsert across all instances; no catalog/face rewrite.
      const r=await query('insert into vl_auth_limits (k,hits,expires) values ($1,1,$2::bigint+$3::bigint) on conflict(k) do update set hits=case when vl_auth_limits.expires<=$2::bigint then 1 else least(vl_auth_limits.hits+1,$4::integer+1) end, expires=case when vl_auth_limits.expires<=$2 then $2::bigint+$3::bigint else vl_auth_limits.expires end returning hits',[k,at,win,max]);
      return Number(r.rows[0]?.hits)<=max;
    },
    async guestRateLimit(k,max,win,at){return guestLimitBatch({k,max,win,at});},
    async pruneAuthLimits(at){await query('delete from vl_auth_limits where expires<=$1',[at]);},
    async getBlobTotalBytes(){const r=await query('select coalesce(sum(octet_length(v)), 0)::bigint as bytes from vl_blobs where k <> $1',['']);return Number(r.rows[0].bytes)||0;},
    async get(k) { const r = await query('select v from vl_kv where k=$1', [k]); return r.rows[0] ? r.rows[0].v : null; },
    // A single MVCC snapshot for catalog and faces, without returning unchanged bytes.
    async getCatalogDelta(dbTs,facesTs,force){
      const r=await query("select k, (extract(epoch from updated)*1000000)::bigint as ts, case when $3::boolean or (extract(epoch from updated)*1000000)::bigint > case when k='db' then $1::bigint else $2::bigint end then v else null end as v from vl_kv where k in ('db','faces')",[dbTs,facesTs,!!force]);
      return new Map(r.rows.map(row=>[row.k,{ts:Number(row.ts)||0,v:row.v}]));
    },
    async getMeta(keys) {
      const r = await query('select k, (extract(epoch from updated) * 1000000)::bigint as ts from vl_kv where k = any($1)', [keys]);
      const out = {};
      for (const row of r.rows) out[row.k] = Number(row.ts) || 0;
      return out;
    },
    async getWithTs(k) {
      const r = await query('select v, (extract(epoch from updated) * 1000000)::bigint as ts from vl_kv where k=$1', [k]);
      return r.rows[0] ? { v: r.rows[0].v, ts: Number(r.rows[0].ts) || 0 } : null;
    },
    async set(k, buf) {
      const r = await query('insert into vl_kv (k, v, updated) values ($1, $2, clock_timestamp()) on conflict (k) do update set v = excluded.v, updated = greatest(clock_timestamp(), vl_kv.updated + interval \'1 microsecond\') returning (extract(epoch from updated) * 1000000)::bigint as ts', [k, buf]);
      return r.rows[0] ? Number(r.rows[0].ts) || Date.now() * 1000 : Date.now() * 1000;
    },
    async del(k) { await query('delete from vl_kv where k=$1', [k]); },
    async putBlob(k, buf) {if(tx.getStore())quotaTotals.delete(tx.getStore()); await query('insert into vl_blobs (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v', [k, buf]); },
    // Call inside withLock() so all photo writers share the same transactional budget.
    async putBlobLimited(k, buf, maxBytes) {
      const client=tx.getStore();if(!client)throw new Error('Photo write requires a transaction');
      let otherBytes;if(quotaTotals.has(client)){const r=await query('select k, octet_length(v) as bytes from vl_blobs where k = any($1::text[])',[[k]]);otherBytes=quotaTotals.get(client)-(Number(r.rows[0]?.bytes)||0);}else{const r=await query('select coalesce(sum(octet_length(v)), 0)::bigint as bytes from vl_blobs where k <> $1',[k]);otherBytes=Number(r.rows[0].bytes);}
      if(otherBytes+buf.length>maxBytes)throw Object.assign(new Error('PostgreSQL photo storage limit reached'),{code:'PHOTO_STORAGE_LIMIT'});
      await query('insert into vl_blobs (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v',[k,buf]);quotaTotals.set(client,otherBytes+buf.length);
    },
    async getBlob(k) { return tx.getStore() ? readBlob(k) : blobFlight(k,()=>readBlob(k)); },
    async hasBlobs(keys) { return tx.getStore() ? readPresence(keys) : presenceBatch(keys); },
    async getBlobSizes(keys) {
      return !keys.length?new Map():tx.getStore()?readBlobSizes(keys):blobSizeReads(keys);
    },
    async delBlob(k) {if(tx.getStore())quotaTotals.delete(tx.getStore()); await query('delete from vl_blobs where k=$1', [k]); },
    // Independent atomic counters avoid rewriting the event and face catalog on every guest action.
    async bumpGuestCounts(eid, d) {
      return tx.getStore()?writeCountBatch([{eid,d}]):countBatch({eid,d});
    },
    async pruneGuestTickets(){const r=await query("delete from vl_kv where k in (select k from vl_kv where k ~ '^tk_[0-9a-f]{32}$' and updated < now() - interval '9 hours' order by updated limit 1000)");return r.rowCount||0;},
    async putGuestTicket(k,buf) {return tx.getStore()?writeTicketBatch([{k,buf}]):ticketBatch({k,buf});},
    async getGuestCounts(ids){return !ids.length?new Map():tx.getStore()?readGuestCounts(ids):countReads(ids);},
    async getGuestTicket(key){const rows=await (tx.getStore()?readTickets([key]):ticketReads([key]));return rows.get(key)||null;},
    async recordUploaderHeartbeat(tid,at,eventId,foldersOk,queued){
      await query('insert into vl_camera_heartbeat (tid,at,event_id,folders_ok,queued) values ($1,$2,$3,$4,$5) on conflict(tid) do update set at=excluded.at,event_id=excluded.event_id,folders_ok=excluded.folders_ok,queued=excluded.queued where vl_camera_heartbeat.at<=excluded.at',[tid,at,eventId,foldersOk,queued]);
    },
    async getUploaderHeartbeats(ids){
      if(!ids.length)return new Map();
      const r=await query('select tid,at,event_id,folders_ok,queued from vl_camera_heartbeat where tid=any($1::text[])',[ids]);
      return new Map(r.rows.map(x=>[x.tid,{at:Number(x.at),eventId:x.event_id,foldersOk:x.folders_ok,queued:Number(x.queued)}]));
    },
    async deleteUploaderHeartbeat(tid){await query('delete from vl_camera_heartbeat where tid=$1',[tid]);},
    async recordServiceError(bucket){
      await query('insert into vl_service_errors (bucket,errors) values ($1,1) on conflict(bucket) do update set errors=vl_service_errors.errors+1',[bucket]);
      await query('delete from vl_service_errors where bucket<$1',[bucket-7*86400000]);
    },
    async serviceErrorTotals(at){
      const r=await query('select coalesce(sum(errors) filter(where bucket>=$1),0)::bigint as recent, coalesce(sum(errors),0)::bigint as week from vl_service_errors where bucket>=$2',[at-3600000,at-7*86400000]);
      return {lastHour:Number(r.rows[0]?.recent)||0,last7Days:Number(r.rows[0]?.week)||0};
    },
    async recordUploaderUsage(tid, used) {
      await query('insert into vl_uploader_usage (tid, used) values ($1,$2) on conflict (tid) do update set used=greatest(vl_uploader_usage.used,excluded.used)',[tid,used]);
    },
    async getUploaderUsage(ids) {
      if(!ids.length)return new Map();
      const r=await query('select tid, used from vl_uploader_usage where tid=any($1::text[])',[ids]);
      return new Map(r.rows.map(row=>[row.tid,Number(row.used)]));
    },
    async withLock(fn, lockId = 42819) {
      const run = async () => {
        const client = await pool.connect();quotaTotals.delete(client);
        try {
          await client.query('begin');
          await client.query("set local lock_timeout = '15s'");
          await client.query('select pg_advisory_xact_lock($1)', [lockId]);
          const res = await tx.run(client, () => fn(client));
          await client.query('commit');
          return res;
        } catch (e) {
          await client.query('rollback').catch(() => {});
          throw e;
        } finally {
          quotaTotals.delete(client);client.release();
        }
      };
      const next = lockChain.then(run, run);
      lockChain = next.then(() => {}, () => {});
      return next;
    },
    diagnostics(){return {poolMax:Math.floor(max),pendingQueries,maxPending,waitingClients:Number(pool.waitingCount)||0};},
    async close() { await pool.end(); },
  };
};
