'use strict';
/* Run:  node test/api.test.js     (starts its own server on port 18080 with a temp data folder) */
const { spawn } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-')), PORT = 18080, B = `http://localhost:${PORT}`;
const offline = process.argv.includes('--offline');
// Test processes must never inherit a real provider, catalog, scheduler or quota configuration.
for(const k of Object.keys(process.env))if(/^(?:DATABASE_URL$|VERCEL|APP_MODE$|S3_|AWS_|RAZORPAY_|PHOTO_STORAGE$|RETENTION_|CRON_SECRET$|QUOTA_V3_|FIREBASE_|SUPER_ADMIN_|PUBLIC_GUEST_URL$|PUBLIC_SITE_URL$|ROOT_IS_GUEST$|ADMIN_KEY$|CONTACT_|COOKIE_SECURE$|TRUST_PROXY$)/.test(k))delete process.env[k];
process.env.PHOTO_STORAGE='local';
let handler;
const onlineFetch=global.fetch;
const fetch=(...a)=>offline?require('./offline-transport').createTransport(handler)(...a):onlineFetch(...a);
const start = () => { if(offline){Object.assign(process.env,{DATA_DIR:DATA,ADMIN_EMAIL:'admin@test.io',ADMIN_PASSWORD:'correct-horse-12'});for(const k of ['DATABASE_URL','S3_BUCKET','VERCEL','APP_MODE'])delete process.env[k];delete require.cache[require.resolve('../server')];handler=require('../server').handle;return {kill(){}};} return spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DATA_DIR: DATA, ADMIN_PASSWORD: 'correct-horse-12', ADMIN_EMAIL: 'admin@test.io' }, stdio: 'ignore' }); };
let srv = start();
const sleep = ms => new Promise(r => setTimeout(r, ms)); let cookie = '', pass = 0;
const H = (extra = {}) => ({ 'X-Requested-With': 'blueflame', ...(cookie ? { Cookie: cookie } : {}), ...extra });
const J = async (m, p, b, hdr) => { const r = await fetch(B + p, { method: m, headers: H(b !== undefined ? { 'Content-Type': 'application/json', ...hdr } : hdr), body: b !== undefined ? JSON.stringify(b) : undefined }); let j = null; try { j = await r.clone().json(); } catch (e) { /* not json */ } return { r, j }; };
const raw = (m, p, buf, hdr) => fetch(B + p, { method: m, headers: H({ 'Content-Type': 'application/octet-stream', ...hdr }), body: buf });
const ok = (n, f) => f().then(() => { pass++; console.log('  ok  ' + n); }, e => { console.error('  FAIL ' + n + '\n       ' + e.stack); process.exitCode = 1; });
const jpeg = seed => Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.from('JFIF' + 'x'.repeat(40) + seed), Buffer.from([0xFF, 0xD9])]);
const vec = (base, noise = 0) => Array.from({ length: 128 }, (_, i) => Math.sin(base * 2.9 + i * 1.7) * .5 + (noise ? Math.cos(i * noise) * noise : 0)); /* same base => same person */

