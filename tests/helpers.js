'use strict';
process.env.NODE_ENV = 'test';
process.env.ALLOW_INSECURE_DEV = '1'; // isolated test harness only; never copy this into deployment settings
// Test harness: calls the real request handler in-process (no network), with a controllable clock and cookie jars.
process.env.DB_DRIVER = process.env.TEST_DATABASE_URL ? 'pg' : 'sqlite';
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;   // never touches the production DB
process.env.HASH_SALT = 'test-salt-test-salt';
process.env.PAYOUT_DETAILS_KEY = 'ab'.repeat(32);
process.env.VERCEL = '1';
process.env.TRUST_PROXY_HEADER = '1';
process.env.ADMIN_TOKEN = 'owner-token-0123456789';
process.env.ADMIN_TOKEN_SUPPORT = 'support-token-0123456789';
process.env.ADMIN_TOKEN_VIEWER = 'viewer-token-0123456789';
process.env.ADMIN_REQUIRE_TOTP = 'false'; // test-only; production defaults to mandatory MFA
process.env.POW_BITS = '16';
delete process.env.ADMIN_TOTP_SECRET; delete process.env.ALERT_WEBHOOK_URL;

const crypto = require('crypto');
const { handler } = require('../lib/app');
const dbm = require('../lib/db');
const U = require('../lib/util');

let clock = 1800000000000;
const realNow = Date.now;
Date.now = () => clock;
const advance = (ms) => { clock += ms; };
const restoreClock = () => { Date.now = realNow; };
const quiet = () => { const l = console.log, e = console.error; console.log = () => {}; console.error = () => {}; return () => { console.log = l; console.error = e; }; };

async function freshDb() {
  dbm.reset();
  const d = await dbm.db();
  if (d.driver === 'pg') for (const t of ['players', 'visits', 'referrals', 'player_rooms', 'rewards', 'withdrawals', 'settings', 'audit', 'ops_alerts', 'rate', 'runs', 'pow_used', 'admin_sessions', 'admin_totp_uses', 'ip_blocks', 'activity_events', 'health_checks', 'api_requests']) await d.run('DELETE FROM ' + t);
  return d;
}

class Client {
  constructor(ip = '1.1.1.1', ua = 'Mozilla/5.0 (Linux; Android 13) Chrome/120 Mobile Safari/537.36') { this.ip = ip; this.ua = ua; this.jar = {}; this.csrf = ''; this.adminSession = ''; this.adminCsrf = ''; }
  async call(method, path, body, extra = {}) {
    const [p, qs] = path.split('?');
    const headers = { host: 'game.test', 'user-agent': this.ua, 'x-forwarded-for': this.ip, 'x-forwarded-proto': 'https' };
    if (method !== 'GET') headers.origin = 'https://game.test';
    if (body !== undefined && body !== null) headers['content-type'] = p === '/csp-report' ? 'application/csp-report' : (Buffer.isBuffer(body) ? 'application/octet-stream' : (typeof body === 'object' ? 'application/json' : 'text/plain'));
    if (this.adminSession) headers.authorization = 'Bearer ' + this.adminSession;
    if (this.adminSession && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && this.adminCsrf) headers['x-admin-csrf'] = this.adminCsrf;
    Object.assign(headers, extra.headers || {});
    const ck = Object.entries(this.jar).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('; '); if (ck) headers.cookie = ck;
    const req = { url: '/api' + p + (qs ? '?' + qs : ''), method, headers, body, socket: {} };
    const out = { status: 0, headers: {}, body: null };
    const res = { statusCode: 200, setHeader(k, v) { out.headers[k.toLowerCase()] = v; }, end(s) { out.body = s ? JSON.parse(s) : null; } };
    await handler(req, res); out.status = res.statusCode;
    for (const sc of [].concat(out.headers['set-cookie'] || [])) { const [kv] = sc.split(';'); const i = kv.indexOf('='); const v = decodeURIComponent(kv.slice(i + 1)); if (/Max-Age=0/.test(sc)) delete this.jar[kv.slice(0, i)]; else this.jar[kv.slice(0, i)] = v; }
    return out;
  }
  get(p, x) { return this.call('GET', p, undefined, x); }
  post(p, b, x) { return this.call('POST', p, b || {}, x); }
  put(p, b, x) { return this.call('PUT', p, b || {}, x); }
  async solve() {
    const ch = (await this.get('/challenge')).body; let n = 0;
    for (;; n++) if (U.zeroBits(crypto.createHash('sha256').update(ch.ch + ':' + n).digest()) >= ch.bits) break;
    return { ch: ch.ch, nonce: n };
  }
  // full sign-up as the browser does it: optional referral visit, proof of work, register
  // (the browser-chosen visitorId no longer exists: identity is a server cookie, the proof comes from /visit)
  async signup(ref = '', opt = {}) {
    let visitProof; if (ref && opt.visit !== false) { const v = await this.post('/visit', { ref }); visitProof = v.body && v.body.proof; }
    if (opt.proof !== undefined) visitProof = opt.proof;
    return this.post('/register', { ref, visitProof, pow: await this.solve() });
  }
  async adminLogin(token, otp) { const r = await this.post('/admin/login', { token, otp }); if (r.body && r.body.session) { this.adminSession = r.body.session; const state = await this.get('/admin/session'); this.adminCsrf = state.body && state.body.csrf || ''; } return r; }
  // play one room the way the game does: start, wait `ms` of server time, report completion
  async playRoom(room, ms = 60000, reportMs = ms) { const s = await this.post('/run/start', { room }); advance(ms); const r = await this.post('/progress', { room, timeMs: reportMs }); return { s, r }; }
  async playRooms(n, ms = 60000) { for (let i = 1; i <= n; i++) { const { r } = await this.playRoom(i, ms); if (!r.body.ok) throw new Error('room ' + i + ' failed: ' + JSON.stringify(r.body)); advance(6000); } }
}
module.exports = { Client, freshDb, advance, quiet, restoreClock, now: () => clock };
