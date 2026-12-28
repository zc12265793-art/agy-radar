/**
 * @fileoverview Muse 定时战报与「非正常 7 天提前重置」自动检测服务。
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
    const prevPct = Number(pp.weekly_remaining_pct);
    const newPct = Number(np.weekly_remaining_pct);
    const gain = newPct - prevPct;
    // 周余量明显回血（涨 ≥15%，或涨 ≥5% 且直接回满至 ≥95%）才认定为周重置
    if (!(gain >= 15 || (gain >= 5 && newPct >= 95))) continue;

    const prevResetMs = pp.weekly_reset_time ? Date.parse(pp.weekly_reset_time) : NaN;
    let resetKind = 'normal_weekly';
    let earlyHours = 0;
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

export function createMuseBuilder({ db, nowSec, getGroupBillingStartAt, classifyModelPool, computeApiValueSummary, getGroupRules }) {
  return function buildMuseEvaluation(groupId) {
    const now = nowSec();
    const billingStart = getGroupBillingStartAt(groupId);
    const since5h = Math.max(now - 5 * 3600, billingStart);
    const since7d = Math.max(now - 168 * 3600, billingStart);
    const grp = db.prepare(`SELECT * FROM groups WHERE group_id = ?`).get(groupId) || {};
    const rules = getGroupRules(groupId);
    const apiVal = computeApiValueSummary(groupId, { now, billingStart, tzOffsetMin: 480 });

    const membersRaw = db.prepare(`SELECT member_id, display_name, active, last_heartbeat_at FROM members WHERE group_id = ? AND active = 1 ORDER BY created_at ASC`).all(groupId);

    const bucketRows = db.prepare(`
      SELECT member_id, model,
        SUM(CASE WHEN ts_bucket >= ? THEN input_tokens ELSE 0 END) AS in_5h,
        SUM(CASE WHEN ts_bucket >= ? THEN MAX(output_tokens, thinking_tokens) ELSE 0 END) AS out_5h,
        SUM(CASE WHEN ts_bucket >= ? THEN cache_read_tokens ELSE 0 END) AS cache_5h,
        SUM(input_tokens) AS in_7d,
        SUM(MAX(output_tokens, thinking_tokens)) AS out_7d,
        SUM(cache_read_tokens) AS cache_7d
      FROM usage_buckets
      WHERE group_id = ? AND ts_bucket >= ?
      GROUP BY member_id, model
    `).all(since5h, since5h, since5h, groupId, since7d);

    const emptyStats = () => ({ in_5h: 0, out_5h: 0, cache_5h: 0, tot_5h: 0, in_7d: 0, out_7d: 0, cache_7d: 0, tot_7d: 0 });
    const grpPools = { Gemini: emptyStats(), 'Claude & GPT': emptyStats() };
    const memPools = {};
    for (const r of bucketRows) {
      const pk = classifyModelPool(r.model);
      if (!grpPools[pk]) grpPools[pk] = emptyStats();
      if (!memPools[r.member_id]) memPools[r.member_id] = { Gemini: emptyStats(), 'Claude & GPT': emptyStats() };
      if (!memPools[r.member_id][pk]) memPools[r.member_id][pk] = emptyStats();
      for (const target of [grpPools[pk], memPools[r.member_id][pk]]) {
        target.in_5h += Number(r.in_5h || 0); target.out_5h += Number(r.out_5h || 0); target.cache_5h += Number(r.cache_5h || 0);
        target.tot_5h = target.in_5h + target.out_5h;
        target.in_7d += Number(r.in_7d || 0); target.out_7d += Number(r.out_7d || 0); target.cache_7d += Number(r.cache_7d || 0);
        target.tot_7d = target.in_7d + target.out_7d;
      }
    }

    let officialPoolsOut = [];
    if (grp.official_pools_json) { try { const p = JSON.parse(grp.official_pools_json); if (Array.isArray(p)) officialPoolsOut = p; } catch {} }
    const rem5h = grp.official_5h_remaining_pct != null ? Number(grp.official_5h_remaining_pct) : null;
    const remWk = grp.official_weekly_remaining_pct != null ? Number(grp.official_weekly_remaining_pct) : null;
    if (!officialPoolsOut.length) {
      officialPoolsOut = [
        { pool_key: 'Gemini', remaining_pct: rem5h, reset_time: grp.official_5h_reset_time || null, weekly_remaining_pct: remWk, weekly_reset_time: grp.official_weekly_reset_time || null },
        { pool_key: 'Claude & GPT', remaining_pct: null, reset_time: null, weekly_remaining_pct: null, weekly_reset_time: null }
      ];
    }

    const poolUsedMap = {};
    for (const p of officialPoolsOut) {
      poolUsedMap[p.pool_key] = {
        used_5h: p.remaining_pct != null ? Number((100 - Number(p.remaining_pct)).toFixed(1)) : null,
        used_7d: p.weekly_remaining_pct != null ? Number((100 - Number(p.weekly_remaining_pct)).toFixed(1)) : null
      };
    }

    const membersWithPools = membersRaw.map(m => {
      const mp = memPools[m.member_id] || { Gemini: emptyStats(), 'Claude & GPT': emptyStats() };
      const buildPoolObj = (pk) => {
        const s = mp[pk] || emptyStats(), g = grpPools[pk] || emptyStats(), pu = poolUsedMap[pk] || { used_5h: null, used_7d: null };
        const sh5 = g.tot_5h > 0 ? Number((s.tot_5h / g.tot_5h * 100).toFixed(1)) : 0;
        const sh7 = g.tot_7d > 0 ? Number((s.tot_7d / g.tot_7d * 100).toFixed(1)) : 0;
        return {
          tokens_5h: s.tot_5h, input_5h: s.in_5h, output_5h: s.out_5h, cache_5h: s.cache_5h, share_5h_pct: sh5,
          est_pool_5h_used_pct: (pu.used_5h !== null && s.tot_5h > 0) ? Number((pu.used_5h * sh5 / 100).toFixed(1)) : 0,
          tokens_7d: s.tot_7d, input_7d: s.in_7d, output_7d: s.out_7d, cache_7d: s.cache_7d, share_7d_pct: sh7,
          est_pool_7d_used_pct: (pu.used_7d !== null && s.tot_7d > 0) ? Number((pu.used_7d * sh7 / 100).toFixed(1)) : 0
        };
      };
      const gem = buildPoolObj('Gemini'), claude = buildPoolObj('Claude & GPT');
      return {
        member_id: m.member_id, display_name: m.display_name,
        today_api_cny: apiVal.by_member[m.member_id]?.today_cny ?? 0, today_api_usd: apiVal.by_member[m.member_id]?.today_usd ?? 0,
        tokens_5h: gem.tokens_5h + claude.tokens_5h, tokens_7d: gem.tokens_7d + claude.tokens_7d,
        pools: { Gemini: gem, 'Claude & GPT': claude }
      };
    });

    // 近 45 分钟内的「非正常 7 天提前重置」福利事件（匹配 30 分钟巡检周期且带唯一 ID 防重复恭喜）
    const earlyResets = db.prepare(`
      SELECT id, pool_key, prev_weekly_pct, new_weekly_pct, prev_reset_time, new_reset_time, early_hours, detected_at
      FROM pool_reset_events WHERE group_id = ? AND reset_kind = 'early_weekly' AND detected_at >= ?
      ORDER BY detected_at DESC LIMIT 5
    `).all(groupId, now - 2700);

    const recentTampers = db.prepare(`SELECT event_type, summary FROM tamper_logs WHERE group_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 3`).all(groupId, now - 24 * 3600);
    const reasons = recentTampers.map(t => `🛡️ 防篡改告警 [${t.event_type}]：${t.summary}`);
    const status = earlyResets.length > 0 ? 'BONUS_EARLY_RESET' : (reasons.length > 0 ? 'ALERT' : 'OK');

    const fmtHM = (iso) => { const s = fmtUtc8(iso); return s ? s.slice(6) : ''; };
    const fmtMD = (iso) => { const s = fmtUtc8(iso); return s ? s.slice(0, 5) : ''; };

    const lines = [
      `STATUS: ${status}`,
      `🛰️ 家庭组额度战报 · ${fmtUtc8(now)}`,
      `💰 今日全组 API 价值：¥${apiVal.today_cny.toFixed(2)}（约 $${apiVal.today_usd.toFixed(2)}）`
    ];
    if (earlyResets.length > 0) {
      lines.push('', '🎉🎉🎉 恭喜全员！官方非正常提前重置 7 天周额度啦，大伙儿使劲蹬起来！！');
      for (const ev of earlyResets) {
        lines.push(`🔥 [EVENT_ID: EARLY_RESET_${ev.id}] ${ev.pool_key} 周余量 ${ev.prev_weekly_pct}% → ${ev.new_weekly_pct}%（提前 ${ev.early_hours} 小时回血！）`);
      }
    }
    lines.push('', '━━━━━━━━━━━━━━', '📊 官方剩余额度');
    for (const pk of ['Gemini', 'Claude & GPT']) {
      const p = officialPoolsOut.find(x => x.pool_key === pk) || {};
      const r5 = p.remaining_pct != null ? `${p.remaining_pct}%` : '待同步';
      const r7 = p.weekly_remaining_pct != null ? `${p.weekly_remaining_pct}%` : '待同步';
      const t5 = p.reset_time ? ` (${fmtHM(p.reset_time)}重置)` : '';
      const t7 = p.weekly_reset_time ? ` (${fmtMD(p.weekly_reset_time)})` : '';
      const icon = pk === 'Gemini' ? '💎 Gemini' : '🟠 Claude';
      lines.push(`${icon}：5h 剩 ${r5}${t5} ｜ 周剩 ${r7}${t7}`);
    }
    lines.push('', '━━━━━━━━━━━━━━');
    for (let idx = 0; idx < membersWithPools.length; idx++) {
      const m = membersWithPools[idx];
      if (idx > 0) lines.push('');
      lines.push(`👤 ${m.display_name} · 今日 ¥${Number(m.today_api_cny || 0).toFixed(2)}`);
      for (const pk of ['Gemini', 'Claude & GPT']) {
        const s = m.pools[pk];
        const tag = pk === 'Gemini' ? '💎 Gemini' : '🟠 Claude & GPT';
        lines.push(tag);
        const has5h = s.input_5h + s.output_5h + s.cache_5h > 0;
        const has7d = s.input_7d + s.output_7d + s.cache_7d > 0;
        if (!has5h && !has7d) {
          lines.push(`  • 5h 0% ｜ 周 0%（暂无消耗）`);
        } else {
          lines.push(has5h
            ? `  • 5h 已用 ${s.est_pool_5h_used_pct}%｜入 ${fmtTok(s.input_5h)} / 出 ${fmtTok(s.output_5h)} / 缓 ${fmtTok(s.cache_5h)}`
            : `  • 5h 已用 0%（暂无消耗）`);
          lines.push(has7d
            ? `  • 周 已用 ${s.est_pool_7d_used_pct}%｜入 ${fmtTok(s.input_7d)} / 出 ${fmtTok(s.output_7d)} / 缓 ${fmtTok(s.cache_7d)}`
            : `  • 周 已用 0%（暂无消耗）`);
        }
      }
    }
    if (reasons.length > 0) lines.push('', '🚨 安全告警：', ...reasons.map(x => `  - ${x}`));

    return {
      group_id: groupId, checked_at: now, status, should_notify: true,
      early_reset_events: earlyResets, has_early_reset: earlyResets.length > 0,
      api_value_today: { date: apiVal.date, cny: apiVal.today_cny, usd: apiVal.today_usd, by_pool: apiVal.today_by_pool, week_7d_cny: apiVal.week_7d_cny, fx: apiVal.fx },
      official_pools: officialPoolsOut, rules, members: membersWithPools, exceeded: [], reasons,
      notify_message: lines.join('\n')
    };
  };
}
