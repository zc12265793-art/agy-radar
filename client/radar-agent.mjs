#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const CLIENT_VERSION = '0.4.0';
const CONFIG_DIR = process.env.AGY_CONFIG_DIR || path.join(os.homedir(), '.config', 'agy-radar');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');
const STATE_PATH = path.join(CONFIG_DIR, 'ledger-state.json');
const LAST_PAYLOAD_PATH = path.join(CONFIG_DIR, 'last-audit.json');
const PID_PATH = path.join(CONFIG_DIR, 'agent.pid');

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function getDeviceHash() {
  const raw = `${os.platform()}-${os.arch()}-${os.hostname()}-${os.userInfo().username}`;
  return sha256(raw).slice(0, 12);
}

function loadState() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      const s = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
      return {
        last_sync_at: Number(s.last_sync_at || 0),
        last_poll_at: Number(s.last_poll_at || 0),
        last_mode: String(s.last_mode || 'unknown'),
        last_account_hash12: String(s.last_account_hash12 || ''),
        seen_accounts: Array.isArray(s.seen_accounts) ? s.seen_accounts : [],
        switch_events: Array.isArray(s.switch_events) ? s.switch_events : [],
        excluded_buckets: Array.isArray(s.excluded_buckets) ? s.excluded_buckets : []
      };
    }
  } catch {}
  return {
    last_sync_at: 0,
    last_poll_at: 0,
    last_mode: 'unknown',
    last_account_hash12: '',
    seen_accounts: [],
    switch_events: [],
    excluded_buckets: []
  };
}

function saveState(state) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000);
  const cutoff = nowSec - 72 * 3600;
  const cutoff24h = nowSec - 24 * 3600;
  state.excluded_buckets = [...new Set(state.excluded_buckets)].filter(b => b >= cutoff);
  state.seen_accounts = (state.seen_accounts || []).filter(x => x && x.ts >= cutoff24h);
  state.switch_events = (state.switch_events || []).filter(t => Number(t) >= cutoff24h);
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function extractEmailFromObj(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of [
    'agy.onboarding.lastLoginUsername',
    'lastLoginUsername',
    'email',
    'account',
    'userEmail',
    'accountEmail',
    'login'
  ]) {
    if (typeof obj[key] === 'string' && obj[key].includes('@')) {
      return obj[key].trim().toLowerCase();
    }
  }
  for (const sub of [obj.user, obj.account, obj.auth, obj.profile, obj.antigravity]) {
    const nested = extractEmailFromObj(sub);
    if (nested) return nested;
  }
  return '';
}

function detectCurrentAccount() {
  if (process.env.AGY_PROFILE_FILE && fs.existsSync(process.env.AGY_PROFILE_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(process.env.AGY_PROFILE_FILE, 'utf8'));
      const em = extractEmailFromObj(parsed);
      if (em) return { hash: sha256(em), source: 'AGY_PROFILE_FILE' };
    } catch {}
  }

  const agyCandidates = [
    process.env.AGY_BIN,
    path.join(os.homedir(), '.gemini', 'bin', 'agy'),
    path.join(os.homedir(), '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe')
      : 'agy'
  ].filter(Boolean);

  for (const bin of agyCandidates) {
    try {
      const out = execFileSync(bin, ['usage', '--json'], {
        encoding: 'utf8',
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const em = extractEmailFromObj(JSON.parse(out));
      if (em) return { hash: sha256(em), source: `cli:${bin}` };
    } catch {}
  }

  const home = os.homedir();
  const profilePaths = [
    process.platform === 'win32'
      ? path.join(process.env.APPDATA || '', 'Antigravity', 'app_storage.json')
      : null,
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Antigravity', 'app_storage.json')
      : null,
    path.join(home, '.config', 'Antigravity', 'app_storage.json'),
    path.join(home, '.gemini', 'antigravity', 'user.json'),
    path.join(home, '.config', 'antigravity', 'account.json'),
    path.join(home, '.config', 'Antigravity', 'User', 'globalStorage', 'storage.json'),
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'storage.json')
      : null,
    process.platform === 'win32'
      ? path.join(process.env.APPDATA || '', 'Antigravity', 'User', 'globalStorage', 'storage.json')
      : null
  ].filter(Boolean);

  for (const p of profilePaths) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, 'utf8');
      let em = '';
      try { em = extractEmailFromObj(JSON.parse(raw)); } catch {}
      if (!em) {
        const m = raw.match(/"(?:agy\.onboarding\.lastLoginUsername|lastLoginUsername|email|userEmail|accountEmail)"\s*:\s*"([^"\s]+@[^"\s]+)"/i);
        if (m) em = m[1].trim().toLowerCase();
      }
      if (em) return { hash: sha256(em), source: `file:${path.basename(p)}` };
    } catch {}
  }

  const vscdbPaths = [
    path.join(home, '.config', 'Antigravity', 'User', 'globalStorage', 'state.vscdb'),
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb')
      : null,
    process.platform === 'win32'
      ? path.join(process.env.APPDATA || '', 'Antigravity', 'User', 'globalStorage', 'state.vscdb')
      : null
  ].filter(Boolean);

  for (const vp of vscdbPaths) {
    let conn;
    try {
      if (!fs.existsSync(vp)) continue;
      conn = new DatabaseSync(vp, { readOnly: true });
      const rows = conn.prepare(
        `SELECT key, value FROM ItemTable WHERE key LIKE '%account%' OR key LIKE '%auth%' OR key LIKE '%gemini%' OR key LIKE '%antigravity%' LIMIT 80`
      ).all();
      for (const r of rows) {
        if (typeof r.value !== 'string') continue;
        const m = r.value.match(/"(?:email|userEmail|accountEmail)"\s*:\s*"([^"\s]+@[^"\s]+)"/i);
        if (m) return { hash: sha256(m[1].trim().toLowerCase()), source: 'vscdb:ItemTable' };
      }
    } catch {} finally {
      try { conn?.close(); } catch {}
    }
  }

  return { hash: null, source: 'undetected' };
}

