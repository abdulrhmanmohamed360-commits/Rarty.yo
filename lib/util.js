'use strict';
const crypto = require('crypto');
const net = require('node:net');
const Redis = require('./redis');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const hmac = (secret, s) => crypto.createHmac('sha256', String(secret)).update(String(s)).digest('hex');
const uid = () => crypto.randomUUID();
const rnd = (n = 24) => crypto.randomBytes(n).toString('hex');
const now = () => Date.now();                       // always read Date.now() at call time (tests replace it)
const SALT = () => process.env.HASH_SALT || '';
// Production-safe defaults: only an explicit local-development opt-out may relax controls.
// NODE_ENV=test is permitted only with SQLite fixtures (enforced by the API handler).
const secureMode = () => (process.env.VERCEL === '1' && ['production', 'preview'].includes(process.env.VERCEL_ENV)) || process.env.NODE_ENV === 'production' || (process.env.NODE_ENV === 'test' ? process.env.DB_DRIVER !== 'sqlite' : process.env.ALLOW_INSECURE_DEV !== '1');
const eq = (a, b) => crypto.timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));
const num = (v) => Number(v || 0);
const pos = (v) => { const n = Number(v); return v !== undefined && v !== null && v !== '' && isFinite(n) && n > 0 ? n : null; };
const clean = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);

// ---- bots / user agents ----
// "Soft" list: such visitors never earn referral credit. "Hard" list: they cannot create accounts at all.
const BOT_SOFT = /\bbot\b|[a-z]bot\/|crawl|spider|headless|curl|wget|python|scrapy|phantom|lighthouse|facebookexternalhit|preview|httpclient|axios|node-fetch/i;
const BOT_HARD = /curl|wget|python|scrapy|phantom|headless|httpclient|axios|node-fetch|go-http|java\/|okhttp\/\d|libwww|crawl|spider|[a-z]bot\/|facebookexternalhit|lighthouse/i;

