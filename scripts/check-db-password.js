'use strict';
// Password is received through stdin as UTF-8 base64, never as a CLI argument.
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const envPath = path.resolve(__dirname, '../.env');
(async () => {
  const original = fs.readFileSync(envPath, 'utf8');
  const matches = [...original.matchAll(/^\s*DATABASE_URL\s*=([^\r\n]*)/gm)];
  if (matches.length !== 1) throw new Error('Expected exactly one DATABASE_URL in .env');
  const url = new URL(process.env.DATABASE_URL);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('Invalid DATABASE_URL scheme');
  const input = fs.readFileSync(0, 'utf8').trim();
  const password = Buffer.from(input, 'base64').toString('utf8');
  if (!password) throw new Error('No password provided');
  const updated = new URL(url.href);
  updated.password = encodeURIComponent(password);
  if (decodeURIComponent(updated.password) !== password) throw new Error('Password encoding verification failed');
  const useSsl = process.env.PGSSL === '1' || (!/sslmode=disable/i.test(updated.href) && !['localhost','127.0.0.1','::1','[::1]'].includes(updated.hostname));
  // Match the existing application's SSL behavior, without changing its configuration.
  const client = new Client({
    connectionString: updated.href,
    ssl: useSsl ? {rejectUnauthorized:false} : undefined,
    connectionTimeoutMillis: 12000,
    query_timeout: 12000
  });
  try {
    await client.connect();
    const result = await client.query('SELECT 1 AS ok');
    if (result.rows[0]?.ok !== 1) throw new Error('Connection validation failed');
    console.log('PostgreSQL authentication successful. Read-only query passed.');
  } catch (error) {
    const code = error.code || error.name || 'UNKNOWN';
    console.error('Connection failed (' + code + '). .env was not changed.');
    if (code === '28P01') console.error('Supabase rejected the entered database password for this configured project/role. Check the project and reset the database password if necessary.');
    else if (code === 'XX000') console.error('Check the exact host and username in the Supabase Connect dialog.');
    else if (code === 'EACCES') console.error('Local network access was denied.');
    process.exitCode = 1;
    return;
  } finally { await client.end().catch(() => {}); }
  if (!process.argv.includes('--save')) {
    console.log('No configuration was changed. Re-run with -Save to store the verified password.');
    return;
  }
  if (fs.readFileSync(envPath, 'utf8') !== original) throw new Error('.env changed during the test; not saving');
  const next = original.replace(/^[ \t]*DATABASE_URL[ \t]*=[^\r\n]*/m, () => 'DATABASE_URL=' + updated.href);
  const temp = envPath + '.verified-' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temp, next, { encoding:'utf8', flag:'wx', mode:0o600 });
    fs.renameSync(temp, envPath);
  } finally { if(fs.existsSync(temp)) fs.unlinkSync(temp); }
  console.log('Updated DATABASE_URL in .env using the verified password; other settings unchanged.');
})().catch(e => { console.error('Diagnostic failed:', e.code || e.name, '- .env was not deliberately changed.'); process.exitCode=1; });
