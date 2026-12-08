/* ===========================================================================
   POST /api/test — deliver one push right now to the caller's subscription.
   Backs the "Send test alert" footer button, so a phone that never receives
   background reminders can be checked in seconds without waiting for a real
   reminder (and without access to server logs).

   Body: { sub: { endpoint, keys: { p256dh, auth } } }
   =========================================================================== */
'use strict';
const { json, corsPreflight, validSubscription, sendPush } = require('./_webpush');

module.exports = async (req, res) => {
  if (corsPreflight(req, res)) return;
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });

  let body = '';
  await new Promise((resolve) => {
    req.on('data', (c) => { body += c; });
    req.on('end', resolve);
    req.on('error', resolve);
  });

  let parsed;
  try { parsed = JSON.parse(body); }
  catch (e) { return json(res, 400, { error: 'invalid JSON' }); }
  if (!parsed || !validSubscription(parsed.sub)) {
    return json(res, 400, { error: 'invalid push subscription' });
  }

  try {
    const r = await sendPush(parsed.sub, {
      title: '⏰ Switchr test alert',
      body: 'Background push is working — real reminders arrive like this, with the reminder name and time.',
      tag: 'switchr-test',
      renotify: true,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { url: '/', id: 'test', tag: 'switchr-test' },
    });
    if (r.status === 404 || r.status === 410) {
      return json(res, 410, { error: 'this subscription expired — turn push off and on again' });
    }
    if (!r.ok) {
      return json(res, 502, {
        error: 'push service rejected the message (HTTP ' + r.status + ')' +
               (r.status === 401 || r.status === 403 ? ' — VAPID keys on the server do not match this subscription' : ''),
      });
    }
    json(res, 200, { ok: true });
  } catch (e) {
    json(res, 500, { error: e.message });
  }
};