function pollAccountTimeline(cfg) {
  const state = loadState();
  const nowSec = Math.floor(Date.now() / 1000);
  const curBucket = Math.floor(nowSec / 300) * 300;
  const detected = detectCurrentAccount();

  if (detected.hash) {
    const h12 = detected.hash.slice(0, 12);
    if (state.last_account_hash12 && state.last_account_hash12 !== h12) {
      state.switch_events.push(nowSec);
    }
    state.last_account_hash12 = h12;
    const existing = state.seen_accounts.find(x => x.hash12 === h12);
    if (existing) existing.ts = nowSec;
    else state.seen_accounts.push({ hash12: h12, ts: nowSec });
  }

  if (detected.hash && cfg.bound_account_hash && detected.hash !== cfg.bound_account_hash) {
    state.excluded_buckets.push(curBucket);
    if (state.last_mode === 'personal_standby' && state.last_poll_at > nowSec - 1200) {
      for (let b = Math.floor(state.last_poll_at / 300) * 300; b <= curBucket; b += 300) {
        state.excluded_buckets.push(b);
      }
    }
    state.last_mode = 'personal_standby';
  } else if (detected.hash === cfg.bound_account_hash) {
    state.last_mode = 'family';
  } else {
    state.last_mode = 'undetected';
  }

  state.last_poll_at = nowSec;
  saveState(state);
  return { detected, state };
}

