/**
 * @fileoverview 服务端启动自愈迁移与设备哈希平滑归并（修复 MODEL_PLACEHOLDER 分池、macOS 主机名漂移重复入库与缓存滞后误告警）。
 */

const MIGRATION_KEY = 'migration_v1_3_0_healed';

function mergeDeviceHashIntoCanonical(db, groupId, memberId, fromHash, toHash, ts) {
  if (!fromHash || !toHash || fromHash === toHash) return 0;
  const rows = db.prepare(`
    SELECT * FROM usage_buckets WHERE group_id = ? AND member_id = ? AND device_hash = ?
  `).all(groupId, memberId, fromHash);

  const upsert = db.prepare(`
    INSERT INTO usage_buckets (
      group_id, member_id, device_hash, ts_bucket, model, thinking_tier, tier_source,
      input_tokens, output_tokens, thinking_tokens, cache_read_tokens, weighted_units, request_count, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(group_id, member_id, device_hash, ts_bucket, model, thinking_tier) DO UPDATE SET
      input_tokens = MAX(usage_buckets.input_tokens, excluded.input_tokens),
      output_tokens = MAX(usage_buckets.output_tokens, excluded.output_tokens),
      thinking_tokens = MAX(usage_buckets.thinking_tokens, excluded.thinking_tokens),
      cache_read_tokens = MAX(usage_buckets.cache_read_tokens, excluded.cache_read_tokens),
      weighted_units = MAX(usage_buckets.weighted_units, excluded.weighted_units),
      request_count = MAX(usage_buckets.request_count, excluded.request_count),
      updated_at = MAX(usage_buckets.updated_at, excluded.updated_at)
  `);

  for (const r of rows) {
    upsert.run(
      groupId, memberId, toHash, r.ts_bucket, r.model, r.thinking_tier, r.tier_source || 'explicit',
      r.input_tokens, r.output_tokens, r.thinking_tokens, r.cache_read_tokens, r.weighted_units, r.request_count, r.updated_at
    );
  }
  db.prepare(`DELETE FROM usage_buckets WHERE group_id = ? AND member_id = ? AND device_hash = ?`).run(groupId, memberId, fromHash);

  const oldDev = db.prepare(`SELECT first_seen_at, last_seen_at FROM member_devices WHERE group_id = ? AND member_id = ? AND device_hash = ?`).get(groupId, memberId, fromHash);
  if (oldDev) {
    db.prepare(`
      INSERT INTO member_devices (group_id, member_id, device_hash, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(group_id, member_id, device_hash) DO UPDATE SET
        first_seen_at = MIN(member_devices.first_seen_at, excluded.first_seen_at),
        last_seen_at = MAX(member_devices.last_seen_at, excluded.last_seen_at)
    `).run(groupId, memberId, toHash, oldDev.first_seen_at, oldDev.last_seen_at);
    db.prepare(`DELETE FROM member_devices WHERE group_id = ? AND member_id = ? AND device_hash = ?`).run(groupId, memberId, fromHash);
  }

  db.prepare(`
    INSERT INTO device_aliases (group_id, member_id, alias_hash, canonical_hash, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(group_id, member_id, alias_hash) DO UPDATE SET canonical_hash = excluded.canonical_hash
  `).run(groupId, memberId, fromHash, toHash, ts);
  db.prepare(`
    UPDATE device_aliases SET canonical_hash = ? WHERE group_id = ? AND member_id = ? AND canonical_hash = ?
  `).run(toHash, groupId, memberId, fromHash);
  return rows.length;
}

