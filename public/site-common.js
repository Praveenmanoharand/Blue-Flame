'use strict';
(function () {
  const CONSENT_KEY = 'bf_cookie_consent_v1';

  function getConsent() {
    try {
      const raw = localStorage.getItem(CONSENT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function setConsent(level) {
    const val = { level, ts: Date.now() };
    try {
      localStorage.setItem(CONSENT_KEY, JSON.stringify(val));
    } catch (e) {}
    if (level === 'all') initAnalytics();
    else analyticsStarted = false;
    hideBanner();
  }

  let analyticsStarted = false;
  function trackEvent(name, props) {
    const c = getConsent();
    if (!c || c.level !== 'all') return;
    try {
      const payload = JSON.stringify({
        event: String(name || 'pageview').slice(0, 60),
        path: /^\/(e|live)\//.test(location.pathname) ? '/guest-event' : /^\/(proof|select)\//.test(location.pathname) ? '/proof-event' : location.pathname
      });
      fetch('/api/analytics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'blueflame' },
        body: payload,
        keepalive: true
      }).catch(() => {});
    } catch (e) {}
  }

  function initAnalytics() {
    if (analyticsStarted) return;
    analyticsStarted = true;
    trackEvent('pageview');
  }

  function hideBanner() {
    const el = document.getElementById('bf_consent_banner');
    if (el) el.remove();
  }

  function showConsentBanner(force) {
    if (!force && getConsent()) {
      if (getConsent().level === 'all') initAnalytics();
      return;
    }
    if (document.getElementById('bf_consent_banner')) return;
    const div = document.createElement('aside');
    div.id = 'bf_consent_banner';
    div.className = 'bf-consent';
    div.setAttribute('role', 'dialog');
    div.setAttribute('aria-label', 'Cookie and Privacy Preferences');
    div.innerHTML =
      '<div>' +
        '<strong style="font-size:14px">Privacy &amp; Cookie Preferences</strong>' +
        '<p>PicCatchy uses essential storage for sign-in and language settings. Optional analytics help us improve page speed and reliability — enabled only with your consent. <a href="/privacy" style="text-decoration:underline">Privacy Policy</a></p>' +
      '</div>' +
      '<div class="bf-consent-act">' +
        '<button type="button" class="gb sm" id="bf_c_ess">Essential only</button>' +
        '<button type="button" class="gb sm pr" id="bf_c_all">Accept analytics</button>' +
      '</div>';
    document.body.appendChild(div);
    document.getElementById('bf_c_ess').onclick = () => setConsent('essential');
    document.getElementById('bf_c_all').onclick = () => setConsent('all');
  }

  function withBusy(btn, busyText, fn) {
    if (!btn) return Promise.resolve().then(fn);
    if (btn.disabled) return Promise.resolve();
    const prevHtml = btn.innerHTML;
    const prevAria = btn.getAttribute('aria-busy');
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    btn.innerHTML = '<span class="bf-spin" aria-hidden="true"></span><span>' + (busyText || 'Loading…') + '</span>';
    return Promise.resolve()
      .then(fn)
      .finally(() => {
        btn.disabled = false;
        if (prevAria === null) btn.removeAttribute('aria-busy');
        else btn.setAttribute('aria-busy', prevAria);
        btn.innerHTML = prevHtml;
      });
  }

  window.BFCommon = {
    getConsent,
    setConsent,
    showConsentBanner,
    trackEvent,
    withBusy
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => showConsentBanner(false));
  } else {
    showConsentBanner(false);
  }
})();
