'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'../public/blueflame-admin.html'),'utf8');
const code=html.slice(html.indexOf('async function loadBilling(silent)'),html.indexOf('function handlePlanErr('));
const modal=html.slice(html.indexOf('if($("pl_go"))$("pl_go").onclick='),html.indexOf('async function renderBilling('));
const order={keyId:'rzp_test_fake',subscriptionId:'sub_owned',plan:'pro',planName:'Pro',prefill:{name:'Test studio',email:'test@example.test'}};
const active={ok:true,billing:{plan:'pro',status:'active',subscriptionId:'sub_owned'},entitlements:{plan:'pro',features:{watermark:true},effectiveMaxUploadBytes:10000000}};
const free={ok:true,billing:{plan:'free'},entitlements:{plan:'free',features:{watermark:false}}};
function fixture({verify=active,sync=[free],action='success',stale=false}={}){
 const calls=[],nodes=new Map(),renders=[],messages=[];
 const $=id=>{if(!nodes.has(id))nodes.set(id,{value:'',textContent:'',innerHTML:'',insertAdjacentHTML(_,html){this.innerHTML+=html},hidden:true,removeAttribute(){},setAttribute(){},focus(){},querySelectorAll(){return []},classList:{remove(){calls.push('close')},toggle(){}}});return nodes.get(id)};
 let si=0,ctx;
 class Checkout{constructor(opt){this.opt=opt;}on(_,cb){this.failed=cb}open(){queueMicrotask(()=>{if(stale)ctx.sessionEpoch++;if(action==='dismiss')this.opt.modal.ondismiss();else if(action==='fail'){this.failed({error:{description:'Declined'}});this.opt.modal.ondismiss();}else{this.opt.handler({razorpay_payment_id:'pay_fake',razorpay_subscription_id:'sub_owned',razorpay_signature:'sig'});this.opt.modal.ondismiss();}})}}
 ctx=vm.createContext({$,BACK:true,authed:true,sessionEpoch:1,billingReadVersion:0,BILLING:{plan:'free',billing:free.billing,features:{watermark:false},usage:{activeEvents:0}},HEALTH:{},couponQuote:null,cur:'/app/billing',document:{body:{dataset:{r:'app'}}},applyPlanUI:()=>calls.push('apply'),renderBilling:refresh=>renders.push(refresh),toast:m=>messages.push(m),route:()=>calls.push('route'),withBusy:(_,__,fn)=>Promise.resolve().then(fn),loadRazorpay:async()=>Checkout,setTimeout:fn=>{queueMicrotask(fn);return 1},api:async(method,path)=>{calls.push(path);if(path.endsWith('/subscribe'))return order;if(path.endsWith('/verify')){if(verify instanceof Error)throw verify;return verify;}if(path.endsWith('/sync')){const r=sync[Math.min(si++,sync.length-1)];if(r instanceof Error)throw r;return r;}throw Error('Unexpected GET');}});
 vm.runInContext(code+'\n'+modal,ctx);
 $('pl_nm').value='Test studio';$('pl_em').value='test@example.test';$('pl_sel').value='pro';$('pl_cyc').value='monthly';$('pl_coupon').value='';
 return {ctx,calls,nodes,renders,messages,$,run:()=>vm.runInContext('startRazorpaySub({plan:"pro",cycle:"monthly",name:"Test studio",email:"test@example.test"})',ctx),click:async()=>{$('pl_go').onclick();await new Promise(r=>setImmediate(r));}};
}
(async()=>{
 let f=fixture();const result=await f.run();assert.equal(result.billing.plan,'pro');assert.equal(f.ctx.BILLING.plan,'pro');assert.deepEqual(f.calls.filter(x=>x.endsWith('/sync')),[]);
 f=fixture();await f.click();assert.deepEqual(f.renders,[false]);assert.match(f.$('pl_ok').textContent,/Subscription active/);assert.ok(f.calls.includes('close'));assert.equal(f.ctx.HEALTH.plan,'pro');
 f=fixture({verify:new Error('Not active yet'),sync:[free,active]});await f.click();assert.equal(f.ctx.BILLING.plan,'pro');assert.deepEqual(f.renders,[false]);assert.equal(f.calls.filter(x=>x.endsWith('/sync')).length,2);assert.equal(f.calls.filter(x=>x.endsWith('/subscribe')).length,1);
 f=fixture({action:'dismiss',sync:[free,active]});await f.click();assert.equal(f.ctx.BILLING.plan,'pro');assert.deepEqual(f.renders,[false]);
 f=fixture({verify:new Error('Pending'),sync:[free]});await f.click();assert.equal(f.ctx.BILLING.plan,'free');assert.equal(f.calls.filter(x=>x.endsWith('/sync')).length,4);assert.match(f.$('pl_err').textContent,/Do not pay again/);assert.equal(f.$('pl_ok').hidden,true);
 f=fixture({action:'fail',sync:[free]});await f.click();assert.equal(f.ctx.BILLING.plan,'free');assert.match(f.$('pl_err').textContent,/Declined/);
 f=fixture({action:'dismiss',sync:[{...active,billing:{...active.billing,subscriptionId:'sub_other'}}]});await f.click();assert.equal(f.ctx.BILLING.plan,'free');assert.deepEqual(f.renders,[]);
 f=fixture({stale:true});await f.click();assert.equal(f.ctx.BILLING.plan,'free');assert.deepEqual(f.renders,[]);assert.equal(f.calls.filter(x=>x.endsWith('/sync')).length,0);
 f=fixture();await f.run();Object.assign(f.ctx,{planKey:()=>f.ctx.BILLING.plan,events:[],esc:v=>String(v),abCycle:'monthly',formatGrowthMoney:v=>String(v)});
 const render=html.slice(html.indexOf('async function renderBilling('),html.indexOf('/* ===== auth ===== */'));
 f.ctx.BILLING.features={maxActiveEvents:4,maxPhotosPerEvent:2000,maxUploaderTokens:2,maxUploadBytes:10000000};f.ctx.BILLING.usage={activeEvents:0,tokens:0};
 vm.runInContext(render,f.ctx);await vm.runInContext('renderBilling(false)',f.ctx);
 assert.match(f.$('bill_summary').innerHTML,/Active Plan: Pro/);assert.match(f.$('bill_summary').innerHTML,/2000/);assert.match(f.$('bill_cards').innerHTML,/Current Plan/);assert.equal(f.calls.filter(x=>x.endsWith('/status')).length,0);
 f.ctx.BILLING.billing={...active.billing,status:'cancelled',currentEnd:Date.now()+86400000,cancelAtCycleEnd:true,cancellationRequest:{state:'review'}};await vm.runInContext('renderBilling(false)',f.ctx);
 assert.match(f.$('bill_summary').innerHTML,/CANCELLATION PENDING/);assert.match(f.$('bill_summary').innerHTML,/Retry cancellation/);assert.match(f.$('bill_summary').innerHTML,/Paid access until/);
 f.ctx.BILLING.billing.cancellationRequest.state='confirmed';await vm.runInContext('renderBilling(false)',f.ctx);assert.match(f.$('bill_summary').innerHTML,/CANCELLED/);assert.match(f.$('bill_summary').innerHTML,/Ends on/);assert.doesNotMatch(f.$('bill_summary').innerHTML,/Retry cancellation/);
 f.ctx.BILLING.quota={enabled:true,renewsAt:Date.now()+86400000,base:{events:20,photos:40000,bytes:400e9},used:{events:18,photos:10000,bytes:10e9},available:{events:4,photos:30000,bytes:390e9},extra:{events:2,photos:0,bytes:0},reserved:{events:0,photos:0,bytes:0}};f.ctx.BILLING.addOns=[{id:'pro-mini',name:'Pro Mini',amount:9900,events:2,photos:4000,bytes:40e9}];await vm.runInContext('renderBilling(false)',f.ctx);assert.equal(f.$('bill_quota').hidden,false);assert.match(f.$('bill_quota').innerHTML,/Monthly usage/);assert.match(f.$('bill_quota').innerHTML,/Approaching your monthly allowance/);assert.match(f.$('bill_quota').innerHTML,/Pro Mini/);assert.match(f.$('bill_quota').innerHTML,/Buy add-on/);f.ctx.BILLING.quota={enabled:false};await vm.runInContext('renderBilling(false)',f.ctx);assert.equal(f.$('bill_quota').hidden,true);
 console.log('PASS billing UI: callback result, immediate plan/card refresh, delayed provider recovery, dismissal recovery, failed/unconfirmed payment, wrong subscription, session change');
})().catch(e=>{console.error(e);process.exitCode=1});
