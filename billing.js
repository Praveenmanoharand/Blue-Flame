'use strict';
const crypto = require('crypto');

const PLANS = Object.freeze({
  free: {
    id: 'free',
    name: 'Free',
    tagline: 'Test live events & in-browser AI matching',
    monthlyPaise: 0,
    annualPaise: 0,
    currency: 'INR',
    features: {
      maxActiveEvents: 1,
      maxPhotosPerEvent: 250,
      maxUploaderTokens: 1,
      maxRetentionDays: 0.25,
      maxRetentionHours: 6,
      maxUploadBytes: 4200000,
      watermark: false,
      socialContactCard: false,
      lightroomExport: false,
      proofingPin: false,
      whiteLabel: false,
      r2FullRes: false,
      priorityZip: false
    }
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    tagline: 'Freelance wedding & corporate event photographers',
    monthlyPaise: 149900,
    annualPaise: 1438800,
    currency: 'INR',
    features: {
      maxActiveEvents: 4,
      maxPhotosPerEvent: 2000,
      maxUploaderTokens: 2,
      maxRetentionDays: 0.75,
      maxRetentionHours: 18,
      maxUploadBytes: 10000000,
      watermark: true,
      socialContactCard: true,
      lightroomExport: true,
      proofingPin: false,
      whiteLabel: false,
      r2FullRes: true,
      priorityZip: true
    }
  },
  studio: {
    id: 'studio',
    name: 'Studio',
    tagline: 'Multi-photographer teams & destination weddings',
    monthlyPaise: 349900,
    annualPaise: 3838800,
    currency: 'INR',
    features: {
      maxActiveEvents: 15,
      maxPhotosPerEvent: 10000,
      maxUploaderTokens: 20,
      maxRetentionDays: 1,
      maxRetentionHours: 24,
      maxUploadBytes: 25000000,
      watermark: true,
      socialContactCard: true,
      lightroomExport: true,
      proofingPin: true,
      whiteLabel: true,
      r2FullRes: true,
      priorityZip: true
    }
  }
});

const PLAN_ORDER = { free: 0, pro: 1, studio: 2 };

function ensureBillingState(db) {
  if (!db.billing || typeof db.billing !== 'object') {
    db.billing = {
      plan: 'free',
      cycle: 'monthly',
      status: 'free',
      subscriptionId: '',
      paymentId: '',
      razorpayPlanId: '',
      customerName: '',
      customerEmail: '',
      currentStart: 0,
      currentEnd: 0,
      cancelAtCycleEnd: false,
      updatedAt: 0,
      razorpayPlans: {},
      pending: {},
      history: []
    };
  }
  if (!db.billing.razorpayPlans || typeof db.billing.razorpayPlans !== 'object') db.billing.razorpayPlans = {};
  if (!db.billing.pending || typeof db.billing.pending !== 'object') db.billing.pending = {};
  if (!Array.isArray(db.billing.history)) db.billing.history = [];
  return db.billing;
}

function getEffectiveTier(db, nowMs = Date.now()) {
  const b = ensureBillingState(db);
  if (b.plan !== 'pro' && b.plan !== 'studio') return 'free';

  /* If the subscription has expired, the effective tier is Free regardless of stored plan. */
  if (b.currentEnd && b.currentEnd <= nowMs) return 'free';

  if (['active','resumed'].includes(b.status) && (!b.subscriptionId || b.currentEnd > nowMs)) return b.plan;
  if (b.status === 'cancelled' && b.currentEnd && b.currentEnd > nowMs) return b.plan;
  return 'free';
}

/**
 * Check if a Pro/Studio subscription has expired and auto-downgrade to Free.
 * Returns true if the billing state was changed (downgraded).
 */
function checkAndExpireSubscription(db, nowMs = Date.now()) {
  const b = ensureBillingState(db);
  if ((b.plan === 'pro' || b.plan === 'studio') && b.currentEnd && b.currentEnd <= nowMs) {
    b.plan = 'free';
    b.status = 'expired';
    b.cancelAtCycleEnd = false;
    b.updatedAt = nowMs;
    recordBillingHistory(b, {
      event: 'subscription_expired',
      plan: 'free',
      cycle: b.cycle,
      subscriptionId: b.subscriptionId || '',
      status: 'expired',
      reason: 'subscription expired without renewal'
    });
    return true;
  }
  return false;
}

function publicBillingSummary(db, nowMs = Date.now()) {
  const b = ensureBillingState(db);
  const effectivePlan = getEffectiveTier(db, nowMs);
  return {
    plan: effectivePlan,
    coupon: effectivePlan!=='free'?b.coupon||null:null,
    storedPlan: b.plan || 'free',
    cycle: b.cycle === 'annual' ? 'annual' : 'monthly',
    status: effectivePlan === 'free' && ['active', 'authenticated'].includes(b.status) ? 'free' : (b.status || 'free'),
    subscriptionId: b.subscriptionId || '',
    customerName: b.customerName || '',
    customerEmail: b.customerEmail || '',
    currentStart: b.currentStart || 0,
    currentEnd: b.currentEnd || 0,
    cancelAtCycleEnd: !!b.cancelAtCycleEnd,
    cancellationRequest: b.cancellationRequest&&b.cancellationRequest.subscriptionId===b.subscriptionId ? {state:b.cancellationRequest.state,periodEnd:b.cancellationRequest.periodEnd} : null,
    previousCancellationPending: !!b.previousCancellationPending,
    pendingCheckoutCount: Object.keys(b.pending).length,
    checkoutReview: b.checkoutAttempt && b.checkoutAttempt.phase !== 'preparing' ? { reference: b.checkoutAttempt.id, state: b.checkoutAttempt.phase } : null,
    updatedAt: b.updatedAt || 0,
    history: (b.history || []).slice(0, 12)
  };
}

