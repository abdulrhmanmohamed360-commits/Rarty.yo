'use strict';
// 0.7.1: referral visit integrity. A visit proof is issued by the server, single use, bound to one referral code.
// NOTE: it does not prove that a human opened the link (a script can obtain one too); rewards still need admin review.
const { test, beforeEach } = require('node:test'); const assert = require('node:assert/strict');
const H = require('./helpers'); const { Client } = H;
let d, done; beforeEach(async () => { d = await H.freshDb(); done && done(); done = H.quiet(); });
test.after(() => done && done());
const status = async (c) => ({ ...(await d.all('SELECT status,reason FROM referrals WHERE referred_id=?', [c.jar.cr.split('.')[0]]))[0] });
async function referrer(ip = '30.0.0.1') { const a = new Client(ip); await a.signup(); return { a, code: (await a.get('/me')).body.code }; }

test('the visitor identity is a server-issued HttpOnly cookie; the proof is random and stored only as a hash', async () => {
  const { code } = await referrer(); const c = new Client('30.0.1.1');
  const v = await c.post('/visit', { ref: code });
  assert.equal(v.body.counted, true); assert.match(v.body.proof, /^[a-f0-9]{48}$/);
  assert.match(v.headers['set-cookie'], /crv=[a-f0-9]{48}; .*HttpOnly/);
  assert.ok(!JSON.stringify(await d.all('SELECT * FROM visit_proofs')).includes(v.body.proof));
});
test('a visitorId chosen by the browser is ignored: it cannot hide a self-referral or fake a new visitor', async () => {
  const { a, code } = await referrer();
  const self = new Client('30.0.2.1'); self.jar.crv = a.jar.crv;
  const v = await self.post('/visit', { ref: code, visitorId: 'totally-new-visitor-1' });
  assert.equal(v.body.counted, false, 'own link is not a visit, whatever visitorId says');
  const r = await self.post('/register', { ref: code, visitorId: 'totally-new-visitor-2', visitProof: v.body.proof, pow: await self.solve() });
  assert.equal(r.status, 200); assert.equal((await status(self)).reason, 'self');
  // two visits with different claimed ids from the SAME browser are one visitor
  const b = new Client('30.0.2.2'); await b.post('/visit', { ref: code, visitorId: 'a' }); const again = await b.post('/visit', { ref: code, visitorId: 'b' });
  assert.equal(again.body.counted, false); assert.equal((await d.all('SELECT COUNT(*) AS c FROM visits'))[0].c, 1);
});
test('a valid proof is accepted once for its own referral code', async () => {
  const { code } = await referrer(); const c = new Client('30.0.3.1'); await c.signup(code);
  assert.deepEqual(await status(c), { status: 'pending', reason: null });
});
test('forged or malformed proofs are refused (referral goes to review)', async () => {
  const { code } = await referrer();
  for (const [i, proof] of ['f'.repeat(48), 'abc', '', null, { x: 1 }, 'g'.repeat(48), '../../etc'].entries()) {
    const c = new Client('30.0.4.' + i); await c.signup(code, { visit: false, proof });
    const st = await status(c); assert.equal(st.status, 'review', JSON.stringify(proof)); assert.match(st.reason, /^(bad_proof|no_visit)$/);
  }
});
test('a proof is bound to the referral code it was issued for', async () => {
  const { code: A } = await referrer('30.0.5.1'); const { code: B } = await referrer('30.0.5.2');
  const c = new Client('30.0.5.3'); const v = await c.post('/visit', { ref: A });
  await c.signup(B, { visit: false, proof: v.body.proof });
  assert.deepEqual(await status(c), { status: 'review', reason: 'bad_proof' });
  const c2 = new Client('30.0.5.4'); const v2 = await c2.post('/visit', { ref: A }); await c2.signup(A, { visit: false, proof: v2.body.proof });
  assert.equal((await status(c2)).status, 'pending', 'the same proof still works for the right code (the wrong-code attempt did not burn it for others)');
});
test('a proof cannot be replayed: the second use is refused', async () => {
  const { code } = await referrer(); const v = await new Client('30.0.6.1').post('/visit', { ref: code });
  const c1 = new Client('30.0.6.2'), c2 = new Client('30.0.6.3');
  await c1.signup(code, { visit: false, proof: v.body.proof }); await c2.signup(code, { visit: false, proof: v.body.proof });
  assert.equal((await status(c1)).status, 'pending'); assert.deepEqual(await status(c2), { status: 'review', reason: 'bad_proof' });
});
test('parallel replays of one proof: exactly one registration wins', async () => {
  const { code } = await referrer(); const v = await new Client('30.0.7.0').post('/visit', { ref: code });
  const cs = Array.from({ length: 6 }, (_, i) => new Client('30.0.7.' + (i + 1))); const pows = await Promise.all(cs.map((c) => c.solve()));
  await Promise.all(cs.map((c, i) => c.post('/register', { ref: code, visitProof: v.body.proof, pow: pows[i] })));
  const st = await Promise.all(cs.map(status)); assert.equal(st.filter((x) => x.status === 'pending').length, 1);
});
test('an expired proof (older than 24 h) is refused', async () => {
  const { code } = await referrer(); const c = new Client('30.0.8.1'); const v = await c.post('/visit', { ref: code });
  H.advance(25 * 3600000); await c.signup(code, { visit: false, proof: v.body.proof });
  assert.deepEqual(await status(c), { status: 'review', reason: 'bad_proof' });
});
test('no proof is issued for unknown codes, bots, or beyond the per-network visit limit', async () => {
  const { code } = await referrer();
  assert.equal((await new Client('30.0.9.1').post('/visit', { ref: 'NOSUCHCODE' })).body.proof, undefined);
  assert.equal((await new Client('30.0.9.2', 'curl/8.1').post('/visit', { ref: code })).body.proof, undefined);
  await d.run("INSERT INTO settings(k,v) VALUES('visit_limit_hour','3')");
  const got = []; for (let i = 0; i < 5; i++) got.push(!!(await new Client('30.0.9.9').post('/visit', { ref: code })).body.proof);
  assert.deepEqual(got, [true, true, true, false, false]);
});
test('daily counted-visit cap does not suppress a valid referral proof', async () => {
  const { code } = await referrer();
  const t = H.now();
  await d.run("WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<20000) INSERT INTO rate(k,t) SELECT 'visit_day',? FROM seq", [t]);
  const visitor = new Client('30.0.9.20');
  const v = await visitor.post('/visit', { ref: code });
  assert.equal(v.body.counted, false);
  assert.equal(v.body.review, true);
  assert.match(v.body.proof, /^[a-f0-9]{48}$/);
  assert.equal((await d.all('SELECT COUNT(*) AS c FROM visits'))[0].c, 0, 'the daily source-visit cap still prevents visit-row growth');
  await visitor.signup(code, { visit: false, proof: v.body.proof });
  assert.equal((await status(visitor)).status, 'pending', 'valid proof is preserved instead of forcing bad_proof review');
});

