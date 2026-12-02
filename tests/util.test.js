'use strict';
const { test } = require('node:test'); const assert = require('node:assert/strict');
const crypto = require('node:crypto');
require('./helpers');
const U = require('../lib/util'), LV = require('../lib/levels');

test('IPv6 addresses are canonicalized and grouped by /48; IPv4-mapped become IPv4', () => {
  assert.equal(U.normIp('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), U.normIp('2001:db8:1:2::1'));
  assert.equal(U.normIp('2001:db8:1:2::1'), U.normIp('2001:db8:1:3::1'), 'rotating /64s inside a /48 shares one bucket');
  assert.notEqual(U.normIp('2001:db8:1:2::1'), U.normIp('2001:db8:2:2::1'), 'different /48 prefixes remain separate');
  assert.equal(U.normIp('2001:0db8:0001:0002:0000:0000:0000:0001'), U.normIp('2001:db8:1:ffff::1'), 'expanded and compressed forms canonicalize');
  assert.equal(U.normIp('::ffff:10.0.0.7'), '10.0.0.7'); assert.equal(U.normIp('::ffff:0102:0304'), '1.2.3.4'); assert.equal(U.normIp('8.8.8.8'), '8.8.8.8');
  assert.equal(U.normIp('0:0:0:0:0:ffff:192.0.2.1'), '192.0.2.1', 'expanded dotted IPv4-mapped form canonicalizes');
  assert.equal(U.normIp('0:0:0:0:0:ffff:c000:0201'), '192.0.2.1', 'expanded hexadecimal IPv4-mapped form canonicalizes');
});
test('TOTP matches the RFC 6238 test vector', () => {
  assert.equal(U.totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59000, 8), '94287082');
  assert.equal(U.totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1111111109000, 8), '07081804');
});
test('proof of work: valid solution passes, wrong nonce / forged / expired challenge fail', () => {
  const c = U.powIssue(); let n = 0;
  while (U.zeroBits(require('crypto').createHash('sha256').update(c.ch + ':' + n).digest()) < c.bits) n++;
  assert.ok(U.powCheck({ ch: c.ch, nonce: n }));
  let bad = 0; while (U.zeroBits(require('crypto').createHash('sha256').update(c.ch + ':' + bad).digest()) >= c.bits) bad++;
  assert.equal(U.powCheck({ ch: c.ch, nonce: bad }), null);
  assert.equal(U.powCheck({ ch: c.ch.slice(0, -1) + (c.ch.endsWith('0') ? '1' : '0'), nonce: n }), null);
  assert.equal(U.powCheck({ ch: '1.2.3', nonce: 1 }), null);
  assert.equal(U.powCheck(null), null);
  const real = Date.now; Date.now = () => real() + 10 * 60000; assert.equal(U.powCheck({ ch: c.ch, nonce: n }), null); Date.now = real;
});
test('bot filters: real browsers pass, tools and crawlers do not (and "Cubot" phones are not bots)', () => {
  for (const ua of ['curl/8.0', 'python-requests/2.31', 'Mozilla/5.0 (compatible; Googlebot/2.1)', 'HeadlessChrome/120', 'Go-http-client/1.1']) assert.ok(U.BOT_HARD.test(ua), ua);
  for (const ua of ['Mozilla/5.0 (Linux; Android 11; CUBOT_X30) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1']) { assert.ok(!U.BOT_HARD.test(ua), ua); assert.ok(!U.BOT_SOFT.test(ua), ua); }
});
test('every room has a server-side minimum time derived from its map', () => {
  assert.equal(LV.count(), 20);
  for (let i = 1; i <= 20; i++) assert.ok(LV.minMs(i) > 1000, 'room ' + i);
  assert.ok(LV.minMs(20) > LV.minMs(1) * 3, 'the 121-tile room must need much more time than the 15-tile room');
  assert.ok(LV.roomScore(1, 20000) > LV.roomScore(1, 80000));
});

test('proof-of-work challenges are bound to the issuing network', () => {
  const c = U.powIssue('network-a'); let n = 0;
  for (;; n++) if (U.zeroBits(crypto.createHash('sha256').update(c.ch + ':' + n).digest()) >= c.bits) break;
  assert.ok(U.powCheck({ ch: c.ch, nonce: n }, 'network-a'));
  assert.equal(U.powCheck({ ch: c.ch, nonce: n }, 'network-b'), null);
});

