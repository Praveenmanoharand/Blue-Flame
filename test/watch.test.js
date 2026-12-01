'use strict';
/* Run:  node test/watch.test.js    Starts a server, then the camera watcher on two folders (Canon + Sony). */
const { spawn } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'vlw-')), ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cams-')), PORT = 18081, B = `http://localhost:${PORT}`;
const canon = path.join(ROOT, 'Canon'), sony = path.join(ROOT, 'Sony'); fs.mkdirSync(canon); fs.mkdirSync(sony);
const jpeg = seed => Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.from('JFIF' + 'x'.repeat(2000) + seed), Buffer.from([0xFF, 0xD9])]);
fs.writeFileSync(path.join(canon, 'OLD_before_start.jpg'), jpeg('old'));
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DATA_DIR: DATA, ADMIN_PASSWORD: 'correct-horse-12', ADMIN_EMAIL: 'a@b.io' }, stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms)); let cookie = '', ok = 0, bad = 0;
const H = x => ({ 'X-Requested-With': 'blueflame', 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...x });
const J = async (m, p, b, h) => { const r = await fetch(B + p, { method: m, headers: H(h), body: b ? JSON.stringify(b) : undefined }); return { r, j: await r.json().catch(() => null) }; };
const t = async (n, f) => { try { await f(); ok++; console.log('  ok  ' + n); } catch (e) { bad++; console.error('  FAIL ' + n + '\n       ' + e.message); } };
const watcher = (token, extra = []) => { const p = spawn(process.execPath, [path.join(__dirname, '..', 'watch-folder.js'), '--server', B, '--token', token, '--event', 'Live Wedding', '--watch', canon + '=Canon', '--watch', sony + '=Sony', ...extra], { cwd: ROOT }); p.out = ''; p.stdout.on('data', d => p.out += d); p.stderr.on('data', d => p.out += d); return p; };
(async () => {
  for (let i = 0; i < 40; i++) { try { await fetch(B + '/api/health'); break; } catch (e) { await sleep(100); } }
  const l = await fetch(B + '/api/auth/login', { method: 'POST', headers: H(), body: JSON.stringify({ email: 'a@b.io', password: 'correct-horse-12' }) }); cookie = l.headers.get('set-cookie').split(';')[0];
  const ev = (await J('POST', '/api/events', { name: 'Live Wedding' })).j.event; await J('PATCH', '/api/events/' + ev.id, { status: 'Live' });
  const tk = (await J('POST', '/api/auth/tokens', { label: 'Test laptop' })).j.token; let w;
  await t('uploader token can only do uploads (not admin things)', async () => {
    const bearer = { Authorization: 'Bearer ' + tk, Cookie: '' }; const saved = cookie; cookie = '';
    assert.equal((await J('GET', '/api/events', null, bearer)).r.status, 200); assert.equal((await J('GET', '/api/stats', null, bearer)).r.status, 401); assert.equal((await J('POST', '/api/auth/tokens', {}, bearer)).r.status, 401);
    assert.equal((await J('GET', '/api/events', null, { Authorization: 'Bearer vlu_' + 'z'.repeat(40) })).r.status, 401); cookie = saved;
  });
  w = watcher(tk); await sleep(1800);
  await t('photos from two cameras are uploaded, labelled by camera', async () => {
    const half = jpeg('canon1').subarray(0, 900); fs.writeFileSync(path.join(canon, 'IMG_0001.JPG'), half); await sleep(1500); /* still being transferred */
    fs.appendFileSync(path.join(canon, 'IMG_0001.JPG'), jpeg('canon1').subarray(900));
    fs.writeFileSync(path.join(sony, 'DSC00001.jpg'), jpeg('sony1')); fs.writeFileSync(path.join(canon, '.hidden.jpg'), jpeg('h')); fs.writeFileSync(path.join(canon, 'x.jpg.part'), jpeg('p'));
    for (let i = 0; i < 30; i++) { const ph = (await J('GET', `/api/events/${ev.id}/photos`)).j.photos; if (ph.length >= 2) break; await sleep(500); }
    const ph = (await J('GET', `/api/events/${ev.id}/photos`)).j.photos; assert.equal(ph.length, 2, JSON.stringify(ph.map(p => p.name))); assert.deepEqual(ph.map(p => p.src).sort(), ['Canon', 'Sony']);
    assert.ok(!ph.some(p => /OLD|hidden|part/.test(p.name)), 'old/hidden/partial files must not upload');
  });
  await t('same photo arriving from both cameras is not stored twice', async () => {
    fs.writeFileSync(path.join(sony, 'DSC00002.jpg'), jpeg('canon1')); await sleep(4500);
    assert.equal((await J('GET', `/api/events/${ev.id}/photos`)).j.photos.length, 2); assert.match(w.out, /Already there|Duplicate/);
  });
  await t('pending list tells the admin page what still needs indexing', async () => { const p = (await J('GET', `/api/events/${ev.id}/pending`)).j.photos; assert.equal(p.length, 2); assert.ok(p.every(x => x.f && x.t && x.w)); });
  await t('restarting the watcher does not re-upload', async () => {
    w.kill('SIGINT'); await sleep(500); const before = (await J('GET', `/api/events/${ev.id}/photos`)).j.photos.length;
    w = watcher(tk, ['--backfill']); await sleep(6000); assert.equal((await J('GET', `/api/events/${ev.id}/photos`)).j.photos.length, before + 1, 'backfill adds only the one old photo'); assert.ok(!/Uploaded +IMG_0001/.test(w.out));
  });
  await t('revoked token stops the watcher cleanly', async () => {
    const id = (await J('GET', '/api/auth/tokens')).j.tokens[0].id; await J('DELETE', '/api/auth/tokens/' + id); w.kill('SIGINT'); const w2 = watcher(tk); await sleep(1500); assert.match(w2.out, /check the token|Could not reach/); w2.kill();
  });
  w.kill(); console.log(`\n${ok} checks passed${bad ? ', ' + bad + ' FAILED' : ''}`); srv.kill(); setTimeout(() => process.exit(bad ? 1 : 0), 300);
})();
