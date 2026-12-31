import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  initPricingEngine,
  canonicalizeCatalogModelId,
  resolveModelPoolKey,
  computeBucketCostUsd,
  usdToCny,
  roundUsd,
  getFxInfo
} from './pricing.mjs';
import {
  generateJoinCode,
  timingSafeStrEqual,
  hashPortalPassword,
  verifyPortalPassword,
  signMemberSession,
  verifyMemberSession,
  buildSessionCookie,
  isSameOriginRequest
} from './portal-auth.mjs';
import { createDashboardBuilder } from './dashboard-service.mjs';
import { createDetailBuilder } from './detail-service.mjs';
import { createMuseBuilder, detectAndRecordWeeklyResets } from './muse-service.mjs';
import { createLeaderWatchBuilder } from './leader-watch-service.mjs';
import {
  LEADER_STALE_SEC,
  normalizeOfficialPoolKey,
  mergeIncomingPoolsWithMonotonicity,
  resolveEffectiveOfficialPools,
  resolvePoolCycleWindows,
  detectUnmonitoredDrain
} from './cycle-window.mjs';
import {
  runStartupDataHealing,
  resolveAndMigrateCanonicalDeviceHash
} from './migrations.mjs';

const SERVER_VERSION = '1.3.3';
const PORT = Number(process.env.PORT || 8787);
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const DATA_DIR = process.env.DATA_DIR || './data';
const MIN_CLIENT_VERSION = process.env.MIN_CLIENT_VERSION || '1.4.0';
const LATEST_CLIENT_VERSION = process.env.LATEST_CLIENT_VERSION || '1.5.1';
const HEARTBEAT_TIMEOUT_SEC = Number(process.env.HEARTBEAT_TIMEOUT_SEC || 3600);
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const MAX_BODY_BYTES = 1024 * 1024;

if (!ADMIN_KEY || ADMIN_KEY.length < 8) {
  console.error('❌ 启动失败：必须设置至少 8 位的环境变量 ADMIN_KEY');
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });
initPricingEngine(DATA_DIR);
const db = new DatabaseSync(path.join(DATA_DIR, 'radar.sqlite'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA temp_store = MEMORY;
  PRAGMA cache_size = -32000;
  PRAGMA wal_autocheckpoint = 1000;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS groups (
    group_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    last_official_remaining_pct REAL,
    last_official_checked_at INTEGER,
    last_official_total_tokens INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS members (
    member_id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    member_token_hash TEXT NOT NULL UNIQUE,
    allowed_account_hash TEXT NOT NULL,
    last_heartbeat_at INTEGER,
    last_client_version TEXT,
    last_account_mode TEXT DEFAULT 'unknown',
    active INTEGER DEFAULT 1,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS usage_buckets (
    group_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    device_hash TEXT NOT NULL,
    ts_bucket INTEGER NOT NULL,
    model TEXT NOT NULL,
    thinking_tier TEXT NOT NULL,
    tier_source TEXT DEFAULT 'explicit',
    input_tokens INTEGER DEFAULT 0,
    output_tokens INTEGER DEFAULT 0,
    thinking_tokens INTEGER DEFAULT 0,
    cache_read_tokens INTEGER DEFAULT 0,
    weighted_units REAL DEFAULT 0,
    request_count INTEGER DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, member_id, device_hash, ts_bucket, model, thinking_tier)
  );

  CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL,
    member_id TEXT,
    alert_type TEXT NOT NULL,
    severity TEXT NOT NULL,
    message TEXT NOT NULL,
    detail_json TEXT,
    resolved INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS member_devices (
    group_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    device_hash TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, member_id, device_hash)
  );

  CREATE TABLE IF NOT EXISTS quota_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL,
    pool_type TEXT NOT NULL DEFAULT 'weekly',
    remaining_pct REAL NOT NULL,
    group_cum_tokens INTEGER NOT NULL,
    group_cum_units REAL NOT NULL,
    delta_drop_pct REAL,
    delta_tokens INTEGER,
    delta_units REAL,
    units_per_pct REAL,
    conservation_pct REAL,
    conservation_status TEXT NOT NULL DEFAULT 'baseline',
    checked_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS group_rules (
    group_id TEXT PRIMARY KEY,
    max_member_5h_share_pct REAL DEFAULT 0,
    max_member_7d_share_pct REAL DEFAULT 0,
    max_member_5h_tokens INTEGER DEFAULT 0,
    max_member_7d_tokens INTEGER DEFAULT 0,
    min_group_5h_remaining_pct REAL DEFAULT 20,
    min_group_weekly_remaining_pct REAL DEFAULT 20,
    webhook_url TEXT DEFAULT '',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pending_enrollments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_hash TEXT NOT NULL UNIQUE,
    masked_email TEXT DEFAULT '',
    device_hash TEXT NOT NULL,
    client_version TEXT DEFAULT '',
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tamper_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL,
    member_id TEXT,
    display_name TEXT,
    device_hash TEXT,
    event_type TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'critical',
    summary TEXT NOT NULL,
    evidence_json TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS system_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS member_quota_snapshots (
    group_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    pool_key TEXT NOT NULL,
    remaining_5h_pct REAL,
    remaining_weekly_pct REAL,
    reset_5h_time TEXT,
    reset_weekly_time TEXT,
    reported_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, member_id, pool_key)
  );

  CREATE TABLE IF NOT EXISTS pool_reset_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL,
    pool_key TEXT NOT NULL,
    reset_kind TEXT NOT NULL,
    prev_weekly_pct REAL,
    new_weekly_pct REAL,
    prev_reset_time TEXT,
    new_reset_time TEXT,
    early_hours REAL,
    detected_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS member_device_tokens (
    token_hash TEXT PRIMARY KEY,
    member_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    device_hash TEXT DEFAULT '',
    created_at INTEGER NOT NULL
  );
`);

const DEFAULT_BILLING_START_AT = 1798110000; // 2026-12-24 19:00:00 UTC+8
const TRUSTED_CLIENT_FINGERPRINTS = new Set([
  '857060e03736cc13d96c69ba8404f5b48aeb706b200a04da4f07de8154c06792', // agy-family-monitor v1.5.1
  '3f31a06bd0c618d7ddead180616befe082b25f00dc77cc221b36b5e4d5811351', // agy-family-monitor v1.5.0
  '228cf243337d2aa91894bb4e0f6c753f94913e93871a36ea280f667fb2b3ffcf', // agy-family-monitor v1.4.2
  '78177ab781bce723928b4285192111098dc30d0fbd30732b5c2eaf2313180931', // agy-family-monitor v1.4.1
  '47c2298615118959235e46c46e73644fb12921c06ba49722281f23cd398c2ca5', // agy-family-monitor v1.4.0
  ...String(process.env.EXTRA_CLIENT_FINGERPRINTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
]);

for (const sql of [
  `ALTER TABLE groups ADD COLUMN last_official_total_tokens INTEGER DEFAULT 0`,
  `ALTER TABLE groups ADD COLUMN billing_start_at INTEGER DEFAULT ${DEFAULT_BILLING_START_AT}`,
  `ALTER TABLE groups ADD COLUMN official_5h_remaining_pct REAL`,
  `ALTER TABLE groups ADD COLUMN official_5h_reset_time TEXT`,
  `ALTER TABLE groups ADD COLUMN official_5h_updated_at INTEGER`,
  `ALTER TABLE groups ADD COLUMN official_weekly_remaining_pct REAL`,
  `ALTER TABLE groups ADD COLUMN official_weekly_reset_time TEXT`,
  `ALTER TABLE groups ADD COLUMN official_weekly_updated_at INTEGER`,
  `ALTER TABLE groups ADD COLUMN official_pools_json TEXT`,
  `ALTER TABLE groups ADD COLUMN official_leader_updated_at INTEGER`,
  `ALTER TABLE groups ADD COLUMN portal_join_code TEXT`,
  `ALTER TABLE members ADD COLUMN last_account_mode TEXT DEFAULT 'unknown'`,
  `ALTER TABLE members ADD COLUMN last_seen_account_count INTEGER DEFAULT 1`,
  `ALTER TABLE members ADD COLUMN last_account_switches_24h INTEGER DEFAULT 0`,
  `ALTER TABLE members ADD COLUMN allow_auto_claim INTEGER DEFAULT 1`,
  `ALTER TABLE members ADD COLUMN is_trusted_quota_source INTEGER DEFAULT 0`,
  `ALTER TABLE members ADD COLUMN portal_password_hash TEXT`,
  `ALTER TABLE members ADD COLUMN portal_registered_at INTEGER`,
  `ALTER TABLE members ADD COLUMN portal_session_ver INTEGER DEFAULT 1`,
  `ALTER TABLE members ADD COLUMN approved_devices INTEGER DEFAULT 1`,
  `ALTER TABLE usage_buckets ADD COLUMN weighted_units REAL DEFAULT 0`,
  `ALTER TABLE member_quota_snapshots ADD COLUMN reset_5h_time TEXT`,
  `ALTER TABLE member_quota_snapshots ADD COLUMN reset_weekly_time TEXT`
]) {
  try { db.exec(sql); } catch {}
}

for (const g of db.prepare(`SELECT group_id FROM groups WHERE portal_join_code IS NULL OR portal_join_code = ''`).all()) {
  db.prepare(`UPDATE groups SET portal_join_code = ? WHERE group_id = ?`).run(generateJoinCode(6), g.group_id);
}

// 默认开启严格预录白名单模式，防止陌生人刷假入组申请
db.prepare(`INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES ('strict_whitelist_mode', '1', ?)`).run(Math.floor(Date.now() / 1000));
// 自动将名字含「组长」的成员或每个组首个成员设为官方余量授信源（避免已有家庭组断更余量）
db.exec(`UPDATE members SET is_trusted_quota_source = 1 WHERE display_name LIKE '%组长%'`);
db.exec(`
  UPDATE members SET is_trusted_quota_source = 1
  WHERE member_id IN (
    SELECT m1.member_id FROM members m1
    WHERE NOT EXISTS (SELECT 1 FROM members m2 WHERE m2.group_id = m1.group_id AND m2.is_trusted_quota_source = 1)
      AND m1.created_at = (SELECT MIN(m3.created_at) FROM members m3 WHERE m3.group_id = m1.group_id)
  )
`);

// 已经正常上报过心跳的存量成员自动锁定一次性认领开关，防止被二次套领
db.exec(`UPDATE members SET allow_auto_claim = 0 WHERE last_heartbeat_at IS NOT NULL AND allow_auto_claim IS NULL`);
db.exec(`UPDATE members SET allow_auto_claim = 1 WHERE last_heartbeat_at IS NULL AND allow_auto_claim IS NULL`);

// 补齐高频查询复合索引，彻底消除全表扫描
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_ub_group_ts ON usage_buckets(group_id, ts_bucket);
  CREATE INDEX IF NOT EXISTS idx_ub_group_member_ts ON usage_buckets(group_id, member_id, ts_bucket);
  CREATE INDEX IF NOT EXISTS idx_md_group_dev_seen ON member_devices(group_id, device_hash, last_seen_at);
  CREATE INDEX IF NOT EXISTS idx_qc_group_pool_ts ON quota_checks(group_id, pool_type, checked_at DESC);
  CREATE INDEX IF NOT EXISTS idx_alerts_group_res_ts ON alerts(group_id, resolved, alert_type, member_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_members_group_active ON members(group_id, active);
  CREATE INDEX IF NOT EXISTS idx_members_account_hash ON members(allowed_account_hash);
  CREATE INDEX IF NOT EXISTS idx_tamper_group_ts ON tamper_logs(group_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_pre_group_ts ON pool_reset_events(group_id, detected_at DESC);
`);

// 仅对缺失起算时间的家庭组补齐默认起算点，保留各家庭组自定义起算时间且不破坏历史桶
db.prepare(`UPDATE groups SET billing_start_at = ? WHERE billing_start_at IS NULL OR billing_start_at <= 0`).run(DEFAULT_BILLING_START_AT);

const sha256 = (str) => crypto.createHash('sha256').update(String(str)).digest('hex');
const PORTAL_SESSION_SECRET = sha256('agy-radar-portal-session-v1:' + ADMIN_KEY);
const nowSec = () => Math.floor(Date.now() / 1000);

runStartupDataHealing(db, { canonicalizeCatalogModelId, calcWeightedUnits, nowSec });

// 同步存量单设备 Token 至多设备独立凭证表，并为已激活组员预开 1 次服务器 CLI 双设备并存接入票据
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_mdt_member ON member_device_tokens(member_id);
  INSERT OR IGNORE INTO member_device_tokens (token_hash, member_id, group_id, device_hash, created_at)
  SELECT member_token_hash, member_id, group_id, 'primary', created_at FROM members WHERE member_token_hash IS NOT NULL AND member_token_hash != '';
`);
if (!db.prepare(`SELECT 1 FROM system_settings WHERE key = 'migration_v1_3_3_cli_slot'`).get()) {
  const tsInit = nowSec();
  db.prepare(`UPDATE members SET allow_auto_claim = 1, approved_devices = MAX(COALESCE(approved_devices, 1), 2) WHERE active = 1 AND COALESCE(is_trusted_quota_source, 0) = 0`).run();
  db.prepare(`INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES ('migration_v1_3_3_cli_slot', '1', ?)`).run(tsInit);
}

function ensureGroupJoinCode(groupId) {
  const row = db.prepare(`SELECT portal_join_code FROM groups WHERE group_id = ?`).get(groupId);
  if (row && row.portal_join_code) return row.portal_join_code;
  const code = generateJoinCode(6);
  db.prepare(`UPDATE groups SET portal_join_code = ? WHERE group_id = ? AND (portal_join_code IS NULL OR portal_join_code = '')`).run(code, groupId);
  const after = db.prepare(`SELECT portal_join_code FROM groups WHERE group_id = ?`).get(groupId);
  return after?.portal_join_code || code;
}

function getMemberGroupsByHash(accountHash) {
  return db.prepare(`
    SELECT m.member_id, m.group_id, m.display_name, m.portal_session_ver, m.portal_password_hash,
           COALESCE(g.name, m.group_id) AS group_name
    FROM members m
    LEFT JOIN groups g ON g.group_id = m.group_id
    WHERE m.allowed_account_hash = ? AND m.active = 1
    ORDER BY m.created_at ASC
  `).all(accountHash);
}

function resolveMemberSessionFromReq(req) {
  const sess = verifyMemberSession(req.headers.cookie, PORTAL_SESSION_SECRET);
  if (!sess) return null;
  const member = db.prepare(`
    SELECT m.*, COALESCE(g.name, m.group_id) AS group_name
    FROM members m
    LEFT JOIN groups g ON g.group_id = m.group_id
    WHERE m.member_id = ? AND m.allowed_account_hash = ? AND m.active = 1
  `).get(sess.member_id, sess.account_hash);
  if (!member || !member.portal_password_hash) return null;
  if (Number(member.portal_session_ver || 1) !== Number(sess.ver || 1)) return null;
  const groups = getMemberGroupsByHash(sess.account_hash).map(g => ({
    group_id: g.group_id,
    name: g.group_name,
    member_id: g.member_id,
    display_name: g.display_name
  }));
  return { session: sess, member, groups };
}

function computeApiValueSummary(groupId, { now = nowSec(), billingStart = DEFAULT_BILLING_START_AT, tzOffsetMin = 480 } = {}) {
  const todayStr = localDateStrFromSec(now, tzOffsetMin);
  const todayRange = parseDateRange(todayStr, tzOffsetMin, now);
  const todayStart = Math.max(todayRange.startSec, billingStart);
  const since7d = Math.max(now - 168 * 3600, billingStart);
  const queryStart = Math.min(todayStart, since7d);

  const rows = db.prepare(`
    SELECT member_id, model, ts_bucket, input_tokens, output_tokens, thinking_tokens, cache_read_tokens
    FROM usage_buckets
    WHERE group_id = ? AND ts_bucket >= ?
  `).all(groupId, queryStart);

  let todayUsd = 0;
  let week7dUsd = 0;
  let todayUnpricedBuckets = 0;
  const todayByPoolUsd = { Gemini: 0, 'Claude & GPT': 0 };
  const byMemberUsd = {};

  for (const r of rows) {
    const { usd, priced } = computeBucketCostUsd(r);
    const pk = classifyModelPool(r.model);
    const tsB = Number(r.ts_bucket || 0);
    const inToday = tsB >= todayStart && tsB < todayRange.endSec;
    const in7d = tsB >= since7d;

    if (!byMemberUsd[r.member_id]) {
      byMemberUsd[r.member_id] = { todayUsd: 0, week7dUsd: 0, todayByPool: { Gemini: 0, 'Claude & GPT': 0 } };
    }
    if (inToday) {
      if (!priced) todayUnpricedBuckets++;
      todayUsd += usd;
      todayByPoolUsd[pk] = (todayByPoolUsd[pk] || 0) + usd;
      byMemberUsd[r.member_id].todayUsd += usd;
      byMemberUsd[r.member_id].todayByPool[pk] = (byMemberUsd[r.member_id].todayByPool[pk] || 0) + usd;
    }
    if (in7d) {
      week7dUsd += usd;
      byMemberUsd[r.member_id].week7dUsd += usd;
    }
  }

  const byMember = {};
  for (const [mid, v] of Object.entries(byMemberUsd)) {
    byMember[mid] = {
      today_usd: roundUsd(v.todayUsd),
      today_cny: usdToCny(v.todayUsd),
      week_7d_usd: roundUsd(v.week7dUsd),
      week_7d_cny: usdToCny(v.week7dUsd),
      today_by_pool: {
        Gemini: { usd: roundUsd(v.todayByPool.Gemini || 0), cny: usdToCny(v.todayByPool.Gemini || 0) },
        'Claude & GPT': { usd: roundUsd(v.todayByPool['Claude & GPT'] || 0), cny: usdToCny(v.todayByPool['Claude & GPT'] || 0) }
      }
    };
  }

  return {
    date: todayRange.date,
    today_usd: roundUsd(todayUsd),
    today_cny: usdToCny(todayUsd),
    today_by_pool: {
      Gemini: { usd: roundUsd(todayByPoolUsd.Gemini || 0), cny: usdToCny(todayByPoolUsd.Gemini || 0) },
      'Claude & GPT': { usd: roundUsd(todayByPoolUsd['Claude & GPT'] || 0), cny: usdToCny(todayByPoolUsd['Claude & GPT'] || 0) }
    },
    week_7d_usd: roundUsd(week7dUsd),
    week_7d_cny: usdToCny(week7dUsd),
    unpriced_buckets: todayUnpricedBuckets,
    fx: getFxInfo(),
    by_member: byMember
  };
}
const VALID_TIERS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'light', 'heavy', 'unknown']);
const SAFE_TOKEN_RE = /^[a-zA-Z0-9._:/-]{1,64}$/;

function normalizeTier(raw) {
  const t = String(raw || '').toLowerCase().trim();
  if (t === 'light') return 'low';
  if (t === 'heavy') return 'high';
  if (['none', 'low', 'medium', 'high', 'xhigh'].includes(t)) return t;
  return 'unknown';
}

function normalizePoolKey(raw) {
  return normalizeOfficialPoolKey(raw);
}

function isStrictWhitelistMode() {
  const row = db.prepare(`SELECT value FROM system_settings WHERE key = 'strict_whitelist_mode'`).get();
  return !row || row.value !== '0';
}

async function recordTamperEvent({ group_id, member_id = null, display_name = '', device_hash = '', event_type, severity = 'critical', summary, evidence = {} }) {
  const ts = nowSec();
  // 同成员同类型 10 分钟内去重避免单次批量刷屏，但每次独立行为永久留档
  const dup = db.prepare(`
    SELECT id FROM tamper_logs
    WHERE group_id = ? AND COALESCE(member_id, '') = COALESCE(?, '') AND event_type = ? AND created_at > ?
    LIMIT 1
  `).get(group_id, member_id, event_type, ts - 600);
  if (!dup) {
    db.prepare(`
      INSERT INTO tamper_logs (group_id, member_id, display_name, device_hash, event_type, severity, summary, evidence_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(group_id, member_id, display_name, device_hash, event_type, severity, summary, JSON.stringify(evidence), ts);
  }
  await emitAlert({
    group_id,
    member_id,
    alert_type: event_type,
    severity,
    message: `🛡️ [防篡改取证] ${summary}`,
    detail: evidence
  });
}

