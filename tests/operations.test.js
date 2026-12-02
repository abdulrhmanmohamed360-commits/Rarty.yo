'use strict';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { Client } = H;
let d;
beforeEach(async () => { d = await H.freshDb(); });

test('owner can block an exact IPv4 network and the blocked client is denied', async () => {
  const owner = new Client('9.9.9.9'); await owner.adminLogin(process.env.ADMIN_TOKEN);
  const added = await owner.post('/admin/blocks', { ip: '5.6.7.8', reason: 'abusive requests', duration_minutes: 60 });
  assert.equal(added.status, 200); assert.ok(added.body.id);
  const blocked = new Client('5.6.7.8');
  assert.equal((await blocked.get('/challenge')).status, 403);
  // The owner session can still reach the panel to undo an accidental block.
  owner.ip = '9.9.9.9';
  const list = await owner.get('/admin/blocks'); assert.equal(list.status, 200); assert.equal(list.body.length, 1);
  assert.equal(list.body[0].network_fingerprint, added.body.network_fingerprint);
  assert.equal((await owner.post('/admin/blocks/' + added.body.id, { action: 'unblock' })).status, 200);
  assert.equal((await blocked.get('/challenge')).status, 200);
});

test('IP block input and reason are validated; legacy support token cannot log in', async () => {
  const owner = new Client(); await owner.adminLogin(process.env.ADMIN_TOKEN);
  assert.equal((await owner.post('/admin/blocks', { ip: 'not-an-ip', reason: 'bad', duration_minutes: 10 })).status, 400);
  assert.equal((await owner.post('/admin/blocks', { ip: '1.2.3.4', reason: 'x', duration_minutes: 10 })).status, 400);
  const support = new Client('2.2.2.2');
  assert.equal((await support.adminLogin(process.env.ADMIN_TOKEN_SUPPORT)).status, 401);
});

test('page tracking stores only privacy-minimized event metadata', async () => {
  const c = new Client('8.8.4.4');
  const result = await c.post('/track', { page: '/leaderboard' });
  assert.equal(result.status, 200);
  const rows = await d.all('SELECT * FROM activity_events');
  assert.equal(rows.length, 1); assert.equal(rows[0].event, 'page_view');
  assert.equal(rows[0].route, '/track'); assert.ok(rows[0].ip_hash); assert.equal(rows[0].detail, '{"page":"/leaderboard"}');
});

test('owner health check records DB and Redis configuration state', async () => {
  const owner = new Client(); await owner.adminLogin(process.env.ADMIN_TOKEN);
  const health = await owner.get('/admin/health');
  assert.equal(health.status, 200); assert.equal(health.body.db, 'ok');
  assert.equal(health.body.redis, 'not_configured');
  assert.equal((await d.all('SELECT * FROM health_checks')).length, 1);
  const viewer = new Client('3.3.3.4');
  assert.equal((await viewer.adminLogin(process.env.ADMIN_TOKEN_VIEWER)).status, 401);
});

test('owner can toggle maintenance, registration and withdrawals safely', async () => {
  const owner = new Client(); await owner.adminLogin(process.env.ADMIN_TOKEN);
  const changed = await owner.put('/admin/settings', { maintenance_mode: '1', registration_enabled: '0', withdrawals_enabled: '0' });
  assert.equal(changed.status, 200); assert.equal(changed.body.maintenance_mode, true);
  const publicClient = new Client();
  assert.equal((await publicClient.get('/challenge')).status, 503);
  // Admin remains available to turn maintenance off.
  const off = await owner.put('/admin/settings', { maintenance_mode: '0', registration_enabled: '0', withdrawals_enabled: '0' });
  assert.equal(off.status, 200); assert.equal(off.body.maintenance_mode, false);
  assert.equal((await publicClient.get('/challenge')).status, 200);
});

test('registration and withdrawals can be disabled independently', async () => {
  const owner = new Client(); await owner.adminLogin(process.env.ADMIN_TOKEN);
  await owner.put('/admin/settings', { registration_enabled: '0' });
  const newPlayer = new Client();
  assert.equal((await newPlayer.signup()).status, 503);
  await owner.put('/admin/settings', { registration_enabled: '1', withdrawals_enabled: '0' });
  const player = new Client('4.4.4.4'); assert.equal((await player.signup()).status, 200);
  assert.equal((await player.post('/withdraw', { details: 'payout account' })).status, 503);
});

test('external health monitor requires a strong cron secret and reports dependencies without secrets', async () => {
  process.env.CRON_SECRET = 'monitor-secret-'.padEnd(40, 'x');
  const c = new Client();
  assert.equal((await c.get('/maintenance/health')).status, 401);
  const ok = await c.get('/maintenance/health', { headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } });
  assert.equal(ok.status, 200); assert.equal(ok.body.db, 'ok'); assert.equal(ok.body.redis, 'not_configured');
  assert.equal(JSON.stringify(ok.body).includes(process.env.CRON_SECRET), false);
  delete process.env.CRON_SECRET;
});

test('owner can reverse an accidental self-block using the existing owner session', async () => {
  const owner = new Client('7.7.7.7'); await owner.adminLogin(process.env.ADMIN_TOKEN);
  const added = await owner.post('/admin/blocks', { ip: '7.7.7.7', reason: 'self block recovery test', duration_minutes: 60 });
  assert.equal(added.status, 200);
  assert.equal((await owner.get('/admin/blocks')).status, 200);
  assert.equal((await owner.post('/admin/blocks/' + added.body.id, { action: 'unblock' })).status, 200);
});

test('IPv6 IP blocks use the same /48 grouping as network rate limits', async () => {
  const owner = new Client('9.9.9.9'); await owner.adminLogin(process.env.ADMIN_TOKEN);
  const added = await owner.post('/admin/blocks', { ip: '2001:db8:abcd:12::1', reason: 'ipv6 grouping test', duration_minutes: 60 });
  assert.equal(added.status, 200);
  const sameNetwork = new Client('2001:db8:abcd:ffff::99'); // different /64, same /48
  assert.equal((await sameNetwork.get('/challenge')).status, 403);
});

test('owner monitoring stores request metadata, exposes storage metrics, and keeps request history', async () => {
  process.env.MONITOR_REQUESTS = '1';
  const player = new Client('8.8.8.8');
  await player.get('/challenge');
  const owner = new Client('9.9.9.9'); await owner.adminLogin(process.env.ADMIN_TOKEN);
  const m = await owner.get('/admin/monitor?limit=100');
  assert.equal(m.status, 200);
  assert.ok(m.body.requests.total >= 1);
  assert.ok(m.body.storage.database_bytes > 0);
  assert.ok(m.body.latest_requests.some(x => x.route === '/challenge'));
  const row = (await d.all("SELECT * FROM api_requests WHERE route='/challenge' ORDER BY created DESC LIMIT 1"))[0];
  assert.ok(row); assert.equal(row.method, 'GET'); assert.equal(Number(row.status), 200);
  const cursor = m.body.latest_requests.reduce((a, r) => !a || r.created > a.created || (r.created === a.created && r.id > a.id) ? r : a, null);
  await player.get('/leaderboard');
  const delta = await owner.get('/admin/monitor?limit=100&after_created=' + cursor.created + '&after_id=' + encodeURIComponent(cursor.id));
  assert.ok(delta.body.latest_requests.some(x => x.route === '/leaderboard'), 'cursor fetches requests arriving after the last dashboard update');
  delete process.env.MONITOR_REQUESTS;
});
