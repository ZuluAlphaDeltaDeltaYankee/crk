/* Decodes the game's videos. The native side (runtime/src/shim_media.c) reads the packets out of the file and leaves them in shared
 * memory; a worker here decodes them with the browser's decoder and writes I420 pictures and 16-bit sound back. The places in the
 * shared block are those of shm_t there. The page itself only starts the worker, so drawing is not held up. */
(function () {
  'use strict';
  function work() {
    var NIN = 8, NOUT = 16;
    var now = function () { return performance.now(); };
    function Codec(q) {
      var h = new Int32Array(q.sab, q.m, 160), d = new Float64Array(q.sab, q.m, 96), inB = new Uint8Array(q.sab, q.inP, q.inCap * NIN), outB = new Uint8Array(q.sab, q.outP, q.outCap * q.nout);
      var outS = new Int16Array(q.sab, q.outP, q.outCap * q.nout / 2), L = function (i) { return Atomics.load(h, i); }, S = function (i, v) { Atomics.store(h, i, v); };
      var dec = null, gen = 0, qTail = 0, pending = [], busy = false, needKey = true, last = 0, ending = false, dead = false, tmp = null, nal = q.video ? (q.desc[4] & 3) + 1 : 0, sig = '';
      function bad(e) { if (dead) return; postMessage('[video] ' + q.codec + ': ' + e); S(1, 1); Atomics.notify(h, 2); }
      function make() {
        var g = gen, o = { output: function (f) { if (dead || g !== gen) f.close(); else { pending.push(f); pump(); } }, error: function (e) { if (g === gen) bad(e); } };
        try {
          if (q.video) { dec = new VideoDecoder(o); dec.configure({ codec: q.codec, description: q.desc, codedWidth: q.a & 65535, codedHeight: q.a >>> 16 }); }
          else { dec = new AudioDecoder(o); dec.configure(Object.assign({ codec: q.codec, sampleRate: q.a & 0xfffff, numberOfChannels: q.a >>> 20 }, q.desc.length ? { description: q.desc } : {})); }
        } catch (e) { bad(e); }
        needKey = true; ending = false;
      }
      function hasKey(b) { for (var p = 0; p + nal < b.length;) { var n = 0; for (var i = 0; i < nal; i++) n = n * 256 + b[p + i]; if ((b[p + nal] & 31) === 5) return true; p += nal + n; } return false; }
      function feed() {
        while (qTail < L(122) && !ending && pending.length < (q.video ? 3 : 8) && dec.decodeQueueSize < 8) {
          var i = h[124 + qTail % NIN], n = h[132 + i], fl = h[140 + i], us = d[74 + i]; qTail++;
          if (n > 0) {
            var b = inB.slice(i * q.inCap, i * q.inCap + n), key = !q.video || hasKey(b); if (key) needKey = false;
            if (!needKey) dec.decode(q.video ? new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: us, data: b }) : new EncodedAudioChunk({ type: 'key', timestamp: us, data: b }));
          }
          S(16 + i, 0);
          if (fl & 4) { ending = true; (function (g) { dec.flush().then(function () { if (g === gen && !dead) { pending.push(null); pump(); } }, function (e) { if (g === gen) bad(e); }); })(gen); }
        }
      }
      function emit(i, size, us, flags) { h[56 + i] = size; h[72 + i] = flags; d[44 + i] = us; var n = L(2); h[24 + n % NOUT] = i; S(40 + i, 1); S(2, n + 1); Atomics.notify(h, 2); }
      function format(a) { var s = a.join(); if (s === sig) return; sig = s; if (q.video) { h[4] = a[0]; h[5] = a[1]; h[6] = a[2]; h[7] = a[3]; } else { h[8] = a[0]; h[9] = a[1]; } Atomics.add(h, 3, 1); }
      async function picture(f, i) {
        var r = f.visibleRect, w = r.width, y = r.height, ew = w + (w & 1), ey = y + (y & 1), n = ew * ey, size = n * 3 / 2, at = i * q.outCap; if (size > q.outCap) throw new Error('the picture is larger than the file says');
        if (f.format === 'I420') await f.copyTo(outB.subarray(at, at + size), { layout: [{ offset: 0, stride: ew }, { offset: n, stride: ew / 2 }, { offset: n * 5 / 4, stride: ew / 2 }] });
        else if (f.format === 'NV12') {
          if (!tmp || tmp.length < size) tmp = new Uint8Array(size);
          await f.copyTo(tmp, { layout: [{ offset: 0, stride: ew }, { offset: n, stride: ew }] });
          outB.set(tmp.subarray(0, n), at); for (var u = at + n, v = at + n * 5 / 4, p = n; p < size; p += 2) { outB[u++] = tmp[p]; outB[v++] = tmp[p + 1]; }
        } else throw new Error('picture format ' + f.format);
        var c = f.colorSpace || {}; format([w, y, { bt709: 1, bt470bg: 2, smpte170m: 4, 'bt2020-ncl': 6 }[c.matrix] || 0, c.fullRange === true ? 1 : c.fullRange === false ? 2 : 0]); return size;
      }
      function sound(f, i) {
        var n = f.numberOfFrames, c = f.numberOfChannels, at = i * q.outCap / 2; if (n * c * 2 > q.outCap) throw new Error('a sound packet of ' + n);
        var b = new Float32Array(n); for (var k = 0; k < c; k++) { f.copyTo(b, { planeIndex: k, format: 'f32-planar' }); for (var j = 0; j < n; j++) { var x = b[j]; outS[at + j * c + k] = x >= 1 ? 32767 : x <= -1 ? -32768 : x * 32767; } }
        format([f.sampleRate, c]); return n * c * 2;
      }
      async function pump() {
        if (dead) return; if (busy) return; busy = true;
        try {
          for (;;) {
            var g = L(121);
            if (g === -1) { dead = true; pending.forEach(function (f) { if (f) f.close(); }); if (dec && dec.state !== 'closed') dec.close(); h = null; new Int32Array(q.sab, q.m, 1).fill(0); Atomics.store(new Int32Array(q.sab, q.m, 1), 0, -1); return; }
            if (g !== gen) {      /* flushed: forget everything on the way and begin anew */
              gen = g; pending.forEach(function (f) { if (f) f.close(); }); pending = []; qTail = 0; if (dec && dec.state !== 'closed') dec.close(); make();
              for (var i = 0; i < NIN; i++) S(16 + i, 0); for (i = 0; i < NOUT; i++) S(40 + i, 0); S(2, 0); S(0, g); Atomics.notify(h, 2); continue;
            }
            if (L(1)) break;
            feed();
            var slot = -1; for (i = 0; i < q.nout; i++) if (!L(40 + i)) { slot = i; break; }
            if (!pending.length || slot < 0) break;
            var f = pending.shift(); if (!f) { emit(slot, 0, last, 4); continue; }
            try { var size = q.video ? await picture(f, slot) : sound(f, slot); last = f.timestamp; if (L(121) === gen) emit(slot, size, f.timestamp, 0); } finally { f.close(); }
          }
        } catch (e) { bad(e); } finally { busy = false; }
      }
      make(); postMessage('[video] decoder ' + q.codec + (q.video ? ' ' + (q.a & 65535) + 'x' + (q.a >>> 16) : ''));
      (async function () { while (!dead) { var v = L(120), t = now(); await pump(); if (dead) break; var r = Atomics.waitAsync(h, 120, v, 250); if (r.async) await r.value; else if (now() - t < 0.1) await 0; } })();
    }
    onmessage = function (e) { new Codec(e.data); };
  }
  var worker = null;
  globalThis.crkVideo = {
    count: 0,
    open: function (memory, m, inP, inCap, outP, outCap, nout, video, name, desc, descN, a) {
      var sab = memory.buffer, b = new Uint8Array(sab);
      try {
        if (typeof VideoDecoder === 'undefined' || typeof AudioDecoder === 'undefined' || !Atomics.waitAsync) throw new Error('this browser cannot decode videos for pages');
        var s = ''; for (var i = name; b[i]; i++) s += String.fromCharCode(b[i]);
        if (!worker) { worker = new Worker(URL.createObjectURL(new Blob(['(' + work + ')()'], { type: 'text/javascript' }))); worker.onmessage = function (e) { console.log(e.data); }; worker.onerror = function (e) { console.warn('[video] ' + e.message); }; }
        worker.postMessage({ sab: sab, m: m, inP: inP, inCap: inCap, outP: outP, outCap: outCap, nout: nout, video: !!video, codec: s, desc: b.slice(desc, desc + descN), a: a }); this.count++;
      } catch (e) { console.warn('[video] ' + e); Atomics.store(new Int32Array(sab, m, 2), 1, 1); }
    }
  };
})();
