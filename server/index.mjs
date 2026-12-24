import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PORT = Number(process.env.PORT || 8787);
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const DATA_DIR = process.env.DATA_DIR || './data';
const MIN_CLIENT_VERSION = process.env.MIN_CLIENT_VERSION || '0.2.0';
const HEARTBEAT_TIMEOUT_SEC = Number(process.env.HEARTBEAT_TIMEOUT_SEC || 3600);
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const MAX_BODY_BYTES = 1024 * 1024;

if (!ADMIN_KEY || ADMIN_KEY.length < 16) {
  console.error('❌ 启动失败：必须设置至少 16 位的环境变量 ADMIN_KEY');
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'radar.sqlite'));

db.exec(`
  PRAGMA journal_mode = WAL;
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
`);

for (const sql of [
  `ALTER TABLE groups ADD COLUMN last_official_total_tokens INTEGER DEFAULT 0`,
  `ALTER TABLE members ADD COLUMN last_account_mode TEXT DEFAULT 'unknown'`,
  `ALTER TABLE members ADD COLUMN last_seen_account_count INTEGER DEFAULT 1`,
  `ALTER TABLE members ADD COLUMN last_account_switches_24h INTEGER DEFAULT 0`,
  `ALTER TABLE usage_buckets ADD COLUMN weighted_units REAL DEFAULT 0`
]) {
  try { db.exec(sql); } catch {}
}

const sha256 = (str) => crypto.createHash('sha256').update(String(str)).digest('hex');
const nowSec = () => Math.floor(Date.now() / 1000);
const VALID_TIERS = new Set(['none', 'light', 'medium', 'heavy', 'unknown']);
const SAFE_TOKEN_RE = /^[a-zA-Z0-9._:/-]{1,64}$/;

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

  if (WEBHOOK_URL) {
    fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `🚨 [agy-radar] [${severity.toUpperCase()}] ${alert_type}\n${message}` })
    }).catch(() => {});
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

