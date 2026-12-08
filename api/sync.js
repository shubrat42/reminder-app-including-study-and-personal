/* ===========================================================================
   POST /api/sync — register a push subscription + (re)schedule reminders.
   Called by the browser right after the user enables push, and every time
   a reminder is added/edited/deleted (so QStash always fires the right
   thing at the right time).

   Body: {
     sub:  { endpoint, keys: { p256dh, auth } },   // browser push subscription
     reminders: [ { id, title, notes, at, when, repeat } ],  // full desired state
     completedIds: [id, ...]                       // done ones — never notified
   }

   Flow:
   1. Validate the subscription (shape + real push-service host).
   2. Store it in memory (see "storage" note below).
   3. Compute every future occurrence of every not-done reminder.
   4. Diff against QStash's current schedule for this device:
        - schedules that no longer match → cancel
        - missing/changed → (re)schedule at the exact occurrence time
   5. Reply with how many schedules exist (shown in the UI).

   TIMEZONE: the client sends `at` — the absolute epoch-ms of the reminder,
   computed in the USER's timezone. Never re-parse "date + time" strings here:
   the server runs in UTC, so doing that fired every alert hours late.

   AUTH: there is no request signature. The browser bundle is public, so a
   shared secret cannot live in it (a placeholder did, and every sync was
   rejected — background push never worked). Abuse is bounded by only
   accepting real push-service endpoints.

   Storage note (kept intentionally simple): subscriptions + the schedule
   map live in a module-level Map — the standard Vercel Node runtime keeps
   the lambda warm between requests. QStash's own deduplicationId (one per
   device + reminder + occurrence) makes re-syncs after a cold start or from
   another instance harmless: the duplicate is ignored, not re-queued.
   =========================================================================== */
'use strict';
const { json, corsPreflight, validSubscription } = require('./_webpush');
const { Client } = require('@upstash/qstash');

// Regional deployments get a dedicated URL (e.g. https://qstash-eu-central-1.upstash.io);
// fall back to the global endpoint when QSTASH_URL is not set.
const QSTASH_BASE = (process.env.QSTASH_URL || 'https://qstash.upstash.io').replace(/\/$/, '');
const qstash = process.env.QSTASH_TOKEN
  ? new Client({ token: process.env.QSTASH_TOKEN, url: QSTASH_BASE })
  : null;

/* deviceId → { sub, schedule: Map<occurrenceId → messageId> } */
const devices = new Map();

const MAX_BODY = 256 * 1024;   // reminders are tiny; refuse anything huge

/* ------------------------- occurrence expansion -------------------------
   A reminder may repeat daily/weekly; QStash needs ONE message per future
   fire time. We expand the next 5 occurrences (or fewer if the repeat
   window is short) so notifications keep coming without client check-ins.
   ------------------------------------------------------------------------ */

/** Turn a stored reminder into the absolute epoch-ms times it should fire. */
function occurrences(r, now) {
  const out = [];
  // `at` is the absolute time the browser computed in the user's timezone.
  const base = Number(r.at);
  const t = Number.isFinite(base) && base > 0
    ? base
    : new Date(r.date + 'T' + (r.time || '09:00') + ':00').getTime();   // legacy fallback
  if (!Number.isFinite(t)) return out;
  const step = r.repeat === 'daily' ? 86400000 : r.repeat === 'weekly' ? 7 * 86400000 : 0;
  for (let i = 0; i < 5; i++) {
    const at = t + step * i;
    if (!step && i > 0) break;           // non-repeating → single occurrence
    if (at > now) out.push(at);          // future only
    if (step && out.length >= 5) break;  // cap expansion
  }
  return out;
}

/** Stable id for one device + reminder + occurrence (also the QStash dedup id). */
function schedId(deviceId, reminderId, atMs) {
  return deviceId + ':' + reminderId + ':' + atMs;
}

