/* Loads the game's big files from their pieces, with progress, retries and a copy kept in the browser for the next visit.
 * Used by the page and by the worker that compiles the game code. CRK_PARTS is filled in by ghpages.py. */
var CRK_PARTS = {"cookie-primary.wasm":{"file":"cookie-primary.wasm.gz","whole":1,"sizes":[10534513]},"cookie-part0.wasm.wasm":{"file":"cookie-part0.wasm.wasm.gz","sizes":[20971520,20971520,8325257]},"cookie-part1.wasm.wasm":{"file":"cookie-part1.wasm.wasm.gz","whole":1,"sizes":[18867491]},"cookie-part2.wasm.wasm":{"file":"cookie-part2.wasm.wasm.gz","whole":1,"sizes":[20592731]},"cookie-part3.wasm.wasm":{"file":"cookie-part3.wasm.wasm.gz","whole":1,"sizes":[17425948]},"cookie-part4.wasm.wasm":{"file":"cookie-part4.wasm.wasm.gz","whole":1,"sizes":[24730023]},"index.data":{"file":"index.data","sizes":[20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,20971520,15018971],"size":1608854491}}, CRK_BUILD = 'fb4038319a77';
var crkBase = new URL('.', typeof document !== 'undefined' ? document.baseURI : self.crkHref || location.href).href;
async function crkPiece(url, size, got) {
  var store = null;
  try { store = await caches.open('crk-core-' + CRK_BUILD); var c = await store.match(url); if (c) { var b = await c.arrayBuffer(); if (b.byteLength === size) { got(size); return new Uint8Array(b); } } } catch (e) {}
  for (var tries = 0; ; tries++) {
    var n = 0;
    try {
      var r = await fetch(url + (tries ? '?again=' + tries : '')); if (!r.ok) throw new Error('HTTP ' + r.status);
      var out = new Uint8Array(size), rd = r.body.getReader();
      for (;;) { var x = await rd.read(); if (x.done) break; out.set(x.value, n); n += x.value.length; got(x.value.length); }
      if (n !== size) throw new Error('got ' + n + ' of ' + size + ' bytes');
      if (store) store.put(url, new Response(out)).catch(function () {});
      return out;
    } catch (e) {
      got(-n);
      if (tries >= 5) throw new Error('Could not download ' + url.split('/').pop() + ' (' + e.message + '). Refresh to try again.');
      await new Promise(function (f) { setTimeout(f, 1000 << tries); });
    }
  }
}
/* the pieces in order, up to four on the way at a time */
function crkPieces(name, got) {
  var p = CRK_PARTS[name], next = 0, going = [];
  function more() { while (going.length < 4 && next < p.sizes.length) { var i = next++, q = crkPiece(crkBase + (p.whole ? p.file : p.file + '.part' + String(i).padStart(3, '0')), p.sizes[i], got); q.catch(function () {}); going.push(q); } }
  more();
  return { next: async function () { if (!going.length) return null; var u = await going[0]; going.shift(); more(); return u; } };
}
/* a file as one buffer */
async function crkBuffer(name, got) {
  var p = CRK_PARTS[name], out = new Uint8Array(p.size), at = 0, it = crkPieces(name, got), u;
  while ((u = await it.next())) { out.set(u, at); at += u.length; }
  return out.buffer;
}
/* game code: a response the browser compiles while it arrives */
function crkWasm(name, got) {
  var it = crkPieces(name, got);
  var s = new ReadableStream({ pull: async function (c) { var u = await it.next(); if (u) c.enqueue(u); else c.close(); } }, { highWaterMark: 0 });
  return new Response(s.pipeThrough(new DecompressionStream('gzip')), { headers: { 'Content-Type': 'application/wasm' } });
}
