'use strict';
/* PicCatchy backend. Node.js 18+.   Run locally: node server.js   Or deploy on Vercel via api/index.js.
   - Admin API (HMAC cookie session / X-Admin-Key) + public guest API (random event token)
   - Face detection runs in the BROWSER. The server only stores/compares 128-number face codes.
   - A guest's selfie never reaches the server; only its face code is sent, compared, and dropped.
   - Storage: local JSON/binary files by default; PostgreSQL (pgkv) & S3/R2 (s3) when configured. */
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), zlib = require('zlib'), vm = require('vm');
const billing = require('./billing');
const quota = require('./quota');
const growth = require('./growth');
const retention = require('./retention');
const ownerControl = require('./owner-control');
const contactMail = require('./contact-mail');
const {singleFlight,coalesceSmallReads,bestFaceMatches,ticketIdPage,catalogIndex,mapLimit,batchResults}=require('./scalability');
const IS_VERCEL = !!process.env.VERCEL;
if (!IS_VERCEL && !process.env.DATA_DIR && fs.existsSync(path.join(__dirname, '.env'))) {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}
const firebaseAuth=require('./firebase-auth');
const socialConfig=firebaseAuth.readConfig();
const verifyFirebase=firebaseAuth.createVerifier(socialConfig);
const ownerConfig=ownerControl.config(process.env,socialConfig);
const ownerExclusiveHost=String(process.env.SUPER_ADMIN_EXCLUSIVE_HOST||'').trim().toLowerCase();
const PORT = +process.env.PORT || 8080, HOST = process.env.HOST || '0.0.0.0';
const APP_MODE = ['guest', 'admin', 'both'].includes((process.env.APP_MODE || '').toLowerCase()) ? process.env.APP_MODE.toLowerCase() : 'both';
const ROOT_IS_GUEST = process.env.ROOT_IS_GUEST ? process.env.ROOT_IS_GUEST === '1' : IS_VERCEL;
const GUEST_BASE = (process.env.PUBLIC_GUEST_URL || '').trim().replace(/\/+$/, '');
// With a configured database and no object store, the temporary DB-backed
// deployment is the default on both laptop and Vercel. Explicit auto restores
// the original plan-based local/R2 policy.
const photoMode = String(process.env.PHOTO_STORAGE||'').trim().toLowerCase();
const PG_PHOTOS = photoMode==='postgres' || (!photoMode && !!process.env.DATABASE_URL && !(process.env.S3_BUCKET && (process.env.S3_ACCESS_KEY||process.env.AWS_ACCESS_KEY_ID) && (process.env.S3_SECRET_KEY||process.env.AWS_SECRET_ACCESS_KEY)));
const PG_PHOTO_CAP = 4200000;
const PG_TOTAL_CAP = 100 * 1024 * 1024;
const ROOT = __dirname, PUB = path.join(ROOT, 'public');
const DATA = process.env.DATA_DIR || (IS_VERCEL ? path.join(os.tmpdir(), 'blueflame-data') : path.join(ROOT, 'data'));
const PH = path.join(DATA, 'photos');
try { fs.mkdirSync(PH, { recursive: true }); } catch (e) { /* ignore if read-only */ }
const now = () => Date.now(), rid = n => crypto.randomBytes(n).toString('hex');
const safeErrorCode = e => typeof e?.code==='string'&&/^[A-Z0-9_]{1,30}$/.test(e.code)?e.code:'INTERNAL';

/* ---------- storage: local db.json + faces.bin, or PostgreSQL (pgkv) + S3/R2 (s3) ---------- */
let db = { secret: '', admin: null, users: [], events: [], photos: [], reports: [], settings: {}, tokens: [], connectSessions: {}, leads: [], analytics: {}, billing: billing.ensureBillingState({}) };
const DBF = path.join(DATA, 'db.json'), FBIN = path.join(DATA, 'faces.bin'), REC = 560; /* record = 32 pid + 16 event + 128 float32 */
let FACES = [], saveT = null, saveF = null;
let kvStore = null, kvInitP = null, dbLoadedTs = 0, facesLoadedTs = 0, kvLoadedOnce = false;

function loadLocalFiles() {
  try { db = Object.assign(db, JSON.parse(fs.readFileSync(DBF, 'utf8'))); } catch (e) { /* first run */ }
  if (!db.connectSessions || typeof db.connectSessions !== 'object') db.connectSessions = {};
  billing.ensureBillingState(db);
  if (Array.isArray(db.faces)) {
    FACES = db.faces.map(f => ({ pid: f.pid, eid: f.eid, d: Float32Array.from(f.d) }));
    delete db.faces;
    setTimeout(() => { save(); saveFacesSoon(); }, 0);
  } else {
    try {
      const b = fs.readFileSync(FBIN);
      FACES = [];
      for (let o = 0; o + REC <= b.length; o += REC) {
        const d = new Float32Array(128);
        for (let i = 0; i < 128; i++) d[i] = b.readFloatLE(o + 48 + i * 4);
        FACES.push({ pid: b.toString('utf8', o, o + 32).replace(/\0+$/, ''), eid: b.toString('utf8', o + 32, o + 48).replace(/\0+$/, ''), d });
      }
    } catch (e) { /* none yet */ }
  }
}
loadLocalFiles();

const facesBuf = () => {
  const b = Buffer.alloc(FACES.length * REC);
  FACES.forEach((f, j) => {
    const o = j * REC;
    b.write(f.pid, o, 32, 'utf8');
    b.write(f.eid, o + 32, 16, 'utf8');
    for (let i = 0; i < 128; i++) b.writeFloatLE(f.d[i], o + 48 + i * 4);
  });
  return b;
};

let FI = new Map(); /* eventId -> faces[] */
const reindex = () => {
  FI = new Map();
  for (const f of FACES) {
    if (!FI.has(f.eid)) FI.set(f.eid, []);
    FI.get(f.eid).push(f);
  }
};
reindex();

function parseFacesBuf(fb) {
  const arrOut = [];
  if (fb && fb.length >= REC) {
    for (let o = 0; o + REC <= fb.length; o += REC) {
      const arr = new Float32Array(128);
      for (let i = 0; i < 128; i++) arr[i] = fb.readFloatLE(o + 48 + i * 4);
      arrOut.push({ pid: fb.toString('utf8', o, o + 32).replace(/\0+$/, ''), eid: fb.toString('utf8', o + 32, o + 48).replace(/\0+$/, ''), d: arr });
    }
  }
  return arrOut;
}

/* Optional S3-compatible Object Store (s3.js) */
let s3Store = null;
const s3Bucket = process.env.S3_BUCKET;
const s3Key = process.env.S3_ACCESS_KEY || process.env.AWS_ACCESS_KEY_ID;
const s3Secret = process.env.S3_SECRET_KEY || process.env.AWS_SECRET_ACCESS_KEY;
if (s3Bucket && s3Key && s3Secret) {
  try {
    const s3 = require('./s3');
    s3Store = s3.createStore({
      endpoint: process.env.S3_ENDPOINT || `https://s3.${process.env.S3_REGION || 'us-east-1'}.amazonaws.com`,
      bucket: s3Bucket,
      prefix: process.env.S3_PREFIX || '',
      region: process.env.S3_REGION || 'us-east-1',
      accessKey: s3Key,
      secretKey: s3Secret
    });
    console.log('[Storage] S3 store configured for bucket: ' + s3Bucket);
  } catch (e) {
    console.error('[Storage] S3 store setup failed:', safeErrorCode(e));
  }
}

async function ensureKvOpen() {
  if (!process.env.DATABASE_URL) return null;
  if (kvStore) return kvStore;
  if (!kvInitP) {
    kvInitP = (async () => {
      const pgkv = require('./pgkv');
      kvStore = await pgkv.open(process.env.DATABASE_URL);
      console.log('[Storage] Connected to PostgreSQL KV');
      return kvStore;
    })().catch(err => {
      kvInitP = null;
      console.error('[Storage] PostgreSQL init failed:', safeErrorCode(err));
      throw err;
    });
  }
  return kvInitP;
}

async function writeAtomic(file, data) {
  const tmp = file + '.' + crypto.randomBytes(12).toString('hex') + '.tmp';
  try {
    await fs.promises.writeFile(tmp, data, { flag: 'wx' });
    // Windows scanners and readers can briefly hold the destination open.
    // Retry only transient rename errors; never remove the existing snapshot.
    for(let attempt=0;;attempt++){try{await fs.promises.rename(tmp,file);break;}catch(e){if(process.platform!=='win32'||!['EPERM','EBUSY','EACCES'].includes(e.code)||attempt>=4)throw e;await new Promise(resolve=>setTimeout(resolve,25*2**attempt));}}
  }
  catch (e) { await fs.promises.unlink(tmp).catch(()=>{}); throw e; }
}

async function flushDb() {
  const str = JSON.stringify(db);
  if (kvStore) {
    try { dbLoadedTs = await kvStore.set('db', Buffer.from(str, 'utf8')); }
    catch (e) { kvLoadedOnce = false; console.error('database save failed:', safeErrorCode(e)); throw new HE(503, 'database save failed; please retry'); }
    return;
  }
  const pending = dbWrite.then(() => writeAtomic(DBF, str));
  dbWrite = pending.catch(() => {});
  await pending;
}

async function flushFaces() {
  const buf = facesBuf();
  if (kvStore) {
    try { facesLoadedTs = await kvStore.set('faces', buf); }
    catch (e) { kvLoadedOnce = false; console.error('face save failed:', safeErrorCode(e)); throw new HE(503, 'database save failed; please retry'); }
    return;
  }
  const pending = faceWrite.then(() => writeAtomic(FBIN, buf));
  faceWrite = pending.catch(() => {});
  await pending;
}
let dbWrite = Promise.resolve(), faceWrite = Promise.resolve();
const save = () => { clearTimeout(saveT); saveT = setTimeout(() => flushDb().catch(e => console.error('save failed:', e.message)), 100); };
const saveFacesSoon = () => { clearTimeout(saveF); saveF = setTimeout(() => flushFaces().catch(e => console.error('save faces failed:', e.message)), 200); };
const flushSync = () => {
  try {
    fs.writeFileSync(DBF + '.tmp', JSON.stringify(db));
    fs.renameSync(DBF + '.tmp', DBF);
    fs.writeFileSync(FBIN + '.tmp', facesBuf());
    fs.renameSync(FBIN + '.tmp', FBIN);
  } catch (e) { /* ignore on read-only / serverless */ }
};
if (!IS_VERCEL) {
  process.on('SIGINT', () => { flushSync(); process.exit(0); });
  process.on('SIGTERM', () => { flushSync(); process.exit(0); });
}

function hashPw(pw, salt = rid(16)) { return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); }
function checkPw(pw, stored) {
  if (typeof pw!=='string'||pw.length>200||typeof stored!=='string'||!stored.includes(':')) return false;
  const [salt, h] = stored.split(':');
  const x = crypto.scryptSync(pw, salt, 64), y = Buffer.from(h, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const DUMMY_PASSWORD_HASH = hashPw(rid(32));
const ENV_ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ENV_ADMIN_PW = (process.env.ADMIN_PASSWORD || '').trim();
const ENV_ADMIN_SIG = (ENV_ADMIN_EMAIL && ENV_ADMIN_PW) ? crypto.createHash('sha256').update(ENV_ADMIN_EMAIL + '\0' + ENV_ADMIN_PW).digest('hex') : '';

function ensureAdminAndSecret() {
  let dirty = false;
  if (!db.secret) { db.secret = process.env.SESSION_SECRET || rid(32); dirty = true; }
  if (!db.connectSessions || typeof db.connectSessions !== 'object') { db.connectSessions = {}; dirty = true; }
  if (!Array.isArray(db.users)) db.users = [];

  /* Backward-compat: promote the legacy single admin into the first user account
     so existing deployments keep working without forcing a password reset. */
  if (db.users.length === 0 && db.admin) {
    const existing = db.users.find(u => u.email === db.admin.email);
    if (!existing) {
      db.users.push({
        id: 'u_' + rid(6),
        email: db.admin.email,
        pw: db.admin.pw,
        name: db.admin.name || 'Studio Owner',
        role: 'owner',
        sv: (db.admin && db.admin.sv) || 1,
        created: db.admin.created || now(),
        settings: { base: (db.settings && db.settings.base) || '', warn: true },
        billing: db.billing || billing.ensureBillingState({})
      });
      dirty = true;
    }
  }

  if (ENV_ADMIN_EMAIL && ENV_ADMIN_PW) {
    const envUser = db.users.find(u => u.email === ENV_ADMIN_EMAIL);
    if (!envUser) {
      db.users.push({
        id: 'u_' + rid(6),
        email: ENV_ADMIN_EMAIL,
        pw: hashPw(ENV_ADMIN_PW),
        name: 'Studio Owner',
        role: 'owner',
        sv: 1,
        created: now(),
        settings: { base: (db.settings && db.settings.base) || '', warn: true },
        billing: billing.ensureBillingState({})
      });
      dirty = true;
    } else if (!envUser.customPw && !(db.admin?.envSig===ENV_ADMIN_SIG&&db.admin?.pw===envUser.pw) && !checkPw(ENV_ADMIN_PW, envUser.pw)) {
      envUser.pw = hashPw(ENV_ADMIN_PW);
      envUser.customPw = false;
      dirty = true;
    }
    /* Keep db.admin in sync for any legacy references */
    if (!db.admin || db.admin.email !== ENV_ADMIN_EMAIL || db.admin.envSig!==ENV_ADMIN_SIG || db.admin.pw!==envUser?.pw) {
      db.admin = { email: ENV_ADMIN_EMAIL, pw: (envUser||db.users.find(u=>u.email===ENV_ADMIN_EMAIL)).pw, sv: (db.admin && db.admin.sv) || 1, customPw: !!envUser && !!envUser.customPw, envSig: ENV_ADMIN_SIG };
      dirty = true;
    }
  } else if (db.users.length === 0) {
    const devPw = rid(8);
    const em = ENV_ADMIN_EMAIL || 'admin@blueflame.local';
    db.users.push({
      id: 'u_' + rid(6),
      email: em,
      pw: hashPw(devPw),
      name: 'Studio Owner',
      role: 'owner',
      sv: 1,
      created: now(),
      settings: { base: (db.settings && db.settings.base) || '', warn: true },
      billing: billing.ensureBillingState({})
    });
    db.admin = { email: em, pw: hashPw(devPw), sv: 1, customPw: false };
    dirty = true;
    console.log(`\n  ================================================`);
    console.log(`  Generated local admin login:`);
    console.log(`  Email   : ${em}`);
    if(!IS_VERCEL)console.log(`  Password: ${devPw}`);
    console.log(`  (Set ADMIN_EMAIL & ADMIN_PASSWORD env vars to customize)`);
    console.log(`  ================================================\n`);
  }

  /* Migrate legacy data: backfill ownerId on events/photos/tokens so existing
     studios keep working under the first user account. */
  const firstUser = db.users[0];
  if (firstUser) {
    const uid = firstUser.id;
    let migrated = false;
    for (const e of (db.events || [])) { if (!(e.ownerId || '')) { e.ownerId = uid; migrated = true; } }
    const eventOwners=new Map((db.events||[]).map(e=>[e.id,e.ownerId||uid]));
    for (const p of (db.photos || [])) { if (!(p.ownerId || '')) { p.ownerId = eventOwners.get(p.eid)||uid; migrated = true; } }
    for (const t of (db.tokens || [])) { if (!(t.uid || '')) { t.uid = uid; t.email = firstUser.email; migrated = true; } }
    for (const u of (db.users || [])) { if (!(u.sv || 0)) { u.sv = 1; migrated = true; } }
    if (migrated) dirty = true;
  }

  /* Ensure db.admin mirrors the first user account so legacy session checks work
     when ADMIN_EMAIL/ADMIN_PASSWORD env vars are not configured. */
  if (!db.admin || !db.users.find(u => u.email === db.admin.email)) {
    const u = db.users[0];
    if (u) {
      db.admin = { email: u.email, pw: u.pw, sv: u.sv || 1, customPw: !!u.customPw, envSig: ENV_ADMIN_SIG };
      dirty = true;
    }
  }

  // One-time migration from the old deployment-wide paid subscription.
  // Retain the legacy snapshot for audit; never grant it to every studio.
  if(!db.billingPerStudioV1){
    const legacy=billing.ensureBillingState(db);
    for(const u of db.users)if(u.billing===legacy)u.billing=JSON.parse(JSON.stringify(legacy));
    const holder=(legacy.customerEmail&&db.users.find(u=>u.email===String(legacy.customerEmail).toLowerCase()))||
      (!legacy.customerEmail?db.users.find(u=>u.email===ENV_ADMIN_EMAIL)||db.users[0]:null);
    if(holder && (legacy.subscriptionId || ['pro','studio'].includes(legacy.plan))){
      const existing=billing.ensureBillingState(holder);
      if(!existing.subscriptionId && !['pro','studio'].includes(existing.plan)){
        holder.billing=JSON.parse(JSON.stringify(legacy));holder.billing.pending={};
      }
    }
    for(const [id,pending] of Object.entries(legacy.pending||{})){
      const owner=db.users.find(u=>u.email===String(pending.email||'').toLowerCase());
      if(owner)billing.ensureBillingState(owner).pending[id]=pending;
    }
    db.billingPerStudioV1=true;dirty=true;
  }
  return dirty;
}
if (ensureAdminAndSecret() && !process.env.DATABASE_URL) save();

async function syncFromKv(force=false,locked=false,persistMissing=false) {
  if (!process.env.DATABASE_URL) return;
  await ensureKvOpen();
  if (!kvStore) return;
  const delta=await kvStore.getCatalogDelta(dbLoadedTs,facesLoadedTs,force||!kvLoadedOnce);
  const row=delta.get('db'), frow=delta.get('faces');
  const needDb=!!row?.v;
  if(needDb){
    try {
      db=Object.assign({secret:'',admin:null,users:[],events:[],photos:[],reports:[],settings:{},tokens:[],connectSessions:{}},JSON.parse(row.v.toString('utf8')));
      if(!db.connectSessions||typeof db.connectSessions!=='object')db.connectSessions={};
      billing.ensureBillingState(db);dbLoadedTs=row.ts;
    }catch(e){kvLoadedOnce=false;throw new Error('stored database is invalid');}
  }
  if(frow?.v){FACES=parseFacesBuf(frow.v);reindex();facesLoadedTs=frow.ts;}
  const migrated=(needDb||!kvLoadedOnce)&&ensureAdminAndSecret();
  if(migrated||(locked&&persistMissing&&!row)){if(locked)await flushDb();else{kvLoadedOnce=false;return kvStore.withLock(()=>syncFromKv(true,true,!row));}}
  kvLoadedOnce = true;
}

// A shared in-process refresh prevents a burst of guest polls from opening
// hundreds of identical PostgreSQL queries. Do not refresh over a mutation's
// uncommitted in-memory state; the PostgreSQL advisory lock covers other processes.
let mutationTail = Promise.resolve(), syncRead = null, pendingMutations = 0;
async function refreshForRequest() {
  if (!process.env.DATABASE_URL) return;
  while (true) {
    const tail = mutationTail;
    await tail;
    if (tail !== mutationTail) continue;
    if (!syncRead) syncRead = syncFromKv(false).finally(() => { syncRead = null; });
    return syncRead;
  }
}
async function mutateDb(fn, { saveFaces = false, durable = false, writeIf=()=>true } = {}) {
  if (kvStore) {
    if (pendingMutations >= 128) throw new HE(503, 'server busy; please retry');
    pendingMutations++;
    const run = async () => {
      if (syncRead) await syncRead;
      let previousFaces;try{return await kvStore.withLock(async () => {
        // The advisory lock plus version check makes a full reload unnecessary
        // when this instance committed the current snapshot. Rollbacks invalidate it.
        await syncFromKv(false,true);
        previousFaces=FACES;const res=await fn();
        if(writeIf(res)){await flushDb();if(saveFaces)await flushFaces();}
        return res;
      });}catch(e){if(previousFaces&&FACES!==previousFaces){FACES=previousFaces;reindex();}throw e;}
    };
    const task = mutationTail.then(run).catch(e => { kvLoadedOnce = false; throw e; });
    mutationTail = task.catch(() => {});
    try { return await task; } finally { pendingMutations--; }
  }
  const task=mutationTail.then(async()=>{const res=await fn();
    if(!writeIf(res))return res;
    if(IS_VERCEL||durable){if(saveFaces)await flushFaces();await flushDb();}
    else{save();if(saveFaces)saveFacesSoon();}
    return res;});mutationTail=task.catch(()=>{});return task;
}

// Only opt-in, synchronous validate-then-apply operations enter these lanes.
// Invalid requests never edit the current snapshot. Unexpected apply or SQL errors
// abort the entire transaction; no successful result is acknowledged before commit.
const catalogBatchEnabled=process.env.CATALOG_BATCH_WRITES!=='0';
const catalogBatchSize=Math.max(4,Math.min(64,Math.floor(Number(process.env.CATALOG_BATCH_SIZE)||32)));
const catalogMetrics={transactions:0,committed:0,rejected:0,failed:0,maxBatch:0};
function catalogLane(saveFaces){
 return batchResults(async plans=>{
  try{
   const outcomes=await mutateDb(()=>{
     const results=[],faceUpdates=saveFaces?new Map():null;
     for(const prepare of plans){let apply;try{apply=prepare();}catch(e){if(e instanceof HE){results.push({ok:false,error:e});continue;}throw e;}
       const value=apply(faceUpdates);results.push({ok:true,value:structuredClone(value)});
     }
     if(faceUpdates?.size){
       FACES=FACES.filter(f=>!faceUpdates.has(f.pid));for(const faces of faceUpdates.values())FACES.push(...faces);reindex();
     }
     return results;
   },{saveFaces,durable:true,writeIf:out=>out.some(r=>r.ok)});
   catalogMetrics.transactions++;catalogMetrics.maxBatch=Math.max(catalogMetrics.maxBatch,plans.length);for(const out of outcomes)catalogMetrics[out.ok?'committed':'rejected']++;
   return outcomes;
  }catch(e){catalogMetrics.failed+=plans.length;throw e;}
 },{chunkSize:catalogBatchSize,maxPending:512,delayMs:4});
}
const metadataLane=catalogLane(false),faceLane=catalogLane(true);
function mutateCatalog(c,prepare,{saveFaces=false,durable=false}={}){
 const plan=()=>{const current=adminOf(c.req);if(!current||current.uid!==c.s.uid)throw new HE(401,'Studio session changed; sign in again');return prepare();};
 if(kvStore&&catalogBatchEnabled)return (saveFaces?faceLane:metadataLane)(plan);
 return mutateDb(()=>plan()(null),{saveFaces,durable});
}
// PostgreSQL-only upload lane: storage bytes and catalog are committed together.
// Validation errors and pre-write quota rejection are isolated per request.
// Any unexpected storage/transaction failure rolls back the whole batch.
const pgUploadMetrics={transactions:0,committed:0,rejected:0,failed:0,maxBatch:0};
const pgUploadLane=batchResults(async prepares=>{
 try{
  const outcomes=await mutateDb(async()=>{const results=[];for(const prepare of prepares){
   let apply;try{apply=prepare();}catch(e){if(e instanceof HE){results.push({ok:false,error:e});continue;}throw e;}
   const value=await apply();results.push(value);
  }return results;},{durable:true,writeIf:results=>results.some(r=>r.ok)});
  pgUploadMetrics.transactions++;pgUploadMetrics.maxBatch=Math.max(pgUploadMetrics.maxBatch,prepares.length);for(const out of outcomes)pgUploadMetrics[out.ok?'committed':'rejected']++;return outcomes;
 }catch(e){pgUploadMetrics.failed+=prepares.length;if(e instanceof HE)throw e;console.error('[Storage] Upload batch rolled back:',safeErrorCode(e));throw new HE(503,'Upload batch could not be saved; retry shortly');}
},{chunkSize:8,maxPending:64,delayMs:4});
async function commitDbAndFaces({ dbChanged = true, facesChanged = false } = {}) {
  if (kvStore || IS_VERCEL) {
    if (dbChanged) await flushDb();
    if (facesChanged) await flushFaces();
  } else {
    if (dbChanged) save();
    if (facesChanged) saveFacesSoon();
  }
}

/* ---------- helpers ---------- */
class HE extends Error { constructor(c, m, extra) { super(m); this.c = c; if (extra && typeof extra === 'object') Object.assign(this, extra); } }
// Each studio owns its own subscription, pending checkouts and history.
const billingAccount = uid => (uid && getUser(uid)) || {};
const getPlanEnt = uid => {
  const u = billingAccount(uid);
  const tier = u.planOverride==='pro'||u.planOverride==='studio'?u.planOverride:'';
  const account=tier?{billing:{plan:tier,status:'active',cycle:'monthly',currentEnd:0,history:[]}}:u;
  const ent=billing.getEntitlements(account,{isVercel:IS_VERCEL,hasS3:!!s3Store});
  if(PG_PHOTOS) ent.effectiveMaxUploadBytes=Math.min(ent.effectiveMaxUploadBytes,PG_PHOTO_CAP);
  if(tier){ent.planOverride=true;ent.subscription.planOverride=true;}
  return ent;
};
async function putPgPhoto(key, bytes) {
  if (!kvStore) throw new HE(503,'PostgreSQL photo storage is unavailable');
  if (bytes.length > PG_PHOTO_CAP) throw new HE(413,'Temporary PostgreSQL photo storage supports at most 4.2 MB per file');
  try { await kvStore.putBlobLimited(key,bytes,PG_TOTAL_CAP); }
  catch (err) { if(err.code==='PHOTO_STORAGE_LIMIT') throw new HE(413,'Temporary PostgreSQL photo storage limit (100 MiB) reached. Free up space before uploading.'); throw err; }
}
async function repairDuplicatePg(p,buf) {
  if(!PG_PHOTOS || !kvStore) return false;
  const existing = await kvStore.getBlob(p.id);
  if(p.storage==='postgres' && existing && crypto.createHash('sha256').update(existing).digest('hex')===p.hash) return false;
  await putPgPhoto(p.id,buf);
  const previews=await kvStore.hasBlobs([p.id+'.t',p.id+'.w']);
  p.storage='postgres'; p.t=previews.has(p.id+'.t'); p.w=previews.has(p.id+'.w');
  touch(p.eid);
  return true;
}
// A laptop with the original files can recover live galleries without a second
// camera upload. Never read arbitrary paths or replace the shared metadata.
let pgRecoveryRunning=false;
async function recoverLiveLaptopPhotos(){
  if(!PG_PHOTOS||IS_VERCEL||pgRecoveryRunning)return;
  pgRecoveryRunning=true;
  try{
    await refreshForRequest();
    if(!kvStore)return;
    const active=new Set(db.events.filter(e=>e.status==='Live'&&!e.revoked&&!retention.expired(e,now())).map(e=>e.id));
    const candidates=db.photos.filter(p=>active.has(p.eid)&&(!p.storage||p.storage==='local')&&/^p_[a-f0-9]{16}$/.test(p.id)&&fs.existsSync(path.join(PH,p.id)));
    let repaired=0;
    for(const candidate of candidates){
      if(repaired>=8)break;
      const original=await fs.promises.readFile(path.join(PH,candidate.id));
      if(original.length>PG_PHOTO_CAP||original.length!==candidate.size||crypto.createHash('sha256').update(original).digest('hex')!==candidate.hash)continue;
      const variants={};
      for(const suffix of ['.t','.w']){
        try{const bytes=await fs.promises.readFile(path.join(PH,candidate.id+suffix));if(bytes.length<=PG_PHOTO_CAP&&mimeOf(bytes)==='image/jpeg')variants[suffix]=bytes;}catch(err){if(err.code!=='ENOENT')throw err;}
      }
      await mutateDb(async()=>{
        const p=getPh(candidate.id),e=p&&getEv(p.eid);
        if(!p||!e||e.status!=='Live'||e.revoked||retention.expired(e,now())||p.hash!==candidate.hash||(p.storage&&p.storage!=='local'))return;
        await repairDuplicatePg(p,original);
        for(const [suffix,bytes] of Object.entries(variants)){await putPgPhoto(p.id+suffix,bytes);p[suffix==='.t'?'t':'w']=true;}
        touch(p.eid);
      });
      console.log('[Photo recovery] Synced a verified local photo to PostgreSQL');
      repaired++;
    }
  }catch(err){console.error('[Photo recovery]',safeErrorCode(err));}
  finally{pgRecoveryRunning=false;}
}
const planErr = (msg, requiredPlan, currentPlan) => new HE(403, msg, { code: 'PLAN_UPGRADE_REQUIRED', requiredPlan, currentPlan });
function quotaCall(fn){try{return fn()}catch(e){if(e.code==='MONTHLY_QUOTA_REACHED')throw new HE(403,e.message,{code:e.code,dimension:e.dimension});throw e;}}
const checkQuota=(uid,tier,at,cost,id)=>quotaCall(()=>quota.assertAvailable(getUser(uid),tier,at,cost,id));
const useQuota=(uid,tier,at,cost,id)=>quotaCall(()=>quota.consume(getUser(uid),tier,at,cost,id));
const rzpClient = () => billing.createRazorpayClient({
  keyId: process.env.RAZORPAY_KEY_ID || '',
  keySecret: process.env.RAZORPAY_KEY_SECRET || ''
});
const SEC = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Permissions-Policy':'camera=(self), microphone=(), geolocation=()', ...(IS_VERCEL?{'Strict-Transport-Security':'max-age=63072000'}:{}) };
const send = (res, code, obj, h) => {
  let b = Buffer.from(JSON.stringify(obj));
  const hd = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC, ...h };
  if (b.length > 1024 && /\bgzip\b/.test((res.req && res.req.headers['accept-encoding']) || '')) {
    b = zlib.gzipSync(b, { level: 4 });
    hd['Content-Encoding'] = 'gzip';
    hd.Vary = 'Accept-Encoding';
  }
  hd['Content-Length'] = b.length;
  res.writeHead(code, hd);
  res.end(b);
};
let activeBodyBytes=0,activeBodyReaders=0;
const BODY_BUDGET=96*1024*1024, BODY_READER_LIMIT=4096;
// Reserve declared bytes when available; unknown/chunked bodies reserve bytes
// as received. Always enforce the actual limit too, even for a dishonest header.
const body=(req,max)=>new Promise((ok,no)=>{
 const header=req.headers['content-length'],declared=header===undefined?0:Number(header);
 if(header!==undefined&&(!Number.isSafeInteger(declared)||declared<0)){req.resume();return no(new HE(400,'invalid content length'));}
 if(declared>max){req.resume();return no(new HE(413,'file too large'));}
 if(activeBodyReaders>=BODY_READER_LIMIT||activeBodyBytes+declared>BODY_BUDGET){req.resume();return no(new HE(503,'server busy; retry shortly'));}
 activeBodyReaders++;activeBodyBytes+=declared;let reserved=declared,n=0,finished=false;const chunks=[];
 const release=()=>{activeBodyBytes-=reserved;activeBodyReaders--;reserved=0;};
 const fail=e=>{if(finished)return;finished=true;chunks.length=0;release();req.resume();no(e);};
 req.on('data',c=>{if(finished)return;n+=c.length;if(n>max)return fail(new HE(413,'file too large'));const extra=Math.max(0,n-reserved);if(activeBodyBytes+extra>BODY_BUDGET)return fail(new HE(503,'server busy; retry shortly'));reserved+=extra;activeBodyBytes+=extra;chunks.push(c);});
 req.once('aborted',()=>fail(new HE(400,'upload interrupted')));
 req.once('close',()=>{if(!finished)fail(new HE(400,'upload interrupted'));});
 req.once('error',fail);
 req.once('end',()=>{if(finished)return;let result;try{result=Buffer.concat(chunks,n);}catch(e){return fail(e);}finished=true;chunks.length=0;release();ok(result);});
});

const jbody = async (req, max = 2e6) => {
  const b = await body(req, max);
  if (!b.length) return {};
  try { const j = JSON.parse(b.toString()); return j && typeof j === 'object' ? j : {}; }
  catch (e) { throw new HE(400, 'bad json'); }
};
const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
// Attribute escaping alone cannot make javascript: or data: links safe.
function contactWebsite(value){
  const raw=clean(value,120);if(!raw)return '';
  try{const candidate=/^[a-z][a-z0-9+.-]*:/i.test(raw)?raw:'https://'+raw;const url=new URL(candidate);if(!['http:','https:'].includes(url.protocol)||!url.hostname||url.username||url.password||url.href.length>160)return '';return url.href;}catch{return '';}
}
const ip = req => (process.env.TRUST_PROXY==='1' || IS_VERCEL) ? (String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '0.0.0.0') : ((req.socket && req.socket.remoteAddress) || '0.0.0.0');
const GUEST_MATCH_IP_PER_MIN=Math.max(400,Math.min(3000,Math.floor(Number(process.env.GUEST_MATCH_IP_PER_MIN)||400)));
const RL=new Map();let lastRlSweep=0;
// Exact sliding window with an amortized O(1) expiry cursor; avoid copying
// thousands of timestamps per request when guests share venue Wi-Fi.
function sweepLimits(t){for(const [key,entry] of RL)if(!entry.hits.length||t-entry.hits.at(-1)>=3600e3)RL.delete(key);}
function rl(k,max,win){
 const t=now();if(t-lastRlSweep>60000){lastRlSweep=t;sweepLimits(t);}
 let entry=RL.get(k);if(!entry){if(RL.size>=20000)return false;entry={hits:[],head:0};RL.set(k,entry);}
 while(entry.head<entry.hits.length&&t-entry.hits[entry.head]>=win)entry.head++;
 if(entry.head>1024||entry.head>entry.hits.length/2){entry.hits=entry.hits.slice(entry.head);entry.head=0;}
 if(entry.hits.length-entry.head>=max)return false;entry.hits.push(t);return true;
}

let lastAuthPrune=0;
async function authLimit(key,max,win=600e3,batched=false){
  // HMAC avoids retaining emails or IP addresses in the limiter table.
  const k=crypto.createHmac('sha256',getSecret()).update(key).digest('hex');
  if(!kvStore)return rl('auth:'+k,max,win);
  try{
    const at=now();
    if(at-lastAuthPrune>3600e3){lastAuthPrune=at;await kvStore.pruneAuthLimits(at);}
    return await (batched?kvStore.guestRateLimit(k,max,win,at):kvStore.authLimit(k,max,win,at));
  }catch{throw new HE(503,'Sign-in protection temporarily unavailable');}
}
const TK = new Map(), ticketFlight=singleFlight(512), sha = t => crypto.createHash('sha256').update(t).digest('hex');
let ticketIdsCached=0;const TICKET_ID_BUDGET=500000;
function dropTicket(k){const old=TK.get(k);if(old){ticketIdsCached-=old.ids.size;TK.delete(k);}}
function rememberTicket(k,t){dropTicket(k);if(kvStore&&t.ids.size>TICKET_ID_BUDGET)return;TK.set(k,t);ticketIdsCached+=t.ids.size;while(TK.size>1&&(TK.size>4096||ticketIdsCached>TICKET_ID_BUDGET))dropTicket(TK.keys().next().value);}
if (!IS_VERCEL) {
  setInterval(() => {
    const t = now();
    for (const [k, v] of TK) if (v.exp < t) dropTicket(k);
    sweepLimits(t);
  }, 300e3).unref();
}

const getSecret = () => { const secret=process.env.SESSION_SECRET || db.secret; if(!secret)throw new HE(503,'session unavailable'); return secret; };
const b64u = b => Buffer.from(b).toString('base64url');
const unb64u = s => Buffer.from(s, 'base64url');
function signTok(payload) {
  const p = b64u(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', getSecret()).update(p).digest('base64url');
  return `${p}.${sig}`;
}
function verifyTok(tok) {
  if (!tok || typeof tok !== 'string' || tok.length>4096) return null;
  const dot = tok.indexOf('.');
  if (dot <= 0) return null;
  const p = tok.slice(0, dot), sig = tok.slice(dot + 1);
  const expSig = crypto.createHmac('sha256', getSecret()).update(p).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const obj = JSON.parse(unb64u(p).toString('utf8'));
    if (!obj || !Number.isSafeInteger(obj.exp) || obj.exp <= now()) return null;
    return obj;
  } catch (e) { return null; }
}

const decodeCookie = v => { try{return decodeURIComponent(v)}catch{return ''} };
const cookie = (req, n) => {
  const cks = (req.headers.cookie || '').split(/;\s*/);
  if (n === 'vl_sid' || n === 'bf_sid') {
    for (const c of cks) {
      if (c.startsWith('bf_sid=') || c.startsWith('vl_sid=')) {
        const val = decodeCookie(c.slice(c.indexOf('=') + 1));
        if (val && verifyTok(val)) return val;
      }
    }
    const c = cks.find(x => x.startsWith('bf_sid=') || x.startsWith('vl_sid='));
    return c ? decodeCookie(c.slice(c.indexOf('=') + 1)) : '';
  }
  const m = cks.find(x => x.startsWith(n + '='));
  return m ? decodeCookie(m.slice(n.length + 1)) : '';
};

function normalizeGuestBase(value){
  if(!value)return '';
  try{
    const u=new URL(String(value).trim());
    if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash||!/^\/(?:e\/?|live\/?)?$/.test(u.pathname))return null;
    return u.origin;
  }catch{return null;}
}
const getBaseUrl = (req, uid) => {
  const fixed=normalizeGuestBase(GUEST_BASE);if(fixed)return fixed;
  // Guest links use deployment configuration, never a tenant-supplied origin.
  const trustedProxy=process.env.TRUST_PROXY==='1'||IS_VERCEL;
  const proto=IS_VERCEL?'https':((trustedProxy&&req?.headers['x-forwarded-proto'])||(req?.socket?.encrypted?'https':'http'));
  const host=(trustedProxy&&req?.headers['x-forwarded-host'])||req?.headers.host||'localhost:'+PORT;
  return normalizeGuestBase(proto+'://'+host)||'http://localhost:'+PORT;
};
function uniqueEventToken(){let token;do{token=rid(12)}while(db.events.some(e=>e.token===token));return token;}
function uniqueId(rows,prefix,bytes){let id;do{id=prefix+rid(bytes)}while(rows.some(x=>x.id===id));return id;}

/* QR Code Vector SVG engine using vendor/qrcode.min.js in headless sandbox */
let qrLib = null;
try {
  const qrJs = fs.readFileSync(path.join(PUB, 'vendor', 'qrcode.min.js'), 'utf8');
  const patched = qrJs.replace('QRCode.CorrectLevel=d}()', 'QRCode.CorrectLevel=d;QRCode.Model=b;QRCode.Limit=r;}()');
  const sb = { window: {}, document: { documentElement: { tagName: 'html' }, createElement: () => ({ style: {}, getContext: () => ({}) }) } };
  vm.createContext(sb);
  vm.runInContext(patched, sb);
  qrLib = sb.QRCode;
} catch (e) {
  console.error('[QR Engine] Init error:', e.message);
}

function makeQrSvg(text, options = {}) {
  if (!qrLib) throw new HE(500, 'QR generator engine not available');
  const margin = options.margin != null ? options.margin : 4;
  const level = options.level != null ? options.level : qrLib.CorrectLevel.H;
  const type = qrLib.Limit(text, level);
  const qr = new qrLib.Model(type, level);
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const total = count + margin * 2;
  let d = '';
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) d += `M${c + margin},${r + margin}h1v1h-1z `;
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">
  <rect width="${total}" height="${total}" fill="${options.light || '#ffffff'}"/>
  <path d="${d.trim()}" fill="${options.dark || '#000000'}"/>
</svg>`;
}

const uploaderUsage=new Map(), uploaderFlight=singleFlight(512);
const sftpAuth=require('./sftp-auth'),sftpSettings=sftpAuth.settings(process.env);
const mobileWirelessEnabled=process.env.PC_MOBILE_WIRELESS_ENABLED==='1';
// Hosted pilot is opt-in for exactly one account, never a global rollout.
// Local isolated fixtures may omit the email. Hosted mobile delivery must
// use direct Tigris storage rather than proxying photographs through Vercel.
const mobileWirelessTestEmail=String(process.env.PC_MOBILE_WIRELESS_TEST_EMAIL||'').trim().toLowerCase();
function mobileWirelessFor(uid){
 if(!mobileWirelessEnabled)return false;
 const u=getUser(uid);if(!u||u.ownerSuspended)return false;
 if(mobileWirelessTestEmail&&String(u.email||'').toLowerCase()!==mobileWirelessTestEmail)return false;
 if(!IS_VERCEL)return true;
 if(!mobileWirelessTestEmail||PG_PHOTOS||!s3Store||!getPlanEnt(uid).features.r2FullRes)return false;
 try{const url=new URL(s3Store.endpointOrigin);return url.protocol==='https:'&&(!url.port||url.port==='443')&&(url.hostname==='storage.tigris.dev'||url.hostname.endsWith('.storage.tigris.dev'));}catch{return false;}
}
const activeCameraToken=(t,at)=>t.kind==='mobile'?Number.isSafeInteger(t.expires)&&t.expires>at:sftpAuth.active(t,at);
const activeUploadTokens=uid=>(db.tokens||[]).filter(t=>(t.uid||'')===(uid||'')&&activeCameraToken(t,now()));
function pruneExpiredSftpTokens(){db.tokens=(db.tokens||[]).filter(t=>activeCameraToken(t,now()));}
function sftpTokenOf(req){
 const m=/^Bearer (vls_[a-f0-9]{48})$/.exec(req.headers.authorization||'');if(!m||!sftpAuth.gatewayAllowed(req,sftpSettings))return null;
 const t=(db.tokens||[]).find(x=>x.kind==='sftp'&&x.h===sha(m[1]));if(!t||!sftpAuth.active(t,now())||!sftpSettings.certified.has(t.model))return null;
 const u=getUser(t.uid),e=getEv(t.eventId);if(!u||u.ownerSuspended||!e||e.ownerId!==t.uid||e.revoked||cameraEventClosed(e)||t.fn&&fnOf(e,t.fn)!==t.fn||!activeUploadTokens(t.uid).slice(0,getPlanEnt(t.uid).features.maxUploaderTokens).some(x=>x.id===t.id))return null;
 return t;
}
function mobileTokenOf(req){
 if(!mobileWirelessEnabled)return null;const m=/^Bearer (vlm_[a-f0-9]{48})$/.exec(req.headers.authorization||'');if(!m)return null;
 const t=(db.tokens||[]).find(x=>x.kind==='mobile'&&x.h===sha(m[1]));if(!t||!activeCameraToken(t,now())||!mobileWirelessFor(t.uid)||!activeUploadTokens(t.uid).slice(0,getPlanEnt(t.uid).features.maxUploaderTokens).some(x=>x.id===t.id))return null;return t;
}
const bearerOf = async req => {
  if(/^Bearer vlm_/.test(req.headers.authorization||'')){const t=mobileTokenOf(req);return t?{scope:'upload',uid:t.uid,tid:t.id,eventId:t.eventId,fn:t.fn,mobile:true}:null;}
  if(/^Bearer vls_/.test(req.headers.authorization||'')){const t=sftpTokenOf(req);return t?{scope:'upload',uid:t.uid,tid:t.id,eventId:t.eventId,fn:t.fn,sftp:true}:null;}
  const m = /^Bearer ((?:bfu_|vlu_)[\w-]{20,80})$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const h = sha(m[1]), t = (db.tokens || []).find(x => x.h === h);
  if (!t || db.users.find(u=>u.id===t.uid)?.ownerSuspended) return null;
  if(t.kind==='sftp'||t.kind==='mobile')return null;
  const allowed=activeUploadTokens(t.uid).slice(0,getPlanEnt(t.uid).features.maxUploaderTokens);
  if(!allowed.some(x=>x.id===t.id))return null;
  if(kvStore){
    if(now()-Math.max(t.used||0,uploaderUsage.get(t.id)||0)>60e3){
      await uploaderFlight(t.id,async()=>{const at=now();try{await kvStore.recordUploaderUsage(t.id,at);uploaderUsage.set(t.id,at);if(uploaderUsage.size>4096)uploaderUsage.delete(uploaderUsage.keys().next().value);}catch(e){console.error('[Storage] uploader usage update failed');}});
    }
    if(!(db.tokens||[]).some(x=>x.id===t.id&&x.h===h))return null;
  }else if (!t.used || now() - t.used > 60e3) { t.used = now(); save(); }
  return { scope: 'upload', email: (t.email || (db.admin && db.admin.email) || ''), uid: t.uid || '', tid: t.id };
};

const adminOf = req => {
  const key = req.headers['x-admin-key'];
  if (key) {
    const u = db.users.find(x => x.email === ENV_ADMIN_EMAIL) || db.users[0];
    if(!(process.env.ADMIN_KEY && key===process.env.ADMIN_KEY)&&!(u&&!u.customPw&&ENV_ADMIN_PW&&key===ENV_ADMIN_PW))return null;
    return u && !u.ownerSuspended ? { email:u.email, uid:u.id, scope:'all' } : null;
  }
  const cks = (req.headers.cookie || '').split(/;\s*/);
  for (const c of cks) {
    if (c.startsWith('vl_sid=') || c.startsWith('bf_sid=')) {
      const val = decodeCookie(c.slice(c.indexOf('=') + 1));
      const p = verifyTok(val);
      if (p) {
        const candidate=p.uid?getUser(p.uid):db.users.find(x=>x.email===p.em);const u=candidate&&candidate.email===p.em&&(candidate.sv||1)===(p.sv||1)?candidate:null;
        const sid=sha(val);
        if (u && !u.ownerSuspended && !p.scope && !u.revokedSessions?.[sid]) return { email: p.em, uid: u.id, scope: 'all', exp: p.exp, sid, sv:u.sv||1 };
      }
    }
  }
  return null;
};

const getProofing = e => {
  if (!e.proofing) {
    e.proofing = {
      enabled: true,
      token: 'pf_' + rid(10),
      pin: '',
      targetCount: 100,
      allowExtras: true,
      status: 'active',
      clientName: (e.guest && e.guest.name) || e.name || 'Client',
      clientPhone: (e.guest && e.guest.contact && (e.guest.contact.phone || e.guest.contact.whatsapp)) || '',
      submittedAt: null,
      clientNotes: '',
      selectedIds: [],
      photoNotes: {}
    };
  }
  return e.proofing;
};
function getEvByProofToken(tok) {
  if (!tok) return null;
  for (const e of db.events) {
    const pf = getProofing(e);
    if (pf.token === tok || e.token === tok) {assertRetentionOpen(e);return e;}
  }
  return null;
}
function getEvFeedback(e) {
  const fb = Array.isArray(e.feedback) ? e.feedback : [];
  const count = fb.length;
  const avg = count ? +(fb.reduce((s, x) => s + (x.rating || 0), 0) / count).toFixed(2) : null;
  return { count, avg, items: fb };
}
const guestStatKeys = ['searches', 'matches', 'single', 'zip'];
const guestStats = (e, counts) => Object.fromEntries(guestStatKeys.map(k=>[k,(Number(e.stats?.[k])||0)+(Number(counts?.get(e.id)?.[k])||0)]));
const getGuestCounts = events => kvStore ? kvStore.getGuestCounts(events.map(e=>e.id)) : Promise.resolve(new Map());
const evPubWithCounts = async (e, baseUrl) => evPub(e, baseUrl, await getGuestCounts([e]));
const evPub = (e, baseUrl, counts) => {
  const fb = getEvFeedback(e);
  return {
    id: e.id,
    name: e.name,
    cat: e.cat,
    date: e.date,
    venue: e.venue,
    multi: e.multi,
    fns: e.fns,
    status: retention.expired(e,now())?'Ended':e.status,
    retention: retention.view(e,now()),
    token: e.token,
    revoked: e.revoked,
    guest: e.guest,
    created: e.created,
    stats: guestStats(e, counts),
    analytics: {visits:Number(e.stats?.visits)||0},
    proofing: getProofing(e),
    guest_url: baseUrl ? `${baseUrl}/e/${e.token}` : `/e/${e.token}`,
    feedback_count: fb.count,
    feedback_avg: fb.avg
  };
};
const touch = eid => { const e = getEv(eid); if (e) e.rev = (e.rev || 0) + 1; };
const eventIndex=catalogIndex(()=>db.events,e=>e.id,e=>e.ownerId||'');
const guestTokenIndex=catalogIndex(()=>db.events,e=>e.id,e=>e.token);
const photoIndex=catalogIndex(()=>db.photos,p=>p.id,p=>p.eid);
const userIndex=catalogIndex(()=>db.users,u=>u.id);
const getEv = id => eventIndex.get(id);
const eventPhotosFor = id => photoIndex.group(id);
/* Resolve an event from the URL and verify it belongs to the signed-in studio.
   Every studio-scoped admin route must use this instead of raw getEv(). */
const ownedEv = c => {
  const e = getEv(c.p.id);
  if (!e) throw new HE(404, 'no such event');
  if ((e.ownerId || '') !== ((c.s && c.s.uid) || '')) throw new HE(403, 'you do not own this event');
  return e;
};
const getPh = id => photoIndex.get(id);
const getUser = uid => userIndex.get(uid);
const getUserSettings = (uid) => {
  const u = getUser(uid);
  return {base:'',warn:true,name:u?.name||'',...(u?.settings||{})};
};
const pp = p => ({ storage:p.storage||'legacy', id: p.id, eid: p.eid, src: p.src || '', name: p.name, size: p.size, priv: p.priv, blocked: p.blocked, faces: p.faces, thumb: p.t, web: p.w, created: p.created, fn: p.fn || '' });
const normFns = v => Array.isArray(v) ? [...new Set(v.slice(0, 20).map(x => clean(x, 40)).filter(Boolean))] : [];
const fnOf = (ev, v) => {
  const f = clean(v, 40);
  return f && ev && Array.isArray(ev.fns) && ev.fns.includes(f) ? f : '';
};
function mimeOf(b) {
  if (b.length > 12) {
    if (b[0] === 0xFF && b[1] === 0xD8) return 'image/jpeg';
    if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return 'image/png';
    if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  }
  return null;
}
const rmFiles = (id, storage=db.photos.find(p=>p.id===id)?.storage) => {
  ['', '.t', '.w'].forEach(x => {
    try { fs.unlinkSync(path.join(PH, id + x)); } catch (e) { /* already gone */ }
    if ((!storage || storage==='s3') && s3Store) s3Store.del(id + x).catch(() => {});
    if ((!storage || storage==='postgres') && kvStore) kvStore.delBlob(id + x).catch(() => {});
  });
};
async function removePhotoFiles(p,cloudAlreadyDeleted=false) {
  for(const [key,entry] of wmPreviewCache)if(JSON.parse(key)[0]===p.id){wmCachedBytes-=entry.buf.length;wmPreviewCache.delete(key);}
  if(!/^p_[a-f0-9]{16}$/.test(p.id))throw new Error('Invalid managed photo ID');
  if(p.storage==='postgres'&&!kvStore)throw new HE(503,'PostgreSQL photo storage is unavailable');
  if(p.storage==='s3'&&!s3Store)throw new HE(503,'Object storage is unavailable');
  // A failed staging-object removal must also be retried on managed photo deletion.
  if(p.storage==='s3'&&s3Store&&!cloudAlreadyDeleted)await s3Store.del('upload_'+p.id);
  // Only managed copies; never camera source files or migrated laptop backups.
  for(const suffix of ['', '.t', '.w']){
    if((!p.storage||p.storage==='postgres')&&kvStore)await kvStore.delBlob(p.id+suffix);
    if((!p.storage||p.storage==='s3')&&s3Store&&!cloudAlreadyDeleted)await s3Store.del(p.id+suffix);
    if(p.storage!=='postgres') {
      if(IS_VERCEL&&p.storage==='local')throw new HE(503,'Managed laptop copies require the laptop cleanup worker');
      try{await fs.promises.unlink(path.join(PH,p.id+suffix));}catch(e){if(e.code!=='ENOENT')throw e;}
    }
  }
}
const managedCloudKeys=p=>['upload_'+p.id,p.id,p.id+'.t',p.id+'.w'];
async function removeRetentionBatch(photos,budget){
  let confirmed=null;
  if(photos.length>24&&s3Store&&photos.every(p=>p.storage==='s3'&&/^p_[a-f0-9]{16}$/.test(p.id))){
    if(performance.now()+5000>budget)return photos.map(()=>undefined);
    try{confirmed=await s3Store.delMany(photos.flatMap(managedCloudKeys));}catch{return photos.map(()=>null);}
  }
  return mapLimit(photos,4,async p=>{
    if(performance.now()>budget)return undefined;
    if(confirmed&&managedCloudKeys(p).some(k=>!confirmed.has(k)))return null;
    try{await removePhotoFiles(p,confirmed!==null);return p.id;}catch{return null;}
  });
}
function assertRetentionOpen(e){if(!e||retention.expired(e,now()))throw new HE(410,'Event photo retention has expired');}
function retentionDays(ent,value){const cap=ent.features.maxRetentionDays||0.25;const days=value===undefined?cap:value;if(![0.25,0.75,1].includes(days))throw new HE(400,'Retention is fixed by your plan: 6, 18 or 24 hours. Refresh the app.');if(days>cap)throw planErr('Retention exceeds your plan limit.',days===1?'studio':'pro',ent.plan);if(days!==cap)throw new HE(400,'Retention is fixed at '+cap*24+' hours for your plan.');return days;}
function assertUploadOpen(e){assertRetentionOpen(e);if(!e.retention&&eventPhotosFor(e.id).length)throw new HE(409,'Set retention for this existing event before uploading more photos.');}
function startRetention(e,ent){if(!e.retention)e.retention=retention.create(retentionDays(ent));retention.start(e.retention,ent.features.maxRetentionDays||0.25,now());}
// The scheduler credential is separate from any photographer login or uploader token.
function retentionJobAuthorized(req){
  const secret=process.env.RETENTION_JOB_SECRET||process.env.CRON_SECRET||'',provided=String(req.headers.authorization||'');
  const expected='Bearer '+secret;
  return Buffer.byteLength(secret)>=16&&Buffer.byteLength(provided)===Buffer.byteLength(expected)&&crypto.timingSafeEqual(Buffer.from(provided),Buffer.from(expected));
}
const retentionJobStatusFile=path.join(DATA,'retention-job-status.json');
async function readRetentionJobStatus(source){
  const key='retention_job_'+source;
  if(kvStore){const buf=await kvStore.get(key);return buf?JSON.parse(buf.toString('utf8')):null;}
  try{return JSON.parse(await fs.promises.readFile(retentionJobStatusFile+'.'+source,'utf8'));}catch(e){if(e.code==='ENOENT')return null;throw e;}
}
async function saveRetentionJobStatus(source,status){
  const buf=Buffer.from(JSON.stringify(status));
  if(kvStore)await kvStore.set('retention_job_'+source,buf);
  else await writeAtomic(retentionJobStatusFile+'.'+source,buf);
}
const retentionWarningDue=e=>{const k=retention.due(e,now());return k&&!e.retention.notices?.some(n=>n.kind===k&&n.expiresAt===e.retention.expiresAt);};
async function materializeRetentionNotices(uid){
  // The dashboard can show due reminders even if the hosted scheduler is delayed.
  // Refresh only the signed-in tenant; reading notifications never deletes photos.
  const candidates=()=>uid===undefined?db.events:eventIndex.group(uid);
  if(candidates().some(retentionWarningDue))await mutateDb(()=>{for(const e of candidates())if(retentionWarningDue(e))retention.notice(e,retention.due(e,now()),now());},{durable:true});
}

function stageRecords(){return db.stagedUploads ||= {};}
function stageMatches(row){return row.namespace===s3Store?.namespace&&/^p_[a-f0-9]{16}$/.test(row.id);}
async function cleanupStagedUploads(budget){
 if(!s3Store)return {deleted:0,failed:0,pending:Object.keys(db.stagedUploads||{}).length};
 const due=Object.values(db.stagedUploads||{}).some(r=>stageMatches(r)&&r.cleanupAfter<=now()&&!(r.leaseUntil>now())&&!(r.retryAt>now()));
 if(!due)return {deleted:0,failed:0,pending:Object.keys(db.stagedUploads||{}).length};
 const lease=rid(12),claim=await mutateDb(()=>{
  const rows=Object.values(stageRecords()).filter(r=>stageMatches(r)&&r.cleanupAfter<=now()&&!(r.leaseUntil>now())&&!(r.retryAt>now())).sort((a,b)=>a.cleanupAfter-b.cleanupAfter).slice(0,100);
  for(const r of rows){r.lease=lease;r.leaseUntil=now()+120000;}return rows.map(r=>r.id);
 },{durable:true});
 const confirmed=new Set();let failed=0,batchSupported=false;
 if(claim.length>24&&performance.now()+5000<budget){
  try{const result=await s3Store.delMany(claim.map(id=>'upload_'+id));if(result){batchSupported=true;for(const id of claim)if(result.has('upload_'+id))confirmed.add(id);}}catch{batchSupported=true;}
 }
 if(!batchSupported){
  await mapLimit(claim,4,async id=>{if(performance.now()>=budget)return;try{await s3Store.del('upload_'+id);confirmed.add(id);}catch{}});
 }
 await mutateDb(()=>{
  for(const id of claim){const r=stageRecords()[id];if(!r||r.lease!==lease||!stageMatches(r))continue;
   if(confirmed.has(id)){delete stageRecords()[id];continue;}
   failed++;r.lease=null;r.leaseUntil=0;r.attempts=(r.attempts||0)+1;r.retryAt=now()+Math.min(3600000,60000*2**Math.min(r.attempts,5));
  }
 },{durable:true});
 return {deleted:confirmed.size,failed,pending:Object.keys(db.stagedUploads||{}).length};
}

let retentionRunning=false;
async function runRetention(source='hosted'){
  if(retentionRunning)return {busy:true};
  retentionRunning=true;
  const startedAt=now();
  try{
    const budget=performance.now()+12000;
    await refreshForRequest();
    if(process.env.DATABASE_URL&&!kvStore)throw new HE(503,'Database unavailable');
    await materializeRetentionNotices();
    const stagingCleanup=await cleanupStagedUploads(Math.min(budget,performance.now()+6000));
    await deliverRetentionEmails(Math.min(budget,performance.now()+5000));
    const dueEvents=db.events.filter(e=>{const r=e.retention;return r&&r.state!=='purged'&&retention.expired(e,now())&&(!r.leaseUntil||r.leaseUntil<=now())&&(!r.nextAttemptAt||r.nextAttemptAt<=now());});
    let deleted=0,failed=0;
    dueEvents.sort((a,b)=>(a.retention.lastAttemptAt||0)-(b.retention.lastAttemptAt||0));
    for(const candidate of dueEvents.slice(0,24)){
      if(performance.now()>budget)break;
      const claim=await mutateDb(()=>{
        const e=getEv(candidate.id),k=e&&retention.due(e,now());if(!k)return null;
        retention.notice(e,k,now());const r=e.retention;
        if(!retention.expired(e,now())||r.leaseUntil>now()||r.nextAttemptAt>now())return null;
        const all=eventPhotosFor(e.id);
        const eligible=all.filter(p=>!IS_VERCEL||p.storage!=='local');
        const cloud=eligible.filter(p=>p.storage==='s3');
        // Prefer large cloud-only claims, do not mix local/legacy files in multi-delete.
        const photos=cloud.length>24&&s3Store?cloud.slice(0,200):eligible.slice(0,24);
        r.lastAttemptAt=now();
        if(all.length&&!photos.length)return null;
        e.status='Ended';r.state='cleaning';r.lease=rid(12);r.leaseUntil=now()+120000;
        return {eid:e.id,lease:r.lease,photos:photos.map(p=>({...p}))};
      },{durable:true});
      if(!claim)continue;
      const results=await removeRetentionBatch(claim.photos,budget);
      const ids=new Set(results.filter(Boolean));deleted+=ids.size;failed+=results.filter(x=>x===null).length;
      await mutateDb(()=>{
        const e=getEv(claim.eid);if(!e||e.retention.lease!==claim.lease)return;
        const r=e.retention;db.photos=db.photos.filter(p=>p.eid!==e.id||!ids.has(p.id));FACES=FACES.filter(f=>f.eid!==e.id||!ids.has(f.pid));reindex();
        r.deleted=(r.deleted||0)+ids.size;r.leaseUntil=0;r.lease=null;
        if(!eventPhotosFor(e.id).length&&e.deletionRequestedAt){finishEventDeletion(e);return;}
        if(!eventPhotosFor(e.id).length){FACES=FACES.filter(f=>f.eid!==e.id);reindex();r.state='purged';r.purgedAt=now();const pf=getProofing(e);pf.selectedIds=[];pf.photoNotes={};retention.notice(e,'purged',now());}
        else if(results.some(x=>x===null)){r.attempts=(r.attempts||0)+1;r.nextAttemptAt=now()+Math.min(3600000,60000*2**Math.min(r.attempts,6));}
        else{r.attempts=0;r.nextAttemptAt=0;}
      },{durable:true,saveFaces:true});
    }
    // Completion notices are delivered on this run if time remains, otherwise on the next scheduled run.
    if(performance.now()<budget)await deliverRetentionEmails(budget);
    const pendingEvents=db.events.filter(e=>e.retention&&e.retention.state!=='purged'&&retention.expired(e,now())).length;
    let ticketCleanup=null;if(kvStore&&performance.now()<budget){try{ticketCleanup={deleted:await kvStore.pruneGuestTickets(),ok:true};}catch{ticketCleanup={ok:false};}}
    const result={ok:true,source,startedAt,finishedAt:now(),deleted,failed,pendingEvents,stagingCleanup,...(ticketCleanup&&{ticketCleanup})};
    await saveRetentionJobStatus(source,result);
    return result;
  }catch(e){
    // Preserve failure metadata without logging secrets or customer information.
    try{if(!process.env.DATABASE_URL||kvStore)await saveRetentionJobStatus(source,{ok:false,source,startedAt,finishedAt:now(),error:'retention job failed'});}catch{}
    throw e;
  }finally{retentionRunning=false;}
}
const retentionLabels={'3h':'3 hours remaining','3d':'3 days remaining','24h':'24 hours remaining','1h':'1 hour remaining',expired:'Photo access expired',purged:'Managed photos deleted'};
async function deliverRetentionEmails(budget){
  // PicCatchy uses dashboard notifications by default. Email is explicitly opt-in.
  if(process.env.RETENTION_EMAIL_ENABLED!=='1')return;
  const key=process.env.RETENTION_EMAIL_API_KEY,from=process.env.RETENTION_EMAIL_FROM;if(!key||!from)return;
  const candidates=db.events.flatMap(e=>(e.retention?.notices||[]).filter(n=>n.expiresAt===e.retention.expiresAt&&!n.emailSentAt&&(!n.emailNextAt||n.emailNextAt<=now())&&(!n.emailLeaseUntil||n.emailLeaseUntil<=now())&&(n.kind==='purged'||n.kind==='expired'||!retention.expired(e,now()))).map(n=>({eid:e.id,id:n.id}))).slice(0,10);
  for(const item of candidates){
    if(performance.now()>budget)break;
    const mail=await mutateDb(()=>{const e=getEv(item.eid),n=e?.retention?.notices.find(x=>x.id===item.id),u=e&&getUser(e.ownerId);if(!n||!u?.email||n.emailSentAt||n.emailLeaseUntil>now()||n.expiresAt!==e.retention.expiresAt)return null;n.emailLeaseUntil=now()+60000;return {to:u.email,name:e.name,kind:n.kind,expiresAt:n.expiresAt};},{durable:true});
    if(!mail)continue;let sent=false;
    try{const resp=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json','Idempotency-Key':'blueflame-'+item.id},body:JSON.stringify({from,to:[mail.to],subject:'PicCatchy: '+retentionLabels[mail.kind],text:mail.name+' — '+retentionLabels[mail.kind]+'. Expiry: '+new Date(mail.expiresAt).toISOString()+'. Download and keep your own backup before expiry.'}),signal:AbortSignal.timeout(5000)});sent=resp.ok;}catch{}
    await mutateDb(()=>{const n=getEv(item.eid)?.retention?.notices.find(x=>x.id===item.id);if(n){n.emailLeaseUntil=0;if(sent)n.emailSentAt=now();else n.emailNextAt=now()+300000;}},{durable:true});
  }
}
if (!IS_VERCEL) setInterval(pruneConnectSessions, 3600e3).unref();

/* ---------- router ---------- */
const R = [];
const route = (m, p, o, f) => R.push({ m, o, f, re: new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$') });

/* ---------- Private PicCatchy owner control plane ---------- */
const ownerCookieName='bf_owner_session';
function ownerSession(req){return ownerControl.session(db.ownerControl,ownerConfig,cookie(req,ownerCookieName),now());}
function ownerCookie(req,token,seconds){return ownerCookieName+'='+token+'; HttpOnly; SameSite=Strict; Path=/api/super-admin; Max-Age='+seconds+(isSecureReq(req)?'; Secure':'');}
function ownerTransportOK(req){return IS_VERCEL||!!req.socket?.encrypted||(process.env.TRUST_PROXY==='1'&&req.headers['x-forwarded-proto']==='https')||((req.socket?.remoteAddress==='127.0.0.1'||req.socket?.remoteAddress==='::1'||req.socket?.remoteAddress==='::ffff:127.0.0.1')&&/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host||''));}
function requireOwner(c){if(!ownerTransportOK(c.req))throw new HE(403,'HTTPS required');if(!ownerConfig||IS_VERCEL&&!kvStore)throw new HE(503,'Owner console is not configured');const s=ownerSession(c.req);if(!s)throw new HE(401,'Owner sign-in required');return s;}
function ownerReauth(st,code){const last=st.totpVersion===ownerConfig.version?st.lastTotpStep:-1,step=ownerControl.verifyCode(ownerConfig.key,code,now(),last);if(step===null)throw new HE(403,'Enter a new authenticator code');st.totpVersion=ownerConfig.version;st.lastTotpStep=step;}
route('GET','/api/super-admin/config',{adminOnly:1},c=>send(c.res,200,{enabled:!!ownerConfig&&(!IS_VERCEL||!!kvStore),firebase:ownerConfig?socialConfig.web:null,exclusive:!!ownerExclusiveHost}));
route('POST','/api/super-admin/login',{adminOnly:1},async c=>{
 if(!ownerTransportOK(c.req))throw new HE(403,'HTTPS required');
 if(!ownerConfig||IS_VERCEL&&!kvStore)throw new HE(503,'Owner console is not configured');
 if(!await authLimit('owner-ip:'+ip(c.req),8))throw new HE(429,'Too many attempts. Try again later.');
 const b=await jbody(c.req,20000);let identity;try{identity=await verifyFirebase(b.idToken)}catch(e){throw new HE(e.status===503?503:401,'Owner authentication failed');}
 if(identity.uid!==ownerConfig.uid||identity.provider!=='google.com'||!identity.verified)throw new HE(403,'Owner authentication failed');
 if(!await authLimit('owner-mfa:'+ownerConfig.uid,8))throw new HE(429,'Too many attempts. Try again later.');
 const result=await mutateDb(()=>{const st=ownerControl.state(db);const next=ownerControl.createSession(st,ownerConfig,b.code,now());if(!next)throw new HE(403,'Invalid or previously used authenticator code');return next;},{durable:true});
 send(c.res,200,{ok:true,expires:result.expires},{'Set-Cookie':ownerCookie(c.req,result.token,1800)});
});
route('GET','/api/super-admin/session',{adminOnly:1},c=>{const s=requireOwner(c);send(c.res,200,{ok:true,expires:s.expires});});
route('POST','/api/super-admin/logout',{adminOnly:1},async c=>{const ss=requireOwner(c);await mutateDb(()=>{const st=ownerControl.state(db);delete st.sessions[ss.sid];ownerControl.audit(st,'owner.sign_out',now());},{durable:true});send(c.res,200,{ok:true},{'Set-Cookie':ownerCookie(c.req,'',0)});});
async function ownerSnapshot(days){const counts=await getGuestCounts(db.events||[]);let bytes=null;if(kvStore){try{bytes=await kvStore.getBlobTotalBytes()}catch{}}return ownerControl.summarize(db,{at:now(),days,counts,guestStats,planFor:u=>getPlanEnt(u.id).plan,storageBytes:bytes,storageCap:PG_PHOTOS?PG_TOTAL_CAP:null,costAssumptions:require('./owner-cost').assumptions(process.env)});}
function ownerDays(c){const n=Number(c.q.get('days'));return [7,30,90].includes(n)?n:30;}
route('GET','/api/super-admin/overview',{adminOnly:1},async c=>{requireOwner(c);if(!await authLimit('owner-read:'+ownerConfig.uid,120,60000))throw new HE(429,'Too many requests');const {users,...result}=await ownerSnapshot(ownerDays(c));send(c.res,200,result);});
route('GET','/api/super-admin/users',{adminOnly:1},async c=>{requireOwner(c);if(!await authLimit('owner-read:'+ownerConfig.uid,120,60000))throw new HE(429,'Too many requests');const {users}=await ownerSnapshot(7);const q=clean(c.q.get('q'),100).toLowerCase(),plan=c.q.get('plan'),status=c.q.get('status'),page=Math.max(1,Math.min(100000,parseInt(c.q.get('page'))||1));const selected=users.filter(u=>(!q||[u.name,u.email,u.id].some(v=>v.toLowerCase().includes(q)))&&(!['free','pro','studio'].includes(plan)||u.plan===plan)&&(!['active','suspended'].includes(status)||u.status===status)).sort((a,b)=>b.created-a.created||a.id.localeCompare(b.id));send(c.res,200,{users:selected.slice((page-1)*25,page*25),total:selected.length,page,pageSize:25});});
route('POST','/api/super-admin/users/:id/status',{adminOnly:1},async c=>{const ss=requireOwner(c);if(!await authLimit('owner-action:'+ownerConfig.uid,8))throw new HE(429,'Too many attempts');const b=await jbody(c.req,4000);if(!['suspend','restore'].includes(b.action)||!['security','abuse','support','resolved'].includes(b.reason))throw new HE(400,'Choose an action and reason');await mutateDb(()=>{const st=ownerControl.state(db);if(!ownerSession(c.req)||!st.sessions[ss.sid])throw new HE(401,'Owner sign-in required');const u=db.users.find(x=>x.id===c.p.id);if(!u)throw new HE(404,'Account not found');if(u.firebaseAuth?.uid===ownerConfig.uid||u.email===ENV_ADMIN_EMAIL)throw new HE(403,'Protected owner account');ownerReauth(st,b.code);u.ownerSuspended=b.action==='suspend';u.sv=(u.sv||1)+1;ownerControl.audit(st,'account.'+b.action,now(),{target:u.id,reason:b.reason});},{durable:true});send(c.res,200,{ok:true});});
route('GET','/api/super-admin/health',{adminOnly:1},async c=>{requireOwner(c);const started=now();const hosted=await readRetentionJobStatus('hosted').catch(()=>null),local=await readRetentionJobStatus('local').catch(()=>null),vercelDeployment=await latestVercelDeployment();const view=x=>x?{state:!x.ok?'failed':now()-x.finishedAt>900000?'stale':(x.failed>0||x.stagingCleanup?.failed>0||x.ticketCleanup?.ok===false)?'degraded':'healthy',lastRun:x.finishedAt,deleted:numberSafe(x.deleted),failed:numberSafe(x.failed),pendingEvents:numberSafe(x.pendingEvents),ticketCleanup:x.ticketCleanup||null,stagingCleanup:x.stagingCleanup||null}:{state:'never-run',lastRun:null};const scheduler={hosted:view(hosted),local:view(local)},requests=apiRequestPressure(now()),alerts=[];const rollout=Date.parse(process.env.QUOTA_V3_START_AT||''),quotaStatus={enabled:process.env.QUOTA_V3_ENABLED==='1',addonsEnabled:process.env.QUOTA_V3_ADDONS_ENABLED==='1',rolloutAt:Number.isFinite(rollout)?rollout:null,ready:process.env.QUOTA_V3_ENABLED==='1'&&process.env.QUOTA_V3_ADDONS_ENABLED==='1'&&Number.isFinite(rollout)&&rollout<=now()};if(!quotaStatus.ready)alerts.push({level:'warning',title:'V3 quota rollout not fully enabled',detail:'Check the quota, add-on and rollout date configuration before relying on monthly usage limits.'});if(hosted?.ticketCleanup?.ok===false)alerts.push({level:'warning',title:'Guest ticket cleanup failed',detail:'The next retention run will retry expired guest session cleanup.'});const globalErrors=kvStore?await kvStore.serviceErrorTotals(now()).catch(()=>null):null;if(globalErrors?.lastHour>0)alerts.push({level:globalErrors.lastHour>=10?'critical':'warning',title:'Shared API error counter',detail:globalErrors.lastHour+' recorded unexpected errors across shared database instances in the past hour.'});const storageStatus=await storageHealthProbe(c);if(storageStatus.state==='failed')alerts.push({level:'critical',title:'Photo storage unavailable',detail:'A read-only storage health check failed.'});const indexed=indexingSummary(),workerBeat=await readRetentionJobStatus('index-worker').catch(()=>null),indexing={...indexed,worker:{state:workerBeat?(now()-workerBeat.finishedAt<120000?'recent':'stale'):'never-run',lastRun:workerBeat?.finishedAt||null}};if(indexing.failed||((indexing.pending||indexing.retrying)&&indexing.worker.state!=='recent'))alerts.push({level:'warning',title:'Photo indexing needs attention',detail:indexing.failed+' failed jobs; worker '+indexing.worker.state+'.'});if(c.kvErr)alerts.push({level:'critical',title:'Database connection failed',detail:'The protected health request could not refresh shared database state.'});if(scheduler.hosted.state==='failed'||scheduler.hosted.state==='stale'||scheduler.hosted.state==='degraded')alerts.push({level:scheduler.hosted.state==='failed'?'critical':'warning',title:'Hosted retention scheduler '+scheduler.hosted.state,detail:'Check the authorized scheduled job and its latest execution.'});else if(scheduler.hosted.state==='never-run')alerts.push({level:'warning',title:'Hosted retention scheduler has not run',detail:'Expiry cleanup and scheduled reminders need a recent worker run.'});if(vercelDeployment.state==='failed')alerts.push({level:'critical',title:'Latest production deployment failed',detail:'Check the Vercel deployment details before relying on this release.'});else if(vercelDeployment.state==='unavailable'&&process.env.VERCEL_ACCESS_TOKEN)alerts.push({level:'warning',title:'Vercel deployment check unavailable',detail:'Check the server-side token, project scope and Vercel API access.'});if(activeUploads>=Math.max(1,Math.ceil(UPLOAD_LIMIT*.8)))alerts.push({level:'warning',title:'Photo upload queue is near capacity',detail:activeUploads+' upload requests are active on this instance.'});if(activeVerifications>=Math.max(1,Math.ceil(VERIFY_LIMIT*.75)))alerts.push({level:'warning',title:'Photo verification queue is near capacity',detail:activeVerifications+' verification requests are active on this instance.'});if(ownerInstanceErrors>0)alerts.push({level:ownerInstanceErrors>=5?'critical':'warning',title:'Unhandled API errors observed',detail:ownerInstanceErrors+' unexpected API errors since this instance started.'});if(requests.count>=requests.threshold)alerts.push({level:'warning',title:'High API request volume on this instance',detail:requests.count+' requests in the approximate last minute; threshold is '+requests.threshold+'. This is a traffic signal, not proof of abuse.'});send(c.res,200,{database:c.kvErr?'unavailable':kvStore?'connected':IS_VERCEL?'unavailable':'local',storage:PG_PHOTOS?'postgres':s3Store?'object-store':'local',objectStore:s3Store?'configured':'not configured',firebase:socialConfig?'configured':'not configured',razorpay:rzpClient().configured?'configured':'not configured',paymentMode:!rzpClient().configured?'not-configured':String(process.env.RAZORPAY_KEY_ID||'').startsWith('rzp_live_')?'live-configured':String(process.env.RAZORPAY_KEY_ID||'').startsWith('rzp_test_')?'test-configured':'unknown',hosting:IS_VERCEL?'vercel-runtime':'local-runtime',quotaStatus,storageStatus,vercelDeployment,scheduler,indexing,globalErrors,alerts,databaseQueue:kvStore?.diagnostics()||null,catalogWrites:{enabled:!!kvStore&&catalogBatchEnabled,distributedGuestLimits:!!kvStore&&process.env.GUEST_DISTRIBUTED_LIMITS==='1',...catalogMetrics,upload:{...pgUploadMetrics}},instance:{activeUploads,uploadLimit:UPLOAD_LIMIT,activeVerifications,apiErrors:ownerInstanceErrors,requestsLastMinute:requests.count,requestAlertThreshold:requests.threshold,startedAt:ownerInstanceStartedAt},sampleMs:now()-started,at:now()});});
let vercelHealthCache=null;
async function latestVercelDeployment(){const token=process.env.VERCEL_ACCESS_TOKEN,project=process.env.VERCEL_PROJECT_ID;if(!token||!project)return {state:'not-configured',createdAt:null};if(vercelHealthCache&&now()-vercelHealthCache.at<60000)return vercelHealthCache.value;const url=new URL('https://api.vercel.com/v7/deployments');url.searchParams.set('projectId',project);url.searchParams.set('target','production');url.searchParams.set('limit','5');if(process.env.VERCEL_TEAM_ID)url.searchParams.set('teamId',process.env.VERCEL_TEAM_ID);try{const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),3500);let response;try{response=await fetch(url,{headers:{Authorization:'Bearer '+token,Accept:'application/json'},signal:controller.signal});}finally{clearTimeout(timer)}if(!response.ok){const value={state:'unavailable',createdAt:null};vercelHealthCache={at:now(),value};return value;}const body=await response.json(),deployments=(Array.isArray(body.deployments)?body.deployments:[]).filter(x=>x.target==='production');const latest=deployments[0];const status=String(latest?.readyState||latest?.state||'unknown').toUpperCase(),state=status==='READY'?'healthy':['BUILDING','QUEUED','INITIALIZING'].includes(status)?'building':['ERROR','CANCELED'].includes(status)?'failed':'unknown',value={state,createdAt:Number(latest?.createdAt)||null};vercelHealthCache={at:now(),value};return value;}catch{const value={state:'unavailable',createdAt:null};vercelHealthCache={at:now(),value};return value;}}
function numberSafe(n){return Math.max(0,Number(n)||0);}
const ownerInstanceStartedAt=now();let ownerInstanceErrors=0;
async function recordGlobalServiceError(){if(!kvStore)return;const bucket=Math.floor(now()/60000)*60000;let timer;try{await Promise.race([kvStore.recordServiceError(bucket),new Promise(resolve=>{timer=setTimeout(resolve,1000);})]);}catch{}finally{clearTimeout(timer);}}
route('POST','/api/super-admin/revenue/export',{adminOnly:1},async c=>{requireOwner(c);if(!await authLimit('owner-export:'+ownerConfig.uid,10,60000))throw new HE(429,'Too many requests');const b=await jbody(c.req,2000);const days=[7,30,90].includes(b.days)?b.days:30;const d=await ownerSnapshot(days);await mutateDb(()=>{if(!ownerSession(c.req))throw new HE(401,'Owner sign-in required');ownerControl.audit(ownerControl.state(db),'revenue.export',now(),{reason:days+' days'});},{durable:true});send(c.res,200,{rows:d.series.map(r=>({date:r.date,amountPaise:r.recordedRevenuePaise})),coverageSince:d.revenue.coverageSince});});
route('POST','/api/super-admin/reports/export',{adminOnly:1},async c=>{requireOwner(c);if(!await authLimit('owner-export:'+ownerConfig.uid,10,60000))throw new HE(429,'Too many requests');const b=await jbody(c.req,2000),days=[7,30,90].includes(b.days)?b.days:30,d=await ownerSnapshot(days);await mutateDb(()=>{if(!ownerSession(c.req))throw new HE(401,'Owner sign-in required');ownerControl.audit(ownerControl.state(db),'usage_report.export',now(),{reason:days+' days'});},{durable:true});send(c.res,200,{days,timezone:'UTC',coverageSince:d.revenue.coverageSince,rows:d.series.map(r=>({date:r.date,newStudios:r.registrations,eventsCreated:r.events,currentlyRetainedPhotosUploaded:r.uploads,consentGuestPageViews:r.guestVisits,guestMatchAnalyticsEvents:r.searchEvents,guestDownloadAnalyticsEvents:r.downloadEvents,verifiedCapturedAmountPaise:r.recordedRevenuePaise}))});});
route('GET','/api/super-admin/audit',{adminOnly:1},c=>{requireOwner(c);send(c.res,200,{entries:(db.ownerControl?.audit||[]).slice(0,100)});});
const cleanSupportText=(v,n)=>String(v==null?'':v).replace(/\r\n?/g,'\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g,'').trim().slice(0,n);
function supportTicketView(t){return {id:t.id,subject:t.subject,category:t.category,status:t.status,createdAt:t.createdAt,updatedAt:t.updatedAt,deletedAt:t.studioDeletedAt||null,canDelete:!t.accountDeletion&&!t.studioDeletedAt,messages:(t.messages||[]).map(m=>({from:m.from,body:m.body,at:m.at}))};}
// Public contact inbox. No customer-supplied recipient, no auto-reply, no arbitrary headers.
route('POST','/api/contact',{},async c=>{
 const req=c.req;
 let same=false;try{const origin=new URL(String(req.headers.origin||''));same=['http:','https:'].includes(origin.protocol)&&origin.host.toLowerCase()===String(req.headers.host||'').toLowerCase()&&(!IS_VERCEL||origin.protocol==='https:');}catch{}
 if(!same||req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin')throw new HE(403,'Cross-origin contact request denied');
 if(!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type']||'')))throw new HE(415,'Use the contact form');
 const raw=await jbody(req,10000),data=contactMail.validateContact(raw);
 if(!data)throw new HE(400,'Please enter a valid name, email, category and message.');
 if(!contactMail.config(process.env))throw new HE(503,'Email service is temporarily unavailable. Please email piccatchy@gmail.com directly.');
 if(!await authLimit('contact:ip:'+ip(req),3,600000)||!await authLimit('contact:email:'+data.email.toLowerCase(),3,600000)||!await authLimit('contact:global',25,3600000))throw new HE(429,'Too many enquiries. Please try again later.');
 try{const deliver=contactMail.createContactMailer(process.env);if(!deliver)throw Error('SMTP unavailable');await deliver(data);}
 catch{throw new HE(503,'Unable to confirm delivery right now. Please email piccatchy@gmail.com directly or try again later.');}
 send(c.res,201,{ok:true});
});
route('GET','/api/support/tickets',{auth:1,adminOnly:1},async c=>{if(!await authLimit('support-read:'+c.s.uid,60,60000))throw new HE(429,'Too many requests');const items=(db.ownerControl?.supportTickets||[]).filter(t=>t.ownerId===c.s.uid&&!t.studioDeletedAt).sort((a,b)=>b.updatedAt-a.updatedAt).slice(0,50);send(c.res,200,{tickets:items.map(supportTicketView)});});
route('POST','/api/support/tickets',{auth:1,adminOnly:1},async c=>{if(!await authLimit('support-create:'+c.s.uid,5,3600000))throw new HE(429,'Support request limit reached. Try again later.');const b=await jbody(c.req,12000),subject=clean(b.subject,100),message=cleanSupportText(b.message,2000),category=['account','billing','upload','guest','other'].includes(b.category)?b.category:'other';if(subject.length<4||message.length<10)throw new HE(400,'Add a subject and at least 10 characters of detail.');const ticket=await mutateDb(()=>{const st=ownerControl.state(db);const open=st.supportTickets.filter(t=>t.ownerId===c.s.uid&&t.status!=='closed').length;if(open>=10)throw new HE(409,'Close or update an existing request before opening another.');if(st.supportTickets.length>=10000)throw new HE(503,'Support inbox is full. Try again later.');const at=now(),row={id:'sup_'+rid(8),ownerId:c.s.uid,subject,category,status:'open',createdAt:at,updatedAt:at,studioReadAt:at,messages:[{from:'studio',body:message,at}]};st.supportTickets.unshift(row);ownerControl.audit(st,'support.ticket.created',at,{target:row.id,reason:category});return row;},{durable:true});send(c.res,201,{ticket:supportTicketView(ticket)});});
// Studio deletion closes and hides an ordinary ticket while retaining the private support/audit record.
route('DELETE','/api/support/tickets/:id',{auth:1,adminOnly:1},async c=>{
 if(!await authLimit('support-delete:'+c.s.uid,30,60000))throw new HE(429,'Too many requests');
 await mutateDb(()=>{const st=ownerControl.state(db),t=st.supportTickets.find(x=>x.id===c.p.id&&x.ownerId===c.s.uid);
  if(!t)throw new HE(404,'Support request not found');
  if(t.accountDeletion)throw new HE(409,'Manage account deletion requests in Account privacy.');
  if(t.studioDeletedAt)return;
  const at=now();t.studioDeletedAt=at;t.status='closed';t.updatedAt=at;t.studioReadAt=at;
  ownerControl.audit(st,'support.ticket.deleted_by_studio',at,{target:t.id,reason:'Closed and removed from studio request history'});
 },{durable:true});send(c.res,200,{ok:true});
});
route('GET','/api/super-admin/tickets',{adminOnly:1},async c=>{requireOwner(c);if(!await authLimit('owner-read:'+ownerConfig.uid,120,60000))throw new HE(429,'Too many requests');const tickets=(db.ownerControl?.supportTickets||[]).slice().sort((a,b)=>b.updatedAt-a.updatedAt).slice(0,100).map(t=>{const u=db.users.find(x=>x.id===t.ownerId);const email=String(u?.email||''),at=email.indexOf('@');return {...supportTicketView(t),studio:String(u?.settings?.name||u?.name||'Studio').slice(0,100),email:at>0?email.slice(0,1)+'***@'+email.slice(at+1):'Unavailable'};});send(c.res,200,{tickets});});
route('POST','/api/super-admin/tickets/:id/reply',{adminOnly:1},async c=>{const ss=requireOwner(c);if(!await authLimit('owner-action:'+ownerConfig.uid,8))throw new HE(429,'Too many attempts');const b=await jbody(c.req,12000),message=cleanSupportText(b.message,2000),status=['open','in_progress','answered','closed'].includes(b.status)?b.status:'answered';if(message.length<2)throw new HE(400,'Reply must contain at least 2 characters.');await mutateDb(()=>{const st=ownerControl.state(db);if(!ownerSession(c.req)||!st.sessions[ss.sid])throw new HE(401,'Owner sign-in required');const t=st.supportTickets.find(x=>x.id===c.p.id);if(!t)throw new HE(404,'Support request not found');if(t.studioDeletedAt)throw new HE(409,'This request was closed and removed by the studio.');ownerReauth(st,b.code);const at=now();t.messages.push({from:'owner',body:message,at});t.messages=t.messages.slice(-40);t.status=status;t.updatedAt=at;t.studioReadAt=0;ownerControl.audit(st,'support.ticket.replied',at,{target:t.id,reason:status});},{durable:true});send(c.res,200,{ok:true});});
route('GET','/api/super-admin/announcements',{adminOnly:1},c=>{requireOwner(c);send(c.res,200,{announcements:(db.ownerControl?.announcements||[]).slice(0,100)});});
route('POST','/api/super-admin/announcements',{adminOnly:1},async c=>{requireOwner(c);if(!await authLimit('owner-action:'+ownerConfig.uid,8))throw new HE(429,'Too many attempts');const b=await jbody(c.req,4000),title=clean(b.title,80),message=clean(b.message,500);if(!title||!message||!['all','free','pro','studio'].includes(b.audience)||![1,3,7,14].includes(b.days))throw new HE(400,'Invalid announcement');await mutateDb(()=>{if(!ownerSession(c.req))throw new HE(401,'Owner sign-in required');const st=ownerControl.state(db);ownerReauth(st,b.code);const at=now(),id='announcement_'+rid(12);st.announcements=st.announcements.filter(n=>n.expiresAt>at);if(st.announcements.length>=100)throw new HE(409,'Too many active announcements');st.announcements.unshift({id,title,message,audience:b.audience,createdAt:at,expiresAt:at+b.days*86400000});ownerControl.audit(st,'announcement.publish',at,{target:id,reason:b.audience});},{durable:true});send(c.res,201,{ok:true});});
function studioAnnouncements(uid){const u=db.users.find(x=>x.id===uid);if(!u)return [];const plan=getPlanEnt(uid).plan;return (db.ownerControl?.announcements||[]).filter(n=>n.expiresAt>now()&&(n.audience==='all'||n.audience===plan)).map(n=>({id:n.id,eventName:n.title,kind:'announcement',message:n.message,createdAt:n.createdAt,expiresAt:n.expiresAt,readAt:u.ownerAnnouncementRead?.[n.id]||null}));}

route('GET','/api/jobs/retention',{},async c=>{
  if(!retentionJobAuthorized(c.req))throw new HE(401,'Unauthorized');
  send(c.res,200,await runRetention('hosted'));
});
route('GET','/api/jobs/retention/status',{},async c=>{
  if(!retentionJobAuthorized(c.req))throw new HE(401,'Unauthorized');
  const hosted=await readRetentionJobStatus('hosted'),local=await readRetentionJobStatus('local');
  const state=entry=>!entry?'never-run':!entry.ok?'failed':now()-entry.finishedAt>15*60000?'stale':(entry.failed>0||entry.stagingCleanup?.failed>0||entry.ticketCleanup?.ok===false)?'degraded':'healthy';
  send(c.res,200,{ok:true,notificationChannel:process.env.RETENTION_EMAIL_ENABLED==='1'&&process.env.RETENTION_EMAIL_API_KEY&&process.env.RETENTION_EMAIL_FROM?'in-app-and-email':'in-app',hosted:{state:state(hosted),lastRun:hosted},local:{state:state(local),lastRun:local}});
});
function studioNotifications(uid,includeDismissed=false){
  const notifications=eventIndex.group(uid).flatMap(e=>(e.retention?.notices||[]).filter(n=>n.expiresAt===e.retention.expiresAt).map(n=>({id:n.id,eventId:e.id,eventName:e.name,kind:n.kind,message:retentionLabels[n.kind],createdAt:n.createdAt,expiresAt:n.expiresAt,readAt:n.readAt||null})));for(const t of db.ownerControl?.supportTickets||[])if(t.ownerId===uid&&!t.studioDeletedAt){const last=(t.messages||[]).filter(m=>m.from==='owner').at(-1);if(last)notifications.push({id:'support_'+t.id+'_'+last.at,eventId:t.id,eventName:'PicCatchy Support',kind:'support',message:'Reply to “'+t.subject+'”: '+last.body,createdAt:last.at,expiresAt:t.updatedAt+3650*86400000,readAt:t.studioReadAt>=last.at?t.studioReadAt:null});}notifications.sort((a,b)=>b.createdAt-a.createdAt);
  notifications.push(...studioAnnouncements(uid));notifications.sort((a,b)=>b.createdAt-a.createdAt); const user=db.users.find(x=>x.id===uid),dismissed=new Set(user?.dismissedNotificationIds||[]);
 if(quota.enabled(user,getPlanEnt(uid).plan,now()))notifications.push(...(user.usageV3?.notices||[]).filter(n=>n.expiresAt>now()));notifications.sort((a,b)=>b.createdAt-a.createdAt);
 return notifications.filter(n=>includeDismissed||!dismissed.has(n.id));
}
route('GET','/api/notifications/retention',{auth:1,adminOnly:1},async c=>{
 await materializeRetentionNotices(c.s.uid||'');const notifications=studioNotifications(c.s.uid);
 send(c.res,200,{notifications,unread:notifications.filter(n=>!n.readAt).length,channel:'in-app'});
});
route('POST','/api/notifications/retention/read',{auth:1,adminOnly:1},async c=>{
 const b=await jbody(c.req,2e4);await mutateDb(()=>{
 const uid=c.s.uid,u=db.users.find(x=>x.id===uid),visible=studioNotifications(uid),ids=new Set(visible.filter(n=>b.all===true||b.id===n.id).map(n=>n.id));
 if(b.all!==true&&!ids.size)throw new HE(404,'Notification not found');
 for(const e of eventIndex.group(uid))for(const n of e.retention?.notices||[])if(ids.has(n.id)&&!n.readAt)n.readAt=now();
 for(const t of db.ownerControl?.supportTickets||[])if(t.ownerId===uid){const last=(t.messages||[]).filter(m=>m.from==='owner').at(-1);if(last&&ids.has('support_'+t.id+'_'+last.at)&&!(t.studioReadAt>=last.at))t.studioReadAt=now();}
 if(u){for(const n of u.usageV3?.notices||[])if(ids.has(n.id)&&!n.readAt)n.readAt=now();}
 if(u){const active=new Set((db.ownerControl?.announcements||[]).filter(n=>n.expiresAt>now()).map(n=>n.id));u.ownerAnnouncementRead=Object.fromEntries(Object.entries(u.ownerAnnouncementRead||{}).filter(([id])=>active.has(id)));for(const n of visible)if(n.kind==='announcement'&&ids.has(n.id)&&!n.readAt)u.ownerAnnouncementRead[n.id]=now();}
 },{durable:true});send(c.res,200,{ok:true});
});
route('POST','/api/notifications/retention/dismiss',{auth:1,adminOnly:1},async c=>{
 const b=await jbody(c.req,2e4);const count=await mutateDb(()=>{
 const uid=c.s.uid,u=db.users.find(x=>x.id===uid);if(!u)throw new HE(401,'Sign in required');
 const visible=studioNotifications(uid),selected=visible.filter(n=>b.allRead===true?!!n.readAt:n.id===b.id);
 if(b.allRead!==true&&!selected.length){if(typeof b.id==='string'&&(u.dismissedNotificationIds||[]).includes(b.id))return 0;throw new HE(404,'Notification not found');}
 if(selected.some(n=>!n.readAt))throw new HE(409,'Mark the notification as read first');
 const retained=new Set(studioNotifications(uid,true).map(n=>n.id));
 for(const n of db.ownerControl?.announcements||[])if(n.expiresAt>now())retained.add(n.id);
 const dismissed=new Set((u.dismissedNotificationIds||[]).filter(id=>retained.has(id)));
 for(const n of selected)dismissed.add(n.id);u.dismissedNotificationIds=[...dismissed];return selected.length;
 },{durable:true});send(c.res,200,{ok:true,count});
});
route('PUT','/api/events/:id/retention',{auth:1,adminOnly:1},async c=>{
 const b=await jbody(c.req,1e4);const e=await mutateDb(()=>{const ev=ownedEv(c);assertRetentionOpen(ev);const ent=getPlanEnt(c.s.uid),days=retentionDays(ent,b.days);
 if(!ev.retention){if(eventPhotosFor(ev.id).length&&b.enrollLegacy!==true)throw new HE(409,'Confirm retention enrollment for existing photos');ev.retention=retention.create(days);if(eventPhotosFor(ev.id).length)startRetention(ev,ent);}
 else if(!ev.retention.startedAt)ev.retention.days=days;
 else{if(days<ev.retention.days)throw new HE(409,'Active retention cannot be shortened');ev.retention.days=days;ev.retention.expiresAt=ev.retention.startedAt+days*retention.DAY;}
 return ev;},{durable:true});send(c.res,200,{event:await evPubWithCounts(e,getBaseUrl(c.req,c.s.uid))});
});
// Stable release identity for each deployment, and local source builds.
const appRelease=(()=>{
 const hash=crypto.createHash('sha256');hash.update(String(process.env.VERCEL_GIT_COMMIT_SHA||'')+'|'+String(process.env.VERCEL_DEPLOYMENT_ID||process.env.VERCEL_URL||''));
 for(const dir of [ROOT,PUB])for(const name of fs.readdirSync(dir).sort()){
   if(!/\.(?:js|html|css|webmanifest)$/.test(name))continue;
   const file=path.join(dir,name);if(fs.statSync(file).isFile()){hash.update(name);hash.update(fs.readFileSync(file));}
 }
 const id=hash.digest('hex').slice(0,16),installer=path.join(PUB,'piccatchy-connect-setup.exe');
 return {id,version:'1.0 · '+id.slice(0,8),connectRelease:fs.existsSync(installer)?crypto.createHash('sha256').update(fs.readFileSync(installer)).digest('hex'):null,changes:['Manage read notifications individually or in bulk.','Check for studio updates and choose when to reload.','Automatic updates wait until the studio is idle.']};
})();
const has = f => fs.existsSync(path.join(PUB, f));
route('GET', '/api/health', {}, c => {
  const ent = getPlanEnt(c.s && c.s.uid);
  send(c.res, 200, {
    ok: true,
    v: 2,
    mode: APP_MODE,
    vercel: IS_VERCEL,
    guestBaseUrl: getBaseUrl(c.req, c.s && c.s.uid),
    maxDirectUpload: ent.effectiveMaxUploadBytes,
    lib: has('vendor/face-api.js'),
    models: has('models/face_recognition_model-weights_manifest.json'),
    qr: has('vendor/qrcode.min.js'),
    pg: !!kvStore || !!process.env.DATABASE_URL,
    pgConnected: !!kvStore,
    dbOk: !c.kvErr,
    dbError: c.kvErr ? 'database unavailable' : null,
    s3: !!s3Store && !PG_PHOTOS,
    photoStorage: PG_PHOTOS ? (kvStore ? 'postgres' : 'unavailable') : ent.features.r2FullRes && s3Store ? 'shared' : IS_VERCEL ? 'unavailable' : 'local',
    photoDeliveryVersion: 2,
    mobileMtp: !IS_VERCEL ? process.env.PC_MTP_ENABLED!=='0' : process.env.PC_MTP_ENABLED==='1',
    analytics: true,
    plan: ent.plan,
    features: ent.features,
    razorpay: !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
    razorpayKeyId: process.env.RAZORPAY_KEY_ID || '',
    contactEmail: process.env.CONTACT_EMAIL || 'piccatchy@gmail.com'
  });
});

function isSecureReq(req) {
  return !!(process.env.COOKIE_SECURE || IS_VERCEL || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https' || (req.socket && req.socket.encrypted));
}
function makeSessionCookies(tok, req, maxAge = 28800) {
  const sec = isSecureReq(req) ? '; Secure' : '';
  return [
    `bf_sid=${tok}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${sec}`,
    `vl_sid=${tok}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${sec}`
  ];
}

route('POST', '/api/auth/login', { adminOnly: 1 }, async c => {
  if (!await authLimit('login:' + ip(c.req), 10)) throw new HE(429, 'too many attempts');
  const b = await jbody(c.req, 1e4);
  const em = clean(b.email, 120).toLowerCase();
  if(!await authLimit('account:'+em,15))throw new HE(429,'too many attempts');
  const rawPw = typeof b.password === 'string' ? b.password : '';
  const pw = rawPw.trim();

  const u = db.users.find(x => x.email === em);
  if (!u || rawPw.length>200) { checkPw('invalid',DUMMY_PASSWORD_HASH); throw new HE(401, 'invalid credentials'); }

  const isPwValid = checkPw(rawPw, u.pw) || checkPw(pw, u.pw) || (ENV_ADMIN_PW && u.email===ENV_ADMIN_EMAIL && !u.customPw && (rawPw === ENV_ADMIN_PW || pw === ENV_ADMIN_PW));
  if (u.ownerSuspended || u.socialOnly || !isPwValid) throw new HE(401, 'invalid credentials');

  const exp = now() + 8 * 3600e3;
  const tok = signTok({ em: u.email, sv: u.sv || 1, uid: u.id, exp, nonce:rid(24) });
  /* Keep legacy db.admin in sync for any legacy code paths */
  if (!db.admin || db.admin.email !== u.email) {
    db.admin = { email: u.email, pw: u.pw, sv: u.sv || 1, customPw: !!u.customPw, envSig: ENV_ADMIN_SIG };
  }
  // Persist a newly initialized local account before issuing a UID-bound session.
  if(!kvStore){clearTimeout(saveT);await mutateDb(()=>{}, {durable:true});}
  send(c.res, 200, { ok: true, email: u.email, uid: u.id, name: u.name || '' }, { 'Set-Cookie': makeSessionCookies(tok, c.req, 28800) });
});

route('POST', '/api/auth/signup', { adminOnly: 1 }, async c => {
  if (!await authLimit('signup:' + ip(c.req), 10)) throw new HE(429, 'too many attempts');
  const b = await jbody(c.req, 1e4);
  const em = clean(b.email, 120).toLowerCase();
  const name = clean(b.name, 80) || '';
  const rawPw = typeof b.password === 'string' ? b.password : '';
  const pw = rawPw.trim();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) throw new HE(400, 'Please enter a valid email address');
  if (pw.length < 10 || pw.length > 200) throw new HE(400, 'Password must be 10 to 200 characters');
  if (db.users.find(x => x.email === em)) throw new HE(409, 'An account with this email already exists');

  const u = await mutateDb(() => {
    if(db.users.some(x=>x.email===em))throw new HE(409,'An account with this email already exists');
    const rec = {
      id: uniqueId(db.users,'u_',6),
      email: em,
      pw: hashPw(pw),
      name: name || em.split('@')[0],
      role: 'owner',
      sv: 1,
      created: now(),
      customPw: true,
      settings: { base: '', warn: true },
      billing: billing.ensureBillingState({})
    };
    growthCall(()=>growth.attribute(db,rec,b.referralCode));
    db.users.push(rec);
    if (!db.admin) db.admin = { email: rec.email, pw: rec.pw, sv: 1, customPw: true };
    return rec;
  },{durable:true});
  const exp = now() + 8 * 3600e3;
  const tok = signTok({ em: u.email, sv: u.sv || 1, uid: u.id, exp, nonce:rid(24) });
  send(c.res, 201, { ok: true, email: u.email, uid: u.id, name: u.name }, { 'Set-Cookie': makeSessionCookies(tok, c.req, 28800) });
});

route('GET','/api/auth/social-config',{adminOnly:1},c=>send(c.res,200,socialConfig?{enabled:true,config:socialConfig.web,providers:socialConfig.providers}:{enabled:false,providers:[]}));
route('POST','/api/auth/firebase',{adminOnly:1},async c=>{
  if(!socialConfig)throw new HE(503,'Social sign-in is not configured');
  if(!await authLimit('social:'+ip(c.req),15))throw new HE(429,'Too many sign-in attempts');
  const b=await jbody(c.req,20000);
  let identity;try{identity=await verifyFirebase(b.idToken)}catch(e){throw new HE(e.status||401,e.status===503?'Social sign-in verification temporarily unavailable.':'Invalid or expired Firebase sign-in. Please try again.');}
  if(!identity.verified)throw new HE(403,'Verify your email with the sign-in provider before continuing.',{code:'SOCIAL_EMAIL_UNVERIFIED'});
  const project=socialConfig.web.projectId;
  const result=await mutateDb(()=>{
    const matches=db.users.filter(u=>u.firebaseAuth?.projectId===project&&u.firebaseAuth.uid===identity.uid);
    const subjectOwners=db.users.filter(u=>u.firebaseAuth?.projectId===project&&u.firebaseAuth.providers?.[identity.provider]===identity.subject);
    const conflict=()=>new HE(409,'Social identity conflict. Contact support.',{code:'SOCIAL_IDENTITY_CONFLICT'});
    if(matches.length>1||subjectOwners.length>1)throw conflict();
    const subjectOwner=subjectOwners[0];
    let u=matches[0];
    if(subjectOwner&&subjectOwner!==u){
      // Firebase can assign a new UID when an account is recreated. Google’s
      // stable provider ID is the continuity proof, never the email alone.
      // Refuse ambiguous records and multi-provider changes. Owner-console MFA
      // and its separately configured UID are never changed by this route.
      if(u||identity.provider!=='google.com'||!identity.providerConfirmed||subjectOwner.email!==identity.email||db.users.filter(x=>x.email===identity.email).length!==1||Object.keys(subjectOwner.firebaseAuth.providers||{}).length!==1)throw conflict();
      if(subjectOwner.ownerSuspended)throw new HE(403,'Account unavailable. Contact support.');
      subjectOwner.firebaseAuth.uid=identity.uid;
      subjectOwner.firebaseAuth.reboundAt=now();
      subjectOwner.sv=(subjectOwner.sv||1)+1;
      return {u:subjectOwner,created:false};
    }
    if(u){
      if(u.ownerSuspended)throw new HE(403,'Account unavailable. Contact support.');
      const mapped=u.firebaseAuth.providers||{};
      if(mapped[identity.provider]===identity.subject)return {u,created:false};
      // A new Firebase provider must already be linked to the same Firebase UID,
      // retain a previously bound provider subject, and assert the original verified email.
      if(mapped[identity.provider]||u.email!==identity.email||!Object.entries(mapped).some(([k,v])=>identity.identities[k]?.includes(v)))throw new HE(409,'This social identity is not linked to your studio.');
      u.firebaseAuth.providers[identity.provider]=identity.subject;return {u,created:false};
    }
    u=db.users.find(x=>x.email===identity.email);
    if(u){
      if(u.ownerSuspended)throw new HE(403,'Account unavailable. Contact support.');
      if(u.firebaseAuth||u.socialOnly)throw new HE(409,'Use the social provider already linked to this account.',{code:'SOCIAL_PROVIDER_CONFLICT'});
      if(typeof b.password!=='string'||!b.password)throw new HE(409,'An account already exists. Confirm your current PicCatchy password to link it.',{code:'SOCIAL_LINK_REQUIRED'});
      if(b.password.length>200||!checkPw(b.password,u.pw))throw new HE(401,'Current PicCatchy password is incorrect.');
      u.firebaseAuth={projectId:project,uid:identity.uid,providers:{[identity.provider]:identity.subject}};return {u,created:false};
    }
    if(b.password!==undefined)throw new HE(409,'The account to link no longer exists. Sign in again.');
    u={id:uniqueId(db.users,'u_',6),email:identity.email,pw:'',socialOnly:true,customPw:true,name:clean(identity.name,80)||identity.email.split('@')[0],role:'owner',sv:1,created:now(),settings:{base:'',warn:true},billing:billing.ensureBillingState({}),firebaseAuth:{projectId:project,uid:identity.uid,providers:{[identity.provider]:identity.subject}}};
    growthCall(()=>growth.attribute(db,u,b.referralCode));
    db.users.push(u);return {u,created:true};
  },{durable:true});
  const u=result.u,tok=signTok({em:u.email,uid:u.id,sv:u.sv||1,exp:now()+8*3600e3,nonce:rid(24)});
  send(c.res,result.created?201:200,{ok:true,uid:u.id,email:u.email,name:u.name||'',passwordEnabled:!u.socialOnly},{'Set-Cookie':makeSessionCookies(tok,c.req,28800)});
});

// Private, structured studio data export. Never include credentials, signed
// access links, photo pixels, face descriptors, payment instrument data or other tenants.
route('POST','/api/account/export',{auth:1,adminOnly:1},async c=>{
 if(!await authLimit('account-export:'+c.s.uid,3,3600000))throw new HE(429,'Export limit reached');
 const uid=c.s.uid,u=getUser(uid);if(!u)throw new HE(404,'Account not found');
 const evs=db.events.filter(e=>e.ownerId===uid),ids=new Set(evs.map(e=>e.id)),ent=getPlanEnt(uid),settings=getUserSettings(uid);
 const data={format:'piccatchy-account-v1',exportedAt:now(),account:{id:uid,email:u.email,name:u.name,createdAt:u.created,signIn:u.socialOnly?'social':'password',plan:ent.plan},settings:{name:settings.name,warn:settings.warn,base:settings.base},profile:profileView(uid),watermarkLogo:u.watermarkLogo||'',events:evs.map(e=>({id:e.id,name:e.name,date:e.date,status:e.status,retention:retention.view(e,now())})),photos:db.photos.filter(p=>ids.has(p.eid)).map(p=>({id:p.id,eventId:p.eid,name:p.name,size:p.size,createdAt:p.created,storage:p.storage})),support:(db.ownerControl?.supportTickets||[]).filter(t=>t.ownerId===uid).map(supportTicketView)};
 send(c.res,200,data,{'Cache-Control':'no-store','Content-Disposition':'attachment; filename="piccatchy-account.json"'});
});
route('GET','/api/account/deletion-request',{auth:1,adminOnly:1},c=>{const t=(db.ownerControl?.supportTickets||[]).find(t=>t.ownerId===c.s.uid&&t.accountDeletion===true);send(c.res,200,{request:t?{ticketId:t.id,status:t.status,cancelled:!!t.accountDeletionCancelled,canWithdraw:t.status==="open"&&!t.messages.some(m=>m.from==="owner"),updatedAt:t.updatedAt}:null},{'Cache-Control':'no-store'});});
route('POST','/api/account/deletion-request/cancel',{auth:1,adminOnly:1},async c=>{if(!await authLimit('account-delete-cancel:'+c.s.uid,5,3600000))throw new HE(429,'Too many requests');const b=await jbody(c.req,1000);await mutateDb(()=>{const st=ownerControl.state(db);const t=st.supportTickets.find(t=>t.id===b.ticketId&&t.ownerId===c.s.uid&&t.accountDeletion===true);if(!t)throw new HE(404,'Request not found');if(t.status!=='open'||t.messages.some(m=>m.from==='owner'))throw new HE(409,'Contact support to withdraw a request already reviewed');const at=now();t.status='closed';t.accountDeletionCancelled=true;t.updatedAt=at;t.messages.push({from:'studio',body:'I withdraw my account deletion request.',at});ownerControl.audit(st,'account.deletion.cancel',at,{target:t.id,reason:'Studio withdrew pending request'});},{durable:true});send(c.res,200,{ok:true});});
route('POST','/api/account/deletion-request',{auth:1,adminOnly:1},async c=>{
 if(!await authLimit('account-delete-request:'+c.s.uid,3,3600000))throw new HE(429,'Too many requests');
 const b=await jbody(c.req,1000);if(b.confirm!=='DELETE MY ACCOUNT')throw new HE(400,'Explicit confirmation required');
 const ticket=await mutateDb(()=>{const st=ownerControl.state(db),old=st.supportTickets.find(t=>t.ownerId===c.s.uid&&t.accountDeletion===true&&t.status!=='closed');if(old)return old;
 if(st.supportTickets.length>=10000)throw new HE(503,'Support inbox full; contact support');
 const at=now(),row={id:'sup_'+rid(8),ownerId:c.s.uid,category:'account',subject:'Account and personal data deletion request',accountDeletion:true,status:'open',createdAt:at,updatedAt:at,studioReadAt:at,messages:[{from:'studio',body:'I request account deletion. Please verify my identity, subscription cancellation, retained files and backups before processing.',at}]};st.supportTickets.unshift(row);ownerControl.audit(st,'account.deletion.request',at,{target:row.id,reason:'verified session request; review required'});return row;
 },{durable:true});send(c.res,202,{state:'review-required',ticketId:ticket.id,message:'Request received. Your account and data have not been deleted. Support must review identity, subscription and storage first.'});
});
route('GET', '/api/auth/me', { adminOnly: 1 }, c => {
  const u = c.s && c.s.uid ? db.users.find(x => x.id === c.s.uid) : null;
  send(c.res, 200, c.s ? { email: c.s.email, uid: c.s.uid, name: u ? u.name : '', role: u ? u.role : 'owner', passwordEnabled: !u?.socialOnly } : {});
});
route('POST', '/api/auth/logout', { adminOnly: 1 }, async c => {
  if(c.s?.sid)await mutateDb(()=>{
    const u=getUser(c.s.uid);if(!u)return;
    const revoked=Object.fromEntries(Object.entries(u.revokedSessions||{}).filter(([,exp])=>exp>now()));
    revoked[c.s.sid]=c.s.exp;
    // Never evict an unexpired revoked session.
    if(Object.keys(revoked).length>1024){u.sv=(u.sv||1)+1;u.revokedSessions={};}else u.revokedSessions=revoked;
  },{durable:true});
  send(c.res, 200, { ok: true }, { 'Set-Cookie': makeSessionCookies('', c.req, 0) });
});
route('POST','/api/auth/logout-all',{auth:1,adminOnly:1},async c=>{
  if(!await authLimit('logout-all:'+c.s.uid,8))throw new HE(429,'Too many attempts');const b=await jbody(c.req,1000);if(b.confirm!=='SIGN OUT ALL DEVICES')throw new HE(400,'Explicit confirmation required');
  await mutateDb(()=>{const u=getUser(c.s.uid);const current=adminOf(c.req);if(!u||!current?.sid||current.uid!==u.id)throw new HE(401,'Sign in again');u.sv=(u.sv||1)+1;u.revokedSessions={};},{durable:true});send(c.res,200,{ok:true},{'Set-Cookie':makeSessionCookies('',c.req,0)});
});
route('POST', '/api/auth/password', { auth: 1, adminOnly: 1 }, async c => {
  if (!await authLimit('pw:' + c.s.uid,6)) throw new HE(429, 'too many attempts');
  const b = await jbody(c.req, 1e4);
  if (typeof b.new !== 'string' || b.new.length < 10 || b.new.length > 200) throw new HE(400, 'new password must be 10 to 200 characters');
  const u=await mutateDb(()=>{
    const user=getUser(c.s.uid);
    if(!user)throw new HE(404,'account not found');
    if(user.socialOnly)throw new HE(403,'This account uses social sign-in; manage your password with your provider.');
    if(typeof b.old!=='string'||!checkPw(b.old,user.pw))throw new HE(401,'current password is wrong');
    user.pw=hashPw(b.new);user.customPw=true;user.sv=(user.sv||1)+1;
    if(db.admin&&db.admin.email===user.email){db.admin.pw=user.pw;db.admin.sv=user.sv;db.admin.customPw=true;if(ENV_ADMIN_SIG)db.admin.envSig=ENV_ADMIN_SIG;}
    return user;
  },{durable:true});
  const tok=signTok({em:u.email,uid:u.id,sv:u.sv,exp:now()+8*3600e3,nonce:rid(24)});
  send(c.res,200,{ok:true},{'Set-Cookie':makeSessionCookies(tok,c.req,28800)});
});

/* events */
for (const p of ['/api/events', '/api/admin/events']) {
  route('GET', p, { auth: 'u', adminOnly: 1 }, async c => {
    const uid = c.s.uid || '';
    const baseUrl = getBaseUrl(c.req, c.s && c.s.uid);
    const owned = db.events.filter(e => (e.ownerId || '') === uid);
    const counts = c.s.scope === 'upload' ? null : await getGuestCounts(owned);
    send(c.res, 200, {
      permanent_url: `${baseUrl}/live/${uid}`,
      guest_base_url: baseUrl,
      studioId: uid,
      events: (c.s && c.s.scope === 'upload') ? owned.map(e => ({ id: e.id, name: e.name, status: retention.expired(e,now())?'Ended':e.status, date: e.date })) : owned.map(e => evPub(e, baseUrl, counts))
    });
  });
}
for (const p of ['/api/events', '/api/admin/events']) {
  route('POST', p, { auth: 1, adminOnly: 1 }, async c => {
    const b = await jbody(c.req, 2e4), name = clean(b.name, 80);
    if (!name) throw new HE(400, 'name required');
    const multi = !!b.multi;
    const e = await mutateCatalog(c,() => {
      const ent = getPlanEnt(c.s && c.s.uid);
      if (ent.features.maxActiveEvents !== null) {
        const activeCount = eventIndex.group(c.s.uid||'').filter(x => x.status !== 'Ended' && !retention.expired(x,now())).length;
        if (activeCount >= ent.features.maxActiveEvents) {
          throw planErr(`${ent.spec.name} plan allows ${ent.features.maxActiveEvents} active events. End an existing event before creating another.`, ent.plan==='free'?'pro':'studio', ent.plan);
        }
      }
      const at=now();checkQuota(c.s.uid,ent.plan,at,{events:1});
      const ev = {
        id: uniqueId(db.events,'e_',5),
        ownerId: c.s.uid || '',
        name,
        cat: clean(b.cat, 30) || 'Wedding',
        date: clean(b.date, 20),
        venue: clean(b.venue, 80),
        multi,
        fns: multi ? normFns(b.fns) : [],
        retention: retention.create(retentionDays(ent,b.retentionDays)),
        status: 'Draft',
        token: uniqueEventToken(),
        revoked: false,
        created: now(),
        guest: { name, date: clean(b.date, 20), downloadQuality: 'original', watermark: false, whiteLabel: false, strictness: 'balanced', contact: { name: '', phone: '', whatsapp: '', email: '', instagram: '', website: '' } },
        stats: { searches: 0, matches: 0, single: 0, zip: 0 },
        feedback: []
      };
      return ()=>{useQuota(c.s.uid,ent.plan,at,{events:1});getProofing(ev);db.events.unshift(ev);return ev;};
    },{durable:true});
    send(c.res, 201, { event: await evPubWithCounts(e, getBaseUrl(c.req, c.s && c.s.uid)) });
  });
}
for (const p of ['/api/events/:id', '/api/admin/events/:id']) {
  route('PATCH', p, { auth: 1, adminOnly: 1 }, async c => {
    const b=await jbody(c.req,2e4);
    const e=await mutateCatalog(c,()=>{
      const ev=getEv(c.p.id);if(!ev)throw new HE(404,'no such event');if(ev.ownerId!==c.s.uid)throw new HE(403,'you do not own this event');
      if(b.status!==undefined){
        if(!['Draft','Live','Paused','Ended'].includes(b.status))throw new HE(400,'bad status');
        if(b.status!=='Ended')assertRetentionOpen(ev);
        if(ev.status!==b.status&&b.status!=='Ended'){
          const ent=getPlanEnt(c.s.uid),othersActive=eventIndex.group(c.s.uid).filter(x=>x.id!==ev.id&&x.status!=='Ended'&&!retention.expired(x,now())).length;
          if(ent.features.maxActiveEvents!==null&&othersActive>=ent.features.maxActiveEvents)throw planErr(ent.spec.name+' plan allows '+ent.features.maxActiveEvents+' active events. End an existing event first.',ent.plan==='free'?'pro':'studio',ent.plan);
        }
      }
      const name=b.name!==undefined?clean(b.name,80)||ev.name:ev.name,changeFns=b.multi!==undefined||b.fns!==undefined,
        multi=b.multi!==undefined?!!b.multi:!!ev.multi,fns=changeFns?(multi?normFns(b.fns!==undefined?b.fns:ev.fns):[]):null;
      return ()=>{
        if(b.status!==undefined)ev.status=b.status;
        if(b.name!==undefined)ev.name=name;
        if(changeFns){ev.multi=multi;ev.fns=fns;const keep=new Set(fns);for(const p of eventPhotosFor(ev.id))if(p.fn&&!keep.has(p.fn))p.fn='';touch(ev.id);}
        getProofing(ev);return ev;
      };
    });
    send(c.res, 200, { event: await evPubWithCounts(e, getBaseUrl(c.req, c.s && c.s.uid)) });
  });
}
// A deletion request closes access before any potentially slow object operations.
// For large galleries the durable retention worker completes the purge in batches.
function finishEventDeletion(e){
  db.photos=db.photos.filter(p=>p.eid!==e.id);
  FACES=FACES.filter(f=>f.eid!==e.id);
  db.reports=db.reports.filter(r=>r.eid!==e.id);
  db.events=db.events.filter(x=>x!==e);
  db.staffGrants=(db.staffGrants||[]).filter(g=>g.eid!==e.id);
  reindex();
}
for (const p of ['/api/events/:id', '/api/admin/events/:id']) {
  route('DELETE', p, { auth: 1, adminOnly: 1 }, async c => {
    const count=await mutateDb(()=>{
      const e=getEv(c.p.id);
      if(!e)throw new HE(404,'no such event');
      if((e.ownerId||'')!==(c.s.uid||''))throw new HE(403,'you do not own this event');
      e.deletionRequestedAt=e.deletionRequestedAt||now();
      e.status='Ended';
      e.retention=e.retention||retention.create(getPlanEnt(c.s.uid).features.maxRetentionDays);
      e.retention.state='cleaning';
      e.retention.expiresAt=Math.min(e.retention.expiresAt||now(),now());
      return eventPhotosFor(e.id).length;
    },{durable:true});
    if(count>24)return send(c.res,202,{ok:true,cleanupPending:true});
    const pending=await mutateDb(async()=>{
      const e=getEv(c.p.id);
      if(!e)return false;
      if((e.ownerId||'')!==(c.s.uid||'')||!e.deletionRequestedAt)throw new HE(403,'you do not own this event');
      if(IS_VERCEL&&eventPhotosFor(e.id).some(p=>p.storage==='local'))return true;
      if(e.retention.leaseUntil>now())return true;
      for(const photo of eventPhotosFor(e.id))await removePhotoFiles(photo);
      finishEventDeletion(e);return false;
    },{durable:true,saveFaces:true});
    send(c.res,pending?202:200,{ok:true,cleanupPending:pending});
  });
}
for (const p of ['/api/events/:id/go-live', '/api/admin/events/:id/go-live']) {
  route('POST', p, { auth: 1, adminOnly: 1 }, async c => {
    const b = await jbody(c.req, 1e4);
    const exclusive = b.exclusive !== false;
    const e = await mutateDb(() => {
      const evTarget = getEv(c.p.id);
      if(evTarget)assertRetentionOpen(evTarget);
      if (!evTarget) throw new HE(404, 'no such event');
      if ((evTarget.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this event');
      if (evTarget.status !== 'Live') {
        const ent = getPlanEnt(c.s && c.s.uid);
        const othersActive = db.events.filter(x => (x.ownerId || '') === (c.s.uid || '') && x.id !== evTarget.id && x.status !== 'Ended' && !retention.expired(x,now()) && !(exclusive && x.status === 'Live')).length;
        if (ent.features.maxActiveEvents !== null && othersActive >= ent.features.maxActiveEvents) {
          throw planErr(`${ent.spec.name} plan allows ${ent.features.maxActiveEvents} active events. End an existing event first.`, ent.plan==='free'?'pro':'studio', ent.plan);
        }
      }
      if (exclusive) {
        /* Go-live is exclusive only inside this studio. Other studios keep their live events. */
        for (const ev of db.events) {
          if ((ev.ownerId || '') === (c.s.uid || '') && ev.id !== evTarget.id && ev.status === 'Live') ev.status = 'Ended';
        }
      }
      evTarget.status = 'Live';
      evTarget.revoked = false;
      return evTarget;
    });
    broadcastFlow({ type: 'go_live', eid: e.id, message: `🚀 Event "${e.name}" is now LIVE!` });
    send(c.res, 200, { ok: true, event: await evPubWithCounts(e, getBaseUrl(c.req, c.s && c.s.uid)) });
  });
}
for (const p of ['/api/events/:id/end', '/api/admin/events/:id/end']) {
  route('POST', p, { auth: 1, adminOnly: 1 }, async c => {
    const e = await mutateDb(() => {
      const ev = getEv(c.p.id);
      if (!ev) throw new HE(404, 'no such event');
      if ((ev.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this event');
      ev.status = 'Ended';
      return ev;
    });
    broadcastFlow({ type: 'event_ended', eid: e.id, message: `Event "${e.name}" has ended.` });
    send(c.res, 200, { ok: true, event: await evPubWithCounts(e, getBaseUrl(c.req, c.s && c.s.uid)) });
  });
}
for (const p of ['/api/events/:id/feedback', '/api/admin/events/:id/feedback']) {
  route('GET', p, { auth: 1, adminOnly: 1 }, c => {
    const e = getEv(c.p.id);
    if (!e) throw new HE(404, 'no such event');
    if ((e.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this event');
    const items = (e.feedback || []).slice();
    const count = items.length;
    const avg = count ? +(items.reduce((s, x) => s + (x.rating || 0), 0) / count).toFixed(2) : null;
    const breakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    items.forEach(x => {
      const r = Math.max(1, Math.min(5, Math.floor(x.rating || 0)));
      breakdown[r] = (breakdown[r] || 0) + 1;
    });
    send(c.res, 200, { eventName: e.name, count, average: avg, breakdown, items });
  });
}
for (const p of ['/api/qr/permanent.svg', '/api/admin/qr/permanent.svg']) {
  route('GET', p, { auth: 1, adminOnly: 1 }, c => {
    const uid = (c.s && c.s.uid) || '';
    const baseUrl = getBaseUrl(c.req, c.s && c.s.uid);
    const svg = makeQrSvg(`${baseUrl}/live/${uid}`, { level: qrLib ? qrLib.CorrectLevel.H : undefined });
    const buf = Buffer.from(svg, 'utf8');
    const dl = c.q.get('download') === '1';
    const hd = { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': buf.length, ...SEC };
    if (dl) hd['Content-Disposition'] = 'attachment; filename="blueflame-permanent-banner-qr.svg"';
    c.res.writeHead(200, hd);
    c.res.end(buf);
  });
}
for (const p of ['/api/events/:id/qr.svg', '/api/admin/events/:id/qr.svg']) {
  route('GET', p, { auth: 1, adminOnly: 1 }, c => {
    const e = getEv(c.p.id) || db.events.find(x => x.token === c.p.id);
    if (!e) throw new HE(404, 'no such event');
    if ((e.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this event');
    const baseUrl = getBaseUrl(c.req, c.s && c.s.uid);
    const svg = makeQrSvg(`${baseUrl}/e/${e.token}`, { level: qrLib ? qrLib.CorrectLevel.H : undefined });
    const buf = Buffer.from(svg, 'utf8');
    const dl = c.q.get('download') === '1';
    const hd = { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': buf.length, ...SEC };
    const safeName = (e.name || 'event').replace(/[^\w\-]/g, '_');
    if (dl) hd['Content-Disposition'] = `attachment; filename="${safeName}-event-qr.svg"`;
    c.res.writeHead(200, hd);
    c.res.end(buf);
  });
}
route('POST', '/api/events/:id/revoke', { auth: 1, adminOnly: 1 }, async c => {
  const e = await mutateDb(() => {
    const ev = getEv(c.p.id);
    if (!ev) throw new HE(404, 'no such event');
    if ((ev.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this event');
    ev.revoked = true;
    return ev;
  });
  send(c.res, 200, { event: await evPubWithCounts(e, getBaseUrl(c.req, c.s && c.s.uid)) });
});
route('POST', '/api/events/:id/regen-token', { auth: 1, adminOnly: 1 }, async c => {
  const e = await mutateDb(() => {
    const ev = getEv(c.p.id);
    if (!ev) throw new HE(404, 'no such event');
    if ((ev.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this event');
    ev.token = uniqueEventToken();guestTokenIndex.invalidate();
    ev.revoked = false;
    return ev;
  });
  send(c.res, 200, { event: await evPubWithCounts(e, getBaseUrl(c.req, c.s && c.s.uid)) });
});
route('PUT', '/api/events/:id/guest', { auth: 1, adminOnly: 1 }, async c => {
  const b = await jbody(c.req, 2e4), ev = b.event || {}, ct = b.contact || {};
  const e = await mutateDb(() => {
    const target = getEv(c.p.id);
    if (!target) throw new HE(404, 'no such event');
    if ((target.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this event');
    const ent = getPlanEnt(c.s && c.s.uid);
    if (ev.watermark === true && !ent.features.watermark) {
      throw planErr('Custom studio watermark requires the Pro or Studio plan.', 'pro', ent.plan);
    }
    if (ev.whiteLabel === true && !ent.features.whiteLabel) {
      throw planErr('White-label portal requires the Studio plan.', 'studio', ent.plan);
    }
    if (!ent.features.socialContactCard && (clean(ct.whatsapp, 120) || clean(ct.instagram, 120) || clean(ct.website, 120))) {
      throw planErr('WhatsApp, Instagram & website guest contact cards require the Pro or Studio plan.', 'pro', ent.plan);
    }
    if(ct.website!==undefined&&clean(ct.website,120)&&!contactWebsite(ct.website))throw new HE(400,'Website must be a valid HTTP or HTTPS URL');
    const g = target.guest;
    if (ev.watermark!==undefined&&typeof ev.watermark!=='boolean')throw new HE(400,'Watermark must be a boolean');
    if (ev.whiteLabel!==undefined&&typeof ev.whiteLabel!=='boolean')throw new HE(400,'White-label must be a boolean');
    if (ev.name !== undefined) g.name = clean(ev.name, 80);
    if (ev.date !== undefined) g.date = clean(ev.date, 30);
    if (['original', 'compressed'].includes(ev.downloadQuality)) g.downloadQuality = ev.downloadQuality;
    if (['strict', 'balanced', 'lenient'].includes(ev.strictness)) g.strictness = ev.strictness;
    if (ev.watermark !== undefined) g.watermark = !!ev.watermark;
    if (ev.whiteLabel !== undefined) g.whiteLabel = !!ev.whiteLabel;
    for (const k of ['name', 'phone', 'whatsapp', 'email', 'instagram', 'website']) if (ct[k] !== undefined) g.contact[k] = k==='website'?contactWebsite(ct[k]):clean(ct[k], 120);
    touch(target.id);return target;
  });
  send(c.res, 200, { event: await evPubWithCounts(e, getBaseUrl(c.req, c.s && c.s.uid)) });
});

/* photos (admin). Original bytes + client-made thumb/web copies + face codes */
route('GET', '/api/events/:id/photos', { auth: 1, adminOnly: 1 }, c => {
  const e = getEv(c.p.id);
  if (!e) throw new HE(404, 'no such event');
  if ((e.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this event');
  send(c.res, 200, { photos: retention.expired(e,now())?[]:eventPhotosFor(c.p.id).map(pp) });
});
// Studio-only backup: originals, including private photos. Stable IDs let
// clients retry the exact same batch rather than accidentally exporting a
// different event after a navigation or a concurrent upload.
route('POST','/api/events/:id/backup',{auth:1,adminOnly:1},async c=>{
  const owner=c.s.uid,eid=c.p.id;
  const guard=()=>{const e=getEv(eid);if(!e||e.ownerId!==owner)throw new HE(404,'Event not found');assertRetentionOpen(e);};
  guard();
  const b=await jbody(c.req,20000);
  const ids=Array.isArray(b.ids)?[...new Set(b.ids.map(String))]:[];
  if(!ids.length||ids.length>100)throw new HE(400,'Select 1 to 100 photos per backup part');
  const files=ids.map((id,i)=>{const p=getPh(id);if(!p||p.eid!==eid)throw new HE(404,'A selected photo is no longer available');return {name:String(i+1).padStart(3,'0')+'_'+p.name.replace(/[^\w.\- ]/g,'_'),path:path.join(PH,p.id),s3Key:p.id,size:p.size,storage:p.storage};});
  await zipTo(c.res,files,'PicCatchy_event_backup.zip',()=>{guard();if(ids.some(id=>getPh(id)?.eid!==eid))throw new HE(409,'Backup changed; refresh the event');});
});
// Event-scoped staff grants. An existing independent account accepts a UID-bound
// invitation; access never changes its own session or lets it impersonate a studio.
const staffGrants=()=>db.staffGrants||(db.staffGrants=[]);
function activeStaffGrant(e,actor,role){
 if(!e||!actor||e.revoked||retention.expired(e,now())||getPlanEnt(e.ownerId).plan!=='studio'||getUser(e.ownerId)?.ownerSuspended||getUser(actor)?.ownerSuspended)return null;
 return staffGrants().find(g=>g.eid===e.id&&g.ownerId===e.ownerId&&g.memberId===actor&&g.status==='accepted'&&(!role||g.role===role));
}
function assertUploadSession(c){
 if(c.s.scope==='all'){const current=adminOf(c.req);if(!current||current.uid!==c.s.uid)throw new HE(401,'Studio session changed; sign in again');return;}
 if(c.s.mobile){const t=mobileTokenOf(c.req);if(!t||t.id!==c.s.tid||t.eventId!==c.s.eventId)throw new HE(401,'Mobile credential expired or revoked');return;}
 if(c.s.sftp){const t=sftpTokenOf(c.req);if(!t||t.id!==c.s.tid||t.eventId!==c.s.eventId)throw new HE(401,'SFTP credential expired or revoked');return;}
 const m=/^Bearer ((?:bfu_|vlu_)[\w-]{20,80})$/.exec(c.req.headers.authorization||''),u=getUser(c.s.uid);
 const allowed=activeUploadTokens(c.s.uid).slice(0,getPlanEnt(c.s.uid).features.maxUploaderTokens);
 if(!m||!u||u.ownerSuspended||!allowed.some(t=>t.id===c.s.tid&&t.h===sha(m[1])))throw new HE(401,'Uploader token is no longer authorized');
}
function cameraEventClosed(e){return !e||e.status==='Ended'||retention.expired(e,now());}
function assertCameraEventOpen(e){if(cameraEventClosed(e))throw new HE(410,'Camera event ended or expired',{code:'CAMERA_EVENT_CLOSED'});}
function authorizeEventUpload(c,e){
 if(!e)throw new HE(404,'no such event',c.s.scope==='upload'?{code:'CAMERA_EVENT_UNAVAILABLE'}:undefined);
 if(c.s.mobile){assertUploadSession(c);if(e.id!==c.s.eventId||e.ownerId!==c.s.uid)throw new HE(403,'Mobile credential belongs to another event');if(e.revoked||c.s.fn&&fnOf(e,c.s.fn)!==c.s.fn)throw new HE(410,'Event or function unavailable',{code:'CAMERA_EVENT_CLOSED'});}
 if(c.s.sftp){assertUploadSession(c);if(e.id!==c.s.eventId)throw new HE(403,'SFTP credential belongs to another event');}
 if(e.ownerId===c.s.uid){if(c.s.scope==='upload')assertCameraEventOpen(e);return e.ownerId;}
 if(c.s.scope!=='all'||!activeStaffGrant(e,c.s.uid,'uploader')||c.req.headers['x-connect-session'])throw new HE(403,'you do not have upload access to this event');
 return e.ownerId;
}
const staffGrantView=g=>({id:g.id,eventId:g.eid,eventName:getEv(g.eid)?.name||'Deleted event',memberId:g.memberId,role:g.role,status:g.status,createdAt:g.createdAt,active:!!activeStaffGrant(getEv(g.eid),g.memberId)});
route('GET','/api/staff',{auth:1,adminOnly:1},c=>{
 const uid=c.s.uid;send(c.res,200,{accountId:uid,canInvite:getPlanEnt(uid).plan==='studio',managed:staffGrants().filter(g=>g.ownerId===uid&&getEv(g.eid)?.ownerId===uid).map(staffGrantView),shared:staffGrants().filter(g=>g.memberId===uid&&getEv(g.eid)?.ownerId===g.ownerId).map(g=>{const v=staffGrantView(g);return {...v,memberId:undefined,photoCount:v.active?eventPhotosFor(g.eid).length:null};})});
});
route('POST','/api/staff/invite',{auth:1,adminOnly:1},async c=>{
 if(!await authLimit('staff-invite:'+c.s.uid,20,60000))throw new HE(429,'Too many invitations');
 const b=await jbody(c.req,3000),eid=String(b.eventId||''),member=String(b.memberId||''),role=String(b.role||'');
 if(!['observer','uploader'].includes(role)||member===c.s.uid)throw new HE(400,'Choose another account and a valid role');
 const result=await mutateDb(()=>{
  if(getPlanEnt(c.s.uid).plan!=='studio')throw new HE(403,'Studio plan required for staff invitations');
  const e=getEv(eid),u=getUser(member);
  if(!e||e.ownerId!==c.s.uid||e.revoked||retention.expired(e,now())||!u||u.ownerSuspended)throw new HE(404,'Event or account unavailable');
  const list=staffGrants();if(list.filter(g=>g.ownerId===c.s.uid).length>=200)throw new HE(409,'Staff assignment limit reached; remove unused assignments');
  if(list.some(g=>g.eid===eid&&g.memberId===member))throw new HE(409,'An assignment already exists; revoke it before changing the role');
  const g={id:'sg_'+rid(12),eid,ownerId:c.s.uid,memberId:member,role,status:'invited',createdAt:now()};list.push(g);return staffGrantView(g);
 },{durable:true});send(c.res,201,{grant:result});
});
route('POST','/api/staff/:id/accept',{auth:1,adminOnly:1},async c=>{
 const result=await mutateDb(()=>{const g=staffGrants().find(x=>x.id===c.p.id&&x.memberId===c.s.uid);const e=g&&getEv(g.eid);
  if(!g||!e||e.ownerId!==g.ownerId||e.revoked||retention.expired(e,now())||getPlanEnt(g.ownerId).plan!=='studio'||getUser(g.ownerId)?.ownerSuspended)throw new HE(404,'Invitation unavailable');
  g.status='accepted';return staffGrantView(g);
 },{durable:true});send(c.res,200,{grant:result});
});
route('DELETE','/api/staff/:id',{auth:1,adminOnly:1},async c=>{
 await mutateDb(()=>{const g=staffGrants().find(x=>x.id===c.p.id&&(x.ownerId===c.s.uid||x.memberId===c.s.uid));if(!g)throw new HE(404,'Assignment unavailable');db.staffGrants=staffGrants().filter(x=>x.id!==g.id);},{durable:true});send(c.res,200,{ok:true});
});

route('GET','/api/events/:id/upload-quota',{auth:'u',adminOnly:1},c=>{
 const ev=getEv(c.p.id),owner=authorizeEventUpload(c,ev);assertUploadOpen(ev);
 const size=Number(c.q.get('bytes'));if(!Number.isSafeInteger(size)||size<=0||size>25000000)throw new HE(400,'Invalid photo size');
 const ent=getPlanEnt(owner),q=quota.view(getUser(owner),ent.plan,now());
 send(c.res,200,{allowed:!q.enabled||(q.available.photos>=1&&(q.available.bytes===null||q.available.bytes>=size)),renewsAt:q.renewsAt||null});
});

route('POST', '/api/events/:id/photos/presign', { auth: 'u', adminOnly: 1 }, async c => {
  const e = getEv(c.p.id);
  if (!e) throw new HE(404, 'no such event');
  const uploadOwner=authorizeEventUpload(c,e);
  assertUploadOpen(e);
  const ent = getPlanEnt(uploadOwner);
  if (ent.features.maxPhotosPerEvent !== null && eventPhotosFor(e.id).length >= ent.features.maxPhotosPerEvent) {
    throw planErr(`Photo limit (${ent.features.maxPhotosPerEvent} per event on ${ent.spec.name}) reached. Upgrade your plan for more.`, ent.plan === 'free' ? 'pro' : 'studio', ent.plan);
  }
  const b = await jbody(c.req, 1e4);
  const hash = clean(b.hash, 128);
  const size = Number(b.size) || 0;
  const mime = String(b.mime || '');
  if((c.s.sftp||c.s.mobile)&&mime!=='image/jpeg')throw new HE(415,'SFTP accepts JPEG only');
  if (size <= 0 || size > ent.features.maxUploadBytes) throw new HE(413, `file too large (max ${Math.round(ent.features.maxUploadBytes / 1e6)} MB on ${ent.spec.name})`);
  if (mime && !/^image\/(jpeg|png|webp)$/.test(mime)) throw new HE(415, 'JPEG, PNG or WebP only');
  if (hash) {
    const dup = eventPhotosFor(e.id).find(p => p.hash === hash);
    if (dup) return send(c.res, 409, { error: 'duplicate', id: dup.id });
  }
  if (PG_PHOTOS || !s3Store || !ent.features.r2FullRes) return send(c.res, 200, { direct: false, r2PlanRequired: !PG_PHOTOS });
  const photoId = 'p_' + rid(8);
  if(!/^[a-f0-9]{64}$/.test(hash)||!Number.isSafeInteger(size))throw new HE(400,'SHA-256 hash and integer size required for direct upload');
  assertUploadOpen(e);
  const expires=e.retention?.expiresAt?Math.floor((e.retention.expiresAt-now())/1000):300;if(expires<1)throw new HE(410,'Event photo retention has expired');
  const prepared=await mutateDb(()=>{
    const ev=getEv(c.p.id),owner=authorizeEventUpload(c,ev),tier=getPlanEnt(owner);assertUploadOpen(ev);
    if(size>tier.features.maxUploadBytes||!tier.features.r2FullRes)throw new HE(403,'Upload plan changed');
    const at=now(),expiry=at+10*60e3,records=stageRecords(),owned=Object.values(records).filter(r=>r.owner===owner);
    if(records[photoId]||getPh(photoId))throw new HE(503,'Retry photo upload');
    if(owned.filter(r=>!r.completed&&r.ticketExpiry>at).length>=128||owned.length>=20000)throw new HE(429,'Too many pending cloud transfers; wait for cleanup and retry');
    const ttl=Math.min(300,ev.retention?.expiresAt?Math.floor((ev.retention.expiresAt-at)/1000):300);
    if(ttl<1)throw new HE(410,'Event photo retention has expired');
    quotaCall(()=>quota.reserve(getUser(owner),tier.plan,at,photoId,{photos:1,bytes:size},expiry));
    records[photoId]={id:photoId,owner,eid:ev.id,namespace:s3Store.namespace,ticketExpiry:expiry,cleanupAfter:expiry+120000,completed:false};
    const staffGrantId=c.s.uid!==owner?activeStaffGrant(ev,c.s.uid,'uploader')?.id:null;
    const uploadUrl=s3Store.presignPut('upload_'+photoId,{expires:ttl,contentLength:quota.enabled(getUser(owner),tier.plan,at)?size:undefined});
    const uploadTicket=signTok({scope:'photo_upload',stage:true,id:photoId,eid:ev.id,uid:c.s.uid||'',ownerId:owner,staffGrantId,mobileTokenId:c.s.mobile?c.s.tid:null,hash,size,mime:mime||'image/jpeg',exp:expiry});
    return {uploadUrl,uploadTicket};
  },{durable:true});
  const {uploadUrl,uploadTicket}=prepared;
  send(c.res, 200, { direct: true, photoId, uploadUrl, uploadTicket });
});
route('POST', '/api/events/:id/photos/complete', { auth: 'u', adminOnly: 1 }, async c => {
  if(PG_PHOTOS) throw new HE(409,'PostgreSQL photo mode is active; restart the upload without direct object storage.');
  const b = await jbody(c.req, 2e4);
  const id = clean(b.photoId, 32);
  const hash = clean(b.hash, 128);
  const size = Number(b.size) || 0;
  const mt = /^image\/(jpeg|png|webp)$/.test(String(b.mime || '')) ? b.mime : 'image/jpeg';
  if((c.s.sftp||c.s.mobile)&&mt!=='image/jpeg')throw new HE(415,'SFTP accepts JPEG only');
  if (!/^p_[a-f0-9]{16}$/.test(id)) throw new HE(400, 'invalid photoId');
  const initialEvent=getEv(c.p.id),uploadOwner=authorizeEventUpload(c,initialEvent);
  const entNow = getPlanEnt(uploadOwner);
  if (!hash || size <= 0 || size > entNow.features.maxUploadBytes) throw new HE(400, 'invalid metadata or size exceeds plan limit');
  const ticket=verifyTok(b.uploadTicket);
  if(!ticket||ticket.scope!=='photo_upload'||ticket.stage!==true||ticket.mime!==mt||ticket.id!==id||ticket.eid!==c.p.id||ticket.uid!==(c.s.uid||'')||(ticket.mobileTokenId||null)!==(c.s.mobile?c.s.tid:null)||(ticket.ownerId||ticket.uid)!==uploadOwner||(c.s.uid!==uploadOwner&&ticket.staffGrantId!==activeStaffGrant(initialEvent,c.s.uid,'uploader')?.id)||ticket.hash!==hash||ticket.size!==size||ticket.exp<now())throw new HE(403,'Invalid or expired upload receipt. Start the upload again.');
  if(!entNow.features.r2FullRes)throw planErr('Shared photo storage requires Pro or Studio.','pro',entNow.plan);
  if(!s3Store)throw new HE(503,'Shared photo storage is not configured');
  assertUploadOpen(initialEvent);
  const already=getPh(id);
  if(already){if(already.eid!==initialEvent.id||already.hash!==hash)throw new HE(409,'Upload ID conflict');return send(c.res,409,{error:'duplicate',id:already.id});}
  const stage='upload_'+id;
  let obj;
  try{obj=await s3Store.open(stage)}catch(e){throw new HE(503,'Could not verify uploaded photo. Retry shortly.')}
  if(!obj)throw new HE(503,'Uploaded photo is missing; start transfer again.');
  const digest=crypto.createHash('sha256');let received=0,head=Buffer.alloc(0);
  try{
    for await(const chunk of obj.stream){received+=chunk.length;if(received>size)throw Error('size mismatch');digest.update(chunk);if(head.length<16)head=Buffer.concat([head,chunk.subarray(0,16-head.length)]);}
  }catch(e){obj.stream.destroy();throw new HE(422,'Uploaded photo could not be verified; start transfer again.')}
  if(received!==size||digest.digest('hex')!==hash||mimeOf(head)!==mt)throw new HE(422,'Uploaded photo content does not match; start transfer again.');
  const out = await mutateDb(async () => {
    const e = getEv(c.p.id);
    if (!e) throw new HE(404, 'no such event');
    const owner=authorizeEventUpload(c,e);
    if(c.s.uid!==owner&&ticket.staffGrantId!==activeStaffGrant(e,c.s.uid,'uploader')?.id)throw new HE(403,'Staff upload authorization changed. Restart the transfer.');
    if(ticket.exp<now())throw new HE(403,'Upload receipt expired; start again');
    const tracked=db.stagedUploads?.[id];if(tracked&&(!stageMatches(tracked)||tracked.owner!==owner||tracked.eid!==e.id))throw new HE(403,'Upload storage changed; start again');
    const ent = getPlanEnt(owner);
    /* R2/S3 full-res storage is available only to Pro and Studio plans */
    if (!ent.features.r2FullRes) throw planErr('Cloudflare R2 / S3 full-res storage requires the Pro or Studio plan.', 'pro', ent.plan);
    if (!s3Store) throw new HE(503,'Shared photo storage is not configured');
    const dup = eventPhotosFor(e.id).find(p => p.hash === hash);
    if (dup) {if(tracked)tracked.completed=true;const r=getUser(owner)?.usageV3?.reservations;if(r)delete r[id];return { dup };}
    if (ent.features.maxPhotosPerEvent !== null && eventPhotosFor(e.id).length >= ent.features.maxPhotosPerEvent) {
      throw planErr(`Photo limit (${ent.features.maxPhotosPerEvent} per event on ${ent.spec.name}) reached. Upgrade your plan for more.`, ent.plan === 'free' ? 'pro' : 'studio', ent.plan);
    }
    assertUploadOpen(e);
    const at=now();checkQuota(owner,ent.plan,at,{photos:1,bytes:size},id);
    try{await s3Store.copyVerified(stage,id,obj.etag)}catch(e){throw new HE(503,'Verified upload changed or could not be finalized; retry shortly.');}
    if(retention.expired(e,now())){await s3Store.del(id);throw new HE(410,'Event photo retention has expired');}
    startRetention(e,ent);
    const p = { id, eid: e.id, ownerId:e.ownerId, storage:'s3', name: clean(b.name || 'photo', 120) || 'photo', hash, size, mime: mt, priv: false, blocked: false, faces: null, t: false, w: false, src: c.s.sftp?'SFTP':c.s.mobile?'Mobile Wi-Fi':clean(b.src || c.req.headers['x-source'], 24), fn: fnOf(e, (c.s.sftp||c.s.mobile)?c.s.fn:b.fn), created: now() };
    useQuota(owner,ent.plan,at,{photos:1,bytes:size},id);
    if(tracked)tracked.completed=true;
    db.photos.push(p);
    recordNewCameraPhoto(c,p);
    return { p, e };
  },{durable:true});
  await s3Store.del(stage).catch(()=>{});
  if (out.dup) return send(c.res, 409, { error: 'duplicate', id: out.dup.id });
  broadcastFlow({ type: 'uploaded', eid: out.e.id, photo: out.p.name, size: out.p.size, message: `${out.p.name} received from camera` });
  send(c.res, 201, { photo: pp(out.p) });
});
route('POST', '/api/events/:id/photos', { auth: 'u', adminOnly: 1 }, async c => {
  if(IS_VERCEL&&c.s.mobile)throw new HE(403,'Hosted mobile delivery requires signed direct cloud uploads');
  const e = getEv(c.p.id);
  if (!e) throw new HE(404, 'no such event');
  const uploadOwner=authorizeEventUpload(c,e);
  assertUploadOpen(e);
  const ent0 = getPlanEnt(uploadOwner);
  const storage=PG_PHOTOS ? 'postgres' : ent0.features.r2FullRes && s3Store ? 's3' : 'local';
  if(storage==='postgres' && !kvStore) throw new HE(503,'PostgreSQL photo storage is unavailable');
  if(IS_VERCEL && storage==='local') throw new HE(503,'Photo storage is not available on this hosted server. Use the laptop uploader or configure shared R2/S3 on a paid plan.');
  const buf = await body(c.req, ent0.effectiveMaxUploadBytes), mt = mimeOf(buf);
  if((c.s.sftp||c.s.mobile)&&mt!=='image/jpeg')throw new HE(415,'SFTP accepts JPEG only');
  if (!mt) throw new HE(415, 'JPEG, PNG or WebP only');
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  assertUploadOpen(getEv(e.id));
  const existingDup = eventPhotosFor(e.id).find(p => p.hash === hash);
  if (existingDup) {
    if(PG_PHOTOS){
      const repaired=await mutateDb(async()=>{
        assertUploadSession(c);const target=getEv(c.p.id),dup=eventPhotosFor(c.p.id).find(p=>p.hash===hash);
        if(!target||!dup)throw new HE(409,'Photo changed; retry transfer');authorizeEventUpload(c,target);
        assertUploadOpen(target);
        const didRepair=await repairDuplicatePg(dup,buf);
        recordCameraReceipt(c,dup,c.req.headers['x-source']);
        return didRepair?dup:null;
      });
      if(repaired)return send(c.res,201,{photo:pp(repaired),recovered:true});
      return send(c.res,409,{error:'duplicate',id:existingDup.id});
    }
    // Confirm an identical JPEG arriving via the second transfer path
    // using its received bytes; retain just one photo in the gallery.
    if(c.req.headers['x-connect-session']){
      await mutateDb(()=>{
        const dup=db.photos.find(p=>p.eid===e.id && p.hash===hash);
        if(!dup)throw new HE(503,'Photo changed; retry transfer.');
        recordCameraReceipt(c,dup,c.req.headers['x-source']);
      });
    }
    return send(c.res,409,{error:'duplicate',id:existingDup.id});
  }
  if (ent0.features.maxPhotosPerEvent !== null && eventPhotosFor(e.id).length >= ent0.features.maxPhotosPerEvent) {
    throw planErr(`Photo limit (${ent0.features.maxPhotosPerEvent} per event on ${ent0.spec.name}) reached. Upgrade your plan for more.`, ent0.plan === 'free' ? 'pro' : 'studio', ent0.plan);
  }

  let nm = 'photo';
  try { nm = decodeURIComponent(c.req.headers['x-filename'] || 'photo'); } catch (er) { /* keep default */ }
  let fnHdr = '';
  try { fnHdr = decodeURIComponent(String(c.req.headers['x-function'] || '')); } catch (er) { /* ignore bad header */ }
  if(c.s.sftp||c.s.mobile)fnHdr=c.s.fn;
  const id = 'p_' + rid(8);
  const out = storage==='postgres'&&kvStore&&catalogBatchEnabled ? await pgUploadLane(()=>{
    assertUploadSession(c);const evNow=getEv(c.p.id),owner=authorizeEventUpload(c,evNow);assertUploadOpen(evNow);const ent=getPlanEnt(owner);
    if(buf.length>ent.effectiveMaxUploadBytes)throw new HE(413,'Photo exceeds the current plan upload limit');
    const dup=eventPhotosFor(evNow.id).find(p=>p.hash===hash);
    if(!dup&&ent.features.maxPhotosPerEvent!==null&&eventPhotosFor(evNow.id).length>=ent.features.maxPhotosPerEvent)throw planErr('Photo limit ('+ent.features.maxPhotosPerEvent+' per event on '+ent.spec.name+') reached.',ent.plan==='free'?'pro':'studio',ent.plan);
    if(!dup&&getPh(id))throw new HE(503,'Photo identifier conflict; retry');
    const at=now();if(!dup)checkQuota(owner,ent.plan,at,{photos:1,bytes:buf.length});
    return async()=>{
      if(dup){let repaired;try{repaired=await repairDuplicatePg(dup,buf);}catch(e){if(e instanceof HE&&e.c===413)return {ok:false,error:e};throw e;}recordCameraReceipt(c,dup,c.req.headers['x-source']);return {ok:true,value:structuredClone(repaired?{p:dup,e:evNow}:{dup})};}
      try{await putPgPhoto(id,buf);}catch(e){if(e instanceof HE&&e.c===413)return {ok:false,error:e};throw e;}
      if(retention.expired(evNow,now())){await removePhotoFiles({id,storage});return {ok:false,error:new HE(410,'Event photo retention has expired')};}
      startRetention(evNow,ent);
      const p={id,eid:evNow.id,ownerId:evNow.ownerId,storage,name:clean(nm,120)||'photo',hash,size:buf.length,mime:mt,priv:false,blocked:false,faces:null,t:false,w:false,src:clean(c.req.headers['x-source'],24),fn:fnOf(evNow,fnHdr),created:now()};
      useQuota(owner,ent.plan,at,{photos:1,bytes:buf.length});db.photos.push(p);recordNewCameraPhoto(c,p);return {ok:true,value:structuredClone({p,e:evNow})};
    };
  }) : await mutateDb(async () => {
    assertUploadSession(c);const evNow = getEv(c.p.id);
    if (!evNow) throw new HE(404, 'no such event');
    const owner=authorizeEventUpload(c,evNow);
    assertUploadOpen(evNow);
    const ent = getPlanEnt(owner);
    const dup = eventPhotosFor(evNow.id).find(p => p.hash === hash);
    if (dup) { const repaired=storage==='postgres'&&await repairDuplicatePg(dup,buf); recordCameraReceipt(c,dup,c.req.headers['x-source']); return repaired?{p:dup,e:evNow}:{dup}; }
    if (ent.features.maxPhotosPerEvent !== null && eventPhotosFor(evNow.id).length >= ent.features.maxPhotosPerEvent) {
      throw planErr(`Photo limit (${ent.features.maxPhotosPerEvent} per event on ${ent.spec.name}) reached.`, ent.plan === 'free' ? 'pro' : 'studio', ent.plan);
    }
    if(buf.length>ent.effectiveMaxUploadBytes)throw new HE(413,'Photo exceeds current plan upload limit');
    const at=now();checkQuota(owner,ent.plan,at,{photos:1,bytes:buf.length});
    if(storage==='postgres') await putPgPhoto(id,buf);
    else if(storage==='s3')await s3Store.put(id,buf);
    else await fs.promises.writeFile(path.join(PH,id),buf);
    if(retention.expired(evNow,now())){await removePhotoFiles({id,storage});throw new HE(410,'Event photo retention has expired');}
    startRetention(evNow,ent);
    const p = { id, eid: evNow.id, ownerId:evNow.ownerId, storage, name: clean(nm, 120) || 'photo', hash, size: buf.length, mime: mt, priv: false, blocked: false, faces: null, t: false, w: false, src: clean(c.req.headers['x-source'], 24), fn: fnOf(evNow, fnHdr), created: now() };
    useQuota(owner,ent.plan,at,{photos:1,bytes:buf.length});
    db.photos.push(p);
    recordNewCameraPhoto(c,p);
    return { p, e: evNow };
  },{durable:true});
  if (out.dup) {
    if(storage!=='postgres') rmFiles(id,storage);
    return send(c.res, 409, { error: 'duplicate', id: out.dup.id });
  }
  broadcastFlow({ type: 'uploaded', eid: out.e.id, photo: out.p.name, size: buf.length, message: `${out.p.name} received from camera` });
  send(c.res, 201, { photo: pp(out.p) });
});
// One owner-scoped poll replaces one request per active event. Round-robin
// selection ensures a busy event cannot starve other events in the studio.
route('GET', '/api/ingest/pending', { auth: 1, adminOnly: 1 }, c => {
  const groups=eventIndex.group(c.s.uid||'').filter(e=>e.status!=='Ended'&&!retention.expired(e,now())).map(e=>eventPhotosFor(e.id).filter(p=>p.faces===null||!p.t||!p.w).slice(0,40));
  const photos=[];
  for(let i=0;i<40&&photos.length<80;i++){
    for(const group of groups){const p=group[i];if(p)photos.push({id:p.id,f:p.faces===null,t:!p.t,w:!p.w});if(photos.length>=80)break;}
  }
  send(c.res,200,{photos});
});
function indexingSummary(uid,eventId){
  const at=now(),events=(eventId?[getEv(eventId)]:(uid===undefined?db.events:eventIndex.group(uid))).filter(e=>e&&(uid===undefined||e.ownerId===uid)&&!retention.expired(e,at));
  const result={pending:0,running:0,retrying:0,failed:0,complete:0,total:0};
  for(const e of events)for(const p of eventPhotosFor(e.id)){result.total++;const j=p.indexJob;
    if(p.faces!==null&&p.t&&p.w)result.complete++;
    else if(j?.leaseUntil>at)result.running++;
    else if(j?.failed||j?.attempts>=5)result.failed++;
    else if(j?.nextAt>at)result.retrying++;
    else result.pending++;
  }return result;
}
route('GET','/api/ingest/status',{auth:1,adminOnly:1},c=>{const id=c.q.get('eventId');if(id&&getEv(id)?.ownerId!==c.s.uid)throw new HE(404,'Event not found');send(c.res,200,indexingSummary(c.s.uid,id));});
route('POST','/api/ingest/retry',{auth:1,adminOnly:1},async c=>{
  const b=await jbody(c.req,2000),event=getEv(String(b.eventId||''));
  if(!event||event.ownerId!==c.s.uid)throw new HE(404,'Event not found');
  const count=await mutateDb(()=>{const current=getEv(event.id);if(!current||current.ownerId!==c.s.uid)throw new HE(404,'Event not found');assertRetentionOpen(current);let n=0;for(const p of eventPhotosFor(current.id)){if((p.faces===null||!p.t||!p.w)&&p.indexJob&&!(p.indexJob.leaseUntil>now())&&(p.indexJob.failed||p.indexJob.attempts>=5||p.indexJob.nextAt>now())){delete p.indexJob;n++;}}return n;},{durable:true});
  send(c.res,200,{retried:count});
});
route('POST','/api/super-admin/indexing/retry',{adminOnly:1},async c=>{
  const ss=requireOwner(c);if(!await authLimit('owner-action:'+ownerConfig.uid,8))throw new HE(429,'Too many attempts');const b=await jbody(c.req,2000);
  const retried=await mutateDb(()=>{const st=ownerControl.state(db);if(!ownerSession(c.req)||!st.sessions[ss.sid])throw new HE(401,'Owner sign-in required');ownerReauth(st,b.code);const at=now();let n=0;for(const p of db.photos){if(n>=50)break;const j=p.indexJob,e=getEv(p.eid);if(!e||e.revoked||e.status==='Ended'||retention.expired(e,at)||getUser(e.ownerId)?.ownerSuspended||(!getUser(e.ownerId))||!(p.faces===null||!p.t||!p.w)||!j||j.leaseUntil>at||!(j.failed||j.attempts>=5))continue;delete p.indexJob;n++;}ownerControl.audit(st,'indexing.retry',at,{reason:n+' failed jobs requeued'});return n;},{durable:true});send(c.res,200,{retried});
});
route('GET','/api/super-admin/indexing',{adminOnly:1},async c=>{
  requireOwner(c);let heartbeat=null;try{heartbeat=await readRetentionJobStatus('index-worker');}catch{}
  send(c.res,200,{...indexingSummary(),worker:heartbeat?{lastRun:heartbeat.finishedAt,state:now()-heartbeat.finishedAt<120000?'recent':'stale'}:{lastRun:null,state:'never-run'}});
});
route('GET', '/api/events/:id/pending', { auth: 1, adminOnly: 1 }, c => {
  const e = getEv(c.p.id);
  if (!e) throw new HE(404, 'no such event');
  if ((e.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this event');
  assertRetentionOpen(e);
  send(c.res, 200, { photos: eventPhotosFor(c.p.id).filter(p => p.faces === null || !p.t || !p.w).slice(0, 40).map(p => ({ id: p.id, f: p.faces === null, t: !p.t, w: !p.w })) });
});
// Heartbeat indicates uploader process/network and configured folder availability,
 // never whether a physical USB or Wi-Fi camera is connected.
route('POST','/api/ingest/heartbeat',{auth:'u',adminOnly:1},async c=>{
 if(c.s.scope!=='upload'||!c.s.tid||c.s.sftp)throw new HE(403,'Uploader token required');
 if(!await authLimit('camera-heartbeat:'+c.s.tid,8,60000))throw new HE(429,'Heartbeat limit reached');
 const b=await jbody(c.req,1000),e=getEv(String(b.eventId||''));
 if(!e||e.ownerId!==c.s.uid)throw new HE(404,'Event unavailable',{code:'CAMERA_EVENT_UNAVAILABLE'});
 if(c.s.mobile)authorizeEventUpload(c,e);
 assertCameraEventOpen(e);
 if(typeof b.foldersOk!=='boolean'||!Number.isInteger(b.queued)||b.queued<0||b.queued>10000)throw new HE(400,'Invalid heartbeat');
 const h={at:now(),eventId:e.id,foldersOk:b.foldersOk,queued:b.queued};
 if(kvStore)await kvStore.recordUploaderHeartbeat(c.s.tid,h.at,h.eventId,h.foldersOk,h.queued);
 else await mutateDb(()=>{const t=(db.tokens||[]).find(x=>x.id===c.s.tid&&x.uid===c.s.uid);if(!t)throw new HE(401,'Token revoked');t.heartbeat=h;},{durable:true});
 send(c.res,200,{ok:true});
});
function heartbeatView(h){if(!h)return {state:'not-reported',at:null};return {...h,state:cameraEventClosed(getEv(h.eventId))?'event-closed':now()-h.at>150000?'unreachable':h.foldersOk?'online':'folder-unavailable'};}
route('GET', '/api/auth/tokens', { auth: 1, adminOnly: 1 }, async c => {
  const uid = c.s.uid || '', tokens=activeUploadTokens(uid);
  const usage=kvStore?await kvStore.getUploaderUsage(tokens.map(t=>t.id)):new Map();
  const beats=kvStore?await kvStore.getUploaderHeartbeats(tokens.map(t=>t.id)).catch(()=>new Map()):new Map();
  send(c.res,200,{tokens:tokens.map(t=>({id:t.id,label:t.label,created:t.created,used:Math.max(t.used||0,usage.get(t.id)||0),heartbeat:heartbeatView(beats.get(t.id)||t.heartbeat)}))});
});
// One row per credential (not a claim of physical camera connectivity).
route('GET','/api/connect/devices',{auth:1,adminOnly:1},async c=>{
 const uid=c.s.uid,ent=getPlanEnt(uid),tokens=activeUploadTokens(uid),allowed=new Set(tokens.slice(0,ent.features.maxUploaderTokens).map(t=>t.id));
 const beats=kvStore?await kvStore.getUploaderHeartbeats(tokens.map(t=>t.id)):new Map();
 const rows=tokens.map(t=>{
  const h=heartbeatView(beats.get(t.id)||t.heartbeat),isSftp=t.kind==='sftp',eventId=isSftp?t.eventId:h.eventId||t.device?.eventId||null,e=eventId&&getEv(eventId),own=e&&e.ownerId===uid;
  const state=!allowed.has(t.id)?'plan-blocked':eventId&&(!own||cameraEventClosed(e)||e.revoked)?'event-closed':isSftp? (t.lastPhotoAt?'transfer-received':'awaiting-transfer'):h.state;
  return {id:t.id,label:t.label,kind:isSftp?'sftp':'uploader',brand:isSftp?'':t.device?.eventId===eventId?t.device.brand:'',model:isSftp?t.model||'':t.device?.eventId===eventId?t.device.model:'',method:isSftp?'sftp':t.device?.eventId===eventId?t.device.method:'',state,eventId:own?eventId:null,eventName:own?e.name:null,heartbeatAt:h.at||null,queued:isSftp?null:h.queued??null,lastPhotoAt:null,photos:0};
 });
 const byId=new Map(rows.map(x=>[x.id,x]));
 for(const eid of new Set(rows.map(d=>d.eventId).filter(Boolean)))for(const p of eventPhotosFor(eid)){const d=byId.get(p.cameraTokenId);if(!d||!d.eventId||p.eid!==d.eventId)continue;d.photos++;d.lastPhotoAt=Math.max(d.lastPhotoAt||0,p.created||0)||null;}
 send(c.res,200,{devices:rows,limit:ent.features.maxUploaderTokens,used:tokens.length,asOf:now()},{'Cache-Control':'no-store'});
});
route('POST', '/api/auth/tokens', { auth: 1, adminOnly: 1 }, async c => {
  const b = await jbody(c.req, 1e3), tok = 'vlu_' + rid(20);
  const uid = c.s.uid || '';
  const t = await mutateDb(() => {
    pruneExpiredSftpTokens();
    const ent = getPlanEnt(c.s && c.s.uid);
    db.tokens = db.tokens || [];
    if (db.tokens.filter(x => (x.uid || '') === uid).length >= ent.features.maxUploaderTokens) {
      const reqPlan = ent.plan === 'free' ? 'pro' : 'studio';
      throw planErr(`${ent.spec.name} plan allows ${ent.features.maxUploaderTokens} camera token${ent.features.maxUploaderTokens === 1 ? '' : 's'}. Upgrade to ${reqPlan === 'pro' ? 'Pro' : 'Studio'} for more team tokens.`, reqPlan, ent.plan);
    }
    const rec = { id: uniqueId(db.tokens,'t_',4), label: clean(b.label, 40) || 'Camera laptop', h: sha(tok), created: now(), used: 0, uid, email: c.s.email || '' };
    db.tokens.push(rec);
    return rec;
  },{durable:true});
  send(c.res, 201, { token: tok, id: t.id });
});
route('DELETE', '/api/auth/tokens/:id', { auth: 1, adminOnly: 1 }, async c => {
  const uid = c.s.uid || '';
  await mutateDb(() => {
    const t=(db.tokens||[]).find(x=>x.id===c.p.id);
    if(!t)throw new HE(404,'no such token');
    if((t.uid||'')!==uid)throw new HE(403,'you do not own this token');
    db.tokens=(db.tokens||[]).filter(x=>x.id!==c.p.id);
  },{durable:true});
  if(kvStore)await kvStore.deleteUploaderHeartbeat(c.p.id).catch(()=>{});
  send(c.res, 200, { ok: true });
});
route('POST', '/api/events/:id/has', { auth: 'u', adminOnly: 1 }, async c => {
  const e = getEv(c.p.id);
  if (!e) throw new HE(404, 'no such event',c.s.scope==='upload'?{code:'CAMERA_EVENT_UNAVAILABLE'}:undefined);
  if ((e.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this event');
  if(c.s.sftp||c.s.mobile)authorizeEventUpload(c,e);
  if(c.s.scope==='upload')assertCameraEventOpen(e);else assertRetentionOpen(e);
  const b = await jbody(c.req, 2e5), requested=new Set(Array.isArray(b.hashes)?b.hashes:[]);
  const photos=eventPhotosFor(c.p.id).filter(p=>requested.has(p.hash));
  const present=PG_PHOTOS&&kvStore?await kvStore.hasBlobs(photos.filter(p=>p.storage==='postgres').map(p=>p.id)):null;
  const have=new Set(photos.filter(p=>!PG_PHOTOS||(p.storage==='postgres'&&present?.has(p.id))).map(p=>p.hash));
  send(c.res, 200, { have: (Array.isArray(b.hashes) ? b.hashes : []).filter(h => have.has(h)) });
});
for (const k of ['thumb', 'web']) route('POST', '/api/photos/:pid/' + k, { auth: 1, adminOnly: 1 }, async c => {
  const p0 = getPh(c.p.pid);
  if (!p0) throw new HE(404, 'no such photo');
  const ev0 = getEv(p0.eid);
  if (!ev0 || (ev0.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this photo');
  const buf = await body(c.req, k === 'thumb' ? 1e6 : p0.storage==='postgres' ? PG_PHOTO_CAP : 8e6);
  if (mimeOf(buf) !== 'image/jpeg') throw new HE(415, 'JPEG only');
  const suf = (k === 'thumb' ? '.t' : '.w');
  assertRetentionOpen(ev0);
  await mutateDb(async () => {
    const p = getPh(c.p.pid);
    if (!p) throw new HE(404, 'no such photo');
    assertRetentionOpen(getEv(p.eid));
  const cloud=p0.storage==='s3'||(!p0.storage && !fs.existsSync(path.join(PH,p0.id)) && getPlanEnt(c.s.uid).features.r2FullRes && !!s3Store);
  if(cloud){if(!s3Store)throw new HE(503,'Shared photo storage is unavailable');await s3Store.put(p0.id+suf,buf);}
  else if(p0.storage!=='postgres' && IS_VERCEL)throw new HE(503,'Photo is stored on the laptop. Generate previews there.');
  else if(p0.storage!=='postgres') await fs.promises.writeFile(path.join(PH,p0.id+suf),buf);
    if(p.storage==='postgres') await putPgPhoto(p.id+suf,buf);
    p[k === 'thumb' ? 't' : 'w'] = true;
  });
  send(c.res, 200, { ok: true });
});
route('POST', '/api/photos/:pid/faces', { auth: 1, adminOnly: 1 }, async c => {
  const p0 = getPh(c.p.pid);
  if (!p0) throw new HE(404, 'no such photo');
  const ev0 = getEv(p0.eid);
  if (!ev0 || (ev0.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this photo');
  const b = await jbody(c.req, 512*1024), arr = Array.isArray(b.faces) ? b.faces.slice(0, 60) : [], out = [];
  for (const f of arr) {
    if (!f || !Array.isArray(f.d) || f.d.length !== 128 || !f.d.every(Number.isFinite)) throw new HE(400, 'bad face code');
    const d=Float32Array.from(f.d);if(!d.every(Number.isFinite))throw new HE(400,'bad face code');out.push({pid:p0.id,eid:p0.eid,d});
  }
  const p=await mutateCatalog(c,()=>{
    const target=getPh(c.p.pid),ev=target&&getEv(target.eid);if(!target)throw new HE(404,'no such photo');if(!ev||ev.ownerId!==c.s.uid||target.eid!==p0.eid)throw new HE(403,'you do not own this photo');assertRetentionOpen(ev);
    return faceUpdates=>{if(faceUpdates)faceUpdates.set(target.id,out);else{FACES=FACES.filter(f=>f.pid!==target.id).concat(out);FI.set(target.eid,(FI.get(target.eid)||[]).filter(f=>f.pid!==target.id).concat(out));}target.faces=out.length;touch(target.eid);return target;};
  },{saveFaces:true});
  broadcastFlow({ type: 'indexed', eid: p.eid, photo: p.name, faces: out.length, message: `${out.length} face${out.length === 1 ? '' : 's'} indexed in ${p.name}` });
  send(c.res, 200, { faces: out.length });
});
route('PATCH', '/api/photos/:pid', { auth: 1, adminOnly: 1 }, async c => {
  const b = await jbody(c.req, 1e4);
  const p = await mutateCatalog(c,() => {
    const target = getPh(c.p.pid);
    if (!target) throw new HE(404, 'no such photo');
    const evT = getEv(target.eid);
    if (!evT || (evT.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this photo');
    const fn=b.fn!==undefined?fnOf(evT,b.fn):null;return ()=>{if(b.priv!==undefined){target.priv=!!b.priv;touch(target.eid);}if(b.fn!==undefined){target.fn=fn;touch(target.eid);}return target;};
  });
  send(c.res, 200, { photo: pp(p) });
});
route('DELETE', '/api/photos/:pid', { auth: 1, adminOnly: 1 }, async c => {
  await mutateDb(async () => {
    const p = getPh(c.p.pid);
    if (!p) throw new HE(404, 'no such photo');
    const evD = getEv(p.eid);
    if (!evD || (evD.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this photo');
    await removePhotoFiles(p);
    touch(p.eid);
    db.photos = db.photos.filter(x => x !== p);
    FACES = FACES.filter(f => f.pid !== p.id);
    reindex();
  }, { saveFaces: true });
  send(c.res, 200, { ok: true });
});

const photoWatermark=require('./photo-watermark');
let activeWatermarks=0,activeMarkedZips=0,activeLogoUploads=0;
const wmPreviewCache=new Map(),WM_CACHE_BYTES=16*1024*1024;let wmCachedBytes=0;
function guestWatermark(e){if(!e?.guest?.watermark||!getPlanEnt(e.ownerId).features.watermark)return '';const u=getUser(e.ownerId);return u?.watermarkLogo?'logo:'+u.watermarkLogo:'text:'+String(e.guest.contact?.name||u?.settings?.name||u?.name||e.name||'PicCatchy').slice(0,48);}
const watermarkLogoView=uid=>({logo:getUser(uid)?.watermarkLogo||'',position:'bottom-left',widthPercent:10,opacityPercent:50});
route('GET','/api/branding/watermark',{auth:1,adminOnly:1},c=>{if(!getPlanEnt(c.s.uid).features.watermark)throw planErr('Studio watermark requires Pro or Studio','pro',getPlanEnt(c.s.uid).plan);send(c.res,200,watermarkLogoView(c.s.uid),{'Cache-Control':'no-store'});});
route('PUT','/api/branding/watermark',{auth:1,adminOnly:1},async c=>{
  const uid=c.s.uid,ensure=()=>{const ent=getPlanEnt(uid);if(!ent.features.watermark)throw planErr('Studio watermark requires Pro or Studio','pro',ent.plan);};ensure();
  if(!await authLimit('watermark-logo:'+uid,12,3600000))throw new HE(429,'Too many logo updates; try again later');const b=await jbody(c.req,2400000);if(!b||typeof b.logo!=='string')throw new HE(400,'Choose a valid logo');let logo='';if(b.logo){if(activeLogoUploads>=2)throw new HE(503,'Logo processing busy; retry shortly');activeLogoUploads++;try{logo=await photoWatermark.normalizeLogo(b.logo)}catch{throw new HE(400,'Invalid logo. Choose a visible, non-animated PNG, JPG or WebP image.');}finally{activeLogoUploads--;}}
  await mutateDb(()=>{ensure();const u=getUser(uid);if(!u)throw new HE(404,'Account not found');if(logo)u.watermarkLogo=logo;else delete u.watermarkLogo;for(const e of db.events)if(e.ownerId===uid&&e.guest?.watermark)touch(e.id);},{durable:true});send(c.res,200,watermarkLogoView(uid),{'Cache-Control':'no-store'});
});
async function photoBytes(p,key){
  const fp=path.join(PH,key),max=photoWatermark.MAX_INPUT;
  if(p.storage!=='postgres'&&fs.existsSync(fp)){const size=(await fs.promises.stat(fp)).size;if(size>max)throw new HE(413,'Photo too large to watermark');return fs.promises.readFile(fp);}
  if(s3Store&&p.storage!=='postgres'&&p.storage!=='local'){
    const obj=await s3Store.open(key);if(obj?.stream){let size=0;const chunks=[];try{for await(const ch of obj.stream){size+=ch.length;if(size>max)throw new HE(413,'Photo too large to watermark');chunks.push(ch);}return Buffer.concat(chunks);}finally{obj.stream.destroy();}}
  }
  if(kvStore&&(p.storage==='postgres'||PG_PHOTOS||!p.storage)){const buf=await kvStore.getBlob(key);if(buf){if(buf.length>max)throw new HE(413,'Photo too large to watermark');return buf;}}
  if(key!==p.id)return photoBytes(p,p.id);
  throw new HE(404,'Photo bytes are unavailable. Ask the photographer to sync or re-upload this photo.');
}
// A separate process claims durable jobs, computes outside the catalog lock,
// then commits only while it still holds the lease and the event is retained.
// Browser indexing remains compatible; a completed browser result is never overwritten.
const INDEX_LEASE_MS=10*60e3,INDEX_MAX_ATTEMPTS=5;
let indexWorkerBusy=false;
function indexEligible(p,at){const e=getEv(p.eid),j=p.indexJob;return !!e&&!retention.expired(e,at)&&!e.revoked&&
  (p.faces===null||!p.t||!p.w)&&!j?.failed&&!(j?.attempts>=INDEX_MAX_ATTEMPTS)&&!(j?.leaseUntil>at)&&!(j?.nextAt>at)&&
  (p.storage!=='local'||fs.existsSync(path.join(PH,p.id)));}
async function putWorkerVariant(p,suffix,buf){
  if(!Buffer.isBuffer(buf)||mimeOf(buf)!=='image/jpeg'||buf.length>(suffix==='.t'?1e6:PG_PHOTO_CAP))throw new HE(422,'Invalid worker preview');
  if(p.storage==='postgres')await putPgPhoto(p.id+suffix,buf);
  else if(p.storage==='s3'||(!p.storage&&s3Store&&!fs.existsSync(path.join(PH,p.id)))){if(!s3Store)throw new HE(503,'Shared storage unavailable');await s3Store.put(p.id+suffix,buf);}
  else await writeAtomic(path.join(PH,p.id+suffix),buf);
}
async function runIndexBatch({limit=2,prepare=require('./face-worker').prepare}={}){
  if(indexWorkerBusy)return {busy:true,done:0,failed:0};
  indexWorkerBusy=true;let done=0,failed=0;
  try{
    await refreshForRequest();
    const batchLimit=Math.max(1,Math.min(8,Math.floor(Number(limit)||2)));
    if(!db.photos.some(p=>indexEligible(p,now())))return {done:0,failed:0,pending:0};
    const jobs=await mutateDb(()=>{const at=now(),perEvent=new Map();for(const p of db.photos){if(!indexEligible(p,at))continue;let group=perEvent.get(p.eid);if(!group){group=[];perEvent.set(p.eid,group);}group.push(p);group.sort((a,b)=>(a.created||0)-(b.created||0));if(group.length>batchLimit)group.pop();}const groups=[...perEvent.values()].sort((a,b)=>(a[0].created||0)-(b[0].created||0)),claimed=[];for(let i=0;i<batchLimit&&claimed.length<batchLimit;i++)for(const group of groups){const p=group[i];if(!p)continue;const lease=rid(16),attempts=(p.indexJob?.attempts||0)+1;p.indexJob={lease,leaseUntil:at+INDEX_LEASE_MS,attempts,nextAt:0,failed:false};claimed.push({lease,photo:{...p},faces:p.faces===null,thumb:!p.t,web:!p.w});if(claimed.length>=batchLimit)break;}return claimed;},{durable:true,writeIf:jobs=>jobs.length>0});
    for(const job of jobs){const lease=job.lease;
      try{
        const raw=await photoBytes(job.photo,job.photo.id),out=await prepare(raw,{faces:job.faces,thumb:job.thumb,web:job.web});
        if(job.faces&&(!Array.isArray(out.faces)||out.faces.length>60||out.faces.some(d=>!Array.isArray(d)||d.length!==128||!d.every(Number.isFinite))))throw new HE(422,'Invalid worker face result');
        const applied=await mutateDb(async()=>{const p=getPh(job.photo.id);if(!p||p.indexJob?.lease!==lease||p.indexJob.leaseUntil<=now())return false;
          const e=getEv(p.eid);if(!e||e.revoked||retention.expired(e,now())){delete p.indexJob;return false;}
          if(job.thumb&&!p.t){await putWorkerVariant(p,'.t',out.thumb);p.t=true;}
          if(job.web&&!p.w){await putWorkerVariant(p,'.w',out.web);p.w=true;}
          if(job.faces&&p.faces===null){const arr=out.faces.map(d=>({pid:p.id,eid:p.eid,d:Float32Array.from(d)}));FACES=FACES.filter(f=>f.pid!==p.id).concat(arr);FI.set(p.eid,(FI.get(p.eid)||[]).filter(f=>f.pid!==p.id).concat(arr));p.faces=arr.length;touch(p.eid);}
          delete p.indexJob;return true;
        },{durable:true,saveFaces:job.faces});
        if(applied)done++;
      }catch(error){
        failed++;
        await mutateDb(()=>{const p=getPh(job.photo.id);if(!p||p.indexJob?.lease!==lease)return;const attempts=p.indexJob.attempts||1;p.indexJob={attempts,leaseUntil:0,nextAt:now()+Math.min(3600000,30000*2**(attempts-1)),failed:attempts>=INDEX_MAX_ATTEMPTS,error:'PROCESSING_FAILED'};},{durable:true});
      }
    }
    return {done,failed,pending:indexingSummary().pending};
  }finally{indexWorkerBusy=false;}
}
async function indexWorkerHeartbeat(result){await saveRetentionJobStatus('index-worker',{finishedAt:now(),done:result.done||0,failed:result.failed||0});}
const markedPreviewFlight=singleFlight(128);
function markedCacheHit(key){if(!key)return null;const c=wmPreviewCache.get(key);if(!c)return null;if(c.until<=now()){wmCachedBytes-=c.buf.length;wmPreviewCache.delete(key);return null;}wmPreviewCache.delete(key);wmPreviewCache.set(key,c);return c.buf;}
async function markedPhoto(p,key,label,maxDimension=0){
  const cacheKey=(maxDimension===480||maxDimension===1600)?JSON.stringify([p.id,key,crypto.createHash('sha256').update(label).digest('hex'),p.t,p.w]):null;
  const hit=markedCacheHit(cacheKey);if(hit)return hit;
  const prepare=async()=>{const cached=markedCacheHit(cacheKey);if(cached)return cached;if(activeWatermarks>=2)throw new HE(503,'Photo processing is busy; please retry shortly');activeWatermarks++;
    try{const input=await photoBytes(p,key);try{const buf=await photoWatermark.render(input,label,{maxDimension});if(cacheKey&&buf.length<=WM_CACHE_BYTES){while(wmPreviewCache.size&&(wmCachedBytes+buf.length>WM_CACHE_BYTES||wmPreviewCache.size>=96)){const k=wmPreviewCache.keys().next().value;wmCachedBytes-=wmPreviewCache.get(k).buf.length;wmPreviewCache.delete(k);}if(!wmPreviewCache.has(cacheKey)){wmPreviewCache.set(cacheKey,{buf,until:now()+30000});wmCachedBytes+=buf.length;}}return buf;}catch{throw new HE(422,'This photo could not be prepared with its required watermark');}}finally{activeWatermarks--;}
  };return cacheKey?markedPreviewFlight(cacheKey,prepare):prepare();
}
// A gallery preview must never silently send a multi-megabyte original.
const previewFlight=singleFlight(128);let activePreviewRenders=0;
const generatedPreviewCache=new Map(),GENERATED_PREVIEW_CACHE_BYTES=16*1024*1024;let generatedPreviewBytes=0;
function generatedPreviewHit(key){const hit=generatedPreviewCache.get(key);if(!hit)return null;if(hit.until<=now()){generatedPreviewCache.delete(key);generatedPreviewBytes-=hit.buf.length;return null;}generatedPreviewCache.delete(key);generatedPreviewCache.set(key,hit);return hit.buf;}
function rememberGeneratedPreview(key,buf){if(buf.length>GENERATED_PREVIEW_CACHE_BYTES)return;while(generatedPreviewCache.size&&(generatedPreviewBytes+buf.length>GENERATED_PREVIEW_CACHE_BYTES||generatedPreviewCache.size>=96)){const k=generatedPreviewCache.keys().next().value;generatedPreviewBytes-=generatedPreviewCache.get(k).buf.length;generatedPreviewCache.delete(k);}if(!generatedPreviewCache.has(key)){generatedPreviewCache.set(key,{buf,until:now()+30000});generatedPreviewBytes+=buf.length;}}
const generatedPreviewKey=(p,k)=>p.id+':'+k+':'+Number(!!p.w)+':'+Number(!!p.t);
async function guestPreviewBytes(p,k){
  const key=generatedPreviewKey(p,k);const hit=generatedPreviewHit(key);if(hit)return hit;
  return previewFlight(key,async()=>{const cached=generatedPreviewHit(key);if(cached)return cached;
    if(activePreviewRenders>=3)throw new HE(503,'Photo preview is busy; retry shortly');
    activePreviewRenders++;
    try{
      const source=k==='thumb'&&p.w?p.id+'.w':p.id;
      const input=await photoBytes(p,source);
      try{const buf=await require('sharp')(input,{limitInputPixels:65_000_000,failOn:'error'}).autoOrient().resize({width:k==='thumb'?480:1600,height:k==='thumb'?480:1600,fit:'inside',withoutEnlargement:true}).jpeg({quality:k==='thumb'?76:82}).toBuffer();rememberGeneratedPreview(key,buf);return buf;}
      catch{throw new HE(422,'Photo preview could not be prepared');}
    }finally{activePreviewRenders--;}
  });
}
async function sendGuestPreview(c,p,k,guard,remaining){
  const buf=await guestPreviewBytes(p,k);
  await guard();assertRetentionOpen(getEv(p.eid));
  const latest=getPh(p.id);if(!latest||latest.eid!==p.eid||latest.priv||latest.blocked)throw new HE(404,'photo not available');
  const expires=getEv(p.eid).retention?.expiresAt,ttl=Math.max(0,Math.min(60,remaining,expires?Math.floor((expires-now())/1000):60));
  c.res.writeHead(200,{'Content-Type':'image/jpeg','Content-Length':buf.length,'Cache-Control':c.s?.scope==='all'?'private, no-store':'private, max-age='+ttl,...SEC});
  return c.res.end(buf);
}
const jpegName=name=>String(name||'photo').replace(/\.[^.]+$/,'')+'.jpg';
const sharedThumbnailRead=coalesceSmallReads();
async function servePhoto(c, p, k, name, dl, quality,mark='',guard=()=>{},guestPreview=false) {
  if (!p) throw new HE(404, 'no such photo');
  const ev=getEv(p.eid);assertRetentionOpen(ev);
  const remaining=ev.retention?.expiresAt?Math.max(0,Math.floor((ev.retention.expiresAt-now())/1000)):300;
  let f = p.id, mt = p.mime;
  if (k === 'thumb' && p.t) { f += '.t'; mt = 'image/jpeg'; }
  else if ((k === 'web' || (k === 'file' && quality === 'compressed')) && p.w) { f += '.w'; mt = 'image/jpeg'; }
  if(guestPreview&&!mark&&(f===p.id||generatedPreviewHit(generatedPreviewKey(p,k))))return sendGuestPreview(c,p,k,guard,remaining);
  if(quality==='compressed'&&k!=='file'&&f===p.id){if(p.w){f+='.w';mt='image/jpeg';}else if(p.t){f+='.t';mt='image/jpeg';}else if(!mark)throw new HE(503,'Compressed preview is still processing; retry shortly');}
  const fp = path.join(PH, f);
  if(mark){
    const buf=await markedPhoto(p,f,mark,k==='thumb'?480:k==='web'||quality==='compressed'?1600:0);
    await guard();const latest=getPh(p.id);assertRetentionOpen(getEv(p.eid));if(!latest||latest.priv||latest.blocked)throw new HE(404,'photo not available');
    const headers={'Content-Type':'image/jpeg','Content-Length':buf.length,'Cache-Control':'private, no-store',...SEC};if(dl)headers['Content-Disposition']=`attachment; filename="${jpegName(name||p.name).replace(/[^\w.\- ]/g,'_')}"`;
    c.res.writeHead(200,headers);return c.res.end(buf);
  }
  const safeDisp = dl ? `attachment; filename="${String(mt==='image/jpeg'&&f!==p.id?jpegName(name||p.name):name||p.name).replace(/[^\w.\- ]/g, '_')}"` : undefined;
  const h = { 'Content-Type': mt, 'Cache-Control': c.s?.scope==='all'||k==='file'||dl?'private, no-store':'private, max-age='+Math.min(60,remaining), ...SEC };
  if (safeDisp) h['Content-Disposition'] = safeDisp;
  if (p.storage!=='postgres' && fs.existsSync(fp)) {
    await guard();assertRetentionOpen(getEv(p.eid));
    h['Content-Length'] = fs.statSync(fp).size;
    c.res.writeHead(200, h);
    fs.createReadStream(fp).pipe(c.res);
    return;
  }
  if(guestPreview&&p.storage==='local'&&fs.existsSync(path.join(PH,p.id)))return sendGuestPreview(c,p,k,guard,remaining);
  if(p.storage==='local' && !PG_PHOTOS)throw new HE(404,'Photo is stored on the photographer’s laptop and unavailable on this server');
  if (s3Store && p.storage!=='postgres' && p.storage!=='local') {
    if (IS_VERCEL && remaining>=1 && (k === 'file' || dl || (p.storage==='s3' && process.env.R2_DIRECT_PREVIEWS==='1'))) {
      await guard();assertRetentionOpen(getEv(p.eid));
      const url = s3Store.presignGet(f, { expires: Math.max(1,Math.min(remaining,k==='file'?300:60)), disposition: safeDisp, contentType: mt });
      c.res.writeHead(302, { Location: url, 'Cache-Control': 'no-store', ...SEC });
      c.res.end();
      return;
    }
    try {
      const obj = guestPreview&&k==='thumb'&&p.storage==='s3'&&f===p.id+'.t'
        ? await sharedThumbnailRead(p.eid+':'+f,()=>s3Store.open(f))
        : await s3Store.open(f);
      if(obj?.buffer){
        await guard();assertRetentionOpen(getEv(p.eid));
        h['Content-Length']=obj.size;c.res.writeHead(200,h);return c.res.end(obj.buffer);
      }
      if (obj && obj.stream) {
        try{await guard();assertRetentionOpen(getEv(p.eid));}catch(err){obj.stream.destroy();throw err;}
        if (obj.size) h['Content-Length'] = obj.size;
        c.res.writeHead(200, h);
        obj.stream.pipe(c.res);
        return;
      }
    } catch (err) {if(err instanceof HE)throw err;}
  }
  if (kvStore) {
    let buf = await kvStore.getBlob(f).catch(err => { if(PG_PHOTOS||p.storage==='postgres') throw new HE(503,'PostgreSQL photo storage is unavailable'); return null; });
    if(!buf&&guestPreview)return sendGuestPreview(c,p,k,guard,remaining);
    if(!buf && f!==p.id && quality!=='compressed' && (PG_PHOTOS||p.storage==='postgres')) {buf=await kvStore.getBlob(p.id);h['Content-Type']=p.mime;}
    if (buf) {
      await guard();assertRetentionOpen(getEv(p.eid));
      h['Content-Length'] = buf.length;
      c.res.writeHead(200, h);
      c.res.end(buf);
      return;
    }
  }
  if(guestPreview)return sendGuestPreview(c,p,k,guard,remaining);
  if(quality==='compressed')throw new HE(503,'Compressed photo bytes are not available; retry shortly');
  throw new HE(404, 'Photo bytes are unavailable. Ask the photographer to sync or re-upload this photo.');
}
for (const k of ['thumb', 'web', 'file']) route('GET', '/api/photos/:pid/' + k, { auth: 1, adminOnly: 1 }, async c => {
  const p = getPh(c.p.pid);
  if (!p) throw new HE(404, 'no such photo');
  const evP = getEv(p.eid);
  if (!evP || (evP.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this photo');
  await servePhoto(c, p, k);
});

/* stats, moderation, settings */
let storageProbeCache=null;
async function storageHealthProbe(c){
  if(c.kvErr)return {state:'failed',checkedAt:now()};
  if(storageProbeCache&&now()-storageProbeCache.checkedAt<30000)return storageProbeCache;
  let state='healthy';
  try{
    if(PG_PHOTOS){if(!kvStore)throw Error('unavailable');await kvStore.getBlobTotalBytes();}
    else if(s3Store){state='configured';} // No billable object-store request from routine monitoring.
    else if(IS_VERCEL)state='failed';
    else await fs.promises.access(PH,fs.constants.R_OK|fs.constants.W_OK);
  }catch{state='failed';}
  return storageProbeCache={state,checkedAt:now()};
}
let storageWarningCache=null;
const storageWarningFlight=singleFlight(1);
async function sharedStorageWarning(){
  if(!PG_PHOTOS||!kvStore)return null;
  if(storageWarningCache&&now()-storageWarningCache.at<30000)return storageWarningCache.value;
  return storageWarningFlight('storage',async()=>{
    try{const used=await kvStore.getBlobTotalBytes(),value=used>=PG_TOTAL_CAP*.8;storageWarningCache={value,used,at:now()};return value;}catch{return null;}
  });
}
route('GET','/api/storage/usage',{auth:1,adminOnly:1},async c=>{
  const uid=c.s.uid,photos=db.photos.filter(p=>getEv(p.eid)?.ownerId===uid);
  const requested=c.q.get('eventId');let eventUsage=null;if(requested){const e=getEv(requested);if(!e||e.ownerId!==uid)throw new HE(404,'Event not found');const list=eventPhotosFor(e.id),counts=await getGuestCounts([e]),stats=guestStats(e,counts);eventUsage={photoCount:list.length,originalBytes:list.reduce((n,p)=>n+Math.max(0,Number(p.size)||0),0),singleDownloads:stats.single,zipDownloads:stats.zip,visits:Number(e.stats?.visits)||0,searches:stats.searches,matches:stats.matches};}
  if(PG_PHOTOS&&kvStore)await sharedStorageWarning();
  const recent=storageWarningCache&&now()-storageWarningCache.at<30000;
  const limit=getPlanEnt(uid).features.maxPhotosPerEvent;
  const eventAlerts=getUserSettings(uid).warn!==false&&limit!==null?eventIndex.group(uid).map(e=>({eventId:e.id,eventName:e.name,count:eventPhotosFor(e.id).length,limit})).filter(e=>e.count>=Math.ceil(limit*.8)):[];
  send(c.res,200,{eventUsage,eventAlerts,originalBytes:photos.reduce((n,p)=>n+(Number(p.size)||0),0),photos:photos.length,mode:PG_PHOTOS?'postgres':s3Store?'object':'local',sharedTemporary:PG_PHOTOS?{capacityBytes:PG_TOTAL_CAP,usedPercent:recent?Math.min(100,Math.round(storageWarningCache.used/PG_TOTAL_CAP*100)):null}:null});
});
route('GET', '/api/stats', { auth: 1, adminOnly: 1 }, async c => {
  const uid = c.s.uid || '';
  const evs = db.events.filter(e => (e.ownerId || '') === uid);
  const phs = db.photos.filter(p => { const e = getEv(p.eid); return e && (e.ownerId || '') === uid; });
  const photoCounts=new Map();for(const p of phs)photoCounts.set(p.eid,(photoCounts.get(p.eid)||0)+1);
  const dl = { single: 0, zip: 0 }; let searches = 0, matches = 0;
  const counts = await getGuestCounts(evs);
  for (const e of evs) { const stats=guestStats(e,counts); dl.single += stats.single; dl.zip += stats.zip; searches += stats.searches; matches += stats.matches; }
  send(c.res, 200, {
    storageWarning: getUserSettings(uid).warn!==false?await sharedStorageWarning():null,
    events: evs.length,
    live: evs.filter(e => e.status === 'Live' && !e.revoked && !retention.expired(e,now())).length,
    photos: phs.length,
    faces: FACES.filter(f => { const e = getEv(f.eid); return e && (e.ownerId || '') === uid; }).length,
    indexed: phs.filter(p => p.faces !== null).length,
    bytes: phs.reduce((a, p) => a + p.size, 0),
    dl, searches, matches,
    reportsOpen: db.reports.filter(r => { const e = getEv(r.eid); return e && (e.ownerId || '') === uid && r.status === 'Open'; }).length,
    recent: phs.slice(-6).reverse().map(p => p.id),
    perEvent: evs.map(e => ({ id: e.id, name: e.name, status: e.status, photos: photoCounts.get(e.id)||0, ...guestStats(e,counts) }))
  });
});
route('GET', '/api/reports', { auth: 1, adminOnly: 1 }, c => {
  const uid = c.s.uid || '';
  send(c.res, 200, { reports: db.reports.slice().reverse().filter(r => { const e = getEv(r.eid); return e && (e.ownerId || '') === uid; }).map(r => ({ ...r, event: (getEv(r.eid) || {}).name || '' })) });
});
route('POST', '/api/reports/:id/resolve', { auth: 1, adminOnly: 1 }, async c => {
  const b = await jbody(c.req, 1e4);
  if (!['block', 'reject'].includes(b.action)) throw new HE(400, 'bad action');
  const r = await mutateDb(() => {
    const rep = db.reports.find(x => x.id === c.p.id);
    if (!rep) throw new HE(404, 'no such report');
    const e = getEv(rep.eid);
    if (!e || (e.ownerId || '') !== (c.s.uid || '')) throw new HE(403, 'you do not own this report');
    rep.status = b.action === 'block' ? 'Blocked' : 'Rejected';
    rep.at = now();
    if (b.action === 'block') {
      const p = getPh(rep.pid);
      if (p) { p.blocked = true; touch(p.eid); }
    }
    return rep;
  });
  send(c.res, 200, { report: r });
});
const SKEYS = ['name', 'orig', 'ref', 'zip', 'warn', 'whiteLabel', 's3'];
const profileView=uid=>{const u=getUser(uid);if(!u)throw new HE(404,'Account not found');return {name:getUserSettings(uid).name||u.name||'',email:u.email,avatar:typeof u.avatar==='string'?u.avatar:''};};
route('GET', '/api/settings', { auth: 1, adminOnly: 1 }, c => send(c.res, 200, { settings: getUserSettings(c.s.uid || ''), profile:profileView(c.s.uid), guestBaseUrl:getBaseUrl(c.req,c.s.uid),guestBaseLocked:true },{'Cache-Control':'no-store'}));
route('PUT','/api/profile/avatar',{auth:1,adminOnly:1},async c=>{
  const uid=c.s.uid;if(!await authLimit('profile-avatar:'+uid,12,3600000))throw new HE(429,'Too many profile updates; try again later');
  const b=await jbody(c.req,50000);if(!b||typeof b.avatar!=='string'||b.avatar.length>46000)throw new HE(400,'Invalid profile image');
  let avatar='';if(b.avatar){const m=/^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(b.avatar);if(!m)throw new HE(400,'Use a JPEG profile image');
    try{const bytes=Buffer.from(m[1],'base64');if(bytes.length>34000||mimeOf(bytes)!=='image/jpeg')throw Error('Invalid JPEG');const result=await require('sharp')(bytes,{limitInputPixels:1000000,failOn:'error'}).resize(128,128,{fit:'cover'}).jpeg({quality:76}).toBuffer();if(result.length>24000)throw Error('Image too large');avatar='data:image/jpeg;base64,'+result.toString('base64');}catch{throw new HE(400,'Invalid profile image; choose another photo');}}
  await mutateDb(()=>{const u=getUser(uid);if(!u)throw new HE(404,'Account not found');if(avatar)u.avatar=avatar;else delete u.avatar;},{durable:true});
  send(c.res,200,{profile:profileView(uid)},{'Cache-Control':'no-store'});
});
route('PUT', '/api/settings', { auth: 1, adminOnly: 1 }, async c => {
  const b = await jbody(c.req, 1e4);
  const uid = c.s.uid || '';
  const base=b.base===undefined?undefined:normalizeGuestBase(b.base);
  if(base===null||(b.base!==undefined&&typeof b.base!=='string'))throw new HE(400,'Guest URL must be an HTTP(S) origin, optionally ending in /e or /live');
  if(b.warn!==undefined&&typeof b.warn!=='boolean')throw new HE(400,'Storage warning must be a boolean');
  if(b.name!==undefined&&typeof b.name!=='string')throw new HE(400,'Display name must be text');
  await mutateDb(() => {
    const ent = getPlanEnt(c.s && c.s.uid);
    if (b.whiteLabel === true && !ent.features.whiteLabel) {
      throw planErr('White-label guest portal requires the Studio plan.', 'studio', ent.plan);
    }
    const u = getUser(uid);
    if (!u) throw new HE(404, 'account not found');
    if (!u.settings) u.settings = { base: '', warn: true };
    for (const k of SKEYS) {
      if (b[k] !== undefined) u.settings[k] = (k === 'warn' || k === 'whiteLabel') ? !!b[k] : clean(b[k], 200);
    }
  },{durable:true});
  send(c.res, 200, { settings: getUserSettings(c.s.uid || ''), profile:profileView(uid), guestBaseUrl:getBaseUrl(c.req,uid), guestBaseLocked:true },{'Cache-Control':'no-store'});
});

/* ---------- live workflow event stream ---------- */
const FLOW_CLIENTS = new Set();
function broadcastFlow(evt) {
  const payload = `data: ${JSON.stringify(evt)}\n\n`;
  const owner = (getEv(evt.eid) || {}).ownerId || '';
  for (const cl of FLOW_CLIENTS) {
    /* A studio listening to "all" must only receive its own events. */
    if (cl.eid === evt.eid || (cl.eid === 'all' && (cl.uid || '') === owner)) {
      try { cl.res.write(payload); } catch (_) { FLOW_CLIENTS.delete(cl); }
    }
  }
}

route('GET', '/api/events/:id/stream', { auth: 1, adminOnly: 1 }, async c => {
  const uid = (c.s && c.s.uid) || '';
  const isAll = c.p.id === 'all';
  let e = null;
  if (isAll) {
    e = db.events.find(x => (x.ownerId || '') === uid && x.status === 'Live') || db.events.find(x => (x.ownerId || '') === uid) || null;
  } else {
    e = getEv(c.p.id);
    if (!e) throw new HE(404, 'no such event');
    if ((e.ownerId || '') !== uid) throw new HE(403, 'you do not own this event');
  }
  const scope = isAll ? db.events.filter(x => (x.ownerId || '') === uid) : (e ? [e] : []);
  const counts = await getGuestCounts(scope);
  const ids = new Set(scope.map(x => x.id));
  c.res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...SEC
  });
  const eventPhotos = db.photos.filter(p => ids.has(p.eid));
  const indexedPhotos = eventPhotos.filter(p => p.faces !== null);
  const totalFaces = FACES.filter(f => ids.has(f.eid)).length;
  const initMsg = {
    type: 'init',
    eid: e ? e.id : null,
    stats: {
      cam: eventPhotos.length,
      upl: eventPhotos.length,
      cld: eventPhotos.length,
      ai: indexedPhotos.length,
      faces: totalFaces,
      qr: scope.reduce((a, x) => a + guestStats(x,counts).searches, 0),
      mat: scope.reduce((a, x) => a + guestStats(x,counts).matches, 0),
      dl: scope.reduce((a, x) => a + guestStats(x,counts).single + guestStats(x,counts).zip, 0)
    }
  };
  c.res.write(`data: ${JSON.stringify(initMsg)}\n\n`);
  if (IS_VERCEL) { c.res.end(); return; }
  const client = { res: c.res, eid: isAll ? 'all' : e.id, uid };
  FLOW_CLIENTS.add(client);
  c.req.on('close', () => FLOW_CLIENTS.delete(client));
});

route('POST', '/api/events/:id/flow-ping', { auth: 1, adminOnly: 1 }, c => {
  const uid = (c.s && c.s.uid) || '';
  let e = null;
  if (c.p.id === 'all') {
    e = db.events.find(x => (x.ownerId || '') === uid && x.status === 'Live') || db.events.find(x => (x.ownerId || '') === uid) || null;
  } else {
    e = getEv(c.p.id);
    if (!e) throw new HE(404, 'no such event');
    if ((e.ownerId || '') !== uid) throw new HE(403, 'you do not own this event');
  }
  const eid = e ? e.id : 'demo';
  const num = Math.floor(100 + Math.random() * 900);
  const name = `LIVE_${num}.jpg`;
  broadcastFlow({ type: 'uploaded', eid, photo: name, message: `[LIVE TEST] ${name} received from camera` });
  if (!IS_VERCEL) {
    setTimeout(() => {
      const fCount = 1 + Math.floor(Math.random() * 3);
      broadcastFlow({ type: 'indexed', eid, photo: name, faces: fCount, message: `[LIVE TEST] ${fCount} face${fCount > 1 ? 's' : ''} detected in ${name}` });
    }, 1200);
  }
  send(c.res, 200, { ok: true, name });
});

route('POST', '/api/leads', {}, async c => {
  if (!rl('leads:' + ip(c.req), 12, 600e3)) throw new HE(429, 'too many requests');
  const b = await jbody(c.req, 8e3);
  const name = clean(b.name, 80);
  const email = clean(b.email, 120).toLowerCase();
  const plan = ['Free', 'Pro', 'Studio', 'Enterprise'].includes(b.plan) ? b.plan : 'Pro';
  const cycle = b.cycle === 'annual' ? 'annual' : 'monthly';
  if (name.length < 2) throw new HE(400, 'Please enter your studio or full name');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HE(400, 'Please enter a valid email address');
  await mutateDb(() => {
    if (!Array.isArray(db.leads)) db.leads = [];
    db.leads.push({ id: 'ld_' + rid(6), plan, cycle, name, email, created: now() });
    if (db.leads.length > 500) db.leads = db.leads.slice(-500);
  });
  send(c.res, 200, { ok: true, plan, cycle });
});

/* ---------- Razorpay Subscriptions & Entitlements ---------- */
route('GET', '/api/billing/status', {}, c => {
  /* Auto-expire check: downgrade to Free if subscription has lapsed */
  const ent = getPlanEnt(c.s && c.s.uid);
  const rzp = rzpClient();
  const isAdmin = !!(c.s && c.s.scope === 'all');
  const uid = (c.s && c.s.uid) || '';
  const myEvents = db.events.filter(x => (x.ownerId || '') === uid);
  const myIds = new Set(myEvents.map(x => x.id));
  send(c.res, 200, {
    ok: true,
    isAdmin,
    razorpayEnabled: rzp.configured,
    keyId: rzp.configured ? rzp.keyId : '',
    plan: ent.plan,
    planOverride: !!ent.planOverride,
    features: ent.features,
    effectiveMaxUploadBytes: ent.effectiveMaxUploadBytes,
    billing: isAdmin ? ent.subscription : { plan: ent.plan, cycle: ent.subscription.cycle, status: ent.subscription.status, currentEnd: ent.subscription.currentEnd, cancelAtCycleEnd: ent.subscription.cancelAtCycleEnd },
    plans: billing.PLANS,
    quota: isAdmin ? quota.view(getUser(uid),ent.plan,now()) : {enabled:false},
    addOns: isAdmin&&addonEnabled(uid)?Object.values(quota.PACKS).filter(p=>p.tier===ent.plan):[],
    addOnOrders: isAdmin?Object.values(addonOrders(getUser(uid))).map(o=>({pack:o.pack,state:o.state,createdAt:o.createdAt,paidAt:o.paidAt,refundedPaise:o.refundedPaise||0})):[],
    usage: {
      activeEvents: myEvents.filter(x => x.status !== 'Ended' && !retention.expired(x,now())).length,
      totalEvents: myEvents.length,
      tokens: activeUploadTokens(uid).length,
      photos: db.photos.filter(p => myIds.has(p.eid)).length
    }
  });
});



function addonOrders(user){return user?.usageV3?.orders||{};}
function addonEnabled(uid){const user=getUser(uid),tier=getPlanEnt(uid).plan;return process.env.QUOTA_V3_ADDONS_ENABLED==='1'&&tier!=='free'&&quota.enabled(user,tier,now())&&rzpClient().configured&&!!process.env.RAZORPAY_WEBHOOK_SECRET&&process.env.RAZORPAY_WEBHOOK_SECRET!==process.env.RAZORPAY_KEY_SECRET;}
function validateAddonPayment(order,pay,allowRefund=false){
 if(!order||!pay||pay.order_id!==order.orderId||!/^pay_[A-Za-z0-9]+$/.test(pay.id||'')||!(pay.status==='captured'||allowRefund&&pay.status==='refunded')||pay.currency!=='INR'||pay.amount!==order.amount)throw new HE(409,'Add-on payment not confirmed');
 if(order.paymentId&&order.paymentId!==pay.id)throw new HE(409,'Payment mismatch; contact support');
 const pack=quota.PACKS[order.pack];if(!pack||pack.amount!==order.amount)throw new HE(409,'Add-on price needs review');
 return pack;
}
function noteAddonRefundTotal(user,order,pay){
 const observed=Number(pay.amount_refunded||0);
 if(!Number.isSafeInteger(observed)||observed<0||observed>order.amount)throw new HE(409,'Invalid refunded amount');
 order.observedRefundedPaise=Math.max(order.observedRefundedPaise||0,observed);
 const credit=user.usageV3?.credits?.find(c=>c.id===order.orderId);
 if(credit)credit.suspended=order.observedRefundedPaise>(order.refundedPaise||0);
}
function addonPayment(user,order,pay,at,allowRefund=false){
 const pack=validateAddonPayment(order,pay,allowRefund||!!order?.paymentId);
 if(order.paymentId){noteAddonRefundTotal(user,order,pay);return false;}
 if(!allowRefund&&Number(pay.amount_refunded||0)>0)throw new HE(409,'Payment has a refund awaiting reconciliation. Do not pay again.');
 const captured=Number(pay.created_at)*1000;quota.grant(user,pack,order.orderId,at,Number.isFinite(captured)&&captured>order.createdAt-300000&&captured<=at?captured:at);
 order.state='paid';order.paymentId=pay.id;order.paidAt=at;noteAddonRefundTotal(user,order,pay);const ledger=ownerControl.state(db);if(!ledger.payments[pay.id])ledger.payments[pay.id]={at:Number.isFinite(captured)&&captured>0&&captured<=at?captured:at,amountPaise:pay.amount,mode:ownerControl.paymentMode(process.env),recordedAt:at,cycle:'one-time',plan:pack.tier,kind:'addon',pack:pack.id};ledger.ledgerStartedAt ||= at;return true;
}
function addonRefund(user,order,refund,pay,at){
 const pack=validateAddonPayment(order,pay,true);
 if(refund?.status!=='processed'||refund.currency!=='INR'||refund.payment_id!==pay.id||!/^rfnd_[A-Za-z0-9]+$/.test(refund.id||'')||!Number.isSafeInteger(refund.amount)||refund.amount<=0)throw new HE(409,'Invalid processed add-on refund');
 const existing=order.refunds||{},previous=existing[refund.id];
 if(previous){if(previous.amount!==refund.amount)throw new HE(409,'Refund amount changed; contact support');return false;}
 const total=Object.values(existing).reduce((sum,r)=>sum+r.amount,0)+refund.amount;
 if(total>order.amount)throw new HE(409,'Refund exceeds paid amount');
 // A refund can arrive before the capture callback. Register the charge then
 // reduce credits in the same durable mutation; never grant a second time.
 addonPayment(user,order,pay,at,true);
 quota.applyRefund(user,pack,order.orderId,total);
 order.refunds ||= {};order.refunds[refund.id]={amount:refund.amount,at};order.refundedPaise=total;order.state=total===order.amount?'refunded':'partially_refunded';noteAddonRefundTotal(user,order,pay);
 const ledger=ownerControl.state(db),row=ledger.payments[pay.id];if(row){row.refundedPaise=total;row.refunds=structuredClone(order.refunds);}
 return true;
}
route('POST','/api/billing/addons/order',{auth:1,adminOnly:1},async c=>{
 const uid=c.s.uid,b=await jbody(c.req,4000),pack=quota.PACKS[b.pack];if(!addonEnabled(uid)||!pack||pack.tier!==getPlanEnt(uid).plan)throw new HE(403,'Add-on not available for this plan');
 const rzp=rzpClient(),entry=await mutateDb(()=>{
  if(!addonEnabled(uid)||pack.tier!==getPlanEnt(uid).plan)throw new HE(403,'Add-on not available for this plan');
  const {q}=quota.state(getUser(uid),now());
  const pending=Object.values(q.orders).find(o=>['creating','review','created'].includes(o.state));
  if(pending){if(pending.pack===pack.id&&pending.state==='created'&&pending.keyId===rzp.keyId)return {...pending,reuse:true};throw new HE(409,'Earlier add-on checkout needs confirmation. Contact support before paying again.');}
  const receipt='pcadd_'+rid(12),o={receipt,pack:pack.id,amount:pack.amount,state:'creating',createdAt:now(),keyId:rzp.keyId};q.orders[receipt]=o;return {...o};
 },{durable:true});
 if(entry.reuse){
  let remote;try{remote=await rzp.request("GET","/orders/"+entry.orderId);}catch(e){throw new HE(502,"Checkout status unavailable. Do not pay again.");}
  if(remote.id!==entry.orderId||remote.amount!==entry.amount||remote.currency!=="INR")throw new HE(409,"Checkout needs review.");
  if(remote.status==="paid"){let list;try{list=await rzp.request("GET","/orders/"+entry.orderId+"/payments");}catch(e){throw new HE(502,"Payment confirmation pending. Do not pay again.");}const pay=(list.items||[]).find(p=>p.status==="captured");await mutateDb(()=>addonPayment(getUser(uid),addonOrders(getUser(uid))[entry.receipt],pay,now()),{durable:true});return send(c.res,200,{recovered:true});}
  if(remote.status!=="created"&&remote.status!=="attempted")throw new HE(409,"Checkout needs review.");
 }else{
  let remote;try{remote=await rzp.request('POST','/orders',{amount:entry.amount,currency:'INR',receipt:entry.receipt,partial_payment:false,notes:{pack:pack.id}});if(!/^order_[A-Za-z0-9]+$/.test(remote.id||'')||remote.amount!==entry.amount||remote.currency!=='INR'||remote.receipt!==entry.receipt)throw Error('Invalid order');}
  catch(e){await mutateDb(()=>{const o=addonOrders(getUser(uid))[entry.receipt];if(o&&o.state==='creating')o.state='review';},{durable:true});throw new HE(502,'Add-on checkout needs confirmation. Contact support before paying again.');}
  await mutateDb(()=>{const o=addonOrders(getUser(uid))[entry.receipt];if(!o||o.state!=='creating')throw new HE(409,'Checkout changed');o.state='created';o.orderId=remote.id;},{durable:true});entry.orderId=remote.id;
 }
 send(c.res,200,{orderId:entry.orderId,keyId:rzp.keyId,amount:entry.amount,currency:'INR',name:pack.name});
});
route('POST','/api/billing/addons/verify',{auth:1,adminOnly:1},async c=>{
 const b=await jbody(c.req,5000),uid=c.s.uid,rzp=rzpClient(),order=Object.values(addonOrders(getUser(uid))).find(o=>o.orderId===b.razorpay_order_id);
 if(!order||order.keyId!==rzp.keyId||!/^pay_[A-Za-z0-9]+$/.test(b.razorpay_payment_id||'')||!billing.verifyWebhookSignature({rawBody:Buffer.from(order.orderId+'|'+b.razorpay_payment_id),signature:b.razorpay_signature,webhookSecret:process.env.RAZORPAY_KEY_SECRET}))throw new HE(403,'Invalid add-on payment signature');
 let pay,remote;try{[pay,remote]=await Promise.all([rzp.request('GET','/payments/'+b.razorpay_payment_id),rzp.request('GET','/orders/'+order.orderId)]);}catch(e){throw new HE(502,'Payment verification pending. Do not pay again.');}
 if(pay.id!==b.razorpay_payment_id||remote.id!==order.orderId||remote.status!=='paid'||remote.amount!==order.amount||remote.currency!=='INR')throw new HE(409,'Payment not yet confirmed. Do not pay again.');
 await mutateDb(()=>addonPayment(getUser(uid),addonOrders(getUser(uid))[order.receipt],pay,now()),{durable:true});
 send(c.res,200,{ok:true,state:addonOrders(getUser(uid))[order.receipt].state});
});

function growthCall(fn){try{return fn()}catch(e){if(e.status)throw new HE(e.status,e.message);throw e}}
function studioGrowth(uid){const u=getUser(uid);if(!u)throw new HE(404,'Studio not found');const ev=eventIndex.group(uid);return {referralCode:u.referralCode,referrals:growth.referrals(db,uid,now()),dismissed:!!u.onboardingDismissed,steps:[{id:'profile',done:!!u.onboardingProfile},{id:'event',done:ev.length>0},{id:'photos',done:ev.some(e=>eventPhotosFor(e.id).length>0)},{id:'live',done:ev.some(e=>String(e.status).toLowerCase()==='live')}]};}
route('GET','/api/studio/growth',{auth:1,adminOnly:1},async c=>{
 const uid=c.s.uid,u=getUser(uid);if(!u)throw new HE(404,'Studio not found');
 if(!u.referralCode)await mutateDb(()=>{const user=getUser(uid);if(!user)throw new HE(404,'Studio not found');growth.referralCode(db,user);},{durable:true});
 send(c.res,200,studioGrowth(uid),{'Cache-Control':'no-store'});
});
route('POST','/api/studio/onboarding',{auth:1,adminOnly:1},async c=>{
 const b=await jbody(c.req,1000);if(!['dismiss','reopen','profile'].includes(b.action))throw new HE(400,'Invalid onboarding action');
 await mutateDb(()=>{const u=getUser(c.s.uid);if(!u)throw new HE(404,'Studio not found');if(b.action==='profile')u.onboardingProfile=true;else u.onboardingDismissed=b.action==='dismiss';},{durable:true});
 send(c.res,200,studioGrowth(c.s.uid));
});
route('GET','/api/super-admin/growth',{adminOnly:1},c=>{requireOwner(c);send(c.res,200,growth.overview(db,now()),{'Cache-Control':'no-store'});});
route('POST','/api/super-admin/growth/coupons',{adminOnly:1},async c=>{
 requireOwner(c);const b=await jbody(c.req,4000);
 if(!await authLimit('owner-coupon:'+ownerConfig.uid,12,60000))throw new HE(429,'Too many attempts');
 const result=await mutateDb(()=>{const st=ownerControl.state(db);ownerReauth(st,b.totp);const coupon=growthCall(()=>growth.createCoupon(db,b,now()));ownerControl.audit(st,'growth.coupon.create',now(),{target:coupon.code});return coupon;},{durable:true});send(c.res,201,result);
});
route('POST','/api/super-admin/growth/coupons/disable',{adminOnly:1},async c=>{
 requireOwner(c);const b=await jbody(c.req,2000);
 if(!await authLimit('owner-coupon:'+ownerConfig.uid,12,60000))throw new HE(429,'Too many attempts');
 await mutateDb(()=>{const st=ownerControl.state(db),coupon=growth.state(db).coupons.find(x=>x.code===growth.codeOf(b.code));if(!coupon)throw new HE(404,'Coupon not found');ownerReauth(st,b.totp);coupon.enabled=false;ownerControl.audit(st,'growth.coupon.disable',now(),{target:coupon.code});},{durable:true});send(c.res,200,{ok:true});
});
route('POST','/api/billing/coupon/quote',{auth:1,adminOnly:1},async c=>{
 if(!await authLimit('coupon-quote:'+c.s.uid,30,60000))throw new HE(429,'Too many coupon attempts');
 const b=await jbody(c.req,2000);const {existing,...q}=growthCall(()=>growth.quote(db,c.s.uid,b.code,b.plan,b.cycle,now()));send(c.res,200,q,{'Cache-Control':'no-store'});
});
// Reserve checkout creation in the shared catalog before contacting Razorpay.
// The database lock is held only for short state transitions, never for network calls.
const CHECKOUT_PREPARE_MS=120000;
function checkoutEligibility(uid,tier){
 const me=getUser(uid);if(!me||me.ownerSuspended)throw new HE(403,'Studio unavailable.');
 if(['pro','studio'].includes(me.planOverride))throw new HE(400,`This account already has a permanent ${me.planOverride==='pro'?'Pro':'Studio'} plan.`);
 const st=billing.ensureBillingState(me),effective=getPlanEnt(uid).plan;
 if(st.previousCancellationPending)throw new HE(409,'Resolve the previous subscription cancellation with Refresh Billing before subscribing again.');
 if(st.cancellationRequest&&st.cancellationRequest.subscriptionId===st.subscriptionId&&['review','requested'].includes(st.cancellationRequest.state))throw new HE(409,'Your cancellation needs confirmation. Contact support before subscribing again.');
 if(effective===tier)throw new HE(409,'This plan is already active. Manage your current subscription instead.');
 if(billing.PLAN_ORDER[effective]>billing.PLAN_ORDER[tier])throw new HE(409,'Cancel your current plan and wait until its paid period ends before purchasing a lower plan.');
 return st;
}
async function reserveCheckout(uid,tier,cycle){
 const id=crypto.randomUUID();
 return mutateDb(()=>{
  const st=checkoutEligibility(uid,tier),prior=st.checkoutAttempt;
  if(prior&&(prior.phase!=='preparing'||now()-Number(prior.createdAt||0)<CHECKOUT_PREPARE_MS)){
   throw new HE(409,prior.phase==='preparing'?'Checkout is already being prepared. Wait and retry the same plan.':`An earlier checkout could not be confirmed. Contact support before paying again. Reference: ${prior.id}`);
  }
  st.checkoutAttempt={id,tier,cycle,phase:'preparing',createdAt:now()};
  return {id,pending:structuredClone(st.pending)};
 },{durable:true});
}
function checkoutOwned(uid,id,phase){
 const u=getUser(uid);if(!u)throw new HE(403,'Studio unavailable.');const st=billing.ensureBillingState(u);
 if(st.checkoutAttempt?.id!==id||st.checkoutAttempt.phase!==phase)throw new HE(409,'Checkout changed. Refresh billing status.');
 return st;
}
async function markCheckoutSubmitted(uid,id,tier,planId){
 await mutateDb(()=>{const st=checkoutOwned(uid,id,'preparing');checkoutEligibility(uid,tier);Object.assign(st.checkoutAttempt,{phase:'submitted',planId,submittedAt:now()});},{durable:true});
}
async function releaseCheckout(uid,id){
 await mutateDb(()=>{const st=billing.ensureBillingState(billingAccount(uid)),a=st.checkoutAttempt;if(a?.id!==id)return false;
   if(a.phase==='preparing')delete st.checkoutAttempt;else a.phase='attention';return true;
 },{durable:true,writeIf:changed=>changed});
}
function validCheckoutPlan(plan,tier,cycle,amount){
 return !!plan?.id&&Number(plan.item?.amount)===amount&&plan.item?.currency===billing.PLANS[tier].currency&&plan.period===(cycle==='annual'?'yearly':'monthly')&&Number(plan.interval)===1;
}
async function subscribeCoupon(c,b,rzp,tier,cycle,name,email,attempt){
 const uid=c.s.uid;
 const {claim,reused}=await mutateDb(()=>{checkoutOwned(uid,attempt,'preparing');return growthCall(()=>growth.reserve(db,uid,{...b,tier,cycle},now()));},{durable:true});
 if(reused)throw new HE(409,'An earlier coupon checkout needs review. Contact support before paying again.');
 let id=claim.subscriptionId,planId=claim.planId,shortUrl=claim.shortUrl||'';
 if(!reused){
  let subscriptionAttempted=false;
  try{
   const plan=await rzp.createPlan({tier,cycle,amountPaise:claim.amountPaise});
   if(!plan?.id||Number(plan.item?.amount)!==claim.amountPaise||plan.item?.currency!==billing.PLANS[tier].currency||plan.period!==(cycle==='annual'?'yearly':'monthly')||Number(plan.interval)!==1)throw Error('Coupon plan price mismatch');
   planId=plan.id;
   await markCheckoutSubmitted(uid,attempt,tier,planId);subscriptionAttempted=true;
   const sub=await rzp.createSubscription({planId,tier,cycle,name,email,checkoutAttempt:attempt});
   if(!sub?.id||sub.plan_id!==planId)throw Error('Coupon subscription mismatch');
   id=sub.id;shortUrl=sub.short_url||'';
   await mutateDb(()=>{const row=growth.state(db).claims.find(x=>x.id===claim.id);if(!row)throw Error('Missing coupon reservation');
    const st=checkoutOwned(uid,attempt,'submitted');
    st.pending[id]={tier,cycle,razorpayPlanId:planId,name,email,createdAt:now(),coupon:{code:claim.code,amountPaise:claim.amountPaise,percent:claim.percent}};
    Object.assign(row,{status:'issued',subscriptionId:id,planId,shortUrl});delete st.checkoutAttempt;},{durable:true});
  }catch(e){await mutateDb(()=>{const row=growth.state(db).claims.find(x=>x.id===claim.id);if(row&&row.status==='reserved'){if(!subscriptionAttempted){const claims=growth.state(db).claims;claims.splice(claims.indexOf(row),1);}else Object.assign(row,{status:'attention',planId:planId||'',subscriptionId:id||''});}},{durable:true}).catch(()=>{});throw new HE(502,subscriptionAttempted?'Discounted checkout could not be confirmed. Contact support before retrying this coupon.':'Discounted checkout could not be created. Please retry.');}
 }
 send(c.res,200,{ok:true,keyId:rzp.keyId,subscriptionId:id,planId,plan:tier,planName:billing.PLANS[tier].name,cycle,amountPaise:claim.amountPaise,currency:billing.PLANS[tier].currency,shortUrl,prefill:{name,email},couponCode:claim.code});
}

route('POST', '/api/billing/subscribe', { auth: 1, adminOnly: 1 }, async c => {
  if (!rl('bill_sub:' + ip(c.req), 15, 600e3)) throw new HE(429, 'too many billing attempts');
  const rzp = rzpClient();
  if (!rzp.configured) throw new HE(503, 'Razorpay keys are not configured on this server.');
  const b = await jbody(c.req, 1e4);
  const tier = String(b.plan || '').toLowerCase();
  const cycle = b.cycle === 'annual' ? 'annual' : 'monthly';
  if (!['pro', 'studio'].includes(tier)) throw new HE(400, 'Please choose Pro or Studio plan');
  const name = clean(b.name || (getUserSettings(c.s.uid || '').name) || 'PicCatchy Studio', 80) || 'PicCatchy Studio';
  const email = clean(b.email || c.s.email || (db.admin && db.admin.email) || '', 120).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HE(400, 'Please enter a valid work email address');

  const uid=c.s.uid,{id:attempt,pending}=await reserveCheckout(uid,tier,cycle);
  try{
  // Reuse only the same unpaid checkout. A different plan, coupon or unresolved
  // provider state may still be payable from an old browser tab: fail closed.
  const attempts=await Promise.all(Object.entries(pending).map(async ([id,p])=>({p,remote:await rzp.fetchSubscription(id),id})));
  if(attempts.some(({p,remote,id})=>remote.id!==id||remote.plan_id!==p.razorpayPlanId))throw new HE(409,'An earlier checkout does not match. Contact support.');
  const open=attempts.filter(({remote})=>!(['cancelled','expired'].includes(remote.status)&&Number(remote.paid_count||0)===0));
  if(open.some(({remote})=>remote.status!=='created'||Number(remote.paid_count||0)!==0))throw new HE(409,'An earlier checkout may have a payment. Use Refresh status before paying again.');
  if(open.length>1)throw new HE(409,'Multiple earlier checkouts found. Contact support before paying again.');
  const retry=open[0];
  if(retry){
   const p=retry.p,requestedCoupon=b.couponCode?growth.codeOf(b.couponCode):'';
   if(p.tier!==tier||p.cycle!==cycle||(p.coupon?.code||'')!==requestedCoupon)throw new HE(409,'An unpaid checkout already exists. Reopen the same plan, billing cycle and coupon, or contact support before changing it.');
   if(p.coupon){if(Number(b.couponAmountPaise)!==p.coupon.amountPaise)throw new HE(409,'Coupon price changed. Apply the coupon again.');}
   const spec=billing.PLANS[tier];const oldPlan=await rzp.fetchPlan(p.razorpayPlanId);if(!validCheckoutPlan(oldPlan,tier,cycle,p.coupon?.amountPaise??(cycle==="annual"?spec.annualPaise:spec.monthlyPaise)))throw new HE(409,"An earlier checkout has a different price. Contact support before paying again.");await releaseCheckout(uid,attempt);return send(c.res,200,{ok:true,keyId:rzp.keyId,subscriptionId:retry.id,planId:p.razorpayPlanId,plan:tier,planName:spec.name,cycle,amountPaise:p.coupon?.amountPaise??(cycle==='annual'?spec.annualPaise:spec.monthlyPaise),currency:spec.currency,shortUrl:retry.remote.short_url||'',prefill:{name:p.name,email:p.email},...(p.coupon?{couponCode:p.coupon.code}:{})});
  }
  if(attempts.length>=25)throw new HE(409,'Too many unresolved checkouts. Contact support before paying again.');
  if(b.couponCode)return await subscribeCoupon(c,b,rzp,tier,cycle,name,email,attempt);
  const envPlanKey = `RAZORPAY_PLAN_${tier.toUpperCase()}_${cycle.toUpperCase()}`;
  const planCacheKey = tier==="studio"&&cycle==="monthly"?"studio_monthly_349900":`${tier}_${cycle}`;
  const bill = billing.ensureBillingState(db);
  const spec = billing.PLANS[tier];
  const amountPaise = cycle === 'annual' ? spec.annualPaise : spec.monthlyPaise;
  let rzpPlanId = (process.env[envPlanKey] || '').trim() || bill.razorpayPlans[planCacheKey] || '';
  if(rzpPlanId){
   let existing;try{existing=await rzp.fetchPlan(rzpPlanId);}catch(e){if(process.env[envPlanKey]||e.status!==400)throw e;rzpPlanId='';}
   if(rzpPlanId&&(!validCheckoutPlan(existing,tier,cycle,amountPaise)||existing.id!==rzpPlanId))throw new HE(409,'Payment plan price or billing cycle does not match. Contact support.');
  }
  if (!rzpPlanId) {
    const createdPlan = await rzp.createPlan({ tier, cycle });
    if (!validCheckoutPlan(createdPlan,tier,cycle,amountPaise)) throw new HE(502, 'Could not confirm Razorpay subscription plan price');
    rzpPlanId = createdPlan.id;
    await mutateDb(() => {
      billing.ensureBillingState(db).razorpayPlans[planCacheKey] = rzpPlanId;
    },{durable:true});
  }
  await markCheckoutSubmitted(uid,attempt,tier,rzpPlanId);
  let sub;try{sub=await rzp.createSubscription({planId:rzpPlanId,tier,cycle,name,email,checkoutAttempt:attempt});}
  catch(e){throw new HE(502,`Checkout could not be confirmed. Contact support before paying again. Reference: ${attempt}`);}
  if(!sub?.id||sub.plan_id!==rzpPlanId)throw new HE(502,`Checkout could not be confirmed. Contact support before paying again. Reference: ${attempt}`);

  await mutateDb(() => {
    const st=checkoutOwned(uid,attempt,'submitted');
    st.pending[sub.id] = { tier, cycle, razorpayPlanId: rzpPlanId, name, email, createdAt: now() };delete st.checkoutAttempt;
  },{durable:true});

  send(c.res, 200, {
    ok: true,
    keyId: rzp.keyId,
    subscriptionId: sub.id,
    planId: sub.plan_id || rzpPlanId,
    plan: tier,
    planName: spec.name,
    cycle,
    amountPaise,
    currency: spec.currency,
    shortUrl: sub.short_url || '',
    prefill: { name, email }
  });
  }finally{await releaseCheckout(uid,attempt).catch(e=>console.error('Checkout reservation cleanup failed:',safeErrorCode(e)));}
});

route('POST', '/api/billing/verify', { auth: 1, adminOnly: 1 }, async c => {
  const b=await jbody(c.req,2e4);
  const paymentId=clean(b.razorpay_payment_id,80),subscriptionId=clean(b.razorpay_subscription_id,80);
  const own=billing.ensureBillingState(billingAccount(c.s.uid));
  // Only verify against the subscription ID persisted by this studio's checkout.
  const ownId=own.subscriptionId===subscriptionId?own.subscriptionId:Object.keys(own.pending).find(id=>id===subscriptionId);
  if(!ownId)throw new HE(403,'This checkout does not belong to your studio.');
  if(!billing.verifyCheckoutSignature({paymentId,subscriptionId:ownId,signature:typeof b.razorpay_signature==='string'?b.razorpay_signature:'',keySecret:process.env.RAZORPAY_KEY_SECRET||''}))throw new HE(400,'Invalid Razorpay signature. If payment succeeded, use Refresh status before paying again.');
  if(own.subscriptionId===subscriptionId && billing.getEffectiveTier(billingAccount(c.s.uid))!=='free')return send(c.res,200,{ok:true,billing:billing.publicBillingSummary(billingAccount(c.s.uid)),entitlements:getPlanEnt(c.s.uid)});
  if(!own.pending[subscriptionId])throw new HE(403,'This checkout does not belong to your studio.');
  const rzp=rzpClient();
  let remote;try{remote=await rzp.fetchSubscription(subscriptionId)}catch(e){throw new HE(503,'Payment provider unavailable. Check your subscription status before retrying.')}
  const pending=own.pending[subscriptionId];
  if(!pending && own.subscriptionId===subscriptionId&&billing.getEffectiveTier(billingAccount(c.s.uid))!=='free')return send(c.res,200,{ok:true,billing:billing.publicBillingSummary(billingAccount(c.s.uid)),entitlements:getPlanEnt(c.s.uid)});
  if(!pending)throw new HE(409,'Checkout changed; refresh billing status.');
  if(remote.id!==subscriptionId||remote.plan_id!==pending.razorpayPlanId)throw new HE(409,'Subscription does not match the selected plan.');
  if(remote.status!=='active'||!Number.isFinite(Number(remote.current_end))||Number(remote.current_end)*1000<=now())throw new HE(409,'Payment is not active yet. Wait for confirmation and check billing status.');
  const activated=await activateConfirmedCheckout(c.s.uid,remote,paymentId,'checkout_verified',rzp);
  send(c.res,200,{ok:true,billing:activated.summary,entitlements:getPlanEnt(c.s.uid),previousCancellationPending:activated.previousCancellationPending});
});

// Shared activation path for signed callbacks and independently confirmed provider recovery.
async function activateConfirmedCheckout(uid,remote,paymentId,event,rzp){
  const subscriptionId=remote.id;
  let oldSubToCancel='';
  await mutateDb(()=>{
    const account=billingAccount(uid),st=billing.ensureBillingState(account),pend=st.pending[subscriptionId];
    if(st.subscriptionId===subscriptionId && billing.getEffectiveTier(account)!=='free')return billing.publicBillingSummary(account);
    if(!pend||pend.razorpayPlanId!==remote.plan_id)throw new HE(403,'Checkout no longer belongs to your studio.');
    if(remote.status!=='active'||!Number.isFinite(Number(remote.current_end))||!(Number(remote.current_end)*1000>now()))throw new HE(409,'Payment is not active yet.');
    const current=billing.getEffectiveTier(account);
    if(current!=='free'&&billing.PLAN_ORDER[pend.tier]<=billing.PLAN_ORDER[current])throw new HE(409,'Another paid subscription is already active. Contact support before paying again.');
    if(st.previousCancellationPending||['requested','review'].includes(st.cancellationRequest?.state))throw new HE(409,'Resolve the previous subscription cancellation first.');
    if(st.subscriptionId&&st.subscriptionId!==subscriptionId&&['active','authenticated'].includes(st.status)){oldSubToCancel=st.subscriptionId;st.previousCancellationPending=oldSubToCancel;}
    billing.applyRemoteSubscription(st,remote,{tier:pend.tier,cycle:pend.cycle,razorpayPlanId:pend.razorpayPlanId,paymentId,name:pend.name,email:pend.email});
    if(pend.coupon)growth.activate(db,uid,subscriptionId,now());
    delete st.pending[subscriptionId];
    billing.recordBillingHistory(st,{event,plan:st.plan,cycle:st.cycle,subscriptionId,paymentId,status:st.status});
    return billing.publicBillingSummary(account);
  },{durable:true});
  let previousCancellationPending=false;
  if(oldSubToCancel){try{await rzp.cancelSubscription(oldSubToCancel,{atCycleEnd:false});await mutateDb(()=>{const st=billing.ensureBillingState(billingAccount(uid));if(st.previousCancellationPending===oldSubToCancel)delete st.previousCancellationPending;},{durable:true});}catch(e){previousCancellationPending=true;}}
  return {summary:billing.publicBillingSummary(billingAccount(uid)),previousCancellationPending};
}

route('POST', '/api/billing/cancel', { auth: 1, adminOnly: 1 }, async c => {
  const me = getUser(c.s.uid || '');
  if (me && (me.planOverride === 'pro' || me.planOverride === 'studio')) {
    throw new HE(400, 'This account has a permanent complimentary plan and does not use a paid subscription.');
  }
  const b = await jbody(c.req, 1e4);
  const immediate = !!b.immediate;
  const mode=immediate?'revoke_now':'stop_now_keep_access';
  const rzp=rzpClient();
  if(!rzp.configured)throw new HE(503,'Payment provider is not configured; cancellation could not be confirmed.');
  // Persist the paid boundary and intent before making the irreversible provider call.
  const intent=await mutateDb(()=>{
    const account=billingAccount(c.s.uid),st=billing.ensureBillingState(account);
    billing.checkAndExpireSubscription(account);
    const subId=st.subscriptionId;
    if(!subId)throw new HE(400,'No active Razorpay subscription to cancel');
    const previous=st.cancellationRequest?.subscriptionId===subId?st.cancellationRequest:null;
    if(previous?.state==='confirmed'){
      if(immediate&&previous.mode!=='revoke_now')throw new HE(409,'Renewal is already cancelled. Paid access remains until expiry.');
      return {done:true};
    }
    if(previous?.attemptId&&now()-Number(previous.attemptAt)<30000)throw new HE(409,'Cancellation is being confirmed. Please wait and refresh.');
    if(previous?.mode&&previous.mode!==mode)throw new HE(409,'Resolve the earlier cancellation before changing its access policy.');
    const periodEnd=Number(st.currentEnd)||0;
    if(!immediate&&(!Number.isFinite(periodEnd)||(!previous&&periodEnd<=now())||!periodEnd))throw new HE(409,'No confirmed paid period remains. Refresh billing status or contact support.');
    const attemptId=crypto.randomUUID();
    st.cancellationRequest={subscriptionId:subId,periodEnd,requestedAt:previous?.requestedAt||now(),mode,state:'requested',attemptId,attemptAt:now()};
    return {subId,attemptId,periodEnd,planId:st.razorpayPlanId};
  },{durable:true});
  if(intent.done)return send(c.res,200,{ok:true,billing:billing.publicBillingSummary(billingAccount(c.s.uid)),entitlements:getPlanEnt(c.s.uid)});
  const {subId,attemptId}=intent;
  let remoteSub;
  try{
    try{await rzp.cancelSubscription(subId,{atCycleEnd:false});}
    catch(err){if(!/already cancelled/i.test(err.message||''))throw err;}
    // A successful HTTP response is not sufficient: independently check the provider.
    remoteSub=await rzp.fetchSubscription(subId);
    if(remoteSub?.id!==subId||remoteSub.status!=='cancelled'||(intent.planId&&remoteSub.plan_id!==intent.planId))throw new Error('Cancellation is not confirmed by Razorpay.');
  }catch(err){
    await mutateDb(()=>{
      const st=billing.ensureBillingState(billingAccount(c.s.uid)),req=st.cancellationRequest;
      if(st.subscriptionId===subId&&req?.attemptId===attemptId){
        if(req.state!=='confirmed')req.state='review';
        delete req.attemptId;delete req.attemptAt;
      }
    },{durable:true});
    throw new HE(502,'Cancellation could not be confirmed. Refresh status or retry cancellation before subscribing again.');
  }
  const summary=await mutateDb(()=>{
    const st=billing.ensureBillingState(billingAccount(c.s.uid)),req=st.cancellationRequest;
    if(st.subscriptionId!==subId||req?.attemptId!==attemptId)throw new HE(409,'Subscription changed; refresh and retry.');
    billing.applyRemoteSubscription(st,remoteSub,{tier:st.plan,cycle:st.cycle});
    delete req.attemptId;delete req.attemptAt;
    billing.recordBillingHistory(st,{event:immediate?'cancelled_immediately':'cancelled_at_cycle_end',plan:st.plan,cycle:st.cycle,subscriptionId:subId,periodEnd:st.currentEnd,status:st.status});
    return billing.publicBillingSummary(billingAccount(c.s.uid));
  },{durable:true});

  send(c.res, 200, { ok: true, billing: summary, entitlements: getPlanEnt(c.s && c.s.uid) });
});

route('POST', '/api/billing/sync', { auth: 1, adminOnly: 1 }, async c => {
  const st0 = billing.ensureBillingState(billingAccount(c.s.uid));
  if (!st0.subscriptionId && !Object.keys(st0.pending).length && st0.checkoutAttempt && st0.checkoutAttempt.phase!=='preparing')throw new HE(409,`An earlier checkout could not be confirmed. Contact support before paying again. Reference: ${st0.checkoutAttempt.id}`);
  if (!st0.subscriptionId && !Object.keys(st0.pending).length) return send(c.res, 200, { ok: true, billing: billing.publicBillingSummary(billingAccount(c.s.uid)), entitlements: getPlanEnt(c.s && c.s.uid) });
  if (!rl('bill_sync:'+c.s.uid,15,60000))throw new HE(429,'Too many billing refreshes. Please wait a minute.');
  const rzp = rzpClient();
  if (!rzp.configured) throw new HE(503, 'Razorpay keys are not configured');
  if(st0.previousCancellationPending){
    const old=st0.previousCancellationPending;
    try{await rzp.cancelSubscription(old,{atCycleEnd:false});}catch(e){if(!/already cancelled/i.test(e.message||''))throw new HE(502,'Previous subscription cancellation is still unconfirmed. Retry Refresh Billing or contact support.');}
    await mutateDb(()=>{const st=billing.ensureBillingState(billingAccount(c.s.uid));if(st.previousCancellationPending===old)delete st.previousCancellationPending;});
  }
  // A lost/invalid browser callback must not strand a genuine paid subscription.
  // Fetch only server-persisted IDs, never IDs or status supplied by the browser.
  const pendingEntries=Object.entries(st0.pending).filter(([id])=>id!==st0.subscriptionId);
  const checked=await Promise.all(pendingEntries.map(async ([id,p])=>{
    const remote=await rzp.fetchSubscription(id);
    if(remote.id!==id||remote.plan_id!==p.razorpayPlanId)throw new HE(409,'Pending subscription does not match the original checkout. Contact support.');
    return {remote,p};
  }));
  const paid=checked.filter(({remote})=>remote.status==='active'&&Number.isSafeInteger(Number(remote.paid_count))&&Number(remote.paid_count)>=1&&Number.isFinite(Number(remote.current_end))&&Number(remote.current_end)*1000>now());
  const current=billing.getEffectiveTier(billingAccount(c.s.uid));
  const eligible=paid.filter(({p})=>billing.PLAN_ORDER[p.tier]>billing.PLAN_ORDER[current]);
  if(eligible.length){
    if(eligible.some(({p})=>p.tier!==eligible[0].p.tier||p.cycle!==eligible[0].p.cycle||p.razorpayPlanId!==eligible[0].p.razorpayPlanId))throw new HE(409,'Multiple different paid checkouts found. Contact support before paying again.');
    eligible.sort((a,b)=>Number(a.p.createdAt)-Number(b.p.createdAt));
    const activated=await activateConfirmedCheckout(c.s.uid,eligible[0].remote,'','checkout_recovered',rzp);
    return send(c.res,200,{ok:true,billing:activated.summary,entitlements:getPlanEnt(c.s.uid),recovered:true,previousCancellationPending:activated.previousCancellationPending,duplicatePaidCheckouts:paid.length>1});
  }
  if(!st0.subscriptionId)return send(c.res,200,{ok:true,billing:billing.publicBillingSummary(billingAccount(c.s.uid)),entitlements:getPlanEnt(c.s.uid),duplicatePaidCheckouts:paid.length>0});
  const remoteSub = await rzp.fetchSubscription(st0.subscriptionId);
  const summary = await mutateDb(() => {
    const st = billing.ensureBillingState(billingAccount(c.s.uid));
    billing.checkAndExpireSubscription(billingAccount(c.s.uid));
    if(st.subscriptionId!==remoteSub.id)throw new HE(409,'Subscription changed; refresh and retry.');
    billing.applyRemoteSubscription(st, remoteSub, { tier: st.plan, cycle: st.cycle });
    return billing.publicBillingSummary(billingAccount(c.s.uid));
  });
  send(c.res, 200, { ok: true, billing: summary, entitlements: getPlanEnt(c.s && c.s.uid), duplicatePaidCheckouts:paid.length>0 });
});

route('POST', '/api/billing/webhook/?', {}, async c => {
  const rawBuf = await body(c.req, 256e3);
  const sig = String(c.req.headers['x-razorpay-signature'] || '');
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || '';
  if (!secret) throw new HE(503, 'Webhook secret not configured');
  if (!billing.verifyWebhookSignature({ rawBody: rawBuf, signature: sig, webhookSecret: secret })) {
    throw new HE(401, 'invalid webhook signature');
  }
  let payload;
  try { payload = JSON.parse(rawBuf.toString('utf8')); } catch (e) { throw new HE(400, 'invalid webhook JSON'); }
  const evt = String(payload.event || '');
  const sub = payload.payload && payload.payload.subscription && payload.payload.subscription.entity;
  const pay = payload.payload && payload.payload.payment && payload.payload.payment.entity;
  if(sub&&sub.id){
    await mutateDb(()=>{
      const owner=(db.users||[]).find(u=>{const st=billing.ensureBillingState(u);return st.subscriptionId===sub.id||!!st.pending[sub.id]});
      if(!owner)return;
      const st=billing.ensureBillingState(owner),pend=st.pending[sub.id];
      const eventId=clean(c.req.headers['x-razorpay-event-id'],120)||crypto.createHash('sha256').update(rawBuf).digest('hex');
      st.webhookIds=Array.isArray(st.webhookIds)?st.webhookIds:[];
      if(st.webhookIds.includes(eventId))return;
      // A pending checkout cannot displace another paid subscription merely on authentication.
      if(pend && st.subscriptionId!==sub.id && st.subscriptionId && getPlanEnt(owner.id).plan!=='free')return;
      if(pend && sub.plan_id && sub.plan_id!==pend.razorpayPlanId)return;
      if(pend?.coupon&&(sub.plan_id!==pend.razorpayPlanId||sub.status!=='active'||!(Number(sub.current_end)*1000>now())))return;
      if(pend && !['subscription.activated','subscription.charged'].includes(evt))return;
      const timestamp=Number(payload.created_at)||0;
      if(timestamp && st.lastWebhookAt && timestamp<st.lastWebhookAt)return;
      if(sub.id===st.subscriptionId&&['cancelled','halted','completed'].includes(st.status)&&!timestamp&&evt==='subscription.charged')return;
      billing.applyRemoteSubscription(st,sub,{tier:pend?.tier||st.plan,cycle:pend?.cycle||st.cycle,paymentId:pay?.id});
      if(['subscription.halted','subscription.completed'].includes(evt)&&!(st.cancellationRequest?.mode&&st.cancellationRequest?.state==='confirmed')){st.status=evt.split('.')[1];st.cancelAtCycleEnd=false;}
      if(evt==='payment.failed'){st.failedPaymentCount=(Number(st.failedPaymentCount)||0)+1;}
      if(timestamp)st.lastWebhookAt=timestamp;
      st.webhookIds.push(eventId);st.webhookIds=st.webhookIds.slice(-100);
      if(sub.status==='active'){if(pend?.coupon)growth.activate(db,owner.id,sub.id,now());delete st.pending[sub.id];}
      billing.recordBillingHistory(st,{event:evt||'webhook',plan:st.plan,cycle:st.cycle,subscriptionId:sub.id,paymentId:pay?.id||'',status:st.status});
      ownerControl.recordCharge(db,{evt,pay,sub,owner,at:now(),mode:ownerControl.paymentMode(process.env)});
    },{durable:true});
  } else if(evt==='refund.processed'){
    const refund=payload.payload?.refund?.entity;
    // Razorpay normally includes payment. If omitted, fetch it before matching.
    let refundPay=pay;if(!refundPay){if(!/^pay_[A-Za-z0-9]+$/.test(refund?.payment_id||''))throw new HE(400,'Invalid refund payment');try{refundPay=await rzpClient().request('GET','/payments/'+refund.payment_id);}catch(e){throw new HE(502,'Refund confirmation pending');}}
    if(refundPay?.order_id)await mutateDb(()=>{for(const user of db.users||[]){const o=Object.values(addonOrders(user)).find(o=>o.orderId===refundPay.order_id);if(o){addonRefund(user,o,refund,refundPay,now());break;}}},{durable:true});
  } else if(evt==='payment.captured'&&pay?.order_id){
    await mutateDb(()=>{for(const user of db.users||[]){const o=Object.values(addonOrders(user)).find(o=>o.orderId===pay.order_id);if(o){addonPayment(user,o,pay,now());break;}}},{durable:true});
  } else if(evt==='payment.failed'&&pay?.subscription_id){
    await mutateDb(()=>{
      const owner=(db.users||[]).find(u=>{const st=billing.ensureBillingState(u);return st.subscriptionId===pay.subscription_id||!!st.pending[pay.subscription_id]});
      if(!owner)return;
      const st=billing.ensureBillingState(owner),eventId=clean(c.req.headers['x-razorpay-event-id'],120)||crypto.createHash('sha256').update(rawBuf).digest('hex');
      st.webhookIds=Array.isArray(st.webhookIds)?st.webhookIds:[];if(st.webhookIds.includes(eventId))return;
      st.failedPaymentCount=(Number(st.failedPaymentCount)||0)+1;st.webhookIds.push(eventId);st.webhookIds=st.webhookIds.slice(-100);
      billing.recordBillingHistory(st,{event:'payment.failed',plan:st.plan,cycle:st.cycle,subscriptionId:pay.subscription_id,status:'failed'});
    },{durable:true});
  }
  send(c.res,200,{ok:true});
});

route('POST', '/api/analytics', {}, async c => {
  if (!rl('ana:' + ip(c.req), 120, 60e3)) return send(c.res, 200, { ok: true });
  const b = await jbody(c.req, 4e3).catch(() => ({}));
  const allowedEvents = new Set(['pageview','plan_free','open_plan_modal','plan_submit','plan_success','cta_click','guest_view','guest_match','guest_download']);
  const evName=allowedEvents.has(b.event)?b.event:'other';
  const rawPath=String(b.path||'/').split(/[?#]/)[0].replace(/\/+$/, '')||'/';
  const publicPaths=new Set(['/','/admin','/studio-app','/studio-app/install','/pricing','/privacy','/terms','/cookies','/support','/contact','/guest/privacy','/guest/terms','/guest/cookies','/guest/support','/live','/guest','/proof','/guest-event','/proof-event']);
  const pth=publicPaths.has(rawPath)?rawPath:/^\/(e|live)\//.test(rawPath)?'/guest-event':/^\/(proof|select)\//.test(rawPath)?'/proof-event':'/other';
  const day = new Date().toISOString().slice(0, 10);
  await mutateDb(() => {
    if (!db.analytics || typeof db.analytics !== 'object') db.analytics = {};
    if (!db.analytics[day]) db.analytics[day] = {};
    const key = evName + ':' + pth;
    db.analytics[day][key] = (db.analytics[day][key] || 0) + 1;
    const days = Object.keys(db.analytics).sort();
    while (days.length > 30) delete db.analytics[days.shift()];
  }).catch(() => {});
  send(c.res, 200, { ok: true });
});

/* ---------- camera connect wizard API ---------- */
const CONNECT_CLIENTS = new Map();
const genPairCode = () => {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', b = crypto.randomBytes(6);
  let s = '';
  for (let i = 0; i < 6; i++) s += A[b[i] % A.length];
  return 'BF-' + s.slice(0, 3) + '-' + s.slice(3);
};
function recordNewCameraPhoto(c,p){if(c.s.scope==='upload'&&c.s.tid)p.cameraTokenId=c.s.tid;recordCameraReceipt(c,p);}
function recordCameraReceipt(c, p, sourceOverride) {
  if(c.s.sftp){const token=(db.tokens||[]).find(t=>t.kind==='sftp'&&t.id===c.s.tid&&t.uid===c.s.uid&&t.eventId===p.eid);if(token){token.used=now();token.lastPhotoAt=now();}return;}
  const sess = db.connectSessions[String(c.req.headers['x-connect-session'] || '')];
  if (!sess || sess.uid !== (c.s.uid || '') || sess.eventId !== p.eid || (sess.uploaderTokenId&&sess.uploaderTokenId!==c.s.tid) || c.s.scope!=='upload' || sess.created < now() - 7200e3) return;
  if(sess.method==='sony-both'){
    const source=String(sourceOverride||p.src||'').toLowerCase();
    const kind=source==='sony-ftp'?'ftp':source==='sony-usb'?'folder':null;
    if(!kind)return;
    sess.receipts=sess.receipts||{};
    sess.receipts[kind]={photoId:p.id,receivedAt:now()};
    sess.state=sess.receipts.ftp&&sess.receipts.folder?'photo_received':'partial';
  }else sess.state = 'photo_received';
  sess.photoId=p.id;
  sess.photoUrl = '/api/photos/' + p.id + '/file';
  sess.receivedAt = now();
}
function pruneConnectSessions() {
  const cutoff = now() - 7200e3;
  for (const [k, v] of Object.entries(db.connectSessions || {})) {
    if (!v || v.created < cutoff) delete db.connectSessions[k];
  }
}
route('POST', '/api/connect/sessions', { auth: 1, adminOnly: 1 }, async c => {
  const b = await jbody(c.req, 1e4);
  if((b.method==='canon-wifi'&&(b.brand!=='canon'||!['r5','r6m2','m50m2'].includes(b.model)))||(b.method==='nikon-wifi'&&(b.brand!=='nikon'||!['z8','z9'].includes(b.model))))throw new HE(400,'Wireless tethering is not listed for this camera model.');
  if(b.method==='mobile-mtp'&&(!(IS_VERCEL?process.env.PC_MTP_ENABLED==='1':process.env.PC_MTP_ENABLED!=='0')||b.brand!=='mobile'||!b.eventId))throw new HE(400,'Mobile USB pilot is unavailable or no destination event was selected.');
  const id = 'cs_' + rid(6);
  const uid = c.s.uid || '';
  const eventId = clean(b.eventId, 32);
  const event = eventId && getEv(eventId);
  if (eventId && (!event || (event.ownerId || '') !== uid)) throw new HE(404, 'no such event');
  const sess = await mutateDb(() => {
    pruneConnectSessions();
    if(Object.values(db.connectSessions).filter(x=>x.uid===uid).length>=320)throw new HE(429,'Too many active setup sessions. Wait for old sessions to expire.');
    const s = {
      id,
      uid,
      pairCode: genPairCode(),
      eventId: eventId || null,
      address: 'Laptop LAN IPv4 (run ipconfig)',
      name: 'vowlens',
      folder: '/',
      brand: clean(b.brand, 32),
      model: clean(b.model, 40),
      method: clean(b.method, 32),
      state: 'waiting',
      photoUrl: null,
      created: now()
    };
    db.connectSessions[id] = s;
    return s;
  });
  send(c.res, 201, sess);
});
// Short-lived, single-use desktop pairing. No uploader credential enters the browser clipboard.
const desktopFolderMethods=new Set(['sony-desktop','sony-desktop-wifi','canon-itu2','canon-wifi','nikon-desktop','nikon-wifi','fuji-desktop','panasonic-desktop','card','mobile-mtp']);
// Direct SFTP credentials share the existing camera-token allowance. Disabled
// until a hosted gateway and at least one hardware-certified model are configured.
route('GET','/api/connect/sftp',{auth:1,adminOnly:1},c=>{
 const models=sftpAuth.models.map(m=>({...m,certified:sftpSettings.certified.has(m.id)&&sftpSettings.enabled}));
 const credentials=(db.tokens||[]).filter(t=>t.uid===c.s.uid&&t.kind==='sftp'&&sftpAuth.active(t,now())).map(t=>({id:t.id,username:t.username,model:t.model,eventId:t.eventId,expires:t.expires,lastPhotoAt:t.lastPhotoAt||null}));
 const events=db.events.filter(e=>e.ownerId===c.s.uid&&!e.revoked&&!cameraEventClosed(e)).map(e=>({id:e.id,name:e.name}));
 send(c.res,200,{enabled:sftpSettings.enabled,models,credentials,events},{'Cache-Control':'no-store'});
});
route('POST','/api/connect/sftp',{auth:1,adminOnly:1},async c=>{
 if(!sftpSettings.enabled)throw new HE(503,'Direct cloud SFTP is not available yet');
 if(!await authLimit('sftp-issue:'+c.s.uid,10,60000))throw new HE(429,'Too many camera setup requests');
 const b=await jbody(c.req,2000),model=String(b.model||''),eid=String(b.eventId||'');
 if(!sftpSettings.certified.has(model))throw new HE(400,'This camera has not been certified for direct cloud transfer');
 const password='vls_'+rid(24),username='pc_'+rid(10);
 const result=await mutateDb(()=>{
  pruneExpiredSftpTokens();const e=getEv(eid);if(!e||e.ownerId!==c.s.uid||e.revoked||cameraEventClosed(e))throw new HE(404,'Choose an open event');
  const tier=getPlanEnt(c.s.uid);if(activeUploadTokens(c.s.uid).length>=tier.features.maxUploaderTokens)throw new HE(409,'Camera token limit reached. Revoke an unused camera credential first.');
  const expires=Math.min(now()+24*3600000,e.retention?.expiresAt||Infinity),id=uniqueId(db.tokens,'t_',4);
  if(!Number.isSafeInteger(expires)||expires<=now())throw new HE(410,'Event expired');
  db.tokens.push({id,kind:'sftp',username,model,eventId:e.id,fn:'',label:'Direct SFTP '+model,h:sha(password),uid:c.s.uid,created:now(),used:0,expires});return {id,username,expires};
 },{durable:true});
 send(c.res,201,{...result,password,host:sftpSettings.host,port:sftpSettings.port,fingerprint:sftpSettings.fingerprint,folder:'/'},{'Cache-Control':'no-store'});
});
route('POST','/api/connect/sftp/auth',{auth:'u',adminOnly:1},async c=>{
 if(!c.s.sftp)throw new HE(403,'SFTP gateway credential required');
 const t=sftpTokenOf(c.req),b=await jbody(c.req,1000);if(!t||!sftpAuth.equal(t.username,b.username))throw new HE(401,'Invalid camera credentials');
 const ent=getPlanEnt(t.uid);send(c.res,200,{event:t.eventId,fn:t.fn,expires:t.expires,maxBytes:Math.min(25000000,ent.effectiveMaxUploadBytes||ent.features.maxUploadBytes),credentialId:t.id},{'Cache-Control':'no-store'});
});

/* Android wireless pilot: separate credentials; never grants dashboard access. */
route('GET','/api/connect/mobile',{auth:1,adminOnly:1},c=>{
 const enabled=mobileWirelessFor(c.s.uid),events=enabled?db.events.filter(e=>e.ownerId===c.s.uid&&!e.revoked&&!cameraEventClosed(e)).map(e=>({id:e.id,name:e.name})):[];
 send(c.res,200,{enabled,events},{'Cache-Control':'no-store'});
});
route('POST','/api/connect/mobile/pair',{auth:1,adminOnly:1},async c=>{
 if(!mobileWirelessFor(c.s.uid))throw new HE(503,'Mobile wireless pilot disabled or unavailable for this account');
 if(!await authLimit('mobile-pair:'+c.s.uid,10,60000))throw new HE(429,'Too many pairing requests');
 const b=await jbody(c.req,1000),code=rid(32),id='cs_'+rid(12);
 const result=await mutateDb(()=>{
  pruneConnectSessions();pruneExpiredSftpTokens();
  const e=getEv(String(b.eventId||''));if(!e||e.ownerId!==c.s.uid||e.revoked||cameraEventClosed(e))throw new HE(404,'Choose an open event');
  assertUploadOpen(e);
  const fn=String(b.function||'');if(fn&&fnOf(e,fn)!==fn)throw new HE(400,'Choose a valid event function');
  if(activeUploadTokens(c.s.uid).length>=getPlanEnt(c.s.uid).features.maxUploaderTokens)throw new HE(409,'Camera token limit reached');
  if(Object.values(db.connectSessions).filter(x=>x.uid===c.s.uid).length>=320)throw new HE(429,'Too many active setup sessions');
  const created=now(),expires=created+90000;
  db.connectSessions[id]={id,uid:c.s.uid,eventId:e.id,method:'mobile-wireless',created,mobilePairing:{hash:sha(code),expires,fn,sv:c.s.sv||null,sid:c.s.sid||null}};
  return {pairing:id+':'+code,expires};
 },{durable:true});send(c.res,201,result,{'Cache-Control':'no-store'});
});
route('POST','/api/connect/mobile/redeem',{adminOnly:1},async c=>{
 if(!mobileWirelessEnabled)throw new HE(503,'Mobile wireless pilot disabled');
 if(!await authLimit('mobile-redeem:'+ip(c.req),30,60000))throw new HE(429,'Too many pairing attempts');
 const b=await jbody(c.req,1000),parsed=/^(cs_[a-f0-9]{24}):([a-f0-9]{64})$/.exec(String(b.pairing||''));
 if(!parsed)throw new HE(400,'Invalid pairing');
 const result=await mutateDb(()=>{
  const session=db.connectSessions?.[parsed[1]],pair=session?.mobilePairing,e=session&&getEv(session.eventId),u=session&&getUser(session.uid);
  if(!session||session.method!=='mobile-wireless'||!pair||pair.expires<=now()||pair.hash!==sha(parsed[2])||!u||!mobileWirelessFor(session.uid)||(pair.sv&&(u.sv||1)!==pair.sv)||(pair.sid&&u.revokedSessions?.[pair.sid])||!e||e.ownerId!==session.uid||e.revoked||cameraEventClosed(e)||pair.fn&&fnOf(e,pair.fn)!==pair.fn)throw new HE(404,'Pairing expired, used or unavailable');
  assertUploadOpen(e);pruneExpiredSftpTokens();const ent=getPlanEnt(session.uid);
  if(activeUploadTokens(session.uid).length>=ent.features.maxUploaderTokens)throw new HE(409,'Camera token limit reached');
  const token='vlm_'+rid(24),expires=Math.min(now()+24*3600000,e.retention?.expiresAt||Infinity);
  db.tokens.push({id:uniqueId(db.tokens,'t_',4),kind:'mobile',label:'PicCatchy Android Connect',h:sha(token),uid:session.uid,created:now(),used:0,expires,eventId:e.id,fn:pair.fn,device:{brand:'mobile',model:'Android',method:'mobile-wireless',eventId:e.id}});
  delete session.mobilePairing;
  return {token,event:e.id,eventName:e.name,function:pair.fn,expires,maxBytes:Math.min(25000000,ent.features.maxUploadBytes)};
 },{durable:true});send(c.res,200,result,{'Cache-Control':'no-store'});
});
route('POST','/api/connect/sessions/:id/pairing',{auth:1,adminOnly:1},async c=>{
  if(!await authLimit('desktop-pair:'+c.s.uid,20,60000))throw new HE(429,'Too many pairing requests; try again shortly');
  const b=await jbody(c.req,1000),code=rid(32),issued=now();
  const result=await mutateDb(()=>{
    const session=db.connectSessions?.[c.p.id],e=session&&getEv(session.eventId);
    if(!session||session.uid!==c.s.uid||session.created<now()-7200e3||!e||e.ownerId!==c.s.uid)throw new HE(404,'Camera setup expired or event unavailable');
    if(session.method==='mobile-mtp'&&!(IS_VERCEL?process.env.PC_MTP_ENABLED==='1':process.env.PC_MTP_ENABLED!=='0'))throw new HE(403,'Mobile USB pilot is unavailable');
    if(!desktopFolderMethods.has(session.method))throw new HE(400,'Use the FTP command for this transfer method');
    assertUploadOpen(e);if(e.revoked||e.status==='Ended')throw new HE(409,'Choose an open event');
    const fn=String(b.function||'');if(fn&&fnOf(e,fn)!==fn)throw new HE(400,'Choose a valid event function');
    session.desktopPairing={hash:sha(code),expires:issued+90000,fn,sv:c.s.sv||null,sid:c.s.sid||null};
    return {code,session:session.id,studio:c.s.uid,issued};
  },{durable:true});
  send(c.res,201,result,{'Cache-Control':'no-store'});
});
route('POST','/api/connect/sessions/:id/redeem',{adminOnly:1},async c=>{
  if(!await authLimit('desktop-redeem:'+ip(c.req),30,60000))throw new HE(429,'Too many pairing attempts; try again shortly');
  const b=await jbody(c.req,2000),code=String(b.code||''),candidate=String(b.token||'');
  if(!/^[a-f0-9]{64}$/.test(code)||candidate.length>100)throw new HE(400,'Invalid pairing');
  const result=await mutateDb(()=>{
    const session=db.connectSessions?.[c.p.id],pair=session?.desktopPairing,e=session&&getEv(session.eventId),u=session&&getUser(session.uid);
    if(!pair||pair.expires<=now()||session.created<now()-7200e3||pair.hash!==sha(code)||!u||u.ownerSuspended||(pair.sv&&(u.sv||1)!==pair.sv)||(pair.sid&&u.revokedSessions?.[pair.sid])||!e||e.ownerId!==session.uid||!desktopFolderMethods.has(session.method)||(session.method==='mobile-mtp'&&!(IS_VERCEL?process.env.PC_MTP_ENABLED==='1':process.env.PC_MTP_ENABLED!=='0')))throw new HE(404,'Pairing expired, already used, or unavailable. Copy a new pairing.');
    assertUploadOpen(e);if(e.revoked||e.status==='Ended'||(pair.fn&&fnOf(e,pair.fn)!==pair.fn))throw new HE(409,'The event or function changed. Create a new pairing.');
    pruneExpiredSftpTokens();const ent=getPlanEnt(session.uid),allowed=activeUploadTokens(session.uid),existing=candidate&&allowed.slice(0,ent.features.maxUploaderTokens).find(t=>t.kind!=='sftp'&&t.kind!=='mobile'&&t.h===sha(candidate));
    let token=candidate,deviceToken=existing;
    if(!existing){if(allowed.length>=ent.features.maxUploaderTokens)throw new HE(409,'Camera token limit reached. Use your existing token in Connect or revoke an unused token in Settings, then copy a new pairing.');token='vlu_'+rid(20);deviceToken={id:uniqueId(db.tokens,'t_',4),label:'PicCatchy Connect',h:sha(token),created:now(),used:0,uid:session.uid,email:u.email||''};db.tokens.push(deviceToken);}
    deviceToken.device={brand:session.brand,model:session.model,method:session.method,eventId:e.id};session.uploaderTokenId=deviceToken.id;
    delete session.desktopPairing;
    return {token,studio:session.uid,event:e.id,eventName:e.name,function:pair.fn,session:session.id,brand:session.brand,model:session.model,method:session.method};
  },{durable:true});
  send(c.res,200,result,{'Cache-Control':'no-store'});
});
// A startup receipt comes from the actual token-authenticated laptop uploader.
route('POST', '/api/connect/sessions/:id/checkin', { auth: 'u', adminOnly: 1 }, async c => {
  if(c.s.scope!=='upload')throw new HE(403,'camera uploader token required');
  const b=await jbody(c.req,1000);
  await mutateDb(()=>{const s=db.connectSessions?.[c.p.id];if(!s||s.uid!==c.s.uid||s.eventId!==b.eventId||(s.uploaderTokenId&&s.uploaderTokenId!==c.s.tid)||s.created<now()-7200e3)throw new HE(404,'camera session expired or wrong event');s.uploaderAt=now();});
  send(c.res,200,{ok:true});
});
function cameraDiagnostics(s){
  const e=getEv(s.eventId),p=s.photoId&&db.photos.find(x=>x.id===s.photoId&&x.eid===s.eventId);
  return {server:true,event:!!e,uploaderAt:s.uploaderAt||0,transfer:s.state==='photo_received',processing:!!(p&&p.t&&p.w&&Array.isArray(p.faces)),eventLive:!!(e&&e.status==='Live'&&!e.revoked&&!retention.expired(e,now())),eligible:!!(p&&!p.priv&&!p.blocked&&Array.isArray(p.faces)&&p.faces.length),storage:p?.storage||null};
}
route('GET', '/api/connect/sessions/:id', { auth: 1, adminOnly: 1 }, c => {
  const uid = c.s.uid || '';
  const s = db.connectSessions && db.connectSessions[c.p.id];
  if (!s || (s.uid || '') !== uid || s.created < now() - 7200e3) throw new HE(404, 'camera session expired or not found');
  const missing=s.state==='photo_received'&&s.photoId&&!db.photos.some(p=>p.id===s.photoId&&p.eid===s.eventId);
  const diagnostics=cameraDiagnostics(s);if(missing)diagnostics.transfer=false;
  send(c.res, 200, { id: s.id, state: missing?'waiting':s.state, photoUrl: missing?null:s.photoUrl, receipts:missing?{}:s.receipts||{}, diagnostics, expiresAt:s.created+7200e3 });
});
route('GET', '/api/connect/sessions/:id/stream', { auth: 1, adminOnly: 1 }, c => {
  const uid = c.s.uid || '';
  const s = db.connectSessions && db.connectSessions[c.p.id];
  if (!s || (s.uid || '') !== uid || s.created < now()-7200e3) throw new HE(404, 'camera session expired or not found');
  c.res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...SEC
  });
  c.res.write(`data: ${JSON.stringify({ state: s.state, photoUrl: s.photoUrl })}\n\n`);
  if (IS_VERCEL) { c.res.end(); return; }
  if (!CONNECT_CLIENTS.has(s.id)) CONNECT_CLIENTS.set(s.id, new Set());
  CONNECT_CLIENTS.get(s.id).add(c.res);
  c.req.on('close', () => { const set = CONNECT_CLIENTS.get(s.id); if (set) set.delete(c.res); });
});
function pushConnectClients(sid, payloadObj) {
  const set = CONNECT_CLIENTS.get(sid);
  if (!set) return;
  const payload = JSON.stringify(payloadObj);
  for (const cl of set) {
    try { cl.write(`data: ${payload}\n\n`); } catch (_) { set.delete(cl); }
  }
}
route('POST', '/api/connect/sessions/:id/simulate', { auth: 1, adminOnly: 1 }, async c => {
  const uid = c.s.uid || '';
  const s = await mutateDb(() => {
    const sess = db.connectSessions && db.connectSessions[c.p.id];
    if (!sess || (sess.uid || '') !== uid || sess.created < now()-7200e3) throw new HE(404, 'camera session expired or not found');
    const recent = db.photos.slice().reverse().find(p => p.t && p.eid === sess.eventId);
    if (sess.state === 'photo_received' || sess.state === 'partial') return sess;
    sess.state = 'simulated';
    sess.photoUrl = recent ? `/api/photos/${recent.id}/thumb` : 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300"><rect width="400" height="300" fill="%232b274c"/><text x="50%25" y="50%25" dominant-baseline="middle" text-anchor="middle" fill="%23b6abf5" font-family="sans-serif" font-size="20">Test Photo Received %E2%9C%93</text></svg>';
    return sess;
  });
  pushConnectClients(s.id, { state: s.state, photoUrl: s.photoUrl });
  send(c.res, 200, { ok: true, state: s.state, photoUrl: s.photoUrl });
});
route('POST', '/api/connect/sessions/:id/photo', { auth: 1, adminOnly: 1 }, async c => {
  const uid = c.s.uid || '';
  if (!db.connectSessions || !db.connectSessions[c.p.id] || (db.connectSessions[c.p.id].uid || '') !== uid || db.connectSessions[c.p.id].created < now()-7200e3) throw new HE(404, 'camera session expired or not found');
  if(db.connectSessions[c.p.id].eventId)assertRetentionOpen(getEv(db.connectSessions[c.p.id].eventId));
  if (['photo_received','partial'].includes(db.connectSessions[c.p.id].state)) throw new HE(409,'A real camera receipt already exists; simulated photos cannot replace it.');
  const buf = await body(c.req, 25e6);
  const mt = mimeOf(buf);
  if (!mt) throw new HE(415, 'JPEG, PNG or WebP only');
  const ts = now();
  const fname = 'connect_' + c.p.id + '_' + ts + '.jpg';
  if (s3Store && getPlanEnt(uid).features.r2FullRes) await s3Store.put(fname, buf);
  else if(IS_VERCEL) throw new HE(503,'Demo photos require storage on the laptop or configured paid shared storage.');
  else await fs.promises.writeFile(path.join(PH, fname), buf);
  const s = await mutateDb(() => {
    const sess = db.connectSessions && db.connectSessions[c.p.id];
    if (!sess || sess.uid !== uid || sess.created < now()-7200e3) throw new HE(404, 'camera session expired or not found');
    if(sess.eventId)assertRetentionOpen(getEv(sess.eventId));
    if (['photo_received','partial'].includes(sess.state)) throw new HE(409,'A real camera receipt already exists; simulated photos cannot replace it.');
    sess.state = 'simulated';
    sess.photoUrl = `/api/connect/sessions/${sess.id}/photo?ts=${ts}`;
    sess.photos = sess.photos || [];
    sess.photos.push({ id: fname, url: sess.photoUrl, size: buf.length, mime: mt, receivedAt: ts });
    if (sess.photos.length > 50) sess.photos = sess.photos.slice(-50);
    return sess;
  });
  pushConnectClients(s.id, { state: s.state, photoUrl: s.photoUrl, photos: s.photos });
  send(c.res, 200, { ok: true, state: s.state, photoUrl: s.photoUrl, photoId: fname });
});
route('GET', '/api/connect/sessions/:id/photo', { auth: 1, adminOnly: 1 }, async c => {
  const uid = c.s.uid || '';
  if (!db.connectSessions || !db.connectSessions[c.p.id] || (db.connectSessions[c.p.id].uid || '') !== uid || db.connectSessions[c.p.id].created < now()-7200e3) throw new HE(404, 'camera session expired or not found');
  const sess = db.connectSessions[c.p.id];
  if(sess.eventId)assertRetentionOpen(getEv(sess.eventId));
  const ts = c.q.get('ts');
  if (ts && !/^\d{13}$/.test(ts)) throw new HE(400, 'invalid timestamp');
  const fname = ts ? `connect_${c.p.id}_${ts}.jpg` : (sess.photos && sess.photos[sess.photos.length - 1] ? sess.photos[sess.photos.length - 1].id : `test_${c.p.id}.jpg`);
  if (!(sess.photos || []).some(p => p.id === fname)) throw new HE(404, 'no such test photo');
  /* local disk */
  const fp = path.join(PH, fname);
  if (fs.existsSync(fp)) {
    c.res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache', ...SEC });
    fs.createReadStream(fp).pipe(c.res);
    return;
  }
  /* S3 / R2 */
  if (s3Store) {
    const obj = await s3Store.open(fname).catch(() => null);
    if (obj && obj.stream) {
      c.res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache', ...SEC });
      obj.stream.pipe(c.res);
      return;
    }
  }
  /* Vercel KV */
  if (kvStore) {
    const buf = await kvStore.getBlob(fname).catch(() => null);
    if (buf) {
      c.res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'no-cache', ...SEC });
      c.res.end(buf);
      return;
    }
  }
  throw new HE(404, 'photo not found');
});

/* ---------- public guest API ---------- */
const live = e => e && e.status === 'Live' && !e.revoked && !retention.expired(e,now());
async function refreshGuestPolicy(){if(!process.env.DATABASE_URL)return;try{await refreshForRequest();if(!kvStore)throw Error('Database unavailable');}catch{throw new HE(503,'Photo permissions could not be verified; retry shortly');}}
function uniqueGuestEvent(token){const matches=guestTokenIndex.group(token);return matches.length===1&&matches[0].token===token&&!matches[0].revoked?matches[0]:null;}
function guestEv(c) {
  const e=uniqueGuestEvent(c.p.t);
  if (!e) throw new HE(404, 'this link is not valid');
  assertRetentionOpen(e);
  if (!live(e)) throw new HE(410, 'this event is not live');
  return e;
}
// Historic catalog counters are preserved; PostgreSQL increments are independent.
async function recordGuestCounts(c, delta) {
  if (kvStore) {
    const e = guestEv(c);
    await kvStore.bumpGuestCounts(e.id, delta);
    return guestEv(c);
  }
  return mutateDb(() => {
    const e = guestEv(c);
    for (const k of guestStatKeys) e.stats[k] = (Number(e.stats[k])||0) + (delta[k]||0);
    return e;
  });
}
route('GET', '/api/e/:t', { guestOnly: 1 }, c => {
  const e = guestEv(c);
  const ent = getPlanEnt(e.ownerId);
  const rawCt = (e.guest && e.guest.contact) || {};
  const contact = ent.features.socialContactCard ? {...rawCt,website:contactWebsite(rawCt.website)} : { name: rawCt.name || '', phone: rawCt.phone || '', email: rawCt.email || '', whatsapp: '', instagram: '', website: '' };
  const ownerU = getUser((e.ownerId || ''));
  const ownerSettings = ownerU ? ownerU.settings : {};
  send(c.res, 200, {
    name: e.guest.name || e.name,
    date: e.guest.date,
    multi: !!e.multi,
    fns: (e.multi && Array.isArray(e.fns)) ? e.fns : [],
    contact,
    watermark: !!(e.guest.watermark && ent.features.watermark),
    downloadQuality: e.guest.downloadQuality==='compressed'?'compressed':'original',
    whiteLabel: !!(ent.features.whiteLabel && (e.guest.whiteLabel || !!(ownerSettings && ownerSettings.whiteLabel))),
    studioName: rawCt.name || (ownerSettings && ownerSettings.name) || ''
  });
});
// Consent-only page views; no identifiers or selfies are retained.
route('POST','/api/e/:t/visit',{guestOnly:1},async c=>{
  const e=guestEv(c),b=await jbody(c.req,1000);
  if(b.consent!==true)throw new HE(400,'Analytics consent required');
  if(!await authLimit('event-visit:'+e.id+':'+ip(c.req),600,60000,true))throw new HE(429,'Too many requests');
  await mutateDb(()=>{const ev=guestEv(c);ev.stats ||= {};ev.stats.visits=(Number(ev.stats.visits)||0)+1;},{durable:true});
  send(c.res,200,{ok:true});
});
route('GET', '/api/e/:t/rev', { guestOnly: 1 }, c => {
  const e = guestEv(c);
  if (!rl('v:' + ip(c.req), 6000, 60e3)) throw new HE(429, 'slow down');
  send(c.res, 200, { rev: e.rev || 0 });
});
// One event-scoped capability covers all matched IDs; only a bounded page
// of metadata is returned. Every subsequent read still checks privacy.
function matchPage(e,ticket,k,offset=0,limit=300){
  const {items,...page}=ticketIdPage(ticket.ids,offset,limit);
  const photos=items.map(getPh).filter(p=>p&&p.eid===e.id&&!p.priv&&!p.blocked).map(p=>({id:p.id,name:p.name,fn:p.fn||'',size:p.size,thumb:`/api/e/${e.token}/p/${p.id}?k=${k}&s=t`,view:`/api/e/${e.token}/p/${p.id}?k=${k}&s=w`,full:`/api/e/${e.token}/p/${p.id}?k=${k}&s=f`}));
  return {photos,previewExpiresAt:ticket.exp,...page};
}
route('POST', '/api/e/:t/match', { guestOnly: 1 }, async c => {
  const e0 = guestEv(c), matchedRev=e0.rev||0;
  if (!rl('m:' + ip(c.req) + e0.id, 3000, 600e3) || !rl('mg:' + ip(c.req), GUEST_MATCH_IP_PER_MIN, 60e3)) throw new HE(429, 'please wait a little before trying again');
  // Opt in after measuring the shared database's write headroom. The same
  // hashed, atomic PostgreSQL window already protects authentication.
  if(process.env.GUEST_DISTRIBUTED_LIMITS==='1'&&kvStore&&!await authLimit('guest-match:'+ip(c.req),GUEST_MATCH_IP_PER_MIN,60000,true))throw new HE(429,'please wait a little before trying again');
  const b = await jbody(c.req, 5e4), d = b.d;
  if (!Array.isArray(d) || d.length !== 128 || !d.every(Number.isFinite)) throw new HE(400, 'bad face code');
  const TH = ({ strict: .48, balanced: .55, lenient: .62 })[e0.guest.strictness] || .55, T2 = TH * TH;
  const fns = (e0.multi && Array.isArray(e0.fns)) ? e0.fns : [];
  const wantFn = fns.includes(clean(b.fn, 40)) ? clean(b.fn, 40) : '';
  const best=bestFaceMatches(FI.get(e0.id)||[],d,T2,pid=>{const p=getPh(pid);return p&&p.eid===e0.id&&!p.priv&&!p.blocked?p:null;});
  let allIds = [...best.entries()].sort((a,b2)=>a[1].score-b2[1].score).map(x=>x[0]);
  let unavailable=0;
  if(PG_PHOTOS&&IS_VERCEL&&kvStore&&allIds.length){
    const keys=await kvStore.hasBlobs(allIds);
    const available=allIds.filter(id=>keys.has(id)||(!!s3Store&&best.get(id).photo.storage==='s3'));
    unavailable=allIds.length-available.length;
    if(!available.length)throw new HE(503,'Photos matched, but the photographer still needs to sync the files. Please ask the event team to sync or re-upload the photos.');
    allIds=available;
  }
  const ids = wantFn ? allIds.filter(id => (best.get(id).photo.fn || '') === wantFn) : allIds;
  // Compare against the previous event-scoped capability, not just the first
  // loaded page. A missing/expired capability must not produce false alerts.
  let previous=null;
  if(typeof b.previousK==='string'&&b.previousK){try{previous=await checkTicket(e0,b.previousK);}catch(err){if(!(err instanceof HE)||err.c!==403)throw err;}}
  const newMatches=previous?ids.reduce((n,id)=>n+Number(!previous.ids.has(id)),0):null;
  const fnCounts = Object.create(null);
  for (const fn of fns) fnCounts[fn] = 0;
  for (const id of allIds) { const p = best.get(id).photo; if (p.fn && fnCounts[p.fn] !== undefined) fnCounts[p.fn]++; }
  const e = await recordGuestCounts(c, { searches: 1, matches: ids.length ? 1 : 0 });
  broadcastFlow({ type: 'scan', eid: e.id, message: 'Guest scanned QR and searched face' });
  if (ids.length) broadcastFlow({ type: 'matched', eid: e.id, count: ids.length, message: `${ids.length} photo${ids.length === 1 ? '' : 's'} matched for guest` });
  if (!ids.length) return send(c.res, 200, { photos: [], rev: matchedRev, fn: wantFn, total: allIds.length, matchedTotal:0,offset:0,nextOffset:null,fnCounts,newMatches,newIds:[] });
  const k = rid(16), exp = Math.min(now() + 8 * 3600e3,e.retention?.expiresAt||Infinity), ticket={t:e.token,ids:new Set(ids),exp};
  if (kvStore) await kvStore.putGuestTicket('tk_' + k, Buffer.from(JSON.stringify({ t: e.token, ids, exp }), 'utf8'));
  rememberTicket(k,ticket);
  const page=matchPage(e,ticket,k,b.offset,b.pageSize);
  send(c.res, 200, {
    k,
    rev: matchedRev,
    fn: wantFn,
    total: allIds.length,
    unavailable,
    fnCounts,
    ...page,
    newMatches,
    newIds:previous?page.photos.filter(p=>!previous.ids.has(p.id)).map(p=>p.id):[]
  });
});

async function checkTicket(e, k, id) {
  const key = String(k || '');
  if (!/^[a-f0-9]{32}$/.test(key)) throw new HE(403, 'your session expired. Please scan again');
  let t = TK.get(key);
  if (!t && kvStore) {
    t=await ticketFlight(key,async()=>{
      const raw=await kvStore.getGuestTicket('tk_'+key);if(!raw)return null;
      try{
        const parsed=JSON.parse(raw.toString('utf8'));
        if(typeof parsed.t!=='string'||!Array.isArray(parsed.ids)||!parsed.ids.every(id=>typeof id==='string')||!Number.isFinite(parsed.exp)||parsed.exp<now())return null;
        const ticket={t:parsed.t,ids:new Set(parsed.ids),exp:parsed.exp};rememberTicket(key,ticket);return ticket;
      }catch{return null;}
    });
  }
  if (!t || t.t !== e.token || t.exp < now() || (id && !t.ids.has(id))) {
    throw new HE(403, 'your session expired. Please scan again');
  }
  return t;
}

route('POST','/api/e/:t/page',{guestOnly:1},async c=>{
  const e=guestEv(c);if(!rl('page:'+ip(c.req),3000,60000))throw new HE(429,'please wait before loading more photos');
  const b=await jbody(c.req,2000),t=await checkTicket(e,b.k);
  send(c.res,200,matchPage(guestEv(c),t,b.k,b.offset,b.pageSize));
});

route('GET', '/api/e/:t/p/:pid', { guestOnly: 1 }, async c => {
  const e = guestEv(c);
  await checkTicket(e, c.q.get('k'), c.p.pid);
  const p = getPh(c.p.pid);
  if (!p || p.eid !== e.id || p.priv || p.blocked) throw new HE(404, 'photo not available');
  const sz = c.q.get('s'), full = sz === 'f', dl = full && c.q.get('dl') === '1', quality=e.guest.downloadQuality==='compressed'||c.q.get('quality')==='compressed'?'compressed':'original';
  if(quality==='compressed'&&full&&!p.w&&!guestWatermark(e))throw new HE(503,'Compressed photo is still processing; retry shortly');
  if (dl) {
    await recordGuestCounts(c, { single: 1 });
    broadcastFlow({ type: 'downloaded', eid: e.id, kind: 'single', photo: p.name, message: `Guest downloaded ${p.name}` });
  }
  const mark=guestWatermark(e);
  const guard=async()=>{await refreshGuestPolicy();const current=guestEv(c),latest=getPh(p.id);if(current.id!==e.id||!latest||latest.eid!==e.id||latest.priv||latest.blocked)throw new HE(404,'Photo is no longer available');if(guestWatermark(current)!==mark||(current.guest.downloadQuality==='compressed'||c.q.get('quality')==='compressed'?'compressed':'original')!==quality)throw new HE(409,'Download settings changed; refresh and retry');};
  await servePhoto(c, p, full ? 'file' : sz === 'w' ? 'web' : 'thumb', 'PicCatchy_' + p.name, dl, quality,mark,guard,!full);
});

route('POST', '/api/e/:t/report', { guestOnly: 1 }, async c => {
  const e0 = guestEv(c);
  if (!rl('r:' + ip(c.req), 120, 3600e3)) throw new HE(429, 'too many reports');
  const b = await jbody(c.req, 1e4);
  await checkTicket(e0, b.k, b.id);
  await mutateDb(() => {
    const e = guestEv(c);
    const p = getPh(b.id);
    if (!p || p.eid !== e.id) throw new HE(404, 'no such photo');
    if (!db.reports.some(r => r.pid === p.id && r.status === 'Open' && r.type === b.type)) {
      db.reports.push({ id: 'r_' + rid(5), eid: e.id, pid: p.id, type: b.type === 'remove' ? 'Remove my photo' : "This isn't me", status: 'Open', created: now() });
    }
  });
  send(c.res, 200, { ok: true });
});

route('POST', '/api/e/:t/zip', { guestOnly: 1 }, async c => {
  const e0 = guestEv(c);
  const b = await jbody(c.req, 2e4);
  await checkTicket(e0, b.k);
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(String))] : [];
  if (ids.length > 300) throw new HE(413, 'Select at most 300 photos per ZIP download.');
  const files = [],mark=guestWatermark(e0),quality=e0.guest.downloadQuality==='compressed'||b.quality==='compressed'?'compressed':'original';
  if(mark&&ids.length>8)throw new HE(413,'For watermarked ZIPs select at most 8 photos per batch.');
  if(mark&&activeMarkedZips>=1)throw new HE(503,'Watermarked download queue is busy; please retry shortly.',{retryAfter:3});
  if(mark)activeMarkedZips++;
  try{
  for (const id of ids) {
    await checkTicket(e0, b.k, id);
    const p = getPh(id);
    if (!p || p.eid !== e0.id || p.priv || p.blocked) throw new HE(409, 'Some selected photos are no longer available. Refresh and try again.');
    const useW = quality === 'compressed' && p.w;
    if(quality==='compressed'&&!useW&&!mark)throw new HE(503,'Compressed photos are still processing; retry shortly');
    const keyName = p.id + (useW ? '.w' : '');
    const name=String(files.length + 1).padStart(3,'0')+'_'+p.name.replace(/[^\w.\- ]/g,'_');
    if(mark){const buf=await markedPhoto(p,keyName,mark,quality==='compressed'?1600:0);if(files.reduce((n,f)=>n+f.size,0)+buf.length>64*1024*1024)throw new HE(413,'Watermarked ZIP exceeds batch size; select fewer photos.');files.push({name:jpegName(name),buffer:buf,size:buf.length});}
    else files.push({name:useW?jpegName(name):name,path:path.join(PH,keyName),s3Key:keyName,size:p.size,storage:p.storage,noOriginalFallback:quality==='compressed'});
  }
  if (!files.length) throw new HE(400, 'no photos selected');
  await recordGuestCounts(c, { zip: 1 });
  broadcastFlow({ type: 'downloaded', eid: e0.id, kind: 'zip', count: files.length, message: `Guest downloaded ZIP (${files.length} photos)` });
  await zipTo(c.res,files,undefined,()=>{const e=guestEv(c);if(e.id!==e0.id||guestWatermark(e)!==mark||(e.guest.downloadQuality==='compressed'||b.quality==='compressed'?'compressed':'original')!==quality||ids.some(id=>{const p=getPh(id);return !p||p.eid!==e.id||p.priv||p.blocked;}))throw new HE(409,'Photos are no longer available');},refreshGuestPolicy);
  }finally{if(mark)activeMarkedZips--;}
});

/* Guest feedback submission */
route('POST', '/api/e/:t/feedback', { guestOnly: 1 }, async c => {
  const e0 = uniqueGuestEvent(c.p.t);
  if (!e0) throw new HE(404, 'event not found');
  if (e0.status === 'Draft') throw new HE(404, 'event is not published');
  if (!await authLimit('fb:' + ip(c.req) + e0.id, 60, 300e3)) throw new HE(429, 'slow down');
  const b = await jbody(c.req, 2e4);
  const rating = Number(b.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new HE(400, 'rating must be between 1 and 5');
  const comment = clean(b.comment, 400);
  const tags = Array.isArray(b.tags) ? b.tags.slice(0, 10).map(t => clean(t, 40)).filter(Boolean) : [];
  const requestId=typeof b.requestId==='string'&&/^[a-f0-9-]{36}$/i.test(b.requestId)?b.requestId:null;
  const result=await mutateDb(() => {
    const e = uniqueGuestEvent(c.p.t);
    if (!e || e.status==='Draft') throw new HE(404, 'event not found');
    e.feedback = e.feedback || [];
    const existing=requestId&&e.feedback.find(f=>f.requestId===requestId);
    if(existing)return {item:existing,duplicate:true};
    if(e.feedback.length>=5000)throw new HE(429,'Review limit reached');
    const item={id:'fb_'+rid(8),rating,comment,tags,created:now(),...(requestId&&{requestId})};
    e.feedback.unshift(item);return {item,duplicate:false};
  },{durable:true});
  const {item,duplicate}=result;
  if(duplicate)return send(c.res,200,{ok:true,feedback:item});
  broadcastFlow({ type: 'feedback', eid: e0.id, rating, comment, message: `⭐ New guest review: ${rating}★${comment ? ' - "' + comment + '"' : ''}` });
  send(c.res, 201, { ok: true, feedback: item });
});

/* active live events list (public) */
route('GET', '/api/events/active', { guestOnly: 1 }, c => {
  const studio = c.q.get('studio') || '';
  /* Never expose the global live-event list. A studio id is required so one
     guest page can only ever see that studio's events. */
  const active=studio?eventIndex.group(studio).filter(e=>e.status==='Live'&&!e.revoked&&!retention.expired(e,now())):[];
  send(c.res, 200, {
    events: active.map(e => ({
      token: e.token,
      name: e.guest.name || e.name,
      date: e.guest.date || e.date,
      photos: eventPhotosFor(e.id).filter(p => !p.priv && !p.blocked).length,
      ownerId: e.ownerId || ''
    }))
  });
});

/* ---------- album photo proofing & selection ---------- */
route('GET', '/api/events/:id/proofing', { auth: 1, adminOnly: 1 }, c => {
  const e = ownedEv(c);assertRetentionOpen(e);
  const pf = getProofing(e);
  const evPhotos = eventPhotosFor(e.id).filter(p => !p.blocked);
  send(c.res, 200, { proofing: pf, totalPhotos: evPhotos.length, selectedCount: (pf.selectedIds || []).length });
});

route('PUT', '/api/events/:id/proofing', { auth: 1, adminOnly: 1 }, async c => {
  const b = await jbody(c.req, 2e4);
  const pf = await mutateDb(() => {
    const e = ownedEv(c);assertRetentionOpen(e);
    const ent = getPlanEnt(c.s && c.s.uid);
    if (b.pin !== undefined && clean(b.pin, 10) !== '' && !ent.features.proofingPin) {
      throw planErr('PIN-protected client album proofing requires the Studio plan.', 'studio', ent.plan);
    }
    const target = getProofing(e);
    if (b.enabled !== undefined) target.enabled = !!b.enabled;
    if (b.pin !== undefined) target.pin = clean(b.pin, 10);
    if (b.targetCount !== undefined) {
      const tc = parseInt(b.targetCount, 10);
      if (!isNaN(tc) && tc > 0) target.targetCount = tc;
    }
    if (b.allowExtras !== undefined) target.allowExtras = !!b.allowExtras;
    if (b.clientName !== undefined) target.clientName = clean(b.clientName, 80);
    if (b.clientPhone !== undefined) target.clientPhone = clean(b.clientPhone, 40);
    if (b.status !== undefined && ['active', 'submitted', 'approved'].includes(b.status)) target.status = b.status;
    if (b.resetToken) target.token = 'pf_' + rid(10);
    return target;
  });
  send(c.res, 200, { ok: true, proofing: pf });
});

route('POST', '/api/events/:id/proofing/reset', { auth: 1, adminOnly: 1 }, async c => {
  const b = await jbody(c.req, 1e4);
  const { e, pf } = await mutateDb(() => {
    const ev = ownedEv(c);assertRetentionOpen(ev);
    const target = getProofing(ev);
    if (b.clearSelection) { target.selectedIds = []; target.photoNotes = {}; }
    target.status = 'active';
    target.submittedAt = null;
    return { e: ev, pf: target };
  });
  broadcastFlow({ type: 'selection_updated', eid: e.id, count: (pf.selectedIds || []).length, message: `Album proofing reopened for ${pf.clientName}` });
  send(c.res, 200, { ok: true, proofing: pf });
});

route('GET', '/api/events/:id/proofing/export', { auth: 1, adminOnly: 1 }, c => {
  const e = ownedEv(c);assertRetentionOpen(e);
  const ent = getPlanEnt(c.s && c.s.uid);
  const pf = getProofing(e);
  const selSet = new Set(pf.selectedIds || []);
  const selPhotos = eventPhotosFor(e.id).filter(p => selSet.has(p.id));
  const lrAllowed = !!ent.features.lightroomExport;
  const lrNames = lrAllowed ? selPhotos.map(p => p.name.replace(/\.[^/.]+$/, '')) : [];
  const csvRows = ['Index,Photo Name,Photo ID,Function,Note'];
  if (lrAllowed) {
    selPhotos.forEach((p, idx) => {
      const note = (pf.photoNotes && pf.photoNotes[p.id]) || '';
      csvRows.push(`${idx + 1},"${p.name.replace(/"/g, '""')}","${p.id}","${(p.fn || '').replace(/"/g, '""')}","${note.replace(/"/g, '""')}"`);
    });
  }
  send(c.res, 200, {
    eventName: e.name,
    clientName: pf.clientName,
    submittedAt: pf.submittedAt,
    targetCount: pf.targetCount,
    selectedCount: selPhotos.length,
    clientNotes: pf.clientNotes || '',
    lightroomLocked: !lrAllowed,
    requiredPlan: lrAllowed ? null : 'pro',
    lightroomQuery: lrAllowed ? lrNames.join(', ') : '',
    filenames: lrAllowed ? selPhotos.map(p => p.name) : [],
    csv: lrAllowed ? csvRows.join('\n') : '',
    photos: selPhotos.map(p => ({ id: p.id, name: p.name, fn: p.fn || '', note: (pf.photoNotes && pf.photoNotes[p.id]) || '' }))
  });
});

route('GET', '/api/events/:id/proofing/zip', { auth: 1, adminOnly: 1 }, async c => {
  const e = ownedEv(c);assertRetentionOpen(e);
  const ent = getPlanEnt(c.s && c.s.uid);
  if (!ent.features.lightroomExport) {
    throw planErr('Album Proofing ZIP download requires the Pro or Studio plan.', 'pro', ent.plan);
  }
  const pf = getProofing(e);
  const selSet = new Set(pf.selectedIds || []);
  const selPhotos = eventPhotosFor(e.id).filter(p => selSet.has(p.id));
  if (!selPhotos.length) throw new HE(400, 'no photos selected in proofing');
  const quality = c.q.get('quality') || 'original';
  const files = [];
  for (let i = 0; i < selPhotos.length; i++) {
    const p = selPhotos[i];
    const useW = (quality === 'compressed' || (!fs.existsSync(path.join(PH, p.id)) && !s3Store && !kvStore)) && p.w;
    const keyName = p.id + (useW ? '.w' : '');
    const filePath = path.join(PH, keyName);
    const safeName = `${String(i + 1).padStart(3, '0')}_${p.name.replace(/[^\w.\- ]/g, '_')}`;
    files.push({ name: safeName, path: filePath, s3Key: keyName, size: p.size, storage:p.storage });
  }
  if (!files.length) throw new HE(404, 'selected photo files missing on disk');
  const zipName = `${(e.name || 'Event').replace(/[^\w\-]/g, '_')}_Album_Selection.zip`;
  await zipTo(c.res, files, zipName,()=>assertRetentionOpen(getEv(e.id)));
});

// PINs must not appear in returned image URLs. Signed grants are event-bound and expire.
function proofPinVersion(e,pf){return crypto.createHmac('sha256',getSecret()).update('proof:'+e.id+':'+pf.token+':'+pf.pin).digest('hex');}
function proofAccess(c,e,pf){
  if(!pf.pin)return true;
  const p=verifyTok(c.req.headers['x-blueflame-proof-access']||c.q.get('access'));
  return !!(p&&p.scope==='proof_access'&&p.eid===e.id&&p.token===pf.token&&p.ver===proofPinVersion(e,pf));
}
/* client public proofing endpoints */
route('GET', '/api/proof/:token', { guestOnly: 1 }, async c => {
  const e = getEvByProofToken(c.p.token);
  if (!e || e.revoked) throw new HE(404, 'proofing gallery not found');
  const ent = getPlanEnt(e.ownerId);
  const pf = getProofing(e);
  if (!pf.enabled) throw new HE(403, 'proofing gallery is currently disabled');
  const ownerU = getUser((e.ownerId || ''));
  const ownerSettings = ownerU ? ownerU.settings : {};
  const whiteLabel = !!(ent.features.whiteLabel && ((e.guest && e.guest.whiteLabel) || !!(ownerSettings && ownerSettings.whiteLabel)));
  const studioName = (e.guest && e.guest.contact && e.guest.contact.name) || (ownerSettings && ownerSettings.name) || '';
  let access='';
  if(pf.pin){
    if(proofAccess(c,e,pf))access=c.req.headers['x-blueflame-proof-access']||c.q.get('access');
    else {
      const pin=c.req.headers['x-blueflame-proof-pin']||c.q.get('pin');
      if(pin&&(!await authLimit('proof:'+e.id+':'+ip(c.req),10)||!await authLimit('proof-event:'+e.id,50)))throw new HE(429,'Too many PIN attempts');
      if(!pin||pin!==pf.pin)return send(c.res,200,{pinRequired:true,eventName:e.guest?(e.guest.name||e.name):e.name,clientName:pf.clientName,whiteLabel,studioName});
      access=signTok({scope:'proof_access',eid:e.id,token:pf.token,ver:proofPinVersion(e,pf),exp:Math.min(now()+3600e3,e.retention?.expiresAt||Infinity)});
    }
  }
  const evPhotos = eventPhotosFor(e.id).filter(p => !p.priv && !p.blocked);
  send(c.res, 200, {
    ok: true,
    pinRequired: false,
    access,
    whiteLabel,
    studioName,
    event: { id: e.id, name: e.guest ? (e.guest.name || e.name) : e.name, date: e.guest ? (e.guest.date || e.date) : e.date, venue: e.venue || '', fns: e.fns || [], contact: (e.guest && e.guest.contact) || {}, whiteLabel, studioName },
    proofing: { token: pf.token, clientName: pf.clientName, targetCount: pf.targetCount || 100, allowExtras: pf.allowExtras !== false, status: pf.status || 'active', submittedAt: pf.submittedAt, clientNotes: pf.clientNotes || '', selectedIds: pf.selectedIds || [], photoNotes: pf.photoNotes || {} },
    photos: evPhotos.map(p => ({ id: p.id, name: p.name, fn: p.fn || '', created: p.created, thumb: `/api/proof/${pf.token}/p/${p.id}?s=t${access ? '&access=' + encodeURIComponent(access) : ''}`, view: `/api/proof/${pf.token}/p/${p.id}?s=w${access ? '&access=' + encodeURIComponent(access) : ''}` }))
  });
});

route('GET', '/api/proof/:token/p/:pid', { guestOnly: 1 }, async c => {
  const e = getEvByProofToken(c.p.token);
  if (!e || e.revoked) throw new HE(404, 'not found');
  const pf = getProofing(e);
  if (!pf.enabled) throw new HE(403, 'gallery disabled');
  if (!proofAccess(c,e,pf))throw new HE(403,'PIN required');
  const p = getPh(c.p.pid);
  if (!p || p.eid !== e.id || p.priv || p.blocked) throw new HE(404, 'photo not found');
  const sz = c.q.get('s');
  const mark=guestWatermark(e);await servePhoto(c, p, sz === 'w' ? 'web' : 'thumb', 'Proof_' + p.name, false,undefined,mark,async()=>{await refreshGuestPolicy();const current=getEvByProofToken(c.p.token),latest=getPh(p.id);if(!current||current.revoked||current.id!==e.id||!getProofing(current).enabled||!proofAccess(c,current,getProofing(current))||!latest||latest.eid!==e.id||latest.priv||latest.blocked)throw new HE(403,'Gallery access changed');if(guestWatermark(current)!==mark)throw new HE(409,'Watermark changed; refresh and retry');},true);
});

route('POST', '/api/proof/:token/select', { guestOnly: 1 }, async c => {
  const b = await jbody(c.req, 2e5);
  const { e, pf } = await mutateDb(() => {
    const ev = getEvByProofToken(c.p.token);
    if (!ev || ev.revoked) throw new HE(404, 'gallery not found');
    const target = getProofing(ev);
    if (!target.enabled) throw new HE(403, 'gallery disabled');
    if (target.status === 'submitted' || target.status === 'approved') throw new HE(409, 'selection already submitted');
    if (!proofAccess(c,ev,target)) throw new HE(403, 'PIN required');
    const validIds = new Set(eventPhotosFor(ev.id).filter(p => !p.priv && !p.blocked).map(p => p.id));
    if (Array.isArray(b.selectedIds)) {
      const unique=[...new Set(b.selectedIds)];
      if(unique.some(id=>!validIds.has(id)))throw new HE(409,'One or more selected photos are no longer available.');
      if(target.allowExtras===false && unique.length>(target.targetCount||100))throw new HE(400,'Selection exceeds the album photo limit.');
      target.selectedIds=unique;
    }
    if (b.photoNotes && typeof b.photoNotes === 'object') {
      target.photoNotes = {};
      for (const [k, v] of Object.entries(b.photoNotes)) {
        if (validIds.has(k) && typeof v === 'string' && v.trim()) target.photoNotes[k] = clean(v, 200);
      }
    }
    return { e: ev, pf: target };
  });
  broadcastFlow({ type: 'selection_updated', eid: e.id, count: pf.selectedIds.length, message: `${pf.clientName || 'Client'} updated photo selection (${pf.selectedIds.length} selected)` });
  send(c.res, 200, { ok: true, count: pf.selectedIds.length });
});

route('POST', '/api/proof/:token/submit', { guestOnly: 1 }, async c => {
  const b = await jbody(c.req, 2e5);
  const { e, pf } = await mutateDb(() => {
    const ev = getEvByProofToken(c.p.token);
    if (!ev || ev.revoked) throw new HE(404, 'gallery not found');
    const target = getProofing(ev);
    if (!target.enabled) throw new HE(403, 'gallery disabled');
    if (target.status === 'submitted' || target.status === 'approved') throw new HE(409, 'selection already submitted');
    if (!proofAccess(c,ev,target)) throw new HE(403, 'PIN required');
    const validIds = new Set(eventPhotosFor(ev.id).filter(p => !p.priv && !p.blocked).map(p => p.id));
    if (Array.isArray(b.selectedIds)) {
      const unique=[...new Set(b.selectedIds)];
      if(unique.some(id=>!validIds.has(id)))throw new HE(409,'One or more selected photos are no longer available.');
      if(target.allowExtras===false && unique.length>(target.targetCount||100))throw new HE(400,'Selection exceeds the album photo limit.');
      target.selectedIds=unique;
    }
    if (b.photoNotes && typeof b.photoNotes === 'object') {
      target.photoNotes = {};
      for (const [k, v] of Object.entries(b.photoNotes)) {
        if (validIds.has(k) && typeof v === 'string' && v.trim()) target.photoNotes[k] = clean(v, 200);
      }
    }
    if (b.clientNotes !== undefined) target.clientNotes = clean(b.clientNotes, 1000);
    target.status = 'submitted';
    target.submittedAt = now();
    return { e: ev, pf: target };
  });
  broadcastFlow({ type: 'album_submitted', eid: e.id, count: pf.selectedIds.length, client: pf.clientName, message: `🎉 ${pf.clientName || 'Client'} submitted ${pf.selectedIds.length} photos for Album!` });
  send(c.res, 200, { ok: true, status: 'submitted', count: pf.selectedIds.length });
});

/* streaming ZIP (reads from local disk or S3/R2 stream) */
const CT = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
let activeZips=0;
// Only share concurrent HEAD metadata, never authorization or original streams.
const zipStatFlight=singleFlight(64);
const ZIP_MAX_BYTES=256*1024*1024;
async function zipTo(res, files, zipName = 'PicCatchy_photos.zip',guard=()=>{},refresh=async()=>{}) {
  if(files.length>65535 || files.reduce((n,f)=>n+(Number(f.size)||0),0)>ZIP_MAX_BYTES) throw new HE(413,'ZIP exceeds the 256 MB download limit. Select fewer photos and retry.');
  if(activeZips>=2)throw new HE(503,'Download queue is busy; please retry shortly.',{retryAfter:3});
  activeZips++;
  try { return await writeZip(res,files,zipName,guard,refresh); } finally { activeZips--; }
}
async function writeZip(res, files, zipName, guard, refresh) {
  // Preflight all files before headers, then open one stream at a time.
  // PG uses a single metadata query, not 300 buffered originals in memory.
  const candidates=files.map(f=>({...f,local:!f.buffer&&f.storage!=='postgres'&&!!f.path&&fs.existsSync(f.path),cloud:!f.buffer&&(!f.storage||f.storage==='s3')&&!!s3Store&&!!f.s3Key}));
  const pgFiles=candidates.filter(f=>!f.local&&!f.cloud&&(!f.storage||f.storage==='postgres'||(PG_PHOTOS&&f.storage==='local'))&&kvStore&&f.s3Key);
  const pgKeys=[...new Set(pgFiles.flatMap(f=>!f.noOriginalFallback&&f.s3Key.endsWith('.w')&&(PG_PHOTOS||f.storage==='postgres')?[f.s3Key,f.s3Key.slice(0,-2)]:[f.s3Key]))];
  let pgSizes=new Map();
  if(pgKeys.length){try{pgSizes=await kvStore.getBlobSizes(pgKeys)}catch(e){throw new HE(503,'PostgreSQL photo storage is unavailable')}}
  const streams=(await mapLimit(candidates,4,async f=>{
    if(f.buffer)return {name:f.name,size:f.buffer.length,open:async()=>require('node:stream').Readable.from([f.buffer])};
    if(f.local){const st=await fs.promises.stat(f.path).catch(()=>null);return st&&st.isFile()?{name:f.name,size:st.size,open:async()=>fs.createReadStream(f.path)}:null;}
    if(f.cloud){let st;try{st=await zipStatFlight(f.s3Key,()=>s3Store.stat(f.s3Key))}catch(e){throw new HE(503,'Shared photo storage is unavailable')};return st?{name:f.name,size:st.size,open:async()=>{const obj=await s3Store.open(f.s3Key);if(!obj)throw Error('Photo disappeared during ZIP transfer');return obj.stream}}:null;}
    let key=f.s3Key;
    if(!pgSizes.has(key)&&!f.noOriginalFallback&&key?.endsWith('.w')&&(PG_PHOTOS||f.storage==='postgres'))key=key.slice(0,-2);
    if(!pgSizes.has(key))return null;
    return {name:f.name,size:pgSizes.get(key),open:async()=>{const buf=await kvStore.getBlob(key);if(!buf)throw Error('Photo disappeared during ZIP transfer');return require('node:stream').Readable.from([buf]);}};
  })).filter(Boolean);
  if(!streams.length&&files.some(f=>f.noOriginalFallback))throw new HE(503,'Compressed photo bytes are not available; retry shortly');
  if (!streams.length) throw new HE(404, 'Photo files have not been synced to shared storage. Ask the photographer to sync or re-upload this event.');
  if (streams.length !== files.length) throw new HE(503, 'some photo files are unavailable; please retry');
  if(streams.reduce((n,f)=>n+f.size,0)>ZIP_MAX_BYTES)throw new HE(413,'ZIP exceeds the 256 MB download limit. Select fewer photos and retry.');
  await refresh();let checkedAt=performance.now();guard();
  res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${zipName}"`, 'Cache-Control': 'no-store', ...SEC });
  const cd = []; let off = 0;
  const W = b => { if(res.destroyed)throw Error('ZIP client disconnected');off += b.length;return new Promise((resolve,reject)=>{if(res.write(b))return resolve();const done=err=>{res.removeListener('drain',drain);res.removeListener('close',close);res.removeListener('error',done);err?reject(err):resolve()};const drain=()=>done(),close=()=>done(Error('ZIP client disconnected'));res.once('drain',drain);res.once('close',close);res.once('error',done)}); };
  const u16 = v => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; }, u32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
  for (const f of streams) {
    if(performance.now()-checkedAt>=1000){await refresh();checkedAt=performance.now();}guard();
    const nm = Buffer.from(f.name, 'utf8'), lo = off;
    await W(Buffer.concat([u32(0x04034b50), u16(20), u16(0x0808), u16(0), u16(0), u16(0x21), u32(0), u32(0), u32(0), u16(nm.length), u16(0), nm]));
    let crc = 0xFFFFFFFF, size = 0;
    const s = await f.open();
    try{for await (const ch of s) {
      if(performance.now()-checkedAt>=1000){await refresh();checkedAt=performance.now();}guard();
      for (let i = 0; i < ch.length; i++) crc = CT[(crc ^ ch[i]) & 255] ^ (crc >>> 8);
      size += ch.length;if(size>f.size)throw Error('Photo size changed during ZIP transfer');
      await W(ch);
    }}finally{if(s.destroy&&!s.destroyed)s.destroy();}
    if(size!==f.size)throw Error('Photo size changed during ZIP transfer');
    crc = (~crc) >>> 0;
    await W(Buffer.concat([u32(0x08074b50), u32(crc), u32(size), u32(size)]));
    cd.push({ nm, crc, size, lo });
  }
  const cs = off;
  for (const e of cd) await W(Buffer.concat([u32(0x02014b50), u16(20), u16(20), u16(0x0808), u16(0), u16(0), u16(0x21), u32(e.crc), u32(e.size), u32(e.size), u16(e.nm.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(e.lo), e.nm]));
  await W(Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(cd.length), u16(cd.length), u32(off - cs), u32(cs), u16(0)]));
  res.end();
}

/* ---------- static files (public/) ---------- */
const MT = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.webmanifest': 'application/manifest+json; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.bin': 'application/octet-stream', '.zip':'application/zip' };
const s3Csp = s3Store && s3Store.endpointOrigin ? ' ' + s3Store.endpointOrigin : '';
const firebaseScript=socialConfig?' https://www.gstatic.com https://apis.google.com':'';
const firebaseConnect=socialConfig?' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com https://apis.google.com https://'+socialConfig.web.authDomain:'';
const firebaseFrame=socialConfig?' https://'+socialConfig.web.authDomain+' https://accounts.google.com':'';
const CSP = `default-src 'self'; object-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://checkout.razorpay.com${firebaseScript}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https://*.r2.cloudflarestorage.com https://*.amazonaws.com https://*.backblazeb2.com https://*.razorpay.com${s3Csp}; connect-src 'self' https://cdn.jsdelivr.net https://*.r2.cloudflarestorage.com https://*.amazonaws.com https://*.backblazeb2.com https://api.razorpay.com https://checkout.razorpay.com https://lumberjack.razorpay.com${s3Csp}${firebaseConnect}; frame-src 'self' https://api.razorpay.com https://checkout.razorpay.com${firebaseFrame}; media-src 'self' blob:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`;
const SC = new Map();

function compressStatic(entry, encoding) {
  const key = encoding === 'br' ? 'br' : 'gz';
  const pending = key + 'Pending';

  if (entry[key]) return Promise.resolve(entry[key]);
  if (entry[pending]) return entry[pending];

  entry[pending] = new Promise((resolve, reject) => {
    const done = (err, result) => {
      if (err) return reject(err);
      entry[key] = result;
      resolve(result);
    };

    if (encoding === 'br') {
      zlib.brotliCompress(entry.raw, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 6
        }
      }, done);
    } else {
      zlib.gzip(entry.raw, { level: 8 }, done);
    }
  }).finally(() => {
    entry[pending] = null;
  });

  return entry[pending];
}

function resolveStaticFile(pn) {
  const adminHtml = 'blueflame-admin.html';
  const guestHtml = 'vowlens.html';
  const p = pn.length > 1 ? pn.replace(/\/+$/, '') : pn;
  if (p === '/') {
    if (APP_MODE === 'guest' || (APP_MODE === 'both' && ROOT_IS_GUEST)) return guestHtml;
    return adminHtml;
  }
  if(p==='/super-admin'||p==='/super-admin/'||p==='/super-admin.html'||p==='/super-dashboard'||p==='/super-dashboard/'||p==='/super-dashboard.html')return APP_MODE==='guest'?null:'super-admin.html';
  if(/^\/(?:super-admin\.(?:css|js)|super-admin-premium\.css|super-admin-fx\.js)$/.test(p))return APP_MODE==='guest'?null:p.slice(1);
  if (p === '/admin' || p === '/studio-app' || p === '/blueflame-admin' || p === '/blueflame-admin.html' || p === '/vowlens-admin' || p === '/vowlens-admin.html') {
    if (APP_MODE === 'guest') return null;
    return adminHtml;
  }
  if (p === '/live' || p === '/guest' || p === '/blueflame' || p === '/vowlens' || /^\/e\/[\w-]+$/.test(p) || /^\/live\/[\w-]+$/.test(p)) {
    if (APP_MODE === 'admin') return null;
    return guestHtml;
  }
  if (p === '/proof' || p === '/select' || /^\/(proof|select)\/[\w-]+$/.test(p)) {
    if (APP_MODE === 'admin') return null;
    return 'proof.html';
  }
  if (p === '/studio-app/piccatchy-sw.js') return APP_MODE==='guest'?null:'piccatchy-sw.js';
  if (p === '/admin/download' || p === '/studio-app/install' || p === '/piccatchy-download.html') return APP_MODE==='guest'?null:'piccatchy-download.html';
  if (p === '/piccatchy-download.js' || p === '/piccatchy-webusb.js') return APP_MODE==='guest'?null:p.slice(1);
  if (p === '/camera-compatibility' || p === '/camera-compatibility.html') return 'camera-compatibility.html';
  if (p === '/pricing' || p === '/pricing.html') return 'pricing.html';
  if (p === '/privacy' || p === '/privacy.html') return 'privacy.html';
  if (p === '/terms' || p === '/terms.html') return 'terms.html';
  if (p === '/support' || p === '/support.html') return 'support.html';
  if (p === '/contact' || p === '/contact.html') return 'contact.html';
  if (p === '/cookies' || p === '/cookies.html') return 'cookies.html';
  /* Guest-only legal pages (no admin links) */
  if (p === '/guest/privacy' || p === '/guest/privacy.html') return 'guest-privacy.html';
  if (p === '/guest/terms' || p === '/guest/terms.html') return 'guest-terms.html';
  if (p === '/guest/support' || p === '/guest/support.html') return 'guest-support.html';
  if (p === '/guest/cookies' || p === '/guest/cookies.html') return 'guest-cookies.html';
  if (p === '/404' || p === '/404.html') return null;
  if (/^\/(?:blueflame-admin|vowlens)-\d+\.html$/i.test(p)) return null;
  if(p==='/vowlens.html')return APP_MODE==='admin'?null:guestHtml;
  if(p==='/proof.html')return APP_MODE==='admin'?null:'proof.html';
  if (p==='/piccatchy.webmanifest'||/^\/piccatchy-(?:sw\.js|pwa\.(?:css|js)|offline\.html|app-(?:192|512|180|maskable-512)\.png)$/.test(p))return APP_MODE==='guest'?null:p.slice(1);
  if(/^\/(?:site-common\.(?:js|css)|og-image\.png|blueflame-camera-uploader\.zip|piccatchy-connect-setup\.exe)$/.test(p))return p.slice(1);
  if(/^\/models\/(?:face_landmark_68_model|face_recognition_model|tiny_face_detector_model)(?:-weights_manifest\.json|\.bin)$/.test(p)||/^\/vendor\/(?:face-api|qrcode\.min)\.js$/.test(p))return p.slice(1);
  return null;
}

function send404(req, res, pn) {
  const cleanPn = String(pn || '').split('?')[0];
  const ext = path.extname(cleanPn);
  const wantsHtml = (!ext || ext === '.html') && !cleanPn.includes('..') && !cleanPn.startsWith('/data');
  const p404 = path.join(PUB, '404.html');
  if (wantsHtml && fs.existsSync(p404)) {
    const raw = htmlMetadata(fs.readFileSync(p404),'404.html',req);
    res.writeHead(404, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': raw.length,
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': CSP,
      ...SEC
    });
    return res.end(raw);
  }
  res.writeHead(404, SEC);
  return res.end('Not found');
}

function publicOrigin(req) {
  let origin='';
  const scheme=IS_VERCEL||req.socket?.encrypted||(process.env.TRUST_PROXY==='1'&&req.headers['x-forwarded-proto']==='https')?'https':'http';
  for(const value of [process.env.PUBLIC_SITE_URL,process.env.VERCEL_PROJECT_PRODUCTION_URL?'https://'+process.env.VERCEL_PROJECT_PRODUCTION_URL:'', scheme+'://'+String(req.headers.host||'')]) {
    try {const u=new URL(value);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||! /^[a-zA-Z0-9.:[\]-]+$/.test(u.host))continue;origin=u.origin;break;}catch{}
  }
  return origin;
}
function htmlMetadata(raw,file,req){
  const origin=publicOrigin(req);if(!origin)return raw;
  let html=raw.toString('utf8').replace(/(property="og:image" content=")\/og-image\.png"/g,'$1'+origin+'/og-image.png"');
  const routes={'blueflame-admin.html':'/admin','piccatchy-download.html':'/admin/download','camera-compatibility.html':'/camera-compatibility','pricing.html':'/pricing','privacy.html':'/privacy','terms.html':'/terms','cookies.html':'/cookies','support.html':'/support','contact.html':'/contact','guest-privacy.html':'/guest/privacy','guest-terms.html':'/guest/terms','guest-cookies.html':'/guest/cookies','guest-support.html':'/guest/support'};
  if(routes[file]&&!/name="robots"[^>]*noindex/.test(html)&&!html.includes('rel="canonical"'))html=html.replace('</head>','<link rel="canonical" href="'+origin+routes[file]+'">\n</head>');
  return Buffer.from(html);
}

function seoDocument(req,res,pn){
  const origin=publicOrigin(req);
  const publicPaths=['/pricing','/privacy','/terms','/cookies','/support','/contact','/camera-compatibility'];
  if(APP_MODE!=='guest')publicPaths.unshift('/admin','/admin/download');
  if(APP_MODE!=='admin')publicPaths.push('/guest/privacy','/guest/terms','/guest/cookies','/guest/support');
  const xml=pn==='/sitemap.xml';
  const body=Buffer.from(xml?'<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'+(origin?publicPaths.map(p=>'<url><loc>'+origin+p+'</loc></url>').join(''):'')+'</urlset>\n':'User-agent: *\nDisallow: /api/\nDisallow: /super-admin\nDisallow: /super-dashboard\nDisallow: /studio-app/\nDisallow: /e/\nDisallow: /live/\nDisallow: /proof\nDisallow: /select\n'+(origin?'Sitemap: '+origin+'/sitemap.xml\n':''));
  res.writeHead(200,{...SEC,'Content-Type':xml?'application/xml; charset=utf-8':'text/plain; charset=utf-8','Content-Length':body.length,'Cache-Control':'no-cache'});return res.end(req.method==='HEAD'?undefined:body);
}
function sendUnexpected(req,res){
  if(res.headersSent){try{res.destroy();}catch{}return;}
  const pn=String(req.url||'/').split('?')[0];
  if(pn.startsWith('/api/')||!['GET','HEAD'].includes(req.method))return send(res,500,{error:'internal server error'});
  const body=Buffer.from('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Something went wrong | PicCatchy</title></head><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f4ee;color:#17140f;font:16px/1.6 system-ui,sans-serif"><main style="max-width:520px;padding:32px"><p>PicCatchy / 500</p><h1>Something went wrong.</h1><p>Your request could not be completed. Try again in a moment. If you were uploading or paying, check the current status before retrying.</p><p><a href="/admin">Studio dashboard</a> · <a href="/support">Support</a></p></main></body></html>');
  res.writeHead(500,{...SEC,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':CSP,'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow','Content-Length':body.length});return res.end(req.method==='HEAD'?undefined:body);
}
async function serveStatic(req, res, pn) {
  if((pn==='/robots.txt'||pn==='/sitemap.xml')&&['GET','HEAD'].includes(req.method))return seoDocument(req,res,pn);
  let f = resolveStaticFile(pn);
  if (!f) return send404(req, res, pn);
  try { f = decodeURIComponent(f); } catch (e) { res.writeHead(400); return res.end('Bad request'); }
  const fp = path.join(PUB, path.normalize(f)); let st;
  try { const root=await fs.promises.realpath(PUB),real=await fs.promises.realpath(fp); if(real.startsWith(root+path.sep))st=await fs.promises.stat(real); } catch (e) { st = null; }
  if (!fp.startsWith(PUB + path.sep) || !st || !st.isFile()) return send404(req, res, pn);
  const ext = path.extname(fp), long = /^\/(models|vendor)\//.test(pn), text = ['.html', '.js', '.json', '.webmanifest', '.css', '.svg'].includes(ext) && st.size < 3e6;
  const h = { 'Content-Type': MT[ext] || 'application/octet-stream', ...SEC, 'Cache-Control': ext === '.html' ? 'no-cache' : long ? 'public, max-age=31536000, immutable' : 'public, max-age=86400' };
  // Only the studio/landing HTML uses these public Unsplash illustrations.
  // Do not widen the guest, proofing, owner, script, or connection policies.
  if (ext === '.html') h['Content-Security-Policy'] = f === 'blueflame-admin.html'
    ? CSP.replace("img-src 'self' data: blob:", "img-src 'self' data: blob: https://images.unsplash.com")
    : CSP;
  if(/^piccatchy-(?:sw\.js|pwa\.(?:js|css)|offline\.html)$/.test(f)||f==='piccatchy.webmanifest')h['Cache-Control']='no-cache';
  if(f==='piccatchy-download.js'||f==='piccatchy-connect-setup.exe'||f==='blueflame-camera-uploader.zip')h['Cache-Control']='no-cache';
  if(f==='piccatchy-connect-setup.exe'||f==='blueflame-camera-uploader.zip')h['Content-Disposition']='attachment; filename="'+f+'"';
  if(f==='piccatchy-sw.js'){h['Service-Worker-Allowed']=pn==='/studio-app/piccatchy-sw.js'?'/studio-app/':'/admin';h['Content-Security-Policy']="default-src 'none'; script-src 'self'; connect-src 'self'";}
  if(f==='piccatchy-offline.html')h['X-Robots-Tag']='noindex, nofollow';
  if(/^super-admin(?:-premium|-fx)?\.(?:css|js)$/.test(f)){h['Cache-Control']='no-cache';h['X-Robots-Tag']='noindex, nofollow';}
  if(f==='super-admin.html'){h['Cache-Control']='no-store';h['X-Robots-Tag']='noindex, nofollow';h['Content-Security-Policy']=CSP.replace("'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' " ,"");}
  // Desktop Chromium requires an absolute related-app ID. Resolve against the actual serving origin, not a different deployment alias.
  if(f==='piccatchy.webmanifest'){
    const manifest=JSON.parse(fs.readFileSync(fp,'utf8'));
    const proto=IS_VERCEL||req.socket?.encrypted||(process.env.TRUST_PROXY==='1'&&req.headers['x-forwarded-proto']==='https')?'https':'http';
    const host=String(req.headers.host||'');
    if(/^[a-zA-Z0-9.:[\]-]+$/.test(host))try{
      const origin=new URL(proto+'://'+host).origin;
      manifest.related_applications=[{platform:'webapp',url:'/piccatchy.webmanifest',id:new URL(manifest.id,origin).href}];
    }catch{delete manifest.related_applications;}
    else delete manifest.related_applications;
    const body=Buffer.from(JSON.stringify(manifest));h['Content-Length']=body.length;
    res.writeHead(200,h);return res.end(req.method==='HEAD'?undefined:body);
  }
  const appDocument=f==='blueflame-admin.html'||f==='piccatchy-download.html';
  const installScope=pn==='/studio-app/'||pn==='/studio-app/install'||pn==='/studio-app/install/';
  const variant = ext === '.html' ? crypto.createHash('sha256').update(publicOrigin(req)+(appDocument?'|'+appRelease.id+'|'+pn:'')).digest('hex').slice(0,12) : '';
  const etag = `W/"${st.size}-${Math.round(st.mtimeMs)}-${variant}"`; h.ETag = etag;
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, h); return res.end(); }
  if (!text) { h['Content-Length'] = st.size; res.writeHead(200, h); if (st.size < 2e6 || typeof res.on !== 'function') return res.end(fs.readFileSync(fp)); return fs.createReadStream(fp).pipe(res); }
  const cacheKey=fp+variant;
  let c = SC.get(cacheKey); if (!c || c.etag !== etag) { let raw = await fs.promises.readFile(fp); if(ext === '.html')raw=htmlMetadata(raw,path.basename(fp),req); if(appDocument&&!installScope)raw=Buffer.from(raw.toString('utf8').replace(/<link\s+rel="manifest"\s+href="\/piccatchy\.webmanifest"\s*\/?>/i,'')); if(f==='blueflame-admin.html')raw=Buffer.from(raw.toString('utf8').replace('</head>','<meta name="piccatchy-release" content="'+appRelease.id+'">\n</head>')); c = { etag, raw, gz: null, br: null }; if(SC.size>=64)SC.delete(SC.keys().next().value); SC.set(cacheKey, c); }
  const ae = String(req.headers['accept-encoding'] || ''); let bodyBuf = c.raw; h.Vary = 'Accept-Encoding';
  if (/\bbr\b/.test(ae)) { c.br = await compressStatic(c, 'br'); bodyBuf = c.br; h['Content-Encoding'] = 'br'; }
  else if (/\bgzip\b/.test(ae)) { c.gz = await compressStatic(c, 'gzip'); bodyBuf = c.gz; h['Content-Encoding'] = 'gzip'; }
  h['Content-Length'] = bodyBuf.length; res.writeHead(200, h); res.end(bodyBuf);
}

let activeUploads=0, activeVerifications=0;
const VERIFY_LIMIT=Math.max(1,Math.min(12,Math.floor(Number(process.env.R2_VERIFY_CONCURRENCY)||4)));
const UPLOAD_LIMIT=Math.max(2,Math.min(PG_PHOTOS?32:12,Math.floor(Number(process.env.PHOTO_UPLOAD_CONCURRENCY)||(PG_PHOTOS?16:6))));
const API_SPIKE_THRESHOLD=Math.max(100,Math.min(100000,Math.floor(Number(process.env.OWNER_ALERT_API_REQUESTS_PER_MIN)||1200))),apiMinuteCounts=new Map();
function apiRequestPressure(at,increment=false){const minute=Math.floor(at/60000)*60000;if(increment)apiMinuteCounts.set(minute,(apiMinuteCounts.get(minute)||0)+1);for(const k of apiMinuteCounts.keys())if(k<minute-60000)apiMinuteCounts.delete(k);let count=0;for(const [k,v] of apiMinuteCounts)if(k>=minute-60000&&k<=minute)count+=v;return {count,threshold:API_SPIKE_THRESHOLD};}
async function handle(req, res, overrideUrl) {
  let u = new URL(overrideUrl || req.url || '/', 'http://x');
  const __p = u.searchParams.get('__p');
  if (__p) {
    u.searchParams.delete('__p');
    u.searchParams.delete('path');
    const qs = u.searchParams.toString();
    u = new URL((__p.startsWith('/') ? __p : '/' + __p) + (qs ? '?' + qs : ''), 'http://x');
  }
  const pn = u.pathname;
  if(ownerExclusiveHost){const ownerPath=/^\/(?:super-admin(?:\.html|\.css|\.js|-premium\.css|-fx\.js)?\/?|super-dashboard(?:\.html)?\/?|api\/super-admin\/.*)$/.test(pn),onOwnerHost=String(req.headers.host||'').toLowerCase()===ownerExclusiveHost;if(ownerPath!==onOwnerHost)return pn.startsWith('/api/')?send(res,404,{error:'not found'}):send404(req,res,pn);}
  if (APP_MODE!=='guest' && /^\/(?:download|install|piccatchy-download\.html)\/?$/.test(pn) && (req.method==='GET'||req.method==='HEAD')) {res.writeHead(302,{Location:'/admin/download','Cache-Control':'no-cache',...SEC});return res.end();}
  if(APP_MODE!=='guest'&&pn==='/studio-app'&&(req.method==='GET'||req.method==='HEAD')){res.writeHead(302,{Location:'/studio-app/'+u.search,'Cache-Control':'no-cache',...SEC});return res.end();}
  if (!pn.startsWith('/api/')) {try{return await serveStatic(req,res,pn);}catch(e){console.error('[Static]',safeErrorCode(e));return sendUnexpected(req,res);}}
  // Release checks are public, read-only and do not require a database connection.
  if(req.method==='GET'&&pn==='/api/app/version')return APP_MODE==='guest'?send(res,404,{error:'not found'}):send(res,200,appRelease);
  apiRequestPressure(now(),true);
  // Reject untrusted scheduler requests before opening a database connection.
  if ((pn==='/api/jobs/retention'||pn==='/api/jobs/retention/status')&&!retentionJobAuthorized(req))return send(res,401,{error:'Unauthorized'});
  let kvErr = null;
  try {
    await refreshForRequest();
  } catch (err) {
    kvErr = err;
    if (pn !== '/api/health' && pn !== '/api/super-admin/health') return send(res, 503, { error: 'database unavailable' });
  }
  for (const r of R) {
    if (r.m !== req.method) continue;
    const m = r.re.exec(pn);
    if (!m) continue;
    if (APP_MODE === 'guest' && r.o.adminOnly) return send(res, 404, { error: 'not found' });
    if (APP_MODE === 'admin' && r.o.guestOnly) return send(res, 404, { error: 'not found' });
    let s = adminOf(req);
    if (!s && r.o.auth === 'u') s = await bearerOf(req);
    if(s?.sftp&&(!sftpAuth.canUsePath(s,req.method,pn)||req.headers['x-connect-session']))return send(res,403,{error:'SFTP credential is restricted to its event uploads'});
    if(s?.sftp)req.headers['x-source']='SFTP';
    if(s?.mobile){const base='/api/events/'+s.eventId;const permitted=req.method==='POST'&&(pn==='/api/ingest/heartbeat'||['/has','/photos','/photos/presign','/photos/complete'].some(x=>pn===base+x))||req.method==='GET'&&pn===base+'/upload-quota';if(!permitted||req.headers['x-connect-session'])return send(res,403,{error:'Mobile credential restricted to its event uploads'});req.headers['x-source']='Mobile Wi-Fi';}
    if (r.o.auth && !s) return send(res, 401, { error: 'login required' });
    // Reject stale dashboard tabs before reading or mutating the newly signed-in studio.
    const expectedStudio=req.headers['x-blueflame-studio'] || ((/^(?:\/api\/events\/[^/]+\/stream|\/api\/(?:admin\/)?qr\/permanent\.svg)$/.test(pn)?u.searchParams.get('studio'):null));
    if(r.o.adminOnly&&expectedStudio&&!['/api/auth/login','/api/auth/signup','/api/auth/firebase'].includes(pn)&&(!s||s.uid!==expectedStudio)) return send(res,409,{error:'Studio session changed; sign in again',code:'STUDIO_SESSION_CHANGED'});
    if(req.method!=='GET'&&req.method!=='HEAD'&&r.o.adminOnly&&req.headers.origin){
      let same=false;try{const origin=new URL(String(req.headers.origin));const host=String(req.headers.host||'');same=['http:','https:'].includes(origin.protocol)&&origin.host.toLowerCase()===host.toLowerCase()&&(!IS_VERCEL||origin.protocol==='https:');}catch{}
      if(!same)return send(res,403,{error:'cross-origin request denied'});
    }
    const isGuestExempt = (req.method === 'POST' && pn.startsWith('/api/e/') && pn.endsWith('/feedback')) || (req.method === 'POST' && (pn === '/api/billing/webhook' || pn === '/api/billing/webhook/'));
    if (req.method !== 'GET' && !isGuestExempt && (req.headers['x-requested-with'] !== 'blueflame' && req.headers['x-requested-with'] !== 'vowlens')) return send(res, 403, { error: 'bad request' });
    const heavyUpload = req.method === 'POST' && /^\/api\/events\/[^/]+\/photos$/.test(pn);
    if (heavyUpload && activeUploads >= UPLOAD_LIMIT) { req.resume(); return send(res, 503, {error:'upload queue busy; retry shortly'}, {'Retry-After':'3'}); }
    const verifyUpload=req.method==='POST' && /^\/api\/events\/[^/]+\/photos\/complete$/.test(pn);
    if(verifyUpload&&activeVerifications>=VERIFY_LIMIT){req.resume();return send(res,503,{error:'upload verification queue busy; retry shortly'},{'Retry-After':'3'});}
    if (heavyUpload) activeUploads++;
    if(verifyUpload)activeVerifications++;
    try { return await r.f({ req, res, p: m.groups || {}, q: u.searchParams, s, kvErr }); }
    catch (e) { if (res.headersSent) { res.destroy(); return; } if(e.code==='DB_QUEUE_FULL')return send(res,503,{error:'Database queue busy; retry shortly'},{'Retry-After':'2'}); if (e instanceof HE) return send(res, e.c, { error: e.message, ...(e.code ? { code: e.code, requiredPlan: e.requiredPlan, currentPlan: e.currentPlan } : {}) }, Number.isInteger(e.retryAfter)&&e.retryAfter>0&&e.retryAfter<=60?{'Retry-After':String(e.retryAfter)}:{}); ownerInstanceErrors++; await recordGlobalServiceError(); console.error('[API] unexpected error', safeErrorCode(e)); return send(res, 500, { error: 'server error' }); }
    finally { if (heavyUpload) activeUploads--; if(verifyUpload)activeVerifications--; }
  }
  send(res, 404, { error: 'not found' });
}

let server = null;
if (require.main === module && !IS_VERCEL) {
  server = http.createServer((req, res) => { handle(req, res).catch(e => { console.error('[HTTP]',safeErrorCode(e)); try { res.destroy(); } catch (er) { /* closed */ } }); });
  server.listen(PORT, HOST, () => console.log(`PicCatchy running:  http://localhost:${PORT}   (admin: /admin, guest: /live)`));
  if(process.env.RETENTION_RUN_LOCAL==='1'){const tick=()=>runRetention('local').catch(()=>console.error('[Retention] worker failed'));setTimeout(tick,1000).unref();setInterval(tick,60000).unref();}
  if(PG_PHOTOS){setTimeout(recoverLiveLaptopPhotos,1000).unref();setInterval(recoverLiveLaptopPhotos,15000).unref();}
}

module.exports = server || handle;
module.exports.handle = handle;
module.exports.recoverLiveLaptopPhotos = recoverLiveLaptopPhotos;
module.exports.runIndexBatch=runIndexBatch;
module.exports.indexWorkerHeartbeat=indexWorkerHeartbeat;
module.exports.signTok = signTok;
module.exports.verifyTok = verifyTok;
