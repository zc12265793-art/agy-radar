/**
 * @fileoverview 家庭共享池同周期单调递减实时仲裁、组长权威校准、周期起算对齐及未接入掉电检测。
 *
 * 物理不变量：Google One 家庭组共用同一配额桶；在同一 reset_time 周期内剩余百分比单调不增，
 * 跨周期（reset_time 顺延或回血 >=99%）自动跃迁，组长在线时提供反伪造校准底线，组长关机时全员无缝实时驱动。
 */

export const LEADER_STALE_SEC = 900; // 15 分钟内视为新鲜采样
const PEER_FRESH_SEC = 1800; // 组员实时快照 30 分钟有效窗口

export function normalizeOfficialPoolKey(raw) {
  const s = String(raw || '').toLowerCase().trim();
  if (/claude|sonnet|opus|haiku|anthropic|gpt|codex|openai|(?:^|[-_:/\s])o[134](?:$|[-_:/\s])/.test(s)) {
    return 'Claude & GPT';
  }
  if (/\bargon\b/.test(s)) return 'Argon';
  if (/\bcarbon\b/.test(s)) return 'Carbon';
  return 'Gemini';
}

function arbitrateWindowField({ prevPct, prevReset, prevTs, candPct, candReset, candTs, candIsLeader }) {
  if (candPct === null || candPct === undefined || !Number.isFinite(Number(candPct))) {
    return { pct: prevPct, reset: prevReset, updated: false };
  }
  const cPct = Math.max(0, Math.min(100, Number(candPct)));
  if (prevPct === null || prevPct === undefined || !Number.isFinite(Number(prevPct))) {
    return { pct: cPct, reset: candReset ?? prevReset ?? null, updated: true };
  }
  const pPct = Number(prevPct);
  const pResetMs = prevReset ? Date.parse(prevReset) : NaN;
  const cResetMs = candReset ? Date.parse(candReset) : NaN;

  // 1. 候选来自更旧的已过期周期：忽略滞后缓存
  if (Number.isFinite(pResetMs) && Number.isFinite(cResetMs) && cResetMs < pResetMs - 5 * 60_000) {
    return { pct: pPct, reset: prevReset, updated: false };
  }
  // 2. 候选进入更新周期（reset_time 明显推进，或已过旧重置点回血，或真实满血 >=98.5% 重置）
  const resetAdvanced = Number.isFinite(cResetMs) && (!Number.isFinite(pResetMs) || cResetMs > pResetMs + 5 * 60_000);
  const naturalExpiredRefill = Number.isFinite(pResetMs) && candTs * 1000 >= pResetMs - 60_000 && cPct > pPct + 3;
  const fullRefill = cPct >= 98.5 && cPct - pPct >= 5 && candTs >= Number(prevTs || 0);
  const stalePrev = prevTs && candTs - Number(prevTs) > 6 * 3600;
  if ((resetAdvanced && (cPct >= pPct - 2 || candTs >= Number(prevTs || 0))) || naturalExpiredRefill || fullRefill || stalePrev) {
    return { pct: cPct, reset: candReset ?? null, updated: true };
  }
  // 3. 同一周期内：若组长最新采样比可疑旧值高出 >=12%（纠正异常低报），以组长权威值为准；否则严格取最新单调下界
  if (candIsLeader && candTs > Number(prevTs || 0) + 90 && cPct > pPct + 12) {
    return { pct: cPct, reset: candReset || prevReset || null, updated: true };
  }
  if (cPct <= pPct) {
    return { pct: cPct, reset: candReset || prevReset || null, updated: true };
  }
  return { pct: pPct, reset: prevReset || candReset || null, updated: false };
}

export function mergeIncomingPoolsWithMonotonicity(prevPools = [], incomingPools = [], { ts, isLeader = false } = {}) {
  const map = new Map();
  for (const p of Array.isArray(prevPools) ? prevPools : []) {
    if (p?.pool_key) map.set(p.pool_key, { ...p });
  }
  for (const cand of Array.isArray(incomingPools) ? incomingPools : []) {
    if (!cand?.pool_key) continue;
    const prev = map.get(cand.pool_key) || null;
    if (!prev) {
      map.set(cand.pool_key, { ...cand, updated_at: ts, source: isLeader ? 'leader' : 'shared_live' });
      continue;
    }
    const prevTs = Number(prev.updated_at || 0);
    const w5 = arbitrateWindowField({
      prevPct: prev.remaining_pct, prevReset: prev.reset_time, prevTs,
      candPct: cand.remaining_pct, candReset: cand.reset_time, candTs: ts, candIsLeader: isLeader,
    });
    const w7 = arbitrateWindowField({
      prevPct: prev.weekly_remaining_pct, prevReset: prev.weekly_reset_time, prevTs,
      candPct: cand.weekly_remaining_pct, candReset: cand.weekly_reset_time, candTs: ts, candIsLeader: isLeader,
    });
    map.set(cand.pool_key, {
      pool_key: cand.pool_key,
      remaining_pct: w5.pct,
      reset_time: w5.reset,
      weekly_remaining_pct: w7.pct,
      weekly_reset_time: w7.reset,
      updated_at: (w5.updated || w7.updated || isLeader) ? ts : (prev.updated_at || ts),
      source: isLeader ? 'leader' : (w5.updated || w7.updated ? 'shared_live' : (prev.source || 'leader')),
    });
  }
  const order = ['Gemini', 'Argon', 'Carbon', 'Claude & GPT'];
  return [...map.values()].sort((a, b) => (order.indexOf(a.pool_key) + 1 || 99) - (order.indexOf(b.pool_key) + 1 || 99));
}