function resolveClientIp(req) {
  const remote = String(req.socket?.remoteAddress || 'unknown').trim();
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1' || remote.startsWith('172.') || remote.startsWith('::ffff:172.');
  if (isLoopback && req.headers['cf-connecting-ip']) {
    return String(req.headers['cf-connecting-ip']).trim().slice(0, 64);
  }
  return remote;
}

function buildCanonicalPayloadDigestForVerify(body) {
  const buckets = Array.isArray(body.buckets) ? body.buckets : [];
  const normBuckets = buckets
    .map(b => [
      Number(b.ts_bucket || 0),
      String(b.model || ''),
      String(b.thinking_tier || ''),
      Number(b.input_tokens || 0),
      Number(b.output_tokens || 0),
      Number(b.thinking_tokens || 0),
      Number(b.cache_read_tokens || 0),
      Number(b.request_count || 0)
    ].join('|'))
    .sort()
    .join(';');
  const qPools = Array.isArray(body.official_quotas?.pools)
    ? body.official_quotas.pools
        .map(p => [
          String(p.pool_key || ''),
          p.remaining_pct ?? '',
          p.weekly_remaining_pct ?? '',
          String(p.reset_time || ''),
          String(p.weekly_reset_time || '')
        ].join('|'))
        .sort()
        .join(';')
    : '';
  return sha256(`B:${normBuckets}#Q:${qPools}`);
}

async function verifyClientIntegrity({ member, rawToken, body, clientVer, deviceHash, ts }) {
  const integ = body.integrity;
  if (!integ || typeof integ !== 'object') {
    await recordTamperEvent({
      group_id: member.group_id,
      member_id: member.member_id,
      display_name: member.display_name,
      device_hash: deviceHash,
      event_type: 'MISSING_INTEGRITY',
      summary: `成员 ${member.display_name} 客户端 (v${clientVer}) 缺失防篡改签名信封，已拒收！`,
      evidence: { clientVer }
    });
    return { verified: false, reject: true, reason: 'MISSING_INTEGRITY' };
  }

  const codeFp = String(integ.code_fp || '').trim().toLowerCase();
  const signedAt = Number(integ.signed_at || 0);
  const sig = String(integ.sig || '').trim().toLowerCase();

  if (!/^[a-f0-9]{64}$/.test(codeFp) || !/^[a-f0-9]{64}$/.test(sig) || !Number.isFinite(signedAt)) {
    await recordTamperEvent({
      group_id: member.group_id,
      member_id: member.member_id,
      display_name: member.display_name,
      device_hash: deviceHash,
      event_type: 'BAD_SIGNATURE',
      summary: `成员 ${member.display_name} 上报了畸形防篡改签名信封，已拒收！`,
      evidence: { code_fp_prefix: codeFp.slice(0, 12), signedAt }
    });
    return { verified: false, reject: true, reason: 'BAD_SIGNATURE' };
  }

  if (Math.abs(ts - signedAt) > 600) {
    await recordTamperEvent({
      group_id: member.group_id,
      member_id: member.member_id,
      display_name: member.display_name,
      device_hash: deviceHash,
      event_type: 'REPLAY_OR_CLOCK_SKEW',
      severity: 'warn',
      summary: `成员 ${member.display_name} 上报签名时间戳偏差 ${Math.abs(ts - signedAt)} 秒（疑似重放旧包或本机时钟异常）`,
      evidence: { server_ts: ts, signed_at: signedAt }
    });
    return { verified: false, reject: Math.abs(ts - signedAt) > 3600, reason: 'CLOCK_SKEW' };
  }

  const digest = buildCanonicalPayloadDigestForVerify(body);
  const expectedSig = crypto
    .createHmac('sha256', `${rawToken}:${codeFp}`)
    .update(`${signedAt}|${body.account_mode || ''}|${body.account_hash || ''}|${body.device_hash || ''}|${digest}`)
    .digest('hex');

  const sigMatch = crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expectedSig, 'hex'));
  if (!sigMatch) {
    await recordTamperEvent({
      group_id: member.group_id,
      member_id: member.member_id,
      display_name: member.display_name,
      device_hash: deviceHash,
      event_type: 'BAD_SIGNATURE',
      summary: `成员 ${member.display_name} 全载荷 HMAC 验签失败（疑似抓包篡改模型、Token 或官方余量），已拒收！`,
      evidence: { code_fp_prefix: codeFp.slice(0, 12), digest: digest.slice(0, 16) }
    });
    return { verified: false, reject: true, reason: 'BAD_SIGNATURE' };
  }

  if (!TRUSTED_CLIENT_FINGERPRINTS.has(codeFp)) {
    await recordTamperEvent({
      group_id: member.group_id,
      member_id: member.member_id,
      display_name: member.display_name,
      device_hash: deviceHash,
      event_type: 'CODE_MODIFIED',
      summary: `成员 ${member.display_name} 本地插件核心代码指纹 (${codeFp.slice(0, 12)}) 与官方固化版本不符（检测到修改插件源码），已拒收！`,
      evidence: { reported_fp: codeFp, clientVer }
    });
    return { verified: false, reject: true, reason: 'CODE_MODIFIED' };
  }

  return { verified: true, reject: false, reason: 'ok' };
}

function crossCheckTierAgainstSignals(reportedTier, model, thinkTok, reqCnt) {
  // 反降级校验严格基于客观物理事实（平均单次思考 Token），绝不仅凭模型名后缀冤枉合法开低思考/无思考的正常成员
  const avgThink = thinkTok / Math.max(1, reqCnt);
  if (thinkTok > 0) {
    if (avgThink >= 24576 && ['medium', 'low', 'none'].includes(reportedTier)) {
      return { finalTier: 'xhigh', tampered: true, expected: 'xhigh' };
    }
    if (avgThink >= 8192 && ['low', 'none'].includes(reportedTier)) {
      return { finalTier: 'high', tampered: true, expected: 'high' };
    }
  }
  return { finalTier: reportedTier, tampered: false, expected: null };
}

