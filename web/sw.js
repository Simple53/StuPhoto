const CACHE_NAME = 'StuPhoto-v0.0.4-r12';
const ASSETS = ['./', './index.html', './app.js?v=0.0.4-r12', './manifest.json', './version.json', './icon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.map((k) => (k !== CACHE_NAME ? caches.delete(k) : null)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin !== self.location.origin) return;
  if (/^\/(health|bootstrap|leaves|api\/|session\/|cache\/)|version\.json/i.test(u.pathname)) return;
  const isDocOrJs = req.mode === 'navigate' || /\.(html?|js)(\?|$)/i.test(u.pathname) || u.pathname.endsWith('/');
  if (isDocOrJs) {
    e.respondWith(
      fetch(req).then((res) => {
        if (res && res.status === 200) caches.open(CACHE_NAME).then((c) => c.put(req, res.clone()));
        return res;
      }).catch(() => caches.match(req).then((c) => c || (req.mode === 'navigate' ? caches.match('./index.html') : undefined)))
    );
    return;
  }
  e.respondWith(caches.match(req).then((c) => c || fetch(req).then((res) => {
    if (res && res.status === 200) caches.open(CACHE_NAME).then((ca) => ca.put(req, res.clone()));
    return res;
  })));
});
