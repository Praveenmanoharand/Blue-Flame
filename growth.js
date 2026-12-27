'use strict';
const crypto=require('crypto'),billing=require('./billing');
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const codeOf=v=>String(v||'').trim().toUpperCase();
function state(db){return db.growth||(db.growth={coupons:[],claims:[]});}
function referralCode(db,u){if(!u.referralCode){do{u.referralCode=crypto.randomBytes(8).toString('hex').toUpperCase()}while(db.users.some(x=>x!==u&&x.referralCode===u.referralCode));}return u.referralCode;}
function attribute(db,u,raw){const code=codeOf(raw);if(!code)return;const ref=db.users.find(x=>x.referralCode===code&&!x.ownerSuspended&&x.id!==u.id);if(!ref)fail(400,'Referral link is invalid or no longer available. Remove the referral code to continue.');u.referredBy=ref.id;}
function paid(u,at){return !u.ownerSuspended&&!!u.billing?.subscriptionId&&['pro','studio'].includes(u.billing.plan)&&['active','resumed','cancelled'].includes(u.billing.status)&&u.billing.currentEnd>at;}
function referrals(db,uid,at){const list=db.users.filter(u=>u.referredBy===uid);return {signups:list.length,paid:list.filter(u=>paid(u,at)).length};}
function createCoupon(db,b,at){const code=codeOf(b.code),percent=Number(b.percent),max=Number(b.max),expires=Number(b.expires),tier=b.tier,cycle=b.cycle;
 if(!/^[A-Z0-9_-]{4,32}$/.test(code))fail(400,'Use a 4–32 character coupon code.');
 if(!Number.isInteger(percent)||percent<1||percent>90)fail(400,'Discount must be 1–90%.');
 if(!Number.isInteger(max)||max<1||max>10000)fail(400,'Usage limit must be 1–10000.');
 if(!Number.isSafeInteger(expires)||expires<=at||expires>at+366*86400000)fail(400,'Expiry must be within the next year.');
 if(!['pro','studio'].includes(tier)||!['monthly','annual'].includes(cycle))fail(400,'Choose an eligible paid plan and billing cycle.');
 const s=state(db);if(s.coupons.some(c=>c.code===code))fail(409,'Coupon code already exists.');if(s.coupons.length>=1000)fail(409,'Coupon catalog limit reached.');
 const c={code,percent,max,expires,tier,cycle,enabled:true,createdAt:at};s.coupons.push(c);return c;}
function quote(db,uid,raw,tier,cycle,at){const s=state(db),code=codeOf(raw),c=s.coupons.find(x=>x.code===code);
 if(!c||!c.enabled||c.expires<=at)fail(400,'Coupon is invalid, disabled or expired.');
 if(c.tier!==tier||c.cycle!==cycle)fail(400,'Coupon is not valid for the selected plan and billing cycle.');
 const existing=s.claims.find(x=>x.uid===uid&&x.code===code);
 if(existing?.status==='issued'&&existing.tier===tier&&existing.cycle===cycle){const user=db.users.find(x=>x.id===uid);if(user?.billing?.pending?.[existing.subscriptionId])return {code,tier,cycle,percent:c.percent,basePaise:existing.basePaise,amountPaise:existing.amountPaise,existing};}
 if(existing)fail(409,'This studio has already claimed this coupon. Contact support if checkout was interrupted.');
 if(s.claims.filter(x=>x.code===code).length>=c.max)fail(409,'Coupon usage limit reached.');
 const spec=billing.PLANS[tier],basePaise=cycle==='annual'?spec.annualPaise:spec.monthlyPaise;
 return {code,tier,cycle,percent:c.percent,basePaise,amountPaise:Math.round(basePaise*(100-c.percent)/100)};
}
function reserve(db,uid,b,at){const q=quote(db,uid,b.couponCode,b.tier,b.cycle,at);
 if(!Number.isInteger(b.couponAmountPaise)||b.couponAmountPaise!==q.amountPaise)fail(409,'Coupon price changed. Apply the coupon again.');
 if(q.existing)return {claim:q.existing,reused:true};
 const claim={...q,uid,status:'reserved',createdAt:at,id:crypto.randomUUID()};state(db).claims.push(claim);return {claim,reused:false};}
function activate(db,uid,id,at){const claim=state(db).claims.find(x=>x.uid===uid&&x.subscriptionId===id);if(claim&&!claim.activatedAt)claim.activatedAt=at;}
function overview(db,at){const s=state(db);const referred=db.users.filter(u=>u.referredBy);return {signups:referred.length,paid:referred.filter(u=>paid(u,at)).length,referrers:db.users.filter(u=>u.referralCode).length,coupons:s.coupons.map(c=>({...c,claimed:s.claims.filter(x=>x.code===c.code).length,issued:s.claims.filter(x=>x.code===c.code&&x.status==='issued').length,activated:s.claims.filter(x=>x.code===c.code&&x.activatedAt).length,attention:s.claims.filter(x=>x.code===c.code&&x.status!=='issued').length,review:s.claims.filter(x=>x.code===c.code&&x.status!=='issued').map(x=>({id:x.id,status:x.status,subscriptionId:x.subscriptionId||'',planId:x.planId||'',createdAt:x.createdAt}))}))};}
module.exports={state,referralCode,attribute,referrals,createCoupon,quote,reserve,activate,overview,codeOf};
