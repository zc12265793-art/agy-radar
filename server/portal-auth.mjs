/**
 * @fileoverview 家庭组成员门户账号鉴权（scrypt 密码加盐 + HttpOnly HMAC 会话 Cookie + 组注册口令）。
 */
import crypto from 'node:crypto';

const JOIN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SESSION_COOKIE_NAME = 'agy_member_sess';
const SESSION_TTL_SEC = 30 * 86400; // 30 天免重登

export function generateJoinCode(len = 6) {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += JOIN_ALPHABET[crypto.randomInt(0, JOIN_ALPHABET.length)];
  }
  return out;
}

export function timingSafeStrEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function hashPortalPassword(password) {
  const pwd = String(password || '');
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pwd, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPortalPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex || expectedHex.length !== 128) return false;
  try {
    const derived = crypto.scryptSync(String(password || ''), salt, 64, { N: 16384, r: 8, p: 1 });
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function signMemberSession(payloadObj, secret) {
  const now = Math.floor(Date.now() / 1000);
  const full = { ...payloadObj, iat: now, exp: now + SESSION_TTL_SEC };
  const bodyB64 = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(bodyB64).digest('base64url');
  return `${bodyB64}.${sig}`;
}

function parseCookies(cookieHeader) {
  const out = {};
  const raw = String(cookieHeader || '');
  if (!raw) return out;
  for (const seg of raw.split(';')) {
    const idx = seg.indexOf('=');
    if (idx <= 0) continue;
    const k = seg.slice(0, idx).trim();
    const v = seg.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export function verifyMemberSession(cookieHeader, secret) {
  const cookies = parseCookies(cookieHeader);
  const tok = cookies[SESSION_COOKIE_NAME];
  if (!tok || !tok.includes('.')) return null;
  const dot = tok.lastIndexOf('.');
  const bodyB64 = tok.slice(0, dot);
  const sig = tok.slice(dot + 1);
  const expectedSig = crypto.createHmac('sha256', secret).update(bodyB64).digest('base64url');
  if (!timingSafeStrEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (Number(parsed.exp || 0) < Math.floor(Date.now() / 1000)) return null;
    if (!parsed.account_hash || !parsed.member_id || !parsed.group_id) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function buildSessionCookie(token, req, clear = false) {
  const xfProto = String(req?.headers?.['x-forwarded-proto'] || '').toLowerCase();
  const isHttps = xfProto.includes('https') || Boolean(req?.socket?.encrypted);
  const parts = [
    `${SESSION_COOKIE_NAME}=${clear ? '' : token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    clear ? 'Max-Age=0' : `Max-Age=${SESSION_TTL_SEC}`
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

export function isSameOriginRequest(req) {
  const origin = String(req?.headers?.origin || '').trim();
  if (!origin) return true; // 同源或非浏览器客户端
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').trim().toLowerCase();
  if (!host) return false;
  try {
    const u = new URL(origin);
    return u.host.toLowerCase() === host;
  } catch {
    return false;
  }
}
