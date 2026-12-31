/**
 * @fileoverview 单成员月度/单日/模型×4档思考强度下钻聚合服务（含人民币 API 价值精确核算）。
 */
export function createDetailBuilder({
  db, nowSec, pad2, localDateStrFromSec, parseMonthRange, parseDateRange,
  getGroupBillingStartAt, classifyModelPool, computeBucketCostUsd, usdToCny, roundUsd, getFxInfo
}) {
  return function buildMemberDetailPayload({ groupId, memberId, month, date, pool = 'all', tzOffsetMin = 480 }) {
    const member = db.prepare(`SELECT member_id, display_name, active FROM members WHERE group_id = ? AND member_id = ?`).get(groupId, memberId);
    if (!member) return null;

    const now = nowSec();
    const billingStart = getGroupBillingStartAt(groupId);
    const poolFilter = ['Gemini', 'Argon', 'Carbon', 'Claude & GPT'].includes(pool) ? pool : 'all';
    const matchPool = (m) => poolFilter === 'all' || classifyModelPool(m) === poolFilter;
    const monthRange = parseMonthRange(month, tzOffsetMin, now);

    // 1. 当月总览 + 每日序列（含人民币 API 价值）
    const monthRows = db.prepare(`
      SELECT ts_bucket, model, input_tokens, output_tokens, thinking_tokens, cache_read_tokens, weighted_units, request_count
      FROM usage_buckets
      WHERE group_id = ? AND member_id = ? AND ts_bucket >= ? AND ts_bucket < ?
    `).all(groupId, memberId, Math.max(monthRange.startSec, billingStart), monthRange.endSec).filter(r => matchPool(r.model));

    const dayMap = new Map();
    for (let d = 1; d <= monthRange.daysInMonth; d++) {
      const key = `${monthRange.year}-${pad2(monthRange.monthNum)}-${pad2(d)}`;
      dayMap.set(key, {
        date: key, day: d, input_tokens: 0, output_tokens: 0, thinking_tokens: 0,
        cache_read_tokens: 0, total_tokens: 0, weighted_units: 0, request_count: 0, _usd: 0
      });
    }
    const monthSummary = {
      input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0,
      total_tokens: 0, weighted_units: 0, request_count: 0, active_days: 0, api_value_usd: 0, api_value_cny: 0
    };
    let monthUsd = 0;

    for (const r of monthRows) {
      const ds = localDateStrFromSec(r.ts_bucket, tzOffsetMin);
      const slot = dayMap.get(ds);
      const inT = Number(r.input_tokens || 0), outT = Number(r.output_tokens || 0), thT = Number(r.thinking_tokens || 0), caT = Number(r.cache_read_tokens || 0);
      const totT = inT + Math.max(outT, thT), wu = Number(r.weighted_units || 0), rc = Number(r.request_count || 0);
      const { usd } = computeBucketCostUsd(r);
      monthUsd += usd;
      if (slot) {
        slot.input_tokens += inT; slot.output_tokens += outT; slot.thinking_tokens += thT; slot.cache_read_tokens += caT;
        slot.total_tokens += totT; slot.weighted_units = Number((slot.weighted_units + wu).toFixed(2));
        slot.request_count += rc; slot._usd += usd;
      }
      monthSummary.input_tokens += inT; monthSummary.output_tokens += outT; monthSummary.thinking_tokens += thT;
      monthSummary.cache_read_tokens += caT; monthSummary.total_tokens += totT;
      monthSummary.weighted_units = Number((monthSummary.weighted_units + wu).toFixed(2));
      monthSummary.request_count += rc;
    }

    const days = [...dayMap.values()].map(({ _usd, ...rest }) => ({
      ...rest,
      throughput_tokens: rest.total_tokens + rest.cache_read_tokens,
      api_value_usd: roundUsd(_usd),
      api_value_cny: usdToCny(_usd)
    }));
    monthSummary.active_days = days.filter(d => d.total_tokens > 0 || d.cache_read_tokens > 0).length;
    monthSummary.throughput_tokens = monthSummary.total_tokens + monthSummary.cache_read_tokens;
    monthSummary.api_value_usd = roundUsd(monthUsd);
    monthSummary.api_value_cny = usdToCny(monthUsd);

    const todayStr = localDateStrFromSec(now, tzOffsetMin);
    let reqDate = date;
    if (!reqDate || !reqDate.startsWith(monthRange.month + '-')) {
      const activeDays = days.filter(d => d.total_tokens > 0);
      reqDate = activeDays.length ? activeDays[activeDays.length - 1].date : (todayStr.startsWith(monthRange.month + '-') ? todayStr : `${monthRange.month}-01`);
    }
    const dateRange = parseDateRange(reqDate, tzOffsetMin, now);
    const isToday = dateRange.date === todayStr;
    const effectiveEnd = isToday ? Math.min(dateRange.endSec, now + 300) : dateRange.endSec;
    const weeklyStart = Math.max(effectiveEnd - 7 * 86400, billingStart);
    const dayEffectiveStart = Math.max(dateRange.startSec, billingStart);

    // 2. 选中日期 5h 切片 + 7 天周池占比 + 当日人民币 API 价值
    const dayGroupRows = db.prepare(`
      SELECT member_id, model, ts_bucket, input_tokens, output_tokens, thinking_tokens, cache_read_tokens, weighted_units
      FROM usage_buckets WHERE group_id = ? AND ts_bucket >= ? AND ts_bucket < ?
    `).all(groupId, dayEffectiveStart, dateRange.endSec).filter(r => matchPool(r.model));

    const sliceDefs = [
      { label: '00:00-05:00', s: 0, e: 5 }, { label: '05:00-10:00', s: 5, e: 10 },
      { label: '10:00-15:00', s: 10, e: 15 }, { label: '15:00-20:00', s: 15, e: 20 }, { label: '20:00-24:00', s: 20, e: 24 }
    ];
    const windows5h = sliceDefs.map(s => ({
      label: s.label, startSec: dateRange.startSec + s.s * 3600, endSec: dateRange.startSec + s.e * 3600,
      member_units: 0, member_tokens: 0, group_units: 0, group_tokens: 0, share_pct: 0
    }));

    let mDayUnits = 0, mDayTok = 0, mDayThr = 0, gDayUnits = 0, gDayTok = 0, gDayThr = 0, mDayUsd = 0, gDayUsd = 0;
    for (const r of dayGroupRows) {
      const wu = Number(r.weighted_units || 0);
      const tk = Number(r.input_tokens || 0) + Math.max(Number(r.output_tokens || 0), Number(r.thinking_tokens || 0));
      const thr = tk + Number(r.cache_read_tokens || 0);
      const { usd } = computeBucketCostUsd(r);
      gDayUnits += wu; gDayTok += tk; gDayThr += thr; gDayUsd += usd;
      const isMe = r.member_id === memberId;
      if (isMe) { mDayUnits += wu; mDayTok += tk; mDayThr += thr; mDayUsd += usd; }
      const sl = windows5h.find(w => r.ts_bucket >= w.startSec && r.ts_bucket < w.endSec);
      if (sl) { sl.group_units += wu; sl.group_tokens += tk; if (isMe) { sl.member_units += wu; sl.member_tokens += tk; } }
    }
    for (const w of windows5h) {
      w.member_units = Number(w.member_units.toFixed(2)); w.group_units = Number(w.group_units.toFixed(2));
      w.share_pct = w.group_tokens > 0 ? Number((w.member_tokens / w.group_tokens * 100).toFixed(1)) : 0;
    }
    const peakSlice = windows5h.filter(w => w.member_tokens > 0).sort((a, b) => b.member_tokens - a.member_tokens)[0] || null;

    let live5h = null;
    if (isToday) {
      const liveRaw = db.prepare(`SELECT member_id, model, weighted_units, (input_tokens + MAX(output_tokens, thinking_tokens)) AS tot FROM usage_buckets WHERE group_id = ? AND ts_bucket >= ?`).all(groupId, Math.max(now - 5 * 3600, billingStart)).filter(r => matchPool(r.model));
      let mt = 0, gt = 0, mu = 0, gu = 0;
      for (const r of liveRaw) { const t = Number(r.tot || 0), u = Number(r.weighted_units || 0); gt += t; gu += u; if (r.member_id === memberId) { mt += t; mu += u; } }
      live5h = { member_units: Number(mu.toFixed(2)), member_tokens: mt, group_units: Number(gu.toFixed(2)), group_tokens: gt, share_pct: gt > 0 ? Number((mt / gt * 100).toFixed(1)) : 0 };
    }

    const weeklyRaw = db.prepare(`SELECT member_id, model, weighted_units, (input_tokens + MAX(output_tokens, thinking_tokens)) AS tot FROM usage_buckets WHERE group_id = ? AND ts_bucket >= ? AND ts_bucket < ?`).all(groupId, weeklyStart, effectiveEnd).filter(r => matchPool(r.model));
    let wmU = 0, wgU = 0, wmT = 0, wgT = 0;
    for (const r of weeklyRaw) { const t = Number(r.tot || 0), u = Number(r.weighted_units || 0); wgT += t; wgU += u; if (r.member_id === memberId) { wmT += t; wmU += u; } }

    // 3. 当天模型 × 4 档思考强度明细（含模型/档位级人民币 API 价值）
    const dayBuckets = db.prepare(`
      SELECT ts_bucket, model, thinking_tier, request_count, input_tokens, output_tokens, thinking_tokens, cache_read_tokens, weighted_units
      FROM usage_buckets WHERE group_id = ? AND member_id = ? AND ts_bucket >= ? AND ts_bucket < ?
    `).all(groupId, memberId, dayEffectiveStart, dateRange.endSec).filter(r => matchPool(r.model));

    const tierOrder = ['xhigh', 'high', 'medium', 'low', 'none', 'unknown'];
    const normTier = (t) => (t === 'light' ? 'low' : t === 'heavy' ? 'high' : (tierOrder.includes(t) ? t : 'unknown'));
    const modelMap = new Map();
    for (const r of dayBuckets) {
      const tKey = normTier(r.thinking_tier);
      const inT = Number(r.input_tokens || 0), outT = Number(r.output_tokens || 0), thT = Number(r.thinking_tokens || 0), caT = Number(r.cache_read_tokens || 0);
      const totT = inT + Math.max(outT, thT), rc = Number(r.request_count || 0), wu = Number(r.weighted_units || 0);
      const { usd } = computeBucketCostUsd(r);
      const entry = modelMap.get(r.model) || { model: r.model, total_tokens: 0, input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, weighted_units: 0, requests: 0, _usd: 0, tiers_map: {} };
      entry.total_tokens += totT; entry.input_tokens += inT; entry.output_tokens += outT; entry.thinking_tokens += thT; entry.cache_read_tokens += caT;
      entry.weighted_units = Number((entry.weighted_units + wu).toFixed(2)); entry.requests += rc; entry._usd += usd;
      const tm = entry.tiers_map[tKey] || { tier: tKey, requests: 0, input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0, weighted_units: 0, _usd: 0 };
      tm.requests += rc; tm.input_tokens += inT; tm.output_tokens += outT; tm.thinking_tokens += thT; tm.cache_read_tokens += caT; tm.total_tokens += totT;
      tm.weighted_units = Number((tm.weighted_units + wu).toFixed(2)); tm._usd += usd;
      entry.tiers_map[tKey] = tm;
      modelMap.set(r.model, entry);
    }

    const modelsBreakdown = [...modelMap.values()].sort((a, b) => b.total_tokens - a.total_tokens).map(({ _usd, tiers_map, ...m }) => ({
      ...m,
      throughput_tokens: m.total_tokens + m.cache_read_tokens,
      api_value_usd: roundUsd(_usd),
      api_value_cny: usdToCny(_usd),
      tiers: tierOrder.map(t => {
        const x = tiers_map[t];
        if (!x) return { tier: t, requests: 0, input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0, throughput_tokens: 0, weighted_units: 0, api_value_usd: 0, api_value_cny: 0 };
        const { _usd: tu, ...tr } = x;
        return { ...tr, throughput_tokens: tr.total_tokens + tr.cache_read_tokens, api_value_usd: roundUsd(tu), api_value_cny: usdToCny(tu) };
      })
    }));

    return {
      group_id: groupId, pool_filter: poolFilter, fx: getFxInfo(), member,
      monthly: { month: monthRange.month, summary: monthSummary, days },
      daily: {
        date: dateRange.date, is_today: isToday,
        member_units_day: Number(mDayUnits.toFixed(2)), member_tokens_day: mDayTok, member_throughput_day: mDayThr,
        member_api_value_day_usd: roundUsd(mDayUsd), member_api_value_day_cny: usdToCny(mDayUsd),
        group_units_day: Number(gDayUnits.toFixed(2)), group_tokens_day: gDayTok, group_throughput_day: gDayThr,
        group_api_value_day_usd: roundUsd(gDayUsd), group_api_value_day_cny: usdToCny(gDayUsd),
        day_share_pct: gDayUsd > 0 ? Number((mDayUsd / gDayUsd * 100).toFixed(1)) : (gDayTok > 0 ? Number((mDayTok / gDayTok * 100).toFixed(1)) : 0),
        live_5h: live5h, peak_5h: peakSlice,
        windows_5h: windows5h.map(({ startSec, endSec, ...rest }) => rest),
        weekly_7d: { member_units: Number(wmU.toFixed(2)), member_tokens: wmT, group_units: Number(wgU.toFixed(2)), group_tokens: wgT, share_pct: wgT > 0 ? Number((wmT / wgT * 100).toFixed(1)) : 0 }
      },
      models_breakdown: modelsBreakdown
    };
  };
}
