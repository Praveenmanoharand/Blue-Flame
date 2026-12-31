'use strict';
const crypto=require('node:crypto'),{models}=require('./public/piccatchy-sftp-models');
const digest=v=>crypto.createHash('sha256').update(v).digest();
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length<=256&&b.length<=256&&crypto.timingSafeEqual(digest(a),digest(b));
function settings(env){
 const host=String(env.PC_SFTP_PUBLIC_HOST||''),port=Number(env.PC_SFTP_PUBLIC_PORT||22),fingerprint=String(env.PC_SFTP_FINGERPRINT||''),secret=String(env.PC_SFTP_GATEWAY_SECRET||'');
 const certified=new Set(String(env.PC_SFTP_CERTIFIED_MODELS||'').split(',').map(x=>x.trim()).filter(x=>models.some(m=>m.id===x)));
 const enabled=env.PC_SFTP_ENABLED==='1'&&/^[a-z0-9][a-z0-9.-]{2,252}$/i.test(host)&&Number.isInteger(port)&&port>0&&port<=65535&&/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)&&secret.length>=32&&secret.length<=256&&certified.size>0;
 return {enabled,host,port,fingerprint,secret,certified};
}
const active=(t,at)=>t.kind!=='sftp'||Number.isSafeInteger(t.expires)&&t.expires>at;
function gatewayAllowed(req,cfg){return cfg.enabled&&equal(req.headers['x-pc-sftp-gateway'],cfg.secret);}
function canUsePath(session,method,pn){if(!session.sftp)return true;if(method==='POST'&&pn==='/api/connect/sftp/auth')return true;const base='/api/events/'+session.eventId;return method==='GET'&&pn===base+'/upload-quota'||method==='POST'&&['/has','/photos','/photos/presign','/photos/complete'].some(s=>pn===base+s);}
module.exports={settings,active,gatewayAllowed,canUsePath,equal,models};
