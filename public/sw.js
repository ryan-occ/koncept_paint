/*
 * Offline support for the paint booth.
 * - The app page is fetched from the network first; only the real app page (marked by the server
 *   with X-Paint-App) is kept, so the passcode page never replaces it. Offline, the kept page opens.
 * - Hashed build files, fonts and car models are kept once fetched and served from the cache.
 * - API requests always go to the network.
 * Locking the app deletes the kept page, so a locked device needs the passcode again.
 */
const PAGE_CACHE = 'kp-page-v1';
const ASSET_CACHE = 'kp-assets-v1';

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([PAGE_CACHE, ASSET_CACHE]);
    for (const key of await caches.keys()) if (!keep.has(key)) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'lock') event.waitUntil(caches.delete(PAGE_CACHE));
});

async function page(request) {
  const cache = await caches.open(PAGE_CACHE);
  try {
    const response = await fetch(request);
    if (response.ok && response.headers.get('X-Paint-App') === '1') await cache.put('/', response.clone());
    // The server answered with the passcode page: the session is over, so forget the kept page.
    else if (response.ok) await cache.delete('/');
    return response;
  } catch {
    const kept = await cache.match('/');
    if (kept) return kept;
    return new Response('<!doctype html><meta charset="utf-8"><title>Offline</title><p style="font:16px system-ui;padding:24px">You are offline and this device has no saved copy of the paint booth yet. Open it once while online.</p>', {
      status: 503,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
}

async function asset(request) {
  const cache = await caches.open(ASSET_CACHE);
  const kept = await cache.match(request);
  if (kept) return kept;
  const response = await fetch(request);
  if (response.ok && response.type === 'basic') {
    await cache.put(request, response.clone());
    // Old builds leave hashed files behind; keep the newest 80 entries.
    const keys = await cache.keys();
    for (const key of keys.slice(0, Math.max(0, keys.length - 80))) await cache.delete(key);
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (request.mode === 'navigate') {
    event.respondWith(page(request));
    return;
  }
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/models/')) {
    event.respondWith(asset(request));
  }
});
