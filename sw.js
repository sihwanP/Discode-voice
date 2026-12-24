/* 우리들의 디코방 보이스 · Service Worker
 * 같은 출처(origin)의 정적 앱 셸만 캐시한다.
 * Trystero(Nostr WebSocket)·WebRTC·STUN/TURN 같은 외부/실시간 요청은 절대 가로채지 않는다.
 * - 페이지(navigation) : network-first (새 배포가 바로 보이도록), 오프라인일 때만 캐시
 * - 정적 파일         : cache-first + 백그라운드 갱신
 */
const CACHE_NAME = 'dvp-voice-v1.0.0';
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './app.js',
  './trystero-nostr.mjs',
  './icon-192.png',
  './icon-512.png',
  './maskable-512.png',
  './favicon-64.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS.map((url) => new Request(url, { cache: 'reload' }))))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isDocument(request) {
  return request.mode === 'navigate' ||
    ((request.headers.get('accept') || '').indexOf('text/html') !== -1);
}

function putInCache(request, response) {
  if (!response || response.status !== 200 || response.type !== 'basic') return;
  const copy = response.clone();
  caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // 외부(CDN·Nostr 릴레이·TURN 등) 요청은 손대지 않는다.
  if (url.origin !== self.location.origin) return;

  if (isDocument(request)) {
    event.respondWith(
      fetch(request)
        .then((response) => { putInCache(request, response); return response; })
        .catch(() => caches.match(request, { ignoreSearch: true })
          .then((hit) => hit || caches.match('./index.html')))
    );
    return;
  }

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((hit) => {
      const network = fetch(request)
        .then((response) => { putInCache(request, response); return response; })
        .catch(() => hit);
      return hit || network;
    })
  );
});
