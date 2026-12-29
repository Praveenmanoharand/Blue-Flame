'use strict';
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const billing = require('../billing');
const offline = process.argv.includes('--offline');
const {createTransport}=require('./offline-transport');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const jpeg = seed => Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.from('JFIF' + 'x'.repeat(40) + seed), Buffer.from([0xFF, 0xD9])]);

(async () => {
  console.log('Testing Razorpay billing & plan entitlements:');

  // 1. Unit tests for billing.js signatures & entitlement calculations
  {
    const sec = 'test_secret_123';
    const goodSig = crypto.createHmac('sha256', sec).update('pay_1|sub_1').digest('hex');
    assert.equal(billing.verifyCheckoutSignature({ paymentId: 'pay_1', subscriptionId: 'sub_1', signature: goodSig, keySecret: sec }), true);
    assert.equal(billing.verifyCheckoutSignature({ paymentId: 'pay_1', subscriptionId: 'sub_1', signature: '0'.repeat(64), keySecret: sec }), false);
    const reversedSig = crypto.createHmac('sha256', sec).update('sub_1|pay_1').digest('hex');
    assert.equal(billing.verifyCheckoutSignature({paymentId:'pay_1',subscriptionId:'sub_1',signature:reversedSig,keySecret:sec}),false);

    const whBody = Buffer.from('{"event":"subscription.activated"}');
    const whSig = crypto.createHmac('sha256', sec).update(whBody).digest('hex');
    assert.equal(billing.verifyWebhookSignature({ rawBody: whBody, signature: whSig, webhookSecret: sec }), true);
    assert.equal(billing.verifyWebhookSignature({ rawBody: whBody, signature: 'bad', webhookSecret: sec }), false);

    const dbCancelledFuture = { billing: { plan: 'studio', status: 'cancelled', currentEnd: Date.now() + 60000 } };
    assert.equal(billing.getEffectiveTier(dbCancelledFuture), 'studio');
    const dbCancelledPast = { billing: { plan: 'studio', status: 'cancelled', currentEnd: Date.now() - 1000 } };
    assert.equal(billing.getEffectiveTier(dbCancelledPast), 'free');
    const stamp=Date.now(),periodEnd=stamp+86400000,legacy={billing:{plan:'pro',status:'active',subscriptionId:'sub_legacy_cancel',cycle:'monthly',currentStart:stamp-86400000,currentEnd:periodEnd,history:[{event:'cancelled_at_cycle_end',subscriptionId:'sub_legacy_cancel',at:stamp-1000}]}};
    billing.applyRemoteSubscription(legacy.billing,{id:'sub_legacy_cancel',status:'active',current_end:periodEnd/1000},{tier:'pro'});
    assert.equal(legacy.billing.status,'cancelled');assert.equal(legacy.billing.cancelAtCycleEnd,true);assert.equal(legacy.billing.cancellationRequest.state,'requested');assert.equal(billing.getEffectiveTier(legacy),'pro');
    billing.applyRemoteSubscription(legacy.billing,{id:'sub_legacy_cancel',status:'active',current_start:periodEnd/1000,current_end:(periodEnd+86400000)/1000,paid_count:2},{tier:'pro'});
    assert.equal(legacy.billing.cancellationRequest.state,'review');assert.equal(legacy.billing.cancelAtCycleEnd,false);
    billing.applyRemoteSubscription(legacy.billing,{id:'sub_new',status:'active',current_end:(periodEnd+86400000)/1000},{tier:'studio'});
    assert.equal(legacy.billing.cancellationRequest,undefined);
    console.log('  ok  Signature verification & cycle-end entitlement expiry logic');
  }

  {
    const provider=billing.createRazorpayClient({keyId:'mock',keySecret:'mock',fetchImpl:async()=>{throw Object.assign(Error('timeout'),{name:'TimeoutError'})}});
    await assert.rejects(provider.fetchSubscription('test'), e=>e.status===504);
    const bad=billing.createRazorpayClient({keyId:'mock',keySecret:'mock',fetchImpl:async()=>new Response('not-json',{status:200})});
    await assert.rejects(bad.fetchSubscription('test'), e=>e.status===502);
    console.log('  ok  Provider timeouts and invalid responses fail explicitly without reporting payment success');
  }

  // 2. End-to-end integration against mock Razorpay HTTP API + spawned server.js
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-bill-'));
  const PORT = 18082;
  const RZP_PORT = 19250;
  const B = `http://localhost:${PORT}`;
  const RZP_SECRET = 'test_rzp_secret_abc';
  const RZP_KEY = 'rzp_test_local123';
  const cancelledSubs = [];
  let refuseNextCancelConfirmation=false;
  const subsStore = new Map();
  const plansStore = new Map();
  let loseNextSubscription = false;
  let planCounter = 0;
  let subCounter = 0;

  const mockRzp = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      const auth = req.headers.authorization || '';
      const expectedAuth = 'Basic ' + Buffer.from(`${RZP_KEY}:${RZP_SECRET}`).toString('base64');
      if (auth !== expectedAuth) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { description: 'Unauthorized' } }));
      }
      if (req.method === 'POST' && req.url === '/v1/plans') {
        const id = 'plan_test_' + (++planCounter);
        plansStore.set(id,{id,...body});
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id, ...body }));
      }
      const planGet = /^\/v1\/plans\/([^/]+)$/.exec(req.url);
      if(req.method==='GET'&&planGet){const p=plansStore.get(planGet[1]);res.writeHead(p?200:404,{'Content-Type':'application/json'});return res.end(JSON.stringify(p||{}));}
      if (req.method === 'POST' && req.url === '/v1/subscriptions') {
        const id = 'sub_test_' + (++subCounter);
        const sub = {
          id,
          plan_id: body.plan_id,
          status: 'created',
          short_url: 'https://rzp.io/i/' + id,
          notes: body.notes || {},
          current_start: Math.floor(Date.now() / 1000),
          current_end: Math.floor(Date.now() / 1000) + 30 * 86400
        };
        subsStore.set(id, sub);
        if(loseNextSubscription){loseNextSubscription=false;res.writeHead(502);return res.end('{}');}
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(sub));
      }
      const getM = /^\/v1\/subscriptions\/([^/]+)$/.exec(req.url);
      if (req.method === 'GET' && getM) {
        const s = subsStore.get(decodeURIComponent(getM[1]));
        if (!s) { res.writeHead(404); return res.end('{}'); }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(s));
      }
      const canM = /^\/v1\/subscriptions\/([^/]+)\/cancel$/.exec(req.url);
      if (req.method === 'POST' && canM) {
        const sid = decodeURIComponent(canM[1]);
        const s = subsStore.get(sid) || { id: sid };
        assert.equal(typeof body.cancel_at_cycle_end,'boolean');
        // Razorpay can keep returning active after a cycle-end cancellation.
        if(refuseNextCancelConfirmation){refuseNextCancelConfirmation=false;res.writeHead(200,{'Content-Type':'application/json'});return res.end(JSON.stringify(s));}
        s.status = body.cancel_at_cycle_end?'active':'cancelled';
        if(!body.cancel_at_cycle_end)s.current_end = Math.floor(Date.now() / 1000) + 25 * 86400;
        subsStore.set(sid, s);
        cancelledSubs.push(sid);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(s));
      }
      res.writeHead(404);
      res.end('{}');
    });
  });

  if(!offline) await new Promise((resolve,reject) => {mockRzp.once('error',reject);mockRzp.listen(RZP_PORT,'127.0.0.1',resolve)});
  const env = {
      ...process.env, PORT, DATA_DIR: DATA,
      ADMIN_EMAIL: 'owner@studio.test', ADMIN_PASSWORD: 'strong-pass-word-1',
      RAZORPAY_KEY_ID: RZP_KEY, RAZORPAY_KEY_SECRET: RZP_SECRET,
      RAZORPAY_WEBHOOK_SECRET: RZP_SECRET,
      RAZORPAY_API_BASE: 'http://127.0.0.1:'+RZP_PORT+'/v1'
  };
  for (const k of ['DATABASE_URL','S3_BUCKET','VERCEL','APP_MODE','FREE_TEST_MODE']) delete env[k];
  let srv,fetch;
  if(offline){
    Object.assign(process.env,env);
    for(const k of ['DATABASE_URL','S3_BUCKET','VERCEL','APP_MODE','FREE_TEST_MODE'])delete process.env[k];
    const provider=createTransport((req,res)=>mockRzp.emit('request',req,res));
    global.fetch=(url,init)=>{if(new URL(url).port!==String(RZP_PORT))throw Error('Unexpected external call');return provider(url,init)};
    fetch=createTransport(require('../server').handle);
    srv={kill(){}};
  }else{
    srv=spawn(process.execPath,[path.join(__dirname,'..','server.js')],{env,stdio:'ignore'});
    fetch=global.fetch;
  }

  let cookie = '';
  const H = (extra = {}) => ({ 'X-Requested-With': 'blueflame', ...(cookie ? { Cookie: cookie } : {}), ...extra });
  const J = async (m, p, b, hdr) => {
    const r = await fetch(B + p, {
      method: m,
      headers: H(b !== undefined ? { 'Content-Type': 'application/json', ...hdr } : hdr),
      body: b !== undefined ? JSON.stringify(b) : undefined
    });
    let j = null;
    try { j = await r.clone().json(); } catch (e) {}
    return { r, j };
  };

  try {
    for (let i = 0; i < 40; i++) { try { await fetch(B + '/api/health'); break; } catch (e) { await sleep(100); } }
    const loginRes = await J('POST', '/api/auth/login', { email: 'owner@studio.test', password: 'strong-pass-word-1' });
    assert.equal(loginRes.r.status, 200);
    cookie = loginRes.r.headers.get('set-cookie').split(';')[0];

    // Verify Free plan limits
    const ev1Res = await J('POST', '/api/events', { name: 'Free Wedding 1' });
    assert.equal(ev1Res.r.status, 201);
    const ev1 = ev1Res.j.event;
    await J('PATCH', `/api/events/${ev1.id}`, { status: 'Live' });

    const ev2Blocked = await J('POST', '/api/events', { name: 'Second Event Blocked' });
    assert.equal(ev2Blocked.r.status, 403);
    assert.equal(ev2Blocked.j.code, 'PLAN_UPGRADE_REQUIRED');
    assert.equal(ev2Blocked.j.requiredPlan, 'pro');

    assert.equal((await J('POST', '/api/auth/tokens', { label: 'Cam 1' })).r.status, 201);
    const tok2Blocked = await J('POST', '/api/auth/tokens', { label: 'Cam 2' });
    assert.equal(tok2Blocked.r.status, 403);
    assert.equal(tok2Blocked.j.requiredPlan, 'pro');

    assert.equal((await J('GET','/api/branding/watermark')).r.status,403);assert.equal((await J('PUT','/api/branding/watermark',{logo:''})).r.status,403);
    const wmBlocked = await J('PUT', `/api/events/${ev1.id}/guest`, { event: { watermark: true } });
    assert.equal(wmBlocked.r.status, 403);
    assert.equal(wmBlocked.j.requiredPlan, 'pro');

    const waBlocked = await J('PUT', `/api/events/${ev1.id}/guest`, { contact: { whatsapp: '+919999988888' } });
    assert.equal(waBlocked.r.status, 403);
    assert.equal(waBlocked.j.requiredPlan, 'pro');

    const pinBlocked = await J('PUT', `/api/events/${ev1.id}/proofing`, { pin: '1234' });
    assert.equal(pinBlocked.r.status, 403);
    assert.equal(pinBlocked.j.requiredPlan, 'studio');

    // Upload 1 photo + select it in proofing -> check Lightroom export locked on Free
    const upRes = await fetch(`${B}/api/events/${ev1.id}/photos`, {
      method: 'POST',
      headers: H({ 'Content-Type': 'application/octet-stream', 'X-Filename': 'DSC001.jpg' }),
      body: await require('sharp')({create:{width:320,height:240,channels:3,background:'#dadada'}}).jpeg().toBuffer()
    });
    assert.equal(upRes.status, 201);
    const photo1 = (await upRes.json()).photo;
    const source=Buffer.from(await (await fetch(B+'/api/photos/'+photo1.id+'/file',{headers:H()})).arrayBuffer());
    await fetch(`${B}/api/proof/${ev1.proofing.token}/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'vowlens' },
      body: JSON.stringify({ selectedIds: [photo1.id] })
    });
    const freeExp = await J('GET', `/api/events/${ev1.id}/proofing/export`);
    assert.equal(freeExp.j.lightroomLocked, true);
    assert.equal(freeExp.j.csv, '');
    assert.equal((await J('GET', `/api/events/${ev1.id}/proofing/zip`)).r.status, 403);
    console.log('  ok  Free tier strictly enforces 1-event, 1-token, watermark, social card, PIN & Lightroom gates');

    // Upgrade to PRO via Razorpay Checkout flow
    const proReq={plan:'pro',cycle:'monthly',name:'Studio Alpha',email:'owner@studio.test'};
    const simultaneous=await Promise.all([J('POST','/api/billing/subscribe',proReq),J('POST','/api/billing/subscribe',proReq)]);
    assert.deepEqual(simultaneous.map(x=>x.r.status).sort(),[200,409]);assert.equal(subCounter,1);
    const subPro=simultaneous.find(x=>x.r.status===200);
    assert.equal((await J('POST','/api/billing/subscribe',proReq)).j.subscriptionId,subPro.j.subscriptionId);
    assert.equal((await J('POST','/api/billing/subscribe',{...proReq,cycle:'annual'})).r.status,409);
    assert.equal((await J('POST','/api/billing/subscribe',{...proReq,couponCode:'OTHER'})).r.status,409);
    assert.equal(subCounter,1);
    console.log('  ok  Concurrent checkout, mismatched billing cycle/coupon and repeated click cannot create duplicate subscriptions');
    assert.equal(subPro.r.status, 200);
    assert.equal(subPro.j.keyId, RZP_KEY);
    assert.ok(subPro.j.subscriptionId.startsWith('sub_test_'));

    const badVerify = await J('POST', '/api/billing/verify', {
      razorpay_payment_id: 'pay_pro_1',
      razorpay_subscription_id: subPro.j.subscriptionId,
      razorpay_signature: '0'.repeat(64)
    });
    assert.equal(badVerify.r.status, 400);

    const proSig = crypto.createHmac('sha256', RZP_SECRET).update(`pay_pro_1|${subPro.j.subscriptionId}`).digest('hex');
    subsStore.get(subPro.j.subscriptionId).status = 'active';
    const okVerify = await J('POST', '/api/billing/verify', {
      razorpay_payment_id: 'pay_pro_1',
      razorpay_subscription_id: subPro.j.subscriptionId,
      razorpay_signature: proSig, plan:'studio', cycle:'annual'
    });
    assert.equal(okVerify.r.status, 200);
    assert.equal(okVerify.j.billing.plan, 'pro');
    assert.equal(okVerify.j.entitlements.features.watermark, true);
    const ownerCookie=cookie;
    const other=await J('POST','/api/auth/signup',{name:'Other studio',email:'other@studio.test',password:'strong-pass-word-2'});
    assert.equal(other.r.status,201);
    cookie=other.r.headers.get('set-cookie').split(';')[0];
    assert.equal((await J('GET','/api/billing/status')).j.plan,'free');
    assert.equal((await J('POST','/api/billing/verify',{razorpay_payment_id:'pay_pro_1',razorpay_subscription_id:subPro.j.subscriptionId,razorpay_signature:proSig})).r.status,403);
    assert.equal((await J('POST','/api/billing/cancel',{})).r.status,400);
    const ambiguousBefore=subCounter;loseNextSubscription=true;
    const ambiguousReq={...proReq,email:'other@studio.test'};
    assert.equal((await J('POST','/api/billing/subscribe',ambiguousReq)).r.status,502);
    const review=(await J('GET','/api/billing/status')).j.billing.checkoutReview;
    assert.equal(review.state,'attention');assert.ok(review.reference);
    const persisted=JSON.parse(fs.readFileSync(path.join(DATA,'db.json'),'utf8')).users.find(u=>u.email==='other@studio.test');
    assert.equal(persisted.billing.checkoutAttempt.id,review.reference);assert.equal(persisted.billing.checkoutAttempt.phase,'attention');
    assert.equal(subsStore.get('sub_test_'+(ambiguousBefore+1)).notes.checkout_attempt,review.reference);
    assert.equal((await J('POST','/api/billing/subscribe',ambiguousReq)).r.status,409);
    assert.equal((await J('POST','/api/billing/sync')).r.status,409);assert.equal(subCounter,ambiguousBefore+1);
    console.log('  ok  Provider created subscription but response lost: further checkout blocked with support reference');
    const recoveryUser=await J('POST','/api/auth/signup',{name:'Recovery studio',email:'recovery@studio.test',password:'strong-pass-word-3'});
    assert.equal(recoveryUser.r.status,201);cookie=recoveryUser.r.headers.get('set-cookie').split(';')[0];
    const recoverOrder=(await J('POST','/api/billing/subscribe',{plan:'pro',cycle:'monthly',name:'Other studio',email:'other@studio.test'})).j;
    assert.equal((await J('GET','/api/billing/status')).j.billing.pendingCheckoutCount,1);
    assert.equal((await J('POST','/api/billing/subscribe',{plan:'pro',cycle:'monthly',name:'Other studio',email:'other@studio.test'})).j.subscriptionId,recoverOrder.subscriptionId);
    const recoverRemote=subsStore.get(recoverOrder.subscriptionId);
    assert.equal((await J('POST','/api/billing/sync',{subscriptionId:subPro.j.subscriptionId})).j.billing.plan,'free');
    recoverRemote.status='active';recoverRemote.paid_count=0;
    assert.equal((await J('POST','/api/billing/sync')).j.billing.plan,'free');
    recoverRemote.paid_count=1;
    assert.equal((await J('POST','/api/billing/verify',{razorpay_payment_id:'pay_recover',razorpay_subscription_id:recoverOrder.subscriptionId,razorpay_signature:'0'.repeat(64)})).r.status,400);
    assert.equal((await J('POST','/api/billing/subscribe',{plan:'pro',cycle:'monthly',name:'Other studio',email:'other@studio.test'})).r.status,409);
    const originalPlan=recoverRemote.plan_id;recoverRemote.plan_id='plan_wrong';
    assert.equal((await J('POST','/api/billing/sync')).r.status,409);recoverRemote.plan_id=originalPlan;
    const recovered=await J('POST','/api/billing/sync');assert.equal(recovered.r.status,200);assert.equal(recovered.j.recovered,true);assert.equal(recovered.j.billing.plan,'pro');assert.equal(recovered.j.billing.subscriptionId,recoverOrder.subscriptionId);
    const recoveredAgain=await J('POST','/api/billing/sync');assert.equal(recoveredAgain.j.billing.currentEnd,recovered.j.billing.currentEnd);assert.equal(recoveredAgain.j.billing.history.filter(x=>x.event==='checkout_recovered').length,1);
    console.log('  ok  Lost checkout callback recovered only from an owned, matching, paid provider subscription; retry/replay safe');
    cookie=ownerCookie;
    const replay=await J('POST','/api/billing/verify',{razorpay_payment_id:'pay_pro_1',razorpay_subscription_id:subPro.j.subscriptionId,razorpay_signature:proSig});
    assert.equal(replay.r.status,200);
    assert.equal(replay.j.billing.currentEnd,subsStore.get(subPro.j.subscriptionId).current_end*1000);
    console.log('  ok  isolated studio subscriptions, checkout tampering & replay rejected or idempotent');


    // Pro features now unlock, while Studio-only features remain gated!
    const large=await J('POST', '/api/events', { name: 'Pro Event 2' });assert.equal(large.r.status,201);
    assert.equal((await J('POST', '/api/auth/tokens', { label: 'Cam 2' })).r.status, 201);
    assert.equal((await J('POST', '/api/auth/tokens', { label: 'Cam 3' })).r.status, 403); // Max 2 on Pro

    assert.equal((await J('PUT', `/api/events/${ev1.id}/guest`, { event: { watermark: true }, contact: { whatsapp: '+919999988888' } })).r.status, 200);
    const pubGuestPro = (await J('GET', `/api/e/${ev1.token}`)).j;
    assert.equal(pubGuestPro.watermark, true);
    assert.equal(pubGuestPro.whiteLabel, false);
    const descriptor=Array.from({length:128},(_,i)=>Math.sin(i)*.25);
    assert.equal((await J('POST','/api/photos/'+photo1.id+'/faces',{faces:[{d:descriptor}]})).r.status,200);
    const match=(await J('POST','/api/e/'+ev1.token+'/match',{d:descriptor,pageSize:1})).j;
    assert.equal(match.matchedTotal,1);
    const direct=await fetch(B+match.photos[0].full+'&dl=1');
    assert.equal(direct.status,200);const marked=Buffer.from(await direct.arrayBuffer());
    assert.notDeepEqual(marked,source);assert.equal((await require('sharp')(marked).metadata()).width,320);
    const z=await fetch(B+'/api/e/'+ev1.token+'/zip',{method:'POST',headers:H({'Content-Type':'application/json'}),body:JSON.stringify({k:match.k,ids:[photo1.id]})});
    assert.equal(z.status,200);const zip=Buffer.from(await z.arrayBuffer()),start=30+zip.readUInt16LE(26)+zip.readUInt16LE(28),central=zip.readUInt32LE(zip.length-6);
    assert.equal(zip.readUInt32LE(zip.length-22),0x06054b50);
    assert.notDeepEqual(zip.subarray(start,start+zip.readUInt32LE(central+24)),source);
    assert.equal((await require('sharp')(zip.subarray(start,start+zip.readUInt32LE(central+24))).metadata()).width,320);
    const backup=await fetch(B+'/api/events/'+ev1.id+'/backup',{method:'POST',headers:H({'Content-Type':'application/json'}),body:JSON.stringify({ids:[photo1.id]})});
    assert.equal(backup.status,200);const bz=Buffer.from(await backup.arrayBuffer());assert.deepEqual(bz.subarray(30+bz.readUInt16LE(26)+bz.readUInt16LE(28),30+bz.readUInt16LE(26)+bz.readUInt16LE(28)+source.length),source);
    const sharp=require('sharp'),wm=require('../photo-watermark');
    const rgba=Buffer.alloc(160*80*4,255);for(let y=0;y<80;y++)for(let x=0;x<80;x++)rgba[(y*160+x)*4+3]=0;
    const logoInput='data:image/png;base64,'+(await sharp(rgba,{raw:{width:160,height:80,channels:4}}).png().toBuffer()).toString('base64');
    assert.equal((await J('PUT','/api/branding/watermark',{logo:'data:image/svg+xml;base64,AAAA'})).r.status,400);assert.equal((await J('PUT','/api/branding/watermark',{logo:'data:image/png;base64,AAAA'})).r.status,400);
    const invisible='data:image/png;base64,'+(await sharp({create:{width:64,height:64,channels:4,background:{r:0,g:0,b:0,alpha:0}}}).png().toBuffer()).toString('base64');assert.equal((await J('PUT','/api/branding/watermark',{logo:invisible})).r.status,400);
    const uploaded=await J('PUT','/api/branding/watermark',{logo:logoInput});assert.equal(uploaded.r.status,200);const mark=uploaded.j.logo;assert.match(mark,/^data:image\/webp;base64,/);assert.equal(uploaded.j.widthPercent,10);assert.equal(uploaded.j.opacityPercent,50);assert.equal(uploaded.j.position,'bottom-left');assert.equal((await J('GET','/api/branding/watermark')).j.logo,mark);assert.ok(!JSON.stringify((await J('GET','/api/e/'+ev1.token)).j).includes(mark));
    for(const [w,h] of [[1000,800],[800,1000]]){const input=await sharp({create:{width:w,height:h,channels:3,background:'#000'}}).jpeg().toBuffer();for(const maxDimension of [0,480]){const result=await wm.render(input,'logo:'+mark,{maxDimension});const {data,info}=await sharp(result).raw().toBuffer({resolveWithObject:true});const width=info.width,height=info.height,margin=Math.round(Math.min(width,height)*.02),lw=Math.round(width*.10),lh=Math.round(lw/2),top=height-margin-lh;const pixel=(x,y)=>data[(y*width+x)*info.channels];assert.ok(pixel(margin+Math.floor(lw*.75),top+Math.floor(lh*.5))>=110&&pixel(margin+Math.floor(lw*.75),top+Math.floor(lh*.5))<=145,'50% alpha');assert.ok(pixel(margin+Math.floor(lw*.25),top+Math.floor(lh*.5))<12,'transparency preserved');assert.ok(pixel(margin+lw+8,top+Math.floor(lh*.5))<12,'logo limited to 10% width');assert.ok(pixel(width-20,height-20)<12,'bottom-right untouched');}}
    const markedLogo=async url=>{const r=await fetch(B+url);assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'private, no-store');return Buffer.from(await r.arrayBuffer())};
    const directLogo=await markedLogo(match.photos[0].full+'&dl=1');assert.deepEqual(directLogo,await wm.render(source,'logo:'+mark));const thumbLogo=await markedLogo(match.photos[0].thumb);assert.deepEqual(thumbLogo,await wm.render(source,'logo:'+mark,{maxDimension:480}));const webLogo=await markedLogo(match.photos[0].view);assert.deepEqual(webLogo,await wm.render(source,'logo:'+mark,{maxDimension:1600}));
    const zLogo=await fetch(B+'/api/e/'+ev1.token+'/zip',{method:'POST',headers:H({'Content-Type':'application/json'}),body:JSON.stringify({k:match.k,ids:[photo1.id]})});assert.equal(zLogo.status,200);const zl=Buffer.from(await zLogo.arrayBuffer()),zls=30+zl.readUInt16LE(26)+zl.readUInt16LE(28),zlc=zl.readUInt32LE(zl.length-6);assert.deepEqual(zl.subarray(zls,zls+zl.readUInt32LE(zlc+24)),directLogo);
    cookie=other.r.headers.get('set-cookie').split(';')[0];assert.equal((await J('GET','/api/branding/watermark')).r.status,403);assert.equal((await J('PUT','/api/branding/watermark',{logo:''})).r.status,403);cookie=ownerCookie;
    assert.equal((await J('PUT','/api/branding/watermark',{logo:''})).j.logo,'');assert.notDeepEqual(await markedLogo(match.photos[0].full+'&dl=1'),directLogo);assert.equal((await J('PUT','/api/branding/watermark',{logo:logoInput})).r.status,200);
    console.log('  ok  Studio logo: fixed 10% bottom-left placement and 50% alpha, transparent pixels, original aspect ratio, guest thumbnails/web/direct/ZIP, removal and plan isolation');
    const usage=await J('GET','/api/storage/usage');assert.equal(usage.j.originalBytes,source.length);assert.equal(usage.j.photos,1);
    cookie=other.r.headers.get('set-cookie').split(';')[0];assert.equal((await J('POST','/api/events/'+ev1.id+'/backup',{ids:[photo1.id]})).r.status,404);assert.equal((await J('GET','/api/storage/usage')).j.originalBytes,0);cookie=ownerCookie;
    console.log('  ok  Required watermark baked into direct and ZIP JPEGs; original studio backup and cross-tenant denial');
    assert.equal(pubGuestPro.contact.whatsapp, '+919999988888');
    assert.equal((await J('PUT', `/api/events/${ev1.id}/guest`, { contact: { website: 'javascript:alert(1)' } })).r.status, 400);
    assert.equal((await J('PUT', `/api/events/${ev1.id}/guest`, { contact: { website: 'https://example.com' } })).r.status, 200);

    const proExp = await J('GET', `/api/events/${ev1.id}/proofing/export`);
    assert.equal(proExp.j.lightroomLocked, false);
    assert.match(proExp.j.lightroomQuery, /DSC001/);
    assert.equal((await J('GET', `/api/events/${ev1.id}/proofing/zip`)).r.status, 200);
    // Use a paid fixture so the Free photo entitlement remains unchanged.
    const largeId=large.j.event.id,largeToken=large.j.event.token;
    await J('PATCH','/api/events/'+largeId,{status:'Live'});
    const largeIds=[];
    for(let i=0;i<305;i++){
      const response=await fetch(B+'/api/events/'+largeId+'/photos',{method:'POST',headers:H({'Content-Type':'application/octet-stream','X-Filename':'pagination-'+i+'.jpg'}),body:jpeg('pagination-'+i)});
      assert.equal(response.status,201);const {photo}=await response.json();largeIds.push(photo.id);
      assert.equal((await J('POST','/api/photos/'+photo.id+'/faces',{faces:[{d:descriptor}]})).r.status,200);
    }
    const first=(await J('POST','/api/e/'+largeToken+'/match',{d:descriptor,pageSize:48})).j;
    assert.equal(first.matchedTotal,305);assert.equal(first.photos.length,48);
    const seen=first.photos.map(p=>p.id);let offset=first.nextOffset;
    while(offset!==null){const result=await J('POST','/api/e/'+largeToken+'/page',{k:first.k,offset,pageSize:48});assert.equal(result.r.status,200);seen.push(...result.j.photos.map(p=>p.id));offset=result.j.nextOffset;}
    assert.equal(new Set(seen).size,305);assert.deepEqual(new Set(seen),new Set(largeIds));
    assert.equal((await J('POST','/api/e/'+ev1.token+'/page',{k:first.k,offset:0})).r.status,403);
    await J('PATCH','/api/photos/'+largeIds[304],{priv:true});
    const after=(await J('POST','/api/e/'+largeToken+'/page',{k:first.k,offset:300,pageSize:48})).j;
    assert.ok(!after.photos.some(p=>p.id===largeIds[304]));
    console.log('  ok  305 matching photos paginated with no truncation; wrong-event ticket and newly private photo rejected');

    // Studio gates must still reject on Pro!
    assert.equal((await J('PUT', `/api/events/${ev1.id}/proofing`, { pin: '5678' })).r.status, 403);
    assert.equal((await J('PUT', `/api/events/${ev1.id}/guest`, { event: { whiteLabel: true } })).r.status, 403);
    console.log('  ok  Pro plan unlocks four active events, 2nd token, watermark, WhatsApp & Lightroom while gating Studio features');

    // Upgrade to STUDIO via Razorpay Checkout flow
    const subStudio = await J('POST', '/api/billing/subscribe', { plan: 'studio', cycle: 'annual', name: 'Studio Alpha', email: 'owner@studio.test' });
    assert.equal(subStudio.r.status, 200);
    const stSig = crypto.createHmac('sha256', RZP_SECRET).update(`pay_st_1|${subStudio.j.subscriptionId}`).digest('hex');
    subsStore.get(subStudio.j.subscriptionId).status = 'active';
    const stVerify = await J('POST', '/api/billing/verify', {
      razorpay_payment_id: 'pay_st_1',
      razorpay_subscription_id: subStudio.j.subscriptionId,
      razorpay_signature: stSig
    });
    assert.equal(stVerify.r.status, 200);
    assert.equal(stVerify.j.billing.plan, 'studio');
    assert.ok(cancelledSubs.includes(subPro.j.subscriptionId), 'Previous Pro subscription must be cancelled cleanly on Studio upgrade');

    // Studio features unlock
    assert.equal((await J('POST', '/api/auth/tokens', { label: 'Cam 3' })).r.status, 201);
    assert.equal((await J('PUT', `/api/events/${ev1.id}/proofing`, { pin: '5678' })).r.status, 200);
    assert.equal((await J('PUT', `/api/events/${ev1.id}/guest`, { event: { whiteLabel: true } })).r.status, 200);
    assert.equal((await J('GET', `/api/e/${ev1.token}`)).j.whiteLabel, true);
    const pfPinCheck = (await J('GET', `/api/proof/${ev1.proofing.token}`)).j;
    assert.equal(pfPinCheck.pinRequired, true);
    const pfUnlocked = (await J('GET', `/api/proof/${ev1.proofing.token}?pin=5678`)).j;
    assert.equal(pfUnlocked.pinRequired, false);
    assert.equal(pfUnlocked.whiteLabel, true);
    assert.ok(pfUnlocked.access);assert.ok(pfUnlocked.photos.length);
    assert.ok(pfUnlocked.photos.every(p=>!p.thumb.includes('pin=')&&!p.view.includes('pin=')));
    const proofPath='/api/proof/'+ev1.proofing.token;
    assert.equal((await J('GET',proofPath+'/p/'+photo1.id+'?pin=5678')).r.status,403);
    const proofLogo=await fetch(B+pfUnlocked.photos[0].thumb);assert.equal(proofLogo.status,200);assert.deepEqual(Buffer.from(await proofLogo.arrayBuffer()),await wm.render(source,'logo:'+mark,{maxDimension:480}));
    assert.equal((await J('GET',proofPath+'?access='+encodeURIComponent(pfUnlocked.access))).j.pinRequired,false);
    assert.equal((await J('PUT','/api/events/'+ev1.id+'/proofing',{pin:'6789'})).r.status,200);
    assert.equal((await fetch(B+pfUnlocked.photos[0].thumb)).status,403);
    for(let i=0;i<9;i++)assert.equal((await J('GET',proofPath+'?pin=wrong')).j.pinRequired,true);
    assert.equal((await J('GET',proofPath+'?pin=6789')).r.status,429);
    console.log('  ok  Proof PIN not exposed in photo URLs; grants revoked when PIN changes; attempts throttled even for correct PIN after limit.');

    console.log('  ok  Studio plan unlocks PIN proofing, white-label portal & multi-photographer tokens');

    // Provider renewal is stopped now, paid access is retained until its verified boundary.
    const paidBoundary=(await J('GET','/api/billing/status')).j.billing.currentEnd;
    refuseNextCancelConfirmation=true;
    const cannotConfirm=await J('POST','/api/billing/cancel',{immediate:false});
    assert.equal(cannotConfirm.r.status,502);
    const uncertain=(await J('GET','/api/billing/status')).j.billing;
    assert.equal(uncertain.status,'active');assert.equal(uncertain.cancellationRequest.state,'review');assert.equal(uncertain.currentEnd,paidBoundary);
    const canRes = await J('POST', '/api/billing/cancel', { immediate: false });
    assert.equal(canRes.r.status, 200);
    assert.equal(canRes.j.billing.cancelAtCycleEnd, true);
    assert.equal(canRes.j.billing.plan, 'studio');
    assert.equal(canRes.j.billing.cancellationRequest.state,'confirmed');
    assert.equal(canRes.j.billing.currentEnd,paidBoundary);
    assert.equal(subsStore.get(subStudio.j.subscriptionId).status,'cancelled');
    const requestsBefore=cancelledSubs.length;
    const canRefresh=await J('POST','/api/billing/sync');assert.equal(canRefresh.r.status,200);
    assert.equal(canRefresh.j.billing.status,'cancelled');assert.equal(canRefresh.j.billing.cancelAtCycleEnd,true);
    assert.equal(canRefresh.j.billing.currentEnd,canRes.j.billing.currentEnd);assert.equal(canRefresh.j.billing.plan,'studio');
    assert.equal((await J('POST','/api/billing/cancel',{immediate:false})).r.status,200);assert.equal(cancelledSubs.length,requestsBefore);
    console.log('  ok  Unconfirmed cancellations are retryable; confirmed renewal cancellation preserves the paid boundary and is idempotent');

    const badWh = await fetch(`${B}/api/billing/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': 'deadbeef' },
      body: JSON.stringify({ event: 'subscription.halted' })
    });
    assert.equal(badWh.status, 401);

    const haltPayload = JSON.stringify({
      event: 'subscription.halted',
      payload: { subscription: { entity: { id: subStudio.j.subscriptionId, status: 'halted', notes: { tier: 'studio', cycle: 'annual' } } } }
    });
    const haltSig = crypto.createHmac('sha256', RZP_SECRET).update(haltPayload).digest('hex');
    const okWh = await fetch(`${B}/api/billing/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': haltSig },
      body: haltPayload
    });
    assert.equal(okWh.status, 200);
    const postHaltStatus = (await J('GET', '/api/billing/status')).j;
    assert.equal(postHaltStatus.plan, 'studio');
    assert.equal(postHaltStatus.billing.currentEnd,paidBoundary);
    assert.equal((await J('PUT', `/api/events/${ev1.id}/proofing`, { pin: '9999' })).r.status, 200);
    console.log('  ok  Signed Razorpay webhook cannot overwrite confirmed paid access before expiry');
  } finally {
    srv.kill();
    mockRzp.close();
    if(!offline) fs.rmSync(DATA, { recursive: true, force: true });
  }
  console.log('\nAll Razorpay billing & entitlement tests passed!');
  if(offline)process.exit(0);
})().catch(e=>{console.error(e);process.exit(1)});