test('secure mode cannot be disabled in production and test mode requires SQLite', () => {
  const oldEnv = process.env.NODE_ENV, oldDriver = process.env.DB_DRIVER, oldOptOut = process.env.ALLOW_INSECURE_DEV, oldVercel = process.env.VERCEL, oldVercelEnv = process.env.VERCEL_ENV;
  try {
    delete process.env.VERCEL;
    process.env.NODE_ENV = 'production'; process.env.ALLOW_INSECURE_DEV = '1';
    assert.equal(U.secureMode(), true);
    process.env.NODE_ENV = 'test'; process.env.DB_DRIVER = 'pg';
    assert.equal(U.secureMode(), true);
    process.env.DB_DRIVER = 'sqlite';
    assert.equal(U.secureMode(), false);
    process.env.NODE_ENV = 'development'; delete process.env.ALLOW_INSECURE_DEV;
    assert.equal(U.secureMode(), true);
    process.env.ALLOW_INSECURE_DEV = '1';
    assert.equal(U.secureMode(), false);
    process.env.VERCEL = '1'; process.env.VERCEL_ENV = 'production';
    assert.equal(U.secureMode(), true, 'Vercel must never allow insecure-development opt-outs');
  } finally {
    if (oldEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldEnv;
    if (oldDriver === undefined) delete process.env.DB_DRIVER; else process.env.DB_DRIVER = oldDriver;
    if (oldOptOut === undefined) delete process.env.ALLOW_INSECURE_DEV; else process.env.ALLOW_INSECURE_DEV = oldOptOut;
    if (oldVercel === undefined) delete process.env.VERCEL; else process.env.VERCEL = oldVercel;
    if (oldVercelEnv === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = oldVercelEnv;
  }
});

test('proxy IP header is trusted only when explicitly enabled for Vercel', () => {
  const old = process.env.TRUST_PROXY_HEADER; const req = { headers: { 'x-forwarded-for': '8.8.8.8', 'x-vercel-forwarded-for': '9.9.9.9' }, socket: { remoteAddress: '127.0.0.1' } };
  process.env.VERCEL = '1'; process.env.TRUST_PROXY_HEADER = '0'; assert.equal(U.ipOf(req), '127.0.0.1');
  process.env.TRUST_PROXY_HEADER = '1'; assert.equal(U.ipOf(req), '8.8.8.8');
  if (old === undefined) delete process.env.TRUST_PROXY_HEADER; else process.env.TRUST_PROXY_HEADER = old;
});

test('payout encryption decrypts with a configured previous key during rotation', () => {
  const current = process.env.PAYOUT_DETAILS_KEY, previous = process.env.PAYOUT_DETAILS_KEY_PREVIOUS;
  process.env.PAYOUT_DETAILS_KEY = '11'.repeat(32); delete process.env.PAYOUT_DETAILS_KEY_PREVIOUS;
  const oldCipher = U.encryptPayoutDetails('bank-account-123');
  process.env.PAYOUT_DETAILS_KEY = '22'.repeat(32); process.env.PAYOUT_DETAILS_KEY_PREVIOUS = '11'.repeat(32);
  assert.equal(U.decryptPayoutDetails(oldCipher), 'bank-account-123');
  const newCipher = U.encryptPayoutDetails('new-bank-account');
  assert.equal(U.decryptPayoutDetails(newCipher), 'new-bank-account');
  if (current === undefined) delete process.env.PAYOUT_DETAILS_KEY; else process.env.PAYOUT_DETAILS_KEY = current;
  if (previous === undefined) delete process.env.PAYOUT_DETAILS_KEY_PREVIOUS; else process.env.PAYOUT_DETAILS_KEY_PREVIOUS = previous;
});

test('owner alerts deliver to configured Telegram and Resend email only, with fixed HTTPS destinations', async () => {
  const oldFetch = global.fetch;
  const names = ['ALERT_TELEGRAM_BOT_TOKEN','ALERT_TELEGRAM_CHAT_ID','ALERT_EMAIL_API_KEY','ALERT_EMAIL_TO','ALERT_EMAIL_FROM','ALERT_WEBHOOK_URL'];
  const old = Object.fromEntries(names.map(k => [k, process.env[k]]));
  const calls = []; global.fetch = async (url, options) => {
    calls.push({ url, options });
    return url.includes('telegram') ? { ok: true, json: async () => ({ ok: true }) } : { ok: true };
  };
  try {
    process.env.ALERT_TELEGRAM_BOT_TOKEN = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
    process.env.ALERT_TELEGRAM_CHAT_ID = '-1001234567890';
    process.env.ALERT_EMAIL_API_KEY = 're_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456';
    process.env.ALERT_EMAIL_TO = 'owner@example.com'; process.env.ALERT_EMAIL_FROM = 'alerts@example.com';
    process.env.ALERT_WEBHOOK_URL = 'https://attacker.example/ignored';
    const result = await U.sendAlert('database health check failed', 'test-telegram-email');
    assert.deepEqual(result.sent.sort(), ['email','telegram']);
    assert.equal(calls.length, 2);
    assert.ok(calls.some(x => x.url === 'https://api.telegram.org/bot' + process.env.ALERT_TELEGRAM_BOT_TOKEN + '/sendMessage'));
    assert.ok(calls.some(x => x.url === 'https://api.resend.com/emails'));
    for (const call of calls) { assert.equal(call.options.redirect, 'error'); assert.equal(call.options.method, 'POST'); }
    const email = calls.find(x => x.url === 'https://api.resend.com/emails');
    assert.deepEqual(JSON.parse(email.options.body).to, ['owner@example.com']);
    assert.equal((await U.sendAlert('duplicate', 'test-telegram-email')).skipped, 'throttled');
  } finally {
    global.fetch = oldFetch;
    for (const k of names) if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k];
  }
});
test('owner alert delivery is disabled unless the recipient and provider credentials are complete', async () => {
  const oldFetch = global.fetch, old = process.env.ALERT_EMAIL_TO;
  let calls = 0; global.fetch = async () => { calls++; return { ok: true }; };
  try {
    delete process.env.ALERT_TELEGRAM_BOT_TOKEN; delete process.env.ALERT_TELEGRAM_CHAT_ID;
    delete process.env.ALERT_EMAIL_API_KEY; process.env.ALERT_EMAIL_TO = 'not-an-email';
    assert.equal((await U.sendAlert('no configured destination', 'test-alert-unconfigured')).skipped, 'not_configured');
    assert.equal(calls, 0);
  } finally { global.fetch = oldFetch; if (old === undefined) delete process.env.ALERT_EMAIL_TO; else process.env.ALERT_EMAIL_TO = old; }
});
