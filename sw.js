// Tank-App/sw.js
// Strategie: "Network First" für die eigenen Dateien.
// Online wird immer die aktuelle Version geladen (und im Cache aktualisiert),
// offline wird aus dem Cache geliefert. CACHE_NAME muss daher nur noch
// erhöht werden, wenn sich die Liste der App-Dateien (APP_SHELL) ändert.
const CACHE_NAME = 'tanken-cache-v7';
const APP_SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
  );
  // Neuen Worker sofort aktivieren
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Alte Caches löschen
      const cacheNames = await caches.keys();
      await Promise.all(
        cacheNames
          .filter((name) => name !== CACHE_NAME)
          .map((name) => caches.delete(name))
      );
      // Sofort die Kontrolle über alle offenen Fenster übernehmen
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);

  // Nur eigene GET-Anfragen behandeln. API-Aufrufe (Tankerkönig, ORS)
  // laufen ungecacht direkt ins Netz.
  if (request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }

  event.respondWith(networkFirst(request));
});

async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response.ok) {
      cache.put(request, response.clone());
    }
    return response;
  } catch (err) {
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const index = await cache.match('./index.html');
      if (index) return index;
    }
    throw err;
  }
}
