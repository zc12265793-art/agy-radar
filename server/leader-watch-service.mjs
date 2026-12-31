/**
 * @fileoverview 组长私聊专属风控哨兵（/api/muse/leader-watch）。
 *
 * 设计原则：
 * - 大群照常发和气战报，所有伤和气的异常（单人 5h 干掉总池 >=30%、多台电脑共号、同机双号、未装插件偷跑、防篡改）全部走本私聊口子；
 * - 服务端内置周期级事件锁（leader_watch_deliveries），同一周期同一事件只私信组长 1 次，平时输出 STATUS: QUIET 绝不重复刷屏。
 */

const fmtUtc8 = (isoOrSec) => {
  if (!isoOrSec) return '';
  const ms = typeof isoOrSec === 'number' ? isoOrSec * 1000 : Date.parse(isoOrSec);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms + 8 * 3600 * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};

export function createLeaderWatchBuilder({
  db, nowSec, getGroupBillingStartAt, classifyModelPool, getGroupRules,
  computeMedian, computeBucketCostUsd, usdToCny,
  resolveEffectiveOfficialPools, resolvePoolCycleWindows, detectUnmonitoredDrain
}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS leader_watch_deliveries (
      group_id TEXT NOT NULL,
      incident_key TEXT NOT NULL,
      category TEXT NOT NULL,
      summary TEXT NOT NULL,
      delivered_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, incident_key)
    );
    CREATE INDEX IF NOT EXISTS idx_lwd_group_ts ON leader_watch_deliveries(group_id, delivered_at DESC);
  `);

  // 为已有家庭组初始化默认 30% 单人 5h 总池消耗警戒线（仅执行一次，后续组长可在网页自由改或设 0 关闭）
  const seedKey = 'migration_v1_3_2_watch_30pct';
  const seeded = db.prepare(`SELECT value FROM system_settings WHERE key = ?`).get(seedKey);
  if (!seeded) {
    const ts = nowSec();
    for (const g of db.prepare(`SELECT group_id FROM groups`).all()) {
      db.prepare(`
        INSERT INTO group_rules (group_id, max_member_5h_share_pct, updated_at)
        VALUES (?, 30, ?)
        ON CONFLICT(group_id) DO UPDATE SET
          max_member_5h_share_pct = CASE WHEN group_rules.max_member_5h_share_pct = 0 THEN 30 ELSE group_rules.max_member_5h_share_pct END,
          updated_at = excluded.updated_at
      `).run(g.group_id, ts);
    }
    db.prepare(`INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES (?, '1', ?)`).run(seedKey, ts);
  }

  return function buildLeaderWatchReport(groupId, { preview = false, includeLeader = false } = {}) {
    const now = nowSec();
    const billingStart = getGroupBillingStartAt(groupId);
    const grp = db.prepare(`SELECT * FROM groups WHERE group_id = ?`).get(groupId) || {};
    const rules = getGroupRules(groupId);
    const limit5hPoolPct = Number(rules.max_member_5h_share_pct || 0);
    const limit7dPoolPct = Number(rules.max_member_7d_share_pct || 0);

    // 定期清理 30 天前的已推送锁记录
    db.prepare(`DELETE FROM leader_watch_deliveries WHERE delivered_at < ?`).run(now - 30 * 86400);

    const members = db.prepare(`
      SELECT * FROM members WHERE group_id = ? AND active = 1 ORDER BY created_at ASC
    `).all(groupId);
    const effPools = resolveEffectiveOfficialPools(db, groupId, grp, now, computeMedian);
    const activePoolKeys = effPools.map((p) => p.pool_key);
    const poolWins = {};
    let minQueryTs = now;
    for (const p of effPools) {
      const w = resolvePoolCycleWindows(db, groupId, p, now, billingStart);
      poolWins[p.pool_key] = w;
      minQueryTs = Math.min(minQueryTs, w.start5h, w.startWeekly);
    }

    const buckets = db.prepare(`
      SELECT member_id, model, ts_bucket, input_tokens, output_tokens, thinking_tokens, cache_read_tokens
      FROM usage_buckets WHERE group_id = ? AND ts_bucket >= ?
    `).all(groupId, minQueryTs);

    const mk = () => ({ tok5: 0, usd5: 0, tok7: 0, usd7: 0 });
    const grpTot = {}, memTot = {};
    for (const pk of activePoolKeys) grpTot[pk] = mk();
    for (const r of buckets) {
      const pk = classifyModelPool(r.model, activePoolKeys);
      const w = poolWins[pk] || { start5h: now - 5 * 3600, startWeekly: now - 7 * 86400 };
      const in5 = r.ts_bucket >= w.start5h, in7 = r.ts_bucket >= w.startWeekly;
      if (!in5 && !in7) continue;
      const tk = Number(r.input_tokens || 0) + Math.max(Number(r.output_tokens || 0), Number(r.thinking_tokens || 0));
      const { usd } = computeBucketCostUsd(r);
      if (!grpTot[pk]) grpTot[pk] = mk();
      if (!memTot[r.member_id]) memTot[r.member_id] = {};
      if (!memTot[r.member_id][pk]) memTot[r.member_id][pk] = mk();
      for (const t of [grpTot[pk], memTot[r.member_id][pk]]) {
        if (in5) { t.tok5 += tk; t.usd5 += usd; }
        if (in7) { t.tok7 += tk; t.usd7 += usd; }
      }
    }

    const candidates = [];
    const dayKey = fmtUtc8(now).slice(0, 5);

    // 1. 检测组员单轮 5h / 周池独自消耗总池超标（默认 >=30%，二次暴冲 >=60%）
    for (const m of members) {
      if (!includeLeader && Number(m.is_trusted_quota_source || 0) === 1) continue;
      for (const ep of effPools) {
        const pk = ep.pool_key;
        const mt = memTot[m.member_id]?.[pk] || mk();
        const gt = grpTot[pk] || mk();
        const w = poolWins[pk] || {};
        const cycleAnchor5h = ep.reset_5h_time || String(w.start5h || Math.floor(now / 18000));
        const unmon5 = detectUnmonitoredDrain(ep.used_5h_pct, gt.tok5, gt.usd5, pk);

        if (limit5hPoolPct > 0 && ep.used_5h_pct != null && mt.usd5 > 0) {
          const rawShare = gt.usd5 > 0 ? mt.usd5 / gt.usd5 : 0;
          // 若存在未装插件消耗，按保守基线（Gemini $2.2/1%、Claude $1.5/1%）封顶估算，绝不把未装插件别人的消耗冤枉给已装插件的组员
          const baselineUsdPerPct = pk === 'Claude & GPT' ? 1.5 : 2.2;
          const estDrain5h = unmon5
            ? Number(Math.min(ep.used_5h_pct * rawShare, mt.usd5 / baselineUsdPerPct).toFixed(1))
            : Number((ep.used_5h_pct * rawShare).toFixed(1));
          const stage2 = Math.max(60, limit5hPoolPct * 2);
          if (estDrain5h >= limit5hPoolPct) {
            const tierTag = estDrain5h >= stage2 ? `stage2_${stage2}` : `stage1_${limit5hPoolPct}`;
            candidates.push({
              key: `spike5h:${m.member_id}:${pk}:${cycleAnchor5h}:${tierTag}`,
              category: 'MEMBER_5H_SPIKE',
              summary: `⚡ [单轮用量超标] 组员「${m.display_name}」本轮 5h 已独自消耗【${pk}】总额度池约 ${estDrain5h}%（折合 ¥${usdToCny(mt.usd5).toFixed(2)}，已超 ${limit5hPoolPct}% 警戒线，当前该池 5h 剩 ${ep.remaining_5h_pct ?? '-'}%）`
            });
          }
        }
        if (limit7dPoolPct > 0 && ep.used_weekly_pct != null && mt.usd7 > 0) {
          const rawShare7 = gt.usd7 > 0 ? mt.usd7 / gt.usd7 : 0;
          const unmon7 = detectUnmonitoredDrain(ep.used_weekly_pct, gt.tok7, gt.usd7, pk);
          if (!unmon7) {
            const estDrain7d = Number((ep.used_weekly_pct * rawShare7).toFixed(1));
            if (estDrain7d >= limit7dPoolPct) {
              const cyc7 = ep.reset_weekly_time || String(w.startWeekly || '');
              candidates.push({
                key: `spike7d:${m.member_id}:${pk}:${cyc7}:${limit7dPoolPct}`,
                category: 'MEMBER_WEEKLY_SPIKE',
                summary: `📅 [周池消耗超标] 组员「${m.display_name}」本轮周已独自消耗【${pk}】周总池约 ${estDrain7d}%（折合 ¥${usdToCny(mt.usd7).toFixed(2)}，已超 ${limit7dPoolPct}% 警戒线）`
              });
            }
          }
        }
      }
    }

    // 2. 检测账号配对电脑异常：超过该成员已授权设备数（默认 1 台；组长开放过双机如笔记本+服务器则为 2 台）才报警
    for (const m of members) {
      const allowedDevs = Math.max(1, Number(m.approved_devices || 1));
      const devs = db.prepare(`
        SELECT device_hash FROM member_devices WHERE group_id = ? AND member_id = ? AND last_seen_at >= ? ORDER BY device_hash ASC
      `).all(groupId, m.member_id, now - 24 * 3600).map((d) => d.device_hash);
      if (devs.length > allowedDevs) {
        candidates.push({
          key: `multidev:${m.member_id}:${devs.join(',')}`,
          category: 'MULTI_DEVICE_SHARING',
          summary: `📱 [超额多设备预警] 成员「${m.display_name}」近 24 小时在 ${devs.length} 台不同硬件设备上活跃，超出已授权上限 ${allowedDevs} 台（设备指纹：${devs.map((x) => x.slice(0, 8)).join(' / ')}）`
        });
      }
      if (!includeLeader && Number(m.is_trusted_quota_source || 0) === 1) continue;
      if (Number(m.last_seen_account_count || 1) >= 2 && Number(m.last_account_switches_24h || 0) >= 3) {
        candidates.push({
          key: `switches:${m.member_id}:${dayKey}`,
          category: 'FREQUENT_ACCOUNT_SWITCH',
          summary: `🔀 [高频切号提醒] 组员「${m.display_name}」单台电脑 24 小时内检测到 ${m.last_seen_account_count} 个谷歌账号并来回切换 ${m.last_account_switches_24h} 次`
        });
      }
    }

    const dualHosts = db.prepare(`
      SELECT md.device_hash, GROUP_CONCAT(DISTINCT m.display_name) AS names, COUNT(DISTINCT md.member_id) AS cnt
      FROM member_devices md JOIN members m ON m.member_id = md.member_id AND m.group_id = md.group_id
      WHERE md.group_id = ? AND md.last_seen_at >= ? AND m.active = 1
      GROUP BY md.device_hash HAVING cnt >= 2
    `).all(groupId, now - 7 * 86400);
    for (const dh of dualHosts) {
      candidates.push({
        key: `dualhost:${dh.device_hash}:${dh.names}`,
        category: 'SINGLE_HOST_DUAL_MEMBER',
        summary: `💻 [同机双号告警] 同一台电脑（硬件指纹 ${String(dh.device_hash).slice(0, 8)}）同时绑定登录了多个成员账号：${dh.names}`
      });
    }

    // 3. 检测未装插件/旧版漏报设备大额偷跑（5h 官方池掉电 >= 25% 且远超已装插件实报）
    for (const ep of effPools) {
      const gt = grpTot[ep.pool_key] || mk();
      if (Number(ep.used_5h_pct || 0) >= 25 && detectUnmonitoredDrain(ep.used_5h_pct, gt.tok5, gt.usd5, ep.pool_key)) {
        const anchor = ep.reset_5h_time || String(Math.floor(now / 18000));
        candidates.push({
          key: `unmon5h:${ep.pool_key}:${anchor}`,
          category: 'UNMONITORED_HEAVY_DRAIN',
          summary: `🕵️ [未监控设备消耗] 【${ep.pool_key}】5h 池已掉电 ${ep.used_5h_pct}%（当前剩 ${ep.remaining_5h_pct}%），但已升级插件的全员本轮仅实报 ¥${usdToCny(gt.usd5).toFixed(2)}——说明有家庭组成员在未装插件或尚未升至 v1.5.0 的设备上大量使用`
        });
      }
    }

    // 4. 检测防篡改取证记录（改源码 / 伪造签名 / 谎报档位）
    const tampers = db.prepare(`
      SELECT id, event_type, summary FROM tamper_logs WHERE group_id = ? AND created_at >= ? ORDER BY id ASC
    `).all(groupId, now - 24 * 3600);
    for (const t of tampers) {
      candidates.push({
        key: `tamper:${t.id}`,
        category: t.event_type,
        summary: `🛡️ [防篡改拦截] ${t.summary}`
      });
    }

    const checkStmt = db.prepare(`SELECT 1 FROM leader_watch_deliveries WHERE group_id = ? AND incident_key = ?`);
    const insStmt = db.prepare(`
      INSERT OR IGNORE INTO leader_watch_deliveries (group_id, incident_key, category, summary, delivered_at)
      VALUES (?, ?, ?, ?, ?)
    `);

    const freshIncidents = [];
    for (const c of candidates) {
      const sent = checkStmt.get(groupId, c.key);
      if (!sent) {
        freshIncidents.push(c);
        if (!preview) insStmt.run(groupId, c.key, c.category, c.summary, now);
      }
    }

    const toShow = preview ? candidates : freshIncidents;
    const status = toShow.length > 0 ? 'NOTIFY_LEADER' : 'QUIET';
    const lines = status === 'QUIET'
      ? ['STATUS: QUIET', '✅ 当前家庭组无新增异常风控事件（Muse 请保持静默，无需打扰组长）']
      : [
          'STATUS: NOTIFY_LEADER',
          `🕵️‍♂️ 【组长私聊风控提醒】家庭组 [${grp.name || groupId}] · ${fmtUtc8(now)}${preview ? '（预览模式）' : ''}`,
          `发现 ${toShow.length} 项需关注的新增异常（大群未公开播报，仅供组长私下核实）：`,
          '',
          ...toShow.map((x, i) => `${i + 1}. ${x.summary}`)
        ];

    return {
      group_id: groupId,
      checked_at: now,
      preview,
      status,
      should_dm_leader: toShow.length > 0,
      threshold_5h_pool_pct: limit5hPoolPct,
      active_incident_count: candidates.length,
      new_incident_count: freshIncidents.length,
      incidents: toShow,
      message: lines.join('\n')
    };
  };
}
