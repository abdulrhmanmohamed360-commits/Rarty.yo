'use strict';
// Backup / restore of the data tables as one JSON file (works with Postgres and with the SQLite test driver).
//   Backup : DATABASE_URL=postgres://... node scripts/backup.js [file]
//   Restore: DATABASE_URL=postgres://... node scripts/restore.js <file> --confirm      (only into EMPTY tables)
// Optional: set BACKUP_PASSPHRASE to encrypt the file (AES-256-GCM). Backups contain payout details: keep them private.
// Integrity: every backup is written together with a proof file "<file>.sha256" (JSON: sha256 + size [+ hmac]). RESTORE REFUSES a
// backup whose proof is missing, unreadable, or does not match the file. If BACKUP_HMAC_KEY is set when the backup is made, the proof
// also carries an HMAC-SHA256 of the file; when the key is set at restore time the HMAC must be present and valid. Without a key a
// checksum only detects damage or accidental edits: someone who can rewrite BOTH files can recompute it, so keep the key separate.
//   Check only: node scripts/restore.js <file> --verify-only
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const hmacKey = () => process.env.BACKUP_HMAC_KEY || '';
const { db, DATA_TABLES } = require('../lib/db');

const pass = () => process.env.BACKUP_PASSPHRASE || '';
function assertProductionBackupConfig() {
  if (process.env.NODE_ENV !== 'production') return;
  if (pass().length < 16) throw new Error('production backup requires BACKUP_PASSPHRASE of at least 16 characters');
  if (hmacKey().length < 32) throw new Error('production backup requires BACKUP_HMAC_KEY of at least 32 characters');
}
function seal(text) {
  if (!pass()) return text;
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12), key = crypto.scryptSync(pass(), salt, 32);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv), data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return JSON.stringify({ enc: 'aes-256-gcm', salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') });
}
function unseal(text) {
  let o; try { o = JSON.parse(text); } catch (e) { throw new Error('not a backup file'); }
  if (!o.enc) return text;
  if (!pass()) throw new Error('this backup is encrypted: set BACKUP_PASSPHRASE');
  const key = crypto.scryptSync(pass(), Buffer.from(o.salt, 'base64'), 32), c = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(o.iv, 'base64'), { authTagLength: 16 });
  c.setAuthTag(Buffer.from(o.tag, 'base64'));
  try { return Buffer.concat([c.update(Buffer.from(o.data, 'base64')), c.final()]).toString('utf8'); } catch (e) { throw new Error('wrong passphrase or damaged file'); }
}


function writeProof(out, body, created) {
  const bytes = Buffer.from(body, 'utf8'), proof = { format: 2, file: path.basename(out), created, bytes: bytes.length, sha256: sha256(bytes) };
  if (hmacKey()) proof.hmac = crypto.createHmac('sha256', hmacKey()).update(bytes).digest('hex');
  const tmp = out + '.sha256.tmp'; fs.writeFileSync(tmp, JSON.stringify(proof, null, 1) + '\n', { mode: 0o600 }); fs.renameSync(tmp, out + '.sha256');
  return proof;
}
// Throws unless the proof file exists, is well formed and matches the backup file. Never touches the database.
function verifyBackup(file) {
  if (!fs.existsSync(file)) throw new Error('backup file not found');
  const proofFile = file + '.sha256';
  if (!fs.existsSync(proofFile)) throw new Error('integrity proof missing (' + path.basename(proofFile) + '): refusing to restore');
  const bytes = fs.readFileSync(file); if (!bytes.length) throw new Error('backup file is empty');
  const raw = fs.readFileSync(proofFile, 'utf8').trim(); let proof;
  try { proof = JSON.parse(raw); } catch (e) { const m = raw.match(/^([a-f0-9]{64})(\s+\S.*)?$/); proof = m ? { format: 1, sha256: m[1] } : null; }   // format 1 = 0.7.0 ("<hex>  <name>")
  if (!proof || typeof proof !== 'object' || !/^[a-f0-9]{64}$/.test(String(proof.sha256))) throw new Error('integrity proof is invalid: refusing to restore');
  if (proof.bytes !== undefined && proof.bytes !== bytes.length) throw new Error('checksum mismatch: the backup file size differs from its proof');
  const a = Buffer.from(sha256(bytes)), b = Buffer.from(proof.sha256);
  if (!crypto.timingSafeEqual(a, b)) throw new Error('checksum mismatch: the backup file was changed or damaged');
  const warnings = [];
  if (hmacKey()) {
    if (!/^[a-f0-9]{64}$/.test(String(proof.hmac || ''))) throw new Error('authenticity proof missing: BACKUP_HMAC_KEY is set but the proof has no hmac');
    if (!crypto.timingSafeEqual(Buffer.from(crypto.createHmac('sha256', hmacKey()).update(bytes).digest('hex')), Buffer.from(proof.hmac))) throw new Error('authenticity check failed: wrong BACKUP_HMAC_KEY or the backup was forged');
  } else if (proof.hmac) warnings.push('the proof has an hmac but BACKUP_HMAC_KEY is not set: only the checksum was verified');
  else warnings.push('no BACKUP_HMAC_KEY: the checksum detects damage, not deliberate rewriting of both files');
  return { ok: true, sha256: proof.sha256, hmac: !!hmacKey(), warnings };
}

async function backup(file) {
  assertProductionBackupConfig();
  const d = await db(), data = { format: 1, created: new Date().toISOString(), tables: {} }, rows = {};
  await d.tx(async (tx) => {
    for (const t of DATA_TABLES) { data.tables[t] = await tx.all('SELECT * FROM ' + t); rows[t] = data.tables[t].length; }
  }, { isolation: 'repeatable read' });
  const out = file || path.join('backups', 'chaos-room-' + data.created.replace(/[:.]/g, '-') + (pass() ? '.json.enc' : '.json'));
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  const body = seal(JSON.stringify(data)); fs.writeFileSync(out, body, { mode: 0o600 });
  writeProof(out, body, data.created);
  return { file: out, rows };
}
async function restore(file, opt = {}) {
  assertProductionBackupConfig();
  if (!opt.confirm) throw new Error('refusing to restore without confirm');
  verifyBackup(file);                                           // BEFORE anything is read, decrypted or written
  const data = JSON.parse(unseal(fs.readFileSync(file, 'utf8'))); if (data.format !== 1) throw new Error('unknown backup format');
  const d = await db();
  for (const t of DATA_TABLES) if (Number((await d.all('SELECT COUNT(*) AS c FROM ' + t))[0].c) > 0) throw new Error('table ' + t + ' is not empty: restore only into a fresh database');
  const counts = {};
  await d.tx(async (tx) => {
    for (const t of DATA_TABLES) {
      counts[t] = 0;
      for (const r of data.tables[t] || []) {
        const cols = Object.keys(r); if (!cols.length || !cols.every((c) => /^[a-z_]+$/.test(c))) throw new Error('bad column name in ' + t);
        const inserted = await tx.run(`INSERT INTO ${t}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')}) ON CONFLICT DO NOTHING`, cols.map((c) => r[c]));
        if (inserted.rowCount !== 1) throw new Error('restore conflict in table ' + t + ': refusing partial restore');
        counts[t]++;
      }
    }
  });
  return counts;
}
module.exports = { backup, restore, verifyBackup };
if (require.main === module) backup(process.argv[2]).then((r) => { console.log('backup written:', r.file, '(+ integrity proof ' + path.basename(r.file) + '.sha256: keep both files together)'); console.log(r.rows); process.exit(0); }, (e) => { console.error('backup failed:', e.message); process.exit(1); });
