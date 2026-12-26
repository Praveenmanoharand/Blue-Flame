'use strict';
const MAX_INPUT=26*1024*1024,MAX_OUTPUT=25*1024*1024,MAX_PIXELS=65_000_000;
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
  const text=xml(String(label||'PicCatchy').replace(/[\u0000-\u001f]/g,'').slice(0,48)),font=Math.max(9,Math.min(Math.floor(width/Math.max(8,Array.from(String(label||'PicCatchy')).length*.65+2)),Math.round(Math.min(width,height)*.035))),pad=Math.max(2,Math.round(font*.5));
  const band=Math.min(height,font+pad*2),svg=Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${band}"><rect width="100%" height="100%" fill="#000" fill-opacity=".52"/><text x="${width-pad}" y="${Math.min(band-pad,font+pad/2)}" text-anchor="end" font-family="sans-serif" font-size="${font}" font-weight="600" fill="#fff">© ${text}</text></svg>`);
  const make=quality=>sharp(input,opts).autoOrient().resize({width,height,fit:'fill'}).composite([{input:svg,gravity:'south'}]).jpeg({quality,mozjpeg:true}).toBuffer();
  let out=await make(92);if(out.length>MAX_OUTPUT)out=await make(82);if(out.length>MAX_OUTPUT)throw Error('Watermarked image exceeds delivery limit');return out;
}
module.exports={render,MAX_INPUT,MAX_OUTPUT};
