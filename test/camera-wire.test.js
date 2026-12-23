'use strict';
const assert=require('node:assert/strict'),net=require('node:net'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'blueflame-wire-'));
const port=22121,passive=32121,jpeg=Buffer.from([255,216,255,224,74,70,73,70,1,255,217]);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let child,control,data;
function socket(port){return new Promise((resolve,reject)=>{const s=net.connect(port,'127.0.0.1');s.setTimeout(8000,()=>s.destroy(Error('socket timeout')));s.once('connect',()=>resolve(s));s.once('error',reject)})}
(async()=>{
 child=spawn(process.execPath,[path.join(__dirname,'../ftp-bridge.js'),'--no-watch','--bind','127.0.0.1','--pasv-ip','127.0.0.1','--port',String(port),'--pasv-min',String(passive),'--pasv-max',String(passive+2),'--root',dir,'--pass','wire-test-password'],{stdio:['ignore','pipe','pipe']});
 let logs='';child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);
 for(let i=0;i<30;i++){if(child.exitCode!==null)throw Error('FTP startup failed: '+logs);try{control=await socket(port);break}catch(e){if(e.code==='EACCES')throw e;await sleep(200)}}
 assert.ok(control,'No FTP listener: '+logs);
 let buf='',lines=[],waiting=[];
 control.on('data',d=>{buf+=d.toString();let n;while((n=buf.indexOf('\n'))>=0){const line=buf.slice(0,n).trim();buf=buf.slice(n+1);if(/^\d{3} /.test(line)){if(waiting.length)waiting.shift()(line);else lines.push(line)}}});
 const reply=()=>lines.length?Promise.resolve(lines.shift()):new Promise((resolve,reject)=>{const t=setTimeout(()=>reject(Error('FTP reply timeout')),8000);waiting.push(line=>{clearTimeout(t);resolve(line)})});
 const cmd=async(c,code)=>{control.write(c+'\r\n');const line=await reply();assert.equal(line.slice(0,3),String(code),line);return line};
 assert.match(await reply(),/^220 /);
 await cmd('USER vowlens',331);await cmd('PASS wire-test-password',230);await cmd('TYPE I',200);
 const pasv=await cmd('PASV',227),m=/\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/.exec(pasv);assert.ok(m,pasv);
 data=await socket(Number(m[5])*256+Number(m[6]));await cmd('STOR DSC00001.JPG',150);data.end(jpeg);
 assert.match(await reply(),/^226 /);assert.deepEqual(fs.readFileSync(path.join(dir,'DSC00001.JPG')),jpeg);
 await cmd('QUIT',221);console.log('PASS: real loopback FTP control login + passive JPEG transfer');
})().catch(e=>{console.error(e.code==='EACCES'?'BLOCKED: local socket access denied (EACCES). Run outside restricted execution.':e);process.exitCode=1}).finally(()=>{data?.destroy();control?.destroy();child?.kill();});
