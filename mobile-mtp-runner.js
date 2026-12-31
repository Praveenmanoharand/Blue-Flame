'use strict';
// Dedicated mobile import supervisor; the existing uploader remains responsible
// for all authenticated transfers, quotas, retries and event closure.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{spawn}=require('node:child_process'),readline=require('node:readline');
function normalizeSource(value='DCIM/Camera'){
 const source=String(value).trim().split(String.fromCharCode(92)).join('/'),parts=source.split('/');
 if(source.length>240||parts.length>8||parts.some(p=>!p||p==='.'||p==='..'||p!==p.trim()||p.endsWith('.')||/[\x00-\x1f<>:"|?*]/.test(p)))throw Error('Enter a relative phone folder such as DCIM/Camera.');
 return source;
}
function prepare(root,env){
 if(!path.isAbsolute(root)||!env.VOWLENS_SERVER||!env.VOWLENS_EVENT||!env.VOWLENS_TOKEN)throw Error('Mobile USB requires a paired event and dedicated local folder.');
 const real=path.resolve(root);if(real===path.parse(real).root)throw Error('Drive root not allowed.');
 for(const p of [real,path.join(real,'photos')]){fs.mkdirSync(p,{recursive:true});const st=fs.lstatSync(p);if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(p).toLowerCase()!==p.toLowerCase())throw Error('Linked mobile folder refused.');}
 const scope=crypto.createHash('sha256').update(JSON.stringify([env.VOWLENS_SERVER,env.VOWLENS_EVENT,env.VOWLENS_FUNCTION||''])).digest('hex');
 const marker=path.join(real,'mobile-event-binding'),photos=path.join(real,'photos');
 if(fs.existsSync(marker)){if(fs.lstatSync(marker).isSymbolicLink()||fs.readFileSync(marker,'utf8')!==scope)throw Error('This mobile folder belongs to a different event.');}
 else{if(fs.readdirSync(photos).length||fs.existsSync(path.join(real,'mtp-state.json'))||fs.existsSync(path.join(real,'staging')))throw Error('Choose a fresh mobile event folder.');fs.writeFileSync(marker,scope,{flag:'wx'});}
 // Only content-addressed importer files may be replayed after a restart.
 for(const item of fs.readdirSync(photos,{withFileTypes:true})){if(!item.isFile()||!/^[a-f0-9]{64}\.jpg$/.test(item.name))throw Error('Unexpected file in mobile import folder.');}
 return {real,photos};
}
function run({root,quality='original',session,source='DCIM/Camera',env=process.env,base=__dirname,spawnChild=spawn,output=console.log,finish=code=>{process.exitCode=code;},pollMs=500}){
 source=normalizeSource(source);const {real,photos}=prepare(root,env);if(!['original','high','smart'].includes(quality)||!/^cs_[a-zA-Z0-9_-]+$/.test(session||''))throw Error('Invalid mobile pairing.');
 const stopFile=env.PICCATCHY_CONNECT_STOP_FILE;if(!stopFile||!path.isAbsolute(stopFile))throw Error('Stop signal path is required.');
 const psEnv={};for(const k of Object.keys(env))if(/^(OS|SystemRoot|windir|PATH|PATHEXT|TEMP|TMP|USERPROFILE|HOME|LOCALAPPDATA|APPDATA|SystemDrive|ComSpec)$/i.test(k))psEnv[k]=env[k];
 let watcher,importer,stopping=false,completed=false,timer,killTimer,code=0,watchDone=false,importDone=true;
 const done=()=>{if(completed||!watchDone||!importDone)return;completed=true;clearInterval(timer);clearTimeout(killTimer);finish(code);};
 const stop=c=>{if(stopping)return;stopping=true;code=[0,3].includes(c)?c:2;try{fs.writeFileSync(stopFile,'stop');}catch{};killTimer=setTimeout(()=>{for(const p of [watcher,importer])if(p&&p.exitCode===null)try{p.kill();}catch{}},5000);done();};
 function wire(child,onLine,onExit){for(const stream of [child.stdout,child.stderr])if(stream){const lines=readline.createInterface({input:stream});lines.on('line',line=>{output(line);onLine(line);});}child.once('error',()=>{onExit(2);});child.once('close',c=>onExit(c??2));}
 function importStart(){if(stopping||importer)return;importDone=false;
  const exe=path.join(env.SystemRoot||env.SYSTEMROOT||env.windir||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  try{importer=spawnChild(exe,['-NoProfile','-NonInteractive','-STA','-File',path.join(base,'mobile-mtp-import.ps1'),'-OutputRoot',real,'-DeviceNamePattern','.', '-SourceFolder',source,'-StopFile',stopFile,'-ParentPid',String(process.pid)],{windowsHide:true,env:psEnv,stdio:['ignore','pipe','pipe']});wire(importer,()=>{},c=>{if(importDone)return;importDone=true;if(!stopping)stop(c===0?2:c);done();});}catch{importDone=true;stop(2);}
 }
 const wenv={...env,PICCATCHY_CONNECT_PARENT_PID:String(process.pid)};delete wenv.NODE_OPTIONS;delete wenv.NODE_PATH;
 watcher=spawnChild(process.execPath,[path.join(base,'watch-folder.js'),'--watch',photos+'=Mobile USB','--replay-folder',photos,'--quality',quality,'--session',session],{windowsHide:true,cwd:process.cwd(),env:wenv,stdio:['ignore','pipe','pipe']});
 wire(watcher,line=>{if(line.includes('Connected. Event:'))importStart();},c=>{if(watchDone)return;watchDone=true;if(!stopping)stop(c);done();});
 timer=setInterval(()=>{if(fs.existsSync(stopFile)){stop(0);return;}const parent=Number(env.PICCATCHY_CONNECT_PARENT_PID||0);if(parent>0)try{process.kill(parent,0);}catch{stop(0);}},pollMs);
 return {stop};
}
if(require.main===module){try{const args=process.argv.slice(2),opt={};for(let i=0;i<args.length;i+=2)opt[args[i]]=args[i+1];const controller=run({root:opt['--root'],quality:opt['--quality'],session:opt['--session'],source:opt['--source']});process.once('SIGINT',()=>controller.stop(0));process.once('SIGTERM',()=>controller.stop(0));}catch(e){console.error('Mobile USB: '+e.message);process.exitCode=2;}}
module.exports={prepare,run,normalizeSource};