module.exports = async (req, res) => {
  if (corsPreflight(req, res)) return;

  // --- read the raw body ---
  let body = '';
  await new Promise((resolve, reject) => {
    req.on('data', (c) => {
      body += c;
      if (body.length > MAX_BODY) { reject(new Error('body too large')); req.destroy(); }
    });
    req.on('end', resolve);
    req.on('error', reject);
  }).catch(() => null);

  let parsed;
  try { parsed = JSON.parse(body); }
  catch (e) { return json(res, 400, { error: 'invalid JSON' }); }
  if (!parsed || typeof parsed !== 'object') return json(res, 400, { error: 'invalid JSON' });

  const { sub, reminders = [], completedIds = [] } = parsed;
  if (!validSubscription(sub)) return json(res, 400, { error: 'invalid push subscription' });
  if (!qstash) return json(res, 503, { error: 'QSTASH_TOKEN not configured on server' });

  // --- 1. persist the subscription (in-memory; see header note) ---
  const deviceId = Buffer.from(sub.endpoint).toString('base64url').slice(-24);
  const dev = devices.get(deviceId) || { sub, schedule: new Map() };
  dev.sub = sub;
  devices.set(deviceId, dev);

  // --- 1b. "disable push": cancel every queued schedule for this device ---
  if (parsed.delete === true) {
    for (const [, msgId] of dev.schedule) {
      fetch(QSTASH_BASE + '/v2/messages/' + msgId, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + process.env.QSTASH_TOKEN },
      }).catch(() => {});
    }
    const n = dev.schedule.size;
    dev.schedule.clear();
    return json(res, 200, { ok: true, cancelled: n, pending: 0 });
  }

  // --- 2. expand the desired schedule ---
  const now = Date.now();
  const doneSet = new Set(completedIds);
  const wanted = new Map(); // schedId → { r, atMs }
  for (const r of reminders) {
    if (!r || !r.id || doneSet.has(r.id)) continue;
    for (const atMs of occurrences(r, now)) wanted.set(schedId(deviceId, r.id, atMs), { r, atMs });
  }

  // --- 3. cancel schedules that are no longer wanted ---
  // (QStash cancel endpoint: DELETE /v2/messages/{messageId} — works for
  //  pending scheduled messages. Failures are non-fatal: worst case the
  //  send endpoint delivers a stale alert, deduped by notification tag.)
  for (const [sid, msgId] of dev.schedule) {
    if (wanted.has(sid)) continue;
    dev.schedule.delete(sid);
    fetch(QSTASH_BASE + '/v2/messages/' + msgId, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + process.env.QSTASH_TOKEN },
    }).catch(() => {});
  }

  // --- 4. schedule what's missing ---
  let scheduled = 0, failed = 0, lastError = '';
  const target = process.env.PUSH_TARGET_URL ||
    ('https://' + (req.headers['x-forwarded-host'] || req.headers.host) + '/api/send');

  for (const [sid, { r, atMs }] of wanted) {
    if (dev.schedule.has(sid)) continue;  // already queued correctly
    try {
      const { messageId } = await qstash.publishJSON({
        url: target,
        // QStash delay semantics: seconds from now.
        delay: Math.max(1, Math.round((atMs - now) / 1000)),
        // One id per device+reminder+occurrence: a re-sync (cold start, a
        // second browser tab, another lambda instance) cannot queue it twice.
        deduplicationId: sid,
        body: {
          sub, reminder: {
            id: r.id, title: r.title, notes: r.notes || '',
            at: atMs, when: r.when || '',
            category: r.category || '',
          },
        },
        headers: {
          'content-type': 'application/json',
          // Proves to /api/send that THIS request came from our own scheduler
          // when the QStash signing keys are not configured.
          'x-switchr-secret': process.env.APP_SECRET || '',
        },
      });
      dev.schedule.set(sid, messageId);
      scheduled++;
    } catch (e) {
      failed++;
      lastError = e && e.message ? e.message : String(e);
    }
  }

  json(res, 200, {
    ok: true, deviceId, scheduled, failed,
    error: failed ? lastError : undefined,
    pending: dev.schedule.size,
  });
};
