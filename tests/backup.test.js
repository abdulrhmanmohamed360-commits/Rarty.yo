'use strict';
const { test } = require('node:test'); const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const H = require('./helpers'); const { Client } = H;
const { backup, restore, verifyBackup } = require('../scripts/backup');
const crypto = require('crypto');

async function seed() {
  const d = await H.freshDb(); const owner = new Client('1.1.0.1'); await owner.adminLogin(process.env.ADMIN_TOKEN);
  await owner.put('/admin/settings', { reward_amount: 5, visits_per_reward: 1, currency: 'EGP' });
  const a = new Client('1.1.0.2'); await a.signup(); const code = (await a.get('/me')).body.code; const b = new Client('1.1.0.3'); await b.signup(code); await b.playRooms(3); const pid = b.jar.cr.split('.')[0]; await owner.post('/admin/referrals/' + pid, { status: 'qualified' });
  return d;
}
const snapshot = async (d) => JSON.stringify({ r: await d.all('SELECT * FROM rewards ORDER BY id'), p: await d.all('SELECT id,ref_code,key_hash FROM players ORDER BY id'), s: await d.all('SELECT * FROM settings ORDER BY k') });

for (const pass of ['', 'correct horse battery staple']) {
  test(`backup then restore into an empty database returns identical data (${pass ? 'encrypted' : 'plain'})`, async (t) => {
    t.after(H.quiet()); t.after(() => { delete process.env.BACKUP_PASSPHRASE; });
    process.env.BACKUP_PASSPHRASE = pass;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bk-')), f = path.join(dir, 'b.json');
    let d = await seed(); const before = await snapshot(d);
    const r = await backup(f); assert.equal(r.rows.players, 2); assert.equal(r.rows.rewards, 1);
    if (pass) assert.ok(!fs.readFileSync(f, 'utf8').includes('EGP'), 'encrypted file must not contain readable data');
    d = await H.freshDb();
    const counts = await restore(f, { confirm: true }); assert.equal(counts.players, 2); assert.equal(counts.rewards, 1);
    assert.equal(await snapshot(d), before);
    await assert.rejects(restore(f, { confirm: true }), /not empty/);
    if (pass) { process.env.BACKUP_PASSPHRASE = 'wrong'; await H.freshDb(); await assert.rejects(restore(f, { confirm: true }), /passphrase/); }
  });
}
test('a modified backup file is refused (checksum) and restore needs explicit confirmation', async (t) => {
  t.after(H.quiet()); delete process.env.BACKUP_PASSPHRASE;
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bk-')), 'b.json'); await seed(); await backup(f);
  await assert.rejects(restore(f, {}), /confirm/);
  fs.appendFileSync(f, ' '); await H.freshDb(); await assert.rejects(restore(f, { confirm: true }), /checksum/);
});

// ---- 0.7.1: a backup without a valid integrity proof is never restored ----
async function made(t, env = {}) {
  t.after(H.quiet()); t.after(() => { for (const k of ['BACKUP_PASSPHRASE', 'BACKUP_HMAC_KEY']) delete process.env[k]; });
  for (const k of ['BACKUP_PASSPHRASE', 'BACKUP_HMAC_KEY']) delete process.env[k]; Object.assign(process.env, env);
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bk-')), 'b.json'); await seed(); await backup(f); await H.freshDb(); return f;
}
const empty = async () => (await (await H.db_()).all('SELECT COUNT(*) AS c FROM players'))[0].c;
H.db_ = async () => require('../lib/db').db();
const sumOf = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

