'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{EventEmitter}=require('node:events'),{PassThrough}=require('node:stream');
const {prepare,run,normalizeSource}=require('../mobile-mtp-runner');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'pc-mtp-runner-')),stopFile=path.join(root,'stop');
const env={VOWLENS_SERVER:'http://localhost:1234',VOWLENS_EVENT:'e_test',VOWLENS_FUNCTION:'Reception',VOWLENS_TOKEN:'private-test',PICCATCHY_CONNECT_STOP_FILE:stopFile,OS:'Windows_NT',SystemRoot:'C:\\Windows',PRIVATE_CLOUD_KEY:'not-for-importer'};
try{
 assert.equal(normalizeSource('DCIM\\Camera'),'DCIM/Camera');assert.equal(normalizeSource('Pictures/My Album'),'Pictures/My Album');for(const bad of ['../Camera','DCIM/../Camera','C:/Photos','/DCIM','DCIM//Camera','DCIM/*','DCIM/a"b'])assert.throws(()=>normalizeSource(bad),/relative phone folder/);
 const dest=path.join(root,'event'),p=prepare(dest,env);assert.equal(prepare(dest,env).photos,p.photos);assert.throws(()=>prepare(dest,{...env,VOWLENS_EVENT:'e_other'}),/different event/);assert.throws(()=>prepare(dest,{...env,VOWLENS_FUNCTION:'Other'}),/different event/);
 fs.writeFileSync(path.join(p.photos,'existing.jpg'),'not imported');assert.throws(()=>prepare(dest,env),/Unexpected file/);fs.unlinkSync(path.join(p.photos,'existing.jpg'));
 const children=[];let finished=null;const spawnChild=(exe,args,options)=>{const c=new EventEmitter();c.stdout=new PassThrough();c.stderr=new PassThrough();c.exitCode=null;c.kill=()=>{c.exitCode=2;c.emit('close',2)};children.push({exe,args,options,c});return c};
 const out=[];run({root:dest,session:'cs_test',source:'Pictures/My Album',env,spawnChild,output:x=>out.push(x),finish:c=>finished=c});assert.equal(children.length,1);assert.ok(children[0].args.includes('--replay-folder'));assert.equal(children[0].options.env.VOWLENS_TOKEN,'private-test');
 children[0].c.stdout.write('Connected. Event: test\n');assert.equal(children.length,2);assert.equal(children[1].options.env.OS,'Windows_NT');assert.equal(children[1].options.env.VOWLENS_TOKEN,undefined);assert.equal(children[1].options.env.PRIVATE_CLOUD_KEY,undefined);assert.ok(children[1].args.includes('-StopFile'));assert.equal(children[1].args[children[1].args.indexOf('-SourceFolder')+1],'Pictures/My Album');
 children[0].c.exitCode=3;children[0].c.emit('close',3);assert.equal(fs.readFileSync(stopFile,'utf8'),'stop');children[1].c.exitCode=0;children[1].c.emit('close',0);assert.equal(finished,3);
 console.log('PASS Mobile USB isolated event/function folder, no backfill, authenticated watcher before importer, credential isolation and event-close stop. Synthetic process test only.');
}finally{if(path.dirname(path.resolve(root))===path.resolve(os.tmpdir())&&path.basename(root).startsWith("pc-mtp-runner-"))fs.rmSync(root,{recursive:true,force:true});}
