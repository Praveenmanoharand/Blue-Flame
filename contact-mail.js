'use strict';
const RECIPIENT='piccatchy@gmail.com';
const CATEGORIES=new Set(['Sales & partnership','Account & billing','Camera setup & upload','Guest photo delivery','Privacy & data','Other']);
const EMAIL=/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$/;
function validEmail(s){return typeof s==='string'&&s.length<=200&&EMAIL.test(s)&&!s.includes('..');}
function validateContact(input){
 if(!input||Array.isArray(input)||typeof input!=='object')return null;
 if(input.website!==undefined&&input.website!=='')return null;
 const {name,email,category,message}=input;
 if([name,email,category,message].some(x=>typeof x!=='string'))return null;
 if(name.length>100||email.length>200||message.length>1500||/[\u0000-\u001f\u007f]/.test(name)||/[\u0000-\u001f\u007f]/.test(email)||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(message))return null;
 const data={name:name.trim(),email:email.trim(),category:category.trim(),message:message.trim()};
 if(!data.name||!validEmail(data.email)||!CATEGORIES.has(data.category)||data.message.length<10)return null;
 return data;
}
function config(env){
 if(env.CONTACT_SMTP_ENABLED!=='1')return null;
 const host=String(env.CONTACT_SMTP_HOST||'smtp.gmail.com').trim(),port=Number(env.CONTACT_SMTP_PORT||465),user=String(env.CONTACT_SMTP_USER||'').trim(),pass=String(env.CONTACT_SMTP_PASS||'');
 if(!/^[a-zA-Z0-9.-]+$/.test(host)||![465,587].includes(port)||!validEmail(user)||!pass.trim())return null;
 return {host,port,user,pass};
}
// Inject transport factory for offline tests; the production factory uses Nodemailer.
function createContactMailer(env=process.env,createTransport){
 const cfg=config(env);
 if(!cfg)return null;
 const transport=(createTransport||((opts)=>require('nodemailer').createTransport(opts)))({
   host:cfg.host,port:cfg.port,secure:cfg.port===465,requireTLS:cfg.port===587,
   auth:{user:cfg.user,pass:cfg.pass},tls:{minVersion:'TLSv1.2',rejectUnauthorized:true},
   connectionTimeout:5000,greetingTimeout:5000,socketTimeout:10000,dnsTimeout:4000,socketCloseTimeout:0,
   disableFileAccess:true,disableUrlAccess:true,pool:false
 });
 return async(data)=>{
   const safe=validateContact(data);
   if(!safe)throw Error('Invalid contact message');
   const info=await transport.sendMail({
     from:{name:'PicCatchy Contact',address:cfg.user},to:RECIPIENT,replyTo:{address:safe.email},
     subject:'PicCatchy enquiry: '+safe.category,
     text:['Name: '+safe.name,'Email: '+safe.email,'Category: '+safe.category,'','Message:',safe.message].join('\n'),
     disableFileAccess:true,disableUrlAccess:true,signal:AbortSignal.timeout(15000)
   });
   if(!Array.isArray(info?.accepted)||!info.accepted.some(x=>String(x).toLowerCase()===RECIPIENT))throw Error('SMTP recipient not accepted');
   return true;
 };
}
module.exports={RECIPIENT,validateContact,config,createContactMailer};