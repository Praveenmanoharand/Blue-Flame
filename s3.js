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
function presignUrl({ method = 'GET', url, region = 'us-east-1', accessKey, secretKey, expires = 300, extraQuery = {}, contentLength, date = new Date(), service = 's3' }) {
  const u = new URL(url), t = date.toISOString().replace(/[:-]|\.\d{3}/g, ''), d = t.slice(0, 8);
  const scope = `${d}/${region}/${service}/aws4_request`;
  u.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
  u.searchParams.set('X-Amz-Credential', `${accessKey}/${scope}`);
  u.searchParams.set('X-Amz-Date', t);
  u.searchParams.set('X-Amz-Expires', String(Math.max(1, Math.min(604800, expires))));
  const hasLength=Number.isSafeInteger(contentLength)&&contentLength>0&&method.toUpperCase()==='PUT';
  const signedHeaders=hasLength?'content-length;host':'host';
  u.searchParams.set('X-Amz-SignedHeaders', signedHeaders);
  for (const [k, v] of Object.entries(extraQuery || {})) {
    if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  }
  const uri = u.pathname.split('/').map(s => rfc(decodeURIComponent(s))).join('/') || '/';
  const q = [...u.searchParams.entries()].map(([k, v]) => [rfc(k), rfc(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(x => x.join('=')).join('&');
  const cr = [method.toUpperCase(), uri, q, (hasLength?`content-length:${contentLength}\n`:'')+`host:${u.host}\n`, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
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
    namespace: sha(base),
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
    // Verbose multi-delete: confirm each exact key, never trust HTTP 200 alone.
    // Unsupported providers/prefixes fall back to the existing individual DELETE path.
    async delMany(names) {
      if(!Array.isArray(names)||!names.length||names.length>1000)throw Error('Invalid S3 delete batch');
      const prefix=c.prefix||'';
      if(!/^[A-Za-z0-9._/-]*$/.test(prefix)||names.some(n=>!/^(?:upload_)?p_[a-f0-9]{16}(?:\.t|\.w)?$/.test(n)))return null;
      const keys=new Map(names.map(n=>[prefix+n,n]));
      const body=Buffer.from('<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'+[...keys.keys()].map(k=>'<Object><Key>'+k+'</Key></Object>').join('')+'</Delete>');
      const u=c.endpoint.replace(/\/$/,'')+'/'+c.bucket+'?delete=';
      const h=sign({method:'POST',url:u,region:c.region||'us-east-1',accessKey:c.accessKey,secretKey:c.secretKey,body,headers:{'content-type':'application/xml','content-md5':crypto.createHash('md5').update(body).digest('base64')}});delete h.host;
      const r=await fetch(u,{method:'POST',headers:h,body,signal:AbortSignal.timeout(5000)});
      if([400,404,405,501].includes(r.status))return null;
      if(!r.ok)throw Error('S3 batch delete '+r.status);
      const xml=await r.text();
      if(!/<(?:\w+:)?DeleteResult(?:\s|>)/.test(xml)||!/<\/(?:\w+:)?DeleteResult\s*>/.test(xml))return null;
      const confirmed=new Set(),errors=new Set();
      for(const m of xml.matchAll(/<(?:\w+:)?(Deleted|Error)(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?\1>/g)){
        const k=/<(?:\w+:)?Key>([^<]*)<\/(?:\w+:)?Key>/.exec(m[2]);
        if(k&&keys.has(k[1]))(m[1]==='Deleted'?confirmed:errors).add(keys.get(k[1]));
      }
      for(const n of errors)confirmed.delete(n);
      return confirmed.size||errors.size?confirmed:null;
    },
    presignGet(n, opts = {}) {
      const extraQuery = {};
      if (opts.disposition) extraQuery['response-content-disposition'] = opts.disposition;
      if (opts.contentType) extraQuery['response-content-type'] = opts.contentType;
      return presignUrl({ method: 'GET', url: base + encodeURIComponent(n), region: c.region || 'us-east-1', accessKey: c.accessKey, secretKey: c.secretKey, expires: opts.expires || 300, extraQuery });
    },
    presignPut(n, opts = {}) {
      return presignUrl({ method: 'PUT', url: base + encodeURIComponent(n), region: c.region || 'us-east-1', accessKey: c.accessKey, secretKey: c.secretKey, expires: opts.expires || 300, contentLength:opts.contentLength });
    },
  };
}
// Only known Tigris HTTPS hosts; callers must still validate the signed ticket.
function isTigrisHttpsOrigin(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && (!u.port || u.port === '443') &&
      (u.hostname === 't3.storage.dev' || u.hostname === 'storage.tigris.dev' || u.hostname.endsWith('.storage.tigris.dev'));
  } catch { return false; }
}
module.exports = { sign, presignUrl, createStore, isTigrisHttpsOrigin };
