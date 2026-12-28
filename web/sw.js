const CACHE_NAME = 'StuPhoto-v0.0.2-r3';
const ASSETS = [
  './',
  './index.html',
  './app.js?v=0.0.2-r3',
  './manifest.json',
  './version.json',
  './icon.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.map((key) => (key !== CACHE_NAME ? caches.delete(key) : Promise.resolve()))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = req.url;
  if (url.includes('version.json') || url.includes('api.github.com') || url.includes('raw.githubusercontent.com')) {
    return;
  }

  const reqOrigin = new URL(url).origin;
  if (reqOrigin !== self.location.origin) {
    return;
  }

  // HTML 与 JS 均采用 Network-First（网络优先，离线回退缓存），彻底避免旧版代码被缓存锁死
  const isCodeOrDoc = req.mode === 'navigate'
    || /\.html?(?:\?|$)/i.test(url)
    || /\.js(?:\?|$)/i.test(url)
    || url.endsWith('/');

  if (isCodeOrDoc) {
    event.respondWith(
      fetch(req).then((networkRes) => {
        if (networkRes && networkRes.status === 200) {
          const clone = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return networkRes;
      }).catch(() => caches.match(req).then((cached) => cached || (req.mode === 'navigate' ? caches.match('./index.html') : undefined)))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((networkRes) => {
        if (networkRes && networkRes.status === 200) {
          const clone = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return networkRes;
      });
    })
  );
});
