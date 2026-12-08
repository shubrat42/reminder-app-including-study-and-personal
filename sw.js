/* ===========================================================================
   Switchr service worker — offline-first app shell
   ----------------------------------------------------------------------------
   Strategy:
   - Precache the app shell (HTML, manifest, icons) on install.
   - Navigation requests: network-first with cached-shell fallback — deploys
     show up on the very next load instead of one load late; offline falls
     back to the cached shell.
   - Other same-origin GETs (e.g. icons): cache-first.
   - Google Fonts: served cache-first from a runtime cache (opaque responses
     are fine to store). Offline → falls back to the system font stack.
   =========================================================================== */

const VERSION   = 'remindly-v19'; // v19: single-banner iOS push (no re-alert flood)
const SHELL     = `${VERSION}-shell`;
const RUNTIME   = `${VERSION}-runtime`;

/* Everything the UI needs to paint with zero network. */
const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.json',
  './festivals.json',   // offline Indian festival/holiday data
  './assets/alarm.mp3', // bundled alarm ring (precached so it plays offline too)
  './assets/focus-music.m4a', // focus music loop (offline-capable)
  './icons/icon-192.png',
  './icons/icon-512.png',
];

/* ------------------------------ install ------------------------------ */
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()) // activate immediately, no waiting tab
  );
});

/* ------------------------------ activate ----------------------------- */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        // Delete every cache not belonging to the current version.
        keys.filter((k) => k !== SHELL && k !== RUNTIME)
            .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim()) // take control of open tabs at once
  );
});

/* ------------------------------ fetch -------------------------------- */
self.addEventListener('fetch', (event) => {
  const req = event.request;

  // Only handle GETs; let everything else (POST etc.) hit the network.
  if (req.method !== 'GET') return;

  // --- App navigations: network-first, cached shell when offline. ---
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          // Keep the shell cache fresh for offline fallback.
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(SHELL).then((c) => c.put('./index.html', copy));
          }
          return res;
        })
        .catch(() => caches.match('./index.html')) // offline → cached shell
    );
    return;
  }

  // --- Google Fonts: cache-first runtime cache (works offline after 1st load).
  if (req.url.startsWith('https://fonts.googleapis.com') ||
      req.url.startsWith('https://fonts.gstatic.com')) {
    event.respondWith(
      caches.match(req).then((cached) => cached || fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(RUNTIME).then((c) => c.put(req, copy));
        return res;
      }))
    );
    return;
  }

  // --- Everything else (same-origin assets): cache-first, then network. ---
  event.respondWith(
    caches.match(req).then((cached) => cached || fetch(req))
  );
});

/* ------------------------- messages / updates ------------------------ */
// Page → worker messages:
//   { type: 'SKIP_WAITING' }       → activate a freshly installed worker now
//   { type: 'ring-ack', tag }      → user turned the alert off in the app:
//                                    close the banner + stop re-alerting
self.addEventListener('message', (event) => {
  const d = event.data || {};
  if (d.type === 'SKIP_WAITING') self.skipWaiting();
  if (d.type === 'ring-ack' && d.tag) {
    ACKED.add(d.tag);
    self.registration.getNotifications({ tag: d.tag })
      .then((list) => list.forEach((n) => n.close()))
      .catch(() => {});
  }
});

/* ===========================================================================
   PUSH — true background notifications (work with the app fully closed).
   The payload arrives encrypted (aes128gcm, decrypted by the browser before
   this handler runs) and carries the ready-to-show Notification options.

   RINGING BEHAVIOUR
   A reminder is not a single "ping": the banner is posted as a persistent
   notification and then RE-ALERTED (same tag + renotify:true, so the OS plays
   its sound/vibration again) every few seconds until the user taps it, taps
   "Turn off", or RING_MS runs out. Android has no way to loop custom audio
   from a background worker, so this re-alert loop is what keeps it sounding.
   When a VISIBLE app window exists the page plays its own looping alarm
   instead and the OS alert stays silent, so the two never double up.
   =========================================================================== */

const RING_MS    = 120000;  // how long a background banner keeps re-alerting
const RING_EVERY = 4000;    // gap between re-alerts
const ACKED = new Set();    // tags the user already turned off (stops the loop)

/* iOS WebKit ignores `tag`, so re-showing a banner would stack NEW separate
   notifications (one every few seconds) instead of refreshing one. iOS also
   can't re-alert a web push with sound, so there is nothing to gain: one
   banner, left until the user taps or clears it. */
