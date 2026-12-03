'use strict';
// All referral / reward logic lives here, on the server. The browser never sends money values and cannot change a balance.
// Player identity is an HttpOnly cookie (JavaScript cannot read it). Admin logic is in admin.js.
const crypto = require('crypto');
const { db } = require('./db');
const LV = require('./levels');
const U = require('./util');
const Redis = require('./redis');
const Alerts = require('./alerts');
const { sha, uid, now, SALT, eq, num, pos, clean } = U;

const VERSION = '2.0.0';
const NUMERIC_KEYS = ['reward_amount', 'visits_per_reward', 'min_withdrawal', 'qualify_rooms', 'min_room_seconds', 'max_rooms', 'visit_limit_hour', 'reg_limit_day', 'acct_limit_day', 'reg_global_hour', 'ref_burst_hour', 'challenge_limit', 'leaderboard_limit'];
const FLAG_KEYS = ['referral_enabled', 'registration_enabled', 'withdrawals_enabled', 'maintenance_mode'];
const ALL_KEYS = NUMERIC_KEYS.concat(['currency'], FLAG_KEYS);
const PLAYER_COOKIE = 'cr', VISITOR_COOKIE = 'crv', COOKIE_AGE = 30 * 86400, VISITOR_COOKIE_AGE = 180 * 86400, PLAYER_KEY_TTL = 30 * 86400000, PROOF_TTL = 86400000;

async function settings(d) {
  if (Redis.configured()) { try { const cached = await Redis.getJSON('settings'); if (cached) return cached; } catch (_) { /* DB remains source of truth; global rate guard fails closed in production */ } }
  const o = {}; (await d.all('SELECT k,v FROM settings')).forEach((x) => { o[x.k] = x.v; });
  // Money settings have NO default: until the admin sets them, no reward is ever created.
  const result = { reward_amount: pos(o.reward_amount), visits_per_reward: pos(o.visits_per_reward), min_withdrawal: pos(o.min_withdrawal), currency: o.currency || '',
    qualify_rooms: pos(o.qualify_rooms) || 3, min_room_seconds: pos(o.min_room_seconds) || 10, max_rooms: pos(o.max_rooms) || 20,
    visit_limit_hour: pos(o.visit_limit_hour) || 30, reg_limit_day: pos(o.reg_limit_day) || 3,
    acct_limit_day: pos(o.acct_limit_day) || 30,       // hard cap: accounts per network per day (carrier NAT shares addresses, so not tiny)
    reg_global_hour: pos(o.reg_global_hour) || 600,    // hard cap: accounts per hour for the whole site
    ref_burst_hour: pos(o.ref_burst_hour) || 10,       // referrals one player may receive per hour before the rest need review
    challenge_limit: pos(o.challenge_limit) || 60,     // /challenge calls per network per 10 minutes (one is needed per sign-up)
    leaderboard_limit: pos(o.leaderboard_limit) || 60, // /leaderboard calls per network per minute (the screen asks once when opened)
    referral_enabled: o.referral_enabled !== '0', registration_enabled: o.registration_enabled !== '0', withdrawals_enabled: o.withdrawals_enabled !== '0', maintenance_mode: o.maintenance_mode === '1' };
  if (Redis.configured()) { try { await Redis.setJSON('settings', result, 30); } catch (_) {} }
  return result;
}

// Atomic sliding-window limiter. The count and the insert happen under one lock, so parallel requests cannot all slip through.
// Returns true when the limit is already reached (and then records nothing). Must not be called inside another transaction.
async function limited(d, key, max, windowMs) {
  if (Redis.configured()) { try { return await Redis.limited(key, max, windowMs); } catch (e) { if (U.secureMode()) return true; } }
  const t0 = now();
  if (Math.random() < 0.02) {
    await d.run('DELETE FROM rate WHERE t<?', [t0 - 86400000]); await d.run('DELETE FROM pow_used WHERE t<?', [t0 - 3600000]);
    await d.run('DELETE FROM runs WHERE started<?', [t0 - 86400000]); await d.run('DELETE FROM visit_proofs WHERE expires<?', [t0 - 86400000]); await d.run('DELETE FROM admin_sessions WHERE expires<?', [t0]);
  }
  return d.tx(async (t) => {
    await t.lock('rate:' + key);
    if (num((await t.all('SELECT COUNT(*) AS c FROM rate WHERE k=? AND t>?', [key, t0 - windowMs]))[0].c) >= max) return true;
    await t.run('INSERT INTO rate(k,t) VALUES(?,?)', [key, t0]); return false;
  });
}

// Operational activity is deliberately privacy-minimized: network addresses are salted hashes,
// visitor IDs are already random server-issued values, and request bodies/secrets are never stored.
async function recordEvent(d, req, event, detail = {}, playerId = null) {
  const safeEvent = String(event).slice(0, 48), route = String(new URL(req.url, 'http://local').pathname).replace(/^\/api/, '').slice(0, 80);
  const safe = {}; for (const [k, v] of Object.entries(detail || {}).slice(0, 12)) {
    if (!/^[a-z0-9_]{1,32}$/i.test(k) || /token|secret|password|cookie|details|email|phone|payout|key/i.test(k)) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) safe[k] = typeof v === 'string' ? v.slice(0, 100) : v;
  }
  await d.run('INSERT INTO activity_events(id,event,route,ip_hash,visitor_hash,player_id,detail,created) VALUES(?,?,?,?,?,?,?,?)', [uid(), safeEvent, route, U.ipHash(req), null, playerId, JSON.stringify(safe).slice(0, 600), now()]);
}

