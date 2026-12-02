'use strict';
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { Client } = H;
let d, restore;
beforeEach(async () => { d = await H.freshDb(); restore && restore(); restore = H.quiet(); });
after(() => restore && restore());

test('SQLi payload in public text fields is treated as data, not executable SQL', async () => {
  const c = new Client();
  assert.equal((await c.signup()).status, 200);
  const payload = "' OR 1=1; DROP TABLE players; --";
  const r = await c.post('/name', { name: payload });
  assert.equal(r.status, 200);
  assert.equal((await d.all('SELECT COUNT(*) AS c FROM players'))[0].c, 1);
  assert.ok((await d.all("SELECT name FROM players WHERE name IS NOT NULL")).length <= 1);
  assert.ok((await d.all("SELECT name FROM players WHERE name=?", [payload])).length === 0,
    'name validation may normalize dangerous punctuation, but the payload must never become SQL');
});

test('SQLi in admin status filter is bound as a value and cannot broaden results', async () => {
  const owner = new Client();
  assert.equal((await owner.adminLogin(process.env.ADMIN_TOKEN)).status, 200);
  await d.run('INSERT INTO players(id,key_hash,ref_code,created) VALUES(?,?,?,?)', ['p1', 'h1', 'R1', H.now()]);
  await d.run('INSERT INTO players(id,key_hash,ref_code,created) VALUES(?,?,?,?)', ['p2', 'h2', 'R2', H.now()]);
  await d.run('INSERT INTO referrals(referred_id,referrer_id,status,reason,created) VALUES(?,?,?,?,?)', ['p1', 'p2', 'pending', '', H.now()]);
  await d.run('INSERT INTO referrals(referred_id,referrer_id,status,reason,created) VALUES(?,?,?,?,?)', ['p2', 'p1', 'review', '', H.now()]);
  const injected = await owner.get('/admin/referrals?status=%27%20OR%201%3D1%20--');
  assert.equal(injected.status, 200);
  assert.deepEqual(injected.body, [], 'injected predicate is only a literal status value');
  const normal = await owner.get('/admin/referrals?status=pending');
  assert.equal(normal.status, 200);
  assert.equal(normal.body.length, 1);
  assert.equal(normal.body[0].id, 'p1');
});

test('SQLi-shaped admin record identifiers are rejected by route validation', async () => {
  const owner = new Client();
  assert.equal((await owner.adminLogin(process.env.ADMIN_TOKEN)).status, 200);
  const r = await owner.post("/admin/withdrawals/x'%20OR%201%3D1--", { status: 'paid' });
  assert.equal(r.status, 404);
  assert.equal((await d.all('SELECT COUNT(*) AS c FROM withdrawals'))[0].c, 0);
});

test('admin pagination input cannot become a SQL LIMIT expression', async () => {
  const owner = new Client();
  assert.equal((await owner.adminLogin(process.env.ADMIN_TOKEN)).status, 200);
  const r = await owner.get('/admin/audit?limit=1%20UNION%20SELECT%20*%20FROM%20players');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body));
  assert.ok(r.body.length <= 100);
});
