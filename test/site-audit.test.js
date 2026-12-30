'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
Object.assign(process.env,{DATA_DIR:fs.mkdtempSync(path.join(os.tmpdir(),'bf-site-audit-')),APP_MODE:'both',PUBLIC_SITE_URL:'https://blueflame.example',ADMIN_EMAIL:'audit@example.test',ADMIN_PASSWORD:'test-password-123'});
for(const k of ['DATABASE_URL','VERCEL','S3_BUCKET'])delete process.env[k];
const fetch=require('./offline-transport').createTransport(require('../server').handle);
(async()=>{
 // The exact external image origin is allowed for the studio/landing document
 // only; every other directive and guest/owner security policy is unchanged.
 const adminCsp=(await fetch('http://localhost/admin')).headers.get('content-security-policy');
 const guestCsp=(await fetch('http://localhost/live')).headers.get('content-security-policy');
 assert.match(adminCsp,/img-src[^;]* https:\/\/images\.unsplash\.com(?:\s|;)/);
 assert.equal(adminCsp.replace(' https://images.unsplash.com',''),guestCsp);
 for(const route of ['/live','/proof','/guest/privacy','/super-admin','/admin/download','/404']){
  const r=await fetch('http://localhost'+route);
  assert.doesNotMatch(r.headers.get('content-security-policy')||'',/images\.unsplash\.com/,route);
 }
 const robots=await fetch('http://localhost/robots.txt');assert.equal(robots.status,200);assert.match(robots.headers.get('content-type'),/text\/plain/);const rules=await robots.text();assert.match(rules,/Disallow: \/api\//);assert.match(rules,/Sitemap: https:\/\/blueflame\.example\/sitemap\.xml/);
 const map=await fetch('http://localhost/sitemap.xml');assert.equal(map.status,200);assert.match(map.headers.get('content-type'),/application\/xml/);const xml=await map.text();const locs=[...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(x=>x[1]);assert.ok(locs.includes('https://blueflame.example/admin'));assert.ok(locs.includes('https://blueflame.example/pricing'));assert.equal(new Set(locs).size,locs.length);for(const link of locs){const u=new URL(link);assert.equal(u.origin,'https://blueflame.example');assert.doesNotMatch(u.pathname,/^\/(?:api|super-admin|studio-app|e\/|proof|select|live)/);assert.equal((await fetch('http://localhost'+u.pathname)).status,200);}
 const head=await fetch('http://localhost/sitemap.xml',{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');
 const originalRead=fs.readFileSync;try{fs.readFileSync=function(file,...rest){if(typeof file==='string'&&path.basename(file)==='404.html')throw Object.assign(new Error('private simulated failure'),{code:'EIO'});return originalRead.call(this,file,...rest)};const r=await fetch('http://localhost/a-synthetic-error-page');assert.equal(r.status,500);assert.equal(r.headers.get('cache-control'),'no-store');assert.match(r.headers.get('x-robots-tag'),/noindex/);const h=await r.text();assert.match(h,/Something went wrong/);assert.doesNotMatch(h,/private simulated failure|EIO/);}finally{fs.readFileSync=originalRead;}
 console.log('PASS robots.txt, public-only sitemap, HEAD, protected non-leaking 500 page');
 const titles=new Set();
 for(const route of ['/admin','/live','/pricing','/privacy','/terms','/cookies','/support','/contact','/guest/privacy','/guest/terms','/guest/cookies','/guest/support','/proof','/camera-compatibility']){
  const r=await fetch('http://localhost'+route),s=await r.text();assert.equal(r.status,200,route);
  const title=s.match(/<title>([^<]+)<\/title>/i)?.[1];assert.ok(title&&!titles.has(title),route+' unique title');titles.add(title);
  assert.match(s,/name="description"/i,route);assert.match(s,/name="viewport"/i,route);assert.match(s,/property="og:image" content="https:\/\/blueflame\.example\/og-image\.png"/i,route);
  for(const [_,body] of s.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi))if(body.trim())new vm.Script(body,{filename:route});
 }
 for(const route of ['/not-a-real-page','/404']){const r=await fetch('http://localhost'+route);assert.equal(r.status,404);assert.match(await r.text(),/Page Not Found/)}
 for(const route of ['/e/private-token','/proof/private-token','/live/private-token']){const r=await fetch('http://localhost'+route);assert.match(await r.text(),/name="robots" content="noindex,nofollow"/)}
 const img=Buffer.from(await (await fetch('http://localhost/og-image.png')).arrayBuffer());assert.equal(img.readUInt32BE(16),1200);assert.equal(img.readUInt32BE(20),630);
 const catalog=await (await fetch('http://localhost/camera-compatibility')).text();assert.equal((catalog.match(/class="lg soft cam-card"/g)||[]).length,93);assert.match(catalog,/Alpha 7 V/);const zip=await fetch('http://localhost/blueflame-camera-uploader.zip');assert.equal(zip.status,200);assert.equal(zip.headers.get('content-type'),'application/zip');assert.equal(Buffer.from(await zip.arrayBuffer()).subarray(0,2).toString(),'PK');assert.match(zip.headers.get('content-disposition'),/^attachment/);const exe=await fetch('http://localhost/piccatchy-connect-setup.exe?utm_source=chatgpt.com');assert.equal(exe.status,200);assert.equal(exe.headers.get('content-type'),'application/octet-stream');assert.equal(exe.headers.get('content-disposition'),'attachment; filename="piccatchy-connect-setup.exe"');assert.equal(Buffer.from(await exe.arrayBuffer()).subarray(0,2).toString(),'MZ');
 // Public HTML must invalidate the one-day stylesheet cache when the theme changes.
 const crypto=require('node:crypto');
 const cssBytes=fs.readFileSync(path.join(__dirname,'../public/site-common.css'));
 const themeVersion=crypto.createHash('sha256').update(cssBytes).digest('hex').slice(0,12);
 for(const route of ['/pricing','/privacy','/terms','/cookies','/support','/contact','/guest/privacy','/guest/terms','/guest/cookies','/guest/support','/camera-compatibility','/404']){
  const r=await fetch('http://localhost'+route),html=await r.text();
  assert.equal(r.status,route==='/404'?404:200,route);
  assert.ok(html.includes('/site-common.css?v='+themeVersion),route+' must request the fresh CSS');
  assert.match(html,/<style id="piccatchy-light-theme">[\s\S]*?background:#F8F6F3!important/,route);
 }
 const versioned=await fetch('http://localhost/site-common.css?v='+themeVersion);
 assert.equal(versioned.status,200);
 assert.equal(await versioned.text(),cssBytes.toString('utf8'));
 for(const route of ['/proof','/admin/download','/piccatchy-offline.html','/live']){
  const r=await fetch('http://localhost'+route),html=await r.text();
  assert.equal(r.status,200,route);
  assert.match(html,/<meta name="theme-color" content="#F8F6F3"/i,route);
  assert.match(html,/id="piccatchy-light-theme"/,route);
 }
 const css=await (await fetch('http://localhost/site-common.css')).text();
 assert.match(css,/\.nav\{display:grid;grid-template-columns:minmax\(0,1fr\) minmax\(0,1.25fr\)/);
 assert.match(css,/\.nav>\.gb\{grid-column:2;grid-row:1/);
 assert.match(css,/\.nav>\.links\{grid-column:1\/-1;grid-row:2/);
 assert.doesNotMatch(css,/\.links a:not\(\.keep\)\{display:none/);
 assert.match(css,/\.doc \.tbl\{table-layout:fixed;width:100%\}/);
 const admin=await (await fetch('http://localhost/admin')).text();
 assert.match(admin,/id="publicMenuToggle" aria-controls="publicLinks" aria-expanded="false"/);
 assert.match(admin,/header\.nav\.public-menu-open>\.links\{display:grid\}/);
 assert.match(admin,/publicMenuMedia\.addEventListener\('change'/);
 assert.match(admin,/publicLinks'\)\.querySelector\('a'\)\?\.focus\(\)/);
 assert.match(css,/\.nav\.has-public-menu\.public-menu-open>\.links\{display:grid\}/);
 const common=await (await fetch('http://localhost/site-common.js')).text();
 new vm.Script(common);assert.match(common,/function initPublicNavigation\(\)/);assert.match(common,/links\.querySelector\('a'\)\?\.focus\(\)/);
 const contact=await (await fetch('http://localhost/contact')).text();assert.match(contact,/piccatchy@gmail\.com/);assert.match(contact,/id="pcContactForm"/);assert.match(contact,/href="\/admin#\/app\/help"/);
 const guestCookies=await (await fetch('http://localhost/guest/cookies')).text();
 assert.match(guestCookies,/<h3>Your Selfie Is Private<\/h3>/);
 const pricing=await (await fetch('http://localhost/pricing')).text();assert.match(pricing,/14,388 billed annually/);assert.match(pricing,/38,388 billed annually/);assert.match(pricing,/mob-cta/);assert.match(pricing,/aria-invalid/);assert.match(pricing,/withBusy/);
 console.log('PASS: 14 page routes, unique metadata, absolute OG image, inline JS syntax, 404 HTTP status, private gallery noindex, pricing totals & form controls.');process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
