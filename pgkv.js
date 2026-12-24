'use strict';
/* PostgreSQL key-value persistence (needs: npm install pg). Stores the app state and face codes in one small table,
   so Postgres gives you durability, backups and managed hosting, with advisory locking for serverless concurrency. */
module.exports.open = async url => {
  const { singleFlight, batchPresence, batchWrites } = require('./scalability');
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
  const max = Math.max(2, Math.min(32, Number(process.env.PG_POOL_MAX) || 8));
  const pool = new pg.Pool({ connectionString: parsed.toString(), max: Math.floor(max), connectionTimeoutMillis: 20000, idleTimeoutMillis: 300000, keepAlive: true, ssl: useSsl ? { rejectUnauthorized: true } : false });
  pool.on('error', err => console.error('[Storage] idle PostgreSQL connection error:', err.code || 'connection lost'));
  /* Queue background writes locally. Each withLock() holds a pool client while it waits for the
     Postgres advisory lock, so letting several run at once can exhaust this pool (the lock holder
     then waits forever for a client to read/write state). One at a time keeps a client free. */
  let lockChain = Promise.resolve();
  const tx = new (require('node:async_hooks').AsyncLocalStorage)();
  const query = (...args) => (tx.getStore() || pool).query(...args);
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
  try {
    await pool.query('create table if not exists vl_kv (k text primary key, v bytea not null, updated timestamptz default now())');
    await pool.query('create table if not exists vl_blobs (k text primary key, v bytea not null, created timestamptz default now())');
    await pool.query('create table if not exists vl_guest_counts (eid text primary key, searches bigint not null default 0, matches bigint not null default 0, single bigint not null default 0, zip bigint not null default 0)');
    await pool.query('create table if not exists vl_uploader_usage (tid text primary key, used bigint not null)');
    await pool.query('create table if not exists vl_auth_limits (k text primary key, hits integer not null, expires bigint not null)');
    await pool.query('create index if not exists vl_auth_limits_expiry on vl_auth_limits (expires)');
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
    async pruneAuthLimits(at){await query('delete from vl_auth_limits where expires<=$1',[at]);},
    async getBlobTotalBytes(){const r=await query('select coalesce(sum(octet_length(v)), 0)::bigint as bytes from vl_blobs where k <> $1',['']);return Number(r.rows[0].bytes)||0;},
    async get(k) { const r = await query('select v from vl_kv where k=$1', [k]); return r.rows[0] ? r.rows[0].v : null; },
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
    async putBlob(k, buf) { await query('insert into vl_blobs (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v', [k, buf]); },
    // Call inside withLock() so all photo writers share the same transactional budget.
    async putBlobLimited(k, buf, maxBytes) {
      if (!tx.getStore()) throw new Error('Photo write requires a transaction');
      const r = await query('select coalesce(sum(octet_length(v)), 0)::bigint as bytes from vl_blobs where k <> $1', [k]);
      if (Number(r.rows[0].bytes) + buf.length > maxBytes) throw Object.assign(new Error('PostgreSQL photo storage limit reached'), {code:'PHOTO_STORAGE_LIMIT'});
      await query('insert into vl_blobs (k, v) values ($1, $2) on conflict (k) do update set v = excluded.v', [k, buf]);
    },
    async getBlob(k) { return tx.getStore() ? readBlob(k) : blobFlight(k,()=>readBlob(k)); },
    async hasBlobs(keys) { return tx.getStore() ? readPresence(keys) : presenceBatch(keys); },
    async getBlobSizes(keys) {
      if (!keys.length) return new Map();
      const r = await query('select k, octet_length(v) as bytes from vl_blobs where k = any($1::text[])', [keys]);
      return new Map(r.rows.map(row=>[row.k,Number(row.bytes)]));
    },
    async delBlob(k) { await query('delete from vl_blobs where k=$1', [k]); },
    // Independent atomic counters avoid rewriting the event and face catalog on every guest action.
    async bumpGuestCounts(eid, d) {
      return tx.getStore()?writeCountBatch([{eid,d}]):countBatch({eid,d});
    },
    async putGuestTicket(k,buf) {return tx.getStore()?writeTicketBatch([{k,buf}]):ticketBatch({k,buf});},
    async getGuestCounts(ids) {
      if (!ids.length) return new Map();
      const r = await query('select eid, searches, matches, single, zip from vl_guest_counts where eid=any($1::text[])', [ids]);
      return new Map(r.rows.map(r=>[r.eid,r]));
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
        const client = await pool.connect();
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
          client.release();
        }
      };
      const next = lockChain.then(run, run);
      lockChain = next.then(() => {}, () => {});
      return next;
    },
    async close() { await pool.end(); },
  };
};
