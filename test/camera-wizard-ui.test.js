'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../public/blueflame-admin.html'),'utf8');
// Hover must not push a full-width camera row into the scrollbar or change its hit target.
assert.match(source,/\.cx-ml\{[^}]*overflow-x:hidden;overflow-y:auto;scrollbar-gutter:stable/);
assert.match(source,/\.cx-ml button\{[^}]*flex:0 0 auto;min-width:0;max-width:100%[^}]*overflow-wrap:anywhere/);
assert.match(source,/\.cx-ml button:hover\{[^}]*transform:none/);
assert.doesNotMatch(source,/\.cx-ml button:hover\{[^}]*translate/);
assert.match(source,/\.cx-ml button:focus-visible\{[^}]*outline-offset:-2px/);
console.log('PASS camera model list: stable vertical scrollbar, no horizontal scroll or hover-induced movement, visible keyboard focus.');
const code=source.slice(source.indexOf('const T=(en,ta)=>'),source.indexOf('const CAM0='));
const nodes={},st=new Map(),esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const sandbox={assert,TextEncoder,ST:{get:(k,d)=>st.get(k)??d,set:(k,v)=>st.set(k,v)},IC:{cam:'',bolt:''},esc,location:{origin:'https://test.example'},HEALTH:{s3:false},events:[{id:'e_test',name:'Sample event',status:'Draft'}],$:(id)=>nodes[id]||(nodes[id]={innerHTML:'',open:false,querySelector:()=>null}),setTimeout,clearTimeout,syncCamNode(){}};
vm.createContext(sandbox);
vm.runInContext(code+`\nlet tested=0;for(const brand of cameras.brands){for(const model of brand.models){Object.assign(CX,{brand,model,eventId:'e_test',sess:{id:'cs_test',eventId:'e_test',pairCode:'BF-TEST',address:'LAN IP',name:'vowlens',folder:'/'}});assert.ok(S1().includes('cxq'));assert.ok(S2().includes('e_test'));for(const [id,m] of methodsFor()){CX.method=id;for(let i=0;i<m.steps.length;i++){CX.i=i;CX.st=3;const html=S3();assert.ok(html.includes('Download uploader ZIP'),brand.id+' '+model.id+' '+id);assert.ok(html.includes('Animated setup walkthrough'));assert.ok(!html.includes('undefined'));lessonIndex=i;lessonPaint();assert.ok($('cxlessonbody').innerHTML.includes('svg'));tested++}}}}\nObject.assign(CX,{st:4,brand:brandOf('sony'),model:modelOf(brandOf('sony'),'a7m5'),method:'sony-both',photo:null,checked:false,diagnostics:{},receipts:{},receiptKey:''});gotPhoto({state:'simulated',photoUrl:'/fake',diagnostics:{transfer:false}});assert.equal(CX.photo,null);gotPhoto({state:'partial',photoUrl:'/photo',receipts:{folder:{}},diagnostics:{transfer:false}});assert.equal(CX.photo,null);gotPhoto({state:'photo_received',photoUrl:'/photo',receipts:{folder:{},ftp:{}},diagnostics:{transfer:true}});assert.equal(CX.photo,'/photo');gotPhoto({state:'waiting',photoUrl:null,diagnostics:{transfer:false}});assert.equal(CX.photo,null);switchCameraOwner('a');cams.push({verified:true,method:'sony-both'});saveCams();switchCameraOwner('b');assert.equal(cams.length,0);switchCameraOwner('a');assert.equal(cams.length,1);globalCount=tested;`,sandbox);
vm.runInContext(`
const setupModels=[['sony','a7m5','sony-desktop-wifi','support.d-imaging.sony.co.jp'],['sony','a7m5','sony-desktop','support.d-imaging.sony.co.jp'],['sony','a7m5','sony-both','support.d-imaging.sony.co.jp'],['canon','r5','canon-itu2','usa.canon.com'],['nikon','d850','nikon-desktop','D850.html']];
for(const [b,model,id,host] of setupModels){const brand=brandOf(b);Object.assign(CX,{brand,model:modelOf(brand,model),method:id,i:0,st:3,sess:{id:'cs_test',eventId:'e_test',pairCode:'BF-TEST',address:'LAN IP',name:'vowlens',folder:'/'}});const h=S3();assert.ok(h.includes('Before you start: software'));assert.ok(h.includes(host));assert.ok(h.includes('nodejs.org/en/download/'));assert.ok(h.includes('not an actual device screenshot'));assert.ok(h.includes('cx-menu-map'));}
Object.assign(CX,{brand:brandOf('sony'),model:modelOf(brandOf('sony'),'a7m5'),method:'sony-desktop-wifi',i:1});let h=S3();assert.ok(h.includes('Access Authen. Info'));assert.ok(h.includes('phone hotspot'));assert.ok(h.includes('Remote Shooting: On'));CX.i=2;h=S3();assert.ok(h.includes('Dest. + Camera'));assert.ok(h.includes('JPEG Only'));assert.ok(h.includes('201h_remote_shoot_setting.html'));
CX.method='sony-direct';CX.i=0;assert.ok(!cxToolsPanel(CX.method).includes('Sony Imaging Edge Desktop'));CX.method='card';assert.ok(cxToolsPanel('card').includes('No camera manufacturer app'));
events[0].multi=true;events[0].fns=['Reception','Ceremony'];CX.eventId='e_test';CX.fn='Ceremony';assert.ok(cxFunctionOptions().includes('value="Ceremony" selected'));CX.method='canon-itu2';assert.ok(smartFolderMethod());assert.ok(cxToolsPanel(CX.method).includes('download="piccatchy-connect-setup.exe"'));assert.ok(uploaderPanel().includes('data-a="smart-open"'));assert.ok(cameraCommand().includes('--function-hex 436572656d6f6e79'));CX.method='sony-direct';assert.ok(cameraCommand().includes('--function-hex 436572656d6f6e79'));assert.equal(smartFolderMethod(),false);assert.ok(!uploaderPanel().includes('data-a="smart-open"'));
assert.equal(cxVendorSoftware('fuji-desktop').url,'https://www.fujifilm-x.com/global/support/download/software/tether-app/');assert.equal(cxVendorSoftware('panasonic-desktop').url,'https://av.jpn.support.panasonic.com/support/global/cs/soft/download/d_lumixtether.html');
`,sandbox);

