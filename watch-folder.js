#!/usr/bin/env node
'use strict';
/* PicCatchy camera folder watcher (zero dependencies, Node 18+).
   Watches one or MORE folders (Canon + Sony together) and uploads every new photo to your PicCatchy event.
   Any camera works, as long as its software/transfer puts JPEG files into a folder on this laptop.

   node watch-folder.js --server http://localhost:8080 --token vlu_xxxx --event "Priya & Arun" \
        --watch "D:\Canon=Canon" --watch "D:\Sony=Sony"

   Options (or env VOWLENS_SERVER / VOWLENS_TOKEN / VOWLENS_EVENT):
     --server URL      your PicCatchy server (default http://localhost:8080)
     --token  TOKEN    uploader token (create it in Admin > Settings > Camera uploader)
     --event  NAME|ID  event to upload into (name match, or the id)
     --function NAME   optional function gallery to put these photos in (e.g. "Haldi")
     --watch  DIR[=Label]  folder to watch, repeat for more cameras. Label shows on the photos
     --backfill        also upload photos already in the folders (default: only NEW photos)
     --concurrency N   parallel uploads (default 2)                                        */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const args = process.argv.slice(2), opt = { watch: [], replay: [] };
for (let i = 0; i < args.length; i++) {
  const a = args[i]; if (!a.startsWith('--')) continue; const k = a.slice(2);
  if (k === 'backfill' || k === 'compress') { opt[k] = true; continue; }
  const v = args[++i]; if (k === 'watch') opt.watch.push(v); else if(k==='replay-folder')opt.replay.push(path.resolve(v)); else opt[k] = v;
}
const SERVER = (opt.server || process.env.VOWLENS_SERVER || 'http://localhost:8080').replace(/\/$/, '');
const TOKEN = opt.token || process.env.VOWLENS_TOKEN || '', EVENT = opt.event || process.env.VOWLENS_EVENT || '';
const FN = opt.function || process.env.VOWLENS_FUNCTION || '';
const CONC = Math.max(1, Math.min(6, +opt.concurrency || 2));
const OK_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']), MAX = 25e6;
const log = (...a) => console.log(new Date().toLocaleTimeString([], { hour12: false }), ...a);
const H = (extra = {}) => ({ Authorization: 'Bearer ' + TOKEN, 'X-Requested-With': 'blueflame', ...(opt.session ? {'X-Connect-Session': opt.session} : {}), ...extra });
const request = (url, init = {}) => fetch(url, {...init, signal: AbortSignal.timeout(60000)});
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (!TOKEN || !EVENT || !opt.watch.length) {
  console.log(`\nUsage:\n  node watch-folder.js --token vlu_xxxx --event "Event name" [--function "Haldi"] --watch "D:\\Canon=Canon" --watch "D:\\Sony=Sony" [--server http://localhost:8080] [--backfill]\n\nCreate the token in the admin site: Settings > Camera uploader.\n`);
  process.exit(1);
}
const folders = opt.watch.map(w => { const i = w.lastIndexOf('='); const raw = i > 0 ? w.slice(0, i) : w; const isDrive = /^[a-zA-Z]:[\\/]?$/.test(raw); const dir = path.resolve(i > 0 && !isDrive ? raw : w), label = i > 0 && !isDrive ? w.slice(i + 1) : path.basename(dir); return { dir, label: label.slice(0, 24), replay: opt.replay.includes(dir) }; });
for (const f of folders) if (!fs.existsSync(f.dir) || !fs.statSync(f.dir).isDirectory()) { console.error('Folder not found: '+f.dir+'; reconnect the source before starting the uploader.');process.exit(1); }

const keyOf = (fp, st) => `${fp}|${st.size}|${Math.round(st.mtimeMs)}`;