function findTelemetryFiles() {
  const home = os.homedir();
  const found = [];

  if (process.env.AGY_CONV_DIR) {
    const customRoots = [process.env.AGY_CONV_DIR];
    const skipDirs = new Set(['Cache', 'CachedData', 'Code Cache', 'GPUCache', 'Crashpad', 'extensions', 'node_modules']);
    function walkCustom(dir, depth = 0) {
      if (depth > 4 || !fs.existsSync(dir)) return;
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (skipDirs.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walkCustom(full, depth + 1);
        } else if (/\.(db|sqlite|vscdb|jsonl)$/i.test(e.name) && e.name !== 'transcript_full.jsonl') {
          found.push(full);
        }
      }
    }
    for (const r of customRoots) walkCustom(r, 0);
    return [...new Set(found)];
  }

  // Native Antigravity Desktop per-conversation compact transcript logs:
  // ~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
  // (Deliberately skips transcript_full.jsonl to avoid double-counting.)
  const brainDir = path.join(home, '.gemini', 'antigravity', 'brain');
  if (fs.existsSync(brainDir)) {
    let convDirs = [];
    try { convDirs = fs.readdirSync(brainDir, { withFileTypes: true }); } catch {}
    for (const d of convDirs) {
      if (!d.isDirectory()) continue;
      const transcriptPath = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(transcriptPath)) {
        found.push(transcriptPath);
      }
    }
  }

  const roots = [
    path.join(home, '.gemini', 'antigravity'),
    path.join(home, '.antigravity'),
    path.join(home, '.config', 'antigravity'),
    path.join(home, '.config', 'Antigravity', 'User', 'globalStorage'),
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Antigravity')
      : null,
    process.platform === 'win32'
      ? path.join(process.env.APPDATA || '', 'Antigravity')
      : null,
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || '', 'Antigravity')
      : null
  ].filter(Boolean);

  const skipDirs = new Set([
    'Cache', 'CachedData', 'Code Cache', 'GPUCache', 'Crashpad',
    'extensions', 'node_modules', 'brain', 'scratch', 'media_cas',
    'cache', 'plugins', 'GPUPersistentCache', 'Partitions'
  ]);

  function walk(dir, depth = 0) {
    if (depth > 3 || !fs.existsSync(dir)) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (skipDirs.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (/\.(db|sqlite|vscdb|jsonl)$/i.test(e.name) && e.name !== 'transcript_full.jsonl') {
        found.push(full);
      }
    }
  }

  for (const r of roots) walk(r, 0);
  return [...new Set(found)];
}

function inferTierFromModel(model) {
  if (!model) return null;
  const norm = String(model).toLowerCase().trim();
  const m = norm.match(/(?:^|[-_:(\s])(xhigh|x-high|extra[_-]?high|max|ultra|high|heavy|deep|medium|med|standard|normal|low|light|minimal|none|off|disabled)\)?$/);
  if (!m) return null;
  const tag = m[1];
  if (['none', 'off', 'disabled'].includes(tag)) return { tier: 'none', source: 'explicit' };
  if (['low', 'light', 'minimal'].includes(tag)) return { tier: 'low', source: 'explicit' };
  if (['medium', 'med', 'standard', 'normal'].includes(tag)) return { tier: 'medium', source: 'explicit' };
  if (['high', 'heavy', 'deep'].includes(tag)) return { tier: 'high', source: 'explicit' };
  if (['xhigh', 'x-high', 'extra_high', 'extra-high', 'max', 'ultra'].includes(tag)) return { tier: 'xhigh', source: 'explicit' };
  return null;
}

function resolveThinkingTier(explicitLevel, thinkingTokens, model = '') {
  if (explicitLevel !== null && explicitLevel !== undefined && explicitLevel !== '') {
    const norm = String(explicitLevel).toLowerCase().trim();
    if (['none', 'off', '0', 'disabled'].includes(norm)) return { tier: 'none', source: 'explicit' };
    if (['low', 'light', 'minimal', '1'].includes(norm)) return { tier: 'low', source: 'explicit' };
    if (['medium', 'med', 'standard', 'normal', '2'].includes(norm)) return { tier: 'medium', source: 'explicit' };
    if (['high', 'heavy', 'deep', '3'].includes(norm)) return { tier: 'high', source: 'explicit' };
    if (['xhigh', 'x-high', 'extra_high', 'extra-high', 'max', 'ultra', '4'].includes(norm)) return { tier: 'xhigh', source: 'explicit' };
  }
  const fromModel = inferTierFromModel(model);
  if (fromModel) return fromModel;

  const t = Number(thinkingTokens || 0);
  if (t <= 0) return { tier: 'none', source: 'estimated' };
  if (t <= 2048) return { tier: 'low', source: 'estimated' };
  if (t <= 8192) return { tier: 'medium', source: 'estimated' };
  if (t <= 24576) return { tier: 'high', source: 'estimated' };
  return { tier: 'xhigh', source: 'estimated' };
}

function parseTimestampSec(rawTs) {
  if (rawTs === null || rawTs === undefined) return 0;
  if (typeof rawTs === 'number') {
    return rawTs > 1e12 ? Math.floor(rawTs / 1000) : Math.floor(rawTs);
  }
  const asNum = Number(rawTs);
  if (Number.isFinite(asNum) && asNum > 1e9) {
    return asNum > 1e12 ? Math.floor(asNum / 1000) : Math.floor(asNum);
  }
  const parsed = Date.parse(String(rawTs));
  return Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000);
}