// ---------- player identity ----------
function setPlayerCookie(ctx, id, key) { U.addCookie(ctx.res, U.cookieStr(ctx.req, PLAYER_COOKIE, id + '.' + key, { maxAge: COOKIE_AGE })); }
// The visitor identity is chosen by the SERVER (random value in an HttpOnly cookie). The browser can no longer pick its own
// "visitorId"; anything it sends under that name is ignored. Returns the hashed identity of this browser.
function visitorOf(ctx) {
  let v = U.cookies(ctx.req)[VISITOR_COOKIE];
  if (!/^[a-f0-9]{48}$/.test(v || '')) { v = U.rnd(24); U.addCookie(ctx.res, U.cookieStr(ctx.req, VISITOR_COOKIE, v, { maxAge: VISITOR_COOKIE_AGE })); }
  return sha(v + '|' + SALT());
}
async function auth(ctx) {
  const { d, req } = ctx; let id, key, legacy = false;
  const c = U.cookies(req)[PLAYER_COOKIE];
  if (c && c.includes('.')) { id = c.slice(0, c.indexOf('.')); key = c.slice(c.indexOf('.') + 1); }
  if (!id || !key) return null;
  const r = await d.all('SELECT * FROM players WHERE id=?', [String(id)]);
  if (!(r[0] && (!r[0].key_expires || Number(r[0].key_expires) > now()) && eq(r[0].key_hash, sha(String(key) + SALT())))) return null;
  setPlayerCookie(ctx, id, key); // sliding browser cookie
  // Finding 4: the server-side credential slides too (refreshed at most once a day), so an ACTIVE player is never logged out
  // after 90 days. Only an account unused for the whole window expires.
  if (!r[0].key_expires || Number(r[0].key_expires) - now() < PLAYER_KEY_TTL - 86400000) {
    const fresh = now() + PLAYER_KEY_TTL;
    await d.run('UPDATE players SET key_expires=? WHERE id=? AND key_hash=?', [fresh, r[0].id, r[0].key_hash]);
    r[0].key_expires = fresh;
  }
  return r[0];
}
// Revoke the current player credential server-side before clearing the browser cookie.
// A copied/stolen cookie stops authenticating immediately; no account identifier is returned.
async function logout(ctx) {
  const { d, req, res } = ctx;
  const credential = U.cookies(req)[PLAYER_COOKIE] || '';
  const dot = credential.indexOf('.');
  if (dot > 0 && dot < credential.length - 1) {
    const id = credential.slice(0, dot), key = credential.slice(dot + 1);
    if (id.length <= 128 && key.length <= 256) {
      const oldHash = sha(key + SALT());
      await d.run('UPDATE players SET key_hash=?,key_expires=? WHERE id=? AND key_hash=?',
        [sha(crypto.randomBytes(32).toString('hex') + SALT()), now(), id, oldHash]);
    }
  }
  U.addCookie(res, U.cookieStr(req, PLAYER_COOKIE, '', { maxAge: 0 }));
  return { ok: true };
}

