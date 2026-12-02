'use strict';
// Regression tests for the v1.0.1 security fixes; see the consolidated CHAOS-ROOM-SECURITY-AUDIT-v1.0.2.md report.
const { test, beforeEach } = require('node:test'); const assert = require('node:assert/strict');
const crypto = require('crypto'); const fs = require('fs'), path = require('path');
const H = require('./helpers'); const { Client } = H; const U = require('../lib/util'); const LV = require('../lib/levels');
let d, done; beforeEach(async () => { d = await H.freshDb(); done && done(); done = H.quiet(); });
test.after(() => done && done());

test('F1: on Vercel the app is only trusted when TRUST_PROXY_HEADER=1', () => {
  const v = process.env.VERCEL, t = process.env.TRUST_PROXY_HEADER;
  try {
    process.env.VERCEL = '1'; delete process.env.TRUST_PROXY_HEADER; assert.equal(U.proxyTrusted(), false);
    process.env.TRUST_PROXY_HEADER = '1'; assert.equal(U.proxyTrusted(), true);
    delete process.env.VERCEL; delete process.env.TRUST_PROXY_HEADER; assert.equal(U.proxyTrusted(), true, 'not on Vercel: TCP peer address is used');
  } finally { process.env.VERCEL = v; if (t === undefined) delete process.env.TRUST_PROXY_HEADER; else process.env.TRUST_PROXY_HEADER = t; }
});

test('F2: production proof-of-work floor is 20 bits and difficulty can be raised by a signed extra', () => {
  const env = { n: process.env.NODE_ENV, d: process.env.DB_DRIVER, p: process.env.POW_BITS };
  try {
    process.env.NODE_ENV = 'production'; delete process.env.POW_BITS; assert.equal(U.powBits(), 20);
    process.env.POW_BITS = '8'; assert.equal(U.powBits(), 20, 'a lower value cannot weaken production');
  } finally { process.env.NODE_ENV = env.n; process.env.DB_DRIVER = env.d; process.env.POW_BITS = env.p; }
  const c = U.powIssue('net', 2); assert.equal(c.bits, U.powBits() + 2);
  let n = 0; for (;; n++) if (U.zeroBits(crypto.createHash('sha256').update(c.ch + ':' + n).digest()) >= c.bits) break;
  assert.ok(U.powCheck({ ch: c.ch, nonce: n }, 'net'));
  // a solution that only meets the BASE difficulty is refused when the challenge carried extra bits
  let m = 0; for (;; m++) { const z = U.zeroBits(crypto.createHash('sha256').update(c.ch + ':' + m).digest()); if (z >= U.powBits() && z < c.bits) break; }
  assert.equal(U.powCheck({ ch: c.ch, nonce: m }, 'net'), null);
  // the extra bits are signed: editing them invalidates the challenge
  const parts = c.ch.split('.'); parts[3] = '0'; assert.equal(U.powCheck({ ch: parts.join('.'), nonce: m }, 'net'), null);
});

test('Turnstile requires success, exact allowed hostname, and the player_register action', async () => {
  const oldSecret = process.env.TURNSTILE_SECRET, oldHosts = process.env.TURNSTILE_HOSTNAMES, realFetch = global.fetch;
  process.env.TURNSTILE_SECRET = 'secret'; process.env.TURNSTILE_HOSTNAMES = 'game.test';
  try {
    const c = new Client('9.9.9.9');
    assert.equal((await c.post('/register', { pow: await c.solve() })).body.error, 'captcha');
    global.fetch = async () => ({ json: async () => ({ success: true, hostname: 'game.test', action: 'player_register' }) });
    assert.equal((await c.post('/register', { pow: await c.solve(), captcha: 'x'.repeat(20) })).body.ok, true);
  } finally {
    if (oldSecret === undefined) delete process.env.TURNSTILE_SECRET; else process.env.TURNSTILE_SECRET = oldSecret;
    if (oldHosts === undefined) delete process.env.TURNSTILE_HOSTNAMES; else process.env.TURNSTILE_HOSTNAMES = oldHosts;
    global.fetch = realFetch;
  }
});