export function runStartupDataHealing(db, { canonicalizeCatalogModelId, calcWeightedUnits, nowSec }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_aliases (
      group_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      alias_hash TEXT NOT NULL,
      canonical_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, member_id, alias_hash)
    );
  `);

  const done = db.prepare(`SELECT value FROM system_settings WHERE key = ?`).get(MIGRATION_KEY);
  if (done && done.value === '1') return;

  const ts = nowSec();
  db.exec('BEGIN IMMEDIATE');
  try {
    // 1. 将存量 MODEL_PLACEHOLDER_* 桶规范化为真实模型 ID（冲突取 MAX 防翻倍）
    const phRows = db.prepare(`SELECT * FROM usage_buckets WHERE model LIKE 'MODEL_PLACEHOLDER_%' OR model LIKE 'MODEL_GOOGLE_%' OR model LIKE 'MODEL_CLAUDE_%' OR model LIKE 'MODEL_OPENAI_%'`).all();
    const mergeModelStmt = db.prepare(`
      INSERT INTO usage_buckets (
        group_id, member_id, device_hash, ts_bucket, model, thinking_tier, tier_source,
        input_tokens, output_tokens, thinking_tokens, cache_read_tokens, weighted_units, request_count, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(group_id, member_id, device_hash, ts_bucket, model, thinking_tier) DO UPDATE SET
        input_tokens = MAX(usage_buckets.input_tokens, excluded.input_tokens),
        output_tokens = MAX(usage_buckets.output_tokens, excluded.output_tokens),
        thinking_tokens = MAX(usage_buckets.thinking_tokens, excluded.thinking_tokens),
        cache_read_tokens = MAX(usage_buckets.cache_read_tokens, excluded.cache_read_tokens),
        weighted_units = MAX(usage_buckets.weighted_units, excluded.weighted_units),
        request_count = MAX(usage_buckets.request_count, excluded.request_count),
        updated_at = MAX(usage_buckets.updated_at, excluded.updated_at)
    `);
    const delPhStmt = db.prepare(`
      DELETE FROM usage_buckets WHERE group_id = ? AND member_id = ? AND device_hash = ? AND ts_bucket = ? AND model = ? AND thinking_tier = ?
    `);
    for (const r of phRows) {
      const nextModel = canonicalizeCatalogModelId(r.model);
      if (!nextModel || nextModel === r.model) continue;
      const wu = calcWeightedUnits(nextModel, r.input_tokens, r.output_tokens, r.thinking_tokens, r.cache_read_tokens);
      delPhStmt.run(r.group_id, r.member_id, r.device_hash, r.ts_bucket, r.model, r.thinking_tier);
      mergeModelStmt.run(
        r.group_id, r.member_id, r.device_hash, r.ts_bucket, nextModel, r.thinking_tier, r.tier_source || 'explicit',
        r.input_tokens, r.output_tokens, r.thinking_tokens, r.cache_read_tokens, wu, r.request_count, r.updated_at
      );
    }

    // 2. 自动识别并去重因 macOS 主机名漂移而存在重叠时间桶的多 device_hash 历史数据
    const overlapPairs = db.prepare(`
      SELECT DISTINCT u1.group_id, u1.member_id
      FROM usage_buckets u1
      JOIN usage_buckets u2
        ON u1.group_id = u2.group_id AND u1.member_id = u2.member_id
       AND u1.ts_bucket = u2.ts_bucket AND u1.model = u2.model AND u1.thinking_tier = u2.thinking_tier
       AND u1.device_hash != u2.device_hash
    `).all();
    for (const pair of overlapPairs) {
      const devs = db.prepare(`
        SELECT device_hash, MAX(updated_at) AS last_ts FROM usage_buckets
        WHERE group_id = ? AND member_id = ? GROUP BY device_hash ORDER BY last_ts DESC
      `).all(pair.group_id, pair.member_id);
      if (devs.length < 2) continue;
      const canonical = devs[0].device_hash;
      for (let i = 1; i < devs.length; i++) {
        mergeDeviceHashIntoCanonical(db, pair.group_id, pair.member_id, devs[i].device_hash, canonical, ts);
      }
      // 同步收敛 member_devices 里同成员无桶残留的漂移设备记录
      const orphanDevs = db.prepare(`
        SELECT device_hash FROM member_devices WHERE group_id = ? AND member_id = ? AND device_hash != ?
      `).all(pair.group_id, pair.member_id, canonical);
      for (const od of orphanDevs) {
        mergeDeviceHashIntoCanonical(db, pair.group_id, pair.member_id, od.device_hash, canonical, ts);
      }
      db.prepare(`UPDATE alerts SET resolved = 1 WHERE group_id = ? AND member_id = ? AND alert_type = 'MULTI_DEVICE_SHARING'`).run(pair.group_id, pair.member_id);
    }

    // 3. 清理待机旧缓存（组员余量 > 组长最新余量）造成的历史 QUOTA_MISMATCH_WITH_LEADER 误报
    const mismatchLogs = db.prepare(`SELECT id, group_id, member_id, evidence_json FROM tamper_logs WHERE event_type = 'QUOTA_MISMATCH_WITH_LEADER'`).all();
    for (const log of mismatchLogs) {
      let ev = {};
      try { ev = JSON.parse(log.evidence_json || '{}'); } catch {}
      const isStaleLag =
        (ev.member_5h != null && ev.leader_5h != null && Number(ev.member_5h) >= Number(ev.leader_5h)) ||
        (ev.member_7d != null && ev.leader_7d != null && Number(ev.member_7d) >= Number(ev.leader_7d));
      if (isStaleLag) {
        db.prepare(`DELETE FROM tamper_logs WHERE id = ?`).run(log.id);
        db.prepare(`UPDATE alerts SET resolved = 1 WHERE group_id = ? AND COALESCE(member_id, '') = COALESCE(?, '') AND alert_type = 'QUOTA_MISMATCH_WITH_LEADER'`).run(log.group_id, log.member_id);
      }
    }

    db.prepare(`
      INSERT INTO system_settings (key, value, updated_at) VALUES (?, '1', ?)
      ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at
    `).run(MIGRATION_KEY, ts);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    console.error('[startup-healing-error]', err?.message || err);
  }
}

export function resolveAndMigrateCanonicalDeviceHash(db, {
  groupId, memberId, prevClientVer = '', newClientVer = '', deviceHash, legacyDeviceHash = '', compareSemver, ts
}) {
  if (!deviceHash || deviceHash === 'unknown') return deviceHash || 'unknown';
  const existingAlias = db.prepare(`
    SELECT canonical_hash FROM device_aliases WHERE group_id = ? AND member_id = ? AND alias_hash = ?
  `).get(groupId, memberId, deviceHash);
  if (existingAlias?.canonical_hash) return existingAlias.canonical_hash;

  const toMigrate = new Set();
  if (legacyDeviceHash && legacyDeviceHash !== 'unknown' && legacyDeviceHash !== deviceHash) {
    toMigrate.add(legacyDeviceHash);
  }
  // 从 <1.5.0 首次升级到 >=1.5.0 时，若该成员此前仅有唯一 1 个旧设备哈希，自动无损桥接至新硬件 UUID，防止 30 天回填翻倍
  if (compareSemver(newClientVer, '1.5.0') >= 0 && (!prevClientVer || compareSemver(prevClientVer, '1.5.0') < 0)) {
    const prevDevs = db.prepare(`SELECT DISTINCT device_hash FROM member_devices WHERE group_id = ? AND member_id = ?`).all(groupId, memberId);
    if (prevDevs.length === 1 && prevDevs[0].device_hash !== deviceHash) {
      toMigrate.add(prevDevs[0].device_hash);
    }
  }

  for (const oldH of toMigrate) {
    const hasOld = db.prepare(`SELECT 1 FROM member_devices WHERE group_id = ? AND member_id = ? AND device_hash = ? LIMIT 1`).get(groupId, memberId, oldH)
      || db.prepare(`SELECT 1 FROM usage_buckets WHERE group_id = ? AND member_id = ? AND device_hash = ? LIMIT 1`).get(groupId, memberId, oldH);
    if (hasOld) {
      mergeDeviceHashIntoCanonical(db, groupId, memberId, oldH, deviceHash, ts);
    }
  }
  return deviceHash;
}
