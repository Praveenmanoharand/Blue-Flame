'use strict';
const { handle } = require('../server');

module.exports = async (req, res) => {
  try {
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
