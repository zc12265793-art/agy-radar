/**
 * @fileoverview 服务端 API 等效美元/人民币价值核算引擎（与 agy-family-monitor 100% 同源定价目录 + 实时汇率）。
 *
 * 口径原则：
 * - 单价单位：USD / 1M Tokens（input 未命中缓存输入、cache 缓存读取、output 输出含思考）；
 * - 严格按插件同款公式计算，且 output_tokens 已包含 thinking_tokens（取 Math.max(output, thinking) 防止重复计费）；
 * - 实时 USD→CNY 汇率每 6 小时从 Frankfurter / ExchangeRate-API 自动刷新并落盘缓存，离线优雅回退；
 * - 未收录模型不乱套价，返回 0 并在统计中标记 unpriced_buckets。
 */
import fs from 'node:fs';
import path from 'node:path';

const BUNDLED_CATALOG_PATH = path.join(import.meta.dirname, 'pricing-catalog.json');
const REMOTE_CATALOG_URL = 'https://raw.githubusercontent.com/yuhuan-dev/antigravity-usage-monitor/main/pricing-catalog.json';
const FX_URLS = [
  'https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY',
  'https://open.er-api.com/v6/latest/USD'
];
const FALLBACK_USD_CNY = 7.25;
const REFRESH_TTL_MS = 6 * 3600 * 1000;

let catalogData = { pricing: {}, placeholders: {}, catalogVersion: 'builtin' };
let normalizedPricingMap = new Map();
let sortedPricingKeys = [];

const fxState = {
  usd_to_cny: FALLBACK_USD_CNY,
  source: 'fallback',
  date: null,
  updated_at: 0
};

let dataDirRef = './data';
let lastCatalogRefreshMs = 0;

function indexCatalog(raw) {
  if (!raw || typeof raw !== 'object' || !raw.pricing || typeof raw.pricing !== 'object') return false;
  const nextMap = new Map();
  for (const [k, v] of Object.entries(raw.pricing)) {
    if (!v || typeof v !== 'object') continue;
    const inp = Number(v.input);
    const out = Number(v.output);
    const cac = Number(v.cache ?? 0);
    const imgOut = Number(v.imageOutput);
    if (!Number.isFinite(inp) || !Number.isFinite(out) || inp < 0 || out < 0) continue;
    nextMap.set(String(k).toLowerCase().trim(), {
      input: inp,
      cache: Number.isFinite(cac) && cac >= 0 ? cac : 0,
      output: out,
      imageOutput: Number.isFinite(imgOut) && imgOut > 0 ? imgOut : null,
      phases: Array.isArray(v.phases) ? v.phases : null,
      family: v.family || ''
    });
  }
  if (nextMap.size === 0) return false;
  for (const [oldK, oldV] of normalizedPricingMap.entries()) {
    if (!nextMap.has(oldK)) nextMap.set(oldK, oldV);
  }
  catalogData = {
    pricing: { ...(catalogData.pricing || {}), ...raw.pricing },
    placeholders: {
      ...(catalogData.placeholders || {}),
      ...(raw.placeholders && typeof raw.placeholders === 'object' ? raw.placeholders : {})
    },
    catalogVersion: String(raw.catalogVersion || 'bundled')
  };
  normalizedPricingMap = nextMap;
  sortedPricingKeys = [...nextMap.keys()].sort((a, b) => b.length - a.length);
  return true;
}

function resolvePhasedPricing(entry, atMs) {
  if (!entry || !Array.isArray(entry.phases) || entry.phases.length === 0) return entry;
  const t = Number.isFinite(atMs) && atMs > 0 ? atMs : Date.now();
  for (const ph of entry.phases) {
    if (!ph || typeof ph !== 'object') continue;
    const fromMs = ph.from ? Date.parse(ph.from) : -Infinity;
    const untilMs = ph.until ? Date.parse(ph.until) : Infinity;
    if (t >= (Number.isFinite(fromMs) ? fromMs : -Infinity) && t < (Number.isFinite(untilMs) ? untilMs : Infinity)) {
      const phImg = Number(ph.imageOutput);
      return {
        input: Number.isFinite(Number(ph.input)) ? Number(ph.input) : entry.input,
        cache: Number.isFinite(Number(ph.cache)) ? Number(ph.cache) : entry.cache,
        output: Number.isFinite(Number(ph.output)) ? Number(ph.output) : entry.output,
        imageOutput: Number.isFinite(phImg) && phImg > 0 ? phImg : (entry.imageOutput || null)
      };
    }
  }
  return entry;
}

