/**
 * @fileoverview Muse 半小时战报（精准对齐官方 5h/周重置周期 + 组长离线自动接力 + 未接入掉电防误摊 + 提前重置检测）。
 */
const fmtTok = (n) => {
  const v = Number(n || 0);
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
  return String(Math.round(v));
};

const fmtUtc8 = (isoOrSec) => {
  if (!isoOrSec) return '';
  const ms = typeof isoOrSec === 'number' ? isoOrSec * 1000 : Date.parse(isoOrSec);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms + 8 * 3600 * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};

export function detectAndRecordWeeklyResets(db, groupId, prevPools, newPools, ts) {
  if (!Array.isArray(prevPools) || !Array.isArray(newPools) || !newPools.length) return [];
  const recorded = [];
  for (const np of newPools) {
    if (!np || np.weekly_remaining_pct == null) continue;
    const pp = prevPools.find(x => x && x.pool_key === np.pool_key);
    if (!pp || pp.weekly_remaining_pct == null) continue;
    const prevPct = Number(pp.weekly_remaining_pct), newPct = Number(np.weekly_remaining_pct);
    const gain = newPct - prevPct;
    if (!(gain >= 15 || (gain >= 5 && newPct >= 95))) continue;

    const prevResetMs = pp.weekly_reset_time ? Date.parse(pp.weekly_reset_time) : NaN;
    const newResetMs = np.weekly_reset_time ? Date.parse(np.weekly_reset_time) : NaN;
    const resetTimerAdvanced = Number.isFinite(prevResetMs) && Number.isFinite(newResetMs) && newResetMs > prevResetMs + 30 * 60_000;
    // 防待机旧缓存误报喜报：必须满足周重置时间顺延至下一周期，或余量真实满血回到 >=98.5%
    if (!resetTimerAdvanced && newPct < 98.5) continue;
    let resetKind = 'normal_weekly', earlyHours = 0;
    if (Number.isFinite(prevResetMs)) {
      earlyHours = Number(((prevResetMs - ts * 1000) / 3600_000).toFixed(1));
      if (earlyHours >= 2) resetKind = 'early_weekly';
    } else {
      const lastEv = db.prepare(`SELECT detected_at FROM pool_reset_events WHERE group_id = ? AND pool_key = ? ORDER BY detected_at DESC LIMIT 1`).get(groupId, np.pool_key);
      if (lastEv && (ts - Number(lastEv.detected_at)) < 144 * 3600) {
        resetKind = 'early_weekly';
        earlyHours = Number(((168 * 3600 - (ts - Number(lastEv.detected_at))) / 3600).toFixed(1));
      }
    }
    const dup = db.prepare(`SELECT id FROM pool_reset_events WHERE group_id = ? AND pool_key = ? AND reset_kind = ? AND detected_at > ? LIMIT 1`).get(groupId, np.pool_key, resetKind, ts - 1800);
    if (dup) continue;

    const res = db.prepare(`
      INSERT INTO pool_reset_events (group_id, pool_key, reset_kind, prev_weekly_pct, new_weekly_pct, prev_reset_time, new_reset_time, early_hours, detected_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(groupId, np.pool_key, resetKind, prevPct, newPct, pp.weekly_reset_time || null, np.weekly_reset_time || null, earlyHours, ts);
    recorded.push({ id: Number(res.lastInsertRowid), pool_key: np.pool_key, reset_kind: resetKind, prev_weekly_pct: prevPct, new_weekly_pct: newPct, early_hours: earlyHours });
  }
  return recorded;
}

export function createMuseBuilder({
  db, nowSec, getGroupBillingStartAt, classifyModelPool, computeApiValueSummary, getGroupRules,
  computeMedian, computeBucketCostUsd, usdToCny, roundUsd,
  resolveEffectiveOfficialPools, resolvePoolCycleWindows, detectUnmonitoredDrain
}) {
  return function buildMuseEvaluation(groupId) {
    const now = nowSec();
    const billingStart = getGroupBillingStartAt(groupId);
    const grp = db.prepare(`SELECT * FROM groups WHERE group_id = ?`).get(groupId) || {};
    const rules = getGroupRules(groupId);
    const apiVal = computeApiValueSummary(groupId, { now, billingStart, tzOffsetMin: 480 });
    const membersRaw = db.prepare(`SELECT member_id, display_name, last_client_version, last_heartbeat_at FROM members WHERE group_id = ? AND active = 1 ORDER BY created_at ASC`).all(groupId);

    const effPools = resolveEffectiveOfficialPools(db, groupId, grp, now, computeMedian);
    const activePoolKeys = effPools.map(p => p.pool_key);
    const poolWins = {};
    let minQueryTs = now;
    for (const p of effPools) {
      const w = resolvePoolCycleWindows(db, groupId, p, now, billingStart);
      poolWins[p.pool_key] = w;
      minQueryTs = Math.min(minQueryTs, w.start5h, w.startWeekly);
    }

    const rawBuckets = db.prepare(`
      SELECT member_id, model, ts_bucket, input_tokens, output_tokens, thinking_tokens, cache_read_tokens
      FROM usage_buckets WHERE group_id = ? AND ts_bucket >= ?
    `).all(groupId, minQueryTs);

    const mk = () => ({ in5: 0, out5: 0, ca5: 0, tot5: 0, thr5: 0, usd5: 0, in7: 0, out7: 0, ca7: 0, tot7: 0, thr7: 0, usd7: 0 });
    const grpP = {};
    for (const pk of activePoolKeys) grpP[pk] = mk();
    const memP = {};
    for (const r of rawBuckets) {
      const pk = classifyModelPool(r.model, activePoolKeys);
      const w = poolWins[pk] || { start5h: Math.max(billingStart, now - 5 * 3600), startWeekly: Math.max(billingStart, now - 7 * 86400) };
      const tsB = Number(r.ts_bucket || 0);
      const in5 = tsB >= w.start5h, in7 = tsB >= w.startWeekly;
      if (!in5 && !in7) continue;
      if (!grpP[pk]) grpP[pk] = mk();
      if (!memP[r.member_id]) memP[r.member_id] = {};
      if (!memP[r.member_id][pk]) memP[r.member_id][pk] = mk();
      const inp = Number(r.input_tokens || 0), outp = Math.max(Number(r.output_tokens || 0), Number(r.thinking_tokens || 0)), cac = Number(r.cache_read_tokens || 0);
      const { usd } = computeBucketCostUsd(r);
      for (const t of [grpP[pk], memP[r.member_id][pk]]) {
        if (in5) { t.in5 += inp; t.out5 += outp; t.ca5 += cac; t.tot5 += inp + outp; t.thr5 += inp + outp + cac; t.usd5 += usd; }
        if (in7) { t.in7 += inp; t.out7 += outp; t.ca7 += cac; t.tot7 += inp + outp; t.thr7 += inp + outp + cac; t.usd7 += usd; }
      }
    }

    const poolDiag = {};
    for (const p of effPools) {
      const g = grpP[p.pool_key] || mk();
      poolDiag[p.pool_key] = {
        unmon5: detectUnmonitoredDrain(p.used_5h_pct, g.tot5, g.usd5, p.pool_key),
        unmon7: detectUnmonitoredDrain(p.used_weekly_pct, g.tot7, g.usd7, p.pool_key),
        basis: poolWins[p.pool_key]?.weeklyBasis || 'rolling_7d'
      };
    }

    const membersOut = membersRaw.map(m => {
      const mp = memP[m.member_id] || {};
      const buildP = (pk) => {
        const s = mp[pk] || mk(), g = grpP[pk] || mk();
        const ep = effPools.find(x => x.pool_key === pk) || {};
        const dg = poolDiag[pk] || { unmon5: false, unmon7: false, basis: 'rolling_7d' };
        const sh5 = g.usd5 > 0 ? Number((s.usd5 / g.usd5 * 100).toFixed(1)) : (g.tot5 > 0 ? Number((s.tot5 / g.tot5 * 100).toFixed(1)) : 0);
        const sh7 = g.usd7 > 0 ? Number((s.usd7 / g.usd7 * 100).toFixed(1)) : (g.tot7 > 0 ? Number((s.tot7 / g.tot7 * 100).toFixed(1)) : 0);
        return {
          tokens_5h: s.tot5, throughput_5h: s.thr5, input_5h: s.in5, output_5h: s.out5, cache_5h: s.ca5, cny_5h: usdToCny(s.usd5), share_5h_pct: sh5,
          unmonitored_5h: dg.unmon5,
          est_pool_5h_used_pct: (!dg.unmon5 && ep.used_5h_pct != null && s.tot5 > 0) ? Number((ep.used_5h_pct * sh5 / 100).toFixed(1)) : null,
          tokens_7d: s.tot7, throughput_7d: s.thr7, input_7d: s.in7, output_7d: s.out7, cache_7d: s.ca7, cny_7d: usdToCny(s.usd7), share_7d_pct: sh7,
          unmonitored_7d: dg.unmon7, weekly_basis: dg.basis,
          est_pool_7d_used_pct: (!dg.unmon7 && ep.used_weekly_pct != null && s.tot7 > 0) ? Number((ep.used_weekly_pct * sh7 / 100).toFixed(1)) : null
        };
      };
      const poolsMap = {};
      let sum5 = 0, sum7 = 0;
      for (const pk of activePoolKeys) {
        poolsMap[pk] = buildP(pk);
        sum5 += poolsMap[pk].tokens_5h;
        sum7 += poolsMap[pk].tokens_7d;
      }
      return {
        member_id: m.member_id, display_name: m.display_name, last_client_version: m.last_client_version || '',
        today_api_cny: apiVal.by_member[m.member_id]?.today_cny ?? 0, today_api_usd: apiVal.by_member[m.member_id]?.today_usd ?? 0,
        tokens_5h: sum5, tokens_7d: sum7,
        pools: poolsMap
      };
    });

    const earlyResets = db.prepare(`SELECT id, pool_key, prev_weekly_pct, new_weekly_pct, early_hours, detected_at FROM pool_reset_events WHERE group_id = ? AND reset_kind = 'early_weekly' AND detected_at >= ? ORDER BY detected_at DESC LIMIT 5`).all(groupId, now - 2700);
    const recentTampers = db.prepare(`SELECT event_type, summary FROM tamper_logs WHERE group_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 3`).all(groupId, now - 24 * 3600);
    const reasons = recentTampers.map(t => `🛡️ 防篡改告警 [${t.event_type}]：${t.summary}`);
    const status = earlyResets.length > 0 ? 'BONUS_EARLY_RESET' : (reasons.length > 0 ? 'ALERT' : 'OK');
    const fmtHM = (iso) => { const s = fmtUtc8(iso); return s ? s.slice(6) : ''; };
    const fmtMD = (iso) => { const s = fmtUtc8(iso); return s ? s.slice(0, 5) : ''; };
    const anyRelay = effPools.some(p => p.quota_source === 'peer_relay');

    const lines = [
      `STATUS: ${status}`,
      `🛰️ 家庭组额度战报 · ${fmtUtc8(now)}${anyRelay ? '（组员实时接力）' : ''}`,
      `💰 今日全组 API 价值：¥${apiVal.today_cny.toFixed(2)}（约 $${apiVal.today_usd.toFixed(2)}）`
    ];
    if (earlyResets.length > 0) {
      lines.push('', '🎉🎉🎉 恭喜全员！官方非正常提前重置 7 天周额度啦，大伙儿使劲蹬起来！！');
      for (const ev of earlyResets) lines.push(`🔥 [EVENT_ID: EARLY_RESET_${ev.id}] ${ev.pool_key} 周余量 ${ev.prev_weekly_pct}% → ${ev.new_weekly_pct}%（提前 ${ev.early_hours} 小时回血！）`);
    }
    lines.push('', '━━━━━━━━━━━━━━', '📊 官方剩余额度');
    for (const pk of activePoolKeys) {
      const p = effPools.find(x => x.pool_key === pk) || {};
      const dg = poolDiag[pk] || {};
      const r5 = p.remaining_5h_pct != null ? `${p.remaining_5h_pct}%` : '待同步';
      const r7 = p.remaining_weekly_pct != null ? `${p.remaining_weekly_pct}%` : '待同步';
      const t5 = p.reset_5h_time ? ` (${fmtHM(p.reset_5h_time)}重置)` : '';
      const t7 = p.reset_weekly_time ? ` (${fmtMD(p.reset_weekly_time)})` : '';
      const icon = pk === 'Claude & GPT' ? '🟠 Claude' : `💎 ${pk}`;
      lines.push(`${icon}：5h 剩 ${r5}${t5} ｜ 周剩 ${r7}${t7}`);
      if (dg.unmon5 || dg.unmon7) lines.push(`  ⚠️ 该池存在未接入插件成员/设备消耗，下方仅列已接入实报`);
    }
    lines.push('', '━━━━━━━━━━━━━━');
    membersOut.forEach((m, idx) => {
      if (idx > 0) lines.push('');
      lines.push(`👤 ${m.display_name} · 今日 ¥${Number(m.today_api_cny || 0).toFixed(2)}`);
      for (const pk of activePoolKeys) {
        const s = m.pools[pk];
        if (!s) continue;
        lines.push(pk === 'Claude & GPT' ? '🟠 Claude & GPT' : `💎 ${pk}`);
        const has5 = s.throughput_5h > 0, has7 = s.throughput_7d > 0;
        const wkLbl = s.weekly_basis === 'early_reset' ? '重置后周' : '本轮周';
        if (!has5 && !has7) { lines.push('  • 本轮 5h 0 ｜ 周 0（暂无消耗）'); continue; }
        lines.push(has5
          ? `  • 5h ${s.est_pool_5h_used_pct != null ? `约用 ${s.est_pool_5h_used_pct}% (¥${s.cny_5h.toFixed(2)})` : `本轮 ¥${s.cny_5h.toFixed(2)}`}｜入 ${fmtTok(s.input_5h)} / 出 ${fmtTok(s.output_5h)} / 缓 ${fmtTok(s.cache_5h)}`
          : '  • 5h：本轮暂无消耗');
        lines.push(has7
          ? `  • ${wkLbl} ${s.est_pool_7d_used_pct != null ? `约用 ${s.est_pool_7d_used_pct}% (¥${s.cny_7d.toFixed(2)})` : `本轮 ¥${s.cny_7d.toFixed(2)}`}｜入 ${fmtTok(s.input_7d)} / 出 ${fmtTok(s.output_7d)} / 缓 ${fmtTok(s.cache_7d)}`
          : `  • ${wkLbl}：暂无消耗`);
      }
    });
    const outdatedNames = membersOut
      .filter(m => m.last_client_version && !/^1\.[5-9]|^[2-9]\./.test(m.last_client_version))
      .map(m => `${m.display_name}(v${m.last_client_version})`);
    if (outdatedNames.length > 0) {
      lines.push('', `💡 插件升级提示：${outdatedNames.join('、')} 升级至 v1.5.0 后即可补齐 VS Code/CLI 跨端用量并开启后续全自动更新`);
    }
    if (reasons.length > 0) lines.push('', '🚨 安全告警：', ...reasons.map(x => `  - ${x}`));

    return {
      group_id: groupId, checked_at: now, status, should_notify: true,
      early_reset_events: earlyResets, has_early_reset: earlyResets.length > 0,
      api_value_today: { date: apiVal.date, cny: apiVal.today_cny, usd: apiVal.today_usd, by_pool: apiVal.today_by_pool, week_7d_cny: apiVal.week_7d_cny, fx: apiVal.fx },
      official_pools: effPools, rules, members: membersOut, exceeded: [], reasons,
      notify_message: lines.join('\n')
    };
  };
}
