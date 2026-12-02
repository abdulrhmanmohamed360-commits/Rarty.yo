'use strict';
// 0.7.1: Content-Security-Policy review. Policies are generated from csp.config.json (scripts/build-csp.js).
const { test, beforeEach } = require('node:test'); const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const H = require('./helpers'); const { Client } = H;
const B = require('../scripts/build-csp');
const root = path.join(__dirname, '..'), read = (f) => fs.readFileSync(path.join(root, 'public', f), 'utf8');
const readRoot = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const cfg = JSON.parse(readRoot('csp.config.json')), vercel = JSON.parse(readRoot('vercel.json'));
const header = (src, key) => ((vercel.headers.find((h) => h.source === src) || { headers: [] }).headers.find((h) => h.key === key) || {}).value;
const dir = (policy, name) => ((policy.split(';').map((x) => x.trim()).find((x) => x.startsWith(name + ' ')) || '').slice(name.length).trim().split(/\s+/).filter(Boolean));
let d, done; beforeEach(async () => { d = await H.freshDb(); done && done(); done = H.quiet(); });
test.after(() => done && done());

test('vercel.json is generated from csp.config.json and is up to date', () => {
  assert.deepEqual(vercel, B.expected());
});
test('no policy anywhere allows eval, wildcard sources or plugins', () => {
  for (const h of vercel.headers) for (const x of h.headers) if (/^Content-Security-Policy/.test(x.key)) {
    assert.ok(!/unsafe-eval/.test(x.value) && !x.value.split(/[\s;]+/).includes('*'), x.value);
    assert.ok(dir(x.value, 'object-src').includes("'none'") || /default-src 'none'/.test(x.value), 'plugins blocked: ' + x.value);
  }
});
test('admin UI is not deployed with the public game; API keeps a strict policy', () => {
  assert.ok(!fs.existsSync(path.join(root, 'admin.html')) && !fs.existsSync(path.join(root, 'admin.js')) && !fs.existsSync(path.join(root, 'admin.css')));
  assert.equal(JSON.parse(readRoot('vercel.json')).outputDirectory, 'public');
  assert.match(header('/api/(.*)', 'Content-Security-Policy'), /default-src 'none'/);
});
test('CSP blocks inline scripts and style blocks; only runtime style attributes remain allowed', () => {
  const strict = B.policies(cfg).strict, s = dir(strict, 'script-src');
  assert.ok(!s.includes("'unsafe-inline'") && !s.includes('*') && !s.includes("'unsafe-eval'"), s.join(' '));
  assert.deepEqual(s, ["'self'", 'https://challenges.cloudflare.com']);
  assert.ok(s.includes("'self'")); for (const h of cfg.adScriptHosts) assert.ok(s.includes(h));
  assert.deepEqual(dir(strict, 'style-src'), ["'self'"]);
  assert.deepEqual(dir(strict, 'style-src-elem'), ["'self'"]);
  assert.deepEqual(dir(strict, 'style-src-attr'), ["'unsafe-inline'"]);
  assert.ok(!strict.includes('https:') || strict.includes('https://challenges.cloudflare.com')); assert.ok(!strict.includes('*'));
  assert.equal(cfg.mode, 'strict');
  assert.equal(header('/', 'Content-Security-Policy'), strict, 'strict policy is enforced');
  assert.equal(header('/', 'Content-Security-Policy-Report-Only'), undefined);
});
test('strict mode allows only the fixed Cloudflare Turnstile origin and blocks arbitrary third parties', () => {
  assert.equal(cfg.mode, 'strict'); const e = header('/', 'Content-Security-Policy');
  for (const d of ['script-src','frame-src','connect-src']) assert.deepEqual(dir(e, d).filter(x => x.startsWith('https:')), ['https://challenges.cloudflare.com']);
  assert.ok(!cfg.adScriptHosts.length && !cfg.adExtraHosts.length);
});
test('CSP generation fails closed if a permissive mode or third-party script host is configured', () => {
  assert.throws(() => B.build({ ...cfg, mode: 'compat' }, {}), /unsupported_csp_mode/);
  assert.throws(() => B.build({ ...cfg, adExtraHosts: ['https://cdn.ads.example'] }, {}), /third_party_scripts_disabled/);
  const g = B.build(cfg, {}).headers[0].headers, csp = g.find((x) => x.key === 'Content-Security-Policy').value;
  assert.ok(!g.some((x) => x.key === 'Content-Security-Policy-Report-Only'));
  assert.deepEqual(dir(csp, 'script-src'), ["'self'", 'https://challenges.cloudflare.com']);
  assert.deepEqual(dir(csp, 'frame-src'), ['https://challenges.cloudflare.com']);
  assert.deepEqual(dir(csp, 'connect-src'), ["'self'", 'https://challenges.cloudflare.com']);
});
test('our own code works under the strict script policy: no inline scripts, inline handlers, eval or javascript: URLs', () => {
  const html = read('index.html');
  assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/i.test(html), 'inline <script> in index.html');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'inline event handler attribute in index.html');
  for (const f of ['game.js', 'referral.js', 'turnstile-config.js', 'ads.js', 'ads-config.js', 'ads-debug.js', 'api.js', 'audio.js', 'icons.js', 'i18n.js', 'levels.js']) {
    const js = read(f).replace(/\/\/.*$/gm, '');
    assert.ok(!/\beval\s*\(|new\s+Function\s*\(|setTimeout\s*\(\s*['"`]|setInterval\s*\(\s*['"`]/.test(js), f + ' uses eval-like code');
    assert.ok(!/javascript:|\son(click|load|error|mouse\w*|key\w*)\s*=\s*["']/i.test(js), f + ' builds inline handlers');
  }
  for (const m of read('index.html').matchAll(/<script[^>]*\ssrc="([^"]+)"/g)) assert.ok(!/^(https?:)?\/\//.test(m[1]), 'external script in index.html: ' + m[1]);
  const control = path.join(root, 'control-panel');
  assert.ok(fs.existsSync(path.join(control, 'public', 'index.html')) && fs.existsSync(path.join(control, 'public', 'admin.js')));
  assert.ok(!/<script(?![^>]*src=)[^>]*>/i.test(fs.readFileSync(path.join(control, 'public', 'index.html'), 'utf8')));
});
test('violation reports: accepted, sanitised (origins only, no query strings), rate limited, tolerant of junk', async () => {
  const logs = []; const orig = console.log; console.log = (s) => logs.push(String(s));
  try {
    const c = new Client('50.0.0.1');
    const rep = { 'csp-report': { 'document-uri': 'https://game.test/?ref=SECRET1', 'effective-directive': 'script-src-elem', 'blocked-uri': 'https://ads.example/path/x.js?uid=42', disposition: 'report' } };
    assert.equal((await c.post('/csp-report', rep)).status, 200);
    assert.equal((await c.post('/csp-report', Buffer.from(JSON.stringify(rep)))).status, 200, 'Buffer body (application/csp-report)');
    assert.equal((await c.post('/csp-report', 'not json at all')).status, 200); assert.equal((await c.post('/csp-report', [1, 2])).status, 200);
    const v = logs.map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter((x) => x && x.event === 'csp_violation');
    assert.equal(v[0].blocked, 'https://ads.example'); assert.equal(v[0].directive, 'script-src-elem'); assert.equal(v[0].page, '/'); assert.equal(v[0].mode, 'report-only');
    assert.ok(!logs.join('\n').includes('SECRET1') && !logs.join('\n').includes('uid=42'));
    for (let i = 0; i < 40; i++) await c.post('/csp-report', rep);
    assert.equal((await c.post('/csp-report', rep)).status, 429);
  } finally { console.log = orig; }
});
