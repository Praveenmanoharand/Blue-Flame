'use strict';
(()=>{
 const $=id=>document.getElementById(id);
 const installButtons=[...document.querySelectorAll('[data-pwa-install]')];
 const updateButtons=[...document.querySelectorAll('[data-pwa-update]')];
 const badges=[...document.querySelectorAll('[data-pwa-installed]')];
 const dialog=$('pc-pwa-dialog'),installView=$('pc-pwa-install-view'),updateView=$('pc-pwa-update-view'),nativeButton=$('pc-pwa-native'),updateConfirm=$('pc-pwa-confirm-update'),status=$('pc-pwa-status'),updateStatus=$('pc-pwa-update-status');
 if(!dialog||!nativeButton||!updateConfirm)return;
 const mode=window.matchMedia('(display-mode: standalone)');
 let promptEvent=window.pcStudioPrompt||null,registration=null,installedThisSession=window.pcStudioInstalled===true,reloadRequested=false,opener=null,registerFailed=false;
 const currentRelease=document.querySelector?.('meta[name="piccatchy-release"]')?.content||'';
 const canCheck=!!currentRelease&&typeof fetch==='function';
 const autoToggle=$('pc-pwa-auto'),checkButton=$('pc-pwa-check'),checkStatus=$('pc-pwa-check-status'),lastLabel=$('pc-pwa-last');
 const prefKey='piccatchy-auto-update-v1',lastKey='piccatchy-last-update-v1',pendingKey='piccatchy-pending-update-v1';
 const read=(key,session=false)=>{try{return (session?sessionStorage:localStorage).getItem(key)||''}catch{return ''}};
 const write=(key,value,session=false)=>{try{(session?sessionStorage:localStorage).setItem(key,value)}catch{}};
 const setText=(id,value)=>{const el=$(id);if(el)el.textContent=value};
 let latest=null,checking=false,checkedAt=0,lastError='',dirty=false,auto=read(prefKey)==='1',autoSince=0,activationTimer=0,manualApproved=false;
 const hasUpdate=()=>!!(registration?.waiting||(latest&&currentRelease&&latest.id!==currentRelease));
 function blocker(manual=false){
   if(navigator.onLine===false)return 'You are offline. Reconnect before updating.';
   try{const why=window.piccatchyUpdateBlockReason?.(manual);if(why)return why;}catch{return 'Studio is still starting. Try again shortly.';}
   return '';
 }
 function safeReload(){
   const why=blocker(manualApproved);if(why||(!manualApproved&&dirty)){reloadRequested=false;manualApproved=false;paint();updateStatus.textContent=why||'Finish editing before updating.';return;}
   if(latest?.id&&latest.id!==currentRelease)write(pendingKey,latest.id,true);
   reloadRequested=false;location.reload();
 }
 function applyUpdate(manual=false){
   if(!hasUpdate()||reloadRequested)return;
   const why=blocker(manual);if(why){updateStatus.textContent=why;return;}
   if(dirty&&!manual){return;}
   if(dirty&&manual&&!window.confirm('This window may contain unsaved edits. Continue only after saving your work. Reload now?'))return;
   manualApproved=manual;reloadRequested=true;paint();updateStatus.textContent='Applying the update.';
   const waiting=registration?.waiting;
   if(!waiting){safeReload();return;}
   try{waiting.postMessage({type:'PIC_CATCHY_ACTIVATE_UPDATE'});}
   catch{reloadRequested=false;manualApproved=false;paint();updateStatus.textContent='Update could not start. Try again.';return;}
   const attempt=++activationTimer;setTimeout(()=>{if(reloadRequested&&attempt===activationTimer){reloadRequested=false;manualApproved=false;paint();updateStatus.textContent='Update is taking longer than expected. Try again.';}},12000);
 }
 async function checkUpdates(){
   if(!canCheck||checking)return;
   if(navigator.onLine===false){lastError='Offline. Reconnect to check for updates.';paint();return;}
   checking=true;lastError='';paint();
   try{
     const result=await fetch('/api/app/version',{cache:'no-store',credentials:'same-origin',signal:AbortSignal.timeout(10000)});
     if(!result.ok)throw Error('Update check failed');
     const data=await result.json();if(!/^[a-f0-9]{16}$/.test(data.id))throw Error('Invalid release');
     latest=data;checkedAt=Date.now();if(registration)registration.update().catch(()=>{});
     const list=$('pc-pwa-changes');if(list){list.replaceChildren();for(const change of (Array.isArray(data.changes)?data.changes:[]).slice(0,10)){const li=document.createElement('li');li.textContent=String(change);list.append(li);}}
   }catch{lastError='Could not check for updates. Try again.';}
   finally{checking=false;paint();}
 }
 function autoTick(){
   const why=blocker();if(auto&&hasUpdate()&&checkStatus&&!checking&&!lastError){const message=dirty?"Update ready. Edits detected; use Update when saved.":why||"Update ready. Automatic reload waits for idle.";if(checkStatus.textContent!==message)checkStatus.textContent=message;}
   if(!auto||!hasUpdate()||dirty||why||document.hidden||dialog.open||reloadRequested||lastError){autoSince=0;return;}
   if(!autoSince)autoSince=Date.now();
   if(Date.now()-autoSince>=15000){autoSince=0;applyUpdate(false);}
 }
 const stamp=read(pendingKey,true);if(stamp&&stamp===currentRelease){write(lastKey,String(Date.now()));write(pendingKey,'',true);}
 if(autoToggle){autoToggle.checked=auto;autoToggle.addEventListener('change',()=>{auto=autoToggle.checked;write(prefKey,auto?'1':'0');autoSince=0;paint();});}
 if(checkButton)checkButton.addEventListener('click',()=>checkUpdates());
 const resumeButton=$('pc-pwa-resume');if(resumeButton)resumeButton.addEventListener('click',()=>{if(!window.confirm('Confirm all your edits are saved. Automatic updates may reload this window when idle.'))return;dirty=false;autoSince=0;paint();});
 if(canCheck){
   const edited=e=>{const t=e.target;if(!e.isTrusted||!t?.matches?.('input:not([type=button]):not([type=submit]), textarea, select, [contenteditable="true"]')||t===autoToggle)return;dirty=true;autoSince=0;paint();};
   document.addEventListener('pointerdown',()=>{autoSince=0;},true);document.addEventListener('keydown',()=>{autoSince=0;},true);document.addEventListener('input',edited,true);document.addEventListener('change',edited,true);
   window.addEventListener('storage',e=>{if(e.key===prefKey){auto=read(prefKey)==='1';if(autoToggle)autoToggle.checked=auto;paint();}if(e.key===lastKey)checkUpdates();});
   window.addEventListener('online',checkUpdates);window.addEventListener('offline',paint);
   setInterval(checkUpdates,300000);setInterval(autoTick,3000);
 }
 const isStandalone=()=>mode.matches||navigator.standalone===true;
 const isStudioPath=()=>location.pathname==='/studio-app/';
 const legacyStandalone=()=>isStandalone()&&!isStudioPath();
 const secure=window.isSecureContext===true&&/^https?:$/.test(location.protocol);
 function paint(){
   const installed=isStandalone()||installedThisSession;
   const legacyNotice=$('pc-pwa-legacy');if(legacyNotice)legacyNotice.hidden=!legacyStandalone();
   for(const b of installButtons)b.hidden=installed;
   for(const b of badges)b.hidden=!isStandalone();
   for(const b of updateButtons)b.hidden=!hasUpdate();
   const profileUpdate=$('side_profile_update');if(profileUpdate)profileUpdate.hidden=!hasUpdate();
   setText('side_profile_hint',hasUpdate()?'Update available':'Account settings');
   nativeButton.hidden=!promptEvent||installed||!secure;
   nativeButton.disabled=false;
   updateConfirm.disabled=!hasUpdate()||reloadRequested;
   if(canCheck){if(resumeButton)resumeButton.hidden=!dirty;setText("pc-pwa-current","1.0 · "+currentRelease.slice(0,8));setText("pc-pwa-latest",latest?String(latest.version||latest.id.slice(0,8)):"Not checked");setText("pc-pwa-connect-release",latest?.connectRelease?latest.connectRelease.slice(0,12):"Unavailable");if(checkButton)checkButton.disabled=checking;const last=Number(read(lastKey));if(lastLabel)lastLabel.textContent=(checkedAt?"Checked "+new Date(checkedAt).toLocaleString():"Not checked yet")+(last?" · Updated "+new Date(last).toLocaleString():"");if(checkStatus)checkStatus.textContent=lastError||(checking?"Checking…":hasUpdate()?(auto?(blocker()|| (dirty?"Update ready. Edits detected; use Update when saved.":"Update ready. Automatic reload waits for idle.")):"Update available. Choose when to reload."):"You are up to date.");}
 }
 function open(view,button){
   opener=button;installView.hidden=view!=='install';updateView.hidden=view!=='update';
   status.textContent='';updateStatus.textContent='';
   if(view==='install'){
     if(!secure)status.textContent='Open the secure HTTPS website to install PicCatchy. Localhost is supported for testing.';
     else if(registerFailed)status.textContent='Offline setup could not be enabled. You can still use the browser installation options below.';
     else if(!isStudioPath())status.textContent='Open the studio website before installing for the best desktop experience.';
     else if(promptEvent)status.textContent='Your browser is ready to install PicCatchy.';
     else status.textContent='Use the browser menu steps below if the install button is unavailable.';
   }
   paint();if(!dialog.open)dialog.showModal();
 }
 for(const btn of installButtons)btn.addEventListener('click',event=>{
   if(btn.tagName==='A'&&!isStudioPath())return;
   event?.preventDefault?.();
   if(!isStudioPath()&&secure){location.assign('/studio-app/install');return;}
   open('install',btn);
 });
 for(const btn of updateButtons)btn.addEventListener('click',()=>open('update',btn));
 for(const b of document.querySelectorAll('[data-pwa-close]'))b.addEventListener('click',()=>dialog.close());
 dialog.addEventListener('close',()=>{if(opener&&!opener.hidden)opener.focus();opener=null;});
 dialog.addEventListener('click',event=>{if(event.target===dialog)dialog.close();});
 window.addEventListener('beforeinstallprompt',event=>{
   if(!isStudioPath())return;
   event.preventDefault();promptEvent=event;paint();
   if(dialog.open&&!installView.hidden)status.textContent='Your browser is ready to install PicCatchy.';
 });
 window.addEventListener('appinstalled',()=>{
   if(!isStudioPath())return;
   installedThisSession=true;promptEvent=null;window.pcStudioPrompt=null;paint();
   if(dialog.open&&!installView.hidden)status.textContent='Installed. Open PicCatchy from your desktop app launcher or Start menu.';
 });
 mode.addEventListener?.('change',paint);
 nativeButton.addEventListener('click',async()=>{
   const pending=promptEvent;if(!pending)return;
   window.pcStudioPrompt=null;
   promptEvent=null;nativeButton.disabled=true;status.textContent='Waiting for your browser…';
   try{
     await pending.prompt();const choice=await pending.userChoice;
     if(installedThisSession)status.textContent='Installed. Open PicCatchy from your desktop app launcher or Start menu.';
     else if(choice?.outcome==='accepted')status.textContent='Installation accepted. Check your browser or app launcher to open PicCatchy.';
     else status.textContent='Installation cancelled. You can install later from the browser menu.';
   }catch{status.textContent='The installation prompt could not be opened. Use the browser menu steps below.';}
   finally{paint();}
 });
 updateConfirm.addEventListener('click',()=>applyUpdate(true));
 function watch(reg){
   registration=reg;paint();
   const observe=()=>{const worker=reg.installing;if(!worker)return;worker.addEventListener('statechange',()=>{if(worker.state==='installed'||worker.state==='redundant')paint();});};
   observe();reg.addEventListener('updatefound',observe);
 }
 if(secure&&isStudioPath()&&'serviceWorker' in navigator){
   navigator.serviceWorker.addEventListener('controllerchange',()=>{
     if(reloadRequested)safeReload();else paint();
   });
   navigator.serviceWorker.register('/studio-app/piccatchy-sw.js',{scope:'/studio-app/',updateViaCache:'none'}).then(watch).catch(()=>{registerFailed=true;paint();});
   // A normal navigation already refreshes application code. Check the worker
   // at most on returning to this visible tab; never force a reload.
   let lastCheck=Date.now();
   document.addEventListener('visibilitychange',()=>{if(!document.hidden){if(canCheck&&Date.now()-checkedAt>60000)checkUpdates();if(registration&&Date.now()-lastCheck>30*60*1000){lastCheck=Date.now();registration.update().catch(()=>{});}}});
 }
 // Retire only PicCatchy's old registration, not caches, local data or unrelated workers. No forced navigation.
 if(secure&&!isStudioPath()&&!isStandalone()&&navigator.serviceWorker?.getRegistration){navigator.serviceWorker.getRegistration('/admin').then(reg=>{if(reg&&new URL(reg.scope).pathname==='/admin')return reg.unregister();}).catch(()=>{});}
 paint();if(canCheck)checkUpdates();
 const search=new URLSearchParams(location.search);
 if(isStudioPath()&&search.get('install')==='1'){
   search.delete('install');const u=new URL(location.href);u.search=search.toString();try{history.replaceState(null,'',u.href);}catch{}
   if(!isStandalone())open('install',null);
 }
})();
