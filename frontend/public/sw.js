/* BSSAA service worker.
 *
 * Caches only the public application shell and static build assets. Requests
 * under /api and /uploads, cross-origin requests and non-GET requests are never
 * intercepted, so authenticated data (tokens, profiles, payments, admin data)
 * always goes to the network.
 */
const CACHE_VERSION = 'bssaa-static-v2';

const PRECACHE_URLS = [
  '/',
  '/offline.html',
  '/manifest.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-192-maskable.png',
  '/icon-512-maskable.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_VERSION);
    await Promise.all(PRECACHE_URLS.map(async (url) => {
      try {
        const response = await fetch(new Request(url, { cache: 'reload' }));
        if (response.ok) await cache.put(url, response);
      } catch {
        // A single failed precache entry must not abort the whole install.
      }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys.filter((key) => key !== CACHE_VERSION).map((key) => caches.delete(key)),
    );
    await self.clients.claim();
  })());
});

function isStaticAsset(pathname) {
  return pathname.startsWith('/assets/') || PRECACHE_URLS.includes(pathname);
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_VERSION);
  const cached = await cache.match(request);
  if (cached) return cached;

  const response = await fetch(request);
  if (response && response.ok && response.type === 'basic') {
    await cache.put(request, response.clone()).catch(() => {});
  }
  return response;
}

async function networkFirstNavigation(request) {
  try {
    return await fetch(request);
  } catch {
    const cache = await caches.open(CACHE_VERSION);
    const offline = await cache.match('/offline.html');
    if (offline) return offline;
    return new Response(
      '<!doctype html><title>Offline</title><h1>You are offline</h1>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
    );
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return;
  if (url.pathname === '/uploads' || url.pathname.startsWith('/uploads/')) return;
  if (request.headers.has('authorization')) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  if (isStaticAsset(url.pathname)) {
    event.respondWith(cacheFirst(request));
  }
});

/* ── Web Push ──────────────────────────────────────────────────────────────
 * Display-only handlers. They never read or write the static cache, so the
 * install/offline behaviour above is unchanged.
 *
 * The payload is built by backend/src/services/pushService.js:
 *   { title, body, url, tag, type, notification_id, campaign_id }
 * Sensitive lock-screen copy (admin review types) is already replaced on the
 * server before it reaches this handler.
 */

const NOTIFICATION_ICON = '/icon-192.png';
const NOTIFICATION_BADGE = '/icon-192-maskable.png';
const FALLBACK_URL = '/notifications';

function parsePushPayload(event) {
  if (!event.data) return {};
  try {
    const value = event.data.json();
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

/** Only http(s) targets are ever opened; anything else falls back in-app. */
function resolveTarget(rawUrl) {
  try {
    const url = new URL(rawUrl || FALLBACK_URL, self.location.origin);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url;
  } catch {
    // Unparseable -> fall through to the in-app inbox.
  }
  return new URL(FALLBACK_URL, self.location.origin);
}

self.addEventListener('push', (event) => {
  const payload = parsePushPayload(event);
  event.waitUntil(self.registration.showNotification(payload.title || 'BSSAA', {
    body: payload.body || '',
    icon: NOTIFICATION_ICON,
    badge: NOTIFICATION_BADGE,
    tag: payload.tag || undefined,
    data: {
      url: resolveTarget(payload.url).href,
      notification_id: payload.notification_id || null,
      campaign_id: payload.campaign_id || null,
      type: payload.type || null,
    },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const target = resolveTarget(data.url);

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin !== target.origin) continue;
      try { await client.navigate(target.href); } catch { /* focus is still useful */ }
      return client.focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow(target.href);
    return undefined;
  })());
});
