'use strict';
const { handle } = require('../server');

module.exports = async (req, res) => {
  try {
    const u = new URL(req.url || '/', 'http://x');
    let p = u.searchParams.get('__p');
    if (p !== null) {
      u.searchParams.delete('__p');
      u.searchParams.delete('path');
    } else if (/^\/api\/index(?:\.js)?$/.test(u.pathname)) {
      const orig = req.headers['x-vercel-original-url'] || req.headers['x-invoke-path'] || '';
      if (orig && !/^\/api\/index(?:\.js)?$/.test(orig)) p = orig;
    }
    let targetUrl = req.url || '/';
    if (p) {
      const qs = u.searchParams.toString();
      targetUrl = (p.startsWith('/') ? p : '/' + p) + (qs ? '?' + qs : '');
      try { req.url = targetUrl; } catch (_) {}
    }
    await handle(req, res, targetUrl);
  } catch (err) {
    console.error('[Vercel Handler Error]',typeof err?.code==='string'&&/^[A-Z0-9_]{1,30}$/.test(err.code)?err.code:'INTERNAL');
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'internal server error' }));
    } else {
      try { res.end(); } catch (_) {}
    }
  }
};
