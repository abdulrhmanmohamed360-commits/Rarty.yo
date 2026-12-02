'use strict';
const { restore, verifyBackup } = require('./backup');
const file = process.argv[2], confirm = process.argv.includes('--confirm'), only = process.argv.includes('--verify-only');
if (!file || (!confirm && !only)) { console.error('usage: node scripts/restore.js <backup-file> --verify-only\n       node scripts/restore.js <backup-file> --confirm   (restores only into an empty database; needs <backup-file>.sha256; see OPERATIONS.md)'); process.exit(2); }
if (only) { try { const r = verifyBackup(file); console.log('backup integrity OK (sha256 ' + r.sha256.slice(0, 16) + '...' + (r.hmac ? ', hmac verified' : '') + ')'); r.warnings.forEach((w) => console.log('note:', w)); process.exit(0); } catch (e) { console.error('NOT restorable:', e.message); process.exit(1); } }
restore(file, { confirm }).then((c) => { console.log('restored rows:', c); process.exit(0); }, (e) => { console.error('restore failed:', e.message); process.exit(1); });
