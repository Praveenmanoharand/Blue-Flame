'use strict';
const { handle } = require('../server');

module.exports = async (req, res) => {
  try {
    req._rawUrl = req.url;
    const u = new URL(req.url || '/', 'http://x');
    let p = u.searchParams.get('__p');
    if (p !== null) {
      u.searchParams.delete('__p');
    } else if (/^\/api\/index(?:\.js)?$/.test(u.pathname)) {
      const orig = req.headers['x-vercel-original-url'] || req.headers['x-invoke-path'] || '';
      if (orig && !/^\/api\/index(?:\.js)?$/.test(orig)) p = orig;
    }
    if (p) {
      const qs = u.searchParams.toString();
      req.url = (p.startsWith('/') ? p : '/' + p) + (qs ? '?' + qs : '');
    }
    await handle(req, res);
  } catch (err) {
    console.error('[Vercel Handler Error]', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'internal server error' }));
    } else {
      try { res.end(); } catch (_) {}
    }
  }
};
