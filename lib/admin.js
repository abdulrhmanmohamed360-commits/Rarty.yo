'use strict';
// Admin API. Security model (v0.7):
//  - The secret tokens are only used ONCE, at POST /api/admin/login. The separate control panel receives
//    a short-lived opaque session token and keeps it in memory only (never localStorage/sessionStorage/cookies).
//    Requests use Authorization: Bearer, so the browser does not attach admin credentials ambiently.
//  - Exactly one administrative identity: OWNER (ADMIN_TOKEN). No support/viewer roles or secondary admin tokens.
//  - Optional second factor: set ADMIN_TOTP_SECRET (base32) and every login also needs the 6 digit code from an authenticator app.
//  - Every login, failed login and change is written to the audit table (role, hashed network address, before/after values).
const U = require('./util');
const Redis = require('./redis');
const { sha, uid, now, eq, num, pos, rnd } = U;
const net = require('node:net');
const Alerts = require('./alerts');

const OWNER_ENV = 'ADMIN_TOKEN';
const hours = () => 1; // owner bearer sessions are capped at one hour; no environment override
function roleFor(token) { const v = process.env[OWNER_ENV]; return v && token && eq(token, v) ? 'owner' : null; }
function can(role) { return role === 'owner'; }

async function admin(ctx, method, path, deps) {
  const { d, req, res, b, send } = ctx, { limited, settings, evalRewards, ALL_KEYS, NUMERIC_KEYS, FLAG_KEYS } = deps;
  const ipH = U.ipHash(req);
  const audit = (actor, action, detail) => d.run('INSERT INTO audit(id,actor,action,detail,created,ip_hash) VALUES(?,?,?,?,?,?)', [uid(), actor, action, JSON.stringify(detail || {}).slice(0, 800), now(), ipH]);
  if (!process.env.ADMIN_TOKEN) return send(503, { error: 'service_unavailable' });
  // MFA is fail-closed by default. Only automated tests may explicitly disable it.
  const production = U.secureMode();
  const requireTotp = production || process.env.ADMIN_REQUIRE_TOTP !== 'false';
  if (production) {
    const origin = process.env.ADMIN_ORIGIN || '';
    let validOrigin = false; try { const u = new URL(origin); validOrigin = u.protocol === 'https:' && u.origin === origin && !u.username && !u.password; } catch (_) {}
    if (!validOrigin || !U.validTotpSecret(process.env.ADMIN_TOTP_SECRET) || (process.env.ADMIN_TOKEN || '').length < 32)
      return send(503, { error: 'admin_security_not_configured' });
  }

  // ---- login ----
  if (path === '/admin/login' && method === 'POST') {
    if (await limited(d, 'adm:' + ipH, 10, 600000)) { U.log('admin_locked', {}); return send(429, { error: 'locked' }); }
    const role = roleFor(String(b.token || '').slice(0, 200)), secret = process.env.ADMIN_TOTP_SECRET;
    const step = secret ? U.totpStep(secret, b.otp) : null;
    if (!role || (requireTotp && !U.validTotpSecret(secret)) || (requireTotp && step === null) || (secret && step === null)) {
      await audit('anonymous', 'login_failed', {}); U.log('admin_login_failed', {}); await Alerts.raise(d, 'محاولة تسجيل دخول غير ناجحة إلى لوحة الإدارة', 'admin_auth', 'critical');
      return send(401, { error: 'unauthorized' });
    }
    if (secret) {
      const totpId = sha(secret);
      const fresh = await d.tx(async (t) => {
        await t.lock('admin-totp:' + totpId);
        const prev = (await t.all('SELECT step FROM admin_totp_uses WHERE id=?', [totpId]))[0];
        if (prev && Number(prev.step) >= step) return false;
        await t.run('DELETE FROM admin_totp_uses WHERE id=?', [totpId]);
        await t.run('INSERT INTO admin_totp_uses(id,step) VALUES(?,?)', [totpId, step]);
        return true;
      });
      if (!fresh) { await audit('anonymous', 'login_replay', {}); await Alerts.raise(d, 'محاولة إعادة استخدام رمز المصادقة', 'admin_login_replay', 'critical'); return send(401, { error: 'unauthorized' }); }
    }
    const sid = rnd(32), csrf = rnd(16), age = hours() * 3600;
    await d.run('INSERT INTO admin_sessions(id,role,csrf,ip_hash,created,expires) VALUES(?,?,?,?,?,?)', [sha(sid), role, csrf, ipH, now(), now() + age * 1000]);
    await audit(role, 'login', {});
    return send(200, { ok: true, role, session: sid, expires_in: age });
  }

  // ---- everything else needs a valid session ----
  // The separate control panel uses an explicit bearer session. Do not accept legacy admin cookies.
  const auth = String(req.headers.authorization || '').match(/^Bearer ([A-Za-z0-9_-]{40,})$/);
  const sid = auth ? auth[1] : null;
  const s = sid ? (await d.all('SELECT * FROM admin_sessions WHERE id=? AND expires>?', [sha(sid), now()]))[0] : null;
  if (!s) return send(401, { error: 'unauthorized' });
  if (s.ip_hash && s.ip_hash !== ipH) { await d.run('DELETE FROM admin_sessions WHERE id=?', [s.id]); return send(401, { error: 'session_network_changed' }); }
  const role = s.role;
  if (role !== 'owner') { await d.run('DELETE FROM admin_sessions WHERE id=?', [s.id]); return send(401, { error: 'owner_only' }); }
  // Bind every state-changing request to the CSRF nonce returned by GET /admin/session.
  // The bearer token is memory-only, but this second check protects against accidental
  // future changes that introduce ambient credentials or weaken the panel's request model.
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const suppliedCsrf = String(req.headers['x-admin-csrf'] || '');
    if (!s.csrf || !suppliedCsrf || !eq(s.csrf, suppliedCsrf)) {
      await audit(role, 'csrf_rejected', { method, path });
      return send(403, { error: 'csrf' });
    }
  }
  const adminLimit = method === 'GET' ? 180 : 90;
  if (await limited(d, 'admin-session:' + s.id, adminLimit, 60000)) return send(429, { error: 'rate' });
  if (path === '/admin/session' && method === 'GET') return send(200, { ok: true, role, csrf: s.csrf });
  // Admin mutations require the explicit in-memory Bearer session issued by /admin/login.
  if (path === '/admin/logout' && method === 'POST') {
    await d.run('DELETE FROM admin_sessions WHERE id=?', [s.id]); await audit(role, 'logout', {});
    return send(200, { ok: true });
  }
  if (!can(role, method, path)) { await audit(role, 'forbidden', { method, path }); return send(403, { error: 'forbidden' }); }

  const rawLimit = Number(req.query && req.query.limit);
  const lim = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(200, rawLimit) : 100;
  const st = String((req.query && req.query.status) || '').slice(0, 32);
  const c = async (q, a) => num((await d.all(q, a || []))[0].c);

  if (path === '/admin/overview' && method === 'GET') {
    const sums = {}; (await d.all('SELECT status,SUM(amount) AS s,COUNT(*) AS n FROM rewards GROUP BY status')).forEach((r) => { sums[r.status] = { amount: num(r.s), count: num(r.n) }; });
    const refs = {}; (await d.all('SELECT status,COUNT(*) AS n FROM referrals GROUP BY status')).forEach((r) => { refs[r.status] = num(r.n); });
    const wd = {}; (await d.all('SELECT status,COUNT(*) AS n FROM withdrawals GROUP BY status')).forEach((r) => { wd[r.status] = num(r.n); });
    return send(200, { players: await c('SELECT COUNT(*) AS c FROM players'), players_24h: await c('SELECT COUNT(*) AS c FROM players WHERE created>?', [now() - 86400000]), visits: await c('SELECT COUNT(*) AS c FROM visits'), page_views_24h: await c("SELECT COUNT(*) AS c FROM activity_events WHERE event='page_view' AND created>?", [now() - 86400000]), events_24h: await c('SELECT COUNT(*) AS c FROM activity_events WHERE created>?', [now() - 86400000]), blocked_networks: await c('SELECT COUNT(*) AS c FROM ip_blocks WHERE active=1 AND (expires IS NULL OR expires>?)', [now()]), referrals: refs, rewards: sums, withdrawals: wd });
  }
  if (path === '/admin/settings' && method === 'GET') return send(200, await settings(d));
  if (path === '/admin/settings' && method === 'PUT') {
    const ops = [];
    for (const k of Object.keys(b || {})) {                 // validate EVERYTHING first, then write all or nothing
      if (!ALL_KEYS.includes(k)) continue; const v = b[k];
      if (v === '' || v === null) { ops.push([k, null]); continue; }
      if (NUMERIC_KEYS.includes(k)) {
        const raw = String(v).trim(), n = Number(raw);
        if (!/^(?:\d+)(?:\.\d{1,2})?$/.test(raw) || !Number.isFinite(n) || n <= 0 || n > 1000000000) return send(400, { error: 'invalid_' + k });
        if (k !== 'reward_amount' && k !== 'min_withdrawal' && !Number.isSafeInteger(n)) return send(400, { error: 'invalid_' + k });
        ops.push([k, (k === 'reward_amount' || k === 'min_withdrawal') ? (Math.round(n * 100) / 100).toFixed(2) : raw]);
        continue;
      }
      ops.push([k, FLAG_KEYS && FLAG_KEYS.includes(k) ? ((v === false || v === '0' || v === 0 || v === 'false') ? '0' : '1') : String(v).slice(0, 20)]);
    }
    const before = await settings(d);
    await d.tx(async (t) => { for (const [k, v] of ops) { await t.run('DELETE FROM settings WHERE k=?', [k]); if (v !== null) await t.run('INSERT INTO settings(k,v) VALUES(?,?)', [k, v]); } });
    if (Redis.configured()) { try { await Redis.del('settings'); } catch (_) {} }
    const S2 = await settings(d), changed = {};
    for (const [k] of ops) if (String(before[k]) !== String(S2[k])) changed[k] = [before[k], S2[k]];
    await audit(role, 'settings', changed);
    // Settings changes never backfill rewards for already-qualified referrals.
    return send(200, S2);
  }
  if (path === '/admin/rewards' && method === 'GET')
    return send(200, (await d.all(`SELECT r.id,r.block_index,r.amount,r.status,r.withdrawal_id,r.created,p.ref_code FROM rewards r JOIN players p ON p.id=r.referrer_id ${st ? 'WHERE r.status=?' : ''} ORDER BY r.created DESC LIMIT ?`, st ? [st, lim] : [lim])).map((r) => ({ ...r, amount: num(r.amount), created: num(r.created) })));
  let m = path.match(/^\/admin\/rewards\/([\w-]+)$/);
  if (m && method === 'POST') {
    const to = b.status;
    if (to === 'approved' && U.secureMode()) return send(409, { error: 'verification_unavailable' });
    const decision = await d.tx(async (t) => {
      const r = (await t.all('SELECT referrer_id,status,withdrawal_id FROM rewards WHERE id=?', [m[1]]))[0];
      if (!r) return { missing: true };
      await t.lock('wd:' + r.referrer_id);
      const ok = r.status === 'pending' && (to === 'approved' || to === 'rejected') && !r.withdrawal_id;   // one decision per reward (finding 7: the panel no longer offers 'reject' on approved rewards)
      if (!ok) return { conflict: true };
      const u = await t.run('UPDATE rewards SET status=?,updated=? WHERE id=? AND status=? AND withdrawal_id IS NULL', [to, now(), m[1], r.status]);
      return u.rowCount ? { from: r.status } : { conflict: true };
    });
    if (decision.missing) return send(404, { error: 'not_found' });
    if (decision.conflict) return send(409, { error: 'bad_transition' });
    await audit(role, 'reward', { id: m[1], from: decision.from, to }); return send(200, { ok: true });
  }
  if (path === '/admin/withdrawals' && method === 'GET') {
    const rows = await d.all(`SELECT w.id,w.amount,w.status,w.created,p.ref_code FROM withdrawals w JOIN players p ON p.id=w.player_id ${st ? 'WHERE w.status=?' : ''} ORDER BY w.created DESC LIMIT ?`, st ? [st, lim] : [lim]);
    return send(200, rows.map((r) => ({ ...r, amount: num(r.amount), created: num(r.created) })));
  }
  m = path.match(/^\/admin\/withdrawals\/([\w-]+)\/details$/);
  if (m && method === 'GET') {
    if (await limited(d, 'payout_details:' + ipH, 20, 60000)) return send(429, { error: 'rate' });
    const row = (await d.all('SELECT amount,details FROM withdrawals WHERE id=?', [m[1]]))[0];
    if (!row) return send(404, { error: 'not_found' });
    let details;
    try { details = U.decryptPayoutDetails(row.details, m[1]); }
    catch (_) { await audit(role, 'withdrawal_details_corrupt', { id: m[1] }); return send(409, { error: 'payout_details_unavailable' }); }
    await audit(role, 'withdrawal_details_viewed', { id: m[1], amount: num(row.amount) });
    return send(200, { id: m[1], amount: num(row.amount), details });
  }
  m = path.match(/^\/admin\/withdrawals\/([\w-]+)$/);
  if (m && method === 'POST') {
    const to = b.status; if (to !== 'paid' && to !== 'rejected') return send(400, { error: 'bad_status' });
    if (to === 'paid' && U.secureMode()) return send(409, { error: 'verification_unavailable' });
    const out = await d.tx(async (t) => {
      const w0 = (await t.all('SELECT player_id FROM withdrawals WHERE id=?', [m[1]]))[0]; if (!w0) return false;
      await t.lock('wd:' + w0.player_id);
      const u = await t.run("UPDATE withdrawals SET status=?,updated=? WHERE id=? AND status='requested'", [to, now(), m[1]]); if (!u.rowCount) return false;
      if (to === 'paid') await t.run("UPDATE rewards SET status='paid',updated=? WHERE withdrawal_id=?", [now(), m[1]]); else await t.run('UPDATE rewards SET withdrawal_id=NULL,updated=? WHERE withdrawal_id=?', [now(), m[1]]);
      return true;
    });
    if (!out) return send(409, { error: 'bad_transition' });
    const w = (await d.all('SELECT amount FROM withdrawals WHERE id=?', [m[1]]))[0];
    await audit(role, 'withdrawal', { id: m[1], from: 'requested', to, amount: w && num(w.amount) }); return send(200, { ok: true });
  }
  if (path === '/admin/referrals' && method === 'GET')
    return send(200, (await d.all(`SELECT f.referred_id AS id,f.status,f.reason,f.created,a.ref_code AS referrer_code FROM referrals f JOIN players a ON a.id=f.referrer_id ${st ? 'WHERE f.status=?' : ''} ORDER BY f.created DESC LIMIT ?`, st ? [st, lim] : [lim])).map((r) => ({ ...r, created: num(r.created) })));
  m = path.match(/^\/admin\/referrals\/([\w-]+)$/);
  if (m && method === 'POST') {
    const to = b.status, f = (await d.all('SELECT referrer_id,status FROM referrals WHERE referred_id=?', [m[1]]))[0];
    if (!f) return send(404, { error: 'not_found' }); if (!['qualified', 'rejected'].includes(to) || !['review', 'pending'].includes(f.status)) return send(409, { error: 'bad_transition' });
    // A room count and elapsed timer are not proof of a solved puzzle. Until deterministic
    // server-side replay verification exists, production cannot qualify referrals or mint rewards.
    // NODE_ENV=test is only allowed with the local SQLite test harness; Vercel is always secureMode.
    if (to === 'qualified' && U.secureMode()) return send(409, { error: 'verification_unavailable' });
    if (to === 'qualified' && num((await d.all('SELECT COUNT(*) AS c FROM player_rooms WHERE player_id=?', [m[1]]))[0].c) < ctx.S.qualify_rooms) return send(409, { error: 'not_eligible' });
    if (to === 'qualified' && num((await d.all('SELECT COUNT(*) AS c FROM player_rooms WHERE player_id=?', [m[1]]))[0].c) < ctx.S.qualify_rooms) return send(409, { error: 'not_eligible' });
    const done = await d.tx(async (t) => {
      const u = await t.run('UPDATE referrals SET status=?,qualified_at=? WHERE referred_id=? AND status=?', [to, to === 'qualified' ? now() : null, m[1], f.status]); if (!u.rowCount) return false;
      if (to === 'qualified') await evalRewards(t, f.referrer_id, ctx.S); return true;
    });
    if (!done) return send(409, { error: 'bad_transition' });
    await audit(role, 'referral', { id: m[1], from: f.status, to }); return send(200, { ok: true });
  }
  // Sensitive infrastructure controls are owner-only, even for read operations.
  if (path === '/admin/blocks' || /^\/admin\/blocks\/[\w-]+$/.test(path)) {
    if (role !== 'owner') return send(403, { error: 'forbidden' });
    if (path === '/admin/blocks' && method === 'GET') {
      return send(200, (await d.all('SELECT id,network_fingerprint,reason,active,created,expires,created_by FROM ip_blocks ORDER BY created DESC LIMIT ?', [lim])).map((r) => ({ ...r, active: !!r.active && (r.expires == null || num(r.expires) > now()), created: num(r.created), expires: r.expires == null ? null : num(r.expires) })));
    }
    if (path === '/admin/blocks' && method === 'POST') {
      const rawIp = String(b.ip || '').trim();
      if (rawIp.length > 64 || !net.isIP(rawIp)) return send(400, { error: 'invalid_ip' });
      const normalized = U.normIp(rawIp), ipHash = U.ipHashOf(normalized);
      const reason = String(b.reason || '').trim().slice(0, 300);
      if (reason.length < 3) return send(400, { error: 'reason_required' });
      const duration = b.duration_minutes === null || b.duration_minutes === '' || b.duration_minutes === undefined ? null : Number(b.duration_minutes);
      if (duration !== null && (!Number.isSafeInteger(duration) || duration < 1 || duration > 525600)) return send(400, { error: 'invalid_duration' });
      const expires = duration === null ? null : now() + duration * 60000;
      const old = (await d.all('SELECT id FROM ip_blocks WHERE ip_hash=? AND active=1 ORDER BY created DESC LIMIT 1', [ipHash]))[0];
      let id;
      if (old) { id = old.id; await d.run('UPDATE ip_blocks SET reason=?,expires=?,updated=?,created_by=? WHERE id=?', [reason, expires, now(), role, id]); }
      else { id = uid(); await d.run('INSERT INTO ip_blocks(id,ip_hash,network_fingerprint,reason,active,created,expires,created_by,updated) VALUES(?,?,?,?,1,?,?,?,?)', [id, ipHash, ipHash.slice(0, 12), reason, now(), expires, role, now()]); }
      await audit(role, 'ip_blocked', { id, fingerprint: ipHash.slice(0, 12), duration_minutes: duration });
      await Alerts.raise(d, 'تم حظر شبكة من لوحة الإدارة (' + ipHash.slice(0, 12) + ')', 'ip_block', 'info');
      return send(200, { ok: true, id, network_fingerprint: ipHash.slice(0, 12), expires });
    }
    const blockId = path.match(/^\/admin\/blocks\/([\w-]+)$/);
    if (blockId && method === 'POST') {
      if (b.action !== 'unblock') return send(400, { error: 'bad_action' });
      const u = await d.run('UPDATE ip_blocks SET active=0,updated=? WHERE id=? AND active=1', [now(), blockId[1]]);
      if (!u.rowCount) return send(404, { error: 'not_found' });
      await audit(role, 'ip_unblocked', { id: blockId[1] });
      return send(200, { ok: true });
    }
  }
  if (path === '/admin/monitor' && method === 'GET') {
    if (role !== 'owner') return send(403, { error: 'forbidden' });
    const since = now() - 5 * 60000;
    const reqs = await d.all('SELECT COUNT(*) AS total, SUM(CASE WHEN status>=500 THEN 1 ELSE 0 END) AS errors_5xx, SUM(CASE WHEN status>=400 AND status<500 THEN 1 ELSE 0 END) AS errors_4xx, AVG(duration_ms) AS avg_ms FROM api_requests WHERE created>?', [since]);
    const afterCreated = Number(req.query && req.query.after_created);
    const afterId = String(req.query && req.query.after_id || '').slice(0, 64);
    const hasCursor = Number.isSafeInteger(afterCreated) && afterCreated >= 0 && /^[a-f0-9-]{1,64}$/i.test(afterId);
    const recent = hasCursor
      ? await d.all('SELECT id,method,route,status,duration_ms,created FROM api_requests WHERE created>=? ORDER BY created ASC,id ASC LIMIT ?', [afterCreated, Math.min(200, lim)])
      : await d.all('SELECT id,method,route,status,duration_ms,created FROM api_requests ORDER BY created DESC,id DESC LIMIT ?', [Math.min(100, lim)]);
    const health = { db_status: 'ok', db_ms: null, redis_status: Redis.configured() ? 'unknown' : 'not_configured', redis_ms: null, created: now() };
    const dbStart = now(); try { await d.all('SELECT 1 AS ok'); health.db_ms = now() - dbStart; } catch (_) { health.db_status = 'error'; }
    if (Redis.configured()) { const redisStart = now(); try { health.redis_status = await Redis.ping() ? 'ok' : 'error'; health.redis_ms = now() - redisStart; } catch (_) { health.redis_status = 'error'; } }
    const lastHealth = (await d.all('SELECT db_status,db_ms,redis_status,redis_ms,created FROM health_checks ORDER BY created DESC LIMIT 1'))[0] || null;
    const healthChanged = !lastHealth || lastHealth.db_status !== health.db_status || lastHealth.redis_status !== health.redis_status;
    if (healthChanged || !lastHealth || now() - num(lastHealth.created) >= 60000) await d.run('INSERT INTO health_checks(id,db_status,db_ms,redis_status,redis_ms,created) VALUES(?,?,?,?,?,?)', [uid(), health.db_status, health.db_ms, health.redis_status, health.redis_ms, health.created]);
    let storage = { driver: d.driver, database_bytes: null, tables: [], active_connections: null };
    try {
      if (d.driver === 'pg') {
        const size = (await d.all('SELECT pg_database_size(current_database()) AS bytes'))[0];
        storage.database_bytes = num(size && size.bytes);
        storage.active_connections = num((await d.all("SELECT COUNT(*) AS c FROM pg_stat_activity WHERE datname=current_database()"))[0].c);
        storage.tables = await d.all("SELECT relname AS name, pg_total_relation_size(relid) AS bytes FROM pg_catalog.pg_statio_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 20");
        storage.tables = storage.tables.map(x => ({ name: x.name, bytes: num(x.bytes) }));
      } else {
        const pc = (await d.all('PRAGMA page_count'))[0], ps = (await d.all('PRAGMA page_size'))[0];
        storage.database_bytes = num(pc && pc.page_count) * num(ps && ps.page_size);
        storage.tables = (await d.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map(x => ({ name: x.name, bytes: null }));
      }
    } catch (_) { storage.error = 'storage_metrics_unavailable'; }
    return send(200, { generated_at: now(), window_minutes: 5, requests: { total: num(reqs[0] && reqs[0].total), errors_4xx: num(reqs[0] && reqs[0].errors_4xx), errors_5xx: num(reqs[0] && reqs[0].errors_5xx), average_ms: reqs[0] && reqs[0].avg_ms == null ? null : Number(reqs[0].avg_ms) }, latest_requests: recent.map(x => ({ ...x, created: num(x.created), duration_ms: num(x.duration_ms), status: num(x.status) })), has_more: hasCursor && recent.length === Math.min(200, lim), storage, last_health: { ...health, created: num(health.created) } });
  }
  if (path === '/admin/activity' && method === 'GET') {
    const rows = await d.all('SELECT id,event,route,ip_hash,detail,created FROM activity_events ORDER BY created DESC LIMIT ?', [lim]);
    return send(200, rows.map((r) => ({ ...r, network_fingerprint: String(r.ip_hash || '').slice(0, 12), ip_hash: undefined, created: num(r.created) })));
  }
  if (path === '/admin/health' && method === 'GET') {
    if (role !== 'owner') return send(403, { error: 'forbidden' });
    const result = { db: 'ok', db_ms: null, redis: Redis.configured() ? 'unknown' : 'not_configured', redis_ms: null, checked_at: now() };
    const tDb = now(); try { await d.all('SELECT 1 AS ok'); result.db_ms = now() - tDb; } catch (_) { result.db = 'error'; await Alerts.raise(d, 'فشل فحص اتصال قاعدة البيانات', 'database_unavailable', 'critical'); }
    if (Redis.configured()) { const tRedis = now(); try { result.redis = await Redis.ping() ? 'ok' : 'error'; result.redis_ms = now() - tRedis; } catch (_) { result.redis = 'error'; await Alerts.raise(d, 'فشل فحص اتصال Redis', 'redis_unavailable', 'warning'); } }
    await d.run('INSERT INTO health_checks(id,db_status,db_ms,redis_status,redis_ms,created) VALUES(?,?,?,?,?,?)', [uid(), result.db, result.db_ms, result.redis, result.redis_ms, result.checked_at]);
    const recent = await d.all('SELECT db_status,db_ms,redis_status,redis_ms,created FROM health_checks ORDER BY created DESC LIMIT 20');
    result.history = recent.map((r) => ({ ...r, created: num(r.created) }));
    result.ok = result.db === 'ok' && (result.redis === 'ok' || result.redis === 'not_configured');
    return send(result.ok ? 200 : 503, result);
  }
  if (path === '/admin/audit' && method === 'GET')
    return send(200, (await d.all('SELECT id,actor,action,detail,created FROM audit ORDER BY created DESC LIMIT ?', [lim])).map((r) => ({ ...r, created: num(r.created) })));
  if (path === '/admin/alerts' && method === 'GET') {
    const allowedStatus = ['new', 'acknowledged', 'closed'];
    const allowedSeverity = ['info', 'warning', 'critical'];
    const alertStatus = String(req.query && req.query.status || 'open');
    const severity = String(req.query && req.query.severity || '');
    if (alertStatus !== 'open' && !allowedStatus.includes(alertStatus)) return send(400, { error: 'invalid_status' });
    if (severity && !allowedSeverity.includes(severity)) return send(400, { error: 'invalid_severity' });
    const where = [], args = [];
    if (alertStatus === 'open') where.push("status IN ('new','acknowledged')");
    else { where.push('status=?'); args.push(alertStatus); }
    if (severity) { where.push('severity=?'); args.push(severity); }
    const items = await d.all('SELECT id,category,severity,title,detail,status,occurrences,created,last_seen,acknowledged_at,closed_at FROM ops_alerts WHERE ' + where.join(' AND ') + ' ORDER BY last_seen DESC LIMIT ?', [...args, lim]);
    const openCount = await c("SELECT COUNT(*) AS c FROM ops_alerts WHERE status IN ('new','acknowledged')");
    return send(200, { items: items.map(x => ({ ...x, occurrences: num(x.occurrences), created: num(x.created), last_seen: num(x.last_seen), acknowledged_at: x.acknowledged_at == null ? null : num(x.acknowledged_at), closed_at: x.closed_at == null ? null : num(x.closed_at) })), open_count: openCount });
  }
  m = path.match(/^\/admin\/alerts\/([\w-]+)\/(acknowledge|close)$/);
  if (m && method === 'POST') {
    const row = (await d.all('SELECT id,status FROM ops_alerts WHERE id=?', [m[1]]))[0];
    if (!row) return send(404, { error: 'not_found' });
    if (row.status === 'closed') return send(409, { error: 'alert_closed' });
    const action = m[2];
    if (action === 'acknowledge') {
      if (row.status === 'new') await d.run("UPDATE ops_alerts SET status='acknowledged',acknowledged_at=? WHERE id=? AND status='new'", [now(), row.id]);
    } else {
      await d.run("UPDATE ops_alerts SET status='closed',closed_at=? WHERE id=? AND status IN ('new','acknowledged')", [now(), row.id]);
    }
    await audit(role, action === 'acknowledge' ? 'alert_acknowledged' : 'alert_closed', { id: row.id });
    return send(200, { ok: true });
  }
  if (path === '/admin/cleanup' && method === 'POST') {
    if (String(b && b.confirm || '') !== 'CLEANUP_OLD_LOGS') return send(400, { error: 'confirmation_required' });
    const result = await require('./maintenance').cleanup(d);
    await audit(role, 'retention_cleanup', result.deleted);
    U.log('admin_retention_cleanup', { deleted: result.deleted });
    return send(200, result);
  }
  return send(404, { error: 'not_found' });
}
module.exports = { admin, can, roleFor };
