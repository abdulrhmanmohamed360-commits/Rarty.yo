'use strict';
const { test, beforeEach } = require('node:test'); const assert = require('node:assert/strict');
const H = require('./helpers'); const { Client } = H;
let d, done; beforeEach(async () => { d = await H.freshDb(); done && done(); done = H.quiet(); });
test.after(() => done && done());
const setting = (k, v) => d.run('DELETE FROM settings WHERE k=?', [k]).then(() => d.run('INSERT INTO settings(k,v) VALUES(?,?)', [k, String(v)]));

test('a completion without a started run is rejected (forged requests)', async () => {
  const c = new Client(); await c.signup();
  assert.equal((await c.post('/progress', { room: 1, timeMs: 60000 })).body.error, 'no_run');
});
test('a completion faster than the server clock allows is rejected, even if the client claims a long time', async () => {
  const c = new Client(); await c.signup();
  await c.post('/run/start', { room: 1 }); H.advance(2000);
  assert.equal((await c.post('/progress', { room: 1, timeMs: 90000 })).body.error, 'too_fast');
  assert.equal((await d.all('SELECT COUNT(*) AS c FROM player_rooms'))[0].c, 0);
});
test('a tiny time claimed by the browser does not matter: the server time is what counts', async () => {
  const c = new Client(); await c.signup();
  await c.post('/run/start', { room: 1 }); H.advance(120000);
  assert.equal((await c.post('/progress', { room: 1, timeMs: 3000 })).body.ok, true);
  assert.equal(Number((await d.all('SELECT best_ms FROM player_rooms'))[0].best_ms), 120000);
});
test('a claimed time longer than the server measured is ignored (never stored)', async () => {
  const c = new Client(); await c.signup();
  await c.post('/run/start', { room: 1 }); H.advance(15000);
  assert.equal((await c.post('/progress', { room: 1, timeMs: 80000 })).body.ok, true);
  assert.equal(Number((await d.all('SELECT best_ms FROM player_rooms'))[0].best_ms), 15000);
});
test('the browser may omit timeMs entirely', async () => {
  const c = new Client(); await c.signup(); await c.post('/run/start', { room: 1 }); H.advance(20000);
  assert.equal((await c.post('/progress', { room: 1 })).body.ok, true);
});
test('a valid run is accepted once; submitting it again fails', async () => {
  const c = new Client(); await c.signup();
  await c.post('/run/start', { room: 1 }); H.advance(30000);
  assert.equal((await c.post('/progress', { room: 1, timeMs: 29000 })).body.ok, true);
  assert.equal((await c.post('/progress', { room: 1, timeMs: 29000 })).body.error, 'no_run');
});
test('20 distinct server-accepted room completions reach a pending-verification milestone', async () => {
  const c = new Client(); await c.signup();
  for (let room = 1; room <= 20; room++) {
    const started = await c.post('/run/start', { room }); assert.equal(started.body.ok, true);
    H.advance(60000);
    const completed = await c.post('/progress', { room });
    assert.equal(completed.body.ok, true);
    assert.equal(completed.body.completedRooms, room);
    assert.equal(completed.body.milestoneReached, room === 20);
    assert.equal(completed.body.rewardStatus, room === 20 ? 'pending_verification' : null);
    if (room < 20) H.advance(6000);
  }
  assert.equal((await d.all('SELECT COUNT(*) AS c FROM player_rooms WHERE player_id=?', [c.jar.cr.split('.')[0]]))[0].c, 20);
  const milestone = (await d.all('SELECT rooms,status,verification_level FROM player_milestones WHERE player_id=?', [c.jar.cr.split('.')[0]]))[0];
  assert.deepEqual(milestone, { rooms: 20, status: 'pending_verification', verification_level: 'time_gate_only' });
  assert.equal((await d.all('SELECT COUNT(*) AS c FROM rewards'))[0].c, 0, 'room milestone never creates a payout');
  await c.post('/run/start', { room: 20 }); H.advance(60000);
  const repeated = await c.post('/progress', { room: 20 });
  assert.equal(repeated.body.ok, true);
  assert.equal(repeated.body.milestoneReached, false, 'milestone notification is emitted only once');
  assert.equal((await c.get('/me')).body.roomMilestone.status, 'pending_verification');
});

test('room numbers must be whole integers; fractional room values are refused', async () => {
  const c = new Client(); await c.signup();
  assert.equal((await c.post('/run/start', { room: 1.5 })).body.error, 'bad_input');
  assert.equal((await c.post('/run/start', { room: '1.2' })).body.error, 'bad_input');
  await c.post('/run/start', { room: 1 }); H.advance(30000);
  assert.equal((await c.post('/progress', { room: 1.5 })).body.error, 'bad_input');
  assert.equal((await c.post('/progress', { room: 1 })).body.ok, true);
});

