/* The Cake Dungeon (its yearly hidden bosses and the weekly Jam Stone boss) and the stages of events (battles, runs and songs).
 * Seasons, prices and rewards come from the game's tables (crk-battle.json: cake, event). */
(function () {
  'use strict';
  var X = Module.crkInner, H = X.handlers, sub = X.sub, byId = X.byId, fail = X.fail, C = '/ck.game.CakeDungeonService/', V = '/ck.game.EventDungeonService/';
  function on(path, f) { H[path] = function (req) { return X.edit(function (k) { return f(k, req); }); }; }
  function val(v) { return (v || {}).int_value; }
  function none() { return { no_int: {} }; }

  (Module.crkReady = Module.crkReady || {}).dungeon = function (k) { cakes(k); events(k); };

  /* ---- Cake Dungeon */
  function A() { return X.battle().cake; }
  function season(id) { var s = A().seasons.filter(function (x) { return x[0] === id; })[0]; if (!s || s[2] > Date.now() || s[3] <= Date.now()) throw fail('that season is over'); return s; }
  function cakes(k) {
    var c = sub(k, 'cake_dungeons'); ['dungeons', 'seasons', 'season_groups'].forEach(function (n) { sub(c, n, []); }); if (!c.ongoing_action_value) c.no_ongoing_action = {};
    A().seasons.forEach(function (s) { if (s[2] > Date.now() || s[3] <= Date.now()) return;
      if (!byId(c.seasons, s[0])) c.seasons.push({ data_id: s[0], season_rewards_received: false, season_first_play_reward_received: false, dungeons: s[4].map(function (d) { return { data_id: d, acquired_special_piece_amount: 0, acquired_normal_piece_amount: 0, dungeon_records: [] }; }) });
      if (s[1] && !byId(c.season_groups, s[1])) c.season_groups.push({ data_id: s[1], no_global_best_record: {}, is_first_play_rewarded: false });
      s[4].forEach(function (d) { if (!byId(c.dungeons, d)) c.dungeons.push({ data_id: d, fixed_effects: [], random_effects: { slots: [], reroll_count: 0, synergy_effect_data_id: none() }, extra_effect_data_id: none(), effect_shop: { refresh_count: 0, effect_data_ids: [], has_made_first_purchase: false }, random_cookies: { reroll_count: 0, cookie_preset_data_ids: [] } }); }); });
    return c;
  }
  on(C + 'UpdateCakeDungeons', function (k) { return { cake_dungeons: cakes(k) }; });
  /* the weekly boss takes a play from the Trial Grounds; the hidden bosses are free */
  function plays(k, d, n) { if (A().dungeons[d][0] !== 5) return; var l = X.trials(k).play_limit_state; if (l.remaining_play_count < n) throw fail('no plays are left this week'); l.remaining_play_count -= n; }
  function enter(k, q, practice) {
    var s = season(q.season_data_id), c = cakes(k), id = q.dungeon_data_id, d = A().dungeons[id]; if (s[4].indexOf(id) < 0) throw fail('that dungeon is closed'); if (d[0] === 5 && !practice && X.trials(k).play_limit_state.remaining_play_count < 1) throw fail('no plays are left this week');
    var team = X.fighters(k, q.battle_participant || q, X.battleType('CAKE_DUNGEON')), o = { id: X.uuid(), season_data_id: s[0], dungeon_data_id: id, random_seed: X.seed(), battle_team_index: (q.battle_participant || {}).battle_team_index || 0, battle_started_at: X.nowTime(), is_season_ongoing: true, team_effect_data_id: none(), random_cookie_preset_data_id: q.random_cookie_preset_data_id || none() };
    X.either(c, 'ongoing_action', practice ? null : { battle: o }); X.begin(k, 'cake', o.id, team, { on: o, practice: !!practice }); return { payments: practice ? [] : X.payAll(k, d[5]), ongoing_battle: o, team_detail: X.teamDetail(k, team) };
  }
  on(C + 'StartCakeDungeonBattle', function (k, q) { return enter(k, q, false); });
  on(C + 'StartCakeDungeonBattlePractice', function (k, q) { var r = enter(k, q, true); delete r.payments; return r; });
  on(C + 'GetOngoingCakeDungeonBattle', function (k, q) { var r = X.modeRun(k, 'cake', q.battle_id); return { ongoing_battle: r.on, team_detail: X.teamDetail(k, r.team) }; });
  on(C + 'CompleteCakeDungeonBattlePractice', function (k, q) { X.modeRun(k, 'cake', q.battle_id); delete k.mode_runs.cake; return {}; });
  function won(k, sid, id, n) {
    var c = cakes(k), s = byId(c.seasons, sid), S = A().seasons.filter(function (x) { return x[0] === sid; })[0], g = S && byId(c.season_groups, S[1]), d = A().dungeons[id], first = [], per = []; plays(k, id, n);
    if (g && !g.is_first_play_rewarded) { g.is_first_play_rewarded = true; first = first.concat(X.giveAll(k, d[2])); } if (!s.season_first_play_reward_received) { s.season_first_play_reward_received = true; first = first.concat(X.giveAll(k, d[3])); }
    for (var i = 0; i < n; i++) per.push(X.giveAll(k, d[4])); X.did(k, 405, [id], n); X.did(k, 366, [sid], n);
    var r = { cake_dungeon_season_group: g ? { cake_dungeon_season_group_value: g } : { no_cake_dungeon_season_group: {} }, cake_dungeon_season: s, cake_dungeon: byId(c.dungeons, id) }; X.either(r, 'jam_stone_dungeon_play_limit_state', d[0] === 5 ? X.trials(k).play_limit_state : null); return { r: r, first: first, per: per };
  }
  on(C + 'CompleteCakeDungeonBattle', function (k, q) {
    var run = X.modeRun(k, 'cake', q.battle_id), o = run.on, w = won(k, o.season_data_id, o.dungeon_data_id, 1), n = Number(q.dealt_damage || 0), c = cakes(k), g = w.r.cake_dungeon_season_group.cake_dungeon_season_group_value; delete k.mode_runs.cake; X.either(c, 'ongoing_action', null);
    var l = byId(w.r.cake_dungeon_season.dungeons, o.dungeon_data_id), best = l.dungeon_records.filter(function (e) { return e.key === (q.music_type || 0); })[0]; if (!best) l.dungeon_records.push(best = { key: q.music_type || 0, value: { score: '0' } });
    if (n > Number(best.value.score || 0)) best.value.score = String(n); if (g && n > Number((g.global_best_record_value || {}).score || 0)) X.either(g, 'global_best_record', { score: String(n) }); X.did(k, 414, [o.dungeon_data_id], n);
    w.r.first_play_rewards = w.first; w.r.rewards = w.per[0].concat(A().dungeons[o.dungeon_data_id][0] === 5 ? X.teamGains(k, run.team, 100) : []); return w.r; });
  on(C + 'FastForwardCakeDungeonBattle', function (k, q) {
    var n = Math.max(1, q.play_count || 1), id = q.dungeon_data_id; season(q.season_data_id); var s = byId(cakes(k).seasons, q.season_data_id), l = byId(s.dungeons, id); if (!l || !l.dungeon_records.length) throw fail('play it once first');
    var p = []; for (var i = 0; i < n; i++) p = p.concat(X.payAll(k, A().dungeons[id][5])); var w = won(k, s.data_id, id, n); w.r.rewards_per_play = w.per.map(function (r) { return { rewards: r }; }); w.r.payments = p; return w.r; });
  /* the best score of a season, or of all seasons of a group (the all-time boards have ids of their own) */
  function record(k, id, group) {
    var c = cakes(k), g = A().boards[id], S = A().seasons.filter(function (s) { return s[5].indexOf(id) >= 0 || s[0] === id; }).slice(-1)[0], b = 0; if (group && !g && S) g = S[1];
    if (group) b = Number(((byId(c.season_groups, g) || {}).global_best_record_value || {}).score || 0); else if (S) b = ofSeason(byId(c.seasons, S[0]));
    return { key: group ? g : S ? S[0] : 0, score: b };
  }
  function ofSeason(s) { return ((s || {}).dungeons || []).reduce(function (b, d) { return d.dungeon_records.reduce(function (a, e) { return Math.max(a, Number(e.value.score || 0)); }, b); }, 0); }
  /* friends and guild members see these scores: they travel with the player's card */
  Module.crkCakeCard = function (k) { var o = {}, c = (k || {}).cake_dungeons; if (!c) return o; A().seasons.forEach(function (s) { if (s[2] > Date.now() || s[3] <= Date.now()) return; var b = ofSeason(byId(c.seasons || [], s[0])); if (b) o[s[0]] = b; }); (c.season_groups || []).forEach(function (g) { var b = Number((g.global_best_record_value || {}).score || 0); if (b) o[g.data_id] = b; }); return o; };
  function places(k, id, group) {
    var m = record(k, id, group), u = X.me(k), l = m.score ? [{ mine: true, score: m.score, who: u }] : []; (Module.crkSocial && Module.crkSocial.others ? Module.crkSocial.others() : []).forEach(function (p) { var n = Number((p.card.cake || {})[m.key]); if (n > 0) l.push({ score: n, who: p.who }); });
    l.sort(function (a, b) { return b.score - a.score; }); return l.map(function (x, i) { return { mine: x.mine, r: { user_id: x.who.user_id || x.who.id, rank: i + 1, ratio: (i + 1) / l.length, score: String(x.score), user_summary: x.who, original_score: { no_long: {} }, music_type: 0 } }; });
  }
  function board(k, q, group) { var l = places(k, q.ranking_data_id, group), from = q.offset || 0, r = { ranking_data_id: q.ranking_data_id, records: l.slice(from, from + (q.limit || 100)).map(function (x) { return x.r; }) }; X.either(r, 'my_record', (l.filter(function (x) { return x.mine; })[0] || {}).r); return r; }
  on(C + 'GetCakeDungeonRankings', function (k, q) { return board(k, q, false); });
  on(C + 'GetCakeDungeonGlobalRankings', function (k, q) { return board(k, q, true); });
  on(C + 'GetCakeDungeonMyRankings', function (k, q) { var m = {}; (q.ranking_infos || []).forEach(function (i) { var x = places(k, i.ranking_data_id, false).filter(function (y) { return y.mine; })[0]; if (x) m[i.ranking_data_id] = { rank: x.r.rank, ratio: x.r.ratio, score: x.r.score }; }); return { my_records: m, user_summary: X.me(k) }; });

  /* ---- events: stages that are fought and stages that are run to a song */
  function E() { return X.battle().event; }
  function open() { return E().seasons.filter(function (s) { return s[2] <= Date.now() && Date.now() < s[3]; }); }
  function blank(id) { return E().stages[id][5] ? { rhythm_stage: { stage_data_id: +id, is_clear: false, max_score: '0', max_combo: 0 } } : { battle_stage: { stage_data_id: +id, is_clear: false } }; }
  function events(k) {
    var e = sub(k, 'event_dungeons'); ['dungeons', 'key_states', 'histories'].forEach(function (n) { sub(e, n, []); });
    open().forEach(function (s) { if (!e.dungeons.some(function (d) { return d.event_dungeon_season_data_id === s[0]; })) e.dungeons.push({ event_dungeon_season_data_id: s[0], stages: [], no_ongoing_stage: {}, tutorial_stages: [] }); }); return e;
  }
  function place(k, sid) { var d = events(k).dungeons.filter(function (x) { return x.event_dungeon_season_data_id === sid; })[0]; if (!d || !open().some(function (s) { return s[0] === sid; })) throw fail('that event is over'); return d; }
  function stage(d, id) { var s = d.stages.map(function (x) { return x.battle_stage || x.rhythm_stage; }).filter(function (x) { return x.stage_data_id === id; })[0]; if (!s) { var b = blank(id); d.stages.push(b); s = b.battle_stage || b.rhythm_stage; } return s; }
  function known(sid, id) { var t = E().stages[id], s = E().seasons.filter(function (x) { return x[0] === sid; })[0]; if (!t || !s || t[0] !== s[1]) throw fail('unknown stage'); return t; }
  function ticket(k, t, n) { var i = E().keys[t[0]]; return i && t[2] ? X.payAll(k, [[i, t[2] * n]]) : []; }
  function drops(k, t, n) { var l = []; for (var i = 0; i < n; i++) t[4].forEach(function (r) { if (Math.random() < r[2]) l.push([r[0], r[1]]); }); return X.giveAll(k, l); }
  function clear(k, s, t) { if (s.is_clear) return []; s.is_clear = true; return X.giveAll(k, t[3]); }
  function running(k, q) { return X.modeRun(k, 'event', q.ongoing_event_dungeon_stage_id); }
  function over(k, d) { delete k.mode_runs.event; X.either(d, 'ongoing_stage', null); }
  on(V + 'UpdateEventDungeons', function (k) { return { event_dungeons: events(k) }; });
  on(V + 'StartEventDungeonBattleStage', function (k, q) {
    var sid = q.event_dungeon_season_data_id, id = q.event_dungeon_stage_data_id, d = place(k, sid), t = known(sid, id), team = X.fighters(k, q, X.battleType('EVENT_DUNGEON')), o = { id: X.uuid(), event_dungeon_season_data_id: sid, event_dungeon_stage_data_id: id, land_data_id: t[1], random_seed: X.seed() }, i = E().keys[t[0]];
    if (i && t[2] && X.itemCount(k, i) < t[2]) throw fail('not enough keys'); X.either(d, 'ongoing_stage', { ongoing_battle_stage: o }); X.begin(k, 'event', o.id, team, { on: o }); return { ongoing_battle_stage: o, team_detail: X.teamDetail(k, team) }; });
  on(V + 'GetOngoingEventDungeonBattleStage', function (k, q) { var r = running(k, q); return { event_dungeon_season_data_id: q.event_dungeon_season_data_id, ongoing_battle_stage: r.on, team_detail: X.teamDetail(k, r.team) }; });
  on(V + 'CompleteEventDungeonBattleStage', function (k, q) {
    var r = running(k, q), sid = r.on.event_dungeon_season_data_id, id = r.on.event_dungeon_stage_data_id, d = place(k, sid), t = known(sid, id), s = stage(d, id), p = ticket(k, t, 1), f = clear(k, s, t); over(k, d); X.did(k, 203, [id], 1); X.did(k, 321, [id], 1);
    return { event_dungeon_season_data_id: sid, completed_event_dungeon_stage_id: r.on.id, first_clear_rewards: f, rewards: drops(k, t, 1), payments: p, red_flag: false, stage: s }; });
  on(V + 'FailToCompleteEventDungeonBattleStage', function (k, q) { over(k, place(k, running(k, q).on.event_dungeon_season_data_id)); return { event_dungeon_season_data_id: q.event_dungeon_season_data_id, completed_event_dungeon_stage_id: q.ongoing_event_dungeon_stage_id, battle_reset: false }; });
  function runner(k, p) { p = p || {}; var c = byId(k.cookies.acquired, p.cookie_data_id) || {}, s = c.equipped_skin_data_id; return { cookie_data_id: p.cookie_data_id, skin_data_id: typeof s === 'number' ? s : val(s) || 0, is_fixed: !!p.is_fixed }; }
  function song(k, q, n) { var sid = q.event_dungeon_season_data_id, id = q.event_dungeon_stage_data_id, t = known(sid, id), p = q.participants || {}; place(k, sid); return { id: X.uuid(), event_dungeon_season_data_id: sid, event_dungeon_stage_data_id: id, head_participant: runner(k, p.head_participant), tail_participants: (p.tail_participants || []).map(function (x) { return runner(k, x); }), land_data_id: t[1], random_seed: X.seed(), play_count: n }; }
  function rates() { return { cookie_bonus_rate: 0, skin_bonus_rate: 0, collection_bonus_rate: 0, health_point_bonus_rate: 0 }; }
  on(V + 'StartEventDungeonRhythmStage', function (k, q) { var n = Math.max(1, q.play_count || 1), o = song(k, q, n), t = known(o.event_dungeon_season_data_id, o.event_dungeon_stage_data_id), i = E().keys[t[0]]; if (i && t[2] && X.itemCount(k, i) < t[2] * n) throw fail('not enough keys'); X.either(place(k, o.event_dungeon_season_data_id), 'ongoing_stage', { ongoing_rhythm_stage: o }); X.begin(k, 'event', o.id, [], { on: o }); return { ongoing_rhythm_stage: o }; });
  function scored(s, rep) { var n = Number(rep.score || 0), best = n > Number(s.max_score || 0); if (best) s.max_score = String(n); s.max_combo = Math.max(s.max_combo || 0, rep.max_combo || 0); return best; }
  function counted(k, id, rep) { X.did(k, 316, [id], 1); X.did(k, 317, [id], 1); X.did(k, 323, [id], rep.max_combo || 0); X.did(k, 324, [id], Number(rep.score || 0)); X.did(k, 327, [id], Number(rep.score || 0)); }
  on(V + 'FinishEventDungeonRhythmStage', function (k, q) {
    var r = running(k, q), sid = r.on.event_dungeon_season_data_id, id = r.on.event_dungeon_stage_data_id, d = place(k, sid), t = known(sid, id), s = stage(d, id), rep = q.rhythm_stage_report || {}, n = r.on.play_count, out = { event_dungeon_season_data_id: sid, completed_event_dungeon_stage_id: r.on.id, first_clear_rewards: [], rewards: [], red_flag: false, final_score: String(rep.score || 0), is_new_record: false, bonus_rates: rates(), payments: [] };
    if (q.is_clear) { out.payments = ticket(k, t, n); out.is_new_record = scored(s, rep); out.first_clear_rewards = clear(k, s, t); out.rewards = drops(k, t, n); counted(k, id, rep); } over(k, d); out.stage = s; return out; });
  on(V + 'ClearEventDungeonRhythmStageTutorial', function (k, q) { var sid = q.event_dungeon_season_data_id, id = q.event_dungeon_stage_data_id, d = place(k, sid), t = known(sid, id), s = stage(d, id), rep = q.rhythm_stage_report || {}, l = d.tutorial_stages; scored(s, rep); if (!l.some(function (x) { return (x.rhythm_stage || {}).stage_data_id === id; })) l.push({ rhythm_stage: { stage_data_id: id, is_clear: true, max_score: String(rep.score || 0), max_combo: rep.max_combo || 0 } }); var f = clear(k, s, t); counted(k, id, rep);
    return { event_dungeon_season_data_id: sid, event_dungeon_stage_data_id: id, first_clear_rewards: f, rewards: [], final_score: String(rep.score || 0), stage: s, bonus_rates: rates() }; });
  on(V + 'StartEventDungeonRhythmStagePractice', function (k, q) { return { event_dungeon_season_data_id: q.event_dungeon_season_data_id, event_dungeon_stage_data_id: q.event_dungeon_stage_data_id, ongoing_rhythm_stage: song(k, q, 1) }; });
  on(V + 'FinishEventDungeonRhythmStagePractice', function (k, q) { return { event_dungeon_season_data_id: q.event_dungeon_season_data_id, event_dungeon_stage_data_id: q.event_dungeon_stage_data_id, final_score: String((q.rhythm_stage_report || {}).score || 0), bonus_rates: rates(), is_new_record: false }; });
})();
