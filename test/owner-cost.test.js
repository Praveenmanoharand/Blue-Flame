'use strict';
const assert=require('node:assert/strict');
const model=require('../owner-cost'),owner=require('../owner-control');
const at=Date.UTC(2026,11,27),a=model.assumptions({OWNER_R2_MONTHLY_BUDGET_INR:'1000'});
assert.equal(model.price(1e12,a),166500);
assert.equal(model.price(250e9,a),41625);
assert.equal(model.assumptions({OWNER_R2_USD_PER_GB_MONTH:'NaN',OWNER_COST_INR_PER_USD:'-2'}).inrPerUsd,90);
assert.equal(model.price(1e12,model.assumptions({OWNER_R2_USD_PER_GB_MONTH:'0.015',OWNER_COST_INR_PER_USD:'100'})),150000);
const db={users:[{id:'a',email:'studio-a@example.test',billing:{cycle:'annual'}},{id:'b',email:'studio-b@example.test'},{id:'c',planOverride:'studio'}],events:[{id:'ea',ownerId:'a'},{id:'eb',ownerId:'b'},{id:'ec',ownerId:'c'}],photos:[
  {eid:'ea',storage:'s3',size:500e9,name:'private-file.jpg'},
  {eid:'ea',storage:'postgres',size:250e9},
  {eid:'ea',storage:'local',size:10e12},
  {eid:'eb',storage:'postgres',size:100e9},
  {eid:'eb',storage:'legacy',size:10e12},
  {eid:'ec',storage:'s3',size:250e9},
  {eid:'lost',storage:'s3',size:1e9},
]};
const get=()=>owner.summarize(db,{at,planFor:u=>u.id==='a'?'pro':u.id==='c'?'studio':'free',costAssumptions:a});
const d=get(),[first,second,third]=d.users;
assert.equal(first.cost.objectStoreMonthlyPaise,83250);
assert.equal(first.cost.migrationMonthlyPaise,124875);
assert.equal(first.cost.listPricePaise,119900);
assert.equal(first.cost.warning,true);
assert.equal(second.cost.objectStoreMonthlyPaise,0);
assert.equal(second.cost.migrationMonthlyPaise,16650);
assert.equal(second.cost.listPricePaise,null);
assert.equal(third.cost.listPricePaise,null);
assert.equal(third.cost.warning,true);
assert.equal(d.cost.objectStoreMonthlyPaise,125042);
assert.equal(d.cost.migrationMonthlyPaise,183317);
assert.equal(d.cost.budgetExceeded,true);
assert.equal(d.cost.highCostStudios,2);
assert.equal(d.cost.invoiceAvailable,false);
assert.equal(d.cost.historicalAvailable,false);
assert.equal(JSON.stringify(d).includes('private-file.jpg'),false);
assert.equal(JSON.stringify(d).includes('studio-a@example.test'),false);
db.photos.shift();
assert.equal(get().users[0].cost.objectStoreMonthlyPaise,0);
assert.equal(get().cost.budgetExceeded,false);
console.log('PASS R2 cost assumptions, GB conversion, per-studio isolation, annual plan benchmark, migration forecast, budget threshold and deletion response.');

const tigris=model.assumptions({S3_ENDPOINT:'https://t3.storage.dev'});assert.equal(tigris.provider,'Tigris');assert.equal(model.price(1e12,tigris),180000);assert.equal(tigris.freeTier.storageBytes,5e9);const tigrisSummary=owner.summarize(db,{at,costAssumptions:tigris});assert.equal(tigrisSummary.cost.catalogFreeTierRatio,50.2);assert.equal(tigrisSummary.cost.actualUsageAvailable,false);assert.equal(tigrisSummary.cost.invoiceAvailable,false);console.log('PASS Tigris published planning rate and catalog-only free-tier comparison');
