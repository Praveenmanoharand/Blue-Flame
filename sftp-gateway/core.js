'use strict';
// One isolated gateway credential maps to exactly one existing event. This
// prototype never exposes a filesystem, camera credentials, or cloud keys.
const crypto=require('node:crypto');
const MAX=25000000, STATUS={OK:0,EOF:1,NO_SUCH_FILE:2,PERMISSION_DENIED:3,FAILURE:4,OP_UNSUPPORTED:8};
const OPEN={READ:1,WRITE:2,APPEND:4,CREAT:8,TRUNC:16,EXCL:32};
const sha=v=>crypto.createHash('sha256').update(v).digest();
function config(env){
  const url=new URL(env.PC_SFTP_API_ORIGIN||'');
  if(!(url.protocol==='https:'||url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname))||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('Invalid API origin');
  const event=String(env.PC_SFTP_EVENT||''),token=String(env.PC_SFTP_UPLOAD_TOKEN||''),user=String(env.PC_SFTP_USER||''),password=String(env.PC_SFTP_PASSWORD||''),fn=String(env.PC_SFTP_FUNCTION||'');
  if(!/^e_[\w-]{4,64}$/.test(event)||!/^vlu_[\w-]{20,80}$/.test(token)||!/^[-a-zA-Z0-9_]{3,40}$/.test(user)||password.length<24||password.length>128||/[\x00-\x1f\x7f]/.test(password)||password===token||fn.length>40||/[\x00-\x1f\x7f]/.test(fn))throw Error('Invalid gateway credential or event');
  const expires=Date.parse(env.PC_SFTP_EXPIRES_AT||'');if(!Number.isFinite(expires)||expires<=Date.now()||expires>Date.now()+86400000)throw Error('Gateway expiry must be within the next 24 hours');
  const maxBytes=Number(env.PC_SFTP_MAX_BYTES||4200000);if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>MAX)throw Error('Invalid gateway byte cap');
  const storageOrigins=new Set(String(env.PC_SFTP_STORAGE_ORIGINS||'').split(',').filter(Boolean).map(raw=>{const u=new URL(raw);if(u.protocol!=='https:'||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('Invalid storage origin');return u.origin;}));
  return {origin:url.origin,event,token,user,passwordHash:sha(password),fn,expires,maxBytes,storageOrigins};
}
function credentials(c,user,password){return Date.now()<c.expires&&typeof user==='string'&&typeof password==='string'&&user.length<=40&&password.length<=128&&crypto.timingSafeEqual(sha(user),sha(c.user))&&crypto.timingSafeEqual(sha(password),c.passwordHash);}
function photoName(input){if(typeof input!=='string'||input.length>130)return null;const name=input.startsWith('/')?input.slice(1):input;return /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,110}\.(?:jpg|jpeg)$/i.test(name)&&!name.includes('..')?name:null;}
function createUploader(c,request=fetch){
  const base=c.origin+'/api/events/'+encodeURIComponent(c.event),headers={Authorization:'Bearer '+c.token,'X-Requested-With':'blueflame',...(c.gatewaySecret?{'X-PC-SFTP-Gateway':c.gatewaySecret}:{})};
  const live=()=>{if(Date.now()>=c.expires)throw Error('Gateway expired');};
  const call=async(method,suffix,body,rawHeaders={})=>{live();const raw=Buffer.isBuffer(body);const r=await request(base+suffix,{method,headers:{...headers,'Content-Type':raw?'application/octet-stream':'application/json',...rawHeaders},body:body===undefined?undefined:raw?body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(60000)});let j;try{j=await r.json();}catch{throw Object.assign(Error('Invalid API response'),{status:r.status});}if(r.status===409&&j.error==='duplicate')return {duplicate:true};if(!r.ok)throw Object.assign(Error('Upload rejected: HTTP '+r.status),{status:r.status});return {json:j,status:r.status};};
  return {async authorize(){const r=await call('GET','/upload-quota?bytes=1');return r.json?.allowed===true;},async upload(name,buf){
    live();if(!photoName(name)||!Buffer.isBuffer(buf)||buf.length<4||buf.length>c.maxBytes||buf[0]!==255||buf[1]!==216||buf[buf.length-2]!==255||buf[buf.length-1]!==217)throw Error('Invalid JPEG');
    const hash=sha(buf).toString('hex'),existing=await call('POST','/has',{hashes:[hash]});if(existing.json?.have?.includes(hash))return {duplicate:true};
    const q=await call('GET','/upload-quota?bytes='+buf.length);if(q.json?.allowed!==true)throw Object.assign(Error('Upload quota reached'),{status:429});
    const pre=await call('POST','/photos/presign',{size:buf.length,mime:'image/jpeg',hash});if(pre.duplicate)return pre;
    if(pre.json?.direct===true){
      const p=pre.json,u=new URL(p.uploadUrl);if(u.protocol!=='https:'||u.username||u.password||!c.storageOrigins.has(u.origin)||!/^p_[\w-]+$/.test(p.photoId)||typeof p.uploadTicket!=='string'||!p.uploadTicket)throw Error('Unapproved signed storage destination');
      live();const put=await request(u.toString(),{method:'PUT',body:buf,redirect:'error',signal:AbortSignal.timeout(60000)});if(!put.ok)throw Error('Storage upload failed');
      const done=await call('POST','/photos/complete',{photoId:p.photoId,uploadTicket:p.uploadTicket,name,size:buf.length,mime:'image/jpeg',hash,src:'SFTP',fn:c.fn});if(done.duplicate)return done;if(!done.json?.photo?.id)throw Error('No verified upload receipt');return {id:done.json.photo.id};
    }
    if(pre.json?.direct!==false)throw Error('Invalid upload routing');
    const done=await call('POST','/photos',buf,{'X-Filename':encodeURIComponent(name),'X-Source':'SFTP','X-Function':encodeURIComponent(c.fn)});if(done.duplicate)return done;if(done.status!==201||!done.json?.photo?.id)throw Error('No verified upload receipt');return {id:done.json.photo.id};
  }};
}
function createAdmission(max=2){let active=0;return {take(){if(active>=max)return null;active++;let released=false;return ()=>{if(!released){released=true;active--;}};},get active(){return active;}};}
// SFTP event adapter: write-only virtual root. Sequential writes are required;
// short, failed or disconnected uploads are never acknowledged as complete.
function attach(sftp,{c,uploader,admission}){
  const handles=new Map(),dirs=new Set();let closed=false;
  const key=h=>Buffer.isBuffer(h)?h.toString('hex'):'';
  const fresh=()=>crypto.randomBytes(16),root=p=>p==='/'||p==='.'||p==='';
  const status=(id,code)=>{if(!closed)sftp.status(id,code);};
  const response=(method,...args)=>{if(!closed)sftp[method](...args);};
  const alive=()=>!closed&&Date.now()<c.expires;
  const forget=h=>{if(handles.delete(h.key)){h.buffer=null;h.release();}};
  const finish=()=>{closed=true;dirs.clear();for(const h of handles.values())if(!h.committing)forget(h);};
  sftp.on('end',finish);sftp.on('close',finish);sftp.on('error',finish);
  const dirAttrs={mode:0o040700,size:0,uid:0,gid:0,atime:0,mtime:0};
  sftp.on('REALPATH',(id,p)=>root(p)&&alive()?response('name',id,[{filename:'/',longname:'/',attrs:dirAttrs}]):status(id,STATUS.NO_SUCH_FILE));
  for(const op of ['STAT','LSTAT'])sftp.on(op,(id,p)=>root(p)&&alive()?response('attrs',id,dirAttrs):status(id,STATUS.NO_SUCH_FILE));
  sftp.on('OPENDIR',(id,p)=>{if(!root(p)||!alive()||dirs.size>=1)return status(id,STATUS.PERMISSION_DENIED);const h=fresh();dirs.add(key(h));response('handle',id,h);});
  sftp.on('READDIR',(id,h)=>status(id,dirs.has(key(h))?STATUS.EOF:STATUS.FAILURE));
  sftp.on('OPEN',(id,p,flags,attrs)=>{
    const name=photoName(p);if(!alive()||!name||!Number.isInteger(flags)||!(flags&OPEN.WRITE)||!(flags&OPEN.CREAT)||!(flags&OPEN.TRUNC)&&!(flags&OPEN.EXCL)||flags&~(OPEN.WRITE|OPEN.CREAT|OPEN.TRUNC|OPEN.EXCL)||attrs?.size>c.maxBytes||handles.size>=1)return status(id,STATUS.PERMISSION_DENIED);
    const release=admission.take();if(!release)return status(id,STATUS.FAILURE);
    try{const h=fresh(),k=key(h);handles.set(k,{key:k,name,buffer:Buffer.allocUnsafe(c.maxBytes),size:0,release,failed:false,committing:false});response('handle',id,h);}catch{release();status(id,STATUS.FAILURE);}
  });
  sftp.on('WRITE',(id,buf,offset,data)=>{const h=handles.get(key(buf));if(!h||h.committing||h.failed)return status(id,STATUS.FAILURE);if(!alive()||!Number.isSafeInteger(offset)||offset!==h.size||!Buffer.isBuffer(data)||!data.length||data.length>c.maxBytes-h.size){h.failed=true;return status(id,STATUS.FAILURE);}data.copy(h.buffer,h.size);h.size+=data.length;status(id,STATUS.OK);});
  sftp.on('FSTAT',(id,b)=>{const h=handles.get(key(b));if(!h||h.failed||!alive())return status(id,STATUS.FAILURE);response('attrs',id,{mode:0o100600,size:h.size,uid:0,gid:0,atime:0,mtime:0});});
  sftp.on('CLOSE',async(id,b)=>{
    const k=key(b);if(dirs.delete(k))return status(id,STATUS.OK);const h=handles.get(k);if(!h||h.committing)return status(id,STATUS.FAILURE);
    if(!alive()||h.failed||!h.size){forget(h);return status(id,STATUS.FAILURE);}
    h.committing=true;try{const receipt=await uploader.upload(h.name,h.buffer.subarray(0,h.size));if(!receipt?.id&&!receipt?.duplicate)throw Error('No upload confirmation');status(id,STATUS.OK);}catch{status(id,STATUS.FAILURE);}finally{forget(h);}
  });
  for(const op of ['READ','SETSTAT','FSETSTAT','REMOVE','RMDIR','MKDIR','RENAME','READLINK','SYMLINK','EXTENDED'])sftp.on(op,id=>status(id,STATUS.OP_UNSUPPORTED));
  return {close:finish};
}
module.exports={config,credentials,photoName,createUploader,createAdmission,attach,STATUS,OPEN};