test('a valid proof does not skip any other check or the admin review of rewards', async () => {
  await d.run("INSERT INTO settings(k,v) VALUES('reward_amount','5'),('visits_per_reward','1')");
  const { a, code } = await referrer('30.0.10.1');
  const same = new Client('30.0.10.1'); await same.signup(code);                       // proof ok, but same network as the referrer
  assert.equal((await status(same)).reason, 'same_network');
  const ok = new Client('30.0.10.2'); await ok.signup(code); await ok.playRooms(3);
  assert.equal((await status(ok)).status, 'review', 'elapsed room time alone must not qualify a referral');
  const owner = new Client('30.0.10.9'); await owner.adminLogin(process.env.ADMIN_TOKEN);
  await owner.put('/admin/settings', { reward_amount: 5, visits_per_reward: 1 });
  await owner.post('/admin/referrals/' + ok.jar.cr.split('.')[0], { status: 'qualified' });
  const rw = await d.all('SELECT status FROM rewards'); assert.deepEqual(rw.map((r) => r.status), ['pending'], 'reward is created only after manual qualification');
  assert.equal((await a.get('/me')).body.money.available, 0);
});

test('parallel referral registrations cannot exceed the referrer burst cap', async () => {
  const { code } = await referrer();
  await d.run('DELETE FROM settings WHERE k=?', ['ref_burst_hour']);
  await d.run('INSERT INTO settings(k,v) VALUES(?,?)', ['ref_burst_hour', '2']);
  const clients = Array.from({ length: 8 }, (_, i) => new Client('30.0.20.' + (i + 1)));
  await Promise.all(clients.map((c) => c.signup(code)));
  const rows = await d.all('SELECT status,COUNT(*) AS n FROM referrals GROUP BY status');
  const counts = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  assert.equal(counts.pending, 2);
  assert.equal(counts.review, 6);
});
