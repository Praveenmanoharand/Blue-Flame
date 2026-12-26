'use strict';
const MAX_INPUT=26*1024*1024,MAX_OUTPUT=25*1024*1024,MAX_PIXELS=65_000_000;
const LOGO_FORMAT=/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const LOGO_MAX_BYTES=180000;
async function normalizeLogo(data){
  const m=typeof data==='string'&&LOGO_FORMAT.exec(data);if(!m||data.length>2300000)throw Error('Choose a PNG, JPG or WebP logo');
  const sharp=require('sharp'),raw=Buffer.from(m[2],'base64'),opts={limitInputPixels:1000000,failOn:'error'};
  const meta=await sharp(raw,opts).metadata();if(meta.format!==m[1]||!meta.width||!meta.height||meta.pages>1||Math.min(meta.width,meta.height)<8)throw Error('Invalid or animated logo');
  const raster=await sharp(raw,opts).autoOrient().resize({width:640,height:640,fit:'inside',withoutEnlargement:true}).ensureAlpha().raw().toBuffer({resolveWithObject:true});let visible=0;for(let i=3;i<raster.data.length;i+=4)if(raster.data[i]>=16)visible++;if(visible<Math.max(1,raster.info.width*raster.info.height*.005))throw Error('Logo is transparent or unreadable');
  const result=await sharp(raster.data,{raw:{width:raster.info.width,height:raster.info.height,channels:4}}).webp({quality:90,alphaQuality:100}).toBuffer();
  if(result.length>LOGO_MAX_BYTES)throw Error('Logo too complex; use a simpler image');return 'data:image/webp;base64,'+result.toString('base64');
}
const xml=v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
// Render into the actual pixels; neither a CSS overlay nor an original URL
// can bypass the studio's watermark. Strip EXIF/location metadata as well.
async function render(input,label,{maxDimension=0}={}){
  const sharp=require('sharp');
  if(!Buffer.isBuffer(input)||input.length>MAX_INPUT)throw Error('Photo exceeds watermark input limit');
  const opts={limitInputPixels:MAX_PIXELS,failOn:'error'};
  const m=await sharp(input,opts).metadata(),w=m.autoOrient?.width||(m.orientation>=5?m.height:m.width),h=m.autoOrient?.height||(m.orientation>=5?m.width:m.height);
  if(!w||!h||w*h>MAX_PIXELS)throw Error('Unsupported photo dimensions');
  const scale=maxDimension?Math.min(1,maxDimension/Math.max(w,h)):1,width=Math.max(1,Math.round(w*scale)),height=Math.max(1,Math.round(h*scale));
  const margin=Math.max(0,Math.min(Math.round(Math.min(width,height)*.02),Math.floor((Math.min(width,height)-1)/2)));
  let overlay;
  if(typeof label==='string'&&label.startsWith('logo:')){
    const data=label.slice(5),m=LOGO_FORMAT.exec(data);if(!m||m[1]!=='webp')throw Error('Invalid stored logo');
    const logo=Buffer.from(m[2],'base64');if(logo.length>LOGO_MAX_BYTES)throw Error('Logo exceeds limit');
    const targetWidth=Math.max(1,Math.min(width-margin*2,Math.round(width*.10))),targetHeight=Math.max(1,Math.min(height-margin*2,Math.round(height*.20)));
    const raw=await sharp(logo,{limitInputPixels:640*640,failOn:'error'}).resize({width:targetWidth,height:targetHeight,fit:'inside'}).ensureAlpha().raw().toBuffer({resolveWithObject:true});
    for(let n=3;n<raw.data.length;n+=4)raw.data[n]=Math.round(raw.data[n]*.5);
    overlay={input:raw.data,raw:{width:raw.info.width,height:raw.info.height,channels:4},left:margin,top:height-margin-raw.info.height};
  }else{
    const value=String(label||'PicCatchy').replace(/^text:/,'').replace(/[\u0000-\u001f]/g,'').slice(0,48),text=xml(value),available=Math.max(1,width-margin*2),font=Math.max(1,Math.min(Math.floor(available/Math.max(8,Array.from(value).length*.65+2)),Math.round(Math.min(width,height)*.035)||1)),pad=Math.max(1,Math.round(font*.5)),band=Math.max(1,Math.min(height-margin*2,font+pad*2));
    const svg=Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${available}" height="${band}"><text x="${pad}" y="${Math.max(1,Math.min(band-1,font+pad/2))}" font-family="sans-serif" font-size="${font}" font-weight="600" fill="#fff" stroke="#111" stroke-width="${Math.max(.5,font*.04)}" paint-order="stroke" opacity=".5">&#169; ${text}</text></svg>`);
    overlay={input:svg,left:margin,top:height-margin-band};
  }
  const make=quality=>sharp(input,opts).autoOrient().resize({width,height,fit:'fill'}).composite([overlay]).jpeg({quality,mozjpeg:true}).toBuffer();
  let out=await make(92);if(out.length>MAX_OUTPUT)out=await make(82);if(out.length>MAX_OUTPUT)throw Error('Watermarked image exceeds delivery limit');return out;
}
module.exports={render,normalizeLogo,MAX_INPUT,MAX_OUTPUT};
