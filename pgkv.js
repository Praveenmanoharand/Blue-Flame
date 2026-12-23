'use strict';
/* PostgreSQL key-value persistence (needs: npm install pg). Stores the app state and face codes in one small table,
   so Postgres gives you durability, backups and managed hosting, with advisory locking for serverless concurrency. */
module.exports.open = async url => {
  let pg; try { pg = require('pg'); } catch (e) { throw new Error('DATABASE_URL is set but the "pg" package is missing. Run: npm install pg'); }
  const useSsl = process.env.PGSSL === '1' || (!/sslmode=disable/i.test(url) && !/localhost|127\.0\.0\.1/.test(url));
  const pool = new pg.Pool({ connectionString: url, max: 8, connectionTimeoutMillis: 20000, idleTimeoutMillis: 300000, keepAlive: true, ssl: useSsl ? { rejectUnauthorized: false } : undefined });
  pool.on('error', err => console.error('[Storage] idle PostgreSQL connection error:', err.code || 'connection lost'));
  /* Queue background writes locally. Each withLock() holds a pool client while it waits for the
     Postgres advisory lock, so letting several run at once can exhaust this pool (the lock holder
     then waits forever for a client to read/write state). One at a time keeps a client free. */
  let lockChain = Promise.resolve();
  const tx = new (require('node:async_hooks').AsyncLocalStorage)();
  const query = (...args) => (tx.getStore() || pool).query(...args);
  try {
    await pool.query('create table if not exists vl_kv (k text primary key, v bytea not null, updated timestamptz default now())');
    await pool.query('create table if not exists vl_blobs (k text primary key, v bytea not null, created timestamptz default now())');
    await pool.query('create table if not exists vl_guest_counts (eid text primary key, searches bigint not null default 0, matches bigint not null default 0, single bigint not null default 0, zip bigint not null default 0)');
  } catch (err) {
    await pool.end().catch(() => {});
    if (!err.message && Array.isArray(err.errors) && err.errors.length) {
      err.message = err.errors.map(e => e.message).filter(Boolean).join('; ');
    }
    throw err;
  }
  return {
    kind: 'postgres',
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
    async getBlob(k) { const r = await query('select v from vl_blobs where k=$1', [k]); return r.rows[0] ? r.rows[0].v : null; },
    async hasBlobs(keys) { if(!keys.length)return new Set(); const r=await query('select k from vl_blobs where k = any($1::text[])',[keys]); return new Set(r.rows.map(row=>row.k)); },
    async delBlob(k) { await query('delete from vl_blobs where k=$1', [k]); },
    // Independent atomic counters avoid rewriting the event and face catalog on every guest action.
    async bumpGuestCounts(eid, d) {
      await query('insert into vl_guest_counts (eid, searches, matches, single, zip) values ($1,$2,$3,$4,$5) on conflict (eid) do update set searches=vl_guest_counts.searches+excluded.searches, matches=vl_guest_counts.matches+excluded.matches, single=vl_guest_counts.single+excluded.single, zip=vl_guest_counts.zip+excluded.zip', [eid,d.searches||0,d.matches||0,d.single||0,d.zip||0]);
    },
    async getGuestCounts(ids) {
      if (!ids.length) return new Map();
      const r = await query('select eid, searches, matches, single, zip from vl_guest_counts where eid=any($1::text[])', [ids]);
      return new Map(r.rows.map(r=>[r.eid,r]));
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
