#!/usr/bin/env node
'use strict';
/* VowLens FTP bridge
   ------------------------------------------------------------------
   Sony (and Canon/Nikon) cameras that support "FTP Transfer" are FTP
   *clients*: they push JPEGs to an FTP *server*. VowLens is an HTTP
   server and never listens on FTP, so this small bridge fills the gap:

       camera --FTP--> ftp-bridge.js --> inbox folder
                                            |
                                     watch-folder.js --> VowLens

   The FTP password is the pair code shown in Admin -> Connect camera
   (e.g. BF-H3X-JH4), which makes the on-screen instructions real.

   Usage:
     node ftp-bridge.js --token vlu_xxx --event "Event name"
     node ftp-bridge.js --pass BF-ABC-DEF --token vlu_xxx --event "Event"
     node ftp-bridge.js --help
*/

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const net = require('net');
const crypto = require('crypto');
const { CameraFileSystem } = require('./camera-ftp-filesystem');

/* ---------- tiny arg parser ---------- */
function parseArgs(argv) {
  const out = { watch: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { if(key==='watch')out.watch.push(next);else out[key] = next; i++; }
    else out[key] = true;
  }
  return out;
}

function readDotEnv(file) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      out[m[1]] = v;
    }
  } catch (e) { /* no .env is fine */ }
  return out;
}

function lanIP() {
  const nets = os.networkInterfaces();
  const list = [];
  for (const name of Object.keys(nets)) {
    for (const n of nets[name] || []) {
      if (n.family === 'IPv4' && !n.internal) list.push({ name, address: n.address });
    }
  }
  const score = a => a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1
    : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 2 : 3;
  list.sort((a, b) => score(a.address) - score(b.address));
  return list[0] || { name: 'loopback', address: '127.0.0.1' };
}

