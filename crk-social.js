/* Friends, chat, letters and guilds: the game's side.
 *
 * What several players share lives on the square server (square-server/social.js), reached over one WebSocket that stays open while the
 * game runs. This file asks it, turns its answers into the game's messages, and does what is this kingdom's own business: prices,
 * prizes, levels. Without the server the game goes on: lists are empty or as last seen, and what needs others is refused.
 * The server knows this player by a public name, the game by its account; call() swaps the one for the other. */
(function () {
  'use strict';
  var X = Module.crkInner, C = Module.crkCodec, H = X.handlers, P = '/ck.game.', DAY = 864e5, T = { TOWN: 60000, SHOW: 240000 };
  var ws = null, n = 0, waiting = {}, st = null, up = false, tries = 0, streams = [], rooms = {}, card = '', shown = '', shownAt = 0, ready = [], noti = Date.now() % 1e9, off = false, by = 0, lastTry = 0;
  function opt(v) { return v ? { int_value: v } : { no_int: {} }; }
  function dict(m) { var o = {}; if (!Array.isArray(m)) return m || o; m.forEach(function (e) { o[e.key] = e.value; }); return o; }      /* a table as it comes from the game */
  function val(o) { return (o || {}).int_value || 0; }
  function today() { return Math.floor((Date.now() + 324e5) / DAY); }
  function S() { return X.battle().social; }
  function here(t) { return X.at(t ? Math.max(0, Number(t) + by) : 0); }      /* the server's time on this computer's clock */

  /* ---- the line to the server */
  function rename(o, from, to) { if (o && typeof o === 'object') Object.keys(o).forEach(function (k) { if (o[k] === from) o[k] = to; else rename(o[k], from, to); }); return o; }
  function secret() { return Module.crkSecret(); }
  function connect() {
    if (off || ws || typeof WebSocket === 'undefined' || !Module.crkSecret || !(X.load() || {}).name) return;
    var w, dead = false, end = function () { if (dead) return; dead = true; if (ws === w) ws = null; up = false; var l = waiting; waiting = {}; Object.keys(l).forEach(function (k) { l[k].no(X.fail('the friends server cannot be reached')); }); wake(); tries++; setTimeout(connect, Math.min(60000, 2000 * tries * tries)); };
    lastTry = Date.now(); try { w = ws = new WebSocket(Module.crkSquareAddress() + '/square'); } catch (e) { tries++; setTimeout(connect, 60000); return; }
    w.onopen = function () { w.send(secret()); w.send('{"social":true}'); hello().then(function () { up = true; tries = 0; console.log('[crk] friends: connected'); wake(); show(); }, function () { w.close(); }); };
    w.onmessage = function (e) {
      var m = JSON.parse(e.data), q; if (m.now) by = Date.now() - m.now; if (m.you) return;
      if (m.push) return pushed(m);
      q = waiting[m.n]; delete waiting[m.n]; if (!q) return; clearTimeout(q.timer); if (m.no) q.no(X.fail(m.no)); else q.yes(m.ok);
    };
    w.onclose = w.onerror = end;
  }
  function wake() { var l = ready; ready = []; l.forEach(function (f) { f(); }); }
  function raw(op, v) {
    return new Promise(function (yes, no) {
      if (!ws || ws.readyState !== 1) return no(X.fail('the friends server cannot be reached'));
      var id = ++n, o = {}; Object.keys(v || {}).forEach(function (k) { o[k] = v[k]; }); o.n = id; o.op = op;
      waiting[id] = { yes: yes, no: no, timer: setTimeout(function () { delete waiting[id]; no(X.fail('the friends server does not answer')); if (ws) ws.close(); }, 12000) }; ws.send(JSON.stringify(o));
    });
  }
  function myId() { return st ? st.me.id : ''; }
  function call(op, v) {      /* waits a few seconds for a line that is just being opened */
    var go = function () { var q = JSON.parse(JSON.stringify(v || {})); return raw(op, st ? rename(q, X.account().mid, myId()) : q).then(function (r) { return st ? rename(r, myId(), X.account().mid) : r; }); };
    if (up) return go(); connect();
    return new Promise(function (yes, no) { var done = false, f = function () { if (!done) { done = true; if (up) go().then(yes, no); else no(X.fail('the friends server cannot be reached')); } }; if (ws) { ready.push(f); setTimeout(f, 5000); } else f(); });
  }
  /* a request answered with the server's help. fn gets its answer; without the server `else_` answers, or the request is refused */
  function over(op, v, fn, else_) {
    if (typeof WebSocket === 'undefined' || !Module.crkSecret) { if (else_) return else_(); throw X.fail('the friends server cannot be reached'); }
    var now = X.now(); return call(op, v).then(function (r) { X.now(now); return fn(r); }, function (e) { X.now(now); if (else_ && /server/.test(e.message)) return else_(); throw e; });
  }
  function news(s) { st = s; letters(); return s; }      /* the newest picture of everything that concerns this player */
  function state() { return raw('state').then(function (s) { return news(s); }); }
  function hello() { var k = X.load(); card = JSON.stringify(cardOf(k)); return raw('hello', { card: JSON.parse(card) }).then(function (s) { return news(s); }); }
  var asking = 0;
  function pushed(m) {
    if (m.push === 'state') { if (!asking) { asking = 1; setTimeout(function () { asking = 0; if (up) state().catch(function () {}); }, 150); } }
    else if (m.push === 'chat') { rename(m, myId(), X.account().mid); tell({ chatted: { chat_room_id: roomId(m.room.split(myId()).join(X.account().mid)), chat_message: spoken(m.msg) } }); }
    else if (m.push === 'on') tell({ onlined_friend_id: m.id }); else if (m.push === 'off') tell({ offlined_friend_id: m.id });
  }
  if (typeof setInterval === 'function') setInterval(function () { if (off) return; if (!up) { if (!ws && Date.now() - lastTry > 20000) connect(); return; } if (JSON.stringify(cardOf(X.load())) !== card) hello().catch(function () {}); else raw('last', { rooms: [] }).catch(function () {}); if (Date.now() - shownAt > T.SHOW) show(); }, 20000);

  /* ---- what others see of this kingdom */
  function cardOf(k) {
    var me = X.me(k || {}), c = me.custom_cookie_summary_value, looks = {}, a = ((k || {}).arena || {}), best = ((k || {}).cookies || {}).acquired || [];
    if (c) Object.keys(c.equipped_cookie_look_colors).forEach(function (id) { looks[id] = Array.from(C.encode('ck.game.CookieLookColor', c.equipped_cookie_look_colors[id])); });
    return { code: X.account().mid, name: me.name, level: me.level, points: me.kingdom_points, image: (me.profile_image || {}).data_id || 0, title: (me.profile_title_value || {}).data_id || 0, frame: (me.profile_frame_value || {}).data_id || 0,
      cookie: c ? { name: c.custom_cookie_name, voice: c.custom_cookie_voice_data_id, looks: looks } : null, rating: a.rating || 0, tier: a.rating === undefined ? 0 : X.tierId(a.rating || 0), power: teamPower(k), avatar: best[0] ? { cookie_data_id: best[0].data_id, skin_data_id: best[0].skin_data_id || 0 } : null, cake: Module.crkCakeCard ? Module.crkCakeCard(k) : {} };
  }
  function teamPower(k) { var l = (((k || {}).cookies || {}).acquired || []).map(function (c) { return 500 + Math.round(Math.sqrt(Number(c.experience || 0)) * 40) + (c.skill_level || 1) * 300 + (c.grade || 0) * 1500; }).sort(function (a, b) { return b - a; }).slice(0, 5); return l.reduce(function (a, b) { return a + b; }, 0); }      /* a rough measure: the game's own sum is made in the game */
  function user(p) {
    var c = p.card || {}, r = { id: p.id, name: c.name || '', level: c.level || 1, kingdom_points: String(c.points || 0), profile_image: { data_id: c.image || 1355791631 }, guild_join_state_summary: p.guild ? { joined: { guild_id: p.guild.id, guild_name: p.guild.name, guild_activity_points: p.guild.points || 0, joined_at: here(p.guild.joined) } } : { not_joined: {} } };
    if (c.title) r.profile_title_value = { data_id: c.title }; if (c.frame) r.profile_frame_value = { data_id: c.frame };
    if (c.cookie) { var looks = {}; Object.keys(c.cookie.looks || {}).forEach(function (id) { try { looks[id] = C.decode('ck.game.CookieLookColor', new Uint8Array(c.cookie.looks[id])); } catch (e) { looks[id] = { default: {} }; } }); r.custom_cookie_summary_value = { custom_cookie_name: c.cookie.name || 'MyCookie', custom_cookie_voice_data_id: c.cookie.voice || 0, equipped_cookie_look_colors: looks }; }
    return r;
  }
  function pvp(p) { var c = p.card || {}; return c.tier ? { activated: { tier: c.tier, pvp_season_data_id: opt(0), is_top_ranker: false, tickets: '0' } } : { not_activated: {} }; }
  function social(p) {
    return { user_summary: user(p), last_access_time: here(p.seen), is_online: !!p.online, can_receive_friend_requests: true, popularity_points: String(p.pop || 0), received_likes_count: String(p.likes || 0), pvp_summary: pvp(p), smash_summary: { not_activated: {} }, arcade_summary: { not_activated: {} },
      can_send_like: !(st && st.liked[p.id] === today()), only_friends_can_send_gifts: !!p.only, is_social_raid_unlocked: false };
  }
  /* a copy of the kingdom for visitors: only what can be seen there */
  function picture(k) {
    var kk = {}, a = k.arena || {}, deck = a.deck; ['name', 'cookies', 'town', 'league', 'profiles', 'castle', 'kingdom_prosperity', 'island', 'adventure_map', 'heroes_hall', 'ports'].forEach(function (n) { if (k[n]) kk[n] = k[n]; });
    var team = deck && (deck.cookies || []).length ? { cookie_details: deck.cookies.map(function (c) { return { cookie_data_id: c.data_id, selected_topping_preset_index: c.selected_topping_preset_index || 0, selected_beascuit_preset_index: c.selected_beascuit_preset_index || 0 }; }), treasure_data_ids: deck.treasure_data_ids || [], leader_cookie_data_id: deck.leader_cookie_data_id }
      : ((((k.battle_teams || []).filter(function (t) { return !t.battle_type; })[0] || {}).battle_teams || []).filter(function (t) { return (t.cookie_details || []).length; })[0]), foe = null;
    if (team) {
      foe = X.gearOf(k, team.cookie_details); foe.is_activated = true; foe.rating = a.rating || 0; foe.tier = X.tierId(a.rating || 0); foe.win_count = a.wins || 0; foe.defense_power = teamPower(k);
      foe.defense_deck = { cookies: team.cookie_details.map(function (d) { return { cookie: X.byId(k.cookies.acquired, d.cookie_data_id), selected_topping_preset_index: d.selected_topping_preset_index || 0, selected_beascuit_preset_index: d.selected_beascuit_preset_index || 0 }; }).filter(function (c) { return c.cookie; }),
        treasures: (team.treasure_data_ids || []).map(function (id) { return { data_id: id, level: (X.byId((k.inventory || {}).treasures, id) || { level: 1 }).level }; }), leader_cookie_data_id: team.leader_cookie_data_id || { no_int: {} } };
    }
    return { kingdom: kk, foe: foe, profile: facts(k) };
  }
  function facts(k) {      /* the kingdom's profile page */
    var place = ((k.town || {}).town_placement || {}).structure_placements || {}, env = 0, l = (k.town || {}).structures || [], a = k.arena || {}; l.forEach(function (s) { if (place[s.id]) env += S().scores[s.data_id] || 0; });
    var stars = 0; ((k.episodes || {}).groups || []).forEach(function (g) { (g.cleared_nodes || []).forEach(function () { stars += 1; }); });
    return { pvp_tier: a.rating === undefined ? 0 : X.tierId(a.rating || 0), environment_score: { town: env, island: 0 }, castle_level: X.castle(k), episode_stars_count: stars, pvp_battles: String(X.counts(k, 'done')[76] || 0) };
  }
  function pack(o) { return new Response(new Blob([JSON.stringify(o)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer().then(function (b) { var u = new Uint8Array(b), s = ''; for (var i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return btoa(s); }); }
  function unpack(t) { var u = Uint8Array.from(atob(t), function (c) { return c.charCodeAt(0); }); return new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream('gzip'))).text().then(JSON.parse); }
  function pieces(op, v, text) { var l = text.match(/[\s\S]{1,12000}/g) || [], i = 0, next = function () { var o = { i: i, of: l.length, part: l[i++] }; Object.keys(v).forEach(function (k) { o[k] = v[k]; }); return call(op, o).then(function (r) { return i < l.length ? next() : r; }); }; return next(); }
  function show() {
    shownAt = Date.now(); if (typeof CompressionStream === 'undefined') return Promise.resolve(); var o = picture(X.load()), t = JSON.stringify(o); if (t === shown) return Promise.resolve(); shown = t;
    return pack(o).then(function (b) { return pieces('show', {}, b); }).catch(function (e) { shown = ''; console.warn('[crk] friends: the kingdom could not be shown', String(e.message || e)); });
  }

  /* ---- letters: presents that waited on the server become letters in the kingdom's own mail box */
  var LANGUAGES = [0, 1, 2, 3, 4, 5, 6, 7];
  function letters() {
    if (!st || !st.inbox.length) return; var k = X.load(), keys = st.inbox.map(function (x) { return x.key; }), l = k && X.sub(k, 'letters', []); if (!l) return;
    st.inbox.forEach(function (x) {
      if (l.some(function (m) { return m.id === x.key; })) return; var what = x.kind === 'segment' ? (S().land[x.id] || [])[4] || [] : [[x.item, x.amount]], title = x.kind === 'segment' ? 'New guild land is open!' : 'A present from ' + (x.name || 'a friend'), body = x.kind === 'segment' ? 'Thank you for helping your guild grow.' : (x.name || 'A friend') + ' sent you a present.';
      l.push({ id: x.key, detail: { normal: { descriptions: LANGUAGES.map(function (t) { return { language_type: t, title: title, body: body }; }) } }, rewards: what.map(function (r) { return { item_data_id: r[0], amount: String(r[1]), is_paid: false }; }), is_rewarded: false, received_at: here(x.at), expires_at: X.at(Date.now() + 30 * DAY), exposure_policies: [] });
    });
    X.store(k); st.inbox = []; raw('take', { keys: keys }).catch(function () {}); tell(mailNews(k));
  }
  function box(k) { var now = Date.now(); k.letters = (k.letters || []).filter(function (m) { return Number(m.expires_at.current_time_millis) > now; }).slice(-200); return k.letters; }
  function mailSummary(k) { return { unrewarded_mail_exists: box(k).some(function (m) { return !m.is_rewarded; }), popup_mail_exists: false }; }
  function mailNews(k) { return { notification_added: { noti_number: String(++noti), notification: { mail_box_summary_updated: { mail_box_summary: mailSummary(k) } } } }; }
  H[P + 'MailService/GetMailBox'] = function () { return X.edit(function (k) { return { mail_box: { mails: box(k).slice().reverse() } }; }); };
  H[P + 'MailService/GetMailBoxSummary'] = function () { return X.edit(function (k) { return { mail_box_summary: mailSummary(k) }; }); };
  H[P + 'MailService/ReceiveMailRewards'] = function (req) { return X.edit(function (k) {
    var ids = req.mail_ids || [], l = box(k).filter(function (m) { return !m.is_rewarded && (!ids.length || ids.indexOf(m.id) >= 0); }), r = []; if (!l.length) throw X.fail('already received');
    l.forEach(function (m) { m.is_rewarded = true; r = r.concat(X.giveAll(k, m.rewards.map(function (x) { return [x.item_data_id, Number(x.amount)]; }))); }); return { updated_mails: l, rewards: r }; }); };

  /* ---- the game's notification stream */
  function tell(m) { streams.forEach(function (s) { s.out.push(C.frame(C.encode('ck.game.GetNotificationStreamResponse', X.defaults('ck.game.GetNotificationStreamResponse', m, 12)))); s.wake(); }); }
  function stream(s) { streams.push(s); var k = X.load() || {}; s.out.push(C.frame(C.encode('ck.game.GetNotificationStreamResponse', { stream_started: { mail_box_summary: mailSummary(k), world_chat_room_id: { channel_id: '1' } } }))); s.wake(); connect(); }
  function unstream(s) { streams = streams.filter(function (x) { return x !== s; }); }

  /* ---- friends */
  function friend(f) { return { friend_summary: social(f.who), friendship_points: String(f.points || 0), daily_random_gift_last_sent_at: here(f.gift) }; }
  function request(r) { return { friend_summary: social(r.who), requested_at: here(r.at) }; }
  function mine(s) { return rename(JSON.parse(JSON.stringify(s)), s.me.id, X.account().mid); }
  function sentToday(k) { var g = X.sub(k, 'gifts_sent'); if (g.day !== today()) { g.day = today(); g.daily = 0; g.special = 0; } return g; }
  function socialState() {
    var k = X.load() || {}, g = sentToday(k), next = X.at(X.midnight(1)), r = { friends: [], sent_friend_requests: [], received_friend_requests: [], popularity_points: '0', received_likes_count: '0', only_friends_can_send_gifts: false }, s = st && mine(st);
    if (s) r = { friends: s.friends.map(friend), sent_friend_requests: s.sent.map(request), received_friend_requests: s.got.map(request), popularity_points: String(s.me.pop), received_likes_count: String(s.me.likes), only_friends_can_send_gifts: s.me.only };
    r.sent_daily_random_gift_count = g.daily; r.sent_special_random_gift_count = g.special; r.daily_random_gift_count_next_reset_at = r.special_random_gift_count_next_reset_at = next; return r;
  }
  function people(op, v, field) { return over(op, v, function (l) { var o = {}; o[field] = l.map(social); return o; }, function () { var o = {}; o[field] = []; return o; }); }
  var Q = P + 'SocialService/', soc = function (name, f) { H[Q + name] = f; };
  soc('GetSocialState', function () { var f = function (s) { if (s) news(s); return { social_state: socialState(), pvp_summary: pvp({ card: cardOf(X.load()) }) }; }; return over('state', {}, function (s) { return f(rename(s, X.account().mid, s.me.id === X.account().mid ? myId() : s.me.id)); }, function () { return f(); }); });
  soc('SearchUsers', function (q) { return people('find', { text: q.search_string || '' }, 'searched_users'); });
  soc('GetRecommendedFriends', function () { return people('suggest', {}, 'recommended_users'); });
  function known(ids, fn) { return over('people', { ids: ids }, function (l) { return fn(l); }, function () { var me = X.account().mid; return fn(ids.indexOf(me) >= 0 ? [{ id: me, card: cardOf(X.load()), seen: Date.now(), online: true }] : []); }); }
  function one(id, field, make) { return known([id], function (l) { if (!l.length) throw X.fail('no such player'); var o = {}; o[field] = make(l[0]); return o; }); }
  soc('GetUserSummary', function (q) { return one(q.user_id, 'user_summary', user); });
  soc('GetSocialSummary', function (q) { return one(q.user_id, 'social_summary', social); });
  soc('GetUserSummaries', function (q) { return known(q.user_ids || [], function (l) { return { searched_user_ids: q.user_ids || [], existing_user_summaries: l.map(user) }; }); });
  soc('GetSocialSummaries', function (q) { return known(q.user_ids || [], function (l) { return { social_summaries: l.map(social) }; }); });
  soc('GetSocialSummariesWithPvpRating', function (q) { return known(q.user_ids || [], function (l) { var r = {}; l.forEach(function (p) { r[p.id] = q.pvp_type ? 0 : (p.card || {}).rating || 0; }); return { social_summaries: l.map(social), ratings: r }; }); });
  soc('AddFriend', function (q) { return over('ask', { id: q.friend_id }, function (r) { state().catch(function () {}); return { sent_request: request(r) }; }); });
  soc('AcceptFriendRequest', function (q) { return over('accept', { id: q.friend_id }, function (f) { state().catch(function () {}); return X.edit(function () { return { added_friend: friend(f) }; }); }); });
  [['DeleteFriend', 'unfriend'], ['CancelFriendRequest', 'unask'], ['RejectFriendRequest', 'refuse']].forEach(function (x) { soc(x[0], function (q) { return over(x[1], { id: q.friend_id }, function () { state().catch(function () {}); return { friend_id: q.friend_id }; }); }); });
  soc('SendLike', function (q) { return over('like', { id: q.receiver_id }, function (r) { if (st) st.liked[q.receiver_id] = today(); return X.edit(function () { return { receiver_id: q.receiver_id, rewards: [], receiver_popularity_points_delta: String(r.delta), changed_receiver_likes_count: String(r.likes) }; }); }); });
  soc('ChangeOnlyFriendsCanSendGifts', function (q) { return over('only', { on: !!q.enabled }, function () { if (st) st.me.only = !!q.enabled; return { enabled: !!q.enabled }; }); });
  function gift(id) { var now = Date.now(), g = S().gifts.filter(function (x) { return x[0] === id; })[0]; if (!g || (g[3] && now < g[3]) && false) throw X.fail('unknown present'); if ((g[4] && now < g[4]) || (g[5] && now > g[5])) throw X.fail('that present is over'); return g; }
  function daily(id, to, fn) {
    var g = gift(id), k = X.load(), s = sentToday(k); if (s.daily + to.length > 50) throw X.fail('no more presents today');
    var gifts = to.map(function (who) { var r = X.openPool(g[3])[0] || [1154589354, 100]; return { to: who, item: r[0], amount: r[1], data: id }; });
    return over('gift', { kind: 'daily', gifts: gifts }, function (l) { state().catch(function () {}); return X.edit(function (k) { var s = sentToday(k); s.daily += l.length; return fn(l, s); }); });
  }
  soc('SendDailyRandomGift', function (q) { return daily(q.daily_random_gift_data_id, [q.receiver_id], function (l, s) { if (!l.length) throw X.fail('already sent today'); return { receiver_id: q.receiver_id, rewards: [], sent_daily_random_gift_count: s.daily, daily_random_gift_count_next_reset_at: X.at(X.midnight(1)), daily_random_gift_last_sent_at: here(l[0].at), receiver_popularity_points: String(l[0].pop) }; }); });
  soc('SendDailyRandomGifts', function (q) { return daily(q.daily_random_gift_data_id, (q.receiver_ids || []).slice(0, 50), function (l, s) { return { rewards: [], sent_daily_random_gift_count: s.daily, daily_random_gift_count_next_reset_at: X.at(X.midnight(1)), results: l.map(function (r) { return { receiver_id: r.id, daily_random_gift_last_sent_at: here(r.at), receiver_popularity_points: String(r.pop) }; }) }; }); });
  function afford(list) { var k = X.load(); list.forEach(function (p) { if (X.itemCount(k, p[0]) < p[1]) throw X.fail('not enough of item ' + p[0]); }); }
  soc('SendSpecialRandomGifts', function (q) {
    var g = gift(q.special_random_gift_data_id), n = Math.max(1, Math.min(50, q.count || 1)), price = g[2].map(function (p) { return [p[0], p[1] * n]; }), sum = {}; afford(price); for (var i = 0; i < n; i++) X.openPool(g[3]).forEach(function (r) { sum[r[0]] = (sum[r[0]] || 0) + r[1]; });
    return over('gift', { kind: 'special', gifts: Object.keys(sum).map(function (id, i) { return { to: q.receiver_id, item: +id, amount: sum[id], data: g[0], points: i ? 0 : 50 * n }; }) }, function () { return X.edit(function (k) { var s = sentToday(k); s.special += n; return { receiver_id: q.receiver_id, payments: X.payAll(k, price), rewards: [], sent_special_random_gift_count: s.special, special_random_gift_count_next_reset_at: X.at(X.midnight(1)), cutoff_count: { no_int: {} } }; }); });
  });
  soc('SendPopularityGift', function (q) {
    var id = q.popularity_gift_data_id, n = Math.max(1, Number(q.amount || 1)), v = S().popular[id]; if (!v) throw X.fail('unknown present'); afford([[id, n]]);
    return over('gift', { kind: 'popular', gifts: [{ to: q.receiver_id, item: id, amount: n, points: v * n }] }, function (l) { return X.edit(function (k) { return { receiver_id: q.receiver_id, popularity_gift_data_id: id, amount: String(n), payments: X.payAll(k, [[id, n]]), rewards: [], receiver_popularity_points: String(l[0].pop) }; }); });
  });
  soc('GetPopularityContributionRanking', function (q) { return over('fans', { id: q.target_user_id }, function (r) { return { target_user_id: q.target_user_id, my_score: String(r.mine), top_records: r.top.map(function (x, i) { return { user_summary: user(x.who), rank: i + 1, score: String(x.score), is_hidden: !!x.hidden }; }) }; }, function () { return { target_user_id: q.target_user_id, my_score: '0', top_records: [] }; }); });
  soc('ChangeUserVisibilityInPopularityContributionRanking', function (q) { return over('hide', { id: q.target_user_id, on: !!q.is_hidden }, function () { return { target_user_id: q.target_user_id, is_hidden: !!q.is_hidden }; }); });
  soc('GetPopularityTopRanking', function () { return over('popular', {}, function (l) { return { top_records: l.map(function (x, i) { return { user_summary: user(x.who), rank: i + 1, score: String(x.score) }; }) }; }, function () { return { top_records: [] }; }); });
  function visit(id) { return over('visit', { id: id }, function (r) { if (!r.kingdom) throw X.fail('no such kingdom to visit yet'); var now = X.now(); return unpack(r.kingdom).then(function (o) { X.now(now); r.seen = o; return r; }); }); }
  soc('GetFriendKingdom', function (q) { return visit(q.friend_id).then(function (r) { var o = { friend_id: q.friend_id, kingdom: r.seen.kingdom, pvp_summary: pvp(r.who) }; if (r.guild) o.guild_summary_value = summary(r.guild); else o.no_guild_summary = {}; return o; }); });
  function page(p, f, g) { var o = JSON.parse(JSON.stringify(f || {})); o.user_summary = user(p); o.popularity_points = String(p.pop || 0); if (g) o.guild_summary_value = { id: g.id, name: g.name, profile: profile(g.profile), rank_score: '0', rank: '0', infinite_dungeon_season_data_id: 0 }; else o.no_guild_summary = {}; return o; }
  soc('GetFriendProfile', function (q) { if (q.user_id === X.account().mid) return { friend_kingdom_profile: ownPage() }; return over('visit', { id: q.user_id }, function (r) { if (!r.kingdom) return { friend_kingdom_profile: page(r.who, {}, r.guild) }; return unpack(r.kingdom).then(function (o) { return { friend_kingdom_profile: page(r.who, o.profile, r.guild) }; }); }); });
  function ownPage() { var k = X.load(), s = st && mine(st), p = s ? s.me : { id: X.account().mid, pop: 0 }; p.card = cardOf(k); return page(p, facts(k), s && s.guild); }
  H[P + 'KingdomService/GetKingdomProfile'] = function () { return { kingdom_profile: ownPage() }; };
  /* a friendly battle: the friend's team as it stood when the friend last played */
  soc('GetFriendlyPvpMatchInfo', function (q) { return visit(q.opponent_user_id).then(function (r) { var f = r.seen.foe; if (!f) throw X.fail('that player has no team yet'); f.kind = { user: { user_summary: user(r.who) } }; f.attached_podium_parts = {}; f.guild_level = r.guild ? { int_value: level(r.guild.exp) } : { no_int: {} }; return { opponent_detail: f }; }); });
  soc('SendFriendlyPvpMatchResult', function (q) { return X.edit(function () { return { opponent_user_id: q.opponent_user_id }; }); });

  /* ---- chat */
  function roomName(r) { r = r || {}; return r.one_on_one ? 'p:' + r.one_on_one.first_user_id + ':' + r.one_on_one.second_user_id : r.guild ? 'g:' + r.guild.guild_id : r.global_channel ? 'global' : 'world'; }
  function key(name) { return name[1] === ':' && name[0] === 'p' ? 'p:' + name.slice(2).split(':').sort().join(':') : name; }
  function roomId(name) { var p = name.split(':'); return rooms[key(name)] || (p[0] === 'p' ? { one_on_one: { first_user_id: p[1], second_user_id: p[2] } } : p[0] === 'g' ? { guild: { guild_id: p[1] } } : name === 'global' ? { global_channel: {} } : { world_channel: { channel_id: '1' } }); }
  function wire(r) { var name = roomName(r); rooms[key(name)] = r; return name.split(X.account().mid).join(myId() || X.account().mid); }      /* the name inside the text is not swapped by call() */
  function spoken(m) { var p = m.payload || {}, w = Object.keys(p)[0], v = p[w]; if (v && typeof v === 'object') { if (v.member) v.member.is_top_ranker = false; if (w === 'guild_role_change') { v.caused_by_inactivity = false; v.caused_by_deleted_account = false; } } return { sender: { user_id: m.from || '', user_name: m.name || '', is_top_ranker: false }, payload: p, sent_at: here(m.at) }; }
  H[P + 'ChatService/GetChatMessages'] = function (q) { var t = Number(((q.sent_before || {}).time_value || {}).current_time_millis || 0); return over('state', {}, function () { return over('history', { room: wire(q.chat_room_id), before: t ? t - by : 0, limit: q.limit || 50 }, function (l) { return { chat_room_id: q.chat_room_id, chat_messages: l.map(spoken) }; }); }, function () { return { chat_room_id: q.chat_room_id, chat_messages: [] }; }); };
  H[P + 'ChatService/Chat'] = function (q) { return over('say', { room: wire(q.chat_room_id), message: q.message || '' }, function () { return X.edit(function () { return {}; }); }); };
  H[P + 'ChatService/GetChatInfo'] = function (q) { var l = q.chat_room_ids || [], none = function (r) { return { chat_room_id: r, no_last_chat_message: {} }; }; return over('last', { rooms: l.map(wire) }, function (a) { return { chat_info_list: l.map(function (r, i) { return a[i] ? { chat_room_id: r, last_chat_message_value: spoken(a[i]) } : none(r); }) }; }, function () { return { chat_info_list: l.map(none) }; }); };

  /* ---- guilds */
  function level(exp) { var n = 1; S().levels.forEach(function (l, i) { if (exp >= l[0]) n = i + 1; }); return n; }
  function profile(p) { return { emblem_data_id: p.emblem_data_id, description: p.description, join_method: p.join_method, min_level: opt(p.min_level), min_combat_power: opt(p.min_combat_power) }; }
  function unprofile(p) { p = p || {}; return { emblem_data_id: p.emblem_data_id || 0, description: p.description || '', join_method: p.join_method || 0, min_level: val(p.min_level), min_combat_power: val(p.min_combat_power) }; }
  function member(m) {
    var a = { greeting_message: m.greeting || '' }; if (m.avatar && m.avatar.cookie_data_id) a.cookie = m.avatar; else a.no_cookie = {};
    return { social_summary: social(m.who), pvp_summary: (m.who.card || {}).power ? { summary: { combat_power: m.who.card.power } } : { no_value: {} }, role: m.role, activity_points: m.points || 0, segment_unlock_activity_points: m.segPoints || 0, avatar: a, last_attended_at: here(m.attended), relic_donation_points: String(m.donated || 0), last_chat_checked_at: here(m.chatSeen), is_last_notice_checked: !!m.noticeSeen };
  }
  function honor(g) { return { previous_season_experience: '0', current_season_experience: String(g.exp) }; }
  function master(g) { return member(g.members.filter(function (m) { return m.role === 0; })[0] || g.members[0]); }
  function points(g) { var s = seasonNow(); return g.raid && s && g.raid.season === s[0] ? trophies(g.raid.bosses) : 0; }
  function guildOf(g) { return { id: g.id, name: g.name, profile: profile(g.profile), notice: g.notice, experience: String(g.exp), honor_experiences: honor(g), rating: points(g), rank: 1, rank_ratio: 1, tier: tierOf(points(g)), is_ranked: points(g) > 0, master: master(g), member_count: g.members.length, infinite_dungeon_season_score: '0', no_guild_event_level: {} }; }
  function amounts(g) { var o = {}; Object.keys(g.relics).forEach(function (id) { o[id] = g.relics[id].n; }); return o; }
  function summary(g) { return { id: g.id, name: g.name, profile: profile(g.profile), experience: String(g.exp), honor_experiences: honor(g), rating: points(g), rank: 1, rank_ratio: 1, tier: opt(tierOf(points(g))), is_ranked: points(g) > 0, master: master(g), member_count: g.members.length, relics: amounts(g), infinite_dungeon_season_score: '0' }; }
  function guildState(s0) {
    var s = st && mine(s0 || st), k = X.load() || {}, now = Date.now(), r = { join_state: { not_joined: {} }, guild_creatable_at: X.at(0), guild_joinable_at: X.at(0), guild_join_limits: [], last_attended_at: X.at(0), battle_ticket_state: k.name || k.town ? tickets(k) : { battle_season_data_id: { no_int: {} }, tickets: '0' }, notifications: [], invites: [], join_requests: [], guild_segment_unlock_contribution_state: { last_contributed_at: X.at(0), contributed_item_amount: 0 }, notified_museums: k.notified_museums || [], no_guild_siege_season: {} };
    if (!s) return r; var me = s.guild && s.guild.members.filter(function (m) { return m.who.id === X.account().mid; })[0];
    if (me) { r.join_state = { joined: { guild: guildOf(s.guild), joined_at: here(me.joined) } }; r.last_attended_at = here(me.attended); }
    r.guild_join_limits = Object.keys(s.left).filter(function (id) { return s.left[id] + by > now; }).map(function (id) { return { guild_id: id, joinable_at: here(s.left[id]) }; });
    r.notifications = s.notes; r.invites = s.invites.map(function (i) { return { invite_id: i.id, guild_id: i.guild, invited_at: here(i.at), inviter: i.from }; }); r.join_requests = Object.keys(s.asks).map(function (id) { return { guild_id: id, requested_at: here(s.asks[id]) }; });
    if (s.segmentToday) r.guild_segment_unlock_contribution_state = { last_contributed_at: X.at(now), contributed_item_amount: s.segmentToday }; return r;
  }
  function join() { var g = st && st.guild, m = g && g.members.filter(function (x) { return x.who.id === myId(); })[0]; return m ? { joined: { guild_id: g.id, guild_name: g.name, guild_activity_points: m.points, joined_at: here(m.joined) } } : { not_joined: {} }; }
  function changes() { return { guild_changes: st && st.guild ? { level_value: level(st.guild.exp) } : { no_guild: {} } }; }
  /* the answer after joining, leaving, attending …: the newest picture, and the guild's level for the guild's bonuses */
  function after(more) { var now = X.now(); return state().then(function () { X.now(now); return X.edit(function (k) { var r = more ? more(k) : {}; r.updated_activity_state = guildState(); r.additional_events = changes(); return r; }); }); }
  var G = P + 'GuildService/', gu = function (name, f) { H[G + name] = f; }, myGuild = function (id) { if (!st || !st.guild || (id && st.guild.id !== id)) throw X.fail('no such guild'); return st.guild; };
  gu('UpdateGuildActivityState', function () { var power = function () { return { summary: { combat_power: teamPower(X.load()) } }; }; return over('state', {}, function () { return state().then(function () { var r = { guild_activity_state: guildState(), pvp_summary: power(), pending_guild_siege_season_results: [] }; if (st.notes.length) raw('read').catch(function () {}); return r; }); }, function () { return { guild_activity_state: guildState(), pvp_summary: power(), pending_guild_siege_season_results: [] }; }); });
  function guilds(op, v, field) { return over(op, v, function (l) { var o = {}; o[field] = l.map(summary); return o; }, function () { var o = {}; o[field] = []; return o; }); }
  gu('SearchGuilds', function (q) { return guilds('g.find', { text: q.search_string || '' }, 'searched_guilds'); }); gu('GetRecommendedGuilds', function () { return guilds('g.find', { text: '' }, 'recommended_guilds'); }); gu('GetGuildSummaries', function (q) { return guilds('g.get', { ids: q.guild_ids || [] }, 'summaries'); });
  gu('GetGuildSummary', function (q) { return over('g.get', { ids: [q.guild_id] }, function (l) { if (!l.length) throw X.fail('no such guild'); return { summary: summary(l[0]) }; }); });
  gu('GetGuildMembers', function (q) { return over('g.get', { ids: [q.guild_id] }, function (l) { if (!l.length) throw X.fail('no such guild'); return { guild_id: q.guild_id, members: l[0].members.map(member) }; }); });
  gu('GetGuildTopRanking', function (q) { return over('g.find', { text: '' }, function (l) { var want = (q.guild_id_opt || {}).string_value, all = l.map(function (g, i) { return { guild_summary: summary(g), rank: i + 1, score: String(g.exp) }; }), m = all.filter(function (x) { return x.guild_summary.id === want; })[0], o = { top_records: all }; if (m) o.my_guild_record_value = m; else o.no_my_guild_record = {}; return o; }, function () { return { top_records: [], no_my_guild_record: {} }; }); });
  gu('CheckGuildNameExists', function (q) { return over('g.free', { name: q.guild_name || '' }, function (r) { return { exists: !r.free }; }); });
  function firstTown() {      /* the guild's four buildings, each in the middle of the land that is there for it */
    var c = {}; [[1468989240, 88, 42, 28, 28, 28], [1831732968, 32, 100, 32, 32, 32], [2132231415, 63, 66, 8, 8, 8], [1143527278, 95, 78, 10, 10, 10]].forEach(function (b) { c[X.uuid()] = b; });
    var p = {}; Object.keys(c).forEach(function (id) { p[id] = { town: { coordinates: { x: c[id][1], y: c[id][2] } } }; }); return { unlocked: S().openLand, data: { structures: Object.keys(c).map(function (id) { return { id: id, data_id: c[id][0] }; }), placements: p, tiles: {}, settings: {}, bought: [], floors: [] } };
  }
  gu('CreateGuild', function (q) { afford([[1464007916, S().found]]); return over('g.create', { name: q.guild_name || '', profile: unprofile(q.profile), town: firstTown() }, function () { return after(function (k) { return { payments: X.payAll(k, [[1464007916, S().found]]) }; }); }); });
  gu('JoinGuild', function (q) { return over('g.join', { id: q.guild_id }, function () { return after(); }); });
  ['LeaveGuild', 'DeleteGuild'].forEach(function (n) { gu(n, function () { return over('g.leave', {}, function () { return after(function () { return { rewards: [] }; }); }); }); });
  gu('ChangeGuildName', function (q) { afford([[1464007916, S().rename]]); return over('g.name', { name: q.guild_name || '' }, function (r) { state().catch(function () {}); return X.edit(function (k) { return { changed_guild_name: r.name, payments: X.payAll(k, [[1464007916, S().rename]]) }; }); }); });
  gu('ChangeGuildProfile', function (q) { return over('g.profile', { profile: unprofile(q.profile) }, function (r) { return { changed_profile: profile(r) }; }); });
  gu('ChangeGuildNotice', function (q) { return over('g.notice', { notice: q.notice || '' }, function (r) { return { changed_notice: r.notice }; }); });
  gu('ChangeGuildMemberRole', function (q) { return over('g.role', { id: q.member_id, role: q.role || 0 }, function (m) { return { updated_member: member(m) }; }); });
  gu('BanishGuildMember', function (q) { return over('g.ban', { id: q.member_id }, function () { return { banished_member_id: q.member_id }; }); });
  gu('InviteToGuild', function (q) { return over('g.invite', { id: q.receiver_id }, function () { return { receiver_id: q.receiver_id }; }); });
  gu('GetFriendsToInvite', function () { return over('state', {}, function (s) { return { friends: s.friends.filter(function (f) { return !f.who.guild; }).map(function (f) { return social(f.who); }) }; }, function () { return { friends: [] }; }); });
  gu('AcceptGuildInvite', function (q) { return over('g.invited', { id: q.invite_id, yes: true }, function () { return after(); }); });
  gu('RejectGuildInvite', function (q) { return over('g.invited', { id: q.invite_id, yes: false }, function () { return { invite_id: q.invite_id }; }); });
  gu('GetGuildJoinRequests', function (q) { return over('g.requests', {}, function (l) { return { guild_id: q.guild_id, join_requests: l.map(function (r) { return { requester_summary: social(r.who), pvp_summary: { summary: { combat_power: (r.who.card || {}).power || 0 } }, requested_at: here(r.at) }; }) }; }); });
  [['AcceptGuildJoinRequest', true], ['RejectGuildJoinRequest', false]].forEach(function (x) { gu(x[0], function (q) { return over('g.answer', { id: q.requester_id, yes: x[1] }, function () { return { guild_id: q.guild_id, requester_id: q.requester_id }; }); }); });
  gu('SendGuildJoinRequest', function (q) { return over('g.ask', { id: q.guild_id }, function (r) { return { sent_join_request: { guild_id: q.guild_id, requested_at: here(r.at) } }; }); });
  gu('CancelGuildJoinRequest', function (q) { return over('g.unask', { id: q.guild_id }, function () { return { guild_id: q.guild_id }; }); });
  gu('EnterGuildChatRoom', function () { return over('g.chat', {}, function (r) { return { last_chat_checked_at: here(r.at), is_last_notice_checked: r.notice }; }); });
  function grown(was, exp) { if (level(exp) > level(was)) raw('g.level', { level: level(exp), max: level(exp) >= S().levels.length }).catch(function () {}); }
  gu('AttendGuild', function () { return over('g.attend', {}, function (r) { grown(r.was, r.exp); return after(function (k) { return { rewards: X.giveAll(k, S().levels[level(r.exp) - 1][1]), previous_exp: String(r.was), current_exp: String(r.exp) }; }); }); });
  gu('UseGuildExpPotion', function (q) {
    var l = [], sum = 0, m = dict(q.exp_potion_spends); Object.keys(m).forEach(function (id) { var n = Number(m[id]); if (!S().potions[id] || !(n > 0)) throw X.fail('unknown item'); l.push([+id, n]); sum += S().potions[id] * n; }); if (!l.length) throw X.fail('not enough items'); afford(l);
    return over('g.exp', { add: sum, points: Math.floor(sum / 100) }, function (r) { grown(r.was, r.exp); return state().then(function () { return X.edit(function (k) { return { guild_id: q.guild_id, payments: X.payAll(k, l), previous_exp: String(r.was), current_exp: String(r.exp), honor_experiences: honor({ exp: r.exp }), additional_events: changes() }; }); }); });
  });
  gu('PurchaseGuildSummon', function (q) { myGuild(q.guild_id); return X.edit(function (k) { var r = X.summon(k, q), g = X.data().gacha[q.summon_data_id] || [], n = g[1] > 0 ? g[1] : val(q.gacha_at_once) || 1; call('g.exp', { add: 0, points: n }).catch(function () {}); return r; }); });
  gu('GetMyGuildSmashRanking', function () { return { rankings: [] }; });
  function relic(id, r) { return { data_id: +id, total_amount: String(r.n), first_donor_member_id: { string_value: r.first }, donations: (function () { var o = {}; Object.keys(r.by).forEach(function (w) { o[w === myId() ? X.account().mid : w] = String(r.by[w]); }); return o; })() }; }
  function donate(list, fn) { var add = {}; list.forEach(function (d) { add[d[0]] = (add[d[0]] || 0) + d[1]; }); afford(list); return over('g.relics', { add: add }, function (r) { state().catch(function () {}); return X.edit(function (k) { return fn(X.payAll(k, list), Object.keys(r.relics).map(function (id) { return relic(id, r.relics[id]); }), member(r.member)); }); }); }
  gu('DonateGuildRelic', function (q) { var n = Number(q.donation_amount || 1); return donate([[q.relic_data_id, n]], function (p, l, m) { return { payments: p, used_relic_amount: String(n), updated_relic: l[0], member: m }; }); });
  gu('DonateGuildRelics', function (q) { var d = dict(q.donations), l = Object.keys(d).map(function (id) { return [+id, Number(d[id])]; }).filter(function (x) { return x[1] > 0; }); if (!l.length) throw X.fail('not enough relics'); return donate(l, function (p, all, m) { var used = {}; l.forEach(function (x) { used[x[0]] = String(x[1]); }); return { payments: p, used_relics_amount: used, updated_relics: all, member: m }; }); });
  gu('GetGuildRelics', function (q) { return over('g.get', { ids: [q.guild_id] }, function (l) { var g = l[0]; if (!g) throw X.fail('no such guild'); return { relics: Object.keys(g.relics).map(function (id) { return relic(id, g.relics[id]); }) }; }); });
  function avatar(r) { return { cookie: r.avatar && r.avatar.cookie_data_id ? r.avatar : undefined, no_cookie: r.avatar && r.avatar.cookie_data_id ? undefined : {}, greeting_message: r.greeting || '' }; }
  gu('ChangeGuildMemberAvatarCookie', function (q) { var c = X.byId(X.load().cookies.acquired, q.cookie_data_id); if (!c) throw X.fail('that Cookie is not owned'); return over('g.avatar', { avatar: { cookie_data_id: c.data_id, skin_data_id: c.skin_data_id || 0 } }, function (r) { return { guild_id: q.guild_id, avatar: avatar(r) }; }); });
  gu('ChangeGuildMemberAvatarGreetingMessage', function (q) { return over('g.avatar', { greeting: q.message || '' }, function (r) { return { guild_id: q.guild_id, avatar: avatar(r) }; }); });
  gu('CheckGuildMuseumsNotification', function (q) { return X.edit(function (k) { var l = X.sub(k, 'notified_museums', []); (q.museum_types || []).forEach(function (t) { if (l.indexOf(t) < 0) l.push(t); }); return { notified_museums: l }; }); });
  gu('EmoteInGuild', function (q) { return over('say', { room: 'g:' + myGuild().id, emoji: q.emoji_data_id }, function () { return X.edit(function () { return {}; }); }); });

  /* ---- the guild's town */
  var W = P + 'GuildTownService/', towns = {};
  function opt2(v) { return v ? { time_value: here(v) } : { no_time_value: {} }; }
  function holder(t) {      /* the stored plan as a town of the game */
    var d = t.data, tiles = {}, set = {}, at = X.at(0); Object.keys(d.settings || {}).forEach(function (id) { set[id] = { skin_data_id: opt(d.settings[id].skin), hide_floor: !!d.settings[id].hide }; });
    Object.keys(d.tiles || {}).forEach(function (id) { tiles[id] = d.tiles[id]; });
    return { town: { structures: d.structures.map(function (s) { return { id: s.id, data_id: s.data_id, level: 1, last_updated_at: at, construction_status: { constructed: { constructed_at: at } }, first_placed_at: { time_value: at } }; }), town_placement: { structure_placements: JSON.parse(JSON.stringify(d.placements || {})), tile_placements: tiles, structure_settings: set } } };
  }
  function plan(h, d) { var p = h.town.town_placement, set = {}; Object.keys(p.structure_settings || {}).forEach(function (id) { set[id] = { skin: val(p.structure_settings[id].skin_data_id), hide: !!p.structure_settings[id].hide_floor }; }); return { structures: h.town.structures.map(function (s) { return { id: s.id, data_id: s.data_id }; }), placements: p.structure_placements, tiles: p.tile_placements, settings: set, bought: d.bought || [], floors: d.floors || [] }; }
  function segment(id, s) { var r = { data_id: +id, is_recommended: !!s.wish }; if (s.ready) r.in_progress = { unlocks_at: here(s.ready) }; else { var o = {}; Object.keys(s.got).forEach(function (i) { o[i] = String(s.got[i]); }); r.waiting_contribution = { item_contributions: o }; } return r; }
  function segments(g) { return Object.keys(g.segments).map(function (id) { return segment(id, g.segments[id]); }); }
  H[W + 'GetGuildTown'] = function (q) { return over('g.town', { id: q.guild_id }, function (r) {
    var g = r.view, h = holder(r.town).town; h.segment_unlock_states = segments(g); h.unlocked_segment_data_ids = g.unlocked;
    return { town: h, inventory: { unlocked_tile_data_ids: r.town.data.floors || [], purchase_histories: histories(r.town.data.bought) }, members: g.members.map(member), town_edit_authority_member_id: g.authority, guild_battle_tier: tierOf(points(r.view)) }; }); };
  function histories(l) { return (l || []).map(function (b) { return { structure_data_id: b.s, member_id: b.m, count: b.n, purchased_at: here(b.t) }; }); }
  H[W + 'GetGuildSegmentUnlockStates'] = function (q) { return over('g.get', { ids: [q.guild_id] }, function (l) { if (!l[0]) throw X.fail('no such guild'); return { segment_unlock_states: segments(l[0]), unlocked_segment_data_ids: l[0].unlocked }; }); };
  H[W + 'AuthorizeGuildTownEdit'] = function (q) { return over('g.authority', { id: q.member_id }, function (r) { return { previous_authority_member_id: r.was || '', current_authority_member_id: r.now }; }); };
  H[W + 'EditGuildTown'] = function (q) { return over('g.town', { id: q.guild_id }, function (r) {
    var now = X.now(), h = holder(r.town), bought = {}, d = r.town.data, k = JSON.parse(JSON.stringify(X.load())), res = X.editTown(k, h, q.commands);      /* first on a copy of the kingdom: nothing is paid when the guild's plan is refused */
    (q.commands || []).forEach(function (c) { if (c.purchase) bought[c.purchase.structure_data_id] = (bought[c.purchase.structure_data_id] || 0) + 1; }); var fresh = Object.keys(bought).map(function (id) { return { s: +id, m: X.account().mid, n: bought[id], t: Date.now() - by }; }); d.bought = (d.bought || []).concat(fresh);
    return pieces('g.build', { version: r.town.version }, rename2(JSON.stringify(plan(h, d)))).then(function () { X.now(now); return X.edit(function (real) { (q.commands || []).forEach(function (c) { if (c.purchase) X.payAll(real, X.data().shop[c.purchase.structure_data_id]); }); return { purchase_histories: histories(fresh), town_changes: res.town_changes, payments: res.payments, structure_ids_by_dummy_id: res.structure_ids_by_dummy_id }; }); }); }); };
  function rename2(t) { return t.split(X.account().mid).join(myId()); }
  H[W + 'UnlockGuildTownTile'] = function (q) { return over('g.town', { id: q.guild_id }, function (r) {
    var now = X.now(), d = r.town.data, price = X.data().shop[q.tile_data_id] || []; if ((d.floors || []).indexOf(q.tile_data_id) >= 0) throw X.fail('already owned'); afford(price); d.floors = (d.floors || []).concat([q.tile_data_id]);
    return pieces('g.build', { version: r.town.version }, rename2(JSON.stringify(plan(holder(r.town), d)))).then(function () { X.now(now); return X.edit(function (k) { return { unlocked_tile_data_id: q.tile_data_id, payments: X.payAll(k, price) }; }); }); }); };
  H[W + 'ContributeGuildSegmentUnlock'] = function (q) {
    var l = S().land[q.segment_data_id], n = q.item_amount || 0; if (!l || l[1] !== q.item_data_id) throw X.fail('unknown land'); if (level(myGuild(q.guild_id).exp) < l[0]) throw X.fail('the guild level is not high enough'); afford([[q.item_data_id, n]]);
    return over('g.land', { id: q.segment_data_id, item: q.item_data_id, amount: n, need: l[2], ms: l[3] }, function (r) { state().catch(function () {}); return X.edit(function (k) { return { segment_unlock_state: segment(q.segment_data_id, r.segment), payment: X.pay(k, q.item_data_id, r.used), segment_unlock_contribution_state: { last_contributed_at: X.nowTime(), contributed_item_amount: r.today }, guild_member: member(r.member) }; }); });
  };
  H[W + 'SetRecommendedGuildSegmentUnlock'] = function (q) { return over('g.wish', { id: q.segment_data_id, on: !!q.is_recommended }, function (s) { return { segment_data_id: q.segment_data_id, segment_unlock_state: segment(q.segment_data_id, s) }; }); };

  if (Module.crkSocial && Module.crkSocial.close) { streams = Module.crkSocial.close(); }      /* swapped into a running page (tools/hotswap.zsh) */
  /* ---- the guild battle: three bosses, a season a week, 18 tickets. The damage of all members adds up on the friends server; the bosses'
   * levels, the gifts and the trophies are counted here. Battles of a guild one has left stay with that guild */
  var GB = P + 'GuildBattleService/', raidNow = null;
  function R() { return X.battle().raid; }
  function seasonNow() { var n = Date.now(), l = R().seasons; return l.filter(function (s) { return n < s[4]; })[0] || null; }      /* the running one, else the next */
  function runs(s) { return !!s && Date.now() >= s[3]; }
  function lvl(boss, dmg) { var l = R().levels[boss] || [], n = 0; while (n + 1 < l.length && l[n + 1][1] <= dmg) n++; return n; }   /* place in the list: how many are beaten */
  function trophies(sums) { return Object.keys(sums || {}).reduce(function (t, b) { var n = lvl(b, sums[b]); return t + (n ? R().levels[b][n - 1][4] : 0); }, 0); }
  function tierOf(points, rank) { var t = 1; R().tiers.forEach(function (x) { if (points >= x[1] && (!x[2] || (rank && rank <= x[2]))) t = x[0]; }); return t; }
  function sumsOf(r) { var o = {}; Object.keys(r.by || {}).forEach(function (m) { Object.keys(r.by[m]).forEach(function (b) { o[b] = (o[b] || 0) + r.by[m][b][0]; }); }); return o; }
  function purse(k) { var s = seasonNow(), t = k.raid; if (!t || !s || t.season !== s[0]) t = k.raid = { season: s ? s[0] : 0, left: s ? R().tickets : 0, plays: {}, got: [], best: {}, told: 0, seen: (t || {}).seen || {}, paid: (t || {}).paid || [] }; return t; }
  function tickets(k) { var t = purse(k), s = seasonNow(), o = {}; Object.keys(t.plays).forEach(function (b) { o[b] = t.plays[b]; }); return { battle_season_data_id: opt(t.season), tickets: String(t.left), expires_at: X.at(s ? s[4] : 0), play_count_for_boss: o }; }
  function stagesOf(k, r, s) {
    var t = purse(k), sums = sumsOf(r), me = X.account().mid; return s[5].map(function (b) {
      var d = sums[b] || 0, n = lvl(b, d), who = Object.keys(r.by).filter(function (m) { return (r.by[m][b] || [])[2]; }), mine = who.indexOf(me) >= 0;
      return { boss_data_id: b, accumulated_damage: String(d), stages: (R().levels[b] || []).slice(0, n + 1).map(function (x, i) { return { guild_battle_data_id: x[0], complete_reward_receivable: i < n && mine && t.got.indexOf(x[0]) < 0, participated_member_count: who.length }; }) }; });
  }
  function logOf(l) { var at = function (d) { return (R().levels[l.boss][lvl(l.boss, d)] || [0])[0]; }; return { member_id: l.who, battle_ended_at: here(l.at), deck_view: l.deck || { cookies: [], treasures: [], combat_power: 0 }, start_guild_battle_data_id: at(l.from), end_guild_battle_data_id: at(l.to), start_accumulated_damage: String(l.from), end_accumulated_damage: String(l.to), battle_id: l.id, is_fast_forward: !!l.fast }; }
  function standing(r, id) { var l = (r.rank || []).map(function (g) { return [g.id, trophies(g.bosses)]; }).sort(function (a, b) { return b[1] - a[1]; }), i = l.map(function (x) { return x[0]; }).indexOf(id); return { place: i + 1, of: l.length, points: i >= 0 ? l[i][1] : 0 }; }
  function warriors(r) { return (r.people || []).map(user); }
  function report(r, before) {
    var sums = sumsOf(r), was = before ? sumsOf(before) : {}, who = {}; (r.people || []).forEach(function (p) { who[p.id] = p; });
    return { boss_reports: Object.keys(sums).map(function (b) { var n = lvl(b, sums[b]) + 1; return { boss_data_id: +b, max_reached_level: n, accumulated_damage: String(sums[b]), is_new_max_reached_level: n > lvl(b, was[b] || 0) + 1, is_new_accumulated_damage: sums[b] > (was[b] || 0) }; }),
      participation_reports: Object.keys(r.by).filter(function (i) { return who[i]; }).map(function (i) { var o = {}; Object.keys(r.by[i]).forEach(function (b) { o[b] = String(r.by[i][b][0]); }); return { user_summary: { user_summary: user(who[i]), is_left_user: !who[i].guild || who[i].guild.id !== st.guild.id }, total_dealt_damages: o }; }) };
  }
  function whole(r) { return Object.keys(sumsOf(r)).reduce(function (a, b) { return a + sumsOf(r)[b]; }, 0); }
  function seasonLogs(r) {
    var past = (r.past || []).map(function (x) { x.people = r.people; return x; }), results = past.map(function (x, i) { var t = trophies(sumsOf(x)); return { battle_season_data_id: x.season, tier: tierOf(t), rating: t, rank: 1, total_dealt_damage: String(whole(x)), is_new_rank: false, is_new_rating: !!i && t > trophies(sumsOf(past[i - 1])), report: report(x, past[i - 1]) }; });
    return results.length ? [{ no_season_group_result: {}, season_results: results, guild_summary: summary(st.guild) }] : [];
  }
  /* a finished season: a letter with the gifts of the tier the guild reached, once, for those who fought; more for all fifteen battles */
  function settle(k, r) {
    var t = purse(k), me = X.account().mid, l = X.sub(k, 'letters', []), n = 0; (r.past || []).forEach(function (x) {
      var mine = x.by[me]; if (!mine || t.paid.indexOf(x.season) >= 0) return; t.paid = t.paid.concat([x.season]).slice(-12); var tier = tierOf(trophies(sumsOf(x))), row = R().tiers.filter(function (y) { return y[0] === tier; })[0], fights = Object.keys(mine).reduce(function (a, b) { return a + mine[b][2]; }, 0);
      letter(l, 'raid' + x.season, 'Guild Battle results', 'The season is over. Here is your share of the reward.', row[3].concat(fights >= R().wholeCount ? R().whole : [])); n++; }); return n;
  }
  function letter(l, id, title, body, gifts) { l.push({ id: id, detail: { normal: { descriptions: LANGUAGES.map(function (t) { return { language_type: t, title: title, body: body }; }) } }, rewards: gifts.map(function (r) { return { item_data_id: r[0], amount: String(r[1]), is_paid: false }; }), is_rewarded: false, received_at: X.nowTime(), expires_at: X.at(Date.now() + 30 * DAY), exposure_policies: [] }); }
  function raidState(k, r) {
    var s = seasonNow(), t = purse(k), w = standing(r, st.guild.id), best = {}, tier = tierOf(w.points, w.place), live = runs(s); Object.keys(t.best).forEach(function (b) { best[b] = t.best[b]; });
    var o = { battle_season_data_id: s ? s[0] : 0, stages_for_boss: s ? stagesOf(k, r, s) : [], rating: w.points, tier: tier, last_notified_tier: opt(t.told || tier), rank: w.place || 1, rank_ratio: w.of ? (w.place || 1) / w.of : 1, is_ranked: w.points > 0, logs: r.logs.map(logOf), user_summaries_for_log: warriors(r), max_played_dungeon_for_boss: best }; if (live) t.told = tier; return o;
  }
  function raid(fn, else_) { var s = seasonNow(); if (!s) throw X.fail('no season is running'); return over('g.raid', { season: s[0] }, function (r) { [r].concat(r.past || []).forEach(function (x) { var id = myId(); if (x.by[id]) { x.by[X.account().mid] = x.by[id]; delete x.by[id]; } }); raidNow = r; return X.edit(function (k) { return fn(k, r, s); }); }, else_); }
  H[GB + 'EnterGuildBattle'] = function () { return raid(function (k, r) { var o = { guild_battle_state: raidState(k, r), season_logs: seasonLogs(r), should_display_report: false }, t = purse(k), last = (r.past || []).slice(-1)[0]; if (last && !t.seen[last.season]) { t.seen = {}; t.seen[last.season] = 1; o.should_display_report = true; } if (settle(k, r)) tell(mailNews(k)); return o; }); };
  H[GB + 'GetGuildBattleSeasonLogs'] = function () { return raid(function (k, r) { return { season_logs: seasonLogs(r) }; }); };
  H[GB + 'GetGuildBattleLogs'] = function (q) { return raid(function (k, r) { return { logs: (q.battle_season_data_ids || []).map(function (id) { var x = r.season === id ? r : (r.past || []).filter(function (y) { return y.season === id; })[0]; return { battle_season_data_id: id, logs: x ? x.logs.map(logOf) : [] }; }), user_summaries: warriors(r) }; }); };
  H[GB + 'GetOngoingGuildBattleStagesForBoss'] = function (q) { return raid(function (k, r, s) { var x = stagesOf(k, r, s).filter(function (y) { return y.boss_data_id === q.boss_data_id; })[0], o = { boss_data_id: q.boss_data_id, max_played_dungeon: opt(purse(k).best[q.boss_data_id]), no_ongoing_participation: {} }; if (x) o.stages_value = x; else o.no_stages = {}; return o; }); };
  function fight(k, q, s, dmg) { return { member_id: X.account().mid, battle_season_data_id: s[0], ongoing_battle: { id: X.uuid(), boss_data_id: q.boss_data_id, random_seed: Math.random() * 0x7fffffff | 0, started_at: X.nowTime(), client_start_accumulated_damage: String(dmg) } }; }
  function mayFight(k, q, s, n) { var t = purse(k); if (!runs(s)) throw X.fail('the season has not started'); if (s[5].indexOf(q.boss_data_id) < 0 || s[6] === q.boss_data_id) throw X.fail('that boss is not here this season'); if (t.left < n) throw X.fail('no tickets are left'); if ((t.plays[q.boss_data_id] || 0) + n > R().perBoss) throw X.fail('no more battles against that boss this season'); return t; }
  H[GB + 'StartGuildBattle'] = function (q) { return raid(function (k, r, s) {
    var t = mayFight(k, q, s, 1), team = X.fighters(k, q, X.battleType('GUILD')), d = sumsOf(r)[q.boss_data_id] || 0, p = fight(k, q, s, d); t.left--; t.plays[q.boss_data_id] = (t.plays[q.boss_data_id] || 0) + 1; t.run = { id: p.ongoing_battle.id, boss: q.boss_data_id, team: team, season: s[0] };
    return { battle_team_index: q.battle_team_index || 0, participation: p, guild_battle_ticket_state: tickets(k), guild_id: st.guild.id, guild_battle_season_data_id: s[0], team_detail: X.teamDetail(k, team), start_accumulated_damage: String(d) }; }); };
  H[GB + 'StartGuildBattlePractice'] = function (q) { return raid(function (k, r, s) { var d = sumsOf(r)[q.boss_data_id] || 0; return { battle_team_index: q.battle_team_index || 0, participation: fight(k, q, s, d), team_detail: X.teamDetail(k, X.fighters(k, q, X.battleType('GUILD'))), start_accumulated_damage: String(d) }; }); };
  H[GB + 'CompleteGuildBattlePractice'] = function (q) { return { start_accumulated_damage: q.start_accumulated_damage || '0', end_accumulated_damage: q.end_accumulated_damage || '0' }; };
  function deckOf(k, team) { return { cookies: team.cookie_details.map(function (d) { var c = X.byId(k.cookies.acquired, d.cookie_data_id) || {}; return { data_id: d.cookie_data_id, experience: String(c.experience || 0), skill_level: c.skill_level || 1, grade: c.grade || 0, skin_data_id: c.skin_data_id || 0, equipped_equipment_items: [] }; }), treasures: (team.treasure_data_ids || []).map(function (id) { return { data_id: id, level: (X.byId((k.inventory || {}).treasures, id) || { level: 1 }).level }; }), combat_power: teamPower(k) }; }
  /* what a battle brings: the gifts of the level it ended at */
  function spoils(k, log) { var l = R().levels[log.boss], n = lvl(log.boss, log.to), t = purse(k), b = t.best[log.boss], was = b ? l.map(function (x) { return x[0]; }).indexOf(b) : -1; if (n > was) t.best[log.boss] = l[n][0]; return l[n][2]; }
  function doneResponse(k, log) { return { rewards: X.giveAll(k, spoils(k, log)), result: { complete: { boss_data_id: log.boss, start_accumulated_damage: String(log.from), end_accumulated_damage: String(log.to) } }, guild_battle_ticket_state: tickets(k), no_master_league_info: {}, is_start_accumulated_damage_mismatched: false }; }
  H[GB + 'CompleteGuildBattle'] = function (q) {
    var k = X.load(), t = (k || {}).raid || {}, run = t.run; if (!run || (q.battle_id && q.battle_id !== run.id)) throw X.fail('that battle is not running');
    if (q.store_snapshot) return X.edit(function (k) { var r = k.raid.run; r.snap = Number(q.dealt_damage || 0); r.report = q.battle_report; return { snapshot_saved: {} }; });      /* sent again and again while the battle goes on */
    return finish(k, run, Number(q.dealt_damage || 0), function (r) { return { completed_response: r }; });
  };
  function finish(k, run, dmg, fn) { return over('g.hit', { season: run.season, id: run.id, boss: run.boss, damage: dmg, deck: deckOf(k, run.team) }, function (log) { return X.edit(function (k) { delete k.raid.run; k.raid.last = k.raid.last || {}; k.raid.last[run.boss] = { dmg: dmg, team: run.team }; [162, 242].forEach(function (c) { X.did(k, c, [], 1); }); return fn(doneResponse(k, log)); }); }); }
  /* a battle that was cut off counts with the damage saved last; one without any gives its ticket back */
  H[GB + 'CompleteGuildBattleForciblyFromSnapshot'] = function () {
    var k = X.load(), run = ((k || {}).raid || {}).run; if (run && run.snap && run.season === (seasonNow() || [])[0]) return finish(k, run, run.snap, function (r) { return { snapshot_completion_result: { completed_response: r, battle_report: run.report || {} } }; });
    return X.edit(function (k) { var t = purse(k), r = t.run; if (r) { t.left++; t.plays[r.boss] = Math.max(0, (t.plays[r.boss] || 1) - 1); delete t.run; } return { ticket_rollbacked: {} }; });
  };
  H[GB + 'FastForwardGuildBattle'] = function (q) {
    var s = seasonNow(), n = Math.max(1, Math.min(9, q.play_count || 1)), k0 = X.load(), last = ((k0.raid || {}).last || {})[q.boss_data_id], logs = [], i = 0; if (!last) throw X.fail('fight that boss once first'); mayFight(k0, q, s, n);
    var next = function () { return call('g.hit', { season: s[0], id: X.uuid(), boss: q.boss_data_id, damage: Math.floor(last.dmg * R().fast), deck: deckOf(k0, last.team), fast: true }).then(function (l) { logs.push(l); return ++i < n ? next() : 0; }); };
    var now = X.now(); return next().then(function () { X.now(now); return X.edit(function (k) { var t = purse(k); t.left -= n; t.plays[q.boss_data_id] = (t.plays[q.boss_data_id] || 0) + n; [162, 242].forEach(function (c) { X.did(k, c, [], n); }); var all = []; logs.forEach(function (l) { all = all.concat(X.giveAll(k, spoils(k, l))); });
      return { payments: [], rewards: all, guild_battle_ticket_state: tickets(k), results: logs.map(function (l) { return { boss_data_id: l.boss, start_accumulated_damage: String(l.from), end_accumulated_damage: String(l.to) }; }), no_master_league_info: {}, play_count: n, guild_battle_logs: logs.map(logOf) }; }); });
  };
  H[GB + 'ReceiveRaidReward'] = function (q) { return raid(function (k, r, s) { var t = purse(k), may = {}, list = []; stagesOf(k, r, s).forEach(function (b) { b.stages.forEach(function (x, i) { if (x.complete_reward_receivable) may[x.guild_battle_data_id] = R().levels[b.boss_data_id][i][3]; }); });
    var ids = (q.guild_battle_data_ids || []).filter(function (i) { return may[i]; }); if (!ids.length) throw X.fail('no reward is due'); ids.forEach(function (i) { t.got.push(i); list = list.concat(may[i]); }); return { guild_battle_data_ids: ids, rewards: X.giveAll(k, list) }; }); };
  function board() { var s = seasonNow(), k = X.load(); if (!s || !st || !st.guild || !k) return null; var r = raidNow && raidNow.season === s[0] ? raidNow : { by: {} }; return { season_data_id: s[0], guild_battle_ticket_state: tickets(k), stages_for_boss: stagesOf(k, r, s), boss_overviews: s[5].map(function (b) { var m = (r.by[X.account().mid] || {})[b] || [0, 0, 0]; return { boss_data_id: b, max_dealt_damage: String(m[1]), battle_logs_count: m[2] }; }) }; }

  /* the boss boards show friends and guild members with the scores they have now */
  ['GetCakeDungeonRankings', 'GetCakeDungeonGlobalRankings'].forEach(function (n) { var p = '/ck.game.CakeDungeonService/' + n, own = X.handlers[p]; if (own) X.handlers[p] = function (q) { return over('state', {}, function (s) { news(s); return own(q); }, function () { return own(q); }); }; });
  /* friends and guild members, each once: { card, who } */
  function others() {
    var seen = {}, l = []; if (!st) return l; if (st.me) seen[st.me.id] = 1; st.friends.concat(st.guild ? st.guild.members : []).forEach(function (f) { var p = f.who || f; if (!p || !p.card || seen[p.id]) return; seen[p.id] = 1; l.push({ card: p.card, who: user(p) }); }); return l;
  }
  Module.crkSocial = { raidBoard: board, others: others, guildTier: function () { return st && st.guild ? tierOf(points(st.guild)) : 0; }, close: function () { off = true; if (ws) ws.close(); return streams; }, stream: stream, unstream: unstream, join: join, guildState: function () { return st ? guildState() : null; }, socialState: function () { return socialState(); }, mailSummary: mailSummary, connect: connect, isUp: function () { return up; }, show: show };
  setTimeout(connect, 0);
})();
