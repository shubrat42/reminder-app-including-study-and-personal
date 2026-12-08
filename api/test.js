/* ===========================================================================
   POST /api/test — deliver one push right now to the caller's subscription.
   Backs the "Send test alert" footer button, so a phone that never receives
   background reminders can be checked in seconds without waiting for a real
   reminder (and without access to server logs).

   Body: { sub: { endpoint, keys: { p256dh, auth } }, via?: 'schedule' }

   Two checks in one endpoint, because a phone can fail on either half:
   - default      → encrypt + POST straight to the push service ("does this
                    device accept pushes from our VAPID key at all?")
   - via:'schedule'→ hand the same push to QStash for /api/send to deliver
                    ("does the reminder scheduling path work?"), replying with
                    whether the message was queued and the URL it targets.
   =========================================================================== */
'use strict';
const { json, corsPreflight, validSubscription, sendPush, APP_SECRET } = require('./_webpush');
const { Client } = require('@upstash/qstash');

const QSTASH_BASE = (process.env.QSTASH_URL || 'https://qstash.upstash.io').replace(/\/$/, '');
const qstash = process.env.QSTASH_TOKEN
  ? new Client({ token: process.env.QSTASH_TOKEN, url: QSTASH_BASE })
  : null;

/** URL QStash should call for scheduled deliveries. */
function sendUrl(req) {
  return process.env.PUSH_TARGET_URL ||
    ('https://' + (req.headers['x-forwarded-host'] || req.headers.host) + '/api/send');
}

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

  // --- scheduled-path check: QStash → /api/send → push service ---
  if (parsed.via === 'schedule') {
    if (!qstash) return json(res, 503, { error: 'QSTASH_TOKEN not configured on server' });
    const target = sendUrl(req);
    try {
      const { messageId } = await qstash.publishJSON({
        url: target,
        delay: 1,
        body: {
          sub: parsed.sub,
          reminder: {
            id: 'test', title: 'Switchr scheduled test alert',
            notes: 'Queued through QStash like a real reminder',
            at: Date.now(), when: new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
            category: '',
          },
        },
        headers: {
          'content-type': 'application/json',
          'x-switchr-secret': APP_SECRET || '',
        },
      });
      json(res, 200, {
        ok: true, queued: messageId, target,
        sendAuth: (process.env.QSTASH_CURRENT_SIGNING_KEY && APP_SECRET) ? 'signature+secret'
                : process.env.QSTASH_CURRENT_SIGNING_KEY ? 'signature'
                : APP_SECRET ? 'secret' : 'none',
      });
    } catch (e) {
      json(res, 502, { error: 'QStash refused the message: ' + (e && e.message ? e.message : String(e)), target });
    }
    return;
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
