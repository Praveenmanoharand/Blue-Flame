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
let FN = opt.function || process.env.VOWLENS_FUNCTION || '';
if(Object.hasOwn(opt,'function-hex')){const hex=opt['function-hex'];if(typeof hex!=='string'||! /^(?:[a-f0-9]{2}){1,160}$/i.test(hex)||Object.hasOwn(opt,'function')){console.error('Invalid encoded function; copy a new setup command.');process.exit(2);}FN=Buffer.from(hex,'hex').toString('utf8');if(Buffer.from(FN,'utf8').toString('hex')!==hex.toLowerCase()||/[\x00-\x1f\x7f]/.test(FN)||FN.length>40){console.error('Invalid encoded function; copy a new setup command.');process.exit(2);}}
const QUALITY = opt.quality || (opt.compress ? 'smart' : 'original');
if(!['original','high','smart'].includes(QUALITY)){console.error('Invalid quality mode');process.exit(2);}
const CONC = Math.max(1, Math.min(6, +opt.concurrency || 2));
const OK_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']), MAX = 25e6, MAX_SOURCE = 64e6;
const log = (...a) => console.log(new Date().toLocaleTimeString([], { hour12: false }), ...a);
const H = (extra = {}) => ({ Authorization: 'Bearer ' + TOKEN, 'X-Requested-With': 'blueflame', ...(opt.session ? {'X-Connect-Session': opt.session} : {}), ...extra });
const request = (url, {timeoutMs=60000,...init} = {}) => fetch(url, {...init, redirect:'error', signal: AbortSignal.timeout(timeoutMs)});
const eventClosed=e=>e.status===410||['CAMERA_EVENT_CLOSED','CAMERA_EVENT_UNAVAILABLE'].includes(e.code);
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (!TOKEN || !EVENT || !opt.watch.length) {
  console.log(`\nUsage:\n  node watch-folder.js --token vlu_xxxx --event "Event name" [--function "Haldi"] --watch "D:\\Canon=Canon" --watch "D:\\Sony=Sony" [--server http://localhost:8080] [--backfill]\n\nCreate the token in the admin site: Settings > Camera uploader.\n`);
  process.exit(2);
}
if(opt.watch.some(w=>typeof w!=='string'||!w.trim())){console.error('Invalid watch folder');process.exit(2);}
const folders = opt.watch.map(w => { const i = w.lastIndexOf('='); const raw = i > 0 ? w.slice(0, i) : w; const isDrive = /^[a-zA-Z]:[\\/]?$/.test(raw); const dir = path.resolve(i > 0 && !isDrive ? raw : w), label = i > 0 && !isDrive ? w.slice(i + 1) : path.basename(dir); return { dir, label: label.slice(0, 24), replay: opt.replay.includes(dir) }; });
for (const f of folders) {try{const st=fs.lstatSync(f.dir);if(!st.isDirectory()||st.isSymbolicLink())throw Error();f.real=fs.realpathSync(f.dir);}catch(e){console.error('Folder not found or is a linked folder: '+f.dir+'; reconnect the source before starting the uploader.');process.exit(process.env.PICCATCHY_CONNECT_RESTART==='1'&&['ENOENT','ENODEV','EIO'].includes(e.code)?75:2);}}
const folderAvailable=f=>{try{const st=fs.lstatSync(f.dir);return st.isDirectory()&&!st.isSymbolicLink()&&fs.realpathSync(f.dir)===f.real&&(fs.accessSync(f.dir,fs.constants.R_OK),true);}catch{return false;}};
const fileInFolder=(fp,f)=>{try{const st=fs.lstatSync(fp);if(!st.isFile()||st.isSymbolicLink()||!folderAvailable(f))return null;const rel=path.relative(f.real,fs.realpathSync(fp));return rel&&!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel)?st:null;}catch{return null;}};
// A watcher must not run twice against the same recovery directory and folder.
const locks=[];const releaseLocks=()=>{for(const file of locks)try{if(fs.readFileSync(file,'utf8')===String(process.pid))fs.unlinkSync(file);}catch{}};process.on('exit',releaseLocks);
for(const dir of [...new Set(folders.map(f=>process.platform==='win32'?f.real.toLowerCase():f.real))].sort()){
 const file=path.join(process.cwd(),'.vowlens-watch-lock-'+crypto.createHash('sha256').update(dir).digest('hex').slice(0,20));
 let got=false;for(let i=0;i<2&&!got;i++){try{fs.writeFileSync(file,String(process.pid),{flag:'wx'});locks.push(file);got=true;}catch(e){if(e.code!=='EEXIST')break;try{const pid=Number(fs.readFileSync(file,'utf8'));let dead=false;if(Number.isSafeInteger(pid)&&pid>0){try{process.kill(pid,0);}catch(err){dead=err.code==='ESRCH';}}if(dead)fs.unlinkSync(file);else break;}catch{break;}}}if(!got){console.error('Folder already watched or recovery lock unavailable: '+dir);process.exit(2);}
}
const stopFile=process.env.PICCATCHY_CONNECT_STOP_FILE, parentPid=Number(process.env.PICCATCHY_CONNECT_PARENT_PID||0);let shutdown=()=>process.exit(0);
if(stopFile||parentPid>0)setInterval(()=>{let parentGone=false;if(parentPid>0)try{process.kill(parentPid,0);}catch(e){parentGone=e.code==='ESRCH';}if((stopFile&&fs.existsSync(stopFile))||parentGone)shutdown();},500);

