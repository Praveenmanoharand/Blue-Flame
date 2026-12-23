'use strict';
// Copies only the chosen event's local photo bytes into the live database.
// Never replaces the database or face index with the laptop's stale snapshot.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const photoRoot = path.join(process.env.DATA_DIR || path.join(__dirname,'..','data'),'photos');
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const index = args.indexOf('--event');
const eventId = index >= 0 ? args[index+1] : null;
const MAX_FILE = 4200000, MAX_TOTAL = 100 * 1024 * 1024;
async function main() {
  if(!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required. Run with node --env-file=.env.');
  const kv = await require('../pgkv').open(process.env.DATABASE_URL);
  try {
    await kv.withLock(async()=>{
      const raw = await kv.get('db');
      if(!raw) throw new Error('No existing events found in the database.');
      const db = JSON.parse(raw.toString('utf8'));
      const candidates = (db.events||[]).filter(e=>!e.revoked && (db.photos||[]).some(p=>p.eid===e.id && p.storage==='local'));
      if(args.includes('--list')) {
        for(const e of candidates) console.log(`${e.id} | ${e.status} | ${e.name}`);
        return;
      }
      const active = candidates.filter(e=>e.status==='Live');
      const event = eventId ? candidates.find(e=>e.id===eventId) : args.includes('--active') && active.length===1 ? active[0] : null;
      if(!event) throw new Error('Choose one event with --event EVENT_ID (use --list), or --active when exactly one eligible event is live.');
      const photos = db.photos.filter(p=>p.eid===event.id && p.storage==='local');
      let total = 0;
      for(const p of photos) {
        if(!/^p_[a-f0-9]{16}$/.test(p.id)) throw new Error('Unexpected photo ID; migration stopped.');
        for(const suffix of ['',...(p.t?['.t']:[]),...(p.w?['.w']:[])]) {
          const key = p.id+suffix;
          const b = await fs.readFile(path.join(photoRoot,key));
          if(b.length>MAX_FILE) throw new Error(`A file exceeds 4.2 MB (${key}); resize or use R2 later.`);
          if(!suffix && (b.length!==p.size || crypto.createHash('sha256').update(b).digest('hex')!==p.hash)) throw new Error(`Original file verification failed (${key}).`);
          total += b.length;
          if(total>MAX_TOTAL) throw new Error('Selected photos exceed the temporary storage budget.');
          if(apply) await kv.putBlobLimited(key,b,MAX_TOTAL);
        }
        if(apply) p.storage='postgres';
      }
      if(apply){event.rev=(event.rev||0)+1; await kv.set('db',Buffer.from(JSON.stringify(db),'utf8'));}
      console.log(`${apply?'Migrated':'Dry run: ready to migrate'} ${photos.length} photo records (${(total/1024/1024).toFixed(2)} MiB including previews). Local originals kept.`);
    });
  } finally { await kv.close(); }
}
main().catch(e=>{console.error('Migration stopped:', e.code || e.message);process.exitCode=1;});
