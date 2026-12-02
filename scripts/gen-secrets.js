'use strict';
// Prints fresh random values for the environment variables. Run locally:  node scripts/gen-secrets.js
const crypto = require('crypto');
const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32 = (buf) => { let bits = '', out = ''; for (const b of buf) bits += b.toString(2).padStart(8, '0'); for (let i = 0; i + 5 <= bits.length; i += 5) out += A[parseInt(bits.slice(i, i + 5), 2)]; return out; };
const hex = (n) => crypto.randomBytes(n).toString('hex');
const totp = b32(crypto.randomBytes(20));
console.log('HASH_SALT=' + hex(32));
console.log('ADMIN_TOKEN=' + hex(24));
console.log('ADMIN_TOTP_SECRET=' + totp + '   (REQUIRED; add this key to an authenticator app: otpauth://totp/CHAOS%20ROOM%20admin?secret=' + totp + '&issuer=CHAOS%20ROOM)');
console.log('PAYOUT_DETAILS_KEY=' + hex(32) + '   (REQUIRED; encrypts payout destinations at rest)');
console.log('BACKUP_PASSPHRASE=' + hex(24) + '   (REQUIRED for production backups)');
console.log('BACKUP_HMAC_KEY=' + hex(32) + '   (REQUIRED for production backups; store separately)');
console.log('\nPaste them into Vercel > Settings > Environment Variables. Keep HASH_SALT forever: changing it logs everybody out and breaks referral links.');