async function recordMemberQuotaSnapshotAndCompare({ member, officialQuotas, ts }) {
  if (!officialQuotas || typeof officialQuotas !== 'object') return;
  const clampPct = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Math.max(0, Math.min(100, Number(v))) : null);
  const cleanIso = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 64) : null);
  const pools = Array.isArray(officialQuotas.pools) ? officialQuotas.pools.slice(0, 12) : [];
  const normList = [];
  for (const raw of pools) {
    if (!raw || typeof raw !== 'object') continue;
    const pk = normalizePoolKey(raw.pool_key || raw.poolKey || '');
    const r5 = clampPct(raw.remaining_pct);
    const r7 = clampPct(raw.weekly_remaining_pct);
    if (r5 !== null || r7 !== null) {
      normList.push({ pool_key: pk, r5, r7, reset5: cleanIso(raw.reset_time), reset7: cleanIso(raw.weekly_reset_time) });
    }
  }
  if (!normList.length) return;

  const upsertSnap = db.prepare(`
    INSERT INTO member_quota_snapshots (group_id, member_id, pool_key, remaining_5h_pct, remaining_weekly_pct, reset_5h_time, reset_weekly_time, reported_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(group_id, member_id, pool_key) DO UPDATE SET
      remaining_5h_pct = excluded.remaining_5h_pct,
      remaining_weekly_pct = excluded.remaining_weekly_pct,
      reset_5h_time = excluded.reset_5h_time,
      reset_weekly_time = excluded.reset_weekly_time,
      reported_at = excluded.reported_at
  `);
  for (const item of normList) {
    upsertSnap.run(member.group_id, member.member_id, item.pool_key, item.r5, item.r7, item.reset5, item.reset7, ts);
  }

  if (Number(member.is_trusted_quota_source || 0) === 1) return;
  const grp = db.prepare(`SELECT official_5h_updated_at, official_leader_updated_at, official_pools_json FROM groups WHERE group_id = ?`).get(member.group_id);
  if (!grp || !grp.official_pools_json) return;

  let leaderPools = [];
  try { leaderPools = JSON.parse(grp.official_pools_json); } catch {}
  for (const item of normList) {
    const lp = leaderPools.find(x => x && x.pool_key === item.pool_key);
    if (!lp || lp.source === 'peer_relay') continue;
    const lpUpdated = Number(grp.official_leader_updated_at || lp.updated_at || grp.official_5h_updated_at || 0);
    if (!lpUpdated || (ts - lpUpdated) > LEADER_STALE_SEC) continue;

    // 跨重置周期跳过；同周期内待机组员旧缓存（member > leader）属正常滞后绝不误告警，仅当组长最新采样明显高于组员低报 >=20% 时告警
    const same5hCycle = Boolean(item.reset5 && lp.reset_time && item.reset5 === lp.reset_time);
    const same7dCycle = Boolean(item.reset7 && lp.weekly_reset_time && item.reset7 === lp.weekly_reset_time);
    const leaderIsNewer = lpUpdated >= ts - 120;
    const under5 = (leaderIsNewer && same5hCycle && item.r5 !== null && lp.remaining_pct != null)
      ? (Number(lp.remaining_pct) - item.r5) : 0;
    const under7 = (leaderIsNewer && same7dCycle && item.r7 !== null && lp.weekly_remaining_pct != null)
      ? (Number(lp.weekly_remaining_pct) - item.r7) : 0;

    if (under5 >= 20 || under7 >= 20) {
      await recordTamperEvent({
        group_id: member.group_id,
        member_id: member.member_id,
        display_name: member.display_name,
        device_hash: '',
        event_type: 'QUOTA_MISMATCH_WITH_LEADER',
        severity: 'warn',
        summary: `成员 ${member.display_name} 上报的 [${item.pool_key}] 余量 (5h:${item.r5 ?? '-'}% / 周:${item.r7 ?? '-'}%) 反常低于组长最新权威余量 (5h:${lp.remaining_pct ?? '-'}% / 周:${lp.weekly_remaining_pct ?? '-'}%)`,
        evidence: { pool_key: item.pool_key, member_5h: item.r5, leader_5h: lp.remaining_pct, member_7d: item.r7, leader_7d: lp.weekly_remaining_pct }
      });
    }
  }
}

function computeMedian(nums) {
  const arr = nums.filter(n => Number.isFinite(n)).sort((a, b) => a - b);
  if (!arr.length) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? Number(arr[mid].toFixed(1)) : Number(((arr[mid - 1] + arr[mid]) / 2).toFixed(1));
}

function classifyModelPool(model, activePoolKeys = null) {
  return resolveModelPoolKey(model, activePoolKeys);
}

const rateLimitStore = new Map();
function checkRateLimit(bucketKey, maxReq, windowMs = 60_000) {
  const now = Date.now();
  let arr = rateLimitStore.get(bucketKey);
  if (!arr) {
    arr = [];
    rateLimitStore.set(bucketKey, arr);
  }
  while (arr.length && now - arr[0] > windowMs) arr.shift();
  if (arr.length >= maxReq) return false;
  arr.push(now);
  if (rateLimitStore.size > 5000) {
    for (const [k, v] of rateLimitStore) {
      if (!v.length || now - v[v.length - 1] > windowMs) rateLimitStore.delete(k);
    }
  }
  return true;
}

function validateSafeWebhookUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: true, value: '' };
  if (s.length > 500) return { ok: false, error: 'Webhook URL 过长' };
  let parsed;
  try { parsed = new URL(s); } catch { return { ok: false, error: 'Webhook URL 格式非法' }; }
  if (parsed.protocol !== 'https:') return { ok: false, error: 'Webhook 仅允许 https:// 协议' };
  const h = parsed.hostname.toLowerCase();
  if (
    h === 'localhost' || h === '::1' || h === '[::1]' ||
    /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) ||
    /^169\.254\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    /^0\./.test(h) || h.endsWith('.local') || h.endsWith('.internal')
  ) {
    return { ok: false, error: 'Webhook 禁止指向本地或内网地址' };
  }
  return { ok: true, value: s };
}

const museEvalCooldown = new Map();
function scheduleAsyncMuseEvaluation(groupId) {
  const now = Date.now();
  const last = museEvalCooldown.get(groupId) || 0;
  if (now - last < 60_000) return;
  museEvalCooldown.set(groupId, now);
  setImmediate(async () => {
    try {
      const museEval = buildMuseEvaluation(groupId);
      if (museEval.should_notify) {
        for (const ex of museEval.exceeded) {
          await emitAlert({
            group_id: groupId,
            member_id: ex.member_id,
            alert_type: 'QUOTA_THRESHOLD_EXCEEDED',
            severity: 'warn',
            message: `${ex.display_name} 触发额度提醒：${ex.hits.join('；')}`,
            detail: { hits: ex.hits, notify_message: museEval.notify_message }
          });
        }
      }
    } catch (e) {
      console.error('[muse-eval-async]', e?.message || e);
    }
  });
}

function getPoolEstimate(groupId, poolType, latestCheck, currentCumUnits) {
  if (!latestCheck) {
    return {
      remaining_pct: null,
      estimated_remaining_pct: null,
      used_pct: null,
      checked_at: null,
      conservation_status: null,
      conservation_pct: null,
      baseline_units_per_pct: null
    };
  }
  const baselineRows = db.prepare(`
    SELECT units_per_pct FROM quota_checks
    WHERE group_id = ? AND pool_type = ? AND units_per_pct IS NOT NULL AND units_per_pct > 0
      AND conservation_status IN ('normal', 'underreported')
    ORDER BY checked_at DESC LIMIT 10
  `).all(groupId, poolType);

  let baseline = null;
  if (baselineRows.length > 0) {
    const sorted = baselineRows.map(r => Number(r.units_per_pct)).sort((a, b) => a - b);
    baseline = Number(sorted[Math.floor(sorted.length / 2)].toFixed(3));
  }

  const deltaUnitsSinceCheck = Math.max(0, Number(currentCumUnits || 0) - Number(latestCheck.group_cum_units || 0));
  let estRem = Number(latestCheck.remaining_pct);
  if (baseline && baseline > 0 && deltaUnitsSinceCheck > 0) {
    estRem = Math.max(0, Number((estRem - deltaUnitsSinceCheck / baseline).toFixed(1)));
  }

  return {
    remaining_pct: Number(latestCheck.remaining_pct),
    estimated_remaining_pct: estRem,
    used_pct: Number((100 - estRem).toFixed(1)),
    checked_at: latestCheck.checked_at,
    conservation_status: latestCheck.conservation_status,
    conservation_pct: latestCheck.conservation_pct,
    baseline_units_per_pct: baseline
  };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function localDateStrFromSec(sec, tzOffsetMin) {
  const d = new Date((sec + tzOffsetMin * 60) * 1000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function parseMonthRange(monthStr, tzOffsetMin, nowS) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(monthStr || ''));
  let y, mo;
  if (m) {
    y = Number(m[1]);
    mo = Number(m[2]);
  } else {
    const d = new Date((nowS + tzOffsetMin * 60) * 1000);
    y = d.getUTCFullYear();
    mo = d.getUTCMonth() + 1;
  }
  if (mo < 1 || mo > 12) mo = 1;
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const startSec = Math.floor(Date.UTC(y, mo - 1, 1, 0, 0, 0) / 1000) - tzOffsetMin * 60;
  const endSec = Math.floor(Date.UTC(y, mo - 1, daysInMonth + 1, 0, 0, 0) / 1000) - tzOffsetMin * 60;
  return { month: `${y}-${pad2(mo)}`, year: y, monthNum: mo, daysInMonth, startSec, endSec };
}

function parseDateRange(dateStr, tzOffsetMin, nowS) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  let y, mo, da;
  if (m) {
    y = Number(m[1]);
    mo = Number(m[2]);
    da = Number(m[3]);
  } else {
    const d = new Date((nowS + tzOffsetMin * 60) * 1000);
    y = d.getUTCFullYear();
    mo = d.getUTCMonth() + 1;
    da = d.getUTCDate();
  }
  const startSec = Math.floor(Date.UTC(y, mo - 1, da, 0, 0, 0) / 1000) - tzOffsetMin * 60;
  const endSec = startSec + 86400;
  return { date: `${y}-${pad2(mo)}-${pad2(da)}`, startSec, endSec };
}

function sanitizeIdent(val, fallback = 'unknown') {
  const s = String(val || '').trim().slice(0, 64);
  return SAFE_TOKEN_RE.test(s) ? s : fallback;
}

function safeNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function calcWeightedUnits(model, inTok, outTok, thinkTok, cacheTok) {
  const m = String(model).toLowerCase();
  let factor = 1.0;
  if (/ultra|carbon|opus|deep/.test(m)) factor = 1.5;
  else if (/flash-lite|helium|nano|mini|haiku/.test(m)) factor = 0.15;
  else if (/flash|neon/.test(m)) factor = 0.35;
  return Number((factor * (inTok + outTok + 1.5 * thinkTok + 0.1 * cacheTok) / 1000).toFixed(3));
}

