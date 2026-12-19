const CACHE_NAME = 'workout-cam-tracker-v5';
const NETWORK_TIMEOUT_MS = 2500;

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/styles.css',
  './js/app.js',
  './js/utils.js',
  './js/config.js',
  './js/api.js',
  './js/telegram.js',
  './js/store.js',
  './js/modal.js',
  './js/ui-workout.js',
  './js/ui-set-modal.js',
  './js/ui-settings.js',
  './js/audio.js',
  './js/wakeLock.js',
  './js/poseMath.js',
  './js/camera.js',
  './js/timers.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './vendor/mediapipe/vision_bundle.mjs',
  './vendor/mediapipe/wasm/vision_wasm_internal.js',
  './vendor/mediapipe/wasm/vision_wasm_internal.wasm',
  './vendor/mediapipe/pose_landmarker_lite.task',
];

function isImmutableHeavyAsset(pathname) {
  return (
    pathname.includes('/vendor/') ||
    pathname.includes('/icons/') ||
    pathname.endsWith('.wasm') ||
    pathname.endsWith('.task')
  );
}

function fetchWithTimeout(request, timeoutMs = NETWORK_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error('SW network timeout'));
    }, timeoutMs);

    fetch(request, { cache: 'no-cache', signal: controller.signal })
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.all(
        PRECACHE_ASSETS.map(async (assetUrl) => {
          const req = new Request(assetUrl, { cache: 'no-cache' });
          const res = await fetch(req);
          if (res && res.ok) {
            await cache.put(assetUrl, res);
          }
        })
      );
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  // Bypass: POST-запросы (в т.ч. к GAS) и сторонние домены (script.google.com, telegram.org) не перехватываем
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Навигация: Network-First с таймаутом 2500мс -> кэш ./index.html (игнорируем ?api=...)
  if (req.mode === 'navigate') {
    event.respondWith(
      fetchWithTimeout('./index.html')
        .then((networkRes) => {
          if (networkRes && networkRes.ok && networkRes.type === 'basic') {
            const clone = networkRes.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', clone));
          }
          return networkRes;
        })
        .catch(() => caches.match('./index.html').then((cached) => cached || caches.match('./')))
    );
    return;
  }

  // Тяжёлые версионируемые ассеты (MediaPipe WASM/модель, иконки): строго Cache-First
  if (isImmutableHeavyAsset(url.pathname)) {
    event.respondWith(
      caches.match(req, { ignoreSearch: true }).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((networkRes) => {
          if (networkRes && networkRes.ok && networkRes.type === 'basic') {
            const clone = networkRes.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
          }
          return networkRes;
        });
      })
    );
    return;
  }

  // Код приложения (.html, .css, .js, .webmanifest): Network-First с таймаутом 2500мс + fallback на кэш
  event.respondWith(
    fetchWithTimeout(req)
      .then((networkRes) => {
        if (networkRes && networkRes.ok && networkRes.type === 'basic') {
          const clone = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return networkRes;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }))
  );
});
