/* Cookie Talk (friendship with one's own Cookies: chats, gifts, outings, keepsakes, the story) and the castle's decrees.
 * The game decides what is open; prices, experience and gifts are counted here (crk-battle.json, talk). */
(function () {
  'use strict';
  var X = Module.crkInner, H = X.handlers, sub = X.sub, byId = X.byId, fail = X.fail, MIN = 6e4, DAY = 864e5;
  function D() { return X.battle().talk; }
  function on(path, f) { H['/ck.game.' + path] = function (req) { return X.edit(function (k) { return f(k, req); }); }; }
  function opt(v) { return v ? { int_value: v } : { no_int: {} }; }
  function ms(t) { return Number((t || {}).current_time_millis || 0); }
  function between(a, b) { return a + Math.random() * (b - a); }
  function add(l, x) { if (l.indexOf(x) >= 0) return false; l.push(x); return true; }

  /* ---- keepsakes and decree cards can come out of any gift */
  Module.crkKeep = function (k, kind, id, n) {
    if (kind === 4) { var c = sub(decree(k), 'owned_card_counts'); c[id] = String(Number(c[id] || 0) + n); add(sub(k.castle_decree, 'unlocked_card_data_ids', []), id); return { castle_decree_card: { data_id: id, amount: n } }; }
    var t = talks(k); add(kind === 1 ? t.memory_cards.received_memory_card_data_ids : kind === 2 ? t.favorite_items.received_favorite_item_data_ids : t.wallpapers.unlocked_wallpaper_data_ids, id);
    return kind === 1 ? { cookie_talk_memory_card: { data_id: id } } : kind === 2 ? { cookie_talk_favorite_item: { data_id: id } } : { cookie_talk_wallpaper: { data_id: id } };
  };

  (Module.crkReady = Module.crkReady || {}).talk = function (k) { talks(k); decree(k); balloons(k); };      /* the kingdom sent at sign-in holds both */
  /* what changed in friendships during a request is told with its answer: points won, Cookies who joined, letters */
  var NEWS = { exp: {}, cookies: [], letters: [] };
  Module.crkNews = function (k, r, room) {
    if (!k.cookie_talks) { NEWS = { exp: {}, cookies: [], letters: [] }; return; } talks(k); birthday(k); var w = NEWS; NEWS = { exp: {}, cookies: [], letters: [] }; if (r.cookie_talks || r.cookie_talk) w.exp = {};
    var c = { exp_deltas: Object.keys(w.exp).map(function (id) { return { cookie_data_id: +id, delta_exp_for_favorability: w.exp[id][0], delta_exp_for_trustability_opt: opt(w.exp[id][1] || null) }; }), newly_added_cookie_talks: w.cookies, received_letters: w.letters };
    if (room && (c.exp_deltas.length || w.cookies.length || w.letters.length)) { r.additional_events = r.additional_events || {}; r.additional_events.cookie_talk_changes = c; }
  };
  /* hearts (0), won lands (1) and Arena battles (2) please Cookies five times a day each, counted together */
  function please(k, kind, ids) {
    var c = X.dayCounts(k), d = D().daily[kind], m = sub(c, 'cookie_talk_daily_mission_counter'), l = sub(m, 'records', []), day = X.midnight(1); if (k.talk_day !== day) { k.talk_day = day; l.length = 0; }
    var e = l.filter(function (x) { return (x.mission_type || 0) === kind; })[0]; if (!e) l.push(e = { mission_type: kind, count: 0 });
    ids.forEach(function (id) { if (e.count < d[2] && D().cookies[id] && talks(k).talks.some(function (y) { return y.cookie_data_id === id; })) { e.count++; gain(k, id, d[1]); (X.now() || {}).dayCounts = true; } }); return e;
  }
  Module.crkFriends = please;
  /* on the player's birthday the Cookie friend writes a letter */
  function birthday(k) {
    var t = k.cookie_talks, b = t.birthday_value, now = Date.now(), s = new Date(now + 324e5), who = (t.favorite_cookie_data_id || {}).int_value, id = D().letters[who]; if (!b || !id || b.month !== s.getUTCMonth() + 1 || b.day !== s.getUTCDate() || k.birthday_letter === s.getUTCFullYear()) return;
    var c = D().cards.filter(function (x) { return x[1] <= now && now < x[2]; })[0]; if (!c) return; k.birthday_letter = s.getUTCFullYear(); var l = { letter_data_id: id, letter_card_data_id: c[0], received_at: X.nowTime(), read_at: { no_time_value: {} }, reward_state: 1 };
    t.letters = t.letters.filter(function (x) { return x.letter_data_id !== id; }).concat([l]); NEWS.letters.push(l);
  }

  /* ---- friendship */
  function progress() { return { exp: 0, max_claimed_normal_reward_level: 1, claimed_special_reward_levels: [] }; }
  function talks(k) {
    var t = sub(k, 'cookie_talks'), mem = sub(t, 'memory_cards'), fav = sub(t, 'favorite_items'), wall = sub(t, 'wallpapers'), out = sub(t, 'outing'); ['talks', 'dialog_records', 'completed_chats', 'letters', 'favorite_item_notes', 'unlocked_personal_detail_data_ids', 'unlocked_connection_data_ids', 'stories', 'unlocked_story_background_data_ids'].forEach(function (n) { sub(t, n, []); });
    ['opened_chats', 'chat_cooldowns', 'cookie_nicknames'].forEach(function (n) { sub(t, n); }); sub(mem, 'received_memory_card_data_ids', []); sub(mem, 'unlocked_memory_card_data_ids', []); sub(fav, 'received_favorite_item_data_ids', []); sub(fav, 'unlocked_favorite_items', []); sub(wall, 'unlocked_wallpaper_data_ids', D().walls.slice()); sub(out, 'past_outings', []); sub(out, 'cookie_cooldowns');
    if (!wall.selected_wallpaper_data_id_value) wall.no_selected_wallpaper_data_id = {}; if (!out.ongoing_outing_value) out.no_ongoing_outing = {}; if (!t.birthday_value) t.no_birthday = {}; if (!t.last_interacted_at) t.last_interacted_at = X.at(0);
    ((k.cookies || {}).acquired || []).forEach(function (c) { if (D().cookies[c.data_id] && !t.talks.some(function (x) { return x.cookie_data_id === c.data_id; })) { var n = { cookie_data_id: c.data_id, favorability: progress(), trustability: { no_value: {} }, discovered_gift_items: [] }; t.talks.push(n); NEWS.cookies.push(n); } });
    if (!t.favorite_cookie_data_id) { t.favorite_cookie_data_id = opt((t.talks[0] || {}).cookie_data_id); t.is_favorite_cookie_set_by_default = true; } return t;
  }
  function talk(k, id) { var x = talks(k).talks.filter(function (y) { return y.cookie_data_id === id; })[0]; if (!x) throw fail('that Cookie does not talk yet'); return x; }
  function levelOf(exp, list) { var n = 1; list.forEach(function (x, i) { if (exp >= x) n = i + 1; }); return n; }
  function bars() { return D().levels.map(function (x) { return x[0]; }); }
  /* experience goes to friendship up to its tenth level, then to trust */
  function gain(k, id, exp) {
    if (!D().cookies[id] || !(exp > 0) || !talks(k).talks.some(function (y) { return y.cookie_data_id === id; })) return; var x = talk(k, id), f = x.favorability, top = bars()[D().trustAt - 1], a = Math.min(exp, Math.max(0, top - f.exp)); f.exp += a; var w = NEWS.exp[id] = NEWS.exp[id] || [0, 0]; w[0] += a; w[1] += f.exp >= top ? exp - a : 0;
    if (f.exp >= top) { if (!x.trustability.exp_progress_value) x.trustability = { exp_progress_value: progress() }; var t = x.trustability.exp_progress_value; t.exp = Math.min(D().trust[D().trust.length - 1], t.exp + exp - a); }
  }
  on('CookieTalkService/EnterCookieTalk', function (k) { missed(k); X.did(k, 852, [], 1); talks(k).is_device_delivery_shown = true; return { cookie_talks: talks(k), rewards: [] }; });
  on('CookieTalkService/GiveCookieTalkGift', function (k, q) {
    var id = q.cookie_data_id, x = talk(k, id), c = D().cookies[id], price = [], exp = 0, g = q.gifts || {}; (Array.isArray(g) ? g.map(function (e) { return [e.key, e.value]; }) : Object.keys(g).map(function (i) { return [i, g[i]]; })).forEach(function (e) { var i = +e[0], n = Number(e[1]), d = D().gifts[i]; if (!d) throw fail('that is no gift'); if (!(n > 0)) return;
      var per = c[0].indexOf(d[0]) >= 0 ? c[2] : c[1].indexOf(d[0]) >= 0 ? c[3] : D().plain; exp += (per[d[1] - 1] || 0) * n; price.push([i, n]); add(x.discovered_gift_items, i); });
    if (!price.length) throw fail('no gift was chosen'); var p = X.payAll(k, price); gain(k, id, exp); return { payments: p, cookie_talk: x }; });
  on('CookieTalkService/ReceiveCookieTalkLevelUpRewards', function (k, q) {
    var x = talk(k, q.cookie_data_id), trust = !!q.exp_type, p = trust ? x.trustability.exp_progress_value : x.favorability, list = []; if (!p) throw fail('no reward is due'); var now = trust ? levelOf(p.exp, D().trust) : Math.min(D().trustAt, levelOf(p.exp, bars()));
    if (!trust) { for (var n = (p.max_claimed_normal_reward_level || 1) + 1; n <= now; n++) list = list.concat(D().levels[n - 1][1]); D().special.forEach(function (s) { if (s[0] === q.cookie_data_id && s[1] <= now && add(p.claimed_special_reward_levels, s[1])) list.push([s[2], s[3]]); }); }
    if (!list.length && now <= (p.max_claimed_normal_reward_level || 1)) throw fail('no reward is due'); p.max_claimed_normal_reward_level = now; return { rewards: X.giveAll(k, list), cookie_talks: talks(k) }; });
  on('CookieTalkService/InteractWithCookieTalkCookie', function (k, q) {
    var t = talks(k), e = please(k, 0, []), n = e.count; please(k, 0, [q.cookie_data_id]); if (e.count > n) X.did(k, 855, [], 1); t.last_interacted_at = X.nowTime(); return { cookie_talks: t }; });
  on('CookieTalkService/SetCookieTalkFavoriteCookie', function (k, q) { talk(k, q.cookie_data_id); var t = talks(k); t.favorite_cookie_data_id = opt(q.cookie_data_id); t.is_favorite_cookie_set_by_default = false; return { cookie_data_id: q.cookie_data_id }; });
  on('CookieTalkService/SetCookieTalkCookieNickname', function (k, q) { talk(k, q.cookie_data_id); var n = String(q.nickname || '').slice(0, 30), m = talks(k).cookie_nicknames; if (n) m[q.cookie_data_id] = n; else delete m[q.cookie_data_id]; return { cookie_data_id: q.cookie_data_id, nickname: n }; });
  on('CookieTalkService/SetCookieTalkBirthday', function (k, q) { var t = talks(k); if (!(q.month >= 1 && q.month <= 12 && q.day >= 1 && q.day <= 31)) throw fail('no such day'); delete t.no_birthday; t.birthday_value = { month: q.month, day: q.day, set_at: X.nowTime() }; return { birthday: t.birthday_value }; });
  on('CookieTalkService/UseCookieTalkFavorBoostTickets', function (k, q) { var b = D().boost[q.item_data_id], n = Math.max(1, q.count || 1); if (!b) throw fail('unknown ticket'); talk(k, q.cookie_data_id); var p = X.payAll(k, [[q.item_data_id, n]])[0]; gain(k, q.cookie_data_id, b[0] * n); return { payment: p, rewards: X.giveAll(k, b[1].map(function (r) { return [r[0], r[1] * n]; })) }; });

  /* three times a day a Cookie who is a good friend (level 6) has something for the player in the kingdom */
  function balloons(k) {
    var b = sub(k, 'talk_balloons'), day = X.midnight(1); if (b.day !== day) { b.day = day; b.list = talks(k).talks.filter(function (t) { return levelOf(t.favorability.exp, bars()) >= 6; }).sort(function () { return Math.random() - 0.5; }).slice(0, 3).map(function (t) { return { id: X.uuid(), cookie_data_id: t.cookie_data_id }; }); }
    return sub(k, 'speech_balloon_groups').daily_cookie_talk_balloons = b.list;
  }
  on('CookieService/ReceiveDailyCookieTalkBalloonRewards', function (k, q) { var l = balloons(k), i = l.map(function (b) { return b.id; }).indexOf(q.cookie_talk_balloon_id); if (i < 0) throw fail('already received'); l.splice(i, 1); return { rewards: X.giveAll(k, [[1910483395, 1]]), daily_cookie_talk_balloons: l }; });

  /* ---- chats: every line picked is kept; a finished one brings friendship once, and the next lets one wait a little */
  on('CookieTalkService/SaveCookieTalkDialogRecords', function (k, q) {
    var t = talks(k), id = q.cookie_chat_data_id, c = D().chats[id], s = c ? c[0] : 0, r = byId(t.dialog_records, id), l = q.selected_dialog_indexes || {}; if (!r) t.dialog_records.push(r = { data_id: id, picked_indices: {} });
    (Array.isArray(l) ? l : Object.keys(l).map(function (i) { return { key: i, value: l[i] }; })).forEach(function (e) { r.picked_indices[e.key] = e.value || 0; }); if (s) t.opened_chats[s] = id;
    if (q.is_chat_ended && s) { var d = t.completed_chats.filter(function (x) { return x.section_data_id === s; })[0]; if (!d) t.completed_chats.push(d = { section_data_id: s, chat_data_ids: [] }); delete t.opened_chats[s];
      if (add(d.chat_data_ids, id)) { var who = D().sections[s] || []; who.forEach(function (w) { gain(k, w, c[1]); }); [who.length > 1 ? [884, 851] : [883, 850]].forEach(function (g) { g.forEach(function (n) { X.did(k, n, [who[0]], 1); }); }); t.chat_cooldowns[s] = X.at(Date.now() + Math.round(between(D().wait[0], D().wait[1])) * MIN); } }
    return { cookie_talks: t }; });
  on('CookieTalkService/ResetCookieTalkDialogRecords', function (k, q) { var t = talks(k); t.dialog_records = t.dialog_records.filter(function (r) { return (D().chats[r.data_id] || [])[0] !== q.section_data_id; }); delete t.opened_chats[q.section_data_id]; return { cookie_talks: t }; });

  /* ---- what one learns about a Cookie. Each thing brings friendship once */
  function learn(k, list, id) { var x = D().know[id]; if (!x) throw fail('unknown'); if (!add(list, id)) throw fail('already open'); gain(k, x[0], x[1]); }
  on('CookieTalkService/UnlockCookieTalkPersonalDetail', function (k, q) { (q.personal_detail_data_ids || []).forEach(function (id) { learn(k, talks(k).unlocked_personal_detail_data_ids, id); }); return { personal_detail_data_ids: q.personal_detail_data_ids || [] }; });
  on('CookieTalkService/UnlockCookieTalkConnection', function (k, q) { learn(k, talks(k).unlocked_connection_data_ids, q.connection_data_id); return { connection_data_id: q.connection_data_id }; });
  on('CookieTalkService/UnlockCookieTalkMemoryCard', function (k, q) { var m = talks(k).memory_cards; (q.memory_card_data_ids || []).forEach(function (id) { if (m.received_memory_card_data_ids.indexOf(id) < 0) throw fail('that card is not owned'); learn(k, m.unlocked_memory_card_data_ids, id); }); return { memory_card_data_ids: q.memory_card_data_ids || [] }; });
  function treasure(k, id) { var o = talks(k).favorite_items.unlocked_favorite_items.filter(function (x) { return x.favorite_item_data_id === id; })[0]; if (!o) throw fail('that keepsake is not owned'); return o; }
  on('CookieTalkService/UnlockCookieTalkFavoriteItem', function (k, q) { var f = talks(k).favorite_items, id = q.favorite_item_data_id; if (f.received_favorite_item_data_ids.indexOf(id) < 0) throw fail('that keepsake is not owned'); learn(k, f.unlocked_favorite_items.map(function (x) { return x.favorite_item_data_id; }), id); var o = { favorite_item_data_id: id, last_cleaned_at: X.nowTime(), clean_roll: roll() }; f.unlocked_favorite_items.push(o); return { favorite_item: o }; });
  function roll() { return Math.floor(between(0, 100)); }
  on('CookieTalkService/CleanCookieTalkFavoriteItem', function (k, q) { var o = treasure(k, q.favorite_item_data_id); if (Date.now() < ms(o.last_cleaned_at) + D().clean[0] * DAY) throw fail('it is still clean'); o.last_cleaned_at = X.nowTime(); o.clean_roll = roll(); gain(k, D().know[o.favorite_item_data_id][0], D().clean[2]); return { favorite_item: o, no_favorite_item_note: {} }; });
  on('CookieTalkService/ReadCookieTalkFavoriteItemNote', function (k, q) { var o = talks(k).favorite_item_notes.filter(function (x) { return x.favorite_item_note_data_id === q.favorite_item_note_data_id; })[0]; if (!o) throw fail('no such note'); o.read_at = { time_value: X.nowTime() }; return { favorite_item_note: o }; });
  on('CookieTalkService/SetCookieTalkWallpaper', function (k, q) { var w = talks(k).wallpapers; delete w.no_selected_wallpaper_data_id; w.selected_wallpaper_data_id_value = q.wallpaper_data_id; return { wallpaper_data_id: q.wallpaper_data_id }; });

  /* ---- outings: asked for, met within a day or two, then the Cookie rests */
  /* an outing nobody came to: the game waits for the server to put it away, else that Cookie can never be asked again */
  function missed(k) {
    var s = talks(k).outing, g = s && s.ongoing_outing_value; if (!g || ms(g.expires_at) > Date.now()) return; var c = g.cookie_talk_chat_section_data_id, p = s.past_outings.filter(function (x) { return x.cookie_talk_chat_section_data_id === c; })[0];
    if (!p) s.past_outings.push(p = { cookie_talk_chat_section_data_id: c, outings: [] }); p.outings.push(g); delete s.ongoing_outing_value; s.no_ongoing_outing = {}; rest(s, D().outings[g.outing_data_id][0], ms(g.expires_at));
  }
  function rest(s, id, from) { s.cookie_cooldowns[id] = X.at(from + Math.round(between(D().outRest[0], D().outRest[1])) * MIN); }   /* before that Cookie goes out again */
  on('CookieTalkService/ProposeCookieTalkOuting', function (k, q) {
    missed(k); var t = talks(k), o = D().outings[q.outing_data_id], s = t.outing; if (!o) throw fail('unknown outing'); talk(k, o[0]); if (s.ongoing_outing_value && ms(s.ongoing_outing_value.expires_at) > Date.now()) throw fail('another outing is planned'); if (ms(s.cookie_cooldowns[o[0]]) > Date.now()) throw fail('that Cookie needs a rest');
    var d = t.completed_chats.filter(function (x) { return x.section_data_id === o[3]; })[0]; delete s.no_ongoing_outing; s.ongoing_outing_value = { cookie_talk_chat_section_data_id: o[3], outing_data_id: q.outing_data_id, preceding_chat_count: d ? d.chat_data_ids.length : 0, proposed_at: X.nowTime(), expires_at: X.at(Date.now() + Math.round(between(D().outWait[0], D().outWait[1])) * MIN), is_completed: false }; return { cookie_talks: t }; });
  on('CookieTalkService/MeetCookieTalkOutingCookie', function (k, q) {
    var t = talks(k), s = t.outing, g = s.ongoing_outing_value, o = D().outings[q.outing_data_id]; if (!g || g.outing_data_id !== q.outing_data_id || ms(g.expires_at) <= Date.now()) throw fail('no outing is planned'); g.is_completed = true; delete s.ongoing_outing_value; s.no_ongoing_outing = {};
    var p = s.past_outings.filter(function (x) { return x.cookie_talk_chat_section_data_id === o[3]; })[0], first = !p || !p.outings.some(function (x) { return x.is_completed && x.outing_data_id === g.outing_data_id; }); if (!p) s.past_outings.push(p = { cookie_talk_chat_section_data_id: o[3], outings: [] }); p.outings.push(g); rest(s, o[0], Date.now());
    X.did(k, 952, [o[0]], 1); if (first) gain(k, o[0], o[1]); return { rewards: first ? X.giveAll(k, o[2]) : [], cookie_talks: t }; });

  /* ---- letters */
  function letter(k, id) { var l = talks(k).letters.filter(function (x) { return x.letter_data_id === id; })[0]; if (!l) throw fail('no such letter'); return l; }
  on('CookieTalkService/ReadCookieTalkLetter', function (k, q) { var l = letter(k, q.letter_data_id); l.read_at = { time_value: X.nowTime() }; return { letter: l }; });
  on('CookieTalkService/ReceiveCookieTalkLetterRewards', function (k, q) { var l = letter(k, q.letter_data_id); if (l.reward_state !== 1) throw fail('already received'); l.reward_state = 2; var c = D().cards.filter(function (x) { return x[0] === l.letter_card_data_id; })[0]; return { rewards: c ? X.giveAll(k, [c[3]]) : [], letter: l }; });

  /* ---- the story: a tree of scenes; what one picks pleases some Cookies */
  function tale(k, id) { var s = byId(talks(k).stories, id); if (!s) throw fail('that story is not open'); return s; }
  on('CookieTalkService/StartCookieTalkStory', function (k, q) { var p = D().stories[q.story_data_id]; if (!p) throw fail('unknown story'); if (byId(talks(k).stories, q.story_data_id)) throw fail('already open'); var s = { data_id: q.story_data_id, no_ongoing_node: {}, completed_nodes: [], selection_point_rewarded_node_data_ids: [], rewarded_milestone_data_ids: [] }; talks(k).stories.push(s); return { cookie_talk_story: s, payments: X.payAll(k, p) }; });
  on('CookieTalkService/StartCookieTalkStoryNode', function (k, q) { var s = tale(k, q.story_data_id), n = D().nodes[q.node_data_id]; if (!n || n[0] !== s.data_id) throw fail('unknown scene'); delete s.no_ongoing_node; s.ongoing_node_value = q.node_data_id; return { node_data_id: q.node_data_id, cookie_talk_story: s }; });
  on('CookieTalkService/CompleteCookieTalkStoryNode', function (k, q) { var s = tale(k, q.story_data_id), id = s.ongoing_node_value, n = D().nodes[id]; if (!n) throw fail('no scene is running'); add(s.completed_nodes, id); delete s.ongoing_node_value; s.no_ongoing_node = {}; if (n[2].length && add(s.selection_point_rewarded_node_data_ids, id)) n[2].forEach(function (c, i) { gain(k, c, n[3][i] || 0); }); return { selection_index: q.selection_index || opt(0), cookie_talk_story: s, rewards: [] }; });
  on('CookieTalkService/ReceiveCookieTalkStoryMilestoneReward', function (k, q) { var s = tale(k, q.story_data_id), list = [], ids = q.milestone_data_ids || []; ids.forEach(function (i) { var m = D().miles[i]; if (!m || m[0] !== s.data_id || !add(s.rewarded_milestone_data_ids, i)) throw fail('already received'); list = list.concat(m[1]); }); return { milestone_data_ids: ids, rewards: X.giveAll(k, list) }; });

  /* ---- the castle's decrees: a king, up to four attendants, and three groups of cards that work for some days */
  function decree(k) {
    var c = sub(k, 'castle_decree'), d = D().decree; sub(c, 'owned_card_counts'); sub(c, 'card_unlock_requirement_states'); if (!Array.isArray(c.last_duty_activity_at)) c.last_duty_activity_at = []; sub(c, 'unlocked_card_data_ids', []); Object.keys(d.cards).forEach(function (i) { if (d.cards[i][1]) add(c.unlocked_card_data_ids, +i); }); if (!c.king) c.king = opt(0);
    sub(c, 'unlocked_slot_data_ids', d.slots.filter(function (s) { return !s[3]; }).map(function (s) { return s[1]; })); if (!(c.retainer_seats || []).length) c.retainer_seats = [0, 1, 2, 3].slice(0, d.seats).map(function (i) { return { seat_index: i, no_duty: {}, restricted_until: { no_time: {} }, cookie_data_id: opt(0) }; });
    if (!(c.slot_groups || []).length) c.slot_groups = d.slots.map(function (s) { return s[0]; }).filter(function (g, i, l) { return l.indexOf(g) === i; }).map(function (g) { return { slot_group_data_id: g, slots: {}, no_ongoing: {} }; });
    c.slot_groups.forEach(function (g) { var o = g.ongoing_value; if (o && ms(o.started_at) + Number(o.duration.millis) <= Date.now()) { delete g.ongoing_value; g.no_ongoing = {}; g.slots = {}; } }); sub(c, 'automation', { next_week_starts_at: { no_time: {} }, counters: {} }); return c;
  }
  function group(k, id) { var g = decree(k).slot_groups.filter(function (x) { return x.slot_group_data_id === id; })[0]; if (!g) throw fail('unknown decree'); return g; }
  function kingId(c) { return (c.king || {}).int_value || 0; }
  function court(c) { var m = {}; c.retainer_seats.forEach(function (s) { var i = (s.cookie_data_id || {}).int_value; if (i) m[s.seat_index] = i; }); return { king: c.king, retainers: m, retainer_seats: c.retainer_seats, rewards: [], results: [], payments: [] }; }
  function owned(k, id) { if (id && !byId(k.cookies.acquired, id)) throw fail('that Cookie is not owned'); }
  on('CastleDecreeService/SetCastleDecreeKing', function (k, q) { var back = [], c = decree(k), id = (q.king || {}).int_value || 0; owned(k, id); c.retainer_seats.forEach(function (s) { if (id && (s.cookie_data_id || {}).int_value === id) { back = back.concat(collect(k, s.seat_index || 0).rewards); s.cookie_data_id = opt(0); delete s.duty_value; s.no_duty = {}; } }); c.king = opt(id); var o = court(c); o.rewards = back; return o; });
  on('CastleDecreeService/SetCastleDecreeRetainers', function (k, q) { var back = [], c = decree(k), m = {}, l = q.retainers || {}; (Array.isArray(l) ? l : Object.keys(l).map(function (i) { return { key: i, value: l[i] }; })).forEach(function (e) { m[e.key || 0] = e.value; }); var all = Object.keys(m).map(function (i) { return m[i]; }); all.forEach(function (id, i) { owned(k, id); if (id && (all.indexOf(id) !== i || id === kingId(c))) throw fail('nobody can hold two places'); });
    c.retainer_seats.forEach(function (s) { s.cookie_data_id = opt(m[s.seat_index]); if (!m[s.seat_index]) { back = back.concat(collect(k, s.seat_index || 0).rewards); delete s.duty_value; s.no_duty = {}; } }); var o = court(c); o.rewards = back; return o; });
  on('CastleDecreeService/UnlockCastleDecreeSlot', function (k, q) { var c = decree(k), s = D().decree.slots.filter(function (x) { return x[1] === q.slot_data_id; })[0]; if (!s) throw fail('unknown place'); if (!add(c.unlocked_slot_data_ids, s[1])) throw fail('already open'); return { slot_group: group(k, s[0]) }; });
  on('CastleDecreeService/UnlockCastleDecreeCard', function (k, q) { var c = decree(k); if (!D().decree.cards[q.card_data_id]) throw fail('unknown card'); add(c.unlocked_card_data_ids, q.card_data_id); return { unlocked_card_data_ids: c.unlocked_card_data_ids }; });
  /* which cards' goals are reached, by the same counting as the quests */
  on('CastleDecreeService/UnlockAllCastleDecreeCards', function (k) { var c = decree(k), n = D().decree.needs, fresh = Object.keys(n).map(Number).filter(function (i) { var v = n[i][1]; return c.unlocked_card_data_ids.indexOf(i) < 0 && X.goal(k, n[i][0], v) >= v[v.length - 1]; }); fresh.forEach(function (i) { add(c.unlocked_card_data_ids, i); }); return { newly_unlocked_card_data_ids: fresh, unlocked_card_data_ids: c.unlocked_card_data_ids }; });
  /* what the kingdom's decrees in force give: times the game works out itself, goods and prices are changed here */
  Module.crkPolicy = function (k, kind) { var sum = 0, does = D().decree.does; if (!k.castle_decree) return 0; decree(k).slot_groups.forEach(function (g) { if (g.ongoing_value) Object.keys(g.slots || {}).forEach(function (s) { var c = does[g.slots[s]]; if (c && c[0] === kind) sum += c[1]; }); }); return Math.min(0.9, sum); };
  function boost(paths, side, kind, only) { paths.forEach(function (p) { p = '/ck.game.' + p; var f = H[p]; if (!f || f.boosted) { if (!f) console.warn('[crk] no ' + p); return; } H[p] = function (req, ctx) { X.setBoost((function () { var b = {}; b[side] = function (k, list) { var r = Module.crkPolicy(k, kind); return !r ? list : list.map(function (e) { return only && e[0] !== only ? e : [e[0], side === 'pay' ? Math.max(1, Math.ceil(e[1] * (1 - r))) : Math.round(e[1] * (1 + r))].concat(e.slice(2)); }); }; return b; })()); try { return f(req, ctx); } finally { X.setBoost(null); } }; H[p].boosted = true; }); }
  var COIN = 1154589354;
  boost(['WishtreeService/CompleteWishtreeQuest'], 'give', 42, COIN); boost(['WishtreeService/ReceiveWishtreeDeliveryAchievement'], 'give', 53); boost(['AdventureService/CompleteLand', 'AdventureService/FastForwardLand', 'AdventureService/FastForwardLands', 'EpisodeService/CompleteLandNode'], 'give', 4, COIN);
  boost(['AdventureService/CompleteDailyDungeon', 'AdventureService/FastForwardDailyDungeon'], 'give', 86); boost(['InfiniteDungeonService/CompleteInfiniteDungeonBattle', 'InfiniteDungeonService/FastForwardInfiniteDungeonBattle'], 'give', 81, 1781289153); boost(['GnomeLabService/StartGnomeResearches'], 'pay', 110); boost(['BeascuitService/RerollBeascuitCategory'], 'pay', 46);
  on('CastleDecreeService/StartCastleDecree', function (k, q) {
    var c = decree(k), g = group(k, q.slot_group_data_id), d = D().decree, t = d.times[q.duration_data_id], cards = q.cards || {}, items = q.items || {}, put = {}; if (g.ongoing_value) throw fail('that decree is still in force'); if (!t) throw fail('unknown duration');
    (Array.isArray(cards) ? cards : Object.keys(cards).map(function (i) { return { key: i, value: cards[i] }; })).forEach(function (e) { var s = d.slots.filter(function (x) { return x[1] === +e.key && x[0] === g.slot_group_data_id; })[0], card = d.cards[e.value]; if (!s || c.unlocked_slot_data_ids.indexOf(s[1]) < 0) throw fail('that place is not open'); if (!card || c.unlocked_card_data_ids.indexOf(e.value) < 0 || s[2].indexOf(card[0]) < 0) throw fail('that card cannot be used here'); if (Object.keys(put).some(function (i) { return put[i] === e.value; })) throw fail('each card once'); put[e.key] = e.value; });
    if (!Object.keys(put).length) throw fail('no card was chosen'); var price = (Array.isArray(items) ? items : Object.keys(items).map(function (i) { return { key: i, value: items[i] }; })).map(function (e) { return [+e.key, Number(e.value)]; }).filter(function (e) { return e[1] > 0; }); if (!price.length) throw fail('goods are needed');
    var p = X.payAll(k, price); g.slots = put; delete g.no_ongoing; g.ongoing_value = { started_at: X.nowTime(), duration: { millis: String(t[kingId(c) ? 1 : 0]) } }; return { slot_group: g, payments: p }; });
  on('CastleDecreeService/CancelCastleDecree', function (k, q) { var g = group(k, q.slot_group_data_id); if (!g.ongoing_value) throw fail('nothing to cancel'); if (Date.now() < ms(g.ongoing_value.started_at) + D().decree.keepMs) throw fail('a decree holds for a day at least'); delete g.ongoing_value; g.no_ongoing = {}; g.slots = {}; return { slot_group: g }; });
  function duty(k, i, id, sel) { var c = decree(k), au = c.automation, s = c.retainer_seats[i]; if (ms((au.next_week_starts_at || {}).time_value) <= Date.now() && !c.retainer_seats.some(function (o) { return o !== s && o.duty_value; })) au.next_week_starts_at = { time_value: X.at(monday(Date.now())) }; if (!s || !(s.cookie_data_id || {}).int_value) throw fail('nobody sits there'); if (D().decree.duties.indexOf(id) < 0) throw fail('unknown duty'); delete s.no_duty; s.duty_value = { data_id: id, started_at: X.nowTime(), last_executed_at: { no_time: {} }, selection: sel || { non_selected: {} }, stacked_rewards: [] }; return s; }
  on('CastleDecreeService/StartCastleDecreeRetainerDuty', function (k, q) { return { retainer_seat: duty(k, q.seat_index || 0, q.duty_data_id, q.selection), results: [], payments: [], started_duty_payments: [] }; });
  /* ---- lists of goods to make, saved per slot (also what an attendant fills the houses from) */
  function lists(k) { var c = sub(k, 'craft_preset_storage'); c.level = c.level || 1; sub(c, 'presets', []); return c; }
  function listAt(k, n) { var c = lists(k), room = [2, 3][c.level - 1] || 3; if (n >= room) throw fail('that place is not open'); var p = c.presets.filter(function (x) { return (x.slot || 0) === n; })[0]; if (!p) c.presets.push(p = { slot: n, name: '', craft_lines: [] }); return p; }
  on('ActivityService/GetCraftPresetStorage', function (k) { return { craft_preset_storage: lists(k) }; });
  on('ActivityService/UpdateCraftPreset', function (k, q) { var w = q.preset || {}, p = listAt(k, w.slot || 0); p.craft_lines = w.craft_lines || []; if (w.name) p.name = String(w.name).slice(0, 30); return { preset: p }; });
  on('ActivityService/UpdateCraftPresetName', function (k, q) { var p = listAt(k, q.slot || 0); p.name = String(q.name || '').slice(0, 30); return { slot_index: q.slot || 0, name: p.name }; });
  on('ActivityService/UpCraftPresetStorageLevel', function (k) { var c = lists(k); if (c.level > 1) throw fail('there are no more places'); var p = X.payAll(k, [[1464007916, 1500]]); c.level = 2; return { payments: p, level: 2 }; });
  /* ---- attendants at work: at 3, 9, 15 and 21 o'clock each does its duty with the same requests a player would send. What they bring waits until it is fetched */
  on('CastleDecreeService/StartCastleDecreeRetainerDuties', function (k, q) { (q.duty_settings || []).forEach(function (d) { duty(k, d.seat_index || 0, d.duty_data_id, d.selection); }); return { retainer_seats: decree(k).retainer_seats, results: [], payments: [] }; });
  function idle(k, q) { var i = q.seat_index || 0, s = decree(k).retainer_seats[i], got; if (!s) throw fail('no such seat'); got = collect(k, i); delete s.duty_value; s.no_duty = {}; return { retainer_seat: s, rewards: got.rewards }; }
  on('CastleDecreeService/StopCastleDecreeRetainerDuty', function (k, q) { var o = idle(k, q); o.results = o.payments = []; return o; }); on('CastleDecreeService/CancelCastleDecreeRetainerDutyReservation', function (k, q) { return { retainer_seat: idle(k, q).retainer_seat }; });
  /* hands out what waits at a seat, with the sheet of what was done for it */
  function collect(k, i) { var box = sub(k, 'duty_gifts'), sheets = sub(k, 'duty_tally'), list = (box[i] || []).filter(Array.isArray), sheet = sheets[i] || {}, d = decree(k).retainer_seats[i].duty_value; delete box[i]; delete sheets[i]; if (d) d.stacked_rewards = []; return { rewards: X.deliver(k, list), sheet: sheet }; }
  function look(f) { return X.edit(function (k) { return { v: f(k) }; }).v; }
  function lastHour(now) { var best = 0; [2, 1].forEach(function (d) { D().decree.hours.forEach(function (h) { var t = X.midnight(1) - d * DAY + h * 36e5; if (t <= now && t > best) best = t; }); }); return best; }
  var WORK = {
    1: function (ask) { var n = 45 - ((ask('WishtreeService/UpdateWishtree', {}).wishtree || {}).today_completed_count || 0); for (var again = true; again && n > 0;) { again = false; (ask('WishtreeService/UpdateWishtree', {}).wishtree.slots || []).forEach(function (s) { if (n > 0 && ms(s.available_at) <= Date.now() && ask('WishtreeService/CompleteWishtreeQuest', { slot_number: s.slot_number })) { n--; again = true; } else if (n > 0 && ms(s.available_at) <= Date.now()) ask('WishtreeService/RejectWishtreeQuest', { slot_number: s.slot_number }); }); } ask('WishtreeService/ReceiveWishtreeDeliveryAchievement', {}); return { wishtree_result: { wishtree: look(function (k) { return k.wishtree; }) } }; },
    2: function (ask) { Object.keys(look(function (k) { return sub(sub(k, 'trains'), 'states'); })).forEach(function (n) { var all = [0, 1, 2, 3, 4, 5, 6, 7], s = (ask('TrainService/UpdateTrainStates', { train_nums: [+n] }).train_states || {})[n] || {}; if (s.trade_ended) ask('TrainService/ReceiveTrainRewards', { train_num: +n, train_quest_indices: all }); if (!s.trading) all.forEach(function (i) { ask('TrainService/PayTrainItems', { train_num: +n, train_quest_indices: [i] }); }); }); return { train_result: { trains: look(function (k) { return k.trains; }) } }; },
    3: function (ask) {
      var t = look(function (k) { return { on: sub(k.town, 'segment_unlock_progresses', []), have: sub(k.town, 'unlocked_segments', []) }; }), land = D().decree.land, open = {}; t.on.forEach(function (p) { if (ms(p.passive_not_applied_unlocks_at) <= Date.now()) ask('TownService/FinishTownSegmentUnlock', { segment_data_id: p.data_id }); else open[p.data_id] = 1; }); t.have.forEach(function (s) { open[s.data_id] = 1; });
      Object.keys(land).some(function (i) { return !open[i] && land[i].length && land[i].every(function (b) { return open[b]; }) && ask('TownService/StartTownSegmentUnlock', { segment_data_id: +i }); });
      return { land_expansion_result: look(function (k) { return { segment_unlock_progresses: k.town.segment_unlock_progresses || [], unlocked_segments: k.town.unlocked_segments || [] }; }) }; },
    4: function (ask) {
      var is = function (s) { return D().decree.houses.indexOf(s.data_id) >= 0; }, all = function () { return look(function (k) { return k.town.structures.filter(is); }); }; all().forEach(function (s) { var c = (s.construction_status || {}).constructing; if (c && ms(c.passive_not_applied_ends_at) <= Date.now()) ask('TownService/ApproveConstruction', { structure_id: s.id }); });
      all().filter(function (s) { return (s.construction_status || {}).constructed; }).sort(function (a, b) { return (a.level || 1) - (b.level || 1); }).some(function (s) { return ask('TownService/LevelUpStructure', { id: s.id }); }); return { cookie_house_level_up_result: { structures: all() } }; },
    5: function (ask, sel) {
      var away = null, crew = [], ship = 0; look(function (k) { return k.activities.activities || []; }).forEach(function (a) { var b = a.air_balloon; if (!b) return; ship = b.structure_id; crew = b.cookie_data_ids; if (!ask('ActivityService/FinishAirBalloonActivity', { activity_id: b.id })) away = b; }); var area = (sel.air_balloon_area || {}).activity_data_id;
      if (!away && area) ask('ActivityService/StartAirBalloonActivity', { structure_id: ship || look(function (k) { return (k.town.structures.filter(function (s) { return s.data_id === 1154199011; })[0] || {}).id || ''; }), area_data_id: area, participant_data_ids: crew.length ? crew : look(function (k) { return k.cookies.acquired.slice(0, 5).map(function (c) { return c.data_id; }); }) }); return { air_balloon_result: { activities: look(function (k) { return k.activities; }) } }; },
    6: function (ask, sel) {
      look(function (k) { return sub(sub(k, 'activities'), 'activities', []); }).forEach(function (a) { if (a.craft_production) ask('ActivityService/CollectCraftedProducts', { activity_id: a.craft_production.id }); });
      var p = look(function (k) { return ((k.craft_preset_storage || {}).presets || []).filter(function (x) { return (x.slot || 0) === ((sel.craft_preset || {}).preset_index || 0); })[0] || null; }); ((p || {}).craft_lines || []).forEach(function (l) { (l.activity_data_ids || []).forEach(function (id) { ask('ActivityService/StartCraftProductionActivityV3', { activity_requests: [{ structure_id: l.structure_id, activity_data_ids: [id], participant_data_id_opt: { no_int: {} } }] }); }); });
      return { craft_result: look(function (k) { return { activities: k.activities, structures: k.town.structures }; }) }; },
    7: function (ask) {      /* each ship gets the least cargo it leaves with, or nothing: first what it wishes for, then what there is most of */
      ask('PortService/ReceivePortRewards', {}); var all = (ask('PortService/EnterPorts', {}) || {}).ports || {}, P = X.battle().extra.ports, least = P.rewards[0][0];
      P.slots.forEach(function (d) {
        var r = ((all.states || {})[d[0]] || {}).trade_readied; if (!r) return; var need = least - (r.accumulated_points || 0), list = []; if (need <= 0) return;
        look(function (k) { return Object.keys(P.points).map(function (i) { var twice = r.bonus_item_data_ids.indexOf(+i) >= 0; return [+i, X.itemCount(k, +i), P.points[i] * (twice ? 2 : 1), twice]; }); }).filter(function (g) { return g[1] > 0; }).sort(function (a, b) { return b[3] - a[3] || b[1] * b[2] - a[1] * a[2]; }).forEach(function (g) { if (need <= 0) return; var n = Math.min(g[1], Math.ceil(need / g[2])); list.push({ item_data_id: g[0], amount: n }); need -= n * g[2]; });
        if (need <= 0) ask('PortService/PayPortItems', { port_data_id: d[0], payment_items: list });
      }); return { port_result: { ports: look(function (k) { return k.ports; }) } }; },
    8: function (ask) {
      var way = look(function (k) { return ((k.mine || {}).ongoing_exploration_value || {}).explore_route_type_data_id || 0; }) || +Object.keys(X.battle().mine.routes)[0]; ask('MineService/CompleteExploringMine', {}); var team = look(X.rested);
      if (team.length) ask('MineService/StartExploringMine', { explore_route_type_data_id: way, cookie_data_ids: team, item_placements: [] }); return { mine_result: { mine: look(function (k) { return k.mine || {}; }) } }; }
  };
  function missing(path) { console.warn('[crk] attendants: no ' + path); return function () { return {}; }; }
  /* what each request counts as on the attendant's sheet */
  var TALLY = { 'WishtreeService/CompleteWishtreeQuest': 'completed_wish', 'WishtreeService/ReceiveWishtreeDeliveryAchievement': 'wish_tree_daily_reward_received', 'TrainService/ReceiveTrainRewards': 'train_reward_received', 'ActivityService/StartAirBalloonActivity': 'departed_air_balloon', 'ActivityService/FinishAirBalloonActivity': 'air_balloon_reward_received', 'ActivityService/CollectCraftedProducts': 'collected_craft_production',
    'ActivityService/StartCraftProductionActivityV3': 'filled_craft_production', 'PortService/PayPortItems': 'departed_port', 'TownService/StartTownSegmentUnlock': 'land_expanded', 'TownService/LevelUpStructure': 'cookie_house_level_up', 'MineService/StartExploringMine': 'departed_mine_exploration', 'MineService/CompleteExploringMine': 'mine_exploration_reward_received' };
  function tallied(path, q, a) {
    if (path === 'PortService/ReceivePortRewards') return (a.rewards || []).length ? 'port_reward_received' : null;
    if (path === 'TrainService/PayTrainItems') return look(function (k) { return ((k.trains.states || {})[q.train_num || 0] || {}).trading; }) ? 'departed_train' : null; return TALLY[path] || null;
  }
  function tally(c, name, hour, n) { var l = sub(c, name + '_counter', []), x = l.filter(function (e) { return ms(e.key) === hour; })[0]; if (x) x.value += n; else l.push({ key: X.at(hour), value: n }); }
  function monday(t) { var W = 7 * DAY, o = 4 * DAY - 9 * 36e5; return Math.floor((t - o) / W) * W + W + o; }      /* the next one, Korean time */
  /* every shift since the last visit (two days at most), each at its own hour, so that a train can leave and be back in between */
  function shifts(now) { var out = []; [3, 2, 1].forEach(function (d) { D().decree.hours.forEach(function (h) { var t = X.midnight(1) - d * DAY + h * 36e5; if (t <= now && t > now - 2 * DAY) out.push(t); }); }); return out.sort(function (a, b) { return a - b; }); }
  function atWork() {
    var now = Date.now(), clock = Date.now, res = {}, paid = [];
    shifts(now).forEach(function (hour) {
      var due = look(function (k) { return decree(k).retainer_seats.filter(function (s) { var d = s.duty_value; return d && ms(d.started_at) < hour && ms((d.last_executed_at || {}).time_value) < hour && hour < (ms((k.castle_decree.automation.next_week_starts_at || {}).time_value) || 1e15); }); }); if (!due.length) return;
      Date.now = function () { return hour; };
      try { due.forEach(function (s) { shift(s, hour, res, paid); }); } finally { Date.now = clock; }
    });
    return { results: Object.keys(res).map(function (n) { return res[n]; }), payments: paid };
  }
  function shift(s, hour, res, paid) {
    var d = s.duty_value, seat = s.seat_index || 0, did = {}, kind = D().decree.duty[d.data_id], f = WORK[kind], r;
    var got = X.hold(function () { r = f && f(function (path, q) { try { var a = (H['/ck.game.' + path] || missing(path))(q), n = tallied(path, q, a); if (n) did[n] = (did[n] || 0) + 1; (a.payments || []).forEach(function (p) { paid.push(p); }); return a; } catch (e) { if (!e.grpc) throw e; return null; } }, d.selection || {}); }); if (r) res[kind] = r;
    look(function (k) {
      var c = decree(k), x = c.retainer_seats[seat].duty_value, sheet = sub(sub(k, 'duty_tally'), seat), box = sub(k, 'duty_gifts'); x.last_executed_at = { time_value: X.at(hour) };
      Object.keys(did).forEach(function (n) { tally(sub(c.automation, 'counters'), n, hour, did[n]); tally(sheet, n, hour, did[n]); });
      if (got.length) { got = summed(got); x.stacked_rewards.push({ executed_at: X.at(hour), rewards: got.map(function (g) { return { id: g[0], amount: String(g[1]) }; }) }); box[seat] = summed((box[seat] || []).filter(Array.isArray).concat(got)); } return 0; });
  }
  function summed(l) { var by = {}; l.forEach(function (x) { by[x[0]] = (by[x[0]] || 0) + x[1]; }); return Object.keys(by).map(function (i) { return [+i, by[i]]; }); }
  H['/ck.game.CastleDecreeService/ExecuteCastleDecreeAutomation'] = function () { var w = atWork(); w.castle_decree = look(decree); return w; };
  H['/ck.game.CastleDecreeService/ReceiveCastleDecreeAutomationResults'] = function (q) {
    var w = atWork(); return look(function (k) { var c = decree(k), sum = {}, ids = {}, list = [];
      (q.seat_indices || []).forEach(function (i) { i = i || 0; var d = (c.retainer_seats[i] || {}).duty_value; if (!d) return; ids[i] = d.data_id; var got = collect(k, i); list = list.concat(got.rewards); Object.keys(got.sheet).forEach(function (n) { got.sheet[n].forEach(function (e) { tally(sum, n.replace('_counter', ''), ms(e.key), e.value); }); }); });
      w.castle_decree = c; w.rewards = list; w.duty_data_ids = ids; w.progress_counters = sum; return w; }); };
  /* the missions end with the week: a report of all that was done, with the goods nobody has collected yet */
  H['/ck.game.CastleDecreeService/ReceiveCastleDecreeWeeklyReport'] = function () {
    var w = atWork(); return look(function (k) {
      var c = decree(k), au = c.automation, end = ms((au.next_week_starts_at || {}).time_value), o = { castle_decree: c, results: w.results, payments: w.payments }; if (!end || Date.now() < end) { o.no_weekly_report = {}; return o; }
      var l = c.retainer_seats.filter(function (s) { return s.duty_value; }).map(function (s) { var i = s.seat_index || 0, d = s.duty_value, r = { cookie_data_id: (s.cookie_data_id || {}).int_value, setting: { seat_index: i, duty_data_id: d.data_id, selection: d.selection || { non_selected: {} } }, rewards: collect(k, i).rewards }; delete s.duty_value; s.no_duty = {}; return r; });
      var was = au.counters || {}; au.counters = {}; au.next_week_starts_at = { no_time: {} }; if (!l.length) { o.no_weekly_report = {}; return o; }
      o.weekly_report_value = { week_started_at: X.at(end - 7 * DAY), counters: was, done_duty_data_ids: l.map(function (x) { return x.setting.duty_data_id; }), duties: l }; return o; }); };
})();
