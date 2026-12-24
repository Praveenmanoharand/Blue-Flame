'use strict';
// Non-destructive scheduler check. It never calls the cleanup endpoint.
const base=process.argv[2];
const secret=process.env.RETENTION_JOB_SECRET||process.env.CRON_SECRET||'';
(async()=>{
  if(!base||Buffer.byteLength(secret)<16)throw new Error('Usage: set RETENTION_JOB_SECRET, then npm run retention:status -- https://your-site');
  const target=new URL(base);
  if(target.username||target.password||target.search||target.hash||!(target.protocol==='https:'||(['localhost','127.0.0.1'].includes(target.hostname)&&target.protocol==='http:')))throw new Error('Use your trusted HTTPS PicCatchy site URL (HTTP only for localhost).');
  const url=new URL('/api/jobs/retention/status',target);
  const response=await fetch(url,{headers:{Authorization:'Bearer '+secret},redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw new Error('Status request returned HTTP '+response.status+' (check deployment and scheduler secret).');
  const body=await response.json();
  if(!body.ok||!body.hosted||!body.local)throw new Error('Invalid status response; confirm PicCatchy deployment.');
  console.log(JSON.stringify({notificationChannel:body.notificationChannel,hosted:body.hosted,local:body.local},null,2));
  if(body.hosted.state!=='healthy')process.exitCode=2;
})().catch(err=>{console.error('Retention status:',err.message);process.exitCode=1;});
