'use strict';
// Calendar-month allowances anchored to the first eligible subscription cycle.
// Durable mutations must be serialized by the caller's catalog transaction.
const DAY=86400000, GB=1e9, dims=['events','photos','bytes'];
const LIMITS={free:{events:4,photos:1000,bytes:null},pro:{events:20,photos:40000,bytes:400*GB},studio:{events:40,photos:400000,bytes:10000*GB}};
const PACKS={};
for(const [tier,rows] of Object.entries({pro:[['mini','Pro Mini',99,2,4000,40],['boost','Pro Boost',199,5,10000,100],['plus','Pro Plus',349,10,20000,200],['power','Pro Power',599,20,40000,400]],studio:[['boost','Studio Boost',299,5,50000,1250],['boost-plus','Studio Boost Plus',599,10,100000,2500],['power','Studio Power',1199,20,200000,5000],['max','Studio Max',2299,40,400000,10000]]}))for(const [id,name,price,events,photos,gb]of rows)PACKS[tier+'-'+id]={id:tier+'-'+id,tier,name,amount:price*100,events,photos,bytes:gb*GB};
const zero=()=>({events:0,photos:0,bytes:0});
const rank={free:0,pro:1,studio:2};
function enabled(user,tier,at,env=process.env){
 if(!user||env.QUOTA_V3_ENABLED!=='1')return false;
 const cut=Date.parse(env.QUOTA_V3_START_AT||'');
 if(!Number.isFinite(cut)||at<cut)return false;
 // Existing paid commitments are grandfathered to the end of their paid term.
 const b=user.billing||{};
 return !(tier!=='free'&&b.currentEnd>at&&Number(b.currentStart||0)<cut&&b.subscriptionId);
}
function anniversary(anchor,i){const a=new Date(anchor), d=new Date(Date.UTC(a.getUTCFullYear(),a.getUTCMonth()+i,1,a.getUTCHours(),a.getUTCMinutes(),a.getUTCSeconds(),a.getUTCMilliseconds()));const last=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate();d.setUTCDate(Math.min(a.getUTCDate(),last));return +d;}
function windowFor(anchor,at){const a=new Date(anchor),t=new Date(at);let i=Math.max(0,(t.getUTCFullYear()-a.getUTCFullYear())*12+t.getUTCMonth()-a.getUTCMonth());while(i>0&&anniversary(anchor,i)>at)i--;while(anniversary(anchor,i+1)<=at)i++;return {start:anniversary(anchor,i),end:anniversary(anchor,i+1)};}
function state(user,at){
 if(!user.usageV3){const b=user.billing||{};const cut=Date.parse(process.env.QUOTA_V3_START_AT||'');const anchor=Math.min(at,Math.max(Number(b.currentStart)||at,Number.isFinite(cut)?cut:0));user.usageV3={anchor,used:zero(),periodStart:anchor,credits:[],reservations:{},orders:{}};}
 const q=user.usageV3,w=windowFor(q.anchor,at);
 if(q.periodStart!==w.start){q.used=zero();q.periodStart=w.start;q.notices=[];}
 for(const [id,r]of Object.entries(q.reservations))if(r.expiresAt<=at)delete q.reservations[id];
 return {q,w};
}
function credits(q,tier,at){return q.credits.filter(c=>!c.suspended&&c.expiresAt>at&&rank[tier]>=rank[c.tier]).sort((a,b)=>a.expiresAt-b.expiresAt);}
function view(user,tier,at){
 if(!enabled(user,tier,at))return {enabled:false};
 const copy={billing:user.billing,usageV3:user.usageV3?structuredClone(user.usageV3):undefined};const {q,w}=state(copy,at);const base=LIMITS[tier],available=zero(),reserved=zero(),extra=zero();
 for(const c of credits(q,tier,at))for(const d of dims)extra[d]+=c.remaining[d];
 for(const r of Object.values(q.reservations))for(const d of dims)reserved[d]+=r.cost[d]||0;
 for(const d of dims)available[d]=base[d]===null?null:Math.max(0,Math.max(0,base[d]-q.used[d])+extra[d]-reserved[d]);
 return {enabled:true,periodStart:w.start,renewsAt:w.end,base:{...base},used:{...q.used},extra,reserved,available,credits:credits(q,tier,at).map(c=>({pack:c.pack,expiresAt:c.expiresAt,remaining:{...c.remaining}}))};
}
function assertAvailable(user,tier,at,cost,except){
 if(!enabled(user,tier,at))return false;const {q}=state(user,at);const base=LIMITS[tier],cs=credits(q,tier,at);
 for(const d of dims){if(!Number.isSafeInteger(cost[d]||0)||(cost[d]||0)<0)throw Error('Invalid quota cost');if(base[d]===null)continue;const pending=Object.entries(q.reservations).reduce((sum,[id,r])=>sum+(id===except?0:r.cost[d]||0),0);const left=Math.max(0,base[d]-q.used[d])+cs.reduce((s,c)=>s+c.remaining[d],0)-pending;if((cost[d]||0)>0&&(cost[d]||0)>left){const e=Error('Monthly '+(d==='bytes'?'upload data':d)+' allowance reached. Existing galleries remain available.');e.code='MONTHLY_QUOTA_REACHED';e.dimension=d;throw e;}}
 return true;
}
function reserve(user,tier,at,id,cost,expiresAt){if(!assertAvailable(user,tier,at,cost,id))return;const {q}=state(user,at);q.reservations[id]={cost:{...zero(),...cost},expiresAt};}
function consume(user,tier,at,cost,id){if(!assertAvailable(user,tier,at,cost,id))return;const {q}=state(user,at),base=LIMITS[tier],cs=credits(q,tier,at);for(const d of dims){let need=cost[d]||0;if(base[d]===null){q.used[d]+=need;continue;}const take=Math.min(need,Math.max(0,base[d]-q.used[d]));q.used[d]+=take;need-=take;for(const c of cs){const n=Math.min(need,c.remaining[d]);c.remaining[d]-=n;need-=n;}if(need)throw Error('Quota transaction invariant');}if(id)delete q.reservations[id];q.notices ||= [];for(const d of dims){if(base[d]===null||!cost[d])continue;const threshold=[100,90,70].find(t=>q.used[d]*100>=t*base[d]);if(!threshold)continue;const noticeId="quota_"+q.periodStart+"_"+tier+"_"+d+"_"+threshold;if(!q.notices.some(n=>n.id===noticeId))q.notices.push({id:noticeId,kind:"quota",eventName:"Monthly allowance",message:threshold+"% of your base "+(d==="bytes"?"upload data":d)+" allowance used. Check Plan & Billing for remaining capacity.",createdAt:at,expiresAt:windowFor(q.anchor,at).end,readAt:null});}}
function grant(user,pack,id,at,paidAt=at){const {q}=state(user,at);if(q.credits.some(c=>c.id===id))return false;q.credits.push({id,pack:pack.id,tier:pack.tier,expiresAt:paidAt+30*DAY,remaining:{events:pack.events,photos:pack.photos,bytes:pack.bytes}});return true;}

function applyRefund(user,pack,id,total){
 const c=user.usageV3?.credits?.find(c=>c.id===id);
 if(!c||!Number.isSafeInteger(total)||total<0||total>pack.amount)throw Error('Invalid add-on refund credit');
 const old=c.refundedPaise||0;if(total<=old)return;
 c.refundOverage ||= zero();
 for(const d of dims){
  const kept=refund=>Number(BigInt(pack[d])*BigInt(pack.amount-refund)/BigInt(pack.amount));
  const reduction=kept(old)-kept(total);
  c.refundOverage[d]+=Math.max(0,reduction-c.remaining[d]);
  c.remaining[d]=Math.max(0,c.remaining[d]-reduction);
 }
 c.refundedPaise=total;
}

module.exports={LIMITS,PACKS,enabled,state,view,assertAvailable,reserve,consume,grant,applyRefund,windowFor};
