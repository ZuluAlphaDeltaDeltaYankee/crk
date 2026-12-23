/* Plays the game's sound: the native side (runtime/src/shim_opensl.c) writes 16-bit stereo into a ring in shared memory, an
 * AudioWorklet reads it there. ring: wr, rd, beat, underruns (uint32), then the samples. */
(function () {
  'use strict';
  var worklet = 'registerProcessor("crk-out", class extends AudioWorkletProcessor {' +
    'constructor(o) { super(); const p = o.processorOptions; this.h = new Int32Array(p.sab, p.ptr, 4); this.s = new Int16Array(p.sab, p.ptr + 16, p.ring * 2); this.m = p.ring - 1; this.low = p.low; this.play = false; this.g = 0; this.on = true; this.port.onmessage = () => { this.on = false; }; }' +
    'process(_, out) { const L = out[0][0], R = out[0][1] || L, n = L.length, h = this.h, s = this.s, m = this.m; if (!this.on) return false;' +
      'const wr = Atomics.load(h, 0); let rd = Atomics.load(h, 1), fill = (wr - rd) | 0;' +
      /* after a pause the writer has moved on without us: take the newest part */
      'if (fill < 0 || fill > (m + 1) * 0.6) { rd = (wr - this.low) | 0; fill = this.low; this.g = 0; }' +
      'if (!this.play && fill >= this.low) this.play = true;' +
      'if (this.play && fill < n) { this.play = false; this.g = 0; Atomics.add(h, 3, 1); }' +
      'if (this.play) { for (let i = 0; i < n; i++) { const k = ((rd + i) & m) * 2; if (this.g < 1) this.g = Math.min(1, this.g + 1 / 256); L[i] = s[k] / 32768 * this.g; if (R !== L) R[i] = s[k + 1] / 32768 * this.g; } rd = (rd + n) | 0; }' +
      'Atomics.store(h, 1, rd); Atomics.add(h, 2, 1); return true; } });';
  var ctx = null, ready = null, nodes = {};
  function wake() { if (ctx && ctx.state === 'suspended' && document.visibilityState !== 'hidden') ctx.resume().catch(function () {}); }
  ['pointerdown', 'pointerup', 'touchend', 'keydown', 'click'].forEach(function (e) { addEventListener(e, wake, { capture: true, passive: true }); });   /* browsers allow sound only after one of these */
  document.addEventListener('visibilitychange', function () { if (!ctx) return; if (document.visibilityState === 'hidden') ctx.suspend(); else wake(); });
  globalThis.crkAudio = {
    open: function (sab, ptr, rate, ring) {
      try {
        if (!ctx) { ctx = new AudioContext({ sampleRate: rate, latencyHint: 'interactive' }); ready = ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([worklet], { type: 'text/javascript' }))); }
        ready.then(function () {
          var n = nodes[ptr] = new AudioWorkletNode(ctx, 'crk-out', { numberOfInputs: 0, outputChannelCount: [2], processorOptions: { sab: sab, ptr: ptr, ring: ring, low: Math.round(ctx.sampleRate * 0.04) } });
          n.connect(ctx.destination); wake(); console.log('[sound] playing through the browser, ' + ctx.sampleRate + ' Hz, ' + ctx.state);
        }).catch(function (e) { console.warn('[sound] ' + e); });
      } catch (e) { console.warn('[sound] ' + e); }
    },
    close: function (ptr) { var n = nodes[ptr]; if (n) { n.port.postMessage(0); n.disconnect(); delete nodes[ptr]; } },
    /* for tests: the state, and what is in the ring */
    state: function () { return ctx && ctx.state; }, last: null
  };
  var open = crkAudio.open; crkAudio.open = function (sab, ptr, rate, ring) { crkAudio.last = { sab: sab, ptr: ptr, rate: rate, ring: ring }; open(sab, ptr, rate, ring); };
})();