(async () => {
  for (let i = 0; i < 40; i++) { try { await fetch(B + '/api/health'); break; } catch (e) { await sleep(100); } }
  let ev, p1, p2, tok, k, ids;
  await ok('static files are compressed, cached and revalidated', async () => {
    const r = await fetch(B + '/', { headers: { 'accept-encoding': 'br' } }); assert.equal(r.status, 200); assert.equal(r.headers.get('content-encoding'), 'br'); assert.match(r.headers.get('content-security-policy'), /default-src/);
    const et = r.headers.get('etag'); assert.ok(et); const r2 = await fetch(B + '/', { headers: { 'if-none-match': et } }); assert.equal(r2.status, 304);
    const raw = Buffer.from(await (await fetch(B + '/', { headers: { 'accept-encoding': 'identity' } })).arrayBuffer()); assert.ok(raw.length > 50000);
  });
  await ok('health + static security', async () => {
    assert.equal((await J('GET', '/api/health')).j.ok, true);
    assert.equal((await fetch(B + '/..%2f..%2fserver.js')).status, 404); assert.equal((await fetch(B + '/data/db.json')).status, 404);
  });
  await ok('admin routes need login', async () => { assert.equal((await J('GET', '/api/events')).r.status, 401); });
  await ok('mutations need the CSRF header', async () => { const r = await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); assert.equal(r.status, 403); });
  await ok('wrong password rejected, right one logs in', async () => {
    assert.equal((await J('POST', '/api/auth/login', { email: 'admin@test.io', password: 'nope' })).r.status, 401);
    const { r } = await J('POST', '/api/auth/login', { email: 'admin@test.io', password: 'correct-horse-12' }); assert.equal(r.status, 200);
    cookie = r.headers.get('set-cookie').split(';')[0]; assert.match(r.headers.get('set-cookie'), /HttpOnly/);
    assert.equal((await J('GET', '/api/auth/me')).j.email, 'admin@test.io');
  });
  await ok('create event (Draft) and validate name', async () => {
    assert.equal((await J('POST', '/api/events', { name: '  ' })).r.status, 400);
    ev = (await J('POST', '/api/events', { name: 'Priya & Arun', cat: 'Wedding', multi: true, fns: ['Haldi', 'Reception'] })).j.event; assert.equal(ev.status, 'Draft'); assert.equal(ev.fns.length, 2); tok = ev.token; assert.equal(ev.guest.strictness, 'balanced');
  });
  await ok('guest cannot open a Draft event', async () => { assert.equal((await J('GET', '/api/e/' + tok)).r.status, 410); assert.equal((await J('GET', '/api/e/nonsense')).r.status, 404); });
  await ok('upload photos, reject non-images, detect duplicates', async () => {
    assert.equal((await raw('POST', `/api/events/${ev.id}/photos`, Buffer.from('<script>alert(1)</script>'))).status, 415);
    const a = await raw('POST', `/api/events/${ev.id}/photos`, jpeg('A'), { 'X-Filename': encodeURIComponent('IMG 0001.jpg') }); assert.equal(a.status, 201); p1 = (await a.json()).photo;
    const b = await raw('POST', `/api/events/${ev.id}/photos`, jpeg('B')); p2 = (await b.json()).photo;
    assert.equal((await raw('POST', `/api/events/${ev.id}/photos`, jpeg('A'))).status, 409);
    assert.equal((await raw('POST', `/api/photos/${p1.id}/thumb`, jpeg('t'))).status, 200);
    assert.equal(p1.faces, null);
  });
  await ok('duplicate pre-check by file hash', async () => {
    const h = require('crypto').createHash('sha256').update(jpeg('B')).digest('hex'), x = require('crypto').createHash('sha256').update('nope').digest('hex');
    const r = (await J('POST', `/api/events/${ev.id}/has`, { hashes: [h, x] })).j; assert.deepEqual(r.have, [h]);
  });
  await ok('store face codes, validate shape', async () => {
    assert.equal((await J('POST', `/api/photos/${p1.id}/faces`, { faces: [{ d: [1, 2, 3] }] })).r.status, 400);
    assert.equal((await J('POST', `/api/photos/${p1.id}/faces`, { faces: [{ d: vec(1) }, { d: vec(2) }] })).j.faces, 2);
    assert.equal((await J('POST', `/api/photos/${p2.id}/faces`, { faces: [{ d: vec(3) }] })).j.faces, 1);
  });
  await ok('go live, guest info is public', async () => {
    await J('PATCH', `/api/events/${ev.id}`, { status: 'Live' });
    await J('PUT', `/api/events/${ev.id}/guest`, { event: { name: 'Priya & Arun', strictness: 'balanced', downloadQuality: 'original' }, contact: { name: 'Studio', phone: '+91 99999 11111' } });
    const g = (await J('GET', '/api/e/' + tok)).j; assert.equal(g.contact.name, 'Studio'); assert.equal(g.name, 'Priya & Arun');
  });
  const guest = async (m, p, b) => { const old = cookie; cookie = ''; const x = await J(m, p, b); cookie = old; return x; };
  await ok('face match: near code finds the photo, far code finds nothing', async () => {
    assert.equal((await guest('POST', `/api/e/${tok}/match`, { d: [1, 2] })).r.status, 400);
    const m = (await guest('POST', `/api/e/${tok}/match`, { d: vec(1, 0.01) })).j; assert.equal(m.photos.length, 1); assert.equal(m.photos[0].id, p1.id); k = m.k; ids = m.photos;
    assert.equal((await guest('POST', `/api/e/${tok}/match`, { d: vec(99) })).j.photos.length, 0);
  });
  await ok('guest photo access needs a ticket for that exact photo', async () => {
    assert.equal((await fetch(B + ids[0].thumb)).status, 200); assert.equal((await fetch(B + ids[0].full + '&dl=1')).headers.get('content-disposition').startsWith('attachment'), true);
    assert.equal((await fetch(`${B}/api/e/${tok}/p/${p2.id}?k=${k}&s=f`)).status, 403);
    assert.equal((await fetch(`${B}/api/e/${tok}/p/${p1.id}?k=bad&s=f`)).status, 403);
  });
  await ok('streamed ZIP is a valid archive with the right bytes', async () => {
    assert.equal((await guest('POST', `/api/e/${tok}/zip`, { k, ids: [p2.id] })).r.status, 403);
    const r = await fetch(`${B}/api/e/${tok}/zip`, { method: 'POST', headers: H({ 'Content-Type': 'application/json' }), body: JSON.stringify({ k, ids: [p1.id] }) });
    assert.equal(r.status, 200); const buf = Buffer.from(await r.arrayBuffer()); fs.writeFileSync(path.join(DATA, 't.zip'), buf);
    assert.equal(buf.readUInt32LE(0), 0x04034b50);
    const end = buf.length - 22; assert.equal(buf.readUInt32LE(end), 0x06054b50);
    assert.equal(buf.readUInt16LE(end + 8), 1); assert.equal(buf.readUInt16LE(end + 10), 1); assert.equal(buf.readUInt16LE(end + 20), 0);
    const central = buf.readUInt32LE(end + 16); assert.equal(buf.readUInt32LE(end + 12), end - central); assert.equal(buf.readUInt32LE(central), 0x02014b50);
    const fnLen = buf.readUInt16LE(26), extraLen = buf.readUInt16LE(28), expected = jpeg('A');
    const name = buf.toString('utf8', 30, 30 + fnLen); assert.ok(name.includes('IMG_0001') || name.includes('001_'));
    assert.equal(buf.readUInt16LE(8), 0); assert.equal(buf.readUInt16LE(central + 10), 0); assert.equal(buf.readUInt32LE(central + 42), 0);
    assert.equal(buf.readUInt32LE(central + 20), expected.length); assert.equal(buf.readUInt32LE(central + 24), expected.length);
    const cnLen = buf.readUInt16LE(central + 28); assert.equal(buf.toString('utf8', central + 46, central + 46 + cnLen), name);
    assert.equal(central + 46 + cnLen + buf.readUInt16LE(central + 30) + buf.readUInt16LE(central + 32), end);
    assert.deepEqual(buf.subarray(30 + fnLen + extraLen, 30 + fnLen + extraLen + expected.length), expected);
    let crc = 0xffffffff; for (const b of expected) { crc ^= b; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (-(crc & 1) & 0xedb88320); }
    assert.equal(buf.readUInt32LE(central + 16), (crc ^ 0xffffffff) >>> 0);
    });
  await ok('private photos are excluded from matching', async () => {
    await J('PATCH', `/api/photos/${p1.id}`, { priv: true }); assert.equal((await guest('POST', `/api/e/${tok}/match`, { d: vec(1) })).j.photos.length, 0);
    await J('PATCH', `/api/photos/${p1.id}`, { priv: false }); assert.equal((await guest('POST', `/api/e/${tok}/match`, { d: vec(1) })).j.photos.length, 1);
  });
  await ok('report -> admin blocks photo from matching', async () => {
    const m = (await guest('POST', `/api/e/${tok}/match`, { d: vec(1) })).j; assert.equal((await guest('POST', `/api/e/${tok}/report`, { k: m.k, id: p1.id, type: 'not_me' })).r.status, 200);
    const rep = (await J('GET', '/api/reports')).j.reports; assert.equal(rep.length, 1); assert.equal(rep[0].status, 'Open');
    await J('POST', `/api/reports/${rep[0].id}/resolve`, { action: 'block' }); assert.equal((await guest('POST', `/api/e/${tok}/match`, { d: vec(1) })).j.photos.length, 0);
  });
  await ok('stats reflect real activity', async () => {
    const s = (await J('GET', '/api/stats')).j; assert.equal(s.events, 1); assert.equal(s.live, 1); assert.equal(s.photos, 2); assert.equal(s.faces, 3); assert.equal(s.dl.zip, 1); assert.ok(s.searches >= 3);
  });
  await ok('data survives a restart (db.json + faces.bin)', async () => {
    await sleep(350);
    srv.kill('SIGTERM'); await sleep(700); srv = start(); for (let i = 0; i < 40; i++) { try { await fetch(B + '/api/health'); break; } catch (e) { await sleep(100); } }
    cookie = ''; const l = await J('POST', '/api/auth/login', { email: 'admin@test.io', password: 'correct-horse-12' }); cookie = l.r.headers.get('set-cookie').split(';')[0];
    assert.equal((await J('GET', '/api/events')).j.events.length, 1);
    const m = (await guest('POST', `/api/e/${tok}/match`, { d: vec(3, 0.01) })).j; assert.equal(m.photos.length, 1); assert.equal(m.photos[0].id, p2.id);
    assert.equal((await J('GET', '/api/stats')).j.faces, 3);
  });
  await ok('compressed JSON and many guests behind one IP are allowed', async () => {
    const r = await fetch(B + '/api/events', { headers: H({ 'accept-encoding': 'gzip' }) }); assert.equal(r.status, 200);
    for (let i = 0; i < 60; i++) { const x = await guest('POST', `/api/e/${tok}/match`, { d: vec(50 + i) }); assert.equal(x.r.status, 200); }
  });
  await ok('settings and password change', async () => {
    const before = (await J('GET', '/api/settings')).j; assert.equal((await J('PUT', '/api/settings', { base: 'https://x.io/e/', evil: 'ignored' })).r.status, 200); const after = (await J('GET', '/api/settings')).j; assert.equal(after.settings.base, before.settings.base); assert.equal(after.guestBaseUrl, before.guestBaseUrl); assert.equal(after.guestBaseLocked, true); assert.equal(after.settings.evil, undefined);
    assert.equal((await J('POST', '/api/auth/password', { old: 'correct-horse-12', new: 'short' })).r.status, 400);
    const changed=await J('POST', '/api/auth/password', { old: 'correct-horse-12', new: 'another-strong-pass' });assert.equal(changed.r.status,200); assert.equal((await J('GET','/api/settings')).r.status,401);cookie=changed.r.headers.get('set-cookie').split(';')[0];
  });
  await ok('regenerate kills old link; revoke kills the new one', async () => {
    const t2 = (await J('POST', `/api/events/${ev.id}/regen-token`)).j.event.token; assert.notEqual(t2, tok); assert.equal((await guest('GET', '/api/e/' + tok)).r.status, 404); assert.equal((await guest('GET', '/api/e/' + t2)).r.status, 200);
    await J('POST', `/api/events/${ev.id}/revoke`); assert.equal((await guest('GET', '/api/e/' + t2)).r.status, 404);
  });
  await ok('delete event removes photos and files', async () => {
    assert.equal((await J('DELETE', `/api/events/${ev.id}`)).r.status, 200); assert.equal(fs.readdirSync(path.join(DATA, 'photos')).length, 0); assert.equal((await J('GET', '/api/stats')).j.photos, 0);
  });
  await ok('camera connect wizard endpoints', async () => {
    const sessRes = await J('POST', '/api/connect/sessions', { brand: 'sony', model: 'a7m5', method: 'sony-cloud' });
    assert.equal(sessRes.r.status, 201);
    const sid = sessRes.j.id;
    assert.ok(sid.startsWith('cs_'));
    assert.ok(sessRes.j.pairCode.startsWith('BF-') || sessRes.j.pairCode.startsWith('VL-'));
    assert.equal(sessRes.j.model, 'a7m5');

    const st = await J('GET', `/api/connect/sessions/${sid}`);
    assert.equal(st.r.status, 200);
    assert.equal(st.j.state, 'waiting');

    const sim = await J('POST', `/api/connect/sessions/${sid}/simulate`);
    assert.equal(sim.r.status, 200);
    assert.equal(sim.j.state, 'simulated');

    const uph = await raw('POST', `/api/connect/sessions/${sid}/photo`, jpeg('test-cam'));
    assert.equal(uph.status, 200);
    const uphData = await uph.json();
    assert.equal(uphData.state, 'simulated');

    const getph = await J('GET', `/api/connect/sessions/${sid}/photo`);
    assert.equal(getph.r.status, 200);
  });
  await ok('login is rate limited', async () => { cookie = ''; let last = 0; for (let i = 0; i < 10; i++) last = (await J('POST', '/api/auth/login', { email: 'x@y.z', password: 'a' })).r.status; assert.equal(last, 429); });
  console.log(`\n${pass} checks passed${process.exitCode ? ' (with failures)' : ''}`); srv.kill(); setTimeout(() => process.exit(process.exitCode || 0), 300);
})();