const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
               (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** Promise-based sleep for the re-alert loop. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { /* show generic */ }

  const title = data.title || '⏰ Switchr reminder';
  const tag   = data.tag || 'switchr';          // dedupes re-fires of one reminder
  const id    = (data.data && data.data.id) || '';

  event.waitUntil((async () => {
    let windows = [], appVisible = false;
    try {
      windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      appVisible = windows.some((c) => c.visibilityState === 'visible');
    } catch (e) { windows = []; }

    const opts = {
      body: data.body || '',
      tag,
      renotify: true,                     // alert again instead of silently replacing
      requireInteraction: true,           // stays until dismissed (desktop Chrome)
      icon: data.icon || '/icons/icon-192.png',
      badge: data.badge || '/icons/icon-192.png',
      vibrate: [400, 200, 400, 200, 700], // alarm-like pattern, not a single buzz
      actions: [                          // shown by Android + desktop Chrome
        { action: 'stop',   title: '🔕 Turn off' },
        { action: 'done',   title: '✅ Mark done' },
        { action: 'snooze', title: '⏰ Snooze 10m' },
      ],
      silent: appVisible,                 // visible app rings its own alarm
      data: {
        url: (data.data && data.data.url) || '/',
        id,
        category: (data.data && data.data.category) || '',
        tag,
        title,
      },
    };

    ACKED.delete(tag);                    // a fresh alert is live again
    try { await self.registration.showNotification(title, opts); }
    catch (e) { return; }

    // App on screen → it rings its chosen sound in a loop and shows its
    // "Turn off" banner; the OS stays quiet so the sounds don't stack.
    if (appVisible) {
      for (const c of windows) {
        if (c.visibilityState !== 'visible') continue;
        try { c.postMessage({ type: 'ring-start', id, title, tag }); } catch (e) {}
      }
      return;
    }

    // iOS: the banner already carries the full title/body and the OS default
    // sound; re-showing it just piles up duplicates (no tag support).
    if (IS_IOS) return;

    // App closed/backgrounded → re-alert the banner until it's turned off.
    const startedAt = Date.now();
    while (Date.now() - startedAt < RING_MS) {
      await sleep(RING_EVERY);
      if (ACKED.has(tag)) break;
      const live = await self.registration.getNotifications({ tag });
      if (!live.length) break;            // swiped away → user is done
      try { await self.registration.showNotification(title, opts); }
      catch (e) { break; }
    }
  })());
});

/* Swiped away = turned off: make sure a running re-alert loop stops. */
self.addEventListener('notificationclose', (event) => {
  const n = event.notification;
  ACKED.add((n.data && n.data.tag) || n.tag || 'switchr');
});

/* Notification interaction — Done / Snooze buttons + plain clicks.
   - Action button pressed: forward it to an open app window (postMessage) so
     the running app marks done / snoozes instantly, no reload. If no window
     is open, deep-link with ?action=&id= so the app applies it on launch.
   - Plain body click: keep the old behavior — focus/open the app. */
self.addEventListener('notificationclick', (event) => {
  const nd = event.notification.data || {};
  const action = event.action || '';           // '' for plain body clicks
  const reminderId = nd.id || '';
  ACKED.add(nd.tag || event.notification.tag || 'switchr'); // stop re-alerting
  event.notification.close();

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // Prefer a visible window, else any open one.
      const client = clientList.find((c) => c.visibilityState === 'visible') || clientList[0];

      // Any tap means "that's enough noise" — silence open app windows too.
      for (const c of clientList) {
        try { c.postMessage({ type: 'ring-stop' }); } catch (e) {}
      }

      // "Turn off": dismiss and stop. Deliberately does NOT launch the app.
      if (action === 'stop') return;

      if (action && reminderId) {
        if (client) {
          // App is open → hand over the action; it updates localStorage + UI.
          client.postMessage({ type: 'notification-action', action, reminderId });
          if ('focus' in client) client.focus();
          return;
        }
        // App fully closed → apply on next launch via URL params.
        const base = (nd.url || '/').split('?')[0];
        return self.clients.openWindow(
          base + '?action=' + encodeURIComponent(action) +
                 '&id=' + encodeURIComponent(reminderId)
        );
      }

      // Plain click → focus an existing window if one is open, else open one.
      if (client) return 'focus' in client ? client.focus() : undefined;
      return self.clients.openWindow(nd.url || '/');
    })
  );
});
