/* Offline stand-in for the Cookie Run: Kingdom game servers.
 *
 * shim_yaha.c hands every gRPC request the game makes to Module.crkRpc(uri, headers, body) on the page
 * thread. This file decodes the request with the schemas recovered from the game (crk-protos.json),
 * builds a response from handlers below (or an empty default message), and keeps the player's save
 * in localStorage under "crk.save". Unknown calls are logged so handlers can be added one by one.
 */
(function () {
  'use strict';
  var SCHEMA = null;
  var SAVE_KEY = 'crk.save';
  var LOG_KEY = 'crk.rpclog';

  function loadSchema() {
    if (SCHEMA) return SCHEMA;
    var x = new XMLHttpRequest();
    x.open('GET', 'crk-protos.json', false);   /* sync: called from a blocking RPC anyway */
    x.send();
    SCHEMA = JSON.parse(x.responseText);
    return SCHEMA;
  }

  /* ---------------- protobuf wire codec ---------------- */
  // field types (descriptor.proto FieldDescriptorProto.Type)
  var T = {DOUBLE: 1, FLOAT: 2, INT64: 3, UINT64: 4, INT32: 5, FIXED64: 6, FIXED32: 7, BOOL: 8, STRING: 9,
           GROUP: 10, MESSAGE: 11, BYTES: 12, UINT32: 13, ENUM: 14, SFIXED32: 15, SFIXED64: 16, SINT32: 17, SINT64: 18};
  var REPEATED = 3;

  function Reader(buf) { this.b = buf; this.p = 0; }
  Reader.prototype.varint = function () {
    var r = 0n, s = 0n, b;
    do { b = this.b[this.p++]; r |= BigInt(b & 0x7f) << s; s += 7n; } while (b & 0x80);
    return r;
  };
  Reader.prototype.bytes = function () { var n = Number(this.varint()); var v = this.b.subarray(this.p, this.p + n); this.p += n; return v; };
  Reader.prototype.skip = function (wt) {
    if (wt === 0) this.varint(); else if (wt === 1) this.p += 8; else if (wt === 2) this.bytes(); else if (wt === 5) this.p += 4;
    else throw new Error('wire type ' + wt);
  };

  function scalarFromVarint(type, v) {
    switch (type) {
      case T.BOOL: return v !== 0n;
      case T.INT32: case T.ENUM: return Number(BigInt.asIntN(32, v));
      case T.UINT32: return Number(BigInt.asUintN(32, v));
      case T.SINT32: case T.SINT64: { var z = (v >> 1n) ^ -(v & 1n); return type === T.SINT32 ? Number(z) : z.toString(); }
      case T.INT64: return BigInt.asIntN(64, v).toString();
      default: return BigInt.asUintN(64, v).toString();
    }
  }

  function decode(typeName, buf) {
    var S = loadSchema(), m = S.messages[typeName], out = {};
    if (!m) return {_raw: buf.length};
    var byNo = {};
    m.f.forEach(function (f) { byNo[f[0]] = f; });
    var r = new Reader(buf);
    while (r.p < buf.length) {
      var tag = Number(r.varint()), no = tag >>> 3, wt = tag & 7, f = byNo[no];
      if (!f) { r.skip(wt); continue; }
      var name = f[1], type = f[2], rep = f[3] === REPEATED, v;
      if (wt === 2 && rep && type !== T.STRING && type !== T.BYTES && type !== T.MESSAGE) {   // packed
        var sub = new Reader(r.bytes()); var arr = out[name] || (out[name] = []);
        while (sub.p < sub.b.length) arr.push(readScalar(sub, type, wt === 2 ? packedWt(type) : wt));
        continue;
      }
      if (type === T.MESSAGE) v = decode(f[4], r.bytes());
      else if (type === T.STRING) v = new TextDecoder().decode(r.bytes());
      else if (type === T.BYTES) v = Array.from(r.bytes());
      else v = readScalar(r, type, wt);
      if (rep) (out[name] || (out[name] = [])).push(v); else out[name] = v;
    }
    return out;
  }
  function packedWt(type) { return (type === T.DOUBLE || type === T.FIXED64 || type === T.SFIXED64) ? 1 : (type === T.FLOAT || type === T.FIXED32 || type === T.SFIXED32) ? 5 : 0; }
  function readScalar(r, type, wt) {
    var dv = new DataView(r.b.buffer, r.b.byteOffset);
    if (wt === 1) { var p = r.p; r.p += 8;
      if (type === T.DOUBLE) return dv.getFloat64(p, true);
      var lo = BigInt(dv.getUint32(p, true)), hi = BigInt(dv.getUint32(p + 4, true)), u = (hi << 32n) | lo;
      return (type === T.SFIXED64 ? BigInt.asIntN(64, u) : u).toString(); }
    if (wt === 5) { var q = r.p; r.p += 4;
      if (type === T.FLOAT) return dv.getFloat32(q, true);
      return type === T.SFIXED32 ? dv.getInt32(q, true) : dv.getUint32(q, true); }
    return scalarFromVarint(type, r.varint());
  }

  function Writer() { this.a = []; }
  Writer.prototype.varint = function (v) {
    v = BigInt.asUintN(64, BigInt(v));
    do { var b = Number(v & 0x7fn); v >>= 7n; this.a.push(v ? b | 0x80 : b); } while (v);
  };
  Writer.prototype.tag = function (no, wt) { this.varint((no << 3) | wt); };
  Writer.prototype.bytes = function (u8) { this.varint(u8.length); for (var i = 0; i < u8.length; i++) this.a.push(u8[i]); };
  Writer.prototype.raw = function (n, fill) { var p = this.a.length; for (var i = 0; i < n; i++) this.a.push(0); fill(new DataView(new ArrayBuffer(n)), p, this); };
  Writer.prototype.finish = function () { return new Uint8Array(this.a); };

  function enumValue(typeName, v) {
    if (typeof v === 'number') return v;
    var e = loadSchema().enums[typeName];
    return e && e[v] !== undefined ? e[v] : 0;
  }
  function writeScalar(w, f, v) {
    var no = f[0], type = f[2];
    switch (type) {
      case T.DOUBLE: case T.FIXED64: case T.SFIXED64: {
        w.tag(no, 1); var dv = new DataView(new ArrayBuffer(8));
        if (type === T.DOUBLE) dv.setFloat64(0, +v, true); else dv.setBigUint64(0, BigInt.asUintN(64, BigInt(v)), true);
        for (var i = 0; i < 8; i++) w.a.push(dv.getUint8(i)); return; }
      case T.FLOAT: case T.FIXED32: case T.SFIXED32: {
        w.tag(no, 5); var d4 = new DataView(new ArrayBuffer(4));
        if (type === T.FLOAT) d4.setFloat32(0, +v, true); else d4.setUint32(0, Number(v) >>> 0, true);
        for (var j = 0; j < 4; j++) w.a.push(d4.getUint8(j)); return; }
      case T.STRING: w.tag(no, 2); w.bytes(new TextEncoder().encode(String(v))); return;
      case T.BYTES: w.tag(no, 2); w.bytes(v instanceof Uint8Array ? v : new Uint8Array(v)); return;
      case T.MESSAGE: w.tag(no, 2); w.bytes(encode(f[4], v)); return;
      case T.BOOL: w.tag(no, 0); w.varint(v ? 1 : 0); return;
      case T.ENUM: w.tag(no, 0); w.varint(enumValue(f[4], v)); return;
      case T.SINT32: case T.SINT64: { var b = BigInt(v); w.tag(no, 0); w.varint((b << 1n) ^ (b >> 63n)); return; }
      default: w.tag(no, 0); w.varint(BigInt(typeof v === 'boolean' ? +v : v)); return;
    }
  }
  /* encode(typeName, obj): obj keys are the json field names; map fields take plain objects */
  function encode(typeName, obj) {
    var S = loadSchema(), m = S.messages[typeName], w = new Writer();
    if (!m || !obj) return w.finish();
    m.f.forEach(function (f) {
      var v = obj[f[1]];
      if (v === undefined || v === null) return;
      if (f[3] === REPEATED) {
        var ent = f[4] && S.messages[f[4]];
        if (ent && ent.map && !Array.isArray(v)) {
          Object.keys(v).forEach(function (k) { writeScalar(w, f, {key: k, value: v[k]}); });
          return;
        }
        v.forEach(function (x) { writeScalar(w, f, x); });
      } else writeScalar(w, f, v);
    });
    return w.finish();
  }

  /* gRPC length-prefixed frames */
  function unframe(body) {
    var msgs = [], p = 0;
    while (p + 5 <= body.length) {
      var n = (body[p + 1] << 24 | body[p + 2] << 16 | body[p + 3] << 8 | body[p + 4]) >>> 0;
      msgs.push(body.subarray(p + 5, p + 5 + n)); p += 5 + n;
    }
    return msgs;
  }
  function frame(u8) {
    var o = new Uint8Array(5 + u8.length), n = u8.length;
    o[1] = n >>> 24 & 255; o[2] = n >>> 16 & 255; o[3] = n >>> 8 & 255; o[4] = n & 255; o.set(u8, 5);
    return o;
  }

  /* ---------------- save data ---------------- */
  var save = null;
  function loadSave() {
    if (save) return save;
    try { save = JSON.parse(localStorage.getItem(SAVE_KEY) || 'null'); } catch (e) { save = null; }
    if (!save) save = newSave();
    return save;
  }
  function persist() { try { localStorage.setItem(SAVE_KEY, JSON.stringify(save)); } catch (e) { console.warn('[crk] save failed', e); } }
  function newSave() {
    return {version: 1, created: Date.now(), userId: '1' + String(Date.now()).slice(-9), nickname: 'Offline Player'};
  }

  /* ---------------- RPC handlers ----------------
   * handlers[path] = function (req, ctx) -> plain object for the response message (json field names) */
  var handlers = {};
  /* routing: a single server group, "offline", which the player is always assigned to */
  var GROUP = 'pv';
  /* the client's server list (GameData.DTServerListData): Pure Vanilla, Hollyberry, Dark Cacao */
  var CANDIDATES = ['pv', 'hb', 'dc'];
  handlers['/ck.game.RoutingService/GetServerGroups'] = function () {
    return { server_group_infos: CANDIDATES.map(function (k) {
               return { server_group: k, server_group_comment: { no_comment: {} },
                        server_group_status: 'STATUS_NORMAL', recommended_server_per_language: ['en'] }; }),
             is_whitelist_user: false };
  };
  /* The client's C# protobuf classes leave an absent sub-message null, and game code dereferences most of
   * them unchecked. withDefaults fills every singular message field the object leaves out with an empty
   * message (itself filled the same way, down to a fixed depth). In a oneof it picks the "no_*" member
   * (the empty choice the schema provides) and leaves the group alone if the object already set one of
   * its members. Lists and maps are not filled, but the items they hold are completed. */
  function withDefaults(typeName, obj, depth, seen) {
    var S = loadSchema(), m = S.messages[typeName];
    obj = obj || {};
    seen = seen || {};
    if (!m || depth <= 0 || seen[typeName]) return obj;   /* seen: stop at a type that contains itself */
    seen[typeName] = true;
    var setOneofs = {};
    m.f.forEach(function (f) { if (f[5] != null && obj[f[1]] !== undefined) setOneofs[f[5]] = true; });
    m.f.forEach(function (f) {
      var name = f[1], type = f[2], label = f[3], sub = f[4], oneof = f[5];
      if (type !== 11 || !sub) return;
      if (label === 3) {           /* what a list or map does contain is completed the same way */
        var items = obj[name], ent = S.messages[sub]; if (!items) return;
        if (Array.isArray(items)) { items.forEach(function (x) { withDefaults(sub, x, depth - 1, seen); }); return; }
        var vf = ent && ent.map && ent.f.filter(function (e) { return e[1] === 'value'; })[0];
        if (vf && vf[2] === 11) Object.keys(items).forEach(function (k) { items[k] = withDefaults(vf[4], items[k], depth - 1, seen); });
        return;
      }
      if (oneof != null) {
        if (obj[name] !== undefined && obj[name] !== null) { obj[name] = withDefaults(sub, obj[name], depth - 1, seen); return; }   /* the chosen one is read the same way */
        if (setOneofs[oneof] || name.indexOf('no_') !== 0) return;
        obj[name] = {}; setOneofs[oneof] = true; return;
      }
      if (sub === 'ck.Time' && obj[name] === undefined) { obj[name] = nowTime(); return; }
      obj[name] = withDefaults(sub, obj[name], depth - 1, seen);
    });
    delete seen[typeName];
    return obj;
  }

  /* Notification stream: the client waits for stream_started (with the mailbox summary) before it goes on. */
  handlers['/ck.game.UserService/GetNotificationStream'] = function () {
    return { stream_started: withDefaults('ck.game.GetNotificationStreamResponse.StreamStarted', {}, 12) };
  };

  /* Game clock: the client schedules everything from the server's time, so answer with the browser's. */
  function nowTime() { return { current_time_millis: String(Date.now()) }; }
  handlers['/ck.game.TimeService/GetDateTime'] = function () { return { date_time: nowTime() }; };

  /* SignUp: the first call creates the kingdom; later calls report it as already signed up. The kingdom
   * itself is kept in localStorage ('crk.kingdom') so progress survives reloads. This is a first pass: it
   * starts from an empty kingdom and grows as the client shows which parts it needs. */
  function loadKingdom() {
    try { var k = JSON.parse(localStorage.getItem('crk.kingdom') || 'null'); if (k) return k; } catch (e) {}
    return null;
  }
  /* A new kingdom, from the game's own tables (GameData InitialCookieData, InitialInventoryData, InitialProfileData,
   * TownSegmentData.UnlockState). InitialInventoryData also lists items 1234822774 and 1361726320, which this client version has no
   * data for; they are left out. The landmarks (LANDMARKS) stand in ruins from the start. Two finished Sugar Gnome's Huts stand
   * side by side at the edge of the first land, as in the real game; the wood for the first Cookie House is a tutorial gift. */
  function startingKingdom() {
    var t = nowTime(), hut = uuid(), hut2 = uuid();
    var cookie = function (id, skin) { return { data_id: id, experience: '0', skill_level: 1, grade: 0, skin_data_id: skin }; };
    return {
      name: '', client_logic_version: 0,
      cookies: { acquired: [cookie(1733776347, 1337908550), cookie(1156347996, 1847561998), cookie(1788308175, 1498897446)],
                 cookie_skins: [{ cookie_data_id: 1733776347, acquired_skin_data_ids: [1337908550] }, { cookie_data_id: 1156347996, acquired_skin_data_ids: [1847561998] },
                                { cookie_data_id: 1788308175, acquired_skin_data_ids: [1498897446] }] },
      inventory: { currencies: { coins: '10000', crystals: '300', stamina: { points: '31', last_updated_at: t } },
                   stackable_items: [{ data_id: 1249973233, count: '2' }] },
      profiles: { selected_profile_image: { data_id: 1355791631 }, unlocked_profile_images: [{ data_id: 1355791631 }] },
      town: { unlocked_segments: UNLOCKED_SEGMENTS.map(function (id) { return { data_id: id }; }),
              structures: [hut, hut2].map(function (id) { return { id: id, data_id: 2113843119, level: 1, last_updated_at: t, construction_status: { constructed: { constructed_at: t } }, first_placed_at: { time_value: t } }; }),
              town_placement: { structure_placements: (function () { var o = {}; o[hut] = { town: { coordinates: { x: 52, y: 52 } } }; o[hut2] = { town: { coordinates: { x: 48, y: 56 } } }; return o; })() },
              historically_constructed_structure_data_ids: [1923054227, 2113843119] }
    };
  }
  var UNLOCKED_SEGMENTS = [1089407865, 1362821615, 1452001412, 1519947425, 1522142966, 1523468243, 2046990207, 2105696053];
  /* The landmarks and the plots of land made for them (TownChunkData, compared with recordings of the real game). The scenery has a
   * gap where each one belongs, so without them the kingdom shows bare ground. [structure, x, y, starts in ruins]. The fountain and what
   * comes after it are finished from the start, on land that opens later: the fountain must never be level 0, which has no filling time
   * (the game then adds an endless one to the clock and stops loading). */
  var CASTLE = 1923054227, FOUNTAIN = 2093315952, LANDMARKS = [[CASTLE, 60, -28, true], [1154199011, 8, -20, true] /* balloon dock */, [1879186013, 108, -20, true] /* train station */,
    [1472811778, 220, 47, true] /* ferry */, [FOUNTAIN, 60, -4, false] /* fountain */, [1367594639, 46, 14, false] /* Tree of Wishes */,
    [1224797349, 28, -20, false] /* arena statue */, [1958276137, 92, -4, false] /* bounties */];
  function placeLandmarks(k) {
    var t = nowTime(), place = sub(sub(k.town, 'town_placement'), 'structure_placements'), l = sub(k.town, 'structures', []);
    LANDMARKS.forEach(function (m) {
      var s = l.filter(function (x) { return x.data_id === m[0]; })[0];
      if (!s) l.push(s = { id: uuid(), data_id: m[0], level: m[3] ? 0 : 1, was_broken: m[3], last_updated_at: t, construction_status: { constructed: { constructed_at: t } }, first_placed_at: { time_value: t } });
      if (!m[3] && !s.level) { s.level = 1; s.was_broken = false; s.construction_status = { constructed: { constructed_at: t } }; }
      if (m[0] === FOUNTAIN && !s.fountain_production_value) s.fountain_production_value = { last_rewarded_at: t, last_updated_at: t };
      place[s.id] = { town: { coordinates: { x: m[1], y: m[2] } } };          /* they never move; saves from before had the castle in the middle of the first land */
    });
  }
  function saveKingdom(k) { try { localStorage.setItem('crk.kingdom', JSON.stringify(k)); } catch (e) {} }
  /* the cookies that walk about in the kingdom and can work there. A new one joins them while the limit allows; one the player has
   * sent away (known, but not in the list) stays away */
  function wakeCookies(k) {
    var a = sub(k, 'activities'), on = sub(a, 'active_cookie_data_ids', []), known = sub(k, 'cookies_seen_active', []), max = (a.active_cookie_limit || {}).int_value || 100;
    (k.cookies.acquired || []).forEach(function (c) { if (has(known, c.data_id)) return; known.push(c.data_id); if (!has(on, c.data_id) && on.length < max) on.push(c.data_id); });
  }
  /* what has to be cleared away: roll cake logs on the first land (the second main quest is about one), a tree in the Scary Forest, and
   * the obstacles that quests about other lands ask for. They stand there from the start, as the game learns of none later. The
   * tables do not say where, so each gets a free place on its land. */
  var LOG1 = 1751963477, LOG2 = 1536426180, TREE = 1561403803, START_LAND = 1362821615, FOREST = 1124506074;
  function mendFloors(k) { var t = ((k.town || {}).town_placement || {}).tile_placements || {}; Object.keys(t).forEach(function (id) { if (t[id].placements) t[id] = floorTiles(t[id].placements); }); }
  function plantObstacles(k) {
    /* a ruin is a finished building of level 0 that was broken (the game's BeforeRepairProcess); its repair is a level-up. Saves
     * from before had it waiting for materials instead, and the game drew the kingdom as if it were repaired */
    (k.town.structures || []).forEach(function (s) { if (s.was_broken && (s.level || 0) < 2 && (s.construction_status || {}).pre_construction) { s.level = 0; s.construction_status = { constructed: { constructed_at: nowTime() } }; } });
    if (k.obstacles_planted) return; k.obstacles_planted = true;
    var d = data(), place = sub(sub(k.town, 'town_placement'), 'structure_placements'), t = { current_time_millis: String(Date.now()) };
    var free = function (x, y, w, h) { return (k.town.structures || []).every(function (s) {
      var p = (place[s.id] || {}).town, z = d.sizes[s.data_id]; if (!p || !z) return true; p = p.coordinates || {}; var a = p.x || 0, b = p.y || 0;
      return x + w <= a || a + z[0] <= x || y + h <= b || b + z[1] <= y; }); };
    [[START_LAND, LOG1], [START_LAND, LOG2], [START_LAND, LOG1], [START_LAND, TREE], [FOREST, TREE]].concat(d.landObstacles).forEach(function (o, n) {
      var z = d.sizes[o[1]] || [4, 4], c = d.chunks[o[0]] || [];
      for (var i = 0; i < c.length; i++) {
        var q = c[(i + n) % c.length], x = q[0] + (q[2] - z[0] >> 1), y = q[1] + (q[3] - z[1] >> 1);
        if (!free(x, y, z[0], z[1])) continue;
        var s = newStructure(k, o[1]); s.first_placed_at = { time_value: t }; place[s.id] = { town: { coordinates: { x: x, y: y } } }; return;
      }
    });
  }
  /* the Kingdom Pass season of today, from the game's own calendar, with its daily, weekly and season missions */
  function passSeason(k) {
    var now = Date.now(), s = data().passSeasons.filter(function (x) { return x[0] <= now && now < x[1]; })[0], DAY = 864e5, m = modes();
    if (s && (k.kingdom_pass_season || {}).kingdom_season_data_id !== s[2]) k.kingdom_pass_season = { kingdom_season_data_id: s[2], mission_points: '0', start_pop_up_watched: false, no_kingdom_pass: {} };
    if (!s) return;
    [['daily_missions', 1, seoulMidnight(1)], ['weekly_missions', 2, seoulMidnight(1) + ((8 - (new Date(now + 324e5).getUTCDay() || 7)) % 7) * DAY], ['season_missions', 3, s[1]]].forEach(function (x) {
      var c = k.kingdom_pass_season[x[0]]; if (c && ((c.quests || []).length || (c.cleared_quest_data_ids || []).length) && Number(c.expires_at.current_time_millis) > now) return;
      k.kingdom_pass_season[x[0]] = { quests: Object.keys(m.passMissions).filter(function (i) { return m.passMissions[i][0] === m.passGroup[s[2]] && m.passMissions[i][1] === x[1]; }).map(function (i) { return { id: uuid(), data_id: +i, requirement_states: [{ requirement_data_index: 0, current_count: '0' }], started_at: nowTime(), period_started_at: nowTime() }; }), cleared_quest_data_ids: [], expires_at: { current_time_millis: String(x[2]) } };
    });
  }
  handlers['/ck.game.KingdomService/CollectAdditionalEvents'] = function () { return edit(function () { return {}; }); };
  handlers['/ck.game.KingdomPassSeasonService/WatchKingdomPassSeasonStartPopUp'] = function () { return edit(function (k) { if (k.kingdom_pass_season) k.kingdom_pass_season.start_pop_up_watched = true; return {}; }); };
  handlers['/ck.game.KingdomService/SignUp'] = function () {
    quietStore(60);
    var k = loadKingdom(), existed = !!k;
    if (!k) k = startingKingdom();
    else if (!k.town) { var st = startingKingdom(); Object.keys(st).forEach(function (n) { if (k[n] === undefined) k[n] = st[n]; }); }   /* a save from before kingdoms had contents */
    episodeGroups(k); sortGoods(k); (k.unlocked_contents || []).forEach(function (c) { if (!c.version) c.version = modes().unlocks[c.content_data_id] || 0; }); passSeason(k); battleModes(k); visit(k); mendFloors(k); placeLandmarks(k); wishtree(k); Object.keys(Module.crkReady || {}).forEach(function (n) { Module.crkReady[n](k); }); plantObstacles(k); wakeCookies(k); castleMissions(k); recountQuests(k); stamina(k); Object.keys(data().charge).forEach(function (id) { chargeable(k, +id); });
    k.previously_attended_at = k.last_attended_at || nowTime();
    if (Date.now() - Number(k.previously_attended_at.current_time_millis) > 45 * 864e5) k.returned_at = Date.now();
    k.last_attended_at = nowTime();
    saveKingdom(k);
    /* a copy: withDefaults adds the empty parts to what it is given, and those must not end up in the save */
    var res = { already_signed_up: existed, kingdom_state: JSON.parse(JSON.stringify(k)), date_time: nowTime(), is_first_access_today: true };
    if (Module.crkSocial) { var so = Module.crkSocial.guildState(); if (so) res.guild_activity_state = so; res.mail_box_summary = Module.crkSocial.mailSummary(k); }
    delete res.kingdom_state.client_config;
    if (k.client_config) res.client_config_value = k.client_config;
    return withDefaults('ck.game.SignUpResponse', res, 12);
  };

  /* ---- progress: what the player has seen and done, kept in the kingdom save */
  /* the reply is copied: completing its empty parts (withDefaults) must not touch the save */
  function edit(fn) {
    var k = loadKingdom() || startingKingdom(), before = {};
    (k.ongoing_quests || []).concat((k.castle || {}).quests || []).forEach(function (q) { before[q.id] = questCount(q); });
    var had = recharging(k), were = ((k.activities || {}).active_cookie_data_ids || []).slice(), r = fn(k), changes = (asked(k), recountQuests(k, before)), asks = castleMissions(k), has = recharging(k);
    if (Module.crkNews) Module.crkNews(k, r, !!NOW && newsIn(NOW.path));
    saveKingdom(k); r = JSON.parse(JSON.stringify(r));
    if (changes.length) { r.additional_events = r.additional_events || {}; r.additional_events.quest_requirement_state_changes = changes; }
    if (asks) { r.additional_events = r.additional_events || {}; r.additional_events.castle_changes = { new_castle_quests_value: { quests: asks } }; }
    /* a payment or reward of stamina and other recharging items only shows on screen; the game takes the new amount from here */
    var moved = Object.keys(has).filter(function (id) { return JSON.stringify(has[id]) !== JSON.stringify(had[id]); }).map(function (id) { return { item_data_id: +id, item_quantity: has[id][0], last_updated_at: has[id][1] }; });
    var active = ((k.activities || {}).active_cookie_data_ids || []);
    if (active.join() !== were.join()) { r.additional_events = r.additional_events || {}; r.additional_events.active_cookie_changes_value = { active_cookie_data_ids: active }; }
    if (NOW && NOW.dayCounts && newsIn(NOW.path)) { r.additional_events = r.additional_events || {}; r.additional_events.updated_daily_action_counters = { updated_value: k.daily_action_counters }; }
    /* what happened in a mini-game's match is told with the next answer that has room for news */
    if (k.square_news && NOW && newsIn(NOW.path)) {
      var w = k.square_news; delete k.square_news; saveKingdom(k); r.additional_events = r.additional_events || {};
      if (w.result) r.additional_events.lobby_game_result = { lobby_game_result_value: w.result };
      (w.items || []).forEach(function (id) { if (has[id] && !moved.some(function (m) { return m.item_data_id === +id; })) moved.push({ item_data_id: +id, item_quantity: has[id][0], last_updated_at: has[id][1] }); });
    }
    if (moved.length) { r.additional_events = r.additional_events || {}; r.additional_events.updated_items = { updated_items: moved }; }
    return r;
  }
  function newsIn(path) { var s = loadSchema(), t = s.rpcs[path], m = t && s.messages[t[1]]; return !!m && m.f.some(function (f) { return f[1] === 'additional_events'; }); }
  function recharging(k) {
    var o = {}, inv = k.inventory || {}, st = (inv.currencies || {}).stamina, copy = function (x) { return JSON.parse(JSON.stringify(x)); };
    if (st) o[data().staminaItem] = [{ paid: '0', free: String(st.points || 0) }, copy(st.last_updated_at || nowTime())];
    (inv.chargeable_items || []).forEach(function (c) { o[c.data_id] = [copy(c.amount || {}), copy(c.last_updated_at || nowTime())]; }); return o;
  }
  /* ---- quest progress. The game shows and checks the counts the server sends, so every change of the save recounts the open
   * quests. quests[id] = [rewards, era points, kind of goal, its values, the count it needs]. Goals about how things are
   * (GOALS) are read from the save; goals about doing something (made, placed, won) are added up by did(). */
  function questCount(q) { var s = (q.requirement_states || [])[0]; return s ? Number(s.current_count || 0) : -1; }
  function setCount(q, n) { q.requirement_states = [{ requirement_data_index: 0, current_count: String(n) }]; }
  function built(k) { return (k.town.structures || []).filter(function (s) { var p = ((k.town.town_placement || {}).structure_placements || {})[s.id]; return p && s.level !== 0 && s.construction_status && s.construction_status.constructed; }); }
  function top(list) { return list.reduce(function (m, s) { return Math.max(m, s.level || 1); }, 0); }
  function kindOf(s) { return data().kinds[s.data_id] || [0, [], 0]; }
  function has(list, id) { return (list || []).indexOf(id) >= 0 ? 1 : 0; }
  function nodeDone(k, v) { return ((k.episodes || {}).groups || []).some(function (g) { return has(g.cleared_nodes, v[0]); }) ? 1 : 0; }
  function placed(k, v) { return built(k).filter(function (s) { return s.data_id === v[0] || v[0] < 0; }).length; }
  function land(k, v) { var l = k.town.unlocked_segments || []; return v[0] < 0 ? l.length : byId(l, v[0]) ? 1 : 0; }
  function itemCount(k, id) {
    var inv = k.inventory || {}, cur = inv.currencies || {}, c = CURRENCY[data().items[id]];
    return c ? Number(cur[c[0]] || 0) : data().charge[id] ? Number(chargeable(k, id).amount.free || 0) : Number((byId(inv.stackable_items, id) || {}).count || 0);
  }
  function cookieLevel(c) { var e = Number(c.experience || 0), l = 1; data().cookieExp.forEach(function (x, i) { if (e >= x) l = i + 1; }); return l; }
  function counts(k, name) { return sub(sub(k, 'counts'), name); }
  var GOALS = {
    645: function (k) { return (k.mine || {}).max_floors_completed || 0; }, 651: function (k, v) { var l = ((k.mine || {}).wagon || {}).upgrade_levels || {}; return v[0] > 0 ? l[v[0] - 1] || 0 : Math.max.apply(null, [0].concat(Object.keys(l).map(function (i) { return l[i]; }))); }, 724: function (k) { return counts(k, 'done')[724] || 0; },
    4: function (k, v) { return itemCount(k, v[0]); }, 20: function (k, v) { return itemCount(k, v[0]); },
    8: land, 61: land, 9: function (k, v) { return has(k.played_cutscene_data_ids, v[0]); }, 12: function (k, v) { return has(k.cleared_quest_data_ids, v[0]); },
    11: function (k, v) { var r = landRecord(sub(k, 'adventure_map'), v[0]); return r && r.completed ? 1 : 0; },
    14: placed, 198: placed, 22: nodeDone, 47: nodeDone, 417: nodeDone,
    26: function (k, v) { return k.cookies.acquired.filter(function (c) { return (v[1] < 0 || c.data_id === v[1]) && cookieLevel(c) >= v[0]; }).length; },
    57: function (k, v) { return k.cookies.acquired.filter(function (c) { return (v[1] < 0 || c.data_id === v[1]) && (c.grade || 0) >= v[0]; }).length; },
    70: function (k, v) { return k.cookies.acquired.filter(function (c) { return (v[1] < 0 || c.data_id === v[1]) && (c.skill_level || 1) >= v[0]; }).length; },
    343: function (k, v) { return k.cookies.acquired.reduce(function (n, c) { return n + (v[0] < 0 || c.data_id === v[0] ? c.grade || 0 : 0); }, 0); },
    27: function (k) { return built(k).reduce(function (n, s) { return n + kindOf(s)[2]; }, 0); },
    60: function (k, v) { return built(k).filter(function (s) { return kindOf(s)[0] === v[0]; }).length; },
    73: function (k, v) { return top(built(k).filter(function (s) { return s.data_id === v[0]; })); },
    199: function (k, v) { return top(built(k).filter(function (s) { return has(kindOf(s)[1], v[0]); })) >= v[1] ? 1 : 0; },
    344: function (k, v) { return counts(k, 'made')[v[1]] || 0; }, 345: function (k, v) { return counts(k, 'started')[v[1]] || 0; },
    780: function (k, v) { return counts(k, 'summoned')[v[0]] || 0; },
    546: function (k, v) { return has(k.lobby_talks, v[0]); }, 21: nodeDone, 74: function (k) { return built(k).filter(function (s) { return kindOf(s)[0] === 4; }).length; },
    /* so far in all; nobody can be asked to be a friend offline, so that one counts as done */
    77: function (k) { return Math.max(counts(k, 'done')[76] || 0, (k.arena || {}).wins || 0); }, 373: function (k) { return counts(k, 'done')[68] || 0; }, 374: function (k) { return counts(k, 'done')[44] || 0; }, 807: function (k, v) { return v[0]; },
    90: ever(90, 'air_balloon'), 372: function (k) { return Math.max(counts(k, 'done')[372] || 0, Object.keys(sub(sub(k, 'trains'), 'states')).filter(function (n) { return k.trains.states[n].trading; }).length); }, 159: ever(159), 290: ever(290),
    178: function (k, v) { return built(k).filter(function (s) { return s.data_id === v[0] && (s.level || 1) > 1; }).length; },
    181: function (k) { return (sub(k, 'gnome_lab').developed_researches || []).reduce(function (n, r) { return n + (r.level || 0); }, 0); },
    182: function (k, v) { return ((byId(sub(k, 'gnome_lab').developed_researches, v[0]) || {}).level || 0) >= v[1] ? 1 : 0; }
  };
  /* goals about something done at any time, also before the quest began */
  function ever(kind, running) { return function (k) { return Math.max(counts(k, 'done')[kind] || 0, running && ((k.activities || {}).activities || []).some(function (a) { return a[running]; }) ? 1 : 0); }; }
  /* requests that are by themselves the deed a goal asks for: [kind, how many (1 when left out)] */
  var S0 = '/ck.game.', ASKS = {}, NOW = null;
  [['ActionRpgService/StartActionRpgStage', 637], ['ActionRpgService/FastForwardActionRpgStage', 637], ['IslandService/ListenMainIslandCookieDialog', 681],
    ['IslandService/PlaceThemeIslandStructures', 683], ['IslandShowcaseService/UploadIsland', 687], ['IslandShowcaseService/VisitIsland', 691], ['PortService/PayPortItems', 187], ['GuildService/CreateGuild', 159], ['GuildService/JoinGuild', 159],
    ['HeroesHallService/UnlockHeroesHallCookieSlot', 290], ['BeascuitService/UseBeascuitLevelUpItems', 495], ['BeascuitService/RerollBeascuitCategory', 499], ['BeascuitService/RerollAllBeascuitSubOptions', 499],
    ['BeascuitService/DisassembleBeascuits', 501, 'beascuit_ids'], ['JamStoneDungeonService/CompleteJamStoneDungeon', 720], ['JamStoneDungeonService/FastForwardJamStoneDungeon', 720, 'play_count'], ['CakeDungeonService/CompleteCakeDungeonRun', 405],
    ['CakeDungeonService/FastForwardCakeDungeonBattle', 405], ['SocialService/SendDailyRandomGift', 115], ['SocialService/SendDailyRandomGifts', 115], ['SocialService/SendSpecialRandomGifts', 115],
    ['LobbyService/CompleteLobbyBoardQuest', 530], ['LobbyService/UpdateLobbyState', 549], ['LobbyService/LobbyInteract', 533, null, function (q) { return [q.npc_data_id]; }], ['LobbyService/LobbyEmote', 529, null, function (q) { return [q.emotion_type || 0, q.emotion_data_id]; }]
  ].forEach(function (x) { ASKS[S0 + x[0]] = x; });
  function asked(k) { var x = NOW && ASKS[NOW.path]; if (!x) return; var v = x[2] && NOW.req[x[2]]; NOW.done || did(k, x[1], x[3] ? x[3](NOW.req) : [], Array.isArray(v) ? v.length : Number(v) || 1); NOW.done = true; }
  var DEEDS = {}; [7, 10, 13, 42, 44, 49, 53, 58, 64, 66, 68, 76, 78, 85, 89, 91, 92, 93, 96, 97, 98, 100, 154, 155, 222, 281, 473, 496, 506, 572, 582, 583, 528, 547, 580, 581, 797, 798, 192, 194, 275, 277, 448, 596, 597, 911, 914, 945, 611, 646, 647, 648, 649, 650, 655, 656, 657, 659].forEach(function (x) { DEEDS[x] = 1; });
  function did(k, kind, match, n) {     /* values that are -1 accept anything */
    var all = counts(k, 'done'); all[kind] = (all[kind] || 0) + n;
    (k.ongoing_quests || []).forEach(function (q) {
      var d = data().quests[q.data_id];
      if (d && d[2] === kind && match.every(function (m, i) { return d[3][i] < 0 || d[3][i] === m; })) setCount(q, Math.max(0, questCount(q)) + n);
    });
    passQuests(k).forEach(function (q) { var m = modes().passMissions[q.data_id]; if (m && m[4] === kind && match.every(function (x, i) { return i >= m[5].length - 1 || m[5][i] < 0 || m[5][i] === x; })) setCount(q, Math.max(0, questCount(q)) + n); });
  }
  function recountQuests(k, before) {
    var out = [];
    (k.ongoing_quests || []).forEach(function (q) {
      var d = data().quests[q.data_id]; if (!d) return;
      setCount(q, GOALS[d[2]] ? GOALS[d[2]](k, d[3]) : Math.max(0, questCount(q)));
      if (before && q.id in before && before[q.id] !== questCount(q)) out.push({ key: { quest: { quest_id: q.id } }, changed_requirement_state: { requirement_data_index: 0, current_count: String(questCount(q)) } });
    });
    ((k.castle || {}).quests || []).forEach(function (q) {
      var d = castleGoal(q.data_id); if (!d) return; setCount(q, GOALS[d[1]] ? GOALS[d[1]](k, d[2]) : 0);
      if (before && q.id in before && before[q.id] !== questCount(q)) out.push({ key: { castle: { quest_id: q.id } }, changed_requirement_state: { requirement_data_index: 0, current_count: String(questCount(q)) } });
    });
    return out;
  }
  /* what the Cookie Castle asks for before its next level: a new set for every level (the game's CastleQuests table) */
  function castleGoal(id) { var c = modes().castle; for (var l in c) for (var i = 0; i < c[l].length; i++) if (c[l][i][0] === id) return c[l][i]; return null; }
  function castleMissions(k) {
    var s = ((k.town || {}).structures || []).filter(function (x) { return x.data_id === CASTLE; })[0], want = s && s.level && modes().castle[s.level] || [], c = k.castle || (k.castle = {}), have = c.quests || [];
    if (have.length === want.length && want.every(function (w, i) { return have[i].data_id === w[0]; })) return null;
    c.quests = want.map(function (w) { var q = { id: uuid(), data_id: w[0], started_at: nowTime(), period_started_at: nowTime() }; setCount(q, 0); return q; });
    recountQuests(k); return JSON.parse(JSON.stringify(c.quests));
  }
  function addAll(k, key, ids) {      /* append the ids that are new; returns them */
    var l = k[key] || (k[key] = []), fresh = (ids || []).filter(function (x, i, a) { return l.indexOf(x) < 0 && a.indexOf(x) === i; });
    k[key] = l.concat(fresh); return fresh;
  }
  function uuid() { return 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, function () { return (Math.random() * 16 | 0).toString(16); }); }
  handlers['/ck.game.CutsceneService/RegisterPlayedCutscenes'] = function (req) {
    return edit(function (k) { addAll(k, 'played_cutscene_data_ids', req.cutscene_data_ids); return { registered_cutscene_data_ids: req.cutscene_data_ids || [] }; });
  };
  handlers['/ck.game.CutsceneService/CompleteTutorials'] = function (req) {
    return edit(function (k) { 
      var fresh = addAll(k, 'completed_tutorial_data_ids', req.tutorial_data_ids), gifts = data().tutorialRewards;
      return { appended_tutorial_data_ids: fresh, rewards: giveAll(k, fresh.filter(function (id) { return gifts[id]; }).map(function (id) { return gifts[id]; })) }; });
  };
  handlers['/ck.game.KingdomService/ReceiveKingdomLevelsRewards'] = function (req) { return edit(function (k) {
    var p = Number((k.league || {}).kingdom_points || 0), rows = data().kingdomLevels, got = [];
    var fresh = (req.levels || []).filter(function (n) { return rows.some(function (r) { return r[0] === n && r[1] <= p; }); });
    fresh = addAll(sub(k, 'league'), 'rewarded_kingdom_levels', fresh);
    fresh.forEach(function (n) { got = got.concat(giveAll(k, rows.filter(function (r) { return r[0] === n; })[0][3])); });
    return { levels: fresh, rewards: got }; }); };
  handlers['/ck.game.UserService/LogAppsFlyerEvents'] = function (req) { return edit(function (k) { addAll(k, 'logged_apps_flyer_events', req.logged_apps_flyer_events || []); return {}; }); };
  handlers['/ck.game.KingdomService/SetClientLogicVersion'] = function (req) {
    return edit(function (k) { k.client_logic_version = req.logic_version || 0; return { logic_version: k.client_logic_version }; });
  };
  handlers['/ck.game.KingdomService/SaveClientConfig'] = function (req) {
    return edit(function (k) { k.client_config = req.client_config || []; return { client_config: k.client_config }; });
  };
  handlers['/ck.game.KingdomService/CheckKingdomNameExists'] = function () { return { exists: false, is_reclaimable: false }; };
  handlers['/ck.game.KingdomService/ChangeKingdomName'] = function (req) {
    return edit(function (k) { var p = req.use_name_changing_ticket ? [pay(k, 1249973233, 1)] : []; k.name = req.kingdom_name || ''; return { changed_kingdom_name: k.name, payments: p }; });
  };
  handlers['/ck.game.QuestService/StartQuest'] = function (req) {
    return edit(function (k) {
      var l = k.ongoing_quests || (k.ongoing_quests = []), q = l.filter(function (x) { return x.data_id === req.quest_data_id; })[0], d = data().quests[req.quest_data_id];
      if (!q) { q = { id: uuid(), data_id: req.quest_data_id, started_at: nowTime(), period_started_at: nowTime() }; setCount(q, 0); l.push(q); }
      if (d && !GOALS[d[2]] && !DEEDS[d[2]] && !Object.keys(ASKS).some(function (p) { return ASKS[p][1] === d[2]; })) console.warn('[crk] quest ' + req.quest_data_id + ': its goal (kind ' + d[2] + ') is not counted yet');
      recountQuests(k); return { started_quest: q };
    });
  };
  handlers['/ck.game.QuestService/ClearQuest'] = function (req) {
    return edit(function (k) {
      var q = (k.ongoing_quests || []).filter(function (x) { return x.id === req.quest_id; })[0]; if (!q) throw fail('no such quest');
      var d = data().quests[q.data_id] || [[], 0, 0, [], 0]; recountQuests(k);
      if (questCount(q) < d[4]) throw fail('quest ' + q.data_id + ' is not done: ' + questCount(q) + '/' + d[4]);
      var p = d[2] === 20 ? payAll(k, [d[3]]) : [];             /* a delivery hands its goods over */
      addAll(k, 'cleared_quest_data_ids', [q.data_id]); k.ongoing_quests = k.ongoing_quests.filter(function (x) { return x !== q; });
      add(k, 'era_points', d[1]);
      return { cleared_quest_id: req.quest_id, rewards: giveAll(k, d[0]), payments: p, era_points: d[1] };
    });
  };
  /* ---- items: everything the player owns changes through give() and pay(), which edit the save and return the Reward or
   * Payment message that tells the client about it. What an id is comes from the game's tables (crk-data.json, tools/mkdata.py). */
  var DATA = null;
  function data() {
    if (DATA) return DATA;
    var x = new XMLHttpRequest(); x.open('GET', 'crk-data.json', false); x.send();
    return DATA = JSON.parse(x.responseText);
  }
  function byId(list, id) { for (var i = 0; list && i < list.length; i++) if (list[i].data_id === id) return list[i]; return null; }
  function sub(o, key, init) { return o[key] || (o[key] = init || {}); }
  function refuse(message) { throw fail(message); }
  function fail(message) { var e = new Error(message); e.grpc = 9; return e; }          /* FAILED_PRECONDITION */
  /* the game's own number for a refusal (its ErrorCodes table), sent as the trailer kingdom-error-code. It then says what is wrong and
   * goes on; without a number it takes every refusal for a broken connection and asks for the same thing again for ever. */
  function reason(message) {
    var m = String(message);
    return /not enough|no plays are left|is empty/.test(m) ? 2003 : /already|sold out/.test(m) ? 2005 : /highest level|cannot grow|no star level|no skill level|no more|nothing more/.test(m) ? 2007
      : /not high enough|cannot pass/.test(m) ? 2006 : /^unknown|no such|not owned|is gone|not known/.test(m) ? 2001 : 2004;
  }
  function add(o, key, n) { o[key] = String(Math.max(0, Number(o[key] || 0) + n)); }
  var CURRENCY = { 1: ['coins', 'coin'], 2: ['crystals', 'crystal'] };
  function kingdomLevel(k) {
    var p = Number((k.league || {}).kingdom_points || 0), lv = 1;
    data().kingdomLevels.forEach(function (r) { if (p >= r[1]) lv = r[0]; }); return lv;
  }
  /* stamina refills one point per data().staminaMs up to the kingdom level's maximum; bring the stored value up to date */
  function stamina(k) {
    var st = sub(sub(sub(k, 'inventory'), 'currencies'), 'stamina', { points: '0', last_updated_at: nowTime() });
    var max = data().kingdomLevels.filter(function (r) { return r[0] === kingdomLevel(k); })[0][2], have = Number(st.points || 0);
    var t = Number(st.last_updated_at.current_time_millis), n = Math.floor((Date.now() - t) / data().staminaMs);
    if (have >= max) st.last_updated_at = nowTime();
    else if (n > 0) {
      st.points = String(Math.min(max, have + n));
      st.last_updated_at = have + n >= max ? nowTime() : { current_time_millis: String(t + n * data().staminaMs) };
    }
    return st;
  }
  /* the other recharging items (tickets, special stamina): brought up to date the same way. charge[id] = [kind, ms, size, max, start];
   * kind 5 is filled only when its season begins */
  function chargeable(k, id) {
    var c = data().charge[id], l = sub(sub(k, 'inventory'), 'chargeable_items', []), it = byId(l, id);
    if (!it) l.push(it = { data_id: id, amount: { paid: '0', free: String(c[4]) }, last_updated_at: nowTime() });
    var have = Number(it.amount.free || 0), t = Number(it.last_updated_at.current_time_millis), now = Date.now();
    var n = c[0] === 5 ? 0 : c[0] === 1 ? (c[1] ? Math.floor((now - t) / c[1]) : 0) : (function (d) { return Math.floor(d(now)) - Math.floor(d(t)); })(function (x) { return (x + 324e5 - (c[5] || 0)) / 864e5; });
    if (n > 0 || have >= c[3]) {
      if (have < c[3]) it.amount.free = String(have = Math.min(c[3], have + n * (c[0] === 2 ? c[3] : c[2])));
      it.last_updated_at = have < c[3] && c[0] === 1 ? { current_time_millis: String(t + n * c[1]) } : nowTime();
    }
    return it;
  }
  function newCookie(k, id) {
    var skin = data().cookies[id], c = { data_id: id, experience: '0', skill_level: 1, grade: 0, skin_data_id: skin };
    sub(k.cookies, 'acquired', []).push(c); wakeCookies(k);
    sub(k.cookies, 'cookie_skins', []).push({ cookie_data_id: id, acquired_skin_data_ids: [skin] });
    return c;
  }
  function newStructure(k, id, extra) {
    var s = { id: uuid(), data_id: id, level: 1, last_updated_at: nowTime(), construction_status: { constructed: { constructed_at: nowTime() } } };
    Object.keys(extra || {}).forEach(function (n) { s[n] = extra[n]; });
    sub(k.town, 'structures', []).push(s); return s;
  }
  /* while the castle's attendants work, what they earn is only written down: [item, amount]. deliver() hands it out later, without adding any bonus again */
  var HELD = null;
  function hold(f) { var before = HELD, l = HELD = []; try { f(); } finally { HELD = before; } return l; }
  function deliver(k, list) { var b = BOOST; BOOST = null; try { return giveAll(k, list); } finally { BOOST = b; } }
  function give(k, id, n, cookieId) {
    if (HELD) { if (Number(n) > 0) HELD.push([id, Number(n)]); return { origin_reward_value: {} }; }
    var d = data(), type = d.items[id], inv = sub(k, 'inventory'), el;
    n = Number(n);
    if (d.cookies[id]) {
      if (byId(k.cookies.acquired, id)) {          /* a cookie the player has turns into 20 of its soulstones */
        var stone = (d.chars[id] || [])[1];
        if (stone > 0) { give(k, stone, 20 * n); el = { cookie: { preexisting_cookie_normal_soul_stone: { normal_soul_stone_data_id: stone, quantity: String(20 * n) } } }; }
        else el = { cookie: { full_grade_cookie_data_id: id } };
      }
      else el = { cookie: { new_cookie: { cookie: newCookie(k, id) } } };
    } else if (CURRENCY[type]) { add(sub(inv, 'currencies'), CURRENCY[type][0], n); el = {}; el[CURRENCY[type][1]] = String(n); }
    else if (type === 3) { add(stamina(k), 'points', n); el = { stamina: String(n) }; }
    else if (d.charge[id]) { add(chargeable(k, id).amount, 'free', n); el = { chargeable_item: { data_id: id, amount: String(n) } }; }
    else if (type === 7) { add(sub(k, 'league'), 'kingdom_points', n); el = { kingdom_point: String(n) }; }
    else if (type === 8) { var c = byId(k.cookies.acquired, cookieId); if (c) add(c, 'experience', n); el = { cookie_experience: { cookie_data_id: cookieId || 0, amount: String(n) } }; }
    else if (type === 10) {
      var so = sub(k.cookies, 'normal_soul_stones', []), ss = byId(so, id); if (!ss) so.push(ss = { data_id: id, count: '0' });
      add(ss, 'count', n); el = { normal_soul_stone: { normal_soul_stone_data_id: id, quantity: String(n) } };
    } else if (type === 51) {
      var bo = sub(k.cookies, 'beyond_soul_stones', []), bs = byId(bo, id); if (!bs) bo.push(bs = { data_id: id, count: '0' });
      add(bs, 'count', n); el = { beyond_soul_stone: { beyond_soul_stone_data_id: id, quantity: String(n) } };
    } else if (type === 6) {
      var tr = sub(inv, 'treasures', []), t = byId(tr, id);
      if (t) { add(t, 'count', n); } else tr.push(t = { data_id: id, level: 1, count: String(n), bookmarked: false });
      el = { treasure: { new_treasure: t } };
    } else if ((el = giveSpecial(k, type, id, n))) { /* done */ } else if (type === undefined && d.structures[id]) {
      el = { structure: { structure_data_id: id, structure: newStructure(k, id) } };
    } else {
      var l = sub(inv, 'stackable_items', []), it = byId(l, id); if (!it) l.push(it = { data_id: id, count: '0' });
      add(it, 'count', n); el = { stackable_item: { data_id: id, amount: String(n) } };
    }
    return JSON.parse(JSON.stringify({ origin_reward_value: el }));       /* a copy: the save must not change with the reply */
  }
  function pay(k, id, n) {
    var type = data().items[id], inv = sub(k, 'inventory'), have, o, key, p = {}, sp;
    n = Number(n);
    if (CURRENCY[type]) { o = sub(inv, 'currencies'); key = CURRENCY[type][0]; p[CURRENCY[type][1]] = String(n); }
    else if (type === 3) { o = stamina(k); key = 'points'; p.stamina = String(n); }
    else if (data().charge[id]) { o = chargeable(k, id).amount; key = 'free'; p.chargeable_item = { data_id: id, amount: String(n) }; }
    else if (type === 10) { o = byId(k.cookies.normal_soul_stones, id) || {}; key = 'count'; p.normal_soul_stone = { data_id: id, amount: String(n) }; }
    else if (type === 51) { o = byId(k.cookies.beyond_soul_stones, id) || {}; key = 'count'; p.beyond_soul_stone = { data_id: id, amount: String(n) }; }
    else if ((sp = paySpecial(k, type, id, n))) { o = sp[0]; key = sp[1]; p = sp[2]; }
    else { o = byId(inv.stackable_items, id) || {}; key = 'count'; p.stackable_item = { data_id: id, amount: String(n) }; }
    have = Number(o[key] || 0);
    if (have < n) throw fail('not enough of item ' + id + ': ' + have + ' < ' + n);
    add(o, key, -n); did(k, 582, [id], n); did(k, 583, [type], n); return p;
  }
  var BOOST = null;      /* the castle's decrees: { give, pay } changes a list of goods while one request is answered (crk-talk.js) */
  function boosted(kind, k, list) { var b = BOOST; if (!b || !b[kind]) return list; BOOST = null; try { return b[kind](k, list || []); } finally { BOOST = b; } }
  function giveAll(k, list, cookieId) {     /* a reward that is a pool (a box, a trip's finds) gives what is drawn from it */
    var out = []; list = boosted('give', k, list); (list || []).forEach(function (r) {
      if (!(r[1] > 0)) return;
      if (isPool(r[0])) { for (var i = 0; i < Math.min(r[1], 200); i++) out = out.concat(giveAll(k, openPool(r[0]), cookieId)); return; }
      var t = data().items[r[0]], one = t === 82 || t === 121 || t === 154 || t === 155 || (t === undefined && isCard(r[0]) && battle().mine.cards[r[0]][0] < 3); for (var j = 0; j < (one ? Math.min(r[1], 50) : 1); j++) out.push(give(k, r[0], one ? 1 : r[1], cookieId));
    }); return out;
  }
  function payAll(k, list) {      /* all or nothing: the save is only written when the handler returns */
    return boosted('pay', k, list || []).filter(function (r) { return r[1] > 0; }).map(function (r) { return pay(k, r[0], r[1]); });
  }

  /* ---- story stages */
  handlers['/ck.game.KingdomService/SetBattleTeam'] = function (req) {
    return edit(function (k) {
      var t = teamsFor(k, req.battle_type || 0), i = req.battle_team_index || 0;
      while (t.battle_teams.length <= i) t.battle_teams.push({ cookie_details: [], treasure_data_ids: [], leader_cookie_data_id: { no_int: {} } });
      t.battle_teams[i] = req.battle_team || t.battle_teams[i]; t.latest_battle_team_index = i;
      return { battle_team_index: i, battle_team: t.battle_teams[i], battle_type: req.battle_type || 0 };
    });
  };
  handlers['/ck.game.KingdomService/SetBattleTeams'] = function (req) {
    return edit(function (k) { teamsFor(k, req.battle_type || 0).battle_teams = req.battle_teams || []; return { battle_teams: req.battle_teams || [], battle_type: req.battle_type || 0 }; });
  };
  function teamsFor(k, type) {
    var l = sub(k, 'battle_teams', []), t = l.filter(function (x) { return (x.battle_type || 0) === type; })[0];
    if (!t) l.push(t = { battle_type: type, battle_teams: [], latest_battle_team_index: 0 });
    return t;
  }
  /* Cookies like being taken along; the first in the team first */
  function befriend(k, kind, team, n) { if (!Module.crkFriends) return; var ids = ((team || {}).cookie_details || []).map(function (d) { return d.cookie_data_id; }); while (n-- > 0) Module.crkFriends(k, kind, ids); }
  function teamDetail(k, team) {
    return merge(gearOf(k, (team || {}).cookie_details || []), {
      decks: ((team || {}).teams || [team]).map(function (team) { return { cookies: ((team || {}).cookie_details || []).map(function (d) {
        if (d.preset) return { preset_cookie_detail: { cookie_preset_data_id: d.preset, cookie: { data_id: d.cookie_data_id, experience: String(data().cookieExp[data().cookieExp.length - 1]) }, topping_preset_data_id: { no_int: {} }, beascuit_preset_data_id: { no_int: {} }, topping_tart_preset_data_id: { no_int: {} } } };
        var c = byId(k.cookies.acquired, d.cookie_data_id);
        return c && { owned_cookie_detail: { cookie: c, selected_topping_preset_index: d.selected_topping_preset_index || 0, selected_beascuit_preset_index: d.selected_beascuit_preset_index || 0 } };
      }).filter(Boolean),
      treasures: ((team || {}).treasure_data_ids || []).map(function (id) { return { owned_treasure_detail: { treasure: byId((k.inventory || {}).treasures, id) || { data_id: id, level: 1, count: '1' } } }; }), leader_cookie_data_id: (team || {}).leader_cookie_data_id || { no_int: {} } }; }) });
  }
  /* which list of teams a battle uses: the BattleType named like the request (and like the tower it is about) */
  function battleTypeOf(words, req) {
    var E = loadSchema().enums, all = E['ck.game.BattleType'], extra = [];
    if (/tower/.test(words.join()) && words.indexOf('adventure') >= 0) { var T1 = E['ck.game.TowerAdventureType']; Object.keys(T1).forEach(function (n) { if (T1[n] === (req.tower_adventure_type || 0)) extra = n.toLowerCase().replace('tower_adventure_type_', '').split('_'); }); if (extra[0] === 'frozen') extra = ['cake', 'tower']; words = extra; }
    var best = 0, top = 0; Object.keys(all).forEach(function (n) { var w = n.toLowerCase().replace('battle_type_', '').split('_'); if (w[0] !== 'deprecated' && w.every(function (x) { return words.indexOf(x) >= 0; }) && w.length > top) { top = w.length; best = all[n]; } });
    return best;
  }
  /* the team or teams a request fights with: named one by one, or by their places in the saved list. One object, as teamDetail and teamGains take it */
  function fighters(k, req, type) {
    var one = function (p) { var t = p.spec_adjustment_battle_team || p; return { cookie_details: (t.cookies || []).map(function (c) { var o = c.owned_cookie || c.preset_cookie || c.fixed_cookie; return o && { cookie_data_id: o.cookie_data_id, selected_topping_preset_index: o.selected_topping_preset_index || 0, selected_beascuit_preset_index: o.selected_beascuit_preset_index || 0, preset: c.preset_cookie ? c.preset_cookie.preset_data_id : 0 }; }).filter(Boolean),
      treasure_data_ids: (t.treasures || []).map(function (x) { return (x.owned_treasure || x.fixed_treasure || {}).treasure_data_id; }).filter(Boolean), leader_cookie_data_id: t.leader_cookie_data_id || { no_int: {} } }; };
    var filled = function (t) { return t && (t.cookie_details || []).length; }, saved = function (list) {
      var l = [type, req.battle_type || 0, 0].map(function (t) { return (teamsFor(k, t).battle_teams || []); }), out = [];
      list.forEach(function (i) { var t = l.map(function (x) { return x[i]; }).filter(filled)[0]; if (t) out.push(t); }); return out.length ? out : [l[0], l[1], l[2]].map(function (x) { return x.filter(filled)[0]; }).filter(Boolean).slice(0, 1); };
    var p = req.battle_participants || req.battle_participant || {}, many = p.spec_adjustment_battle_teams || {}, spec = many.spec_adjustment_battle_team_participants || [p.spec_adjustment_battle_team_participant || req.spec_adjustment_battle_team_participant].filter(Boolean);
    var teams = spec.map(one).filter(filled); if (!teams.length) teams = saved((p.user_battle_teams || {}).battle_team_indices || [p.battle_team_index || req.battle_team_index || 0]);
    if (!teams.length) throw fail('no team is set');
    return { cookie_details: [].concat.apply([], teams.map(function (t) { return t.cookie_details; })), treasure_data_ids: teams[0].treasure_data_ids || [], leader_cookie_data_id: teams[0].leader_cookie_data_id || { no_int: {} }, teams: teams };
  }
  /* special episodes, Beast-Yeast, challenges and the rest each keep teams of their own; a run has none */
  function landTeam(k, land, f) { try { return fighters(k, f, land.team || 0); } catch (e) { return { cookie_details: [], teams: [] }; } }
  function ongoingTeam(k, map) { var r = (k.mode_runs || {}).land, b = map.ongoing_land_battle_value; return r && b && r.id === b.id ? r.team : teamsFor(k, 0).battle_teams[map.ongoing_team || 0]; }
  handlers['/ck.game.AdventureService/StartLand'] = function (req) {
    return edit(function (k) {
      var land = data().lands[req.land_data_id]; if (!land) throw fail('unknown stage ' + req.land_data_id);
      if (land.cost > 0 && land.costItem > 0 && (land.costItem === data().staminaItem ? Number(stamina(k).points) : itemCount(k, land.costItem)) < land.cost) throw fail('not enough stamina');
      var team = landTeam(k, land, req), map = sub(k, 'adventure_map');
      var b = { id: uuid(), land_data_id: req.land_data_id, random_seed: Math.random() * 0x7fffffff | 0, episode_node_data_id: land.node ? { int_value: land.node } : { no_int: {} } };
      var m = menaceAt(k, land.node); if (m) b.mutation_value = { extra_land_rule_data_ids: m.entry.extra_land_rule_data_ids };
      if (req.episode_challenge_configuration_value) b.episode_challenge_configuration_value = req.episode_challenge_configuration_value;
      map.ongoing_land_battle_value = b; map.ongoing_team = req.battle_team_index || 0; begin(k, 'land', b.id, team);
      var r = { ongoing_battle: b, team_detail: teamDetail(k, team) }; if (m) r.episode_land_mutation_value = menaceNow(k); return r;
    });
  };
  handlers['/ck.game.AdventureService/GetOngoingLandBattle'] = function () {
    var k = loadKingdom(), map = k.adventure_map || {};
    if (!map.ongoing_land_battle_value) throw fail('no battle is running');
    return { ongoing_battle: map.ongoing_land_battle_value, team_detail: teamDetail(k, ongoingTeam(k, map)) };
  };
  function landRecord(map, id) {
    return sub(map, 'land_records', []).filter(function (r) { return (r.completed || r.failed_to_complete).land_data_id === id; })[0];
  }
  /* the game has a place to note a cleared node only for the episode groups it was given at login; without one the next stage
   * stays locked until the page is loaded again */
  function episodeGroups(k) {
    var gs = sub(sub(k, 'episodes'), 'groups', []), nodes = data().nodes;
    Object.keys(nodes).forEach(function (id) {
      if (!gs.some(function (x) { return x.episode_group_data_id === nodes[id]; })) gs.push({ episode_group_data_id: nodes[id], cleared_nodes: [] });
    });
  }
  function clearNodes(k, ids) {       /* record story-map nodes as cleared, each in its episode group */
    var fresh = [];
    ids.forEach(function (id) {
      var g = data().nodes[id]; if (g === undefined) return;
      var gs = sub(sub(k, 'episodes'), 'groups', []), rec = gs.filter(function (x) { return x.episode_group_data_id === g; })[0];
      if (!rec) gs.push(rec = { episode_group_data_id: g, cleared_nodes: [] });
      fresh = fresh.concat(addAll(rec, 'cleared_nodes', [id]));
    });
    return fresh;
  }
  function groupOf(k, g) { var gs = sub(sub(k, 'episodes'), 'groups', []), x = gs.filter(function (x) { return x.episode_group_data_id === g; })[0]; if (!x) gs.push(x = { episode_group_data_id: g, cleared_nodes: [] }); return x; }
  /* a challenge stage: the levels of the chosen handicaps added up; the best one is kept for each stage */
  function challengeWon(k, land, b) {
    var c = b.episode_challenge_configuration_value; if (!c) return; var n = (c.handicaps || []).reduce(function (a, h) { return a + (h.value || 0); }, 0), l = sub(groupOf(k, data().nodes[land.node]), 'highest_challenge_levels', []), x = l.filter(function (e) { return e.key === b.land_data_id; })[0];
    if (!x) l.push(x = { key: b.land_data_id, value: 0 }); x.value = Math.max(x.value, n);
  }
  function completeLand(k, req) {
    var map = sub(k, 'adventure_map'), b = map.ongoing_land_battle_value;
    if (!b || b.id !== req.land_battle_id) throw fail('that battle is not running');
    var land = data().lands[b.land_data_id], old = landRecord(map, b.land_data_id), star = req.adventure_stars || 0;
    var before = old && old.completed ? old.completed.star || 0 : 0, first = !(old && old.completed);
    var payments = payAll(k, [[land.costItem, land.cost]]);
    var rewards = giveAll(k, land.clear.concat(land.drop.filter(function (d) { return Math.random() * 100 < d[2]; })));
    var team = ongoingTeam(k, map); rewards = rewards.concat(teamGains(k, team, land.exp));
    cleared(k, b.land_data_id, 1);
    befriend(k, 1, team, 1);
    var stars = [];
    for (var i = before + 1; i <= Math.min(star, 3); i++) if (land.star[i - 1]) stars.push({ star: i, rewards: giveAll(k, [land.star[i - 1]]) });
    var rec = { completed: { land_data_id: b.land_data_id, star: Math.max(before, star) } };
    map.land_records = map.land_records.filter(function (r) { return r !== old; }).concat([rec]);
    challengeWon(k, land, b); delete map.ongoing_land_battle_value; delete sub(k, 'mode_runs').land; var menaced = b.mutation_value ? menaceWon(k, land.node, 1) : null;
    return { menaced: menaced, completed_land_battle_id: b.id, land_record: rec, star_rewards: stars, rewards: rewards, payments: payments,
             firstRewards: first ? giveAll(k, land.first) : [], nodes: land.node ? clearNodes(k, [land.node]) : [] };
  }
  handlers['/ck.game.EpisodeService/ReceiveAccumulatedStarReward'] = function (req) { return edit(function (k) {
    var e = req.episode_data_id, g = req.episode_group_data_id, lands = data().lands, stars = 0;
    (sub(k, 'adventure_map').land_records || []).forEach(function (x) { if (x.completed && (lands[x.completed.land_data_id] || {}).episode === e) stars += x.completed.star || 0; });
    var gs = sub(sub(k, 'episodes'), 'groups', []), rec = gs.filter(function (x) { return x.episode_group_data_id === g; })[0];
    if (!rec) gs.push(rec = { episode_group_data_id: g, cleared_nodes: [] });
    var l = sub(rec, 'episode_star_reward_records', []), mine = l.filter(function (x) { return x.episode_data_id === e; })[0];
    if (!mine) l.push(mine = { episode_data_id: e, rewarded_count: 0 });
    var due = (data().starChests[e] || []).filter(function (c, i) { return i >= mine.rewarded_count && c[0] <= stars; });
    if (!due.length) throw fail('no star reward is due');
    mine.rewarded_count += due.length;
    return { episode_group_data_id: g, episode_data_id: e, rewards: giveAll(k, due.map(function (c) { return [c[1], c[2]]; })), episode_star_reward_record: mine }; }); };
  handlers['/ck.game.EpisodeService/CompleteLandNode'] = function (req) {
    return edit(function (k) {
      var r = completeLand(k, req), extra = clearNodes(k, [req.episode_node_data_id]);
      r.episode_node_data_ids = r.nodes.concat(extra);
      either(r, 'episode_land_mutation_rewards', r.menaced); delete r.menaced;
      r.first_clear_rewards = r.firstRewards.length ? [{ no_difficulty: {}, rewards: r.firstRewards }] : [];
      return r;
    });
  };
  handlers['/ck.game.AdventureService/CompleteLand'] = function (req) {
    return edit(function (k) { var r = completeLand(k, req); r.first_clear_rewards = r.firstRewards; delete r.menaced;
      r.additional_events = { item_changes: { payments: r.payments } };     /* this answer has no payments field of its own */
      return r; });
  };
  handlers['/ck.game.AdventureService/FailToCompleteLand'] = function (req) {
    return edit(function (k) {
      var map = sub(k, 'adventure_map'), b = map.ongoing_land_battle_value, r = { completed_land_battle_id: req.land_battle_id, rewards: [], battle_reset: false };
      if (b && b.id === req.land_battle_id) {
        var rec = landRecord(map, b.land_data_id);
        if (!rec) map.land_records.push(rec = { failed_to_complete: { land_data_id: b.land_data_id } });
        r.land_record_value = rec; delete map.ongoing_land_battle_value;
      }
      return r;
    });
  };
  handlers['/ck.game.EpisodeService/ClearNode'] = function (req) {
    return edit(function (k) {
      var id = req.episode_node_data_id, ids = clearNodes(k, [id]);      /* scenes, people and things to build have a price too, once */
      if (ids.length) storyEnd(k, id);
      return { episode_node_data_ids: ids, payments: ids.length ? payAll(k, data().nodePay[id]) : [], first_clear_rewards: ids.length ? giveAll(k, data().nodeRewards[req.episode_node_data_id]) : [] };
    });
  };
  handlers['/ck.game.EpisodeService/UnlockEpisodeNode'] = function (req) { return edit(function (k) {
    var id = req.episode_node_data_id, l = sub(groupOf(k, data().nodes[id]), 'unlocked_nodes', []); if (l.indexOf(id) >= 0) return { episode_node_data_id: id, payments: [] };
    l.push(id); return { episode_node_data_id: id, payments: payAll(k, data().nodeOpen[id]) }; }); };
  /* forks: the way chosen is kept until an ending is reached, then the other way can be tried */
  function branched(k, from, to) {
    var S = data().story, l = sub(groupOf(k, data().nodes[from]), 'branch_exploration_states', []), e = S.episode[from], x = l.filter(function (x) { return x.episode_data_id === e; })[0];
    if (!x) l.push(x = { episode_data_id: e, exploring_edges: [] }); x.exploring_edges = x.exploring_edges.filter(function (g) { return g.from !== from; }).concat([{ from: from, to: to }]);
  }
  function storyEnd(k, id) { var S = data().story; if (S.ends.indexOf(id) < 0) return; var g = groupOf(k, data().nodes[id]); g.branch_exploration_states = (g.branch_exploration_states || []).filter(function (x) { return x.episode_data_id !== S.episode[id]; }); }
  handlers['/ck.game.EpisodeService/SelectBranch'] = function (req) { return edit(function (k) {
    var from = req.branch_node_data_id, to = req.selected_node_data_id; if (data().story.branch[to] !== from) throw fail('that way does not start here'); branched(k, from, to); return { branch_node_data_id: from, selected_node_data_id: to }; }); };
  handlers['/ck.game.EpisodeService/SelectParentBranchAndClearNode'] = function (req) { return edit(function (k) {
    var to = req.selected_node_data_id, from = data().story.branch[to], ids = clearNodes(k, [to]); if (from) branched(k, from, to); if (ids.length) storyEnd(k, to);
    return { episode_node_data_ids: ids, payments: ids.length ? payAll(k, data().nodePay[to]) : [], first_clear_rewards: ids.length ? giveAll(k, data().nodeRewards[to]) : [],
             branch_node_data_id_opt: from ? { int_value: from } : { no_int: {} }, selected_node_data_id_opt: from ? { int_value: to } : { no_int: {} } }; }); };
  /* boss raids of the story: up to three teams, paid like a stage when they are won */
  function raidLand(node) { var L = data().lands, id = Object.keys(L).filter(function (i) { return L[i].node === node && L[i].team === 34; })[0]; if (!id) throw fail('unknown raid ' + node); return Number(id); }
  handlers['/ck.game.EpisodeService/StartEpisodeRaid'] = function (req) { return edit(function (k) {
    var id = raidLand(req.episode_node_data_id), land = data().lands[id]; if (itemCount(k, land.costItem) < land.cost) throw fail('not enough stamina');
    var team = fighters(k, req, land.team), b = { id: uuid(), land_data_id: id, random_seed: Math.random() * 0x7fffffff | 0, episode_node_data_id: { int_value: land.node }, no_mutation: {}, no_episode_challenge_configuration: {} };
    sub(k, 'adventure_map').ongoing_land_battle_value = b; begin(k, 'land', b.id, team); return { ongoing_battle: b, team_detail: teamDetail(k, team), payments: [] }; }); };
  handlers['/ck.game.EpisodeService/CompleteEpisodeRaid'] = function (req) { return edit(function (k) {
    var r = completeLand(k, { land_battle_id: req.battle_id, adventure_stars: 3 }); return { episode_node_data_ids: r.nodes, completed_battle_id: req.battle_id, land_record: r.land_record, rewards: r.rewards, payments: r.payments, first_clear_rewards: r.firstRewards, no_land_play_count: {} }; }); };
  handlers['/ck.game.EpisodeService/FailToCompleteEpisodeRaid'] = function (req) { var r = handlers['/ck.game.AdventureService/FailToCompleteLand']({ land_battle_id: req.battle_id }); r.completed_battle_id = req.battle_id; delete r.completed_land_battle_id; if (!r.land_record_value) r.no_land_record = {}; return r; };
  handlers['/ck.game.EpisodeService/FastForwardEpisodeRaid'] = function (req) { return edit(function (k) {
    var r = quick(k, { land_data_id: raidLand(req.episode_node_data_id), play_count: req.play_count, battle_participants: req.battle_participants }); return { episode_node_data_id: req.episode_node_data_id, rewards_per_play: r.rewards_per_play, payments: r.payments, no_land_play_count: {} }; }); };
  /* the collection book of an episode, the book of its Cookies, and the journal */
  handlers['/ck.game.EpisodeService/ClearStoryCollectionBookMission'] = function (req) { return edit(function (k) {
    var id = req.story_collection_book_mission_data_id, m = data().story.missions[id], l = sub(sub(k, 'episodes'), 'cleared_story_collection_book_mission_data_ids', []); if (!m || l.indexOf(id) >= 0) throw fail('nothing to collect'); if (!metAll(k, m[0])) throw fail('not done yet');
    l.push(id); return { story_collection_book_mission_data_id: id, rewards: giveAll(k, m[1]) }; }); };
  function book(k, g) { return sub(groupOf(k, g), 'collection'); }
  handlers['/ck.game.EpisodeService/UnlockEpisodeGroupCollectionEntry'] = function (req) { return edit(function (k) {
    var id = req.episode_group_collection_entry_data_id, g = data().story.entry[id]; if (!g) throw fail('unknown entry'); addAll(book(k, g), 'unlocked_collection_entry_data_ids', [id]); return { episode_group_collection_entry_data_id: id }; }); };
  handlers['/ck.game.EpisodeService/CompleteEpisodeGroupCollection'] = function (req) { return edit(function (k) {
    var g = req.episode_group_data_id, c = req.episode_group_collection_data_id, fresh = addAll(book(k, g), 'completed_episode_group_collection_data_ids', [c]); return { episode_group_data_id: g, episode_group_collection_data_id: c, rewards: fresh.length ? giveAll(k, (data().story.book[g] || {})[c]) : [] }; }); };
  function metAll(k, list) { return list.every(function (q) { var f = GOALS[q[0]], v = q[1]; if (!f) return false; var n = q[0] === 4 ? v[1] || 1 : 1; return f(k, v) >= n; }); }
  function journals(k) { var j = sub(sub(k, 'episodes'), 'journals'); ['cleared_collection_data_ids', 'placed_deco_data_ids', 'claimed_reward_steps'].forEach(function (n) { sub(j, n, []); }); return j; }
  function pages(k, ids) { var J = data().story.journal, j = journals(k), out = []; ids.forEach(function (id) { if (J[id] && metAll(k, J[id][1]) && addAll(j, 'cleared_collection_data_ids', [id]).length) out = out.concat(J[id][2]); }); return giveAll(k, out); }
  handlers['/ck.game.EpisodeService/EnterEpisodeJournal'] = function () { return edit(function (k) { var J = data().story.journal, r = pages(k, Object.keys(J).filter(function (i) { return J[i][3]; }).map(Number)); return { journals: journals(k), rewards: r }; }); };
  handlers['/ck.game.EpisodeService/ClearEpisodeJournalCollections'] = function (req) { return edit(function (k) { var ids = req.collection_data_ids || [], r = pages(k, ids), d = journals(k).cleared_collection_data_ids; return { collection_data_ids: ids.filter(function (i) { return d.indexOf(i) >= 0; }), rewards: r }; }); };
  handlers['/ck.game.EpisodeService/ClaimEpisodeJournalRewards'] = function (req) { return edit(function (k) {
    var S = data().story, g = req.group_data_id, j = journals(k), n = Object.keys(S.journal).reduce(function (a, i) { var p = S.journal[i]; return p[0] === g ? a + p[1].filter(function (q) { return metAll(k, [q]); }).length : a; }, 0), m = j.claimed_reward_steps.filter(function (e) { return e.key === g; })[0], now = Date.now(), got = [];
    if (!m) j.claimed_reward_steps.push(m = { key: g, value: { step_nums: [] } });
    (S.steps[g] || []).forEach(function (s) { if (s[1] > n || m.value.step_nums.indexOf(s[0]) >= 0) return; m.value.step_nums.push(s[0]); got = got.concat(s[2], s[3].length && now >= s[4] && (!s[5] || now < s[5]) ? s[3] : []); });
    return { group_data_id: g, journals: j, rewards: giveAll(k, got) }; }); };
  handlers['/ck.game.EpisodeService/PlaceEpisodeJournalDeco'] = function (req) { return edit(function (k) {
    var D = data().story.decos, d = req.deco_data_id, g = req.episode_journal_group_data_id, j = journals(k); j.placed_deco_data_ids = j.placed_deco_data_ids.filter(function (i) { return D[i] !== g; }).concat(D[d] === g ? [d] : []); return { episode_journal_group_data_id: g, journals: j, placed_deco_data_id: d }; }); };
  handlers['/ck.game.EpisodeService/EnterEpisode'] = function (req) {
    return edit(function (k) {
      var gs = sub(sub(k, 'episodes'), 'groups', []), g = gs.filter(function (x) { return x.episode_group_data_id === req.episode_group_data_id; })[0];
      if (!g) gs.push(g = { episode_group_data_id: req.episode_group_data_id, cleared_nodes: [] });
      addAll(g, 'entered_episode_data_ids', [req.episode_data_id]); return { episode_data_id: req.episode_data_id };
    });
  };
  handlers['/ck.game.EpisodeService/OpenEpisodeGroup'] = function (req) { return { episode_group_data_id: req.episode_group_data_id, payments: [], initially_auto_cleared_episode_node_data_ids: [] }; };

  /* ---- building. A structure goes pre_construction -> constructing -> (time) -> approved: constructed. levels[id][n-1] is the
   * table row for reaching level n: [full cost, build milliseconds, rewards, price alone, materials alone] */
  function structure(k, id) {
    var s = (k.town.structures || []).filter(function (x) { return x.id === id; })[0]; if (!s) throw fail('no such structure'); return s;
  }
  function levelRow(s, level) { return (data().structures[s.data_id] || [])[level - 1] || [[], 0, [], [], []]; }
  function startBuild(s, kind, ms) { s.construction_status = { constructing: { kind: kind, passive_not_applied_ends_at: { current_time_millis: String(Date.now() + ms) }, is_cookie_house_automation: false } }; s.last_updated_at = nowTime(); }
  function finishBuild(k, s) {
    var kind = (s.construction_status.constructing || {}).kind;
    if (kind === 2 || kind === 'LEVEL_UP') s.level = (s.level === undefined ? 1 : s.level) + 1; else s.level = s.level || 1;    /* a building is level 0 until it is built */
    s.construction_status = { constructed: { constructed_at: nowTime() } }; s.last_updated_at = nowTime();
    addAll(k.town, 'historically_constructed_structure_data_ids', [s.data_id]);
    return giveAll(k, levelRow(s, s.level)[2]);
  }
  handlers['/ck.game.TownService/SupplyConstructionMaterials'] = function (req) {
    return edit(function (k) {
      var s = structure(k, req.structure_id), row = levelRow(s, s.level || 1), pre = s.construction_status.pre_construction;
      if (!pre) throw fail('materials were already supplied');
      var p = payAll(k, row[4]); startBuild(s, pre.kind || 0, row[1]);     /* its price was paid in the shop */
      return { structure: s, payments: p };
    });
  };
  handlers['/ck.game.TownService/LevelUpStructure'] = function (req) {
    return edit(function (k) {
      var s = structure(k, req.id), row = levelRow(s, (s.level === undefined ? 1 : s.level) + 1), p;
      if (s.data_id === CASTLE && s.level) ((k.castle || {}).quests || []).forEach(function (q) { var d = castleGoal(q.data_id); if (d && questCount(q) < d[3]) throw fail('a castle mission is not done yet'); });
      p = payAll(k, row[0]);
      startBuild(s, s.was_broken && !s.level ? 'RESTORATION' : 'LEVEL_UP', row[1]); return { updated_structure: s, payments: p };
    });
  };
  handlers['/ck.game.TownService/ApproveConstruction'] = function (req) {
    return edit(function (k) { var s = structure(k, req.structure_id); return { rewards: finishBuild(k, s), structure: s }; });
  };
  /* ---- land. segments[id] = [battle stage (0: none), unlock milliseconds, materials, rewards] */
  function openSegment(k, id) {
    var l = sub(k.town, 'unlocked_segments', []), seg = data().segments[id]; if (!seg) throw fail('unknown land ' + id);
    k.town.segment_unlock_progresses = (k.town.segment_unlock_progresses || []).filter(function (x) { return x.data_id !== id; });
    var rewards = byId(l, id) ? [] : giveAll(k, seg[3]); if (!byId(l, id)) l.push({ data_id: id });
    return { unlocked_segment: { data_id: id }, rewards: rewards };
  }
  handlers['/ck.game.TownService/UnlockBattleTownSegment'] = function (req) { return edit(function (k) {
    var land = (data().segments[req.segment_data_id] || [])[0], r = landRecord(sub(k, 'adventure_map'), land);
    if (!r || !r.completed) throw fail('stage ' + land + ' is not cleared'); return openSegment(k, req.segment_data_id); }); };
  handlers['/ck.game.TownService/StartTownSegmentUnlock'] = function (req) { return edit(function (k) {
    var seg = data().segments[req.segment_data_id]; if (!seg) throw fail('unknown land');
    var p = payAll(k, seg[2]), pr = { data_id: req.segment_data_id, passive_not_applied_unlocks_at: { current_time_millis: String(Date.now() + seg[1]) }, is_automated: false };
    sub(k.town, 'segment_unlock_progresses', []).push(pr); return { segment_unlock_progress: pr, payments: p }; }); };
  handlers['/ck.game.TownService/FinishTownSegmentUnlock'] = function (req) { return edit(function (k) { return openSegment(k, req.segment_data_id); }); };
  handlers['/ck.game.TownService/InstantCompleteTownSegmentUnlock'] = function (req) { return edit(function (k) {
    var pr = byId(k.town.segment_unlock_progresses, req.segment_data_id); if (!pr) throw fail('that land is not being unlocked');
    var left = Number(pr.passive_not_applied_unlocks_at.current_time_millis) - Date.now(), p = left > 0 ? [pay(k, data().crystalItem, crystalsFor(left))] : [];
    var r = openSegment(k, req.segment_data_id); r.payments = p; return r; }); };
  /* ---- the fountain fills with goods for a while (fountainMs, by level) and then waits to be emptied. Every group of goods adds
   * a piece at its own pace; which one, for a group of several, is drawn by weight among those whose stage is cleared. */
  function met(k, list) { return list.every(function (q) { var v = q[1]; return q[0] === 25 ? kingdomLevel(k) >= v[0] : q[0] === 11 ? !!GOALS[11](k, v) : q[0] === 73 ? GOALS[73](k, v) >= v[1] : false; }); }
  function fillFountain(k, s) {
    var d = data(), t = nowTime(), f = s.fountain_production_value || (s.fountain_production_value = { last_rewarded_at: t, last_updated_at: t }), lv = Math.max(1, s.level || 1);
    var ms = function (x) { return Number((x || {}).current_time_millis || 0); }, from = ms(f.last_rewarded_at), full = d.fountainMs[Math.min(lv, d.fountainMs.length) - 1];
    var a = Math.min(full, Math.max(0, ms(f.last_updated_at) - from)), b = Math.min(full, Math.max(0, Date.now() - from)), groups = {}, have = {};
    (f.stacked_items || []).forEach(function (e) { have[e.key] = Number(e.value); });
    d.fountain.forEach(function (r) { var n = r[2][Math.min(lv, r[2].length) - 1]; if (n > 0 && met(k, r[5])) (groups[r[0]] = groups[r[0]] || []).push([r[3], r[4], n, r[1]]); });
    Object.keys(groups).forEach(function (g) { var l = groups[g], step = l[0][3];
      for (var i = Math.floor(b / step) - Math.floor(a / step); i > 0; i--) { var x = pick(l, 1); have[x[0]] = (have[x[0]] || 0) + x[2]; } });
    f.stacked_items = Object.keys(have).map(function (id) { return { key: +id, value: String(have[id]) }; }); f.last_updated_at = t; return f;
  }
  handlers['/ck.game.TownService/RefreshFountainProductionReward'] = function (req) { return edit(function (k) { return { structure_id: req.structure_id, fountain_production: fillFountain(k, structure(k, req.structure_id)) }; }); };
  handlers['/ck.game.TownService/ReceiveFountainProductionReward'] = function (req) { return edit(function (k) { did(k, 64, [], 1);
    var s = structure(k, req.structure_id), l = fillFountain(k, s).stacked_items.map(function (e) { return [e.key, Number(e.value)]; }), t = nowTime();
    if (!l.length) throw fail('the fountain is empty'); s.fountain_production_value = { last_rewarded_at: t, last_updated_at: t };
    return { structure_id: s.id, fountain_production: s.fountain_production_value, rewards: giveAll(k, l) }; }); };
  /* ---- the Tree of Wishes: four Cookies each ask for one to four kinds of goods and pay per piece. The very first wish is the
   * tutorial's (the one no kingdom level opens). Fulfilled wishes add up to three gifts a day. */
  function grantable(k) { var w = data().wishes; return Object.keys(w).filter(function (id) { return met(k, w[id][6]) && !(w[id][7].length && met(k, w[id][7])); }).map(function (id) { return [+id, w[id][3], w[id]]; }); }
  function wishKind(slot) { return (slot.wishtree_quests || []).reduce(function (m, q) { return Math.max(m, data().wishes[q.quest_data_id][5]); }, 1); }
  function makeWish(k, n, wait) {
    var l = grantable(k), many = 1 + Math.floor(Math.random() * Math.min(4, l.length)), out = [];
    while (out.length < many && l.length) { var x = pick(l, 1), w = x[2]; l.splice(l.indexOf(x), 1); out.push({ quest_data_id: x[0], quantity: w[1] + Math.floor(Math.random() * (w[2] - w[1] + 1)) }); }
    var s = { slot_number: n, available_at: { current_time_millis: String(Date.now() + (wait || 0)) }, wishtree_quests: out, is_visible: false };
    var who = k.cookies.acquired.map(function (c) { return c.data_id; }), liked = who.filter(function (id) { return has(data().wishKinds[wishKind(s)][2], (data().chars[id] || [])[0]); });
    who = liked.length ? liked : who; s.cookie_data_id = who[Math.floor(Math.random() * who.length)]; return s;
  }
  function wishtree(k) {
    var w = sub(k, 'wishtree'), DAY = 864e5, first = Object.keys(data().wishes).filter(function (id) { return data().wishes[id][6].some(function (q) { return q[0] === 25 && q[1][0] === 999; }); })[0];
    if (!(w.slots || []).length) {
      w.slots = [0, 1, 2, 3].map(function (n) { return makeWish(k, n); });
      if (first) { w.slots[0].wishtree_quests = [{ quest_data_id: +first, quantity: 1 }]; w.slots[0].cookie_data_id = 1733776347; }
    }
    if (Number((w.delivery_achievement_reset_at || {}).current_time_millis || 0) <= Date.now()) {
      w.delivery_achievement_reset_at = { current_time_millis: String((Math.floor(Date.now() / DAY) + 1) * DAY) };
      w.today_completed_count = w.today_delivery_achievement_received_count = w.today_delivery_achievement_reward_score = 0;
    }
    return w;
  }
  function wishSlot(w, n) { var s = w.slots.filter(function (x) { return x.slot_number === (n || 0); })[0]; if (!s) throw fail('no such wish'); return s; }
  function wishDay(w, o) { ['today_completed_count', 'today_delivery_achievement_received_count', 'today_delivery_achievement_reward_score', 'delivery_achievement_reset_at'].forEach(function (n) { o[n] = w[n]; }); return o; }
  var WISH = '/ck.game.WishtreeService/';
  handlers[WISH + 'UpdateWishtree'] = function () { return edit(function (k) { return { wishtree: wishtree(k) }; }); };
  handlers[WISH + 'ShowWishtreeQuest'] = function (req) { return edit(function (k) { var s = wishSlot(wishtree(k), req.slot_number); s.is_visible = true; return { slot: s }; }); };
  handlers[WISH + 'CompleteWishtreeQuest'] = function (req) { return edit(function (k) { did(k, 44, [], 1);
    var w = wishtree(k), s = wishSlot(w, req.slot_number), gain = {}, all = data().wishes; if (Number(s.available_at.current_time_millis) > Date.now()) throw fail('that wish is not there yet');
    var p = payAll(k, s.wishtree_quests.map(function (q) { return [all[q.quest_data_id][0], q.quantity]; }));
    s.wishtree_quests.forEach(function (q) { all[q.quest_data_id][4].forEach(function (r) { gain[r[0]] = (gain[r[0]] || 0) + r[1] * q.quantity; }); });
    w.today_completed_count = (w.today_completed_count || 0) + 1; w.today_delivery_achievement_reward_score = (w.today_delivery_achievement_reward_score || 0) + data().wishKinds[wishKind(s)][1];
    var next = makeWish(k, s.slot_number); w.slots[w.slots.indexOf(s)] = next;
    return wishDay(w, { slot: next, payments: p, rewards: giveAll(k, Object.keys(gain).map(function (id) { return [+id, gain[id]]; })) }); }); };
  handlers[WISH + 'RejectWishtreeQuest'] = function (req) { return edit(function (k) {
    var w = wishtree(k), s = wishSlot(w, req.slot_number), next = makeWish(k, s.slot_number, data().wishKinds[wishKind(s)][0]); w.slots[w.slots.indexOf(s)] = next; return { slot: next }; }); };
  handlers[WISH + 'InstantCompleteWishtreeQuestRejectCoolDown'] = function (req) { return edit(function (k) {
    var s = wishSlot(wishtree(k), req.slot_number), left = Number(s.available_at.current_time_millis) - Date.now(), p = left > 0 ? [pay(k, data().crystalItem, crystalsFor(left))] : [];
    s.available_at = nowTime(); return { slot: s, payments: p }; }); };
  /* ---- MyCookie and the Town Square (the square itself: crk-square.js) ---- */
  /* time in the Town Square: every few minutes there are worth a reward, up to a daily amount (the game's SquareBuffs table).
   * k.square = { day, since: when the time was last added up, 0 outside, got: today's amounts, ms: time not yet cashed in } */
  function squareTimes(k) {
    var q = sub(k, 'square'), now = Date.now(), day = seoulMidnight(1), add = q.since ? Math.max(0, now - q.since) : 0;
    if (q.day !== day) { q.day = day; q.got = {}; }
    if (q.since) q.since = now;
    modes().squareBuffs.forEach(function (b) { var ms = sub(q, 'ms'); if (met(k, b[5])) ms[b[0]] = Math.min((ms[b[0]] || 0) + add, Math.ceil(b[3] / b[2]) * b[4]); });
    return q;
  }
  function buffTimes(k) {
    var q = squareTimes(k), info = {}; modes().squareBuffs.forEach(function (b) { info[b[0]] = { accumulated_seconds: String(Math.floor((sub(q, 'ms')[b[0]] || 0) / 1000)), daily_acquired: sub(q, 'got')[b[0]] || 0 }; });
    return { buffs_info: Object.keys(info).map(function (id) { return { key: +id, value: info[id] }; }), last_updated_at: nowTime() };
  }
  function squareTime(what) {      /* 'in', 'tick' or 'out', told by crk-square.js */
    edit(function (k) { var q = sub(k, 'square'); if (what === 'in') q.since = 0; squareTimes(k); if (what === 'in') q.since = Date.now(); if (what === 'out') q.since = 0; return {}; });
  }
  /* ---- the square's events: the calendar is the game's own; each can be won once a day. k.square_events = { day, won: {event: n}, 'event,start': {...} } */
  function eventDay(k) { var e = sub(k, 'square_events'), day = seoulMidnight(1); if (e.day !== day) k.square_events = e = { day: day, won: {} }; return e; }
  function eventNow(id) {
    var q = modes().square, now = Date.now(), midnight = seoulMidnight(1) - 864e5, week = new Date(now + 324e5).getUTCDay() || 7;
    return q.events.filter(function (e) { var d = q.eventDates[e[0]] || []; return (!id || e[0] === id) && e[1].indexOf(week) >= 0 && now >= midnight + e[2] * 6e4 && now < midnight + e[3] * 6e4 && (!d[0] || now >= d[0]) && (!d[1] || now < d[1]); })
      .map(function (e) { return { id: e[0], from: midnight + e[2] * 6e4, to: midnight + e[3] * 6e4 }; });
  }
  function eventOf(k, id) { var e = eventNow(id)[0]; if (!e) throw fail('that event is not on now'); return sub(eventDay(k), id + ',' + e.from); }
  function dice(text) { var h = 2166136261; for (var i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619); h ^= h >>> 13; h = Math.imul(h, 1540483477); return (h ^ (h >>> 15)) >>> 0; }
  function squareEvents(k) {
    var day = eventDay(k), type = modes().square.eventType; dayCounts(k);
    return eventNow().filter(function (e) { return type[e.id] <= 4; }).map(function (e) {      /* 5 is the quiz's hour */
      var s = sub(day, e.id + ',' + e.from), t = type[e.id];
      return { data_id: e.id, started_at: { current_time_millis: String(e.from) }, ends_at: { current_time_millis: String(e.to) }, rewards_received: t === 3 ? !!s.taken || (day.won[e.id] || 0) >= modes().square.eventMax[e.id] : (day.won[e.id] || 0) > 0,
        state: t === 1 ? { open_vault: { password_entered_count: s.tries || 0 } } : t === 2 ? { remove_obstacle: {} } : t === 3 ? { post_office: { post_office_reward_group_data_id: s.group || 0 } }
          : { return_lost: { repeated_returned_count: s.again || 0, last_returned_at: { current_time_millis: String(s.last || 0) }, claimed_mission_data_ids: s.claimed || [] } } };
    });
  }
  function winEvent(k, id, list) {
    var d = eventDay(k); if ((d.won[id] || 0) >= modes().square.eventMax[id]) throw fail('today\'s reward of that event was already received');
    d.won[id] = (d.won[id] || 0) + 1; dayCounts(k); (NOW || {}).dayCounts = true; did(k, 528, [id], 1); return giveAll(k, list || modes().square.eventRewards[id]);
  }
  /* how often each event's prize was taken today: the game counts '3 of 3 left' from this */
  function dayCounts(k) {
    var won = eventDay(k).won, c = sub(k, 'daily_action_counters'); c.last_updated_at = nowTime();
    c.lobby_event_rewards_receive_counter = Object.keys(won).map(function (id) { return { key: +id, value: String(won[id]) }; }); return c;
  }
  var EVENT = '/ck.game.LobbyEventService/';
  /* Lost & Found: the first find of the day gives the prize, ten more a few coins; what everybody finds together (counted by the square server) fills four gauges */
  handlers[EVENT + 'ReturnLostItem'] = function (req) { return edit(function (k) {
    var q = modes().square, id = req.event_data_id, s = eventOf(k, id), first = !eventDay(k).won[id], got = []; if (!q.lost[id]) throw fail('nothing can be returned to that event');
    if (first) got = winEvent(k, id); else if ((s.again || 0) < q.lostAgain[2]) { s.again = (s.again || 0) + 1; got = giveAll(k, [[q.lostAgain[0], q.lostAgain[1]]]); }
    s.last = Date.now(); return { rewards: got, is_first_returned: first, last_returned_at: nowTime() }; }); };
  handlers[EVENT + 'ClaimReturnLostMissionRewards'] = function (req) { return edit(function (k) {
    var id = req.event_data_id, s = eventOf(k, id), had = sub(s, 'claimed', []), l = (modes().square.lost[id] || []).filter(function (m) { return (req.mission_data_ids || []).indexOf(m[0]) >= 0 && had.indexOf(m[0]) < 0; });
    if (!l.length) throw fail('there is nothing to claim'); s.claimed = had.concat(l.map(function (m) { return m[0]; }));
    return { rewards: giveAll(k, l.map(function (m) { return [m[1], m[2]]; })), claimed_mission_data_ids: s.claimed }; }); };
  /* the same four numbers for everybody in the square, so that friends can search together */
  function vaultCode(id) { return ('000' + dice('vault' + id + ',' + (eventNow(id)[0] || {}).from) % 10000).slice(-4); }
  handlers[EVENT + 'CheckPaperSlip'] = function (req) { return edit(function (k) {
    var id = req.event_data_id, s = eventOf(k, id), seen = sub(s, 'seen', []), left = [0, 1, 2, 3].filter(function (i) { return seen.indexOf(i) < 0; }), i = left.length ? left[Math.floor(Math.random() * left.length)] : Math.floor(Math.random() * 4);
    addAll(s, 'seen', [i]); return { exposed_password_index: i, exposed_value: vaultCode(id)[i] }; }); };
  handlers[EVENT + 'EnterVaultPassword'] = function (req) { return edit(function (k) {
    var id = req.event_data_id, s = eventOf(k, id); if ((s.tries || 0) >= 3) throw fail('no tries left'); if (eventDay(k).won[id]) throw fail('the vault was already opened today');
    s.tries = (s.tries || 0) + 1; var right = String(req.password) === vaultCode(id); return { is_correct: right, rewards: right ? winEvent(k, id) : [] }; }); };
  handlers[EVENT + 'OpenHiddenBoxInObstacle'] = function (req) { return edit(function (k) { eventOf(k, req.event_data_id); return { rewards: winEvent(k, req.event_data_id) }; }); };
  handlers[EVENT + 'GetPostOfficeRewardGroup'] = function (req) { return edit(function (k) {
    var s = eventOf(k, req.event_data_id), l = modes().square.post, n;
    if (!s.group) { n = Math.random() * l.reduce(function (a, x) { return a + x[2]; }, 0); l.some(function (x) { s.group = x[0]; return (n -= x[2]) < 0; }); }
    return { post_office_reward_group_data_id: s.group }; }); };
  handlers[EVENT + 'SelectPostOfficeReward'] = function (req) { return edit(function (k) {
    var id = req.event_data_id, s = eventOf(k, id), g = modes().square.post.filter(function (x) { return x[0] === s.group; })[0], r = g && g[1][req.selected_reward_index || 0];
    if (!r || s.taken || req.reward_group_data_id !== s.group) throw fail('there is no such reward'); s.taken = 1; did(k, 547, [], 1); return { rewards: winEvent(k, id, [r]) }; }); };

  /* ---- the square's mini-games. The match is played on the square server; what it means for this kingdom is written here.
   * k.lobby_games = { seasons, daily_acquired_coins, extensions } as the game knows it, k.square_news = what the game is still to be told */
  var GAMEKEY = { quiz: 'quiz', tree: 'tree', race: 'block_race', herd: 'herd', beat: 'beat', stack: 'stack' };
  function gameStarted(game) {      /* a ticket is used when the match begins */
    edit(function (k) {
      var q = modes().square, t = q.tickets[game]; try { pay(k, t[0], t[1]); } catch (e) { console.warn('[crk] square game without a ticket'); }
      sub(sub(k, 'square_news'), 'items', []).push(t[0]); did(k, 580, [q.ids[game][1]], 1); did(k, 581, [q.ids[game][1]], 1); did(k, 797, [q.ids[game][0]], 1); did(k, 798, [q.ids[game][0]], 1); return {};
    });
  }
  function best(o, name, n) { var old = o[name] || 0; if (n > old) o[name] = n; return n > old; }
  function gameRecord(l, key) { var x = l.filter(function (e) { return e[key]; })[0]; if (!x) { l.push(x = {}); x[key] = {}; } return x[key]; }
  function gameEnded(m) {
    edit(function (k) {
      var q = modes().square, key = GAMEKEY[m.game], g = sub(k, 'lobby_games'), e = gameRecord(sub(g, 'extensions', []), key), x = {}, now = Date.now(), day = seoulMidnight(1);
      var row = q.places[Math.max(1, Math.min(7, m.users))], more = (q.more[m.game] || []).reduce(function (a, s) { return ({ tree: m.combo, beat: m.combo, stack: m.count, herd: m.count, race: m.ms ? m.gauge : -1 })[m.game] >= s[0] ? s[1] : a; }, 0);
      var none = m.game === 'race' ? !m.ms : !m.score, coins = m.game === 'quiz' ? m.coins : (none ? 20 : row[Math.min(row.length, m.rank) - 1]) + more + (m.coins || 0);
      var c = sub(g, 'daily_acquired_coins'); if (c.day !== day) g.daily_acquired_coins = c = { amount: 0, day: day }; coins = Math.max(0, Math.min(coins, q.dayCoins - (c.amount || 0))); c.amount = (c.amount || 0) + coins; c.updated_at = nowTime();
      if (m.game === 'quiz') { e.total_correct_answers = (e.total_correct_answers || 0) + m.correct; e.ongoing_correct_answer_streak = m.streak; best(e, 'max_correct_answer_streak', m.best); }
      if (m.game === 'tree') { best(e, 'max_combo', m.combo); best(e, 'max_score', m.score); e.cut_count = (e.cut_count || 0) + m.cuts; x = { max_combo: m.combo, max_combo_score: m.extra }; }
      if (m.game === 'beat') { x = { new_record: best(e, 'max_score', m.score), new_combo_record: best(e, 'max_combo', m.combo), max_combo: m.combo, max_combo_score: m.extra }; ['perfect_count', 'nice_count', 'miss_count'].forEach(function (n, i) { e[n] = (e[n] || 0) + m.marks[i]; }); }
      if (m.game === 'stack') x = { new_record: best(e, 'max_score', m.score), new_ingredient_record: best(e, 'max_ingredient_count', m.count), ingredient_count: m.count, ingredient_bonus_score: m.extra };
      if (m.game === 'herd') x = { new_score_record: best(e, 'max_score', m.score), new_caught_cake_hound_count_record: best(e, 'max_caught_cake_hound_count', m.count), cake_score: m.cake, whole_cake_score: m.whole, caught_cake_hound_count: m.count };
      if (m.game === 'race') { var old = Number(((e.min_time || {}).duration_value || {}).millis || 0), rec = m.ms > 0 && (!old || m.ms < old); if (rec) e.min_time = { duration_value: { millis: String(m.ms) } }; if (!e.min_time) e.min_time = { no_duration: {} };
        x = { item_use_count: m.used, action_gauge_remaining: m.gauge, time: m.ms ? { duration_value: { millis: String(m.ms) } } : { no_duration: {} }, new_record: rec }; }
      if (m.game !== 'quiz') x.is_default_reward = none;
      var s = q.seasons.filter(function (z) { return z[1] === m.game && z[2] <= now && now < z[3]; })[0], season = null;
      if (s) { season = sub(sub(g, 'seasons'), s[0]); season.data_id = s[0]; season.accumulated_score = String(Number(season.accumulated_score || 0) + (m.score || 0)); season.rewards_received = false; season.extension = {}; season.extension[key] = JSON.parse(JSON.stringify(e)); }
      var t = q.tickets[m.game], ext = {}, res = {}; ext[key] = JSON.parse(JSON.stringify(e)); res[key] = x;
      sub(k, 'square_news').result = { score: m.score || 0, rank: m.rank, rewards: giveAll(k, [[q.coin, coins]]).concat(boost(k, t[2], t[3])), extension: ext, result_extension: res, daily_acquired_coins: { amount: c.amount, updated_at: c.updated_at } };
      if (season) k.square_news.result.season_value = JSON.parse(JSON.stringify(season)); else k.square_news.result.no_season = {};
      return {};
    });
  }
  /* the prize for taking part: minutes that count as spent in the square */
  function boost(k, id, n) {
    var ms = (modes().square.boosts[id] || 0) * n; if (!ms) return []; squareTimes(k);
    modes().squareBuffs.forEach(function (b) { var o = sub(sub(k, 'square'), 'ms'); if (met(k, b[5])) o[b[0]] = Math.min((o[b[0]] || 0) + ms, Math.ceil(b[3] / b[2]) * b[4]); });
    return [{ origin_reward_value: { lobby_time_boost: { boost: { data_id: id, amount: String(n), received_at: nowTime() } } } }];
  }
  handlers['/ck.game.LobbyGameService/GetLobbyGameRankings'] = function (req) { return edit(function (k) {
    var id = req.season_data_id, s = ((k.lobby_games || {}).seasons || {})[id]; return { season_data_id: id, my_record: s && (req.offset || 0) === 0 ? { lobby_game_rank_record_value: { rank: 1, ratio: 0.01, score: s.accumulated_score } } : { no_lobby_game_rank_record_value: {} }, top_records: [], minimum_scores: {} }; }); };
  handlers['/ck.matchmaker.MatchmakerService/GetPingEndpoints'] = function () { var o = {}; modes().square.regions.forEach(function (r) { o[r] = { hostname: 'square.crk.offline', port: 443 }; }); return { ping_endpoints: o }; };
  /* practice, alone: the round is made here, the game does the rest itself */
  handlers['/ck.game.LobbyService/GenerateLobbyTree'] = function () { Module.crkTwoButtons = true; return { tree: Module.crkGen.tree(1600, Math.random).map(function (b) { return [2, 0, 1, 3][b]; }) }; };
  handlers['/ck.game.LobbyService/GenerateLobbyBeat'] = function () { Module.crkTwoButtons = true; return { notes: Module.crkGen.beat(modes().square, Math.random).map(function (n) { return { id: n.id, beats: n.beats.map(function (b) { return { position: b.pos, hit_type: b.hit_type }; }) }; }) }; };
  handlers['/ck.game.LobbyService/GenerateLobbyStackRounds'] = function () { Module.crkTwoButtons = true; return { rounds: Module.crkGen.stack(modes().square, Math.random).map(function (r) {
    return { number: r.number, duration: { millis: String(r.ms) }, round_ingredients_data_ids: r.ingredients, special_ingredients: Object.keys(r.special).map(function (i) { return { data_id: +i, value_modifier: r.special[i] }; }), rows: r.rows }; }) }; };
  handlers['/ck.game.LobbyService/UpdateLobbyState'] = function () { return edit(function (k) { var s = sub(k, 'lobby_state'), r = { events: { events: [] }, quest_board: {}, report_count: { last_reported_at: { no_time: {} } }, default_emoji_data_id: { no_int: {} } }; Object.keys(s).forEach(function (n) { r[n] = s[n]; }); r.buff_times = buffTimes(k); r.events = { events: squareEvents(k) }; return { lobby_state: r, chat_blocked_until: { no_time: {} }, no_champions_pvp_winner: {} }; }); };
  handlers['/ck.game.LobbyService/ReceiveLobbyBuffRewards'] = function () { return edit(function (k) {
    var q = squareTimes(k), got = []; modes().squareBuffs.forEach(function (b) {
      var id = b[0], n = Math.floor((sub(q, 'ms')[id] || 0) / b[4]), have = sub(q, 'got')[id] || 0, amount = Math.min(n * b[2], Math.max(0, b[3] - have));
      if (n) q.ms[id] -= n * b[4]; if (amount) { q.got[id] = have + amount; got = got.concat(giveAll(k, [[b[1], amount]])); }
    });
    return { rewards: got, buff_times: buffTimes(k), buff_received_at: nowTime() }; }); };
  handlers['/ck.game.LobbyService/GetChannelId'] = function (req) { return { channel_id: 1, optional_language_type: req.optional_language_type }; };
  handlers['/ck.game.LobbyService/IsChannelAvailable'] = function (req) { return { is_available: req.channel_id === 1 }; };
  handlers['/ck.game.LobbyService/GetPopularChannels'] = function () { return { popular_channels: [{ channel_id: 1, channel_occupancy: 1 }] }; };
  handlers['/ck.game.LobbyService/UpdateLobbyDefaultEmojiDataId'] = function (req) { return edit(function (k) { var e = req.default_emoji_data_id || { no_int: {} }; sub(k, 'lobby_state').default_emoji_data_id = e; return { default_emoji_data_id: e }; }); };
  function myCookie(k) { return (k.cookies.custom_cookie || {}).custom_cookie_value; }
  function looksOf(k) { return sub(sub(k, 'inventory'), 'cookie_looks', []); }
  function lookById(k, id) { var l = looksOf(k).filter(function (x) { return x.id === id; })[0]; if (!l) refuse('no look ' + id); return l; }
  function newLook(k, id, color) { var l = { id: uuid(), data_id: id, marker: { no_favorite_marker_value: {} }, is_locked: false, no_pending_dyeing: {}, color: color || { default: {} }, composition_count: 0, preset_slots: [] }; looksOf(k).push(l); return l; }
  /* one piece out of a pile becomes a look of its own (worn, dyed, locked or marked) */
  function unpile(k, id) { var v = sub(sub(k, 'inventory'), 'vanilla_cookie_looks'), n = Number(v[id] || 0); if (n < 1) refuse('not enough of look ' + id); if (n > 1) v[id] = String(n - 1); else delete v[id]; return newLook(k, id); }
  handlers['/ck.game.CustomCookieService/CreateCustomCookie'] = function (req) {
    return edit(function (k) {
      if (myCookie(k)) refuse('MyCookie is already made');
      var L = modes().looks, worn = {}, colors = {}, v = sub(sub(k, 'inventory'), 'vanilla_cookie_looks'), chosen = req.equipped_default_cookie_look_data_ids || [];
      (req.customized_colors || []).forEach(function (e) { colors[e.key] = e.value; });      /* a map arrives as a list of pairs */
      chosen.forEach(function (id) { if (L.defaults.indexOf(id) < 0 && L.initial.indexOf(id) < 0) refuse('look ' + id + ' does not exist to begin with'); });
      L.initial.concat(chosen).forEach(function (id) { worn[L.type[id]] = id; });
      var on = Object.keys(worn).map(function (t) { return worn[t]; });
      k.cookies.custom_cookie = { custom_cookie_value: { name: req.custom_cookie_name || 'MyCookie', voice_data_id: req.voice_data_id || 0, preset_slot: 0 } };
      var off = L.initial.concat(L.defaults).filter(function (id) { return on.indexOf(id) < 0; });
      off.forEach(function (id) { v[id] = String(Number(v[id] || 0) + 1); });
      var put = on.map(function (id) { var l = newLook(k, id, colors[id] ? { custom: colors[id] } : null); l.preset_slots = [0]; return l; });
      return { custom_cookie: myCookie(k), equipped_cookie_look_rewards: put.map(function (l) { return { cookie_look: l }; }),
        detached_cookie_look_rewards: off.map(function (id) { return { origin_reward_value: { vanilla_cookie_look: { data_id: id, amount: '1' } } }; }) };
    });
  };
  handlers['/ck.game.CustomCookieService/ChangeCustomCookieName'] = function (req) { return edit(function (k) { var c = myCookie(k); if (!c) refuse('no MyCookie'); c.name = req.custom_cookie_name || c.name; return { changed_custom_cookie_name: c.name }; }); };
  handlers['/ck.game.CustomCookieService/EditCookieLooks'] = function (req) {
    return edit(function (k) {
      var ids = {}, changes = [], paid = [], got = [], L = modes().looks, me = myCookie(k); if (!me) refuse('no MyCookie');
      function find(p) {
        if (p.concrete_id) return lookById(k, p.concrete_id);
        if (p.dummy_id) return lookById(k, ids[p.dummy_id]);
        var c = p.convert_id, l; if (ids[c.dummy_id]) return lookById(k, ids[c.dummy_id]);
        l = unpile(k, c.vanilla_data_id); ids[c.dummy_id] = l.id; paid.push({ data_id: l.data_id, amount: '1' }); got.push(l); return l;
      }
      function slots(l, slot, wear) {
        var now = (l.preset_slots || []).filter(function (x) { return x !== slot; }).concat(wear ? [slot] : []);
        if (now.length === (l.preset_slots || []).length) return; l.preset_slots = now; changes.push({ preset_slots_changed: { id: l.id, preset_slots: now.slice() } });
      }
      (req.commands || []).forEach(function (c) {
        var kind = Object.keys(c)[0], q = c[kind] || {}, slot = q.preset_slot || 0, l;
        if (kind === 'update_voice') { me.voice_data_id = q.voice_data_id; changes.push({ voice_updated: { voice_data_id: q.voice_data_id } }); return; }
        if (kind === 'update_preset_slot') { me.preset_slot = slot; changes.push({ preset_slot_updated: { preset_slot: slot } }); return; }
        l = find(q.proxy_cookie_look_id || {});
        if (kind === 'equip') { looksOf(k).forEach(function (x) { if (x !== l && L.type[x.data_id] === L.type[l.data_id]) slots(x, slot, false); }); slots(l, slot, true); }
        if (kind === 'unequip') slots(l, slot, false);
        if (kind === 'lock' || kind === 'unlock') { l.is_locked = kind === 'lock'; changes.push({ is_locked_changed: { id: l.id, is_locked: l.is_locked } }); }
        if (kind === 'mark' || kind === 'unmark') { l.marker = kind === 'mark' ? { favorite_marker_value: q.marker || {} } : { no_favorite_marker_value: {} }; changes.push({ marker_changed: { id: l.id, marker: l.marker } }); }
      });
      return { converted_payments: paid, converted_rewards: got.map(function (l) { return { cookie_look: l }; }), cookie_look_ids_by_dummy_id: ids, cookie_look_changes: changes };
    });
  };
  handlers['/ck.game.LobbyService/SaveLobbyDialogChoices'] = function (req) { return edit(function (k) { addAll(k, 'lobby_talks', req.dialog_group_data_ids); return { dialog_group_data_ids: req.dialog_group_data_ids || [] }; }); };
  handlers[WISH + 'ReceiveWishtreeDeliveryAchievement'] = function () { return edit(function (k) { did(k, 96, [], 1);
    var w = wishtree(k), got = w.today_delivery_achievement_received_count || 0, l = [];
    data().wishGifts.slice(got).forEach(function (g) { if ((w.today_delivery_achievement_reward_score || 0) >= g[0]) { l = l.concat(g[1]); got++; } });
    if (!l.length) throw fail('no gift is ready'); w.today_delivery_achievement_received_count = got; return wishDay(w, { rewards: giveAll(k, l) }); }); };
  /* what finishing now costs: the game's own table (finishNow = [[seconds, crystals]...]), in a straight line between two rows */
  function crystalsFor(ms) {
    var t = Math.ceil(ms / 1000), f = data().finishNow, i = 0; if (t < f[0][0]) t = f[0][0];
    while (i < f.length - 2 && f[i + 1][0] < t) i++;
    var a = f[i], b = f[i + 1]; return t >= b[0] ? b[1] : Math.ceil(a[1] + (b[1] - a[1]) / (b[0] - a[0]) * (t - a[0]));
  }
  handlers['/ck.game.TownService/InstantCompleteConstruction'] = function (req) {
    return edit(function (k) {
      var s = structure(k, req.structure_id), c = s.construction_status.constructing; if (!c) throw fail('nothing is being built');
      var left = Number(c.passive_not_applied_ends_at.current_time_millis) - Date.now();
      /* "the first time is on me", the tutorial says: free until something besides the castle and the starting hut was built */
      var free = (k.town.historically_constructed_structure_data_ids || []).every(function (id) { return id === 1923054227 || id === 2113843119; });
      var p = left > 0 && !free ? [pay(k, data().crystalItem, crystalsFor(left))] : [];
      return { payments: p, rewards: finishBuild(k, s), structure: s };
    });
  };
  /* Moving, buying and selling buildings and floors. h holds the town ({ town: … }): the kingdom itself, or a guild's town, for which k pays */
  function floorTiles(list) {      /* the game sends a floor's places one by one and wants them back sorted by their look */
    var by = {}; (list || []).forEach(function (p) { var n = p.appearance_number || 0; (by[n] = by[n] || { coordinates: [] }).coordinates.push(p.coordinates || {}); });
    return { coordinates_by_appearance_number: by, is_island: (list || []).some(function (p) { return p.is_island; }) };
  }
  function editTown(k, h, commands) {
    var tp = sub(h.town, 'town_placement'), place = sub(tp, 'structure_placements'), look = sub(tp, 'structure_settings'), ids = {}, changes = [], payments = [], rewards = [], own = h === k;
    var idOf = function (p) { return p.concrete_id || ids[p.dummy_id]; }, setting = function (s) { return look[s.id] || (look[s.id] = { skin_data_id: { no_int: {} }, hide_floor: false }); };
    (commands || []).forEach(function (c) {
      var s, x;
      if ((x = c.purchase)) {
        payments = payments.concat(payAll(k, data().shop[x.structure_data_id]));
        s = newStructure(h, x.structure_data_id, own && (data().structures[x.structure_data_id] || []).length ? { level: 0, construction_status: { pre_construction: { kind: 'INITIAL_CONSTRUCTION' } } } : null);
        ids[x.dummy_structure_id] = s.id; changes.push({ added: { structure: s } });
      } else if ((x = c.unstash)) {
        s = structure(h, idOf(x.proxy_structure_id)); place[s.id] = x.placement; if (own && !s.first_placed_at) did(k, 13, [s.data_id], 1); s.first_placed_at = s.first_placed_at || { time_value: nowTime() };
        changes.push({ unstashed: { id: s.id, data_id: s.data_id, placement: x.placement, unstashed_at: nowTime(), first_placed_at: s.first_placed_at.time_value || nowTime() } });
      } else if ((x = c.update)) {
        s = structure(h, x.structure_id); place[s.id] = x.placement;
        changes.push({ updated: { id: s.id, data_id: s.data_id, placement: x.placement, updated_at: nowTime() } });
      } else if ((x = c.stash)) {
        s = structure(h, x.structure_id); delete place[s.id]; changes.push({ stashed: { id: s.id, data_id: s.data_id, stashed_at: nowTime() } });
      } else if ((x = c.sell)) {
        s = structure(h, idOf(x.proxy_structure_id)); var back = battle().social.refunds[s.data_id]; if (!own) throw fail('a guild building cannot be sold'); if (!back) throw fail('that building cannot be sold');
        h.town.structures.splice(h.town.structures.indexOf(s), 1); delete place[s.id]; delete look[s.id]; if (back[1] > 0) rewards.push(give(k, back[0], back[1])); changes.push({ removed: { id: s.id, data_id: s.data_id } });
      } else if ((x = c.update_tile)) {
        sub(tp, 'tile_placements')[x.tile_data_id] = floorTiles(x.placements); changes.push({ tiles_updated: { data_id: x.tile_data_id, placements: x.placements || [] } });
      } else if ((x = c.set_hide_floor)) {
        s = structure(h, idOf(x.proxy_structure_id)); setting(s).hide_floor = !!x.hide_floor; changes.push({ set_hide_floor: { id: s.id, data_id: s.data_id, hide_floor: !!x.hide_floor } });
      } else if ((x = c.set_skin)) {
        s = structure(h, idOf(x.proxy_structure_id)); setting(s).skin_data_id = x.structure_skin_data_id ? { int_value: x.structure_skin_data_id } : { no_int: {} }; changes.push({ set_skin: { id: s.id, data_id: s.data_id, skin_data_id: x.structure_skin_data_id || 0 } });
      } else if ((x = c.set_kingdom_background_skin)) {
        sub(tp, 'skin_settings')[x.skin_type || 0] = x.kingdom_background_skin_data_id || 0; changes.push({ set_kingdom_background_skin: { skin_type: x.skin_type || 0, kingdom_background_skin_data_id: x.kingdom_background_skin_data_id || 0 } });
      } else console.warn('[crk] EditTown command not handled: ' + JSON.stringify(c));
    });
    return { town_changes: changes, payments: payments, rewards: rewards, structure_ids_by_dummy_id: ids };
  }
  handlers['/ck.game.TownService/EditTown'] = function (req) { return edit(function (k) { var r = editTown(k, k, req.commands); k.town.town_last_edited_at = nowTime(); return r; }); };
  /* ---- production. An activity is a building's queue of jobs (recipes[id] = [building, milliseconds, ingredients, product, amount,
   * cookie experience, extra rewards]): the first completed_job_count are done, the next one began at begun_at. */
  function crafts(k) { return sub(sub(k, 'activities'), 'activities', []); }
  function craft(k, test) { var a = crafts(k).filter(function (x) { return x.craft_production && test(x.craft_production); })[0]; if (a) settle(a.craft_production, 1 - policy(k, 6)); return a; }
  function craftById(k, id) { var a = craft(k, function (c) { return c.id === id; }); if (!a) throw fail('no such production'); return a; }
  function recipe(id) { var r = data().recipes[id]; if (!r) throw fail('unknown recipe ' + id); return r; }
  function settle(c, share, most) {
    var t = Number(c.begun_at.current_time_millis), now = Date.now() + 1000, took = function () { return Math.round(recipe(c.data_ids[c.completed_job_count])[1] * (share || 1)); };
    while (c.completed_job_count < c.data_ids.length && !(most <= c.completed_job_count) && t + took() <= now) { t += took(); c.completed_job_count++; }
    if (c.completed_job_count >= c.data_ids.length) t = Math.max(t, Date.now());        /* idle: the next job starts when it is added */
    c.begun_at = { current_time_millis: String(t) };
  }
  function startCraft(k, structureId, ids, cookie, payments) {
    structure(k, structureId);
    ids.forEach(function (id) { payAll(k, recipe(id)[2]).forEach(function (p) { payments.push(p); }); counts(k, 'started')[id] = (counts(k, 'started')[id] || 0) + 1; });
    var a = craft(k, function (c) { return c.structure_id === structureId; }), who = cookie && cookie.int_value;
    if (a) { a.craft_production.data_ids = a.craft_production.data_ids.concat(ids); if (who) a.craft_production.cookie_data_ids = [who]; }
    else crafts(k).push(a = { craft_production: { id: uuid(), data_ids: ids, cookie_data_ids: who ? [who] : [], completed_job_count: 0, begun_at: nowTime(), structure_id: structureId } });
    return a;
  }
  function collectCraft(k, id) {
    var a = craftById(k, id), c = a.craft_production, n = c.completed_job_count, rewards = [], l = crafts(k);
    if (!n) { settle(c, 0.6, 1); n = c.completed_job_count; }      /* the game counts bonuses of landmarks and Cookies in, and asks a little early */
    if (!n) throw fail('nothing is ready');
    c.data_ids.slice(0, n).forEach(function (job) {
      var r = recipe(job); rewards = rewards.concat(giveAll(k, [[r[3], r[4]]].concat(r[6])));
      if (r[5]) c.cookie_data_ids.forEach(function (who) { rewards.push(giveExp(k, who, r[5])); });
      counts(k, 'made')[job] = (counts(k, 'made')[job] || 0) + 1;
      did(k, 7, [c.cookie_data_ids[0], job], 1); did(k, 53, [r[3]], r[4]); did(k, 155, [r[3]], r[4]);
    });
    l.splice(l.indexOf(a), 1); var res = { finished_activity_id: id, collected_job_count: n, rewards: rewards };
    if (n < c.data_ids.length) {
      a = { craft_production: { id: uuid(), data_ids: c.data_ids.slice(n), cookie_data_ids: c.cookie_data_ids, completed_job_count: 0, begun_at: c.begun_at, structure_id: c.structure_id } };
      l.push(a); res.next_activity_value = a;
    } else res.no_next_activity = {};
    return res;
  }
  var ACT = '/ck.game.ActivityService/';
  handlers[ACT + 'UpdateActiveCookieLimit'] = function (req) { return edit(function (k) { sub(k, 'activities').active_cookie_limit = { int_value: req.active_cookie_limit || 0 }; return { active_cookie_limit: req.active_cookie_limit || 0 }; }); };
  handlers[ACT + 'AddActiveCookies'] = function (req) { return edit(function (k) { addAll(sub(k, 'activities'), 'active_cookie_data_ids', req.cookie_data_ids); return { cookie_data_ids: req.cookie_data_ids || [] }; }); };
  handlers[ACT + 'RemoveActiveCookies'] = function (req) { return edit(function (k) { var a = sub(k, 'activities'); a.active_cookie_data_ids = (a.active_cookie_data_ids || []).filter(function (x) { return !has(req.cookie_data_ids, x); }); return { cookie_data_ids: req.cookie_data_ids || [] }; }); };
  handlers[ACT + 'StartCraftProductionActivityV2'] = function (req) { return edit(function (k) { var p = []; return { activity: startCraft(k, req.structure_id, req.activity_data_ids || [], req.participant_data_id_opt, p), payments: p }; }); };
  handlers[ACT + 'StartCraftProductionActivityV3'] = function (req) { return edit(function (k) { var p = []; return { activities: (req.activity_requests || []).map(function (r) { return startCraft(k, r.structure_id, r.activity_data_ids || [], r.participant_data_id_opt, p); }), payments: p }; }); };
  handlers[ACT + 'AppendCraftProductionActivity'] = function (req) { return edit(function (k) { var p = [], c = craftById(k, req.activity_id).craft_production; return { activity: startCraft(k, c.structure_id, [req.activity_data_id], null, p), payments: p }; }); };
  handlers[ACT + 'ChangeCraftProductionActivityParticipant'] = function (req) { return edit(function (k) { var a = craftById(k, req.activity_id); a.craft_production.cookie_data_ids = [req.cookie_data_id]; return { updated_activity: a }; }); };
  handlers[ACT + 'CollectCraftedProducts'] = function (req) { return edit(function (k) { return collectCraft(k, req.activity_id); }); };
  handlers[ACT + 'CollectAllCraftedProducts'] = function (req) { return edit(function (k) { return { craft_results: (req.activity_ids || []).map(function (id) { var r = collectCraft(k, id); r.activity_id = id; return r; }), cumulative_auto_production_results: [], landmark_results: [] }; }); };
  handlers[ACT + 'CancelCraftProductionActivity'] = function (req) { return edit(function (k) {
    var a = craftById(k, req.activity_id), c = a.craft_production, i = req.job_index || 0; if (i < c.completed_job_count || i >= c.data_ids.length) throw fail('that job cannot be cancelled');
    if (i === c.completed_job_count) c.begun_at = nowTime();
    var back = giveAll(k, recipe(c.data_ids.splice(i, 1)[0])[2]); if (!c.data_ids.length) crafts(k).splice(crafts(k).indexOf(a), 1); return { refunds: back }; }); };
  handlers[ACT + 'CancelOngoingCraftProductionActivity'] = function (req) { var r = handlers[ACT + 'CancelCraftProductionActivity'](req); r.activity_id = req.activity_id; r.begun_at = { time_value: nowTime() }; return r; };
  function finishJob(k, c, i) {       /* returns the milliseconds that were left */
    var now = Date.now(), first = i === c.completed_job_count, ms = recipe(c.data_ids[i])[1]; if (first) { ms -= now - Number(c.begun_at.current_time_millis); c.begun_at = nowTime(); }
    c.data_ids.splice(c.completed_job_count, 0, c.data_ids.splice(i, 1)[0]); c.completed_job_count++; return Math.max(0, ms);
  }
  handlers[ACT + 'InstantCompleteCraftProductionActivity'] = function (req) { return edit(function (k) {
    var a = craftById(k, req.activity_id), c = a.craft_production, i = Math.max(req.job_index || 0, c.completed_job_count); if (i >= c.data_ids.length) return { changed_activity: a, payments: [] };
    var ms = finishJob(k, c, i); return { payments: [pay(k, data().crystalItem, crystalsFor(ms))], changed_activity: a }; }); };
  handlers[ACT + 'InstantCompleteAllCraftProductionActivitiesForStructure'] = function (req) { return edit(function (k) {
    var a = craft(k, function (c) { return c.structure_id === req.structure_id; }), ms = 0; if (!a) throw fail('nothing is being made');
    var c = a.craft_production; while (c.completed_job_count < c.data_ids.length) ms += finishJob(k, c, c.completed_job_count);
    return { payments: ms ? [pay(k, data().crystalItem, crystalsFor(ms))] : [], changed_activity: a }; }); };

  /* clearing an obstacle: a job of its own; its end takes the obstacle off the land */
  function clearing(k, id) { var a = crafts(k).filter(function (x) { return x.obstacle_removal && x.obstacle_removal.id === id; })[0]; if (!a) throw fail('no such clearing'); return a; }
  function clearedAway(k, a) {
    var o = a.obstacle_removal, r = data().removals[o.data_id], who = (o.cookie_data_ids || [])[0], place = sub(sub(k.town, 'town_placement'), 'structure_placements');
    crafts(k).splice(crafts(k).indexOf(a), 1); k.town.structures = k.town.structures.filter(function (s) { return s.id !== o.structure_id; }); delete place[o.structure_id];
    counts(k, 'made')[o.data_id] = (counts(k, 'made')[o.data_id] || 0) + 1; did(k, 7, [who, o.data_id], 1); did(k, 53, [r[1]], r[2]);
    var rewards = giveAll(k, [[r[1], r[2]], [1134814356, r[5]]]); if (who && r[4]) rewards.push(giveExp(k, who, r[4])); return rewards;
  }
  handlers[ACT + 'StartObstacleRemovalActivity'] = function (req) { return edit(function (k) {
    var r = data().removals[req.activity_data_id]; if (!r) throw fail('unknown clearing ' + req.activity_data_id); structure(k, req.obstacle_id);
    if (crafts(k).some(function (x) { return x.obstacle_removal && x.obstacle_removal.structure_id === req.obstacle_id; })) throw fail('that is being cleared already');
    var p = payAll(k, r[3]), a = { obstacle_removal: { id: uuid(), data_id: req.activity_data_id, cookie_data_ids: req.participant_data_id > 0 ? [req.participant_data_id] : [], begun_at: nowTime(), structure_id: req.obstacle_id } };
    counts(k, 'started')[req.activity_data_id] = (counts(k, 'started')[req.activity_data_id] || 0) + 1; crafts(k).push(a); return { activity: a, payments: p }; }); };
  handlers[ACT + 'FinishObstacleRemovalActivity'] = function (req) { return edit(function (k) {
    var a = clearing(k, req.activity_id), o = a.obstacle_removal;
    if (Date.now() + 1000 < Number(o.begun_at.current_time_millis) + data().removals[o.data_id][0]) throw fail('that is not cleared yet');
    return { finished_activity_id: o.id, removed_obstacle_id: o.structure_id, rewards: clearedAway(k, a) }; }); };
  handlers[ACT + 'InstantCompleteObstacleRemovalActivity'] = function (req) { return edit(function (k) {
    var a = clearing(k, req.activity_id), o = a.obstacle_removal, left = Number(o.begun_at.current_time_millis) + data().removals[o.data_id][0] - Date.now();
    var p = left > 0 ? [pay(k, data().crystalItem, crystalsFor(left))] : []; return { completed_activity_id: o.id, removed_obstacle_id: o.structure_id, payments: p, rewards: clearedAway(k, a) }; }); };

  /* ---- cookies and summoning */
  function giveExp(k, id, n) { var c = byId(k.cookies.acquired, id); if (c) add(c, 'experience', n); return { origin_reward_value: { cookie_experience: { cookie_data_id: id, amount: String(n) } } }; }
  handlers['/ck.game.CookieService/UseExpPotion'] = function (req) { return edit(function (k) {
    if (!byId(k.cookies.acquired, req.cookie_data_id)) throw fail('that cookie is not owned');
    var s = req.exp_potion_spends || [], list = Array.isArray(s) ? s.map(function (e) { return [Number(e.key), Number(e.value || 0)]; }) : Object.keys(s).map(function (i) { return [+i, Number(s[i])]; });
    var p = payAll(k, list), exp = list.reduce(function (t, e) { return t + (data().potions[e[0]] || 0) * e[1]; }, 0);
    return { cookie_data_id: req.cookie_data_id, payments: p, rewards: [giveExp(k, req.cookie_data_id, exp)] }; }); };
  /* ---- skill level-ups and promotions, with the game's own prices. chars[id] = [rarity, soulstone, role, ascension soulstone];
   * skillCost[level] = [powder tier, powder, price item, price]; powder[role] = the three tiers; gradeCost[rarity][star] =
   * [soulstones, whether they are ascension soulstones, other prices] */
  function owned(k, id) { var c = byId(k.cookies.acquired, id); if (!c) throw fail('that cookie is not owned'); return c; }
  function raiseSkill(k, c, to, list) {
    var from = c.skill_level || 1; if (!(to > from)) throw fail('the skill is already at level ' + from);
    if (to > cookieLevel(c)) throw fail('a skill cannot pass the level of its Cookie');
    var p = payAll(k, list); c.skill_level = to; did(k, 281, [c.data_id], to - from);
    return { cookie_data_id: c.data_id, leveled_up_skill_level: to, payments: p };
  }
  handlers['/ck.game.CookieService/LevelUpSkill'] = function (req) { return edit(function (k) {
    var c = owned(k, req.cookie_data_id), from = c.skill_level || 1, to = from + Math.max(1, Number(req.level_up_amount || 1)), d = data(), powder = d.powder[(d.chars[c.data_id] || [])[2]], sum = {}, order = [];
    if (!powder) throw fail('this Cookie has no Skill Powder of its own');
    var need = function (id, n) { if (!sum[id]) { sum[id] = 0; order.push(id); } sum[id] += n; };
    for (var l = from + 1; l <= to; l++) { var r = d.skillCost[l]; if (!r) throw fail('no skill level ' + l); need(r[2], r[3]); need(powder[r[0] - 1], r[1]); }
    return raiseSkill(k, c, to, order.map(function (id) { return [id, sum[id]]; })); }); };
  handlers['/ck.game.CookieService/UseForcedCookieSkillLevelUpItem'] = function (req) { return edit(function (k) {
    var c = owned(k, req.cookie_data_id), to = data().forcedSkill[req.item_data_id]; if (!to) throw fail('not a skill level-up item');
    return raiseSkill(k, c, Math.min(to, cookieLevel(c)), [[req.item_data_id, 1]]); }); };
  handlers['/ck.game.CookieService/UseForcedCookieLevelUpItem'] = function (req) { return edit(function (k) {
    var c = owned(k, req.cookie_data_id), to = data().forcedLevel[req.item_data_id], exp = data().cookieExp[to - 1]; if (!to || !exp) throw fail('not a level-up item');
    if (cookieLevel(c) >= to) throw fail('the Cookie is already at that level');
    var p = pay(k, req.item_data_id, 1); return { cookie_data_id: c.data_id, leveled_up_cookie_level: to, payments: [p], rewards: [giveExp(k, c.data_id, exp - Number(c.experience || 0))] }; }); };
  function gradeRow(id, grade) { var ch = data().chars[id], r = ch && (data().gradeCost[ch[0]] || {})[grade]; if (!r) throw fail('that Cookie has no star level ' + grade); return [[r[1] ? ch[3] : ch[1], r[0]]].concat(r[2]); }
  handlers['/ck.game.CookieService/UpgradeCookie'] = function (req) { return edit(function (k) {
    var c = owned(k, req.cookie_data_id), p = payAll(k, gradeRow(c.data_id, (c.grade || 0) + 1));
    c.grade = (c.grade || 0) + 1; did(k, 58, [c.data_id], 1); return { cookie: c, payments: p, rewards: [] }; }); };
  handlers['/ck.game.CookieService/SummonCookie'] = function (req) { return edit(function (k) {
    if (!data().cookies[req.cookie_data_id]) throw fail('unknown cookie'); if (byId(k.cookies.acquired, req.cookie_data_id)) throw fail('that cookie is already here');
    var p = payAll(k, gradeRow(req.cookie_data_id, 0)); return { payments: p, new_cookie_reward: give(k, req.cookie_data_id, 1) }; }); };
  handlers['/ck.game.CookieService/ToggleCookieBookmark'] = function (req) { return edit(function (k) { var c = owned(k, req.cookie_data_id); c.bookmarked = !c.bookmarked; return { cookie: c }; }); };
  /* what the Adventures map asks for: nothing of the online modes is going on */
  handlers['/ck.game.AdventureService/UpdateAdventureInfo'] = function () { return edit(function (k) {
    trials(k); var r = { updated_daily_dungeon_state: dungeonState(k), updated_jam_stone_dungeon_state: k.jam_stone_dungeon_state, episode_land_mutation: menaceNow(k), pvp_summary: { not_activated: {} } }, a = k.arena, gb = Module.crkSocial && Module.crkSocial.raidBoard(), tier = gb && Module.crkSocial.guildTier();
    if (a && a.rating !== undefined) r.pvp_summary = { activated: { tier: tierId(a.rating), pvp_season_data_id: pvpSeason(), is_top_ranker: false, tickets: String(itemCount(k, +pvpTicket()) || 0) } };
    if (gb) r.guild_battle_ticket_state = gb.guild_battle_ticket_state; if (tier) r.guild_battle_tier_opt = opt(tier); return r; }); };
  /* pools hold the game's own odds: first a group by its weight, then one of its rows by weight, then one of the row's items.
   * [group, group weight, weight, item or list of equally likely items, min, max, order] */
  function pick(list, at) { var t = Math.random() * list.reduce(function (n, r) { return n + r[at]; }, 0); for (var i = 0; i < list.length; i++) if ((t -= list[i][at]) < 0) return list[i]; return list[list.length - 1]; }
  function poolGroups(pool) { var seen = {}; return pool.filter(function (r) { return seen[r[0]] ? false : (seen[r[0]] = true); }); }
  function draw(pool) {
    var g = pick(poolGroups(pool), 1)[0], r = pick(pool.filter(function (x) { return x[0] === g; }), 2), ids = [].concat(r[3]);
    return [ids[Math.floor(Math.random() * ids.length)], r[4] + Math.floor(Math.random() * (r[5] - r[4] + 1))];
  }
  function poolRates(id) {
    var pool = poolRows(id) || [], sum = function (l, at) { return l.reduce(function (n, r) { return n + r[at]; }, 0); }, all = sum(poolGroups(pool), 1), rates = [];
    pool.forEach(function (r) {
      var ids = [].concat(r[3]), rate = r[1] / all * r[2] / sum(pool.filter(function (x) { return x[0] === r[0]; }), 2) / ids.length;
      ids.forEach(function (item) { rates.push({ data_id: item, rate: rate, order: r[6] || 0, min_quantity: r[4], max_quantity: r[5], group_id: r[0], rate_up_step_data_id: { no_int: {} }, nested_rates: [] }); });
    });
    return { reward_box_data_id: id, rates: rates, total_summon_rate: rates.length ? 1 : 0 };
  }
  handlers['/ck.game.ShopService/GetUserSummonRates'] = function (req) {
    return { summon_rates: (req.summon_data_ids || []).map(function (id) { return poolRates((data().gacha[id] || [])[4] || 0); }) };
  };
  handlers['/ck.game.ShopService/GetRewardBoxRates'] = function (req) {
    return { summon_rates: (req.reward_boxes || []).map(function (b) { return poolRates(b.reward_box_data_id); }) };
  };
  function summon(k, req) {
    var g = data().gacha[req.summon_data_id]; if (!g) throw fail('unknown summon ' + req.summon_data_id);
    var n = g[1] > 0 ? g[1] : (req.gacha_at_once || {}).int_value || 1, times = g[1] > 0 ? 1 : n, pool = poolRows(g[4]), rewards = [], done = counts(k, 'summoned');
    if (!pool) throw fail('the odds of summon ' + req.summon_data_id + ' are not known');
    var mul = function (l) { return l.map(function (p) { return [p[0], p[1] * times]; }); };
    var freeOne = req.free && freeSummon(k, req.summon_data_id); if (freeOne && freeOne.remaining_count < 1) throw fail('already received today'); if (req.free && g[2].length && !freeOne) throw fail('that summon is not free');
    var p = req.free ? [] : payAll(k, mul(g[req.price_index === 1 ? 3 : 2])); if (freeOne) freeOne.remaining_count = 0;
    var states = summonStates(k), upTo = sub(states, 'summon_upper_bound_state_counts');
    for (var i = 0; i < n; i++) {
      var from = !done[g[0]] && poolRows(g[5]) || pool, c = upTo[g[7]] = (upTo[g[7]] || 0) + 1;     /* a group's first draw has a pool of its own */
      if (from === pool) (g[8] || []).forEach(function (x) { if (c % x[0] === 0 && poolRows(x[1])) from = poolRows(x[1]); });   /* every 10th a cookie, every 100th an Epic one */
      rewards = rewards.concat(giveAll(k, [draw(from)])); done[g[0]] = (done[g[0]] || 0) + 1;
      if (i === 0 && rewards.some(function (r) { var e = r.origin_reward_value || {}; return e.cookie || e.normal_soul_stone; })) did(k, 92, [], n);
      if (i === 0) [['treasure', 93], ['cookie_skin', 222], ['cookie_look', 572]].forEach(function (x) { if (rewards.some(function (r) { return (r.origin_reward_value || {})[x[0]]; })) did(k, x[1], [], n); });
    }
    return { payments: p, rewards: rewards, bonus_rewards: giveAll(k, mul(g[6])), no_free_summon: freeOne ? undefined : {}, free_summon_value: freeOne || undefined, summon_states: states };
  }
  handlers['/ck.game.ShopService/PurchaseSummon'] = function (req) { return edit(function (k) { return { result: summon(k, req) }; }); };
  function summonStates(k) {
    var shop = sub(k, 'shop'); if (k.summon_states) { if (!shop.summon_states) shop.summon_states = k.summon_states; delete k.summon_states; }     /* older saves kept it elsewhere */
    return sub(shop, 'summon_states');
  }
  function freeSummon(k, id) {      /* a summon without a price: once a day */
    var g = data().gacha[id]; if (!g || g[2].length || g[3].length) return null;
    var l = sub(sub(k, 'shop'), 'free_summons', []), f = l.filter(function (x) { return x.summon_data_id === id; })[0]; if (!f) l.push(f = { summon_data_id: id, remaining_count: 1, next_reset_at: { current_time_millis: '0' } });
    if (Number(f.next_reset_at.current_time_millis) <= Date.now()) { f.remaining_count = 1; f.next_reset_at = { current_time_millis: String(seoulMidnight(1)) }; } return f;
  }
  /* the level rewards of a summon group: every step whose counted item is there, one step, or one group of steps */
  handlers['/ck.game.ShopService/ReceiveGachaStepRewards'] = function (req) { return edit(function (k) {
    var g = req.summon_group_data_id, states = summonStates(k), all = sub(states, 'received_summon_reward_steps'), mine = sub(all, g, { summon_group_data_id: g }), got = sub(mine, 'received_reward_steps', []);
    var due = (modes().steps[g] || []).filter(function (s) { return got.indexOf(s[2]) < 0 && itemCount(k, s[3]) >= s[4] && (req.summon_reward_step_data_id ? s[2] === req.summon_reward_step_data_id : !req.step_group || s[0] === req.step_group); });
    if (!due.length) throw fail('nothing more to receive');
    var r = []; due.forEach(function (s) { got.push(s[2]); r = r.concat(giveAll(k, s[5])); }); return { rewards: r, summon_states: states }; }); };
  /* the gift on the card of a new mode, once for each version of the card */
  handlers['/ck.game.KingdomService/ReceiveBridgeReward'] = function (req) { return edit(function (k) {
    var b = modes().bridges[req.bridge_data_id], seenOf = sub(sub(k, 'bridges'), 'received_reward_versions_per_bridge'); if (!b) throw fail('unknown card');
    if (seenOf[req.bridge_data_id] !== undefined && seenOf[req.bridge_data_id] >= b[0]) throw fail('already received');
    seenOf[req.bridge_data_id] = b[0]; return { bridge_data_id: req.bridge_data_id, rewards: giveAll(k, b[1]), version: b[0] }; }); };
  /* packages for items of the game and free ones. What costs money comes with a shop's receipt and is refused: there is no shop here */
  handlers['/ck.game.ShopService/PurchasePackage'] = function (req) { return edit(function (k) {
    if (Object.keys(req.billing_info || {}).some(function (n) { return n !== 'no_value'; })) throw fail('real-money purchases need the online store');
    var id = req.package_data_id, p = modes().packages[id]; if (!p) throw fail('unknown package');
    var l = sub(sub(sub(k, 'shop'), 'package_shop'), 'package_states', []), s = l.filter(function (x) { return x.package_data_id === id; })[0], now = Date.now();
    if (!s) l.push(s = { package_data_id: id, last_purchased_at: { current_time_millis: '0' }, popup_last_shown_at: { no_time_value: {} }, purchased_counts_per_method: [] });
    var n = s.purchased_counts_per_method[0] || (s.purchased_counts_per_method[0] = { method: 0, count: 0 }), last = Number(s.last_purchased_at.current_time_millis);
    if (p[1] && last < cycleStart(p[1])) n.count = 0;
    if (p[0] > 0 && n.count >= p[0]) throw fail('sold out');
    var paid = payAll(k, p[3]); n.count++; s.last_purchased_at = { current_time_millis: String(now) };
    return { no_jumping_ticket_result: {}, updated_package_state: s, payments: paid, non_random_rewards: giveAll(k, p[2]), verified_billing_info: { no_verified: {} } }; }); };
  function cycleStart(kind) {      /* when the day (1), week (2: Monday) or month (3) began, Korean time */
    var S = 324e5, today = seoulMidnight(1) - 864e5, d = new Date(today + S); return kind === 1 ? today : kind === 2 ? today - ((d.getUTCDay() + 6) % 7) * 864e5 : today - (d.getUTCDate() - 1) * 864e5;
  }
  /* ---- towers: which nodes of the running season are cleared, and the highest floor */
  function tower(k, type) {
    var now = Date.now(), s = modes().towerSeasons.filter(function (x) { return x[0] === type && x[2] <= now && now < x[3]; })[0]; if (!s) return null;
    var l = sub(sub(k, 'tower_adventures'), 'towers', []), t = l.filter(function (x) { return (x.tower_adventure_type || 0) === type; })[0];
    if (!t) l.push(t = { tower_adventure_type: type, max_cleared_floor: 0 });
    if (!t.season || t.season.tower_adventure_season_data_id !== s[1]) { t.season = { tower_adventure_season_data_id: s[1], cleared_node_data_ids: [], last_checked_max_floor: { no_int: {} }, no_challenge: {} }; t.max_cleared_floor = 0; }
    return t;
  }
  function clearFloor(k, id) {
    var n = modes().towerNodes[id], t = n && tower(k, n[0]); if (!t) throw fail('unknown floor');
    var first = addAll(t.season, 'cleared_node_data_ids', [id]).length > 0; t.max_cleared_floor = Math.max(t.max_cleared_floor || 0, n[1]);
    return { first: first ? giveAll(k, n[3]) : [], rewards: won(k, n[4]), floor: t.max_cleared_floor };
  }
  handlers['/ck.game.TowerAdventureService/UpdateTowerAdventures'] = function (req) { return edit(function (k) {
    var types = (req.tower_adventure_types || []).length ? req.tower_adventure_types : modes().towerSeasons.map(function (x) { return x[0]; });
    return { updated_tower_adventures: types.map(function (t) { var a = tower(k, t); return a && { tower_adventure_type: t, tower_adventure: a }; }).filter(Boolean) }; }); };
  handlers['/ck.game.TowerAdventureService/CheckTowerAdventureMaxFloor'] = function (req) { return edit(function (k) {
    var t = tower(k, req.tower_adventure_type || 0); if (t) t.season.last_checked_max_floor = { int_value: req.max_floor || 0 };
    return { tower_adventure_type: req.tower_adventure_type || 0, tower_adventure_season_data_id: req.tower_adventure_season_data_id, last_checked_max_floor: req.max_floor || 0 }; }); };
  handlers['/ck.game.TowerAdventureService/OpenTowerAdventureTreasure'] = function (req) { return edit(function (k) {
    var n = modes().towerNodes[req.node_data_id], t = n && tower(k, n[0]); if (!t) throw fail('unknown floor'); if (has(t.season.cleared_node_data_ids, req.node_data_id)) throw fail('already received');
    var p = payAll(k, n[2]), c = clearFloor(k, req.node_data_id); return { tower_adventure_type: n[0], tower_adventure_season_data_id: t.season.tower_adventure_season_data_id, node_data_id: req.node_data_id, payments: p, first_clear_rewards: c.first, rewards: c.rewards, max_cleared_floor: c.floor }; }); };
  handlers['/ck.game.RoutingService/GetCorrespondingServerGroup'] = function () {
    return { server_group_opt: { string_value: (localStorage.getItem('crk.servergroup') || 'pv') } };
  };
  /* ---- the rest of the game's own tables (crk-modes.json, tools/modes.py): reward pools, item shops, trains, balloons, bounties,
   * research, toppings, the pass and the arena's bot teams */
  var MODES = null;
  function modes() {
    if (MODES) return MODES;
    var x = new XMLHttpRequest(); x.open('GET', 'crk-modes.json', false); x.send();
    return MODES = JSON.parse(x.responseText);
  }
  function oneOf(what) { var l = typeof what === 'string' ? modes().kinds[what] : [].concat(what); return l[Math.floor(Math.random() * l.length)]; }
  /* everything one opening of a pool gives: its fixed groups, and as many draws among the others as the table says */
  function openPool(id) {
    var m = modes(), pool = m.pools[id] || [], fixed = {}, free = pool.filter(function (r) { return !r[7]; }), out = [];
    var take = function (r) { out.push([oneOf(r[3]), r[4] + Math.floor(Math.random() * (r[5] - r[4] + 1))]); };
    pool.forEach(function (r) { if (r[7]) (fixed[r[0]] || (fixed[r[0]] = [])).push(r); });
    Object.keys(fixed).forEach(function (g) { take(pick(fixed[g], 2)); });
    var n = id in m.draws ? m.draws[id] : 1; if (free.length) for (var i = 0; i < n; i++) { var g = pick(poolGroups(free), 1)[0]; take(pick(free.filter(function (x) { return x[0] === g; }), 2)); }
    return out;
  }
  function poolRows(id) {      /* the rows of any pool with its kinds spelled out; undefined if the game has no such pool */
    var d = data().pools; if (!d[id] && modes().pools[id]) d[id] = modes().pools[id].map(function (r) { var x = r.slice(); if (typeof x[3] === 'string') x[3] = modes().kinds[x[3]]; return x; }); return d[id];
  }
  function isCard(id) { return !(id in data().items) && !!battle().mine.cards[id]; }
  function isPool(id) { return !(id in data().items) && !data().cookies[id] && !data().structures[id] && !!modes().pools[id]; }
  /* things that are owned once (a list of ids in the save) or counted, by the game's item type: [place, list, name in a reward] */
  var OWNED = { 27: ['profiles', 'unlocked_profile_images', 'profile_image'], 43: ['profiles', 'unlocked_profile_titles', 'profile_title'], 44: ['profiles', 'unlocked_profile_frames', 'profile_frame'],
                85: ['profiles', 'unlocked_profile_decos', 'profile_deco'], 86: ['profiles', 'unlocked_profile_decos', 'profile_deco'], 114: ['profiles', 'unlocked_profile_decos', 'profile_deco'], 115: ['profiles', 'unlocked_profile_decos', 'profile_deco'] };
  var IDS = { 62: ['music_box', 'purchased_music_box_track_data_ids', 'music_box_track'], 31: ['frames', 'frame_data_ids', 'frame'], 73: ['inventory', 'pvp_podium_parts', 'pvp_podium_part'], 41: ['inventory', 'collected_cutscene_data_ids', 'cutscene'] };
  var MONEY = { 20: ['pvp_medals', 'pvp_medal'], 28: ['mileage_points', 'mileage_point'], 37: ['rainbow_crystals', 'rainbow_crystal'], 38: ['rainbow_cubes', 'rainbow_cube'], 53: ['guild_battle_medals', 'guild_battle_medal'], 99: ['cookie_look_gacha_items', 'cookie_look_gacha_item'], 156: ['diamonds', 'diamond'] };
  var DECO = { 85: 0, 86: 1, 114: 2, 115: 3 }, GEAR = { 48: ['magic_candies', 'magic_candy'], 74: ['jam_stones', 'jam_stone'], 101: ['awakenings', 'awakening'] };
  function giveSpecial(k, type, id, n) {
    var inv = sub(k, 'inventory'), el = {}, o, l, d;
    if (type === undefined && isCard(id)) {      /* cards of the mine: veins and monsters one by one, the rest by number */
      d = battle().mine.cards[id]; l = sub(sub(k, 'mine'), 'cards'); if (d[0] > 2) { o = sub(l, 'vanilla_cards'); o[id] = String(Number(o[id] || 0) + n); return { vanilla_mine_card: { data_id: id, amount: String(n) } }; }
      sub(l, 'unique_cards', []).push(o = { id: uuid(), card_data_id: id, created_at: nowTime() }); return { unique_mine_card: { card: o } };
    }
    if (type === undefined && battle().talk.kinds[id]) return Module.crkKeep(k, battle().talk.kinds[id], id, n);      /* keepsakes of Cookie Talk and cards of the castle's decrees, crk-talk.js */
    if (type === undefined && (d = modes().skins[id])) {      /* a costume: kept with its Cookie, once */
      l = sub(k.cookies, 'cookie_skins', []); o = l.filter(function (x) { return x.cookie_data_id === d; })[0]; if (!o) l.push(o = { cookie_data_id: d, acquired_skin_data_ids: [] }); addAll(o, 'acquired_skin_data_ids', [id]);
      return { cookie_skin: { cookie_skin_data_id: id, cookie_data_id: d } };
    }
    if (type === 22) { o = sub(inv, 'vanilla_toppings'); o[id] = String(Number(o[id] || 0) + n); return { vanilla_topping: { data_id: id, amount: String(n) } }; }
    if (type === 94) { o = sub(inv, 'vanilla_cookie_looks'); o[id] = String(Number(o[id] || 0) + n); return { vanilla_cookie_look: { data_id: id, amount: String(n) } }; }
    if (MONEY[type]) { add(sub(inv, 'currencies'), MONEY[type][0], n); el[MONEY[type][1]] = String(n); return el; }
    if (type === 11) { l = sub(inv, 'event_items', []); o = byId(l, id); if (!o) l.push(o = { data_id: id, amount: '0' }); add(o, 'amount', n); return { event_item: { data_id: id, amount: String(n) } }; }
    if (OWNED[type]) { d = OWNED[type]; l = sub(sub(k, d[0]), d[1], []); o = { data_id: id }; if (type in DECO) o.deco_type = DECO[type]; if (!byId(l, id)) l.push(o); el[d[2]] = JSON.parse(JSON.stringify(o)); return el; }
    if (IDS[type]) { d = IDS[type]; addAll(sub(k, d[0]), d[1], [id]); el[d[2]] = { data_id: id }; return el; }
    if (GEAR[type]) { d = GEAR[type]; l = sub(inv, d[0], []); o = byId(l, id); if (!o) l.push(o = { data_id: id, level: 0, upgrade_failure_count: 0, is_next_level_up_success: false }); el[d[1]] = {}; el[d[1]][d[1]] = o; return el; }
    if (type === 75) { o = giveStack(k, id, n); return { jam_stone_material: { data_id: id, amount: String(n) } }; }
    if (type === 100) { giveStack(k, id, n); return { awakening_material: { data_id: id, amount: String(n) } }; }
    if (type === 64) { d = sub(inv, 'delivery_ticket'); add(d, 'amount', n); return { delivery_ticket: { amount: String(n) } }; }
    if (type === 82) { sub(inv, 'beascuits', []).push(o = newBeascuit(k, id)); did(k, 496, [], 1); return { beascuit: { beascuit: o } }; }
    if (type === 121) { sub(inv, 'topping_tarts', []).push(o = legendary(newTart(k, id))); return { topping_tart: { topping_tart: o } }; }
    if (type === 154) { sub(inv, 'mirror_toppings', []).push(o = { id: uuid(), data_id: id }); return { mirror_topping: { mirror_topping: o } }; }
    if (type === 155) { sub(inv, 'topping_sets', []).push(o = { id: uuid(), data_id: id, no_index: {}, grade: 0, upgrade_failure_count: 0 }); return { topping_set: { topping_set: o } }; }
    return null;
  }
  function giveStack(k, id, n) { var l = sub(sub(k, 'inventory'), 'stackable_items', []), it = byId(l, id); if (!it) l.push(it = { data_id: id, count: '0' }); add(it, 'count', n); return it; }
  function paySpecial(k, type, id, n) {      /* [holder, field, payment] */
    var inv = sub(k, 'inventory'), p = {};
    if (type === undefined && isCard(id)) return [sub(sub(sub(k, 'mine'), 'cards'), 'vanilla_cards'), id, { vanilla_mine_card: { data_id: id, amount: String(n) } }];
    if (MONEY[type]) { p[MONEY[type][1]] = String(n); return [sub(inv, 'currencies'), MONEY[type][0], p]; }
    if (type === 11) return [byId(inv.event_items, id) || {}, 'amount', { event_item: { data_id: id, amount: String(n) } }];
    if (type === 22) return [sub(inv, 'vanilla_toppings'), id, { vanilla_topping: { data_id: id, amount: String(n) } }];
    if (type === 94) return [sub(inv, 'vanilla_cookie_looks'), id, { vanilla_cookie_look: { data_id: id, amount: String(n) } }];
    return null;
  }
  /* things of a kind of their own that a save from before kept among the ordinary goods move to their place */
  function sortGoods(k) {
    var inv = sub(k, 'inventory'); inv.stackable_items = (inv.stackable_items || []).filter(function (it) {
      var t = data().items[it.data_id], n = Number(it.count || 0);
      if (!(t === 22 || t === 11 || t === 94 || t === 82 || t === 121 || t === 154 || t === 155 || MONEY[t] || OWNED[t] || IDS[t] || GEAR[t])) return !isPool(it.data_id);
      if (n > 0) for (var c = t === 82 || t === 121 || t === 154 || t === 155 ? Math.min(n, 200) : 1; c--;) giveSpecial(k, t, it.data_id, n); return false; });
  }

  /* ---- item shops: every slot holds one of its goods, drawn by weight among those the kingdom is ready for, until the shop restocks */
  function seoulMidnight(days) { var D = 864e5, S = 324e5; return (Math.floor((Date.now() + S) / D) + Math.max(1, days)) * D - S; }
  function ready(k, list) { return list.every(function (q) { return [25, 11, 73].indexOf(q[0]) < 0 || met(k, [q]); }); }
  function pvpSeason() { var n = Date.now(), s = (PVP ? arcade() && battle().arcade.seasons.map(function (x) { return [x[0], 0, x[1], x[3]]; }) || [] : modes().pvpSeasons).filter(function (x) { return x[2] <= n && n < x[3]; })[0]; return s ? { int_value: s[0] } : { no_int: {} }; }
  function resetPolicy(m) {
    var t = function (ms) { return { current_time_millis: String(ms) }; }, next = seoulMidnight(Math.round(m[2] / 86400));
    return { 1: { manual_reset: { resets_at: t(Date.now() + m[2] * 1000) } }, 2: { auto_reset_at_midnight: { resets_at: t(next) } }, 3: { no_reset: {} }, 4: { auto_reset_at_new_pvp_season: { season_data_id: pvpSeason() } }, 5: { auto_reset_at_start_date: { resets_at: t(m[5]) } },
      6: { auto_reset_at_new_guild_battle_season: { season_data_id: { no_int: {} } } }, 7: { manual_open_with_duration: { open_until: t(Date.now() + m[2] * 1000) } }, 8: { auto_reset_at_new_arcade_pvp_season: { season_data_id: { no_int: {} } } }, 9: { auto_reset_at_new_champions_pvp_season: { season_data_id: { no_int: {} } } } }[m[1]] || { no_reset: {} };
  }
  /* a shop that never restocks has the policy no_reset (the client then waits for its end date); without any policy the client takes it as overdue */
  function setPolicy(s, m) { delete s.no_reset_policy; s.reset_policy_value = resetPolicy(m); }
  function resetsAt(s) { var p = s.reset_policy_value || {}, q = p.manual_reset || p.auto_reset_at_midnight || p.auto_reset_at_start_date; return q ? Number(q.resets_at.current_time_millis) : Infinity; }
  function stock(k, id, old) {
    var m = modes().shops[id], taken = {}, slots = [];
    m[7].forEach(function (s) {
      var kept = s[2] && old && (old.slots || []).filter(function (x) { return x.item_shop_slot_data_id === s[0]; })[0]; if (kept) { slots.push(kept); return; }
      var all = (modes().goods[s[1]] || []).filter(function (g) { return ready(k, g[7]); }), fresh = all.filter(function (g) { return !taken[g[0]]; }), g = (fresh.length ? fresh : all).length && pick(fresh.length ? fresh : all, 4); if (!g) return;
      taken[g[0]] = 1; slots.push({ id: uuid(), item_shop_slot_data_id: s[0], slot_item_data_id: g[0], fixed_reward_data_id: oneOf(g[1]), sold_count: 0 });
    });
    var s = { data_id: id, slots: slots, is_closed: false }; setPolicy(s, m); return s;
  }
  function itemShop(k, id, restock) {
    var l = sub(sub(k, 'shop'), 'item_shops', []), s = byId(l, id), m = modes().shops[id];
    if (!m) return { data_id: id, slots: [], is_closed: true, reset_policy_value: { no_reset: {} } };
    if (s && !s.reset_policy_value) setPolicy(s, m);
    if (s && !restock && s.slots.length && Date.now() < resetsAt(s) && JSON.stringify((s.reset_policy_value || {}).auto_reset_at_new_pvp_season) === JSON.stringify(resetPolicy(m).auto_reset_at_new_pvp_season)) return s;
    var n = stock(k, id, s); k.shop.item_shops = l.filter(function (x) { return x !== s; }).concat([n]); return n;
  }
  /* the shop also asks the phone's store for real-money products; offline nobody answers and the game says "Reset has been timed out". The
   * game skips that message when it has no text, so its texts (UIStringList.Text_BillingInitializeError_* and _FetchError_*) are emptied. Failed purchases still report. */
  function quietStore(tries) {      /* after signing in, as soon as the texts are there */
    if (typeof wasmMemory === 'undefined') return;
    var again = function () { if (tries > 0) setTimeout(function () { quietStore(tries - 1); }, 1000); };
    try {
      var B = new DataView(wasmMemory.buffer), q = function (a) { return a > 0 && a < B.byteLength - 8 ? Number(B.getBigUint64(a, true)) : 0; };
      var name = function (c) { var a = q(c + 16), t = ''; for (; a && t.length < 40 && B.getUint8(a); a++) t += String.fromCharCode(B.getUint8(a)); return t; };
      var list = q(q(0x1551c8d0)), at = list && q(list + 0xb8); if (!at || name(list) !== 'UIStringList' || !q(at + 0xd9e0)) return again();
      [0xb400, 0xb408, 0xb410, 0xb418, 0xb420, 0xb428, 0xb430, 0xb438, 0xb440, 0xb448, 0xb5f8, 0xd9b8, 0xd9c0, 0xd9c8, 0xd9d0, 0x16bc8, 0xb4b8, 0xb4c0, 0xb4c8, 0xb4d0, 0xb4d8, 0xb4e0, 0xb4e8, 0xb4f0, 0xb608, 0xd9e0, 0xd9e8, 0xd9f0, 0xd9f8, 0xda00].forEach(function (f) { var o = q(at + f); if (o && name(q(o)) === 'TStringForBuild') B.setBigUint64(at + f, 0n, true); });
    } catch (e) { console.warn('[crk] store texts left as they are', e); }
  }
  handlers['/ck.game.ShopService/UpdateItemShop'] = function (req) { return edit(function (k) { return { item_shops: (req.item_shop_data_ids || []).map(function (id) { return itemShop(k, id); }) }; }); };
  handlers['/ck.game.ShopService/ResetItemShopManually'] = function (req) { return edit(function (k) {
    var m = modes().shops[req.item_shop_data_id], s = itemShop(k, req.item_shop_data_id), free = req.is_free_reset_method || Date.now() >= resetsAt(s); if (!m) throw fail('unknown shop');
    return { payments: free ? [] : payAll(k, m[3]), item_shop: itemShop(k, req.item_shop_data_id, true) }; }); };
  handlers['/ck.game.ShopService/OpenItemShop'] = function (req) { return edit(function (k) { var m = modes().shops[req.item_shop_data_id]; if (!m) throw fail('unknown shop'); return { payments: payAll(k, m[6]), item_shop: itemShop(k, req.item_shop_data_id, true) }; }); };
  function buySlot(k, shop, id, n) {
    var s = (shop.slots || []).filter(function (x) { return x.id === id; })[0], g; if (!s) throw fail('that offer is gone');
    Object.keys(modes().goods).some(function (p) { return g = modes().goods[p].filter(function (x) { return x[0] === s.slot_item_data_id; })[0]; }); if (!g) throw fail('unknown goods');
    n = Math.max(1, Number(n || 1)); if (g[3] >= 0 && (s.sold_count || 0) + n > g[3]) throw fail('sold out');
    var p = payAll(k, [[g[5], g[6] * n]]); s.sold_count = (s.sold_count || 0) + n; return { p: p, r: giveAll(k, [[s.fixed_reward_data_id, g[2] * n]]) };
  }
  handlers['/ck.game.ShopService/PurchaseItemShopSlot'] = function (req) { return edit(function (k) { var s = itemShop(k, req.item_shop_data_id), b = buySlot(k, s, req.slot_id, req.amount); return { payments: b.p, rewards: b.r, item_shop: s }; }); };
  handlers['/ck.game.ShopService/PurchaseItemShopSlots'] = function (req) { return edit(function (k) { var s = itemShop(k, req.item_shop_data_id), p = [], r = [];
    (req.commands || []).forEach(function (c) { var b = buySlot(k, s, c.slot_id, c.amount); p = p.concat(b.p); r = r.concat(b.r); }); return { payments: p, rewards: r, item_shop: s }; }); };
  function openBoxes(k, req) {
    var p = [], per = [];
    (req.usable_random_reward_boxes || []).forEach(function (b) {
      var pool = modes().boxes[b.box_data_id], n = Math.max(1, b.repeat_count || 1); if (!pool || !modes().pools[pool]) throw fail('what is in that box is not known');
      p.push(pay(k, b.box_data_id, n)); for (var i = 0; i < n; i++) per.push(giveAll(k, openPool(pool)));
    }); return { payments: p, per: per };
  }
  handlers['/ck.game.ShopService/OpenUsableRandomRewardBoxes'] = function (req) { return edit(function (k) { var o = openBoxes(k, req); return { payments: o.payments, rewards: [].concat.apply([], o.per) }; }); };
  handlers['/ck.game.ShopService/OpenUsableRandomRewardBoxesWithResult'] = function (req) { return edit(function (k) { var o = openBoxes(k, req); return { payments: o.payments, rewards: o.per.map(function (r) { return { rewards: r, reward: r[0] }; }) }; }); };

  /* ---- time: speed-up items and crystals shorten whatever is running */
  function pairs(m) { return Array.isArray(m) ? m.map(function (e) { return [Number(e.key), Number(e.value || 0)]; }) : Object.keys(m || {}).map(function (i) { return [+i, Number(m[i])]; }); }
  function speedUp(k, spends) { var l = pairs(spends).filter(function (e) { return e[1] > 0; }); return { payments: payAll(k, l), ms: l.reduce(function (t, e) { return t + (modes().reducers[e[0]] || 0) * e[1]; }, 0) }; }
  function hurry(k, left, method) { if (left <= 0) return []; var t = (method || {}).time_reducer_spends; return t ? speedUp(k, t.values || t).payments : [pay(k, data().crystalItem, crystalsFor(left))]; }
  function sooner(t, ms) { t.current_time_millis = String(Math.max(Date.now(), Number(t.current_time_millis) - ms)); }
  handlers['/ck.game.TownService/AccelerateConstruction'] = function (req) { return edit(function (k) { var s = structure(k, req.structure_id), c = (s.construction_status || {}).constructing; if (!c) throw fail('nothing is being built there');
    var u = speedUp(k, req.time_reducer_spends); sooner(c.passive_not_applied_ends_at, u.ms); return { accelerated_structure: s, payments: u.payments }; }); };
  handlers['/ck.game.TownService/AccelerateTownSegmentUnlock'] = function (req) { return edit(function (k) { var pr = byId(k.town.segment_unlock_progresses, req.segment_data_id); if (!pr) throw fail('that land is not being unlocked');
    var u = speedUp(k, req.time_reducer_spends); sooner(pr.passive_not_applied_unlocks_at, u.ms); return { segment_unlock_progress: pr, payments: u.payments }; }); };
  function activityOf(k, id, kind) { var a = crafts(k).filter(function (x) { return x[kind] && x[kind].id === id; })[0]; if (!a) throw fail('that is not running'); return a; }
  handlers[ACT + 'AccelerateCraftProductionActivity'] = function (req) { return edit(function (k) { var a = activityOf(k, req.activity_id, 'craft_production'), u = speedUp(k, req.time_reducer_spends), t = a.craft_production.begun_at;
    t.current_time_millis = String(Number(t.current_time_millis) - u.ms); return { accelerated_activity: a, payments: u.payments }; }); };

  /* ---- balloon trips */
  handlers[ACT + 'StartAirBalloonActivity'] = function (req) { return edit(function (k) {
    var b = modes().balloons[req.area_data_id]; if (!b) throw fail('unknown destination'); if (!ready(k, b[6])) throw fail('that destination is not open yet');
    if (crafts(k).some(function (x) { return x.air_balloon && x.air_balloon.structure_id === req.structure_id; })) throw fail('the balloon is away');
    var a = { air_balloon: { id: uuid(), structure_id: req.structure_id, area_data_id: req.area_data_id, cookie_data_ids: req.participant_data_ids || [], ends_at: { current_time_millis: String(Date.now() + Math.round(b[0] * (1 - policy(k, 1)))) } } };
    crafts(k).push(a); did(k, 89, [], 1); did(k, 90, [], 1); return { activity: a, payments: [] }; }); };
  function land_(k, id) {      /* the balloon is back: goods, coins, kingdom and Cookie EXP; the bonus is for a full balloon */
    var a = activityOf(k, id, 'air_balloon'), o = a.air_balloon, b = modes().balloons[o.area_data_id], c = o.cookie_data_ids || []; did(k, 66, [o.area_data_id], 1); did(k, 473, [], Math.round(b[0] / 1000)); k.activities.activities = crafts(k).filter(function (x) { return x !== a; });
    var r = giveAll(k, b[1].concat([[1154589354, b[5]], [1134814356, b[3]]])); c.forEach(function (i) { if (b[4] && byId(k.cookies.acquired, i)) r.push(giveExp(k, i, b[4])); });
    var f = modes().flight, moods = sub(sub(k, 'air_balloons'), 'cookies', []), points = c.reduce(function (n, i) {
      var x = byId(k.cookies.acquired, i), w = (byId(moods, i) || {}).status || 2, d = f.mood.filter(function (z) { return z[0] === w; })[0]; return x ? n + (f.level[cookieLevel(x) - 1] || 0) + (f.grade[(f.rarity[i] || 1) + ',' + (x.grade || 0)] || 0) + (d ? d[1] : 0) : n; }, 0);
    var now = c.map(function (i) { var x = byId(moods, i); if (!x) moods.push(x = { data_id: i }); x.status = pick(f.mood, 2)[0]; x.remaining_recent_status_rule = 0; return x; });
    return { rewards: r, score_bonus_rewards: Math.random() * 100 < points * f.factor ? giveAll(k, b[2]) : [], status_bonus_rewards: [], updated_air_balloon_cookies: now };
  }
  function balloonLeft(k, id) { return Number(activityOf(k, id, 'air_balloon').air_balloon.ends_at.current_time_millis) - Date.now(); }
  handlers[ACT + 'FinishAirBalloonActivity'] = function (req) { return edit(function (k) { if (balloonLeft(k, req.activity_id) > 3000) throw fail('the balloon is still away'); var r = land_(k, req.activity_id); r.finished_activity_id = req.activity_id; return r; }); };
  handlers[ACT + 'InstantCompleteAirBalloonActivity'] = function (req) { return edit(function (k) { var p = hurry(k, balloonLeft(k, req.activity_id), req.instant_completion_method), r = land_(k, req.activity_id); r.completed_activity_id = req.activity_id; r.payments = p; return r; }); };
  handlers[ACT + 'CancelAirBalloonActivity'] = function (req) { return edit(function (k) { var a = activityOf(k, req.activity_id, 'air_balloon'); k.activities.activities = crafts(k).filter(function (x) { return x !== a; }); return { canceled_activity_id: req.activity_id }; }); };
  handlers[ACT + 'AccelerateAirBalloonActivity'] = function (req) { return edit(function (k) { var a = activityOf(k, req.activity_id, 'air_balloon'), u = speedUp(k, req.time_reducer_spends); sooner(a.air_balloon.ends_at, u.ms); return { accelerated_activity: a, payments: u.payments }; }); };

  /* ---- trains: each asks for goods, travels, and brings something back for every carriage */
  function newTrain(k) {
    var m = modes(), size = m.carriages.filter(function (c) { return met(k, c[2]); }).pop() || m.carriages[0], n = size[0] + Math.floor(Math.random() * (size[1] - size[0] + 1)), made = counts(k, 'made'), q = [];
    var known = m.trains.filter(function (t) { return ready(k, t[4]) && t[4].every(function (r) { return r[0] !== 369 || made[r[1][0]] || itemCount(k, r[1][0]) > 0; }); });
    if (known.length < n) known = m.trains.filter(function (t) { return !t[4].length; }); if (!known.length) known = m.trains.slice(0, 5);
    for (var i = 0; i < n; i++) { var left = known.filter(function (t) { return !q.some(function (x) { return x.quest_data_id === t[0]; }); }), t = pick(left.length ? left : known, 3), r = pick(t[5], 2); q.push({ quest_index: i, quest_data_id: t[0], is_paid: false, is_received: false, reward_data_id: r[0], reward_data_quantity: r[1] }); }
    return { trade_readied: { train_quests: q, delivery_ticket_used_indexes: [], event_delivery_ticket_used_indexes: [] } };
  }
  function train(k, n) {
    var all = sub(sub(k, 'trains'), 'states'), t = all[n] || (all[n] = newTrain(k));
    if (t.trading && Number(t.trading.trade_ends_at.current_time_millis) <= Date.now() + 1000) t = all[n] = { trade_ended: { train_quests: t.trading.train_quests } };
    return t;
  }
  function trainRow(q) { return modes().trains.filter(function (t) { return t[0] === q.quest_data_id; })[0]; }
  handlers['/ck.game.TrainService/UpdateTrainStates'] = function (req) { return edit(function (k) { var o = {}; (req.train_nums || []).forEach(function (n) { o[n] = train(k, n); }); return { train_states: o }; }); };
  handlers['/ck.game.TrainService/PayTrainItems'] = function (req) { return edit(function (k) {
    var n = req.train_num || 0, t = train(k, n), p = []; if (!t.trade_readied) throw fail('that train is not waiting'); var q = t.trade_readied.train_quests;
    (req.train_quest_indices || []).forEach(function (i) { var x = q[i]; if (!x || x.is_paid) return; var r = trainRow(x); p.push(pay(k, r[1], r[2])); x.is_paid = true; });
    if (q.every(function (x) { return x.is_paid; })) { var ms = Math.max.apply(null, q.map(function (x) { return trainRow(x)[6]; })); t = k.trains.states[n] = { trading: { train_quests: q, trade_ends_at: { current_time_millis: String(Date.now() + Math.round(ms * (1 - policy(k, 3)))) } } }; did(k, 91, [], 1); did(k, 372, [], 1); }
    return { train_state: t, train_num: n, payments: p }; }); };
  handlers['/ck.game.TrainService/ReceiveTrainRewards'] = function (req) { return edit(function (k) {
    var n = req.train_num || 0, t = train(k, n), r = []; if (!t.trade_ended) throw fail('that train is not back yet'); var q = t.trade_ended.train_quests;
    (req.train_quest_indices || []).forEach(function (i) { var x = q[i]; if (!x || x.is_received) return; x.is_received = true; r = r.concat(giveAll(k, [[x.reward_data_id, x.reward_data_quantity]])); });
    if (q.every(function (x) { return x.is_received; })) { did(k, 68, [], 1); t = k.trains.states[n] = newTrain(k); } return { train_state: t, train_num: n, rewards: r }; }); };
  handlers['/ck.game.TrainService/InstantCompleteTrainTradeCooldown'] = function (req) { return edit(function (k) {
    var n = req.train_num || 0, t = train(k, n), p = []; if (t.trading) { p = hurry(k, Number(t.trading.trade_ends_at.current_time_millis) - Date.now(), req.instant_completion_method); t = k.trains.states[n] = { trade_ended: { train_quests: t.trading.train_quests } }; }
    return { train_state: t.trade_ended, train_num: n, payments: p }; }); };
  handlers['/ck.game.TrainService/AccelerateTrainTradeCooldown'] = function (req) { return edit(function (k) { var n = req.train_num || 0, t = train(k, n), u = speedUp(k, req.time_reducer_spends); if (t.trading) sooner(t.trading.trade_ends_at, u.ms); return { train_state: train(k, n), train_num: n, payments: u.payments }; }); };
  handlers['/ck.game.TrainService/PurchaseTrain'] = function () { return edit(function (k) { var c = sub(k, 'trains').expanded_count || 0, s = modes().trainSlots[c]; if (!s) throw fail('there are no more trains'); if (!met(k, s[1])) throw fail('the castle is not high enough');
    var p = payAll(k, s[0]); k.trains.expanded_count = c + 1; var n = Object.keys(k.trains.states || {}).length; return { train_state: train(k, n), train_num: n, payments: p }; }); };

  /* ---- the Sugar Gnome Laboratory */
  function doneResearch(k, id) { var lab = sub(k, 'gnome_lab'), o = byId(lab.ongoing_researches, id); if (!o) throw fail('that is not being researched'); lab.ongoing_researches = lab.ongoing_researches.filter(function (x) { return x !== o; });
    var l = sub(lab, 'developed_researches', []), d = byId(l, id); if (!d) l.push(d = { data_id: id }); d.level = o.level; return d; }
  handlers['/ck.game.GnomeLabService/StartGnomeResearches'] = function (req) { return edit(function (k) {
    var lab = sub(k, 'gnome_lab'), on = sub(lab, 'ongoing_researches', []), out = [], p = [];
    pairs(req.researches).forEach(function (e) { var have = (byId(lab.developed_researches, e[0]) || {}).level || 0, r = (modes().research[e[0]] || {})[have + 1]; if (!r) throw fail('nothing more to research there'); if (byId(on, e[0])) throw fail('already being researched');
      p = p.concat(payAll(k, r[1])); var o = { data_id: e[0], level: have + 1, begun_at: nowTime(), ends_at: { current_time_millis: String(Date.now() + r[0]) } }; on.push(o); out.push(o); });
    return { ongoing_researches: out, payments: p }; }); };
  handlers['/ck.game.GnomeLabService/FinishGnomeResearches'] = function (req) { return edit(function (k) { return { developed_researches: (req.research_data_ids || []).map(function (id) { return doneResearch(k, id); }) }; }); };
  handlers['/ck.game.GnomeLabService/InstantCompleteGnomeResearch'] = function (req) { return edit(function (k) { var o = byId(sub(k, 'gnome_lab').ongoing_researches, req.research_data_id); if (!o) throw fail('that is not being researched');
    var p = hurry(k, Number(o.ends_at.current_time_millis) - Date.now(), req.instant_completion_method); return { developed_research: doneResearch(k, o.data_id), payments: p }; }); };
  handlers['/ck.game.GnomeLabService/AccelerateGnomeResearch'] = function (req) { return edit(function (k) { var o = byId(sub(k, 'gnome_lab').ongoing_researches, req.research_data_id); if (!o) throw fail('that is not being researched');
    var u = speedUp(k, req.time_reducer_spends); sooner(o.ends_at, u.ms); return { ongoing_research: o, payments: u.payments }; }); };

  /* ---- treasures and toppings, with the game's own prices and odds */
  handlers['/ck.game.KingdomService/LevelUpTreasure'] = function (req) { return edit(function (k) {
    var t = byId((k.inventory || {}).treasures, req.treasure_data_id), up = modes().treUp[modes().treasures[req.treasure_data_id]], p = []; if (!t || !up) throw fail('that treasure is not owned');
    for (var i = 0; i < Math.max(1, req.level_up_count || 1); i++) { var r = up[(t.level || 1) + 1]; if (!r) throw fail('the treasure is at its highest level'); if (Number(t.count) - 1 < r[0]) throw fail('not enough of that treasure');
      add(t, 'count', -r[0]); p.push({ treasure: { data_id: t.data_id, amount: String(r[0]) } }); p = p.concat(payAll(k, [[r[1], r[2]]])); t.level = (t.level || 1) + 1; }
    return { leveled_up_treasure: t, payments: p }; }); };
  handlers['/ck.game.KingdomService/ExpandStorage'] = function (req) { return edit(function (k) {
    var l = (modes().storage[req.storage_data_id] || []).sort(function (a, b) { return a[0] - b[0]; }), c = sub(sub(k, 'inventory'), 'expanded_counts'), n = Number(c[req.storage_data_id] || 0), r = l[n + 1]; if (!r) throw fail('the storage cannot grow further');
    var p = payAll(k, r[1]); c[req.storage_data_id] = n + 1; return { payments: p, storage_data_id: req.storage_data_id, expanded_count: n + 1 }; }); };
  function topping(k, target, paid) {      /* one of the player's toppings; an untouched one is taken from its pile */
    var l = sub(sub(k, 'inventory'), 'toppings', []), t;
    if (target.topping_id) { t = l.filter(function (x) { return x.id === target.topping_id; })[0]; if (!t) throw fail('that topping is not owned'); return t; }
    paid.push(pay(k, target.topping_data_id, 1)); l.push(t = { id: uuid(), data_id: target.topping_data_id, sub_options: [], grade: 0, no_index: {}, upgrade_failure_count: 0, marker: { no_favorite_marker_value: {} }, no_mirror_topping_extension: {} }); return t;
  }
  function optional(paid) { return paid.length ? { payment_value: paid[0] } : { no_payment_value: {} }; }
  function topRow(t) { return (modes().topUp[(modes().toppings[t.data_id] || [1])[0]] || {}); }
  function newOption(t) {
    var m = modes(), row = m.toppings[t.data_id] || [], mine = (t.sub_options || []).map(function (o) { return o.data_id; }), l = (m.subs[row[1]] || []).filter(function (s) { return mine.indexOf(s[0]) < 0 && s[3] !== row[2]; }); if (!l.length) return;
    var s = l[Math.floor(Math.random() * l.length)]; sub(t, 'sub_options', []).push({ data_id: s[0], passive_value_ratio: share() });
  }
  function raiseTopping(k, t) { var r = topRow(t)[(t.grade || 0) + 1]; if (!r) throw fail('the topping is at its highest level'); var p = payAll(k, [[modes().topPiece, r[0]], [1154589354, r[1]]]), won = Math.random() < r[4] + (r[5] || 0) * Math.min(r[6] || 0, t.upgrade_failure_count || 0);
    if (won) { t.grade = (t.grade || 0) + 1; t.upgrade_failure_count = 0; if ([6, 9, 12].indexOf(t.grade) >= 0) newOption(t); } else t.upgrade_failure_count = (t.upgrade_failure_count || 0) + 1; return { p: p, won: won }; }
  function takeOff(k, c, preset, slot) { return ((k.inventory || {}).toppings || []).filter(function (t) { var x = t.index_value; return x && x.cookie_data_id === c && (x.topping_slot_index || 0) === (slot || 0) && (x.topping_preset_slot_index || 0) === (preset || 0); })[0]; }
  function offPrice(t) { return (topRow(t)[t.grade || 0] || [0, 0, 0, 0])[3]; }
  handlers['/ck.game.ToppingService/EquipTopping'] = function (req) { return edit(function (k) {
    var paid = [], t = topping(k, req.topping || {}, paid), old = takeOff(k, req.cookie_data_id, req.preset_slot_index, req.topping_slot_index), p = [];
    if (old && old !== t) { p = p.concat(payAll(k, [[1154589354, offPrice(old)]])); delete old.index_value; old.no_index = {}; } if (t.index_value) p = p.concat(payAll(k, [[1154589354, offPrice(t)]]));
    var set = wornBy(k, 'set', req.cookie_data_id, req.preset_slot_index)[0]; if (set) p = p.concat(strip(k, 'set', [set]));
    delete t.no_index; t.index_value = { cookie_data_id: req.cookie_data_id, topping_slot_index: req.topping_slot_index || 0, topping_preset_slot_index: req.preset_slot_index || 0 };
    return { topping: t, preexisting_topping: old && old !== t ? { topping_value: old } : { no_topping_value: {} }, detached_topping_set: perhaps('set', set), detach_payments: p, vanilla_topping_payment: optional(paid) }; }); };
  handlers['/ck.game.ToppingService/UnequipTopping'] = function (req) { return edit(function (k) { var t = takeOff(k, req.cookie_data_id, req.preset_slot_index, req.topping_slot_index); if (!t) throw fail('there is no topping there');
    var p = payAll(k, [[1154589354, offPrice(t)]]); delete t.index_value; t.no_index = {}; return { topping: t, payments: p }; }); };
  handlers['/ck.game.ToppingService/UpgradeTopping'] = function (req) { return edit(function (k) { var paid = [], t = topping(k, req.topping || {}, paid), u = raiseTopping(k, t); did(k, 97, [], 1); did(k, 85, [], 1); if (u.won) did(k, 98, [], 1); return { topping: t, payments: u.p, vanilla_topping_payment: optional(paid), is_success: u.won }; }); };
  handlers['/ck.game.ToppingService/UpgradeToppingsAtOnce'] = function (req) { return edit(function (k) {
    var paid = [], ts = (req.toppings || []).map(function (x) { return topping(k, x, paid); }), p = [], end = 0, step = 0, per = {};
    ts.forEach(function (t) { while ((t.grade || 0) < req.target_grade && step < 500) { var r = topRow(t)[(t.grade || 0) + 1]; if (!r) break; var c = itemCount(k, 1154589354) < r[1], s = itemCount(k, modes().topPiece) < r[0]; if (c || s) { end = c && s ? 3 : c ? 1 : 2; break; } p = p.concat(raiseTopping(k, t).p); step++; } });
    return { toppings: ts, step: step, end_cause: end, payments: p, vanilla_topping_payments: paid, result_per_step: per }; }); };
  handlers['/ck.game.ToppingService/DisassembleToppings'] = function (req) { return edit(function (k) {
    var inv = sub(k, 'inventory'), got = 0, p = []; (req.topping_ids || []).forEach(function (id) { var t = topping(k, { topping_id: id }); if (t.index_value) throw fail('that topping is in use'); got += (topRow(t)[t.grade || 0] || [0, 0, 0])[2]; inv.toppings = inv.toppings.filter(function (x) { return x !== t; }); p.push({ topping: { topping_id: id } }); });
    pairs(req.vanilla_toppings).forEach(function (e) { p.push(pay(k, e[0], e[1])); got += (topRow({ data_id: e[0] })[0] || [0, 0, 0])[2] * e[1]; }); return merge({ payments: p, rewards: giveAll(k, [[modes().topPiece, got]]) }, forget(k, req.topping_ids || [])); }); };

  /* ---- quick wins: a stage or dungeon already beaten, played again without the battle */
  function gainsOf(k, clear, drop, team, exp) { return giveAll(k, clear.concat((drop || []).filter(function (d) { return d[2] === undefined || Math.random() * 100 < d[2]; }))).concat(teamGains(k, team, exp)); }
  function cleared(k, id, n) { var land = [], at = data().lands[id] || {}; land[9] = id; did(k, 10, [id], n); did(k, 100, land, n); did(k, 506, [data().nodes[at.node]], n); }      /* 100: with a certain kind of Cookie; any team counts here */
  function quick(k, f) {
    var land = data().lands[f.land_data_id], n = Math.max(1, f.play_count || 1), rec = landRecord(sub(k, 'adventure_map'), f.land_data_id), per = []; if (!land || !rec || !rec.completed) throw fail('that stage has not been cleared');
    var p = payAll(k, [[land.costItem, land.cost * n]]), team = landTeam(k, land, f); for (var i = 0; i < n; i++) per.push({ rewards: gainsOf(k, land.clear, land.drop, team, land.exp) }); cleared(k, f.land_data_id, n); befriend(k, 1, team, n);
    var r = { land_data_id: f.land_data_id, rewards_per_play: per, payments: p, no_land_play_count: {} }, won = menaceWon(k, land.node, n); either(r, 'episode_land_mutation_rewards', won); either(r, 'episode_land_mutation', won && menaceNow(k)); return r;
  }
  handlers['/ck.game.AdventureService/FastForwardLand'] = function (req) { return edit(function (k) { return { land_result: quick(k, req.land_play || {}) }; }); };
  handlers['/ck.game.AdventureService/FastForwardLands'] = function (req) { return edit(function (k) { return { land_results: (req.land_plays || []).map(function (f) { return quick(k, f); }) }; }); };

  /* ---- bounties: open every day, with more to win on their day of the week, and a few plays each day */
  function dungeonLimit(k, g) {
    var st = dungeonState(k), l = st.play_limit_states, d = modes().dungeonGroups[g]; return l[g] || (l[g] = { remaining_play_count: d ? d[0] : 3, remaining_charge_count: d ? d[2] : 0, increased_play_count_by_passive: 0, remaining_play_count_for_charge_ticket: 0 });
  }
  function firstDay(k) { return ((k.town || {}).structures || []).reduce(function (t, s) { var x = Number((((s.first_placed_at || {}).time_value) || {}).current_time_millis); return x && x < t ? x : t; }, Infinity); }
  function dungeonState(k) {
    var st = sub(sub(k, 'adventure_map'), 'daily_dungeon_state'), m = modes(); sub(st, 'records', []); sub(st, 'bounty_states', []); sub(st, 'play_limit_states');
    if (!st.expires_at || Number(st.expires_at.current_time_millis) <= Date.now()) { st.expires_at = { current_time_millis: String(seoulMidnight(1)) }; st.play_limit_states = {}; }
    Object.keys(m.dungeonGroups).forEach(function (g) { if (!st.play_limit_states[g]) st.play_limit_states[g] = { remaining_play_count: m.dungeonGroups[g][0], remaining_charge_count: m.dungeonGroups[g][2], increased_play_count_by_passive: 0, remaining_play_count_for_charge_ticket: 0 }; });
    st.opened_dungeons = Object.keys(m.dungeons).filter(function (d) { return m.dungeons[d][0] > 0; }).map(function (d) { return { dungeon_data_id: +d, battle_effects: (m.dungeons[d][3] || []).map(function (e) {
      var o = { data_id: e[0], battle_effect_pool_data_id: e[1], battle_effect_data_id: e[2], target_role: e[3] }, c = e[4], from; if (!c) { o.no_effect_activation = {}; return o; }
      from = c[1] === 491 ? firstDay(k) : c[1] === 270 ? k.returned_at || 0 : 0;      /* a new player's bonus, and one for coming back after a long time */
      if (!from || Date.now() - from > c[3]) return null; o.effect_activation_value = { activation_data_id: c[0], activated_at: { current_time_millis: String(from) } }; return o; }).filter(Boolean) }; });
    return st;
  }
  function dungeonGains(k, id, level, team) {
    var m = modes(), l = m.dungeons[id][2][level], day = new Date(Date.now() + 324e5).getUTCDay() || 7, more = 1 + ((m.dungeonDays[day] || {})[id] || 0); if (!l) throw fail('unknown bounty level');
    var list = l[1].slice(); l[2].forEach(function (b) { var g = m.bounty[b[0]] || []; if (g.length) { var x = pick(g.map(function (y) { return [y[0], y[1], 1]; }), 2); list.push([oneOf(x[0]), Math.round(b[1] * x[1] * more)]); } });
    return giveAll(k, list).concat(teamGains(k, team, 20 + 5 * level));
  }
  handlers['/ck.game.AdventureService/UpdateDailyDungeonState'] = function () { return edit(function (k) { return { daily_dungeon_state: dungeonState(k) }; }); };
  handlers['/ck.game.AdventureService/StartDailyDungeon'] = function (req) { return edit(function (k) {
    var m = modes(), d = m.dungeons[req.dungeon_data_id], st = dungeonState(k); if (!d || !d[2][req.level]) throw fail('unknown bounty'); if (dungeonLimit(k, d[0]).remaining_play_count <= 0) throw fail('no plays are left today');
    st.ongoing_dungeon_value = { id: uuid(), dungeon_data_id: req.dungeon_data_id, level: req.level, random_seed: Math.random() * 0x7fffffff | 0, started_at: nowTime() }; delete st.no_ongoing_dungeon; k.dungeon_team = req.battle_team_index || 0;
    return { battle_team_index: req.battle_team_index || 0, ongoing_dungeon: st.ongoing_dungeon_value, team_detail: teamDetail(k, dungeonTeam(k)) }; }); };
  function dungeonTeam(k) { var i = k.dungeon_team || 0, l = (k.battle_teams || []).filter(function (t) { return (t.battle_teams[i] || {}).cookie_details && t.battle_teams[i].cookie_details.length; }), t = l.filter(function (x) { return x.battle_type; })[0] || l[0]; return t && t.battle_teams[i]; }
  handlers['/ck.game.AdventureService/GetOngoingDailyDungeon'] = function () { return edit(function (k) { var st = dungeonState(k); if (!st.ongoing_dungeon_value) throw fail('no battle is running'); return { ongoing_dungeon: st.ongoing_dungeon_value, team_detail: teamDetail(k, dungeonTeam(k)) }; }); };
  handlers['/ck.game.AdventureService/CompleteDailyDungeon'] = function (req) { return edit(function (k) {
    var st = dungeonState(k), o = st.ongoing_dungeon_value; if (!o || o.id !== req.daily_dungeon_id) throw fail('that battle is not running'); var d = modes().dungeons[o.dungeon_data_id], lim = dungeonLimit(k, d[0]), p = payAll(k, d[1]);
    lim.remaining_play_count = Math.max(0, lim.remaining_play_count - 1); delete st.ongoing_dungeon_value;
    var r = st.records.filter(function (x) { return x.dungeon_data_id === o.dungeon_data_id; })[0]; if (!r) st.records.push(r = { dungeon_data_id: o.dungeon_data_id, max_cleared_level: 0 }); r.max_cleared_level = Math.max(r.max_cleared_level || 0, o.level); did(k, 49, [o.dungeon_data_id], 1); did(k, 154, [], 1);
    var a = { completed_daily_dungeon_id: o.id, changed_record: r, changed_play_limit_state: lim, rewards_per_play: dungeonGains(k, o.dungeon_data_id, o.level, dungeonTeam(k)), first_clear_rewards: [], group_data_id: d[0] }; if (p.length) a.additional_events = { item_changes: { payments: p } }; return a; }); };
  handlers['/ck.game.AdventureService/FailToCompleteDailyDungeon'] = function (req) { return edit(function (k) { var st = dungeonState(k), o = st.ongoing_dungeon_value || {}, d = modes().dungeons[o.dungeon_data_id] || [-1]; delete st.ongoing_dungeon_value; return { completed_daily_dungeon_id: req.daily_dungeon_id, changed_play_limit_state: dungeonLimit(k, d[0]), group_data_id: d[0] }; }); };
  handlers['/ck.game.AdventureService/FastForwardDailyDungeon'] = function (req) { return edit(function (k) {
    var d = modes().dungeons[req.dungeon_data_id]; if (!d) throw fail('unknown bounty'); var n = Math.max(1, req.play_count || 1), lim = dungeonLimit(k, d[0]), r = dungeonState(k).records.filter(function (x) { return x.dungeon_data_id === req.dungeon_data_id; })[0]; if (!r || r.max_cleared_level < req.level) throw fail('that bounty has not been cleared'); if (lim.remaining_play_count < n) throw fail('no plays are left today');
    var p = payAll(k, d[1].map(function (c) { return [c[0], c[1] * n]; })), per = []; k.dungeon_team = req.battle_team_index || 0; for (var i = 0; i < n; i++) per.push({ rewards: dungeonGains(k, req.dungeon_data_id, req.level, dungeonTeam(k)) }); lim.remaining_play_count -= n; did(k, 49, [req.dungeon_data_id], n);
    return { changed_play_limit_state: lim, rewards_per_play: per, payments: p, group_data_id: d[0] }; }); };
  handlers['/ck.game.AdventureService/ChargeDailyDungeonPlayCount'] = function (req) { return edit(function (k) { var g = modes().dungeonGroups[req.group_data_id], lim = dungeonLimit(k, req.group_data_id); if (!g || lim.remaining_charge_count <= 0) throw fail('no more plays can be bought today');
    var p = payAll(k, g[1]); lim.remaining_charge_count--; lim.remaining_play_count += g[0]; return { changed_play_limit_state: lim, payments: p, group_data_id: req.group_data_id }; }); };

  /* ---- the Kingdom Pass: its missions count like quests and give points; points open the rewards of the free track */
  function visit(k) { var d = Math.floor((Date.now() + 324e5) / 864e5); if (k.last_visit === d) return; k.last_visit = d; did(k, 42, [], 1); }
  function passQuests(k) { var p = k.kingdom_pass_season; return p ? ['daily_missions', 'weekly_missions', 'season_missions'].reduce(function (l, n) { return l.concat((p[n] || {}).quests || []); }, []) : []; }
  handlers['/ck.game.KingdomPassSeasonService/ClearKingdomPassSeasonMissions'] = function (req) { return edit(function (k) {
    var p = k.kingdom_pass_season, r = [], done = []; if (!p) throw fail('no season is running');
    ['daily_missions', 'weekly_missions', 'season_missions'].forEach(function (n) { var s = p[n] || {}; s.quests = (s.quests || []).filter(function (q) {
      if (!has(req.quest_ids, q.id)) return true; var m = modes().passMissions[q.data_id], need = m[5][m[5].length - 1]; if (questCount(q) < need) throw fail('that mission is not done');
      add(p, 'mission_points', m[2]); addAll(s, 'cleared_quest_data_ids', [q.data_id]); done.push(q.id); r = r.concat(giveAll(k, m[3]), [{ origin_reward_value: { kingdom_pass_mission_point: String(m[2]) } }]); return false; }); });
    return { cleared_quest_ids: done, mission_type: req.mission_type || 0, rewards: r }; }); };
  handlers['/ck.game.KingdomPassSeasonService/ReceiveKingdomPassSeasonRewards'] = function (req) { return edit(function (k) {
    var p = k.kingdom_pass_season, table = (modes().passRewards[(p || {}).kingdom_season_data_id] || {})[req.is_default ? 1 : 2]; if (!p || !table) throw fail('there are no rewards'); if (!req.is_default && !p.kingdom_pass_value) throw fail('the paid pass is not owned');
    var l = sub(p, req.is_default ? 'received_default_reward_indices' : 'received_kingdom_pass_reward_indices', []), got = [], r = [];
    (req.reward_indices || []).forEach(function (i) { var row = table[i]; if (!row || has(l, i) || Number(p.mission_points || 0) < row[0]) return; l.push(i); got.push(i); r = r.concat(giveAll(k, row[1])); }); if (!got.length) throw fail('no reward is due');
    return { received_reward_indices: got, is_default: req.is_default || false, rewards: r }; }); };

  /* ---- the arena: opponents are the game's own bot teams near the player's trophies */
  /* the Arcade Arena (pvp type 2) works like the arena, with its own season, tiers, rules and trophies; its opponents are made up from the
   * season's pools of Cookies. PVP is the type of the request being answered */
  var PVP = 0;
  function arcade() { return PVP === 2 ? running(battle().arcade.seasons, 3) : null; }
  function pvpTicket() { var t = PVP === 2 ? battle().arcade.ticket : 18; return Object.keys(data().charge).filter(function (i) { return data().items[i] === t; })[0]; }
  function foe(e) { return e.made || bot(e.bot); }
  function foeKind(b) { return b.name ? { synthetic_bot: { synthetic_bot_id: b[0], user_summary: { id: b[0], name: b.name, level: b.level, kingdom_points: '0', profile_image: { data_id: b.face }, guild_join_state_summary: { not_joined: {} } } } } : { bot: { data_id: b[0] } }; }
  function between(a, b) { return a + Math.floor(Math.random() * (Math.max(a, b) - a + 1)); }
  /* a made-up player: [id, 0, trophies, power, Cookies, treasures] like the game's own bot teams, or with several such teams */
  function madeUp(rating) {
    var A = battle().arcade, s = arcade(), R = A.rules[s[5]] || A.rules[Object.keys(A.rules)[0]], row = R[2].slice().sort(function (x, y) { var d = function (r) { return rating < r[1] ? r[1] - rating : rating > r[2] ? rating - r[2] : 0; }; return d(x) - d(y); })[0], used = {}, face = oneOf(A.faces.map(function (f) { return f[0]; }));
    var team = function () { var party = oneOf(R[0].map(function (_, i) { return i; })), slots = [], all = R[0][party]; all.forEach(function (l) { slots = slots.concat(l); }); while (slots.length < s[7]) slots.push(slots[slots.length - 1]);
      var cs = slots.slice(0, s[7]).map(function (role) { var l = (A.roles[role] || []).filter(function (c) { return !used[c] && data().cookies[c]; }), c = l.length ? oneOf(l) : 0; if (c) used[c] = 1; return c && [c, between(row[3], row[4]), between(0, row[5]), between(row[6], row[7])]; }).filter(Boolean), tr = R[1].slice(), ts = []; while (ts.length < Math.min(row[10], s[8]) && tr.length) ts.push([tr.splice(Math.floor(Math.random() * tr.length), 1)[0], between(row[8], row[9])]); return [cs, ts]; };
    var teams = []; for (var i = 0; i < s[6]; i++) teams.push(team()); return { 0: 'bot-' + uuid(), 2: rating, 3: between(row[11], row[12]), 4: teams[0][0], 5: teams[0][1], teams: teams, name: oneOf(A.names), level: row[13] || 30, face: face };
  }
  function arena(k) { var a = sub(k, PVP ? 'arena' + PVP : 'arena', { rating: PVP ? battle().arcade.first : 0, wins: 0, streak: 0, tiers: 0 }), s = pvpSeason().int_value || 0; if (a.season !== s) {
      if (a.season && a.known) { var i = tierOf(a.rating), t = tierList()[i], left = Math.round(a.rating * t[12]); a.result = { pvp_season_data_id: a.season, tier: t[0], max_reached_tier: tierList()[Math.max(i, a.best || 0)][0], rating: a.rating, depreciated_rating: left, has_rewards: true, master_league_rank: { no_int: {} }, is_top_ranker_notified: true }; a.due = PVP ? (battle().arcade.rank[a.season] || {})[t[0]] || [] : t[10]; a.rating = left; a.best = a.paid = tierOf(left); }
      a.season = s; a.pool = null; } a.best = Math.max(a.best || 0, tierOf(a.rating)); return a; }
  function tierId(rating) { return tierList()[tierOf(rating)][0]; }
  function trophies(a, b, res) {     /* the usual rating rule, with each tier's own factor and weights */
    var t = tierList()[tierOf(a.rating)], e = 1 / (1 + Math.pow(10, (b[2] - a.rating) / 400)); return res === 0 ? Math.max(1, Math.round(t[6] * (1 - e) * t[7])) : res === 1 ? -Math.min(a.rating, Math.max(1, Math.round(t[6] * e * t[8]))) : 0; }
  function cuts() { var o = {}; tierList().forEach(function (t) { o[t[0]] = String(t[1]); }); return o; }
  function tierList() { if (PVP) return battle().arcade.tiers; var m = modes(), s = m.pvpSeasons.filter(function (x) { return x[0] === pvpSeason().int_value; })[0]; return m.tiers[s ? s[1] : Object.keys(m.tiers)[0]] || m.tiers[Object.keys(m.tiers)[0]]; }
  function tierOf(rating) { var n = 0; tierList().forEach(function (t, i) { if (rating >= t[1]) n = i; }); return n; }
  function botCookies(b) { return b[4].map(function (c) { return { data_id: c[0], experience: String(data().cookieExp[Math.max(0, c[1] - 1)] || 0), skill_level: c[3], grade: c[2], skin_data_id: data().cookies[c[0]] || 0 }; }); }
  function refreshes(a) { var day = seoulMidnight(1), f = a.fresh; return { reset_count: f && f.day === day ? f.n : 0, expires_at: { current_time_millis: String(day) } }; }
  function rivals(k) {
    var a = arena(k); if (PVP) { a.pool = [-0.12, -0.05, 0, 0.05, 0.12].map(function (d) { return { id: uuid(), made: madeUp(Math.max(battle().arcade.first, Math.round(a.rating * (1 + d) + (Math.random() - 0.5) * 30))), status: 0 }; }); a.reset = Date.now() + battle().arcade.resetMs; return a; }
    var near = modes().bots.filter(function (b) { return b[4].every(function (c) { return data().cookies[c[0]]; }); }).map(function (b) { return [Math.abs(b[2] - Math.max(60, a.rating)) + Math.random() * 60, b[0]]; }).sort(function (x, y) { return x[0] - y[0]; }).slice(0, 5);
    a.pool = near.map(function (x) { return { id: uuid(), bot: x[1], status: 0 }; }); a.reset = Date.now() + 36e5 * 3; return a;
  }
  function bot(id) { return modes().bots.filter(function (b) { return b[0] === id; })[0]; }
  function decksOf(b) { return b.teams || [[b[4], b[5]]]; }
  function level(t) { return { data_id: t[0], level: t[1] }; }
  function poolMessage(a) { return { entries: a.pool.map(function (e) { var b = foe(e), o = { id: e.id, status: e.status }, shown = function (l) { return botCookies({ 4: l }).map(function (c, i) { return { public: { cookie: c, location_index: i } }; }); }, base = { kind: foeKind(b), is_activated: true, tier: tierId(b[2]), rating: b[2], win_count: 0, is_redacted: false, equipped_equipment_items: [] };
    if (decksOf(b).length > 1) { base.decks = b.teams.map(function (t) { return { defense_power: b[3], cookies: shown(t[0]), treasures: t[1].map(function (x) { return { public: { treasure: level(x) } }; }), leader_cookie_data_id: { no_int: {} } }; }); o.pvp_smash_opponent = base; return o; }
    base.defense_power = b[3]; base.cookies = shown(b[4]); base.treasures = b[5].map(level); base.attached_podium_parts = {}; base.leader_cookie_data_id = { no_int: {} }; o.pvp_opponent = base; return o; }), next_reset_at: { current_time_millis: String(a.reset) } }; }
  function pvpMessage(k) { var a = arena(k); if (!a.pool || a.pool.every(function (e) { return e.status === 1; }) || Date.now() > a.reset) rivals(k); var t = tierId(a.rating), l = tierList(), ticket = pvpTicket();
    return { is_activated: true, tier: t, rating: a.rating, win_count: a.wins, opponent_pool: poolMessage(a), defense_deck: a.deck || { cookies: [], treasure_data_ids: [], leader_cookie_data_id: { no_int: {} } }, tickets: String(ticket ? chargeable(k, +ticket).amount.free || 0 : 5), tickets_last_updated_at: nowTime(), reset_tickets: '0', max_rewarded_tier: l[a.paid || 0][0], max_rewardable_tier: l[a.best][0], last_notified_tier: l[a.told || 0][0],
      pvp_season_data_id: pvpSeason(), is_season_notified: true, season_results: a.result ? [a.result] : [], pvp_opponent_pool_reset_with_crystal_count: refreshes(a), is_top_ranker_notified: true, winning_streak_state: { wins: a.streak, last_updated_at: nowTime() }, attached_podium_parts: {} }; }
  handlers['/ck.game.PvpService/UpdatePvp'] = function (req) { if (PVP && !arcade()) return { pvp: { is_activated: false }, pvp_type: PVP }; return edit(function (k) { var a = arena(k), was = a.known, m = pvpMessage(k); a.known = true; return { pvp: m, is_activated_now: !was, is_season_notified_now: false, pvp_type: PVP, expected_trophies: cuts(), expected_trophies_next_refresh_at: { current_time_millis: String(seoulMidnight(1)) } }; }); };
  /* "... is now available!" messages: remembered with the version seen, or the game shows them again */
  handlers['/ck.game.CutsceneService/RegisterContentUnlockPopUps'] = function (req) { return edit(function (k) { var l = sub(k, 'unlocked_contents', []); (req.content_data_ids || []).forEach(function (id) { var c = l.filter(function (x) { return x.content_data_id === id; })[0]; if (!c) l.push(c = { content_data_id: id }); c.version = modes().unlocks[id] || 0; }); return { unlocked_contents: l }; }); };
  handlers['/ck.game.PvpService/GetPvpTierTrophyCuts'] = function (req) { return { pvp_type: req.pvp_type || 0, expected_trophies: cuts(), next_refresh_at: { current_time_millis: String(seoulMidnight(1)) } }; };
  handlers['/ck.game.PvpService/CheckPvpTierChangeNotification'] = function (req) { return edit(function (k) { var a = arena(k), l = tierList(), list = []; for (var i = (a.paid || 0) + 1; i <= a.best; i++) list = list.concat(l[i][9]); a.paid = Math.max(a.paid || 0, a.best); a.told = tierOf(a.rating);
    return { tier_rewards: giveAll(k, list), max_rewarded_tier: l[a.paid][0], max_rewardable_tier: l[a.best][0], last_notified_tier: l[a.told][0], pvp_type: req.pvp_type || 0 }; }); };
  handlers['/ck.game.PvpService/CheckPvpSeasonResult'] = function (req) { return edit(function (k) { var a = arena(k), due = a.due || [], id = (a.result || {}).pvp_season_data_id || 0; delete a.due; delete a.result; return { pvp_season_data_id: id, rewards: giveAll(k, due), pvp_type: req.pvp_type || 0, guild_rewards: [], special_tier_rewards: [] }; }); };
  handlers['/ck.game.PvpService/ResetPvpOpponentPool'] = function (req) { return edit(function (k) {
    var a = arena(k), paid = [], n = refreshes(a).reset_count;
    if (req.method === 1) { if (n >= (PVP ? battle().arcade.resets : 30)) throw fail('no more refreshes today'); paid = [pay(k, 1464007916, PVP ? battle().arcade.crystals : 300)]; a.fresh = { day: seoulMidnight(1), n: n + 1 }; }     /* 300 crystals, 30 times a day */
    else if (req.method === 2) throw fail('not enough refresh tickets');
    else if (a.pool && Date.now() < a.reset - 5000 && !a.pool.every(function (e) { return e.status === 1; })) throw fail('the free refresh is not ready yet');
    rivals(k); return { payments: paid, opponent_pool: poolMessage(a), pvp_opponent_pool_reset_with_crystal_count: refreshes(a), pvp_type: req.pvp_type || 0 }; }); };
  handlers['/ck.game.PvpService/ChangePvpDefenseDeck'] = function (req) { return edit(function (k) { arena(k).deck = req.defense_deck; return { defense_deck: req.defense_deck }; }); };
  handlers['/ck.game.PvpService/StartPvpBattle'] = function (req) { return edit(function (k) {
    var a = arena(k), id = ((req.battle_kind || {}).attack || {}).opponent_pool_entry_id, e = (a.pool || []).filter(function (x) { return x.id === id; })[0], s = arcade(); if (!e) throw fail('that opponent is gone'); if (PVP && (!s || Date.now() >= s[2])) throw fail('this season is over'); var b = foe(e), n = decksOf(b).length;
    var type = PVP === 2 ? 23 : 2, lists = (k.battle_teams || []).filter(function (t) { return PVP && t.battle_type === type; }).concat((k.battle_teams || []).filter(function (t) { return t.battle_type && t.battle_type !== 38; }), (k.battle_teams || []).filter(function (t) { return !t.battle_type; })), filled = function (t) { return t && (t.cookie_details || []).length; };
    var from = n > 1 ? 0 : req.battle_team_index || 0, teams = lists.map(function (t) { return t.battle_teams.slice(from, from + n).filter(filled); }).filter(function (l) { return l.length === n; })[0]; if (!teams) throw fail('no team is set'); did(k, PVP ? 596 : 76, [], 1);
    var team = { cookie_details: [].concat.apply([], teams.map(function (t) { return t.cookie_details; })), treasure_data_ids: teams[0].treasure_data_ids, leader_cookie_data_id: teams[0].leader_cookie_data_id, teams: teams }, ticket = pvpTicket(), o = a.battle = { id: uuid(), entry: id, team: n > 1 ? team : teams[0] };
    var mine = function (t) { return { cookies: t.cookie_details.map(function (d) { return { cookie: byId(k.cookies.acquired, d.cookie_data_id), selected_topping_preset_index: d.selected_topping_preset_index || 0, selected_beascuit_preset_index: d.selected_beascuit_preset_index || 0 }; }).filter(function (c) { return c.cookie; }), treasures: (t.treasure_data_ids || []).map(function (x) { return { data_id: x, level: (byId(k.inventory.treasures, x) || { level: 1 }).level }; }), leader_cookie_data_id: t.leader_cookie_data_id || { no_int: {} } }; };
    var theirs = function (t) { return { cookies: botCookies({ 4: t[0] }).map(function (c) { return { cookie: c, selected_topping_preset_index: 0, selected_beascuit_preset_index: 0 }; }), treasures: t[1].map(level), leader_cookie_data_id: { no_int: {} } }; };
    var on = { id: o.id, kind: req.battle_kind, started_at: nowTime(), random_seed: Math.random() * 0x7fffffff | 0, spec_adjustment_group_data_id: req.spec_adjustment_group_data_id || { no_int: {} }, arcade_rule_data_ids: s ? s[4] : [] }, foes = { kind: foeKind(b), is_activated: true, tier: tierId(b[2]), rating: b[2], win_count: 0, guild_level: { no_int: {} } };
    if (n > 1) { on.pvp_smash_attack_decks_detail = { decks: teams.map(mine) }; foes.decks = { decks: decksOf(b).map(function (t) { var d = theirs(t); d.defense_power = b[3]; return d; }) }; on.pvp_smash_opponent_detail = foes; }
    else { on.pvp_deck_detail = mine(teams[0]); foes.defense_power = b[3]; foes.defense_deck = theirs(decksOf(b)[0]); foes.attached_podium_parts = {}; on.pvp_opponent_detail = foes; }
    return { ongoing_battle: on, team_detail: teamDetail(k, o.team), payments: ticket ? [pay(k, +ticket, 1)] : [], my_rank: 0, opponent_rank: 0, battle_team_index: req.battle_team_index || 0, pvp_type: PVP }; }); };
  handlers['/ck.game.PvpService/PreFinishPvpBattle'] = function (req) { return { battle_id: req.battle_id }; };
  handlers['/ck.game.PvpService/FinishPvpBattle'] = function (req) { return edit(function (k) {
    var a = arena(k), o = a.battle; if (!o || o.id !== req.battle_id) throw fail('that battle is not running'); var res = (req.battle_report || {}).result || 0, won = res === 0, e = a.pool.filter(function (x) { return x.id === o.entry; })[0], up = e ? trophies(a, foe(e), res) : 0, t = tierList()[tierOf(a.rating)];
    if (e) e.status = res + 1; a.rating += up; if (won) { a.wins++; a.streak++; } else a.streak = 0; delete a.battle; if (won) did(k, PVP ? 597 : 78, [], 1); befriend(k, 2, o.team, 1);
    return { finished_battle_id: o.id, rating: a.rating, rating_delta: up, rewards: won ? giveAll(k, t[2].concat(t[4] > 0 ? [[t[4], t[5]]] : [])) : res === 2 && t[11] ? giveAll(k, t[2].map(function (x) { return [x[0], t[11]]; })) : [], red_flag: false, pvp_type: PVP, no_master_league_info: {}, winning_streak_bonus: 0 }; }); };

  Object.keys(handlers).forEach(function (p) { if (p.indexOf('/ck.game.PvpService/') !== 0) return; var f = handlers[p]; handlers[p] = function (req) { PVP = req.pvp_type || 0; try { return f(req); } finally { PVP = 0; } }; });

  /* ---- the battle modes with seasons (crk-battle.json, tools/battledata.py): Cookie Alliance, Trials of the Nether Realm, Trial Grounds,
   * Arcade Arena and the Tropical Soda Islands. Each keeps its state where the game's save has it; a season that ended leaves its result. */
  var BATTLE = null;
  function battle() { if (BATTLE) return BATTLE; var x = new XMLHttpRequest(); x.open('GET', 'crk-battle.json', false); x.send(); return BATTLE = JSON.parse(x.responseText); }
  function at(ms) { return { current_time_millis: String(Math.round(ms)) }; }
  function ms(t) { return Number((t || {}).current_time_millis || 0); }
  function running(list, end) { var n = Date.now(); return list.filter(function (s) { return s[1] <= n && n < s[end]; })[0]; }
  function seeded(seed) { var s = seed >>> 0; return function () { s = s + 0x6D2B79F5 | 0; var t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }   /* the same numbers for the same seed, so a season's map stays as it is */
  function opt(v) { return v === undefined || v === null ? { no_int: {} } : { int_value: v }; }
  function intOf(o) { return o ? o.int_value : undefined; }
  function either(o, name, v) { if (v) { o[name + '_value'] = v; delete o['no_' + name]; } else { o['no_' + name] = {}; delete o[name + '_value']; } }
  function secs(report) { return Number(((report || {}).battle_duration || {}).millis || 0); }
  function modeRun(k, mode, id) { var r = sub(k, 'mode_runs')[mode]; if (!r || (id && r.id !== id)) throw fail('that battle is not running'); return r; }
  function begin(k, mode, id, team, more) { var r = sub(k, 'mode_runs')[mode] = more || {}; r.id = id; r.team = team; return r; }
  function me(k) {
    var p = k.profiles || {}, c = ((k.cookies || {}).custom_cookie || {}).custom_cookie_value, r = { id: account().mid, name: k.name || '', level: kingdomLevel(k), kingdom_points: String((k.league || {}).kingdom_points || 0), profile_image: p.selected_profile_image || { data_id: 1355791631 }, guild_join_state_summary: Module.crkSocial ? Module.crkSocial.join() : { not_joined: {} } };
    if (p.selected_profile_title_value) r.profile_title_value = p.selected_profile_title_value; if (p.selected_profile_frame_value) r.profile_frame_value = p.selected_profile_frame_value;
    if (c) { var looks = {}; ((k.inventory || {}).cookie_looks || []).forEach(function (l) { if ((l.preset_slots || []).indexOf(c.preset_slot || 0) >= 0) looks[l.data_id] = l.color || { default: {} }; }); r.custom_cookie_summary_value = { custom_cookie_name: c.name || 'MyCookie', custom_cookie_voice_data_id: c.voice_data_id || 0, equipped_cookie_look_colors: looks }; }
    return r;
  }
  function seed31() { return Math.random() * 0x7fffffff | 0; }
  function times(list, n) { return list.map(function (c) { return [c[0], c[1] * n]; }); }

  /* Monster Menace: every day at 9:00 KST monsters appear on one stage of each pool; beating it there gives its chests on top, a few times a day.
   * A stage the kingdom has already reached is taken where a pool has one, or everything would stay locked for a young kingdom. */
  function menace(k) {
    var B = battle().menace, s = running(B.seasons, 2), e = sub(k, 'episodes'), box = e.episode_land_mutation || {}, st = box.season_value; if (!s) { e.episode_land_mutation = { no_season: {} }; return null; }
    var n = Math.floor((Date.now() - s[3]) / s[4]), from = Math.max(s[1], s[3] + n * s[4]), old = st && st.current_season_data_id === s[0];
    if (old && ms(st.current_rotation_started_at) === from) return st;
    var r = seeded(s[0] ^ (s[9] * 7919 + n * 104729)), open = {}, late = Date.now() >= s[1] + s[11], list = []; (e.groups || []).forEach(function (g) { (g.cleared_nodes || []).forEach(function (c) { open[c] = 1; }); });
    s[5].forEach(function (p) { var ids = p[0].slice(), c = p[1]; while (c-- > 0 && ids.length) { var l = (B.pools[ids.splice(Math.floor(r() * ids.length), 1)[0]] || []).filter(function (x) { return x[1] !== 2 || late; }), mine = l.filter(function (x) { return open[x[0]]; }); if (mine.length) l = mine; if (l.length) list.push(l[Math.floor(r() * l.length)][0]); } });
    st = { current_season_data_id: s[0], current_rotation_started_at: at(from), cumulative_rewarded_order: old ? st.cumulative_rewarded_order : { no_int: {} }, entries: list.map(function (id) { var x = {}; s[7].forEach(function (y) { x[y[0]] = String(y[1]); }); return { node_data_id: id, played_count: 0, extra_land_rule_data_ids: s[6] ? [s[6]] : [], extra_rewards_if_cleared: x }; }) };
    e.episode_land_mutation = { season_value: st }; return st;
  }
  function menaceRow(st) { return battle().menace.seasons.filter(function (x) { return x[0] === st.current_season_data_id; })[0]; }
  function menaceAt(k, node) { var st = menace(k); if (!st || !node) return null; var e = st.entries.filter(function (x) { return x.node_data_id === node; })[0]; return e && e.played_count < menaceRow(st)[8] ? { season: st, entry: e, left: menaceRow(st)[8] - e.played_count } : null; }
  function menaceCount(k, season, n) { var c = sub(sub(k, 'action_counters'), 'episode_land_mutation_clear_counter', {}); if (Array.isArray(c)) { var o = {}; c.forEach(function (x) { o[x.key] = x.value; }); c = k.action_counters.episode_land_mutation_clear_counter = o; } if (n) c[season] = String(Number(c[season] || 0) + n); return Number(c[season] || 0); }
  function menaceWon(k, node, n) {        /* n wins on a stage: its extra rewards, as far as today's tries go */
    var m = menaceAt(k, node); if (!m) return null; n = Math.min(n, m.left); m.entry.played_count += n; menaceCount(k, m.season.current_season_data_id, n); did(k, 611, [m.season.current_season_data_id], n);
    var per = []; for (var i = 0; i < n; i++) per.push({ rewards: giveAll(k, menaceRow(m.season)[7]) }); return { rewards_per_play: per, episode_land_mutation_season_data_id: m.season.current_season_data_id, entry_value: m.entry };
  }
  function menaceNow(k) { menace(k); return k.episodes.episode_land_mutation; }
  handlers['/ck.game.KingdomService/UpdateContentsBoardInfo'] = function () { return edit(function (k) { trials(k); var r = { episode_land_mutation: menaceNow(k), jam_stone_dungeon_state: k.jam_stone_dungeon_state, no_contents_board_guild_battle_state: {}, daily_dungeon_state: dungeonState(k) }; var so = Module.crkSocial && Module.crkSocial.socialState(); if (so) r.social_state = so; var gb = Module.crkSocial && Module.crkSocial.raidBoard(); if (gb) { delete r.no_contents_board_guild_battle_state; r.contents_board_guild_battle_state_value = gb; } return r; }); };
  handlers['/ck.game.EpisodeService/UpdateEpisodeLandMutation'] = function () { return edit(function (k) { return { episode_land_mutation: menaceNow(k) }; }); };
  handlers['/ck.game.EpisodeService/ReceiveCumulativeEpisodeLandMutationRewards'] = function () { return edit(function (k) {
    var st = menace(k); if (!st) throw fail('there is no season now'); var had = intOf(st.cumulative_rewarded_order) || 0, n = menaceCount(k, st.current_season_data_id), due = menaceRow(st)[10].filter(function (x) { return x[0] > had && x[1] <= n; }); if (!due.length) throw fail('no reward is due');
    var top = due[due.length - 1][0]; st.cumulative_rewarded_order = opt(top); return { season_data_id: st.current_season_data_id, cumulative_rewarded_order: top, rewards: giveAll(k, [].concat.apply([], due.map(function (x) { return x[2]; }))) }; }); };

  /* Cookie Alliance */
  function alliance(k) {
    var B = battle().alliance, s = running(B.seasons, 2), st = sub(k, 'infinite_dungeons'), l = sub(st, 'dungeons', []), d; sub(st, 'season_results', []); sub(st, 'clear_reward_boxes', []);
    if (!st.ongoing_battle_value) st.no_ongoing_battle = {};
    l.filter(function (x) { return !s || x.infinite_dungeon_season_data_id !== s[0]; }).forEach(function (x) {
      var b = allianceBest(x); if (b) st.season_results.push({ infinite_dungeon_season_data_id: x.infinite_dungeon_season_data_id, tier_data_id: allianceTier(b)[0], infinite_dungeon_score_value: b, is_received: false }); });
    st.dungeons = l = l.filter(function (x) { return s && x.infinite_dungeon_season_data_id === s[0]; }); if (!s) return null; d = l[0];
    if (!d) { var lands = B.lands[s[0]] || {}; delete st.ongoing_battle_value; st.no_ongoing_battle = {};
      l.push(d = { infinite_dungeon_season_data_id: s[0], is_season_notified: false, max_cleared_dungeon_data_id_for_last_version: { no_int: {} }, last_notified_tier_data_id: { no_int: {} }, no_selected_season_effect: {},
        stages: Object.keys(lands).sort(function (a, b) { return lands[a][0] - lands[b][0]; }).map(function (i) { return { stage_data_id: +i, is_clear: false, no_best_score: {}, max_cleared_dungeon_data_id: { no_int: {} }, is_first_clear_rewards_received: false }; }) }); }
    return d;
  }
  function allianceBest(d) { return d.stages.map(function (s) { return s.best_score_value; }).filter(Boolean).sort(function (a, b) { return b.score - a.score; })[0]; }
  function allianceTier(score) { var r = battle().alliance.ranks, t = r[0]; r.forEach(function (x) { if (Number((score || {}).score || 0) >= x[1]) t = x; }); return t; }
  function allianceRecord(k, d) { var b = allianceBest(d); return b && { user_summary: me(k), rank: 1, tier_data_id: allianceTier(b)[0], infinite_dungeon_score: b }; }
  /* the Beacon of Valor: this season's condition and the three effects to choose from, for each of its three difficulties */
  function beacon(d) { var B = battle().alliance, s = B.seasons.filter(function (x) { return x[0] === d.infinite_dungeon_season_data_id; })[0];
    return s[3].map(function (g, i) { var r = seeded(s[0] + i), c = B.conditions[i + 1] || [], e = (B.effects[i + 1] || []).slice(), a = c[Math.floor(r() * c.length)], x = []; while (x.length < 3 && e.length) x.push(e.splice(Math.floor(r() * e.length), 1)[0]); return a && { group_data_id: g, condition_data_id: a[0], effect_data_ids: x }; }).filter(Boolean); }
  function meets(k, c, team) {     /* the game's TeamRequirementType */
    var v = c[2], who = team.cookie_details.map(function (x) { return x.cookie_data_id; }), kind = function (i, x) { return who.filter(function (c) { return (battle().cookies[c] || [])[i] === x; }).length; };
    var led = !!intOf(team.leader_cookie_data_id); if (c[1] === 3) return kind(0, v[0]) >= v[1]; if (c[1] === 14) return kind(1, v[0]) >= v[1]; if (c[1] === 15) return who.every(function (i) { return ((battle().cookies[i] || [])[1] || 0) <= v[0]; });
    return c[1] === 4 ? led : c[1] === 13 ? !led : c[1] === 12 ? who.length <= v[0] : c[1] === 9 ? who.filter(function (i) { return ((k.cookies || {}).magic_candies || []).some(function (m) { return m.cookie_data_id === i && (m.level || m.is_equipped); }); }).length >= v[0] : false;
  }
  var ALL = '/ck.game.InfiniteDungeonService/';
  function allianceNow(k) { var d = alliance(k); if (!d) throw fail('no season is running'); return d; }
  function stageOf(d, id) { var s = d.stages.filter(function (x) { return x.stage_data_id === id; })[0]; if (!s) throw fail('unknown campaign'); return s; }
  handlers[ALL + 'EnterInfiniteDungeon'] = function () { return edit(function (k) { var d = allianceNow(k), first = !d.is_season_notified, st = k.infinite_dungeons, r = { dungeon: d, is_activated_now: first, is_season_notified_now: first, season_results: st.season_results.filter(function (x) { return !x.is_received; }), clear_reward_boxes: st.clear_reward_boxes, season_effect_picks: beacon(d) };
    d.is_season_notified = true; either(r, 'my_record', allianceRecord(k, d)); return r; }); };
  handlers[ALL + 'SelectInfiniteDungeonSeasonEffect'] = function (req) { return edit(function (k) { var d = allianceNow(k); if (!beacon(d).some(function (p) { return p.condition_data_id === req.condition_data_id && has(p.effect_data_ids, req.effect_data_id); })) throw fail('unknown effect');
    either(d, 'selected_season_effect', { condition_data_id: req.condition_data_id, effect_data_id: req.effect_data_id }); return { dungeon: d }; }); };
  function allianceStart(k, req, practice) {
    var d = allianceNow(k), B = battle().alliance; stageOf(d, req.stage_data_id); var team = fighters(k, req, 9), e = d.selected_season_effect_value, c = e && [].concat(B.conditions[1], B.conditions[2], B.conditions[3]).filter(function (x) { return x && x[0] === e.condition_data_id; })[0];
    var b = { id: uuid(), random_seed: seed31(), season_data_id: d.infinite_dungeon_season_data_id, battle_started_at: nowTime(), stage_data_id: req.stage_data_id, season_effect_activations: c ? team.teams.map(function (t, i) { return meets(k, c, t) ? { battle_team_index: i, effect_data_id: e.effect_data_id } : null; }).filter(Boolean) : [] };
    var r = { season_data_id: d.infinite_dungeon_season_data_id, stage_data_id: req.stage_data_id, ongoing_battle: b, team_detail: teamDetail(k, team) }; if (practice) return r;
    r.payments = payAll(k, B.stages[req.stage_data_id][0]); did(k, 275, [], 1); either(k.infinite_dungeons, 'ongoing_battle', b); begin(k, 'alliance', b.id, team, { stage: req.stage_data_id }); return r;
  }
  handlers[ALL + 'StartInfiniteDungeonBattle'] = function (req) { return edit(function (k) { return allianceStart(k, req); }); };
  handlers[ALL + 'StartInfiniteDungeonBattlePractice'] = function (req) { return edit(function (k) { return allianceStart(k, req, true); }); };
  handlers[ALL + 'GetOngoingInfiniteDungeonBattle'] = function (req) { return edit(function (k) { var d = allianceNow(k), r = modeRun(k, 'alliance', req.battle_id); return { season_data_id: d.infinite_dungeon_season_data_id, ongoing_battle: k.infinite_dungeons.ongoing_battle_value, team_detail: teamDetail(k, r.team) }; }); };
  function chests(pool) { var l = (battle().alliance.chests[pool] || []).slice(), out = []; while (out.length < 2 && l.length) { var c = pick(l, 0); l.splice(l.indexOf(c), 1); out.push(c); } return out; }
  handlers[ALL + 'CompleteInfiniteDungeonBattle'] = function (req) { return edit(function (k) {
    var B = battle().alliance, run = modeRun(k, 'alliance', req.battle_id), d = allianceNow(k), s = stageOf(d, run.stage), st = k.infinite_dungeons, waves = B.waves[run.stage] || [], last = intOf(req.last_cleared_dungeon_data_id) || 0, order = function (i) { return waves.map(function (w) { return w[0]; }).indexOf(i); }, w = waves[order(last)];
    var score = { score: String(req.score || 0), battle_time_millis: String(secs(req.battle_report)) }; delete k.mode_runs.alliance; either(st, 'ongoing_battle', null);
    if (req.is_restoration && !w) return { season_data_id: d.infinite_dungeon_season_data_id, stage_data_id: run.stage, dungeon: d, clear_reward_boxes: [], rewards: giveAll(k, B.stages[run.stage][0]), infinite_dungeon_score: score, is_reset: true };   /* a battle cut off before its first wave: the ticket comes back */
    if (!s.best_score_value || Number(score.score) > Number(s.best_score_value.score)) either(s, 'best_score', score);
    if (w && order(last) > order(intOf(s.max_cleared_dungeon_data_id) || 0)) s.max_cleared_dungeon_data_id = { int_value: last };
    if (req.is_clear) s.is_clear = true; if (w) did(k, 277, [], order(last) + 1);
    st.clear_reward_boxes = w ? chests(w[2]).map(function (c) { return { reward_pool_data_id: w[2], relic_data_id: c[1], is_opened: false, dungeon_data_id: last }; }) : [];
    return { season_data_id: d.infinite_dungeon_season_data_id, stage_data_id: run.stage, dungeon: d, clear_reward_boxes: st.clear_reward_boxes, rewards: teamGains(k, run.team, 100), infinite_dungeon_score: score, is_reset: false }; }); };
  /* one of the two chests is the campaign's reward; the other costs another ticket */
  handlers[ALL + 'OpenInfiniteDungeonClearRewardBox'] = function (req) { return edit(function (k) {
    alliance(k); var B = battle().alliance, l = k.infinite_dungeons.clear_reward_boxes, b = l.filter(function (x) { return x.reward_pool_data_id === req.reward_pool_data_id && x.relic_data_id === req.relic_data_id; })[0]; if (!b || b.is_opened) throw fail('that chest is gone');
    var c = B.chests[b.reward_pool_data_id].filter(function (x) { return x[1] === b.relic_data_id; })[0], price = [].concat.apply([], Object.keys(B.waves).map(function (i) { return B.waves[i]; })).filter(function (w) { return w[0] === b.dungeon_data_id; })[0];
    var p = l.some(function (x) { return x.is_opened; }) ? payAll(k, price[3]) : []; b.is_opened = true; return { clear_reward_box: b, rewards: giveAll(k, c[2]), payments: p }; }); };
  handlers[ALL + 'FastForwardInfiniteDungeonBattle'] = function (req) { return edit(function (k) {
    var B = battle().alliance, d = allianceNow(k), s = stageOf(d, req.stage_data_id), last = intOf(s.max_cleared_dungeon_data_id), w = (B.waves[req.stage_data_id] || []).filter(function (x) { return x[0] === last; })[0], n = Math.max(1, req.play_count || 1); if (!w) throw fail('that campaign has not been cleared');
    var p = payAll(k, times(B.stages[req.stage_data_id][0], n)), per = []; for (var i = 0; i < n; i++) per.push({ rewards: giveAll(k, chests(w[2])[0][3]) }); did(k, 275, [], n); did(k, 228, [], n); return { rewards_per_play: per, payments: p }; }); };
  handlers[ALL + 'ReceiveInfiniteDungeonFirstClearRewards'] = function () { return edit(function (k) { var d = allianceNow(k), land = battle().alliance.lands[d.infinite_dungeon_season_data_id], r = []; d.stages.forEach(function (s) { if (!s.is_clear || s.is_first_clear_rewards_received) return; s.is_first_clear_rewards_received = true; r = r.concat(giveAll(k, land[s.stage_data_id][1])); }); if (!r.length) throw fail('no reward is due'); return { dungeon: d, rewards: r }; }); };
  handlers[ALL + 'ReceiveInfiniteDungeonAchievementRewards'] = function () { return edit(function (k) { var d = allianceNow(k), st = k.infinite_dungeons, r = []; if (st.is_achievement_rewards_received) throw fail('already received'); d.stages.forEach(function (s) { if (s.is_clear) r = r.concat(giveAll(k, battle().alliance.stages[s.stage_data_id][1])); }); if (!r.length) throw fail('no reward is due'); st.is_achievement_rewards_received = true; return { dungeons: st, rewards: r }; }); };
  handlers[ALL + 'CheckInfiniteDungeonSeasonResult'] = function (req) { return edit(function (k) { alliance(k); var r = k.infinite_dungeons.season_results.filter(function (x) { return x.infinite_dungeon_season_data_id === req.season_data_id && !x.is_received; })[0], t = r && battle().alliance.ranks.filter(function (x) { return x[0] === r.tier_data_id; })[0]; if (r) r.is_received = true; return { season_data_id: req.season_data_id, rewards: t ? giveAll(k, t[2]) : [], guild_rewards: [] }; }); };
  handlers[ALL + 'GetInfiniteDungeonRanking'] = function () { return edit(function (k) { var d = allianceNow(k), m = allianceRecord(k, d), r = { top_records: m ? [m] : [] }; either(r, 'my_record', m); return r; }); };

  /* Trial Grounds: so many plays a week for all of them together */
  var JAM = '/ck.game.JamStoneDungeonService/';
  function trials(k) {
    var st = sub(k, 'jam_stone_dungeon_state'), T1 = battle().trialPlays, l = st.play_limit_state; sub(st, 'records', []); if (!st.ongoing_dungeon_value) st.no_ongoing_dungeon = {};
    if (!l || !l.max_play_count || ms(l.expires_at) <= Date.now()) { var t = seoulMidnight(1); while (new Date(t + 324e5).getUTCDay() !== T1[1]) t += 864e5; st.play_limit_state = { remaining_play_count: T1[0], max_play_count: T1[0], expires_at: at(t) }; }
    return st;
  }
  function trialRecord(st, g) { var r = st.records.filter(function (x) { return x.dungeon_group_data_id === g; })[0]; if (!r) st.records.push(r = { dungeon_group_data_id: g, highest_cleared_dungeon_data_id: { no_int: {} } }); return r; }
  function trialStep(r) { return (battle().trials[intOf(r.highest_cleared_dungeon_data_id)] || [0, 0])[1]; }
  handlers[JAM + 'UpdateJamStoneDungeonState'] = function () { return edit(function (k) { return { jam_stone_dungeon_state: trials(k) }; }); };
  handlers[JAM + 'StartJamStoneDungeon'] = function (req) { return edit(function (k) {
    var st = trials(k), t = battle().trials[req.dungeon_data_id]; if (!t) throw fail('unknown trial'); if (st.play_limit_state.remaining_play_count <= 0) throw fail('no plays are left this week'); if (t[1] > trialStep(trialRecord(st, t[0])) + 1) throw fail('the trial before it has not been cleared');
    var team = fighters(k, req, 16), o = { id: uuid(), dungeon_data_id: req.dungeon_data_id, random_seed: seed31() }; either(st, 'ongoing_dungeon', o); begin(k, 'trial', o.id, team); return { payments: [], ongoing_dungeon: o, team_detail: teamDetail(k, team) }; }); };
  handlers[JAM + 'GetOngoingJamStoneDungeon'] = function (req) { return edit(function (k) { var r = modeRun(k, 'trial', req.battle_id); return { ongoing_dungeon: trials(k).ongoing_dungeon_value, team_detail: teamDetail(k, r.team) }; }); };
  function trialWon(k, id, n) { var t = battle().trials[id]; did(k, 448, [t[0]], n); return giveAll(k, t[5]); }
  handlers[JAM + 'CompleteJamStoneDungeon'] = function (req) { return edit(function (k) {
    var run = modeRun(k, 'trial', req.jam_stone_dungeon_id), st = trials(k), id = st.ongoing_dungeon_value.dungeon_data_id, t = battle().trials[id], r = trialRecord(st, t[0]), first = t[1] > trialStep(r); delete k.mode_runs.trial; either(st, 'ongoing_dungeon', null);
    st.play_limit_state.remaining_play_count = Math.max(0, st.play_limit_state.remaining_play_count - 1); if (first) r.highest_cleared_dungeon_data_id = { int_value: id };
    return { completed_jam_stone_dungeon_id: req.jam_stone_dungeon_id, changed_record: r, changed_play_limit_state: st.play_limit_state, first_clear_rewards: first ? giveAll(k, t[4]) : [], other_rewards: trialWon(k, id, 1).concat(teamGains(k, run.team, 100)) }; }); };
  handlers[JAM + 'FailToCompleteJamStoneDungeon'] = function (req) { return edit(function (k) { var st = trials(k); delete sub(k, 'mode_runs').trial; either(st, 'ongoing_dungeon', null); return { completed_jam_stone_dungeon_id: req.jam_stone_dungeon_id, rewards: [] }; }); };
  handlers[JAM + 'FastForwardJamStoneDungeon'] = function (req) { return edit(function (k) { var st = trials(k), t = battle().trials[req.dungeon_data_id], n = Math.max(1, req.play_count || 1), l = st.play_limit_state, per = []; if (!t) throw fail('unknown trial'); if (t[1] > trialStep(trialRecord(st, t[0]))) throw fail('that trial has not been cleared'); if (l.remaining_play_count < n) throw fail('no plays are left this week');
    l.remaining_play_count -= n; for (var i = 0; i < n; i++) per.push({ rewards: trialWon(k, req.dungeon_data_id, 1) }); return { changed_play_limit_state: l, rewards_per_play: per, payments: [] }; }); };
  handlers[JAM + 'ChargeJamStoneDungeonPlayLimit'] = function (req) { return edit(function (k) { var l = trials(k).play_limit_state, n = Math.max(1, req.count || 1), p = [pay(k, req.charge_ticket_item_data_id || battle().trialTicket, n)]; l.remaining_play_count += n; return { changed_play_limit_state: l, payments: p }; }); };

  /* Tropical Soda Islands: fog to clear, islands to restore, villages to free from pirates (who come back), a reward ship, sunbeds */
  var SEA = '/ck.game.OceanService/', VILLAGE_OF = null;
  function villageOf(land) { var v = battle().ocean.villages; if (!VILLAGE_OF) { VILLAGE_OF = {}; Object.keys(v).forEach(function (i) { VILLAGE_OF[v[i][0]] = +i; }); } return VILLAGE_OF[land]; }
  function vState(o, id) { return (o.village_states || []).filter(function (s) { return (s.liberated || s.occupied).village_data_id === id; })[0]; }
  function taken(id, again) { return { occupied: { village_data_id: id, stacked_items: {}, last_position: { stage_id: 1, area_id: 1, stage_progress_ratio: 0, land_progress_ratio: 0 }, is_reoccupied: !!again } }; }
  function freeVillages(o) { return o.village_states.filter(function (s) { return s.liberated; }).map(function (s) { return s.liberated.village_data_id; }); }
  function ocean(k, gifts) {
    var B = battle().ocean, o = sub(k, 'ocean'), now = Date.now();
    ['segment_unlock_progresses', 'unlocked_segment_data_ids', 'structure_edit_progresses', 'edited_structure_data_ids', 'opened_treasure_box_data_ids', 'interacted_npc_data_ids', 'village_states', 'village_reoccupations'].forEach(function (n) { sub(o, n, []); });
    if (intOf(o.map_data_id) === undefined) {
      o.map_data_id = { int_value: oneOf(B.maps) }; addAll(o, 'unlocked_segment_data_ids', B.start);
      [1972110012, 1320065212].forEach(function (i) { if (itemCount(k, i) < 10) { var g = give(k, i, 10); if (gifts) gifts.push(g); } });      /* the first island and the first fog cost some, and only the islands give them */
    }
    var beds = sub(o, 'sunbeds'); sub(beds, 'sunbeds', []); sub(beds, 'waiting_cookies', []); if (!o.ongoing_battle_value) o.no_ongoing_battle = {};
    if (!o.production_delivery) o.production_delivery = { waiting: {} };
    o.village_states.forEach(function (s) { var p = (s.occupied || {}).last_position; if (p) { p.stage_id = p.stage_id || 1; p.area_id = p.area_id || 1; } });      /* both count from 1; a battle starting at 0 never loads */
    o.unlocked_segment_data_ids.forEach(function (s) { var id = (B.segments[s] || [])[3]; if (B.villages[id] && !vState(o, id)) o.village_states.push(taken(id)); });
    o.village_reoccupations = o.village_reoccupations.filter(function (r) { if (ms(r.reoccupies_at) > now) return true; var f = freeVillages(o); if (f.length) { var id = f[Math.floor(Math.random() * f.length)]; o.village_states[o.village_states.indexOf(vState(o, id))] = taken(id, true); } return false; });
    while (freeVillages(o).length > o.village_reoccupations.length && o.village_reoccupations.length < B.retake[2]) o.village_reoccupations.push({ reoccupies_at: at(now + B.retake[0] + Math.random() * (B.retake[1] - B.retake[0])) });
    if (o.production_delivery.waiting && freeVillages(o).length) o.production_delivery = { ongoing: { delivers_at: at(now + B.shipMs) } };
    nextBeds(o); return o;
  }
  function nextBeds(o) { var b = o.sunbeds; for (var i = 0; i < battle().ocean.sunbeds && b.waiting_cookies.length; i++) if (!b.sunbeds.some(function (x) { return (x.slot_index || 0) === i; })) { var w = b.waiting_cookies.shift(); b.sunbeds.push({ cookie_data_id: w.cookie_data_id, village_data_id: w.village_data_id, begun_at: nowTime(), slot_index: i }); } }
  function layDown(o, ids, village) { var b = o.sunbeds; (ids || []).forEach(function (c) { if (!b.sunbeds.concat(b.waiting_cookies).some(function (x) { return x.cookie_data_id === c; })) b.waiting_cookies.push({ cookie_data_id: c, village_data_id: village }); }); nextBeds(o); }
  function bedLeft(b) { return ms(b.begun_at) + (battle().ocean.villages[b.village_data_id] || [0, 12e4])[1] - Date.now(); }
  function bed(o, id) { var b = o.sunbeds.sunbeds.filter(function (x) { return x.cookie_data_id === id; })[0]; if (!b) throw fail('that cookie is not resting'); return b; }
  function getUp(o, list) { o.sunbeds.sunbeds = o.sunbeds.sunbeds.filter(function (b) { return list.indexOf(b) < 0; }); nextBeds(o); return o.sunbeds; }
  handlers[SEA + 'InitializeOceanMap'] = handlers[SEA + 'UpdateOcean'] = function () { return edit(function (k) { var gifts = [], r = { updated_ocean: ocean(k, gifts) }; if (gifts.length) r.additional_events = { item_changes: { rewards: gifts } }; return r; }); };
  /* fog and islands work alike: pay, wait, then open; crystals, speed-ups shorten the wait */
  function seaJob(what, list, until, spec, done) {
    var job = function (k, id) { var j = byId(ocean(k)[list], id); if (!j) throw fail('nothing is running there'); return j; };
    var end = function (k, id) { var o = ocean(k), s = spec(id); o[list] = o[list].filter(function (x) { return x.data_id !== id; }); addAll(o, done[0], [id]); did(k, done[1], [], 1); ocean(k); return giveAll(k, s[2]); };
    var key = done[2], res = function (id, more) { more[done[3]] = id; return more; }, prog = function (j, more) { more[done[4]] = j; return more; };
    handlers[SEA + 'Start' + what] = function (req) { return edit(function (k) { var o = ocean(k), id = req[key], s = spec(id); if (!s) throw fail('unknown place'); if (has(o[done[0]], id) || byId(o[list], id)) throw fail('already done'); var p = payAll(k, s[1]), j = { data_id: id }; j[until] = at(Date.now() + s[0]); o[list].push(j); return prog(j, { payments: p }); }); };
    handlers[SEA + 'Finish' + what] = function (req) { return edit(function (k) { var j = job(k, req[key]); if (ms(j[until]) > Date.now() + 2000 && !policy(k, 66)) throw fail('that is not finished yet'); return res(req[key], { rewards: end(k, req[key]) }); }); };
    handlers[SEA + 'InstantComplete' + what] = function (req) { return edit(function (k) { var j = job(k, req[key]), p = hurry(k, ms(j[until]) - Date.now(), req.instant_completion_method); return res(req[key], { payments: p, rewards: end(k, req[key]) }); }); };
    handlers[SEA + 'Accelerate' + what] = function (req) { return edit(function (k) { var j = job(k, req[key]), u = speedUp(k, req.time_reducer_spends); sooner(j[until], u.ms); return prog(j, { payments: u.payments }); }); };
  }
  seaJob('OceanSegmentUnlock', 'segment_unlock_progresses', 'passive_not_applied_unlocks_at', function (id) { return battle().ocean.segments[id]; }, ['unlocked_segment_data_ids', 192, 'segment_data_id', 'unlocked_segment_data_id', 'segment_unlock_progress']);
  seaJob('OceanStructureEdit', 'structure_edit_progresses', 'ends_at', function (id) { var o = battle().ocean.objects[id]; return o && [o[1], o[2], o[3]]; }, ['edited_structure_data_ids', 194, 'structure_data_id', 'edited_structure_data_id', 'structure_edit_progress']);
  function seaFind(method, key, list, res) { handlers[SEA + method] = function (req) { return edit(function (k) { var o = ocean(k), x = battle().ocean.objects[req[key]]; if (!x) throw fail('unknown place'); if (has(o[list], req[key])) throw fail('already received'); o[list].push(req[key]); var r = { rewards: giveAll(k, x[3]) }; r[res] = req[key]; return r; }); }; }
  seaFind('InteractWithOceanNpc', 'npc_data_id', 'interacted_npc_data_ids', 'interacted_npc_data_id'); seaFind('OpenOceanTreasureBox', 'treasure_box_data_id', 'opened_treasure_box_data_ids', 'opened_treasure_box_data_id');
  handlers[SEA + 'StartOceanBattle'] = function (req) { return edit(function (k) {
    var o = ocean(k), id = villageOf(req.land_data_id), v = id && vState(o, id); if (!v) throw fail('unknown village'); var team = fighters(k, req, 5); if (!team.cookie_details.length) throw fail('no team is set');
    if (team.cookie_details.some(function (c) { return o.sunbeds.sunbeds.concat(o.sunbeds.waiting_cookies).some(function (b) { return b.cookie_data_id === c.cookie_data_id; }); })) throw fail('a cookie of that team is resting');
    var b = { id: uuid(), land_data_id: req.land_data_id, random_seed: seed31(), start_position: (v.occupied || {}).last_position || {} }; either(o, 'ongoing_battle', b); begin(k, 'ocean', b.id, team, { village: id }); return { battle_team_index: req.battle_team_index || 0, ongoing_battle: b, team_detail: teamDetail(k, team) }; }); };
  handlers[SEA + 'GetOngoingOceanBattle'] = function (req) { return edit(function (k) { var r = modeRun(k, 'ocean', req.battle_id); return { ongoing_battle: ocean(k).ongoing_battle_value, team_detail: teamDetail(k, r.team) }; }); };
  function freed(k, o, id) { var V = battle().ocean.villages[id], first = addAll(k, 'freed_villages', [id]).length > 0; o.village_states[o.village_states.indexOf(vState(o, id))] = { liberated: { village_data_id: id } }; ocean(k); return { first: first ? giveAll(k, V[2]) : [], other: giveAll(k, V[3]) }; }
  handlers[SEA + 'CompleteOceanBattle'] = function (req) { return edit(function (k) { var run = modeRun(k, 'ocean', req.ocean_battle_id), o = ocean(k); delete k.mode_runs.ocean; either(o, 'ongoing_battle', null); layDown(o, req.died_cookie_data_ids, run.village); var g = freed(k, o, run.village); return { updated_ocean: o, first_clear_rewards: g.first, rewards: g.other.concat(teamGains(k, run.team, 100)) }; }); };
  handlers[SEA + 'FailToCompleteOceanBattle'] = function (req) { return edit(function (k) { var run = modeRun(k, 'ocean', req.ocean_battle_id), o = ocean(k), v = vState(o, run.village); delete k.mode_runs.ocean; either(o, 'ongoing_battle', null); layDown(o, req.died_cookie_data_ids, run.village); if (v.occupied && req.end_position) v.occupied.last_position = req.end_position; return { completed_ocean_battle_id: req.ocean_battle_id, village_state: v, sunbeds: o.sunbeds, rewards: [], battle_reset: false }; }); };
  function sail(k, n, wanted) { var o = ocean(k), l = o.village_states.filter(function (s) { return s.occupied && has(k.freed_villages, s.occupied.village_data_id); }).map(function (s) { return s.occupied.village_data_id; }).filter(function (i) { return !wanted || i === wanted; }).slice(0, n); if (!l.length) throw fail('that village has not been cleared'); return l.map(function (id) { return { rewards: freed(k, o, id).other }; }); }
  handlers[SEA + 'FastForwardOceanBattle'] = function (req) { return edit(function (k) { var r = sail(k, 1, villageOf(req.land_data_id)); return { updated_ocean: k.ocean, rewards_per_play: r, payments: [] }; }); };
  handlers[SEA + 'FastForwardOceanBattlesByVillageOrder'] = function (req) { return edit(function (k) { var r = sail(k, Math.max(1, req.target_village_count || 1)); return { ocean: k.ocean, rewards: r, payments: [] }; }); };
  handlers[SEA + 'UpdateSunbeds'] = function () { return edit(function (k) { return { sunbeds: ocean(k).sunbeds }; }); };
  handlers[SEA + 'FinishSunbeds'] = function (req) { return edit(function (k) { var o = ocean(k), l = o.sunbeds.sunbeds.filter(function (b) { return (!(req.cookie_data_ids || []).length || has(req.cookie_data_ids, b.cookie_data_id)) && bedLeft(b) <= 2000; }); return { sunbeds: getUp(o, l) }; }); };
  handlers[SEA + 'InstantCompleteSunbed'] = function (req) { return edit(function (k) { var o = ocean(k), b = bed(o, req.cookie_data_id), p = hurry(k, bedLeft(b), req.instant_completion_method); return { payments: p, sunbeds: getUp(o, [b]) }; }); };
  handlers[SEA + 'AccelerateSunbed'] = function (req) { return edit(function (k) { var b = bed(ocean(k), req.cookie_data_id), u = speedUp(k, req.time_reducer_spends); b.begun_at = at(ms(b.begun_at) - u.ms); return { sunbed: b, payments: u.payments }; }); };
  /* the ship brings eight hours of what the free villages make */
  function shipload(o) { var sum = {}; freeVillages(o).forEach(function (i) { var v = battle().ocean.villages[i]; if (v[4] > 0) sum[v[4]] = (sum[v[4]] || 0) + Math.round(v[5] * battle().ocean.shipMs / (v[6] || 36e5)); }); return sum; }
  handlers[SEA + 'RefreshOceanVillageProductions'] = function () { return edit(function (k) { var o = ocean(k); return { updated_ocean: o, stacked_items: shipload(o) }; }); };
  handlers[SEA + 'FinishOceanProductionDelivery'] = function () { return edit(function (k) { var o = ocean(k), t = (o.production_delivery.ongoing || {}).delivers_at, load = shipload(o); if (!t || ms(t) > Date.now() + 2000) throw fail('the ship has not arrived yet'); o.production_delivery = { waiting: {} }; ocean(k); return { updated_ocean: o, rewards: giveAll(k, Object.keys(load).map(function (i) { return [+i, load[i]]; })) }; }); };

  /* Trials of the Nether Realm: a run through zones of nodes, a node's place being zone, floor and column in one number. The newest node
   * comes first in the history; `clearable` says that it is done and the way on is open */
  var REALM = '/ck.game.MazeDungeonService/', N = { battle: 1, elite: 2, boss: 3, prize: 4, rest: 5, join: 6, start: 7, rift: 8 };      /* the tables' kinds of nodes */
  function mazeSeason(k) {
    var B = battle().maze, s = running(B.seasons, 3), m = sub(k, 'maze_dungeons'), v = m.season_value; sub(m, 'season_results', []); sub(m, 'relic_history', []);
    if (v && (!s || v.season_data_id !== s[0])) {
      if (v.dungeon_records.length) m.season_results.push({ season_data_id: v.season_data_id, nodes_cleared: k.maze_nodes || 0, is_result_received: false, dungeons: v.dungeon_records.map(function (r) { var f = r.deepest_floor_cleared_record_value; return { dungeon_data_id: r.dungeon_data_id, high_score: r.high_score_record_value ? { long_value: r.high_score_record_value.score } : { no_long: {} }, zone_reached: opt(f && f.zone_order), final_cookie_slot_count: 15 + ((v.acquired_cookie_slot_counts || {})[r.dungeon_data_id] || 0), zone_cleared: opt(f && f.zone_order - 1 || undefined) }; }) });
      m.kept_slots = v.kept_order.map(function (d) { return (v.acquired_cookie_slot_counts || {})[d] || 0; }); delete m.season_value; m.relic_history = []; k.maze_nodes = 0; k.maze_done = {};
    }
    if (!s) { m.no_season = {}; return null; } delete m.no_season;
    if (!m.season_value) { var slots = {}; s[4].forEach(function (d, i) { slots[d] = (m.kept_slots || [])[i] || 0; });
      m.season_value = { season_data_id: s[0], dungeon_records: [], no_ongoing_run: {}, no_ongoing_battle: {}, acquired_cookie_slot_counts: slots, is_season_notified: false, no_last_run_record: {}, kept_order: s[4] };
      Object.keys(B.dungeons).slice(0, 1).forEach(function (d) { var c = B.dungeons[d][2][0]; chargeable(k, c[0]).amount.free = String(data().charge[c[0]][3]); }); }        /* tickets are filled up when a season begins */
    return m.season_value;
  }
  function mazeNow(k) { var v = mazeSeason(k); if (!v) throw fail('no season is running'); return v; }
  function mazeRun(k) { var r = mazeNow(k).ongoing_run_value; if (!r) throw fail('no run is going on'); return r; }
  function spot(zone, floor, col) { return zone << 16 | floor << 8 | col; }
  function zoneLayout(d, zone) { var D1 = battle().maze.dungeons[d], z = battle().maze.zones[D1[1]].filter(function (x) { return x[0] === zone; })[0]; return z && z[1][Math.floor(seeded(D1[6] ^ d ^ zone * 7919)() * z[1].length)]; }
  function kindAt(d, loc) { var p = battle().maze.presets[zoneLayout(d, loc >> 16)], f = p && p[loc >> 8 & 255]; return f && f[loc & 255] || [0, []]; }
  /* the node of a kind on a floor: which monsters, which place to rest, who joins */
  function nodeFor(d, loc, kind, roll) {
    var B = battle().maze, z = (B.pools[B.dungeons[d][1]] || {})[loc >> 16] || {}, p = z[loc >> 8 & 255]; if (!p) return 0;
    if (kind <= N.boss) { var l = [].concat.apply([], p[0].map(function (g) { return B.monsters[g] || []; })).filter(function (m) { return m[1] === kind; }); return l.length ? l[Math.floor(roll * l.length)][0] : 0; }
    if (kind === N.join) { var j = B.join[p[2]] || []; return j.length ? j[Math.floor(roll * j.length)][0] : 0; }
    return kind === N.rest ? p[1] : kind === N.prize ? p[3] : 0;
  }
  var NODES = null;
  function nodeInfo(id) { if (!NODES) { var B = battle().maze; NODES = {}; Object.keys(B.monsters).forEach(function (g) { B.monsters[g].forEach(function (m) { NODES[m[0]] = { kind: m[1], land: m[2], hp: m[4], waves: m[5], ally: B.presetCookies[m[6]] || 0 }; }); }); Object.keys(B.join).forEach(function (g) { B.join[g].forEach(function (j) { NODES[j[0]] = { kind: N.join, ally: j[1] }; }); }); Object.keys(B.recover).forEach(function (i) { NODES[i] = { kind: N.rest, rest: B.recover[i] }; }); Object.keys(B.paradox).forEach(function (i) { NODES[i] = { kind: N.prize, gives: B.paradox[i] }; }); } return NODES[id]; }
  function boundNode(d, loc) { return nodeFor(d, loc, kindAt(d, loc)[0], seeded(battle().maze.dungeons[d][6] ^ d ^ Math.imul(loc, 40503))()); }
  function hereNode(run) { var h = run.node_histories[0]; return nodeInfo(h.paradox_outcome_value || boundNode(run.dungeon_data_id, h.location)); }
  function zoneCount(d) { return battle().maze.zones[battle().maze.dungeons[d][1]].length; }
  function openNode(loc, clear) { return { location: loc, no_paradox_outcome: {}, accumulated_playtime: { millis: '0' }, ongoing_node_status_value: { clearable: !!clear, claimed: !!clear, no_saved_battle_progress: {} }, acquired_relics: [], used_active_relics: [] }; }
  function finishNode(k, run, ms1) {     /* the node is done: points, and the gifts for the first time on this floor and in this zone */
    var v = mazeNow(k), B = battle().maze, h = run.node_histories[0], d = run.dungeon_data_id, D1 = B.dungeons[d], kind = hereNode(run).kind, S1 = B.scores[d], zone = h.location >> 16, floor = h.location >> 8 & 255, done = sub(k, 'maze_done'), out = { floor: [], zone: [] };
    h.ongoing_node_status_value = { clearable: true, claimed: true, no_saved_battle_progress: {} }; k.maze_nodes = (k.maze_nodes || 0) + 1; did(k, 911, [kind], 1);
    if (S1 && D1[5]) add(run, 'in_progress_score', (kind === N.battle ? S1[1] : kind === N.elite ? S1[3] : kind === N.boss ? S1[2] + S1[0] : 0) + (h.paradox_outcome_value ? S1[4] : 0) + (ms1 !== undefined ? Math.max(0, S1[5] - Math.floor(ms1 / 1000)) * S1[6] : 0));
    if (!done[d + ':' + zone + ':' + floor]) { done[d + ':' + zone + ':' + floor] = 1; out.floor = giveAll(k, (((B.pools[D1[1]] || {})[zone] || {})[floor] || [])[7] || []); }
    if (kind === N.boss && !done[d + ':z' + zone]) { done[d + ':z' + zone] = 1; var c = (B.clear[D1[1]] || {})[zone] || [[], 0]; out.zone = giveAll(k, c[0]); v.acquired_cookie_slot_counts[d] = Math.min(D1[4] - D1[3], (v.acquired_cookie_slot_counts[d] || 0) + c[1]); }
    var r = mazeRecord(v, d), f = r.deepest_floor_cleared_record_value; if (!f || spot(zone, floor, 0) > spot(f.zone_order, f.floor_order, 0)) either(r, 'deepest_floor_cleared_record', { zone_order: zone, floor_order: floor, run: slim(run) });
    var list = { 1: 'normal', 2: 'elite', 3: 'boss' }[kind]; if (list) sub(run, 'won_' + list, []).push(h.location);
    return out;
  }
  function slim(run) { return JSON.parse(JSON.stringify(run)); }
  function mazeRecord(v, d) { var r = v.dungeon_records.filter(function (x) { return x.dungeon_data_id === d; })[0]; if (!r) v.dungeon_records.push(r = { dungeon_data_id: d, no_high_score_record: {}, no_deepest_floor_cleared_record: {}, skippable_normal_battle_node_locations: [], skippable_elite_battle_node_locations: [], skippable_boss_battle_node_locations: [] }); return r; }
  function vigour(k, id) { var s = running(battle().maze.seasons, 3), m = 100; s[5].forEach(function (g) { (battle().maze.cookies[g] || []).forEach(function (c) { if (c[0] === id) m = c[1]; }); }); return { cookie_data_id: id, amount: m, max_amount: m }; }
  function join(k, run, id) { if (!run.stamina[id]) run.stamina[id] = vigour(k, id); return run.stamina[id]; }
  function relicOffer(k, run, kind) {
    var B = battle().maze, row = B.drops[kind], s = running(B.seasons, 3); if (!row || Math.random() * 100 >= row[0]) return []; var out = [];
    for (var tries = 0; out.length < row[1] && tries < 200; tries++) { var rar = pick(row[2].map(function (w, i) { return [i + 1, w]; }), 1)[0], type = Math.random() * 100 < row[3] ? 2 : 1, l = Object.keys(B.relics).filter(function (i) { var r = B.relics[i]; return has(s[7], r[0]) && r[1] === rar && r[2] === type && !has(out, +i) && (run.relics.inventory[i] || 0) < r[4]; }); if (l.length) out.push(+l[Math.floor(Math.random() * l.length)]); }
    run.offer_kind = kind; return out;
  }
  handlers[REALM + 'EnterMazeDungeon'] = function () { return edit(function (k) { var v = mazeNow(k), first = !v.is_season_notified; v.is_season_notified = true; return { is_season_notified_now: first, season: v, not_received_season_results: k.maze_dungeons.season_results.filter(function (r) { return !r.is_result_received; }), battle_teams_reset: false, no_finished_run_result: {} }; }); };
  handlers[REALM + 'CheckMazeDungeonSeasonResult'] = function (req) { return edit(function (k) { mazeSeason(k); k.maze_dungeons.season_results.forEach(function (r) { if (has(req.season_data_ids, r.season_data_id)) r.is_result_received = true; }); return { season_data_ids: req.season_data_ids || [] }; }); };
  handlers[REALM + 'GetMazeDungeonMap'] = function (req) { return edit(function () {
    var d = req.dungeon_data_id, D1 = battle().maze.dungeons[d]; if (!D1) throw fail('unknown dungeon'); var a = intOf(req.zone_from) || 1, b = Math.min(zoneCount(d), intOf(req.zone_until) || zoneCount(d)), nodes = {}, lay = {};
    for (var z = a; z <= b; z++) { lay[z] = zoneLayout(d, z); var p = battle().maze.presets[lay[z]]; Object.keys(p).forEach(function (f) { p[f].forEach(function (n, c) { var loc = spot(z, +f, c); if (n[0]) nodes[loc] = n[0] === N.start ? { start: {} } : n[0] === N.rift ? { paradox: {} } : { predetermined: { node_data_id: boundNode(d, loc) } }; }); }); }
    return { dungeon_data_id: d, node_bindings: nodes, zone_layouts: lay }; }); };
  handlers[REALM + 'GetOngoingMazeDungeonRun'] = function () { return edit(function (k) { var v = mazeNow(k), r = { season_data_id: v.season_data_id }; either(r, 'ongoing_run', v.ongoing_run_value); return r; }); };
  handlers[REALM + 'StartMazeDungeon'] = function (req) { return edit(function (k) {
    var B = battle().maze, v = mazeNow(k), s = running(B.seasons, 3), d = req.dungeon_data_id, D1 = B.dungeons[d], who = req.selected_cookie_data_ids || []; if (!D1 || !has(s[4], d)) throw fail('unknown dungeon'); if (Date.now() >= s[2]) throw fail('this season is over'); if (v.ongoing_run_value) throw fail('a run is already going on'); if (!who.length) throw fail('no team is set');
    var slots = Math.min(D1[4], D1[3] + (v.acquired_cookie_slot_counts[d] || 0)); if (who.length > slots) throw fail('there are no more slots'); var p = payAll(k, D1[2]);
    var run = { dungeon_data_id: d, started_at: nowTime(), finished_at: { no_time_value: {} }, stamina: {}, cookie_slot_count: slots, node_histories: [openNode(spot(1, 0, startColumn(d, 1)), true)], in_progress_score: '0', relics: { inventory: {}, active_relics_in_effect: [], relic_choices: [], free_rerolls_remaining: B.freeRerolls, paid_rerolls_used: 0 }, accumulated_rewards: [], cookie_damage: {} };
    who.forEach(function (c) { join(k, run, c); }); either(v, 'ongoing_run', run); did(k, 914, [D1[0]], 1); return { payments: p, season_data_id: v.season_data_id, dungeon_data_id: d, dungeon_record: mazeRecord(v, d), ongoing_run: run, added_relics_in_history: [] }; }); };
  function startColumn(d, zone) { var f = battle().maze.presets[zoneLayout(d, zone)][0]; for (var i = 0; i < f.length; i++) if (f[i][0] === N.start) return i; return 0; }
  handlers[REALM + 'AdvanceMazeDungeonNode'] = function (req) { return edit(function (k) {
    var v = mazeNow(k), run = mazeRun(k), d = run.dungeon_data_id, h = run.node_histories[0], loc = req.location || 0, zone = h.location >> 16; if (!(h.ongoing_node_status_value || {}).clearable) throw fail('that node is not finished yet');
    var next = kindAt(d, h.location)[0] === N.boss ? spot(zone + 1, 0, startColumn(d, zone + 1 > zoneCount(d) ? zone : zone + 1)) : 0, step = loc >> 16 === zone && (loc >> 8 & 255) === (h.location >> 8 & 255) + 1 && has(kindAt(d, h.location)[1], loc & 255);
    if (next ? loc !== next || zone >= zoneCount(d) : !step) throw fail('there is no way to that node'); either(h, 'ongoing_node_status', null); var kind = kindAt(d, loc)[0], n = openNode(loc, kind === N.start), out = { floor: [] };
    if (kind === N.rift) { var chosen = req.paradox_outcome_node_type_value, map = { 1: 1, 2: 2, 5: 4, 6: 5, 7: 6 }, r = run.relics, want = chosen !== undefined && map[chosen], may = [1, 2, 4, 5, 6].filter(function (x) { return nodeFor(d, loc, x, 0); }), key;
      if (want) { key = Object.keys(r.inventory).filter(function (i) { var y = battle().maze.relics[i]; return y && y[3] === 3 && has(y[5], want); })[0]; if (key) spend(r, key); else want = 0; }
      delete n.no_paradox_outcome; n.paradox_outcome_value = nodeFor(d, loc, want && has(may, want) ? want : may[Math.floor(Math.random() * may.length)], Math.random()); }
    run.node_histories.unshift(n); return { season_data_id: v.season_data_id, dungeon_data_id: d, node_history: n, floor_first_clear_rewards: out.floor, in_progress_score: run.in_progress_score, relics: run.relics }; }); };
  function spend(r, id) { if (!(r.inventory[id] > 0)) throw fail('not enough of that relic'); if (!--r.inventory[id]) delete r.inventory[id]; }
  handlers[REALM + 'StartMazeDungeonBattle'] = function (req) { return edit(function (k) {
    var v = mazeNow(k), run = mazeRun(k), n = hereNode(run), h = run.node_histories[0], st = h.ongoing_node_status_value || {}; if (!n || n.kind > N.boss || st.clearable) throw fail('there is no battle here'); var team = fighters(k, req, 38), old = (st.saved_battle_progress_value || {});
    if (team.cookie_details.some(function (c) { return !((run.stamina[c.cookie_data_id] || {}).amount > 0); })) throw fail('a cookie of that team has no activity left');
    var passive = Object.keys(run.relics.inventory).map(Number).filter(function (i) { return battle().maze.relics[i][2] === 2; });
    var b = { battle_id: uuid(), dungeon_data_id: run.dungeon_data_id, node_data_id: h.paradox_outcome_value || boundNode(run.dungeon_data_id, h.location), land_data_id: n.land, start_wave_number: ((old.cleared_wave || {}).wave_count || 0) + 1, remaining_hp_opt: old.remaining_hp ? { double_value: old.remaining_hp.remaining_hp } : { no_double: {} }, random_seed: seed31(), relics_in_effect: run.relics.active_relics_in_effect.concat(passive) };
    either(v, 'ongoing_battle', b); begin(k, 'maze', b.battle_id, team); return { ongoing_battle: b, team_detail: teamDetail(k, team), relics: run.relics }; }); };
  handlers[REALM + 'GetOngoingMazeDungeonBattle'] = function (req) { return edit(function (k) { var r = modeRun(k, 'maze', req.battle_id); return { ongoing_battle: mazeNow(k).ongoing_battle_value, team_detail: teamDetail(k, r.team) }; }); };
  handlers[REALM + 'CompleteMazeDungeonBattle'] = function (req) { return edit(function (k) {
    var B = battle().maze, fight = modeRun(k, 'maze', req.battle_id), v = mazeNow(k), run = mazeRun(k), d = run.dungeon_data_id, h = run.node_histories[0], n = hereNode(run), D1 = B.dungeons[d], time = secs(req.battle_report), from = Math.max(0, ((v.ongoing_battle_value || {}).start_wave_number || 1) - 1), tired = {}, gone = { floor: [], zone: [] }, got = [], ally = null;
    delete k.mode_runs.maze; either(v, 'ongoing_battle', null); add(h.accumulated_playtime, 'millis', time); if (!run.stamina) run.stamina = {};
    var z = B.zones[D1[1]].filter(function (x) { return x[0] === h.location >> 16; })[0], c = (B.stamina[z[2]] || {})[n.kind] || [12, 14, 90, 15, 1, 1], waves = Math.max(0, (req.final_wave_count || 0) - from), cost = Math.min(c[1], c[0] + Math.max(0, waves - 1) * c[5] + Math.floor(Math.max(0, time / 1000 - c[2] * Math.max(1, waves)) / c[3]) * c[4]);
    if (!req.is_restoration) fight.team.cookie_details.forEach(function (x) { var s = run.stamina[x.cookie_data_id]; if (s) { s.amount = Math.max(0, s.amount - cost); tired[x.cookie_data_id] = s; } });
    damage(req.battle_report, run);
    var used = run.relics.active_relics_in_effect; h.used_active_relics = h.used_active_relics.concat(used); run.relics.active_relics_in_effect = [];
    if (req.is_clear) {
      var p = B.pools[D1[1]][h.location >> 16][h.location >> 8 & 255]; got = giveAll(k, p[3 + n.kind]); gone = finishNode(k, run, time); if (n.ally) ally = join(k, run, n.ally);
      if (n.kind === N.boss) run.relics.free_rerolls_remaining += B.bossRerolls; run.relics.relic_choices = relicOffer(k, run, n.kind); run.accumulated_rewards = run.accumulated_rewards.concat(got);
    } else h.ongoing_node_status_value = { clearable: false, claimed: false, saved_battle_progress_value: n.hp ? { remaining_hp: { remaining_hp: (req.remaining_hp_opt || {}).double_value === undefined ? 1 : req.remaining_hp_opt.double_value } } : { cleared_wave: { wave_count: Math.max(from, req.final_wave_count || 0) } } };
    var r = { drained_cookies_stamina: tired, rewards: got, zone_first_clear_rewards: gone.zone, floor_first_clear_rewards: gone.floor, in_progress_score: run.in_progress_score, node_history: h, relics: run.relics, accumulated_rewards: run.accumulated_rewards, cookie_damage: run.cookie_damage }; either(r, 'joined_cookie_stamina', ally); return r; }); };
  function damage(report, run) { var l = (report || {}).cookie_reports || {}; (Array.isArray(l) ? l.map(function (e) { return [e.key, e.value]; }) : Object.keys(l).map(function (i) { return [i, l[i]]; })).forEach(function (e) { add(run.cookie_damage, e[0], Number((e[1] || {}).attack || (e[1] || {}).damage || 0)); }); }
  function quietNode(k, kind) { var run = mazeRun(k), n = hereNode(run), st = run.node_histories[0].ongoing_node_status_value; if (!n || n.kind !== kind || !st || st.clearable) throw fail('there is nothing of the kind here'); return { run: run, n: n, res: function (more) { var v = mazeNow(k), g = finishNode(k, run); more.season_data_id = v.season_data_id; more.dungeon_data_id = run.dungeon_data_id; more.floor_first_clear_rewards = g.floor; more.node_history = run.node_histories[0]; more.in_progress_score = run.in_progress_score; return more; } }; }
  handlers[REALM + 'ClaimMazeDungeonRewards'] = function () { return edit(function (k) { var q = quietNode(k, N.prize), g = giveAll(k, q.n.gives); q.run.accumulated_rewards = q.run.accumulated_rewards.concat(g); return q.res({ rewards: g }); }); };
  handlers[REALM + 'JoinMazeDungeonCookie'] = function () { return edit(function (k) { var q = quietNode(k, N.join); return q.res({ joined_cookie_stamina: join(k, q.run, q.n.ally) }); }); };
  handlers[REALM + 'RecoverMazeDungeonCookies'] = function (req) { return edit(function (k) {
    var q = quietNode(k, N.rest), t = req.target || {}, all = !t.recover_selected, ids = all ? Object.keys(q.run.stamina) : t.recover_selected.cookie_data_ids || [], out = {}; if (!all && ids.length > q.n.rest[0]) throw fail('no more cookies can rest here');
    ids.forEach(function (i) { var s = q.run.stamina[i]; if (s) { s.amount = Math.min(s.max_amount, s.amount + q.n.rest[all ? 2 : 1]); out[i] = s; } }); return q.res({ recovered_stamina: out }); }); };
  handlers[REALM + 'ChooseMazeDungeonRelic'] = function (req) { return edit(function (k) {
    var run = mazeRun(k), r = run.relics, id = req.relic_data_id || 0, B = battle().maze, h = run.node_histories[0], add1 = function (i) { r.inventory[i] = (r.inventory[i] || 0) + 1; h.acquired_relics.push(i); return addAll(k.maze_dungeons, 'relic_history', [i]); }; if (id && !has(r.relic_choices, id)) throw fail('unknown relic');
    var fresh = id ? add1(id) : []; r.relic_choices = []; return { chosen_relic_data_id: id, relics: r, added_relics_in_history: fresh }; }); };
  handlers[REALM + 'RerollMazeDungeonRelicChoices'] = function () { return edit(function (k) { var B = battle().maze, run = mazeRun(k), r = run.relics, p = []; if (!r.relic_choices.length) throw fail('there is nothing to choose'); if (r.free_rerolls_remaining > 0) r.free_rerolls_remaining--; else { var c = B.reroll[r.paid_rerolls_used]; if (!c) throw fail('no more shuffles'); p = payAll(k, [c]); r.paid_rerolls_used++; }
    var kind = run.offer_kind, l = []; for (var i = 0; i < 100 && !l.length; i++) l = relicOffer(k, run, kind); if (l.length) r.relic_choices = l; return { relics: r, payments: p }; }); };
  handlers[REALM + 'UseMazeDungeonRelic'] = function (req) { return edit(function (k) { var r = mazeRun(k).relics, id = req.relic_data_id, x = battle().maze.relics[id]; if (!x || x[2] !== 1) throw fail('unknown relic'); spend(r, id); r.active_relics_in_effect.push(x[3] === 4 && x[5].length ? x[5][Math.floor(Math.random() * x[5].length)] : id); did(k, 945, [], 1); return { relics: r }; }); };
  handlers[REALM + 'FinishMazeDungeonRun'] = function () { return edit(function (k) {
    var v = mazeNow(k), run = mazeRun(k), d = run.dungeon_data_id, r = mazeRecord(v, d), old = (r.high_score_record_value || {}).score, score = run.in_progress_score, before = old === undefined ? { no_long: {} } : { long_value: old }; run.finished_at = { time_value: nowTime() };
    var unplayed = run.node_histories.length < 2, won1 = (run.won_normal || []).length + (run.won_elite || []).length + (run.won_boss || []).length, had = r.skippable_normal_battle_node_locations.length + r.skippable_elite_battle_node_locations.length + r.skippable_boss_battle_node_locations.length;
    if (won1 && won1 >= had) ['normal', 'elite', 'boss'].forEach(function (n) { r['skippable_' + n + '_battle_node_locations'] = run['won_' + n] || []; });
    var last = slim(run); if (battle().maze.dungeons[d][5] && (old === undefined || Number(score) > Number(old))) either(r, 'high_score_record', { score: score, run: last });
    either(v, 'last_run_record', { run: last, final_score: score, previous_high_score: before }); either(v, 'ongoing_run', null); either(v, 'ongoing_battle', null); delete sub(k, 'mode_runs').maze;
    var out = { result: { season_data_id: v.season_data_id, dungeon_data_id: d, finished_run: last, final_score: score, rewards: run.accumulated_rewards, previous_high_score: before } };; if (unplayed) out.additional_events = { item_changes: { rewards: giveAll(k, battle().maze.dungeons[d][2]) } };      /* no node was played: the ticket comes back */
    return out; }); };
  handlers[REALM + 'FastForwardMazeDungeon'] = function (req) { return edit(function (k) {
    var B = battle().maze, v = mazeNow(k), d = req.dungeon_data_id, D1 = B.dungeons[d], r = mazeRecord(v, d), n = Math.max(1, req.play_count || 1), list = [], per = []; [['normal', 4], ['elite', 5], ['boss', 6]].forEach(function (x) { r['skippable_' + x[0] + '_battle_node_locations'].forEach(function (l) { list = list.concat(((B.pools[D1[1]][l >> 16] || {})[l >> 8 & 255] || [])[x[1]] || []); }); });
    if (!list.length) throw fail('that dungeon has not been cleared'); var p = payAll(k, times(D1[2], n)); for (var i = 0; i < n; i++) per.push({ rewards: giveAll(k, list) }); did(k, 914, [D1[0]], n); return { payments: p, rewards_per_play: per }; }); };
  handlers[REALM + 'GetMazeDungeonRanking'] = function () { return edit(function (k) { var b = 0; mazeNow(k).dungeon_records.forEach(function (r) { b = Math.max(b, Number((r.high_score_record_value || {}).score || 0)); }); var m = b && { user_summary: me(k), rank: 1, ratio: 0, score: String(b) }; return { my_record: m ? { rank_record_value: m } : { no_rank_record_value: {} }, top_records: m ? [m] : [] }; }); };
  /* ---- the Mine. Cards found on ventures open veins, monsters and fossils. What a venture or a vein yields is counted the way the game
   * counts it on screen: per Cookie, in steps of 10 seconds, until its HP runs out (UserDataType.MineOngoing...TeamStateCalcResult). */
  var MINE = '/ck.game.MineService/', FINDS = { 23: 'GetExtraMineExploreItemCard_RewardId', 24: 'GetExtraMineWagonUpgradeCard_RewardId', 25: 'GetExtraMineHealCard_RewardId', 26: 'GetExtraMineBattleCard_RewardId' };
  function mine(k) {
    var B = battle().mine, m = sub(k, 'mine'), now = Date.now(), c = sub(m, 'cards'), l = sub(m, 'cookies', []), known = {}; sub(c, 'unique_cards', []); sub(c, 'vanilla_cards'); sub(sub(m, 'wagon'), 'upgrade_levels');
    sub(m, 'ongoing_minings', []); sub(m, 'rapid_recover_slots', []); sub(m, 'cleared_battle_card_data_ids', []); sub(m, 'cleared_action_rpg_card_data_ids', []); if (!m.max_floors_completed) m.max_floors_completed = 0;
    [0, 1, 2, 3, 4, 5].forEach(function (i) { if (!m.wagon.upgrade_levels[i]) m.wagon.upgrade_levels[i] = 0; });
    [['ongoing_exploration', 1], ['ongoing_battle', 1], ['ongoing_action_rpg', 1]].forEach(function (n) { if (m[n[0] + '_value']) delete m['no_' + n[0]]; else m['no_' + n[0]] = {}; });
    var fight = (m.ongoing_battle_value || m.ongoing_action_rpg_value || {}).card_id;
    c.unique_cards = c.unique_cards.filter(function (x) { var d = B.cards[x.card_data_id]; return d && (x.id === fight || ms(x.created_at) + d[1] > now); });
    l.forEach(function (x) { known[x.cookie_data_id] = 1; }); k.cookies.acquired.forEach(function (x) { if (!known[x.data_id]) l.push({ cookie_data_id: x.data_id, hp: B.set.CookieMaxHp, recover_starts_at: { no_time_value: {} } }); });
    if (!m.lobby_activated_cookie_data_ids || !m.lobby_activated_cookie_data_ids.length) m.lobby_activated_cookie_data_ids = l.slice(0, 12).map(function (x) { return x.cookie_data_id; });
    m.rapid_recover_slots = m.rapid_recover_slots.filter(function (s) { var x = miner(m, s.cookie_data_id); if (hpOf(m, x) < B.set.CookieMaxHp) return true; rest(m, x, B.set.CookieMaxHp); return false; });
    l.forEach(function (x) { if (hpOf(m, x) >= B.set.CookieMaxHp && x.hp < B.set.CookieMaxHp) rest(m, x, B.set.CookieMaxHp); });
    return m;
  }
  function miner(m, id) { var x = m.cookies.filter(function (c) { return c.cookie_data_id === id; })[0]; if (!x) throw fail('that Cookie is not in the mine'); return x; }
  function digs(m, id) { var on = m.ongoing_exploration_value; return (on && has(on.cookie_data_ids, id)) || m.ongoing_minings.some(function (o) { return has(o.cookie_data_ids, id); }); }
  function hpOf(m, x) {
    var s = battle().mine.set, q = m.rapid_recover_slots.filter(function (r) { return r.cookie_data_id === x.cookie_data_id; })[0], t = q ? ms(q.starts_at) : ms((x.recover_starts_at || {}).time_value);
    if (!t) return x.hp; return Math.min(s.CookieMaxHp, x.hp + Math.floor(Math.max(0, Date.now() - t) / (s.RecoverUnitTime * 1000)) * (q ? s.RapidRecoverUnitHp : s.RecoverUnitHp));
  }
  function rest(m, x, hp) { x.hp = Math.max(0, Math.min(battle().mine.set.CookieMaxHp, Math.round(hp))); x.recover_starts_at = x.hp < battle().mine.set.CookieMaxHp && !digs(m, x.cookie_data_id) ? { time_value: nowTime() } : { no_time_value: {} }; return x; }
  function copyOf(x) { return JSON.parse(JSON.stringify(x)); }
  function traitsOf(id) { var B = battle().mine, l = Object.keys(B.traits).filter(function (t) { return has(B.traits[t][1], id); }).map(Number), r = B.roles[(battle().cookies[id] || [])[0]]; if (r) l.push(r); return l; }
  function teamSkills(ids) { var l = []; ids.forEach(function (id) { traitsOf(id).forEach(function (t) { var a = (battle().mine.traits[t] || [])[0]; if (a && !has(l, a)) l.push(a); }); }); return l; }
  function effects(list) { return [].concat.apply([], list.map(function (a) { return battle().mine.abilities[a] || []; })); }
  function total(fx, kind) { return fx.reduce(function (n, e) { return n + (e[0] === kind ? e[3] : 0); }, 0); }
  function ceil1(x) { return Math.ceil(x); }
  /* one Cookie's points and HP for each step; `kinds`: [more points, fewer points, more HP, less HP, speed] as numbers of effects */
  function pace(m, id, hp, fx, kinds, group, point, cost, low, less) {
    var s = battle().mine.set, own = traitsOf(id), p = hp < Math.ceil(s.CookieMaxHp * low) ? point * (1 - less) : point, h = cost, unit = 1;
    fx.forEach(function (e) {
      if (e[2] && !has(own, e[2])) return; if (e[1] && e[1] !== group) return; var v = Math.max(0, e[3]);
      if (has(kinds[0], e[0])) p *= 1 + v; else if (has(kinds[1], e[0])) p *= 1 - v; else if (has(kinds[2], e[0])) h *= 1 + v; else if (has(kinds[3], e[0])) h *= 1 - v; else if (has(kinds[4], e[0])) unit /= 1 + v;
    });
    return [p / unit, h / unit];
  }
  function venture(m, on, till) {      /* {floor, points, hp, done: floors cleared, whole} */
    var B = battle().mine, s = B.set, fx = effects(on.applied_ability_data_ids || []), all = B.routes[on.explore_route_type_data_id][0], full = Math.floor(all / (1 + total(fx, 21)) / (s.MineExploreTotalTimeRoundDownUnitTime * 1000)) * s.MineExploreTotalTimeRoundDownUnitTime * 1000;
    var start = Math.max(1, total(fx, 22)), shield = total(fx, 18), sure = total(fx, 19), hp = {}, base = {}, spent = Math.max(0, Math.min(full, till - ms(on.starts_at))), steps = Math.floor(spent / (s.ExploreUnitTime * 1000)), out = { floor: 0, points: 0, hp: hp, done: [], full: full, whole: till - ms(on.starts_at) >= full, more: total(fx, 17), fx: fx };
    on.cookie_data_ids.forEach(function (id) { hp[id] = miner(m, id).hp; base[id] = pace(m, id, hp[id], fx, [[1], [2], [7], [8], [13]], 0, s.ExploreUnitPoint, s.ExploreUnitConsumeHp, s.CookieHpUnderRatioForExploreDebuff, s.DecreasedExplorePointRatioByExploreDebuff); });
    for (var f = start; f <= B.floors.length; f++) {
      var F = B.floors[f - 1], team = on.cookie_data_ids.map(function (id) { return [id, ceil1(base[id][0] * (f > sure ? 1 - F[2] : 1)), Math.max(1, ceil1(base[id][1] * (f > shield ? 1 + F[3] : 1)))]; });
      var got = function (n) { return team.reduce(function (t, c) { return hp[c[0]] > 0 ? t + c[1] * Math.min(n, Math.ceil(hp[c[0]] / c[2])) : t; }, 0); }, can = steps > 0 && got(steps) >= F[0], use = steps;
      if (can) { var lo = 0; while (lo + 1 < use) { var mid = (lo + use) >> 1; if (got(mid) >= F[0]) use = mid; else lo = mid; } }
      out.floor = f; out.points = Math.min(F[0], got(use)); team.forEach(function (c) { if (hp[c[0]] > 0) hp[c[0]] = Math.max(0, hp[c[0]] - c[2] * Math.min(use, Math.ceil(hp[c[0]] / c[2]))); });
      steps -= use; if (!can) break; out.done.push(f);
    }
    return out;
  }
  function dig(m, o, till) {      /* {points, hp, whole, full} */
    var B = battle().mine, s = B.set, c = B.cards[o.mining_card_data_id], full = c[4], spent = Math.max(0, Math.min(full, till - ms(o.starts_at))), steps = Math.floor(spent / (s.MiningUnitTime * 1000)), out = { points: 0, hp: {}, full: full, whole: till - ms(o.starts_at) >= full }, fx = effects(o.applied_ability_data_ids || []);
    o.cookie_data_ids.forEach(function (id) {
      var hp = miner(m, id).hp, p = pace(m, id, hp, fx, [[3, 5], [4, 6], [9, 11], [10, 12], [14, 15]], c[2], s.MiningUnitPoint, s.MiningUnitConsumeHp, s.CookieHpUnderRatioForMiningDebuff, s.DecreasedMiningPointRatioByMiningDebuff), cost = Math.max(1, ceil1(p[1])), n = Math.min(steps, Math.ceil(hp / cost));
      out.points += ceil1(p[0]) * n; out.hp[id] = Math.max(0, hp - cost * n);
    }); return out;
  }
  function backHome(m, ids, hp) { var before = {}; ids.forEach(function (id) { before[id] = miner(m, id).hp; }); return { statuses: ids.map(function (id) { return copyOf(rest(m, miner(m, id), hp[id])); }), before: before }; }
  function readyTeam(m, ids, most) {
    if (!ids || !ids.length || ids.length > most) throw fail('that many Cookies cannot go'); return ids.map(function (id, i) {
      var x = miner(m, id), hp = hpOf(m, x); if (digs(m, id) || ids.indexOf(id) !== i) throw fail('that Cookie is busy'); if (hp <= 0) throw fail('that Cookie is too tired');
      m.rapid_recover_slots = m.rapid_recover_slots.filter(function (s) { return s.cookie_data_id !== id; }); x.hp = hp; x.recover_starts_at = { no_time_value: {} }; return x; });
  }
  function cardOf(k, m, id, kind) { var c = m.cards.unique_cards.filter(function (x) { return x.id === id; })[0]; if (!c || battle().mine.cards[c.card_data_id][0] !== kind) throw fail('there is no such card'); return c; }
  function useCard(m, id) { m.cards.unique_cards = m.cards.unique_cards.filter(function (c) { return c.id !== id; }); return { unique_mine_card: { id: id } }; }
  function goodsOnly(list, by) { return list.map(function (r) { return isPool(r[0]) || isCard(r[0]) ? r : [r[0], Math.floor(r[1] * (1 + by) + 1e-6)]; }); }
  handlers[MINE + 'EnterMine'] = function () { return edit(function (k) { return { mine: mine(k) }; }); };
  handlers[MINE + 'ModifyActiveCookiesForMineLobby'] = function (req) { return edit(function (k) {
    var m = mine(k), s = battle().mine.set, l = m.lobby_activated_cookie_data_ids.filter(function (i) { return !has(req.removed_cookie_data_ids, i); }); (req.added_cookie_data_ids || []).forEach(function (i) { miner(m, i); if (!has(l, i)) l.push(i); });
    if (l.length > s.MineAppearableCookieMaximumCount) throw fail('no more Cookies fit in the mine'); if (l.length < Math.min(s.MineAppearableCookieMinimumCount, m.cookies.length)) throw fail('some Cookies have to stay'); m.lobby_activated_cookie_data_ids = l; return {}; }); };
  handlers[MINE + 'ModifyRapidRecoveringCookies'] = function (req) { return edit(function (k) {
    var m = mine(k), s = battle().mine.set, out = req.removed_cookie_data_ids || [], add_ = (req.added_cookie_data_ids || []).filter(function (i) { return !m.rapid_recover_slots.some(function (q) { return q.cookie_data_id === i; }); }), said = [];
    out.forEach(function (i) { var x = miner(m, i), hp = hpOf(m, x); m.rapid_recover_slots = m.rapid_recover_slots.filter(function (q) { return q.cookie_data_id !== i; }); said.push(rest(m, x, hp)); });
    if (m.rapid_recover_slots.length + add_.length > s.RapidRecoverSlotCount) throw fail('all beds are taken');
    var fresh = add_.map(function (i) { var x = miner(m, i), hp = hpOf(m, x); if (digs(m, i)) throw fail('that Cookie is busy'); x.hp = hp; x.recover_starts_at = { no_time_value: {} }; said.push(x); var q = { cookie_data_id: i, starts_at: nowTime() }; m.rapid_recover_slots.push(q); return q; });
    return { added_cookie_slots: fresh, removed_cookie_data_ids: out, cookie_statuses: said }; }); };
  /* sooner back at full HP: time savers and Crystals */
  function recovering(k, id) { var m = mine(k), x = miner(m, id), hp = hpOf(m, x), s = battle().mine.set, q = m.rapid_recover_slots.some(function (r) { return r.cookie_data_id === id; }); if (digs(m, id) || hp >= s.CookieMaxHp) throw fail('that Cookie is not resting'); return { m: m, x: x, hp: hp, rate: q ? s.RapidRecoverUnitHp : s.RecoverUnitHp, quick: q }; }
  function wake_(o, hp) { var id = o.x.cookie_data_id, full = battle().mine.set.CookieMaxHp; if (o.quick && hp < full) { o.x.hp = hp; o.m.rapid_recover_slots.forEach(function (r) { if (r.cookie_data_id === id) r.starts_at = nowTime(); }); return o.x; } o.m.rapid_recover_slots = o.m.rapid_recover_slots.filter(function (r) { return r.cookie_data_id !== id; }); return rest(o.m, o.x, hp); }
  handlers[MINE + 'AccelerateMineCookieRecovering'] = function (req) { return edit(function (k) { var o = recovering(k, req.cookie_data_id), u = speedUp(k, req.time_reducer_spends); return { cookie_statuses: wake_(o, o.hp + Math.floor(u.ms / 1e4) * o.rate), payments: u.payments }; }); };
  handlers[MINE + 'InstantCompleteMineCookieRecovering'] = function (req) { return edit(function (k) { var o = recovering(k, req.cookie_data_id), full = battle().mine.set.CookieMaxHp, p = hurry(k, Math.ceil((full - o.hp) / o.rate) * 1e4, req.instant_completion_method); return { cookie_statuses: wake_(o, full), payments: p }; }); };
  handlers[MINE + 'HealMineCookie'] = function (req) { return edit(function (k) {
    var m = mine(k), x = miner(m, req.cookie_data_id), hp = hpOf(m, x), l = pairs(req.heal_card_data_ids).filter(function (c) { return c[1] > 0; }); if (digs(m, x.cookie_data_id)) throw fail('that Cookie is busy');
    l.forEach(function (c) { var d = battle().mine.cards[c[0]]; if (!d || d[0] !== 5) throw fail('that cannot be eaten'); hp += d[2] * c[1]; }); var p = payAll(k, l), q = m.rapid_recover_slots.some(function (r) { return r.cookie_data_id === x.cookie_data_id; });
    return { payments: p, cookie_status: wake_({ m: m, x: x, quick: q }, Math.min(hp, battle().mine.set.CookieMaxHp)) }; }); };
  handlers[MINE + 'UpgradeMineWagon'] = function (req) { return edit(function (k) {
    var B = battle().mine, m = mine(k), part = Number(req.category || 0), steps = B.wagon[part + 1], lv = m.wagon.upgrade_levels, to = lv[part] + Math.max(1, req.level_delta || 1), card = Object.keys(B.cards).filter(function (i) { return B.cards[i][0] === 4 && B.cards[i][2] === part + 1; })[0]; if (!steps || to > steps.length) throw fail('that part cannot get any better');
    var p = pay(k, +card, steps.slice(lv[part], to).reduce(function (n, s) { return n + s[0]; }, 0)); lv[part] = to; return { category: part, level: to, payments: [p] }; }); };
  handlers[MINE + 'StartExploringMine'] = function (req) { return edit(function (k) {
    var B = battle().mine, m = mine(k), ids = req.cookie_data_ids || [], tools = {}, board = {}; if (m.ongoing_exploration_value) throw fail('a venture is already on its way'); if (!B.routes[req.explore_route_type_data_id]) throw fail('unknown route');
    (req.item_placements || []).forEach(function (t) {      /* every tool has its place in the cart */
      var d = B.cards[t.card_data_id], g = d && d[0] === 3 && d[3], at_ = t.top_left_offset || {}, turns = Number(t.rotation || 0) & 3; if (!g) throw fail('that is no tool'); tools[t.card_data_id] = (tools[t.card_data_id] || 0) + 1;
      while (turns--) g = g[0].map(function (_, x) { return g.map(function (row) { return row[x]; }).reverse(); });
      g.forEach(function (row, y) { row.forEach(function (on, x) { if (!on) return; var X = (at_.x || 0) + x, Y = (at_.y || 0) + y; if (board[X + ',' + Y]) throw fail('two tools are in the same place'); board[X + ',' + Y] = 1; }); }); });
    if (Object.keys(board).length > B.set.ExploreItemSlotColumnsCount * B.set.ExploreItemSlotRowsCount) throw fail('the cart is too full');
    var team = readyTeam(m, ids, B.set.ExploreEnterCookieMaxCount), p = payAll(k, pairs(tools)), l = teamSkills(ids); (req.item_placements || []).forEach(function (t) { l.push(B.cards[t.card_data_id][2]); }); pairs(m.wagon.upgrade_levels).forEach(function (w) { if (w[1]) l.push(B.wagon[w[0] + 1][w[1] - 1][1]); });
    var used = (req.item_placements || []).length; if (used) { did(k, 649, [-1], used); pairs(tools).forEach(function (t) { did(k, 649, [t[0]], 0); }); did(k, 650, [used], 1); }
    m.ongoing_exploration_value = { explore_route_type_data_id: req.explore_route_type_data_id, cookie_data_ids: ids, item_placements: req.item_placements || [], starts_at: nowTime(), applied_ability_data_ids: l }; delete m.no_ongoing_exploration;
    return { payments: p, cookie_statuses: team, ongoing_exploration: m.ongoing_exploration_value }; }); };
  function onVenture(m) { if (!m.ongoing_exploration_value) throw fail('no venture is on its way'); return m.ongoing_exploration_value; }
  function returned(k, m, whole) {
    var B = battle().mine, on = onVenture(m), r = venture(m, on, whole ? 1e15 : Date.now()), prizes = [], extra = []; delete m.ongoing_exploration_value; m.no_ongoing_exploration = {};
    var home = backHome(m, on.cookie_data_ids, r.hp), last = r.done.length ? r.done[r.done.length - 1] : 0; r.done.forEach(function (f) { prizes = prizes.concat(goodsOnly(B.floors[f - 1][1], r.more)); });
    if (r.whole) { extra = B.routes[on.explore_route_type_data_id][1].slice(); Object.keys(FINDS).forEach(function (e) { var n = Math.round(total(r.fx, +e)); if (n) extra.push([B.set[FINDS[e]], n]); }); }
    m.max_floors_completed = Math.max(m.max_floors_completed, last);
    var merged = {}; prizes = prizes.filter(function (p) { if (merged[p[0]]) { merged[p[0]][1] += p[1]; return false; } merged[p[0]] = p = p; return true; });
    var out = { cookie_statuses: home.statuses, cookie_prev_hps: home.before, rewards: giveAll(k, prizes), completion_rewards: giveAll(k, extra), max_floors_completed: m.max_floors_completed, server_result: { server_last_floor: r.floor - 1, server_last_floor_points: r.points } };
    if (r.whole) { did(k, 647, [on.explore_route_type_data_id], 1); did(k, 648, [], Math.round(r.full / 1000)); did(k, 724, [], 1); DEEDS[646] = 1; didAbove(k, 646, last); count(k, 'mine_exploration_completion_counter'); }
    return out;
  }
  function count(k, name) { add(sub(k, 'action_counters'), name, 1); }
  /* "reach floor 20 or deeper": every such goal up to the floor */
  function didAbove(k, kind, value) { for (var seen_ = {}, l = (k.ongoing_quests || []), i = 0; i < l.length; i++) { var q = data().quests[l[i].data_id]; if (q && q[2] === kind && q[3] && q[3][0] <= value && !seen_[q[3][0]]) { seen_[q[3][0]] = 1; did(k, kind, [q[3][0]], 1); } } }
  handlers[MINE + 'CompleteExploringMine'] = function () { return edit(function (k) { var m = mine(k), on = onVenture(m); if (!venture(m, on, Date.now()).whole) throw fail('the Cookies are still on their way'); return returned(k, m); }); };
  handlers[MINE + 'CancelExploringMine'] = function () { return edit(function (k) { var r = returned(k, mine(k)); return { cookie_statuses: r.cookie_statuses, rewards: r.rewards.concat(r.completion_rewards) }; }); };
  function passes(k, n) { var s = battle().mine.set, c = dayCounts(k), used = Number(c.mine_exploration_time_reducer_usage_counter || 0); if (!(n > 0) || used + n > s.MineExploreExpressTicketDailyCount) throw fail('no more passes today'); var p = pay(k, s.MineExploreExpressTicketId, n); c.mine_exploration_time_reducer_usage_counter = String(used + n); if (NOW) NOW.dayCounts = true; return [p]; }
  handlers[MINE + 'AccelerateExploringMine'] = function (req) { return edit(function (k) { var m = mine(k), on = onVenture(m), n = req.time_reducer_quantity || 1, p = passes(k, n); on.starts_at = at(ms(on.starts_at) - n * battle().mine.set.MineExploreExpressTicketTime * 1000); return { ongoing_exploration: on, payments: p }; }); };
  handlers[MINE + 'InstantCompleteExploringMine'] = function (req) { return edit(function (k) {
    var m = mine(k), on = onVenture(m), left = ms(on.starts_at) + venture(m, on, 0).full - Date.now(), n = Math.max(0, Math.ceil(left / (battle().mine.set.MineExploreExpressTicketTime * 1000))), p = n ? passes(k, n) : [], r = returned(k, m, true); r.payments = p; return r; }); };
  handlers[MINE + 'StartMining'] = function (req) { return edit(function (k) {
    var B = battle().mine, m = mine(k), c = cardOf(k, m, req.mining_card_id, 1), d = B.cards[c.card_data_id], ids = req.cookie_data_ids || [], l = teamSkills(ids), free = total(effects(l), 20) > 0; if (m.ongoing_minings.length >= B.set.MiningSlotCount) throw fail('all veins are being worked on');
    if (!free && !d[5].every(function (t) { return ids.some(function (i) { return has(traitsOf(i), t); }); })) throw fail('this vein needs other Cookies');
    var team = readyTeam(m, ids, B.set.MiningEnterCookieMaxCount), o = { mining_card_id: c.id, mining_card_data_id: c.card_data_id, cookie_data_ids: ids, starts_at: nowTime(), applied_ability_data_ids: d[6] ? l.concat(d[6]) : l }; m.ongoing_minings.push(o);
    return { ongoing_mining: o, payments: [useCard(m, c.id)], cookie_statuses: team }; }); };
  function vein(m, id) { var o = m.ongoing_minings.filter(function (x) { return x.mining_card_id === id; })[0]; if (!o) throw fail('nobody works there'); return o; }
  function mined(k, m, id, whole) {
    var o = vein(m, id), d = battle().mine.cards[o.mining_card_data_id], r = dig(m, o, whole ? 1e15 : Date.now()), n = Math.floor(r.points / d[8]); m.ongoing_minings = m.ongoing_minings.filter(function (x) { return x !== o; }); var home = backHome(m, o.cookie_data_ids, r.hp);
    if (r.whole) { did(k, 656, [d[2], d[3]], 1); count(k, 'mining_completion_counter'); did(k, 655, [d[7][0][0]], d[7][0][1]); }
    return { mining_card_id: id, cookie_statuses: home.statuses, cookie_prev_hps: home.before, rewards: n ? giveAll(k, times(d[9], n)) : [], complete_rewards: r.whole ? giveAll(k, d[7]) : [], server_result: { server_points: r.points } };
  }
  handlers[MINE + 'CompleteMinings'] = function (req) { return edit(function (k) { var m = mine(k), r = req.completion_requests || {}, ids = Array.isArray(r) ? r.map(function (e) { return e.key; }) : Object.keys(r); ids.forEach(function (id) { if (!dig(m, vein(m, id), Date.now()).whole) throw fail('the Cookies are still mining'); }); return { complete_mining_results: ids.map(function (id) { return mined(k, m, id); }) }; }); };
  handlers[MINE + 'CancelMining'] = function (req) { return edit(function (k) { var r = mined(k, mine(k), req.mining_card_id); r.cancelled_mining_card_id = r.mining_card_id; r.rewards = r.rewards.concat(r.complete_rewards); return r; }); };
  handlers[MINE + 'AccelerateMining'] = function (req) { return edit(function (k) { var m = mine(k), o = vein(m, req.mining_card_id), u = speedUp(k, req.time_reducer_spends); o.starts_at = at(ms(o.starts_at) - u.ms); return { mining_card_id: req.mining_card_id, ongoing_mining: o, payments: u.payments }; }); };
  handlers[MINE + 'InstantCompleteMining'] = function (req) { return edit(function (k) { var m = mine(k), o = vein(m, req.mining_card_id), p = hurry(k, ms(o.starts_at) + dig(m, o, 0).full - Date.now(), req.instant_completion_method), r = mined(k, m, req.mining_card_id, true); r.completed_mining_card_id = r.mining_card_id; r.payments = p; return r; }); };
  /* monsters: the usual battle and the one with Cookies that are steered */
  [['Battle', 'battle', 1], ['ActionRpg', 'action_rpg', 2]].forEach(function (z) {
    var ON = 'ongoing_' + z[1], CL = 'cleared_' + z[1] + '_card_data_id';
    function foe(k, m, id) { var c = cardOf(k, m, id, 2); if (battle().mine.cards[c.card_data_id][2] !== z[2]) throw fail('that is another kind of battle'); return c; }
    function won(k, m, c) { var d = battle().mine.cards[c.card_data_id], r = {}; addAll(m, CL + 's', [c.card_data_id]); did(k, 657, [z[2]], 1); r[CL] = c.card_data_id; r.payments = [useCard(m, c.id)]; r.rewards = giveAll(k, d[3].concat(d[4])); return r; }
    handlers[MINE + 'StartMine' + z[0]] = function (req) { return edit(function (k) { var m = mine(k), r = {}; foe(k, m, req.card_id); m[ON + '_value'] = { card_id: req.card_id, starts_at: nowTime() }; delete m['no_' + ON]; r[ON] = m[ON + '_value']; return r; }); };
    handlers[MINE + 'CompleteMine' + z[0]] = function () { return edit(function (k) { var m = mine(k), on = m[ON + '_value']; if (!on) throw fail('no battle is running'); var c = foe(k, m, on.card_id); delete m[ON + '_value']; m['no_' + ON] = {}; return won(k, m, c); }); };
    handlers[MINE + 'FailMine' + z[0]] = function () { return edit(function (k) { var m = mine(k); delete m[ON + '_value']; m['no_' + ON] = {}; return {}; }); };
    handlers[MINE + 'FastForwardMine' + z[0]] = function (req) { return edit(function (k) { var m = mine(k), c = foe(k, m, req.card_id); if (!has(m[CL + 's'], c.card_data_id)) throw fail('win that battle once first'); return won(k, m, c); }); };
  });
  handlers[MINE + 'FastForwardMineBattleCards'] = function (req) { return edit(function (k) {
    var m = mine(k), out = { cleared_battle_card_data_ids: [], cleared_action_rpg_card_data_ids: [], payments: [], rewards: [] };
    (req.card_ids || []).forEach(function (id) { var c = cardOf(k, m, id, 2), d = battle().mine.cards[c.card_data_id], n = d[2] === 1 ? 'cleared_battle_card_data_ids' : 'cleared_action_rpg_card_data_ids'; if (!has(m[n], c.card_data_id)) throw fail('win that battle once first'); did(k, 657, [d[2]], 1); out[n].push(c.card_data_id); out.payments.push(useCard(m, id)); out.rewards.push({ rewards: giveAll(k, d[3].concat(d[4])) }); }); return out; }); };
  handlers[MINE + 'DisassembleMineCards'] = function (req) { return edit(function (k) {
    var B = battle().mine, m = mine(k), p = [], r = {}; if (pairs(req.card_data_ids).length) throw fail('only veins can be taken apart');
    (req.card_ids || []).forEach(function (id) { var c = cardOf(k, m, id, 1); (B.taken[B.cards[c.card_data_id][3]] || []).forEach(function (g) { r[g[0]] = (r[g[0]] || 0) + g[1]; }); p.push(useCard(m, id)); }); return { payments: p, rewards: giveAll(k, pairs(r)) }; }); };
  /* fossils won from monsters are freed in three places, eight hours each; a pass takes an hour off */
  var WAIT = '/ck.game.ShopService/';
  function waits(k) { return sub(sub(sub(k, 'inventory'), 'waiting_item_states'), 'states', []); }
  function waitKey(key) { key = key || {}; return key.time_spent_event ? 'event' : 'mine' + Number((key.mine || {}).slot_index || 0); }
  function waitAt(k, key) { var n = waitKey(key), s = waits(k).filter(function (x) { return waitKey(x.key) === n; })[0]; if (!s) throw fail('nothing waits there'); return s; }
  handlers[WAIT + 'StartWaitingItem'] = function (req) { return edit(function (k) {
    var w = battle().mine.waits[req.waiting_item_data_id], n = waitKey(req.waiting_item_key); if (!w || w[2] !== (n === 'event' ? 2 : 1)) throw fail('that cannot wait there'); if (n !== 'event' && !(Number(n.slice(4)) < battle().mine.set.MiningBarrierUnlockSlotCount)) throw fail('there is no such place');
    if (waits(k).some(function (x) { return waitKey(x.key) === n; })) throw fail('that place is taken'); var p = pay(k, req.waiting_item_data_id, 1), s = { key: req.waiting_item_key, item_data_id: req.waiting_item_data_id, waiting_started_at: nowTime() }; waits(k).push(s); return { waiting_item_state: s, payments: [p] }; }); };
  handlers[WAIT + 'ReceiveRewardsForWaitingItems'] = function (req) { return edit(function (k) {
    var r = []; (req.waiting_item_keys || []).forEach(function (key) { var s = waitAt(k, key), w = battle().mine.waits[s.item_data_id]; if (ms(s.waiting_started_at) + w[0] > Date.now()) throw fail('it is not ready yet'); var l = waits(k); l.splice(l.indexOf(s), 1); r = r.concat(giveAll(k, w[1])); did(k, 659, [-1], 1); }); return { waiting_item_states: { states: waits(k) }, rewards: r }; }); };
  handlers[WAIT + 'AccelerateWaitingItem'] = function (req) { return edit(function (k) {
    var s = waitAt(k, req.waiting_item_key), w = battle().mine.waits[s.item_data_id], a = battle().mine.waitPass[w[2]], left = ms(s.waiting_started_at) + w[0] - Date.now(), n = req.complete ? Math.max(0, Math.ceil(left / a[2])) : req.time_reducer_quantity || 1, c = sub(dayCounts(k), 'waiting_item_acceleration_counter'), used = Number(c[w[2]] || 0);
    if (a[3] && used + n > a[3]) throw fail('no more passes today'); var p = n ? [pay(k, a[0], n * a[1])] : []; c[w[2]] = String(used + n); if (NOW) NOW.dayCounts = true; s.waiting_started_at = at(ms(s.waiting_started_at) - n * a[2]); return { waiting_item_state: s, payments: p }; }); };

  /* ---- what Cookies wear besides Toppings: Topping Tarts, Topping Sets and Beascuits. Each kind: its list, the field it is worn under, where the preset stands, what taking it off costs.
   * Bonuses are kept as a share between the smallest and the largest value (GameData.Calculate...SubOptionValue). */
  var TART = '/ck.game.ToppingTartService/', TOP = '/ck.game.ToppingService/', BEA = '/ck.game.BeascuitService/', COIN = 1154589354;
  var WORN = {
    topping: { list: 'toppings', name: 'topping_value', none: 'no_topping_value', at: 'topping_preset_slot_index', off: function (t) { return offPrice(t); } },
    tart: { list: 'topping_tarts', name: 'topping_tart_value', none: 'no_topping_tart_value', at: 'preset_slot_index', off: function () { return 0; } },
    set: { list: 'topping_sets', name: 'topping_set_value', none: 'no_topping_set_value', at: 'preset_slot_index', off: function (t) { return (gear().setUp[t.grade || 0] || [0, 0, 0, 0])[3]; } },
    beascuit: { list: 'beascuits', name: 'beascuit_value', none: 'no_beascuit_value', at: 'beascuit_preset_slot_index', off: function (t) { return beaRow(t)[1]; } } };
  function gear() { return battle().gear; }
  function drawOne(l) { var sum = l.reduce(function (n, x) { return n + (x[1] || 0); }, 0), r = Math.random() * sum; return l.filter(function (x) { return (r -= x[1] || 0) < 0; })[0] || l[l.length - 1]; }
  function share() { return Math.round(Math.random() * 100) / 100; }
  function wearable(k, kind, id) { var t = (sub(sub(k, 'inventory'), WORN[kind].list, [])).filter(function (x) { return x.id === id; })[0]; if (!t) throw fail('that is not owned'); return t; }
  function wornBy(k, kind, cookie, preset, slot) { return sub(sub(k, 'inventory'), WORN[kind].list, []).filter(function (t) { var x = t.index_value; return x && x.cookie_data_id === cookie && (x[WORN[kind].at] || 0) === (preset || 0) && (slot === undefined || (x.topping_slot_index || 0) === slot); }); }
  function perhaps(kind, t) { var o = {}; if (t) o[WORN[kind].name] = t; else o[WORN[kind].none] = {}; return o; }
  function strip(k, kind, l) { var n = 0, p; l.forEach(function (t) { n += WORN[kind].off(t); }); p = n ? payAll(k, [[COIN, n]]) : []; l.forEach(function (t) { delete t.index_value; t.no_index = {}; }); return p; }
  function putOn(t, kind, cookie, preset, slot) { delete t.no_index; t.index_value = { cookie_data_id: cookie }; t.index_value[WORN[kind].at] = preset || 0; if (kind === 'topping') t.index_value.topping_slot_index = slot || 0; return t; }
  function wears(k, id) { if (!byId(k.cookies.acquired, id)) throw fail('that Cookie is not in the kingdom'); }
  /* one piece on one Cookie: what was there comes off, and so does a Topping Set when a Topping or Tart goes on */
  function dress(k, kind, id, cookie, preset, slot) {
    wears(k, cookie); var t = wearable(k, kind, id), old = wornBy(k, kind, cookie, preset, slot).filter(function (x) { return x !== t; }), r = { from: t.index_value ? strip(k, kind, [t]) : [] };
    r.set = kind === 'topping' || kind === 'tart' ? wornBy(k, 'set', cookie, preset)[0] : undefined; r.off = strip(k, kind, old); if (r.set) r.off = r.off.concat(strip(k, 'set', [r.set])); r.old = old[0]; r.item = putOn(t, kind, cookie, preset, slot); return r;
  }
  function dressSet(k, id, cookie, preset) {
    wears(k, cookie); var t = wearable(k, 'set', id), p = t.index_value ? strip(k, 'set', [t]) : [], old = wornBy(k, 'set', cookie, preset)[0], tops = wornBy(k, 'topping', cookie, preset), tart = wornBy(k, 'tart', cookie, preset)[0];
    p = p.concat(strip(k, 'topping', tops), old ? strip(k, 'set', [old]) : []); if (tart) strip(k, 'tart', [tart]); return { set: putOn(t, 'set', cookie, preset), tops: tops, tart: tart, old: old, p: p };
  }
  function gearOf(k, cookies) {      /* for a battle: what each Cookie of the team wears in the preset chosen for it */
    var pick = {}; cookies.forEach(function (d) { pick[d.cookie_data_id] = d; }); var ids = Object.keys(pick).map(Number);
    return { topping_equipments: ids.map(function (id) { var n = pick[id].selected_topping_preset_index || 0; return { cookie_data_id: id, toppings: wornBy(k, 'topping', id, n), tart: perhaps('tart', wornBy(k, 'tart', id, n)[0]), topping_set: perhaps('set', wornBy(k, 'set', id, n)[0]) }; }),
      beascuit_equipments: ids.map(function (id) { return { cookie_data_id: id, beascuit: perhaps('beascuit', wornBy(k, 'beascuit', id, pick[id].selected_beascuit_preset_index || 0)[0]) }; }),
      equipped_equipment_items: [].concat.apply([], ids.map(function (id) { return ((byId(k.cookies.acquired, id) || {}).equipped_equipment_items || []).map(function (e) { var o = null; ['magic_candies', 'jam_stones', 'awakenings'].forEach(function (b) { o = o || byId((k.inventory || {})[b], e.data_id); }); return { cookie_data_id: id, equipment_item_data_id: e.data_id, level: o ? o.level || 1 : 1 }; }); })) };
  }
  function marker(kind, svc, name, key) {
    handlers[svc + 'Mark' + name] = function (req) { return edit(function (k) { var paid = [], t = kind === 'topping' ? topping(k, req.topping || {}, paid) : wearable(k, kind, req[key]), r = {}; t.marker = { favorite_marker_value: req.marker || {} }; r[key.slice(0, -3)] = t; if (kind === 'topping') r.vanilla_topping_payment = optional(paid); return r; }); };
    handlers[svc + 'Unmark' + name] = function (req) { return edit(function (k) { var t = wearable(k, kind, req[key]), r = {}; t.marker = { no_favorite_marker_value: {} }; r[key.slice(0, -3)] = t; return r; }); };
  }
  marker('topping', TOP, 'Topping', 'topping_id'); marker('tart', TART, 'ToppingTart', 'topping_tart_id'); marker('beascuit', BEA, 'Beascuit', 'beascuit_id');
  function takeApart(k, kind, ids, pay_) {      /* off the list; sets of battle teams that named them forget them */
    var inv = sub(k, 'inventory'), l = WORN[kind].list, p = ids.map(function (id) { var t = wearable(k, kind, id), q = {}; if (t.index_value) throw fail('that is in use'); if (t.is_locked) throw fail('that is locked'); q[pay_] = {}; q[pay_][pay_ + '_id'] = id; return q; });
    inv[l] = inv[l].filter(function (t) { return !has(ids, t.id); }); return p;
  }
  /* saved line-ups that name something which is gone */
  function forget(k, ids) {
    var tops = [], fights = []; (sub(k, 'topping_combinations').unlocked_slots || []).forEach(function (s) { var v = (s.state || {}).saved_slot; if (!v) return; var hit = 0; Object.keys(v.toppings || {}).forEach(function (i) { if (has(ids, v.toppings[i])) { delete v.toppings[i]; hit = 1; } }); if (v.topping_tart && has(ids, v.topping_tart.string_value)) { v.topping_tart = { no_string: {} }; hit = 1; } if (hit) tops.push(s); });
    (sub(k, 'battle_combinations').slots || []).forEach(function (s) { var hit = 0; (s.cookie_details || []).forEach(function (d) { Object.keys(d.toppings || {}).forEach(function (i) { if (has(ids, d.toppings[i])) { delete d.toppings[i]; hit = 1; } }); ['beascuit_id', 'topping_tart_id', 'topping_set_id'].forEach(function (f) { if (d[f] && has(ids, d[f].string_value)) { d[f] = { no_string: {} }; hit = 1; } }); }); if (hit) fights.push(s); });
    return { changed_topping_combinations: tops, changed_battle_combinations: fights };
  }
  function slotsOf(m) { return (Array.isArray(m) ? m.map(function (e) { return [e.key, e.value]; }) : Object.keys(m || {}).map(function (i) { return [i, m[i]]; })).map(function (e) { return [Number(e[0] || 0), e[1]]; }); }
  function merge(o, more) { Object.keys(more).forEach(function (n) { o[n] = more[n]; }); return o; }

  /* Topping Tarts: a main bonus; Legendary ones also a second one with twelve tries to raise it */
  function newTart(k, id) {
    var g = gear(), d = g.tarts[id], o = d ? drawOne(d[2].map(function (i) { return [i, g.tartOptions[i][0]]; }))[0] : 0;
    return { id: uuid(), data_id: id, no_index: {}, marker: { no_favorite_marker_value: {} }, option: { data_id: o, passive_value_ratio: share() }, no_sub_option: {}, no_upgrade: {} };
  }
  function legendary(t) { var g = gear(); if (g.tarts[t.data_id][1] !== 4) return t; if (!t.sub_option_value) { delete t.no_sub_option; t.sub_option_value = { sub_option_data_id: g.tartSubs[Math.floor(Math.random() * g.tartSubs.length)], no_pending_sub_option: {}, change_count: 0 }; } if (!t.upgrade_value) { delete t.no_upgrade; t.upgrade_value = { attempts: [], reset_count: 0, best_level: 0 }; } return t; }
  function great(k, id) { var t = wearable(k, 'tart', id); if (gear().tarts[t.data_id][1] !== 4) throw fail('only a Legendary Tart can do that'); return legendary(t); }
  function step_(l, n) { return l[Math.min(n || 0, l.length - 1)]; }
  handlers[TART + 'EquipToppingTart'] = function (req) { return edit(function (k) { var r = dress(k, 'tart', req.topping_tart_id, req.cookie_data_id, req.preset_slot_index); return { topping_tart: r.item, preexisting_topping_tart: perhaps('tart', r.old), detached_topping_set: perhaps('set', r.set), payments: r.from.concat(r.off) }; }); };
  handlers[TART + 'TransferToppingTart'] = function (req) { return edit(function (k) { var r = dress(k, 'tart', req.moved_topping_tart_id, req.receiver_cookie_data_id, req.receiver_cookie_preset_slot_index); return { moved_topping_tart: r.item, receiver_preexisting_topping_tart: perhaps('tart', r.old), receiver_detached_topping_set: perhaps('set', r.set), payments: r.from.concat(r.off) }; }); };
  handlers[TART + 'UnequipToppingTart'] = function (req) { return edit(function (k) { var t = wornBy(k, 'tart', req.cookie_data_id, req.preset_slot_index)[0]; if (!t) throw fail('there is no Tart there'); strip(k, 'tart', [t]); return { topping_tart: t }; }); };
  handlers[TART + 'DisassembleToppingTarts'] = function (req) { return edit(function (k) {
    var g = gear(), ids = req.topping_tart_ids || [], got = {}; ids.forEach(function (id) { g.tartParts[g.tarts[wearable(k, 'tart', id).data_id][1]].forEach(function (r) { got[r[0]] = (got[r[0]] || 0) + r[1] + Math.floor(Math.random() * (r[2] - r[1] + 1)); }); });
    var p = takeApart(k, 'tart', ids, 'topping_tart'); return merge({ payments: p, rewards: giveAll(k, pairs(got)) }, forget(k, ids)); }); };
  handlers[TART + 'UpgradeToppingTart'] = function (req) { return edit(function (k) {
    var g = gear(), t = great(k, req.topping_tart_id), u = t.upgrade_value, n = 0, max = g.tartUp.length, bonus = u.reset_count ? step_(g.tartResets, u.reset_count)[1] : 0; if (!u.attempts) u.attempts = []; if (u.attempts.length >= max) throw fail('all twelve tries are used');
    do { var won = u.attempts.filter(Boolean).length; if (n && itemCount(k, g.tartCost[0]) < (n + 1) * g.tartCost[1]) break; u.attempts.push(Math.random() < g.tartUp[won] + bonus); n++; } while (req.exhaust && u.attempts.length < max);
    u.best_level = Math.max(u.best_level || 0, u.attempts.filter(Boolean).length); return { topping_tart: t, payments: [pay(k, g.tartCost[0], n * g.tartCost[1])] }; }); };
  handlers[TART + 'ResetToppingTartUpgrade'] = function (req) { return edit(function (k) { var g = gear(), t = great(k, req.topping_tart_id), u = t.upgrade_value; if (!(u.attempts || []).length) throw fail('there is nothing to reset'); var p = pay(k, g.tartCost[0], step_(g.tartResets, u.reset_count)[0]); u.attempts = []; u.reset_count = (u.reset_count || 0) + 1; return { topping_tart: t, payments: [p] }; }); };
  handlers[TART + 'RankUpToppingTart'] = function (req) { return edit(function (k) {      /* its kind and main bonus stay as they are */
    var g = gear(), t = wearable(k, 'tart', req.topping_tart_id), d = g.tarts[t.data_id], up = Object.keys(g.tarts).filter(function (i) { return g.tarts[i][0] === d[0] && g.tarts[i][1] === g.tartRank[1]; })[0]; if (d[1] !== g.tartRank[0] || !up) throw fail('that Tart cannot be promoted');
    var p = pay(k, g.tartRank[2], g.tartRank[3]), a = g.tartOptions[t.option.data_id], v = a[1] + (a[2] - a[1]) * t.option.passive_value_ratio, to = g.tarts[up][2][0], b = g.tartOptions[to]; t.data_id = +up; if (!has(g.tarts[up][2], t.option.data_id)) t.option = { data_id: to, passive_value_ratio: b[2] > b[1] ? Math.max(0, Math.min(1, Math.round((v - b[1]) / (b[2] - b[1]) * 100) / 100)) : 1 };
    return { topping_tart: legendary(t), payments: [p] }; }); };
  handlers[TART + 'RerollToppingTartPendingSubOption'] = function (req) { return edit(function (k) {
    var g = gear(), t = great(k, req.topping_tart_id), s = t.sub_option_value, old = s.pending_sub_option_value || {}, l = g.tartSubs.filter(function (i) { return i !== s.sub_option_data_id; }), p = pay(k, g.tartCost[0], step_(g.tartChange, s.change_count));
    s.change_count = (s.change_count || 0) + 1; delete s.no_pending_sub_option; s.pending_sub_option_value = { sub_option_data_id: l[Math.floor(Math.random() * l.length)], created_at: nowTime(), reroll_count: (old.reroll_count || 0) + 1 }; return { topping_tart: t, payments: [p] }; }); };
  ['Apply', 'Discard'].forEach(function (z) { handlers[TART + z + 'ToppingTartPendingSubOption'] = function (req) { return edit(function (k) { var t = great(k, req.topping_tart_id), s = t.sub_option_value; if (!s.pending_sub_option_value) throw fail('there is no new bonus'); if (z === 'Apply') s.sub_option_data_id = s.pending_sub_option_value.sub_option_data_id; delete s.pending_sub_option_value; s.no_pending_sub_option = {}; return { topping_tart: t }; }); }; });

  /* Topping Sets: one piece in place of five Toppings and a Tart */
  handlers[TOP + 'EquipToppingSet'] = function (req) { return edit(function (k) { var r = dressSet(k, req.topping_set_id, req.cookie_data_id, req.preset_slot_index); return { topping_set: r.set, detached_toppings: r.tops, detached_topping_tart: perhaps('tart', r.tart), detached_topping_set: perhaps('set', r.old), payments: r.p }; }); };
  handlers[TOP + 'TransferToppingSet'] = function (req) { return edit(function (k) { var r = dressSet(k, req.moved_topping_set_id, req.receiver_cookie_data_id, req.receiver_cookie_preset_slot_index); return { moved_topping_set: r.set, detached_toppings: r.tops, detached_topping_tart: perhaps('tart', r.tart), receiver_detached_topping_set: perhaps('set', r.old), payments: r.p }; }); };
  handlers[TOP + 'UnequipToppingSet'] = function (req) { return edit(function (k) { var t = wearable(k, 'set', req.topping_set_id); if (!t.index_value) throw fail('nobody wears it'); return { payments: strip(k, 'set', [t]), topping_set: t }; }); };
  handlers[TOP + 'UpgradeToppingSet'] = function (req) { return edit(function (k) {
    var g = gear(), t = wearable(k, 'set', req.topping_set_id), spent = [0, 0], from = t.grade || 0; if (!g.setUp[from + 1]) throw fail('it is at its highest level');
    for (var n = 0; n < 500; n++) { var r = g.setUp[(t.grade || 0) + 1]; if (!r || (n && (itemCount(k, modes().topPiece) < spent[0] + r[0] || itemCount(k, COIN) < spent[1] + r[1]))) break; spent[0] += r[0]; spent[1] += r[1]; if (Math.random() < r[4] + r[5] * Math.min(r[6], t.upgrade_failure_count || 0)) { t.grade = (t.grade || 0) + 1; t.upgrade_failure_count = 0; } else t.upgrade_failure_count = (t.upgrade_failure_count || 0) + 1; if (!req.exhaust) break; }
    return { payments: payAll(k, [[modes().topPiece, spent[0]], [COIN, spent[1]]]), topping_set: t }; }); };
  handlers[TOP + 'DisassembleToppingSets'] = function (req) { return edit(function (k) { var ids = req.topping_set_ids || [], n = 0; ids.forEach(function (id) { n += gear().setUp[wearable(k, 'set', id).grade || 0][2]; }); var p = takeApart(k, 'set', ids, 'topping_set'); return { payments: p, rewards: giveAll(k, [[modes().topPiece, n]]), changed_battle_combinations: forget(k, ids).changed_battle_combinations }; }); };
  handlers[TOP + 'TransferTopping'] = function (req) { return edit(function (k) { var r = dress(k, 'topping', req.moved_topping_id, req.receiver_cookie_data_id, req.receiver_cookie_preset_slot_index, req.receiver_cookie_topping_slot_index || 0); return { moved_topping: r.item, receiver_preexisting_topping: perhaps('topping', r.old), receiver_detached_topping_set: perhaps('set', r.set), receiver_detach_payments: r.off, giver_detach_payments: r.from }; }); };
  handlers[TOP + 'ResetEquippedToppings'] = function (req) { return edit(function (k) { var c = req.cookie_data_id, n = req.preset_slot_index, l = wornBy(k, 'topping', c, n), t = wornBy(k, 'tart', c, n)[0], s = wornBy(k, 'set', c, n)[0], p = strip(k, 'topping', l); if (t) strip(k, 'tart', [t]); if (s) p = p.concat(strip(k, 'set', [s])); return { detached_toppings: l, detached_topping_tart: perhaps('tart', t), detached_topping_set: perhaps('set', s), payments: p }; }); };
  /* the mirror: a copy of a Topping, a few times over */
  handlers[TOP + 'CloneTopping'] = function (req) { return edit(function (k) {
    var inv = sub(k, 'inventory'), w = req.clone_target || {}, src = wearable(k, 'topping', req.source_topping_id), old = w.topping_id ? wearable(k, 'topping', w.topping_id) : null, m = w.mirror_topping_id && sub(inv, 'mirror_toppings', []).filter(function (x) { return x.id === w.mirror_topping_id; })[0], n = old ? (old.mirror_topping_extension_value || {}).clone_count : 0, p = [], gone = [];
    if (!old && !m) throw fail('there is no mirror'); if (src.mirror_topping_extension_value) throw fail('a copy cannot be copied'); if (old && (!old.mirror_topping_extension_value || n >= gear().mirrorMost)) throw fail('it cannot be changed again'); if (m) { inv.mirror_toppings = inv.mirror_toppings.filter(function (x) { return x !== m; }); p.push({ mirror_topping: { mirror_topping_id: m.id } }); }
    var t = old || { id: uuid(), no_index: {}, marker: { no_favorite_marker_value: {} } }; t.data_id = src.data_id; t.sub_options = copyOf(src.sub_options || []); t.grade = src.grade || 0; t.upgrade_failure_count = 0; delete t.no_mirror_topping_extension; t.mirror_topping_extension_value = { clone_count: (n || 0) + 1, source_topping_id: { string_value: src.id } }; if (!old) sub(inv, 'toppings', []).push(t);
    return merge({ topping: t, payments: p }, forget(k, gone)); }); };
  /* saved Topping line-ups */
  function comboSlot(k, id) {
    var l = sub(sub(k, 'topping_combinations'), 'unlocked_slots', []); gear().combos.forEach(function (c) { if (!c[1] && !byId(l, c[0])) l.push({ data_id: c[0], state: { empty_slot: {} } }); });
    if (id === undefined) return l; var s = byId(l, id); if (!s) throw fail('that place is not open yet'); return s;
  }
  handlers[TOP + 'SaveToppingCombination'] = function (req) { return edit(function (k) { var s = comboSlot(k, req.combination_slot_data_id), m = {}, t = wornBy(k, 'tart', req.cookie_data_id, req.preset_slot_index)[0]; wornBy(k, 'topping', req.cookie_data_id, req.preset_slot_index).forEach(function (x) { m[x.index_value.topping_slot_index || 0] = x.id; }); if (!Object.keys(m).length && !t) throw fail('that Cookie wears nothing'); s.state = { saved_slot: { name: req.name || '', toppings: m, topping_tart: t ? { string_value: t.id } : { no_string: {} } } }; return { saved_slot: s }; }); };
  handlers[TOP + 'ChangeToppingCombinationSlotName'] = function (req) { return edit(function (k) { var v = comboSlot(k, req.combination_slot_data_id).state.saved_slot; if (!v) throw fail('that place is empty'); v.name = req.name; return { combination_slot_data_id: req.combination_slot_data_id, name: req.name }; }); };
  handlers[TOP + 'ResetToppingCombinationSlot'] = function (req) { return edit(function (k) { var s = comboSlot(k, req.combination_slot_data_id); s.state = { empty_slot: {} }; return { combination_slot: s }; }); };
  handlers[TOP + 'UnlockToppingCombinationSlot'] = function (req) { return edit(function (k) { var l = comboSlot(k), id = req.combination_slot_data_id, c = gear().combos.filter(function (x) { return x[0] === id; })[0]; if (!c || byId(l, id)) throw fail('that place cannot be opened'); var p = payAll(k, [c[1]]), s = { data_id: id, state: { empty_slot: {} } }; l.push(s); return { unlocked_slot: s, payments: p }; }); };
  /* a whole outfit at once: pieces already in place stay, everything else in that preset comes off */
  function outfit(k, cookie, preset, want) {      /* want: { topping: [[slot, id]...], tart: id, set: id, beascuit: id } */
    var on = {}, off = {}, p = []; ['topping', 'tart', 'set', 'beascuit'].forEach(function (kind) {
      if (!(kind in want)) return; var ids = kind === 'topping' ? want.topping : want[kind] ? [[undefined, want[kind]]] : []; ids = ids.filter(function (e) { return sub(sub(k, 'inventory'), WORN[kind].list, []).some(function (t) { return t.id === e[1]; }); });
      off[kind] = wornBy(k, kind, cookie, preset).filter(function (t) { return !ids.some(function (e) { return e[1] === t.id && (kind !== 'topping' || (t.index_value.topping_slot_index || 0) === e[0]); }); }); p = p.concat(strip(k, kind, off[kind]));
      on[kind] = ids.map(function (e) { var t = wearable(k, kind, e[1]); if (t.index_value && !(t.index_value.cookie_data_id === cookie && (t.index_value[WORN[kind].at] || 0) === (preset || 0))) p = p.concat(strip(k, kind, [t])); return putOn(t, kind, cookie, preset, e[0]); }); });
    return { on: on, off: off, p: p };
  }
  handlers[TOP + 'LoadToppingCombination'] = function (req) { return edit(function (k) {
    var v = comboSlot(k, req.combination_slot_data_id).state.saved_slot; if (!v) throw fail('that place is empty'); wears(k, req.cookie_data_id); var r = outfit(k, req.cookie_data_id, req.preset_slot_index, { topping: slotsOf(v.toppings), tart: (v.topping_tart || {}).string_value, set: null });
    return { equipped_toppings: r.on.topping, detached_toppings: r.off.topping, equipped_topping_tart: perhaps('tart', r.on.tart[0]), detached_topping_tart: perhaps('tart', r.off.tart[0]), detached_topping_set: perhaps('set', r.off.set[0]), payments: r.p }; }); };

  /* Beascuits: a slot counts when its category is the Beascuit's own role; its bonus can be drawn anew */
  function beaRow(t) { var l = gear().beaLevels[gear().beascuits[t.data_id][0]], e = Number(t.experience || 0), r = l[0]; l.forEach(function (x) { if (e >= x[0]) r = x; }); return r; }
  function beaBonus(pool, not) { var l = gear().beaSubs[pool].filter(function (x) { return !has(not, x[0]); }), s = drawOne(l); return { sub_option_data_id: s[0], passive_value_ratio: share() }; }
  function newBeascuit(k, id) {
    var g = gear(), d = g.beascuits[id]; if (!d) return { id: uuid(), data_id: id, slots: [], experience: '0', no_index: {}, marker: { no_favorite_marker_value: {} }, is_locked: false };
    return { id: uuid(), data_id: id, experience: String(g.beaLevels[d[0]][d[3] - 1][0]), no_index: {}, marker: { no_favorite_marker_value: {} }, is_locked: false, slots: d[4].map(function (pool, i) { var c = g.beaCats[pool], b = beaBonus(d[5][i]); if (!i && d[6]) b.sub_option_data_id = d[6]; b.category_data_id = c[Math.floor(Math.random() * c.length)][0]; b.category_reroll_count = 0; b.no_pending_sub_option = {}; return b; }) };
  }
  function beaKind(t) { var d = gear().beascuits[t.data_id], a = gear().beaKinds[d[2]]; return { rarity: d[0], role: d[1], pools: d[5], fixed: a[0] ? 1 : 0, sure: a[1], other: a[2], until: a[3], can: a[4], cats: d[4] }; }
  function beaCost(t, special) { var b = beaKind(t); if (b.other) { if (b.until && Date.now() > b.until) throw fail('that can no longer be drawn anew'); return b.other[special ? 1 : 0]; } return gear().beaResets[b.rarity][special ? 1 : 0]; }
  function beaSlot(t, i) { var s = t.slots[i || 0]; if (!s) throw fail('there is no such slot'); return s; }
  function freshSlots(t) { var b = beaKind(t); return t.slots.map(function (s, i) { return i < b.fixed ? { sub_option_data_id: s.sub_option_data_id, passive_value_ratio: s.passive_value_ratio } : beaBonus(b.pools[i]); }); }
  function setSlots(t, l) { t.slots.forEach(function (s, i) { s.sub_option_data_id = l[i].sub_option_data_id; s.passive_value_ratio = l[i].passive_value_ratio; delete s.pending_sub_option_value; s.no_pending_sub_option = {}; }); }
  /* the gear the game recommends for a Cookie, all at once: Beascuit, Toppings by slot, and a Tart */
  handlers['/ck.game.CookieService/ApplyRecommendedPresetToCookie'] = function (req) { return edit(function (k) {
    var c = req.cookie_data_id, tp = req.topping_preset_slot_index || 0, vanilla = [], off = [], gone = [], set, tid = (req.optional_topping_tart_id || {}).string_value, bid = (req.optional_beascuit_id || {}).string_value;
    var on = slotsOf(req.toppings).map(function (e) { var t = topping(k, e[1] || {}, vanilla), r = dress(k, 'topping', t.id, c, tp, e[0]); off = off.concat(r.from, r.off); if (r.old) gone.push(r.old); set = set || r.set; return r.item; });
    var tart = tid ? dress(k, 'tart', tid, c, tp) : {}, b = bid ? dress(k, 'beascuit', bid, c, req.beascuit_preset_slot_index || 0) : {}; if (tid) off = off.concat(tart.from, tart.off);
    return { equipped_beascuit: perhaps('beascuit', b.item), detached_beascuit: perhaps('beascuit', b.old), beascuit_detach_payments: bid ? b.from.concat(b.off) : [], equipped_toppings: on, detached_toppings: gone.filter(function (t) { return on.indexOf(t) < 0; }), topping_detach_payments: off, vanilla_topping_payments: vanilla, equipped_topping_tart: perhaps('tart', tart.item), detached_topping_tart: perhaps('tart', tart.old), detached_topping_set: perhaps('set', set || tart.set) }; }); };
  handlers[BEA + 'EquipBeascuit'] = function (req) { return edit(function (k) { var r = dress(k, 'beascuit', req.beascuit_id, req.cookie_data_id, req.preset_slot_index); return { beascuit: r.item, preexisting_beascuit: perhaps('beascuit', r.old), detach_payments: r.from.concat(r.off) }; }); };
  handlers[BEA + 'TransferBeascuit'] = function (req) { return edit(function (k) { var r = dress(k, 'beascuit', req.moved_beascuit_id, req.receiver_cookie_data_id, req.receiver_cookie_preset_slot_index); return { moved_beascuit: r.item, receiver_preexisting_beascuit: perhaps('beascuit', r.old), receiver_detach_payments: r.off, giver_detach_payments: r.from }; }); };
  handlers[BEA + 'UnequipBeascuit'] = function (req) { return edit(function (k) { var t = wornBy(k, 'beascuit', req.cookie_data_id, req.preset_slot_index)[0]; if (!t) throw fail('there is no Beascuit there'); return { payments: strip(k, 'beascuit', [t]), beascuit: t }; }); };
  handlers[BEA + 'UseBeascuitLevelUpItems'] = function (req) { return edit(function (k) {
    var g = gear(), t = wearable(k, 'beascuit', req.beascuit_id), l = g.beaLevels[beaKind(t).rarity], top = l[l.length - 1][0], e = Number(t.experience || 0), cost = pairs(req.level_up_items_spends).filter(function (x) { return x[1] > 0; }), coins = 0, back = [], was = l.indexOf(beaRow(t)); if (e >= top) throw fail('it is at its highest level'); if (!cost.length) throw fail('nothing to feed');
    cost.forEach(function (x) { var i = g.beaFood.filter(function (f) { return f[0] === x[0]; })[0]; if (!i) throw fail('that cannot be used'); e += i[1] * x[1]; coins += i[2] * x[1]; }); var p = payAll(k, cost.concat([[COIN, coins]])), over = Math.max(0, e - top);
    g.beaFood.slice().sort(function (a, b) { return b[1] - a[1]; }).forEach(function (f) { var n = Math.floor(over / f[1]); if (n) { back.push([f[0], n]); over -= n * f[1]; } }); t.experience = String(Math.min(e, top)); return { beascuit: t, refund_rewards: giveAll(k, back), payments: p }; }); };
  handlers[BEA + 'DisassembleBeascuits'] = function (req) { return edit(function (k) {
    var g = gear(), ids = req.beascuit_ids || [], got = {}; ids.forEach(function (id) { var t = wearable(k, 'beascuit', id), b = beaKind(t); if (!b.can) throw fail('that Beascuit cannot be taken apart'); beaRow(t)[2].concat([].concat.apply([], t.slots.map(function (s) { var a = (g.beaTries[b.rarity] || [])[(s.category_reroll_count || 0) - 1]; return a ? a[1] : []; }))).forEach(function (r) { if (r[2] === undefined || Math.random() * 100 < r[2]) got[r[0]] = (got[r[0]] || 0) + r[1]; }); });
    var p = takeApart(k, 'beascuit', ids, 'beascuit'); return { payments: p, rewards: giveAll(k, pairs(got)), changed_battle_combinations: forget(k, ids).changed_battle_combinations }; }); };
  handlers[BEA + 'RerollBeascuitCategory'] = function (req) { return edit(function (k) {
    var g = gear(), t = wearable(k, 'beascuit', req.beascuit_id), b = beaKind(t), i = req.slot_index || 0, s = beaSlot(t, i), all = g.beaCats[b.cats[i]], tries = g.beaTries[b.rarity] || [], n = s.category_reroll_count || 0, own = all.filter(function (c) { return c[1] === b.role; })[0];
    if (!own || s.category_data_id === own[0]) throw fail('that slot is already in tune'); if (n >= tries.length && !req.use_guaranteed_activation) throw fail('no more tries for that slot');
    var p = payAll(k, req.use_guaranteed_activation ? g.beaSure[b.rarity] : tries[n][0]); if (!req.use_guaranteed_activation) s.category_reroll_count = n + 1; s.category_data_id = req.use_guaranteed_activation || b.sure || n + 1 >= tries.length ? own[0] : all[Math.floor(Math.random() * all.length)][0]; return { beascuit: t, payments: p }; }); };
  handlers[BEA + 'RerollAllBeascuitSubOptions'] = function (req) { return edit(function (k) { var t = wearable(k, 'beascuit', req.beascuit_id), p = payAll(k, beaCost(t)); setSlots(t, freshSlots(t)); delete sub(k, 'beascuit_draws')[t.id]; return { beascuit: t, payments: p }; }); };
  /* drawing many times in a row: the draws are laid out beforehand, and the player stops at one of them */
  function draws(k, t) { var d = sub(k, 'beascuit_draws'); if (!d[t.id]) { d[t.id] = []; for (var i = 0; i < gear().beaBatch; i++) d[t.id].push({ slots: freshSlots(t).map(function (s) { s.created_at = { no_time_value: {} }; return s; }) }); } return d[t.id]; }
  handlers[BEA + 'GetBeascuitSubOptionsCandidates'] = function (req) { return edit(function (k) { return { beascuit_id: req.beascuit_id, candidates: draws(k, wearable(k, 'beascuit', req.beascuit_id)) }; }); };
  handlers[BEA + 'CommitBeascuitSubOptionsCandidate'] = function (req) { return edit(function (k) { var t = wearable(k, 'beascuit', req.beascuit_id), i = req.candidate_index || 0, c = draws(k, t)[i]; if (!c) throw fail('there is no such draw'); var p = payAll(k, times(beaCost(t), i + 1)); setSlots(t, c.slots); delete k.beascuit_draws[t.id]; return { beascuit: t, payments: p, next_candidates: draws(k, t) }; }); };
  handlers[BEA + 'RerollBeascuitPendingSubOption'] = function (req) { return edit(function (k) { var t = wearable(k, 'beascuit', req.beascuit_id), i = req.slot_index || 0, s = beaSlot(t, i), b = beaKind(t); if (i < b.fixed) throw fail('that bonus is fixed'); var p = payAll(k, beaCost(t, true)); delete s.no_pending_sub_option; s.pending_sub_option_value = beaBonus(b.pools[i]); s.pending_sub_option_value.created_at = { time_value: nowTime() }; return { beascuit: t, payments: p }; }); };
  ['Apply', 'Discard'].forEach(function (z) { handlers[BEA + z + 'BeascuitPendingSubOption'] = function (req) { return edit(function (k) { var t = wearable(k, 'beascuit', req.beascuit_id), s = beaSlot(t, req.slot_index), n = s.pending_sub_option_value; if (!n) throw fail('there is no new bonus'); if (z === 'Apply') { s.sub_option_data_id = n.sub_option_data_id; s.passive_value_ratio = n.passive_value_ratio; } delete s.pending_sub_option_value; s.no_pending_sub_option = {}; return { beascuit: t }; }); }; });
  handlers[BEA + 'LockBeascuits'] = function (req) { return edit(function (k) { (req.beascuit_ids || []).forEach(function (id) { wearable(k, 'beascuit', id).is_locked = true; }); return { locked_beascuit_ids: req.beascuit_ids || [] }; }); };
  handlers[BEA + 'UnlockBeascuits'] = function (req) { return edit(function (k) { (req.beascuit_ids || []).forEach(function (id) { wearable(k, 'beascuit', id).is_locked = false; }); return { unlocked_beascuit_ids: req.beascuit_ids || [] }; }); };

  /* saved treasure sets and whole saved teams */
  var TRS = '/ck.game.TreasureSetService/', COMBO = '/ck.game.BattleCombinationService/';
  function treasureSets(k) { var l = sub(sub(k, 'treasure_sets'), 'sets', []); gear().treasureSets.forEach(function (c) { if (!c[1] && !byId(l, c[0])) l.push({ data_id: c[0], name: '', treasure_data_ids: [] }); }); return l; }
  function treasureSet(k, id) { var s = byId(treasureSets(k), id); if (!s) throw fail('that place is not open yet'); return s; }
  handlers[TRS + 'SaveTreasureSet'] = function (req) { return edit(function (k) { var s = treasureSet(k, req.treasure_set_data_id); s.name = req.name || ''; s.treasure_data_ids = req.treasure_data_ids || []; return { treasure_set: s }; }); };
  handlers[TRS + 'ChangeTreasureSetSlotName'] = function (req) { return edit(function (k) { var s = treasureSet(k, req.treasure_set_data_id); s.name = req.name || ''; return { treasure_set: s }; }); };
  handlers[TRS + 'UnlockTreasureSetSlot'] = function (req) { return edit(function (k) { var id = req.treasure_set_data_id, c = gear().treasureSets.filter(function (x) { return x[0] === id; })[0], l = treasureSets(k); if (!c || byId(l, id)) throw fail('that place cannot be opened'); var p = payAll(k, [c[1]]); l.push({ data_id: id, name: '', treasure_data_ids: [] }); return { treasure_set_data_id: id, payments: p }; }); };
  [['MarkTreasure', true], ['UnmarkTreasure', false]].forEach(function (z) { handlers[TRS + z[0]] = function (req) { return edit(function (k) { var t = byId((k.inventory || {}).treasures, req.treasure_data_id); if (!t) throw fail('that treasure is not owned'); t.bookmarked = z[1]; return { treasure: t }; }); }; });
  function savedTeams(k) { return sub(sub(k, 'battle_combinations'), 'slots', []); }
  function savedTeam(k, i) { var s = savedTeams(k).filter(function (x) { return (x.index || 0) === (i || 0); })[0]; if (!s) throw fail('no team is saved there'); return s; }
  function str(t) { return t ? { string_value: t.id } : { no_string: {} }; }
  handlers[COMBO + 'SaveBattleCombination'] = function (req) { return edit(function (k) {
    var T = req.battle_team || {}, s = { index: req.slot_index || 0, name: req.name || '', treasure_data_ids: T.treasure_data_ids || [], leader_cookie_data_id: T.leader_cookie_data_id || { no_int: {} }, no_exclusive_battle_type: {}, cookie_details: (T.cookie_details || []).map(function (d) {
      var c = d.cookie_data_id, n = d.selected_topping_preset_index || 0, b = d.selected_beascuit_preset_index || 0, m = {}; wornBy(k, 'topping', c, n).forEach(function (x) { m[x.index_value.topping_slot_index || 0] = x.id; }); return { cookie_data_id: c, beascuit_id: str(wornBy(k, 'beascuit', c, b)[0]), toppings: m, topping_tart_id: str(wornBy(k, 'tart', c, n)[0]), selected_topping_preset_index: n, selected_beascuit_preset_index: b, topping_set_id: str(wornBy(k, 'set', c, n)[0]) }; }) };
    k.battle_combinations.slots = savedTeams(k).filter(function (x) { return (x.index || 0) !== s.index; }).concat([s]); return { slot: s }; }); };
  handlers[COMBO + 'LoadBattleCombination'] = function (req) { return edit(function (k) {
    var s = savedTeam(k, req.slot_index), out = { payments: [], equipped_beascuits: [], detached_beascuits: [], equipped_toppings: [], detached_toppings: [], equipped_topping_tarts: [], detached_topping_tarts: [], equipped_topping_sets: [], detached_topping_sets: [] }, name = { topping: 'toppings', tart: 'topping_tarts', set: 'topping_sets', beascuit: 'beascuits' };
    (s.cookie_details || []).forEach(function (d) { if (!byId(k.cookies.acquired, d.cookie_data_id)) return; var id = function (f) { return (d[f] || {}).string_value; }, a = outfit(k, d.cookie_data_id, d.selected_topping_preset_index, { topping: slotsOf(d.toppings), tart: id('topping_tart_id'), set: id('topping_set_id') }), b = outfit(k, d.cookie_data_id, d.selected_beascuit_preset_index, { beascuit: id('beascuit_id') });
      [a, b].forEach(function (r) { out.payments = out.payments.concat(r.p); Object.keys(r.on).forEach(function (kind) { out['equipped_' + name[kind]] = out['equipped_' + name[kind]].concat(r.on[kind]); out['detached_' + name[kind]] = out['detached_' + name[kind]].concat(r.off[kind]); }); }); });
    out.battle_team = { cookie_details: (s.cookie_details || []).map(function (d) { return { cookie_data_id: d.cookie_data_id, selected_topping_preset_index: d.selected_topping_preset_index || 0, selected_beascuit_preset_index: d.selected_beascuit_preset_index || 0 }; }), treasure_data_ids: s.treasure_data_ids, leader_cookie_data_id: s.leader_cookie_data_id }; return out; }); };
  handlers[COMBO + 'ChangeBattleCombinationSlotName'] = function (req) { return edit(function (k) { savedTeam(k, req.slot_index).name = req.name || ''; return { slot_index: req.slot_index || 0, name: req.name, battle_type: req.battle_type || 0 }; }); };
  handlers[COMBO + 'ResetBattleCombinationSlot'] = function (req) { return edit(function (k) { var s = savedTeam(k, req.slot_index); k.battle_combinations.slots = savedTeams(k).filter(function (x) { return x !== s; }); return { slot_index: req.slot_index || 0, battle_type: req.battle_type || 0 }; }); };
  /* once per save: gear from before gets what it lacked, and Topping bonuses that were stored as values become shares */
  function tidyGear(k) {
    var inv = sub(k, 'inventory'), g = gear(); comboSlot(k); treasureSets(k);
    if (!(k.repaired || {}).shares) { var by = {}; Object.keys(modes().subs).forEach(function (p) { modes().subs[p].forEach(function (s) { by[s[0]] = s; }); }); (inv.toppings || []).forEach(function (t) { (t.sub_options || []).forEach(function (o) { var s = by[o.data_id]; if (s && s[2] > s[1]) o.passive_value_ratio = Math.max(0, Math.min(1, Math.round((o.passive_value_ratio - s[1]) / (s[2] - s[1]) * 100) / 100)); }); }); sub(k, 'repaired').shares = 1; }
    (inv.topping_tarts || []).forEach(function (t) { if (!t.option || !g.tartOptions[t.option.data_id]) t.option = newTart(k, t.data_id).option; if (!t.marker) t.marker = { no_favorite_marker_value: {} }; if (g.tarts[t.data_id]) legendary(t); });
    (inv.beascuits || []).forEach(function (t) { if (!(t.slots || []).length) { var n = newBeascuit(k, t.data_id); t.slots = n.slots; t.experience = n.experience; } if (!t.marker) t.marker = { no_favorite_marker_value: {} }; });
  }

  /* what the save says about the modes when the kingdom is sent */
  function battleModes(k) { tidyGear(k); mine(k); menace(k); alliance(k); mazeSeason(k); trials(k); if (intOf((k.ocean || {}).map_data_id) !== undefined) ocean(k); }


  /* ---- everything else. A request without a handler of its own is answered from what the game itself says about it: its message
   * descriptions (what is asked, what is answered, what the save can hold) and its tables (crk-rules.json: what every thing costs
   * and gives). It pays, gives, notes in the save what was claimed, opened, chosen or cleared, and tells the client. */
  var RULES = null, SHAPE = null;
  function rules() {
    if (RULES) return RULES;
    var x = new XMLHttpRequest(); x.open('GET', 'crk-rules.json', false); x.send();
    var t = JSON.parse(x.responseText), by = {};
    Object.keys(t).forEach(function (n) { var words = split(n.replace(/Data$/, '')); t[n].rows.forEach(function (r, i) {
      var row = { table: n, words: words, cols: t[n].cols, ids: r[0], gives: r[1], costs: r[2], n: i };
      r[0].forEach(function (v, c) { if (v) (by[v] || (by[v] = [])).push([row, c]); }); }); });
    return RULES = by;
  }
  function split(name) { return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split('_').filter(function (w) { return w && !/^(data|id|ids|info|request|service|kingdom|user|value|the|of|and)$/.test(w); }).map(function (w) { return w.replace(/ies$/, 'y').replace(/s$/, ''); }); }
  function shared(a, b) { return a.filter(function (w) { return b.indexOf(w) >= 0; }).length; }
  /* where in the save each kind of message lives, and the lists of plain ids */
  function shape() {
    if (SHAPE) return SHAPE;
    var S = loadSchema(), at = {}, lists = [], walk = function (type, path) {
      if (path.length > 3) return;
      (S.messages[type] || { f: [] }).f.forEach(function (f) {
        var p = path.concat(f[1]), rep = f[3] === REPEATED, m = f[4] && S.messages[f[4]];
        if (f[2] === T.MESSAGE) {
          if (/^ck\.(Time|Empty)$/.test(f[4]) || /\.(Reward|Payment)$/.test(f[4]) || (m && m.map)) return;
          (at[f[4]] || (at[f[4]] = [])).push({ path: p, list: rep }); if (!rep) walk(f[4], p);
        } else if (rep && f[2] === T.INT32) lists.push({ path: p, words: split(f[1]) });
      });
    };
    walk('ck.game.Kingdom', []); return SHAPE = { at: at, lists: lists };
  }
  function reach(k, path, make) { for (var o = k, i = 0; i < path.length && o; i++) { if (o[path[i]] === undefined && make) o[path[i]] = i === path.length - 1 ? make() : {}; o = o[path[i]]; } return o; }
  function flatten(type, req) {       /* the request as a flat list: [field, value, position in its list] */
    var S = loadSchema(), out = [], m = S.messages[type] || { f: [] };
    m.f.forEach(function (f) {
      var v = req[f[1]]; if (v === undefined || v === null) return;
      if (f[2] === T.MESSAGE) { if (!/Report|Detail|Participant/.test(f[4])) [].concat(v).forEach(function (x, i) { flatten(f[4], x).forEach(function (a) { out.push([a[0] === 'key' || a[0] === 'value' ? f[1] : a[0], a[1], f[3] === REPEATED ? i : a[2]]); }); }); }
      else if (f[2] === T.INT32 || f[2] === T.INT64) [].concat(v).forEach(function (x, i) { out.push([f[1], Number(x), f[3] === REPEATED ? i : -1]); });
      else if (f[2] === T.STRING && f[3] !== REPEATED) out.push([f[1], v, -1]);
    });
    return out;
  }
  /* the table row a value of the request is about: the one whose table and column are named most like the request, never a guess
   * between equals */
  function ruleFor(words, field, value, others) {
    var best = null, top = 0, tie = false, fw = split(field), big = value > 1e6, need = big ? 2 : 6;
    (rules()[value] || []).forEach(function (c) {
      var row = c[0], col = split(row.cols[c[1]]), named = fw.length ? shared(fw, col.length ? col : row.words) : 0;
      if (!big && !(named && named === fw.length)) return;
      var score = 2 * named + shared(words, row.words) * 2 - (row.words.length - shared(words, row.words)) * 0.5 + (row.cols[c[1]] === 'Id' ? 1 : 0);
      score -= Math.max(0, col.length - named) * 0.5;        /* the island itself, not the row that only needs it first */
      others.forEach(function (o) { if (o !== value && o > 0 && row.ids.indexOf(o) >= 0) score += 3; });
      if (score > top) { top = score; best = row; tie = false; } else if (score === top && best !== row) tie = true;
    });
    return tie || top < need ? null : best;
  }
  function rowsFor(words, list) {
    var out = [], ones = list.filter(function (a) { return a[2] < 0 && typeof a[1] === 'number'; }).map(function (a) { return a[1]; }), many = list.filter(function (a) { return a[2] >= 0 && typeof a[1] === 'number'; });
    var groups = {}; many.forEach(function (a) { (groups[a[2]] || (groups[a[2]] = [])).push(a); });
    var find = function (as, others) { var best = null; as.forEach(function (a) { if (typeof a[1] !== 'number' || a[1] <= 0 || /count|amount|quantity|slot|index$/.test(a[0]) && a[1] < 1e6) return; best = best || ruleFor(words, a[0], a[1], others); }); return best; };
    var g = Object.keys(groups);
    if (g.length) g.forEach(function (i) { var r = find(groups[i], ones.concat(groups[i].map(function (a) { return a[1]; }))); if (r && out.indexOf(r) < 0) out.push(r); });
    if (!out.length) { var r = find(list.filter(function (a) { return a[2] < 0; }), ones); if (r) out.push(r); }
    return out;
  }
  function won(k, list) { return giveAll(k, (list || []).filter(function (r) { return r[2] === undefined || Math.random() * 100 < r[2]; })); }
  function plain(r) { var o = []; Object.keys(r.gives).forEach(function (n) { if (n !== 'first' && n !== 'start') o = o.concat(r.gives[n]); }); return o; }
  function teamGains(k, team, exp) {     /* every Cookie of the team learns from a won battle, up to the highest level */
    var top = data().cookieExp[data().cookieExp.length - 1], out = [];
    ((team || {}).cookie_details || []).forEach(function (t) {
      var c = byId(k.cookies.acquired, t.cookie_data_id), n = c ? Math.min(exp || 0, top - Number(c.experience || 0)) : 0;
      if (n > 0) out.push(giveExp(k, c.data_id, n));
    }); return out;
  }
  function keyOf(type) { var f = (loadSchema().messages[type] || { f: [] }).f, k = f.filter(function (x) { return x[1] === 'data_id'; })[0] || f.filter(function (x) { return x[1] === 'id'; })[0] || f.filter(function (x) { return /_data_id$/.test(x[1]) && x[2] === T.INT32; })[0]; return k && k[1]; }
  var RUN = /\.Ongoing\w*(Battle|Dungeon|Raid|Run|Task|Stage|Game)$/;
  function general(path, req, rpc) {
    var S = loadSchema(), svc = path.split('/')[1].replace(/^ck\.game\./, '').replace(/Service$/, ''), method = path.split('/')[2], words = split(method).concat(split(svc)).filter(function (w, i, a) { return a.indexOf(w) === i; });
    var fields = (S.messages[rpc[1]] || { f: [] }).f, reqFields = (S.messages[rpc[0]] || { f: [] }).f, list = flatten(rpc[0], req), numbers = list.filter(function (a) { return typeof a[1] === 'number'; }).map(function (a) { return a[1]; });
    if (reqFields.some(function (f) { return /billing|receipt/i.test(f[1] + (f[4] || '')) && req[f[1]] && Object.keys(req[f[1]]).some(function (n) { return n !== 'no_value'; }); })) throw fail('real-money purchases need the online store');
    var run = fields.filter(function (f) { return f[2] === T.MESSAGE && f[3] !== REPEATED && RUN.test(f[4]); })[0];
    var money = fields.filter(function (f) { return f[3] === REPEATED && f[4] === 'ck.game.Payment'; }), prizes = fields.filter(function (f) { return f[3] === REPEATED && f[4] === 'ck.game.Reward'; });
    var res = {};
    var looking = /^(Get|Check|Search|Is[A-Z]|View|Enter|Visit|Listen|Update\w*(State|States|Info|s)$|UpdatePvp$)/.test(method);
    return edit(function (k) {
      var running = sub(k, 'running'), now = running[svc];
      if (/^GetOngoing/.test(method)) { if (!now) throw fail('no battle is running'); res = JSON.parse(JSON.stringify(now.answer)); return res; }
      if (/^(Fail|GiveUp|Quit|Cancel)/.test(method) && now) { delete running[svc]; return echo(k); }
      var rows = looking ? [] : rowsFor(words, list), spent = [], got = { first: [], other: [] };
      if (/^Start/.test(method) && run) return start(k, rows);
      if (/^(Complete|Finish|PreFinish)/.test(method) && now && (reqFields.some(function (f) { return f[2] === T.STRING && req[f[1]] === now.id; }) || !reqFields.some(function (f) { return f[2] === T.STRING && /id$/.test(f[1]); }))) return finish(k, now);
      if (!looking) {
        if (/^Purchase/.test(method) && prizes.length && !rows.some(function (r) { return r.costs.length; })) throw fail('there is no price in the game\'s tables for this');
        var times = Math.max(1, Number(req.quantity || req.count || req.purchase_count || req.play_count || req.amount || req.exchange_amount || req.trial_count || req.use_count || 1)), once = /^(Clear|Complete|Receive|Claim|Open|Unlock|Acquire)/.test(method), claims = sub(k, 'claimed');
        rows.forEach(function (r) {
          var key = r.table + ':' + r.ids.join(','), first = !claims[key];
          if (once && !/^Unlock/.test(method) || !prizes.length) times = 1;
          if (once && prizes.length && Object.keys(r.gives).length) {
            if (/Daily|Weekly|Attend|Advertisement/.test(method + r.table)) first = claims[key] !== Math.floor(Date.now() / 864e5);
            if (!first) throw fail('already received');
            claims[key] = Math.floor(Date.now() / 864e5);
          } else if (prizes.length && r.gives.first) claims[key] = 1;
          if (money.length) spent = spent.concat(payAll(k, r.costs.map(function (c) { return [c[0], c[1] * times]; })));
          if (prizes.length) { for (var i = 0; i < times; i++) got.other = got.other.concat(won(k, plain(r))); if (first) got.first = got.first.concat(won(k, r.gives.first)); }
        });
        if (!rows.length && (prizes.length || money.length) && !seen['?' + path]) { seen['?' + path] = 1; console.warn('[crk] no price or reward found for ' + method + ' ' + JSON.stringify(req).slice(0, 200)); }
        remember(k);
      }
      if (money.length) res[money[0][1]] = spent;
      var firstField = prizes.filter(function (f) { return /first/.test(f[1]); })[0], other = prizes.filter(function (f) { return f !== firstField; })[0];
      if (firstField && got.first.length) { res[firstField[1]] = got.first; got.first = []; }
      if (other) res[other[1]] = got.first.concat(got.other); else if (firstField) res[firstField[1]] = (res[firstField[1]] || []).concat(got.other);
      return echo(k);
    });
    /* notes in the save: lists of ids that were unlocked, cleared, received; the one thing that was chosen */
    function remember(k) {
      var verb = method.match(/^[A-Z][a-z]+/)[0], noun = split(method.slice(verb.length));
      list.forEach(function (a) {
        if (typeof a[1] !== 'number' || !/id$|ids$|level$|index$|indices$/.test(a[0])) return;
        var fw = split(a[0]), done = { Unlock: 'unlocked', Clear: 'cleared rewarded', Complete: 'completed rewarded', Receive: 'rewarded received', Purchase: 'purchased', Open: 'opened', Set: 'selected bookmarked' }[verb]; if (!done) return;
        var hit = shape().lists.map(function (l) { return [l, shared(fw, l.words) === fw.length && done.split(' ').some(function (d) { return l.words.indexOf(d) >= 0; }) ? fw.length * 2 + shared(noun, l.words) - l.words.length * 0.1 : 0]; }).sort(function (x, y) { return y[1] - x[1]; })[0];
        if (hit && hit[1] > 0) { var l = reach(k, hit[0].path, function () { return []; }); if (!has(l, a[1])) l.push(a[1]); }
      });
      if (/^(Update|Set|Change|Equip|Select)$/.test(verb)) {     /* the chosen picture, title, frame ... */
        var ids = list.filter(function (a) { return /data_id$/.test(a[0]) && a[2] < 0; });
        if (ids.length === 1) Object.keys(shape().at).forEach(function (t) { shape().at[t].forEach(function (p) {
          var n = p.path[p.path.length - 1]; if (p.list || !/^selected_/.test(n) || split(n).filter(function (w) { return w !== 'selected'; }).join() !== noun.join() || keyOf(t) !== 'data_id') return;
          var home = reach(k, p.path.slice(0, -1), function () { return {}; }); home[n] = { data_id: ids[0][1] }; if (/_value$/.test(n)) delete home['no_' + n.replace(/_value$/, '')];
        }); });
      }
    }
    /* the entry of the save that the request names, changed the way it asks */
    function entry(k, type) {
      var p = (shape().at[type] || []).filter(function (x) { return x.list; })[0], key = keyOf(type); if (!p || !key) return [];
      var stem = split(type.replace(/^.*\./, '')), l = reach(k, p.path, function () { return []; }), tf = S.messages[type].f, out = [];
      list.forEach(function (a) {
        if (typeof a[1] === 'string' ? key !== 'id' : !/id$|ids$/.test(a[0])) return;
        if (a[0] !== key && a[0] !== key + 's' && shared(split(a[0]), stem) < Math.max(1, split(a[0]).length)) return;
        var e = l.filter(function (x) { return x[key] === a[1]; })[0];
        if (!e) { if (key === 'id' || looking || type === 'ck.game.Cookie') return; e = {}; e[key] = a[1]; tf.forEach(function (f) { if (f[4] === 'ck.Time' && f[5] == null) e[f[1]] = nowTime(); }); l.push(e); }
        reqFields.forEach(function (f) { if (f[2] === T.MESSAGE || f[1] === a[0]) return; var to = tf.filter(function (x) { return x[1] === f[1] && x[3] === f[3]; })[0]; if (to) e[to[1]] = req[f[1]] === undefined ? (f[3] === REPEATED ? [] : f[2] === T.BOOL ? false : f[2] === T.STRING ? '' : 0) : req[f[1]]; });
        if (/^Mark/.test(method)) e.bookmarked = true; if (/^Unmark/.test(method)) e.bookmarked = false;
        if (out.indexOf(e) < 0) out.push(e);
      });
      return out;
    }
    function echo(k) {
      fields.forEach(function (f) {
        var n = f[1], v; if (res[n] !== undefined || n === 'additional_events') return;
        if (f[2] !== T.MESSAGE) {
          v = req[n]; if (v === undefined) reqFields.forEach(function (q) {
            if (v !== undefined || q[2] !== f[2] || req[q[1]] === undefined || !(n.slice(-q[1].length) === q[1] || n.slice(-q[1].length - 1) === q[1] + 's' || split(n).slice(-split(q[1]).length).join() === split(q[1]).join() && split(q[1]).length)) return;
            v = req[q[1]]; if (f[3] === REPEATED && !Array.isArray(v)) v = [v]; else if (f[3] !== REPEATED && Array.isArray(v)) v = v[0];
          });
          if (v !== undefined) res[n] = v; else if (f[2] === T.BOOL && /success/.test(n)) res[n] = true;
          return;
        }
        if (/\.(Reward|Payment)$/.test(f[4])) return;
        var places = shape().at[f[4]] || [], one = places.filter(function (p) { return !p.list; });
        if (one.length > 1) one = one.filter(function (p) { return p.path[p.path.length - 1].replace(/_value$/, '') === n.replace(/_value$/, ''); });
        if (f[3] !== REPEATED && one.length === 1 && f[5] == null) { v = reach(k, one[0].path); if (v) res[n] = v; return; }
        if (!places.some(function (p) { return p.list; })) return;
        if (f[3] === REPEATED && looking && !list.length) { v = reach(k, places.filter(function (p) { return p.list; })[0].path); if (v) res[n] = v; return; }
        v = entry(k, f[4]); if (v.length) res[n] = f[3] === REPEATED ? v : v[0];
      });
      return res;
    }
    /* battles outside the story: started with a team, finished with a reward from the row of what was fought */
    function start(k, rows) {
      var b = {}, id = uuid(), row = rows[0], node = modes().towerNodes[req.node_data_id], landCol = row ? row.cols.indexOf('LandId') : -1;
      var fights = fields.some(function (f) { return f[4] === 'ck.game.BattleTeamDetail'; }), team = fights ? fighters(k, req, battleTypeOf(path.split(/[./]/).slice(-2).join('_').replace(/Service/, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split('_'), req)) : null;
      var named = function (n, type) {       /* the request's value for a field that is called alike, whole or at its end */
        if (req[n] !== undefined && typeof req[n] !== 'object' || Array.isArray(req[n])) return req[n]; var q = reqFields.filter(function (x) { return x[2] === type && x[3] !== REPEATED && req[x[1]] !== undefined && n.slice(-x[1].length - 1) === '_' + x[1]; })[0]; return q ? req[q[1]] : undefined; };
      var fill = function (type, o) { (S.messages[type] || { f: [] }).f.forEach(function (f) {
        if (o[f[1]] !== undefined) return;
        if (f[2] === T.STRING && /(^|_)id$/.test(f[1])) o[f[1]] = id; else if (/seed/.test(f[1])) o[f[1]] = Math.random() * 0x7fffffff | 0;
        else if (f[4] === 'ck.Time' && /start|begun|created/.test(f[1])) o[f[1]] = nowTime();
        else if (f[2] !== T.MESSAGE && named(f[1], f[2]) !== undefined) o[f[1]] = named(f[1], f[2]);
        else if (f[1] === 'land_data_id' && landCol >= 0) o[f[1]] = row.ids[landCol];
        else if (f[4] === 'ck.game.OptionalInt' && f[1].slice(-4) === '_opt') { var v1 = named(f[1].slice(0, -4), T.INT32); o[f[1]] = v1 !== undefined ? { int_value: v1 } : { no_int: {} }; }
        else if (f[1] === 'episode_node_data_id' && f[4] === 'ck.game.OptionalInt') o[f[1]] = req.episode_node_data_id ? { int_value: req.episode_node_data_id } : { no_int: {} };
      }); return o; };
      var parts = (S.messages[run[4]] || { f: [] }).f, kinds = parts.filter(function (f) { return f[2] === T.MESSAGE && f[5] != null && f[1].indexOf('no_') !== 0 && f[4] !== 'ck.Empty'; });
      if (kinds.length && kinds.length === parts.length) { var c = kinds.map(function (f) { return [f, shared(split(f[1]), split(method))]; }).sort(function (x, y) { return y[1] - x[1]; })[0][0]; b[c[1]] = fill(c[4], {}); }
      else fill(run[4], b);
      var land = data().lands[req.land_data_id || b.land_data_id]; if (land && 'land_data_id' in b === false && parts.some(function (f) { return f[1] === 'land_data_id'; })) b.land_data_id = req.land_data_id;
      if (money.length && (node || row)) res[money[0][1]] = payAll(k, node ? node[2] : row.costs);
      res[run[1]] = b;
      fields.forEach(function (f) { if (f[4] === 'ck.game.BattleTeamDetail' && f[3] !== REPEATED) res[f[1]] = teamDetail(k, team); });
      echo(k);
      running_(k)[svc] = { id: id, req: req, team: team, table: row && row.table, key: row && row.ids.join(','), first: row ? row.gives.first || [] : [], other: row ? plain(row) : [], exp: land ? land.exp : 100, answer: JSON.parse(JSON.stringify(res)) };
      return res;
    }
    function running_(k) { return sub(k, 'running'); }
    function finish(k, now) {
      var lost = req.is_clear === false || 'is_clear' in reqBools() && !req.is_clear || (req.battle_report || {}).is_quit || (req.battle_report || {}).is_timeout, claims = sub(k, 'claimed'), key = now.table + ':' + now.key, first = !claims[key];
      if (!/^PreFinish/.test(method)) delete running_(k)[svc]; else return echo(k);
      if (!lost) {
        var floor = modes().towerNodes[now.req.node_data_id] && /^TowerAdventure/.test(svc) && clearFloor(k, now.req.node_data_id); if (floor) res.max_cleared_floor = floor.floor;
        var f1 = floor ? floor.first : first ? won(k, now.first) : [], o = (floor ? floor.rewards : won(k, now.other)).concat(teamGains(k, now.team, now.exp)); claims[key] = 1;
        var ff = prizes.filter(function (f) { return /first/.test(f[1]); })[0], of = prizes.filter(function (f) { return f !== ff; })[0];
        if (ff) res[ff[1]] = f1; if (of) res[of[1]] = (ff ? [] : f1).concat(o);
      }
      /* the record of what was fought: its ids from the start of the battle, its highest level raised */
      Object.keys(now.req).forEach(function (n) { if (req[n] === undefined && typeof now.req[n] !== 'object') { req[n] = now.req[n]; } });
      list = list.concat(flatten(path.replace(/.*/, startType(now)), now.req)); reqFields = reqFields.concat((S.messages[startType(now)] || { f: [] }).f);
      echo(k);
      fields.forEach(function (f) { var r = res[f[1]]; if (f[2] !== T.MESSAGE || !r || Array.isArray(r) || !/Record|State|Adventure$/.test(f[4]) || lost) return;
        S.messages[f[4]].f.forEach(function (x) { if (!/^(max|highest)_/.test(x[1])) return; var v = req[split(x[1]).slice(-1)[0]] || Object.keys(now.req).filter(function (q) { return shared(split(q), split(x[1])); }).map(function (q) { return now.req[q]; })[0]; if (!(v > 0)) return;
          if (x[4] === 'ck.game.OptionalInt') r[x[1]] = { int_value: v }; else if (x[2] === T.INT32) r[x[1]] = Math.max(r[x[1]] || 0, v); }); });
      return res;
    }
    function reqBools() { var o = {}; reqFields.forEach(function (f) { if (f[2] === T.BOOL) o[f[1]] = 1; }); return o; }
    function startType(now) { return now.type || (now.type = (S.rpcs[path.replace(/\/(Complete|Finish)(\w+)$/, '/Start$2')] || [''])[0]); }
  }
  Module.crkHandlers = handlers;

  var seen = {};
  function logRpc(path, req) {
    if (!seen[path]) {
      seen[path] = 1;
      console.log('[crk] rpc ' + path + ' ' + JSON.stringify(req).slice(0, 600));
      try {
        var l = JSON.parse(localStorage.getItem(LOG_KEY) || '[]'); l.push({path: path, req: req}); localStorage.setItem(LOG_KEY, JSON.stringify(l.slice(-500)));
      } catch (e) {}
    }
  }

  Module.crkRpc = function (uri, headerText, body) {
    var S = loadSchema();
    var path = uri.replace(/^[a-z]+:\/\/[^/]+/i, '').split('?')[0];
    var rpc = S.rpcs[path];
    if (!rpc) {
      console.log('[crk] non-gRPC request ' + uri + ' (' + body.length + ' bytes)');
      return {status: 404, headers: {'content-type': 'text/plain'}, body: new Uint8Array(0), trailers: {}};
    }
    var msgs = unframe(body);
    var req = msgs.length ? decode(rpc[0], msgs[0]) : {};
    logRpc(path, req); NOW = { path: path, req: req };
    var resObj = {}, status = 0, message = '', why = 0;
    var h = handlers[path];
    if (!h && !rpc[2]) h = function (q) { return general(path, q, rpc); };
    var failed = function (e) {
      if (e.grpc || handlers[path]) { if (e.grpc) console.warn('[crk] refused ' + path + ': ' + e.message); else console.error('[crk] handler ' + path, e); status = e.grpc || 13; message = String(e.message || e); why = e.grpc ? reason(message) : 1; }
      else { console.error('[crk] general answer ' + path, e); resObj = {}; }       /* a slip in the general answer must not stop the game */
    };
    if (h) {
      try { resObj = h(req, {save: loadSave(), persist: persist, path: path}) || {}; } catch (e) { failed(e); }
      if (typeof resObj.then === 'function') return { pending: resObj.then(function (o) { resObj = o || {}; return answer(); }, function (e) { resObj = {}; failed(e); return answer(); }) };       /* it waits for the friends' server (crk-social.js) */
    } else if (!seen['!' + path]) { seen['!' + path] = 1; console.log('[crk] no handler for ' + path + ' ' + JSON.stringify(req).slice(0, 400)); }
    return answer();
    function answer() {
      /* the client reads sub-messages (additional_events above all) without checking that they are there */
      if (!rpc[2] && !status) resObj = withDefaults(rpc[1], resObj, 12);
      /* A server stream sends the messages its handler returns (an array, or one object) and then ends; a
       * stream without a handler sends none. */
      var out;
      if (rpc[2]) {
        var list = !h ? [] : Array.isArray(resObj) ? resObj : [resObj];
        var parts = list.map(function (o) { return frame(encode(rpc[1], o)); }), n = 0;
        parts.forEach(function (q) { n += q.length; });
        out = new Uint8Array(n); n = 0;
        parts.forEach(function (q) { out.set(q, n); n += q.length; });
      } else out = frame(encode(rpc[1], resObj));
      /* the game sets its server clock from this header alone; without it the clock stays at year 1 and every sale period is over */
      var now = String(Date.now()), tr = {'grpc-status': String(status), 'server-date-time': now};
      if (message) tr['grpc-message'] = message;
      if (why) tr['kingdom-error-code'] = String(why);
      var hdrs = {'content-type': 'application/grpc', 'server-date-time': now};
      if (rpc[2] && h) hdrs['x-crk-stream'] = '1';   /* keep the stream open (shim_yaha.c) */
      return {status: 200, headers: hdrs, body: out, trailers: tr};
    }
  };

  /* ---- the DevPlay account server (plain HTTP on the in-page network; see network.js and
   * mods/offline_resources.c). Guest login only: one local guest account, kept in localStorage. */
  var ACCOUNT_KEY = 'crk.account.v2';
  function account() {
    var a = null;
    try { a = JSON.parse(localStorage.getItem(ACCOUNT_KEY) || 'null'); } catch (e) { a = null; }
    if (!a) {
      var uuid = function () {
        var h = []; for (var i = 0; i < 16; i++) h.push(Math.floor(Math.random() * 256));
        h[6] = (h[6] & 15) | 64; h[8] = (h[8] & 63) | 128;
        var x = h.map(function (b) { return (b < 16 ? '0' : '') + b.toString(16); }).join('');
        return x.slice(0, 8) + '-' + x.slice(8, 12) + '-' + x.slice(12, 16) + '-' + x.slice(16, 20) + '-' + x.slice(20);
      };
      a = { mid: uuid(), guest_secret: uuid().replace(/-/g, ''), created: Date.now() };
      localStorage.setItem(ACCOUNT_KEY, JSON.stringify(a));
    }
    return a;
  }
  function loginResponse() {
    var a = account();
    /* tokens are JWTs: the game decodes their payload (claims) as JSON */
    var b64 = function (o) { return btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'); };
    var now = Math.floor(Date.now() / 1000);
    var jwt = function (kind) {
      return b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ sub: a.mid, mid: a.mid, typ: kind, iss: 'crk-offline', iat: now,
        exp: now + 3650 * 86400, login_type: 'guest', country_code: 'US' }) + '.b2ZmbGluZQ';
    };
    var token = jwt('token');
    return {
      success: true, code: 20000,
      refresh_token: jwt('refresh'), game_access_token: jwt('game'), oven_access_token: jwt('oven'),
      token: token, member: { mid: a.mid, devsisters_id: '', nickname: '', email: '', login_type: 'guest' },
      link_status: [], guest_secret: a.guest_secret, fb_token_invalid: false, fallback_email: '', is_join: false,
      login_type: 'guest', country_code: 'US', duplicate_game: null, duplicate_token: '', remote_configs: [],
      terms_type: '', terms_region: '', terms_contents: [], device_secret: 'offline-device-secret',
      allow_ad_push_day: false, allow_ad_push_night: false, obfuscated_account_id: a.mid
    };
  }
  var httpLog = [];
  Module.crkHttp = function (req) {
    var bodyText = '';
    try { bodyText = new TextDecoder().decode(req.body || new Uint8Array(0)); } catch (e) {}
    httpLog.push({ t: Date.now(), host: req.host, method: req.method, path: req.path, body: bodyText.slice(0, 2000) });
    if (httpLog.length > 200) httpLog.shift();
    try { localStorage.setItem('crk.httplog', JSON.stringify(httpLog)); } catch (e) {}
    console.log('[crkHttp] ' + req.method + ' ' + req.host + req.path + ' ' + bodyText.slice(0, 300));
    if (/^(account|reception)\./.test(req.host)) {
      if (/login|refresh|token|session/i.test(req.path)) return { status: 200, body: JSON.stringify(loginResponse()) };
      return { status: 200, body: JSON.stringify({ success: true, code: 20000 }) };
    }
    return { status: 200, body: '{}' };
  };

  Module.crkCodec = {gameStarted: gameStarted, gameEnded: gameEnded, decode: decode, encode: encode, schema: loadSchema, frame: frame, kingdom: loadKingdom, account: account, squareTime: squareTime, isLost: function (id) { return !!modes().square.lost[id]; }};
  /* what crk-social.js needs */
  function policy(k, kind) { return Module.crkPolicy ? Module.crkPolicy(k, kind) : 0; }      /* what a decree in force takes off (or adds), 0.1 = a tenth */
  /* the Cookies the attendants send down the mine: the most rested ones, none that would be weakened by tiredness */
  function rested(k) { var B = battle().mine.set, m = mine(k); if (m.ongoing_exploration_value) return []; return m.cookies.filter(function (c) { return !digs(m, c.cookie_data_id); }).map(function (c) { return [c.cookie_data_id, hpOf(m, c)]; }).filter(function (c) { return c[1] > B.CookieMaxHp * B.CookieHpUnderRatioForExploreDebuff; }).sort(function (a, b) { return b[1] - a[1]; }).slice(0, B.ExploreEnterCookieMaxCount).map(function (c) { return c[0]; }); }
  Module.crkInner = { rested: rested, hold: hold, deliver: deliver, setBoost: function (b) { BOOST = b; }, goal: function (k, kind, v) { return GOALS[kind] ? GOALS[kind](k, v) : counts(k, 'done')[kind] || 0; }, trials: trials, begin: begin, modeRun: modeRun, either: either, teamGains: teamGains, dayCounts: dayCounts, seed: seed31, looksOf: looksOf, lookById: lookById, unpile: unpile, fighters: fighters, teamDetail: teamDetail, battleType: function (n) { return loadSchema().enums['ck.game.BattleType']['BATTLE_TYPE_' + n] || 0; }, speedUp: speedUp, hurry: hurry, handlers: handlers, edit: edit, fail: fail, sub: sub, byId: byId, give: give, giveAll: giveAll, pay: pay, payAll: payAll, itemCount: itemCount, did: did, uuid: uuid, nowTime: nowTime, at: at, openPool: openPool, midnight: seoulMidnight, me: me, summon: summon, editTown: editTown, battle: battle, data: data, account: account,
    load: loadKingdom, store: saveKingdom, defaults: withDefaults, arena: arena, tierId: tierId, gearOf: gearOf, counts: counts, castle: function (k) { var c = ((k.town || {}).structures || []).filter(function (s) { return s.data_id === 1923054227; })[0]; return c ? c.level || 0 : 0; }, now: function (n) { if (n) NOW = n; return NOW; } };
  Module.crkResetSave = function () { localStorage.removeItem(SAVE_KEY); save = null; };
})();