function getEntitlements(db, opts = {}) {
  const tier = getEffectiveTier(db, opts.nowMs);
  const spec = PLANS[tier] || PLANS.free;
  const f = { ...spec.features };
  const canDirectPresign = !!(opts.hasS3 && f.r2FullRes);
  const vercelDirectCap = (opts.isVercel && !canDirectPresign) ? 4200000 : f.maxUploadBytes;
  return {
    plan: tier,
    spec,
    features: f,
    effectiveMaxUploadBytes: Math.min(f.maxUploadBytes, vercelDirectCap),
    subscription: publicBillingSummary(db, opts.nowMs)
  };
}

function safeTimingEqualHex(aHex, bHex) {
  if (typeof aHex !== 'string' || typeof bHex !== 'string' || !/^[a-f0-9]{64}$/i.test(aHex) || !/^[a-f0-9]{64}$/i.test(bHex)) return false;
  try {
    const a = Buffer.from(aHex, 'hex');
    const b = Buffer.from(bHex, 'hex');
    return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) {
    return false;
  }
}

function verifyCheckoutSignature({ paymentId, subscriptionId, signature, keySecret }) {
  if (!paymentId || !subscriptionId || !signature || !keySecret) return false;
  // Razorpay Subscriptions use payment_id|subscription_id, unlike Orders.
  const expected = crypto.createHmac('sha256', keySecret).update(`${paymentId}|${subscriptionId}`).digest('hex');
  return safeTimingEqualHex(String(signature).trim(), expected);
}

function verifyWebhookSignature({ rawBody, signature, webhookSecret }) {
  if (!rawBody || !signature || !webhookSecret) return false;
  const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
  return safeTimingEqualHex(String(signature).trim(), expected);
}

