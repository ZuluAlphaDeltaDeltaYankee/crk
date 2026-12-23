/* Service worker for hosts that only serve files (GitHub Pages).
 * Adds the headers the threaded game needs (cross-origin isolation) and the rule that the page only talks to its own site and the
 * multiplayer server. */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
var CSP = "default-src 'self'; connect-src 'self' blob: wss://crk.zaddy.space; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob: data:; font-src 'self' data:";
function add(h) {
  h.set('Cross-Origin-Embedder-Policy', 'require-corp'); h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Resource-Policy', 'cross-origin'); h.set('Content-Security-Policy', CSP); return h;
}
self.addEventListener('fetch', function (e) {
  var q = e.request, u = new URL(q.url);
  if (u.origin !== self.location.origin || (q.cache === 'only-if-cached' && q.mode !== 'same-origin')) return;
  /* scripts and tables are checked with the host each time (a short "not changed" answer), so an updated site never mixes old and new ones */
  var fresh = q.mode !== 'navigate' && !u.pathname.includes('/cdn/') && /\.(js|json)$/.test(u.pathname);
  e.respondWith((fresh ? fetch(q, { cache: 'no-cache' }) : fetch(q)).then(function (r) { return r.status === 0 || r.type === 'opaqueredirect' ? r : new Response(r.body, { status: r.status, statusText: r.statusText, headers: add(new Headers(r.headers)) }); }));
});