// ---------- sign-up ----------
// Finding 2: optional Cloudflare Turnstile verification. Enabled when TURNSTILE_SECRET is set; it fails closed (no token,
// a network error or a rejected token all refuse the sign-up). The browser must send the widget token as "captcha".
async function captchaOk(token, req) {
  if (typeof token !== 'string' || token.length < 10 || token.length > 2048 || typeof fetch !== 'function') return false;
  try {
    const body = new URLSearchParams({ secret: process.env.TURNSTILE_SECRET, response: token, remoteip: U.ipOf(req) });
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    const allowedHosts = String(process.env.TURNSTILE_HOSTNAMES || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    const verifiedHost = String(j && j.hostname || '').toLowerCase();
    let requestHost = '';
    try { requestHost = new URL('https://' + String(req.headers.host || '')).hostname.toLowerCase(); } catch (_) {}
    return !!(j && j.success === true && j.action === 'player_register' &&
      allowedHosts.length > 0 && allowedHosts.includes(verifiedHost) && verifiedHost === requestHost);
  } catch (_) { return false; }
}
async function register(ctx) {
  const { d, req, b, S, send } = ctx;
  const ua = req.headers['user-agent'] || '', ipH = U.ipHash(req);
  if (!S.registration_enabled || S.maintenance_mode) return send(503, { error: 'registration_disabled' });
  const productionRuntime = U.secureMode();
  if (productionRuntime && (!process.env.TURNSTILE_SECRET || !process.env.TURNSTILE_HOSTNAMES)) {
    U.log('register_blocked', { why: 'captcha_not_configured' });
    return send(503, { error: 'registration_protection_not_configured' });
  }
  if (!ua || U.BOT_HARD.test(ua)) { U.log('register_blocked', { why: 'bot' }); return send(403, { error: 'bot' }); }
  // Run the cheap local proof-of-work check BEFORE calling Cloudflare. Invalid or
  // fabricated CAPTCHA tokens must not be able to trigger outbound requests.
  const pid = U.powCheck(b.pow, ipH);
  if (!pid) return send(400, { error: 'pow' });
  if (process.env.TURNSTILE_SECRET && !(await captchaOk(b.captcha, req))) { U.log('register_blocked', { why: 'captcha' }); return send(400, { error: 'captcha' }); }
  // Check quotas before consuming the one-time proof. A user rejected by a quota can retry later.
  if (await limited(d, 'acct:' + ipH, S.acct_limit_day, 86400000)) { U.log('register_blocked', { why: 'ip_limit' }); return send(429, { error: 'limit' }); }
  if (await limited(d, 'acct_global', S.reg_global_hour, 3600000)) { U.log('register_blocked', { why: 'global' }); await Alerts.raise(d, 'تم بلوغ الحد العام للتسجيلات خلال ساعة', 'registration_flood', 'warning'); return send(429, { error: 'busy' }); }
  // The challenge is single-use: the insert fails (primary key) when somebody replays it.
  try { await d.run('INSERT INTO pow_used(id,t) VALUES(?,?)', [pid, now()]); } catch (e) { return send(400, { error: 'pow' }); }

  const vis = visitorOf(ctx), uaH = sha(ua + '|' + SALT());
  const id = uid(), key = crypto.randomBytes(24).toString('hex'); let code = null;
  // Finding 13: 40-bit codes (10 hex chars; old 8-char codes keep working) and a real retry on a unique-index collision.
  for (let i = 0; i < 8 && !code; i++) {
    const candidate = crypto.randomBytes(6).toString('hex').toUpperCase().slice(0, 10);
    try {
      await d.run('INSERT INTO players(id,key_hash,ref_code,visitor_hash,ip_hash,ua_hash,created,last_seen,key_expires) VALUES(?,?,?,?,?,?,?,?,?)', [id, sha(key + SALT()), candidate, vis, ipH, uaH, now(), now(), now() + PLAYER_KEY_TTL]);
      code = candidate;
    } catch (e) {
      if (!(e && e.code === '23505' || /UNIQUE constraint failed: players\.ref_code/i.test(String(e && e.message)))) throw e;
    }
  }
  if (!code) return send(503, { error: 'busy' });

  const ref = clean(b.ref);
  if (ref && S.referral_enabled && !U.BOT_SOFT.test(ua)) {
    const rr = await d.all('SELECT id,visitor_hash,ip_hash FROM players WHERE ref_code=?', [ref]);
    if (rr[0]) {
      let st = 'pending', why = null;
      const proof = await useProof(d, b.visitProof, ref);      // null when missing / forged / expired / already used / issued for another referral code
      if (rr[0].visitor_hash === vis || (proof && rr[0].visitor_hash === proof.vis)) { st = 'rejected'; why = 'self'; }
      else if (rr[0].ip_hash === ipH) { st = 'review'; why = 'same_network'; }
      else if (!proof) { st = 'review'; why = b.visitProof ? 'bad_proof' : 'no_visit'; }
      else if (await limited(d, 'reg:' + ipH, S.reg_limit_day, 86400000)) { st = 'review'; why = 'ip_limit'; }
      // Serialize per referrer so parallel sign-ups cannot all pass the burst/duplicate checks.
      await d.tx(async (t) => {
        await t.lock('referrals:' + rr[0].id);
        if (st === 'pending') {
          const dup = num((await t.all('SELECT COUNT(*) AS c FROM referrals f JOIN players p ON p.id=f.referred_id WHERE f.referrer_id=? AND p.ip_hash=? AND p.id<>?', [rr[0].id, ipH, id]))[0].c);
          const burst = num((await t.all('SELECT COUNT(*) AS c FROM referrals WHERE referrer_id=? AND created>?', [rr[0].id, now() - 3600000]))[0].c);
          if (dup > 0) { st = 'review'; why = 'dup_network'; }
          else if (burst >= S.ref_burst_hour) { st = 'review'; why = 'burst'; }
        }
        await t.run('INSERT INTO referrals(referred_id,referrer_id,status,reason,created) VALUES(?,?,?,?,?)', [id, rr[0].id, st, why, now()]);
      });
    }
  }
  setPlayerCookie(ctx, id, key);
  await recordEvent(d, req, 'registration', { referral: !!ref }, id);
  // Never expose the internal player primary key in a public registration response.
  // The browser is authenticated by the HttpOnly cookie set above.
  return send(200, { ok: true, code });
}
// A visit proof says: "this server saw a browser open the link of referral code X". It is random, stored hashed, valid 24 h, usable
// ONCE and only for the code it was issued for. It does NOT prove a human did it (a script can fetch it too): it only stops
// invented or replayed visits, and every reward still needs admin approval.
async function issueProof(d, ref, vis) {
  const token = U.rnd(24), t0 = now();
  await d.run('INSERT INTO visit_proofs(id,ref_code,visitor_hash,created,expires) VALUES(?,?,?,?,?)', [sha(token + '|' + SALT()), ref, vis, t0, t0 + PROOF_TTL]);
  return token;
}
async function useProof(d, token, ref) {
  if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return null;
  const id = sha(token + '|' + SALT());
  const u = await d.run('UPDATE visit_proofs SET used=? WHERE id=? AND ref_code=? AND used IS NULL AND expires>?', [now(), id, ref, now()]);   // atomic: only one caller wins
  if (!u.rowCount) return null;
  const r = (await d.all('SELECT visitor_hash FROM visit_proofs WHERE id=?', [id]))[0];
  return r ? { vis: r.visitor_hash } : null;
}
async function visit(ctx) {
  const { d, req, b, S } = ctx;
  const ua = req.headers['user-agent'] || '', ref = clean(b.ref); if (!ref || U.BOT_SOFT.test(ua) || !S.referral_enabled) return { ok: true, counted: false };
  const ipH = U.ipHash(req), vis = visitorOf(ctx);
  if (await limited(d, 'visit:' + ipH, S.visit_limit_hour, 3600000)) return { ok: true, counted: false };
  const rr = await d.all('SELECT visitor_hash FROM players WHERE ref_code=?', [ref]);
  if (!rr[0]) return { ok: true, counted: false };                                                        // unknown code: no proof either
  if (rr[0].visitor_hash === vis) return { ok: true, counted: false, proof: await issueProof(d, ref, vis) };   // own link (register will mark it "self")
  if ((await d.all('SELECT 1 FROM visits WHERE ref_code=? AND visitor_hash=? AND created>?', [ref, vis, now() - 1800000])).length) return { ok: true, counted: false, proof: await issueProof(d, ref, vis) };
  // The global counted-visit cap protects the visits table, but must not
  // suppress the short-lived proof itself: doing so lets traffic exhaust the
  // cap and force every later legitimate referral into manual review.
  const proof = await issueProof(d, ref, vis);
  if (await limited(d, 'visit_day', 20000, 86400000)) {
    return { ok: true, counted: false, proof, review: true };
  }
  await d.run('INSERT INTO visits(id,ref_code,visitor_hash,ip_hash,created) VALUES(?,?,?,?,?)', [uid(), ref, vis, ipH, now()]);
  await recordEvent(d, req, 'referral_visit', { counted: true });
  return { ok: true, counted: true, proof };
}

// ---------- room runs (server-side proof that a room took real time) ----------
const roomLimit = (S) => Math.min(S.max_rooms, LV.count());
// 1) The browser announces "I am starting room N". The server records ITS OWN clock. Only one active run per player.
async function runStart(ctx) {
  const { d, p, b, S } = ctx;
  const room = Number(b.room);
  if (!Number.isSafeInteger(room) || room < 1 || room > roomLimit(S)) return { ok: false, error: 'bad_input' };
  if (await limited(d, 'run:' + p.id, 30, 60000)) return { ok: false, error: 'rate' };
  if (room > 1 && !(await d.all('SELECT 1 FROM player_rooms WHERE player_id=? AND room=?', [p.id, room - 1])).length) return { ok: false, error: 'sequence' };
  await d.tx(async (t) => {
    await t.lock('run:' + p.id);
    await t.run('DELETE FROM runs WHERE player_id=?', [p.id]);
    await t.run('INSERT INTO runs(player_id,room,started) VALUES(?,?,?)', [p.id, room, now()]);
  });
  return { ok: true };
}
// 2) Completion. The run is consumed exactly once. The stored time is ALWAYS the server-measured time between run/start and
//    this request; the "timeMs" sent by the browser is never stored and never ranks anybody (it is only compared and logged).
async function progress(ctx) {
  const { d, p, b, S } = ctx;
  const room = Number(b.room);
  if (!Number.isSafeInteger(room) || room < 1 || room > roomLimit(S)) return { ok: false, error: 'bad_input' };
  const current = (await d.all('SELECT room,started FROM runs WHERE player_id=?', [p.id]))[0];
  if (!current || Number(current.room) !== room) return { ok: false, error: 'no_run' };
  const floor = Math.max(S.min_room_seconds * 1000, LV.minMs(room));
  const elapsed = now() - Number(current.started);
  if (elapsed < floor) { U.log('progress_rejected', { why: 'too_fast', room, elapsed, floor }); return { ok: false, error: 'too_fast' }; }
  if (await limited(d, 'prog:' + p.id, 1, 5000)) return { ok: false, error: 'rate' };
  if (room > 1 && !(await d.all('SELECT 1 FROM player_rooms WHERE player_id=? AND room=?', [p.id, room - 1])).length) return { ok: false, error: 'sequence' };
  const claimed = Math.floor(Number(b.timeMs));
  if (claimed > elapsed + 5000) U.log('progress_client_time_impossible', { room, claimed, elapsed });
  const result = await d.tx(async (t) => {
    await t.lock('run:' + p.id);
    const run = (await t.all('SELECT room,started FROM runs WHERE player_id=?', [p.id]))[0];
    if (!run || Number(run.room) !== room || Number(run.started) !== Number(current.started)) return { ok: false, error: 'no_run' };
    if (!(await t.run('DELETE FROM runs WHERE player_id=? AND room=? AND started=?', [p.id, room, run.started])).rowCount) return { ok: false, error: 'no_run' };
    const ex = await t.all('SELECT best_ms FROM player_rooms WHERE player_id=? AND room=?', [p.id, room]);
    if (!ex[0]) await t.run('INSERT INTO player_rooms(player_id,room,best_ms,created) VALUES(?,?,?,?) ON CONFLICT DO NOTHING', [p.id, room, elapsed, now()]);
    else if (elapsed < num(ex[0].best_ms)) await t.run('UPDATE player_rooms SET best_ms=? WHERE player_id=? AND room=?', [elapsed, p.id, room]);
    // Elapsed time is not proof of solving a puzzle. A referral only becomes eligible after human review.
    const rf = (await t.all('SELECT referrer_id,status FROM referrals WHERE referred_id=?', [p.id]))[0];
    if (rf && rf.status === 'pending' && num((await t.all('SELECT COUNT(*) AS c FROM player_rooms WHERE player_id=?', [p.id]))[0].c) >= S.qualify_rooms) {
      await t.lock('referrals:' + rf.referrer_id);
      await t.run("UPDATE referrals SET status='review',reason='awaiting_manual_verification' WHERE referred_id=? AND status='pending'", [p.id]);
    }
    const completedRooms = num((await t.all('SELECT COUNT(*) AS c FROM player_rooms WHERE player_id=?', [p.id]))[0].c);
    let milestoneReached = false, milestone = null;
    if (completedRooms >= 20) {
      const inserted = await t.run("INSERT INTO player_milestones(player_id,rooms,status,verification_level,created,updated) VALUES(?,20,'pending_verification','time_gate_only',?,?) ON CONFLICT DO NOTHING", [p.id, now(), now()]);
      milestoneReached = !!inserted.rowCount;
      milestone = (await t.all('SELECT rooms,status,verification_level,created,updated FROM player_milestones WHERE player_id=?', [p.id]))[0] || null;
    }
    return { ok: true, qualified: false, review_required: !!rf, completedRooms, milestoneReached, rewardStatus: milestone ? milestone.status : null, verificationLevel: 'time_gate_only' };
  });
  if (result && result.ok && Redis.configured()) { try { await Redis.del('leaderboard'); } catch (_) {} }
  return result;
}

async function evalRewards(t, referrerId, S) {
  if (!S.reward_amount || !S.visits_per_reward) return;             // not configured by admin -> no rewards
  await t.lock('rewards:' + referrerId);
  const q = num((await t.all("SELECT COUNT(*) AS c FROM referrals WHERE referrer_id=? AND status='qualified'", [referrerId]))[0].c);
  // Create only the block reached by this newly-qualified referral. Changing settings must
  // never backfill old blocks or retroactively mint rewards for past referrals.
  if (q > 0 && q % S.visits_per_reward === 0) {
    const block = Math.floor(q / S.visits_per_reward);
    await t.run("INSERT INTO rewards(id,referrer_id,block_index,amount,status,created,updated) VALUES(?,?,?,?,'pending',?,?) ON CONFLICT DO NOTHING", [uid(), referrerId, block, S.reward_amount, now(), now()]);
  }
}

// ---------- player views ----------
async function me(d, p, S) {
  const c1 = async (s, a) => num((await d.all(s, a))[0].c);
  const stats = { visits: await c1('SELECT COUNT(*) AS c FROM visits WHERE ref_code=?', [p.ref_code]), unique: await c1('SELECT COUNT(DISTINCT visitor_hash) AS c FROM visits WHERE ref_code=?', [p.ref_code]),
    newPlayers: await c1("SELECT COUNT(*) AS c FROM referrals WHERE referrer_id=? AND status IN ('pending','review','qualified')", [p.id]),
    qualified: await c1("SELECT COUNT(*) AS c FROM referrals WHERE referrer_id=? AND status='qualified'", [p.id]), review: await c1("SELECT COUNT(*) AS c FROM referrals WHERE referrer_id=? AND status='review'", [p.id]) };
  const m = { pending: 0, approved: 0, rejected: 0, paid: 0 };
  (await d.all('SELECT status,SUM(amount) AS s FROM rewards WHERE referrer_id=? GROUP BY status', [p.id])).forEach((r) => { m[r.status] = num(r.s); });
  const avail = Math.round(num((await d.all("SELECT SUM(amount) AS s FROM rewards WHERE referrer_id=? AND status='approved' AND withdrawal_id IS NULL", [p.id]))[0].s) * 100) / 100;
  const roomMilestone = (await d.all('SELECT rooms,status,verification_level,created,updated FROM player_milestones WHERE player_id=?', [p.id]))[0] || null;
  return { code: p.ref_code, name: p.name || '', stats, roomMilestone, money: { total: m.pending + m.approved + m.paid, pending: m.pending, approved: m.approved, paid: m.paid, available: avail },
    settings: { currency: S.currency, reward_amount: S.reward_amount, visits_per_reward: S.visits_per_reward, min_withdrawal: S.min_withdrawal, qualify_rooms: S.qualify_rooms, enabled: S.referral_enabled },
    rewards: (await d.all('SELECT id,block_index,amount,status,created FROM rewards WHERE referrer_id=? ORDER BY created DESC LIMIT 50', [p.id])).map((r) => ({ ...r, amount: num(r.amount), created: num(r.created) })),
    withdrawals: (await d.all('SELECT id,amount,status,created FROM withdrawals WHERE player_id=? ORDER BY created DESC LIMIT 20', [p.id])).map((r) => ({ ...r, amount: num(r.amount), created: num(r.created) })) };
}
async function withdraw(d, p, b, S) {
  // Do not issue new payouts while game completion can still be forged by waiting out the timer.
  if (U.secureMode()) return { ok: false, error: 'verification_unavailable' };
  if (!S.withdrawals_enabled || S.maintenance_mode) return { ok: false, error: 'withdrawals_disabled' };
  if (!S.min_withdrawal) return { ok: false, error: 'not_configured' };
  // Never coerce arbitrary JSON values into payout destinations; accept only bounded text.
  if (typeof b.details !== 'string') return { ok: false, error: 'details' };
  const plainDetails = b.details.trim();
  if (plainDetails.length < 3 || plainDetails.length > 500) return { ok: false, error: 'details' };
  const id = uid();   // finding 10: the withdrawal id is generated first so the ciphertext can be bound to it (AAD)
  let details; try { details = U.encryptPayoutDetails(plainDetails, id); } catch (_) { return { ok: false, error: 'payout_security_not_configured' }; }
  try {
    return await d.tx(async (t) => {
      await t.lock('wd:' + p.id);
      const avRaw = num((await t.all("SELECT SUM(amount) AS s FROM rewards WHERE referrer_id=? AND status='approved' AND withdrawal_id IS NULL", [p.id]))[0].s);
      const avCents = Math.round(avRaw * 100), minCents = Math.round(Number(S.min_withdrawal) * 100);
      // NUMERIC is returned as text by PostgreSQL. Refuse corrupt/out-of-range totals rather than
      // allowing IEEE-754 rounding to alter the amount reserved for payout.
      if (!Number.isFinite(avRaw) || !Number.isSafeInteger(avCents) || avCents < 0 || !Number.isSafeInteger(minCents) || minCents <= 0)
        return { ok: false, error: 'amount_invalid' };
      if (avCents < minCents) return { ok: false, error: 'below_min' };
      const av = avCents / 100;
      await t.run('INSERT INTO withdrawals(id,player_id,amount,details,status,created,updated) VALUES(?,?,?,?,?,?,?)', [id, p.id, av, details, 'requested', now(), now()]);
      await t.run("UPDATE rewards SET withdrawal_id=?,updated=? WHERE referrer_id=? AND status='approved' AND withdrawal_id IS NULL", [id, now(), p.id]);
      return { ok: true, amount: av };
    });
  } catch (e) {
    // Only the expected unique-index conflict means an existing open request. Surface other DB faults
    // to the central error handler instead of disguising outages as duplicate withdrawals.
    const message = String(e && e.message || '');
    if (e && e.code === '23505' || /UNIQUE constraint failed: withdrawals\.player_id|one_open_withdrawal/i.test(message))
      return { ok: false, error: 'open_request' };
    throw e;
  }
}
// Finding 3: names are screened against a small block list (compared with look-alike characters and separators removed).
const BAD_NAME = /(fuck|shit|bitch|cunt|nigg|fagg|nazi|hitler|porn|asshole|whore|slut|شرموط|متناك|منيوك|قحب|عاهر|ابن ?الكلب|عرص)/i;
const squash = (v) => String(v || '').normalize('NFKC').toLowerCase().replace(/[01345$@!|]/g, (c) => ({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', $: 's', '@': 'a', '!': 'i', '|': 'i' }[c])).replace(/[\s._\-*+~]+/g, '');
const badName = (v) => BAD_NAME.test(squash(v)) || BAD_NAME.test(String(v || ''));
const cleanName = (v) => String(v || '').normalize('NFKC').replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>&"'`\\]/gu, '').replace(/[\u202A-\u202E\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);

const S_MIN_MS = 10000, LB_MARGIN = 1.15, LB_GRACE_MS = 1500;   // leaderboard plausibility margin (finding 3)
// ---------- server-timed leaderboard; elapsed time is not proof of solving ----------
// Rank = rooms cleared (more is better), then server-measured elapsed time (less is better). Until deterministic replay verification exists, results are not cheat-proof.
async function leaderboard(d, p, limit) {
  let ranked = null;
  if (Redis.configured()) { try { ranked = await Redis.getJSON('leaderboard'); } catch (_) {} }
  if (!Array.isArray(ranked)) {
    // Exclude implausibly-fast room records in SQL BEFORE ordering/LIMIT, so a
    // large batch of suspicious accounts cannot crowd legitimate players out.
    const roomThresholds = Array.from({ length: LV.count() }, (_, i) =>
      Math.floor(Math.max(S_MIN_MS, LV.minMs(i + 1)) * LB_MARGIN + LB_GRACE_MS));
    const suspiciousCase = roomThresholds.map((v, i) => `WHEN ${i + 1} THEN ${v}`).join(' ');
    const rows = await d.all(
      'SELECT p.id,p.name,COUNT(r.room) AS rooms,SUM(r.best_ms) AS total FROM players p JOIN player_rooms r ON r.player_id=p.id ' +
      "WHERE p.name IS NOT NULL AND p.name<>'' AND NOT EXISTS (" +
      'SELECT 1 FROM player_rooms bad WHERE bad.player_id=p.id AND bad.best_ms < CASE bad.room ' +
      suspiciousCase + ' ELSE 0 END) ' +
      'GROUP BY p.id,p.name ORDER BY rooms DESC,total ASC LIMIT 1000'
    );
    const score = {};
    const ids = rows.map((r) => r.id);
    if (ids.length) (await d.all('SELECT player_id,room,best_ms FROM player_rooms WHERE player_id IN (' + ids.map(() => '?').join(',') + ')', ids)).forEach((r) => {
      const ms = num(r.best_ms);
      score[r.player_id] = (score[r.player_id] || 0) + LV.roomScore(Number(r.room), ms);
    });
    ranked = rows.filter((r) => !badName(r.name)).map((r, i) => ({ id: r.id, name: r.name, score: score[r.id] || 0, rooms: num(r.rooms), bestTime: num(r.total) / 1000, rank: i + 1 }));
    if (Redis.configured()) { try { await Redis.setJSON('leaderboard', ranked, 10); } catch (_) {} }
  }
  const mine = p ? ranked.find((x) => x.id === p.id) : null;
  return { players: ranked.slice(0, limit).map(({ name, score: s, rooms, bestTime }) => ({ name, score: s, rooms, bestTime })), me: mine ? { rank: mine.rank } : null };
}

// ---------- router ----------
async function handler(req, res) {
  let telemetryDb = null, telemetryRoute = '/', telemetryStarted = now(), telemetryIp = null;
  const send = async (c, o) => {
    const telemetryDuration = Math.max(0, now() - telemetryStarted);
    const telemetryWanted = (process.env.NODE_ENV === 'test' && process.env.MONITOR_REQUESTS === '1') || Number(c) >= 400 || telemetryDuration >= 1000 || Math.random() < 0.01;
    if (telemetryDb && telemetryWanted && (process.env.NODE_ENV !== 'test' || process.env.MONITOR_REQUESTS === '1')) {
      try {
        // A hard site-wide daily ceiling prevents request telemetry from exhausting the database.
        if (!(await limited(telemetryDb, 'api_telemetry_day', 20000, 86400000))) {
          await telemetryDb.run('INSERT INTO api_requests(id,method,route,status,duration_ms,ip_hash,created) VALUES(?,?,?,?,?,?,?)',
            [uid(), String(req.method || 'GET').slice(0, 10), telemetryRoute, Number(c), telemetryDuration, telemetryIp, now()]);
        }
      } catch (_) { /* observability must never break the application response */ }
    }
    res.statusCode = c; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.end(JSON.stringify(o)); return o;
  };
  let alertDb = null;
  try {
    const url = new URL(req.url, 'http://x'), path = url.pathname.replace(/^\/api/, '').replace(/\/$/, '') || '/', method = req.method;
    telemetryRoute = path.slice(0, 120); telemetryIp = U.ipHash(req);
    // Reject HTTP methods that the game API does not support.
    if (['TRACE', 'CONNECT', 'TRACK'].includes(method)) {
      return send(405, { error: 'method_not_allowed' });
    }
    req.query = Object.fromEntries(url.searchParams);
    // Finding 8: the admin CORS headers are set BEFORE any early return, so 413/415/429/503 replies are readable by the panel.
    const isAdminPath = path.startsWith('/admin');
    const requestOrigin = String(req.headers.origin || '');
    const configuredAdminOrigin = String(process.env.ADMIN_ORIGIN || '').replace(/\/+$/, '');
    const trustedAdminOrigin = !!configuredAdminOrigin && requestOrigin === configuredAdminOrigin;
    // Once ADMIN_ORIGIN is configured, even same-origin calls from the public game are refused.
    if (isAdminPath && configuredAdminOrigin && !trustedAdminOrigin) return send(403, { error: 'bad_origin' });
    // Cross-origin access is allowed ONLY from the separately deployed control-panel origin.
    if (isAdminPath && trustedAdminOrigin) {
      res.setHeader('Access-Control-Allow-Origin', configuredAdminOrigin);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-CSRF');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
      res.setHeader('Vary', 'Origin');
    }
    // Reject upload/binary payloads: this API has no file-upload feature. Vercel also applies its own body ceiling.
    const headers = req.headers || {};
    const contentType = String(headers['content-type'] || '').toLowerCase();
    const declaredLength = Number(headers['content-length'] || 0);
    const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    if (declaredLength > 16384) return send(413, { error: 'payload_too_large' });
    if (isWrite && (contentType.includes('multipart/form-data') || contentType.includes('application/octet-stream') || contentType.startsWith('image/') || contentType.startsWith('audio/') || contentType.startsWith('video/'))) return send(415, { error: 'unsupported_media_type' });
    const rawBody = req.body;
    const bodyBytes = rawBody === undefined || rawBody === null ? 0 : (Buffer.isBuffer(rawBody) ? rawBody.length : Buffer.byteLength(typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody)));
    if (bodyBytes > (path === '/csp-report' ? 8192 : 16384)) return send(413, { error: 'payload_too_large' });
    if (isWrite && path !== '/csp-report' && bodyBytes > 0 && !contentType.includes('application/json')) return send(415, { error: 'json_required' });
    // Global pre-database token bucket: in production Redis is mandatory and a Redis outage fails closed.
    if (U.secureMode()) {
      if (!Redis.configured()) return send(503, { error: 'rate_protection_not_configured' });
      try { if (await Redis.limited('global:' + U.ipHash(req), 180, 60000)) return send(429, { error: 'rate' }); }
      catch (_) { await U.alert('Redis rate protection unavailable', 'redis_unavailable'); return send(503, { error: 'rate_protection_unavailable' }); }
    }
    if (isAdminPath && method === 'OPTIONS') {
      if (!trustedAdminOrigin && !U.sameOrigin(req)) return send(403, { error: 'bad_origin' });
      res.statusCode = 204; return res.end();
    }
    if (isAdminPath && requestOrigin && !U.sameOrigin(req) && !trustedAdminOrigin) return send(403, { error: 'bad_origin' });
    let b = req.body || {}; if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
    if (Buffer.isBuffer(b)) { try { b = JSON.parse(b.toString('utf8')); } catch (e) { b = {}; } }    // e.g. application/csp-report
    if (typeof b !== 'object' || b === null || Array.isArray(b)) b = {};
    if (path === '/health') {
      const o = { ok: true };
      if (req.query.deep) {
        const auth = String(req.headers.authorization || '').match(/^Bearer ([A-Za-z0-9_-]{40,})$/);
        if (!auth) return send(401, { error: 'unauthorized' });
        const hd = await db(), session = (await hd.all('SELECT role FROM admin_sessions WHERE id=? AND expires>?', [sha(auth[1]), now()]))[0];
        if (!session || session.role !== 'owner') return send(403, { error: 'forbidden' });
        if (await limited(hd, 'healthdeep:' + U.ipHash(req), 10, 60000)) return send(429, { error: 'rate' });
        const t0 = now(); try { await hd.all('SELECT 1 AS x'); o.db = 'ok'; o.db_ms = now() - t0; } catch (_) { o.ok = false; o.db = 'error'; return send(503, o); }
      }
      return send(200, o);
    }
    if ((process.env.NODE_ENV === 'test' && process.env.DB_DRIVER !== 'sqlite') || !process.env.HASH_SALT || (U.secureMode() && (!U.proxyTrusted() || process.env.HASH_SALT.length < 32 || !process.env.DATABASE_URL || process.env.DB_DRIVER === 'sqlite' || !Redis.configured() || !/^[a-f0-9]{64}$/i.test(process.env.PAYOUT_DETAILS_KEY || '')))) return send(503, { error: 'service_unavailable' });
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && !U.sameOrigin(req) && !(isAdminPath && trustedAdminOrigin)) return send(403, { error: 'bad_origin' });
    const d = await db(); telemetryDb = d; alertDb = d;
    // Enforce owner-managed network blocks before public routes. A currently valid owner session
    // from the blocked network may still reach the panel to remove an accidental self-block.
    const networkHash = U.ipHash(req);
    const blocked = (await d.all('SELECT id FROM ip_blocks WHERE ip_hash=? AND active=1 AND (expires IS NULL OR expires>?) ORDER BY created DESC LIMIT 1', [networkHash, now()]))[0];
    if (blocked) {
      const bearer = String(req.headers.authorization || '').match(/^Bearer ([A-Za-z0-9_-]{40,})$/);
      const ownerSession = isAdminPath && bearer && (await d.all("SELECT id FROM admin_sessions WHERE id=? AND role='owner' AND expires>?", [sha(bearer[1]), now()])).length > 0;
      if (!ownerSession) { U.log('blocked_network_request', { route: path }); return send(403, { error: 'network_blocked' }); }
    }
    // External uptime monitors may poll this endpoint with CRON_SECRET. It returns no infrastructure secrets.
    if (path === '/maintenance/health' && method === 'GET') {
      const secret = String(process.env.CRON_SECRET || ''), auth = String(req.headers.authorization || ''), supplied = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (secret.length < 32 || !eq(supplied, secret)) return send(401, { error: 'unauthorized' });
      const result = { db: 'ok', db_ms: null, redis: Redis.configured() ? 'unknown' : 'not_configured', redis_ms: null, checked_at: now() };
      const td = now(); try { await d.all('SELECT 1 AS ok'); result.db_ms = now() - td; } catch (_) { result.db = 'error'; }
      if (Redis.configured()) { const tr = now(); try { result.redis = await Redis.ping() ? 'ok' : 'error'; result.redis_ms = now() - tr; } catch (_) { result.redis = 'error'; } }
      result.ok = result.db === 'ok' && (result.redis === 'ok' || (!U.secureMode() && result.redis === 'not_configured'));
      await d.run('INSERT INTO health_checks(id,db_status,db_ms,redis_status,redis_ms,created) VALUES(?,?,?,?,?,?)', [uid(), result.db, result.db_ms, result.redis, result.redis_ms, result.checked_at]);
      if (!result.ok) await Alerts.raise(d, 'فحص المراقبة الخارجية اكتشف تعطل خدمة أساسية', 'dependency_health', 'critical');
      return send(result.ok ? 200 : 503, result);
    }
    // Scheduled retention job: independent of Redis and public gameplay limits.
    if (path === '/maintenance/cleanup' && method === 'GET') {
      const secret = String(process.env.CRON_SECRET || '');
      const auth = String(req.headers.authorization || '');
      const supplied = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (secret.length < 32 || !eq(supplied, secret)) return send(401, { error: 'unauthorized' });
      const result = await require('./maintenance').cleanup(d);
      U.log('maintenance_cleanup', result.deleted);
      return send(200, result);
    }
    const S = await settings(d), ctx = { d, req, res, b, S, send };
    if (path.startsWith('/admin')) return await require('./admin').admin(ctx, method, path, { limited, settings, evalRewards, ALL_KEYS, NUMERIC_KEYS, FLAG_KEYS });
    if (S.maintenance_mode) return send(503, { error: 'maintenance' });
    if (path === '/track' && method === 'POST') {
      if (await limited(d, 'track:' + networkHash, 30, 60000)) return send(429, { error: 'rate' });
      if (await limited(d, 'track_day', 20000, 86400000)) return send(200, { ok: true });   // finding 12: site-wide daily row cap, dropped silently
      const page = String(b.page || '/').slice(0, 80);
      if (!/^\/(?:[a-z0-9/_-]*)$/i.test(page)) return send(400, { error: 'bad_page' });
      await recordEvent(d, req, 'page_view', { page });
      return send(200, { ok: true });
    }
    if (path === '/csp-report' && method === 'POST') {          // browsers report what the strict CSP candidate would block (see csp.config.json)
      if (await limited(d, 'csp:' + U.ipHash(req), 30, 60000)) return send(429, { error: 'rate' });
      const r = b['csp-report'] && typeof b['csp-report'] === 'object' ? b['csp-report'] : {}, where = (v) => { try { const u = new URL(String(v)); return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : u.protocol; } catch (e) { return String(v || '').slice(0, 20).replace(/[^a-z-]/gi, ''); } };
      U.log('csp_violation', { directive: String(r['effective-directive'] || r['violated-directive'] || '').split(' ')[0].slice(0, 40), blocked: where(r['blocked-uri']), page: (() => { try { return new URL(String(r['document-uri'])).pathname.slice(0, 60); } catch (e) { return ''; } })(), mode: r.disposition === 'report' ? 'report-only' : 'enforced' });
      return send(200, { ok: true });
    }
    if (path === '/challenge' && method === 'GET') {
      if (await limited(d, 'chal:' + U.ipHash(req), S.challenge_limit, 600000)) return send(429, { error: 'rate' });
      // Finding 2: the more of the site-wide hourly quota is used, the harder each new challenge, so pressure slows a
      // flood down before the hard cap starts refusing real players.
      let extra = 0;
      try {
        const recent = num((await d.all('SELECT COUNT(*) AS c FROM players WHERE created>?', [now() - 3600000]))[0].c), ratio = recent / S.reg_global_hour;
        extra = ratio >= 0.8 ? 4 : ratio >= 0.5 ? 2 : ratio >= 0.25 ? 1 : 0;
      } catch (_) { /* difficulty stays at the baseline */ }
      return send(200, U.powIssue(U.ipHash(req), extra));
    }
    if (path === '/visit' && method === 'POST') return send(200, await visit(ctx));
    if (path === '/register' && method === 'POST') return await register(ctx);
    if (path === '/logout' && method === 'POST') return send(200, await logout(ctx));
    if (path === '/leaderboard' && method === 'GET') {
      if (await limited(d, 'lb:' + U.ipHash(req), S.leaderboard_limit, 60000)) return send(429, { error: 'rate' });
      const requested = Number(req.query.limit);
      const limit = Number.isSafeInteger(requested) ? Math.max(1, Math.min(100, requested)) : 100;
      return send(200, await leaderboard(d, await auth(ctx), limit));
    }
    const p = await auth(ctx); if (!p) return send(401, { error: 'unauthorized' });
    ctx.p = p;
    if (path === '/me' && method === 'GET') { if (await limited(d, 'me:' + p.id, 30, 60000)) return send(429, { error: 'rate' }); await d.run('UPDATE players SET last_seen=? WHERE id=?', [now(), p.id]); return send(200, await me(d, p, S)); }
    if (path === '/run/start' && method === 'POST') return send(200, await runStart(ctx));
    if (path === '/progress' && method === 'POST') { const result = await progress(ctx); if (result && result.ok) await recordEvent(d, req, 'room_completed', { room: Number(b.room) }, p.id); return send(200, result); }
    if (path === '/withdraw' && method === 'POST') {
      if (!S.withdrawals_enabled) return send(503, { ok: false, error: 'withdrawals_disabled' });
      // Validate before consuming quota, then cap expensive payout attempts per account.
      if (typeof b.details !== 'string' || b.details.trim().length < 3 || b.details.trim().length > 500)
        return send(400, { ok: false, error: 'details' });
      if (await limited(d, 'withdraw:' + p.id, 5, 600000)) return send(429, { error: 'rate' });
      const result = await withdraw(d, p, b, S); if (result.ok) { await recordEvent(d, req, 'withdrawal_requested', { amount: result.amount }, p.id); await Alerts.raise(d, 'يوجد طلب سحب جديد ينتظر مراجعة المالك', 'withdrawal_request', 'info'); } return send(200, result);
    }
    if (path === '/name' && method === 'POST') {
      if (await limited(d, 'name:' + p.id, 5, 60000)) return send(429, { error: 'rate' });
      let name = cleanName(b.name); if (badName(name)) return send(400, { error: 'bad_name' }); await d.run('UPDATE players SET name=? WHERE id=?', [name, p.id]); if (Redis.configured()) { try { await Redis.del('leaderboard'); } catch (_) {} } return send(200, { ok: true, name });
    }
    return send(404, { error: 'not_found' });
  } catch (e) {
    // Do not expose or forward raw exception messages: database/client errors may contain connection details.
    U.log('server_error', { type: String(e && e.name || 'Error').slice(0, 40) });
    await Alerts.raise(alertDb, 'حدث خطأ داخلي في الخادم؛ راجع السجلات المحمية', 'server_error', 'critical');
    return send(500, { error: 'server_error' });
  }
}
module.exports = { handler, limited, settings, evalRewards, ALL_KEYS, NUMERIC_KEYS, FLAG_KEYS, VERSION, recordEvent };
