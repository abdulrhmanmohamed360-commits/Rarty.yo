'use strict';
const { test, beforeEach } = require('node:test'); const assert = require('node:assert/strict');
const H = require('./helpers'); const { Client } = H;
let d, done, owner; beforeEach(async () => { d = await H.freshDb(); done && done(); done = H.quiet(); owner = new Client('9.0.0.1'); await owner.adminLogin(process.env.ADMIN_TOKEN); });
test.after(() => done && done());

// one referrer with `n` qualified referrals; admin has set 5 EGP per 2 qualified referrals
async function setup(n) {
  await owner.put('/admin/settings', { reward_amount: 5, visits_per_reward: 2, min_withdrawal: 10, currency: 'EGP' });
  const a = new Client('9.1.0.1'); await a.signup(); const code = (await a.get('/me')).body.code;
  for (let i = 0; i < n; i++) { const b = new Client('9.1.1.' + i); await b.signup(code); await b.playRooms(3); const pid = b.jar.cr.split('.')[0]; const f = (await owner.get('/admin/referrals?status=review')).body.find((x) => x.id === pid); if (f) await owner.post('/admin/referrals/' + pid, { status: 'qualified' }); }
  return a;
}
const rewards = async () => (await owner.get('/admin/rewards')).body;

test('rewards are created in blocks, never twice, and re-evaluated safely when settings are saved again', async () => {
  const a = await setup(4); assert.equal((await rewards()).length, 2);
  await owner.put('/admin/settings', { reward_amount: 5 }); await owner.put('/admin/settings', { reward_amount: 5 });
  await owner.put('/admin/settings', { visits_per_reward: 1 });
  assert.equal((await rewards()).length, 2, 'settings changes cannot backfill historic reward blocks');
  assert.deepEqual((await a.get('/me')).body.money, { total: 10, pending: 10, approved: 0, paid: 0, available: 0 });
});
test('only approved, unlocked rewards are available; admin transitions are validated', async () => {
  const a = await setup(4); const [r1, r2] = await rewards();
  assert.equal((await owner.post('/admin/rewards/' + r1.id, { status: 'paid' })).status, 409);
  assert.equal((await owner.post('/admin/rewards/' + r1.id, { status: 'approved' })).status, 200);
  assert.equal((await owner.post('/admin/rewards/' + r1.id, { status: 'approved' })).status, 409);
  assert.equal((await a.get('/me')).body.money.available, 5);
  assert.equal((await owner.post('/admin/rewards/' + r2.id, { status: 'rejected' })).status, 200);
});
test('withdrawal: below minimum is refused, one open request at a time, paid moves rewards to paid', async () => {
  const a = await setup(4); const [r1, r2] = await rewards();
  assert.equal((await a.post('/withdraw', { details: '01000000000' })).body.error, 'below_min');
  await owner.post('/admin/rewards/' + r1.id, { status: 'approved' });
  assert.equal((await a.post('/withdraw', { details: '01000000000' })).body.error, 'below_min', '5 < 10');
  await owner.post('/admin/rewards/' + r2.id, { status: 'approved' });
  assert.equal((await a.post('/withdraw', { details: 'x' })).body.error, 'details');
  assert.deepEqual((await a.post('/withdraw', { details: '01000000000' })).body, { ok: true, amount: 10 });
  assert.equal((await a.post('/withdraw', { details: '01000000000' })).body.error, 'below_min', 'rewards are locked by the first request');
  assert.equal((await owner.post('/admin/rewards/' + r1.id, { status: 'rejected' })).status, 409, 'locked rewards cannot be rejected');
  const w = (await owner.get('/admin/withdrawals')).body[0]; assert.equal(w.status, 'requested'); assert.equal(w.amount, 10);
  const stored = (await d.all('SELECT details FROM withdrawals WHERE id=?', [w.id]))[0].details; assert.match(stored, /^enc:v2:/); assert.ok(!stored.includes('01000000000'));
  assert.equal((await owner.post('/admin/withdrawals/' + w.id, { status: 'paid' })).status, 200);
  assert.equal((await owner.post('/admin/withdrawals/' + w.id, { status: 'paid' })).status, 409, 'cannot pay twice');
  assert.deepEqual((await a.get('/me')).body.money, { total: 10, pending: 0, approved: 0, paid: 10, available: 0 });
});
test('rejected withdrawal frees the rewards again', async () => {
  const a = await setup(4); for (const r of await rewards()) await owner.post('/admin/rewards/' + r.id, { status: 'approved' });
  await a.post('/withdraw', { details: '01000000000' });
  const w = (await owner.get('/admin/withdrawals')).body[0]; await owner.post('/admin/withdrawals/' + w.id, { status: 'rejected' });
  assert.equal((await a.get('/me')).body.money.available, 10);
  assert.equal((await a.post('/withdraw', { details: '01000000000' })).body.ok, true);
});
test('parallel withdrawal requests: exactly one succeeds and the money is locked once', async () => {
  const a = await setup(4); for (const r of await rewards()) await owner.post('/admin/rewards/' + r.id, { status: 'approved' });
  const res = await Promise.all(Array.from({ length: 8 }, () => a.post('/withdraw', { details: '01000000000' })));
  assert.equal(res.filter((x) => x.body.ok).length, 1);
  assert.equal((await d.all('SELECT COUNT(*) AS c FROM withdrawals'))[0].c, 1);
  assert.equal((await d.all('SELECT COUNT(*) AS c FROM rewards WHERE withdrawal_id IS NOT NULL'))[0].c, 2);
});
test('parallel admin decisions on one reward: only one wins', async () => {
  await setup(2); const [r] = await rewards();
  const o2 = new Client('9.0.0.2'); await o2.adminLogin(process.env.ADMIN_TOKEN);
  const res = await Promise.all([owner.post('/admin/rewards/' + r.id, { status: 'approved' }), o2.post('/admin/rewards/' + r.id, { status: 'rejected' })]);
  assert.deepEqual(res.map((x) => x.status).sort(), [200, 409]);
});
test('admin can release a review referral, which then creates the reward', async () => {
  await owner.put('/admin/settings', { reward_amount: 5, visits_per_reward: 1, min_withdrawal: 5 });
  const a = new Client('9.2.0.1'); await a.signup(); const code = (await a.get('/me')).body.code;
  const b = new Client('9.2.0.1'); await b.signup(code);                         // same network -> review
  const f = (await owner.get('/admin/referrals?status=review')).body; assert.equal(f.length, 1); assert.equal(f[0].reason, 'same_network');
  assert.equal((await rewards()).length, 0);
  assert.equal((await owner.post('/admin/referrals/' + f[0].id, { status: 'qualified' })).body.error, 'not_eligible');
  const referredPlayer = new Client('9.2.0.1'); referredPlayer.jar = b.jar; await referredPlayer.playRooms(3);
  assert.equal((await owner.post('/admin/referrals/' + f[0].id, { status: 'qualified' })).status, 200);
  assert.equal((await rewards()).length, 1);
  assert.equal((await owner.post('/admin/referrals/' + f[0].id, { status: 'rejected' })).status, 409);
});
test('settings saved with new reward amount do not change rewards that already exist', async () => {
  await setup(2); await owner.put('/admin/settings', { reward_amount: 50 });
  assert.equal((await rewards())[0].amount, 5);
});


