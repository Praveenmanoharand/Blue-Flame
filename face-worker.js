'use strict';
// Isolated CPU inference with the same bundled model as the studio browser.
// No network, browser session, third-party AI service or guest selfie needed.
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const sharp=require('sharp');
const root=path.join(__dirname,'public'),models=path.join(root,'models');
let engine;
async function load(){
  if(engine)return engine;
  engine=(async()=>{
    const ctx=vm.createContext({console:{log(){},warn(){},error(){}},TextEncoder,TextDecoder,setTimeout,clearTimeout,setInterval,clearInterval,performance,URL,AbortController});
    ctx.window=ctx;ctx.self=ctx;ctx.document={};
    vm.runInContext(fs.readFileSync(path.join(root,'vendor','face-api.js'),'utf8'),ctx,{filename:'bundled-face-api',timeout:10000});
    const api=ctx.faceapi;
    api.env.setEnv({Canvas:class{},Image:class{},Video:class{},ImageData:class{},CanvasRenderingContext2D:class{}});
    await api.tf.setBackend('cpu');await api.tf.ready();
    for(const [name,net] of [['tiny_face_detector',api.nets.tinyFaceDetector],['face_landmark_68',api.nets.faceLandmark68Net],['face_recognition',api.nets.faceRecognitionNet]]){
      const manifest=JSON.parse(fs.readFileSync(path.join(models,name+'_model-weights_manifest.json'),'utf8')),weights={};
      for(const group of manifest){
        const bytes=Buffer.concat(group.paths.map(p=>{if(path.basename(p)!==p)throw Error('Unexpected model asset path');return fs.readFileSync(path.join(models,p));}));
        ctx.bytes=bytes;
        try{Object.assign(weights,api.tf.io.decodeWeights(vm.runInContext('Uint8Array.from(bytes).buffer',ctx),group.weights));}finally{delete ctx.bytes;}
      }
      net.loadFromWeightMap(weights);
    }
    return {api,ctx};
  })().catch(e=>{engine=null;throw e;});
  return engine;
}
async function prepare(input,{faces=true,thumb=true,web=true,inputSize=608}={}){
  if(!Buffer.isBuffer(input)||input.length>26*1024*1024)throw Error('Unsupported image size');
  const source=sharp(input,{limitInputPixels:65_000_000,failOn:'error'}).autoOrient().flatten({background:'#fff'}).toColourspace('srgb');
  const out={};
  if(thumb)out.thumb=await source.clone().resize({width:480,height:480,fit:'inside',withoutEnlargement:true}).jpeg({quality:80}).toBuffer();
  if(web)out.web=await source.clone().resize({width:1600,height:1600,fit:'inside',withoutEnlargement:true}).jpeg({quality:84}).toBuffer();
  if(faces){
    const {api,ctx}=await load();
    const {data,info}=await source.clone().resize({width:1600,height:1600,fit:'inside',withoutEnlargement:true}).removeAlpha().raw().toBuffer({resolveWithObject:true});
    if(info.channels!==3)throw Error('Invalid RGB input');
    ctx.pixels=data;let pixels;
    try{pixels=vm.runInContext('Uint8Array.from(pixels)',ctx);}finally{delete ctx.pixels;}
    const tensor=api.tf.tensor3d(pixels,[info.height,info.width,3],'int32');
    try{
      const results=await api.detectAllFaces(tensor,new api.TinyFaceDetectorOptions({inputSize:[416,512,608].includes(inputSize)?inputSize:608,scoreThreshold:.45})).withFaceLandmarks().withFaceDescriptors();
      out.faces=Array.from(results.slice(0,60),x=>Array.from(x.descriptor,v=>+v.toFixed(5)));
      if(out.faces.some(d=>d.length!==128||!d.every(Number.isFinite)))throw Error('Invalid face result');
    }finally{tensor.dispose();}
  }
  return out;
}
module.exports={prepare};
