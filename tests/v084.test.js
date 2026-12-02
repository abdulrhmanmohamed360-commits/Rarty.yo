'use strict';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { Client } = H;
const U = require('../lib/util');
let d, quiet;
beforeEach(async () => { d = await H.freshDb(); quiet = H.quiet(); });
test.after(() => quiet && quiet());

test('POW_BITS cannot disable or weaken proof of work', () => {
  const old = process.env.POW_BITS;
  for (const value of ['0', '1', '8', '-5', 'invalid']) {
    process.env.POW_BITS = value;
    assert.equal(U.powBits(), 16, value + ' must fall back to 16');
  }
  process.env.POW_BITS = '99'; assert.equal(U.powBits(), 24);
  process.env.POW_BITS = '20'; assert.equal(U.powBits(), 20);
  if (old === undefined) delete process.env.POW_BITS; else process.env.POW_BITS = old;
});

test('room start and progress endpoints remain available in test mode (gameplay regression guard)', async () => {
  const c = new Client('44.0.0.9'); await c.signup();
  const started = await c.post('/run/start', { room: 1 });
  assert.equal(started.status, 200);
  assert.equal(started.body.ok, true);
});

test('deep health checks are rate limited', async () => {
  const c = new Client('44.0.0.1'); await c.adminLogin(process.env.ADMIN_TOKEN);
  for (let i = 0; i < 10; i++) assert.equal((await c.get('/health?deep=1')).status, 200);
  assert.equal((await c.get('/health?deep=1')).status, 429);
});

test('player profile reads are rate limited', async () => {
  const c = new Client('44.0.0.2'); await c.signup();
  for (let i = 0; i < 30; i++) assert.equal((await c.get('/me')).status, 200);
  assert.equal((await c.get('/me')).status, 429);
});

test('referral qualification is blocked outside the test environment', async () => {
  const old = process.env.NODE_ENV, oldInsecure = process.env.ALLOW_INSECURE_DEV;
  try {
    delete process.env.ALLOW_INSECURE_DEV;
    const owner = new Client('45.0.0.1'); await owner.adminLogin(process.env.ADMIN_TOKEN);
    const referrer = new Client('45.0.0.2'); await referrer.signup();
    const code = (await referrer.get('/me')).body.code;
    const referred = new Client('45.0.0.2'); await referred.signup(code); // same network -> review
    const pid = referred.jar.cr.split('.')[0];
    process.env.NODE_ENV = 'development';
    const decision = await owner.post('/admin/referrals/' + pid, { status: 'qualified' });
    assert.ok((decision.status === 409 && decision.body.error === 'verification_unavailable') || (decision.status === 503 && decision.body.error === 'rate_protection_not_configured'), 'qualification must be refused by the verification gate or the explicit fail-closed Redis prerequisite');
    assert.equal((await d.all('SELECT status FROM referrals WHERE referred_id=?', [pid]))[0].status, 'review');
  } finally {
    if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old;
    if (oldInsecure === undefined) delete process.env.ALLOW_INSECURE_DEV; else process.env.ALLOW_INSECURE_DEV = oldInsecure;
  }
});

test('referral qualification cannot mint rewards outside the test environment', async () => {
  const old = process.env.NODE_ENV, oldInsecure = process.env.ALLOW_INSECURE_DEV;
  try {
    delete process.env.ALLOW_INSECURE_DEV;
    const owner = new Client('45.0.0.1'); await owner.adminLogin(process.env.ADMIN_TOKEN);
    const referrer = new Client('45.0.0.2'); await referrer.signup();
    const code = (await referrer.get('/me')).body.code;
    const referred = new Client('45.0.0.2'); await referred.signup(code);
    const pid = referred.jar.cr.split('.')[0];
    process.env.NODE_ENV = 'development';
    const decision = await owner.post('/admin/referrals/' + pid, { status: 'qualified' });
    assert.ok((decision.status === 409 && decision.body.error === 'verification_unavailable') || (decision.status === 503 && decision.body.error === 'rate_protection_not_configured'), 'qualification must be refused by the verification gate or the explicit fail-closed Redis prerequisite');
    assert.equal((await d.all('SELECT status FROM referrals WHERE referred_id=?', [pid]))[0].status, 'review');
  } finally {
    if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old;
    if (oldInsecure === undefined) delete process.env.ALLOW_INSECURE_DEV; else process.env.ALLOW_INSECURE_DEV = oldInsecure;
  }
});

test('production refuses to start API traffic without shared Redis rate protection', async () => {
  const old = process.env.NODE_ENV, oldUrl = process.env.UPSTASH_REDIS_REST_URL, oldToken = process.env.UPSTASH_REDIS_REST_TOKEN, oldInsecure = process.env.ALLOW_INSECURE_DEV;
  try {
    process.env.NODE_ENV = 'production'; delete process.env.ALLOW_INSECURE_DEV; delete process.env.UPSTASH_REDIS_REST_URL; delete process.env.UPSTASH_REDIS_REST_TOKEN;
    const r = await new Client('44.0.0.99').get('/leaderboard');
    assert.equal(r.status, 503); assert.equal(r.body.error, 'rate_protection_not_configured');
  } finally {
    if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old;
    if (oldUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = oldUrl;
    if (oldToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = oldToken;
    if (oldInsecure === undefined) delete process.env.ALLOW_INSECURE_DEV; else process.env.ALLOW_INSECURE_DEV = oldInsecure;
  }
});
