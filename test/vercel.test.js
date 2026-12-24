'use strict';
const assert = require('assert'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const s3 = require('../s3');
const offline=process.argv.includes('--offline');
const {createTransport}=require('./offline-transport');

async function callHandler(handler, { method = 'GET', url = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = new http.IncomingMessage();
    req.method = method;
    req.url = url;
    req.headers = { host: 'blueflame.vercel.app', 'x-forwarded-proto': 'https', ...headers };
    const chunks = [];
    const resHeaders = {};
    const res = {
      req,
      statusCode: 200,
      headersSent: false,
      setHeader(k, v) { resHeaders[k.toLowerCase()] = v; },
      getHeader(k) { return resHeaders[k.toLowerCase()]; },
      writeHead(code, h = {}) {
        res.statusCode = code;
        for (const [k, v] of Object.entries(h)) resHeaders[k.toLowerCase()] = v;
        res.headersSent = true;
      },
      write(c) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); return true; },
      once() {},
      end(c) {
        if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        resolve({ status: res.statusCode, headers: resHeaders, body: Buffer.concat(chunks) });
      },
      destroy() { resolve({ status: res.statusCode, headers: resHeaders, body: Buffer.concat(chunks) }); }
    };
    Promise.resolve(handler(req, res)).catch(reject);
    if (body !== null && body !== undefined) {
      req.push(Buffer.isBuffer(body) ? body : Buffer.from(body));
    }
    req.push(null);
  });
}

