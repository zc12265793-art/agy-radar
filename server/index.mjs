import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PORT = Number(process.env.PORT || 8787);
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const DATA_DIR = process.env.DATA_DIR || './data';
const MIN_CLIENT_VERSION = process.env.MIN_CLIENT_VERSION || '1.4.0';
const HEARTBEAT_TIMEOUT_SEC = Number(process.env.HEARTBEAT_TIMEOUT_SEC || 3600);
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const MAX_BODY_BYTES = 1024 * 1024;

if (!ADMIN_KEY || ADMIN_KEY.length < 8) {
  console.error('❌ 启动失败：必须设置至少 8 位的环境变量 ADMIN_KEY');
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });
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
`);

const DEFAULT_BILLING_START_AT = 1798110000; // 2026-12-24 19:00:00 UTC+8
const TRUSTED_CLIENT_FINGERPRINTS = new Set([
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
  `ALTER TABLE members ADD COLUMN last_account_mode TEXT DEFAULT 'unknown'`,
  `ALTER TABLE members ADD COLUMN last_seen_account_count INTEGER DEFAULT 1`,
  `ALTER TABLE members ADD COLUMN last_account_switches_24h INTEGER DEFAULT 0`,
  `ALTER TABLE members ADD COLUMN allow_auto_claim INTEGER DEFAULT 1`,
  `ALTER TABLE members ADD COLUMN is_trusted_quota_source INTEGER DEFAULT 0`,
  `ALTER TABLE usage_buckets ADD COLUMN weighted_units REAL DEFAULT 0`,
  `ALTER TABLE member_quota_snapshots ADD COLUMN reset_5h_time TEXT`,
  `ALTER TABLE member_quota_snapshots ADD COLUMN reset_weekly_time TEXT`
]) {
  try { db.exec(sql); } catch {}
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
  CREATE INDEX IF NOT EXISTS idx_tamper_group_ts ON tamper_logs(group_id, created_at DESC);
`);

// 确保现有家庭组生效起始时间不早于最新默认起算点，并清理生效前的旧数据桶
db.prepare(`UPDATE groups SET billing_start_at = ? WHERE billing_start_at IS NULL OR billing_start_at < ?`).run(DEFAULT_BILLING_START_AT, DEFAULT_BILLING_START_AT);
db.exec(`
  DELETE FROM usage_buckets
  WHERE EXISTS (
    SELECT 1 FROM groups g
    WHERE g.group_id = usage_buckets.group_id
      AND g.billing_start_at IS NOT NULL
      AND usage_buckets.ts_bucket < g.billing_start_at
  )
`);

