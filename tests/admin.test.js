'use strict';
const { test, beforeEach } = require('node:test'); const assert = require('node:assert/strict');
const H = require('./helpers'); const { Client } = H; const U = require('../lib/util');
let d, done; beforeEach(async () => { d = await H.freshDb(); done && done(); done = H.quiet(); delete process.env.ADMIN_TOTP_SECRET; });
test.after(() => done && done());
const OWNER = process.env.ADMIN_TOKEN, SUPPORT = process.env.ADMIN_TOKEN_SUPPORT, VIEWER = process.env.ADMIN_TOKEN_VIEWER;

test('admin API needs a session; the old Bearer header no longer works', async () => {
  const c = new Client();
  assert.equal((await c.get('/admin/overview')).status, 401);
  assert.equal((await c.get('/admin/overview', { headers: { authorization: 'Bearer ' + OWNER } })).status, 401);
});
test('separate control panel gets an opaque in-memory bearer session; only a hash is stored', async () => {
  const c = new Client(); const r = await c.adminLogin(OWNER);
  assert.equal(r.status, 200); assert.equal(r.body.role, 'owner'); assert.ok(r.body.session);
  assert.equal(c.jar.cra, undefined, 'no admin cookie is issued');
  assert.equal((await c.get('/admin/overview')).status, 200);
  const rows = JSON.stringify(await d.all('SELECT * FROM admin_sessions')); assert.ok(!rows.includes(r.body.session), 'only a hash of the session id is stored');
});
test('admin mutations require the session CSRF token and reject missing or forged tokens', async () => {
  const c = new Client(); await c.adminLogin(OWNER);
  assert.ok(c.adminCsrf);
  const missing = await c.call('PUT', '/admin/settings', { reward_amount: 5 }, { headers: { 'x-admin-csrf': '' } });
  assert.equal(missing.status, 403); assert.equal(missing.body.error, 'csrf');
  const forged = await c.call('PUT', '/admin/settings', { reward_amount: 5 }, { headers: { 'x-admin-csrf': 'f'.repeat(32) } });
  assert.equal(forged.status, 403); assert.equal(forged.body.error, 'csrf');
  assert.equal((await c.put('/admin/settings', { reward_amount: 5 })).status, 200);
});