function compareSemver(a = '0.0.0', b = '0.0.0') {
  const pa = String(a).split('.').map(x => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map(x => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

async function emitAlert({ group_id, member_id = null, alert_type, severity = 'warn', message, detail = {} }) {
  const ts = nowSec();
  const recent = db.prepare(`
    SELECT id FROM alerts
    WHERE group_id = ? AND COALESCE(member_id, '') = COALESCE(?, '')
      AND alert_type = ? AND resolved = 0 AND created_at > ?
    LIMIT 1
  `).get(group_id, member_id, alert_type, ts - 1800);

  if (recent) return;

  db.prepare(`
    INSERT INTO alerts (group_id, member_id, alert_type, severity, message, detail_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(group_id, member_id, alert_type, severity, message, JSON.stringify(detail), ts);

  const ruleRow = db.prepare(`SELECT webhook_url FROM group_rules WHERE group_id = ?`).get(group_id);
  const hook = (ruleRow && ruleRow.webhook_url) || WEBHOOK_URL;
  if (hook) {
    const chk = validateSafeWebhookUrl(hook);
    if (chk.ok && chk.value) {
      fetch(chk.value, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'agy-family-monitor',
          group_id,
          alert_type,
          severity,
          text: `🚨 [家庭组额度提醒] ${message}`,
          detail
        }),
        signal: AbortSignal.timeout(5000)
      }).catch(() => {});
    }
  }
}

function getGroupRules(groupId) {
  const r = db.prepare(`SELECT * FROM group_rules WHERE group_id = ?`).get(groupId);
  return {
    group_id: groupId,
    max_member_5h_share_pct: r ? Number(r.max_member_5h_share_pct ?? 30) : 30,
    max_member_7d_share_pct: Number(r?.max_member_7d_share_pct || 0),
    max_member_5h_tokens: Number(r?.max_member_5h_tokens || 0),
    max_member_7d_tokens: Number(r?.max_member_7d_tokens || 0),
    min_group_5h_remaining_pct: r ? Number(r.min_group_5h_remaining_pct || 0) : 20,
    min_group_weekly_remaining_pct: r ? Number(r.min_group_weekly_remaining_pct || 0) : 20,
    webhook_url: String(r?.webhook_url || '')
  };
}

function getGroupBillingStartAt(groupId) {
  const row = db.prepare(`SELECT billing_start_at FROM groups WHERE group_id = ?`).get(groupId);
  return row && Number(row.billing_start_at) > 0 ? Number(row.billing_start_at) : DEFAULT_BILLING_START_AT;
}

const buildMuseEvaluation = createMuseBuilder({
  db, nowSec, getGroupBillingStartAt, classifyModelPool, computeApiValueSummary,
  getGroupRules, computeMedian, computeBucketCostUsd, usdToCny, roundUsd,
  resolveEffectiveOfficialPools, resolvePoolCycleWindows, detectUnmonitoredDrain
});
const buildLeaderWatchReport = createLeaderWatchBuilder({
  db, nowSec, getGroupBillingStartAt, classifyModelPool, getGroupRules,
  computeMedian, computeBucketCostUsd, usdToCny,
  resolveEffectiveOfficialPools, resolvePoolCycleWindows, detectUnmonitoredDrain
});

async function applyOfficialQuotaFromPlugin(groupId, officialQuotas, ts, { source = 'leader' } = {}) {
  if (!officialQuotas || typeof officialQuotas !== 'object') return;
  db.prepare(`INSERT OR IGNORE INTO groups (group_id, name, billing_start_at, created_at) VALUES (?, ?, ?, ?)`).run(groupId, groupId, DEFAULT_BILLING_START_AT, ts);

  const clampPct = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Math.max(0, Math.min(100, Number(v))) : null);
  const cleanIso = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 64) : null);

  let cleanPools = [];
  if (Array.isArray(officialQuotas.pools)) {
    const merged = new Map();
    for (const raw of officialQuotas.pools.slice(0, 12)) {
      if (!raw || typeof raw !== 'object') continue;
      const pk = normalizePoolKey(raw.pool_key || raw.poolKey || '');
      const item = {
        pool_key: pk,
        remaining_pct: clampPct(raw.remaining_pct),
        reset_time: cleanIso(raw.reset_time),
        weekly_remaining_pct: clampPct(raw.weekly_remaining_pct),
        weekly_reset_time: cleanIso(raw.weekly_reset_time),
        updated_at: ts,
        source
      };
      if (item.remaining_pct !== null || item.weekly_remaining_pct !== null) {
        merged.set(pk, item);
      }
    }
    cleanPools = [...merged.values()];
  }

  let prevPools = [];
  const oldGrp = db.prepare(`SELECT official_pools_json FROM groups WHERE group_id = ?`).get(groupId);
  if (oldGrp?.official_pools_json) {
    try { const p = JSON.parse(oldGrp.official_pools_json); if (Array.isArray(p)) prevPools = p; } catch {}
  }

  const isLeader = source === 'leader';
  const nextPools = cleanPools.length > 0
    ? mergeIncomingPoolsWithMonotonicity(prevPools, cleanPools, { ts, isLeader })
    : prevPools;

  const gemPool = nextPools.find(p => p.pool_key === 'Gemini');
  const p5 = officialQuotas.pool_5h;
  const pWk = officialQuotas.pool_weekly;
  const rem5h = gemPool ? gemPool.remaining_pct : (isLeader && p5 && normalizePoolKey(p5.pool_name || 'Gemini') === 'Gemini' ? clampPct(p5.remaining_pct) : null);
  const reset5h = gemPool ? gemPool.reset_time : (isLeader ? cleanIso(p5?.reset_time) : null);
  const remWk = gemPool ? gemPool.weekly_remaining_pct : (isLeader && pWk && normalizePoolKey(pWk.pool_name || 'Gemini') === 'Gemini' ? clampPct(pWk.remaining_pct) : null);
  const resetWk = gemPool ? gemPool.weekly_reset_time : (isLeader ? cleanIso(pWk?.reset_time) : null);

  if (rem5h !== null) {
    db.prepare(`
      UPDATE groups SET official_5h_remaining_pct = ?, official_5h_reset_time = ?, official_5h_updated_at = ?
      WHERE group_id = ?
    `).run(rem5h, reset5h, ts, groupId);
  }
  if (remWk !== null) {
    db.prepare(`
      UPDATE groups SET official_weekly_remaining_pct = ?, official_weekly_reset_time = ?, official_weekly_updated_at = ?,
        last_official_remaining_pct = ?, last_official_checked_at = ?
      WHERE group_id = ?
    `).run(remWk, resetWk, ts, remWk, ts, groupId);
  }
  if (isLeader) {
    db.prepare(`UPDATE groups SET official_leader_updated_at = ? WHERE group_id = ?`).run(ts, groupId);
  }
  if (nextPools.length > 0) {
    const resetEvs = detectAndRecordWeeklyResets(db, groupId, prevPools, nextPools, ts);
    for (const ev of resetEvs) {
      if (ev.reset_kind === 'early_weekly') {
        await emitAlert({
          group_id: groupId,
          alert_type: 'EARLY_WEEKLY_RESET_BONUS',
          severity: 'info',
          message: `🎉 恭喜全员！【${ev.pool_key}】周额度非正常提前重置（提前 ${ev.early_hours} 小时，周余量从 ${ev.prev_weekly_pct}% 回血至 ${ev.new_weekly_pct}%），大伙儿使劲蹬起来！`,
          detail: ev
        });
      }
    }
    db.prepare(`UPDATE groups SET official_pools_json = ?, official_5h_updated_at = COALESCE(?, official_5h_updated_at) WHERE group_id = ?`).run(JSON.stringify(nextPools), ts, groupId);
  }
}

async function applyPeerRelayQuotaIfLeaderOffline(groupId, ts) {
  const grp = db.prepare(`SELECT official_leader_updated_at, official_5h_updated_at FROM groups WHERE group_id = ?`).get(groupId);
  const leaderTs = Number(grp?.official_leader_updated_at || grp?.official_5h_updated_at || 0);
  if (leaderTs > 0 && (ts - leaderTs) <= LEADER_STALE_SEC) return; // 组长在线，不覆盖

  const snaps = db.prepare(`
    SELECT s.pool_key, s.remaining_5h_pct, s.remaining_weekly_pct, s.reset_5h_time, s.reset_weekly_time, s.reported_at
    FROM member_quota_snapshots s
    JOIN members m ON m.member_id = s.member_id AND m.group_id = s.group_id
    WHERE s.group_id = ? AND s.reported_at >= ? AND m.active = 1 AND COALESCE(m.is_trusted_quota_source, 0) = 0
    ORDER BY s.reported_at DESC
  `).all(groupId, ts - 1800);
  if (!snaps.length) return;

  const byPool = new Map();
  for (const r of snaps) {
    if (!byPool.has(r.pool_key)) byPool.set(r.pool_key, []);
    byPool.get(r.pool_key).push(r);
  }
  const relayPools = [];
  for (const [pk, list] of byPool.entries()) {
    const r5 = computeMedian(list.map(x => x.remaining_5h_pct != null ? Number(x.remaining_5h_pct) : NaN));
    const r7 = computeMedian(list.map(x => x.remaining_weekly_pct != null ? Number(x.remaining_weekly_pct) : NaN));
    const latest = list[0];
    if (r5 !== null || r7 !== null) {
      relayPools.push({
        pool_key: pk,
        remaining_pct: r5,
        reset_time: latest.reset_5h_time || null,
        weekly_remaining_pct: r7,
        weekly_reset_time: latest.reset_weekly_time || null
      });
    }
  }
  if (relayPools.length > 0) {
    await applyOfficialQuotaFromPlugin(groupId, { pools: relayPools }, ts, { source: 'peer_relay' });
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('请求体超出 1MB 限制');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('非法 JSON 格式');
    err.statusCode = 400;
    throw err;
  }
}

function requireSuperAdmin(req, url = null, allowQueryKey = false) {
  const auth = req.headers.authorization || '';
  let token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token && allowQueryKey && url) token = String(url.searchParams.get('key') || '').trim();
  if (!token) return false;
  return crypto.timingSafeEqual(
    Buffer.from(sha256(token), 'hex'),
    Buffer.from(sha256(ADMIN_KEY), 'hex')
  );
}

async function trackDeviceAndDetectSharing({ member, deviceHash, seenAccountCount, accountSwitches24h, ts }) {
  if (deviceHash && deviceHash !== 'unknown') {
    db.prepare(`
      INSERT INTO member_devices (group_id, member_id, device_hash, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(group_id, member_id, device_hash)
      DO UPDATE SET last_seen_at = excluded.last_seen_at
    `).run(member.group_id, member.member_id, deviceHash, ts, ts);

    const recentDevices = db.prepare(`
      SELECT device_hash FROM member_devices
      WHERE group_id = ? AND member_id = ? AND last_seen_at >= ?
    `).all(member.group_id, member.member_id, ts - 24 * 3600);
    const allowedDevs = Math.max(1, Number(member.approved_devices || 1));

    if (recentDevices.length > allowedDevs) {
      await emitAlert({
        group_id: member.group_id,
        member_id: member.member_id,
        alert_type: 'MULTI_DEVICE_SHARING',
        severity: 'warn',
        message: `成员 ${member.display_name} 近 24 小时在 ${recentDevices.length} 台不同设备上活跃（超出已授权 ${allowedDevs} 台上限，疑似多设备共号）`,
        detail: { device_count: recentDevices.length, allowed_devices: allowedDevs, devices: recentDevices.map(d => d.device_hash.slice(0, 8)) }
      });
    }

    const hostMembers = db.prepare(`
      SELECT DISTINCT m.member_id, m.display_name
      FROM member_devices md
      JOIN members m ON m.member_id = md.member_id
      WHERE md.group_id = ? AND md.device_hash = ? AND md.last_seen_at >= ?
    `).all(member.group_id, deviceHash, ts - 7 * 24 * 3600);

    if (hostMembers.length >= 2) {
      await emitAlert({
        group_id: member.group_id,
        member_id: member.member_id,
        alert_type: 'SINGLE_HOST_DUAL_MEMBER',
        severity: 'critical',
        message: `检测到单机双号：同一设备 (${deviceHash.slice(0, 8)}) 近 7 天内绑定了多个成员 (${hostMembers.map(x => x.display_name).join(' / ')})`,
        detail: { device_hash: deviceHash.slice(0, 8), members: hostMembers.map(x => x.display_name) }
      });
    }
  }

  if (seenAccountCount >= 2 && accountSwitches24h >= 2) {
    await emitAlert({
      group_id: member.group_id,
      member_id: member.member_id,
      alert_type: 'SINGLE_HOST_MULTI_ACCOUNT',
      severity: 'warn',
      message: `成员 ${member.display_name} 单机 24 小时内检测到 ${seenAccountCount} 个不同 Google 账号并切换 ${accountSwitches24h} 次（疑似单机双号切号）`,
      detail: { seen_account_count_24h: seenAccountCount, account_switches_24h: accountSwitches24h }
    });
  }
}

const buildDashboardPayload = createDashboardBuilder({
  db, nowSec, getGroupBillingStartAt, classifyModelPool, getPoolEstimate,
  computeMedian, computeApiValueSummary, getGroupRules, isStrictWhitelistMode, ensureGroupJoinCode,
  computeBucketCostUsd, usdToCny, roundUsd,
  resolveEffectiveOfficialPools, resolvePoolCycleWindows, detectUnmonitoredDrain
});
const buildMemberDetailPayload = createDetailBuilder({
  db, nowSec, pad2, localDateStrFromSec, parseMonthRange, parseDateRange,
  getGroupBillingStartAt, classifyModelPool, computeBucketCostUsd, usdToCny, roundUsd, getFxInfo
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  try {
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, 200, {
        ok: true,
        server_version: SERVER_VERSION,
        min_client_version: MIN_CLIENT_VERSION,
        latest_client_version: LATEST_CLIENT_VERSION
      });
    }

    // 零配置自动认领 & 未知成员入组申请入口（免 Token，按真实来源 IP 限流 + 一次性认领防抢注）
    if (req.method === 'POST' && url.pathname === '/v1/auto-enroll') {
      const enrollIp = resolveClientIp(req);
      if (!checkRateLimit(`enroll:${enrollIp}`, 15, 60_000)) {
        return sendJson(res, 429, { error: 'RATE_LIMITED' });
      }
      const body = await readBody(req);
      const accountHash = String(body.account_hash || '').trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(accountHash)) {
        return sendJson(res, 400, { error: 'INVALID_ACCOUNT_HASH' });
      }
      const deviceHash = sanitizeIdent(body.device_hash, 'unknown').slice(0, 32);
      const clientVer = sanitizeIdent(body.client_version, '0.0.0');
      const maskedEmail = String(body.masked_email || '').replace(/[<>"'`\r\n]/g, '').trim().slice(0, 64);
      const ts = nowSec();

      const matched = db.prepare(`
        SELECT * FROM members WHERE allowed_account_hash = ? AND active = 1
        ORDER BY allow_auto_claim DESC, created_at DESC LIMIT 1
      `).get(accountHash);

      if (matched) {
        if (Number(matched.allow_auto_claim || 0) >= 1) {
          const rawMemberToken = 'rdr_' + crypto.randomBytes(24).toString('hex');
          const tokHash = sha256(rawMemberToken);
          db.exec('BEGIN IMMEDIATE');
          try {
            const changed = db.prepare(`
              UPDATE members
              SET member_token_hash = CASE WHEN last_heartbeat_at IS NULL THEN ? ELSE member_token_hash END,
                  allow_auto_claim = MAX(0, COALESCE(allow_auto_claim, 1) - 1),
                  last_client_version = ?,
                  last_heartbeat_at = COALESCE(last_heartbeat_at, ?)
              WHERE member_id = ? AND COALESCE(allow_auto_claim, 0) >= 1
            `).run(tokHash, clientVer, ts, matched.member_id);
            if (changed.changes > 0) {
              db.prepare(`
                INSERT OR REPLACE INTO member_device_tokens (token_hash, member_id, group_id, device_hash, created_at)
                VALUES (?, ?, ?, ?, ?)
              `).run(tokHash, matched.member_id, matched.group_id, deviceHash, ts);
            }
            db.prepare(`DELETE FROM pending_enrollments WHERE account_hash = ?`).run(accountHash);
            db.exec('COMMIT');
            if (!changed.changes) {
              return sendJson(res, 200, { status: 'already_claimed', message: '该邮箱已被认领锁定，如需新增设备请联系组长点击「允许新设备/重领」' });
            }
          } catch (e) {
            try { db.exec('ROLLBACK'); } catch {}
            throw e;
          }
          return sendJson(res, 200, {
            status: 'claimed',
            group_id: matched.group_id,
            member_id: matched.member_id,
            display_name: matched.display_name,
            bound_account_hash: accountHash,
            member_token: rawMemberToken,
            billing_start_at: getGroupBillingStartAt(matched.group_id)
          });
        }
        return sendJson(res, 200, {
          status: 'already_claimed',
          group_id: matched.group_id,
          message: '该邮箱已认领锁定，如需换机重装请联系组长在后台点击「允许重领」'
        });
      }

      if (isStrictWhitelistMode()) {
        return sendJson(res, 403, {
          status: 'whitelist_only',
          error: 'WHITELIST_ONLY',
          message: '当前为严格预录白名单模式，仅允许组长提前录入的邮箱自动加入'
        });
      }

      db.prepare(`
        INSERT INTO pending_enrollments (account_hash, masked_email, device_hash, client_version, first_seen_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_hash) DO UPDATE SET
          masked_email = CASE WHEN excluded.masked_email != '' THEN excluded.masked_email ELSE pending_enrollments.masked_email END,
          device_hash = excluded.device_hash,
          client_version = excluded.client_version,
          last_seen_at = excluded.last_seen_at
      `).run(accountHash, maskedEmail, deviceHash, clientVer, ts, ts);

      return sendJson(res, 200, {
        status: 'pending',
        message: '已向组长提交入组申请，等待在后台分配所属家庭组'
      });
    }

    if (req.method === 'GET' && url.pathname === '/install/radar-agent.mjs') {
      const agentPath = path.resolve(import.meta.dirname, '..', 'client', 'radar-agent.mjs');
      if (!fs.existsSync(agentPath)) return sendJson(res, 404, { error: 'AGENT_SCRIPT_NOT_FOUND' });
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(fs.readFileSync(agentPath, 'utf8'));
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/member')) {
      const htmlPath = path.join(import.meta.dirname, 'member-ui.html');
      if (!fs.existsSync(htmlPath)) return sendJson(res, 404, { error: 'MEMBER_UI_NOT_FOUND' });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer'
      });
      return res.end(fs.readFileSync(htmlPath, 'utf8'));
    }

    if (req.method === 'GET' && url.pathname === '/member/member.js') {
      const fpath = path.join(import.meta.dirname, 'member.js');
      if (!fs.existsSync(fpath)) return sendJson(res, 404, { error: 'ASSET_NOT_FOUND' });
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(fs.readFileSync(fpath, 'utf8'));
    }

    // ============ 家庭组成员网页门户：注册 / 登录 / 退出 / 改密 / 只读自助看板 ============
    if (req.method === 'POST' && url.pathname.startsWith('/api/auth/')) {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.includes('application/json')) {
        return sendJson(res, 415, { error: 'CONTENT_TYPE_JSON_REQUIRED' });
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/auth/me') {
      const resolved = resolveMemberSessionFromReq(req);
      if (!resolved) return sendJson(res, 200, { authenticated: false });
      return sendJson(res, 200, {
        authenticated: true,
        member: {
          member_id: resolved.member.member_id,
          display_name: resolved.member.display_name,
          group_id: resolved.member.group_id,
          group_name: resolved.member.group_name
        },
        groups: resolved.groups
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/register') {
      if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: 'CROSS_ORIGIN_FORBIDDEN' });
      const ip = resolveClientIp(req);
      if (!checkRateLimit(`reg_ip:${ip}`, 15, 60_000)) return sendJson(res, 429, { error: '请求过于频繁，请 1 分钟后再试' });

      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const joinCode = String(body.join_code || '').trim().toUpperCase();

      if (!/^[a-z0-9._+-]{1,64}@[a-z0-9.-]{1,128}\.[a-z]{2,32}$/.test(email)) {
        return sendJson(res, 400, { error: '请输入合法的家庭组 Google 邮箱' });
      }
      if (password.length < 6 || password.length > 128) {
        return sendJson(res, 400, { error: '登录密码长度需在 6 ~ 128 位之间' });
      }
      if (!joinCode || joinCode.length < 4 || joinCode.length > 16) {
        return sendJson(res, 400, { error: '请填写组长提供的 6 位家庭组注册口令' });
      }

      const accountHash = sha256(email);
      if (!checkRateLimit(`reg_acc:${accountHash}`, 8, 300_000)) {
        return sendJson(res, 429, { error: '该邮箱尝试次数过多，请 5 分钟后再试' });
      }

      const candidates = db.prepare(`
        SELECT m.*, COALESCE(g.name, m.group_id) AS group_name, g.portal_join_code
        FROM members m
        LEFT JOIN groups g ON g.group_id = m.group_id
        WHERE m.allowed_account_hash = ? AND m.active = 1
        ORDER BY m.created_at ASC
      `).all(accountHash);

      if (!candidates.length) {
        return sendJson(res, 403, { error: '该邮箱不在任何已启用的家庭组白名单中，请联系组长先在后台预录' });
      }

      // 校验口令是否命中该邮箱所属任一家庭组的 portal_join_code
      const matched = candidates.find(c => {
        const expectedCode = String(c.portal_join_code || ensureGroupJoinCode(c.group_id)).toUpperCase();
        return timingSafeStrEqual(joinCode, expectedCode);
      });
      if (!matched) {
        return sendJson(res, 403, { error: '家庭组注册口令不正确，请向组长核对口令或直接使用组长发来的专属链接' });
      }

      if (candidates.some(c => Boolean(c.portal_password_hash))) {
        return sendJson(res, 409, { error: '该家庭组邮箱已注册过网页密码，请直接切换「登录」；若忘记密码请联系组长在后台重置' });
      }

      const pwdHash = hashPortalPassword(password);
      const ts = nowSec();
      db.prepare(`
        UPDATE members
        SET portal_password_hash = ?, portal_registered_at = ?, portal_session_ver = COALESCE(portal_session_ver, 1)
        WHERE allowed_account_hash = ? AND active = 1
      `).run(pwdHash, ts, accountHash);

      const sessionVer = Number(matched.portal_session_ver || 1);
      const sessTok = signMemberSession({
        member_id: matched.member_id,
        account_hash: accountHash,
        group_id: matched.group_id,
        ver: sessionVer
      }, PORTAL_SESSION_SECRET);

      const groups = getMemberGroupsByHash(accountHash).map(g => ({
        group_id: g.group_id, name: g.group_name, member_id: g.member_id, display_name: g.display_name
      }));
      return sendJson(res, 201, {
        ok: true,
        member: {
          member_id: matched.member_id,
          display_name: matched.display_name,
          group_id: matched.group_id,
          group_name: matched.group_name
        },
        groups
      }, { 'Set-Cookie': buildSessionCookie(sessTok, req, false) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: 'CROSS_ORIGIN_FORBIDDEN' });
      const ip = resolveClientIp(req);
      if (!checkRateLimit(`login_ip:${ip}`, 20, 60_000)) return sendJson(res, 429, { error: '登录尝试过于频繁，请 1 分钟后再试' });

      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) return sendJson(res, 400, { error: '请输入邮箱与密码' });

      const accountHash = sha256(email);
      if (!checkRateLimit(`login_acc:${accountHash}`, 10, 300_000)) {
        return sendJson(res, 429, { error: '密码错误次数过多，请 5 分钟后再试' });
      }

      const candidates = db.prepare(`
        SELECT m.*, COALESCE(g.name, m.group_id) AS group_name
        FROM members m
        LEFT JOIN groups g ON g.group_id = m.group_id
        WHERE m.allowed_account_hash = ? AND m.active = 1
        ORDER BY m.created_at ASC
      `).all(accountHash);

      if (!candidates.length) {
        return sendJson(res, 401, { error: '邮箱未加入家庭组或密码错误' });
      }
      const regMember = candidates.find(c => Boolean(c.portal_password_hash));
      if (!regMember) {
        return sendJson(res, 403, {
          error: '该邮箱尚未完成首次注册，请先切换到「首次注册」并输入家庭组口令设置密码',
          code: 'NOT_REGISTERED_YET'
        });
      }
      if (!verifyPortalPassword(password, regMember.portal_password_hash)) {
        return sendJson(res, 401, { error: '邮箱或密码错误' });
      }

      const sessTok = signMemberSession({
        member_id: regMember.member_id,
        account_hash: accountHash,
        group_id: regMember.group_id,
        ver: Number(regMember.portal_session_ver || 1)
      }, PORTAL_SESSION_SECRET);

      const groups = candidates.map(g => ({
        group_id: g.group_id, name: g.group_name, member_id: g.member_id, display_name: g.display_name
      }));
      return sendJson(res, 200, {
        ok: true,
        member: {
          member_id: regMember.member_id,
          display_name: regMember.display_name,
          group_id: regMember.group_id,
          group_name: regMember.group_name
        },
        groups
      }, { 'Set-Cookie': buildSessionCookie(sessTok, req, false) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
      if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: 'CROSS_ORIGIN_FORBIDDEN' });
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildSessionCookie('', req, true) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/change-password') {
      if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: 'CROSS_ORIGIN_FORBIDDEN' });
      const resolved = resolveMemberSessionFromReq(req);
      if (!resolved) return sendJson(res, 401, { error: '请先登录' });
      const body = await readBody(req);
      const oldPwd = String(body.old_password || '');
      const newPwd = String(body.new_password || '');
      if (newPwd.length < 6 || newPwd.length > 128) {
        return sendJson(res, 400, { error: '新密码长度需在 6 ~ 128 位之间' });
      }
      if (!verifyPortalPassword(oldPwd, resolved.member.portal_password_hash)) {
        return sendJson(res, 401, { error: '原密码不正确' });
      }
      const nextVer = Number(resolved.member.portal_session_ver || 1) + 1;
      const nextHash = hashPortalPassword(newPwd);
      db.prepare(`
        UPDATE members SET portal_password_hash = ?, portal_session_ver = ?
        WHERE allowed_account_hash = ? AND active = 1
      `).run(nextHash, nextVer, resolved.session.account_hash);
      const sessTok = signMemberSession({
        member_id: resolved.member.member_id,
        account_hash: resolved.session.account_hash,
        group_id: resolved.member.group_id,
        ver: nextVer
      }, PORTAL_SESSION_SECRET);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildSessionCookie(sessTok, req, false) });
    }

    if (req.method === 'GET' && url.pathname === '/api/member/dashboard') {
      const resolved = resolveMemberSessionFromReq(req);
      if (!resolved) return sendJson(res, 401, { error: 'MEMBER_UNAUTHORIZED' });
      const reqGroupId = sanitizeIdent(url.searchParams.get('group_id'), resolved.member.group_id);
      const allowedGroup = resolved.groups.find(g => g.group_id === reqGroupId);
      if (!allowedGroup) return sendJson(res, 403, { error: 'GROUP_ACCESS_DENIED' });
      const tzOffsetMin = Math.max(-720, Math.min(840, Number(url.searchParams.get('tz_offset') ?? 480) || 480));
      const payload = buildDashboardPayload({
        groupId: allowedGroup.group_id,
        hours: 168,
        tzOffsetMin,
        isAdmin: false,
        viewerMemberId: allowedGroup.member_id,
        viewerGroups: resolved.groups
      });
      return sendJson(res, 200, payload);
    }

    if (req.method === 'GET' && url.pathname === '/api/member/member-detail') {
      const resolved = resolveMemberSessionFromReq(req);
      if (!resolved) return sendJson(res, 401, { error: 'MEMBER_UNAUTHORIZED' });
      const reqGroupId = sanitizeIdent(url.searchParams.get('group_id'), resolved.member.group_id);
      const allowedGroup = resolved.groups.find(g => g.group_id === reqGroupId);
      if (!allowedGroup) return sendJson(res, 403, { error: 'GROUP_ACCESS_DENIED' });
      const memberId = String(url.searchParams.get('member_id') || allowedGroup.member_id).trim();
      const target = db.prepare(`SELECT member_id FROM members WHERE group_id = ? AND member_id = ? AND active = 1`).get(allowedGroup.group_id, memberId);
      if (!target) return sendJson(res, 404, { error: 'MEMBER_NOT_FOUND' });
      const tzOffsetMin = Math.max(-720, Math.min(840, Number(url.searchParams.get('tz_offset') ?? 480) || 480));
      const detail = buildMemberDetailPayload({
        groupId: allowedGroup.group_id,
        memberId,
        month: url.searchParams.get('month'),
        date: url.searchParams.get('date'),
        pool: url.searchParams.get('pool'),
        tzOffsetMin
      });
      if (!detail) return sendJson(res, 404, { error: 'MEMBER_NOT_FOUND' });
      return sendJson(res, 200, detail);
    }

    if (req.method === 'GET' && url.pathname === '/admin') {
      const htmlPath = path.join(import.meta.dirname, 'admin-ui.html');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer'
      });
      return res.end(fs.readFileSync(htmlPath, 'utf8'));
    }

    if (req.method === 'GET' && (url.pathname === '/admin/admin.css' || url.pathname === '/admin/admin.js')) {
      const fname = path.basename(url.pathname);
      const fpath = path.join(import.meta.dirname, fname);
      if (!fs.existsSync(fpath)) return sendJson(res, 404, { error: 'ASSET_NOT_FOUND' });
      res.writeHead(200, {
        'Content-Type': fname.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(fs.readFileSync(fpath, 'utf8'));
    }

    if (req.method === 'POST' && url.pathname === '/v1/ingest') {
      const auth = req.headers.authorization || '';
      const rawToken = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!rawToken) return sendJson(res, 401, { error: 'MISSING_MEMBER_TOKEN' });

      const tokHash = sha256(rawToken);
      const member = db.prepare(`
        SELECT m.* FROM members m
        WHERE m.active = 1 AND (
          m.member_token_hash = ?
          OR EXISTS (SELECT 1 FROM member_device_tokens t WHERE t.token_hash = ? AND t.member_id = m.member_id)
        )
        LIMIT 1
      `).get(tokHash, tokHash);
      if (!member) return sendJson(res, 403, { error: 'INVALID_OR_DISABLED_MEMBER_TOKEN' });

      if (!checkRateLimit(`ingest:${member.member_id}`, 20, 60_000)) {
        return sendJson(res, 429, { error: 'RATE_LIMITED' });
      }

      const body = await readBody(req);
      const clientVer = sanitizeIdent(body.client_version, '0.0.0');

      if (compareSemver(clientVer, MIN_CLIENT_VERSION) < 0) {
        await emitAlert({
          group_id: member.group_id,
          member_id: member.member_id,
          alert_type: 'CLIENT_OUTDATED',
          severity: 'warn',
          message: `成员 ${member.display_name} 客户端版本过旧 (${clientVer} < ${MIN_CLIENT_VERSION})`,
          detail: { clientVer }
        });
        return sendJson(res, 426, { error: 'UPGRADE_REQUIRED', min_version: MIN_CLIENT_VERSION });
      }

      const ts = nowSec();
      const accountMode = String(body.account_mode || 'family');
      const buckets = Array.isArray(body.buckets) ? body.buckets : [];
      const rawTopDeviceHash = sanitizeIdent(body.device_hash || (buckets[0] && buckets[0].device_hash), 'unknown').slice(0, 32);
      const legacyDeviceHash = sanitizeIdent(body.legacy_device_hash, '').slice(0, 32);
      const seenAccountCount = Math.max(1, safeNonNegInt(body.seen_account_count_24h || 1));
      const accountSwitches24h = safeNonNegInt(body.account_switches_24h || 0);

      if (buckets.length > 2000) {
        return sendJson(res, 400, { error: 'TOO_MANY_BUCKETS_MAX_2000' });
      }

      // 所有模式统一强制执行代码指纹 + 全载荷 HMAC 完整性验签，未通过直接 403 拒收并留证
      const integRes = await verifyClientIntegrity({ member, rawToken, body, clientVer, deviceHash: rawTopDeviceHash, ts });
      if (integRes.reject) {
        return sendJson(res, 403, { error: 'INTEGRITY_CHECK_FAILED', reason: integRes.reason });
      }

      const topDeviceHash = resolveAndMigrateCanonicalDeviceHash(db, {
        groupId: member.group_id,
        memberId: member.member_id,
        prevClientVer: member.last_client_version || '',
        newClientVer: clientVer,
        deviceHash: rawTopDeviceHash,
        legacyDeviceHash,
        compareSemver,
        ts
      });

      if (accountMode === 'personal_standby' && buckets.length === 0) {
        db.prepare(`
          UPDATE members
          SET last_heartbeat_at = ?, last_client_version = ?, last_account_mode = 'personal_standby',
              last_seen_account_count = ?, last_account_switches_24h = ?
          WHERE member_id = ?
        `).run(ts, clientVer, seenAccountCount, accountSwitches24h, member.member_id);
        await trackDeviceAndDetectSharing({ member, deviceHash: topDeviceHash, seenAccountCount, accountSwitches24h, ts });
        return sendJson(res, 200, { ok: true, accepted_buckets: 0, mode: 'personal_standby' });
      }

      if (accountMode === 'undetected' || !body.account_hash) {
        db.prepare(`
          UPDATE members
          SET last_heartbeat_at = ?, last_client_version = ?, last_account_mode = 'undetected',
              last_seen_account_count = ?, last_account_switches_24h = ?
          WHERE member_id = ?
        `).run(ts, clientVer, seenAccountCount, accountSwitches24h, member.member_id);
        await trackDeviceAndDetectSharing({ member, deviceHash: topDeviceHash, seenAccountCount, accountSwitches24h, ts });
        await emitAlert({
          group_id: member.group_id,
          member_id: member.member_id,
          alert_type: 'ACCOUNT_UNDETECTED',
          severity: 'warn',
          message: `成员 ${member.display_name} 客户端在线，但未能识别本机当前登录的 Google 账号，已暂停入库`
        });
        return sendJson(res, 200, { ok: true, accepted_buckets: 0, warning: 'ACCOUNT_UNDETECTED' });
      }

      const reportedHash = String(body.account_hash || '').toLowerCase();
      if (reportedHash !== member.allowed_account_hash.toLowerCase()) {
        await emitAlert({
          group_id: member.group_id,
          member_id: member.member_id,
          alert_type: 'ACCOUNT_MISMATCH',
          severity: 'critical',
          message: `成员 ${member.display_name} 尝试上报非白名单 Google 账号哈希，已拦截入库`,
          detail: { reported_prefix: reportedHash.slice(0, 10) }
        });
        return sendJson(res, 403, { error: 'ACCOUNT_HASH_MISMATCH' });
      }

      const upsertStmt = db.prepare(`
        INSERT INTO usage_buckets (
          group_id, member_id, device_hash, ts_bucket, model, thinking_tier, tier_source,
          input_tokens, output_tokens, thinking_tokens, cache_read_tokens, weighted_units, request_count, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(group_id, member_id, device_hash, ts_bucket, model, thinking_tier)
        DO UPDATE SET
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          thinking_tokens = excluded.thinking_tokens,
          cache_read_tokens = excluded.cache_read_tokens,
          weighted_units = excluded.weighted_units,
          request_count = excluded.request_count,
          tier_source = excluded.tier_source,
          updated_at = excluded.updated_at
        WHERE usage_buckets.ts_bucket >= (excluded.updated_at - 2592000)
          AND (
            excluded.request_count > usage_buckets.request_count
            OR (excluded.input_tokens + excluded.output_tokens + excluded.thinking_tokens)
               > (usage_buckets.input_tokens + usage_buckets.output_tokens + usage_buckets.thinking_tokens)
            OR (excluded.input_tokens + excluded.output_tokens + excluded.thinking_tokens
                = usage_buckets.input_tokens + usage_buckets.output_tokens + usage_buckets.thinking_tokens
                AND excluded.cache_read_tokens > usage_buckets.cache_read_tokens)
          )
      `);

      const billingStart = getGroupBillingStartAt(member.group_id);
      const billingStartBucket = Math.floor(billingStart / 300) * 300;
      let accepted = 0;
      let tierTamperSample = null;
      let impossibleSample = null;
      const v15CleanKey = `v15_ledger_clean_${member.member_id}_${topDeviceHash}`;
      const isV15OrNewer = compareSemver(clientVer, '1.5.0') >= 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (isV15OrNewer && buckets.length > 0) {
          const alreadyCleaned = db.prepare(`SELECT value FROM system_settings WHERE key = ?`).get(v15CleanKey);
          if (!alreadyCleaned || alreadyCleaned.value !== '1') {
            let minUploadTs = Infinity;
            for (const b of buckets) {
              const t = Math.floor(Number(b.ts_bucket || 0) / 300) * 300;
              if (t >= billingStartBucket && t < minUploadTs) minUploadTs = t;
            }
            if (Number.isFinite(minUploadTs)) {
              // v1.5.0 首次 30 天全量回填：清掉同设备旧版 v1.4.x 因 createdAtMs/旧档位产生的错位历史桶，确保零叠加翻倍
              db.prepare(`
                DELETE FROM usage_buckets
                WHERE group_id = ? AND member_id = ? AND device_hash = ? AND ts_bucket >= ?
              `).run(member.group_id, member.member_id, topDeviceHash, minUploadTs);
              db.prepare(`
                INSERT INTO system_settings (key, value, updated_at) VALUES (?, '1', ?)
                ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at
              `).run(v15CleanKey, ts);
            }
          }
        }

        db.prepare(`
          UPDATE members
          SET last_heartbeat_at = ?, last_client_version = ?, last_account_mode = 'family',
              last_seen_account_count = ?, last_account_switches_24h = ?
          WHERE member_id = ?
        `).run(ts, clientVer, seenAccountCount, accountSwitches24h, member.member_id);

        for (const b of buckets) {
          const rawTs = Number(b.ts_bucket);
          if (!Number.isFinite(rawTs) || rawTs <= 0 || rawTs > ts + 600) continue;
          const alignedBucket = Math.floor(rawTs / 300) * 300;
          if (alignedBucket < billingStartBucket) continue;

          const reportedTier = VALID_TIERS.has(b.thinking_tier) ? normalizeTier(b.thinking_tier) : 'unknown';
          const model = sanitizeIdent(canonicalizeCatalogModelId(b.model), 'unknown');
          const devHash = topDeviceHash !== 'unknown' ? topDeviceHash : sanitizeIdent(b.device_hash, 'default').slice(0, 32);
          const inTok = safeNonNegInt(b.input_tokens);
          const outTok = safeNonNegInt(b.output_tokens);
          const thinkTok = safeNonNegInt(b.thinking_tokens);
          const cacheTok = safeNonNegInt(b.cache_read_tokens);
          const reqCnt = Math.max(1, safeNonNegInt(b.request_count));
          const totTok = inTok + outTok + thinkTok;
          if (totTok + cacheTok === 0) continue;

          // 单桶物理上限熔断（防恶意伪造天文数字）
          if (totTok > 20_000_000 || reqCnt > 500) {
            if (!impossibleSample) impossibleSample = { model, totTok, reqCnt, alignedBucket };
            continue;
          }

          // 重度谎报轻度交叉反校验与强制纠正
          const tierChk = crossCheckTierAgainstSignals(reportedTier, model, thinkTok, reqCnt);
          const tier = tierChk.finalTier;
          if (tierChk.tampered && !tierTamperSample) {
            tierTamperSample = { model, reportedTier, correctedTier: tier, thinkTok, reqCnt };
          }

          const weighted = calcWeightedUnits(model, inTok, outTok, thinkTok, cacheTok);
          const info = upsertStmt.run(
            member.group_id,
            member.member_id,
            devHash,
            alignedBucket,
            model,
            tier,
            b.tier_source === 'estimated' ? 'estimated' : 'explicit',
            inTok,
            outTok,
            thinkTok,
            cacheTok,
            weighted,
            reqCnt,
            ts
          );
          if (info.changes > 0) accepted++;
        }
        db.exec('COMMIT');
      } catch (txErr) {
        try { db.exec('ROLLBACK'); } catch {}
        throw txErr;
      }

      if (impossibleSample) {
        await recordTamperEvent({
          group_id: member.group_id,
          member_id: member.member_id,
          display_name: member.display_name,
          device_hash: topDeviceHash,
          event_type: 'IMPOSSIBLE_VOLUME',
          summary: `成员 ${member.display_name} 单 5 分钟桶上报异常超高数值 (${impossibleSample.totTok.toLocaleString()} tok / ${impossibleSample.reqCnt} 次)，已熔断拒收！`,
          evidence: impossibleSample
        });
      }
      if (tierTamperSample) {
        await recordTamperEvent({
          group_id: member.group_id,
          member_id: member.member_id,
          display_name: member.display_name,
          device_hash: topDeviceHash,
          event_type: 'TIER_DOWNGRADE_TAMPER',
          summary: `成员 ${member.display_name} 疑似将重度思考 (${tierTamperSample.correctedTier}) 谎报为 ${tierTamperSample.reportedTier}（模型 ${tierTamperSample.model}，思考 ${tierTamperSample.thinkTok} tok），服务端已强制纠正并留证！`,
          evidence: tierTamperSample
        });
      }

      await trackDeviceAndDetectSharing({ member, deviceHash: topDeviceHash, seenAccountCount, accountSwitches24h, ts });
      if (body.official_quotas) {
        await recordMemberQuotaSnapshotAndCompare({ member, officialQuotas: body.official_quotas, ts });
        const isLeader = Number(member.is_trusted_quota_source || 0) === 1;
        await applyOfficialQuotaFromPlugin(member.group_id, body.official_quotas, ts, {
          source: isLeader ? 'leader' : 'shared_live'
        });
      }

      // 将全组预警计算从 ingest 热路径异步节流剥离，绝不阻塞客户端响应
      scheduleAsyncMuseEvaluation(member.group_id);

      return sendJson(res, 200, {
        ok: true,
        accepted_buckets: accepted,
        server_version: SERVER_VERSION,
        latest_client_version: LATEST_CLIENT_VERSION
      });
    }

    // 仅 /api/muse/* 只读监控口子允许 ?key= 直连，所有 /admin/* 强制走 Authorization: Bearer
    const isMuseReadPath = req.method === 'GET' && (
      url.pathname === '/api/muse/status' ||
      url.pathname === '/api/muse/brief' ||
      url.pathname === '/api/muse/leader-watch' ||
      url.pathname === '/api/muse/leader-watch.json'
    );
    const clientIp = resolveClientIp(req);

    if (!requireSuperAdmin(req, url, isMuseReadPath)) {
      if (!checkRateLimit(`authfail:${clientIp}`, 15, 60_000)) {
        return sendJson(res, 429, { error: 'TOO_MANY_AUTH_FAILURES' });
      }
      return sendJson(res, 401, { error: 'ADMIN_UNAUTHORIZED' });
    }

    if (req.method === 'POST' && url.pathname.startsWith('/admin/')) {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.includes('application/json')) {
        return sendJson(res, 415, { error: 'CONTENT_TYPE_JSON_REQUIRED' });
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/muse/status') {
      const groupId = sanitizeIdent(url.searchParams.get('group_id'), 'my-family');
      return sendJson(res, 200, buildMuseEvaluation(groupId));
    }

    if (req.method === 'GET' && url.pathname === '/api/muse/brief') {
      const groupId = sanitizeIdent(url.searchParams.get('group_id'), 'my-family');
      const ev = buildMuseEvaluation(groupId);
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(ev.notify_message + '\n');
    }

    if (req.method === 'GET' && (url.pathname === '/api/muse/leader-watch' || url.pathname === '/api/muse/leader-watch.json')) {
      const groupId = sanitizeIdent(url.searchParams.get('group_id'), 'my-family');
      const preview = url.searchParams.get('preview') === '1';
      const includeLeader = url.searchParams.get('include_leader') === '1';
      const rep = buildLeaderWatchReport(groupId, { preview, includeLeader });
      if (url.pathname.endsWith('.json') || url.searchParams.get('format') === 'json') {
        return sendJson(res, 200, rep);
      }
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(rep.message + '\n');
    }

    if (req.method === 'POST' && url.pathname === '/admin/rules') {
      const body = await readBody(req);
      const groupId = sanitizeIdent(body.group_id, 'my-family');
      const hookCheck = validateSafeWebhookUrl(body.webhook_url);
      if (!hookCheck.ok) {
        return sendJson(res, 400, { error: hookCheck.error });
      }
      const ts = nowSec();
      db.prepare(`
        INSERT INTO group_rules (
          group_id, max_member_5h_share_pct, max_member_7d_share_pct,
          max_member_5h_tokens, max_member_7d_tokens,
          min_group_5h_remaining_pct, min_group_weekly_remaining_pct,
          webhook_url, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(group_id) DO UPDATE SET
          max_member_5h_share_pct = excluded.max_member_5h_share_pct,
          max_member_7d_share_pct = excluded.max_member_7d_share_pct,
          max_member_5h_tokens = excluded.max_member_5h_tokens,
          max_member_7d_tokens = excluded.max_member_7d_tokens,
          min_group_5h_remaining_pct = excluded.min_group_5h_remaining_pct,
          min_group_weekly_remaining_pct = excluded.min_group_weekly_remaining_pct,
          webhook_url = excluded.webhook_url,
          updated_at = excluded.updated_at
      `).run(
        groupId,
        Math.max(0, Math.min(100, Number(body.max_member_5h_share_pct || 0))),
        Math.max(0, Math.min(100, Number(body.max_member_7d_share_pct || 0))),
        safeNonNegInt(body.max_member_5h_tokens),
        safeNonNegInt(body.max_member_7d_tokens),
        Math.max(0, Math.min(100, Number(body.min_group_5h_remaining_pct ?? 20))),
        Math.max(0, Math.min(100, Number(body.min_group_weekly_remaining_pct ?? 20))),
        hookCheck.value,
        ts
      );
      return sendJson(res, 200, { ok: true, rules: getGroupRules(groupId) });
    }

    if (req.method === 'POST' && url.pathname === '/admin/members') {
      const body = await readBody(req);
      const groupId = sanitizeIdent(body.group_id, 'my-family');
      const displayName = String(body.display_name || '').trim().slice(0, 40);
      const emailOrHash = String(body.email_or_hash || '').trim().toLowerCase();

      if (!displayName || !emailOrHash) {
        return sendJson(res, 400, { error: 'display_name 与 email_or_hash 必填' });
      }
      const isValidHash = /^[a-f0-9]{64}$/.test(emailOrHash);
      const isValidEmail = /^[a-z0-9._+-]{1,64}@[a-z0-9.-]{1,128}\.[a-z]{2,32}$/.test(emailOrHash);
      if (!isValidHash && !isValidEmail) {
        return sendJson(res, 400, { error: '请填写合法的 Google 邮箱或 64 位 SHA-256 哈希' });
      }

      const accountHash = isValidHash ? emailOrHash : sha256(emailOrHash);
      const rawMemberToken = 'rdr_' + crypto.randomBytes(24).toString('hex');
      const ts = nowSec();

      db.prepare(`
        INSERT OR IGNORE INTO groups (group_id, name, billing_start_at, created_at) VALUES (?, ?, ?, ?)
      `).run(groupId, groupId, DEFAULT_BILLING_START_AT, ts);

      // 同一家庭组内若该邮箱哈希已存在，则更新备注名、重新启用并轮换 Token，避免产生重复成员
      const existing = db.prepare(`
        SELECT member_id FROM members WHERE group_id = ? AND allowed_account_hash = ? ORDER BY active DESC, created_at DESC LIMIT 1
      `).get(groupId, accountHash);

      if (existing) {
        db.prepare(`
          UPDATE members SET display_name = ?, member_token_hash = ?, active = 1, allow_auto_claim = 1 WHERE member_id = ?
        `).run(displayName, sha256(rawMemberToken), existing.member_id);
        db.prepare(`DELETE FROM pending_enrollments WHERE account_hash = ?`).run(accountHash);
        return sendJson(res, 200, {
          member_id: existing.member_id,
          group_id: groupId,
          display_name: displayName,
          allowed_account_hash: accountHash,
          member_token: rawMemberToken,
          reused_existing: true
        });
      }

      const memberId = 'mem_' + crypto.randomBytes(8).toString('hex');
      db.prepare(`
        INSERT INTO members (member_id, group_id, display_name, member_token_hash, allowed_account_hash, allow_auto_claim, created_at)
        VALUES (?, ?, ?, ?, ?, 1, ?)
      `).run(memberId, groupId, displayName, sha256(rawMemberToken), accountHash, ts);
      db.prepare(`DELETE FROM pending_enrollments WHERE account_hash = ?`).run(accountHash);

      return sendJson(res, 201, {
        member_id: memberId,
        group_id: groupId,
        display_name: displayName,
        allowed_account_hash: accountHash,
        member_token: rawMemberToken
      });
    }

    if (req.method === 'POST' && url.pathname === '/admin/groups') {
      const body = await readBody(req);
      const groupId = sanitizeIdent(body.group_id, '');
      const name = String(body.name || groupId).trim().slice(0, 40);
      if (!groupId || groupId === 'unknown') {
        return sendJson(res, 400, { error: '家庭组 ID 仅支持字母、数字、短横线、下划线（如 family-2）' });
      }
      const ts = nowSec();
      const newCode = generateJoinCode(6);
      if (body.billing_start_at !== undefined) {
        const bStart = Math.floor(Number(body.billing_start_at));
        if (!Number.isFinite(bStart) || bStart < 1700000000 || bStart > ts + 365 * 86400) {
          return sendJson(res, 400, { error: 'billing_start_at 必须为合法 Unix 秒级时间戳' });
        }
        db.prepare(`
          INSERT INTO groups (group_id, name, billing_start_at, portal_join_code, created_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(group_id) DO UPDATE SET billing_start_at = excluded.billing_start_at
        `).run(groupId, name || groupId, bStart, newCode, ts);
        return sendJson(res, 200, { ok: true, group_id: groupId, billing_start_at: bStart });
      }
      if (body.rotate_join_code) {
        db.prepare(`
          INSERT INTO groups (group_id, name, billing_start_at, portal_join_code, created_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(group_id) DO UPDATE SET portal_join_code = excluded.portal_join_code
        `).run(groupId, name || groupId, DEFAULT_BILLING_START_AT, newCode, ts);
        return sendJson(res, 200, { ok: true, group_id: groupId, portal_join_code: newCode });
      }
      db.prepare(`
        INSERT INTO groups (group_id, name, billing_start_at, portal_join_code, created_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(group_id) DO UPDATE SET
          name = excluded.name,
          portal_join_code = COALESCE(NULLIF(groups.portal_join_code, ''), excluded.portal_join_code)
      `).run(groupId, name || groupId, DEFAULT_BILLING_START_AT, newCode, ts);
      return sendJson(res, 201, { ok: true, group_id: groupId, name: name || groupId, portal_join_code: ensureGroupJoinCode(groupId) });
    }

    if (req.method === 'POST' && url.pathname === '/admin/enrollments/approve') {
      const body = await readBody(req);
      const enrollId = Number(body.enrollment_id);
      const targetGroupId = sanitizeIdent(body.group_id, 'my-family');
      const displayName = String(body.display_name || '').trim().slice(0, 40);
      if (!Number.isFinite(enrollId) || !displayName) {
        return sendJson(res, 400, { error: 'enrollment_id 与 display_name 必填' });
      }
      const enr = db.prepare(`SELECT * FROM pending_enrollments WHERE id = ?`).get(enrollId);
      if (!enr) return sendJson(res, 404, { error: 'ENROLLMENT_NOT_FOUND' });

      const ts = nowSec();
      const rawMemberToken = 'rdr_' + crypto.randomBytes(24).toString('hex');
      const memberId = 'mem_' + crypto.randomBytes(8).toString('hex');

      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`INSERT OR IGNORE INTO groups (group_id, name, billing_start_at, created_at) VALUES (?, ?, ?, ?)`)
          .run(targetGroupId, targetGroupId, DEFAULT_BILLING_START_AT, ts);
        const dup = db.prepare(`SELECT member_id FROM members WHERE allowed_account_hash = ? LIMIT 1`).get(enr.account_hash);
        if (dup) {
          db.prepare(`UPDATE members SET group_id = ?, display_name = ?, active = 1, allow_auto_claim = 1 WHERE member_id = ?`)
            .run(targetGroupId, displayName, dup.member_id);
        } else {
          db.prepare(`
            INSERT INTO members (member_id, group_id, display_name, member_token_hash, allowed_account_hash, allow_auto_claim, created_at)
            VALUES (?, ?, ?, ?, ?, 1, ?)
          `).run(memberId, targetGroupId, displayName, sha256(rawMemberToken), enr.account_hash, ts);
        }
        db.prepare(`DELETE FROM pending_enrollments WHERE id = ?`).run(enrollId);
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        throw e;
      }
      return sendJson(res, 200, { ok: true, group_id: targetGroupId, display_name: displayName });
    }

    if (req.method === 'POST' && url.pathname === '/admin/enrollments/reject') {
      const body = await readBody(req);
      const enrollId = Number(body.enrollment_id);
      if (!Number.isFinite(enrollId)) return sendJson(res, 400, { error: 'enrollment_id 必填' });
      db.prepare(`DELETE FROM pending_enrollments WHERE id = ?`).run(enrollId);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/admin/members/move') {
      const body = await readBody(req);
      const memberId = String(body.member_id || '').trim();
      const targetGroupId = sanitizeIdent(body.target_group_id, '');
      if (!memberId || !targetGroupId || targetGroupId === 'unknown') {
        return sendJson(res, 400, { error: 'member_id 与 target_group_id 必填' });
      }
      const target = db.prepare(`SELECT * FROM members WHERE member_id = ?`).get(memberId);
      if (!target) return sendJson(res, 404, { error: 'MEMBER_NOT_FOUND' });

      const ts = nowSec();
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`INSERT OR IGNORE INTO groups (group_id, name, billing_start_at, created_at) VALUES (?, ?, ?, ?)`)
          .run(targetGroupId, targetGroupId, DEFAULT_BILLING_START_AT, ts);
        db.prepare(`UPDATE members SET group_id = ? WHERE member_id = ?`).run(targetGroupId, memberId);
        db.prepare(`UPDATE member_device_tokens SET group_id = ? WHERE member_id = ?`).run(targetGroupId, memberId);
        db.prepare(`UPDATE OR IGNORE usage_buckets SET group_id = ? WHERE member_id = ?`).run(targetGroupId, memberId);
        db.prepare(`DELETE FROM usage_buckets WHERE member_id = ? AND group_id != ?`).run(memberId, targetGroupId);
        db.prepare(`UPDATE OR IGNORE member_devices SET group_id = ? WHERE member_id = ?`).run(targetGroupId, memberId);
        db.prepare(`DELETE FROM member_devices WHERE member_id = ? AND group_id != ?`).run(memberId, targetGroupId);
        db.prepare(`UPDATE OR IGNORE member_quota_snapshots SET group_id = ? WHERE member_id = ?`).run(targetGroupId, memberId);
        db.prepare(`DELETE FROM member_quota_snapshots WHERE member_id = ? AND group_id != ?`).run(memberId, targetGroupId);
        db.prepare(`UPDATE tamper_logs SET group_id = ? WHERE member_id = ?`).run(targetGroupId, memberId);
        db.prepare(`UPDATE alerts SET group_id = ? WHERE member_id = ?`).run(targetGroupId, memberId);
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        throw e;
      }
      return sendJson(res, 200, { ok: true, member_id: memberId, group_id: targetGroupId });
    }

    if (req.method === 'POST' && url.pathname === '/admin/members/delete') {
      const body = await readBody(req);
      const memberId = String(body.member_id || '').trim();
      const target = db.prepare(`SELECT * FROM members WHERE member_id = ?`).get(memberId);
      if (!target) return sendJson(res, 404, { error: 'MEMBER_NOT_FOUND' });

      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`DELETE FROM usage_buckets WHERE member_id = ?`).run(memberId);
        db.prepare(`DELETE FROM member_devices WHERE member_id = ?`).run(memberId);
        db.prepare(`DELETE FROM member_quota_snapshots WHERE member_id = ?`).run(memberId);
        db.prepare(`DELETE FROM tamper_logs WHERE member_id = ?`).run(memberId);
        db.prepare(`DELETE FROM alerts WHERE member_id = ?`).run(memberId);
        db.prepare(`DELETE FROM member_device_tokens WHERE member_id = ?`).run(memberId);
        db.prepare(`DELETE FROM members WHERE member_id = ?`).run(memberId);
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        throw e;
      }
      return sendJson(res, 200, { ok: true, deleted_member_id: memberId });
    }

    if (req.method === 'POST' && url.pathname === '/admin/settings') {
      const body = await readBody(req);
      const ts = nowSec();
      if (body.strict_whitelist_mode !== undefined) {
        const val = body.strict_whitelist_mode ? '1' : '0';
        db.prepare(`
          INSERT INTO system_settings (key, value, updated_at) VALUES ('strict_whitelist_mode', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(val, ts);
      }
      return sendJson(res, 200, { ok: true, strict_whitelist_mode: isStrictWhitelistMode() });
    }

    if (req.method === 'POST' && url.pathname === '/admin/members/toggle') {
      const body = await readBody(req);
      const memberId = String(body.member_id || '').trim();
      const target = db.prepare(`SELECT * FROM members WHERE member_id = ?`).get(memberId);
      if (!target) return sendJson(res, 404, { error: 'MEMBER_NOT_FOUND' });

      if (body.reset_portal_password) {
        db.prepare(`
          UPDATE members
          SET portal_password_hash = NULL, portal_registered_at = NULL,
              portal_session_ver = COALESCE(portal_session_ver, 1) + 1
          WHERE member_id = ? OR allowed_account_hash = ?
        `).run(memberId, target.allowed_account_hash);
        return sendJson(res, 200, { ok: true, member_id: memberId, portal_reset: true });
      }

      if (body.toggle_quota_trust) {
        const nextTrust = Number(target.is_trusted_quota_source || 0) === 1 ? 0 : 1;
        db.prepare(`UPDATE members SET is_trusted_quota_source = ? WHERE member_id = ?`).run(nextTrust, memberId);
        return sendJson(res, 200, { ok: true, member_id: memberId, is_trusted_quota_source: nextTrust });
      }

      if (body.allow_reclaim) {
        db.prepare(`
          UPDATE members
          SET allow_auto_claim = 1, active = 1,
              approved_devices = CASE WHEN last_heartbeat_at IS NOT NULL THEN MAX(COALESCE(approved_devices, 1), 2) ELSE COALESCE(approved_devices, 1) END
          WHERE member_id = ?
        `).run(memberId);
        return sendJson(res, 200, { ok: true, member_id: memberId, allow_auto_claim: 1 });
      }

      if (body.rotate_token) {
        const newToken = 'rdr_' + crypto.randomBytes(24).toString('hex');
        const newHash = sha256(newToken);
        db.prepare(`DELETE FROM member_device_tokens WHERE member_id = ?`).run(memberId);
        db.prepare(`UPDATE members SET member_token_hash = ?, active = 1, allow_auto_claim = 1 WHERE member_id = ?`)
          .run(newHash, memberId);
        db.prepare(`INSERT INTO member_device_tokens (token_hash, member_id, group_id, device_hash, created_at) VALUES (?, ?, ?, 'primary', ?)`).run(newHash, memberId, target.group_id, nowSec());
        return sendJson(res, 200, {
          ok: true,
          member_id: memberId,
          allowed_account_hash: target.allowed_account_hash,
          member_token: newToken
        });
      }

      const nextActive = target.active === 1 ? 0 : 1;
      db.prepare(`UPDATE members SET active = ?, portal_session_ver = COALESCE(portal_session_ver, 1) + 1 WHERE member_id = ?`).run(nextActive, memberId);
      return sendJson(res, 200, { ok: true, member_id: memberId, active: nextActive });
    }

    if (req.method === 'POST' && url.pathname === '/admin/alerts/resolve') {
      const body = await readBody(req);
      if (body.alert_id) {
        db.prepare(`UPDATE alerts SET resolved = 1 WHERE id = ?`).run(Number(body.alert_id));
      } else {
        const groupId = sanitizeIdent(body.group_id, 'my-family');
        db.prepare(`UPDATE alerts SET resolved = 1 WHERE group_id = ?`).run(groupId);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/admin/official-quota') {
      const body = await readBody(req);
      const groupId = sanitizeIdent(body.group_id, 'my-family');
      const poolType = body.pool_type === '5h' ? '5h' : 'weekly';
      const newPct = Number(body.remaining_pct);
      if (!Number.isFinite(newPct) || newPct < 0 || newPct > 100) {
        return sendJson(res, 400, { error: 'remaining_pct 必须为 0 到 100 之间的数字' });
      }
      const ts = nowSec();

      const cumRow = db.prepare(`
        SELECT
          COALESCE(SUM(input_tokens + MAX(output_tokens, thinking_tokens)), 0) AS total_tokens,
          ROUND(COALESCE(SUM(weighted_units), 0), 3) AS total_units
        FROM usage_buckets WHERE group_id = ?
      `).get(groupId);
      const currentCumulativeTokens = Number(cumRow.total_tokens || 0);
      const currentCumulativeUnits = Number(cumRow.total_units || 0);

      db.prepare(`
        INSERT OR IGNORE INTO groups (group_id, name, last_official_total_tokens, created_at)
        VALUES (?, ?, ?, ?)
      `).run(groupId, groupId, currentCumulativeTokens, ts);

      const prevCheck = db.prepare(`
        SELECT * FROM quota_checks WHERE group_id = ? AND pool_type = ? ORDER BY checked_at DESC LIMIT 1
      `).get(groupId, poolType);

      const baselineRows = db.prepare(`
        SELECT units_per_pct FROM quota_checks
        WHERE group_id = ? AND pool_type = ? AND units_per_pct IS NOT NULL AND units_per_pct > 0
          AND conservation_status IN ('normal', 'underreported')
        ORDER BY checked_at DESC LIMIT 10
      `).all(groupId, poolType);

      let baselineUnitsPerPct = null;
      if (baselineRows.length > 0) {
        const sorted = baselineRows.map(r => Number(r.units_per_pct)).sort((a, b) => a - b);
        baselineUnitsPerPct = Number(sorted[Math.floor(sorted.length / 2)].toFixed(3));
      }

      let deltaDropPct = null;
      let deltaTokens = 0;
      let deltaUnits = 0;
      let unitsPerPct = null;
      let conservationPct = null;
      let conservationStatus = 'baseline';

      if (prevCheck) {
        deltaDropPct = Number((prevCheck.remaining_pct - newPct).toFixed(2));
        deltaTokens = Math.max(0, currentCumulativeTokens - Number(prevCheck.group_cum_tokens || 0));
        deltaUnits = Number(Math.max(0, currentCumulativeUnits - Number(prevCheck.group_cum_units || 0)).toFixed(3));

        if (deltaDropPct < -5) {
          conservationStatus = 'reset';
        } else if (deltaDropPct >= 3 && deltaTokens < 1000) {
          conservationStatus = 'ghost_drain';
          conservationPct = 0;
          await emitAlert({
            group_id: groupId,
            alert_type: 'UNATTRIBUTED_DROP',
            severity: 'critical',
            message: `[${poolType === '5h' ? '5h池' : '周池'}] 官方额度掉电 ${deltaDropPct.toFixed(1)}%，但全员相加新增上报仅 ${deltaTokens} tokens！疑似有成员未安装守护进程或离线偷跑。`,
            detail: { pool_type: poolType, prev_pct: prevCheck.remaining_pct, new_pct: newPct, deltaTokens, deltaUnits }
          });
        } else if (deltaDropPct >= 0.5) {
          unitsPerPct = Number((deltaUnits / deltaDropPct).toFixed(3));
          if (baselineUnitsPerPct && baselineUnitsPerPct > 0) {
            const expectedUnits = deltaDropPct * baselineUnitsPerPct;
            conservationPct = Number(Math.min(999, (deltaUnits / expectedUnits) * 100).toFixed(1));
            if (deltaDropPct >= 5 && conservationPct < 60) {
              conservationStatus = 'underreported';
              await emitAlert({
                group_id: groupId,
                alert_type: 'CONSERVATION_MISMATCH',
                severity: 'warn',
                message: `[${poolType === '5h' ? '5h池' : '周池'}] 守恒对账偏低：官方掉电 ${deltaDropPct.toFixed(1)}%，全员相加仅贡献 ${deltaUnits} 积分（守恒率 ${conservationPct}%），可能存在漏报设备。`,
                detail: { pool_type: poolType, deltaDropPct, deltaUnits, expectedUnits: Number(expectedUnits.toFixed(2)), conservationPct }
              });
            } else {
              conservationStatus = 'normal';
            }
          } else {
            conservationStatus = 'normal';
          }
        } else {
          conservationStatus = 'normal';
        }
      }

      db.prepare(`
        INSERT INTO quota_checks (
          group_id, pool_type, remaining_pct, group_cum_tokens, group_cum_units,
          delta_drop_pct, delta_tokens, delta_units, units_per_pct, conservation_pct, conservation_status, checked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        groupId, poolType, newPct, currentCumulativeTokens, currentCumulativeUnits,
        deltaDropPct, deltaTokens, deltaUnits, unitsPerPct, conservationPct, conservationStatus, ts
      );

      if (poolType === 'weekly') {
        db.prepare(`
          UPDATE groups
          SET last_official_remaining_pct = ?, last_official_checked_at = ?, last_official_total_tokens = ?
          WHERE group_id = ?
        `).run(newPct, ts, currentCumulativeTokens, groupId);
      }

      return sendJson(res, 200, {
        ok: true,
        group_id: groupId,
        pool_type: poolType,
        remaining_pct: newPct,
        delta_drop_pct: deltaDropPct,
        delta_tokens_since_last_check: deltaTokens,
        delta_units_since_last_check: deltaUnits,
        units_per_pct: unitsPerPct,
        baseline_units_per_pct: baselineUnitsPerPct,
        conservation_pct: conservationPct,
        conservation_status: conservationStatus
      });
    }

    if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/admin/system/self-update') {
      const reqFile = path.join(DATA_DIR, '.self-update-request.json');
      const statusFile = path.join(DATA_DIR, 'last-update-status.json');
      let lastStatus = null;
      try {
        if (fs.existsSync(statusFile)) lastStatus = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
      } catch {}
      if (req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          server_version: SERVER_VERSION,
          latest_client_version: LATEST_CLIENT_VERSION,
          pending: fs.existsSync(reqFile),
          last_status: lastStatus
        });
      }
      if (!checkRateLimit(`selfupdate:${clientIp}`, 3, 60_000)) {
        return sendJson(res, 429, { error: '触发过于频繁，请 1 分钟后再试' });
      }
      const ts = nowSec();
      fs.writeFileSync(reqFile, JSON.stringify({ requested_at: ts, server_version: SERVER_VERSION }, null, 2));
      return sendJson(res, 202, {
        ok: true,
        triggered: true,
        message: '已向宿主机发送 GitHub 热更新信号，约 5~15 秒内自动拉取最新代码并重启服务',
        last_status: lastStatus
      });
    }

    if (req.method === 'GET' && url.pathname === '/admin/dashboard') {
      const groupId = sanitizeIdent(url.searchParams.get('group_id'), 'my-family');
      const hours = Math.max(1, Math.min(87600, Number(url.searchParams.get('hours') || 168)));
      const tzOffsetMin = Math.max(-720, Math.min(840, Number(url.searchParams.get('tz_offset') ?? 480) || 480));
      return sendJson(res, 200, buildDashboardPayload({ groupId, hours, tzOffsetMin, isAdmin: true }));
    }

    if (req.method === 'GET' && url.pathname === '/admin/member-detail') {
      const groupId = sanitizeIdent(url.searchParams.get('group_id'), 'my-family');
      const memberId = String(url.searchParams.get('member_id') || '').trim();
      if (!memberId) return sendJson(res, 400, { error: 'member_id 必填' });
      const tzOffsetMin = Math.max(-720, Math.min(840, Number(url.searchParams.get('tz_offset') ?? 480) || 480));
      const detail = buildMemberDetailPayload({
        groupId,
        memberId,
        month: url.searchParams.get('month'),
        date: url.searchParams.get('date'),
        pool: url.searchParams.get('pool'),
        tzOffsetMin
      });
      if (!detail) return sendJson(res, 404, { error: 'MEMBER_NOT_FOUND' });
      return sendJson(res, 200, detail);
    }

    return sendJson(res, 404, { error: 'NOT_FOUND' });
  } catch (err) {
    if (err.statusCode) {
      return sendJson(res, err.statusCode, { error: err.message });
    }
    console.error(err);
    return sendJson(res, 500, { error: 'INTERNAL_ERROR' });
  }
});

