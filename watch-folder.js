#!/usr/bin/env node
'use strict';
/* BlueFlame camera folder watcher (zero dependencies, Node 18+).
   Watches one or MORE folders (Canon + Sony together) and uploads every new photo to your BlueFlame event.
   Any camera works, as long as its software/transfer puts JPEG files into a folder on this laptop.

   node watch-folder.js --server http://localhost:8080 --token vlu_xxxx --event "Priya & Arun" \
        --watch "D:\Canon=Canon" --watch "D:\Sony=Sony"

   Options (or env VOWLENS_SERVER / VOWLENS_TOKEN / VOWLENS_EVENT):
     --server URL      your BlueFlame server (default http://localhost:8080)
     --token  TOKEN    uploader token (create it in Admin > Settings > Camera uploader)
     --event  NAME|ID  event to upload into (name match, or the id)
     --watch  DIR[=Label]  folder to watch, repeat for more cameras. Label shows on the photos
     --backfill        also upload photos already in the folders (default: only NEW photos)
     --concurrency N   parallel uploads (default 2)                                        */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const args = process.argv.slice(2), opt = { watch: [] };
for (let i = 0; i < args.length; i++) {
  const a = args[i]; if (!a.startsWith('--')) continue; const k = a.slice(2);
  if (k === 'backfill') { opt.backfill = true; continue; }
  const v = args[++i]; if (k === 'watch') opt.watch.push(v); else opt[k] = v;
}
const SERVER = (opt.server || process.env.VOWLENS_SERVER || 'http://localhost:8080').replace(/\/$/, '');
const TOKEN = opt.token || process.env.VOWLENS_TOKEN || '', EVENT = opt.event || process.env.VOWLENS_EVENT || '';
const CONC = Math.max(1, Math.min(6, +opt.concurrency || 2));
const OK_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']), MAX = 25e6;
const log = (...a) => console.log(new Date().toLocaleTimeString([], { hour12: false }), ...a);
const H = (extra = {}) => ({ Authorization: 'Bearer ' + TOKEN, 'X-Requested-With': 'blueflame', ...extra });
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (!TOKEN || !EVENT || !opt.watch.length) {
  console.log(`\nUsage:\n  node watch-folder.js --token vlu_xxxx --event "Event name" --watch "D:\\Canon=Canon" --watch "D:\\Sony=Sony" [--server http://localhost:8080] [--backfill]\n\nCreate the token in the admin site: Settings > Camera uploader.\n`);
  process.exit(1);
}
const folders = opt.watch.map(w => { const i = w.lastIndexOf('='); const dir = path.resolve(i > 0 && !/^[a-zA-Z]:[\\/]?$/.test(w.slice(0, i)) ? w.slice(0, i) : w), label = i > 0 && !/^[a-zA-Z]:[\\/]?$/.test(w.slice(0, i)) ? w.slice(i + 1) : path.basename(dir); return { dir, label: label.slice(0, 24) }; });
for (const f of folders) if (!fs.existsSync(f.dir) || !fs.statSync(f.dir).isDirectory()) { console.error('Folder not found: ' + f.dir); process.exit(1); }

const STATE = path.join(process.cwd(), '.vowlens-watch-state.json'); let state = { done: {} };
try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { /* fresh start */ }
const saveState = () => { try { fs.writeFileSync(STATE, JSON.stringify(state)); } catch (e) { /* ignore */ } };
const keyOf = (fp, st) => `${fp}|${st.size}|${Math.round(st.mtimeMs)}`;

async function api(m, p, body) {
  const r = await fetch(SERVER + p, { method: m, headers: H(body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch (e) { /* not json */ } if (!r.ok) { const er = new Error((j && j.error) || 'HTTP ' + r.status); er.status = r.status; throw er; } return j;
}
function walk(dir, depth = 0, out = []) {
  let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of ents) {
    if (e.name.startsWith('.') || e.name.startsWith('~') || e.name.startsWith('._')) continue; const fp = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < 3) walk(fp, depth + 1, out); } else if (OK_EXT.has(path.extname(e.name).toLowerCase()) && !/\.(tmp|part|crdownload)$/i.test(e.name)) out.push(fp);
  } return out;
}
function jpegComplete(fp, size) { if (!/\.jpe?g$/i.test(fp)) return true; try { const fd = fs.openSync(fp, 'r'), b = Buffer.alloc(2); fs.readSync(fd, b, 0, 2, Math.max(0, size - 2)); fs.closeSync(fd); return b[0] === 0xFF && b[1] === 0xD9; } catch (e) { return false; } }

