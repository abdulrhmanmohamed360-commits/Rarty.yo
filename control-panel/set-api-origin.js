'use strict';
// Finding 6: the panel's CSP says connect-src 'self', so the browser blocks every call to the API on another domain.
// This helper pairs the two settings in one step, allowing EXACTLY the API origin (never * or a bare https:).
//   node control-panel/set-api-origin.js https://api.example.com
// It writes window.CHAOS_API_ORIGIN in public/api-config.js and adds the origin to connect-src in vercel.json. Commit and redeploy.
const fs = require('fs'), path = require('path');
const raw = String(process.argv[2] || '').trim().replace(/\/+$/, '');
let u; try { u = new URL(raw); } catch (_) { u = null; }
if (!u || u.protocol !== 'https:' || u.origin !== raw || u.username || u.password) { console.error('usage: node control-panel/set-api-origin.js https://api.example.com  (an https origin, no path)'); process.exit(1); }
const cfgFile = path.join(__dirname, 'public', 'api-config.js'), vFile = path.join(__dirname, 'vercel.json');
fs.writeFileSync(cfgFile, "'use strict';\n// Set by control-panel/set-api-origin.js together with the CSP connect-src in vercel.json.\nwindow.CHAOS_API_ORIGIN = '" + raw + "';\n");
const v = JSON.parse(fs.readFileSync(vFile, 'utf8'));
for (const block of v.headers) for (const h of block.headers) if (h.key.toLowerCase() === 'content-security-policy')
  h.value = h.value.replace(/connect-src [^;]*/, "connect-src 'self' " + raw);
fs.writeFileSync(vFile, JSON.stringify(v, null, 2) + '\n');
console.log('API origin set to ' + raw + '. Commit both files and redeploy the control panel.');