async function api(m, p, body) {
  const r = await request(SERVER + p, { method: m, headers: H(body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch (e) { /* not json */ } if (!r.ok) { const er = new Error((j && j.error) || 'HTTP ' + r.status); er.status = r.status; er.retryAfter=Number(r.headers.get("retry-after"))||0; throw er; } return j;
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
  let health = {},ev;
  // Snapshot the pre-existing files before waiting for network access. Files
  // arriving while offline must not be mistaken for the initial baseline.
  const startupKey=crypto.createHash('sha256').update(JSON.stringify([SERVER,TOKEN,EVENT,FN,folders.map(f=>f.dir).sort()])).digest('hex').slice(0,16);
  const startupFile=path.join(process.cwd(),'.vowlens-watch-start-'+startupKey+'.json');
  let startupBaseline={};
  if(fs.existsSync(startupFile)){try{startupBaseline=JSON.parse(fs.readFileSync(startupFile,'utf8'));}catch{console.error('Startup recovery state is unreadable; check the dedicated event folder.');process.exit(1);}}
  else {for(const f of folders.filter(f=>!f.replay))for(const fp of walk(f.dir)){try{startupBaseline[keyOf(fp,fs.statSync(fp))]=1;}catch{}}
    try{fs.writeFileSync(startupFile+'.tmp',JSON.stringify(startupBaseline));fs.renameSync(startupFile+'.tmp',startupFile);}catch(e){console.error('Could not save offline recovery state: '+e.message);process.exit(1);}
  }
  let attempt=0;
  while(!ev){
  try {
    health=await api('GET','/api/health');if(health.dbOk===false)throw Error('Database unavailable');

    const list = (await api('GET', '/api/events')).events, q = EVENT.toLowerCase();
    ev = list.find(e => e.id === EVENT) || (list.filter(e => e.name.toLowerCase() === q).length === 1 ? list.find(e => e.name.toLowerCase() === q) : null) || (list.filter(e => e.name.toLowerCase().includes(q)).length === 1 ? list.find(e => e.name.toLowerCase().includes(q)) : null);
    if (!ev) { console.error('Event not found: "' + EVENT + '". Events on this server:\n' + list.map(e => '  - ' + e.name + '  [' + e.status + ']').join('\n')); process.exit(1); }
  } catch (e) {
    if([400,401,403,404].includes(e.status)){console.error('Could not reach PicCatchy: '+e.message+' (check the token and event)');process.exit(1);}
    const delay=Math.min(30000,1000*2**Math.min(attempt++,5));
    log('Connection unavailable; originals remain in camera folders. Reconnecting in '+delay/1000+'s');await sleep(delay);
  }
  }

if(opt.session){try{await api('POST','/api/connect/sessions/'+encodeURIComponent(opt.session)+'/checkin',{eventId:ev.id});log('Setup session check-in confirmed.');}catch(e){console.warn('Setup diagnostic unavailable: '+e.message+' (photo upload may still work).');}}
const scope = crypto.createHash('sha256').update(JSON.stringify([SERVER, ev.id, FN, folders.map(f=>f.dir).sort()])).digest('hex').slice(0,16);
const STATE = path.join(process.cwd(), '.vowlens-watch-state-'+scope+'.json'); let state = { done: {}, baseline: {}, initialized: false };
try { const saved = JSON.parse(fs.readFileSync(STATE, 'utf8')); if(saved && saved.done && saved.baseline) state=saved; } catch (e) { /* fresh start */ }
const saveState = () => { try { fs.writeFileSync(STATE+'.tmp', JSON.stringify(state)); fs.renameSync(STATE+'.tmp', STATE); return true; } catch (e) { log('Recovery state write failed; originals retained: '+e.message);return false; } };
  log(`Connected. Event: "${ev.name}" (${ev.status})${FN ? ' · Function: ' + FN : ''}.`); folders.forEach(f => log(`Watching  ${f.dir}   [${f.label}]`));
  if (ev.status !== 'Live') log('Note: the event is not Live yet. Photos upload fine; set it Live in the admin before guests scan.');

  const seen = new Map(), queue = []; let active = 0, up = 0, dup = 0, fail = 0;
  /* a file is ready when its size+time stayed the same for 1.2 s (the camera finished writing it) and a JPEG ends with its end marker */
  async function scan() {
    for (const f of folders) for (const fp of walk(f.dir)) {
      let st; try { st = fs.statSync(fp); } catch (e) { continue; }
      const key = keyOf(fp, st); if (state.done[key] || (!opt.backfill && !f.replay && state.baseline[key])) continue; let s = seen.get(fp);
      if (s && s.skip && s.key === key) continue;
      if (!s || s.key !== key) { s = { key, since: Date.now(), queued: false, label: f.label }; seen.set(fp, s); }
      if (s.queued || (s.retryAt || 0) > Date.now() || st.size === 0 || queue.length >= 100) continue;
      const age = Date.now() - s.since;
      if (age > 1200 && jpegComplete(fp, st.size)) { s.queued = true; queue.push({ fp, key, label: s.label }); }
    }
  }
  const extMime = fp => /\.png$/i.test(fp) ? 'image/png' : /\.webp$/i.test(fp) ? 'image/webp' : 'image/jpeg';
  async function send(job) {
    const { fp, key, label } = job;let name=path.basename(fp),mime=extMime(fp);
    let st; try { st = fs.statSync(fp); } catch (e) { return; }
    if (keyOf(fp, st) !== key) return;
    if (st.size > MAX) { log(`Skipped ${name}: larger than 25 MB; original retained`); const entry=seen.get(fp);if(entry)entry.skip=true;return; }
    let buf = await fs.promises.readFile(fp);
    if (keyOf(fp, fs.statSync(fp)) !== key || buf.length !== st.size) return;
    if(opt.compress){
      try{
        const result=await require('./delivery-compression').compressPhoto(buf,Math.min(4200000,Number(health.maxDirectUpload)||4200000));
        if(result!==buf){log('Compressed '+name+' from '+buf.length+' to '+result.length+' bytes (original retained)');buf=result;name=name.replace(/\.[^.]+$/,'')+'.jpg';mime='image/jpeg';}
      }catch(e){log('Compression unavailable for '+name+': '+e.message+'; original retained');return;}
    }
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    for (let n = 0; n < 8; n++) {
      try {
        if (!opt.session && (await api('POST', `/api/events/${ev.id}/has`, { hashes: [hash] })).have.length) { dup++; state.done[key] = 1; log(`Already there  ${name}`); return; }
        if (health.s3 && health.photoStorage!=='postgres' && (!opt.session || buf.length>(health.maxDirectUpload||MAX))) {
          const pre = await api('POST', `/api/events/${ev.id}/photos/presign`, { size: buf.length, mime, hash }).catch(er => { if (er.status === 409 && er.message==='duplicate') return { dup: true }; throw er; });
          if (pre.dup) { dup++; state.done[key] = 1; log(`Duplicate  ${name}  [${label}]`); return; }
          if (pre.direct && pre.uploadUrl) {
            const upR = await request(pre.uploadUrl, { method: 'PUT', body: buf });
            if (!upR.ok) throw new Error('S3 PUT HTTP ' + upR.status);
            const complete=await api('POST', `/api/events/${ev.id}/photos/complete`, { photoId: pre.photoId, uploadTicket:pre.uploadTicket, name, size: buf.length, mime, hash, src: label, fn: FN }).catch(e=>{if(e.status===409&&e.message==='duplicate')return {duplicate:true};throw e;});
            if(complete.duplicate){dup++;state.done[key]=1;log(`Duplicate  ${name}  [${label}]`);return;}
            up++; state.done[key] = 1; log(`Uploaded  ${name}  [${label}]  (${(buf.length / 1e6).toFixed(1)} MB)`); return;
          }
        }
        const r = await request(`${SERVER}/api/events/${ev.id}/photos`, { method: 'POST', headers: H({ 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(name), 'X-Source': label, 'X-Function': encodeURIComponent(FN) }), body: buf });
        const duplicate=r.status===409&&(await r.clone().json().catch(()=>null))?.error==='duplicate';
        if (r.status === 201 || duplicate) { r.status === 201 ? up++ : dup++; state.done[key] = 1; log(`${r.status === 201 ? 'Uploaded' : 'Duplicate'}  ${name}  [${label}]  (${(buf.length / 1e6).toFixed(1)} MB)`); return; }
        if ([400, 401, 403, 404, 413, 415].includes(r.status)) { fail++; log(`Rejected ${name}: HTTP ${r.status}; original retained, will retry`); return; }
        throw Object.assign(new Error('HTTP '+r.status),{status:r.status,retryAfter:Number(r.headers.get('retry-after'))||0});
      } catch (e) { if ([401,403,404,413,415].includes(e.status)) { log(`Upload blocked for ${name}: ${e.message}; original retained`); return; } const wait = Math.min(60, Math.max(2 ** n, e.retryAfter||0)) + Math.random()*0.25; log(`Upload problem for ${name} (${e.message}). Retrying in ${wait.toFixed(1)}s`); await sleep(wait * 1000); }
    }
    fail++; log(`Gave up on ${name}`);
  }
  const pump = () => { while (active < CONC && queue.length) { const j = queue.shift(); active++; send(j).catch(e=>log('File error: '+e.message)).finally(() => { const st=seen.get(j.fp); if(st && st.key===j.key){st.queued=false;st.retryAt=Date.now()+60000;} active--; saveState(); pump(); }); } };
  if (!state.initialized && !opt.backfill) Object.assign(state.baseline,startupBaseline);
  state.initialized=true; if(saveState()){try{fs.unlinkSync(startupFile)}catch{}}
  log(opt.backfill ? 'Backfill on: photos already in the folders will be uploaded too.' : 'Waiting for NEW photos...');
  let heartbeatBusy=false;
  async function heartbeat(){
    if(heartbeatBusy)return;heartbeatBusy=true;
    try{const foldersOk=folders.every(f=>{try{return fs.statSync(f.dir).isDirectory()&&(fs.accessSync(f.dir,fs.constants.R_OK),true)}catch{return false}});
      await api('POST','/api/ingest/heartbeat',{eventId:ev.id,foldersOk,queued:Math.min(10000,queue.length+active)});
      const current=await api('GET','/api/health');if(current.dbOk!==false)health=current;
    }catch(e){if(![404,405].includes(e.status))log('Uploader status unavailable: '+e.message);}finally{heartbeatBusy=false;}
  }
  heartbeat();setInterval(heartbeat,60000);
  setInterval(() => { scan().then(pump).catch(e => log('Scan error: ' + e.message)); }, 1000);
  setInterval(() => log(`Status: ${up} uploaded, ${dup} duplicates, ${fail} failed, ${queue.length + active} waiting`), 60000);
  const stop = () => { saveState(); log(`Stopped. ${up} uploaded.`); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
})();
