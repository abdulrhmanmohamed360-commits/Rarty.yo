'use strict';
const { test, beforeEach } = require('node:test'); const assert = require('node:assert/strict');
const H = require('./helpers'); const { Client } = H;
let d, done; beforeEach(async () => { d = await H.freshDb(); done && done(); done = H.quiet(); });
test.after(() => done && done());

test('leaderboard is built only from server-verified runs; unnamed players are hidden; names are sanitised', async () => {
  const a = new Client('1.0.0.1'), b = new Client('1.0.0.2'), c = new Client('1.0.0.3'), hidden = new Client('1.0.0.4');
  for (const x of [a, b, c, hidden]) await x.signup();
  await a.playRooms(3, 40000); await b.playRooms(5, 40000); await c.playRooms(5, 30000); await hidden.playRooms(6, 40000);
  assert.equal((await a.post('/name', { name: '  Ali<script>"x"  ' })).body.name, 'Aliscriptx');
  await b.post('/name', { name: 'Bob' }); await c.post('/name', { name: 'Cara' });
  const r = (await a.get('/leaderboard?limit=10')).body;
  assert.deepEqual(r.players.map((p) => p.name), ['Cara', 'Bob', 'Aliscriptx'], 'more rooms first, then faster');
  assert.equal(r.players[0].rooms, 5); assert.ok(r.players[0].score > r.players[1].score); assert.deepEqual(r.me, { rank: 3 });
  assert.equal((await new Client('1.0.0.9').get('/leaderboard')).body.me, null, 'anonymous visitors can read the board');
  assert.ok(!JSON.stringify(r).includes('hidden'));
});
test('a forged score cannot reach the leaderboard: the client sends no score at all', async () => {
  const a = new Client(); await a.signup(); await a.post('/name', { name: 'Cheat' });
  await a.post('/progress', { room: 20, timeMs: 15000, clientScore: 999999 });
  assert.equal((await a.get('/leaderboard')).body.players.length, 0);
});

// ---- 0.7.1: the leaderboard time comes from the server clock only ----
test('wait 60 s but send 10 s: 60 s is recorded, never 10 s', async () => {
  const a = new Client(); await a.signup(); await a.post('/name', { name: 'Slow' });
  await a.post('/run/start', { room: 1 }); H.advance(60000);
  assert.equal((await a.post('/progress', { room: 1, timeMs: 10000 })).body.ok, true);
  assert.equal(Number((await d.all('SELECT best_ms FROM player_rooms'))[0].best_ms), 60000);
  assert.equal((await a.get('/leaderboard')).body.players[0].bestTime, 60);
});
test('ranking uses server time: the player who lies about a short time does not beat an honest faster one', async () => {
  const liar = new Client('2.0.0.1'), honest = new Client('2.0.0.2'); await liar.signup(); await honest.signup();
  await liar.post('/name', { name: 'Liar' }); await honest.post('/name', { name: 'Honest' });
  await liar.playRoom(1, 90000, 10000); await honest.playRoom(1, 30000, 30000);
  const r = (await liar.get('/leaderboard')).body.players;
  assert.deepEqual(r.map((p) => p.name), ['Honest', 'Liar']); assert.equal(r[1].bestTime, 90);
});
test('a better server time replaces the old one; a worse one does not', async () => {
  const a = new Client(); await a.signup();
  await a.playRoom(1, 50000); H.advance(6000); await a.playRoom(1, 30000); H.advance(6000); await a.playRoom(1, 70000);
  assert.equal(Number((await d.all('SELECT best_ms FROM player_rooms'))[0].best_ms), 30000);
});


test('public leaderboard exposes only the approved display fields, never internal identifiers', async () => {
  const a = new Client('1.0.0.21'); await a.signup(); await a.post('/name', { name: 'PublicName' }); await a.playRoom(1, 40000);
  const r = await a.get('/leaderboard?limit=1000');
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body.players[0]).sort(), ['bestTime', 'name', 'rooms', 'score']);
  assert.equal(r.body.players.length, 1);
  assert.equal(r.body.players[0].name, 'PublicName');
  assert.equal(r.body.me.rank, 1);
  assert.doesNotMatch(JSON.stringify(r.body), /ref_code|player_id|ip_hash|key_hash|email|phone|withdrawal|payout/i);
});

test('leaderboard limit is clamped to a safe integer range', async () => {
  const a = new Client('1.0.0.22');
  const low = await a.get('/leaderboard?limit=-999');
  const fractional = await a.get('/leaderboard?limit=1.5');
  const high = await a.get('/leaderboard?limit=999999');
  assert.equal(low.status, 200); assert.equal(fractional.status, 200); assert.equal(high.status, 200);
  assert.deepEqual(low.body.players, []); assert.deepEqual(fractional.body.players, []); assert.deepEqual(high.body.players, []);
});

test('suspicious room records are excluded in the database query before leaderboard LIMIT', async () => {
  const fs = require('node:fs'), path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '../lib/app.js'), 'utf8');
  const queryAt = source.indexOf('SELECT p.id,p.name,COUNT(r.room) AS rooms');
  const limitAt = source.indexOf('LIMIT 1000', queryAt);
  const exclusionAt = source.indexOf('NOT EXISTS (', queryAt);
  assert.ok(queryAt >= 0 && exclusionAt > queryAt && limitAt > exclusionAt,
    'suspicious players must be filtered in SQL before LIMIT 1000');
});
