/* The game's side of the multiplayer Town Square.
 *
 * shim_yaha.c hands two-way streams to Module.crkStream. The square's stream (ck.lobby.LobbyService/LobbyStream)
 * is carried over a WebSocket to the square server (square-server/), as JSON with the game's own field names;
 * this file turns the game's messages into that and back. A few friends play together, so everybody is in channel 1.
 * The mini-games go the same way: first the matchmaker's stream (who plays along), then one stream per match.
 * Another server for testing: localStorage['crk.square'] = 'ws://127.0.0.1:8790'. */
(function () {
  'use strict';
  var SERVER = 'wss://crk.zaddy.space', open = {};
  /* stream -> [what the server is told first, the game's request message, its answer] */
  var PATHS = { '/ck.lobby.LobbyService/LobbyStream': [{ request: { enter: { language: 0, channel: 1, language_code: 'en' } } }, 'ck.lobby.LobbyStreamRequest', 'ck.lobby.LobbyStreamResponse'],
    '/ck.matchmaker.MatchmakerService/MatchmakerStream': [{ match: true }, 'ck.matchmaker.MatchmakerStreamRequest', 'ck.matchmaker.MatchmakerStreamResponse'] };
  [['quiz', 'Quiz'], ['tree', 'Tree'], ['race', 'BlockRace'], ['herd', 'Herd'], ['beat', 'Beat'], ['stack', 'Stack']].forEach(function (g) {
    PATHS['/ck.lobby.' + g[1] + 'Service/' + g[1] + 'Stream'] = [{ game: g[0] }, 'ck.lobby.' + g[1] + 'StreamRequest', 'ck.lobby.' + g[1] + 'StreamResponse']; });
  Module.crkGen = (function () {      /* a copy of square-server/gen.js, put here by tools/squaredata.py */
/* gen.js begins */
// What a round is made of. Used by the square server for matches and, copied into crk-square.js, by the game's own practice rounds.
function pickBy(weights, rnd) { let n = rnd() * weights.reduce((a, b) => a + b, 0); for (let i = 0; i < weights.length; i++) if ((n -= weights[i]) < 0) return i; return weights.length - 1; }
// a trunk: 0 bare, 1 branch left, 2 branch right, 3 a hard piece. A cookie must be able to change sides between two opposite branches.
function makeTree(n, rnd) {
  const t = [0, 0, 0, 0]; let side = 0, hard = 30;
  while (t.length < n) {
    const last = t[t.length - 1];
    if (t.length >= hard) { t.push(0, 3, 0); hard = t.length + 30 + Math.floor(rnd() * 25); side = 0; continue; }
    if (rnd() < 0.38) { t.push(0); continue; }
    const want = side && rnd() < 0.45 ? side : 1 + Math.floor(rnd() * 2);
    if (last && last !== want) t.push(0); t.push(side = want);
  }
  return t.slice(0, n);
}
// the tune: notes of rising difficulty, each a row of nails (0 straight, 1 bent)
function makeBeat(D, rnd) {
  const notes = [];
  D.beatSessions.forEach(([level, count]) => { const l = D.beatNotes.filter(n => n[1] === level); for (let i = 0; i < count; i++) { const n = l[pickBy(l.map(x => x[2]), rnd)]; notes.push({ id: n[0], beats: n[3].map((h, pos) => ({ pos, hit_type: h - 1 })).filter(b => b.hit_type >= 0) }); } });
  return notes;
}
// falling cakes: rows that come down one after the other, a row every r.pace ms, 15 rows from top to bottom
function makeStack(D, rnd) {
  let row = 0, drop = 0;
  return D.stackRounds.map(r => {
    const all = D.stackIngredients.slice().sort(() => rnd() - 0.5).slice(0, r.count), special = {}, plain = all.slice(r.special.length);
    r.special.forEach((v, i) => { special[all[i]] = v; });
    const rows = [], n = Math.ceil(r.ms / r.pace);
    for (let i = 0; i < n; i++) {
      const drops = [], left = r.rails.slice();
      for (let s = 0; s < left.length && drops.length < r.most; s++) if (rnd() >= r.empty) {
        const rail = pickBy(left, rnd), sp = Object.keys(special); left[rail] = 0;
        drops.push({ id: ++drop, rail, ingredient_data_id: sp.length && rnd() < r.specialRate ? +sp[Math.floor(rnd() * sp.length)] : plain[Math.floor(rnd() * plain.length)] });
      }
      rows.push({ id: ++row, drops });
    }
    return { number: r.n, ms: r.ms, pace: r.pace, ingredients: all.sort((a, b) => D.stackIngredients.indexOf(a) - D.stackIngredients.indexOf(b)), special, rows };
  });
}
/* gen.js ends */
    return { tree: makeTree, beat: makeBeat, stack: makeStack };
  })();
  function server() { return localStorage.getItem('crk.square') || SERVER; }
  function secret() {      /* tells the server it is the same player again; other players never see it */
    var s = localStorage.getItem('crk.square.secret');
    if (!/^[0-9a-f]{32}$/.test(s || '')) {
      s = Array.from(crypto.getRandomValues(new Uint8Array(16)), function (b) { return (b < 16 ? '0' : '') + b.toString(16); }).join('');
      localStorage.setItem('crk.square.secret', s);
    }
    return s;
  }
  Module.crkSecret = secret; Module.crkSquareAddress = server;      /* for crk-social.js */
  /* what the others see of this player, from the save */
  function profile() {
    var c = Module.crkCodec, k = c.kingdom() || {}, me = ((k.cookies || {}).custom_cookie || {}).custom_cookie_value || {}, looks = {};
    ((k.inventory || {}).cookie_looks || []).forEach(function (l) {
      if ((l.preset_slots || []).indexOf(me.preset_slot || 0) >= 0) looks[l.data_id] = Array.from(c.encode('ck.game.CookieLookColor', l.color || { default: {} }));
    });
    var p = { kingdom_name: k.name || 'Kingdom', custom_cookie_name: me.name || 'MyCookie', custom_cookie_voice_data_id: me.voice_data_id || 0, equipped_cookie_looks: looks };
    if (k.profile_title_data_id_value) p.profile_title_data_id_value = k.profile_title_data_id_value;
    return p;
  }
  /* times on the wire are the server's; the game compares them with this computer's clock */
  function shift(o, by) {
    if (!o || typeof o !== 'object') return;
    if (typeof o.current_time_millis === 'string') { if (o.current_time_millis !== '0') o.current_time_millis = String(Number(o.current_time_millis) + by); return; }
    Object.keys(o).forEach(function (n) { shift(o[n], by); });
  }
  /* the server knows this player by a public name, the game by its account: swap the one for the other wherever it stands */
  function rename(o, from, to) {
    if (!o || typeof o !== 'object') return;
    Object.keys(o).forEach(function (n) { if (o[n] === from) o[n] = to; else rename(o[n], from, to); });
  }
  /* what everybody found together for Lost & Found today: remembered here, since the square server keeps nothing when it is empty */
  function today() { return Math.floor((Date.now() + 324e5) / 864e5); }
  function found(n) { var a = (localStorage.getItem('crk.square.found') || '').split(':'), b = +a[0] === today() ? +a[1] || 0 : 0; if (n > b) localStorage.setItem('crk.square.found', today() + ':' + (b = n)); return b; }
  function countFinds(r) {
    var c = ((r.current_lobby_channel_state || {}).event_state || {}).interaction_counts || {}, e = (r.user_action || {}).event_interacted, l = Module.crkCodec.isLost;
    Object.keys(c).forEach(function (id) { if (l(id)) found(Number(c[id])); }); e = e && (e.server_group_interacted || e.channel_interacted); if (e && l(e.target_event_data_id)) found(Number(e.interaction_count));
  }
  function finish(s, status, message) {
    if (s.ended) return; s.ended = true;
    var tr = { 'grpc-status': String(status), 'server-date-time': String(Date.now()) }; if (message) tr['grpc-message'] = message;
    s.out.push({ end: { status: 200, headers: {}, body: new Uint8Array(0), trailers: tr } }); s.wake();
  }
  /* being in the square earns rewards; counted every minute, so that closing the page loses little */
  function startTime(s) { Module.crkCodec.squareTime('in'); s.clock = setInterval(function () { Module.crkCodec.squareTime('tick'); }, 60000); }
  function stopTime(s) { if (!s.clock) return; clearInterval(s.clock); s.clock = 0; Module.crkCodec.squareTime('out'); }
  Module.crkStream = {
    open: function (id, uri, headers, wake) {
      if (/\/ck\.game\.UserService\/GetNotificationStream$/.test(uri) && Module.crkSocial) { var q = open[id] = { wake: wake, out: [], ended: false, told: true }; Module.crkSocial.stream(q); return true; }      /* news about friends, chat and letters */
      var kind = PATHS[uri.replace(/^[a-z]+:\/\/[^/]+/i, '').split('?')[0]], game; if (!kind) return false; game = kind[0].game;
      if (game) Module.crkTwoButtons = game === 'tree' || game === 'beat' || game === 'stack';
      var s = open[id] = { wake: wake, out: [], wait: [], buf: new Uint8Array(0), ended: false, ready: false, me: '', by: null, kind: kind, isSquare: !!kind[0].request }, ws, timer;
      console.log('[crk] square: connecting to ' + server() + ' for ' + kind[1]);
      try { ws = s.ws = new WebSocket(server() + '/square'); } catch (e) { finish(s, 14, 'the square cannot be reached'); return true; }
      timer = setTimeout(function () { if (!s.ready) { finish(s, 14, 'the square does not answer'); ws.close(); } }, 12000);
      ws.onopen = function () { ws.send(secret()); };
      ws.onmessage = function (e) {
        var m = JSON.parse(e.data);
        if (m.you) { s.me = m.you; s.ready = true; clearTimeout(timer); if (!s.ended && s.isSquare) startTime(s); console.log('[crk] square: connected'); if (s.isSquare) kind[0].request.enter.found = found(0); ws.send(JSON.stringify(kind[0])); s.wait.forEach(function (t) { ws.send(t); }); s.wait = []; return; }
        if (s.ended) return;
        var by = Date.now() - m.now; if (s.by === null || by < s.by) s.by = by;       /* the quickest message shows the clocks' difference best */
        shift(m.responses, s.by);
        rename(m.responses, s.me, Module.crkCodec.account().mid);
        if (s.isSquare) m.responses.forEach(countFinds);
        if (game) m.responses.forEach(function (r) { var e = (r.game_event || {}).game_event; if (e && (e.game_start || e.game_started) && !s.paid) { s.paid = true; Module.crkCodec.gameStarted(game); } });
        if (m.result) Module.crkCodec.gameEnded(m.result);      /* before the game hears that it is over: it asks for its prize then */
        /* the square puts several answers in one message, the others one in each */
        (s.isSquare ? [{ responses: m.responses }] : m.responses.map(function (r) { return r.event ? r : { response: r }; })).forEach(function (o) { s.out.push(Module.crkCodec.frame(Module.crkCodec.encode(kind[2], o))); }); s.wake();
      };
      ws.onclose = function (e) { clearTimeout(timer); stopTime(s); console.log('[crk] square: closed ' + e.code + ' ' + e.reason); finish(s, s.leaving || e.code === 1000 ? 0 : 14, s.leaving ? '' : 'the square was left'); };
      return true;
    },
    send: function (id, bytes) {      /* bytes may hold part of a message, or several */
      var s = open[id]; if (!s || s.ended || s.told) return;
      var b = new Uint8Array(s.buf.length + bytes.length); b.set(s.buf); b.set(bytes, s.buf.length);
      while (b.length >= 5) {
        var n = new DataView(b.buffer, b.byteOffset).getUint32(1); if (b.length < 5 + n) break;
        var m = Module.crkCodec.decode(s.kind[1], b.slice(5, 5 + n)), kind = Object.keys(m.request || m)[0]; b = b.slice(5 + n);
        if (!kind) continue;
        if (kind === 'join' && s.isSquare) Module.crkTwoButtons = false;      /* back in the square one walks */
        if (kind === 'join' || kind === 'sync_profile') m.profile = profile();
        if (kind === 'leave') s.leaving = true;
        var t = JSON.stringify(m); if (s.ready) s.ws.send(t); else s.wait.push(t);
      }
      s.buf = b;
    },
    next: function (id) { var s = open[id]; return s && s.out.length ? s.out.shift() : null; },
    close: function (id) { var s = open[id]; if (!s) return; s.ended = true; stopTime(s); delete open[id]; if (s.told) Module.crkSocial.unstream(s); if (s.ws) s.ws.close(); }
  };
})();