(async () => {
  let health = {};
  try { health = await api('GET', '/api/health'); } catch (e) {}
  let ev;
  try {
    const list = (await api('GET', '/api/events')).events, q = EVENT.toLowerCase();
    ev = list.find(e => e.id === EVENT) || list.filter(e => e.name.toLowerCase() === q)[0] || list.filter(e => e.name.toLowerCase().includes(q))[0];
    if (!ev) { console.error('Event not found: "' + EVENT + '". Events on this server:\n' + list.map(e => '  - ' + e.name + '  [' + e.status + ']').join('\n')); process.exit(1); }
  } catch (e) { console.error('Could not reach BlueFlame: ' + e.message + (e.status === 401 ? ' (check the token)' : '')); process.exit(1); }
  log(`Connected. Event: "${ev.name}" (${ev.status}).`); folders.forEach(f => log(`Watching  ${f.dir}   [${f.label}]`));
  if (ev.status !== 'Live') log('Note: the event is not Live yet. Photos upload fine; set it Live in the admin before guests scan.');

  const seen = new Map(), queue = []; let active = 0, up = 0, dup = 0, fail = 0;
  /* a file is ready when its size+time stayed the same for 1.2 s (the camera finished writing it) and a JPEG ends with its end marker */
  async function scan() {
    for (const f of folders) for (const fp of walk(f.dir)) {
      let st; try { st = fs.statSync(fp); } catch (e) { continue; }
      const key = keyOf(fp, st); if (state.done[key]) continue; let s = seen.get(fp);
      if (s && s.skip && s.key === key) continue;
      if (!s || s.key !== key) { s = { key, since: Date.now(), queued: false, label: f.label }; seen.set(fp, s); }
      if (s.queued || st.size === 0) continue;
      const age = Date.now() - s.since;
      if (age > 1200 && (jpegComplete(fp, st.size) || age > 6000)) { s.queued = true; queue.push({ fp, key, label: s.label }); }
    }
  }
  const extMime = fp => /\.png$/i.test(fp) ? 'image/png' : /\.webp$/i.test(fp) ? 'image/webp' : 'image/jpeg';
  async function send(job) {
    const { fp, key, label } = job, name = path.basename(fp);
    let st; try { st = fs.statSync(fp); } catch (e) { return; } if (st.size > MAX) { log(`Skipped ${name}: larger than 25 MB`); state.done[key] = 1; return; }
    const buf = fs.readFileSync(fp), hash = crypto.createHash('sha256').update(buf).digest('hex');
    for (let n = 0; n < 8; n++) {
      try {
        if ((await api('POST', `/api/events/${ev.id}/has`, { hashes: [hash] })).have.length) { dup++; state.done[key] = 1; log(`Already there  ${name}`); return; }
        if (health.s3) {
          const pre = await api('POST', `/api/events/${ev.id}/photos/presign`, { name, size: buf.length, mime: extMime(fp), hash }).catch(er => { if (er.status === 409) return { dup: true }; throw er; });
          if (pre.dup) { dup++; state.done[key] = 1; log(`Duplicate  ${name}  [${label}]`); return; }
          if (pre.direct && pre.uploadUrl) {
            const upR = await fetch(pre.uploadUrl, { method: 'PUT', body: buf });
            if (!upR.ok) throw new Error('S3 PUT HTTP ' + upR.status);
            await api('POST', `/api/events/${ev.id}/photos/complete`, { photoId: pre.photoId, name, size: buf.length, mime: extMime(fp), hash, src: label });
            up++; state.done[key] = 1; log(`Uploaded  ${name}  [${label}]  (${(buf.length / 1e6).toFixed(1)} MB)`); return;
          }
        }
        const r = await fetch(`${SERVER}/api/events/${ev.id}/photos`, { method: 'POST', headers: H({ 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(name), 'X-Source': label }), body: buf });
        if (r.status === 201 || r.status === 409) { r.status === 201 ? up++ : dup++; state.done[key] = 1; log(`${r.status === 201 ? 'Uploaded' : 'Duplicate'}  ${name}  [${label}]  (${(buf.length / 1e6).toFixed(1)} MB)`); return; }
        if ([400, 401, 403, 404, 413, 415].includes(r.status)) { fail++; state.done[key] = 1; log(`Rejected ${name}: HTTP ${r.status}`); return; }
        throw new Error('HTTP ' + r.status);
      } catch (e) { const wait = Math.min(30, 2 ** n); log(`Upload problem for ${name} (${e.message}). Retrying in ${wait}s`); await sleep(wait * 1000); }
    }
    fail++; log(`Gave up on ${name}`);
  }
  const pump = () => { while (active < CONC && queue.length) { const j = queue.shift(); active++; send(j).finally(() => { active--; saveState(); }); } };
  if (!opt.backfill) for (const f of folders) for (const fp of walk(f.dir)) { try { seen.set(fp, { key: keyOf(fp, fs.statSync(fp)), skip: true }); } catch (e) { /* gone */ } }
  log(opt.backfill ? 'Backfill on: photos already in the folders will be uploaded too.' : 'Waiting for NEW photos...');
  setInterval(() => { scan().then(pump).catch(e => log('Scan error: ' + e.message)); }, 1000);
  setInterval(() => log(`Status: ${up} uploaded, ${dup} duplicates, ${fail} failed, ${queue.length + active} waiting`), 60000);
  process.on('SIGINT', () => { saveState(); log(`Stopped. ${up} uploaded.`); process.exit(0); });
})();