test('a missing proof file is refused and the database stays untouched', async (t) => {
  const f = await made(t); fs.unlinkSync(f + '.sha256');
  await assert.rejects(restore(f, { confirm: true }), /integrity proof missing/); assert.equal(Number(await empty()), 0);
  assert.throws(() => verifyBackup(f), /integrity proof missing/);
});
test('a modified backup (edited, truncated, appended, emptied) is refused', async (t) => {
  const f = await made(t), orig = fs.readFileSync(f);
  for (const [name, bytes] of [['edited', Buffer.from(orig.toString().replace('EGP', 'USD'))], ['truncated', orig.subarray(0, orig.length - 10)], ['appended', Buffer.concat([orig, Buffer.from(' ')])], ['emptied', Buffer.alloc(0)]]) {
    fs.writeFileSync(f, bytes); await assert.rejects(restore(f, { confirm: true }), /checksum mismatch|empty/, name); assert.equal(Number(await empty()), 0, name);
  }
});
test('a modified, swapped, empty or garbage proof is refused', async (t) => {
  const f = await made(t), good = fs.readFileSync(f + '.sha256', 'utf8'), other = JSON.stringify({ format: 2, sha256: 'a'.repeat(64) });
  for (const [name, txt, re] of [['wrong hash', other, /checksum mismatch/], ['empty', '', /invalid/], ['garbage', 'hello', /invalid/], ['short hash', JSON.stringify({ sha256: 'abc' }), /invalid/], ['no hash', '{}', /invalid/], ['array', '[]', /invalid/], ['wrong size', JSON.stringify({ ...JSON.parse(good), bytes: 5 }), /size differs/], ['not hex', JSON.stringify({ sha256: 'z'.repeat(64) }), /invalid/]]) {
    fs.writeFileSync(f + '.sha256', txt); await assert.rejects(restore(f, { confirm: true }), re, name);
  }
  fs.writeFileSync(f + '.sha256', good); assert.equal(verifyBackup(f).ok, true);
  const f2 = await made(t); fs.copyFileSync(f2 + '.sha256', f + '.sha256');             // proof of another backup
  await assert.rejects(restore(f, { confirm: true }), /checksum mismatch/);
});
test('a valid proof restores; the 0.7.0 proof format ("<hex>  <name>") is still accepted', async (t) => {
  const f = await made(t); fs.writeFileSync(f + '.sha256', sumOf(f) + '  b.json\n');
  assert.equal(verifyBackup(f).ok, true); assert.equal((await restore(f, { confirm: true })).players, 2);
});
test('verify-only never writes to the database', async (t) => {
  const f = await made(t); const r = verifyBackup(f); assert.equal(r.ok, true); assert.ok(r.warnings.some((w) => /no BACKUP_HMAC_KEY/.test(w))); assert.equal(Number(await empty()), 0);
});
test('with BACKUP_HMAC_KEY: the hmac is required and must match; a consistently rewritten backup is caught', async (t) => {
  const f = await made(t, { BACKUP_HMAC_KEY: 'k1-secret-key' });
  assert.equal(verifyBackup(f).hmac, true);
  process.env.BACKUP_HMAC_KEY = 'another-key'; await assert.rejects(restore(f, { confirm: true }), /authenticity check failed/);
  process.env.BACKUP_HMAC_KEY = 'k1-secret-key';
  const proof = JSON.parse(fs.readFileSync(f + '.sha256', 'utf8')); delete proof.hmac; fs.writeFileSync(f + '.sha256', JSON.stringify(proof));
  await assert.rejects(restore(f, { confirm: true }), /authenticity proof missing/);
  // attacker edits the file AND recomputes the sha256 (the hmac cannot be recomputed without the key)
  const forged = fs.readFileSync(f, 'utf8').replace('EGP', 'XXX'); fs.writeFileSync(f, forged);
  fs.writeFileSync(f + '.sha256', JSON.stringify({ ...proof, sha256: sumOf(f), bytes: Buffer.byteLength(forged), hmac: '0'.repeat(64) }));
  await assert.rejects(restore(f, { confirm: true }), /authenticity check failed/); assert.equal(Number(await empty()), 0);
});
test('without a key, rewriting BOTH files consistently is not detected by the checksum (documented limit; use BACKUP_HMAC_KEY)', async (t) => {
  const f = await made(t); const forged = fs.readFileSync(f, 'utf8').replace('EGP', 'XXX'); fs.writeFileSync(f, forged);
  fs.writeFileSync(f + '.sha256', JSON.stringify({ format: 2, sha256: sumOf(f), bytes: Buffer.byteLength(forged) }));
  assert.equal(verifyBackup(f).ok, true);
});
test('an encrypted backup rewritten together with a recomputed checksum still fails (authenticated encryption)', async (t) => {
  const f = await made(t, { BACKUP_PASSPHRASE: 'a long passphrase here' }); const o = JSON.parse(fs.readFileSync(f, 'utf8'));
  o.data = Buffer.from(Buffer.from(o.data, 'base64').map((b, i) => (i === 3 ? b ^ 1 : b))).toString('base64'); const txt = JSON.stringify(o); fs.writeFileSync(f, txt);
  fs.writeFileSync(f + '.sha256', JSON.stringify({ format: 2, sha256: sumOf(f), bytes: Buffer.byteLength(txt) }));
  await assert.rejects(restore(f, { confirm: true }), /passphrase|damaged/); assert.equal(Number(await empty()), 0);
});

test('backup and restore include operational IP blocks, activity events, health history and durable alerts', async (t) => {
  t.after(H.quiet());
  const d = await H.freshDb(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bk-')), f = path.join(dir, 'ops.json');
  await d.run('INSERT INTO ip_blocks(id,ip_hash,network_fingerprint,reason,active,created,expires,created_by,updated) VALUES(?,?,?,?,?,?,?,?,?)', ['block1','hash1','fingerprint','test reason',1,100,null,'owner',100]);
  await d.run('INSERT INTO activity_events(id,event,route,ip_hash,detail,created) VALUES(?,?,?,?,?,?)', ['event1','page_view','/','hash1','{"page":"/"}',101]);
  await d.run('INSERT INTO health_checks(id,db_status,db_ms,redis_status,redis_ms,created) VALUES(?,?,?,?,?,?)', ['health1','ok',3,'ok',4,102]);
  await d.run('INSERT INTO api_requests(id,method,route,status,duration_ms,ip_hash,created) VALUES(?,?,?,?,?,?,?)', ['request1','GET','/challenge',200,5,'hash1',103]);
  await d.run('INSERT INTO ops_alerts(id,category,severity,title,detail,status,occurrences,created,last_seen) VALUES(?,?,?,?,?,?,?,?,?)', ['alert1','server_error','critical','server issue','server issue','new',1,104,104]);
  await backup(f);
  await H.freshDb();
  const restored = await restore(f, { confirm: true });
  assert.equal(restored.ip_blocks, 1); assert.equal(restored.activity_events, 1); assert.equal(restored.health_checks, 1); assert.equal(restored.api_requests, 1); assert.equal(restored.ops_alerts, 1);
});
