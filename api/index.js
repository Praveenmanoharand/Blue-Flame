'use strict';
const { handle } = require('../server');

module.exports = async (req, res) => {
  try {
    const u = new URL(req.url || '/', 'http://x');
    const p = u.searchParams.get('__p');
    if (p) {
      u.searchParams.delete('__p');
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
