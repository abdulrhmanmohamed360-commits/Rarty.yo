'use strict';
const { test, beforeEach } = require('node:test'); const assert = require('node:assert/strict');
const H = require('./helpers'); const { Client } = H;
let d, done; beforeEach(async () => { d = await H.freshDb(); done && done(); done = H.quiet(); });
test.after(() => done && done());

test('sign-up needs a valid proof of work, which can be used only once', async () => {
  const c = new Client();
  assert.equal((await c.post('/register', {})).body.error, 'pow');
  assert.equal((await c.post('/register', { pow: { ch: 'x.y.z', nonce: 1 } })).body.error, 'pow');
  const pow = await c.solve();
  assert.equal((await c.post('/register', { pow })).status, 200);
  assert.equal((await new Client('9.9.9.9').post('/register', { pow })).body.error, 'pow', 'replay must fail');
});
test('the player key is an HttpOnly cookie and is never returned to JavaScript', async () => {
  const c = new Client(); const r = await c.signup();
  assert.equal(r.status, 200); assert.equal(r.body.key, undefined);
  const pc = [].concat(r.headers['set-cookie']).find((x) => x.startsWith('cr='));
  assert.match(pc, /HttpOnly/); assert.match(pc, /SameSite=Lax/); assert.match(pc, /Secure/);
  assert.equal((await c.get('/me')).status, 200);
  assert.equal((await new Client().get('/me')).status, 401);
});
test('legacy player identity headers are rejected; only the HttpOnly cookie authenticates', async () => {
  const c = new Client(); await c.signup();
  const [id, key] = c.jar.cr.split('.');
  const old = new Client();
  const r = await old.get('/me', { headers: { 'x-player-id': id, 'x-player-key': key } });
  assert.equal(r.status, 401);
  assert.equal((await c.get('/me')).status, 200);
});
test('scripts and bots cannot create accounts', async () => {
  for (const ua of ['curl/8.1', 'python-requests/2.31', 'Googlebot/2.1', '']) { const c = new Client('2.2.2.2', ua); assert.equal((await c.post('/register', { pow: await c.solve() })).status, 403, ua); }
});
test('cross-site requests are refused', async () => {
  const c = new Client(); const r = await c.post('/register', {}, { headers: { origin: 'https://evil.test' } });
  assert.equal(r.status, 403); assert.equal(r.body.error, 'bad_origin');
});
test('per-network daily account cap is enforced', async () => {
  await d.run("INSERT INTO settings(k,v) VALUES('acct_limit_day','3')");
  const codes = []; for (let i = 0; i < 6; i++) codes.push((await new Client('5.5.5.5').signup()).status);
  assert.deepEqual(codes, [200, 200, 200, 429, 429, 429]);
  assert.equal((await new Client('6.6.6.6').signup()).status, 200, 'another network is unaffected');
  H.advance(86400000 + 1000); assert.equal((await new Client('5.5.5.5').signup()).status, 200, 'window slides');
});
test('global hourly account cap is enforced', async () => {
  await d.run("INSERT INTO settings(k,v) VALUES('reg_global_hour','4')");
  const r = []; for (let i = 0; i < 6; i++) r.push((await new Client('7.7.7.' + i).signup()).status);
  assert.deepEqual(r, [200, 200, 200, 200, 429, 429]);
});
test('parallel sign-ups cannot slip past the cap (race condition)', async () => {
  await d.run("INSERT INTO settings(k,v) VALUES('acct_limit_day','5')");
  const clients = Array.from({ length: 25 }, () => new Client('8.8.8.8'));
  const pows = await Promise.all(clients.map((c) => c.solve()));
  const res = await Promise.all(clients.map((c, i) => c.post('/register', { pow: pows[i] })));
  assert.equal(res.filter((x) => x.status === 200).length, 5);
  assert.equal((await d.all('SELECT COUNT(*) AS c FROM players'))[0].c, 5);
});
test('health works without a database call; deep health checks the database', async () => {
  const c = new Client(); const a = await c.get('/health'); await c.adminLogin(process.env.ADMIN_TOKEN); const b = await c.get('/health?deep=1');
  assert.equal(a.body.ok, true); assert.equal(b.body.db, 'ok'); assert.equal(a.body.version, undefined, 'public health must not disclose version');
  assert.equal(a.body.salt, undefined); assert.equal(a.body.admin, undefined); assert.equal(a.body.driver, undefined);
});
test('requests through a proxy/CDN (Host differs, x-forwarded-host matches the Origin) are accepted', async () => {
  const c = new Client(); const r = await c.post('/visit', { ref: 'ABC' }, { headers: { host: 'origin.internal', 'x-forwarded-host': 'game.test' } });
  assert.equal(r.status, 200);
});

