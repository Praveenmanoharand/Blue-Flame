'use strict';
/* One-time / manual sync of local data/ (db.json, faces.bin, photos/) into PostgreSQL (DATABASE_URL). */
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
if (!process.env.DATABASE_URL && fs.existsSync(path.join(ROOT, '.env'))) {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}
if (!process.env.DATABASE_URL) {
  console.error('Set DATABASE_URL first (or put it in .env)');
  process.exit(1);
}

const DATA = path.join(ROOT, 'data');
const DBF = path.join(DATA, 'db.json');
const FBIN = path.join(DATA, 'faces.bin');
const PH = path.join(DATA, 'photos');
const pgkv = require('../pgkv');

(async () => {
  const kv = await pgkv.open(process.env.DATABASE_URL);
  try {
    if (fs.existsSync(DBF)) {
      const dbObj = JSON.parse(fs.readFileSync(DBF, 'utf8'));
      dbObj.admin = null; // Let Vercel ADMIN_EMAIL / ADMIN_PASSWORD env vars manage admin login
      await kv.set('db', Buffer.from(JSON.stringify(dbObj), 'utf8'));
      console.log(`Synced db.json (${(dbObj.events || []).length} events, ${(dbObj.photos || []).length} photos)`);
    }
    if (fs.existsSync(FBIN)) {
      const fb = fs.readFileSync(FBIN);
      await kv.set('faces', fb);
      console.log(`Synced faces.bin (${Math.floor(fb.length / 560)} face descriptors)`);
    }
    if (fs.existsSync(PH)) {
      const files = fs.readdirSync(PH);
      let n = 0;
      for (const f of files) {
        const fp = path.join(PH, f);
        if (!fs.statSync(fp).isFile()) continue;
        await kv.putBlob(f, fs.readFileSync(fp));
        n++;
      }
      console.log(`Synced ${n} photo/thumb/web files to vl_blobs`);
    }
    console.log('Sync complete!');
  } finally {
    await kv.close();
  }
})().catch(err => {
  console.error('Sync failed:', err);
  process.exit(1);
});
