'use strict';

// Upstash Redis REST adapter. No Redis client socket is held between serverless invocations.
// Configure UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in the API project only.
const PREFIX = 'chaos-room:v1:';
const configured = () => !!(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);

async function command(args) {
  const url = String(process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || '';
  if (!url || !token || !/^https:\/\//i.test(url)) throw new Error('redis_not_configured');
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(1500)
  });
  if (!response.ok) throw new Error('redis_http_' + response.status);
  const payload = await response.json();
  if (payload && payload.error) throw new Error('redis_command_failed');
  return payload && payload.result;
}

// Token bucket enforced atomically in Redis. Returns true when request is blocked.
async function limited(key, capacity, windowMs) {
  const script = [
    "local tm=redis.call('TIME')",
    'local now=tonumber(tm[1])*1000+math.floor(tonumber(tm[2])/1000)',
    "local tok=tonumber(redis.call('GET',KEYS[1]) or ARGV[1])",
    "local last=tonumber(redis.call('GET',KEYS[2]) or now)",
    'tok=math.min(tonumber(ARGV[1]),tok+math.max(0,now-last)*tonumber(ARGV[1])/tonumber(ARGV[2]))',
    'local allowed=0',
    'if tok>=1 then tok=tok-1; allowed=1 end',
    "redis.call('SET',KEYS[1],tok,'PX',tonumber(ARGV[2])*2)",
    "redis.call('SET',KEYS[2],now,'PX',tonumber(ARGV[2])*2)",
    'return allowed'
  ].join('\n');
  const safe = String(key).replace(/[^a-zA-Z0-9:_-]/g, '_').slice(0, 180);
  const allowed = await command(['EVAL', script, '2', PREFIX + 'bucket:' + safe, PREFIX + 'time:' + safe, String(capacity), String(windowMs)]);
  return Number(allowed) !== 1;
}

async function ping() { const result = await command(['PING']); return result === 'PONG'; }

async function getJSON(key) {
  const raw = await command(['GET', PREFIX + 'cache:' + key]);
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch (_) { return null; }
}
async function setJSON(key, value, ttlSeconds) {
  await command(['SET', PREFIX + 'cache:' + key, JSON.stringify(value), 'EX', String(Math.max(1, Math.floor(ttlSeconds)))]);
}
async function del(key) { await command(['DEL', PREFIX + 'cache:' + key]); }

module.exports = { configured, command, limited, ping, getJSON, setJSON, del };
