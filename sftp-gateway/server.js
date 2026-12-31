'use strict';
const fs=require('node:fs'),crypto=require('node:crypto'),net=require('node:net');
const {Server,utils}=require('ssh2');
const {config,credentials,createUploader,createAdmission,attach}=require('./core');
// Local validation only: do not open a public listener on the laptop. No shell,
// exec, forwarding, filesystem access or anonymous accounts are provided.
// Fixed-window password attempts per source, with bounded state and a global
// ceiling. No credential or address is written to logs. A restart resets it.
function createAuthBudget({perIp=20,total=120,windowMs=60000,maxSources=1024,now=Date.now}={}){
  if(![perIp,total,windowMs,maxSources].every(Number.isSafeInteger)||Math.min(perIp,total,windowMs,maxSources)<1)throw Error('Invalid auth budget');
  let windowStart=now(),count=0;const sources=new Map();
  return {take(ip){const at=now();if(at-windowStart>=windowMs||at<windowStart){windowStart=at;count=0;sources.clear();}const used=sources.get(ip)||0;if(count>=total||used>=perIp||(!sources.has(ip)&&sources.size>=maxSources))return false;sources.set(ip,used+1);count++;return true;},size:()=>sources.size};
}
async function start({c,hostKey,uploader,resolveCredentials,port=0,maxConnections=4,maxTransfers=2,maxPerCredential=1,authBudget=createAuthBudget(),headerTimeoutMs=15000}){
  if(!Number.isInteger(maxConnections)||maxConnections<1||maxConnections>32||!Number.isInteger(maxTransfers)||maxTransfers<1||maxTransfers>8||maxTransfers>maxConnections||!Number.isInteger(maxPerCredential)||maxPerCredential<1||maxPerCredential>4)throw Error('Invalid gateway concurrency limits');
  if(!resolveCredentials){uploader=uploader||createUploader(c);resolveCredentials=async(user,password)=>credentials(c,user,password)?{c,uploader}:null;}
  if(!Number.isSafeInteger(headerTimeoutMs)||headerTimeoutMs<50||headerTimeoutMs>30000)throw Error('Invalid handshake timeout');
  const clients=new Set(),sockets=new Set(),headers=new Map(),admission=createAdmission(maxTransfers),bindings=new Map();
  const metrics={accepted:0,rejected:0,rateLimited:0,headerTimedOut:0,peakConnections:0,peakTransfers:0};
  const socketId=(ip,port)=>JSON.stringify([ip,port]);
  const boundedAdmission={take(){const release=admission.take();if(release)metrics.peakTransfers=Math.max(metrics.peakTransfers,admission.active);return release;}};
  const server=new Server({hostKeys:[hostKey]},(client,info)=>{
    const pending=headers.get(socketId(info.ip,info.port));if(pending){clearTimeout(pending);headers.delete(socketId(info.ip,info.port));}
    client.on('error',()=>client.end());
    if(clients.size>=maxConnections){metrics.rejected++;client.end();return;}
    clients.add(client);metrics.peakConnections=Math.max(metrics.peakConnections,clients.size);let authenticated=false,authInProgress=false,attempts=0,sessionCreated=false,adapter,binding,bindingId;
    const handshake=setTimeout(()=>{if(!authenticated)client.end();},15000);
    let lifetime=setTimeout(()=>client.end(),15*60000);
    client.on('close',()=>{clearTimeout(handshake);clearTimeout(lifetime);adapter?.close();clients.delete(client);if(bindingId){const n=(bindings.get(bindingId)||1)-1;if(n)bindings.set(bindingId,n);else bindings.delete(bindingId);}});
    client.on('authentication',async ctx=>{
      if(authInProgress||authenticated||++attempts>5||ctx.method!=='password'||typeof ctx.username!=='string'||ctx.username.length>40||typeof ctx.password!=='string'||ctx.password.length>128){ctx.reject(['password']);if(attempts>5)client.end();return;}
      if(!authBudget.take(info.ip)){metrics.rateLimited++;metrics.rejected++;ctx.reject(['password']);client.end();return;}
      authInProgress=true;try{const candidate=await resolveCredentials(ctx.username,ctx.password);const allowed=candidate&&await candidate.uploader.authorize();if(!clients.has(client))return;const id=candidate?.credentialId||candidate?.c?.event;if(!allowed||!id||Date.now()>=candidate.c.expires||(bindings.get(id)||0)>=maxPerCredential){metrics.rejected++;ctx.reject(['password']);return;}bindingId=id;bindings.set(id,(bindings.get(id)||0)+1);binding=candidate;authenticated=true;metrics.accepted++;clearTimeout(handshake);clearTimeout(lifetime);lifetime=setTimeout(()=>client.end(),Math.max(1,Math.min(15*60000,binding.c.expires-Date.now())));ctx.accept();}catch{if(clients.has(client)){metrics.rejected++;try{ctx.reject(['password']);}catch{client.end();}}}finally{authInProgress=false;}
    });
    client.on('ready',()=>{
      client.on('session',(accept,reject)=>{if(!authenticated||sessionCreated||Date.now()>=binding.c.expires)return reject();sessionCreated=true;const session=accept();let opened=false;
        session.on('sftp',(acceptSftp,rejectSftp)=>{if(opened||Date.now()>=binding.c.expires)return rejectSftp();opened=true;adapter=attach(acceptSftp(),{...binding,admission:boundedAdmission});});
        for(const op of ['exec','shell','subsystem','pty','env','x11','auth-agent'])session.on(op,(_,rejectRequest)=>rejectRequest?.());
      });
      for(const op of ['tcpip','openssh.streamlocal','request'])client.on(op,(_,reject)=>reject?.());
    });
  });
  // Enforce admission before any SSH identification or key exchange. Silent
  // sockets previously consumed resources before the SSH handler saw them.
  const tcp=net.createServer(socket=>{
    socket.on('error',()=>socket.destroy());
    if(sockets.size>=maxConnections){metrics.rejected++;socket.destroy();return;}
    sockets.add(socket);metrics.peakConnections=Math.max(metrics.peakConnections,sockets.size);
    const id=socketId(socket.remoteAddress,socket.remotePort),timer=setTimeout(()=>{metrics.headerTimedOut++;socket.destroy();},headerTimeoutMs);headers.set(id,timer);
    socket.once('close',()=>{sockets.delete(socket);clearTimeout(headers.get(id));headers.delete(id);});
    try{server.injectSocket(socket);}catch{socket.destroy();}
  });
  await new Promise((resolve,reject)=>{tcp.once('error',reject);tcp.listen(port,'127.0.0.1',resolve);});
  return {port:tcp.address().port,takeRecovery:()=>boundedAdmission.take(),stats:()=>({...metrics,connections:sockets.size,transfers:admission.active}),close:async()=>{for(const client of clients)client.end();for(const socket of sockets)socket.destroy();await new Promise(resolve=>tcp.close(resolve));}};
}
if(require.main===module){(async()=>{
  const port=Number(process.env.PC_SFTP_PORT||8022);if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid port');
  const hostKey=fs.readFileSync(process.env.PC_SFTP_HOST_KEY_FILE||'');const parsed=utils.parseKey(hostKey);if(parsed instanceof Error)throw Error('Invalid host key');
  const fingerprint=crypto.createHash('sha256').update(parsed.getPublicSSH()).digest('base64').replace(/=+$/,'');
  let c,resolveCredentials,queue,timer;
  if(process.env.PC_SFTP_GATEWAY_SECRET){
    const storageOrigins=new Set(String(process.env.PC_SFTP_STORAGE_ORIGINS||'').split(',').filter(Boolean).map(raw=>{const u=new URL(raw);if(u.protocol!=='https:'||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('Invalid storage origin');return u.origin;}));
    queue=await require('./queue').openQueue({dir:process.env.PC_SFTP_SPOOL_DIR||'',key:Buffer.from(process.env.PC_SFTP_QUEUE_KEY||'','base64')});
    resolveCredentials=require('./registry').createResolver({origin:process.env.PC_SFTP_API_ORIGIN,gatewaySecret:process.env.PC_SFTP_GATEWAY_SECRET,storageOrigins,queue});
  }else c=config(process.env);
  const gateway=await start({c,resolveCredentials,hostKey,port,maxConnections:Number(process.env.PC_SFTP_MAX_CONNECTIONS||4),maxTransfers:Number(process.env.PC_SFTP_MAX_TRANSFERS||2)});console.log('Local SFTP gateway ready on 127.0.0.1:'+gateway.port+'; host fingerprint SHA256:'+fingerprint);
  if(queue){const retry=()=>queue.drain(resolveCredentials,gateway.takeRecovery).catch(()=>console.error('Encrypted queue recovery unavailable'));timer=setInterval(retry,30000);retry();}
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{clearInterval(timer);gateway.close().finally(()=>process.exit(0));});
})().catch(()=>{console.error('Gateway could not start. Check isolated configuration, host key and port. No secrets printed.');process.exitCode=1;});}
module.exports={start,createAuthBudget};