export function canonicalizeCatalogModelId(rawModel) {
  const clean = String(rawModel || '').trim();
  if (!clean) return 'unknown';
  const ph = catalogData.placeholders[clean] || catalogData.placeholders[clean.toUpperCase()];
  if (ph && ph.modelId) return String(ph.modelId).trim();
  return clean;
}

export function resolveModelPoolKey(rawModel, activeOfficialPoolKeys = null) {
  const clean = canonicalizeCatalogModelId(rawModel);
  const lower = clean.toLowerCase().replace(/^models\//, '').replace(/[_\s]+/g, '-');
  const entry = normalizedPricingMap.get(lower);
  const fam = String(entry?.family || '').toLowerCase();
  if (
    fam === 'claude' ||
    fam === 'gpt' ||
    /claude|sonnet|opus|haiku|anthropic|gpt|codex|openai|(?:^|[-_:/\s])o[134](?:$|[-_:/\s])/.test(lower)
  ) {
    return 'Claude & GPT';
  }
  const hasPool = (k) =>
    activeOfficialPoolKeys instanceof Set
      ? activeOfficialPoolKeys.has(k)
      : Array.isArray(activeOfficialPoolKeys) && activeOfficialPoolKeys.includes(k);
  if (hasPool('Carbon') && /\bcarbon\b/.test(lower)) return 'Carbon';
  if (hasPool('Argon') && /\bargon\b/.test(lower)) return 'Argon';
  return 'Gemini';
}

export function resolveModelPricing(rawModel, atMs = Date.now()) {
  if (!rawModel || normalizedPricingMap.size === 0) return null;
  let clean = String(rawModel).trim();
  if (!clean) return null;

  // 1. 占位符映射（如 MODEL_PLACEHOLDER_M535 -> gemini-4-neon-xhigh）
  const ph = catalogData.placeholders[clean] || catalogData.placeholders[clean.toUpperCase()];
  if (ph && ph.modelId) clean = String(ph.modelId);

  const lower = clean.toLowerCase().replace(/^models\//, '').replace(/[_\s]+/g, '-');

  // 2. 精确匹配
  if (normalizedPricingMap.has(lower)) {
    return resolvePhasedPricing(normalizedPricingMap.get(lower), atMs);
  }

  // 3. 去除思考档位/变体尾缀（如 gemini-4-hydrogen-tiered-high -> gemini-4-hydrogen）
  const stripped = lower.replace(/(?:-(?:tiered|preview|experimental|exp|thinking|max|xhigh|extra-high|high|medium|med|low|extra-low|fast|agent|default|customtools|safety-le|trial|disabled|b|c|d|f|n))+$/g, '');
  if (stripped && normalizedPricingMap.has(stripped)) {
    return resolvePhasedPricing(normalizedPricingMap.get(stripped), atMs);
  }

  // 4. 最长前缀匹配（确保匹配在边界 `-` 处断开，防止误伤）
  for (const key of sortedPricingKeys) {
    if (lower.startsWith(key + '-') || stripped.startsWith(key + '-')) {
      return resolvePhasedPricing(normalizedPricingMap.get(key), atMs);
    }
  }
  return null;
}

export function computeBucketCostUsd(bucket) {
  if (!bucket) return { usd: 0, priced: false };
  const atMs = Number(bucket.ts_bucket || 0) > 0 ? Number(bucket.ts_bucket) * 1000 : Date.now();
  const pricing = resolveModelPricing(bucket.model, atMs);
  if (!pricing) return { usd: 0, priced: false };

  const inTok = Math.max(0, Number(bucket.input_tokens || 0));
  const cacheTok = Math.max(0, Number(bucket.cache_read_tokens || 0));
  // 插件的 outputTokens 已包含 thinkingTokens；取较大值既不重复计费，也兜底仅报思考数的场景
  const outTok = Math.max(
    Math.max(0, Number(bucket.output_tokens || 0)),
    Math.max(0, Number(bucket.thinking_tokens || 0))
  );

  const isImageGenModel = /(?:image|nano-banana)/i.test(String(bucket.model || ''));
  const outRate = isImageGenModel && pricing.imageOutput > 0 ? pricing.imageOutput : pricing.output;
  const usd =
    (inTok / 1_000_000) * pricing.input +
    (cacheTok / 1_000_000) * pricing.cache +
    (outTok / 1_000_000) * outRate;
  return { usd: Number.isFinite(usd) && usd > 0 ? usd : 0, priced: true };
}

export function getFxInfo() {
  return {
    usd_to_cny: fxState.usd_to_cny,
    source: fxState.source,
    date: fxState.date,
    updated_at: fxState.updated_at,
    catalog_version: catalogData.catalogVersion
  };
}

export function usdToCny(usd) {
  const v = Number(usd || 0);
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Number((v * fxState.usd_to_cny).toFixed(2));
}

export function roundUsd(usd) {
  const v = Number(usd || 0);
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Number(v.toFixed(4));
}

async function fetchJsonSafe(url, timeoutMs = 6000) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

export async function refreshFxRate() {
  const cacheFile = path.join(dataDirRef, 'fx-cache.json');
  for (const url of FX_URLS) {
    try {
      const json = await fetchJsonSafe(url, 6000);
      const rate = Number(json?.rates?.CNY);
      if (Number.isFinite(rate) && rate > 3 && rate < 15) {
        fxState.usd_to_cny = Number(rate.toFixed(4));
        fxState.source = url.includes('frankfurter') ? 'frankfurter(ECB)' : 'open.er-api';
        fxState.date = json.date || (json.time_last_update_utc ? new Date(json.time_last_update_utc).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10));
        fxState.updated_at = Math.floor(Date.now() / 1000);
        try { fs.writeFileSync(cacheFile, JSON.stringify(fxState, null, 2)); } catch {}
        return fxState;
      }
    } catch {}
  }
  return fxState;
}

export async function refreshRemoteCatalog() {
  const cacheFile = path.join(dataDirRef, 'pricing-catalog-cache.json');
  try {
    const json = await fetchJsonSafe(REMOTE_CATALOG_URL, 6000);
    if (indexCatalog(json)) {
      lastCatalogRefreshMs = Date.now();
      try { fs.writeFileSync(cacheFile, JSON.stringify(json)); } catch {}
    }
  } catch {}
}

export function initPricingEngine(dataDir = './data') {
  dataDirRef = dataDir;
  // 1. 先加载随包静态目录
  try {
    if (fs.existsSync(BUNDLED_CATALOG_PATH)) {
      indexCatalog(JSON.parse(fs.readFileSync(BUNDLED_CATALOG_PATH, 'utf8')));
    }
  } catch {}
  // 2. 尝试加载磁盘热缓存目录（如比内置更新）
  try {
    const cachedCat = path.join(dataDirRef, 'pricing-catalog-cache.json');
    if (fs.existsSync(cachedCat)) {
      const parsed = JSON.parse(fs.readFileSync(cachedCat, 'utf8'));
      if (parsed && String(parsed.catalogVersion || '') >= String(catalogData.catalogVersion || '')) {
        indexCatalog(parsed);
      }
    }
  } catch {}
  // 3. 加载磁盘汇率缓存
  try {
    const cachedFx = path.join(dataDirRef, 'fx-cache.json');
    if (fs.existsSync(cachedFx)) {
      const parsed = JSON.parse(fs.readFileSync(cachedFx, 'utf8'));
      const rate = Number(parsed?.usd_to_cny);
      if (Number.isFinite(rate) && rate > 3 && rate < 15) {
        fxState.usd_to_cny = rate;
        fxState.source = parsed.source || 'cache';
        fxState.date = parsed.date || null;
        fxState.updated_at = Number(parsed.updated_at || 0);
      }
    }
  } catch {}

  // 4. 启动后异步刷新实时汇率与云端目录（绝不阻塞启动），并每 6 小时自动更新
  refreshFxRate().catch(() => {});
  refreshRemoteCatalog().catch(() => {});
  setInterval(() => {
    refreshFxRate().catch(() => {});
    if (Date.now() - lastCatalogRefreshMs >= REFRESH_TTL_MS) {
      refreshRemoteCatalog().catch(() => {});
    }
  }, REFRESH_TTL_MS).unref();
}
