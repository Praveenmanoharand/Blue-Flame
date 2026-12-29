'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {createTransport}=require('./offline-transport'),Q=require('../quota');
const folder=fs.mkdtempSync(path.join(os.tmpdir(),'piccatchy-quota-')),at=Date.now();
Object.assign(process.env,{DATA_DIR:folder,ADMIN_EMAIL:'quota@test.invalid',ADMIN_PASSWORD:'quota-password-123',PHOTO_STORAGE:'local',QUOTA_V3_ENABLED:'1',QUOTA_V3_START_AT:new Date(at-1000).toISOString(),QUOTA_V3_ADDONS_ENABLED:'1',RAZORPAY_KEY_ID:'rzp_test_mock',RAZORPAY_KEY_SECRET:'mock-api-secret',RAZORPAY_WEBHOOK_SECRET:'mock-wh-secret',RAZORPAY_API_BASE:'https://mock.invalid/v1'});
for(const k of ['DATABASE_URL','VERCEL','APP_MODE','S3_BUCKET'])delete process.env[k];
const free={},pro={billing:{currentStart:at,currentEnd:at+86400000}};
Q.consume(free,'free',at,{events:4,photos:999});assert.throws(()=>Q.consume(free,'free',at,{events:1}),{code:'MONTHLY_QUOTA_REACHED'});assert.throws(()=>Q.consume(free,'free',at,{photos:2}),{code:'MONTHLY_QUOTA_REACHED'});
Q.reserve(pro,'pro',at,'first',{photos:40000,bytes:400e9},at+1000);assert.throws(()=>Q.reserve(pro,'pro',at,'second',{photos:1},at+1000),{code:'MONTHLY_QUOTA_REACHED'});Q.consume(pro,'pro',at,{photos:40000,bytes:400e9},'first');assert.equal(Q.view(pro,'pro',at).available.photos,0);
assert.equal(Q.grant(pro,Q.PACKS['pro-mini'],'order_unit',at),true);assert.equal(Q.grant(pro,Q.PACKS['pro-mini'],'order_unit',at),false);Q.consume(pro,'pro',at,{photos:4000,bytes:40e9});assert.throws(()=>Q.consume(pro,'pro',at,{photos:1}),{code:'MONTHLY_QUOTA_REACHED'});
assert.equal(Q.view(pro,'studio',at).available.events,42);assert.equal(Q.view(pro,'free',at).extra.events,0);assert.equal(Q.view(pro,'pro',Q.view(pro,'pro',at).renewsAt).used.photos,0);
assert.equal(Q.enabled({billing:{subscriptionId:'sub_old',currentStart:at-10000,currentEnd:at+10000}},'pro',at),false);
assert.equal(Q.windowFor(Date.UTC(2024,0,31),Date.UTC(2024,1,29)).start,Date.UTC(2024,1,29));
let f=createTransport(require('../server').handle),cookie='';
async function req(method,url,b,status=200,headers={}){const r=await f('http://app.test'+url,{method,headers:{cookie,'x-requested-with':'blueflame','content-type':Buffer.isBuffer(b)?'application/octet-stream':'application/json',...headers},body:b===undefined?undefined:Buffer.isBuffer(b)?b:JSON.stringify(b)});assert.equal(r.status,status,method+' '+url+' '+await r.clone().text());return r;}
const jpeg=i=>Buffer.concat([Buffer.from([255,216,255,224]),Buffer.from('JFIF'+'x'.repeat(40)+i),Buffer.from([255,217])]);
(async()=>{cookie=(await req('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD})).headers.get('set-cookie').split(';')[0];
for(let i=0;i<4;i++){const e=(await (await req('POST','/api/events',{name:'Test '+i},201)).json()).event;await req('POST','/api/events/'+e.id+'/photos',jpeg(i),201);await req('POST','/api/events/'+e.id+'/photos',jpeg(i),409);await req('DELETE','/api/events/'+e.id);}
const denied=await (await req('POST','/api/events',{name:'Fifth'},403)).json();assert.equal(denied.code,'MONTHLY_QUOTA_REACHED');const q=(await (await req('GET','/api/billing/status')).json()).quota;assert.equal(q.used.events,4);assert.equal(q.used.photos,4);assert.equal(q.available.events,0);
const notices=(await (await req('GET','/api/notifications/retention')).json()).notifications.filter(n=>n.kind==='quota');assert.ok(notices.length>=2);await req('POST','/api/notifications/retention/read',{id:notices[0].id});await req('POST','/api/notifications/retention/dismiss',{id:notices[0].id});assert.ok(!(await (await req('GET','/api/notifications/retention')).json()).notifications.some(n=>n.id===notices[0].id));
await req('POST','/api/billing/addons/order',{pack:'pro-mini'},403);
console.log('PASS quota unit and real local route: event/delete quota, duplicate upload, reservation, expiry, credits, grandfathering, free checkout denial');

const paidFolder=fs.mkdtempSync(path.join(os.tmpdir(),'piccatchy-addon-'));process.env.DATA_DIR=paidFolder;fs.writeFileSync(path.join(paidFolder,'db.json'),JSON.stringify({billing:{plan:'pro',status:'active',cycle:'monthly',currentStart:at,currentEnd:at+86400000}}));
delete require.cache[require.resolve('../server')];f=createTransport(require('../server').handle);cookie='';
let orders=0,remote,payment;global.fetch=async(url,options)=>{
 const p=new URL(url).pathname;if(p==='/v1/orders'&&options.method==='POST'){orders++;remote={...JSON.parse(options.body),id:'order_addon'+orders,status:'created'};return new Response(JSON.stringify(remote));}
 if(p==='/v1/orders/'+remote?.id)return new Response(JSON.stringify(remote));
 if(p==='/v1/payments/'+payment?.id)return new Response(JSON.stringify(payment));
 throw Error('Unexpected provider request '+p);
};
cookie=(await req('POST','/api/auth/login',{email:process.env.ADMIN_EMAIL,password:process.env.ADMIN_PASSWORD})).headers.get('set-cookie').split(';')[0];
const order=await (await req('POST','/api/billing/addons/order',{pack:'pro-mini'})).json();assert.equal(order.amount,9900);
assert.equal((await (await req('POST','/api/billing/addons/order',{pack:'pro-mini'})).json()).orderId,order.orderId);assert.equal(orders,1);
await req('POST','/api/billing/addons/order',{pack:'studio-boost'},403);
const payload={razorpay_order_id:order.orderId,razorpay_payment_id:'pay_addon1',razorpay_signature:crypto.createHmac('sha256',process.env.RAZORPAY_KEY_SECRET).update(order.orderId+'|pay_addon1').digest('hex')};
await req('POST','/api/billing/addons/verify',{...payload,razorpay_signature:'bad'},403);
remote.status='paid';payment={id:'pay_addon1',order_id:order.orderId,amount:100,currency:'INR',status:'captured',created_at:Math.floor(Date.now()/1000)};
await req('POST','/api/billing/addons/verify',payload,409);
payment.amount=9900;payment.status='authorized';await req('POST','/api/billing/addons/verify',payload,409);
payment.status='captured';await req('POST','/api/billing/addons/verify',payload);await req('POST','/api/billing/addons/verify',payload);
const raw=JSON.stringify({event:'payment.captured',payload:{payment:{entity:payment}}}),signature=crypto.createHmac('sha256',process.env.RAZORPAY_WEBHOOK_SECRET).update(raw).digest('hex');
const hook=await f('http://app.test/api/billing/webhook',{method:'POST',headers:{'content-type':'application/json','x-razorpay-signature':signature},body:raw});assert.equal(hook.status,200);
const data=await (await req('GET','/api/billing/status')).json();assert.equal(data.quota.extra.photos,4000);assert.equal(data.quota.extra.events,2);assert.equal(data.addOnOrders[0].state,'paid');
const old=cookie;cookie=(await req('POST','/api/auth/signup',{email:'other@test.invalid',name:'Other',password:'other-password-123'},201)).headers.get('set-cookie').split(';')[0];await req('POST','/api/billing/addons/verify',payload,403);cookie=old;
console.log('PASS Razorpay mocked add-on order, retry, wrong tier/signature/amount/status, callback and webhook idempotency, tenant isolation');
async function refundHook(id,amount,{status='processed',event='refund.processed',badSig=false}={}){
 const raw=JSON.stringify({event,payload:{refund:{entity:{id,amount,currency:'INR',status,payment_id:payment.id}},payment:{entity:payment}}});
 return f('http://app.test/api/billing/webhook',{method:'POST',headers:{'content-type':'application/json','x-razorpay-signature':badSig?'bad':crypto.createHmac('sha256',process.env.RAZORPAY_WEBHOOK_SECRET).update(raw).digest('hex')},body:raw});
}
const read=async()=> (await (await req('GET','/api/billing/status')).json());
const dedicatedSecret=process.env.RAZORPAY_WEBHOOK_SECRET;const noSecretBody=JSON.stringify({event:'refund.failed'});const apiSigned=crypto.createHmac('sha256',process.env.RAZORPAY_KEY_SECRET).update(noSecretBody).digest('hex');
delete process.env.RAZORPAY_WEBHOOK_SECRET;assert.equal((await read()).addOns.length,0);await req('POST','/api/billing/addons/order',{pack:'pro-mini'},403);
assert.equal((await f('http://app.test/api/billing/webhook',{method:'POST',headers:{'content-type':'application/json','x-razorpay-signature':apiSigned},body:noSecretBody})).status,503);
process.env.RAZORPAY_WEBHOOK_SECRET=dedicatedSecret;assert.equal((await f('http://app.test/api/billing/webhook',{method:'POST',headers:{'content-type':'application/json','x-razorpay-signature':apiSigned},body:noSecretBody})).status,401);
assert.ok((await read()).addOns.length>0);console.log('PASS dedicated webhook secret required; API key signature rejected; add-on sales fail closed without webhook configuration');
assert.equal((await refundHook('rfnd_partial1',4950,{badSig:true})).status,401);
assert.equal((await refundHook('rfnd_failed',4950,{status:'failed',event:'refund.failed'})).status,200);
assert.equal((await read()).quota.extra.photos,4000);
assert.equal((await refundHook('rfnd_partial1',4950)).status,200);
assert.equal((await refundHook('rfnd_partial1',4950)).status,200);
assert.equal((await read()).quota.extra.photos,2000);assert.equal((await read()).addOnOrders[0].state,'partially_refunded');
assert.equal((await refundHook('rfnd_invalid',5000)).status,409);
assert.equal((await refundHook('rfnd_partial2',4950)).status,200);
assert.equal((await read()).quota.extra.photos,0);assert.equal((await read()).addOnOrders[0].state,'refunded');
payment.status='refunded';payment.amount_refunded=9900;
assert.equal((await (await req('POST','/api/billing/addons/verify',payload)).json()).state,'refunded');
assert.equal((await read()).quota.extra.events,0);
const persisted=JSON.parse(fs.readFileSync(path.join(paidFolder,'db.json'),'utf8'));assert.equal(persisted.ownerControl.payments.pay_addon1.refundedPaise,9900);
const second=await (await req('POST','/api/billing/addons/order',{pack:'pro-mini'})).json();
remote.status='paid';payment={id:'pay_addon2',order_id:second.orderId,amount:9900,currency:'INR',status:'refunded',amount_refunded:9900,created_at:Math.floor(Date.now()/1000)};
assert.equal((await refundHook('rfnd_second1',4950)).status,200);assert.equal((await read()).quota.extra.photos,0,'unreconciled aggregate refund must suspend credits');
assert.equal((await refundHook('rfnd_second2',4950)).status,200);assert.equal((await read()).quota.extra.photos,0);
const replay={razorpay_order_id:second.orderId,razorpay_payment_id:payment.id,razorpay_signature:crypto.createHmac('sha256',process.env.RAZORPAY_KEY_SECRET).update(second.orderId+'|'+payment.id).digest('hex')};
await req('POST','/api/billing/addons/verify',replay);assert.equal((await read()).quota.extra.photos,0);
const credit={};Q.grant(credit,Q.PACKS['studio-max'],'order_big',at);Q.applyRefund(credit,Q.PACKS['studio-max'],'order_big',114950);assert.equal(credit.usageV3.credits[0].remaining.bytes,5e12);
console.log('PASS processed partial/full refunds, replay, failed/forged refund, over-refund, exact byte proration, gross and refund ledger separation');

})().catch(e=>{console.error(e);process.exitCode=1});

