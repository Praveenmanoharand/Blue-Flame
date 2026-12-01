'use strict';
/* Downloads face-api, its models and the QR library into public/ so your own server serves them
   (faster for guests, works offline, no third-party CDN).   Run once:  node scripts/get-assets.js */
const https = require('https'), http = require('http'), fs = require('fs'), path = require('path');
const PUB = process.env.PUBLIC_DIR || path.join(__dirname, '..', 'public');
const BASE = process.env.FACE_BASE || 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.13/';
const QR = process.env.QR_URL || 'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js';
function get(url, hops = 5) {
  return new Promise((ok, no) => {
    (url.startsWith('https') ? https : http).get(url, { headers: { 'User-Agent': 'vowlens' } }, r => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && hops > 0) { r.resume(); return ok(get(new URL(r.headers.location, url).href, hops - 1)); }
      if (r.statusCode !== 200) { r.resume(); return no(new Error(url + ' -> HTTP ' + r.statusCode)); }
      const a = []; r.on('data', c => a.push(c)); r.on('end', () => ok(Buffer.concat(a)));
    }).on('error', no);
  });
}
async function save(rel, url) { const fp = path.join(PUB, rel); fs.mkdirSync(path.dirname(fp), { recursive: true }); const b = await get(url); fs.writeFileSync(fp, b); console.log('  saved', rel, Math.round(b.length / 1024) + ' KB'); }
(async () => {
  console.log('Downloading assets into', PUB);
  await save('vendor/face-api.js', BASE + 'dist/face-api.js');
  for (const m of ['tiny_face_detector_model', 'face_landmark_68_model', 'face_recognition_model']) {
    const man = m + '-weights_manifest.json'; await save('models/' + man, BASE + 'model/' + man);
    for (const g of JSON.parse(fs.readFileSync(path.join(PUB, 'models', man), 'utf8'))) for (const p of g.paths) await save('models/' + p, BASE + 'model/' + p);
  }
  try { await save('vendor/qrcode.min.js', QR); } catch (e) { console.log('  (QR library skipped: ' + e.message + ')'); }
  console.log('Done. Restart the server. Pages now load these files from your own server.');
})().catch(e => { console.error('Failed:', e.message); process.exit(1); });
