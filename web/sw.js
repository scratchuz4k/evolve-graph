// Service worker: lets the installed app open its window even when the server is down
// (the page then shows how to start it). Network first, so UI edits are never stale;
// the cache is only an offline fallback. /api/ is never cached.
const CACHE = 'evolve-graph-v8';
const SHELL = ['/', '/style.css', '/app.js', '/layout.js', '/conflict.js', '/ci.js', '/jira.js', '/jira.css', '/ticket.js', '/ticket.css', '/sentry.js', '/sentry-ui.js', '/sentry.css', '/openin.js', '/markdown.js', '/diffview.js', '/manifest.webmanifest', '/icon.svg', '/icon-192.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  e.respondWith(
    fetch(e.request)
      .then(r => {
        if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
        return r;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })
        .then(r => r || new Response('offline', { status: 503, headers: { 'Content-Type': 'text/plain' } }))),
  );
});
