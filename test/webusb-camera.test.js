'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {filters,interfaceFor,deviceInfoCommand,parseDeviceInfo,probe}=require('../public/piccatchy-webusb');
const u16=n=>{const b=Buffer.alloc(2);b.writeUInt16LE(n);return b;};
const u32=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return b;};
const arr=ns=>Buffer.concat([u32(ns.length),...ns.map(u16)]);
const str=s=>Buffer.concat([Buffer.from([s.length+1]),Buffer.from(s+'\0','utf16le')]);
const info=Buffer.concat([u16(100),u32(0),u16(100),str(''),u16(0),arr([0x1001,0x1007,0x1008,0x1009]),arr([0x4002]),arr([]),arr([]),arr([0x3801]),str('Mock'),str('Camera'),str('1'),str('private-serial')]);
const packet=(type,code,payload=Buffer.alloc(0),tx=0)=>Buffer.concat([u32(12+payload.length),u16(type),u16(code),u32(tx),payload]);
const reply=Buffer.concat([packet(2,0x1001,info),packet(3,0x2001)]);
const config={configurationValue:1,interfaces:[{interfaceNumber:2,alternate:{interfaceClass:6,interfaceSubclass:1,interfaceProtocol:1,endpoints:[{type:'bulk',direction:'in',endpointNumber:1,packetSize:64},{type:'bulk',direction:'out',endpointNumber:2,packetSize:64}]}}]};
function mock(bytes=reply){
 let offset=0;const log=[];
 return {log,opened:false,configurations:[config],configuration:null,
   async open(){log.push('open');this.opened=true;},async close(){log.push('close');this.opened=false;},
   async selectConfiguration(n){assert.equal(n,1);this.configuration=config;},async claimInterface(n){assert.equal(n,2);log.push('claim');},
   async transferOut(n,b){assert.equal(n,2);assert.deepEqual(Buffer.from(b),Buffer.from(deviceInfoCommand()));log.push('GetDeviceInfo only');return {status:'ok',bytesWritten:b.length};},
   async transferIn(n,max){assert.equal(n,1);assert.equal(max,64);const chunk=bytes.subarray(offset,offset+Math.min(17,max));offset+=chunk.length;return {status:'ok',data:new DataView(chunk.buffer,chunk.byteOffset,chunk.length)};}
 };
}
(async()=>{
 assert.deepEqual(filters(),[{classCode:6,subclassCode:1,protocolCode:1}]);assert.equal(interfaceFor(config).number,2);assert.equal(interfaceFor({interfaces:[]}),null);
 assert.deepEqual(Array.from(deviceInfoCommand()),[12,0,0,0,1,0,1,16,0,0,0,0]);
 assert.deepEqual(parseDeviceInfo(info),{objectRead:true,objectAdded:true});assert.throws(()=>parseDeviceInfo(info.subarray(0,-1)),/invalid/);
 const d=mock();assert.deepEqual(await probe(d),{objectRead:true,objectAdded:true});assert.deepEqual(d.log,['open','claim','GetDeviceInfo only','close']);assert.equal(d.opened,false);
 for(const bytes of [packet(2,0x1001,info,1),packet(3,0x2002),packet(2,0x1001,info.subarray(0,5)),Buffer.concat([u32(0xffffffff),Buffer.alloc(8)])]){const m=mock(bytes);await assert.rejects(probe(m));assert.equal(m.opened,false);}
 const busy=mock();busy.opened=true;await assert.rejects(probe(busy),/busy/);assert.deepEqual(busy.log,[]);
 const unsupported=mock();unsupported.configurations=[];await assert.rejects(probe(unsupported),/unsupported/);assert.equal(unsupported.opened,false);
 const refused=mock();refused.claimInterface=async()=>{throw Error('driver busy');};await assert.rejects(probe(refused),/driver busy/);assert.equal(refused.opened,false);
 const timed=mock();timed.transferIn=()=>new Promise(()=>{});await assert.rejects(probe(timed,{timeoutMs:30}),/timeout/);assert.equal(timed.opened,false);
 const cancelled=mock(),controller=new AbortController();cancelled.transferIn=()=>{controller.abort();return new Promise(()=>{});};await assert.rejects(probe(cancelled,{signal:controller.signal}),/cancelled/);assert.equal(cancelled.opened,false);
 const late=mock();let complete;late.open=()=>new Promise(resolve=>{complete=()=>{late.opened=true;resolve();};});await assert.rejects(probe(late,{timeoutMs:20}),/timeout/);complete();await new Promise(r=>setImmediate(r));assert.equal(late.opened,false);
 const html=fs.readFileSync(path.join(__dirname,'../public/blueflame-admin.html'),'utf8'),guest=fs.readFileSync(path.join(__dirname,'../public/vowlens.html'),'utf8');assert.match(html,/id="pc-usb-check" disabled/);assert.match(html,/id="pc-usb-status" role="status" aria-live="polite"/);assert.match(html,/piccatchy-webusb\.js/);assert.doesNotMatch(guest,/piccatchy-webusb\.js/);
 console.log('PASS standard read-only PTP command, split packets, bounded malformed data, busy driver, unsupported camera, cancellation, timeout, late-open cleanup and studio-only UI. Simulated USB, not hardware certification.');
})().catch(e=>{console.error(e);process.exitCode=1;});
