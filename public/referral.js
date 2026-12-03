// Client side of the referral system. It only DISPLAYS what the server says and reports play progress.
// Balances, qualification and rewards are decided by the server (api/ + lib/app.js); nothing here can change money.
// v0.7: the player key lives in an HttpOnly cookie set by the server (this script cannot read it), sign-up needs a small
// proof of work (stops mass account creation), and every room attempt is announced to the server (/run/start) so the server
// can time it with its own clock.
(function () {
  'use strict';
  const ls = function () { try { return window.localStorage; } catch (e) { return null; } }();
  const get = function (k) { try { return ls && ls.getItem('chaos.' + k); } catch (e) { return null; } };
  const set = function (k, v) { try { if (ls) ls.setItem('chaos.' + k, v); } catch (e) {} };
  const del = function (k) { try { if (ls) ls.removeItem('chaos.' + k); } catch (e) {} };
  const esc = function (s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  let state = 'idle', initP = null;
  let turnstileWidget = null, turnstileResolve = null, turnstileReject = null, turnstileLoadPromise = null;
  del('vid'); del('id'); del('key');                                     // remove legacy browser-stored credentials; identity is HttpOnly-cookie only
  let urlRef = '';
  try { urlRef = (new URLSearchParams(location.search).get('ref') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12); } catch (e) {}
  if (urlRef && !get('ref')) set('ref', urlRef);                       // first referral link wins

  // ---- SHA-256 (synchronous, for the sign-up proof of work) ----
  const K = new Int32Array([0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
  const W = new Int32Array(64);
  function sha256(bytes) {
    const l = bytes.length, n = ((l + 9 + 63) >> 6) << 6, buf = new Uint8Array(n); buf.set(bytes); buf[l] = 0x80;
    const dv = new DataView(buf.buffer); dv.setUint32(n - 4, (l * 8) >>> 0); dv.setUint32(n - 8, Math.floor(l * 8 / 4294967296));
    let h0 = 0x6a09e667 | 0, h1 = 0xbb67ae85 | 0, h2 = 0x3c6ef372 | 0, h3 = 0xa54ff53a | 0, h4 = 0x510e527f | 0, h5 = 0x9b05688c | 0, h6 = 0x1f83d9ab | 0, h7 = 0x5be0cd19 | 0;
    for (let off = 0; off < n; off += 64) {
      for (let i = 0; i < 16; i++) W[i] = dv.getInt32(off + i * 4);
      for (let i = 16; i < 64; i++) {
        const a = W[i - 15], b = W[i - 2];
        W[i] = (W[i - 16] + (((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)) + W[i - 7] + (((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10))) | 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const t1 = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
        const t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
    }
    const out = new Uint8Array(32), o = new DataView(out.buffer); [h0, h1, h2, h3, h4, h5, h6, h7].forEach(function (v, i) { o.setInt32(i * 4, v); }); return out;
  }
  function zeroBits(d) { let n = 0; for (let i = 0; i < d.length; i++) { if (d[i] === 0) { n += 8; continue; } n += Math.clz32(d[i]) - 24; break; } return n; }
  async function solvePow(ch, bits) {                                  // yields to the page every 1500 tries so the menu never freezes
    const prefix = ch + ':'; let nonce = 0;
    for (;;) {
      for (let k = 0; k < 1500; k++, nonce++) {
        const s = prefix + nonce, b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
        if (zeroBits(sha256(b)) >= bits) return nonce;
      }
      await new Promise(function (r) { setTimeout(r, 0); });
    }
  }

  const pendingRequests = new Map();
  async function api(path, opt) {
    opt = opt || {};
    const method = String(opt.method || 'GET').toUpperCase();
    const body = opt.body ? JSON.stringify(opt.body) : '';
    const key = method + ':' + path + ':' + body;
    if (pendingRequests.has(key)) return pendingRequests.get(key);
    const request = (async function () {
      const h = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(function () { controller.abort(); }, 12000) : null;
      try {
        const r = await fetch('/api' + path, { method: method, headers: h, credentials: 'same-origin', body: body || undefined, signal: controller ? controller.signal : undefined });
        let j = null; try { j = await r.json(); } catch (e) {}
        return { status: r.status, json: j };
      } finally { if (timer) clearTimeout(timer); }
    })();
    pendingRequests.set(key, request);
    try { return await request; }
    finally { if (pendingRequests.get(key) === request) pendingRequests.delete(key); }
  }
  function loadTurnstile() {
    if (window.turnstile) return Promise.resolve();
    if (turnstileLoadPromise) return turnstileLoadPromise;
    turnstileLoadPromise = new Promise(function (resolve, reject) {
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true; script.defer = true; script.dataset.chaosTurnstile = '1';
      script.onload = function () { if (window.turnstile) resolve(); else reject(new Error('captcha_unavailable')); };
      script.onerror = function () { reject(new Error('captcha_unavailable')); };
      document.head.appendChild(script);
    });
    return turnstileLoadPromise;
  }
  async function turnstileToken() {
    const siteKey = String(window.CHAOS_TURNSTILE_SITE_KEY || '').trim();
    if (!siteKey) return '';
    await loadTurnstile();
    const box = document.getElementById('turnstile-box');
    if (box) box.hidden = false;
    return new Promise(function (resolve, reject) {
      turnstileResolve = resolve; turnstileReject = reject;
      const success = function (token) { const done = turnstileResolve; turnstileResolve = null; turnstileReject = null; if (box) box.hidden = true; if (done) done(token); };
      const failure = function () { const fail = turnstileReject; turnstileResolve = null; turnstileReject = null; if (fail) fail(new Error('captcha_failed')); };
      try {
        if (turnstileWidget === null) turnstileWidget = window.turnstile.render('#turnstile-widget', { sitekey: siteKey, action: 'player_register', callback: success, 'expired-callback': failure, 'error-callback': failure, theme: 'dark' });
        else window.turnstile.reset(turnstileWidget);
      } catch (_) { failure(); }
    });
  }

  async function ensure() {
    if (get('reg') === '1') return true;  // previously registered in this browser; server cookie remains HttpOnly
    const c = await api('/challenge'); if (c.status !== 200 || !c.json || !c.json.ch) return false;
    const nonce = await solvePow(c.json.ch, c.json.bits | 0);
    let captcha = ''; try { captcha = await turnstileToken(); } catch (e) { return false; }
    const r = await api('/register', { method: 'POST', body: { ref: get('ref') || '', visitProof: get('vp') || '', pow: { ch: c.json.ch, nonce: nonce }, captcha: captcha || undefined } });
    del('vp');                                                         // single use: it is spent whatever the answer
    if (r.status !== 200 || !r.json || !r.json.ok) return false;
    const m = await api('/me'); if (m.status !== 200) return false;   // cookies are blocked in this browser: stay offline instead of creating accounts again and again
    set('reg', '1'); return true;
  }
  function forget() { del('id'); del('key'); del('reg'); state = 'idle'; initP = null; }
  function init() {
    if (initP) return initP;
    initP = (async function () {
      try {
        if (urlRef) { const v = await api('/visit', { method: 'POST', body: { ref: urlRef } }); if (v.json && v.json.proof && get('reg') !== '1') set('vp', v.json.proof); }   // the server decides if it counts and hands back a one-time proof
        state = (await ensure()) ? 'ready' : 'offline';
      } catch (e) { state = 'offline'; }
    })();
    return initP;
  }
  // Called whenever a room starts: the server starts its own stopwatch for this player.
  async function runStart(room) {
    try {
      await init(); if (state !== 'ready') return;
      const r = await api('/run/start', { method: 'POST', body: { room: room } });
      if (r.status === 401) { forget(); await init(); if (state === 'ready') await api('/run/start', { method: 'POST', body: { room: room } }); }
    } catch (e) {}
  }
  async function progress(room, ms, attempts) {
    if (state !== 'ready') return { ok: false, offline: true };
    try {
      const r = await api('/progress', { method: 'POST', body: { room: room, timeMs: ms, attempts: attempts } });
      if (r.status === 401) forget();
      return { ok: r.status === 200 && !!(r.json && r.json.ok), status: r.status, json: r.json };
    } catch (e) { return { ok: false, offline: true }; }
  }
  async function setName(name) {
    try { await init(); if (state === 'ready') await api('/name', { method: 'POST', body: { name: name || '' } }); } catch (e) {}
  }
  async function render(retry, triggerButton) {
    if (triggerButton && window.CHAOS_BUTTONS) return window.CHAOS_BUTTONS.run(triggerButton, function () { return render(retry, null); }, 'جارٍ تحميل البيانات...');
    const box = document.getElementById('refbody'); box.textContent = tr('lbload');
    const note = function (t) { box.innerHTML = '<div class="note">' + esc(t) + '</div>'; };
    if (state !== 'ready') { if (state === 'offline') initP = null; await init(); }   // retry when the earlier attempt failed
    if (state !== 'ready') return note(tr('refnoserver'));
    let r; try { r = await api('/me'); } catch (e) { return note(tr('refnoserver')); }
    if (r.status === 401 && !retry) { forget(); return render(true); }
    if (r.status !== 200 || !r.json) return note(tr('refnoserver'));
    const d = r.json, s = d.stats, m = d.money, c = d.settings, cur = c.currency ? ' ' + esc(c.currency) : '';
    const f = function (v) { return (Math.round(v * 100) / 100) + cur; }, link = location.origin + '/?ref=' + d.code;
    const cell = function (k, v) { return '<div class="sc"><b>' + v + '</b><span>' + esc(tr(k)) + '</span></div>'; };
    let rule = (c.reward_amount && c.visits_per_reward) ? tr('refrule', { n: c.qualify_rooms }) + ' ' + tr('refreward', { v: c.visits_per_reward, a: f(c.reward_amount) }) : tr('refrule_none');
    let wd = '';
    if (c.min_withdrawal) {
      const open = (d.withdrawals || []).some(function (w) { return w.status === 'requested'; });
      wd = '<h3>' + esc(tr('wdt')) + '</h3><p class="sub">' + esc(tr('wdmin', { a: f(c.min_withdrawal) })) + ' · ' + esc(tr('wdavail', { a: f(m.available) })) + '</p>' +
        '<textarea id="wdd" maxlength="500" placeholder="' + esc(tr('wddetails')) + '"></textarea><button id="wdgo"' + (open || m.available < c.min_withdrawal ? ' disabled' : '') + '>' + esc(tr('wdbtn')) + '</button>';
    } else wd = '<p class="sub">' + esc(tr('wdoff')) + '</p>';
    const list = (d.rewards || []).length ? d.rewards.map(function (x) { return '<div class="rw"><span>#' + x.block_index + ' · ' + f(x.amount) + '</span><i class="chip s-' + esc(x.status) + '">' + esc(tr('rs_' + x.status)) + '</i></div>'; }).join('') : '<p class="sub">' + esc(tr('rewnone')) + '</p>';
    box.innerHTML = '<p class="sub">' + esc(tr('reflink')) + '</p><input id="refl" readonly value="' + esc(link) + '"><div class="row"><button id="refc">' + esc(tr('refcopy')) + '</button><button id="refs">' + esc(tr('refshare')) + '</button></div><p id="refmsg" class="sub"></p>' +
      '<p class="sub">' + esc(rule) + '</p><div class="sg">' + cell('st_visits', s.visits) + cell('st_unique', s.unique) + cell('st_new', s.newPlayers) + cell('st_qual', s.qualified) + cell('st_review', s.review) + cell('st_total', f(m.total)) + cell('st_pending', f(m.pending)) + cell('st_approved', f(m.approved)) + cell('st_paid', f(m.paid)) + '</div>' +
      '<h3>' + esc(tr('rewh')) + '</h3><div class="rl">' + list + '</div>' + wd;
    const msg = function (t) { document.getElementById('refmsg').textContent = t; };
    const copy = async function () { try { await navigator.clipboard.writeText(link); } catch (e) { const i = document.getElementById('refl'); i.select(); document.execCommand && document.execCommand('copy'); } msg(tr('refcopied')); };
    document.getElementById('refc').onclick = copy;
    document.getElementById('refs').onclick = async function () { if (navigator.share) { try { await navigator.share({ title: 'CHAOS ROOM', url: link }); } catch (e) {} } else copy(); };
    const g = document.getElementById('wdgo');
    if (g) g.onclick = function () {
      const run = window.CHAOS_BUTTONS ? window.CHAOS_BUTTONS.run : function (b, fn) { if (b.disabled) return Promise.resolve(false); b.disabled = true; return Promise.resolve().then(fn).finally(function () { b.disabled = false; }); };
      run(g, async function () {
        let x;
        try { x = await api('/withdraw', { method: 'POST', body: { details: document.getElementById('wdd').value } }); }
        catch (e) { msg(tr('wd_err')); return; }
        if (x.json && x.json.ok) { msg(tr('wd_ok')); await render(); }
        else msg(tr('wd_' + ((x.json && x.json.error) || 'err')));
      }, tr('wd_loading') || 'جارٍ إرسال الطلب...');
    };
  }
  window.REF = { init: init, runStart: runStart, progress: progress, setName: setName, render: render, get state() { return state; } };
})();
