'use strict';
// Work only with a delivery copy. Never mutate or overwrite the source.
async function compressPhoto(input, cap){
  if(!Buffer.isBuffer(input)||!Number.isSafeInteger(cap)||cap<1024)throw Error('Invalid compression input');
  const sharp=require('sharp');
  for(const quality of [84,72,60,48,36]){
    const buf=await sharp(input,{limitInputPixels:65000000,failOn:'error'}).autoOrient().flatten({background:'#ffffff'}).resize(1600,1600,{fit:'inside',withoutEnlargement:true}).jpeg({quality,mozjpeg:true}).toBuffer();
    if(buf.length<=cap&&buf.length<input.length)return buf;
    if(input.length<=cap)return input;
  }
  throw Error('Photo cannot fit the upload limit');
}
module.exports={compressPhoto};
