'use strict';
const DAY=86400000, HOUR=3600000;
const choices=cap=>[0.25,0.75,1].filter(d=>d===cap);
function create(days){return {days,startedAt:null,expiresAt:null,state:'pending',notices:[]};}
function start(r,cap,at){if(!r.startedAt){r.days=cap;r.startedAt=at;r.expiresAt=at+r.days*DAY;r.state='active';}return r;}
const expired=(e,at)=>!!(e?.retention&&(['cleaning','purged'].includes(e.retention.state)||(e.retention.expiresAt&&e.retention.expiresAt<=at)));
function view(e,at){const r=e.retention;if(!r)return {state:'legacy'};return {days:r.days,hours:r.days*24,startedAt:r.startedAt,expiresAt:r.expiresAt,state:r.state==='purged'?'purged':expired(e,at)?'expired':r.state,deleted:r.deleted||0};}
function notice(e,kind,at){const r=e.retention,id=e.id+'_'+r.expiresAt+'_'+kind;r.notices ||= [];if(r.notices.some(n=>n.id===id))return false;r.notices.push({id,kind,createdAt:at,expiresAt:r.expiresAt});return true;}
function due(e,at){const r=e.retention;if(!r?.expiresAt||r.state==='purged')return null;const left=expired(e,at)?0:r.expiresAt-at;return left<=0?'expired':left<=HOUR?'1h':left<=3*HOUR?'3h':r.days>1&&left<=DAY?'24h':r.days>1&&left<=3*DAY?'3d':null;}
module.exports={DAY,choices,create,start,expired,view,notice,due};