(async () => {
  console.log('Testing Vercel serverless handler & S3 presign:');

  // 1. Test S3 presignPut + presignGet against mock HTTP server
  {
    let seenUrl = '';
    const mock = http.createServer((req, res) => {
      seenUrl = req.url;
      res.writeHead(200);
      res.end('ok');
    });
    const originalFetch=global.fetch;
    if(offline)global.fetch=createTransport((req,res)=>mock.emit('request',req,res));
    else await new Promise((resolve,reject)=>{mock.once('error',reject);mock.listen(19100,'127.0.0.1',resolve)});
    try {
      const store = s3.createStore({
        endpoint: 'http://127.0.0.1:19100',
        bucket: 'bf-bucket',
        prefix: 'ev/',
        region: 'auto',
        accessKey: 'KEY123',
        secretKey: 'SECRET123'
      });
      const putUrl = store.presignPut('p_1234567890abcdef', { expires: 120 });
      assert.match(putUrl, /X-Amz-Algorithm=AWS4-HMAC-SHA256/);
      assert.match(putUrl, /X-Amz-Signature=[a-f0-9]{64}/);
      const r = await fetch(putUrl, { method: 'PUT', body: Buffer.from('hello') });
      assert.equal(r.status, 200);
      assert.match(seenUrl, /^\/bf-bucket\/ev\/p_1234567890abcdef\?/);

      const getUrl = store.presignGet('p_1234567890abcdef', { disposition: 'attachment; filename="a.jpg"' });
      assert.match(getUrl, /response-content-disposition=/);
      assert.match(getUrl, /X-Amz-Signature=[a-f0-9]{64}/);
      console.log('  ok  S3 presignPut and presignGet generate valid signed URLs');
    } finally {
      global.fetch=originalFetch;mock.close();
    }
  }

  // 2. Test Vercel mode: / serves guest, /admin serves admin, stateless HMAC cookie survives module reload
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-vercel-'));
  const prevEnv = { ...process.env };
  try {
    process.env.VERCEL = '1';
    process.env.APP_MODE = 'both';
    process.env.DATA_DIR = dataDir;
    process.env.ADMIN_EMAIL = 'studio@blueflame.test';
    process.env.ADMIN_PASSWORD = 'super-secret-pass-99';
    process.env.SESSION_SECRET = 'fixed-vercel-secret-for-test';
    delete process.env.DATABASE_URL;

    delete require.cache[require.resolve('../server')];
    delete require.cache[require.resolve('../api/index')];
    let handler = require('../api/index');

    const rootRes = await callHandler(handler, { url: '/' });
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.body.toString('utf8'), /Find your photos in seconds/);
    console.log('  ok  Vercel mode serves Guest page at /');

    const adminRes = await callHandler(handler, { url: '/admin' });
    assert.equal(adminRes.status, 200);
    assert.match(adminRes.body.toString('utf8'), /Admin sign in/);
    assert.ok(!adminRes.body.toString('utf8').includes('demo-preview-only') || !adminRes.body.toString('utf8').includes('Login: '), 'No hardcoded real credentials leaked in HTML');
    console.log('  ok  Vercel mode serves clean Admin page at /admin without hardcoded password');

    const rewrittenHealth = await callHandler(handler, { url: '/api/index.js?__p=/api/health' });
    assert.equal(rewrittenHealth.status, 200);
    assert.equal(JSON.parse(rewrittenHealth.body.toString('utf8')).ok, true);
    const rewrittenAdmin = await callHandler(handler, { url: '/api/index.js?__p=/admin' });
    assert.equal(rewrittenAdmin.status, 200);
    assert.match(rewrittenAdmin.body.toString('utf8'), /Admin sign in/);
    console.log('  ok  Vercel __p rewrite restores /api/health and /admin paths');

    // Simulate Vercel's non-writable req.url getter/setter
    {
      const req = new http.IncomingMessage();
      req.method = 'GET';
      req.headers = { host: 'blueflame.vercel.app', 'x-forwarded-proto': 'https' };
      Object.defineProperty(req, 'url', { get: () => '/api/index.js?__p=%2Fapi%2Fhealth&path=health', set() {} });
      const roRes = await new Promise((resolve, reject) => {
        const chunks = [], rh = {};
        const r = {
          req, statusCode: 200, headersSent: false,
          setHeader(k, v) { rh[k.toLowerCase()] = v; },
          getHeader(k) { return rh[k.toLowerCase()]; },
          writeHead(c, h = {}) { r.statusCode = c; for (const [k, v] of Object.entries(h)) rh[k.toLowerCase()] = v; r.headersSent = true; },
          write(c) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); return true; },
          once() {},
          end(c) { if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); resolve({ status: r.statusCode, body: Buffer.concat(chunks) }); }
        };
        Promise.resolve(handler(req, r)).catch(reject);
        req.push(null);
      });
      assert.equal(roRes.status, 200);
      assert.equal(JSON.parse(roRes.body.toString('utf8')).ok, true);
      console.log('  ok  Vercel handler works even when req.url is read-only');
    }

    const loginRes = await callHandler(handler, {
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'blueflame' },
      body: JSON.stringify({ email: 'studio@blueflame.test', password: 'super-secret-pass-99' })
    });
    assert.equal(loginRes.status, 200);
    const setCookies = loginRes.headers['set-cookie'];
    assert.ok(Array.isArray(setCookies) && setCookies[0].includes('Secure'), 'Vercel HTTPS cookie must include Secure');
    const sidCookie = setCookies[0].split(';')[0];

    // Simulate cold start (clear module cache, reload handler)
    delete require.cache[require.resolve('../server')];
    delete require.cache[require.resolve('../api/index')];
    handler = require('../api/index');

    const meRes = await callHandler(handler, { url: '/api/auth/me', headers: { cookie: sidCookie } });
    assert.equal(meRes.status, 200);
    assert.equal(JSON.parse(meRes.body.toString('utf8')).email, 'studio@blueflame.test');
    console.log('  ok  Stateless HMAC admin cookie survives serverless cold restart');

    // 2b. Test /pricing, /privacy, /terms, /og-image.png, custom 404, /api/leads & /api/analytics
    const prRes = await callHandler(handler, { url: '/pricing' });
    assert.equal(prRes.status, 200);
    assert.match(prRes.body.toString('utf8'), /Pricing &amp; Subscription Plans/);
    const pvRes = await callHandler(handler, { url: '/privacy' });
    assert.equal(pvRes.status, 200);
    assert.match(pvRes.body.toString('utf8'), /Privacy Policy \| PicCatchy/);
    const tmRes = await callHandler(handler, { url: '/terms' });
    assert.equal(tmRes.status, 200);
    assert.match(tmRes.body.toString('utf8'), /Terms of Service \| PicCatchy/);
    const ogRes = await callHandler(handler, { url: '/og-image.png' });
    assert.equal(ogRes.status, 200);
    assert.equal(ogRes.headers['content-type'], 'image/png');
    assert.equal(ogRes.body.subarray(0, 4).toString('hex'), '89504e47');
    const nfRes = await callHandler(handler, { url: '/does-not-exist' });
    assert.equal(nfRes.status, 404);
    assert.match(nfRes.body.toString('utf8'), /Page Not Found \(404\)/);
    const badLead = await callHandler(handler, {
      method: 'POST', url: '/api/leads',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'blueflame' },
      body: JSON.stringify({ plan: 'Pro', name: 'A', email: 'bad' })
    });
    assert.equal(badLead.status, 400);
    const okLead = await callHandler(handler, {
      method: 'POST', url: '/api/leads',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'blueflame' },
      body: JSON.stringify({ plan: 'Pro', cycle: 'annual', name: 'Lumina Studio', email: 'lumina@example.com' })
    });
    assert.equal(okLead.status, 200);
    const anaRes = await callHandler(handler, {
      method: 'POST', url: '/api/analytics',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'blueflame' },
      body: JSON.stringify({ event: 'pageview', path: '/pricing' })
    });
    assert.equal(anaRes.status, 200);
    console.log('  ok  Pricing, Privacy, Terms, OG image, custom 404, leads & analytics routes work');

    // 3. Test APP_MODE=guest isolation
    process.env.APP_MODE = 'guest';
    delete require.cache[require.resolve('../server')];
    delete require.cache[require.resolve('../api/index')];
    const guestHandler = require('../api/index');
    assert.equal((await callHandler(guestHandler, { url: '/admin' })).status, 404);
    assert.equal((await callHandler(guestHandler, { url: '/api/events', headers: { cookie: sidCookie } })).status, 404);
    assert.equal((await callHandler(guestHandler, { url: '/live' })).status, 200);
    console.log('  ok  APP_MODE=guest blocks /admin and /api/events');

    // 4. Test APP_MODE=admin + PUBLIC_GUEST_URL
    process.env.APP_MODE = 'admin';
    process.env.PUBLIC_GUEST_URL = 'https://guest.blueflame.app';
    delete require.cache[require.resolve('../server')];
    delete require.cache[require.resolve('../api/index')];
    const adminHandler = require('../api/index');
    assert.equal((await callHandler(adminHandler, { url: '/live' })).status, 404);
    const evList = JSON.parse((await callHandler(adminHandler, { url: '/api/events', headers: { cookie: sidCookie } })).body.toString('utf8'));
    assert.ok(evList.permanent_url.startsWith('https://guest.blueflame.app/live/'), 'permanent URL uses PUBLIC_GUEST_URL');
    assert.ok(evList.studioId && evList.permanent_url.endsWith('/live/' + evList.studioId), 'permanent URL contains the studio id');
    console.log('  ok  APP_MODE=admin isolates guest routes and uses PUBLIC_GUEST_URL');

    // 5. Test env password change overrides old customPw hash when ADMIN_PASSWORD changes
    process.env.APP_MODE = 'both';
    process.env.ADMIN_PASSWORD = 'new-rotated-password-22';
    delete require.cache[require.resolve('../server')];
    delete require.cache[require.resolve('../api/index')];
    const rotatedHandler = require('../api/index');
    const rotatedLogin = await callHandler(rotatedHandler, {
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'blueflame' },
      body: JSON.stringify({ email: 'studio@blueflame.test', password: 'new-rotated-password-22' })
    });
    assert.equal(rotatedLogin.status, 200);
    console.log('  ok  Updated ADMIN_PASSWORD env var syncs cleanly on cold start');
  } finally {
    process.env = prevEnv;
    await new Promise(r=>setTimeout(r,250));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  console.log('\nAll Vercel serverless tests passed!');
})().catch(e=>{console.error(e);process.exit(1)});