test('wrong token locks the network after 10 attempts', async () => {
  const c = new Client('3.3.3.3'); const r = []; for (let i = 0; i < 12; i++) r.push((await c.adminLogin('nope' + i)).status);
  assert.deepEqual(r, [401, 401, 401, 401, 401, 401, 401, 401, 401, 401, 429, 429]);
  assert.equal((await c.adminLogin(OWNER)).status, 429, 'even the right token is refused while locked');
  H.advance(11 * 60000); assert.equal((await c.adminLogin(OWNER)).status, 200);
});
test('bearer session authorizes changes; cross-origin admin calls require exact ADMIN_ORIGIN', async () => {
  const c = new Client(); await c.adminLogin(OWNER);
  assert.equal((await c.put('/admin/settings', { reward_amount: 5 }, { headers: { origin: 'https://evil.test' } })).body.error, 'bad_origin');
  process.env.ADMIN_ORIGIN = 'https://chaos-control.vercel.app';
  assert.equal((await c.put('/admin/settings', { reward_amount: 5 }, { headers: { origin: 'https://chaos-control.vercel.app' } })).status, 200);
  assert.equal((await c.put('/admin/settings', { reward_amount: 6 }, { headers: { origin: 'https://game.test' } })).status, 403, 'public game origin is no longer trusted');
  assert.equal((await c.put('/admin/settings', { reward_amount: 7 }, { headers: { origin: 'https://evil.test' } })).status, 403);
  delete process.env.ADMIN_ORIGIN;
});
test('separate admin origin preflight is allowlisted and other origins are rejected', async () => {
  process.env.ADMIN_ORIGIN = 'https://chaos-control.vercel.app';
  const c = new Client();
  const ok = await c.call('OPTIONS', '/admin/login', undefined, { headers: { origin: 'https://chaos-control.vercel.app', 'access-control-request-method': 'POST' } });
  assert.equal(ok.status, 204); assert.equal(ok.headers['access-control-allow-origin'], 'https://chaos-control.vercel.app');
  const bad = await c.call('OPTIONS', '/admin/login', undefined, { headers: { origin: 'https://evil.test' } });
  assert.equal(bad.status, 403); delete process.env.ADMIN_ORIGIN;
});
test('single-owner model rejects legacy support and viewer tokens', async () => {
  const support = new Client('4.0.0.2'), viewer = new Client('4.0.0.1'), owner = new Client('4.0.0.3');
  assert.equal((await support.adminLogin(SUPPORT)).status, 401);
  assert.equal((await viewer.adminLogin(VIEWER)).status, 401);
  assert.equal((await owner.adminLogin(OWNER)).status, 200);
  assert.equal((await owner.put('/admin/settings', { reward_amount: 9 })).status, 200);
  const p = new Client(); await p.signup(); const id = p.jar.cr.split('.')[0];
  await d.run("INSERT INTO withdrawals(id,player_id,amount,details,status,created,updated) VALUES('w1',?,5,'01000000000','requested',1,1)", [id]);
  const listed = await owner.get('/admin/withdrawals');
  assert.equal(listed.body[0].details, undefined, 'payout destination is not decrypted in the bulk list');
  const details = await owner.get('/admin/withdrawals/w1/details');
  assert.equal(details.status, 200);
  assert.equal(details.body.details, '01000000000');
  assert.equal(details.body.amount, 5);
  const auditRows = await d.all("SELECT action FROM audit WHERE action='withdrawal_details_viewed'");
  assert.equal(auditRows.length, 1, 'payout detail access is audited');
});
test('TOTP is required when configured; wrong or missing codes are refused', async () => {
  process.env.ADMIN_TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const c = new Client('4.1.0.1');
  assert.equal((await c.adminLogin(OWNER)).status, 401);
  assert.equal((await c.adminLogin(OWNER, '000000')).status, 401);
  assert.equal((await c.adminLogin(OWNER, U.totp(process.env.ADMIN_TOTP_SECRET))).status, 200);
});
test('the same TOTP time-step cannot be replayed for a second admin login', async () => {
  process.env.ADMIN_TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const c1 = new Client('4.1.0.10'), c2 = new Client('4.1.0.11');
  const code = U.totp(process.env.ADMIN_TOTP_SECRET);
  assert.equal((await c1.adminLogin(OWNER, code)).status, 200);
  assert.equal((await c2.adminLogin(OWNER, code)).status, 401);
  H.advance(30000);
  assert.equal((await c2.adminLogin(OWNER, U.totp(process.env.ADMIN_TOTP_SECRET))).status, 200);
});
test('production mode fails closed when the owner TOTP secret is missing', async () => {
  process.env.ADMIN_REQUIRE_TOTP = 'true';
  delete process.env.ADMIN_TOTP_SECRET;
  const c = new Client('4.1.0.2');
  assert.equal((await c.adminLogin(OWNER)).status, 401);
  process.env.ADMIN_TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal((await c.adminLogin(OWNER)).status, 401);
  assert.equal((await c.adminLogin(OWNER, U.totp(process.env.ADMIN_TOTP_SECRET))).status, 200);
  process.env.ADMIN_REQUIRE_TOTP = 'false';
});
test('logout kills the session', async () => {
  const c = new Client(); await c.adminLogin(OWNER);
  assert.equal((await c.post('/admin/logout')).status, 200);
  assert.equal((await c.get('/admin/overview')).status, 401);
});
test('sessions expire', async () => {
  const c = new Client(); await c.adminLogin(OWNER); H.advance(9 * 3600000);
  assert.equal((await c.get('/admin/overview')).status, 401);
});
test('audit trail records logins, failures and before/after values', async () => {
  const bad = new Client('4.2.0.1'); await bad.adminLogin('wrong');
  const c = new Client('4.2.0.2'); await c.adminLogin(OWNER); await c.put('/admin/settings', { reward_amount: 5, currency: 'EGP' }); H.advance(1000); await c.put('/admin/settings', { reward_amount: 7 });
  const a = (await c.get('/admin/audit')).body;
  assert.ok(a.some((x) => x.action === 'login_failed')); assert.ok(a.some((x) => x.action === 'login' && x.actor === 'owner'));
  const st = a.filter((x) => x.action === 'settings').map((x) => JSON.parse(x.detail));
  assert.deepEqual(st[0].reward_amount, [5, 7]); assert.deepEqual(st[1].reward_amount, [null, 5]);   // newest first
  assert.ok((await d.all('SELECT ip_hash FROM audit WHERE ip_hash IS NOT NULL')).length > 0);
});
test('invalid settings are rejected as a whole (nothing is half-applied)', async () => {
  const c = new Client(); await c.adminLogin(OWNER);
  assert.equal((await c.put('/admin/settings', { reward_amount: 5, min_withdrawal: -3 })).status, 400);
  assert.equal((await c.get('/admin/settings')).body.reward_amount, null);
});

test('fractional referral counts and oversized numeric values are validated without truncation', async () => {
  const c = new Client(); await c.adminLogin(OWNER);
  assert.equal((await c.put('/admin/settings', { visits_per_reward: 0.1 })).status, 400);
  assert.equal((await c.put('/admin/settings', { reward_amount: '100000' })).status, 200);
  assert.equal((await c.get('/admin/settings')).body.reward_amount, 100000);
});

test('admin session is revoked when used from a different network', async () => {
  const c1 = new Client('4.9.0.1'); await c1.adminLogin(OWNER);
  const c2 = new Client('4.9.0.2'); c2.adminSession = c1.adminSession;
  assert.equal((await c2.get('/admin/overview')).status, 401);
  assert.equal((await c1.get('/admin/overview')).status, 401, 'mismatched session was revoked');
});

