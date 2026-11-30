// Pass-through service worker: enables PWA installability without caching
// anything, so the app always loads live data exactly like the website.
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (event) { event.waitUntil(self.clients.claim()); });
self.addEventListener("fetch", function (event) {
  event.respondWith(fetch(event.request));
});
