'use strict';
// Only create delivery copies; never modify originals.
async function compressPhoto(input, cap, mode='smart'){
  if(!Buffer.isBuffer(input)||!Number.isSafeInteger(cap)||cap<1024)throw Error('Invalid compression input');
  if(!['smart','high'].includes(mode))throw Error('Invalid quality mode');
  if(mode==='high'&&input.length<=cap)return input;
  const sharp=require('sharp');
  const stages=mode==='high'?[[null,94],[null,90],[null,85],[6000,90],[4800,90],[4000,88],[3200,85]]:[[1600,84],[1600,72],[1600,60],[1600,48],[1600,36]];
  for(const [size,quality] of stages){
    let image=sharp(input,{limitInputPixels:65000000,failOn:'error'}).autoOrient().flatten({background:'#ffffff'});
    if(size)image=image.resize(size,size,{fit:'inside',withoutEnlargement:true});
    const buf=await image.jpeg({quality,mozjpeg:true}).toBuffer();
    if(buf.length<=cap&&buf.length<input.length)return buf;
    if(input.length<=cap)return input;
  }
  throw Error('Photo cannot fit the upload limit at selected quality; original retained. Choose Smart or use supported full-resolution storage.');
}
module.exports={compressPhoto};
