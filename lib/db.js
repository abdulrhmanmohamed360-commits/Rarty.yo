'use strict';
// Portable DB layer. Production: Postgres (DATABASE_URL, e.g. Neon / Supabase / Vercel Postgres). Tests: DB_DRIVER=sqlite.
// SQL uses ? placeholders (converted to $n for Postgres), BIGINT ms timestamps, NUMERIC amounts, TEXT ids.
//
// tx(fn): runs fn inside a transaction. fn receives { all, run, lock }.
//   lock(key) serialises concurrent transactions that use the same key (Postgres advisory lock; SQLite transactions are
//   already serialised by an in-process queue). Never call db.tx() from inside another tx callback.
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS players(id TEXT PRIMARY KEY,key_hash TEXT NOT NULL,ref_code TEXT UNIQUE NOT NULL,visitor_hash TEXT,ip_hash TEXT,created BIGINT NOT NULL,last_seen BIGINT,name TEXT,ua_hash TEXT,key_expires BIGINT)',
  'CREATE INDEX IF NOT EXISTS players_ip ON players(ip_hash)',
  'CREATE INDEX IF NOT EXISTS players_created ON players(created)',
  'CREATE TABLE IF NOT EXISTS visits(id TEXT PRIMARY KEY,ref_code TEXT NOT NULL,visitor_hash TEXT NOT NULL,ip_hash TEXT NOT NULL,created BIGINT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS visits_ref ON visits(ref_code)',
  'CREATE INDEX IF NOT EXISTS visits_ref_visitor_created ON visits(ref_code,visitor_hash,created)',
  'CREATE TABLE IF NOT EXISTS referrals(referred_id TEXT PRIMARY KEY,referrer_id TEXT NOT NULL,status TEXT NOT NULL,reason TEXT,created BIGINT NOT NULL,qualified_at BIGINT)',
  'CREATE INDEX IF NOT EXISTS referrals_referrer ON referrals(referrer_id)',
  'CREATE INDEX IF NOT EXISTS referrals_ref_status ON referrals(referrer_id,status)',
  'CREATE INDEX IF NOT EXISTS referrals_created ON referrals(created)',
  'CREATE INDEX IF NOT EXISTS referrals_status ON referrals(status)',
  'CREATE TABLE IF NOT EXISTS player_rooms(player_id TEXT NOT NULL,room INTEGER NOT NULL,best_ms BIGINT NOT NULL,created BIGINT NOT NULL,PRIMARY KEY(player_id,room))',
  'CREATE INDEX IF NOT EXISTS player_rooms_room_best ON player_rooms(room,best_ms)',
  'CREATE TABLE IF NOT EXISTS player_milestones(player_id TEXT PRIMARY KEY,rooms INTEGER NOT NULL,status TEXT NOT NULL,verification_level TEXT NOT NULL,created BIGINT NOT NULL,updated BIGINT NOT NULL,reviewed_at BIGINT,reviewed_by TEXT)',
  'CREATE INDEX IF NOT EXISTS player_milestones_status_created ON player_milestones(status,created)',
  'CREATE TABLE IF NOT EXISTS rewards(id TEXT PRIMARY KEY,referrer_id TEXT NOT NULL,block_index INTEGER NOT NULL,amount NUMERIC NOT NULL,status TEXT NOT NULL,withdrawal_id TEXT,created BIGINT NOT NULL,updated BIGINT NOT NULL,UNIQUE(referrer_id,block_index))',
  'CREATE INDEX IF NOT EXISTS rewards_ref_status_withdrawal ON rewards(referrer_id,status,withdrawal_id)',
  'CREATE TABLE IF NOT EXISTS withdrawals(id TEXT PRIMARY KEY,player_id TEXT NOT NULL,amount NUMERIC NOT NULL,details TEXT,status TEXT NOT NULL,created BIGINT NOT NULL,updated BIGINT NOT NULL)',
  "CREATE UNIQUE INDEX IF NOT EXISTS one_open_withdrawal ON withdrawals(player_id) WHERE status='requested'",
  'CREATE INDEX IF NOT EXISTS withdrawals_player_created ON withdrawals(player_id,created)',
  'CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT)',
  'CREATE TABLE IF NOT EXISTS audit(id TEXT PRIMARY KEY,actor TEXT,action TEXT,detail TEXT,created BIGINT NOT NULL,ip_hash TEXT)',
  'CREATE TABLE IF NOT EXISTS ops_alerts(id TEXT PRIMARY KEY,category TEXT NOT NULL,severity TEXT NOT NULL,title TEXT NOT NULL,detail TEXT NOT NULL,status TEXT NOT NULL,occurrences INTEGER NOT NULL DEFAULT 1,created BIGINT NOT NULL,last_seen BIGINT NOT NULL,acknowledged_at BIGINT,closed_at BIGINT)',
  'CREATE INDEX IF NOT EXISTS ops_alerts_status_created ON ops_alerts(status,created)',
  'CREATE INDEX IF NOT EXISTS ops_alerts_category_status ON ops_alerts(category,status)',
  'CREATE TABLE IF NOT EXISTS rate(k TEXT NOT NULL,t BIGINT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS rate_k ON rate(k,t)',
  // v0.7: one active, server-timed run per player (a room attempt starts here, completion is checked against it)
  'CREATE TABLE IF NOT EXISTS runs(player_id TEXT PRIMARY KEY,room INTEGER NOT NULL,started BIGINT NOT NULL)',
  // v0.7: single-use proof-of-work challenges for sign-up
  'CREATE TABLE IF NOT EXISTS pow_used(id TEXT PRIMARY KEY,t BIGINT NOT NULL)',
  // v0.7.1: single-use visit proofs issued by the server when a referral link is opened (only a hash of the token is stored)
  'CREATE TABLE IF NOT EXISTS visit_proofs(id TEXT PRIMARY KEY,ref_code TEXT NOT NULL,visitor_hash TEXT NOT NULL,created BIGINT NOT NULL,expires BIGINT NOT NULL,used BIGINT)',
  // v0.7: admin sessions (only a hash of the session id is stored)
  'CREATE TABLE IF NOT EXISTS admin_sessions(id TEXT PRIMARY KEY,role TEXT NOT NULL,csrf TEXT NOT NULL,ip_hash TEXT,created BIGINT NOT NULL,expires BIGINT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS admin_totp_uses(id TEXT PRIMARY KEY,step BIGINT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS ip_blocks(id TEXT PRIMARY KEY,ip_hash TEXT NOT NULL,network_fingerprint TEXT NOT NULL,reason TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,created BIGINT NOT NULL,expires BIGINT,created_by TEXT NOT NULL,updated BIGINT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS ip_blocks_lookup ON ip_blocks(ip_hash,active,expires)',
  'CREATE TABLE IF NOT EXISTS activity_events(id TEXT PRIMARY KEY,event TEXT NOT NULL,route TEXT NOT NULL,ip_hash TEXT NOT NULL,visitor_hash TEXT,player_id TEXT,detail TEXT,created BIGINT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS activity_events_created ON activity_events(created)',
  'CREATE INDEX IF NOT EXISTS activity_events_event_created ON activity_events(event,created)',
  'CREATE TABLE IF NOT EXISTS health_checks(id TEXT PRIMARY KEY,db_status TEXT NOT NULL,db_ms INTEGER,redis_status TEXT NOT NULL,redis_ms INTEGER,created BIGINT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS health_checks_created ON health_checks(created)',
  'CREATE TABLE IF NOT EXISTS api_requests(id TEXT PRIMARY KEY,method TEXT NOT NULL,route TEXT NOT NULL,status INTEGER NOT NULL,duration_ms INTEGER NOT NULL,ip_hash TEXT,created BIGINT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS api_requests_created ON api_requests(created)',
  'CREATE INDEX IF NOT EXISTS api_requests_route_created ON api_requests(route,created)'
];
// Columns added after v0.6 for databases that already exist (CREATE TABLE IF NOT EXISTS does not add columns).
const MIGRATIONS = [['players', 'name', 'TEXT'], ['players', 'ua_hash', 'TEXT'], ['players', 'key_expires', 'BIGINT'], ['audit', 'ip_hash', 'TEXT']];
// Tables that hold real data (used by scripts/backup.js and scripts/restore.js). Order = safe restore order.
const DATA_TABLES = ['players', 'visits', 'referrals', 'player_rooms', 'player_milestones', 'rewards', 'withdrawals', 'settings', 'audit', 'ops_alerts', 'admin_totp_uses', 'ip_blocks', 'activity_events', 'health_checks', 'api_requests'];