function ingestSample({ bucketMap, deviceHash, sinceUnixSec, excludedSet, boundHash, sample }) {
  const tsSec = parseTimestampSec(sample.ts);
  if (!tsSec || tsSec < sinceUnixSec) return false;

  if (sample.email && boundHash && sha256(String(sample.email).trim().toLowerCase()) !== boundHash) {
    return false;
  }

  const alignedBucket = Math.floor(tsSec / 300) * 300;
  if (excludedSet.has(alignedBucket)) return false;

  const inTok = Math.max(0, Math.floor(Number(sample.inputTokens || 0)));
  const outTok = Math.max(0, Math.floor(Number(sample.outputTokens || 0)));
  const thinkTok = Math.max(0, Math.floor(Number(sample.thinkingTokens || 0)));
  const cacheTok = Math.max(0, Math.floor(Number(sample.cacheReadTokens || 0)));
  if (inTok + outTok + thinkTok + cacheTok === 0) return false;

  const rawModel = String(sample.model || 'unknown').trim().replace(/[^a-zA-Z0-9._:/-]/g, '_').slice(0, 64) || 'unknown';
  const { tier, source } = resolveThinkingTier(sample.explicitTier, thinkTok, rawModel);
  const key = `${alignedBucket}|${rawModel}|${tier}`;

  const prev = bucketMap.get(key) || {
    device_hash: deviceHash,
    ts_bucket: alignedBucket,
    model: rawModel,
    thinking_tier: tier,
    tier_source: source,
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    request_count: 0
  };

  prev.input_tokens += inTok;
  prev.output_tokens += outTok;
  prev.thinking_tokens += thinkTok;
  prev.cache_read_tokens += cacheTok;
  prev.request_count += 1;
  bucketMap.set(key, prev);
  return true;
}

function extractUsageFromObject(obj, onSample) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) extractUsageFromObject(item, onSample);
    return;
  }
  const u = obj.usage || obj.tokenUsage || obj.usageMetadata || obj;
  const inTok = u.input_tokens ?? u.prompt_tokens ?? u.promptTokenCount;
  const outTok = u.output_tokens ?? u.completion_tokens ?? u.candidatesTokenCount;
  const thinkTok = u.thinking_tokens ?? u.reasoning_tokens ?? u.thoughtsTokenCount;
  const cacheTok = u.cache_read_tokens ?? u.cachedContentTokenCount;
  const ts = obj.created_at ?? obj.timestamp ?? obj.ts ?? obj.time ?? obj.startedAt;

  if (ts !== undefined && (inTok !== undefined || outTok !== undefined || thinkTok !== undefined)) {
    onSample({
      ts,
      model: obj.model ?? obj.model_id ?? obj.modelName ?? u.model,
      explicitTier: obj.thinking_level ?? obj.reasoning_effort ?? u.thinking_level,
      inputTokens: inTok,
      outputTokens: outTok,
      thinkingTokens: thinkTok,
      cacheReadTokens: cacheTok,
      email: obj.email ?? obj.userEmail
    });
    return;
  }

  for (const k of ['steps', 'messages', 'turns', 'events', 'items', 'records', 'history']) {
    if (Array.isArray(obj[k])) extractUsageFromObject(obj[k], onSample);
  }
}