const keyOf = (fp, st) => `${fp}|${st.size}|${Math.round(st.mtimeMs)}`;

async function api(m, p, body, timeoutMs=60000) {
  const r = await request(SERVER + p, { method: m, headers: H(body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, timeoutMs });
  let j = null; try { j = await r.json(); } catch (e) { /* not json */ } if (!r.ok) { const er = new Error((j && j.error) || 'HTTP ' + r.status); er.status = r.status; er.code=j?.code; er.retryAfter=Number(r.headers.get("retry-after"))||0; throw er; } return j;
}
function walk(dir, depth = 0, out = []) {
  let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of ents) {
    if (e.name.startsWith('.') || e.name.startsWith('~') || e.name.startsWith('._')) continue; const fp = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < 3) walk(fp, depth + 1, out); } else if (e.isFile() && OK_EXT.has(path.extname(e.name).toLowerCase()) && !/\.(tmp|part|crdownload)$/i.test(e.name)) out.push(fp);
  } return out;
}
function jpegComplete(fp, size) { if (!/\.jpe?g$/i.test(fp)) return true; try { const fd = fs.openSync(fp, 'r'), b = Buffer.alloc(2); fs.readSync(fd, b, 0, 2, Math.max(0, size - 2)); fs.closeSync(fd); return b[0] === 0xFF && b[1] === 0xD9; } catch (e) { return false; } }

