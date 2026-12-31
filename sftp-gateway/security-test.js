'use strict';
const assert=require('node:assert/strict'),net=require('node:net'),crypto=require('node:crypto');
const {Client,utils}=require('ssh2'),{start,createAuthBudget}=require('./server');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const hostKey=crypto.generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'pkcs1',format:'pem'}}).privateKey;
const publicKey=utils.parseKey(hostKey).getPublicSSH();
async function raw(port){const s=net.createConnection({host:'127.0.0.1',port});s.on('error',()=>{});s.resume();await new Promise(resolve=>s.once('connect',resolve));return s;}
function auth(port,password){return new Promise((resolve,reject)=>{const c=new Client();let error,ready=false;c.on('error',e=>{error=error||e;c.end();});c.once('ready',()=>{ready=true;c.end();});c.once('close',()=>ready?resolve():reject(error||Error('Connection closed')));c.connect({host:'127.0.0.1',port,username:'fixture',password,hostVerifier:k=>Buffer.from(k).equals(publicKey),readyTimeout:3000});});}
(async()=>{
 let time=0;const budget=createAuthBudget({perIp:2,total:3,maxSources:2,windowMs:100,now:()=>time});
 assert.ok(budget.take('a'));assert.ok(budget.take('a'));assert.equal(budget.take('a'),false);assert.ok(budget.take('b'));assert.equal(budget.take('c'),false);assert.equal(budget.size(),2);time=101;assert.ok(budget.take('c'));assert.equal(budget.size(),1);
 const bounded=createAuthBudget({perIp:5,total:20,maxSources:1});assert.ok(bounded.take('first'));assert.equal(bounded.take('other'),false);
 let lookups=0;const gateway=await start({hostKey,maxConnections:2,maxTransfers:1,headerTimeoutMs:250,authBudget:createAuthBudget({perIp:2,total:4}),resolveCredentials:async(user,pass)=>{lookups++;return pass==='valid'?{credentialId:'fixture',c:{expires:Date.now()+60000},uploader:{authorize:async()=>true}}:null;}});
 try{
  const a=await raw(gateway.port),b=await raw(gateway.port),c=await raw(gateway.port);await new Promise(resolve=>c.destroyed?resolve():c.once('close',resolve));assert.equal(gateway.stats().peakConnections,2);assert.ok(gateway.stats().rejected>=1);
  await delay(400);assert.ok(a.destroyed&&b.destroyed);assert.equal(gateway.stats().headerTimedOut,2);assert.equal(gateway.stats().connections,0);
  await assert.rejects(auth(gateway.port,'wrong'));await delay(40);await assert.rejects(auth(gateway.port,'wrong'));await delay(40);await assert.rejects(auth(gateway.port,'valid'));assert.equal(lookups,2);assert.ok(gateway.stats().rateLimited>=1);
  console.log('PASS raw TCP admission, silent handshake expiry, bounded authentication budget and no upstream lookup after rate limit');
 }finally{await gateway.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