function collectBucketsSince(sinceUnixSec, excludedBuckets = [], boundHash = '') {
  const files = findTelemetryFiles();
  const deviceHash = getDeviceHash();
  const excludedSet = new Set(excludedBuckets);
  const bucketMap = new Map();
  const diagnostics = { scanned_files: [], matched_samples: 0, errors: [] };

  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs / 1000 < sinceUnixSec - 86400) continue;

      if (file.endsWith('.jsonl')) {
        diagnostics.scanned_files.push({ file, type: 'jsonl' });
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) continue;
          if (!/(?:input_tokens|output_tokens|thinking_tokens|prompt_tokens|promptTokenCount|usage|tokenUsage)/i.test(trimmed)) {
            continue;
          }
          try {
            extractUsageFromObject(JSON.parse(trimmed), (sample) => {
              if (ingestSample({ bucketMap, deviceHash, sinceUnixSec, excludedSet, boundHash, sample })) {
                diagnostics.matched_samples++;
              }
            });
          } catch {}
        }
        continue;
      }

      let conn;
      try {
        conn = new DatabaseSync(file, { readOnly: true });
        try { conn.exec('PRAGMA busy_timeout = 2000;'); } catch {}
        const tables = conn.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(r => r.name);
        diagnostics.scanned_files.push({ file, type: 'sqlite', tables });

        if (tables.includes('ItemTable')) {
          const kvRows = conn.prepare(
            `SELECT key, value FROM ItemTable WHERE key LIKE '%usage%' OR key LIKE '%token%' OR key LIKE '%cascade%' OR key LIKE '%trajectory%' OR key LIKE '%antigravity%'`
          ).all();
          for (const kv of kvRows) {
            if (typeof kv.value !== 'string' || (!kv.value.startsWith('{') && !kv.value.startsWith('['))) continue;
            try {
              extractUsageFromObject(JSON.parse(kv.value), (sample) => {
                if (ingestSample({ bucketMap, deviceHash, sinceUnixSec, excludedSet, boundHash, sample })) {
                  diagnostics.matched_samples++;
                }
              });
            } catch {}
          }
        }

        for (const tbl of tables) {
          if (!/step|message|turn|usage|event|metric|telemetry/i.test(tbl)) continue;
          const cols = conn.prepare(`PRAGMA table_info("${tbl}")`).all().map(c => c.name);

          const tsCol = cols.find(c => /^(created_at|timestamp|ts|time|started_at)$/i.test(c));
          const modelCol = cols.find(c => /^(model|model_id|model_name)$/i.test(c));
          const metaCol = cols.find(c => /^(usage|usage_json|metadata|meta|metrics|stats)$/i.test(c));
          const inCol = cols.find(c => /^(input_tokens|prompt_tokens)$/i.test(c));
          const outCol = cols.find(c => /^(output_tokens|completion_tokens|candidates_tokens)$/i.test(c));
          const thinkCol = cols.find(c => /^(thinking_tokens|reasoning_tokens|thought_tokens)$/i.test(c));
          const cacheCol = cols.find(c => /^(cache_read_tokens|cached_tokens)$/i.test(c));
          const tierCol = cols.find(c => /^(thinking_level|thinking_budget|reasoning_effort|effort)$/i.test(c));
          const emailCol = cols.find(c => /^(email|account|user_email)$/i.test(c));

          if (!tsCol || (!inCol && !metaCol)) continue;

          const selectCols = [tsCol, modelCol, metaCol, inCol, outCol, thinkCol, cacheCol, tierCol, emailCol].filter(Boolean);
          const rows = conn.prepare(`SELECT ${selectCols.map(c => `"${c}"`).join(',')} FROM "${tbl}"`).all();

          for (const row of rows) {
            let meta = {};
            if (metaCol && typeof row[metaCol] === 'string' && row[metaCol].startsWith('{')) {
              try { meta = JSON.parse(row[metaCol]); } catch {}
            }
            const u = meta.usage || meta.tokenUsage || meta.usageMetadata || meta;
            const ok = ingestSample({
              bucketMap,
              deviceHash,
              sinceUnixSec,
              excludedSet,
              boundHash,
              sample: {
                ts: row[tsCol],
                model: (modelCol ? row[modelCol] : null) ?? meta.model ?? u.model,
                explicitTier: (tierCol ? row[tierCol] : null) ?? meta.thinking_level ?? meta.reasoning_effort,
                inputTokens: (inCol ? row[inCol] : null) ?? u.input_tokens ?? u.promptTokenCount,
                outputTokens: (outCol ? row[outCol] : null) ?? u.output_tokens ?? u.candidatesTokenCount,
                thinkingTokens: (thinkCol ? row[thinkCol] : null) ?? u.thinking_tokens ?? u.thoughtsTokenCount,
                cacheReadTokens: (cacheCol ? row[cacheCol] : null) ?? u.cache_read_tokens ?? u.cachedContentTokenCount,
                email: (emailCol ? row[emailCol] : null) ?? meta.email
              }
            });
            if (ok) diagnostics.matched_samples++;
          }
        }
      } finally {
        try { conn?.close(); } catch {}
      }
    } catch (err) {
      diagnostics.errors.push({ file, error: err.message });
    }
  }

  return { buckets: [...bucketMap.values()], diagnostics };
}

