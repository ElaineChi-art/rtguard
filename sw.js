// 離線快取：先用網路、失敗才用快取（更新版本時改 V）
const V = 'rtguard-v3';
const FILES = ['./', 'index.html', 'validate.html', 'css/app.css', 'js/app.js', 'js/kernel.js', 'js/firmware.js', 'js/periph.js', 'js/cloud.js', 'js/validate.js', 'data/renode-trace.json', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/apple-touch-icon.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(r => { const c = r.clone(); caches.open(V).then(x => x.put(e.request, c)); return r; }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