(async () => {
  let health = {},ev;
  // Snapshot the pre-existing files before waiting for network access. Files
  // arriving while offline must not be mistaken for the initial baseline.
  const startupKey=crypto.createHash('sha256').update(JSON.stringify([SERVER,EVENT,FN,folders.map(f=>f.dir).sort()])).digest('hex').slice(0,16);
  const oldStartupKey=crypto.createHash('sha256').update(JSON.stringify([SERVER,TOKEN,EVENT,FN,folders.map(f=>f.dir).sort()])).digest('hex').slice(0,16);
  const startupFile=path.join(process.cwd(),'.vowlens-watch-start-'+startupKey+'.json');
  const oldStartupFile=path.join(process.cwd(),'.vowlens-watch-start-'+oldStartupKey+'.json');
  if(!fs.existsSync(startupFile)&&fs.existsSync(oldStartupFile)){try{fs.renameSync(oldStartupFile,startupFile);}catch{console.error('Could not migrate recovery state; originals retained.');process.exit(2);}}
  let startupBaseline={};
  if(fs.existsSync(startupFile)){try{startupBaseline=JSON.parse(fs.readFileSync(startupFile,'utf8'));}catch{console.error('Startup recovery state is unreadable; check the dedicated event folder.');process.exit(2);}}
  else {for(const f of folders.filter(f=>!f.replay&&folderAvailable(f)))for(const fp of walk(f.dir)){const st=fileInFolder(fp,f);if(st)startupBaseline[keyOf(fp,st)]=1;}
    try{fs.writeFileSync(startupFile+'.tmp',JSON.stringify(startupBaseline));fs.renameSync(startupFile+'.tmp',startupFile);}catch(e){console.error('Could not save offline recovery state: '+e.message);process.exit(2);}
  }
  let attempt=0;
  while(!ev){
  try {
    health=await api('GET','/api/health');if(health.dbOk===false)throw Error('Database unavailable');

    const list = (await api('GET', '/api/events')).events, q = EVENT.toLowerCase();
    ev = list.find(e => e.id === EVENT) || (list.filter(e => e.name.toLowerCase() === q).length === 1 ? list.find(e => e.name.toLowerCase() === q) : null) || (list.filter(e => e.name.toLowerCase().includes(q)).length === 1 ? list.find(e => e.name.toLowerCase().includes(q)) : null);
    if (ev?.status==='Ended'){log('Event ended or expired; automatic upload stopped. Originals retained.');process.exit(3);}
    if (!ev) { console.error('Event not found: "' + EVENT + '". Events on this server:\n' + list.map(e => '  - ' + e.name + '  [' + e.status + ']').join('\n')); process.exit(2); }
  } catch (e) {
    if([400,401,403,404].includes(e.status)){console.error('Could not reach PicCatchy: '+e.message+' (check the token and event)');process.exit(2);}
    const delay=Math.min(30000,1000*2**Math.min(attempt++,5));
    log('Connection unavailable; originals remain in camera folders. Reconnecting in '+delay/1000+'s');await sleep(delay);
  }
  }

if(process.env.PICCATCHY_CONNECT_ENFORCE_FOLDER_BINDING==='1'){
 const binding=crypto.createHash('sha256').update(JSON.stringify([SERVER,ev.id,FN])).digest('hex');
 for(const f of folders){const dir=process.platform==='win32'?f.real.toLowerCase():f.real;const file=path.join(process.cwd(),'.vowlens-watch-binding-'+crypto.createHash('sha256').update(dir).digest('hex').slice(0,20));try{fs.writeFileSync(file,binding,{flag:'wx'});}catch(e){try{if(e.code!=='EEXIST'||fs.readFileSync(file,'utf8')!==binding)throw Error();}catch{console.error('This folder is assigned to a different event or function. Choose a new dedicated event folder.');process.exit(2);}}}
}
if(opt.session){try{await api('POST','/api/connect/sessions/'+encodeURIComponent(opt.session)+'/checkin',{eventId:ev.id});log('Setup session check-in confirmed.');}catch(e){console.warn('Setup diagnostic unavailable: '+e.message+' (photo upload may still work).');}}
const scope = crypto.createHash('sha256').update(JSON.stringify([SERVER, ev.id, FN, folders.map(f=>f.dir).sort()])).digest('hex').slice(0,16);
const STATE = path.join(process.cwd(), '.vowlens-watch-state-'+scope+'.json'); let state = { done: {}, baseline: {}, initialized: false };
if(fs.existsSync(STATE)){try{const saved=JSON.parse(fs.readFileSync(STATE,'utf8'));if(!saved||!saved.done||!saved.baseline||typeof saved.done!=='object'||typeof saved.baseline!=='object')throw Error();state=saved;}catch{console.error('Recovery state unreadable; originals retained. Restore the state file before starting.');process.exit(2);}}
const saveState = () => { try { fs.writeFileSync(STATE+'.tmp', JSON.stringify(state)); fs.renameSync(STATE+'.tmp', STATE); return true; } catch (e) { log('Recovery state write failed; originals retained: '+e.message);return false; } };
  log(`Connected. Event: "${ev.name}" (${ev.status})${FN ? ' · Function: ' + FN : ''}.`); folders.forEach(f => log(`Watching  ${f.dir}   [${f.label}]`));
  if (ev.status !== 'Live') log('Note: the event is not Live yet. Photos upload fine; set it Live in the admin before guests scan.');

  const seen = new Map(), queue = []; let active = 0, up = 0, dup = 0, fail = 0;
  let foldersWereAvailable=true, serverOnline=true,quotaPausedBytes=0;
  function pauseQuota(bytes){if(!quotaPausedBytes)log("Monthly allowance reached. Upload queue paused; originals retained. Automatically checks for available allowance.");quotaPausedBytes=Math.max(quotaPausedBytes,bytes);}
  function retryPending(){for(const s of seen.values())if(!s.queued)s.retryAt=0;}
  function markNetwork(ok){if(serverOnline===ok)return;serverOnline=ok;if(ok){retryPending();log('Connection restored - resuming pending uploads.');}else log('Connection unavailable - reconnecting automatically; originals retained.');}
  function closeEvent(){log('Event ended or unavailable; automatic upload stopped. Originals retained.');stop(3); }
  /* a file is ready when its size+time stayed the same for 1.2 s (the camera finished writing it) and a JPEG ends with its end marker */
  async function scan() {
    const available=folders.every(folderAvailable);if(available!==foldersWereAvailable){foldersWereAvailable=available;if(available){retryPending();log('Watch folder reconnected - resuming uploads.');}else log('Watch folder unavailable - waiting for source to reconnect.');}
    for (const f of folders.filter(folderAvailable)) for (const fp of walk(f.dir)) {
      const st=fileInFolder(fp,f);if(!st)continue;
      const key = keyOf(fp, st); if (state.done[key] || (!opt.backfill && !f.replay && state.baseline[key])) continue; let s = seen.get(fp);
      if (s && s.skip && s.key === key) continue;
      if (!s || s.key !== key) { s = { key, since: Date.now(), queued: false, label: f.label }; seen.set(fp, s); }
      if (s.queued || (s.retryAt || 0) > Date.now() || st.size === 0 || queue.length >= 100) continue;
      const age = Date.now() - s.since;
      if (age > 1200 && jpegComplete(fp, st.size)) { s.queued = true; queue.push({ fp, key, label: s.label, folder:f }); }
    }
  }
  const extMime = fp => /\.png$/i.test(fp) ? 'image/png' : /\.webp$/i.test(fp) ? 'image/webp' : 'image/jpeg';
  async function receipt(name,id,buf){if(process.env.PICCATCHY_CONNECT_RECEIPTS!=="1"||typeof id!=="string")return;let thumbnail="";try{const b=await require("sharp")(buf,{limitInputPixels:65000000}).rotate().resize(320,240,{fit:"inside",withoutEnlargement:true}).jpeg({quality:70}).toBuffer();if(b.length<=75000)thumbnail=b.toString("base64");}catch{}console.log("PICCATCHY_RECEIPT "+JSON.stringify({name,id,thumbnail}));}
  async function send(job) {
    const { fp, key, label, folder } = job;let name=path.basename(fp),mime=extMime(fp);
    const st=fileInFolder(fp,folder);if(!st)return;
    if (keyOf(fp, st) !== key) return;
    if (st.size > (QUALITY==='original'?MAX:MAX_SOURCE)) { log(`Skipped ${name}: exceeds ${QUALITY==='original'?25:64} MB source limit; original retained`); const entry=seen.get(fp);if(entry)entry.skip=true;return; }
    let buf = await fs.promises.readFile(fp);
    const after=fileInFolder(fp,folder);if(!after||keyOf(fp,after)!==key||buf.length!==st.size)return;
    const cap=Math.min(MAX,Number(health.maxDirectUpload)||MAX);
    if(QUALITY==='high'){try{const m=await require('sharp')(buf,{limitInputPixels:65000000}).metadata();log('Source '+name+': '+m.width+' x '+m.height+' pixels, '+buf.length+' bytes'+(Math.max(m.width,m.height)<=1700?' (small source; check camera Original size setting)':''));}catch(e){log('Source dimensions unavailable: '+e.message);}}
    if(QUALITY==='original'&&buf.length>cap){log('Photo '+name+' exceeds server/plan limit '+cap+' bytes; original retained. Select High or Smart delivery quality.');const entry=seen.get(fp);if(entry)entry.skip=true;return;}
    if(QUALITY!=='original'){
      try{
        const result=await require('./delivery-compression').compressPhoto(buf,cap,QUALITY);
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
            up++; state.done[key] = 1; await receipt(name,complete?.photo?.id,buf); log(`Uploaded  ${name}  [${label}]  (${(buf.length / 1e6).toFixed(1)} MB)`); return;
          }
        }
        const r = await request(`${SERVER}/api/events/${ev.id}/photos`, { method: 'POST', headers: H({ 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(name), 'X-Source': label, 'X-Function': encodeURIComponent(FN) }), body: buf });
        const errorBody=r.status===201?null:await r.clone().json().catch(()=>null);
        if(eventClosed({status:r.status,code:errorBody?.code})){closeEvent();return;}
        const duplicate=r.status===409&&errorBody?.error==='duplicate';
        if (r.status === 201 || duplicate) { markNetwork(true); r.status === 201 ? up++ : dup++; state.done[key] = 1; if(r.status===201)await receipt(name,(await r.json().catch(()=>null))?.photo?.id,buf); log(`${r.status === 201 ? 'Uploaded' : 'Duplicate'}  ${name}  [${label}]  (${(buf.length / 1e6).toFixed(1)} MB)`); return; }
        if(errorBody?.code==='MONTHLY_QUOTA_REACHED'){pauseQuota(buf.length);return;}
        if(r.status===401){log('Uploader token revoked or unauthorized; stopping. Originals retained.');stop(2);return;}
        if ([400, 403, 404, 413, 415].includes(r.status)) { fail++; log(`Rejected ${name}: HTTP ${r.status}; original retained, will retry`); return; }
        throw Object.assign(new Error('HTTP '+r.status),{status:r.status,retryAfter:Number(r.headers.get('retry-after'))||0});
      } catch (e) { if(eventClosed(e)){closeEvent();return;} if(e.code==='MONTHLY_QUOTA_REACHED'){pauseQuota(buf.length);return;} if(e.status===401){log('Uploader token revoked or unauthorized; stopping. Originals retained.');stop(2);return;} if ([403,404,413,415].includes(e.status)) { log(`Upload blocked for ${name}: ${e.message}; original retained`); return; } if(!e.status||e.status>=500||e.status===429)markNetwork(false); const wait = Math.min(60, Math.max(2 ** n, e.retryAfter||0)) + Math.random()*0.25; log(`Upload problem for ${name} (${e.message}). Retrying in ${wait.toFixed(1)}s`); await sleep(wait * 1000); }
    }
    fail++; log(`Gave up on ${name}`);
  }
  const pump = () => { while (!quotaPausedBytes && active < CONC && queue.length) { const j = queue.shift(); active++; send(j).catch(e=>log('File error: '+e.message)).finally(() => { const st=seen.get(j.fp); if(st && st.key===j.key){st.queued=false;st.retryAt=Date.now()+15000;} active--; saveState(); pump(); }); } };
  if (!state.initialized && !opt.backfill) Object.assign(state.baseline,startupBaseline);
  state.initialized=true; if(saveState()){try{fs.unlinkSync(startupFile)}catch{}}
  log('Delivery quality: '+QUALITY+'; originals are never modified.');
  log(opt.backfill ? 'Backfill on: photos already in the folders will be uploaded too.' : 'Waiting for NEW photos...');
  let heartbeatBusy=false;
  async function heartbeat(){
    if(heartbeatBusy)return;heartbeatBusy=true;
    try{const foldersOk=folders.every(folderAvailable);
      await api('POST','/api/ingest/heartbeat',{eventId:ev.id,foldersOk,queued:Math.min(10000,queue.length+active)},8000);
      markNetwork(true);
      if(quotaPausedBytes){const requested=quotaPausedBytes;const q=await api('GET','/api/events/'+encodeURIComponent(ev.id)+'/upload-quota?bytes='+requested,undefined,8000);if(q.allowed===true&&quotaPausedBytes===requested){quotaPausedBytes=0;retryPending();log('Monthly allowance available - resuming queued uploads.');pump();}}
      const current=await api('GET','/api/health',undefined,8000);if(current.dbOk!==false)health=current;else markNetwork(false);
    }catch(e){if(eventClosed(e)){closeEvent();return;}if(e.status===401){log('Uploader token revoked or unauthorized; stopping. Originals retained.');stop(2);return;}if(![404,405].includes(e.status)){markNetwork(false);log('Uploader status unavailable: '+e.message);}}finally{heartbeatBusy=false;}
  }
  heartbeat();setInterval(heartbeat,20000);
  setInterval(() => { scan().then(pump).catch(e => log('Scan error: ' + e.message)); }, 1000);
  setInterval(() => log(`Status: ${up} uploaded, ${dup} duplicates, ${fail} failed, ${queue.length + active} waiting`), 60000);
  function stop(code=0){saveState();log(`Stopped. ${up} uploaded.`);process.exit(code);}
  shutdown=()=>stop();process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
})();
