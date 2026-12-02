'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Redis = require('../lib/redis');

test('Redis token bucket uses one atomic EVAL request and reports allowed/blocked', async () => {
  const oldFetch = global.fetch, oldUrl = process.env.UPSTASH_REDIS_REST_URL, oldToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const calls = [];
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ result: calls.length === 1 ? 1 : 0 }) };
  };
  try {
    assert.equal(Redis.configured(), true);
    assert.equal(await Redis.limited('api:test', 10, 60000), false);
    assert.equal(await Redis.limited('api:test', 10, 60000), true);
    assert.equal(calls.length, 2);
    const args = JSON.parse(calls[0].options.body);
    assert.equal(args[0], 'EVAL');
    assert.match(args[1], /redis\.call\('TIME'\)/);
    assert.match(args[3], /chaos-room:v1:bucket:/);
    assert.equal(calls[0].options.headers.Authorization, 'Bearer test-token');
  } finally {
    global.fetch = oldFetch;
    if (oldUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = oldUrl;
    if (oldToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = oldToken;
  }
});

test('Redis JSON cache reads, writes with TTL, and deletes namespaced keys', async () => {
  const oldFetch = global.fetch, oldUrl = process.env.UPSTASH_REDIS_REST_URL, oldToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const calls = [];
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test'; process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  global.fetch = async (url, options) => { const args = JSON.parse(options.body); calls.push(args); return { ok: true, json: async () => ({ result: args[0] === 'GET' ? '{"cached":true}' : 'OK' }) }; };
  try {
    assert.deepEqual(await Redis.getJSON('settings'), { cached: true });
    await Redis.setJSON('settings', { x: 1 }, 30);
    await Redis.del('settings');
    assert.deepEqual(calls.map((x) => x[0]), ['GET', 'SET', 'DEL']);
    assert.equal(calls[1][3], 'EX'); assert.equal(calls[1][4], '30');
  } finally {
    global.fetch = oldFetch;
    if (oldUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = oldUrl;
    if (oldToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = oldToken;
  }
});
