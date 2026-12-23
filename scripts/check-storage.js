'use strict';
const required=['S3_BUCKET','S3_ENDPOINT','S3_ACCESS_KEY','S3_SECRET_KEY'];
const missing=required.filter(k=>!process.env[k]||/[<>]|your-r2/.test(process.env[k]));
if(missing.length){console.log('Shared storage not configured. Missing or placeholder: '+missing.join(', '));console.log('Free remains local; configure private S3/R2 for paid hosted galleries. No credentials printed.');process.exitCode=1;}else{
 try{const url=new URL(process.env.S3_ENDPOINT);if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw Error('Use an HTTPS S3 endpoint origin without a path or credentials.');if(url.hostname.endsWith('.r2.cloudflarestorage.com')&&process.env.S3_REGION!=='auto')throw Error('Set S3_REGION=auto for Cloudflare R2.');console.log('Storage configuration looks valid. This is a configuration check only; no object or network request was made.');}catch(e){console.error(e.message);process.exitCode=1;}
}
