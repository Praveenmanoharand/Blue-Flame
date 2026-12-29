'use strict';
// This worker deliberately never caches authenticated HTML, photos, API
// responses, downloads, OAuth, payments or third-party resources.
const CACHE_PREFIX='piccatchy-studio-offline-';
const CACHE=CACHE_PREFIX+'v5'; // Replace old dark offline shells with the self-contained light theme.
const OFFLINE='/piccatchy-offline.html';
const ICON='/piccatchy-app-192.png';
const STATIC=[OFFLINE,ICON];
const studioPath=p=>p==='/studio-app/'||p==='/studio-app/install'||p==='/studio-app/install/';
// Old /admin registrations can receive an explicit activation request, but never intercept website navigation after this release.
const legacyWorker=self.location.pathname==='/piccatchy-sw.js';
const legacyPath=p=>p==='/admin'||p==='/admin/'||p==='/admin/download';
self.addEventListener('install',event=>{
  event.waitUntil((async()=>{
    const cache=await caches.open(CACHE);
    // Fetch only fixed public shell files without studio session cookies.
    try{
      await cache.addAll(STATIC.map(p=>new Request(new URL(p,self.location.origin),{cache:'reload',credentials:'omit'})));
    }catch(e){await caches.delete(CACHE);throw e;}
    // Never force an update while a photographer is uploading. Only a client that requests activation may reload itself.
  })());
});
self.addEventListener('activate',event=>{
  event.waitUntil((async()=>{
    for(const name of await caches.keys())if(name.startsWith(CACHE_PREFIX)&&name!==CACHE)await caches.delete(name);
    await self.clients.claim();
  })());
});
self.addEventListener('message',event=>{
  if(event.data?.type!=='PIC_CATCHY_ACTIVATE_UPDATE'||!event.source?.url)return;
  const u=new URL(event.source.url);
  if(u.origin===self.location.origin&&(studioPath(u.pathname)||legacyWorker&&legacyPath(u.pathname)))event.waitUntil(self.skipWaiting());
});
self.addEventListener('fetch',event=>{
  const req=event.request,u=new URL(req.url);
  if(req.method!=='GET'||u.origin!==self.location.origin)return;
  if(!legacyWorker&&req.mode==='navigate'&&studioPath(u.pathname)){
    event.respondWith((async()=>{
      try{return await fetch(req);}
      catch{
        const cache=await caches.open(CACHE),offline=await cache.match(OFFLINE);
        return offline||new Response('PicCatchy is offline. Reconnect to the internet and reload.',{status:503,headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}});
      }
    })());
    return;
  }
  // The branded offline page may load this one static public icon.
  if(!legacyWorker&&u.pathname===ICON&&!u.search&&req.destination==='image'){
    event.respondWith((async()=>{const cache=await caches.open(CACHE);return (await cache.match(ICON))||fetch(req);})());
  }
});