function printHelp() {
  console.log(`
VowLens FTP bridge

  node ftp-bridge.js [options]

Options
  --port 2121            FTP port the camera connects to (default 2121)
  --bind <LAN IPv4>     interface to listen on (default selected LAN IPv4)
  --root <dir>           inbox folder (default ./ftp-inbox)
  --user vowlens         FTP username
  --pass BF-ABC-DEF      FTP password; required; use your Connect camera pair code
  --pasv-ip <ip>         LAN IP the camera should use for passive data
  --pasv-min 30000       first passive port
  --pasv-max 30010       last passive port
  --server http://localhost:8090   VowLens server for watch-folder.js
  --token vlu_xxx        camera uploader token (Admin -> Settings)
  --event "Name"         event to upload into
  --label Sony           source label shown on photos
  --session SESSION_ID   actual wizard session to confirm
  --watch DIR[=Label]    optional additional USB/Wi-Fi tether folder (repeatable)
  --backfill             also upload files already in the inbox
  --no-watch             only run FTP; do not start watch-folder.js
  --help                 show this text

Typical use
  node ftp-bridge.js --pass BF-ABC-DEF --token vlu_xxx --event "Priya & Arun"

Sony FTP-compatible camera settings
  MENU -> Network -> FTP Transfer
    FTP Function ......... On
    Transfer file type ... JPEG
    Secure protocol ...... Off (trusted LAN only)
    Server 1
      Host Name .......... <your PC LAN IP>
      Port ............... 2121
      User Name .......... vowlens
      Password ........... <pair code>
      Passive Mode ....... On
      Destination Dir .... /
    Auto FTP Transfer .... On
`);
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { printHelp(); return; }

  let FtpSrv;
  try { ({ FtpSrv } = require('./vendor/camera-ftp')); }
  catch (e) {
    console.error('Camera FTP runtime is not installed. Run: npm install from the PicCatchy folder.');
    process.exit(1);
  }

  const port = Number(args.port || 2121);
  const bind = String(args.bind || args['pasv-ip'] || lanIP().address);
  const user = String(args.user || 'vowlens');
  const lan = String(args['pasv-ip'] || (bind === '0.0.0.0' ? lanIP().address : bind));
  const pasvMin = Number(args['pasv-min'] || 30000);
  const pasvMax = Number(args['pasv-max'] || 30010);
  const env = {...readDotEnv(path.join(__dirname,'.env')), ...process.env};
  const server = String(args.server || env.VOWLENS_SERVER || ('http://localhost:' + (env.PORT || 8080)));
  const token = args.token || env.VOWLENS_TOKEN;
  const event = args.event || env.VOWLENS_EVENT;
  if(args.session && !/^[a-zA-Z0-9_-]+$/.test(String(args.session)))throw Error('Invalid session ID');
  const inboxKey = args.session || crypto.createHash('sha256').update(JSON.stringify([server,event||'ftp-only'])).digest('hex').slice(0,16);
  const root = path.resolve(String(args.root || path.join(__dirname, 'ftp-inbox', inboxKey)));
  if(!Number.isInteger(port)||port<1||port>65535||!Number.isInteger(pasvMin)||!Number.isInteger(pasvMax)||pasvMin<1024||pasvMax>65535||pasvMin>pasvMax||(port>=pasvMin&&port<=pasvMax))throw Error('Invalid FTP or passive port range');
  if(!net.isIPv4(bind)||!net.isIPv4(lan)||lan==='0.0.0.0')throw Error('Specify a valid laptop IPv4 using --pasv-ip');

  if (!args['no-watch'] && (!token || !event)) throw new Error('Provide --token and --event, or explicitly use --no-watch.');
  fs.mkdirSync(root, { recursive: true });

  let pass = String(args.pass || env.VOWLENS_FTP_PASSWORD || '');
  // Explicit pair code required: never select another account's latest session.
  if (!pass) {
    console.error('No FTP password. Pass --pass BF-ABC-DEF (the pair code from Admin -> Connect camera).');
    process.exit(1);
  }

  const ftpServer = new FtpSrv({
    url: `ftp://${bind}:${port}`,
    pasv_url: lan,
    pasv_min: pasvMin,
    pasv_max: pasvMax,
    anonymous: false,
    timeout: 180000,
    blacklist: ['RETR','DELE','RMD','RNFR','RNTO','APPE','REST','PORT','EPRT','SITE','STOU'],
    greeting: 'VowLens FTP bridge'
  });

  ftpServer.on('login', ({ connection, username, password }, resolve, reject) => {
    const from = (connection && (connection.ip || connection.remoteAddress)) || 'camera';
    if (username === user && password === pass) {
      console.log(`[ftp] login ok    ${username} @ ${from}`);
      return resolve({ fs: new CameraFileSystem(connection,{root}) });
    }
    console.log(`[ftp] login DENIED ${username} @ ${from}`);
    return reject(new Error('invalid username or password'));
  });

  ftpServer.on('client-error', ({ context, error }) => {
    console.log(`[ftp] client error (${context || 'unknown'}): ${error && error.message}`);
  });

  try {
    await ftpServer.listen();
  } catch (e) {
    console.error(`Could not start FTP on port ${port}: ${e.message}`);
    if (e.code === 'EADDRINUSE') console.error('Another program is using that port. Try --port 2122.');
    process.exit(1);
  }

  ftpServer.on('server-error', ({error}) => console.error('[ftp] server error:',error.message));
  /* Log files as they land. */
  try {
    fs.watch(root, (evt, file) => {
      if (!file || evt !== 'rename') return;
      const p = path.join(root, file);
      try { if (fs.statSync(p).isFile()) console.log(`[ftp] received    ${file}`); } catch (e) { /* gone */ }
    });
  } catch (e) { /* watch unsupported, ignore */ }

  const pad = s => String(s).padEnd(20, ' ');
  console.log('');
  console.log('  VowLens FTP bridge is running');
  console.log('  ' + '-'.repeat(52));
  console.log('  ' + pad('Listening') + `ftp://${bind}:${port}`);
  console.log('  ' + pad('Inbox') + root);
  console.log('  ' + pad('Username') + user);
  console.log('  ' + pad('Password') + 'configured (use your private pair code)');
  console.log('  ' + pad('Passive IP') + `${lan}  ports ${pasvMin}-${pasvMax}`);
  console.log('');
  console.log('  Sony camera with FTP transfer support (menu varies by model)');
  console.log('  ' + '-'.repeat(52));
  console.log('    FTP Function ........ On');
  console.log('    Transfer file type .. JPEG');
  console.log('    Secure protocol ..... Off (trusted LAN only)');
  console.log('    Server 1');
  console.log('      Host Name ......... ' + lan);
  console.log('      Port .............. ' + port);
  console.log('      User Name ......... ' + user);
  console.log('      Password .......... <pair code from Connect camera>');
  console.log('      Passive Mode ...... On');
  console.log('      Destination Dir ... /');
  console.log('    Auto FTP Transfer ... On');
  console.log('');
  console.log('  Use a trusted private LAN; FTP is not encrypted. Never expose it to the internet.');
  console.log('  Camera and PC must be on the same Wi-Fi/router.');
  console.log('  If Windows asks about the firewall, allow it. Or run (admin):');
  console.log(`    New-NetFirewallRule -DisplayName "VowLens FTP" -Direction Inbound -Protocol TCP -LocalPort ${port},${pasvMin}-${pasvMax} -Action Allow -Profile Private -RemoteAddress LocalSubnet`);
  console.log('');

  if (args['no-watch']) {
    console.log('  [watch] disabled (--no-watch). Files stay in the inbox.');
    console.log('');
  } else if (!token || !event) {
    console.log('  [watch] not started: add --token vlu_xxx --event "Event name"');
    console.log('  [watch] or upload the inbox manually with watch-folder.js');
    console.log('');
  } else {
    const wargs = [
      path.join(__dirname, 'watch-folder.js'),
      '--server', server,
      '--event', String(event),
      '--watch', `${root}=${String(args.label || 'Sony')}`
    ];
    for(const folder of args.watch)wargs.push('--watch',folder);
    if (args.session) wargs.push('--session', String(args.session));
    if (args.function) wargs.push('--function', String(args.function));
    if (Object.hasOwn(args,'function-hex')) wargs.push('--function-hex', String(args['function-hex']));
    if (args.backfill) wargs.push('--backfill');
    if (args.compress) wargs.push('--compress');
    if (!args.root) wargs.push('--replay-folder',root); // recover only this event's dedicated FTP inbox
    if (args.watch.length && !args.backfill) console.log('[watch] Combined mode replays its FTP inbox but skips existing external tether files on first run.');
    console.log('  [watch] starting watch-folder.js ...');
    console.log('');
    const child = spawn(process.execPath, wargs, { cwd: __dirname, stdio: 'inherit', env:{...process.env,VOWLENS_TOKEN:String(token)} });
    child.on('error', err => { console.error('[watch] startup error:', err.message); stop(1); });
    child.on('exit', code => { console.error(`[watch] watcher exited (${code}); stopping FTP to avoid unprocessed uploads`); stop(code||1); });
    process.on('exit', () => { try { child.kill(); } catch (e) { /* gone */ } });
  }

  let stopping=false;
  const stop = async (code=0) => {
    if(stopping)return;stopping=true;
    console.log('\n[ftp] stopping ...');
    try { await ftpServer.close(); } catch (e) { /* already closed */ }
    process.exit(typeof code==='number'?code:0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
})().catch(e => {
  console.error('[ftp] fatal:', e && e.message ? e.message : e);
  process.exit(1);
});