const publicCatalog=fs.readFileSync(require('node:path').join(__dirname,'../public/camera-compatibility.html'),'utf8');
sandbox.publicCatalog=publicCatalog;
vm.runInContext(`
const guideCards=[...publicCatalog.matchAll(/<article class="lg soft cam-card"[^>]*>[\\s\\S]*?<\\/article>/g)].map(m=>m[0]);
assert.equal(guideCards.length,93);
let guideCount=0;
for(const brand of cameras.brands)for(const model of brand.models){
 Object.assign(CX,{brand,model,unl:0,eventId:'e_test',method:null,i:0,st:3,sess:{id:'cs_test',eventId:'e_test',pairCode:'BF-TEST',address:'LAN IP',name:'vowlens',folder:'/'}});
 const ids=cameraGuideMethods(brand,model);
 const titles={'sony-desktop':'USB tether','sony-desktop-wifi':'Wi-Fi tether','sony-direct':'FTP bridge','canon-itu2':'EOS Utility tether','canon-direct':'FTP bridge','nikon-desktop':'Nikon tether','nikon-direct':'FTP bridge','fuji-desktop':'Fujifilm tether','fuji-direct':'FTP bridge (check accessory)','panasonic-desktop':'LUMIX tether','card':'Card / local JPEG import'};
 const card=guideCards.find(c=>c.includes('<h2>'+esc(model.name)+'</h2>')&&c.includes('data-brand="'+brand.name+'"'));
 assert.ok(card,model.id);assert.match(card,/How to connect/);for(const id of ids)assert.ok(card.includes('>'+titles[id]+'</span>'),model.id+' '+id);
 assert.equal((card.match(/class="cam-chip"/g)||[]).length,ids.length);
 for(const [id,m] of methodsFor()){CX.method=id;for(let i=0;i<m.steps.length;i++){CX.i=i;const html=S3();assert.match(html,/Before you click Next/);assert.match(html,/What if it does not work/);assert.ok(html.includes('Mac / manual command-line setup'));assert.ok(!html.includes('undefined'));guideCount++;}}
}
const sony=brandOf('sony');assert.deepEqual(cameraGuideMethods(sony,modelOf(sony,'a7rm2')),['sony-desktop','card']);assert.deepEqual(cameraGuideMethods(sony,modelOf(sony,'a6000')),['sony-desktop','card']);assert.deepEqual(cameraGuideMethods(sony,modelOf(sony,'nex7')),['card']);
assert.ok(!cameraGuideMethods(sony,modelOf(sony,'rx0m2')).includes('sony-desktop-wifi'));assert.ok(cameraGuideMethods(sony,modelOf(sony,'a7m5')).includes('sony-desktop-wifi'));
const nikon=brandOf('nikon');Object.assign(CX,{brand:nikon,model:modelOf(nikon,'z50'),method:'nikon-desktop',i:1});assert.match(S3(),/USB only/);assert.ok(!cxSoftwareList('nikon-desktop').some(x=>x.name.includes('Wireless Transmitter')));
Object.assign(CX,{brand:brandOf('fujifilm'),model:modelOf(brandOf('fujifilm'),'xt5'),method:'fuji-desktop',i:1});assert.match(S3(),/USB TETHER SHOOTING AUTO/);assert.match(S3(),/FIXED mode/);
assert.deepEqual(cameraGuideMethods(brandOf('fujifilm'),modelOf(brandOf('fujifilm'),'xt30ii')),['card']);
Object.assign(CX,{brand:brandOf('other'),model:null,unl:1,method:'card',i:2});assert.deepEqual(methodsFor().map(x=>x[0]),['card']);assert.match(S3(),/not live camera tethering/);assert.match(S3(),/copy one new JPEG/i);
globalThis.guideCount=guideCount;
`,sandbox);
console.log('PASS public 93-model compatibility parity, corrected Sony/Canon/Nikon/Fujifilm paths, other-camera fallback and '+sandbox.guideCount+' beginner guide checkpoints.');
assert.ok(sandbox.globalCount>200);assert.ok(!source.includes('events=ST.get("vl_events_cache"'));assert.ok(!source.includes('lastOvSt=ST.get("vl_stats_cache"'));console.log('PASS '+sandbox.globalCount+' model/method/step render checks; simulated/partial/deleted receipts cannot enable verified finish; per-studio history isolation.');
// Dialogs and toasts resolve localized messages before rendering.
const dialogLines=source.split('\n'),askDef=dialogLines.find(line=>line.includes('let cfcb=null;function ask(')),toastDef=dialogLines.find(line=>line.startsWith('function toast(m)')),langDefs=source.slice(source.indexOf('const T=(en,ta)=>'),source.indexOf('const UI={'));
assert.ok(askDef&&toastDef&&langDefs.includes('const tr='));
for(const lang of ['en','ta']){const els={};const node=id=>els[id]||(els[id]={textContent:'',classList:{add(){},remove(){}}});const ctx=vm.createContext({ST:{get:()=>lang},$:node,setTimeout:()=>1,clearTimeout:()=>{}});vm.runInContext(langDefs+'\n'+askDef+'\n'+toastDef+'\nask(T("End event","Tamil end"),()=>{});toast(T("Live now","Tamil live"));',ctx);assert.equal(els.cf_m.textContent,lang==='ta'?'Tamil end':'End event');assert.equal(els.toast.textContent,lang==='ta'?'Tamil live':'Live now');vm.runInContext('ask("Plain message",()=>{});toast("Plain notice")',ctx);assert.equal(els.cf_m.textContent,'Plain message');assert.equal(els.toast.textContent,'Plain notice');}
console.log('PASS localized dialog and toast text');
