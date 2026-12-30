'use strict';
// Never load production .env or inherit payment, storage, email or database keys.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const port=Number(process.env.PIC_BROWSER_PORT||18191);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Invalid PIC_BROWSER_PORT');
const keep = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME|APPDATA|LOCALAPPDATA)$/i;
for (const key of Object.keys(process.env)) if (!keep.test(key)) delete process.env[key];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piccatchy-browser-'));
Object.assign(process.env, {
  DATA_DIR: dir, APP_MODE: 'both', PHOTO_STORAGE: 'local',
  ADMIN_EMAIL: 'fixture@piccatchy.test', ADMIN_PASSWORD: 'fixture-password-123',
  SESSION_SECRET: require('node:crypto').randomBytes(32).toString('hex'),
  PUBLIC_SITE_URL: `http://127.0.0.1:${port}`, HOST: '127.0.0.1', PORT: String(port)
});
const { handle } = require('../server');
const server = http.createServer((req, res) => {
  Promise.resolve(handle(req, res)).catch(() => {
    if (res.headersSent) return res.destroy();
    res.writeHead(500, {'Content-Type':'text/plain'}); res.end('Fixture request failed');
  });
});
server.listen(port, '127.0.0.1', () => console.log('Isolated browser fixture ready'));
// Only remove the unique fixture directory created by this process.
function cleanup() {
  if (path.dirname(path.resolve(dir)) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith('piccatchy-browser-')) {
    try { fs.rmSync(dir, {recursive:true, force:true}); } catch { /* OS may retain a lock */ }
  }
}
process.on('exit', cleanup);
for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