test('legacy support token cannot approve or reject monetary rewards', async () => {
  const p = new Client(); await p.signup(); const pid = p.jar.cr.split('.')[0];
  await d.run("INSERT INTO rewards(id,referrer_id,block_index,amount,status,created,updated) VALUES('reward-support',?,1,10,'pending',1,1)", [pid]);
  const s = new Client();
  assert.equal((await s.adminLogin(SUPPORT)).status, 401);
});

test('deep health endpoint is owner-only', async () => {
  const anonymous = new Client(); assert.equal((await anonymous.get('/health?deep=1')).status, 401);
  const support = new Client(); assert.equal((await support.adminLogin(SUPPORT)).status, 401);
  const owner = new Client(); await owner.adminLogin(OWNER); assert.equal((await owner.get('/health?deep=1')).status, 200);
});

test('owner can run bounded retention cleanup; cleanup requires confirmation and is audited', async () => {
  const owner = new Client(); await owner.adminLogin(OWNER);
  const old = Date.now() - 400 * 86400000;
  await d.run("INSERT INTO activity_events(id,event,route,ip_hash,detail,created) VALUES('old-event','page_view','/old','hash','old',?)", [old]);
  await d.run("INSERT INTO api_requests(id,method,route,status,duration_ms,ip_hash,created) VALUES('old-request','GET','/old',200,1,'hash',?)", [old]);
  await d.run("INSERT INTO health_checks(id,db_status,db_ms,redis_status,redis_ms,created) VALUES('old-health','ok',1,'not_configured',NULL,?)", [old]);
  await d.run("INSERT INTO audit(id,actor,action,detail,created,ip_hash) VALUES('old-audit','owner','old','{}',?,'hash')", [old]);
  const missing = await owner.call('POST', '/admin/cleanup', {});
  assert.equal(missing.status, 400);
  const result = await owner.call('POST', '/admin/cleanup', { confirm: 'CLEANUP_OLD_LOGS' });
  assert.equal(result.status, 200);
  assert.equal(await d.all("SELECT id FROM activity_events WHERE id='old-event'").then(x => x.length), 0);
  assert.equal(await d.all("SELECT id FROM api_requests WHERE id='old-request'").then(x => x.length), 0);
  assert.equal(await d.all("SELECT id FROM health_checks WHERE id='old-health'").then(x => x.length), 0);
  assert.equal(await d.all("SELECT id FROM audit WHERE id='old-audit'").then(x => x.length), 0);
  assert.equal(await d.all("SELECT id FROM audit WHERE action='retention_cleanup'").then(x => x.length), 1);
});


test('owner gets durable alerts, can acknowledge and close them, and all actions are audited', async () => {
  const Alerts = require('../lib/alerts');
  const anonymous = new Client();
  assert.equal((await anonymous.get('/admin/alerts')).status, 401);
  const owner = new Client('4.8.8.8'); await owner.adminLogin(OWNER);
  await Alerts.raise(d, 'قاعدة البيانات غير متاحة', 'database_unavailable', 'critical');
  await Alerts.raise(d, 'قاعدة البيانات غير متاحة', 'database_unavailable', 'critical');
  let listed = await owner.get('/admin/alerts?status=open');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.open_count, 1);
  assert.equal(listed.body.items.length, 1);
  assert.equal(listed.body.items[0].occurrences, 2, 'duplicate active alerts are coalesced');
  const id = listed.body.items[0].id;
  assert.equal((await owner.post('/admin/alerts/' + id + '/acknowledge', {})).status, 200);
  listed = await owner.get('/admin/alerts?status=acknowledged');
  assert.equal(listed.body.items[0].status, 'acknowledged');
  assert.equal((await owner.post('/admin/alerts/' + id + '/close', {})).status, 200);
  listed = await owner.get('/admin/alerts?status=closed');
  assert.equal(listed.body.items[0].status, 'closed');
  assert.equal((await owner.post('/admin/alerts/' + id + '/close', {})).status, 409);
  const auditRows = await d.all("SELECT action FROM audit WHERE action IN ('alert_acknowledged','alert_closed')");
  assert.deepEqual(auditRows.map(x => x.action).sort(), ['alert_acknowledged', 'alert_closed']);
});

test('alert filters reject unsupported values', async () => {
  const owner = new Client(); await owner.adminLogin(OWNER);
  assert.equal((await owner.get('/admin/alerts?status=all')).status, 400);
  assert.equal((await owner.get('/admin/alerts?severity=urgent')).status, 400);
});

test('concurrent duplicate alert events are coalesced into one durable incident', async () => {
  const Alerts = require('../lib/alerts');
  await Promise.all(Array.from({ length: 8 }, () => Alerts.raise(d, 'Repeated Redis failure', 'redis_unavailable', 'warning')));
  const rows = await d.all("SELECT occurrences FROM ops_alerts WHERE category='redis_unavailable' AND status='new'");
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].occurrences), 8);
});