export function resolveEffectiveOfficialPools(db, groupId, groupInfo, now, computeMedian) {
  let storedPools = [];
  if (groupInfo?.official_pools_json) {
    try {
      const parsed = JSON.parse(groupInfo.official_pools_json);
      if (Array.isArray(parsed)) storedPools = parsed;
    } catch {}
  }

  const leaderUpdatedAt = Number(groupInfo?.official_leader_updated_at || 0);
  const leaderStale = !leaderUpdatedAt || (now - leaderUpdatedAt) > LEADER_STALE_SEC;

  const snaps = db.prepare(`
    SELECT s.pool_key, s.remaining_5h_pct, s.remaining_weekly_pct, s.reset_5h_time, s.reset_weekly_time,
           s.reported_at, m.is_trusted_quota_source
    FROM member_quota_snapshots s
    JOIN members m ON m.member_id = s.member_id AND m.group_id = s.group_id
    WHERE s.group_id = ? AND s.reported_at >= ? AND m.active = 1
    ORDER BY s.reported_at ASC
  `).all(groupId, now - PEER_FRESH_SEC);

  let merged = storedPools.length
    ? storedPools
    : (groupInfo?.official_5h_remaining_pct != null || groupInfo?.official_weekly_remaining_pct != null
      ? [{
          pool_key: 'Gemini',
          remaining_pct: groupInfo.official_5h_remaining_pct ?? null,
          reset_time: groupInfo.official_5h_reset_time || null,
          weekly_remaining_pct: groupInfo.official_weekly_remaining_pct ?? null,
          weekly_reset_time: groupInfo.official_weekly_reset_time || null,
          updated_at: Number(groupInfo.official_5h_updated_at || 0) || null,
          source: 'leader',
        }]
      : []);

  for (const s of snaps) {
    merged = mergeIncomingPoolsWithMonotonicity(merged, [{
      pool_key: s.pool_key,
      remaining_pct: s.remaining_5h_pct,
      reset_time: s.reset_5h_time,
      weekly_remaining_pct: s.remaining_weekly_pct,
      weekly_reset_time: s.reset_weekly_time,
    }], { ts: Number(s.reported_at || now), isLeader: Number(s.is_trusted_quota_source || 0) === 1 });
  }

  const poolKeySet = new Set(['Gemini', 'Claude & GPT']);
  for (const p of merged) if (p?.pool_key) poolKeySet.add(p.pool_key);
  const order = ['Gemini', 'Argon', 'Carbon', 'Claude & GPT'];
  const keys = [...poolKeySet].sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));

  return keys.map((pk) => {
    const sp = merged.find((x) => x && x.pool_key === pk) || null;
    const nonLeader = snaps.filter((r) => r.pool_key === pk && Number(r.is_trusted_quota_source || 0) === 0);
    const peerRef5h = computeMedian(nonLeader.map((r) => (r.remaining_5h_pct != null ? Number(r.remaining_5h_pct) : NaN)));
    const peerRef7d = computeMedian(nonLeader.map((r) => (r.remaining_weekly_pct != null ? Number(r.remaining_weekly_pct) : NaN)));
    const rem5 = sp?.remaining_pct != null ? Number(sp.remaining_pct) : null;
    const rem7 = sp?.weekly_remaining_pct != null ? Number(sp.weekly_remaining_pct) : null;
    const quotaSource = leaderStale && nonLeader.length > 0 ? 'peer_relay' : (sp?.source || 'leader');
    return {
      pool_key: pk,
      remaining_5h_pct: rem5,
      used_5h_pct: rem5 !== null ? Number((100 - rem5).toFixed(1)) : null,
      reset_5h_time: sp?.reset_time || null,
      remaining_weekly_pct: rem7,
      used_weekly_pct: rem7 !== null ? Number((100 - rem7).toFixed(1)) : null,
      reset_weekly_time: sp?.weekly_reset_time || null,
      updated_at: Number(sp?.updated_at || leaderUpdatedAt || 0) || null,
      leader_updated_at: leaderUpdatedAt || null,
      leader_stale: leaderStale,
      quota_source: quotaSource,
      peer_sample_count: nonLeader.length,
      peer_ref_5h_pct: peerRef5h,
      peer_ref_weekly_pct: peerRef7d,
    };
  });
}

export function resolvePoolCycleWindows(db, groupId, pool, now, billingStart) {
  const align5m = (sec) => Math.floor(sec / 300) * 300;
  let start5h = Math.max(billingStart, now - 5 * 3600);
  const r5Ms = pool?.reset_5h_time ? Date.parse(pool.reset_5h_time) : NaN;
  if (Number.isFinite(r5Ms) && r5Ms > now * 1000 && r5Ms <= (now + 5.5 * 3600) * 1000) {
    start5h = Math.max(billingStart, align5m(Math.floor(r5Ms / 1000) - 5 * 3600));
  } else if (pool?.remaining_5h_pct !== null && Number(pool.remaining_5h_pct) >= 99.9 && !pool?.reset_5h_time) {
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

export function detectUnmonitoredDrain(usedPct, reportedTokens, reportedUsd, poolKey) {
  if (usedPct === null || usedPct === undefined || Number(usedPct) < 3) return false;
  const u = Number(usedPct);
  const tok = Number(reportedTokens || 0);
  const usd = Number(reportedUsd || 0);
  if (tok === 0 && u >= 3) return true;
  const minUsdPerPct = poolKey === 'Claude & GPT' ? 0.6 : 0.35;
  return u >= 5 && usd < u * minUsdPerPct;
}
