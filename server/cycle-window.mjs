/**
 * @fileoverview 官方额度池周期起算点对齐、组长离线自动接力组员实时快照、以及未接入掉电检测。
 */

export const LEADER_STALE_SEC = 900; // 组长超过 15 分钟无余量更新即自动启用组员实时接力
const PEER_FRESH_SEC = 1800; // 组员快照 30 分钟内有效

/**
 * 解析每个官方额度池（Gemini / Claude & GPT）的当前有效余量：
 * - 组长在线（<=15m）：以组长授信设备为准；
 * - 组长离线（>15m）：自动接力使用在线已验签组员的最新中位数快照，保证 24h 实时准确。
 */
export function resolveEffectiveOfficialPools(db, groupId, groupInfo, now, computeMedian) {
  let storedPools = [];
  if (groupInfo?.official_pools_json) {
    try {
      const parsed = JSON.parse(groupInfo.official_pools_json);
      if (Array.isArray(parsed)) storedPools = parsed;
    } catch {}
  }

  const leaderUpdatedAt = Number(groupInfo?.official_leader_updated_at || groupInfo?.official_5h_updated_at || 0);
  const leaderStale = !leaderUpdatedAt || (now - leaderUpdatedAt) > LEADER_STALE_SEC;

  const peerSnaps = db.prepare(`
    SELECT s.pool_key, s.remaining_5h_pct, s.remaining_weekly_pct, s.reset_5h_time, s.reset_weekly_time,
           s.reported_at, m.is_trusted_quota_source
    FROM member_quota_snapshots s
    JOIN members m ON m.member_id = s.member_id AND m.group_id = s.group_id
    WHERE s.group_id = ? AND s.reported_at >= ? AND m.active = 1
    ORDER BY s.reported_at DESC
  `).all(groupId, now - PEER_FRESH_SEC);

  const poolKeySet = new Set(['Gemini', 'Claude & GPT']);
  for (const p of storedPools) if (p?.pool_key) poolKeySet.add(p.pool_key);
  for (const s of peerSnaps) if (s?.pool_key) poolKeySet.add(s.pool_key);

  const out = [];
  for (const pk of poolKeySet) {
    const sp = storedPools.find(x => x && x.pool_key === pk) || null;
    const nonLeader = peerSnaps.filter(r => r.pool_key === pk && Number(r.is_trusted_quota_source || 0) === 0);
    const peerRef5h = computeMedian(nonLeader.map(r => r.remaining_5h_pct != null ? Number(r.remaining_5h_pct) : NaN));
    const peerRef7d = computeMedian(nonLeader.map(r => r.remaining_weekly_pct != null ? Number(r.remaining_weekly_pct) : NaN));
    const latestPeer = nonLeader[0] || null;

    let rem5 = sp?.remaining_pct != null ? Number(sp.remaining_pct) : (pk === 'Gemini' && groupInfo?.official_5h_remaining_pct != null ? Number(groupInfo.official_5h_remaining_pct) : null);
    let rem7 = sp?.weekly_remaining_pct != null ? Number(sp.weekly_remaining_pct) : (pk === 'Gemini' && groupInfo?.official_weekly_remaining_pct != null ? Number(groupInfo.official_weekly_remaining_pct) : null);
    let reset5 = sp?.reset_time || (pk === 'Gemini' ? groupInfo?.official_5h_reset_time || null : null);
    let reset7 = sp?.weekly_reset_time || (pk === 'Gemini' ? groupInfo?.official_weekly_reset_time || null : null);
    let updatedAt = Number(sp?.updated_at || leaderUpdatedAt || 0) || null;
    let quotaSource = sp?.source === 'peer_relay' ? 'peer_relay' : 'leader';

    if (leaderStale && nonLeader.length > 0) {
      if (peerRef5h !== null) rem5 = peerRef5h;
      if (peerRef7d !== null) rem7 = peerRef7d;
      if (latestPeer?.reset_5h_time !== undefined) reset5 = latestPeer.reset_5h_time || null;
      if (latestPeer?.reset_weekly_time) reset7 = latestPeer.reset_weekly_time;
      updatedAt = Number(latestPeer?.reported_at || updatedAt || now);
      quotaSource = 'peer_relay';
    }

    out.push({
      pool_key: pk,
      remaining_5h_pct: rem5,
      used_5h_pct: rem5 !== null ? Number((100 - rem5).toFixed(1)) : null,
      reset_5h_time: reset5,
      remaining_weekly_pct: rem7,
      used_weekly_pct: rem7 !== null ? Number((100 - rem7).toFixed(1)) : null,
      reset_weekly_time: reset7,
      updated_at: updatedAt,
      leader_updated_at: leaderUpdatedAt || null,
      leader_stale: leaderStale,
      quota_source: quotaSource,
      peer_sample_count: nonLeader.length,
      peer_ref_5h_pct: peerRef5h,
      peer_ref_weekly_pct: peerRef7d
    });
  }
  return out;
}

