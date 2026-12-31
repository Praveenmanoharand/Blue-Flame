'use strict';
// Actual encrypted SFTP sessions; upstream receipts are a synthetic in-memory
// adapter. No production API, database, object store or external traffic.
const assert=require('node:assert/strict'),crypto=require('node:crypto'),{Client,utils}=require('ssh2'),{start}=require('./server');
const {performance}=require('node:perf_hooks');
const key=crypto.generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'pkcs1',format:'pem'}}).privateKey,publicKey=utils.parseKey(key).getPublicSSH();
const hash=b=>crypto.createHash('sha256').update(b).digest('hex'),call=(o,m,...a)=>new Promise((resolve,reject)=>o[m](...a,(e,v)=>e?reject(e):resolve(v)));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function main(){
 const users=Array.from({length:8},(_,i)=>({user:'fixture-'+i,pass:crypto.randomBytes(24).toString('hex'),event:'event-'+i}));
 const bytes=await Promise.all(users.map((_,i)=>require('sharp')({create:{width:640,height:480,channels:3,background:{r:i*20,g:100,b:180}}}).jpeg().toBuffer()));
 const receipts=new Map(),clients=new Set();let active=0,peak=0;
 const gateway=await start({hostKey:key,maxConnections:8,maxTransfers:4,resolveCredentials:async(user,pass)=>{
  const i=users.findIndex(x=>x.user===user&&x.pass===pass);if(i<0)return null;const u=users[i];return {credentialId:u.user,c:{event:u.event,expires:Date.now()+60000,maxBytes:1000000},uploader:{authorize:async()=>true,upload:async(name,b)=>{active++;peak=Math.max(peak,active);try{await delay(30);assert.equal(hash(b),hash(bytes[i]));assert.equal(name,'capture.jpg');assert.ok(!receipts.has(u.event));receipts.set(u.event,hash(b));return {id:'photo-'+i};}finally{active--;}}}};
 }});
 function connect(u){return new Promise((resolve,reject)=>{const c=new Client();clients.add(c);c.on('error',reject);c.once('close',()=>{clients.delete(c);reject(Error('Connection closed before ready'));});c.once('ready',()=>resolve(c));c.connect({host:'127.0.0.1',port:gateway.port,username:u.user,password:u.pass,hostVerifier:k=>Buffer.from(k).equals(publicKey),readyTimeout:5000});});}
 try{
  const startAt=performance.now(),sessions=await Promise.all(users.map(async u=>call(await connect(u),'sftp')));
  const first=await Promise.all(sessions.slice(0,4).map(s=>call(s,'open','capture.jpg','w')));
  await assert.rejects(call(sessions[4],'open','capture.jpg','w')); // fifth transfer must wait, not silently commit
  async function finish(i,h){const s=sessions[i],b=bytes[i];for(let off=0;off<b.length;off+=2048){const chunk=b.subarray(off,off+2048);await call(s,'write',h,chunk,0,chunk.length,off);}await call(s,'close',h);}
  await Promise.all(first.map((h,i)=>finish(i,h)));
  const next=await Promise.all(sessions.slice(4).map(s=>call(s,'open','capture.jpg','w')));await Promise.all(next.map((h,i)=>finish(i+4,h)));
  assert.equal(receipts.size,8);assert.equal(gateway.stats().peakConnections,8);assert.equal(gateway.stats().peakTransfers,4);assert.equal(peak,4);assert.equal(gateway.stats().transfers,0);
  console.log('PASS 8 simultaneous authenticated SFTP clients; four concurrent transfers, backpressure/retry, eight isolated byte-exact synthetic receipts; '+Math.round(performance.now()-startAt)+' ms, RSS '+Math.round(process.memoryUsage().rss/1048576)+' MiB (loopback, simulated upstream only)');
 }finally{for(const c of clients)c.end();await gateway.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
