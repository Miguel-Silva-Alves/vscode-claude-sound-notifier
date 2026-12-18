// Minimal service worker: makes the app installable and lets the shell open offline.
// Network first, so a relay update is picked up on the next load.
const CACHE = 'claude-remote-v2';
const SHELL = ['/', '/index.html', '/app.js', '/style.css', '/protocol/index.js', '/manifest.webmanifest', '/icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname === '/ws') {
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(event.request, copy));
        return res;
      })
      .catch(() => caches.match(event.request).then((r) => r || caches.match('/index.html'))),
  );
});

// ---------- Push notifications ----------
// The relay only sees ciphertext: the computer seals the notification with the key it shares with this
// phone, and we decrypt it here with the keys the page mirrored into IndexedDB.

const GENERIC = { title: 'Claude Remote', body: 'Claude needs your attention', tag: 'claude-remote' };

function unb64u(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

function readKeys() {
  return new Promise((resolve) => {
    const req = indexedDB.open('claude-remote', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onerror = () => resolve(undefined);
    req.onsuccess = () => {
      const db = req.result;
      const get = db.transaction('kv').objectStore('kv').get('keys');
      get.onsuccess = () => resolve(get.result);
      get.onerror = () => resolve(undefined);
    };
  });
}

/** Same derivation as protocol/index.js (deriveSharedKey + seal), kept here because this worker is not a module. */
async function openSealed(envelope) {
  const keys = await readKeys();
  const host = keys?.hosts?.find((h) => h.room === envelope.room);
  if (!keys?.device || !host) return undefined;
  const subtle = crypto.subtle;
  const priv = await subtle.importKey('jwk', keys.device.jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const pub = await subtle.importKey('raw', unb64u(host.pk), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256);
  const hkdf = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const key = await subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: new TextEncoder().encode(`claude-remote v${envelope.v}|${host.pk}|${keys.device.pk}`),
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv: unb64u(envelope.sealed.iv), additionalData: new TextEncoder().encode('h2d') },
    key,
    unb64u(envelope.sealed.ct),
  );
  const { body } = JSON.parse(new TextDecoder().decode(plain));
  return { ...body, room: envelope.room, hostName: host.name };
}

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let n = GENERIC;
      try {
        const opened = await openSealed(event.data.json());
        if (opened) n = opened;
      } catch {
        // Unreadable (e.g. keys removed): still show something, as browsers require.
      }
      await self.registration.showNotification(n.title, {
        body: n.hostName ? `${n.body}\n${n.hostName}` : n.body,
        tag: n.tag,
        renotify: true,
        requireInteraction: !!n.requestId,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        data: { room: n.room, sessionId: n.sessionId },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { room, sessionId } = event.notification.data || {};
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const client = windows[0];
      if (client) {
        await client.focus();
        if (room && sessionId) client.postMessage({ type: 'open', room, sessionId });
        return;
      }
      const url = room && sessionId ? `/?room=${encodeURIComponent(room)}&session=${encodeURIComponent(sessionId)}` : '/';
      await self.clients.openWindow(url);
    })(),
  );
});