/**
 * 精准计算指定额度池当前 5h 周期与当前周池周期的真实起算时间戳：
 * - 5h 周期对齐 reset_5h_time - 5h（刚重置回 100% 且无倒计时则起算点 = now，不把上轮旧消耗混进来）；
 * - 周池周期对齐 MAX(billingStart, weekly_reset_time - 7d, 最近一次提前/正常周重置时刻)，提前放水后自动清零重算。
 */
export function resolvePoolCycleWindows(db, groupId, pool, now, billingStart) {
  const align5m = (sec) => Math.floor(sec / 300) * 300;
  let start5h = Math.max(billingStart, now - 5 * 3600);
  const r5Ms = pool?.reset_5h_time ? Date.parse(pool.reset_5h_time) : NaN;
  if (Number.isFinite(r5Ms) && r5Ms > now * 1000 && r5Ms <= (now + 5.5 * 3600) * 1000) {
    start5h = Math.max(billingStart, align5m(Math.floor(r5Ms / 1000) - 5 * 3600));
  } else if (pool?.remaining_5h_pct !== null && Number(pool.remaining_5h_pct) >= 99.9 && !pool?.reset_5h_time) {
    // 5h 池满血 100% 且未开启新 5h 倒计时，当前 5h 周期无消耗
    start5h = now + 300;
  }

  let startWeekly = Math.max(billingStart, now - 7 * 86400);
  let weeklyBasis = 'rolling_7d';
  const r7Ms = pool?.reset_weekly_time ? Date.parse(pool.reset_weekly_time) : NaN;
  if (Number.isFinite(r7Ms) && r7Ms > now * 1000 && r7Ms <= (now + 7.5 * 86400) * 1000) {
    startWeekly = Math.max(startWeekly, align5m(Math.floor(r7Ms / 1000) - 7 * 86400));
    weeklyBasis = 'official_cycle';
  }

  const latestReset = db.prepare(`
    SELECT reset_kind, detected_at FROM pool_reset_events
    WHERE group_id = ? AND pool_key = ? AND detected_at >= ?
    ORDER BY detected_at DESC LIMIT 1
  `).get(groupId, pool.pool_key, now - 7 * 86400);

  if (latestReset && Number(latestReset.detected_at) > startWeekly) {
    startWeekly = Math.max(billingStart, align5m(Number(latestReset.detected_at)));
    weeklyBasis = latestReset.reset_kind === 'early_weekly' ? 'early_reset' : 'weekly_reset';
  }

  return { start5h, startWeekly, weeklyBasis };
}

/**
 * 判断官方掉电是否显著高于已接入插件成员上报的真实价值（存在未装插件成员/设备消耗）。
 */
export function detectUnmonitoredDrain(usedPct, reportedTokens, reportedUsd, poolKey) {
  if (usedPct === null || usedPct === undefined || Number(usedPct) < 3) return false;
  const u = Number(usedPct);
  const tok = Number(reportedTokens || 0);
  const usd = Number(reportedUsd || 0);
  if (tok === 0 && u >= 3) return true;
  const minUsdPerPct = poolKey === 'Claude & GPT' ? 0.6 : 0.35;
  return u >= 5 && usd < u * minUsdPerPct;
}
