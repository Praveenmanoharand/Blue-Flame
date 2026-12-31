'use strict';
// Local release gate only. Reads configuration presence and archives, never reaches a provider.
const fs=require('node:fs'),path=require('node:path'),zlib=require('node:zlib');
const root=path.resolve(__dirname,'..'),e=process.env;
let failed=0;const check=(name,ok)=>{console.log((ok?'PASS ':'BLOCKED ')+name);if(!ok)failed++;};
const present=(k)=>!!String(e[k]||'').trim()&&!/^(your_|replace-with|<)/i.test(String(e[k]||''));
const safeUrl=(value,protocol,host)=>{try{const u=new URL(value);return u.protocol===protocol&&(!host||u.hostname===host);}catch{return false;}};
check('PostgreSQL configuration present',present('DATABASE_URL')&&/^postgres(?:ql)?:\/\//.test(e.DATABASE_URL));
check('Live Tigris endpoint and credentials present',e.S3_BUCKET==='piccatchy-photos-live'&&safeUrl(e.S3_ENDPOINT,'https:','t3.storage.dev')&&present('S3_ACCESS_KEY')&&present('S3_SECRET_KEY'));
check('Plan-based photo routing (auto)',!e.PHOTO_STORAGE||e.PHOTO_STORAGE==='auto');
check('Razorpay live key configuration present',/^rzp_live_[A-Za-z0-9]+$/.test(e.RAZORPAY_KEY_ID||'')&&present('RAZORPAY_KEY_SECRET')&&(!e.RAZORPAY_API_BASE||e.RAZORPAY_API_BASE==='https://api.razorpay.com/v1'));
check('Separate webhook secret configured',present('RAZORPAY_WEBHOOK_SECRET')&&e.RAZORPAY_WEBHOOK_SECRET!==e.RAZORPAY_KEY_SECRET);
check('Hosted retention secret configured',Buffer.byteLength(e.RETENTION_JOB_SECRET||e.CRON_SECRET||'')>=16);
check('V3 flags enabled with valid rollout date',e.QUOTA_V3_ENABLED==='1'&&e.QUOTA_V3_ADDONS_ENABLED==='1'&&Number.isFinite(Date.parse(e.QUOTA_V3_START_AT||''))&&Date.parse(e.QUOTA_V3_START_AT)<=Date.now());
// Inspect central directory and the actual stored or deflated source entries. Do not execute installer.
try{
 const zip=fs.readFileSync(path.join(root,'public/blueflame-camera-uploader.zip')),exe=fs.readFileSync(path.join(root,'public/piccatchy-connect-setup.exe'));
 let end=-1;for(let p=zip.length-22;p>=Math.max(0,zip.length-65557);p--)if(zip.readUInt32LE(p)===0x06054b50&&p+22+zip.readUInt16LE(p+20)===zip.length){end=p;break;}
 if(end<0)throw Error('ZIP end missing');let p=zip.readUInt32LE(end+16);const entries=new Map();
 for(let i=0;i<zip.readUInt16LE(end+10);i++){if(zip.readUInt32LE(p)!==0x02014b50)throw Error('ZIP index invalid');const n=zip.readUInt16LE(p+28),x=zip.readUInt16LE(p+30),c=zip.readUInt16LE(p+32),name=zip.toString('utf8',p+46,p+46+n).replace(/\\/g,'/');if(entries.has(name))throw Error('Duplicate ZIP entry');entries.set(name,{method:zip.readUInt16LE(p+10),compressed:zip.readUInt32LE(p+20),size:zip.readUInt32LE(p+24),offset:zip.readUInt32LE(p+42)});p+=46+n+x+c;}
 for(const name of ['watch-folder.js','ftp-bridge.js','camera-ftp-filesystem.js','delivery-compression.js','mobile-mtp-runner.js','mobile-mtp-import.ps1']){
  const a=entries.get(name);let equal=false;if(a&&a.size<=2*1024*1024&&zip.readUInt32LE(a.offset)===0x04034b50){const begin=a.offset+30+zip.readUInt16LE(a.offset+26)+zip.readUInt16LE(a.offset+28),raw=zip.subarray(begin,begin+a.compressed);const data=a.method===0?raw:a.method===8?zlib.inflateRawSync(raw,{maxOutputLength:2*1024*1024}):null;equal=!!data&&data.equals(fs.readFileSync(path.join(root,name.endsWith(".ps1")?"scripts":"",name)));}check('Packaged '+name+' matches current source',equal);
 }
 check('Windows installer embeds exact current ZIP',exe.indexOf(zip)>=0);
}catch{check('Camera release archives readable',false);}
console.log('Local preflight only; does not prove hosted environment, payment capture, CORS, real PostgreSQL or live scheduler. No secret values printed.');
process.exitCode=failed?1:0;
