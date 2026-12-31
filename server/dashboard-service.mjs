/**
 * @fileoverview 家庭组总览看板聚合服务（支持组长离线自动接力、周期精准对齐、未接入掉电防误摊与成员只读隔离）。
 */
export function createDashboardBuilder({
  db, nowSec, getGroupBillingStartAt, classifyModelPool, getPoolEstimate,
  computeMedian, computeApiValueSummary, getGroupRules, isStrictWhitelistMode, ensureGroupJoinCode,
  computeBucketCostUsd, usdToCny, roundUsd,
  resolveEffectiveOfficialPools, resolvePoolCycleWindows, detectUnmonitoredDrain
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
        m.member_id, m.display_name, m.active, m.allow_auto_claim, m.approved_devices, m.is_trusted_quota_source,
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

    const effPools = resolveEffectiveOfficialPools(db, groupId, groupInfo, now, computeMedian);
    const activePoolKeys = effPools.map(p => p.pool_key);
    const poolWins = {};
    let minQueryTs = now;
    for (const p of effPools) {
      const w = resolvePoolCycleWindows(db, groupId, p, now, billingStart);
      poolWins[p.pool_key] = w;
      minQueryTs = Math.min(minQueryTs, w.start5h, w.startWeekly);
    }

    const cycleBuckets = db.prepare(`
      SELECT member_id, model, ts_bucket, input_tokens, output_tokens, thinking_tokens, cache_read_tokens
      FROM usage_buckets WHERE group_id = ? AND ts_bucket >= ?
    `).all(groupId, minQueryTs);

    const mk = () => ({ tokens_5h: 0, throughput_5h: 0, usd_5h: 0, tokens_7d: 0, throughput_7d: 0, usd_7d: 0 });
    const groupPoolTotals = {}, memberPoolTotals = {};
    for (const p of effPools) groupPoolTotals[p.pool_key] = mk();
    for (const r of cycleBuckets) {
      const pk = classifyModelPool(r.model, activePoolKeys);
      const w = poolWins[pk] || { start5h: since5h, startWeekly: since7d };
      const tsB = Number(r.ts_bucket || 0);
      const in5 = tsB >= w.start5h, in7 = tsB >= w.startWeekly;
      if (!in5 && !in7) continue;
      const tk = Number(r.input_tokens || 0) + Math.max(Number(r.output_tokens || 0), Number(r.thinking_tokens || 0));
      const thr = tk + Number(r.cache_read_tokens || 0);
      const { usd } = computeBucketCostUsd(r);
      if (!groupPoolTotals[pk]) groupPoolTotals[pk] = mk();
      if (!memberPoolTotals[r.member_id]) memberPoolTotals[r.member_id] = {};
      if (!memberPoolTotals[r.member_id][pk]) memberPoolTotals[r.member_id][pk] = mk();
      for (const t of [groupPoolTotals[pk], memberPoolTotals[r.member_id][pk]]) {
        if (in5) { t.tokens_5h += tk; t.throughput_5h += thr; t.usd_5h += usd; }
        if (in7) { t.tokens_7d += tk; t.throughput_7d += thr; t.usd_7d += usd; }
      }
    }

    const enrichedOfficialPools = effPools.map(p => {
      const tot = groupPoolTotals[p.pool_key] || mk();
      const poolToday = apiVal.today_by_pool[p.pool_key] || { usd: 0, cny: 0 };
      const unmon5 = detectUnmonitoredDrain(p.used_5h_pct, tot.tokens_5h, tot.usd_5h, p.pool_key);
      const unmon7 = detectUnmonitoredDrain(p.used_weekly_pct, tot.tokens_7d, tot.usd_7d, p.pool_key);
      return {
        ...p,
        reported_tokens_5h: tot.tokens_5h, reported_throughput_5h: tot.throughput_5h, reported_cny_5h: usdToCny(tot.usd_5h),
        reported_tokens_7d: tot.tokens_7d, reported_throughput_7d: tot.throughput_7d, reported_cny_7d: usdToCny(tot.usd_7d),
        weekly_basis: poolWins[p.pool_key]?.weeklyBasis || 'rolling_7d',
        today_api_cny: poolToday.cny, today_api_usd: poolToday.usd,
        unmonitored_5h: unmon5, unmonitored_7d: unmon7,
        has_unreported_drain: Boolean(unmon5 || unmon7)
      };
    });

    const devMap = new Map(), hostMap = new Map(), critMap = new Map(), warnMap = new Map();
    if (isAdmin) {
      for (const r of db.prepare(`SELECT member_id, COUNT(DISTINCT device_hash) AS cnt FROM member_devices WHERE group_id = ? AND last_seen_at >= ? GROUP BY member_id`).all(groupId, since24h)) devMap.set(r.member_id, Number(r.cnt || 0));
      for (const r of db.prepare(`SELECT md.member_id, COUNT(DISTINCT md2.member_id) AS peers FROM member_devices md JOIN member_devices md2 ON md.group_id = md2.group_id AND md.device_hash = md2.device_hash AND md.member_id != md2.member_id AND md2.last_seen_at >= ? WHERE md.group_id = ? AND md.last_seen_at >= ? GROUP BY md.member_id`).all(since7d, groupId, since7d)) hostMap.set(r.member_id, Number(r.peers || 0));
      for (const r of db.prepare(`SELECT member_id, SUM(CASE WHEN severity = 'critical' THEN 1 ELSE 0 END) AS c, SUM(CASE WHEN severity != 'critical' THEN 1 ELSE 0 END) AS w FROM tamper_logs WHERE group_id = ? AND created_at >= ? GROUP BY member_id`).all(groupId, since7d)) { critMap.set(r.member_id, Number(r.c || 0)); warnMap.set(r.member_id, Number(r.w || 0)); }
    }

    const totalTokens5h = rawLeaderboard.reduce((s, m) => s + Number(m.tokens_5h || 0), 0);
    const totalTokens7d = rawLeaderboard.reduce((s, m) => s + Number(m.tokens_7d || 0), 0);
    const baseMembers = isAdmin ? rawLeaderboard : rawLeaderboard.filter(m => m.active === 1);
    let leaderboard = baseMembers.map(m => {
      const poolsUsage = {};
      for (const ep of enrichedOfficialPools) {
        const mt = memberPoolTotals[m.member_id]?.[ep.pool_key] || mk();
        const gt = groupPoolTotals[ep.pool_key] || mk();
        const s5 = gt.usd_5h > 0 ? Number((mt.usd_5h / gt.usd_5h * 100).toFixed(1)) : (gt.tokens_5h > 0 ? Number((mt.tokens_5h / gt.tokens_5h * 100).toFixed(1)) : 0);
        const s7 = gt.usd_7d > 0 ? Number((mt.usd_7d / gt.usd_7d * 100).toFixed(1)) : (gt.tokens_7d > 0 ? Number((mt.tokens_7d / gt.tokens_7d * 100).toFixed(1)) : 0);
        poolsUsage[ep.pool_key] = {
          tokens_5h: mt.tokens_5h, throughput_5h: mt.throughput_5h, cny_5h: usdToCny(mt.usd_5h), share_5h_pct: s5, unmonitored_5h: ep.unmonitored_5h,
          est_pool_5h_used_pct: (!ep.unmonitored_5h && ep.used_5h_pct != null && mt.throughput_5h > 0) ? Number((ep.used_5h_pct * s5 / 100).toFixed(1)) : null,
          tokens_7d: mt.tokens_7d, throughput_7d: mt.throughput_7d, cny_7d: usdToCny(mt.usd_7d), share_7d_pct: s7, unmonitored_7d: ep.unmonitored_7d, weekly_basis: ep.weekly_basis,
          est_pool_7d_used_pct: (!ep.unmonitored_7d && ep.used_weekly_pct != null && mt.throughput_7d > 0) ? Number((ep.used_weekly_pct * s7 / 100).toFixed(1)) : null
        };
      }
      const mv = apiVal.by_member[m.member_id] || { today_cny: 0, today_usd: 0, week_7d_cny: 0, week_7d_usd: 0 };
      const common = {
        member_id: m.member_id, display_name: m.display_name, active: m.active,
        is_trusted_quota_source: m.is_trusted_quota_source, last_heartbeat_at: m.last_heartbeat_at,
        last_account_mode: m.last_account_mode, total_tokens: m.total_tokens, tokens_5h: m.tokens_5h, tokens_7d: m.tokens_7d,
        share_5h_pct: totalTokens5h > 0 ? Number((Number(m.tokens_5h || 0) / totalTokens5h * 100).toFixed(1)) : 0,
        share_7d_pct: totalTokens7d > 0 ? Number((Number(m.tokens_7d || 0) / totalTokens7d * 100).toFixed(1)) : 0,
        pools_usage: poolsUsage,
        api_value_today_cny: mv.today_cny, api_value_today_usd: mv.today_usd,
        api_value_7d_cny: mv.week_7d_cny, api_value_7d_usd: mv.week_7d_usd
      };
      if (!isAdmin) return { ...common, is_self: m.member_id === viewerMemberId };
      return {
        ...common, allow_auto_claim: m.allow_auto_claim, approved_devices: Math.max(1, Number(m.approved_devices || 1)), last_client_version: m.last_client_version,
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
    const gemEff = enrichedOfficialPools.find(p => p.pool_key === 'Gemini') || {};
    const baseRes = {
      group_id: groupId, group_name: groupInfo?.name || groupId, api_value: apiValueOut,
      family_pools: {
        active_reported_members: rawLeaderboard.filter(m => m.active && m.last_heartbeat_at).length,
        pool_5h: { remaining_pct: gemEff.remaining_5h_pct ?? null, used_pct: gemEff.used_5h_pct ?? null, reset_time: gemEff.reset_5h_time || null, group_tokens_5h: totalTokens5h },
        pool_weekly: { remaining_pct: gemEff.remaining_weekly_pct ?? null, used_pct: gemEff.used_weekly_pct ?? null, reset_time: gemEff.reset_weekly_time || null, group_tokens_7d: totalTokens7d },
        official_pools: enrichedOfficialPools
      },
      leaderboard
    };
    if (!isAdmin) return { ...baseRes, viewer_member_id: viewerMemberId, my_groups: viewerGroups };

    const quotaHistory = db.prepare(`SELECT * FROM quota_checks WHERE group_id = ? ORDER BY checked_at DESC LIMIT 10`).all(groupId);
    const allGroups = db.prepare(`SELECT g.group_id, g.name, g.billing_start_at, g.portal_join_code, (SELECT COUNT(*) FROM members m WHERE m.group_id = g.group_id AND m.active = 1) AS active_members FROM groups g ORDER BY g.created_at ASC`).all();
    const pendingEnrollments = db.prepare(`SELECT id, account_hash, masked_email, device_hash, client_version, first_seen_at, last_seen_at FROM pending_enrollments ORDER BY last_seen_at DESC LIMIT 50`).all().map(e => ({ ...e, account_hash_prefix: e.account_hash.slice(0, 8) }));
    const activeAlerts = db.prepare(`SELECT * FROM alerts WHERE group_id = ? AND resolved = 0 ORDER BY created_at DESC LIMIT 50`).all(groupId);
    const tamperLogs = db.prepare(`SELECT * FROM tamper_logs WHERE group_id = ? ORDER BY created_at DESC LIMIT 50`).all(groupId);
    return {
      ...baseRes, window_hours: hours, strict_whitelist_mode: isStrictWhitelistMode(),
      group_info: groupInfo, all_groups: allGroups, pending_enrollments: pendingEnrollments,
      tamper_logs: tamperLogs, rules: getGroupRules(groupId),
      reconciliation: { latest_weekly: quotaHistory.find(q => q.pool_type === 'weekly') || null, latest_5h: quotaHistory.find(q => q.pool_type === '5h') || null, history: quotaHistory },
      alerts: activeAlerts
    };
  };
}