// ---- client address ----
// On Vercel the platform sets these headers itself (a client cannot forge them). On other hosts a proxy must do the same.
function normIp(ip) {
  ip = String(ip || '').trim().toLowerCase().split('%')[0];
  if (!ip.includes(':')) return ip;
  // Convert an IPv4 dotted tail to two hexadecimal groups first. This also
  // handles expanded IPv4-mapped forms such as 0:0:0:0:0:ffff:192.0.2.1.
  const dottedTail = ip.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dottedTail) {
    const octets = dottedTail[2].split('.').map(Number);
    if (octets.some(x => !Number.isInteger(x) || x < 0 || x > 255)) return ip;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = dottedTail[1] + hi + ':' + lo;
  }
  // Canonicalize IPv6 before bucketing: group subscribers by /48 so rotating
  // delegated /64 prefixes inside a common /48 cannot evade network limits.
  // Expand :: safely and reject malformed values without throwing.
  const halves = ip.split('::');
  if (halves.length > 2) return ip;
  const parseSide = side => side ? side.split(':') : [];
  let left = parseSide(halves[0]), right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (left.concat(right).some(x => !/^[0-9a-f]{1,4}$/.test(x))) return ip;
  let groups;
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return ip;
    groups = left.concat(Array(missing).fill('0'), right);
  } else {
    if (left.length !== 8) return ip;
    groups = left;
  }
  if (groups.length !== 8) return ip;
  // IPv4-mapped IPv6 has exactly five zero groups followed by ffff.
  // Normalize both compressed and fully expanded spellings to the IPv4 identity.
  if (groups.slice(0, 5).every(x => parseInt(x, 16) === 0) && parseInt(groups[5], 16) === 0xffff) {
    const hi = parseInt(groups[6], 16), lo = parseInt(groups[7], 16);
    return [(hi >>> 8) & 255, hi & 255, (lo >>> 8) & 255, lo & 255].join('.');
  }
  return groups.slice(0, 3).map(x => parseInt(x, 16).toString(16).padStart(4, '0')).join(':') + '::/48';
}
function ipOf(req) {
  const h = req.headers || {};
  // Trust a single platform-generated header only when running on Vercel. On every other
  // host, use the TCP peer address; never trust client-supplied X-Forwarded-For/X-Real-IP.
  const v = process.env.VERCEL === '1' && process.env.TRUST_PROXY_HEADER === '1'
    ? (h['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '')
    : ((req.socket && req.socket.remoteAddress) || '');
  return normIp(String(v).split(',')[0]);
}
// Finding 11: the IP hash is an HMAC under a purpose-specific sub-key derived from HASH_SALT, not sha256(ip|salt).
// A leaked salt alone no longer yields a cheap IPv4 lookup table for every other hash type in the system.
const subKey = (purpose) => hmac(SALT(), 'chaos-room:' + purpose + ':v2');
const ipHashOf = (ip) => hmac(subKey('ip'), normIp(ip));
const ipHash = (req) => ipHashOf(ipOf(req));
// Finding 1: on Vercel the client address is only correct when the platform header is trusted.
const proxyTrusted = () => process.env.VERCEL !== '1' || process.env.TRUST_PROXY_HEADER === '1';

// ---- cookies / origin ----
const isHttps = (req) => String((req.headers || {})['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || !!(req.socket && req.socket.encrypted);
function cookies(req) {
  const o = {}; String((req.headers || {}).cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('='); if (i < 1) return;
    try { o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch (e) { /* ignore bad cookie */ }
  }); return o;
}
function cookieStr(req, name, val, { maxAge, path = '/', sameSite = 'Lax' }) {
  return `${name}=${encodeURIComponent(val)}; Path=${path}; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
}
// Several cookies in one response (the player cookie and the visitor cookie can be set together).
function addCookie(res, str) { res._cookies = (res._cookies || []).concat(str); res.setHeader('Set-Cookie', res._cookies.length > 1 ? res._cookies : res._cookies[0]); }
// CSRF defence for state-changing requests: a browser always tells us where the request came from.
function sameOrigin(req) {
  const h = req.headers || {};
  if (h.origin) {
    try { const o = new URL(h.origin).host; return o === h.host || o === String(h['x-forwarded-host'] || '').split(',')[0].trim(); }   // x-forwarded-host: site behind a proxy/CDN
    catch (e) { return false; }
  }
  const sf = h['sec-fetch-site']; if (sf) return sf === 'same-origin' || sf === 'none';
  return false;                                      // fail closed when a state-changing request has no verifiable origin
}

// ---- proof of work (sign-up) ----
// Challenge = "<expires>.<random>.<hmac>"; solution = nonce such that sha256("<challenge>:<nonce>") has >= bits leading zero bits.
// Never allow an operator typo (e.g. POW_BITS=0) to disable proof-of-work.
// Values below 16 fall back to the secure baseline; values above 24 are capped.
// Finding 2: production floor is 20 bits (about 1M hashes per sign-up); local SQLite tests keep 16 so the suite stays fast.
const powFloor = () => (secureMode() ? 20 : 16);
const powBits = () => { const n = Number(process.env.POW_BITS === undefined ? powFloor() : process.env.POW_BITS); return Number.isFinite(n) ? Math.max(powFloor(), Math.min(24, Math.floor(n))) : powFloor(); };
const powKey = () => subKey('pow');
// Challenge = "<expires>.<random>.<network>.<extraBits>.<hmac>". extraBits is signed, so the server can raise the difficulty
// while the site is under sign-up pressure instead of simply locking every real user out (finding 2).
function powIssue(networkHash = '', extraBits = 0) {
  // Bind each challenge to the issuing network so a solved token cannot be replayed from another IP/network.
  const extra = Math.max(0, Math.min(4, Math.floor(Number(extraBits) || 0)));
  const body = (now() + 300000) + '.' + rnd(8) + '.' + String(networkHash) + '.' + extra;
  return { ch: body + '.' + hmac(powKey(), body).slice(0, 32), bits: Math.min(24, powBits() + extra) };
}
function zeroBits(buf) { let n = 0; for (const b of buf) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; } return n; }
// returns the challenge id when the solution is valid (caller must still mark it used), otherwise null
function powCheck(p, networkHash = '') {
  if (!p || typeof p.ch !== 'string' || p.ch.length > 240 || p.nonce === undefined || String(p.nonce).length > 20) return null;
  const parts = p.ch.split('.'); if (parts.length !== 5) return null;
  const body = parts.slice(0, 4).join('.');
  if (parts[2] !== String(networkHash) || !eq(hmac(powKey(), body).slice(0, 32), parts[4]) || Number(parts[0]) < now()) return null;
  const extra = Math.max(0, Math.min(4, Math.floor(Number(parts[3]) || 0)));
  const digest = crypto.createHash('sha256').update(p.ch + ':' + String(p.nonce)).digest();
  return zeroBits(digest) >= Math.min(24, powBits() + extra) ? sha(p.ch) : null;
}

// ---- TOTP (RFC 6238) for the optional admin second factor ----
function b32(s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; const out = [];
  for (const ch of String(s).toUpperCase().replace(/[^A-Z2-7]/g, '')) bits += A.indexOf(ch).toString(2).padStart(5, '0');
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
function totp(secret, t = now(), digits = 6) {
  const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(Math.floor(t / 30000)));
  const h = crypto.createHmac('sha1', b32(secret)).update(c).digest(), o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** digits).padStart(digits, '0');
}
function validTotpSecret(secret) {
  return typeof secret === 'string' && /^[A-Z2-7]{16,128}$/i.test(secret) && b32(secret).length >= 10;
}
function totpStep(secret, code, t = now()) {
  if (!validTotpSecret(secret) || !/^\d{6}$/.test(String(code || '').replace(/\s/g, ''))) return null;
  const current = Math.floor(t / 30000), supplied = String(code).replace(/\s/g, '');
  for (const step of [current, current - 1, current + 1]) {
    if (step >= 0 && eq(totp(secret, step * 30000), supplied)) return step;
  }
  return null;
}
const totpOk = (secret, code) => totpStep(secret, code) !== null;

// Encrypt payout destinations at application level so a database/backup read does not expose them.
function payoutKey() {
  const raw = process.env.PAYOUT_DETAILS_KEY || '';
  if (!/^[a-f0-9]{64}$/i.test(raw)) return null;
  return Buffer.from(raw, 'hex');
}
function payoutKeys() {
  return [process.env.PAYOUT_DETAILS_KEY, ...(process.env.PAYOUT_DETAILS_KEY_PREVIOUS || '').split(',')]
    .filter((x) => /^[a-f0-9]{64}$/i.test(String(x || ''))).map((x) => Buffer.from(x, 'hex'));
}
// Finding 10: new ciphertexts (enc:v2) are bound to the withdrawal id with GCM additional authenticated data, so a
// ciphertext copied from one withdrawal row to another fails authentication. enc:v1 (no AAD) stays readable for old rows.
function encryptPayoutDetails(value, withdrawalId) {
  const key = payoutKey();
  if (!key) throw new Error('payout details encryption is not configured');
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  if (withdrawalId !== undefined && withdrawalId !== null) cipher.setAAD(Buffer.from('withdrawal:' + String(withdrawalId), 'utf8'));
  const data = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return (withdrawalId !== undefined && withdrawalId !== null ? 'enc:v2:' : 'enc:v1:') + [iv, cipher.getAuthTag(), data].map((x) => x.toString('base64url')).join(':');
}
function decryptPayoutDetails(value, withdrawalId) {
  const text = String(value || '');
  const v2 = text.startsWith('enc:v2:');
  if (!v2 && !text.startsWith('enc:v1:')) {
    if (secureMode()) throw new Error('unencrypted legacy payout details require migration');
    return text; // local test fixtures / pre-encryption legacy data only
  }
  if (v2 && (withdrawalId === undefined || withdrawalId === null)) throw new Error('withdrawal id required to decrypt payout details');
  const keys = payoutKeys();
  if (!keys.length) throw new Error('payout details decryption is not configured');
  const parts = text.split(':');
  if (parts.length !== 5) throw new Error('invalid encrypted payout details');
  const iv = Buffer.from(parts[2], 'base64url'), tag = Buffer.from(parts[3], 'base64url'), data = Buffer.from(parts[4], 'base64url');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('invalid encrypted payout details');
  for (const key of keys) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      if (v2) decipher.setAAD(Buffer.from('withdrawal:' + String(withdrawalId), 'utf8'));
      decipher.setAuthTag(tag); return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch (_) { /* try the configured previous key during a controlled rotation window */ }
  }
  throw new Error('payout details authentication failed');
}

// ---- structured logs + owner-only Telegram / email notifications ----
// Delivery destinations and credentials are deployment secrets. No caller can choose a recipient or URL.
const alertLastSent = new Map();
function log(event, data) { try { console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data })); } catch (e) { /* never throw from logging */ } }
function alertText(value) {
  // Alert text is operational metadata only; remove control chars and cap length to avoid log/header injection.
  return String(value || 'Operational event').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').slice(0, 700);
}
function validEmail(value) { return typeof value === 'string' && value.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value); }
async function sendAlert(value, category = 'general') {
  const message = '[CHAOS ROOM] ' + alertText(value);
  const key = String(category || 'general').replace(/[^a-z0-9_-]/gi, '').slice(0, 40) || 'general';
  if (Redis.configured()) {
    try { if (await Redis.limited('alert:' + key, 1, 60000)) return { skipped: 'throttled' }; }
    catch (_) { /* fall back to process-local throttle if Redis is unavailable */ }
  }
  const previous = alertLastSent.get(key) || 0;
  if (now() - previous < 60000) return { skipped: 'throttled' };
  const telegramToken = process.env.ALERT_TELEGRAM_BOT_TOKEN || '';
  const telegramChat = process.env.ALERT_TELEGRAM_CHAT_ID || '';
  const emailKey = process.env.ALERT_EMAIL_API_KEY || '';
  const emailTo = process.env.ALERT_EMAIL_TO || '';
  const emailFrom = process.env.ALERT_EMAIL_FROM || '';
  const telegramReady = /^\d{5,15}:[A-Za-z0-9_-]{20,}$/.test(telegramToken) && /^-?\d{1,20}$/.test(telegramChat);
  const emailReady = /^re_[A-Za-z0-9_-]{20,}$/.test(emailKey) && validEmail(emailTo) && validEmail(emailFrom);
  if ((!telegramReady && !emailReady) || typeof fetch !== 'function') return { skipped: 'not_configured' };
  alertLastSent.set(key, now());
  // Bound the in-memory dedupe map in long-lived server instances.
  if (alertLastSent.size > 500) for (const [k, t] of alertLastSent) if (now() - t > 3600000) alertLastSent.delete(k);
  const tasks = [];
  if (telegramReady) tasks.push((async () => {
    const response = await fetch('https://api.telegram.org/bot' + telegramToken + '/sendMessage', {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: telegramChat, text: message, disable_web_page_preview: true }), signal: AbortSignal.timeout(4000)
    });
    if (!response.ok) throw new Error('telegram_delivery_failed');
    const payload = await response.json().catch(() => null);
    if (!payload || payload.ok !== true) throw new Error('telegram_delivery_failed');
    return 'telegram';
  })());
  if (emailReady) tasks.push((async () => {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST', redirect: 'error', headers: { 'Authorization': 'Bearer ' + emailKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: emailFrom, to: [emailTo], subject: 'CHAOS ROOM alert', text: message }), signal: AbortSignal.timeout(4000)
    });
    if (!response.ok) throw new Error('email_delivery_failed');
    return 'email';
  })());
  const results = await Promise.allSettled(tasks);
  const sent = results.filter(x => x.status === 'fulfilled').map(x => x.value);
  const failed = results.filter(x => x.status === 'rejected').length;
  if (failed) log('alert_delivery_failed', { category: key, failed });
  return { sent, failed };
}
function alert(value, category = 'general') {
  // Critical call sites await this promise so serverless runtimes cannot freeze the function
  // immediately after the HTTP response. Provider calls are bounded to four seconds.
  return sendAlert(value, category);
}

module.exports = { sha, hmac, uid, rnd, now, SALT, secureMode, eq, num, pos, clean, BOT_SOFT, BOT_HARD, normIp, ipOf, ipHash, ipHashOf, proxyTrusted, subKey, isHttps, cookies, cookieStr, addCookie, sameOrigin, powIssue, powCheck, powBits, powFloor, zeroBits, totp, totpOk, totpStep, validTotpSecret, encryptPayoutDetails, decryptPayoutDetails, log, alert, sendAlert };
