'use strict';
// Generates the headers section of vercel.json from csp.config.json, so the Content-Security-Policy is defined in ONE place.
//   node scripts/build-csp.js            rewrite vercel.json
//   node scripts/build-csp.js --check    exit 1 if vercel.json is out of date (also run by the tests)
//
// The shipped configuration is strict. Third-party ad scripts are disabled and must not be
// re-enabled on the game origin. Keep generated policy in sync with csp.config.json.
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');

function policies(cfg) {
  if (!cfg || cfg.mode !== 'strict') throw new Error('unsupported_csp_mode');
  if ((cfg.adScriptHosts || []).length || (cfg.adExtraHosts || []).length) throw new Error('third_party_scripts_disabled');
  if (cfg.turnstileEnabled !== undefined && typeof cfg.turnstileEnabled !== 'boolean') throw new Error('invalid_turnstile_setting');
  const turnstile = cfg.turnstileEnabled === true ? ' https://challenges.cloudflare.com' : '';
  const turnstileFrame = cfg.turnstileEnabled === true ? 'https://challenges.cloudflare.com' : "'none'";
  const report = cfg.reportUri ? `; report-uri ${cfg.reportUri}` : '';
  const tail = "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'";
  const strict = "default-src 'self'; script-src 'self'" + turnstile + "; style-src 'self'; style-src-elem 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'" + turnstile + '; frame-src ' + turnstileFrame + '; ' + tail + report;
  // Inline style blocks and external image/media origins are blocked. Only style attributes remain
  // enabled because game layout/joystick positioning uses runtime element.style updates.
  const admin = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  const api = "default-src 'none'; frame-ancestors 'none'";
  return { strict: strict.replace(/\s+/g, ' ').trim(), admin, api };
}

function build(cfg, base) {
  const P = policies(cfg);
  const common = [
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
    { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), interest-cohort=(), fullscreen=(self)' },
    { key: 'X-Frame-Options', value: 'SAMEORIGIN' }
  ];
  const game = common.concat([{ key: 'Content-Security-Policy', value: P.strict }]);
  return Object.assign({}, base, {
    headers: [
      { source: '/(.*)', headers: game },
      { source: '/', headers: game },
      { source: '/index.html', headers: game },
      { source: '/api/(.*)', headers: [{ key: 'Cache-Control', value: 'no-store' }, { key: 'X-Content-Type-Options', value: 'nosniff' }, { key: 'Strict-Transport-Security', value: 'max-age=31536000' }, { key: 'Content-Security-Policy', value: P.api }, { key: 'Referrer-Policy', value: 'no-referrer' }] }
    ]
  });
}

const read = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
function expected() { const cur = read('vercel.json'); return build(read('csp.config.json'), { functions: cur.functions, outputDirectory: 'public', rewrites: [{ source: '/api/:path*', destination: '/api/[...path]' }], ...(cur.crons ? { crons: cur.crons } : {}) }); }
module.exports = { policies, build, expected };

if (require.main === module) {
  const want = JSON.stringify(expected(), null, 1) + '\n';
  if (process.argv.includes('--check')) {
    const have = JSON.stringify(read('vercel.json'), null, 1) + '\n';
    if (have !== want) { console.error('vercel.json is out of date: run node scripts/build-csp.js'); process.exit(1); } console.log('vercel.json matches csp.config.json'); process.exit(0);
  }
  fs.writeFileSync(path.join(root, 'vercel.json'), want); console.log('vercel.json written (mode: ' + read('csp.config.json').mode + ')');
}