function requireSuperAdmin(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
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
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(fs.readFileSync(htmlPath, 'utf8'));
    }

    if (req.method === 'POST' && url.pathname === '/v1/ingest') {
      const auth = req.headers.authorization || '';
      const rawToken = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!rawToken) return sendJson(res, 401, { error: 'MISSING_MEMBER_TOKEN' });

      const member = db.prepare(`
        SELECT * FROM members WHERE member_token_hash = ? AND active = 1
      `).get(sha256(rawToken));
      if (!member) return sendJson(res, 403, { error: 'INVALID_OR_DISABLED_MEMBER_TOKEN' });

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
          input_tokens = MAX(usage_buckets.input_tokens, excluded.input_tokens),
          output_tokens = MAX(usage_buckets.output_tokens, excluded.output_tokens),
          thinking_tokens = MAX(usage_buckets.thinking_tokens, excluded.thinking_tokens),
          cache_read_tokens = MAX(usage_buckets.cache_read_tokens, excluded.cache_read_tokens),
          weighted_units = MAX(usage_buckets.weighted_units, excluded.weighted_units),
          request_count = MAX(usage_buckets.request_count, excluded.request_count),
          updated_at = excluded.updated_at
      `);

      let accepted = 0;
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

          const tier = VALID_TIERS.has(b.thinking_tier) ? b.thinking_tier : 'unknown';
          const model = sanitizeIdent(b.model, 'unknown');
          const devHash = sanitizeIdent(b.device_hash || topDeviceHash, 'default').slice(0, 32);
          const inTok = safeNonNegInt(b.input_tokens);
          const outTok = safeNonNegInt(b.output_tokens);
          const thinkTok = safeNonNegInt(b.thinking_tokens);
          const cacheTok = safeNonNegInt(b.cache_read_tokens);
          const reqCnt = safeNonNegInt(b.request_count);
          if (inTok + outTok + thinkTok + cacheTok === 0) continue;

          const weighted = calcWeightedUnits(model, inTok, outTok, thinkTok, cacheTok);
          upsertStmt.run(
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
            Math.max(1, reqCnt),
            ts
          );
          accepted++;
        }
        db.exec('COMMIT');
      } catch (txErr) {
        try { db.exec('ROLLBACK'); } catch {}
        throw txErr;
      }

      await trackDeviceAndDetectSharing({ member, deviceHash: topDeviceHash, seenAccountCount, accountSwitches24h, ts });
      return sendJson(res, 200, { ok: true, accepted_buckets: accepted });
    }

    if (!requireSuperAdmin(req)) {
      return sendJson(res, 401, { error: 'ADMIN_UNAUTHORIZED' });
    }

    if (req.method === 'POST' && url.pathname === '/admin/members') {
      const body = await readBody(req);
      const groupId = sanitizeIdent(body.group_id, 'my-family');
      const displayName = String(body.display_name || '').trim().slice(0, 40);
      const emailOrHash = String(body.email_or_hash || '').trim().toLowerCase();

      if (!displayName || !emailOrHash) {
        return sendJson(res, 400, { error: 'display_name 与 email_or_hash 必填' });
      }

      const accountHash = /^[a-f0-9]{64}$/.test(emailOrHash) ? emailOrHash : sha256(emailOrHash);
      const rawMemberToken = 'rdr_' + crypto.randomBytes(24).toString('hex');
      const memberId = 'mem_' + crypto.randomBytes(8).toString('hex');
      const ts = nowSec();

      db.prepare(`
        INSERT OR IGNORE INTO groups (group_id, name, created_at) VALUES (?, ?, ?)
      `).run(groupId, groupId, ts);

      db.prepare(`
        INSERT INTO members (member_id, group_id, display_name, member_token_hash, allowed_account_hash, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(memberId, groupId, displayName, sha256(rawMemberToken), accountHash, ts);

      return sendJson(res, 201, {
        member_id: memberId,
        group_id: groupId,
        display_name: displayName,
        allowed_account_hash: accountHash,
        member_token: rawMemberToken
      });
    }

    if (req.method === 'POST' && url.pathname === '/admin/members/toggle') {
      const body = await readBody(req);
      const memberId = String(body.member_id || '').trim();
      const target = db.prepare(`SELECT * FROM members WHERE member_id = ?`).get(memberId);
      if (!target) return sendJson(res, 404, { error: 'MEMBER_NOT_FOUND' });

      if (body.rotate_token) {
        const newToken = 'rdr_' + crypto.randomBytes(24).toString('hex');
        db.prepare(`UPDATE members SET member_token_hash = ?, active = 1 WHERE member_id = ?`)
          .run(sha256(newToken), memberId);
        return sendJson(res, 200, { ok: true, member_id: memberId, member_token: newToken });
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
      const since = now - hours * 3600;
      const since5h = now - 5 * 3600;
      const since7d = now - 168 * 3600;
      const since24h = now - 24 * 3600;

      const groupInfo = db.prepare(`SELECT * FROM groups WHERE group_id = ?`).get(groupId) || null;

      const rawLeaderboard = db.prepare(`
        SELECT
          m.member_id,
          m.display_name,
          m.active,
          m.last_heartbeat_at,
          m.last_client_version,
          m.last_account_mode,
          m.last_seen_account_count,
          m.last_account_switches_24h,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.input_tokens + u.output_tokens + u.thinking_tokens ELSE 0 END), 0) AS total_tokens,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.thinking_tokens ELSE 0 END), 0) AS thinking_tokens,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.cache_read_tokens ELSE 0 END), 0) AS cache_read_tokens,
          ROUND(COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.weighted_units ELSE 0 END), 0), 2) AS weighted_units,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? AND u.thinking_tier = 'heavy' THEN u.request_count ELSE 0 END), 0) AS heavy_reqs,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? AND u.thinking_tier = 'medium' THEN u.request_count ELSE 0 END), 0) AS medium_reqs,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? AND u.thinking_tier = 'light' THEN u.request_count ELSE 0 END), 0) AS light_reqs,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.request_count ELSE 0 END), 0) AS total_reqs,
          ROUND(COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.weighted_units ELSE 0 END), 0), 2) AS units_5h,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.input_tokens + u.output_tokens + u.thinking_tokens ELSE 0 END), 0) AS tokens_5h,
          ROUND(COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.weighted_units ELSE 0 END), 0), 2) AS units_7d,
          COALESCE(SUM(CASE WHEN u.ts_bucket >= ? THEN u.input_tokens + u.output_tokens + u.thinking_tokens ELSE 0 END), 0) AS tokens_7d
        FROM members m
        LEFT JOIN usage_buckets u
          ON m.member_id = u.member_id AND u.ts_bucket >= ?
        WHERE m.group_id = ?
        GROUP BY m.member_id
        ORDER BY m.active DESC, weighted_units DESC, total_tokens DESC
      `).all(
        since, since, since, since, since, since, since, since,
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

      const leaderboard = rawLeaderboard.map(m => ({
        ...m,
        share_5h_pct: totalUnits5h > 0 ? Number((Number(m.units_5h || 0) / totalUnits5h * 100).toFixed(1)) : 0,
        share_7d_pct: totalUnits7d > 0 ? Number((Number(m.units_7d || 0) / totalUnits7d * 100).toFixed(1)) : 0,
        share_window_pct: totalUnitsWin > 0 ? Number((Number(m.weighted_units || 0) / totalUnitsWin * 100).toFixed(1)) : 0,
        active_devices_24h: devCountMap.get(m.member_id) || 0,
        shared_host_peers: sharedHostMap.get(m.member_id) || 0
      }));

      const byModelAndTier = db.prepare(`
        SELECT
          m.display_name,
          u.model,
          u.thinking_tier,
          SUM(u.request_count) AS requests,
          SUM(u.input_tokens) AS input_tokens,
          SUM(u.output_tokens) AS output_tokens,
          SUM(u.thinking_tokens) AS thinking_tokens,
          SUM(u.cache_read_tokens) AS cache_read_tokens,
          ROUND(SUM(u.weighted_units), 2) AS weighted_units
        FROM usage_buckets u
        JOIN members m ON m.member_id = u.member_id
        WHERE u.group_id = ? AND u.ts_bucket >= ?
        GROUP BY m.member_id, u.model, u.thinking_tier
        ORDER BY SUM(u.weighted_units) DESC
      `).all(groupId, since);

      const activeAlerts = db.prepare(`
        SELECT * FROM alerts WHERE group_id = ? AND resolved = 0 ORDER BY created_at DESC LIMIT 50
      `).all(groupId);

      const quotaHistory = db.prepare(`
        SELECT * FROM quota_checks WHERE group_id = ? ORDER BY checked_at DESC LIMIT 10
      `).all(groupId);

      return sendJson(res, 200, {
        group_id: groupId,
        window_hours: hours,
        group_info: groupInfo,
        pool_summary: {
          total_units_5h: Number(totalUnits5h.toFixed(2)),
          total_tokens_5h: totalTokens5h,
          total_units_7d: Number(totalUnits7d.toFixed(2)),
          total_tokens_7d: totalTokens7d,
          total_units_window: Number(totalUnitsWin.toFixed(2)),
          total_tokens_window: totalTokensWin
        },
        reconciliation: {
          latest_weekly: quotaHistory.find(q => q.pool_type === 'weekly') || null,
          latest_5h: quotaHistory.find(q => q.pool_type === '5h') || null,
          history: quotaHistory
        },
        leaderboard,
        breakdown: byModelAndTier,
        alerts: activeAlerts
      });
    }

    return sendJson(res, 404, { error: 'NOT_FOUND' });
  } catch (err) {
    if (err.statusCode) {
      return sendJson(res, err.statusCode, { error: err.message });
    }
    console.error(err);
    return sendJson(res, 500, { error: 'INTERNAL_ERROR', message: err.message });
  }
});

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
  console.log(`✅ agy-radar v0.3 服务端已启动：http://0.0.0.0:${PORT}/admin`);
});
