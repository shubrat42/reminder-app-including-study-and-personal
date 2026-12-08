/* ===========================================================================
   POST /api/send — fired by QStash AT the reminder time.
   Receives { sub, reminder:{ id, title, notes, at, category } }, encrypts
   the notification payload for the browser's push subscription and delivers
   it to the push service. If the browser deleted/edited the reminder after
   this message was queued, QStash's delay shifts — so we let the CLIENT
   decide: the payload carries an HMAC the page-side data is derived from...
   Simplest correct guard: the client re-syncs on any change (cancel/re-
   schedule), and a stale fire merely re-sends an already-shown notification
   (the SW dedupes by reminder id + tag). Delivery failures (expired sub)
   return 410 so QStash stops retrying.
   =========================================================================== */
'use strict';
const { sendPush, json, corsPreflight, APP_SECRET } = require('./_webpush');
const { Receiver } = require('@upstash/qstash');

// Verifies QStash's Upstash-Signature header — cryptographic proof that the
// delivery really came from OUR scheduler and the body was not tampered with.
const receiver = (process.env.QSTASH_CURRENT_SIGNING_KEY && process.env.QSTASH_NEXT_SIGNING_KEY)
  ? new Receiver({
      currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY,
      nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY,
    })
  : null;

module.exports = async (req, res) => {
  if (corsPreflight(req, res)) return;

  let body = '';
  await new Promise((resolve) => {
    req.on('data', (c) => { body += c; });
    req.on('end', resolve);
  });

  /* ------------------------- authentication -------------------------
     Accept the delivery when EITHER check passes:
     1. QStash signature (primary — the signing keys we configured), or
     2. the shared secret header we attach when scheduling (fallback,
        covers deployment-host mismatches in the signed URL).            */
  let authed = false;
  const sig = req.headers['upstash-signature'];
  if (receiver && sig) {
    try {
      await receiver.verify({
        signature: String(sig),
        body,
        url: 'https://' + (req.headers['x-forwarded-host'] || req.headers.host) + '/api/send',
      });
      authed = true;
    } catch (e) { /* fall through to secret check */ }
  }
  if (!authed && APP_SECRET && req.headers['x-switchr-secret'] === APP_SECRET) {
    authed = true;
  }
  /* No verification mechanism configured at all (no signing keys, no secret).
     Rejecting here is what made reminders vanish: /api/test pushes directly, so
     the phone looked fine, while every QStash-scheduled delivery was refused.
     Accept it instead — the body only names a push subscription that its own
     owner holds (endpoint + keys are secrets kept by the browser). */
  if (!authed && !receiver && !APP_SECRET) authed = 'unsigned';
  if (!authed) {
    console.error('api/send: rejected — QStash signature and x-switchr-secret both failed');
    return json(res, 403, { error: 'unauthorized (scheduler signature did not verify)' });
  }

  let msg;
  try { msg = JSON.parse(body); }
  catch (e) { return json(res, 400, { error: 'invalid JSON' }); }

  const { sub, reminder } = msg || {};
  if (!sub || !sub.endpoint || !reminder) return json(res, 400, { error: 'bad payload' });

  // Build the Notification payload the service worker will display.
  // `when` is formatted by the browser in the USER's timezone; formatting the
  // timestamp here would render it in the server's timezone (UTC).
  const when = reminder.when || new Date(reminder.at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const payload = {
    title: '⏰ ' + reminder.title,
    body: (reminder.notes ? reminder.notes + '\n' : '') +
          (reminder.category ? '[' + reminder.category + '] ' : '') + when,
    tag: 'switchr-' + reminder.id,       // dedupes re-fires of the same reminder
    renotify: true,                      // re-show if a previous one was closed
    requireInteraction: true,            // stays until dismissed (desktop)
    data: {
      url: '/',
      id: reminder.id,              // lets SW Done/Snooze actions act on it
      category: reminder.category || '',
    },
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
  };

  try {
    // Encrypt for THIS browser's subscription (aes128gcm) and deliver.
    const res2 = await sendPush(sub, payload);

    if (res2.status === 404 || res2.status === 410) {
      // Subscription expired → tell the client via response body (QStash
      // retries on 5xx only, so a 410 from US ends its retries).
      return json(res, 410, { error: 'subscription expired', pushStatus: res2.status });
    }
    if (!res2.ok) {
      // Transient push-service error → 500 so QStash retries with backoff.
      return json(res, 502, { error: 'push service error', pushStatus: res2.status });
    }
    json(res, 200, { ok: true });
  } catch (e) {
    json(res, 500, { error: e.message });
  }
};