test('withdrawal rejects non-text and oversized payout details without storing them', async () => {
  const a = await setup(4); for (const r of await rewards()) await owner.post('/admin/rewards/' + r.id, { status: 'approved' });
  assert.equal((await a.post('/withdraw', { details: { account: '01000000000' } })).body.error, 'details');
  assert.equal((await a.post('/withdraw', { details: 'x'.repeat(501) })).body.error, 'details');
  assert.equal((await d.all('SELECT COUNT(*) AS c FROM withdrawals'))[0].c, 0);
});

test('withdrawal attempts are rate limited per player without breaking the open-request guard', async () => {
  const a = await setup(2);
  for (let i = 0; i < 5; i++) assert.equal((await a.post('/withdraw', { details: '01000000000' })).body.error, 'below_min');
  assert.equal((await a.post('/withdraw', { details: '01000000000' })).status, 429);
});


test('withdrawal refuses totals that cannot be represented exactly in safe integer cents', async () => {
  const a = await setup(2);
  const [r] = await rewards();
  await owner.post('/admin/rewards/' + r.id, { status: 'approved' });
  await d.run('UPDATE rewards SET amount=? WHERE id=?', ['90071992547410.00', r.id]);
  const response = await a.post('/withdraw', { details: '01000000000' });
  assert.equal(response.body.error, 'amount_invalid');
  assert.equal((await d.all('SELECT COUNT(*) AS c FROM withdrawals'))[0].c, 0);
  assert.equal((await d.all('SELECT withdrawal_id FROM rewards WHERE id=?', [r.id]))[0].withdrawal_id, null);
});
