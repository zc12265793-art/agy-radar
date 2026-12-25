/**
 * @fileoverview 家庭组总览看板聚合服务（同时服务 /admin/dashboard 与 /api/member/dashboard 严格隔离视图）。
 */
export function createDashboardBuilder({
  db, nowSec, getGroupBillingStartAt, classifyModelPool, getPoolEstimate,
  computeMedian, computeApiValueSummary, getGroupRules, isStrictWhitelistMode, ensureGroupJoinCode
}) {
  return function buildDashboardPayload({
    groupId, hours = 168, tzOffsetMin = 480, isAdmin = true, viewerMemberId = null, viewerGroups = []
  }) {
    const now = nowSec();
    const billingStart = getGroupBillingStartAt(groupId);
    const since = Math.max(now - hours * 3600, billingStart);
    const since5h = Math.max(now - 5 * 3600, billingStart);
    const since7d = Math.max(now - 168 * 3600, billingStart);
    const since24h = now - 24 * 3600;

    const groupInfo = db.prepare(`SELECT * FROM groups WHERE group_id = ?`).get(groupId) || null;
    if (groupInfo && !groupInfo.portal_join_code) groupInfo.portal_join_code = ensureGroupJoinCode(groupId);
    const apiVal = computeApiValueSummary(groupId, { now, billingStart, tzOffsetMin });

    const rawLeaderboard = db.prepare(`
      SELECT
        m.member_id, m.display_name, m.active, m.allow_auto_claim, m.is_trusted_quota_source,
        m.allowed_account_hash, m.portal_password_hash, m.portal_registered_at,
        m.last_heartbeat_at, m.last_client_version, m.last_account_mode,
        m.last_seen_account_count, m.last_account_switches_24h,
        COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.input_tokens + MAX(u.output_tokens, u.thinking_tokens) ELSE 0 END), 0) AS total_tokens,
        COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.thinking_tokens ELSE 0 END), 0) AS thinking_tokens,
        COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.cache_read_tokens ELSE 0 END), 0) AS cache_read_tokens,
        ROUND(COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.weighted_units ELSE 0 END), 0), 2) AS weighted_units,
        COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.request_count ELSE 0 END), 0) AS total_reqs,
        ROUND(COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.weighted_units ELSE 0 END), 0), 2) AS units_5h,
        COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.input_tokens + MAX(u.output_tokens, u.thinking_tokens) ELSE 0 END), 0) AS tokens_5h,
        ROUND(COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.weighted_units ELSE 0 END), 0), 2) AS units_7d,
        COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.input_tokens + MAX(u.output_tokens, u.thinking_tokens) ELSE 0 END), 0) AS tokens_7d
      FROM members m
      LEFT JOIN usage_buckets u ON u.group_id = m.group_id AND m.member_id = u.member_id AND u.ts_bucket >= ?
      WHERE m.group_id = ?
      GROUP BY m.member_id
      ORDER BY m.active DESC, units_7d DESC, units_5h DESC, total_tokens DESC
    `).all(since, since, since, since, since, since5h, since5h, since7d, since7d, Math.min(since, since7d), groupId);

    const totalUnits5h = rawLeaderboard.reduce((s, m) => s + Number(m.units_5h || 0), 0);
    const totalTokens5h = rawLeaderboard.reduce((s, m) => s + Number(m.tokens_5h || 0), 0);
    const totalUnits7d = rawLeaderboard.reduce((s, m) => s + Number(m.units_7d || 0), 0);
    const totalTokens7d = rawLeaderboard.reduce((s, m) => s + Number(m.tokens_7d || 0), 0);
    const totalUnitsWin = rawLeaderboard.reduce((s, m) => s + Number(m.weighted_units || 0), 0);
    const totalTokensWin = rawLeaderboard.reduce((s, m) => s + Number(m.total_tokens || 0), 0);

    const quotaHistory = db.prepare(`SELECT * FROM quota_checks WHERE group_id = ? ORDER BY checked_at DESC LIMIT 10`).all(groupId);
    const latestWeekly = quotaHistory.find(q => q.pool_type === 'weekly') || null;
    const latest5h = quotaHistory.find(q => q.pool_type === '5h') || null;
    const cumUnitsAll = Number(db.prepare(`SELECT ROUND(COALESCE(SUM(weighted_units), 0), 3) AS u FROM usage_buckets WHERE group_id = ?`).get(groupId).u || 0);

    const est5h = getPoolEstimate(groupId, '5h', latest5h, cumUnitsAll);
    const estWeekly = getPoolEstimate(groupId, 'weekly', latestWeekly, cumUnitsAll);
    if (groupInfo?.official_5h_remaining_pct != null && (!est5h.checked_at || Number(groupInfo.official_5h_updated_at || 0) >= est5h.checked_at)) {
      const rem = Number(groupInfo.official_5h_remaining_pct);
      Object.assign(est5h, { remaining_pct: rem, estimated_remaining_pct: rem, used_pct: Number((100 - rem).toFixed(1)), checked_at: Number(groupInfo.official_5h_updated_at || 0), reset_time: groupInfo.official_5h_reset_time || null, source: 'plugin_live' });
    }
    if (groupInfo?.official_weekly_remaining_pct != null && (!estWeekly.checked_at || Number(groupInfo.official_weekly_updated_at || 0) >= estWeekly.checked_at)) {
      const rem = Number(groupInfo.official_weekly_remaining_pct);
      Object.assign(estWeekly, { remaining_pct: rem, estimated_remaining_pct: rem, used_pct: Number((100 - rem).toFixed(1)), checked_at: Number(groupInfo.official_weekly_updated_at || 0), reset_time: groupInfo.official_weekly_reset_time || null, source: 'plugin_live' });
    }

    let officialPools = [];
    if (groupInfo?.official_pools_json) { try { officialPools = JSON.parse(groupInfo.official_pools_json); } catch {} }
    if (!officialPools.length) {
      officialPools = [{ pool_key: 'Gemini', remaining_pct: est5h.remaining_pct, reset_time: est5h.reset_time || null, weekly_remaining_pct: estWeekly.remaining_pct, weekly_reset_time: estWeekly.reset_time || null }];
    }

    const poolRows = db.prepare(`
      SELECT member_id, model,
        SUM(CASE WHEN ts_bucket >= ? THEN input_tokens + MAX(output_tokens, thinking_tokens) ELSE 0 END) AS tok_5h,
        SUM(input_tokens + MAX(output_tokens, thinking_tokens)) AS tok_7d
      FROM usage_buckets WHERE group_id = ? AND ts_bucket >= ? GROUP BY member_id, model
    `).all(since5h, groupId, since7d);
    const groupPoolTotals = {};
    const memberPoolTotals = {};
    for (const p of officialPools) groupPoolTotals[p.pool_key] = { tokens_5h: 0, tokens_7d: 0 };
    for (const r of poolRows) {
      const pk = classifyModelPool(r.model);
      if (!groupPoolTotals[pk]) groupPoolTotals[pk] = { tokens_5h: 0, tokens_7d: 0 };
      const t5 = Number(r.tok_5h || 0), t7 = Number(r.tok_7d || 0);
      groupPoolTotals[pk].tokens_5h += t5; groupPoolTotals[pk].tokens_7d += t7;
      if (!memberPoolTotals[r.member_id]) memberPoolTotals[r.member_id] = {};
      if (!memberPoolTotals[r.member_id][pk]) memberPoolTotals[r.member_id][pk] = { tokens_5h: 0, tokens_7d: 0 };
      memberPoolTotals[r.member_id][pk].tokens_5h += t5; memberPoolTotals[r.member_id][pk].tokens_7d += t7;
    }

    const peerSnaps = db.prepare(`
      SELECT s.pool_key, s.remaining_5h_pct, s.remaining_weekly_pct, m.is_trusted_quota_source
      FROM member_quota_snapshots s JOIN members m ON m.member_id = s.member_id AND m.group_id = s.group_id
      WHERE s.group_id = ? AND s.reported_at >= ? AND m.active = 1
    `).all(groupId, now - 1800);

    const enrichedOfficialPools = officialPools.map(p => {
      const tot = groupPoolTotals[p.pool_key] || { tokens_5h: 0, tokens_7d: 0 };
      const rem5 = p.remaining_pct != null ? Number(p.remaining_pct) : null;
      const rem7 = p.weekly_remaining_pct != null ? Number(p.weekly_remaining_pct) : null;
      const used5 = rem5 !== null ? Number((100 - rem5).toFixed(1)) : null;
      const used7 = rem7 !== null ? Number((100 - rem7).toFixed(1)) : null;
      const nonLeader = peerSnaps.filter(r => r.pool_key === p.pool_key && Number(r.is_trusted_quota_source || 0) === 0);
      const updAt = groupInfo?.official_5h_updated_at || est5h.checked_at || null;
      const poolToday = apiVal.today_by_pool[p.pool_key] || { usd: 0, cny: 0 };
      return {
        pool_key: p.pool_key, remaining_5h_pct: rem5, used_5h_pct: used5, reset_5h_time: p.reset_time || null,
        remaining_weekly_pct: rem7, used_weekly_pct: used7, reset_weekly_time: p.weekly_reset_time || null,
        reported_tokens_5h: tot.tokens_5h, reported_tokens_7d: tot.tokens_7d,
        today_api_cny: poolToday.cny, today_api_usd: poolToday.usd,
        has_unreported_drain: Boolean((used5 !== null && used5 >= 3 && tot.tokens_5h === 0) || (used7 !== null && used7 >= 3 && tot.tokens_7d === 0)),
        updated_at: updAt, leader_stale: !updAt || (now - Number(updAt)) > 900,
        peer_sample_count: nonLeader.length,
        peer_ref_5h_pct: computeMedian(nonLeader.map(r => r.remaining_5h_pct != null ? Number(r.remaining_5h_pct) : NaN)),
        peer_ref_weekly_pct: computeMedian(nonLeader.map(r => r.remaining_weekly_pct != null ? Number(r.remaining_weekly_pct) : NaN))
      };
    });

    const devMap = new Map(), hostMap = new Map(), critMap = new Map(), warnMap = new Map();
    if (isAdmin) {
      for (const r of db.prepare(`SELECT member_id, COUNT(DISTINCT device_hash) AS cnt FROM member_devices WHERE group_id = ? AND last_seen_at >= ? GROUP BY member_id`).all(groupId, since24h)) devMap.set(r.member_id, Number(r.cnt || 0));
      for (const r of db.prepare(`SELECT md.member_id, COUNT(DISTINCT md2.member_id) AS peers FROM member_devices md JOIN member_devices md2 ON md.group_id = md2.group_id AND md.device_hash = md2.device_hash AND md.member_id != md2.member_id AND md2.last_seen_at >= ? WHERE md.group_id = ? AND md.last_seen_at >= ? GROUP BY md.member_id`).all(since7d, groupId, since7d)) hostMap.set(r.member_id, Number(r.peers || 0));
      for (const r of db.prepare(`SELECT member_id, SUM(CASE WHEN severity = 'critical' THEN 1 ELSE 0 END) AS c, SUM(CASE WHEN severity != 'critical' THEN 1 ELSE 0 END) AS w FROM tamper_logs WHERE group_id = ? AND created_at >= ? GROUP BY member_id`).all(groupId, since7d)) { critMap.set(r.member_id, Number(r.c || 0)); warnMap.set(r.member_id, Number(r.w || 0)); }
    }

    const baseMembers = isAdmin ? rawLeaderboard : rawLeaderboard.filter(m => m.active === 1);
    let leaderboard = baseMembers.map(m => {
      const share5h = totalTokens5h > 0 ? Number((Number(m.tokens_5h || 0) / totalTokens5h * 100).toFixed(1)) : 0;
      const share7d = totalTokens7d > 0 ? Number((Number(m.tokens_7d || 0) / totalTokens7d * 100).toFixed(1)) : 0;
      const poolsUsage = {};
      for (const ep of enrichedOfficialPools) {
        const mt = memberPoolTotals[m.member_id]?.[ep.pool_key] || { tokens_5h: 0, tokens_7d: 0 };
        const gt = groupPoolTotals[ep.pool_key] || { tokens_5h: 0, tokens_7d: 0 };
        const s5 = gt.tokens_5h > 0 ? Number((mt.tokens_5h / gt.tokens_5h * 100).toFixed(1)) : 0;
        const s7 = gt.tokens_7d > 0 ? Number((mt.tokens_7d / gt.tokens_7d * 100).toFixed(1)) : 0;
        poolsUsage[ep.pool_key] = {
          tokens_5h: mt.tokens_5h, share_5h_pct: s5,
          est_pool_5h_used_pct: (ep.used_5h_pct !== null && mt.tokens_5h > 0) ? Number((ep.used_5h_pct * s5 / 100).toFixed(1)) : 0,
          tokens_7d: mt.tokens_7d, share_7d_pct: s7,
          est_pool_7d_used_pct: (ep.used_weekly_pct !== null && mt.tokens_7d > 0) ? Number((ep.used_weekly_pct * s7 / 100).toFixed(1)) : 0
        };
      }
      const mv = apiVal.by_member[m.member_id] || { today_cny: 0, today_usd: 0, week_7d_cny: 0, week_7d_usd: 0 };
      const common = {
        member_id: m.member_id, display_name: m.display_name, active: m.active,
        is_trusted_quota_source: m.is_trusted_quota_source, last_heartbeat_at: m.last_heartbeat_at,
        last_account_mode: m.last_account_mode, total_tokens: m.total_tokens, tokens_5h: m.tokens_5h, tokens_7d: m.tokens_7d,
        share_5h_pct: share5h, share_7d_pct: share7d, pools_usage: poolsUsage,
        api_value_today_cny: mv.today_cny, api_value_today_usd: mv.today_usd,
        api_value_7d_cny: mv.week_7d_cny, api_value_7d_usd: mv.week_7d_usd
      };
      if (!isAdmin) return { ...common, is_self: m.member_id === viewerMemberId };
      return {
        ...common, allow_auto_claim: m.allow_auto_claim, last_client_version: m.last_client_version,
        portal_registered: Boolean(m.portal_password_hash), portal_registered_at: m.portal_registered_at || null,
        account_hash_prefix: m.allowed_account_hash ? String(m.allowed_account_hash).slice(0, 8) : '',
        last_seen_account_count: m.last_seen_account_count, last_account_switches_24h: m.last_account_switches_24h,
        active_devices_24h: devMap.get(m.member_id) || 0, shared_host_peers: hostMap.get(m.member_id) || 0,
        tamper_count_7d: critMap.get(m.member_id) || 0, warn_count_7d: warnMap.get(m.member_id) || 0
      };
    });
    if (!isAdmin) leaderboard.sort((a, b) => Number(b.is_self) - Number(a.is_self));

    const apiValueOut = {
      date: apiVal.date, today_cny: apiVal.today_cny, today_usd: apiVal.today_usd,
      today_by_pool: apiVal.today_by_pool, week_7d_cny: apiVal.week_7d_cny, week_7d_usd: apiVal.week_7d_usd,
      unpriced_buckets: apiVal.unpriced_buckets, fx: apiVal.fx
    };
    const baseRes = {
      group_id: groupId, group_name: groupInfo?.name || groupId, api_value: apiValueOut,
      family_pools: {
        active_reported_members: rawLeaderboard.filter(m => m.active && m.last_heartbeat_at).length,
        pool_5h: { ...est5h, group_units_5h: Number(totalUnits5h.toFixed(2)), group_tokens_5h: totalTokens5h },
        pool_weekly: { ...estWeekly, group_units_7d: Number(totalUnits7d.toFixed(2)), group_tokens_7d: totalTokens7d },
        official_pools: enrichedOfficialPools
      },
      leaderboard
    };
    if (!isAdmin) return { ...baseRes, viewer_member_id: viewerMemberId, my_groups: viewerGroups };

    const allGroups = db.prepare(`SELECT g.group_id, g.name, g.billing_start_at, g.portal_join_code, (SELECT COUNT(*) FROM members m WHERE m.group_id = g.group_id AND m.active = 1) AS active_members FROM groups g ORDER BY g.created_at ASC`).all();
    const pendingEnrollments = db.prepare(`SELECT id, account_hash, masked_email, device_hash, client_version, first_seen_at, last_seen_at FROM pending_enrollments ORDER BY last_seen_at DESC LIMIT 50`).all().map(e => ({ ...e, account_hash_prefix: e.account_hash.slice(0, 8) }));
    const activeAlerts = db.prepare(`SELECT * FROM alerts WHERE group_id = ? AND resolved = 0 ORDER BY created_at DESC LIMIT 50`).all(groupId);
    const tamperLogs = db.prepare(`SELECT * FROM tamper_logs WHERE group_id = ? ORDER BY created_at DESC LIMIT 50`).all(groupId);
    return {
      ...baseRes, window_hours: hours, strict_whitelist_mode: isStrictWhitelistMode(),
      group_info: groupInfo, all_groups: allGroups, pending_enrollments: pendingEnrollments,
      tamper_logs: tamperLogs, rules: getGroupRules(groupId),
      pool_summary: { total_units_5h: Number(totalUnits5h.toFixed(2)), total_tokens_5h: totalTokens5h, total_units_7d: Number(totalUnits7d.toFixed(2)), total_tokens_7d: totalTokens7d, total_units_window: Number(totalUnitsWin.toFixed(2)), total_tokens_window: totalTokensWin },
      reconciliation: { latest_weekly: latestWeekly, latest_5h: latest5h, history: quotaHistory },
      alerts: activeAlerts
    };
  };
}
