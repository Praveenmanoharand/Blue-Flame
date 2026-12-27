'use strict';
(()=>{
 const $=id=>document.getElementById(id);
 const installButtons=[...document.querySelectorAll('[data-pwa-install]')];
 const updateButtons=[...document.querySelectorAll('[data-pwa-update]')];
 const badges=[...document.querySelectorAll('[data-pwa-installed]')];
 const dialog=$('pc-pwa-dialog'),installView=$('pc-pwa-install-view'),updateView=$('pc-pwa-update-view'),nativeButton=$('pc-pwa-native'),updateConfirm=$('pc-pwa-confirm-update'),status=$('pc-pwa-status'),updateStatus=$('pc-pwa-update-status');
 if(!dialog||!nativeButton||!updateConfirm)return;
 const mode=window.matchMedia('(display-mode: standalone)');
 let promptEvent=null,registration=null,installedThisSession=false,reloadRequested=false,opener=null,registerFailed=false;
 const isStandalone=()=>mode.matches||navigator.standalone===true;
 const isStudioPath=()=>location.pathname==='/admin'||location.pathname==='/admin/';
 const secure=window.isSecureContext===true&&/^https?:$/.test(location.protocol);
 function paint(){
   const installed=isStandalone()||installedThisSession;
   for(const b of installButtons)b.hidden=installed;
   for(const b of badges)b.hidden=!isStandalone();
   for(const b of updateButtons)b.hidden=!registration?.waiting;
   nativeButton.hidden=!promptEvent||installed||!secure;
   nativeButton.disabled=false;
   updateConfirm.disabled=!registration?.waiting||reloadRequested;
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
 for(const btn of installButtons)if(btn.tagName!=='A')btn.addEventListener('click',()=>{
   if(!isStudioPath()&&secure){const target=new URL('/admin',location.origin);target.search=location.search;target.hash=location.hash;target.searchParams.set('install','1');location.assign(target.href);return;}
   open('install',btn);
 });
 for(const btn of updateButtons)btn.addEventListener('click',()=>open('update',btn));
 for(const b of document.querySelectorAll('[data-pwa-close]'))b.addEventListener('click',()=>dialog.close());
 dialog.addEventListener('close',()=>{if(opener&&!opener.hidden)opener.focus();opener=null;});
 dialog.addEventListener('click',event=>{if(event.target===dialog)dialog.close();});
 window.addEventListener('beforeinstallprompt',event=>{
   event.preventDefault();promptEvent=event;paint();
   if(dialog.open&&!installView.hidden)status.textContent='Your browser is ready to install PicCatchy.';
 });
 window.addEventListener('appinstalled',()=>{
   installedThisSession=true;promptEvent=null;paint();
   if(dialog.open&&!installView.hidden)status.textContent='Installed. Open PicCatchy from your desktop app launcher or Start menu.';
 });
 mode.addEventListener?.('change',paint);
 nativeButton.addEventListener('click',async()=>{
   const pending=promptEvent;if(!pending)return;
   promptEvent=null;nativeButton.disabled=true;status.textContent='Waiting for your browser…';
   try{
     await pending.prompt();const choice=await pending.userChoice;
     if(installedThisSession)status.textContent='Installed. Open PicCatchy from your desktop app launcher or Start menu.';
     else if(choice?.outcome==='accepted')status.textContent='Installation accepted. Check your browser or app launcher to open PicCatchy.';
     else status.textContent='Installation cancelled. You can install later from the browser menu.';
   }catch{status.textContent='The installation prompt could not be opened. Use the browser menu steps below.';}
   finally{paint();}
 });
 updateConfirm.addEventListener('click',()=>{
   const waiting=registration?.waiting;if(!waiting)return;
   reloadRequested=true;paint();updateStatus.textContent='Applying the update…';
   try{waiting.postMessage({type:'PIC_CATCHY_ACTIVATE_UPDATE'});}
   catch{reloadRequested=false;paint();updateStatus.textContent='Update could not start. Try again.';return;}
   setTimeout(()=>{if(reloadRequested){reloadRequested=false;paint();updateStatus.textContent='The update is taking longer than expected. Close other studio windows and try again.';}},12000);
 });
 function watch(reg){
   registration=reg;paint();
   const observe=()=>{const worker=reg.installing;if(!worker)return;worker.addEventListener('statechange',()=>{if(worker.state==='installed'||worker.state==='redundant')paint();});};
   observe();reg.addEventListener('updatefound',observe);
 }
 if(secure&&isStudioPath()&&'serviceWorker' in navigator){
   navigator.serviceWorker.addEventListener('controllerchange',()=>{
     if(reloadRequested){reloadRequested=false;location.reload();}else paint();
   });
   navigator.serviceWorker.register('/piccatchy-sw.js',{scope:'/admin',updateViaCache:'none'}).then(watch).catch(()=>{registerFailed=true;paint();});
   // A normal navigation already refreshes application code. Check the worker
   // at most on returning to this visible tab; never force a reload.
   let lastCheck=Date.now();
   document.addEventListener('visibilitychange',()=>{if(!document.hidden&&registration&&Date.now()-lastCheck>30*60*1000){lastCheck=Date.now();registration.update().catch(()=>{});}});
 }
 paint();
 const search=new URLSearchParams(location.search);
 if(isStudioPath()&&search.get('install')==='1'){
   search.delete('install');const u=new URL(location.href);u.search=search.toString();try{history.replaceState(null,'',u.href);}catch{}
   if(!isStandalone())open('install',null);
 }
})();
