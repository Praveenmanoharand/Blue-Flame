'use strict';
// Local synthetic account and isolated storage. Never use the production .env.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto');
const keep=/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME|APPDATA|LOCALAPPDATA)$/i;
for(const key of Object.keys(process.env))if(!keep.test(key))delete process.env[key];
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pc-mobile-wireless-fixture-'));
Object.assign(process.env,{DATA_DIR:dir,PHOTO_STORAGE:'local',APP_MODE:'both',HOST:'127.0.0.1',PORT:'18235',PUBLIC_SITE_URL:'http://127.0.0.1:18235',ADMIN_EMAIL:'mobile@fixture.test',ADMIN_PASSWORD:'fixture-password-123',SESSION_SECRET:crypto.randomBytes(32).toString('hex'),PC_MOBILE_WIRELESS_ENABLED:'1'});
fs.writeFileSync(path.join(dir,'db.json'),JSON.stringify({billing:{plan:'studio',status:'active',cycle:'monthly',currentEnd:Date.now()+86400000}}));
global.fetch=async()=>{throw Error('External network forbidden in fixture');};
const {handle}=require('../server');
// Explicit, expiring failure simulation: only this synthetic fixture's
// mobile credentials receive 503, never other apps or the actual network.
const faultFile=path.join(dir,'mobile-test-fault');
function unavailable(req){
 if(!/^Bearer vlm_[a-f0-9]{48}$/.test(String(req.headers.authorization||'')))return false;
 try{const age=Date.now()-fs.statSync(faultFile).mtimeMs;return age>=0&&age<60000;}catch{return false;}
}
const server=http.createServer((req,res)=>{
 if(unavailable(req)){req.resume();res.writeHead(503,{'Content-Type':'application/json','Cache-Control':'no-store','Retry-After':'10'});return res.end(JSON.stringify({error:'Synthetic mobile service interruption'}));}
 return Promise.resolve(handle(req,res)).catch(()=>{if(res.headersSent)return res.destroy();res.writeHead(500);res.end('Fixture error');});
});
server.listen(18235,'127.0.0.1',()=>console.log('Isolated Android fixture ready: http://127.0.0.1:18235/admin\nTest login: mobile@fixture.test / fixture-password-123\nTest data directory: '+dir+'\nOptional 60-second synthetic 503 fault file: '+faultFile));
server.on('error',e=>{console.error('Fixture unavailable:',e.code);process.exit(1);});
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>server.close(()=>process.exit(0)));
