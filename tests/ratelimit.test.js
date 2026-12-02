'use strict';
// 0.7.1: /challenge and /leaderboard are rate limited per network, without hurting normal use.
const { test, beforeEach } = require('node:test'); const assert = require('node:assert/strict');
const H = require('./helpers'); const { Client } = H;
let d, done; beforeEach(async () => { d = await H.freshDb(); done && done(); done = H.quiet(); });
test.after(() => done && done());

test('/challenge: normal use (retries, several sign-ups) is far below the limit; a flood is stopped; the window slides', async () => {
  const c = new Client('40.0.0.1');
  for (let i = 0; i < 10; i++) assert.equal((await c.get('/challenge')).status, 200, 'a user reloading the page 10 times is fine');
  for (let i = 0; i < 50; i++) await c.get('/challenge');                       // reach 60 in total
  const r = await c.get('/challenge'); assert.equal(r.status, 429); assert.equal(r.body.error, 'rate'); assert.equal(r.body.ch, undefined);
  assert.equal((await new Client('40.0.0.2').get('/challenge')).status, 200, 'another network is not affected');
  H.advance(10 * 60000 + 1000); assert.equal((await c.get('/challenge')).status, 200);
});
test('/challenge: a household / carrier address can still sign up many players (limit is per 10 minutes, default 60)', async () => {
  for (let i = 0; i < 25; i++) assert.equal((await new Client('40.0.1.1').signup()).status, 200);
});
test('/leaderboard: normal use passes; a flood from one network is stopped; others and later minutes are fine', async () => {
  const c = new Client('40.0.2.1');
  for (let i = 0; i < 10; i++) assert.equal((await c.get('/leaderboard')).status, 200);
  for (let i = 0; i < 50; i++) await c.get('/leaderboard');
  assert.equal((await c.get('/leaderboard')).status, 429);
  assert.equal((await new Client('40.0.2.2').get('/leaderboard')).status, 200);
  H.advance(61000); assert.equal((await c.get('/leaderboard')).status, 200);
});
test('the limits are adjustable by the admin and rejected requests write nothing', async () => {
  await d.run("INSERT INTO settings(k,v) VALUES('challenge_limit','3'),('leaderboard_limit','2')");
  const c = new Client('40.0.3.1'); const a = []; for (let i = 0; i < 5; i++) a.push((await c.get('/challenge')).status); assert.deepEqual(a, [200, 200, 200, 429, 429]);
  const b = []; for (let i = 0; i < 4; i++) b.push((await c.get('/leaderboard')).status); assert.deepEqual(b, [200, 200, 429, 429]);
  assert.equal(Number((await d.all("SELECT COUNT(*) AS c FROM rate WHERE k LIKE 'chal:%'"))[0].c), 3);
});
test('parallel floods cannot exceed the limit (atomic)', async () => {
  const c = new Client('40.0.4.1'); await d.run("INSERT INTO settings(k,v) VALUES('challenge_limit','5')");
  const r = await Promise.all(Array.from({ length: 30 }, () => c.get('/challenge')));
  assert.equal(r.filter((x) => x.status === 200).length, 5);
});
test('a legitimate full flow (challenge + sign-up + play + leaderboard) never meets a limit', async () => {
  const c = new Client('40.0.5.1'); assert.equal((await c.signup()).status, 200); await c.playRooms(3, 30000);
  await c.post('/name', { name: 'Ok' }); for (let i = 0; i < 5; i++) assert.equal((await c.get('/leaderboard')).status, 200);
});