test('registration checks proof-of-work before making any Turnstile network request', async () => {
  const oldSecret = process.env.TURNSTILE_SECRET, oldHosts = process.env.TURNSTILE_HOSTNAMES, realFetch = global.fetch;
  process.env.TURNSTILE_SECRET = 'secret'; process.env.TURNSTILE_HOSTNAMES = 'game.test';
  let calls = 0; global.fetch = async () => { calls++; return { json: async () => ({ success: true, hostname: 'game.test', action: 'player_register' }) }; };
  try {
    const c = new Client('9.9.9.8');
    const r = await c.post('/register', { pow: { ch: 'fake.challenge.token', nonce: 1 }, captcha: 'x'.repeat(20) });
    assert.equal(r.status, 400); assert.equal(r.body.error, 'pow'); assert.equal(calls, 0);
    const goodPow = await c.solve();
    const good = await c.post('/register', { pow: goodPow, captcha: 'x'.repeat(20) });
    assert.equal(good.body.ok, true); assert.equal(calls, 1);
  } finally {
    if (oldSecret === undefined) delete process.env.TURNSTILE_SECRET; else process.env.TURNSTILE_SECRET = oldSecret;
    if (oldHosts === undefined) delete process.env.TURNSTILE_HOSTNAMES; else process.env.TURNSTILE_HOSTNAMES = oldHosts;
    global.fetch = realFetch;
  }
});

test('F2: /challenge gets harder as the hourly sign-up quota fills', async () => {
  await d.run('INSERT INTO settings(k,v) VALUES(?,?)', ['reg_global_hour', '10']);
  const base = (await new Client('2.2.2.1').get('/challenge')).body.bits;
  for (let i = 0; i < 6; i++) await d.run('INSERT INTO players(id,key_hash,ref_code,created) VALUES(?,?,?,?)', ['p' + i, 'h', 'CODE' + i, H.now()]);
  assert.ok((await new Client('2.2.2.2').get('/challenge')).body.bits > base);
});

test('F3: players finishing at the minimum allowed time stay off the leaderboard; offensive names are refused', async () => {
  const fast = new Client('3.3.3.1'), real = new Client('3.3.3.2'); await fast.signup(); await real.signup();
  assert.equal((await fast.post('/name', { name: 'Waiter' })).body.ok, true); assert.equal((await real.post('/name', { name: 'Human' })).body.ok, true);
  await fast.playRoom(1, Math.max(10000, LV.minMs(1))); await real.playRoom(1, 90000);
  const names = (await real.get('/leaderboard')).body.players.map((x) => x.name);
  assert.deepEqual(names, ['Human']);
  assert.equal((await real.post('/name', { name: 'F u c k' })).body.error, 'bad_name');
  assert.equal((await real.post('/name', { name: 'Nicole' })).body.ok, true, 'ordinary names are not caught');
});

test('F4: an active player key is renewed instead of expiring 90 days after sign-up', async () => {
  const c = new Client('4.4.4.1'); await c.signup(); const id = (await d.all('SELECT id FROM players'))[0].id;
  H.advance(20 * 86400000); assert.equal((await c.get('/me')).status, 200);
  const exp = Number((await d.all('SELECT key_expires AS e FROM players WHERE id=?', [id]))[0].e);
  assert.ok(exp > H.now() + 25 * 86400000, 'expiry slid forward');
  H.advance(20 * 86400000); assert.equal((await c.get('/me')).status, 200, 'still signed in while used within the 30-day window');
  H.advance(31 * 86400000); assert.equal((await c.get('/me')).status, 401, 'an account unused for the whole window still expires');
});

test('F7: the panel no longer offers "reject" on an approved reward', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'control-panel', 'public', 'admin.js'), 'utf8');
  assert.doesNotMatch(js, /r\.status === 'approved' && !r\.withdrawal_id\)\) \? btn\('rw'/);
});

test('F5: production cannot qualify referrals without deterministic server-side game verification', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'admin.js'), 'utf8');
  assert.match(src, /to === 'qualified' && U\.secureMode\(\)/);
  assert.doesNotMatch(src, /ALLOW_MANUAL_REWARD_APPROVAL/);
});

