'use strict';
// Run only on explicitly authorized persistent compute. Never on Vercel.
if(process.env.INDEX_WORKER_ENABLED!=='1'||!process.env.DATABASE_URL||process.env.VERCEL){
  console.error('Requires INDEX_WORKER_ENABLED=1 and a shared DATABASE_URL on a dedicated worker host. No work performed.');
  process.exit(2);
}
const {runIndexBatch,indexWorkerHeartbeat}=require('../server');
let stopped=false,lastHeartbeat=0;
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{stopped=true;});
async function main(){
  while(!stopped){
    let delay=5000;
    try{
      const result=await runIndexBatch({limit:Math.max(1,Math.min(8,Math.floor(Number(process.env.INDEX_BATCH_SIZE)||2)))});
      if(result.done||result.failed||Date.now()-lastHeartbeat>=60000){await indexWorkerHeartbeat(result);lastHeartbeat=Date.now();}
      delay=result.pending?1000:10000;
    }catch{console.error('[Index worker] Batch unavailable; retrying in 15 seconds');delay=15000;}
    if(!stopped)await new Promise(resolve=>setTimeout(resolve,delay));
  }
  process.exit(0);
}
main().catch(()=>{console.error('[Index worker] Stopped unexpectedly');process.exit(1);});
