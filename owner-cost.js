'use strict';
// Planning model, not a cloud invoice. Decimal GB, original catalog bytes only.
const billing = require('./billing');
const DEFAULT_RATE = 0.0185; // Forward planning rate for new R2 Standard accounts in 2027.
const DEFAULT_FX = 90;
function positive(value, fallback, maximum) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= maximum ? n : fallback;
}
function assumptions(env = {}) {
  let host='';try{host=new URL(env.S3_ENDPOINT).hostname;}catch{}
  const tigris=host==='t3.storage.dev';
  return {
    provider: tigris?'Tigris':'R2 planning benchmark',
    usdPerGbMonth: positive(tigris?env.OWNER_TIGRIS_USD_PER_GB_MONTH:env.OWNER_R2_USD_PER_GB_MONTH, tigris?0.020:DEFAULT_RATE, 10),
    inrPerUsd: positive(env.OWNER_COST_INR_PER_USD, DEFAULT_FX, 1000),
    budgetPaise: Math.round(positive(env.OWNER_STORAGE_MONTHLY_BUDGET_INR??env.OWNER_R2_MONTHLY_BUDGET_INR, 0, 1e9) * 100),
    model: tigris?'Tigris Standard original-only monthly run rate':'R2 Standard original-only monthly run rate',
    freeTier: tigris?{storageBytes:5e9,classARequests:10000,classBRequests:100000,egressUsdPerGb:0}:null,
    bytesPerGb: 1e9,
  };
}
function price(bytes, a) {
  const raw = Math.max(0, Number.isFinite(bytes) ? bytes : 0) / a.bytesPerGb * a.usdPerGbMonth * a.inrPerUsd * 100;
  return Math.round(raw + Number.EPSILON * Math.max(1, raw));
}
function studioCost(u, providerBytes, a) {
  const s3Bytes = providerBytes.s3 || 0, postgresBytes = providerBytes.postgres || 0;
  const objectStoreMonthlyPaise = price(s3Bytes, a);
  const migrationMonthlyPaise = price(s3Bytes + postgresBytes, a);
  // List-price equivalent is a comparison benchmark, never recorded revenue.
  const p = billing.PLANS[u.plan];
  const listPricePaise = !p || u.planOverride || u.plan === 'free' ? null :
    Math.round(u.cycle === 'annual' ? p.annualPaise / 12 : p.monthlyPaise);
  const costSharePercent = listPricePaise > 0 ? Math.round(objectStoreMonthlyPaise / listPricePaise * 1000) / 10 : null;
  return {objectStoreBytes:s3Bytes, postgresBytes, localBytes:providerBytes.local||0,
    unknownBytes:providerBytes.unknown||0, objectStoreMonthlyPaise, migrationMonthlyPaise,
    listPricePaise, costSharePercent,
    warning: objectStoreMonthlyPaise > 0 && (listPricePaise === null || costSharePercent >= 50)};
}
function platformCost(storage, rows, a) {
  const objectStoreMonthlyPaise = price(storage.s3, a);
  return {...a, objectStoreMonthlyPaise, migrationMonthlyPaise:price(storage.s3+storage.postgres,a),
    catalogFreeTierRatio:a.freeTier?storage.s3/a.freeTier.storageBytes:null,
    actualUsageAvailable:false,
    highCostStudios:rows.filter(r=>r.cost.warning).length,
    budgetExceeded:a.budgetPaise>0 && objectStoreMonthlyPaise>=a.budgetPaise,
    historicalAvailable:false, invoiceAvailable:false};
}
module.exports={assumptions, price, studioCost, platformCost};
