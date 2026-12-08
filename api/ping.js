/* ===========================================================================
   GET /api/ping — tiny health check.
   Returns whether the backend is fully configured (no secrets leaked).
   The Settings panel calls this to show a green/amber push status line.
   =========================================================================== */
'use strict';
const { VAPID_PUBLIC, APP_SECRET, json, corsPreflight } = require('./_webpush');

module.exports = (req, res) => {
  if (corsPreflight(req, res)) return;
  json(res, 200, {
    ok: true,
    vapid: !!VAPID_PUBLIC,
    secret: !!APP_SECRET,
    // How /api/send authenticates scheduled deliveries. 'unsigned' is fine:
    // a delivery only names a push subscription its owner already holds.
    sendAuth: process.env.QSTASH_CURRENT_SIGNING_KEY ? 'signature'
            : APP_SECRET ? 'secret' : 'unsigned',
    qstash: !!process.env.QSTASH_TOKEN,
  });
};