test('rooms must be played in order and the run must be for the same room', async () => {
  const c = new Client(); await c.signup();
  assert.equal((await c.post('/run/start', { room: 2 })).body.error, 'sequence');
  assert.equal((await c.post('/run/start', { room: 99 })).body.error, 'bad_input');
  await c.post('/run/start', { room: 1 }); H.advance(30000);
  assert.equal((await c.post('/progress', { room: 2, timeMs: 29000 })).body.error, 'no_run');
});
test('starting a new run replaces the old one: tokens cannot be hoarded', async () => {
  const c = new Client(); await c.signup();
  await c.post('/run/start', { room: 1 }); H.advance(40000);
  await c.post('/run/start', { room: 1 }); H.advance(1000);             // restart: the clock begins again
  assert.equal((await c.post('/progress', { room: 1, timeMs: 39000 })).body.error, 'too_fast');
});
test('long rooms need long times (map based minimum)', async () => {
  const c = new Client(); await c.signup(); await c.playRooms(8, 20000);
  await c.post('/run/start', { room: 9 }); H.advance(8000);
  assert.equal((await c.post('/progress', { room: 9, timeMs: 8000 })).body.error, 'too_fast');   // room 9 is 46 tiles wide
});

// ---- referral rules ----
async function referrerWithRewards() {
  await setting('reward_amount', 5); await setting('visits_per_reward', 2); await setting('min_withdrawal', 5); await setting('currency', 'EGP');
  const a = new Client('10.0.0.1'); await a.signup(); const code = (await a.get('/me')).body.code; return { a, code };
}
async function referred(code, ip) { const b = new Client(ip); await b.signup(code); return b; }
const refStatus = async (c) => (await d.all('SELECT status,reason FROM referrals f JOIN players p ON p.id=f.referred_id WHERE p.id=?', [c.jar.cr.split('.')[0]]))[0];

test('a referred player qualifies only after real rooms; rewards appear as pending only when admin configured them', async () => {
  const { a, code } = await referrerWithRewards();
  const b1 = await referred(code, '10.0.1.1'), b2 = await referred(code, '10.0.1.2');
  assert.equal((await refStatus(b1)).status, 'pending');
  await b1.playRooms(2); assert.equal((await refStatus(b1)).status, 'pending');
  await b1.playRoom(3); assert.equal((await refStatus(b1)).status, 'review');
  assert.equal((await d.all('SELECT COUNT(*) AS c FROM rewards'))[0].c, 0, 'no reward before owner review');
  await b2.playRooms(3); assert.equal((await refStatus(b2)).status, 'review');
  const owner = new Client('10.0.0.9'); await owner.adminLogin(process.env.ADMIN_TOKEN);
  await owner.post('/admin/referrals/' + b1.jar.cr.split('.')[0], { status: 'qualified' });
  await owner.post('/admin/referrals/' + b2.jar.cr.split('.')[0], { status: 'qualified' });
  const rw = await d.all('SELECT * FROM rewards'); assert.equal(rw.length, 1); assert.equal(rw[0].status, 'pending'); assert.equal(Number(rw[0].amount), 5);
  assert.equal((await a.get('/me')).body.stats.qualified, 2);
});
test('no reward is created while the admin has not configured amounts', async () => {
  const a = new Client('10.0.0.1'); await a.signup(); const code = (await a.get('/me')).body.code;
  for (let i = 0; i < 3; i++) await (await referred(code, '10.0.2.' + i)).playRooms(3);
  assert.equal((await d.all('SELECT COUNT(*) AS c FROM rewards'))[0].c, 0);
});
test('self referral is rejected; same network and repeated network go to review', async () => {
  const { a, code } = await referrerWithRewards();
  const self = new Client('10.0.3.1'); self.jar.crv = a.jar.crv;               // the referrer opens their own link in the same browser
  await self.signup(code); assert.equal((await refStatus(self)).reason, 'self');
  const same = new Client('10.0.0.1'); await same.signup(code); assert.equal((await refStatus(same)).reason, 'same_network');
  const x = new Client('10.0.3.7'); await x.signup(code); assert.equal((await refStatus(x)).status, 'pending');
  const y = new Client('10.0.3.7'); await y.signup(code); assert.equal((await refStatus(y)).reason, 'dup_network');
});
test('a burst of referrals for one player is sent to review', async () => {
  const { code } = await referrerWithRewards(); await setting('ref_burst_hour', 3);
  const out = []; for (let i = 0; i < 5; i++) out.push((await refStatus(await referred(code, '10.0.4.' + i))).status);
  assert.deepEqual(out, ['pending', 'pending', 'pending', 'review', 'review']);
});
test('registering with a referral code without ever visiting the link needs review', async () => {
  const { code } = await referrerWithRewards();
  const c = new Client('10.0.5.1'); await c.post('/register', { ref: code, pow: await c.solve() });
  assert.equal((await refStatus(c)).reason, 'no_visit');
});
test('players in review do not qualify by playing; only the admin can release them', async () => {
  const { code } = await referrerWithRewards();
  const c = new Client('10.0.5.2'); await c.post('/register', { ref: code, pow: await c.solve() }); await c.playRooms(3);
  assert.equal((await refStatus(c)).status, 'review');
});