function createRazorpayClient({
  keyId = process.env.RAZORPAY_KEY_ID || '',
  keySecret = process.env.RAZORPAY_KEY_SECRET || '',
  apiBase = process.env.RAZORPAY_API_BASE || 'https://api.razorpay.com/v1',
  fetchImpl = globalThis.fetch
} = {}) {
  const configured = !!(keyId && keySecret);

  async function request(method, apiPath, payload) {
    if (!configured) throw Object.assign(new Error('Razorpay API keys are not configured'), { status: 503 });
    const url = apiBase.replace(/\/+$/, '') + apiPath;
    const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    const headers = {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/json'
    };
    let res, text;
    try {
      res = await fetchImpl(url, {
        method, headers,
        body: payload !== undefined ? JSON.stringify(payload) : undefined,
        signal: AbortSignal.timeout(15000)
      });
      text = await res.text();
    } catch (err) {
      const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
      throw Object.assign(new Error(timedOut ? 'Payment provider timed out. Check subscription status before retrying.' : 'Payment provider unavailable. Please try again later.'), { status: timedOut ? 504 : 502 });
    }
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch (e) { throw Object.assign(new Error('Unexpected payment provider response'), { status: 502 }); }
    if (!res.ok) {
      const desc = (json && json.error && (json.error.description || json.error.reason)) || `Razorpay HTTP ${res.status}`;
      const err = new Error(desc);
      err.status = res.status >= 400 && res.status < 500 ? 400 : 502;
      err.rzp = json && json.error;
      throw err;
    }
    return json;
  }

  async function createPlan({ tier, cycle, amountPaise }) {
    const spec = PLANS[tier];
    if (!spec || tier === 'free') throw Object.assign(new Error('Invalid paid plan'), { status: 400 });
    const isAnnual = cycle === 'annual';
    const base = isAnnual ? spec.annualPaise : spec.monthlyPaise;
    const amount = amountPaise===undefined?base:amountPaise;
    if(!Number.isSafeInteger(amount)||amount<100||amount>base)throw new Error("Invalid subscription amount");
    return request('POST', '/plans', {
      period: isAnnual ? 'yearly' : 'monthly',
      interval: 1,
      item: {
        name: `PicCatchy ${spec.name} (${isAnnual ? 'Annual' : 'Monthly'})`,
        amount,
        currency: spec.currency,
        description: spec.tagline
      }
    });
  }

  async function createSubscription({ planId, tier, cycle, name, email, checkoutAttempt }) {
    return request('POST', '/subscriptions', {
      plan_id: planId,
      total_count: cycle === 'annual' ? 10 : 60,
      quantity: 1,
      customer_notify: 1,
      notes: {
        tier,
        cycle,
        studio: String(name || '').slice(0, 80),
        email: String(email || '').slice(0, 120),
        ...(checkoutAttempt ? { checkout_attempt: checkoutAttempt } : {})
      }
    });
  }

  async function fetchSubscription(subscriptionId) {
    return request('GET', `/subscriptions/${encodeURIComponent(subscriptionId)}`);
  }
  async function fetchPlan(planId) {
    return request('GET', `/plans/${encodeURIComponent(planId)}`);
  }

  async function cancelSubscription(subscriptionId, { atCycleEnd = true } = {}) {
    return request('POST', `/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
      cancel_at_cycle_end: !!atCycleEnd
    });
  }

  return {
    configured,
    keyId,
    request,
    createPlan,
    createSubscription,
    fetchPlan,
    fetchSubscription,
    cancelSubscription
  };
}

function recordBillingHistory(b, entry) {
  b.history = Array.isArray(b.history) ? b.history : [];
  b.history.unshift({ ...entry, at: entry.at || Date.now() });
  if (b.history.length > 25) b.history = b.history.slice(0, 25);
}

function applyRemoteSubscription(b, sub, fallback = {}) {
  const notes=(sub&&sub.notes)||{};
  const tier=['pro','studio'].includes(fallback.tier)?fallback.tier:['pro','studio'].includes(notes.tier)?notes.tier:b.plan;
  const cycle=(fallback.cycle||notes.cycle||b.cycle)==='annual'?'annual':'monthly';
  const id=sub?.id||fallback.subscriptionId||b.subscriptionId;
  const changed=id!==b.subscriptionId;
  if(changed){b.coupon=b.pending?.[id]?.coupon||null;b.currentStart=0;b.currentEnd=0;b.paymentId='';b.lastWebhookAt=0;b.cancelAtCycleEnd=false;delete b.cancellationRequest;}
  // Older versions overwrote the cancellation flag when the provider still
  // returned active. Recover the accepted request from same-subscription history.
  if(!changed&&!b.cancellationRequest){
    const past=(b.history||[]).find(h=>h.subscriptionId===id&&['cancelled_at_cycle_end','cancelled_immediately'].includes(h.event));
    if(past?.event==='cancelled_at_cycle_end'&&b.currentEnd){
      const periodEnd=Number(past.periodEnd)||((Number(b.currentStart)>Number(past.at))?Number(b.currentStart):Number(b.currentEnd));
      b.cancellationRequest={subscriptionId:id,periodEnd,requestedAt:past.at,state:'requested'};
    }
  }
  b.plan=['pro','studio'].includes(tier)?tier:'free';
  b.cycle=cycle;b.status=sub?.status||fallback.status||b.status||'created';b.subscriptionId=id;
  b.razorpayPlanId=sub?.plan_id||fallback.razorpayPlanId||b.razorpayPlanId;
  if(fallback.paymentId)b.paymentId=fallback.paymentId;
  if(fallback.email||notes.email)b.customerEmail=fallback.email||notes.email;
  if(fallback.name||notes.studio)b.customerName=fallback.name||notes.studio;
  // Provider period boundaries are authoritative; a retry or duplicate webhook
  // must never add another 30/365 days to an already-paid period.
  const start=Number(sub?.current_start),end=Number(sub?.current_end);
  if(Number.isFinite(start)&&start>0)b.currentStart=start*1000;
  if(Number.isFinite(end)&&end>0)b.currentEnd=end*1000;
  b.cancelAtCycleEnd=b.status==='cancelled'&&b.currentEnd>Date.now();
  const cancel=b.cancellationRequest;
  if(cancel&&cancel.subscriptionId===id){
    if(b.status==='cancelled'||(cancel.mode&&cancel.state==='confirmed')){
      // Provider cancellation is terminal. Never shorten or extend a previously paid period from cancellation payloads or stale events.
      cancel.state='confirmed';cancel.mode=cancel.mode||'stop_now_keep_access';b.status='cancelled';
      b.currentEnd=cancel.mode==='revoke_now'?0:Number(cancel.periodEnd)||0;
      b.cancelAtCycleEnd=b.currentEnd>Date.now();
      if(!b.cancelAtCycleEnd)b.plan='free';
    }
    else if(['completed','expired','halted'].includes(b.status))cancel.state='ended';
    else if(['active','resumed','authenticated','pending','paused'].includes(b.status)){
      if(cancel.mode){cancel.state='review';}
      else if(b.currentEnd>cancel.periodEnd||Date.now()>=cancel.periodEnd){cancel.state='review';}
      else{
        // A scheduled cancellation does not terminate access during the paid cycle.
        // An active provider response alone cannot prove renewal was disabled.
        cancel.state='requested';b.status='cancelled';b.cancelAtCycleEnd=true;
      }
    }
  }
  b.updatedAt=Date.now();
}

module.exports = {
  PLANS,
  PLAN_ORDER,
  ensureBillingState,
  getEffectiveTier,
  checkAndExpireSubscription,
  publicBillingSummary,
  getEntitlements,
  verifyCheckoutSignature,
  verifyWebhookSignature,
  createRazorpayClient,
  recordBillingHistory,
  applyRemoteSubscription
};
