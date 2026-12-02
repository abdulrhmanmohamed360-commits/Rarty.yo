'use strict';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { cleanup } = require('../lib/maintenance');
const { Client } = H;
let d;
beforeEach(async () => { d = await H.freshDb(); });

test('retention cleanup deletes expired operational rows and keeps recent records', async () => {
  const t = H.now();
  await d.run('INSERT INTO rate(k,t) VALUES(?,?)', ['old', t - 2 * 86400000]);
  await d.run('INSERT INTO rate(k,t) VALUES(?,?)', ['new', t]);
  await d.run('INSERT INTO pow_used(id,t) VALUES(?,?)', ['oldpow', t - 2 * 86400000]);
  await d.run('INSERT INTO runs(player_id,room,started) VALUES(?,?,?)', ['oldrun', 1, t - 2 * 86400000]);
  await d.run('INSERT INTO visit_proofs(id,ref_code,visitor_hash,created,expires) VALUES(?,?,?,?,?)', ['oldproof','REF','VIS',t-3*86400000,t-2*86400000]);
  await d.run('INSERT INTO admin_sessions(id,role,csrf,created,expires) VALUES(?,?,?,?,?)', ['oldsess','viewer','csrf',t-2*86400000,t-1]);
  await d.run('INSERT INTO players(id,key_hash,ref_code,created) VALUES(?,?,?,?)', ['p','k','REF',t]);
  await d.run('INSERT INTO visits(id,ref_code,visitor_hash,ip_hash,created) VALUES(?,?,?,?,?)', ['oldvisit','REF','VIS','IP',t-366*86400000]);
  await d.run('INSERT INTO audit(id,actor,action,detail,created) VALUES(?,?,?,?,?)', ['oldaudit','owner','test','{}',t-366*86400000]);
  await d.run("INSERT INTO ops_alerts(id,category,severity,title,detail,status,occurrences,created,last_seen,closed_at) VALUES(?,?,?,?,?,?,?,?,?,?)", ['oldclosed','server_error','critical','old','old','closed',1,t-400*86400000,t-400*86400000,t-366*86400000]);
  await d.run("INSERT INTO ops_alerts(id,category,severity,title,detail,status,occurrences,created,last_seen) VALUES(?,?,?,?,?,?,?,?,?)", ['oldopen','database_unavailable','critical','open','open','new',1,t-400*86400000,t-400*86400000]);
  const out = await cleanup(d, t);
  assert.equal(out.ok, true);
  assert.equal((await d.all('SELECT * FROM rate')).length, 1);
  assert.equal((await d.all('SELECT * FROM pow_used')).length, 0);
  assert.equal((await d.all('SELECT * FROM runs')).length, 0);
  assert.equal((await d.all('SELECT * FROM visit_proofs')).length, 0);
  assert.equal((await d.all('SELECT * FROM admin_sessions')).length, 0);
  assert.equal((await d.all('SELECT * FROM visits')).length, 0);
  assert.equal((await d.all('SELECT * FROM audit')).length, 0);
  assert.equal((await d.all("SELECT * FROM ops_alerts WHERE id='oldclosed'")).length, 0);
  assert.equal((await d.all("SELECT * FROM ops_alerts WHERE id='oldopen'")).length, 1, 'unresolved alerts are never removed by retention cleanup');
});

