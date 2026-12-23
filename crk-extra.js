/* Everyday requests that each need rules of their own: skins, magic candies and jam stones, the hall of heroes, the trade harbour, music,
 * saved town layouts, extra crafting places, relationships, achievements. Prices come from the game's tables (crk-battle.json, extra). */
(function () {
  'use strict';
  var X = Module.crkInner, H = X.handlers, DAY = 864e5, sub = X.sub, byId = X.byId, fail = X.fail;
  function E() { return X.battle().extra; }
  function on(path, f) { H['/ck.game.' + path] = function (req) { return X.edit(function (k) { return f(k, req); }); }; }
  function opt(v) { return v ? { int_value: v } : { no_int: {} }; }
  function val(o) { return (o || {}).int_value || 0; }
  function cookie(k, id) { var c = byId(k.cookies.acquired, id); if (!c) throw fail('that Cookie is not owned'); return c; }
  function once(k, list, id) { var l = sub(k, list, []); if (l.indexOf(id) >= 0) throw fail('already received'); l.push(id); }

  /* ---- skins and motions */
  on('CookieService/EquipCookieSkin', function (k, q) {
    var c = cookie(k, q.cookie_data_id), l = sub(k.cookies, 'cookie_skins', []).filter(function (x) { return x.cookie_data_id === c.data_id; })[0]; if (E().skins[q.cookie_skin_data_id] !== c.data_id) throw fail('unknown skin');
    if (q.cookie_skin_data_id !== c.skin_data_id && !(l && l.acquired_skin_data_ids.indexOf(q.cookie_skin_data_id) >= 0)) throw fail('that skin is not owned');
    c.skin_data_id = q.cookie_skin_data_id; return { cookie_data_id: c.data_id, cookie_skin_data_id: c.skin_data_id, added_cookie_skin_rewards: [], no_guild_member_changes: {} }; });
  on('CookieService/PurchaseCookieMotion', function (k, q) {
    cookie(k, q.cookie_data_id); var p = E().motions[q.motion_data_id], l = sub(k.cookies, 'cookie_motions', []), m = l.filter(function (x) { return x.cookie_data_id === q.cookie_data_id; })[0]; if (!p) throw fail('unknown motion'); if (!m) l.push(m = { cookie_data_id: q.cookie_data_id, motion_data_ids: [] });
    if (m.motion_data_ids.indexOf(q.motion_data_id) >= 0) throw fail('already owned'); m.motion_data_ids.push(q.motion_data_id); return { cookie_data_id: q.cookie_data_id, motion_data_id: q.motion_data_id, payments: X.payAll(k, p) }; });
  on('CookieService/ToggleAprilFoolsAppearance', function (k, q) { cookie(k, q.cookie_data_id).april_fools_appearance_enabled = !!q.is_enabled; return { cookie_data_id: q.cookie_data_id, is_enabled: !!q.is_enabled }; });

  /* ---- magic candies (0), jam stones (1), awakenings (2): made at level 1, then raised by luck. A failure makes the next try likelier */
  var BAGS = ['magic_candies', 'jam_stones', 'awakenings'];
  function gearOwned(k, id) { var g = E().equip[id]; if (!g) throw fail('unknown item'); return byId(sub(k.inventory, BAGS[g[0]], []), id); }
  function wear(c, id) { var l = sub(c, 'equipped_equipment_items', []), kind = E().equip[id][0]; c.equipped_equipment_items = l.filter(function (x) { return (E().equip[x.data_id] || [])[0] !== kind; }).concat([{ data_id: id }]); }
  function raise(k, q, fresh) {
    var id = q.equipment_item_data_id, g = E().equip[id], o = gearOwned(k, id); if (!g) throw fail('unknown item'); if (fresh ? o : !o) throw fail(fresh ? 'already owned' : 'that item is not owned');
    var c = cookie(k, g[1]), next = (o ? o.level || 0 : 0) + 1, r = g[3][next], odds = ((E().odds[g[0]] || {})[g[2]] || [])[next - 1] || [1, 0, 0]; if (!r) throw fail('already at the highest level');
    var paid = X.payAll(k, r[0]); if (!o) { sub(k.inventory, BAGS[g[0]], []).push(o = { data_id: id, level: 0, upgrade_failure_count: 0, is_next_level_up_success: false }); wear(c, id); }
    var great = Math.random() < odds[2], win = great || o.is_next_level_up_success || Math.random() < odds[0] + odds[1] * (o.upgrade_failure_count || 0), gifts = !win ? r[2] : great ? r[1] : [];
    if (win) { o.level = next; o.upgrade_failure_count = 0; } else o.upgrade_failure_count = (o.upgrade_failure_count || 0) + 1; var then = ((E().odds[g[0]] || {})[g[2]] || [])[o.level]; o.is_next_level_up_success = !!then && then[0] + then[1] * o.upgrade_failure_count >= 1;
    return { upgrade_result: win ? great ? 2 : 1 : 0, equipment_item_type: g[0], equipment_item: o, cookie: c, payments: paid, rewards: X.giveAll(k, gifts), no_guild_member_changes: {} };
  }
  on('CookieService/CreateEquipmentItem', function (k, q) { return raise(k, q, true); }); on('CookieService/UpgradeEquipmentItem', function (k, q) { return raise(k, q, false); });
  on('CookieService/EquipEquipmentItem', function (k, q) { var c = cookie(k, q.cookie_data_id); if (!gearOwned(k, q.equipment_item_data_id)) throw fail('that item is not owned'); if (E().equip[q.equipment_item_data_id][1] !== c.data_id) throw fail('that item is for another Cookie'); wear(c, q.equipment_item_data_id); return { cookie: c }; });
  on('CookieService/UnequipEquipmentItem', function (k, q) { var c = cookie(k, q.cookie_data_id); c.equipped_equipment_items = (c.equipped_equipment_items || []).filter(function (x) { return x.data_id !== q.equipment_item_data_id; }); return { cookie: c }; });

  /* ---- gifts that are given once. The game only offers what has been reached */
  function reached(k, field, id) {      /* a bond grows with the stars all its Cookies have; a costume bond with each costume owned */
    var who = E().ties[id][1], n; if (field === 'relationships') { var l = who.map(function (c) { var o = byId(k.cookies.acquired, c); return o ? o.grade || 0 : -1; }); n = Math.min.apply(null, l) + 1; }
    else n = who.filter(function (s) { return (k.cookies.cookie_skins || []).some(function (c) { return (c.acquired_skin_data_ids || []).indexOf(s) >= 0; }); }).length;
    return E().ties[id][0].map(function (x, i) { return i; }).slice(0, Math.max(0, n));
  }
  function ties(k, field, id, want) {
    if (!E().ties[id]) throw fail('unknown relationship'); var l = sub(sub(k, 'cookie_relationships'), field, []), o = byId(l, id), all = E().ties[id][0], got = [], may = reached(k, field, id); if (!o) l.push(o = { data_id: id, rewarded_indices: [] });
    (want || may).forEach(function (i) { if (all[i] && may.indexOf(i) >= 0 && o.rewarded_indices.indexOf(i) < 0) { o.rewarded_indices.push(i); got.push(all[i]); } }); return { now: o, list: got };
  }
  [['CookieRelationship', 'relationships'], ['CookieSkinRelationship', 'skin_relationships']].forEach(function (t) {
    on('KingdomService/Receive' + t[0] + 'Rewards', function (k, q) { var r = ties(k, t[1], q.relationship_data_id, q.reward_indices || []); if (!r.list.length) throw fail('already received'); return { relationship_data_id: q.relationship_data_id, rewards: X.giveAll(k, r.list), rewarded_relationship: r.now, updated_relationship: r.now }; });
    on('KingdomService/ReceiveAll' + t[0] + 'Rewards', function (k, q) { var list = [], all = (q.relationship_data_ids || []).map(function (id) { var r = ties(k, t[1], id); list = list.concat(r.list); return r.now; }); return { relationship_data_ids: q.relationship_data_ids || [], rewards: X.giveAll(k, list), rewarded_relationships: all, updated_relationships: all }; });
  });
  on('KingdomService/CompleteAchievements', function (k, q) { var done = sub(k, 'achievements', []), list = [], fresh = []; (q.achievement_data_ids || []).forEach(function (id) { if (byId(done, id) || !E().feats[id]) return; var a = { data_id: id, completed_at: X.nowTime() }; done.push(a); fresh.push(a); list = list.concat(E().feats[id]); }); if (!fresh.length) throw fail('already received'); return { completed_achievements: fresh, rewards: X.giveAll(k, list) }; });
  on('KingdomService/ReceiveProsperityLevelReward', function (k, q) { var p = E().thrive[q.prosperity_level]; if (!p) throw fail('unknown level'); once(sub(k, 'kingdom_prosperity'), 'rewarded_prosperity_levels', q.prosperity_level); return { prosperity_level: q.prosperity_level, rewards: X.giveAll(k, p) }; });
  on('QuestService/SetPinnedQuest', function (k, q) { var p = X.sub(k, 'quest_portal'), id = q.quest_id_value; delete p.no_pinned_quest_id; delete p.pinned_quest_id_value; if (id) p.pinned_quest_id_value = id; else p.no_pinned_quest_id = {}; return id ? { pinned_quest_id_value: id } : { no_pinned_quest_id: {} }; });
  on('QuestService/ReceiveQuestContentsListRewards', function (k, q) { var list = []; (q.quest_contents_list_data_ids || []).forEach(function (id) { if (!E().lists[id]) throw fail('unknown list'); once(sub(k, 'quest_portal'), 'rewarded_quest_contents_list_data_ids', id); list = list.concat(E().lists[id]); }); return { rewards: X.giveAll(k, list), quest_contents_list_data_ids: q.quest_contents_list_data_ids || [] }; });

  /* ---- profile */
  on('UserService/UpdateUserProfileTitle', function (k, q) { var p = sub(k, 'profiles'), id = val(q.selected_profile_title); delete p.no_selected_profile_title; delete p.selected_profile_title_value; if (id) p.selected_profile_title_value = { data_id: id }; else p.no_selected_profile_title = {}; return { selected_profile_title: opt(id) }; });
  on('UserService/UpdateUserProfileDeco', function (k, q) { var p = sub(k, 'profiles'), t = q.profile_deco_type || 0, d = { data_id: q.data_id || 0, deco_type: t }; p.selected_profile_decos = (p.selected_profile_decos || []).filter(function (x) { return (x.deco_type || 0) !== t; }).concat(q.data_id ? [d] : []); return { profile_deco: d, unlocked_profile_decos: p.unlocked_profile_decos || [] }; });
  on('UserService/FlipUserProfileCustomCookie', function (k, q) { sub(k, 'profiles').profile_custom_cookie_flip = q.profile_custom_cookie_flip || 0; return { profile_custom_cookie_flip: q.profile_custom_cookie_flip || 0 }; });

  /* ---- music */
  function music(k) { var m = sub(k, 'music_box'); ['favorite_playlist', 'town_bgm_playlist', 'island_bgm_playlist'].forEach(function (n) { sub(sub(m, n), 'music_box_track_data_ids', []); }); sub(m, 'purchased_music_box_track_data_ids', []); return m; }
  on('MusicBoxService/UpdateMusicBox', function (k) { return { music_box: music(k) }; });
  [['SetFavoritePlaylist', 'favorite_playlist'], ['SetTownBgmPlaylist', 'town_bgm_playlist'], ['SetIslandBgmPlaylist', 'island_bgm_playlist']].forEach(function (x) { on('MusicBoxService/' + x[0], function (k, q) { var m = music(k); m[x[1]] = { music_box_track_data_ids: ((q.playlist || {}).music_box_track_data_ids || []).slice(0, 1000) }; return { music_box: m }; }); });
  on('MusicBoxService/PurchaseMusicBoxTracks', function (k, q) { var m = music(k), price = []; (q.music_box_track_data_ids || []).forEach(function (id) { if (m.purchased_music_box_track_data_ids.indexOf(id) >= 0) throw fail('already owned'); m.purchased_music_box_track_data_ids.push(id); price = price.concat(E().tracks[id] || []); }); return { rewards: [], payments: X.payAll(k, price) }; });

  /* ---- the kingdom's layout */
  function places(k) { return sub(sub(k.town, 'town_placement'), 'structure_placements'); }
  function stash(k, keep) { var p = places(k), out = []; (k.town.structures || []).forEach(function (s) { if (p[s.id] && p[s.id].town && X.data().shop[s.data_id] && !keep(s)) { delete p[s.id]; out.push({ stashed: { id: s.id, data_id: s.data_id, stashed_at: X.nowTime() } }); } }); return out; }
  on('TownService/ClearTown', function (k, q) {
    if (q.is_island) throw fail('that cannot be done here'); var kind = E().kinds, keep = function (s) { var t = kind[s.data_id], c = s.construction_status || {}; return !c.constructed || t === 7 || ((t === 3 || t === 8) && !!q.keep_landmarks) || (t === 6 && !!q.keep_productions) || (t === 5 && !!q.keep_cookie_houses); };
    var c = stash(k, keep); return { is_island: false, town_placement: k.town.town_placement, town_changes: c, rewards: [] }; });
  on('TownService/SaveTownPreset', function (k, q) {
    var l = sub(k.town, 'town_preset_refs', []), slot = q.preset_slot_data_id, o = l.filter(function (x) { return x.preset_slot_data_id === slot; })[0]; if (!o) l.push(o = { preset_id: X.uuid(), preset_slot_data_id: slot, last_loaded_at: X.at(0) });
    o.name = String(q.preset_name || o.name || 'Layout').slice(0, 40); o.saved_at = X.nowTime(); sub(k, 'layouts')[o.preset_id] = JSON.parse(JSON.stringify(sub(k.town, 'town_placement'))); return { preset_ref: o, screenshot_url: '' }; });
  function preset(k, id) { var o = (k.town.town_preset_refs || []).filter(function (x) { return x.preset_id === id; })[0]; if (!o) throw fail('no such layout'); return o; }
  on('TownService/LoadTownPreset', function (k, q) {
    var o = preset(k, q.preset_id), want = sub(k, 'layouts')[q.preset_id], p = places(k), changes = []; if (!want) throw fail('no such layout'); want = want.structure_placements || {};
    (k.town.structures || []).forEach(function (s) {
      var a = p[s.id], b = want[s.id]; if (JSON.stringify(a) === JSON.stringify(b) || (!b && !X.data().shop[s.data_id])) return;
      if (b) { p[s.id] = b; changes.push(a ? { updated: { id: s.id, data_id: s.data_id, placement: b, updated_at: X.nowTime() } } : { unstashed: { id: s.id, data_id: s.data_id, placement: b, unstashed_at: X.nowTime(), first_placed_at: (s.first_placed_at || {}).time_value || X.nowTime() } }); }
      else { delete p[s.id]; changes.push({ stashed: { id: s.id, data_id: s.data_id, stashed_at: X.nowTime() } }); }
    });
    var t = sub(k, 'layouts')[q.preset_id]; if (t.tile_placements) k.town.town_placement.tile_placements = JSON.parse(JSON.stringify(t.tile_placements)); o.last_loaded_at = X.nowTime(); return { town_placement: k.town.town_placement, town_changes: changes, rewards: [], preset_ref: o }; });
  on('TownService/RenameTownPreset', function (k, q) { var o = preset(k, q.preset_id); o.name = String(q.new_preset_name || '').slice(0, 40); return { preset_id: q.preset_id, new_preset_ref: o }; });
  on('TownService/DeleteTownPreset', function (k, q) { var o = preset(k, q.preset_id); k.town.town_preset_refs.splice(k.town.town_preset_refs.indexOf(o), 1); delete sub(k, 'layouts')[q.preset_id]; return { preset_id: q.preset_id }; });
  on('TownService/ExpandTownPresetSlot', function (k, q) { var p = E().presets[q.preset_slot_data_id]; if (!p) throw fail('unknown place'); once(k.town, 'town_preset_slot_data_ids', q.preset_slot_data_id); return { preset_slot_data_id: q.preset_slot_data_id, payments: X.payAll(k, p) }; });
  on('TownService/GetTownPreset', function (k, q) { preset(k, q.preset_id); return { town_preset: { preset_id: q.preset_id, owner_id: X.account().mid, town_placement: sub(k, 'layouts')[q.preset_id] || {}, unlocked_segment_data_ids: (k.town.unlocked_segments || []).map(function (s) { return s.data_id; }) }, owner_summary: X.me(k), no_guild_summary: {}, selected_profile_decos: [], is_island: false }; });
  on('TownService/UnlockSkyGardenIsland', function (k, q) { var p = E().gardens[q.island_data_id]; if (!p) throw fail('unknown island'); once(k.town, 'unlocked_sky_garden_island_data_ids', q.island_data_id); return { island_data_id: q.island_data_id, payments: X.payAll(k, p) }; });
  function building(k, id) { var s = (k.town.structures || []).filter(function (x) { return x.id === id; })[0]; if (!s) throw fail('no such structure'); return s; }
  on('TownService/ExpandCraftQueue', function (k, q) { var s = building(k, q.structure_id), d = E().queue[s.data_id], n = s.craft_queue_expansion_count || 0; if (!d || !d[1][n]) throw fail('no more places'); var p = X.payAll(k, [d[1][n]]); s.craft_queue_expansion_count = n + 1; return { payments: p, structure: s }; });
  on('TownService/RecoverCraftQueue', function (k, q) { var s = building(k, q.structure_id), d = E().recover[s.data_id], n = Math.max(1, q.count || 1); if (!d) throw fail('that building needs no recovery'); var u = sub(s, 'craft_queue_daily_usage', { collected_count: 0, recovered_count: 0 }); u.recovered_count = (u.recovered_count || 0) + n; u.last_updated_at = X.nowTime(); return { payments: X.payAll(k, d.map(function (x) { return [x[0], x[1] * n]; })) }; });
  on('TownService/ChangeAutoProductionCanActivate', function (k, q) { var s = building(k, q.structure_id), a = s.auto_production_value; if (!a) throw fail('that building does not work by itself'); a.is_not_activated = !q.enabled; return { structure_id: s.id, auto_production: a }; });
  on('TownService/DemolishStructure', function (k, q) { var s = building(k, q.structure_id), r = X.battle().social.refunds[s.data_id]; if (!r) throw fail('that building cannot be sold'); delete places(k)[s.id]; k.town.structures.splice(k.town.structures.indexOf(s), 1); return { structure_id: s.id, refund_rewards: r[1] > 0 ? X.giveAll(k, [r]) : [] }; });

  /* ---- the trade harbour: load goods all day; the ship leaves at midnight (Korean time) and is back ten minutes later. The more points
   * the goods bring, the better the gifts; the goods on the wish list count double */
  var AWAY = 6e5, WISHES = 3;
  function wishes() { var l = E().ports.pool.slice(), out = []; while (out.length < WISHES && l.length) { var sum = l.reduce(function (a, x) { return a + x[1]; }, 0), r = Math.random() * sum, i = 0; while ((r -= l[i][1]) > 0 && i < l.length - 1) i++; out.push(l.splice(i, 1)[0][0]); } return out; }
  function loading(list) { return { trade_readied: { bonus_item_data_ids: list, accumulated_points: 0, item_accumulated_counts: {}, trade_starts_at: X.at(X.midnight(1)) } }; }
  function ports(k) {
    var all = sub(sub(k, 'ports'), 'states'), changed = [], now = Date.now(); E().ports.slots.forEach(function (s) { if (s[1] === 1 && !all[s[0]]) { all[s[0]] = loading(wishes()); changed.push(s[0]); } });
    Object.keys(all).forEach(function (id) {
      var p = all[id], r = p.trade_readied, t = r && Number(r.trade_starts_at.current_time_millis); if (r && now >= t) { changed.push(+id); if (!r.accumulated_points) p = all[id] = loading(wishes()); else p = all[id] = { trading: { accumulated_points: r.accumulated_points, trade_ends_at: X.at(t + AWAY), next_bonus_item_data_ids: wishes() } }; }
      if (p.trading && now >= Number(p.trading.trade_ends_at.current_time_millis)) { changed.push(+id); all[id] = { trade_ended: { accumulated_points: p.trading.accumulated_points, next_bonus_item_data_ids: p.trading.next_bonus_item_data_ids } }; }
    });
    return changed.filter(function (x, i) { return changed.indexOf(x) === i; });
  }
  on('PortService/EnterPorts', function (k) { var c = ports(k); return { ports: k.ports, changed_port_data_ids: c }; });
  on('PortService/PurchasePort', function (k, q) {
    ports(k); var s = E().ports.slots.filter(function (x) { return x[0] === q.port_data_id; })[0], all = k.ports.states; if (!s) throw fail('unknown ship'); if (all[s[0]]) throw fail('already owned'); if (s[1] === 3) throw fail('that ship comes with a pass from the online store'); if (X.castle(k) < s[2]) throw fail('the castle level is not high enough');
    var p = X.payAll(k, s[3]); all[s[0]] = loading(wishes()); return { port_state: all[s[0]], port_data_id: s[0], payments: p }; });
  on('PortService/PayPortItems', function (k, q) {
    ports(k); var p = (k.ports.states[q.port_data_id] || {}).trade_readied, price = []; if (!p) throw fail('that ship is not here'); (q.payment_items || []).forEach(function (x) { var n = Number(x.amount || 0), v = E().ports.points[x.item_data_id]; if (!v) throw fail('that cannot be shipped'); if (n < 1) return; price.push([x.item_data_id, n]); p.accumulated_points += v * n * (p.bonus_item_data_ids.indexOf(x.item_data_id) >= 0 ? 2 : 1); p.item_accumulated_counts[x.item_data_id] = (p.item_accumulated_counts[x.item_data_id] || 0) + n; });
    return { port_state: k.ports.states[q.port_data_id], port_data_id: q.port_data_id, payments: X.payAll(k, price) }; });
  on('PortService/ReceivePortRewards', function (k) {
    ports(k); var list = [], all = k.ports.states; Object.keys(all).forEach(function (id) { var e = all[id].trade_ended; if (!e) return; var r = E().ports.rewards.filter(function (x) { return e.accumulated_points >= x[0]; }).pop(); if (r) list = list.concat(r[1], r[2].slice(0, 1).map(function (x) { return [x[0], x[1] + Math.floor(Math.random() * (x[2] - x[1] + 1))]; })); all[id] = loading(e.next_bonus_item_data_ids); });
    return { ports: k.ports, rewards: X.giveAll(k, list) }; });

  /* ---- MyCookie's outfits: dyes, own colors, combining two into something new, taking apart */
  function LK() { return X.battle().looks; }
  function aim(k, t) { return t.cookie_look_id ? { look: X.lookById(k, t.cookie_look_id), pay: { no_payment: {} } } : { look: X.unpile(k, t.cookie_look_data_id), pay: { payment: { vanilla_cookie_look: { data_id: t.cookie_look_data_id, amount: '1' } } } }; }
  function drawn(l) { var sum = l.reduce(function (a, x) { return a + x[1]; }, 0), r = Math.random() * sum, i = 0; while ((r -= l[i][1]) >= 0 && i < l.length - 1) i++; return l[i][0]; }
  function chosenColor(id, want) { var d = LK().dyes[id]; if (!d) throw fail('unknown dye'); if (want) { if (!d[1].some(function (c) { return c[0] === want; })) throw fail('that dye has no such color'); return want; } return drawn(d[1]); }
  function tint(o, v) { delete o.no_pending_dyeing; delete o.pending_dyeing_value; if (v) o.pending_dyeing_value = v; else o.no_pending_dyeing = {}; }
  on('CustomCookieService/DyeCookieLook', function (k, q) { var second = val(q.secondary_dyeing_data_id), c = { primary_color_data_id: chosenColor(q.primary_dyeing_data_id, val(q.selected_color_data_id)), secondary_color_data_id: second ? { int_value: chosenColor(second) } : { no_int: {} } }, p = X.payAll(k, [[q.primary_dyeing_data_id, 1]].concat(second ? [[second, 1]] : [])), t = aim(k, q.cookie_look || {}); tint(t.look, c); return { cookie_look: t.look, vanilla_cookie_look_payment: t.pay, payments: p }; });
  on('CustomCookieService/FinalizePendingDyeingCookieLook', function (k, q) { var l = X.lookById(k, q.cookie_look_id), c = l.pending_dyeing_value; if (!c) throw fail('nothing was dyed'); if (q.confirm_pending_dyeing) l.color = { dyeing: c }; tint(l); return { cookie_look: l }; });
  on('CustomCookieService/CustomizeCookieLookColor', function (k, q) { var t = aim(k, q.cookie_look || {}), c = q.custom_color || {}; t.look.color = { custom: { red: c.red || 0, green: c.green || 0, blue: c.blue || 0 } }; return { cookie_look: t.look, vanilla_cookie_look_payment: t.pay }; });
  function gone(k, l) { if (l.is_locked) throw fail('that piece is locked'); if ((l.preset_slots || []).length) throw fail('that piece is worn'); var all = X.looksOf(k); all.splice(all.indexOf(l), 1); }
  on('CustomCookieService/DisassembleCookieLooks', function (k, q) {
    var ids = [], pile = q.vanilla_cookie_looks || [], v = sub(sub(k, 'inventory'), 'vanilla_cookie_looks'), paid = [], gifts = {}; (q.cookie_look_ids || []).forEach(function (id) { var l = X.lookById(k, id); if (!LK().rarity[l.data_id]) throw fail('that cannot be taken apart'); gone(k, l); ids.push(l.data_id); paid.push({ cookie_look: { id: id } }); });
    (Array.isArray(pile) ? pile : Object.keys(pile).map(function (i) { return { key: i, value: pile[i] }; })).forEach(function (e) { var n = Number(e.value || 0), have = Number(v[e.key] || 0); if (!LK().rarity[e.key]) throw fail('that cannot be taken apart'); if (!(n > 0) || n > have) throw fail('not enough of that piece'); if (n === have) delete v[e.key]; else v[e.key] = String(have - n); for (var i = 0; i < n; i++) ids.push(+e.key); paid.push({ vanilla_cookie_look: { data_id: +e.key, amount: String(n) } }); });
    if (!ids.length) throw fail('nothing was chosen'); ids.forEach(function (id) { var r = LK().rarity[id], s = LK().scrap[r]; s[0].concat(Math.random() < s[2] ? s[1] : []).forEach(function (g) { gifts[g[0]] = (gifts[g[0]] || 0) + g[1]; }); });
    return { payments: paid, rewards: X.giveAll(k, Object.keys(gifts).map(function (i) { return [+i, gifts[i]]; })) }; });
  /* weaving always gives another piece of the same category: an Epic one, or a Super Epic one with 0.1 % for each floss and 40 % for the fabric */
  on('CustomCookieService/ComposeCookieLook', function (k, q) {
    var s = LK().shops[q.cookie_look_compose_data_id], n = q.necessary_material_count || 0; if (!s || s[0] !== q.cookie_look_compose_group_data_id) throw fail('that cannot be combined here'); if (n < s[2] || n > s[3]) throw fail('that is not the right amount');
    var g = LK().groups[s[0]], t = aim(k, q.target || {}), l = t.look, kind = LK().kind[l.data_id]; if (!(kind > 0)) throw fail('that piece cannot be woven'); if (l.is_locked || (l.preset_slots || []).length) throw fail('that piece is in use');
    var p = X.payAll(k, [[s[1], n]].concat(s[4])), great = Math.random() < n * LK().rate + (s[4].length ? LK().special : 0), same = function (x) { return Math.abs(LK().kind[x[0]]) === kind; }, l0 = LK().pools[g[1]].filter(same); great = great && l0.length > 0;
    gone(k, l); return { vanilla_cookie_look_payment: t.pay, payments: p, rewards: X.giveAll(k, [[drawn(great ? l0 : LK().pools[g[0]].filter(same)), 1]]), no_cookie_look: {}, composition_result: great ? 2 : 1 }; });
  H['/ck.game.CustomCookieService/GetCookieLookCompositionRates'] = function (q) { var l = LK().pools[q.compose_reward_pool_data_id] || [], sum = l.reduce(function (a, x) { return a + x[1]; }, 0); return { rates: { compose_group_data_id: q.compose_group_data_id, compose_reward_pool_data_id: q.compose_reward_pool_data_id, rates: l.map(function (x, i) { return { cookie_look_data_id: x[0], order: i + 1, rate: x[1] / sum }; }), total_rate: 1 } }; };
  on('CustomCookieService/CompleteCookieLookTheme', function (k, q) { var t = LK().themes[q.cookie_look_theme_data_id]; if (!t) throw fail('that theme has no gift'); once(sub(k, 'inventory'), 'completed_cookie_look_theme_data_ids', q.cookie_look_theme_data_id); return { completed_cookie_look_theme_data_id: q.cookie_look_theme_data_id, rewards: X.giveAll(k, t) }; });

  /* ---- the hall of heroes: five Cookies stand in the temple; those in the other places fight at the level of the weakest of the five */
  function hall(k) { var h = sub(k, 'heroes_hall'), a = sub(h, 'hall_area'); sub(a, 'heroes_hall_cookies', []); sub(a, 'slots', []); if (!a.slots.length) a.slots = E().hall.slots.slice(0, 5).map(function (id) { return { slot_data_id: id }; }); a.slots.forEach(function (s) { var c = (s.slot_status || {}).cool_down; if (c && Number(c.until.current_time_millis) <= Date.now()) delete s.slot_status; }); return a; }
  function roles(k) { void k; return []; }
  function slot(k, id) { var s = hall(k).slots.filter(function (x) { return x.slot_data_id === id; })[0]; if (!s) throw fail('that place is not open yet'); return s; }
  function inside(k, id) { var a = hall(k); return a.heroes_hall_cookies.some(function (c) { return c.cookie_data_id === id; }) || a.slots.some(function (s) { return ((s.slot_status || {}).used || {}).cookie_data_id === id; }); }
  on('HeroesHallService/EnterHeroesHall', function (k) { return { hall_area: hall(k), skill_level_cookies_map: roles(k) }; });
  on('HeroesHallService/RegisterHeroesHallCookie', function (k, q) { var a = hall(k), i = q.index || 0; cookie(k, q.cookie_data_id); if (inside(k, q.cookie_data_id)) throw fail('already in the hall'); if (i > 4) throw fail('unknown place'); if (i < a.heroes_hall_cookies.length) a.heroes_hall_cookies[i] = { cookie_data_id: q.cookie_data_id }; else a.heroes_hall_cookies.push({ cookie_data_id: q.cookie_data_id }); return { hall_area: a }; });
  on('HeroesHallService/RegisterHeroesHallSlotCookie', function (k, q) { var s = slot(k, q.slot_data_id); cookie(k, q.cookie_data_id); if (inside(k, q.cookie_data_id)) throw fail('already in the hall'); if (s.slot_status) throw fail('that place is not ready yet'); s.slot_status = { used: { cookie_data_id: q.cookie_data_id } }; return { slot: s, skill_level_cookies_map: roles(k) }; });
  on('HeroesHallService/UnregisterHeroesHallSlotCookie', function (k, q) { var s = slot(k, q.slot_data_id); if (!(s.slot_status || {}).used) throw fail('that place is empty'); s.slot_status = { cool_down: { until: X.at(Date.now() + DAY) } }; return { slot: s, skill_level_cookies_map: roles(k) }; });
  on('HeroesHallService/SwapHeroesHallCookies', function (k, q) { var a = hall(k), t = a.heroes_hall_cookies.filter(function (c) { return c.cookie_data_id === q.user_selected_cookie_data_id; })[0], s = a.slots.filter(function (x) { return ((x.slot_status || {}).used || {}).cookie_data_id === q.selected_slot_cookie_data_id; })[0]; if (!t || !s) throw fail('no such Cookie in the hall'); t.cookie_data_id = q.selected_slot_cookie_data_id; s.slot_status.used.cookie_data_id = q.user_selected_cookie_data_id; return { hall_area: a }; });
  on('HeroesHallService/UnlockHeroesHallCookieSlot', function (k, q) { var a = hall(k), id = q.slot_data_id; if (E().hall.slots.indexOf(id) < 0) throw fail('unknown place'); if (a.slots.some(function (s) { return s.slot_data_id === id; })) throw fail('already open'); var s = { slot_data_id: id }; a.slots.push(s); return { slot: s }; });
  function hurried(k, s, ms) { var c = (s.slot_status || {}).cool_down; if (!c) throw fail('nothing to wait for'); var t = Number(c.until.current_time_millis) - ms; if (t <= Date.now()) delete s.slot_status; else c.until = X.at(t); }
  on('HeroesHallService/AccelerateHeroesHallCookieSlotCoolDown', function (k, q) { var s = slot(k, q.slot_data_id), u = X.speedUp(k, q.time_reducer_spends); hurried(k, s, u.ms); return { payments: u.payments, slot: s, advertisement_state: k.advertisement_state }; });
  on('HeroesHallService/InstantCompleteHeroesHallCookieSlotCoolDown', function (k, q) { var s = slot(k, q.slot_data_id), c = (s.slot_status || {}).cool_down; if (!c) throw fail('nothing to wait for'); var p = X.hurry(k, Number(c.until.current_time_millis) - Date.now(), q.instant_completion_method); delete s.slot_status; return { slot: s, payments: p, advertisement_state: k.advertisement_state }; });
  on('HeroesHallService/ActivateHeroesHallStatue', function (k) { var h = sub(k, 'heroes_hall'); delete h.closed; h.area = h.area || { heroes_statue_level: 1 }; return { statue_area: h.area }; });
  on('HeroesHallService/LevelUpHeroesHallStatue', function (k) { var h = sub(k, 'heroes_hall'), a = h.area; if (!a) throw fail('the statue is not awake yet'); var n = (a.heroes_statue_level || 1) + 1, p = E().hall.statue[n]; if (!p) throw fail('already at the highest level'); p = X.payAll(k, p); a.heroes_statue_level = n; return { level: n, payments: p }; });
})();