server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.keepAliveTimeout = 5_000;

setInterval(() => {
  const ts = nowSec();
  const staleMembers = db.prepare(`
    SELECT * FROM members
    WHERE active = 1 AND (
      (last_heartbeat_at IS NULL AND created_at < ?)
      OR (last_heartbeat_at IS NOT NULL AND last_heartbeat_at < ?)
    )
  `).all(ts - HEARTBEAT_TIMEOUT_SEC, ts - HEARTBEAT_TIMEOUT_SEC);

  for (const m of staleMembers) {
    const reason = m.last_heartbeat_at === null
      ? `成员 ${m.display_name} 签发后从未上报心跳（疑似未安装守护进程）`
      : `成员 ${m.display_name} 已超过 ${Math.round((ts - m.last_heartbeat_at) / 60)} 分钟无心跳上报`;
    emitAlert({
      group_id: m.group_id,
      member_id: m.member_id,
      alert_type: 'HEARTBEAT_MISSING',
      severity: 'warn',
      message: reason
    });
  }
}, 5 * 60 * 1000).unref();

// 每 6 小时自动清理超期历史告警与对账记录，并执行 WAL 截断瘦身，避免磁盘持续膨胀
setInterval(() => {
  try {
    const ts = nowSec();
    db.prepare(`DELETE FROM alerts WHERE resolved = 1 AND created_at < ?`).run(ts - 90 * 86400);
    db.prepare(`DELETE FROM quota_checks WHERE checked_at < ?`).run(ts - 180 * 86400);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch (e) {
    console.error('[sqlite-maint]', e?.message || e);
  }
}, 6 * 3600 * 1000).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ agy-radar v${SERVER_VERSION} 服务端已启动：http://0.0.0.0:${PORT}/ (成员门户) | /admin (组长后台)`);
});
