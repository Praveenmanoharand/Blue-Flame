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
      maxActiveEvents: null,
      maxPhotosPerEvent: 5000,
      maxUploaderTokens: 2,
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
    monthlyPaise: 399900,
    annualPaise: 3838800,
    currency: 'INR',
    features: {
      maxActiveEvents: null,
      maxPhotosPerEvent: null,
      maxUploaderTokens: 20,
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

  if (['active', 'authenticated', 'resumed'].includes(b.status)) return b.plan;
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
    storedPlan: b.plan || 'free',
    cycle: b.cycle === 'annual' ? 'annual' : 'monthly',
    status: effectivePlan === 'free' && ['active', 'authenticated'].includes(b.status) ? 'free' : (b.status || 'free'),
    subscriptionId: b.subscriptionId || '',
    customerName: b.customerName || '',
    customerEmail: b.customerEmail || '',
    currentStart: b.currentStart || 0,
    currentEnd: b.currentEnd || 0,
    cancelAtCycleEnd: !!b.cancelAtCycleEnd,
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
  if (typeof aHex !== 'string' || typeof bHex !== 'string' || !aHex || aHex.length !== bHex.length) return false;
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
    const res = await fetchImpl(url, {
      method,
      headers,
      body: payload !== undefined ? JSON.stringify(payload) : undefined
    });
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch (e) { json = {}; }
    if (!res.ok) {
      const desc = (json && json.error && (json.error.description || json.error.reason)) || `Razorpay HTTP ${res.status}`;
      const err = new Error(desc);
      err.status = res.status >= 400 && res.status < 500 ? 400 : 502;
      err.rzp = json && json.error;
      throw err;
    }
    return json;
  }

  async function createPlan({ tier, cycle }) {
    const spec = PLANS[tier];
    if (!spec || tier === 'free') throw Object.assign(new Error('Invalid paid plan'), { status: 400 });
    const isAnnual = cycle === 'annual';
    const amount = isAnnual ? spec.annualPaise : spec.monthlyPaise;
    return request('POST', '/plans', {
      period: isAnnual ? 'yearly' : 'monthly',
      interval: 1,
      item: {
        name: `BlueFlame ${spec.name} (${isAnnual ? 'Annual' : 'Monthly'})`,
        amount,
        currency: spec.currency,
        description: spec.tagline
      }
    });
  }

  async function createSubscription({ planId, tier, cycle, name, email }) {
    return request('POST', '/subscriptions', {
      plan_id: planId,
      total_count: cycle === 'annual' ? 10 : 60,
      quantity: 1,
      customer_notify: 1,
      notes: {
        tier,
        cycle,
        studio: String(name || '').slice(0, 80),
        email: String(email || '').slice(0, 120)
      }
    });
  }

  async function fetchSubscription(subscriptionId) {
    return request('GET', `/subscriptions/${encodeURIComponent(subscriptionId)}`);
  }

  async function cancelSubscription(subscriptionId, { atCycleEnd = true } = {}) {
    return request('POST', `/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
      cancel_at_cycle_end: atCycleEnd ? 1 : 0
    });
  }

  return {
    configured,
    keyId,
    request,
    createPlan,
    createSubscription,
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
  const notes = (sub && sub.notes) || {};
  const tier = ['pro', 'studio'].includes(notes.tier) ? notes.tier : (['pro', 'studio'].includes(fallback.tier) ? fallback.tier : b.plan);
  const cycle = notes.cycle === 'annual' || fallback.cycle === 'annual' ? 'annual' : 'monthly';

  const now = Date.now();

  b.plan = ['pro', 'studio'].includes(tier) ? tier : 'free';
  b.cycle = cycle;
  b.status = (sub && sub.status) || fallback.status || b.status || 'active';
  b.subscriptionId = (sub && sub.id) || fallback.subscriptionId || b.subscriptionId;
  b.razorpayPlanId = (sub && sub.plan_id) || fallback.razorpayPlanId || b.razorpayPlanId;
  if (fallback.paymentId) b.paymentId = fallback.paymentId;
  if (notes.email || fallback.email) b.customerEmail = notes.email || fallback.email;
  if (notes.studio || fallback.name) b.customerName = notes.studio || fallback.name;

  /* --- Date validation: start / expiry / renewal --- */
  if (sub && sub.current_start) b.currentStart = Number(sub.current_start) * 1000;
  else if (!b.currentStart) b.currentStart = now;

  if (sub && sub.current_end) b.currentEnd = Number(sub.current_end) * 1000;
  else if (!b.currentEnd && ['active', 'authenticated'].includes(b.status)) {
    /* Calculate expiry from now: monthly = 30 days, yearly = 365 days */
    b.currentStart = now;
    b.currentEnd = now + (cycle === 'annual' ? 365 : 30) * 86400e3;
  }

  /* Auto-pay renewal: if a payment was just confirmed, extend the expiry. */
  if (fallback.paymentId && b.plan !== 'free') {
    const extendMs = cycle === 'annual' ? 365 : 30;
    const baseEnd = b.currentEnd && b.currentEnd > now ? b.currentEnd : now;
    b.currentEnd = baseEnd + extendMs * 86400e3;
    b.status = 'active';
    b.cancelAtCycleEnd = false;
  }

  b.cancelAtCycleEnd = b.status === 'cancelled' && b.currentEnd > now;
  b.updatedAt = now;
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
