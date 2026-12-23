'use strict';
/* Minimal S3-compatible client with AWS Signature V4. Works with Cloudflare R2, AWS S3, MinIO, Backblaze B2. No dependencies. */
const crypto = require('crypto'), { Readable } = require('stream');
const hm = (k, d, enc) => crypto.createHmac('sha256', k).update(d).digest(enc);
const sha = d => crypto.createHash('sha256').update(d).digest('hex');
const rfc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
function sign({ method, url, region = 'us-east-1', accessKey, secretKey, body = '', headers = {}, date = new Date(), service = 's3' }) {
  const u = new URL(url), t = date.toISOString().replace(/[:-]|\.\d{3}/g, ''), d = t.slice(0, 8), ph = sha(body);
  const hd = { host: u.host, 'x-amz-content-sha256': ph, 'x-amz-date': t }; for (const [k, v] of Object.entries(headers)) hd[k.toLowerCase()] = v;
  const names = Object.keys(hd).sort(), ch = names.map(k => k + ':' + String(hd[k]).trim().replace(/\s+/g, ' ') + '\n').join(''), signed = names.join(';');
  const uri = u.pathname.split('/').map(s => rfc(decodeURIComponent(s))).join('/') || '/';
  const q = [...u.searchParams.entries()].map(([k, v]) => [rfc(k), rfc(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(x => x.join('=')).join('&');
  const cr = [method, uri, q, ch, signed, ph].join('\n'), scope = `${d}/${region}/${service}/aws4_request`, sts = `AWS4-HMAC-SHA256\n${t}\n${scope}\n${sha(cr)}`;
  const k = hm(hm(hm(hm('AWS4' + secretKey, d), region), service), 'aws4_request'), sig = hm(k, sts, 'hex');
  return { ...hd, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signed}, Signature=${sig}` };
}
function presignUrl({ method = 'GET', url, region = 'us-east-1', accessKey, secretKey, expires = 300, extraQuery = {}, date = new Date(), service = 's3' }) {
  const u = new URL(url), t = date.toISOString().replace(/[:-]|\.\d{3}/g, ''), d = t.slice(0, 8);
  const scope = `${d}/${region}/${service}/aws4_request`;
  u.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
  u.searchParams.set('X-Amz-Credential', `${accessKey}/${scope}`);
  u.searchParams.set('X-Amz-Date', t);
  u.searchParams.set('X-Amz-Expires', String(Math.max(1, Math.min(604800, expires))));
  u.searchParams.set('X-Amz-SignedHeaders', 'host');
  for (const [k, v] of Object.entries(extraQuery || {})) {
    if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  }
  const uri = u.pathname.split('/').map(s => rfc(decodeURIComponent(s))).join('/') || '/';
  const q = [...u.searchParams.entries()].map(([k, v]) => [rfc(k), rfc(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(x => x.join('=')).join('&');
  const cr = [method.toUpperCase(), uri, q, `host:${u.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const sts = `AWS4-HMAC-SHA256\n${t}\n${scope}\n${sha(cr)}`;
  const k = hm(hm(hm(hm('AWS4' + secretKey, d), region), service), 'aws4_request'), sig = hm(k, sts, 'hex');
  return `${u.origin}${uri}?${q}&X-Amz-Signature=${sig}`;
}
function createStore(c) {
  const base = c.endpoint.replace(/\/$/, '') + '/' + c.bucket + '/' + (c.prefix || '');
  const req = async (method, name, body, extra) => {
    const u = base + encodeURIComponent(name); const h = sign({ method, url: u, region: c.region || 'us-east-1', accessKey: c.accessKey, secretKey: c.secretKey, body: body || '', headers: extra || {} }); delete h.host;
    return fetch(u, { method, headers: h, body: body || undefined, ...(method==='DELETE'?{signal:AbortSignal.timeout(3000)}:{}) });
  };
  return {
    kind: 's3',
    endpointOrigin: new URL(c.endpoint).origin,
    async put(n, b) { const r = await req('PUT', n, b, { 'content-type': 'application/octet-stream' }); if (!r.ok) throw new Error('S3 put ' + r.status + ' ' + (await r.text()).slice(0, 200)); },
    async open(n) { const r = await req('GET', n); if (r.status === 404) return null; if (!r.ok) throw new Error('S3 get ' + r.status); return { stream: Readable.fromWeb(r.body), size: +r.headers.get('content-length') || 0, etag:r.headers.get('etag') }; },
    async stat(n) {
      const r=await req('HEAD',n); if(r.status===404)return null;
      if(!r.ok)throw new Error('S3 head '+r.status);
      const size=Number(r.headers.get('content-length'));
      if(!Number.isSafeInteger(size)||size<0||r.headers.get('content-length')===null)throw new Error('S3 object size unavailable');
      return {size};
    },
    // Promote the exact verified staging version without forwarding full bytes
    // through the function again. The client never gets a PUT URL for the final key.
    async copyVerified(source, target, etag) {
      if(!etag)throw new Error('S3 verification requires an ETag');
      const sourcePath=new URL(base+encodeURIComponent(source)).pathname;
      const r=await req('PUT',target,undefined,{'x-amz-copy-source':sourcePath,'x-amz-copy-source-if-match':etag});
      const body=await r.text();
      if(!r.ok||/<(?:\w+:)?Error(?:\s|>)/i.test(body))throw new Error('S3 verified copy '+r.status);
    },
    async del(n) { const r = await req('DELETE', n); if (!r.ok && r.status !== 404) throw new Error('S3 delete ' + r.status); },
    presignGet(n, opts = {}) {
      const extraQuery = {};
      if (opts.disposition) extraQuery['response-content-disposition'] = opts.disposition;
      if (opts.contentType) extraQuery['response-content-type'] = opts.contentType;
      return presignUrl({ method: 'GET', url: base + encodeURIComponent(n), region: c.region || 'us-east-1', accessKey: c.accessKey, secretKey: c.secretKey, expires: opts.expires || 300, extraQuery });
    },
    presignPut(n, opts = {}) {
      return presignUrl({ method: 'PUT', url: base + encodeURIComponent(n), region: c.region || 'us-east-1', accessKey: c.accessKey, secretKey: c.secretKey, expires: opts.expires || 300 });
    },
  };
}
module.exports = { sign, presignUrl, createStore };