const pgConv = (sql) => { let i = 0; return sql.replace(/\?/g, () => '$' + (++i)); };

function make() {
  if (process.env.DB_DRIVER === 'sqlite') {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.env.SQLITE_PATH || ':memory:');
    const all = async (s, p = []) => db.prepare(s).all(...p);
    const run = async (s, p = []) => ({ rowCount: Number(db.prepare(s).run(...p).changes) });
    let chain = Promise.resolve();
    const tx = (fn) => {
      const p = chain.then(async () => {
        db.exec('BEGIN');
        try { const r = await fn({ all, run, lock: async () => {} }); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
      });
      chain = p.catch(() => {});
      return p;
    };
    return { driver: 'sqlite', all, run, tx };
  }
  const { Pool } = require('pg');
  // Serverless-safe defaults: use the provider's pooled DATABASE_URL (PgBouncer/Neon pooler), not a direct endpoint.
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, connectionTimeoutMillis: 2000, idleTimeoutMillis: 10000, statement_timeout: 5000, query_timeout: 6000, options: '-c idle_in_transaction_session_timeout=5000' });
  const q = (c) => ({
    all: async (s, p = []) => (await c.query(pgConv(s), p)).rows,
    run: async (s, p = []) => ({ rowCount: (await c.query(pgConv(s), p)).rowCount }),
    lock: async (k) => { await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [String(k)]); }
  });
  return {
    driver: 'pg', ...q(pool),
    async tx(fn, options = {}) {
      const c = await pool.connect();
      try { await c.query(options.isolation === 'repeatable read' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN'); const r = await fn(q(c)); await c.query('COMMIT'); return r; }
      catch (e) { try { await c.query('ROLLBACK'); } catch (_) {} throw e; }
      finally { c.release(); }
    }
  };
}

async function init() {
  const d = make();
  for (const s of SCHEMA) await d.run(s);
  for (const [t, c, ty] of MIGRATIONS) {
    try { await d.run(d.driver === 'pg' ? `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS ${c} ${ty}` : `ALTER TABLE ${t} ADD COLUMN ${c} ${ty}`); }
    catch (e) { if (!/duplicate column|already exists/i.test(String(e && e.message))) throw e; }
  }
  // Legacy accounts receive a bounded credential lifetime on first upgrade.
  await d.run('UPDATE players SET key_expires=? WHERE key_expires IS NULL', [Date.now() + 7776000000]);
  return d;
}
let ready = null;
module.exports = {
  db() { if (!ready) ready = init().catch((e) => { ready = null; throw e; }); return ready; },
  reset() { ready = null; },          // tests only: forget the cached connection
  SCHEMA, MIGRATIONS, DATA_TABLES
};
