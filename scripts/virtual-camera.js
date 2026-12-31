'use strict';
// Development-only camera file generator. Never opens a network connection.
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),sharp=require('sharp');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function createRig(count=2){
 if(!Number.isInteger(count)||count<1||count>8)throw Error('Choose 1–8 virtual cameras');
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'pc-virtual-camera-'));
 const dirs=await Promise.all(Array.from({length:count},async(_,i)=>{const dir=path.join(root,`Camera-${i+1}`);await fs.mkdir(dir);return dir;}));
 const seed=crypto.randomBytes(8).toString('hex');let sequence=0;
 async function capture(camera,{bytes,partialMs=0}={}){
  if(!Number.isInteger(camera)||!dirs[camera])throw Error('Invalid camera');
  if(!Number.isInteger(partialMs)||partialMs<0||partialMs>10000)throw Error('Invalid partial delay');
  const n=++sequence,name=`SIM-${seed}-${n.toString().padStart(5,'0')}.jpg`,file=path.join(dirs[camera],name);
  const data=bytes||await sharp({create:{width:640,height:480,channels:3,background:{r:(n*47)%256,g:(n*79)%256,b:(n*113)%256}}}).jpeg({quality:85}).toBuffer();
  if(partialMs){const half=Math.floor(data.length/2);await fs.writeFile(file,data.subarray(0,half),{flag:'wx'});await sleep(partialMs);await fs.appendFile(file,data.subarray(half));}else{await fs.writeFile(file+'.part',data,{flag:'wx'});await fs.rename(file+'.part',file);}
  return {name,file,bytes:data,hash:crypto.createHash('sha256').update(data).digest('hex')};
 }
 return {root,dirs,capture};
}
async function main(){
 const args=process.argv.slice(2);if(args.length>3)throw Error('Usage: node scripts/virtual-camera.js [cameras=2] [photosPerCamera=10] [intervalMs=1000]');
 const [cameras=2,photos=10,interval=1000]=args.map(Number);
 if(!Number.isInteger(photos)||photos<1||photos>100||!Number.isInteger(interval)||interval<100||interval>10000)throw Error('Allowed: 1–100 photos per camera, 100–10000 ms interval');
 const rig=await createRig(cameras);console.log('SYNTHETIC ONLY — no network or actual camera access.');console.log(rig.dirs.join('\n'));console.log('Captures start in 15 seconds; use only a disposable LOCAL event.');await sleep(15000);
 for(let n=0;n<photos;n++){const files=await Promise.all(rig.dirs.map((_,i)=>rig.capture(i)));console.log(files.map(f=>f.name).join(' '));if(n+1<photos)await sleep(interval);}
 console.log('Finished. Synthetic originals retained in '+rig.root);
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={createRig};
