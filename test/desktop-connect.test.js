'use strict';
const assert=require('node:assert/strict');
const sharp=require('sharp');
const {compressPhoto}=require('../delivery-compression');
const fs=require('fs'),path=require('path');
(async()=>{
 const width=4200,height=3000;
 const raw=Buffer.alloc(width*height*3);let n=13;
 for(let i=0;i<raw.length;i++){n=(Math.imul(n,1664525)+1013904223)>>>0;raw[i]=n>>>24;}
 const source=await sharp(raw,{raw:{width,height,channels:3}}).jpeg({quality:99}).toBuffer();
 const before=Buffer.from(source);const high=await compressPhoto(source,4200000,'high');
 const meta=await sharp(high).metadata();assert.ok(high.length<=4200000);assert.ok(meta.width>1600);assert.deepEqual(source,before);
 assert.equal(await compressPhoto(high,4200000,'high'),high);
 const smart=await compressPhoto(source,4200000,'smart');assert.ok((await sharp(smart).metadata()).width<=1600);
 await assert.rejects(compressPhoto(source,4200000,'bad'));
 const admin=fs.readFileSync(path.join(__dirname,'../public/blueflame-admin.html'),'utf8');assert.ok(admin.includes('Copy pairing for PicCatchy Connect'));assert.ok(admin.includes('Save Image Size: Original'));assert.ok(admin.includes('--watch "C:/CameraPhotos=Camera"'));
 const launcher=fs.readFileSync(path.join(__dirname,'../desktop-connect/Connect.cs'),'utf8');assert.ok(launcher.includes('VOWLENS_TOKEN'));assert.ok(launcher.includes('Clipboard.Clear()'));assert.ok(launcher.includes('UseSystemPasswordChar=true'));assert.ok(launcher.includes('UseShellExecute=false'));
 console.log('PASS high quality:',source.length,'->',high.length,meta.width+'x'+meta.height,'; smart and original behavior, pairing and single folder command');
})().catch(e=>{console.error(e);process.exitCode=1});