async function syncOnce() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error('❌ 尚未绑定家庭组，请先运行 join 命令');
    process.exit(1);
  }

  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const { detected, state } = pollAccountTimeline(cfg);
  const nowSec = Math.floor(Date.now() / 1000);
  const deviceHash = getDeviceHash();
  const seenAccountCount24h = Math.max(1, (state.seen_accounts || []).length);
  const accountSwitches24h = (state.switch_events || []).length;

  let payload;
  if (detected.hash && cfg.bound_account_hash && detected.hash !== cfg.bound_account_hash) {
    payload = {
      client_version: CLIENT_VERSION,
      device_hash: deviceHash,
      seen_account_count_24h: seenAccountCount24h,
      account_switches_24h: accountSwitches24h,
      account_mode: 'personal_standby',
      buckets: []
    };
    console.log('⏸ 检测到当前为非家庭组个人账号，已将当前时段标记为免计，仅发送待机心跳。');
  } else if (!detected.hash) {
    payload = {
      client_version: CLIENT_VERSION,
      device_hash: deviceHash,
      seen_account_count_24h: seenAccountCount24h,
      account_switches_24h: accountSwitches24h,
      account_mode: 'undetected',
      buckets: []
    };
    console.warn('⚠️ 未能识别本机当前登录的 Google 账号，暂停数据入库，可运行 doctor 命令排查。');
  } else {
    const sinceSec = Math.max(cfg.join_since || nowSec - 3600, nowSec - 48 * 3600);
    const { buckets } = collectBucketsSince(sinceSec, state.excluded_buckets, cfg.bound_account_hash);
    payload = {
      client_version: CLIENT_VERSION,
      device_hash: deviceHash,
      seen_account_count_24h: seenAccountCount24h,
      account_switches_24h: accountSwitches24h,
      account_mode: 'family',
      account_hash: detected.hash,
      buckets
    };
  }

  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(LAST_PAYLOAD_PATH, JSON.stringify({ sent_at: new Date().toISOString(), payload }, null, 2));

  const res = await fetch(`${cfg.server_url.replace(/\/$/, '')}/v1/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${cfg.member_token}`
    },
    body: JSON.stringify(payload)
  });

  const data = await res.json().catch(() => ({}));
  if (res.status === 426) {
    console.error(`⚠️ 客户端需升级至最低版本 v${data.min_version}`);
    return;
  }
  if (!res.ok) {
    console.error(`❌ 上报失败 (${res.status}):`, data.error || res.statusText);
    return;
  }

  state.last_sync_at = nowSec;
  saveState(state);
  console.log(`✅ 同步完成：模式=${payload.account_mode}，上报 ${payload.buckets.length} 个聚合时间桶（0 隐私内容）。`);
}