test('a network rejected by its own quota does not consume the global sign-up quota', async () => {
  const c1 = new Client('71.0.0.1'), c2 = new Client('71.0.0.2');
  await d.run('INSERT INTO settings(k,v) VALUES(?,?)', ['acct_limit_day', '1']);
  await d.run('INSERT INTO settings(k,v) VALUES(?,?)', ['reg_global_hour', '2']);
  assert.equal((await c1.signup()).status, 200);
  assert.equal((await c1.signup()).status, 429, 'same network is over its cap');
  assert.equal((await c2.signup()).status, 200, 'other network can still use the global slot');
});

test('browser client never sends legacy player credential headers', () => {
  const source = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'referral.js'), 'utf8');
  assert.doesNotMatch(source, /x-player-id|x-player-key/);
  assert.match(source, /del\('id'\); del\('key'\)/);
});


test('API refuses multipart and binary uploads because no upload route exists', async () => {
  const c = new Client();
  const multipart = await c.post('/visit', { ref: 'ABC' }, { headers: { 'content-type': 'multipart/form-data; boundary=x' } });
  assert.equal(multipart.status, 415); assert.equal(multipart.body.error, 'unsupported_media_type');
  const binary = await c.post('/visit', Buffer.from('MZ executable'), { headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(binary.status, 415);
});

test('API rejects oversized request bodies before database initialization', async () => {
  const c = new Client();
  const r = await c.call('POST', '/visit', 'x'.repeat(17000), { headers: { 'content-type': 'application/json' } });
  assert.equal(r.status, 413); assert.equal(r.body.error, 'payload_too_large');
});

test('non-JSON API bodies are refused even when Content-Type is missing', async () => {
  const c = new Client();
  const r = await c.call('POST', '/visit', 'ref=ABC', { headers: { 'content-type': '' } });
  assert.equal(r.status, 415); assert.equal(r.body.error, 'json_required');
});

test('player credential is rejected after its server-side expiry', async () => {
  const c = new Client(); await c.signup(); const id = c.jar.cr.split('.')[0];
  await d.run('UPDATE players SET key_expires=? WHERE id=?', [H.now() - 1, id]);
  assert.equal((await c.get('/me')).status, 401);
});

test('player names are normalized and Unicode bidi/control characters are stripped', async () => {
  const c = new Client(); await c.signup();
  const r = await c.post('/name', { name: '  ا‮سم<bad>  ' });
  assert.equal(r.status, 200);
  assert.equal(r.body.name, 'اسمbad');
});


test('public registration response never exposes the internal player id or credential material', async () => {
  const c = new Client('45.1.1.1');
  const r = await c.signup();
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['code', 'ok']);
  assert.equal(typeof c.jar.cr, 'string');
  assert.ok(c.jar.cr.includes('.'), 'player credential remains only in the HttpOnly cookie');
  assert.doesNotMatch(JSON.stringify(r.body), /player|token|secret|key_hash|ip_hash/i);
});


test('player logout revokes the server credential and expires the HttpOnly cookie', async () => {
  const c = new Client(); await c.signup();
  const credential = c.jar.cr, id = credential.split('.')[0];
  const before = (await d.all('SELECT key_hash,key_expires FROM players WHERE id=?', [id]))[0];
  const r = await c.post('/logout');
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true });
  assert.equal(c.jar.cr, undefined, 'browser cookie is cleared');
  assert.match([].concat(r.headers['set-cookie']).join('; '), /cr=; .*Max-Age=0/);
  const after = (await d.all('SELECT key_hash,key_expires FROM players WHERE id=?', [id]))[0];
  assert.notEqual(after.key_hash, before.key_hash, 'stored credential hash is rotated');
  assert.ok(Number(after.key_expires) <= H.now(), 'credential is expired server-side');
  const replay = new Client(); replay.jar.cr = credential;
  assert.equal((await replay.get('/me')).status, 401, 'copied old cookie no longer works');
});

test('logout is safe when no player cookie is present', async () => {
  const c = new Client();
  assert.deepEqual((await c.post('/logout')).body, { ok: true });
});

test('Cloudflare Turnstile client uses a public site key, submits its token, and keeps the secret server-side', () => {
  const fs = require('node:fs'), path = require('node:path');
  const root = path.join(__dirname, '..', 'public');
  const config = fs.readFileSync(path.join(root, 'turnstile-config.js'), 'utf8');
  const client = fs.readFileSync(path.join(root, 'referral.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(config, /CHAOS_TURNSTILE_SITE_KEY/);
  assert.doesNotMatch(config, /TURNSTILE_SECRET/);
  assert.match(client, /captcha:\s*captcha/);
  assert.match(client, /challenges\.cloudflare\.com\/turnstile\/v0\/api\.js/);
  assert.match(html, /turnstile-box/);
});
