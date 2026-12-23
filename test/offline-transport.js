'use strict';
const {Readable, Writable} = require('node:stream');
const zlib = require('node:zlib');
function createTransport(handler) {
  return async function fetchOffline(url, init = {}) {
    const u = new URL(url, 'http://localhost');
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const req = Readable.from(init.body == null ? [] : [Buffer.from(init.body)]);
    Object.assign(req,{method:init.method||'GET',url:u.pathname+u.search,headers:{host:u.host,...headers},socket:{remoteAddress:'127.0.0.1'}});
    const chunks=[];
    const res=new Writable({write(chunk,enc,done){chunks.push(Buffer.from(chunk));done()}});
    const responseHeaders=new Headers();
    res.req=req;res.statusCode=200;res.headersSent=false;
    res.setHeader=(k,v)=>responseHeaders.set(k,v);
    res.getHeader=k=>responseHeaders.get(k);
    res.writeHead=(status,hd={})=>{res.statusCode=status;for(const [k,v] of Object.entries(hd))responseHeaders.set(k,v);res.headersSent=true;return res};
    const finished=new Promise((resolve,reject)=>{res.once('finish',resolve);res.once('error',reject)});
    await handler(req,res);await finished;
    let data=Buffer.concat(chunks);
    const encoding=responseHeaders.get('content-encoding');
    if(encoding==='br' && data.length)data=zlib.brotliDecompressSync(data);
    if(encoding==='gzip' && data.length)data=zlib.gunzipSync(data);
    return new Response([204,205,304].includes(res.statusCode)?null:data,{status:res.statusCode,headers:responseHeaders});
  };
}
module.exports={createTransport};
