'use strict';
// Phase 1: read-only USB/PTP capability check. No session, photo reads,
// storage access, remote shutter, persistent device IDs or network traffic.
(function(root){
  const GET_DEVICE_INFO=0x1001, OK=0x2001, MAX=65536;
  const fail=code=>Object.assign(new Error(code),{code});
  const filters=()=>[{classCode:6,subclassCode:1,protocolCode:1}];
  function interfaceFor(configuration){
    for(const intf of configuration?.interfaces||[]){
      const a=intf.alternate;
      if(!a||a.interfaceClass!==6||a.interfaceSubclass!==1||a.interfaceProtocol!==1)continue;
      const input=a.endpoints.find(e=>e.type==='bulk'&&e.direction==='in');
      const output=a.endpoints.find(e=>e.type==='bulk'&&e.direction==='out');
      if(input&&output&&[64,512,1024].includes(input.packetSize))return {number:intf.interfaceNumber,input,output};
    }
    return null;
  }
  function deviceInfoCommand(){
    const bytes=new Uint8Array(12),v=new DataView(bytes.buffer);
    v.setUint32(0,12,true);v.setUint16(4,1,true);v.setUint16(6,GET_DEVICE_INFO,true);v.setUint32(8,0,true);return bytes;
  }
  function parseDeviceInfo(bytes){
    const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);let p=0;
    const need=n=>{if(!Number.isSafeInteger(n)||n<0||p+n>v.byteLength)throw fail('invalid');};
    const u16=()=>{need(2);const n=v.getUint16(p,true);p+=2;return n;};
    const u32=()=>{need(4);const n=v.getUint32(p,true);p+=4;return n;};
    const str=()=>{need(1);const n=v.getUint8(p++);need(n*2);if(n&&v.getUint16(p+(n-1)*2,true)!==0)throw fail('invalid');p+=n*2;};
    const array=()=>{const n=u32();if(n>MAX/2)throw fail('invalid');need(n*2);const values=[];for(let i=0;i<n;i++)values.push(u16());return values;};
    u16();u32();u16();str();u16();const operations=array(),events=array();array();array();array();str();str();str();str();
    if(p!==v.byteLength||!operations.includes(GET_DEVICE_INFO))throw fail('invalid');
    return {objectRead:operations.includes(0x1007)&&operations.includes(0x1008)&&operations.includes(0x1009),objectAdded:events.includes(0x4002)};
  }
  // Read complete containers even if a device splits the header or sends
  // several containers in one packet. No unbounded allocations or retries.
  async function readDeviceInfo(device, intf, step){
    let buffered=new Uint8Array(0),received=0,info=null,empty=0;
    for(let i=0;i<2048;i++){
      const r=await step(()=>device.transferIn(intf.input.endpointNumber,intf.input.packetSize));
      if(r.status!=='ok'||!r.data)throw fail('transfer');
      const data=new Uint8Array(r.data.buffer,r.data.byteOffset,r.data.byteLength);
      if(!data.length){if(++empty>3)throw fail('transfer');continue;}empty=0;
      received+=data.length;if(received>MAX)throw fail('invalid');
      const next=new Uint8Array(buffered.length+data.length);next.set(buffered);next.set(data,buffered.length);buffered=next;
      while(buffered.length>=12){
        const h=new DataView(buffered.buffer,buffered.byteOffset,buffered.byteLength),n=h.getUint32(0,true),type=h.getUint16(4,true),code=h.getUint16(6,true),tx=h.getUint32(8,true);
        if(n<12||n>MAX||tx!==0)throw fail('invalid');if(buffered.length<n)break;
        const payload=buffered.subarray(12,n);buffered=buffered.slice(n);
        if(type===2&&code===GET_DEVICE_INFO&&!info){info=parseDeviceInfo(payload);continue;}
        if(type===3&&code===OK&&n===12&&info&&!buffered.length)return info;
        throw fail('transfer');
      }
    }
    throw fail('timeout');
  }
  async function probe(device,{signal,timeoutMs=10000}={}){
    if(device.opened)throw fail('busy');
    const deadline=Date.now()+timeoutMs;
    const step=fn=>new Promise((resolve,reject)=>{
      if(signal?.aborted)return reject(fail('cancelled'));
      let timer;const abort=()=>finish(reject,fail('cancelled'));
      const finish=(cb,value)=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);cb(value);};
      timer=setTimeout(()=>finish(reject,fail('timeout')),Math.max(1,deadline-Date.now()));signal?.addEventListener('abort',abort,{once:true});
      Promise.resolve().then(()=>{if(signal?.aborted)throw fail('cancelled');if(Date.now()>=deadline)throw fail('timeout');return fn();}).then(v=>finish(resolve,v),e=>finish(reject,e));
    });
    let result,abandoned=false;
    try{
      await step(()=>Promise.resolve(device.open()).then(async()=>{if(abandoned&&device.opened)await device.close();}));
      if(!device.configuration){const conf=device.configurations.find(c=>interfaceFor(c));if(!conf)throw fail('unsupported');await step(()=>device.selectConfiguration(conf.configurationValue));}
      const intf=interfaceFor(device.configuration);if(!intf)throw fail('unsupported');
      await step(()=>device.claimInterface(intf.number));
      const command=deviceInfoCommand(),out=await step(()=>device.transferOut(intf.output.endpointNumber,command));
      if(out.status!=='ok'||out.bytesWritten!==command.length)throw fail('transfer');
      result=await readDeviceInfo(device,intf,step);
    }finally{
      abandoned=true;
      // Closing releases claimed interfaces and cancels outstanding transfers.
      // A late open is also closed by the continuation above.
      if(device.opened){let timer;try{await Promise.race([device.close(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(fail('cleanup')),2000);})]);}finally{clearTimeout(timer);}}
    }
    return result;
  }
  const core={filters,interfaceFor,deviceInfoCommand,parseDeviceInfo,probe};
  if(typeof module==='object'&&module.exports){module.exports=core;return;}
  const check=document.getElementById('pc-usb-check'),cancel=document.getElementById('pc-usb-cancel'),status=document.getElementById('pc-usb-status'),view=document.getElementById('v_connect');
  if(!check||!cancel||!status||!view)return;
  const visible=()=>document.body.dataset.r==='app'&&view.classList.contains('on');
  const capable=()=>root.isSecureContext&&typeof navigator.usb?.requestDevice==='function';
  const idle=()=>{status.textContent=capable()?'Ready. Connect your camera in USB photo transfer (PTP) mode.':'Direct USB is unavailable in this browser. Use Chrome or Edge on a supported device, or continue with the desktop camera setup above.';check.disabled=!capable();cancel.hidden=true;};
  let active=null;
  idle();
  check.addEventListener('click',async()=>{
    if(active||!visible()||!capable())return;
    const controller=new AbortController(),run={controller,device:null,hidden:false};active=run;check.disabled=true;cancel.hidden=false;status.textContent='Choose your connected camera in the browser prompt.';
    try{
      const device=await navigator.usb.requestDevice({filters:filters()});run.device=device;
      if(controller.signal.aborted||!visible())throw fail('cancelled');
      status.textContent='Checking camera communication. No photos will be accessed.';
      const result=await probe(device,{signal:controller.signal});
      if(controller.signal.aborted||!visible())throw fail('cancelled');
      status.textContent='Camera responded to the USB/PTP check. '+(result.objectRead?'Photo-read commands are advertised by the camera. ':'Standard photo-read commands were not confirmed. ')+(result.objectAdded?'New-photo events are advertised. ':'New-photo events were not confirmed. ')+'Connection released. Live capture and uploads still require model-specific testing.';
    }catch(e){
      if(visible()&&!run.hidden){
        if(e.code==='cleanup')status.textContent='USB release could not be confirmed. Disconnect the cable before retrying.';
        else if(controller.signal.aborted||e.code==='cancelled')status.textContent='USB check cancelled. No photos were accessed.';
        else if(e.name==='NotFoundError')status.textContent='No camera selected. Check your cable and USB transfer mode, then try again.';
        else status.textContent='Could not confirm camera PTP communication. For Android phone photos, choose Mobile USB above. For DSLR/mirrorless, check the cable and PTP mode.';
      }
    }finally{active=null;if(!visible()||run.hidden)idle();else{check.disabled=!capable();cancel.hidden=true;}}
  });
  function stop(){if(active){active.controller.abort();status.textContent='Cancelling USB check… close the browser device picker if it is still open.';}}
  cancel.addEventListener('click',stop);
  navigator.usb?.addEventListener?.('disconnect',e=>{if(active?.device===e.device)stop();});
  root.addEventListener('pagehide',stop);
  const watch=new MutationObserver(()=>{if(!visible()){if(active){active.hidden=true;active.controller.abort();}else idle();}});
  watch.observe(view,{attributes:true,attributeFilter:['class']});watch.observe(document.body,{attributes:true,attributeFilter:['data-r']});
})(typeof window==='undefined'?globalThis:window);