test('cleanup endpoint requires a strong cron secret and bearer authentication', async () => {
  process.env.CRON_SECRET = 'c'.repeat(40);
  const c = new Client();
  assert.equal((await c.get('/maintenance/cleanup')).status, 401);
  assert.equal((await c.get('/maintenance/cleanup', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  const ok = await c.get('/maintenance/cleanup', { headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.retention_days, 365);
  delete process.env.CRON_SECRET;
});

test('one malformed encrypted payout record does not hide healthy withdrawals', async () => {
  const c = new Client();
  await c.signup();
  const playerId = c.jar.cr.split('.')[0];
  await d.run("INSERT INTO withdrawals(id,player_id,amount,details,status,created,updated) VALUES(?,?,?,?,?,?,?)", ['bad',playerId,5,'enc:v1:broken','rejected',1,1]);
  await d.run("INSERT INTO withdrawals(id,player_id,amount,details,status,created,updated) VALUES(?,?,?,?,?,?,?)", ['good',playerId,6,require('../lib/util').encryptPayoutDetails('01000000000'),'requested',2,2]);
  const owner = new Client('2.2.2.2');
  await owner.adminLogin(process.env.ADMIN_TOKEN);
  const result = await owner.get('/admin/withdrawals');
  assert.equal(result.status, 200);
  assert.equal(result.body.length, 2);
  assert.equal(result.body.find(x => x.id === 'bad').details, undefined);
  assert.equal(result.body.find(x => x.id === 'good').details, undefined);
  assert.equal((await owner.get('/admin/withdrawals/bad/details')).status, 409);
  const revealed = await owner.get('/admin/withdrawals/good/details');
  assert.equal(revealed.status, 200);
  assert.equal(revealed.body.details, '01000000000');
});

test('cleanup expires IP blocks and retains only recent activity and health history', async () => {
  const t = H.now();
  await d.run('INSERT INTO ip_blocks(id,ip_hash,network_fingerprint,reason,active,created,expires,created_by,updated) VALUES(?,?,?,?,?,?,?,?,?)', ['expired-block','hash1','hash1','expired test',1,t-90000000,t-1,'owner',t-90000000]);
  await d.run('INSERT INTO ip_blocks(id,ip_hash,network_fingerprint,reason,active,created,expires,created_by,updated) VALUES(?,?,?,?,?,?,?,?,?)', ['old-inactive','hash2','hash2','old test',0,t-400*86400000,t-390*86400000,'owner',t-390*86400000]);
  await d.run('INSERT INTO activity_events(id,event,route,ip_hash,detail,created) VALUES(?,?,?,?,?,?)', ['old-event','page_view','/','hash', '{}',t-366*86400000]);
  await d.run('INSERT INTO activity_events(id,event,route,ip_hash,detail,created) VALUES(?,?,?,?,?,?)', ['new-event','page_view','/','hash', '{}',t]);
  await d.run('INSERT INTO health_checks(id,db_status,redis_status,created) VALUES(?,?,?,?)', ['old-health','ok','ok',t-366*86400000]);
  await d.run('INSERT INTO health_checks(id,db_status,redis_status,created) VALUES(?,?,?,?)', ['new-health','ok','ok',t]);
  await d.run('INSERT INTO api_requests(id,method,route,status,duration_ms,created) VALUES(?,?,?,?,?,?)', ['old-request','GET','/challenge',200,2,t-366*86400000]);
  await d.run('INSERT INTO api_requests(id,method,route,status,duration_ms,created) VALUES(?,?,?,?,?,?)', ['31d-request','GET','/challenge',200,2,t-31*86400000]);
  await cleanup(d, t);
  assert.equal(Number((await d.all("SELECT active FROM ip_blocks WHERE id='expired-block'"))[0].active), 0);
  assert.equal((await d.all("SELECT * FROM ip_blocks WHERE id='old-inactive'")).length, 0);
  assert.equal((await d.all("SELECT * FROM activity_events WHERE id='old-event'")).length, 0);
  assert.equal((await d.all("SELECT * FROM activity_events WHERE id='new-event'")).length, 1);
  assert.equal((await d.all("SELECT * FROM health_checks WHERE id='old-health'")).length, 0);
  assert.equal((await d.all("SELECT * FROM health_checks WHERE id='new-health'")).length, 1);
  assert.equal((await d.all("SELECT * FROM api_requests WHERE id='old-request'")).length, 0);
  assert.equal((await d.all("SELECT * FROM api_requests WHERE id='31d-request'")).length, 0, 'API telemetry is retained for 30 days, not 365');
});