const sha256 = (str) => crypto.createHash('sha256').update(String(str)).digest('hex');
const nowSec = () => Math.floor(Date.now() / 1000);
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
  const s = String(raw || '').toLowerCase().trim();
  if (/claude|sonnet|opus|haiku|anthropic|gpt|codex|openai|(?:^|[-_:/\s])o[134](?:$|[-_:/\s])/.test(s)) {
    return 'Claude & GPT';
  }
  return 'Gemini';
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
  const grp = db.prepare(`SELECT official_5h_updated_at, official_pools_json FROM groups WHERE group_id = ?`).get(member.group_id);
  if (!grp || !grp.official_pools_json) return;

  let leaderPools = [];
  try { leaderPools = JSON.parse(grp.official_pools_json); } catch {}
  for (const item of normList) {
    const lp = leaderPools.find(x => x && x.pool_key === item.pool_key);
    if (!lp) continue;
    const lpUpdated = Number(lp.updated_at || grp.official_5h_updated_at || 0);
    if (!lpUpdated || (ts - lpUpdated) > 900) continue;

    // 跨重置周期瞬间（组员与组长 reset_time 不一致）自动跳过，避免正常重置误报
    const same5hCycle = !item.reset5 || !lp.reset_time || item.reset5 === lp.reset_time;
    const same7dCycle = !item.reset7 || !lp.weekly_reset_time || item.reset7 === lp.weekly_reset_time;
    const diff5 = (same5hCycle && item.r5 !== null && lp.remaining_pct !== null && lp.remaining_pct !== undefined)
      ? Math.abs(item.r5 - Number(lp.remaining_pct)) : 0;
    const diff7 = (same7dCycle && item.r7 !== null && lp.weekly_remaining_pct !== null && lp.weekly_remaining_pct !== undefined)
      ? Math.abs(item.r7 - Number(lp.weekly_remaining_pct)) : 0;

    if (diff5 >= 15 || diff7 >= 15) {
      await recordTamperEvent({
        group_id: member.group_id,
        member_id: member.member_id,
        display_name: member.display_name,
        device_hash: '',
        event_type: 'QUOTA_MISMATCH_WITH_LEADER',
        severity: 'warn',
        summary: `成员 ${member.display_name} 上报的 [${item.pool_key}] 余量 (5h:${item.r5 ?? '-'}% / 周:${item.r7 ?? '-'}%) 与组长权威余量 (5h:${lp.remaining_pct ?? '-'}% / 周:${lp.weekly_remaining_pct ?? '-'}%) 偏差过大（疑似余量异常或登录了非本家庭组账号）`,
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

function classifyModelPool(model) {
  return normalizePoolKey(model);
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
    max_member_5h_share_pct: Number(r?.max_member_5h_share_pct || 0),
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

function buildMuseEvaluation(groupId) {
  const now = nowSec();
  const billingStart = getGroupBillingStartAt(groupId);
  const since5h = Math.max(now - 5 * 3600, billingStart);
  const since7d = Math.max(now - 168 * 3600, billingStart);
  const grp = db.prepare(`SELECT * FROM groups WHERE group_id = ?`).get(groupId) || {};
  const rules = getGroupRules(groupId);

  const rows = db.prepare(`
    SELECT
      m.member_id, m.display_name, m.active, m.last_heartbeat_at,
      COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.input_tokens + u.output_tokens + u.thinking_tokens ELSE 0 END), 0) AS tokens_5h,
      COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.input_tokens + u.output_tokens + u.thinking_tokens ELSE 0 END), 0) AS tokens_7d
    FROM members m
    LEFT JOIN usage_buckets u ON u.group_id = m.group_id AND m.member_id = u.member_id AND u.ts_bucket >= ?
    WHERE m.group_id = ? AND m.active = 1
    GROUP BY m.member_id
    ORDER BY tokens_7d DESC, tokens_5h DESC
  `).all(since5h, since7d, since7d, groupId);

  const total5h = rows.reduce((s, x) => s + Number(x.tokens_5h || 0), 0);
  const total7d = rows.reduce((s, x) => s + Number(x.tokens_7d || 0), 0);

  const members = rows.map(r => ({
    member_id: r.member_id,
    display_name: r.display_name,
    tokens_5h: Number(r.tokens_5h || 0),
    share_5h_pct: total5h > 0 ? Number((Number(r.tokens_5h || 0) / total5h * 100).toFixed(1)) : 0,
    tokens_7d: Number(r.tokens_7d || 0),
    share_7d_pct: total7d > 0 ? Number((Number(r.tokens_7d || 0) / total7d * 100).toFixed(1)) : 0
  }));

  const exceeded = [];
  const reasons = [];

  const rem5h = grp.official_5h_remaining_pct !== null && grp.official_5h_remaining_pct !== undefined
    ? Number(grp.official_5h_remaining_pct) : null;
  const remWk = grp.official_weekly_remaining_pct !== null && grp.official_weekly_remaining_pct !== undefined
    ? Number(grp.official_weekly_remaining_pct) : null;

  if (rem5h !== null && rules.min_group_5h_remaining_pct > 0 && rem5h <= rules.min_group_5h_remaining_pct) {
    reasons.push(`⚡ 家庭组 5h 额度池仅剩 ${rem5h}%（低于预警线 ${rules.min_group_5h_remaining_pct}%）`);
  }
  if (remWk !== null && rules.min_group_weekly_remaining_pct > 0 && remWk <= rules.min_group_weekly_remaining_pct) {
    reasons.push(`📅 家庭组周额度池仅剩 ${remWk}%（低于预警线 ${rules.min_group_weekly_remaining_pct}%）`);
  }

  for (const m of members) {
    const hits = [];
    if (rules.max_member_5h_tokens > 0 && m.tokens_5h >= rules.max_member_5h_tokens) {
      hits.push(`5h 消耗 ${m.tokens_5h.toLocaleString()} tokens（超限 ${rules.max_member_5h_tokens.toLocaleString()}）`);
    }
    if (rules.max_member_7d_tokens > 0 && m.tokens_7d >= rules.max_member_7d_tokens) {
      hits.push(`周消耗 ${m.tokens_7d.toLocaleString()} tokens（超限 ${rules.max_member_7d_tokens.toLocaleString()}）`);
    }
    if (rules.max_member_5h_share_pct > 0 && members.length >= 2 && total5h > 50000 && m.share_5h_pct >= rules.max_member_5h_share_pct) {
      hits.push(`5h 占比 ${m.share_5h_pct}%（超限 ${rules.max_member_5h_share_pct}%）`);
    }
    if (rules.max_member_7d_share_pct > 0 && members.length >= 2 && total7d > 200000 && m.share_7d_pct >= rules.max_member_7d_share_pct) {
      hits.push(`周占比 ${m.share_7d_pct}%（超限 ${rules.max_member_7d_share_pct}%）`);
    }
    if (hits.length > 0) {
      exceeded.push({ member_id: m.member_id, display_name: m.display_name, hits });
      reasons.push(`👤 ${m.display_name}：${hits.join('；')}`);
    }
  }

  const extraPools = [];
  if (grp.official_pools_json) {
    try {
      const parsed = JSON.parse(grp.official_pools_json);
      if (Array.isArray(parsed)) extraPools.push(...parsed);
    } catch {}
  }

  const poolTokRows = db.prepare(`
    SELECT member_id, model,
      SUM(CASE WHEN ts_bucket >= ? THEN input_tokens + output_tokens + thinking_tokens ELSE 0 END) AS tok_5h,
      SUM(input_tokens + output_tokens + thinking_tokens) AS tok_7d
    FROM usage_buckets
    WHERE group_id = ? AND ts_bucket >= ?
    GROUP BY member_id, model
  `).all(since5h, groupId, since7d);

  const memberPoolsMap = {};
  const groupPoolsMap = { Gemini: { tokens_5h: 0, tokens_7d: 0 }, 'Claude & GPT': { tokens_5h: 0, tokens_7d: 0 } };
  for (const r of poolTokRows) {
    const pk = classifyModelPool(r.model);
    if (!groupPoolsMap[pk]) groupPoolsMap[pk] = { tokens_5h: 0, tokens_7d: 0 };
    groupPoolsMap[pk].tokens_5h += Number(r.tok_5h || 0);
    groupPoolsMap[pk].tokens_7d += Number(r.tok_7d || 0);
    if (!memberPoolsMap[r.member_id]) memberPoolsMap[r.member_id] = {};
    if (!memberPoolsMap[r.member_id][pk]) memberPoolsMap[r.member_id][pk] = { tokens_5h: 0, tokens_7d: 0 };
    memberPoolsMap[r.member_id][pk].tokens_5h += Number(r.tok_5h || 0);
    memberPoolsMap[r.member_id][pk].tokens_7d += Number(r.tok_7d || 0);
  }

  const membersWithPools = members.map(m => ({
    ...m,
    pools: {
      Gemini: memberPoolsMap[m.member_id]?.Gemini || { tokens_5h: 0, tokens_7d: 0 },
      'Claude & GPT': memberPoolsMap[m.member_id]?.['Claude & GPT'] || { tokens_5h: 0, tokens_7d: 0 }
    }
  }));

  const officialPoolsOut = extraPools.length ? extraPools : [
    { pool_key: 'Gemini', remaining_pct: rem5h, reset_time: grp.official_5h_reset_time || null, weekly_remaining_pct: remWk, weekly_reset_time: grp.official_weekly_reset_time || null }
  ];

  for (const p of officialPoolsOut) {
    const r5 = p.remaining_pct !== null && p.remaining_pct !== undefined ? Number(p.remaining_pct) : null;
    const r7 = p.weekly_remaining_pct !== null && p.weekly_remaining_pct !== undefined ? Number(p.weekly_remaining_pct) : null;
    if (p.pool_key !== 'Gemini') {
      if (r5 !== null && rules.min_group_5h_remaining_pct > 0 && r5 <= rules.min_group_5h_remaining_pct) {
        reasons.push(`🟠 ${p.pool_key} 5h 池仅剩 ${r5}%（低于预警线 ${rules.min_group_5h_remaining_pct}%）`);
      }
      if (r7 !== null && rules.min_group_weekly_remaining_pct > 0 && r7 <= rules.min_group_weekly_remaining_pct) {
        reasons.push(`🟠 ${p.pool_key} 周池仅剩 ${r7}%（低于预警线 ${rules.min_group_weekly_remaining_pct}%）`);
      }
    }
  }

  const recentTampers = db.prepare(`
    SELECT display_name, event_type, summary FROM tamper_logs
    WHERE group_id = ? AND created_at >= ?
    ORDER BY created_at DESC LIMIT 5
  `).all(groupId, now - 24 * 3600);
  for (const t of recentTampers) {
    reasons.push(`🛡️ 防篡改告警 [${t.event_type}]：${t.summary}`);
  }

  const lines = [
    `STATUS: ${reasons.length > 0 ? 'ALERT' : 'OK'}`,
    `🛰️ 家庭组 [${groupId}] 额度播报`,
    ...officialPoolsOut.map(p => {
      const gt = groupPoolsMap[p.pool_key] || { tokens_5h: 0, tokens_7d: 0 };
      const r5 = p.remaining_pct !== null && p.remaining_pct !== undefined ? p.remaining_pct + '%' : '待同步';
      const r7 = p.weekly_remaining_pct !== null && p.weekly_remaining_pct !== undefined ? p.weekly_remaining_pct + '%' : '待同步';
      return `• ${p.pool_key} 池：5h 剩 ${r5} ｜ 周池剩 ${r7}（已上报 5h ${gt.tokens_5h.toLocaleString()} tok）`;
    }),
    ...membersWithPools.map(m =>
      `• 成员 ${m.display_name}：5h ${m.tokens_5h.toLocaleString()} tok (Gemini ${m.pools.Gemini.tokens_5h.toLocaleString()} / Claude ${m.pools['Claude & GPT'].tokens_5h.toLocaleString()}) ｜ 7d ${m.tokens_7d.toLocaleString()} tok`
    )
  ];
  if (reasons.length > 0) {
    lines.push('🚨 超标/预警：', ...reasons.map(x => `  - ${x}`));
  } else {
    lines.push('✅ 当前全员用量正常，未触发超标阈值。');
  }

  return {
    group_id: groupId,
    checked_at: now,
    status: reasons.length > 0 ? 'ALERT' : 'OK',
    should_notify: reasons.length > 0,
    official_pools: officialPoolsOut,
    family_pools: {
      pool_5h: { remaining_pct: rem5h, reset_time: grp.official_5h_reset_time || null, updated_at: grp.official_5h_updated_at || null, group_tokens_5h: total5h },
      pool_weekly: { remaining_pct: remWk, reset_time: grp.official_weekly_reset_time || null, updated_at: grp.official_weekly_updated_at || null, group_tokens_7d: total7d }
    },
    rules,
    members: membersWithPools,
    exceeded,
    reasons,
    notify_message: lines.join('\n')
  };
}

async function applyOfficialQuotaFromPlugin(groupId, officialQuotas, ts) {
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
        updated_at: ts
      };
      if (item.remaining_pct !== null || item.weekly_remaining_pct !== null) {
        merged.set(pk, item);
      }
    }
    cleanPools = [...merged.values()];
  }

  const gemPool = cleanPools.find(p => p.pool_key === 'Gemini');
  const p5 = officialQuotas.pool_5h;
  const pWk = officialQuotas.pool_weekly;
  const rem5h = gemPool ? gemPool.remaining_pct : (p5 && normalizePoolKey(p5.pool_name || 'Gemini') === 'Gemini' ? clampPct(p5.remaining_pct) : null);
  const reset5h = gemPool ? gemPool.reset_time : cleanIso(p5?.reset_time);
  const remWk = gemPool ? gemPool.weekly_remaining_pct : (pWk && normalizePoolKey(pWk.pool_name || 'Gemini') === 'Gemini' ? clampPct(pWk.remaining_pct) : null);
  const resetWk = gemPool ? gemPool.weekly_reset_time : cleanIso(pWk?.reset_time);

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
  if (cleanPools.length > 0) {
    db.prepare(`UPDATE groups SET official_pools_json = ?, official_5h_updated_at = COALESCE(?, official_5h_updated_at) WHERE group_id = ?`).run(JSON.stringify(cleanPools), ts, groupId);
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff'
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

    if (recentDevices.length >= 2) {
      await emitAlert({
        group_id: member.group_id,
        member_id: member.member_id,
        alert_type: 'MULTI_DEVICE_SHARING',
        severity: 'warn',
        message: `成员 ${member.display_name} 近 24 小时在 ${recentDevices.length} 台不同设备上活跃（疑似多设备共号）`,
        detail: { device_count: recentDevices.length, devices: recentDevices.map(d => d.device_hash.slice(0, 8)) }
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  try {
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, min_client_version: MIN_CLIENT_VERSION });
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
        if (Number(matched.allow_auto_claim || 0) === 1) {
          const rawMemberToken = 'rdr_' + crypto.randomBytes(24).toString('hex');
          db.exec('BEGIN IMMEDIATE');
          try {
            const changed = db.prepare(`
              UPDATE members
              SET member_token_hash = ?, allow_auto_claim = 0, last_client_version = ?, last_heartbeat_at = COALESCE(last_heartbeat_at, ?)
              WHERE member_id = ? AND allow_auto_claim = 1
            `).run(sha256(rawMemberToken), clientVer, ts, matched.member_id);
            db.prepare(`DELETE FROM pending_enrollments WHERE account_hash = ?`).run(accountHash);
            db.exec('COMMIT');
            if (!changed.changes) {
              return sendJson(res, 200, { status: 'already_claimed', message: '该邮箱已被认领锁定，如需换机请联系组长点击「允许重领」' });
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

    if (req.method === 'GET' && url.pathname === '/admin') {
      const htmlPath = path.join(import.meta.dirname, 'admin-ui.html');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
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

      const member = db.prepare(`
        SELECT * FROM members WHERE member_token_hash = ? AND active = 1
      `).get(sha256(rawToken));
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
      const topDeviceHash = sanitizeIdent(body.device_hash || (buckets[0] && buckets[0].device_hash), 'unknown').slice(0, 32);
      const seenAccountCount = Math.max(1, safeNonNegInt(body.seen_account_count_24h || 1));
      const accountSwitches24h = safeNonNegInt(body.account_switches_24h || 0);

      if (buckets.length > 2000) {
        return sendJson(res, 400, { error: 'TOO_MANY_BUCKETS_MAX_2000' });
      }

      // 所有模式统一强制执行代码指纹 + 全载荷 HMAC 完整性验签，未通过直接 403 拒收并留证
      const integRes = await verifyClientIntegrity({ member, rawToken, body, clientVer, deviceHash: topDeviceHash, ts });
      if (integRes.reject) {
        return sendJson(res, 403, { error: 'INTEGRITY_CHECK_FAILED', reason: integRes.reason });
      }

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
        WHERE usage_buckets.ts_bucket >= (excluded.updated_at - 86400)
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
      db.exec('BEGIN IMMEDIATE');
      try {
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
          const model = sanitizeIdent(b.model, 'unknown');
          const devHash = sanitizeIdent(b.device_hash || topDeviceHash, 'default').slice(0, 32);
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
        // 1. 所有合法成员上报的官方余量均写入快照并与组长做交叉比对
        await recordMemberQuotaSnapshotAndCompare({ member, officialQuotas: body.official_quotas, ts });
        // 2. 仅组长授信设备权威覆盖家庭组顶部主余量
        if (Number(member.is_trusted_quota_source || 0) === 1) {
          await applyOfficialQuotaFromPlugin(member.group_id, body.official_quotas, ts);
        }
      }

      // 将全组预警计算从 ingest 热路径异步节流剥离，绝不阻塞客户端响应
      scheduleAsyncMuseEvaluation(member.group_id);

      return sendJson(res, 200, { ok: true, accepted_buckets: accepted });
    }

    // 仅 /api/muse/* 只读监控口子允许 ?key= 直连，所有 /admin/* 强制走 Authorization: Bearer
    const isMuseReadPath = req.method === 'GET' && (url.pathname === '/api/muse/status' || url.pathname === '/api/muse/brief');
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
      db.prepare(`
        INSERT INTO groups (group_id, name, billing_start_at, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(group_id) DO UPDATE SET name = excluded.name
      `).run(groupId, name || groupId, DEFAULT_BILLING_START_AT, ts);
      return sendJson(res, 201, { ok: true, group_id: groupId, name: name || groupId });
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

      if (body.toggle_quota_trust) {
        const nextTrust = Number(target.is_trusted_quota_source || 0) === 1 ? 0 : 1;
        db.prepare(`UPDATE members SET is_trusted_quota_source = ? WHERE member_id = ?`).run(nextTrust, memberId);
        return sendJson(res, 200, { ok: true, member_id: memberId, is_trusted_quota_source: nextTrust });
      }

      if (body.allow_reclaim) {
        db.prepare(`UPDATE members SET allow_auto_claim = 1, active = 1 WHERE member_id = ?`).run(memberId);
        return sendJson(res, 200, { ok: true, member_id: memberId, allow_auto_claim: 1 });
      }

      if (body.rotate_token) {
        const newToken = 'rdr_' + crypto.randomBytes(24).toString('hex');
        db.prepare(`UPDATE members SET member_token_hash = ?, active = 1, allow_auto_claim = 1 WHERE member_id = ?`)
          .run(sha256(newToken), memberId);
        return sendJson(res, 200, {
          ok: true,
          member_id: memberId,
          allowed_account_hash: target.allowed_account_hash,
          member_token: newToken
        });
      }

      const nextActive = target.active === 1 ? 0 : 1;
      db.prepare(`UPDATE members SET active = ? WHERE member_id = ?`).run(nextActive, memberId);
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
          COALESCE(SUM(input_tokens + output_tokens + thinking_tokens), 0) AS total_tokens,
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

    if (req.method === 'GET' && url.pathname === '/admin/dashboard') {
      const groupId = sanitizeIdent(url.searchParams.get('group_id'), 'my-family');
      const hours = Math.max(1, Math.min(87600, Number(url.searchParams.get('hours') || 168)));
      const now = nowSec();
      const billingStart = getGroupBillingStartAt(groupId);
      const since = Math.max(now - hours * 3600, billingStart);
      const since5h = Math.max(now - 5 * 3600, billingStart);
      const since7d = Math.max(now - 168 * 3600, billingStart);
      const since24h = now - 24 * 3600;

      const groupInfo = db.prepare(`SELECT * FROM groups WHERE group_id = ?`).get(groupId) || null;

      const rawLeaderboard = db.prepare(`
        SELECT
          m.member_id,
          m.display_name,
          m.active,
          m.allow_auto_claim,
          m.is_trusted_quota_source,
          m.allowed_account_hash,
          m.last_heartbeat_at,
          m.last_client_version,
          m.last_account_mode,
          m.last_seen_account_count,
          m.last_account_switches_24h,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.input_tokens + u.output_tokens + u.thinking_tokens ELSE 0 END), 0) AS total_tokens,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.thinking_tokens ELSE 0 END), 0) AS thinking_tokens,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.cache_read_tokens ELSE 0 END), 0) AS cache_read_tokens,
          ROUND(COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.weighted_units ELSE 0 END), 0), 2) AS weighted_units,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? AND u.thinking_tier = 'xhigh' THEN u.request_count ELSE 0 END), 0) AS xhigh_reqs,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? AND u.thinking_tier IN ('high', 'heavy') THEN u.request_count ELSE 0 END), 0) AS high_reqs,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? AND u.thinking_tier = 'medium' THEN u.request_count ELSE 0 END), 0) AS medium_reqs,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? AND u.thinking_tier IN ('low', 'light') THEN u.request_count ELSE 0 END), 0) AS low_reqs,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? AND u.thinking_tier IN ('none', 'unknown') THEN u.request_count ELSE 0 END), 0) AS none_reqs,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.request_count ELSE 0 END), 0) AS total_reqs,
          ROUND(COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.weighted_units ELSE 0 END), 0), 2) AS units_5h,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.input_tokens + u.output_tokens + u.thinking_tokens ELSE 0 END), 0) AS tokens_5h,
          ROUND(COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.weighted_units ELSE 0 END), 0), 2) AS units_7d,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.input_tokens + u.output_tokens + u.thinking_tokens ELSE 0 END), 0) AS tokens_7d
        FROM members m
        LEFT JOIN usage_buckets u
          ON u.group_id = m.group_id AND m.member_id = u.member_id AND u.ts_bucket >= ?
        WHERE m.group_id = ?
        GROUP BY m.member_id
        ORDER BY m.active DESC, units_7d DESC, units_5h DESC, total_tokens DESC
      `).all(
        since, since, since, since, since, since, since, since, since, since,
        since5h, since5h, since7d, since7d,
        Math.min(since, since7d), groupId
      );

      const devCountMap = new Map();
      for (const r of db.prepare(`
        SELECT member_id, COUNT(DISTINCT device_hash) AS cnt
        FROM member_devices
        WHERE group_id = ? AND last_seen_at >= ?
        GROUP BY member_id
      `).all(groupId, since24h)) {
        devCountMap.set(r.member_id, Number(r.cnt || 0));
      }

      const sharedHostMap = new Map();
      for (const r of db.prepare(`
        SELECT md.member_id, COUNT(DISTINCT md2.member_id) AS peers
        FROM member_devices md
        JOIN member_devices md2
          ON md.group_id = md2.group_id AND md.device_hash = md2.device_hash
          AND md.member_id != md2.member_id AND md2.last_seen_at >= ?
        WHERE md.group_id = ? AND md.last_seen_at >= ?
        GROUP BY md.member_id
      `).all(since7d, groupId, since7d)) {
        sharedHostMap.set(r.member_id, Number(r.peers || 0));
      }

      const totalUnits5h = rawLeaderboard.reduce((s, m) => s + Number(m.units_5h || 0), 0);
      const totalTokens5h = rawLeaderboard.reduce((s, m) => s + Number(m.tokens_5h || 0), 0);
      const totalUnits7d = rawLeaderboard.reduce((s, m) => s + Number(m.units_7d || 0), 0);
      const totalTokens7d = rawLeaderboard.reduce((s, m) => s + Number(m.tokens_7d || 0), 0);
      const totalUnitsWin = rawLeaderboard.reduce((s, m) => s + Number(m.weighted_units || 0), 0);
      const totalTokensWin = rawLeaderboard.reduce((s, m) => s + Number(m.total_tokens || 0), 0);

      const quotaHistory = db.prepare(`
        SELECT * FROM quota_checks WHERE group_id = ? ORDER BY checked_at DESC LIMIT 10
      `).all(groupId);

      const latestWeekly = quotaHistory.find(q => q.pool_type === 'weekly') || null;
      const latest5h = quotaHistory.find(q => q.pool_type === '5h') || null;

      const cumUnitsRow = db.prepare(`
        SELECT ROUND(COALESCE(SUM(weighted_units), 0), 3) AS total_units FROM usage_buckets WHERE group_id = ?
      `).get(groupId);
      const cumUnitsAll = Number(cumUnitsRow.total_units || 0);

      const est5h = getPoolEstimate(groupId, '5h', latest5h, cumUnitsAll);
      const estWeekly = getPoolEstimate(groupId, 'weekly', latestWeekly, cumUnitsAll);

      // 优先使用插件从反重力 Language Server 自动同步上来的官方真实剩余 %
      if (groupInfo && groupInfo.official_5h_remaining_pct !== null && groupInfo.official_5h_remaining_pct !== undefined) {
        const pluginTs = Number(groupInfo.official_5h_updated_at || 0);
        if (!est5h.checked_at || pluginTs >= est5h.checked_at) {
          const rem = Number(groupInfo.official_5h_remaining_pct);
          est5h.remaining_pct = rem;
          est5h.estimated_remaining_pct = rem;
          est5h.used_pct = Number((100 - rem).toFixed(1));
          est5h.checked_at = pluginTs;
          est5h.reset_time = groupInfo.official_5h_reset_time || null;
          est5h.source = 'plugin_live';
        }
      }
      if (groupInfo && groupInfo.official_weekly_remaining_pct !== null && groupInfo.official_weekly_remaining_pct !== undefined) {
        const pluginTs = Number(groupInfo.official_weekly_updated_at || 0);
        if (!estWeekly.checked_at || pluginTs >= estWeekly.checked_at) {
          const rem = Number(groupInfo.official_weekly_remaining_pct);
          estWeekly.remaining_pct = rem;
          estWeekly.estimated_remaining_pct = rem;
          estWeekly.used_pct = Number((100 - rem).toFixed(1));
          estWeekly.checked_at = pluginTs;
          estWeekly.reset_time = groupInfo.official_weekly_reset_time || null;
          estWeekly.source = 'plugin_live';
        }
      }

      let officialPools = [];
      if (groupInfo && groupInfo.official_pools_json) {
        try { officialPools = JSON.parse(groupInfo.official_pools_json); } catch {}
      }
      if (!officialPools.length) {
        officialPools = [{
          pool_key: 'Gemini',
          remaining_pct: est5h.remaining_pct,
          reset_time: est5h.reset_time || null,
          weekly_remaining_pct: estWeekly.remaining_pct,
          weekly_reset_time: estWeekly.reset_time || null
        }];
      }

      // 按模型归属分别统计每个成员在各额度池（Gemini / Claude & GPT）的 5h 与 7d 真实 Tokens
      const poolBucketRows = db.prepare(`
        SELECT member_id, model,
          SUM(CASE WHEN ts_bucket >= ? THEN input_tokens + output_tokens + thinking_tokens ELSE 0 END) AS tok_5h,
          SUM(input_tokens + output_tokens + thinking_tokens) AS tok_7d
        FROM usage_buckets
        WHERE group_id = ? AND ts_bucket >= ?
        GROUP BY member_id, model
      `).all(since5h, groupId, since7d);

      const groupPoolTotals = {};
      const memberPoolTotals = {};
      for (const p of officialPools) {
        groupPoolTotals[p.pool_key] = { tokens_5h: 0, tokens_7d: 0 };
      }
      for (const r of poolBucketRows) {
        const pk = classifyModelPool(r.model);
        if (!groupPoolTotals[pk]) groupPoolTotals[pk] = { tokens_5h: 0, tokens_7d: 0 };
        const t5 = Number(r.tok_5h || 0);
        const t7 = Number(r.tok_7d || 0);
        groupPoolTotals[pk].tokens_5h += t5;
        groupPoolTotals[pk].tokens_7d += t7;
        if (!memberPoolTotals[r.member_id]) memberPoolTotals[r.member_id] = {};
        if (!memberPoolTotals[r.member_id][pk]) memberPoolTotals[r.member_id][pk] = { tokens_5h: 0, tokens_7d: 0 };
        memberPoolTotals[r.member_id][pk].tokens_5h += t5;
        memberPoolTotals[r.member_id][pk].tokens_7d += t7;
      }

      // 查询近 30 分钟内普通成员上报的官方余量快照（补齐 group_id 联合匹配防止调组串算）
      const peerSnapRows = db.prepare(`
        SELECT s.pool_key, s.remaining_5h_pct, s.remaining_weekly_pct, s.reported_at, m.display_name, m.is_trusted_quota_source
        FROM member_quota_snapshots s
        JOIN members m ON m.member_id = s.member_id AND m.group_id = s.group_id
        WHERE s.group_id = ? AND s.reported_at >= ? AND m.active = 1
      `).all(groupId, now - 1800);

      const enrichedOfficialPools = officialPools.map(p => {
        const tot = groupPoolTotals[p.pool_key] || { tokens_5h: 0, tokens_7d: 0 };
        const rem5 = p.remaining_pct !== null && p.remaining_pct !== undefined ? Number(p.remaining_pct) : null;
        const rem7 = p.weekly_remaining_pct !== null && p.weekly_remaining_pct !== undefined ? Number(p.weekly_remaining_pct) : null;
        const used5 = rem5 !== null ? Number((100 - rem5).toFixed(1)) : null;
        const used7 = rem7 !== null ? Number((100 - rem7).toFixed(1)) : null;

        const nonLeaderSnaps = peerSnapRows.filter(r => r.pool_key === p.pool_key && Number(r.is_trusted_quota_source || 0) === 0);
        const peerRef5h = computeMedian(nonLeaderSnaps.map(r => r.remaining_5h_pct !== null ? Number(r.remaining_5h_pct) : NaN));
        const peerRef7d = computeMedian(nonLeaderSnaps.map(r => r.remaining_weekly_pct !== null ? Number(r.remaining_weekly_pct) : NaN));
        const leaderUpdatedAt = groupInfo?.official_5h_updated_at || est5h.checked_at || null;
        const leaderStale = !leaderUpdatedAt || (now - Number(leaderUpdatedAt)) > 900;

        return {
          pool_key: p.pool_key,
          remaining_5h_pct: rem5,
          used_5h_pct: used5,
          reset_5h_time: p.reset_time || null,
          remaining_weekly_pct: rem7,
          used_weekly_pct: used7,
          reset_weekly_time: p.weekly_reset_time || null,
          reported_tokens_5h: tot.tokens_5h,
          reported_tokens_7d: tot.tokens_7d,
          has_unreported_drain: Boolean((used5 !== null && used5 >= 3 && tot.tokens_5h === 0) || (used7 !== null && used7 >= 3 && tot.tokens_7d === 0)),
          updated_at: leaderUpdatedAt,
          leader_stale: leaderStale,
          peer_sample_count: nonLeaderSnaps.length,
          peer_ref_5h_pct: peerRef5h,
          peer_ref_weekly_pct: peerRef7d
        };
      });

      const activeReportedMemberCount = rawLeaderboard.filter(m => m.active && m.last_heartbeat_at).length;

      const tamperCriticalMap = new Map();
      const tamperWarnMap = new Map();
      for (const r of db.prepare(`
        SELECT member_id,
          SUM(CASE WHEN severity = 'critical' THEN 1 ELSE 0 END) AS crit_cnt,
          SUM(CASE WHEN severity != 'critical' THEN 1 ELSE 0 END) AS warn_cnt
        FROM tamper_logs
        WHERE group_id = ? AND created_at >= ?
        GROUP BY member_id
      `).all(groupId, since7d)) {
        tamperCriticalMap.set(r.member_id, Number(r.crit_cnt || 0));
        tamperWarnMap.set(r.member_id, Number(r.warn_cnt || 0));
      }

      const leaderboard = rawLeaderboard.map(m => {
        const share5h = totalTokens5h > 0 ? Number((Number(m.tokens_5h || 0) / totalTokens5h * 100).toFixed(1)) : 0;
        const share7d = totalTokens7d > 0 ? Number((Number(m.tokens_7d || 0) / totalTokens7d * 100).toFixed(1)) : 0;
        const shareWin = totalTokensWin > 0 ? Number((Number(m.total_tokens || 0) / totalTokensWin * 100).toFixed(1)) : 0;

        const poolsUsage = {};
        for (const ep of enrichedOfficialPools) {
          const pk = ep.pool_key;
          const mt = (memberPoolTotals[m.member_id] && memberPoolTotals[m.member_id][pk]) || { tokens_5h: 0, tokens_7d: 0 };
          const gt = groupPoolTotals[pk] || { tokens_5h: 0, tokens_7d: 0 };
          const pShare5 = gt.tokens_5h > 0 ? Number((mt.tokens_5h / gt.tokens_5h * 100).toFixed(1)) : 0;
          const pShare7 = gt.tokens_7d > 0 ? Number((mt.tokens_7d / gt.tokens_7d * 100).toFixed(1)) : 0;
          poolsUsage[pk] = {
            tokens_5h: mt.tokens_5h,
            share_5h_pct: pShare5,
            est_pool_5h_used_pct: (ep.used_5h_pct !== null && mt.tokens_5h > 0) ? Number((ep.used_5h_pct * pShare5 / 100).toFixed(1)) : 0,
            tokens_7d: mt.tokens_7d,
            share_7d_pct: pShare7,
            est_pool_7d_used_pct: (ep.used_weekly_pct !== null && mt.tokens_7d > 0) ? Number((ep.used_weekly_pct * pShare7 / 100).toFixed(1)) : 0
          };
        }

        return {
          ...m,
          allowed_account_hash: undefined,
          account_hash_prefix: m.allowed_account_hash ? String(m.allowed_account_hash).slice(0, 8) : '',
          share_5h_pct: share5h,
          share_7d_pct: share7d,
          share_window_pct: shareWin,
          est_official_5h_used_pct: est5h.used_pct !== null ? Number((est5h.used_pct * share5h / 100).toFixed(1)) : null,
          est_official_7d_used_pct: estWeekly.used_pct !== null ? Number((estWeekly.used_pct * share7d / 100).toFixed(1)) : null,
          pools_usage: poolsUsage,
          active_devices_24h: devCountMap.get(m.member_id) || 0,
          shared_host_peers: sharedHostMap.get(m.member_id) || 0,
          tamper_count_7d: tamperCriticalMap.get(m.member_id) || 0,
          warn_count_7d: tamperWarnMap.get(m.member_id) || 0
        };
      });

      const byModelAndTier = db.prepare(`
        SELECT
          m.display_name,
          u.model,
          CASE u.thinking_tier
            WHEN 'light' THEN 'low'
            WHEN 'heavy' THEN 'high'
            ELSE u.thinking_tier
          END AS thinking_tier,
          SUM(u.request_count) AS requests,
          SUM(u.input_tokens) AS input_tokens,
          SUM(u.output_tokens) AS output_tokens,
          SUM(u.thinking_tokens) AS thinking_tokens,
          SUM(u.cache_read_tokens) AS cache_read_tokens,
          ROUND(SUM(u.weighted_units), 2) AS weighted_units
        FROM usage_buckets u
        JOIN members m ON m.member_id = u.member_id
        WHERE u.group_id = ? AND u.ts_bucket >= ?
        GROUP BY m.member_id, u.model, thinking_tier
        ORDER BY SUM(u.weighted_units) DESC
      `).all(groupId, since);

      const activeAlerts = db.prepare(`
        SELECT * FROM alerts WHERE group_id = ? AND resolved = 0 ORDER BY created_at DESC LIMIT 50
      `).all(groupId);

      const allGroups = db.prepare(`
        SELECT g.group_id, g.name, g.billing_start_at,
          (SELECT COUNT(*) FROM members m WHERE m.group_id = g.group_id AND m.active = 1) AS active_members
        FROM groups g
        ORDER BY g.created_at ASC
      `).all();
      const pendingEnrollments = db.prepare(`
        SELECT id, account_hash, masked_email, device_hash, client_version, first_seen_at, last_seen_at
        FROM pending_enrollments
        ORDER BY last_seen_at DESC LIMIT 50
      `).all().map(e => ({
        ...e,
        account_hash_prefix: e.account_hash.slice(0, 8)
      }));

      const tamperLogs = db.prepare(`
        SELECT * FROM tamper_logs WHERE group_id = ? ORDER BY created_at DESC LIMIT 50
      `).all(groupId);

      return sendJson(res, 200, {
        group_id: groupId,
        window_hours: hours,
        strict_whitelist_mode: isStrictWhitelistMode(),
        group_info: groupInfo,
        all_groups: allGroups,
        pending_enrollments: pendingEnrollments,
        tamper_logs: tamperLogs,
        rules: getGroupRules(groupId),
        family_pools: {
          active_reported_members: activeReportedMemberCount,
          pool_5h: {
            ...est5h,
            group_units_5h: Number(totalUnits5h.toFixed(2)),
            group_tokens_5h: totalTokens5h
          },
          pool_weekly: {
            ...estWeekly,
            group_units_7d: Number(totalUnits7d.toFixed(2)),
            group_tokens_7d: totalTokens7d
          },
          official_pools: enrichedOfficialPools
        },
        pool_summary: {
          total_units_5h: Number(totalUnits5h.toFixed(2)),
          total_tokens_5h: totalTokens5h,
          total_units_7d: Number(totalUnits7d.toFixed(2)),
          total_tokens_7d: totalTokens7d,
          total_units_window: Number(totalUnitsWin.toFixed(2)),
          total_tokens_window: totalTokensWin
        },
        reconciliation: {
          latest_weekly: latestWeekly,
          latest_5h: latest5h,
          history: quotaHistory
        },
        leaderboard,
        breakdown: byModelAndTier,
        alerts: activeAlerts
      });
    }

    if (req.method === 'GET' && url.pathname === '/admin/member-detail') {
      const groupId = sanitizeIdent(url.searchParams.get('group_id'), 'my-family');
      const memberId = String(url.searchParams.get('member_id') || '').trim();
      if (!memberId) return sendJson(res, 400, { error: 'member_id 必填' });

      const member = db.prepare(`SELECT * FROM members WHERE group_id = ? AND member_id = ?`).get(groupId, memberId);
      if (!member) return sendJson(res, 404, { error: 'MEMBER_NOT_FOUND' });

      const now = nowSec();
      const billingStart = getGroupBillingStartAt(groupId);
      const poolFilterRaw = String(url.searchParams.get('pool') || 'all').trim();
      const poolFilter = (poolFilterRaw === 'Gemini' || poolFilterRaw === 'Claude & GPT') ? poolFilterRaw : 'all';
      const matchPool = (modelName) => poolFilter === 'all' || classifyModelPool(modelName) === poolFilter;
      const tzOffsetMin = Math.max(-720, Math.min(840, Number(url.searchParams.get('tz_offset') ?? 480) || 480));
      const monthRange = parseMonthRange(url.searchParams.get('month'), tzOffsetMin, now);

      // 1. Monthly overview & daily series for this member (clamped by billingStart & optional pool filter)
      const monthRows = db.prepare(`
        SELECT ts_bucket, model, input_tokens, output_tokens, thinking_tokens, cache_read_tokens, weighted_units, request_count
        FROM usage_buckets
        WHERE group_id = ? AND member_id = ? AND ts_bucket >= ? AND ts_bucket < ?
      `).all(groupId, memberId, Math.max(monthRange.startSec, billingStart), monthRange.endSec)
        .filter(r => matchPool(r.model));

      const dayMap = new Map();
      for (let d = 1; d <= monthRange.daysInMonth; d++) {
        const key = `${monthRange.year}-${pad2(monthRange.monthNum)}-${pad2(d)}`;
        dayMap.set(key, {
          date: key,
          day: d,
          input_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          cache_read_tokens: 0,
          total_tokens: 0,
          weighted_units: 0,
          request_count: 0
        });
      }

      const monthSummary = {
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cache_read_tokens: 0,
        total_tokens: 0,
        weighted_units: 0,
        request_count: 0,
        active_days: 0
      };

      for (const r of monthRows) {
        const ds = localDateStrFromSec(r.ts_bucket, tzOffsetMin);
        const slot = dayMap.get(ds);
        const inT = Number(r.input_tokens || 0);
        const outT = Number(r.output_tokens || 0);
        const thT = Number(r.thinking_tokens || 0);
        const caT = Number(r.cache_read_tokens || 0);
        const totT = inT + outT + thT;
        const wu = Number(r.weighted_units || 0);
        const rc = Number(r.request_count || 0);
        if (slot) {
          slot.input_tokens += inT;
          slot.output_tokens += outT;
          slot.thinking_tokens += thT;
          slot.cache_read_tokens += caT;
          slot.total_tokens += totT;
          slot.weighted_units = Number((slot.weighted_units + wu).toFixed(2));
          slot.request_count += rc;
        }
        monthSummary.input_tokens += inT;
        monthSummary.output_tokens += outT;
        monthSummary.thinking_tokens += thT;
        monthSummary.cache_read_tokens += caT;
        monthSummary.total_tokens += totT;
        monthSummary.weighted_units = Number((monthSummary.weighted_units + wu).toFixed(2));
        monthSummary.request_count += rc;
      }

      const days = [...dayMap.values()];
      monthSummary.active_days = days.filter(d => d.total_tokens > 0).length;

      // Determine selected date: requested date, else latest active day in month, else today if in month else 1st
      const todayStr = localDateStrFromSec(now, tzOffsetMin);
      let reqDate = url.searchParams.get('date');
      if (!reqDate || !reqDate.startsWith(monthRange.month + '-')) {
        const activeDays = days.filter(d => d.total_tokens > 0);
        if (activeDays.length > 0) {
          reqDate = activeDays[activeDays.length - 1].date;
        } else if (todayStr.startsWith(monthRange.month + '-')) {
          reqDate = todayStr;
        } else {
          reqDate = `${monthRange.month}-01`;
        }
      }
      const dateRange = parseDateRange(reqDate, tzOffsetMin, now);

      // 2. Daily 5h slices + rolling 7d weekly window share ending at dateRange.endSec (clamped by billingStart)
      const isToday = dateRange.date === todayStr;
      const effectiveEnd = isToday ? Math.min(dateRange.endSec, now + 300) : dateRange.endSec;
      const weeklyStart = Math.max(effectiveEnd - 7 * 86400, billingStart);
      const dayEffectiveStart = Math.max(dateRange.startSec, billingStart);

      const dayGroupRows = db.prepare(`
        SELECT member_id, model, ts_bucket,
          (input_tokens + output_tokens + thinking_tokens) AS total_tokens,
          weighted_units
        FROM usage_buckets
        WHERE group_id = ? AND ts_bucket >= ? AND ts_bucket < ?
      `).all(groupId, dayEffectiveStart, dateRange.endSec)
        .filter(r => matchPool(r.model));

      const sliceDefs = [
        { label: '00:00-05:00', startH: 0, endH: 5 },
        { label: '05:00-10:00', startH: 5, endH: 10 },
        { label: '10:00-15:00', startH: 10, endH: 15 },
        { label: '15:00-20:00', startH: 15, endH: 20 },
        { label: '20:00-24:00', startH: 20, endH: 24 }
      ];
      const windows5h = sliceDefs.map(s => ({
        label: s.label,
        startSec: dateRange.startSec + s.startH * 3600,
        endSec: dateRange.startSec + s.endH * 3600,
        member_units: 0,
        member_tokens: 0,
        group_units: 0,
        group_tokens: 0,
        share_pct: 0
      }));

      let memberDayUnits = 0;
      let memberDayTokens = 0;
      let groupDayUnits = 0;
      let groupDayTokens = 0;

      for (const r of dayGroupRows) {
        const wu = Number(r.weighted_units || 0);
        const tk = Number(r.total_tokens || 0);
        groupDayUnits += wu;
        groupDayTokens += tk;
        const isMe = r.member_id === memberId;
        if (isMe) {
          memberDayUnits += wu;
          memberDayTokens += tk;
        }
        const slice = windows5h.find(w => r.ts_bucket >= w.startSec && r.ts_bucket < w.endSec);
        if (slice) {
          slice.group_units += wu;
          slice.group_tokens += tk;
          if (isMe) {
            slice.member_units += wu;
            slice.member_tokens += tk;
          }
        }
      }

      for (const w of windows5h) {
        w.member_units = Number(w.member_units.toFixed(2));
        w.group_units = Number(w.group_units.toFixed(2));
        w.share_pct = w.group_tokens > 0 ? Number((w.member_tokens / w.group_tokens * 100).toFixed(1)) : 0;
      }

      const activeSlices = windows5h.filter(w => w.member_tokens > 0);
      const peakSlice = activeSlices.sort((a, b) => b.member_tokens - a.member_tokens)[0] || null;

      let live5h = null;
      if (isToday) {
        const liveStart = Math.max(now - 5 * 3600, billingStart);
        const liveRaw = db.prepare(`
          SELECT member_id, model, weighted_units, (input_tokens + output_tokens + thinking_tokens) AS tot
          FROM usage_buckets
          WHERE group_id = ? AND ts_bucket >= ?
        `).all(groupId, liveStart).filter(r => matchPool(r.model));
        let mt = 0, gt = 0, mu = 0, gu = 0;
        for (const r of liveRaw) {
          const t = Number(r.tot || 0), u = Number(r.weighted_units || 0);
          gt += t; gu += u;
          if (r.member_id === memberId) { mt += t; mu += u; }
        }
        live5h = {
          member_units: Number(mu.toFixed(2)),
          member_tokens: mt,
          group_units: Number(gu.toFixed(2)),
          group_tokens: gt,
          share_pct: gt > 0 ? Number((mt / gt * 100).toFixed(1)) : 0
        };
      }

      const weeklyRaw = db.prepare(`
        SELECT member_id, model, weighted_units, (input_tokens + output_tokens + thinking_tokens) AS tot
        FROM usage_buckets
        WHERE group_id = ? AND ts_bucket >= ? AND ts_bucket < ?
      `).all(groupId, weeklyStart, effectiveEnd).filter(r => matchPool(r.model));

      let wmUnits = 0, wgUnits = 0, wmTokens = 0, wgTokens = 0;
      for (const r of weeklyRaw) {
        const t = Number(r.tot || 0), u = Number(r.weighted_units || 0);
        wgTokens += t; wgUnits += u;
        if (r.member_id === memberId) { wmTokens += t; wmUnits += u; }
      }

      // 3. Model x thinking tier breakdown on selected date
      const rawModels = db.prepare(`
        SELECT
          model,
          CASE thinking_tier
            WHEN 'light' THEN 'low'
            WHEN 'heavy' THEN 'high'
            ELSE thinking_tier
          END AS tier,
          SUM(request_count) AS requests,
          SUM(input_tokens) AS input_tokens,
          SUM(output_tokens) AS output_tokens,
          SUM(thinking_tokens) AS thinking_tokens,
          SUM(cache_read_tokens) AS cache_read_tokens,
          SUM(input_tokens + output_tokens + thinking_tokens) AS total_tokens,
          ROUND(SUM(weighted_units), 2) AS weighted_units
        FROM usage_buckets
        WHERE group_id = ? AND member_id = ? AND ts_bucket >= ? AND ts_bucket < ?
        GROUP BY model, tier
        ORDER BY SUM(input_tokens + output_tokens + thinking_tokens) DESC
      `).all(groupId, memberId, dayEffectiveStart, dateRange.endSec)
        .filter(r => matchPool(r.model));

      const tierOrder = ['xhigh', 'high', 'medium', 'low', 'none', 'unknown'];
      const modelGroupMap = new Map();
      for (const r of rawModels) {
        const entry = modelGroupMap.get(r.model) || {
          model: r.model,
          total_tokens: 0,
          input_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          cache_read_tokens: 0,
          weighted_units: 0,
          requests: 0,
          tiers_map: {}
        };
        const tKey = tierOrder.includes(r.tier) ? r.tier : 'unknown';
        entry.total_tokens += Number(r.total_tokens || 0);
        entry.input_tokens += Number(r.input_tokens || 0);
        entry.output_tokens += Number(r.output_tokens || 0);
        entry.thinking_tokens += Number(r.thinking_tokens || 0);
        entry.cache_read_tokens += Number(r.cache_read_tokens || 0);
        entry.weighted_units = Number((entry.weighted_units + Number(r.weighted_units || 0)).toFixed(2));
        entry.requests += Number(r.requests || 0);
        entry.tiers_map[tKey] = {
          tier: tKey,
          requests: Number(r.requests || 0),
          input_tokens: Number(r.input_tokens || 0),
          output_tokens: Number(r.output_tokens || 0),
          thinking_tokens: Number(r.thinking_tokens || 0),
          cache_read_tokens: Number(r.cache_read_tokens || 0),
          total_tokens: Number(r.total_tokens || 0),
          weighted_units: Number(r.weighted_units || 0)
        };
        modelGroupMap.set(r.model, entry);
      }

      const modelsBreakdown = [...modelGroupMap.values()]
        .sort((a, b) => b.total_tokens - a.total_tokens)
        .map(m => ({
          model: m.model,
          total_tokens: m.total_tokens,
          input_tokens: m.input_tokens,
          output_tokens: m.output_tokens,
          thinking_tokens: m.thinking_tokens,
          cache_read_tokens: m.cache_read_tokens,
          weighted_units: m.weighted_units,
          requests: m.requests,
          tiers: ['xhigh', 'high', 'medium', 'low', 'none', 'unknown'].map(t => m.tiers_map[t] || {
            tier: t,
            requests: 0,
            input_tokens: 0,
            output_tokens: 0,
            thinking_tokens: 0,
            cache_read_tokens: 0,
            total_tokens: 0,
            weighted_units: 0
          })
        }));

      return sendJson(res, 200, {
        group_id: groupId,
        pool_filter: poolFilter,
        member: {
          member_id: member.member_id,
          display_name: member.display_name,
          active: member.active
        },
        monthly: {
          month: monthRange.month,
          summary: monthSummary,
          days
        },
        daily: {
          date: dateRange.date,
          is_today: isToday,
          member_units_day: Number(memberDayUnits.toFixed(2)),
          member_tokens_day: memberDayTokens,
          group_units_day: Number(groupDayUnits.toFixed(2)),
          group_tokens_day: groupDayTokens,
          day_share_pct: groupDayTokens > 0 ? Number((memberDayTokens / groupDayTokens * 100).toFixed(1)) : 0,
          live_5h: live5h,
          peak_5h: peakSlice,
          windows_5h: windows5h.map(({ startSec, endSec, ...rest }) => rest),
          weekly_7d: {
            member_units: Number(wmUnits.toFixed(2)),
            member_tokens: wmTokens,
            group_units: Number(wgUnits.toFixed(2)),
            group_tokens: wgTokens,
            share_pct: wgTokens > 0 ? Number((wmTokens / wgTokens * 100).toFixed(1)) : 0
          }
        },
        models_breakdown: modelsBreakdown
      });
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

server.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ agy-radar v1.0.0 服务端已启动：http://0.0.0.0:${PORT}/admin`);
});