function installBackgroundService() {
  const nodeBin = process.execPath;
  const scriptPath = path.resolve(process.argv[1]);
  fs.mkdirSync(CONFIG_DIR, { recursive: true });

  if (process.platform === 'darwin') {
    const plistDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
    fs.mkdirSync(plistDir, { recursive: true });
    const plistPath = path.join(plistDir, 'com.agy-radar.agent.plist');
    const envPath = process.env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.agy-radar.agent</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${envPath}</string>
    <key>NODE_OPTIONS</key><string>--disable-warning=ExperimentalWarning</string>
  </dict>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${scriptPath}</string>
    <string>daemon</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${path.join(CONFIG_DIR, 'agent.log')}</string>
  <key>StandardErrorPath</key><string>${path.join(CONFIG_DIR, 'agent.err.log')}</string>
</dict>
</plist>`;
    fs.writeFileSync(plistPath, plist);
    try { execFileSync('launchctl', ['unload', plistPath], { stdio: 'ignore' }); } catch {}
    execFileSync('launchctl', ['load', plistPath]);
    console.log('✅ macOS LaunchAgent 后台自启服务已安装并启动！');
  } else if (process.platform === 'linux') {
    const sysDir = path.join(os.homedir(), '.config', 'systemd', 'user');
    fs.mkdirSync(sysDir, { recursive: true });
    const unitPath = path.join(sysDir, 'agy-radar.service');
    const unit = `[Unit]
Description=agy-radar Family Telemetry Agent
After=network.target

[Service]
Environment="NODE_OPTIONS=--disable-warning=ExperimentalWarning"
ExecStart="${nodeBin}" "${scriptPath}" daemon
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
`;
    fs.writeFileSync(unitPath, unit);
    execFileSync('systemctl', ['--user', 'daemon-reload']);
    execFileSync('systemctl', ['--user', 'enable', '--now', 'agy-radar.service']);
    console.log('✅ Linux systemd 用户级后台自启服务已安装并启动！');
  } else if (process.platform === 'win32') {
    const taskCmd = `"${nodeBin}" "${scriptPath}" daemon`;
    try {
      execFileSync('schtasks', ['/Create', '/SC', 'ONLOGON', '/TN', 'AgyRadarAgent', '/TR', taskCmd, '/F'], {
        stdio: 'ignore'
      });
      console.log('✅ Windows 计划任务 (AgyRadarAgent) 开机自启已注册！');
    } catch {
      const startupDir = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
      fs.mkdirSync(startupDir, { recursive: true });
      const cmdPath = path.join(startupDir, 'agy-radar-agent.cmd');
      fs.writeFileSync(cmdPath, `@echo off\r\nstart "" /B "${nodeBin}" "${scriptPath}" daemon\r\n`);
      console.log(`✅ Windows Startup 启动脚本已写入: ${cmdPath}`);
    }
    const child = spawn(nodeBin, [scriptPath, 'daemon'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
    console.log('✅ 已在后台静默拉起当前会话守护进程！');
  }
}

function acquireSingletonLock() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  if (fs.existsSync(PID_PATH)) {
    const oldPid = Number(fs.readFileSync(PID_PATH, 'utf8').trim());
    if (oldPid && oldPid !== process.pid) {
      try {
        process.kill(oldPid, 0);
        console.log(`ℹ️ 守护进程已在运行中 (PID: ${oldPid})，无需重复启动。`);
        process.exit(0);
      } catch {}
    }
  }
  fs.writeFileSync(PID_PATH, String(process.pid));
}

const [cmd, ...args] = process.argv.slice(2);
function getArg(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? (args[idx + 1] || '') : '';
}

if (cmd === 'join') {
  const serverUrl = getArg('--server');
  const token = getArg('--token');
  const email = getArg('--email').trim().toLowerCase();

  if (!serverUrl || !token || !email) {
    console.error('用法: node radar-agent.mjs join --server https://你的域名 --token rdr_xxx --email member@gmail.com');
    process.exit(1);
  }

  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({
    server_url: serverUrl,
    member_token: token,
    bound_account_hash: sha256(email),
    join_since: Math.floor(Date.now() / 1000) - 300
  }, null, 2));

  console.log('✅ 绑定成功！正在执行首次心跳同步...');
  await syncOnce();
} else if (cmd === 'doctor') {
  const cfg = fs.existsSync(CONFIG_PATH) ? JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) : {};
  const detected = detectCurrentAccount();
  const nowSec = Math.floor(Date.now() / 1000);
  const { buckets, diagnostics } = collectBucketsSince(nowSec - 48 * 3600, [], cfg.bound_account_hash || '');
  console.log(JSON.stringify({
    client_version: CLIENT_VERSION,
    node_version: process.version,
    platform: process.platform,
    config_dir: CONFIG_DIR,
    account_detection: {
      detected_hash_prefix: detected.hash ? detected.hash.slice(0, 12) : null,
      bound_hash_prefix: cfg.bound_account_hash ? cfg.bound_account_hash.slice(0, 12) : null,
      matches_bound: Boolean(detected.hash && cfg.bound_account_hash && detected.hash === cfg.bound_account_hash),
      source: detected.source
    },
    extracted_48h_buckets: buckets.length,
    diagnostics
  }, null, 2));
} else if (cmd === 'install-service') {
  installBackgroundService();
} else if (cmd === 'daemon') {
  acquireSingletonLock();
  console.log(`🚀 agy-radar 静默守护进程运行中 (v${CLIENT_VERSION})：每 2 分钟轮询账号防串账，每 10 分钟同步聚合桶...`);
  await syncOnce().catch(console.error);
  setInterval(() => {
    try {
      if (fs.existsSync(CONFIG_PATH)) {
        pollAccountTimeline(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
      }
    } catch {}
  }, 2 * 60 * 1000);
  setInterval(() => syncOnce().catch(console.error), 10 * 60 * 1000);
} else if (cmd === 'audit') {
  if (!fs.existsSync(LAST_PAYLOAD_PATH)) {
    console.log('暂无上报记录。');
  } else {
    console.log(fs.readFileSync(LAST_PAYLOAD_PATH, 'utf8'));
  }
} else {
  await syncOnce();
}
