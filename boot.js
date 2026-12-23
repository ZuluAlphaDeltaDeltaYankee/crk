/* Starts the game on a plain web host. The service worker (coi-sw.js) must be in charge of the page first: it adds the headers that
 * threads need and joins the split resource files. Then index.js is loaded, and the loader is told how far things are. */
(function () {
  var L = window.PortLoader, sum = function (re) { var n = 0; for (var k in CRK_PARTS) if (re.test(k)) n += CRK_PARTS[k].sizes.reduce(function (a, b) { return a + b; }, 0); return n; };
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return L.fail('This browser cannot run the game here: it needs https and service workers (private windows may block them).');
  function reloadOnce() {
    var n = +(sessionStorage.getItem('crk.swreload') || 0);
    if (n >= 3) { sessionStorage.removeItem('crk.swreload'); return L.fail('The game could not switch on what it needs in this browser. Try Chrome or Edge on a computer.'); }
    sessionStorage.setItem('crk.swreload', n + 1); location.reload();
  }
  navigator.serviceWorker.register('coi-sw.js', { updateViaCache: 'none' }).then(function () { return navigator.serviceWorker.ready; }).then(function () {
    if (!navigator.serviceWorker.controller || !window.crossOriginIsolated) return reloadOnce();
    sessionStorage.removeItem('crk.swreload'); start();
  }).catch(function (e) { L.fail('Could not start: ' + e.message); });

  function start() {
    var code = 0;
    window.crkGotCode = function (n) { code += n; L.codeProgress(code); };
    window.crkGotData = function (n) { L.assetProgress(n); };
    L.codeTotal(sum(/\.wasm$/)); L.assetTotal(sum(/\.data$/));
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
    caches.keys().then(function (k) { k.forEach(function (x) { if (/^crk-core-/.test(x) && x !== 'crk-core-' + CRK_BUILD) caches.delete(x); }); }).catch(function () {});
    Module.onRuntimeInitialized = function () { L.starting(); };
    /* what the loader waits for: frames shown and something drawn */
    var P = WebGL2RenderingContext.prototype, gpu = Module.uewg = { draws: 0 }, real = {};
    ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced'].forEach(function (f) { real[f] = P[f]; P[f] = function () { gpu.draws++; return real[f].apply(this, arguments); }; });
    Module.uewPresents = 0;
    var t = setInterval(function () { try { Module.uewPresents = Number(Module._arecomp_frame_count()); } catch (e) {} }, 100);
    window.addEventListener('game-ready', function () { clearInterval(t); for (var f in real) P[f] = real[f]; document.getElementById('canvas').focus(); }, { once: true });
    var s = document.createElement('script'); s.src = 'index.js?v=256ca73b4c'; s.onerror = function () { L.fail('Could not download index.js. Refresh to try again.'); };
    document.body.appendChild(s);
  }
})();
