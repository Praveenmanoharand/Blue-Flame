'use strict';
(()=>{
 const $=id=>document.getElementById(id),go=$('go'),msg=$('msg'),dialog=$('ov'),tabs=[...$('tabs').querySelectorAll('button')],mode=matchMedia('(display-mode: standalone)');
 const ua=navigator.userAgent||'',platform=navigator.userAgentData?.platform||navigator.platform||ua;
 const mobile=/Android|iPhone|iPad|iPod/i.test(ua)||(/Mac/i.test(platform)&&navigator.maxTouchPoints>1);
 const detected=/Mac/i.test(platform)&&!mobile?'mac':'win';
 const os={
  win:{name:'Windows',steps:['Open this page in Microsoft Edge or Google Chrome.','Edge: open the browser menu → Apps → Install this site as an app. Chrome: use the install icon in the address bar or the Cast, save and share menu → Install page as app.','Confirm Install, then open PicCatchy from the Start menu.']},
  mac:{name:'MacBook',steps:['Open this page on your Mac in Safari, Chrome or Edge.','Safari (macOS Sonoma or later): File → Add to Dock. Chrome or Edge: open the browser install icon or website installation menu.','Confirm adding the app, then open PicCatchy from the Dock or Applications.']}
 };

 const inAppScope=location.pathname==='/studio-app/install'||location.pathname==='/studio-app/install/';
 let current=detected,installed=inAppScope&&(mode.matches||navigator.standalone===true||window.pcDownloadInstalled===true),busy=false,registrationFailed=false,detectedInstalled=false;
 const secure=window.isSecureContext&&/^https?:$/.test(location.protocol);
 function paint(){
  go.disabled=busy;
  go.textContent=installed?'Open Dashboard':detectedInstalled?'Open studio dashboard':mobile?'Continue in browser':busy?'Waiting for browser…':current!==detected?'View '+os[current].name+' installation steps':(!inAppScope?'Continue to '+os[current].name+' setup':window.pcDownloadPrompt?'Install for '+os[current].name:'Install / setup options for '+os[current].name);
 }
 function select(k){
  current=k;
  $('steps').replaceChildren(...os[k].steps.map(t=>{const li=document.createElement('li');li.textContent=t;return li}));
  tabs.forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.k===k)));
  $('desk').classList.toggle('taskbar',k==='win');paint();
 }
 function manual(message){
  msg.textContent=message;
  const guide=$('guide');guide.scrollIntoView({behavior:'instant'});
  tabs.find(t=>t.dataset.k===current)?.focus({preventScroll:true});
 }
 function ready(){
  if(window.pcDownloadPrompt)detectedInstalled=false;
  if(detectedInstalled&&!installed)msg.textContent='PicCatchy is already installed in this browser. Open it from the Start menu or Dock, or use the browser address-bar app icon.';
  else if(!installed&&!busy&&!mobile&&current===detected&&window.pcDownloadPrompt)msg.textContent='Ready to install. Your browser will ask you to confirm.';
  paint();
 }
 function finish(){
  if(!inAppScope)return;
  installed=true;busy=false;window.pcDownloadPrompt=null;paint();
  msg.textContent='PicCatchy is installed. Open it from your Start menu or Dock.';
  $('ot').textContent='PicCatchy is installed';$('os').textContent='Open your studio from the Start menu or Dock.';
  dialog.classList.add('ok');dialog.hidden=false;
  if(!dialog.open)dialog.showModal();
 }
 tabs.forEach(b=>b.addEventListener('click',()=>{select(b.dataset.k);msg.textContent='';ready()}));
 $('ox').addEventListener('click',()=>dialog.close());
 dialog.addEventListener('close',()=>{dialog.hidden=true;go.focus()});
 addEventListener('pcdownloadready',ready);
 addEventListener('appinstalled',finish);
 mode.addEventListener?.('change',()=>{if(inAppScope&&mode.matches){installed=true;paint()}});
 go.addEventListener('click',async()=>{
  if(busy)return;
  if(mobile){location.assign('/admin#/app/overview');return}
  if(installed||detectedInstalled){location.assign('/studio-app/#/app/overview');return}
  if(!secure){manual('Open PicCatchy on HTTPS (or localhost for testing) to install the desktop app.');return}
  if(current!==detected){manual('Use these steps on your '+os[current].name+'. Installation must happen on that device.');return}
  if(!inAppScope){location.assign('/studio-app/install');return;}
  const pending=window.pcDownloadPrompt;
  if(!pending){manual(registrationFailed?'The automatic installer is unavailable. Use the browser installation steps below.':'Your browser has not offered an install prompt. Use the browser installation steps below, or open PicCatchy from your Start menu or Dock if already installed.');return}
  window.pcDownloadPrompt=null;busy=true;paint();msg.textContent='Confirm installation in your browser.';
  try{
   await pending.prompt();const choice=await pending.userChoice;
   if(!installed){
    if(choice?.outcome==='accepted')msg.textContent='Installation accepted. Check your Start menu or Dock. We will confirm when the browser reports installation.';
    else msg.textContent='Installation cancelled. You can try again from the browser menu.';
   }
  }catch{if(!installed)manual('The install prompt could not open. Use the browser menu steps below.')}
  finally{busy=false;paint()}
 });
 if(secure&&inAppScope&&'serviceWorker' in navigator){
  navigator.serviceWorker.register('/studio-app/piccatchy-sw.js',{scope:'/studio-app/',updateViaCache:'none'}).catch(()=>{registrationFailed=true;if(!installed&&!detectedInstalled&&!window.pcDownloadPrompt)msg.textContent='Automatic installation may be unavailable. The browser menu instructions still work.'});
 }
 // Query only within the app scope; this reports installations in the current browser profile.
 async function checkInstalled(){
  if(!secure||!inAppScope||mobile||installed||busy||typeof navigator.getInstalledRelatedApps!=='function')return;
  try{
   const apps=await navigator.getInstalledRelatedApps();
   if(installed||busy||window.pcDownloadPrompt)return;
   detectedInstalled=Array.isArray(apps)&&apps.some(app=>app.platform==='webapp'&&app.id===location.origin+'/admin');
   if(!detectedInstalled&&msg.textContent.startsWith('PicCatchy is already installed'))msg.textContent='Use the browser installation steps below if the install prompt is unavailable.';
   ready();
  }catch{/* Unsupported or restricted browser: preserve manual installation guide. */}
 }
 select(current);ready();
 if(mobile)msg.textContent='Guests can use PicCatchy directly in a browser. Install the desktop app from a Windows or Mac computer.';
 else if(!secure)msg.textContent='Desktop installation requires HTTPS or localhost.';
 else if(!inAppScope&&!installed)msg.textContent='Continue to the dedicated desktop installation page. Install only from there, not from the regular website.';
 else if(!window.pcDownloadPrompt&&!installed)msg.textContent='If your browser does not show an install prompt, use the Windows or Mac guide below.';

 checkInstalled();
 addEventListener('focus',checkInstalled);
})();