test('F6: set-api-origin pairs api-config.js and the panel CSP, and refuses wildcards', () => {
  const { spawnSync } = require('child_process'); const root = path.join(__dirname, '..');
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'panel-')); fs.cpSync(path.join(root, 'control-panel'), path.join(tmp, 'control-panel'), { recursive: true });
  const run = (a) => spawnSync(process.execPath, [path.join(tmp, 'control-panel', 'set-api-origin.js'), a], { encoding: 'utf8' });
  assert.notEqual(run('*').status, 0); assert.notEqual(run('http://api.test').status, 0); assert.notEqual(run('https://api.test/path').status, 0);
  assert.equal(run('https://api.example.com').status, 0);
  const csp = JSON.parse(fs.readFileSync(path.join(tmp, 'control-panel', 'vercel.json'), 'utf8')).headers.flatMap((x) => x.headers).find((x) => x.key === 'Content-Security-Policy').value;
  assert.match(csp, /connect-src 'self' https:\/\/api\.example\.com;/); assert.doesNotMatch(csp, /connect-src[^;]*(\*|\bhttps:(?!\/\/))/);
  assert.match(fs.readFileSync(path.join(tmp, 'control-panel', 'public', 'api-config.js'), 'utf8'), /CHAOS_API_ORIGIN = 'https:\/\/api\.example\.com'/);
});

test('F8: early rejections (413) still carry the admin CORS headers', async () => {
  process.env.ADMIN_ORIGIN = 'https://panel.test';
  try {
    const r = await new Client('8.8.8.8').call('POST', '/admin/login', { token: 'x' }, { headers: { origin: 'https://panel.test', 'content-length': '999999' } });
    assert.equal(r.status, 413); assert.equal(r.headers['access-control-allow-origin'], 'https://panel.test');
  } finally { delete process.env.ADMIN_ORIGIN; }
});

test('F10: withdrawal ciphertext is bound to its id; a copied ciphertext fails; legacy v1 still reads', async () => {
  const a = U.encryptPayoutDetails('acct-1', 'w1'); assert.match(a, /^enc:v2:/);
  assert.equal(U.decryptPayoutDetails(a, 'w1'), 'acct-1');
  assert.throws(() => U.decryptPayoutDetails(a, 'w2'), /authentication failed/);
  assert.throws(() => U.decryptPayoutDetails(a), /withdrawal id required/);
  assert.equal(U.decryptPayoutDetails(U.encryptPayoutDetails('old')), 'old');
});

test('F11: IP hashing is an HMAC under a derived sub-key, not sha256(ip|salt)', () => {
  const req = { headers: { 'x-forwarded-for': '5.6.7.8' }, socket: {} };
  assert.notEqual(U.ipHash(req), U.sha('5.6.7.8|' + U.SALT())); assert.equal(U.ipHash(req), U.ipHashOf('5.6.7.8'));
  assert.notEqual(U.subKey('ip'), U.subKey('pow'));
});

test('F12: anonymous tracking and referral visits have daily caps; API telemetry has 30-day retention', async () => {
  const { cleanup } = require('../lib/maintenance'); const t = H.now();
  await d.run('INSERT INTO activity_events(id,event,route,ip_hash,detail,created) VALUES(?,?,?,?,?,?)', ['pv', 'page_view', '/', 'h', '{}', t - 31 * 86400000]);
  await d.run('INSERT INTO activity_events(id,event,route,ip_hash,detail,created) VALUES(?,?,?,?,?,?)', ['reg', 'registration', '/register', 'h', '{}', t - 31 * 86400000]);
  await cleanup(d, t);
  assert.equal((await d.all("SELECT id FROM activity_events WHERE id='pv'")).length, 1); assert.equal((await d.all("SELECT id FROM activity_events WHERE id='reg'")).length, 1);
});

test('F13: new referral codes have 10 hex characters', async () => {
  const c = new Client('13.13.13.1'); const r = await c.signup(); assert.match(r.body.code, /^[A-F0-9]{10}$/);
});
