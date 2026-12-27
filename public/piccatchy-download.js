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
 let current=detected,installed=mode.matches||navigator.standalone===true,busy=false,registrationFailed=false;
 const secure=window.isSecureContext&&/^https?:$/.test(location.protocol);
 function paint(){
  go.disabled=busy;
  go.textContent=installed?'Open Dashboard':mobile?'Continue in browser':busy?'Waiting for browser…':current!==detected?'View '+os[current].name+' installation steps':'Install for '+os[current].name;
 }
 function select(k){
  current=k;
  $('steps').replaceChildren(...os[k].steps.map(t=>{const li=document.createElement('li');li.textContent=t;return li}));
  tabs.forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.k===k)));
  $('desk').classList.toggle('taskbar',k==='win');paint();
 }
 function manual(message){
  msg.textContent=message;
  const guide=$('guide');guide.scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
  tabs.find(t=>t.dataset.k===current)?.focus({preventScroll:true});
 }
 function ready(){
  if(!installed&&!busy&&!mobile&&current===detected&&window.pcDownloadPrompt)msg.textContent='Ready to install. Your browser will ask you to confirm.';
  paint();
 }
 function finish(){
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
 mode.addEventListener?.('change',()=>{if(mode.matches){installed=true;paint()}});
 go.addEventListener('click',async()=>{
  if(busy)return;
  if(installed||mobile){location.assign('/admin#/app/overview');return}
  if(!secure){manual('Open PicCatchy on HTTPS (or localhost for testing) to install the desktop app.');return}
  if(current!==detected){manual('Use these steps on your '+os[current].name+'. Installation must happen on that device.');return}
  const pending=window.pcDownloadPrompt;
  if(!pending){manual(registrationFailed?'The automatic installer is unavailable. Use the browser installation steps below.':'Use the browser installation steps below. The install option appears in supported browsers; no setup file is needed.');return}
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
 if(secure&&'serviceWorker' in navigator){
  navigator.serviceWorker.register('/piccatchy-sw.js',{scope:'/admin',updateViaCache:'none'}).catch(()=>{registrationFailed=true;if(!installed&&!window.pcDownloadPrompt)msg.textContent='Automatic installation may be unavailable. The browser menu instructions still work.'});
 }
 select(current);ready();
 if(mobile)msg.textContent='Guests can use PicCatchy directly in a browser. Install the desktop app from a Windows or Mac computer.';
 else if(!secure)msg.textContent='Desktop installation requires HTTPS or localhost.';
 else if(!window.pcDownloadPrompt&&!installed)msg.textContent='If your browser does not show an install prompt, use the Windows or Mac guide below.';
 // Preserve the supplied laptop and card animation without hiding useful content.
 if('IntersectionObserver' in window){
  document.documentElement.classList.add('js');
  const observer=new IntersectionObserver(entries=>entries.forEach(entry=>{if(entry.isIntersecting){entry.target.classList.add('on');observer.unobserve(entry.target)}}),{threshold:.15});
  document.querySelectorAll('.rv').forEach(el=>observer.observe(el));
 }
 const stage=$('stage'),lap=$('lap');
 if(!matchMedia('(prefers-reduced-motion: reduce)').matches&&matchMedia('(pointer: fine)').matches){
  stage.addEventListener('pointermove',e=>{const r=stage.getBoundingClientRect();lap.style.setProperty('--ry',((e.clientX-r.left)/r.width-.5)*18+'deg');lap.style.setProperty('--rx',8+(.5-(e.clientY-r.top)/r.height)*12+'deg')});
  stage.addEventListener('pointerleave',()=>{lap.style.removeProperty('--rx');lap.style.removeProperty('--ry')});
  document.querySelectorAll('.card').forEach(el=>el.addEventListener('pointermove',e=>{const r=el.getBoundingClientRect();el.style.setProperty('--mx',e.clientX-r.left+'px');el.style.setProperty('--my',e.clientY-r.top+'px')}));
 }
})();
