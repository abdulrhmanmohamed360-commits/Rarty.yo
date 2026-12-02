'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');

test('admin panel is isolated from the public static output', () => {
  const publicDir = path.join(root, 'public');
  const adminDir = path.join(root, 'control-panel', 'public');
  assert.ok(fs.existsSync(path.join(adminDir, 'index.html')));
  assert.ok(fs.existsSync(path.join(adminDir, 'admin.js')));
  assert.ok(fs.existsSync(path.join(adminDir, 'admin.css')));
  assert.equal(fs.existsSync(path.join(publicDir, 'admin.js')), false);
  assert.equal(fs.existsSync(path.join(publicDir, 'admin.css')), false);
  const rootVercel = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  const adminVercel = JSON.parse(fs.readFileSync(path.join(root, 'control-panel', 'vercel.json'), 'utf8'));
  assert.equal(rootVercel.outputDirectory, 'public');
  assert.equal(adminVercel.outputDirectory, 'public');
});

test('admin API origin and admin CSP connect-src stay paired', () => {
  const config = fs.readFileSync(path.join(root, 'control-panel', 'public', 'api-config.js'), 'utf8');
  const configured = (config.match(/CHAOS_API_ORIGIN\s*=\s*'([^']*)'/) || [])[1];
  assert.notEqual(configured, undefined, 'api-config.js must define CHAOS_API_ORIGIN');
  assert.ok(configured === '' || /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(configured), 'API origin must be empty or a bare https origin (no path, no trailing slash)');
  const vercel = JSON.parse(fs.readFileSync(path.join(root, 'control-panel', 'vercel.json'), 'utf8'));
  const csp = vercel.headers.flatMap(x => x.headers || []).find(x => x.key.toLowerCase() === 'content-security-policy');
  assert.ok(csp);
  assert.ok(csp.value.includes("connect-src 'self'"), 'admin CSP must restrict API connections to explicitly configured same-origin/API allowlist');
  const connect = (csp.value.match(/connect-src ([^;]*)/) || [])[1].split(/\s+/);
  assert.ok(!connect.includes('*') && !connect.includes('https:'), 'connect-src must never be a wildcard');
  if (configured) assert.ok(connect.includes(configured), 'connect-src must allow exactly the configured API origin (paired settings)');
  else assert.deepEqual(connect, ["'self'"]);
});

test('admin browser assets contain no server-side admin token names or secret values', () => {
  const dir = path.join(root, 'control-panel', 'public');
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (!fs.statSync(file).isFile()) continue;
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(content, /ADMIN_TOKEN(?:_SUPPORT|_VIEWER)?\s*[:=]/);
    assert.doesNotMatch(content, /ADMIN_TOTP_SECRET\s*[:=]/);
  }
});


test('admin panel ships defensive browser security headers', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'control-panel', 'vercel.json'), 'utf8'));
  const all = new Map(cfg.headers.flatMap(x => x.headers || []).map(x => [x.key.toLowerCase(), x.value]));
  assert.equal(all.get('cache-control'), 'no-store');
  assert.equal(all.get('x-frame-options'), 'DENY');
  assert.equal(all.get('x-content-type-options'), 'nosniff');
  assert.equal(all.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(all.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(all.get('x-permitted-cross-domain-policies'), 'none');
  assert.match(all.get('permissions-policy') || '', /camera=\(\)/);
  assert.match(all.get('content-security-policy') || '', /frame-ancestors 'none'/);
});


test('admin panel retrieves the session CSRF token and sends it on every mutation', () => {
  const js = fs.readFileSync(path.join(root, 'control-panel', 'public', 'admin.js'), 'utf8');
  assert.match(js, /api\('\/session'\)/);
  assert.match(js, /X-Admin-CSRF/);
  assert.match(js, /csrf = state\.csrf/);
});
