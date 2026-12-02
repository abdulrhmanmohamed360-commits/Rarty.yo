'use strict';
// Separate admin control panel. The master key is submitted once; the short-lived bearer session stays in memory only.
// No admin key or session is written to localStorage, sessionStorage, cookies, or the public game.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let session = '', role = '', csrf = '';
let monitorTimer = null, lastRequestCreated = 0, lastRequestId = '';
let browserNotifications = false;
const notifiedStates = new Set();
const seenRequestIds = new Set();
let requestRows = [];
const adminPending = new Map();
function withBusy(button, task, label) {
  if (!button || button.disabled || button.dataset.busy === '1') return Promise.resolve(false);
  button.dataset.busy = '1'; const old = button.innerHTML; button.disabled = true; button.classList.add('is-loading'); button.setAttribute('aria-busy','true');
  button.innerHTML = '<span class=\"admin-spinner\" aria-hidden=\"true\"></span>' + esc(label || 'جارٍ التنفيذ...');
  return Promise.resolve().then(task).finally(() => { button.innerHTML = old; button.disabled = false; button.classList.remove('is-loading'); button.removeAttribute('aria-busy'); delete button.dataset.busy; });
}
const API_ORIGIN = String(window.CHAOS_API_ORIGIN || '').replace(/\/+$/, '');
const fmt = (t) => new Date(t).toLocaleString();
const ROLE_AR = { owner: 'المالك الوحيد' };
const ERR = { unauthorized: 'بيانات الدخول غير صحيحة', locked: 'محاولات كثيرة: انتظر 10 دقائق', forbidden: 'ليست لديك صلاحية لهذا الإجراء', csrf: 'انتهت الجلسة، سجّل الدخول من جديد', bad_transition: 'لا يمكن تنفيذ هذه الحالة الآن', admin_not_configured: 'لم يتم ضبط ADMIN_TOKEN على الخادم' };
async function api(p, m, b) {
  if (!API_ORIGIN) throw new Error('لم يتم ضبط عنوان API في api-config.js');
  const method = m || 'GET', body = b ? JSON.stringify(b) : '', key = method + ':' + p + ':' + body;
  if (adminPending.has(key)) return adminPending.get(key);
  const request = (async () => {
    const h = { 'Content-Type': 'application/json' }; if (session) h.Authorization = 'Bearer ' + session; if (session && !['GET', 'HEAD', 'OPTIONS'].includes(method)) h['X-Admin-CSRF'] = csrf;
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
    try {
      const r = await fetch(API_ORIGIN + '/api/admin' + p, { method, headers: h, credentials: 'omit', mode: 'cors', body: body || undefined, signal: controller.signal });
      const j = await r.json().catch(() => ({})); if (!r.ok) { const e = new Error(ERR[j.error] || j.error || r.status); e.status = r.status; throw e; } return j;
    } finally { clearTimeout(timer); }
  })();
  adminPending.set(key, request);
  try { return await request; } finally { if (adminPending.get(key) === request) adminPending.delete(key); }
}
const say = (t) => { $('msg').textContent = t; $('loginMsg').textContent = t; };
const SET = [['reward_amount', 'قيمة المكافأة'], ['visits_per_reward', 'عدد الإحالات المؤهلة لكل مكافأة'], ['min_withdrawal', 'الحد الأدنى للسحب'], ['currency', 'العملة (نص)'], ['qualify_rooms', 'غرف التأهيل للاعب المُحال'], ['min_room_seconds', 'أقل زمن مقبول للغرفة (ث)'], ['max_rooms', 'عدد الغرف'], ['visit_limit_hour', 'حد الزيارات/ساعة لكل شبكة'], ['reg_limit_day', 'حد التسجيلات المُحالة/يوم لكل شبكة (فوقه مراجعة)'], ['acct_limit_day', 'حد إنشاء الحسابات/يوم لكل شبكة (حظر فعلي)'], ['reg_global_hour', 'حد إنشاء الحسابات/ساعة للموقع كله'], ['ref_burst_hour', 'حد الإحالات/ساعة للاعب الواحد (فوقه مراجعة)'], ['challenge_limit', 'حد طلبات التحدي (التسجيل) لكل شبكة/10 دقائق'], ['leaderboard_limit', 'حد طلبات المتصدرين لكل شبكة/دقيقة'], ['referral_enabled', 'تفعيل الإحالات (1 أو 0)'], ['registration_enabled', 'السماح بالتسجيل (1 أو 0)'], ['withdrawals_enabled', 'السماح بطلبات السحب (1 أو 0)'], ['maintenance_mode', 'وضع الصيانة (1 أو 0)']];
const table = (head, rows) => '<table><tr>' + head.map((h) => '<th>' + h + '</th>').join('') + '</tr>' + rows.join('') + '</table>';
const btn = (a, id, s, cls, label) => '<button class="' + cls + '" data-a="' + a + '" data-id="' + esc(id) + '" data-s="' + s + '">' + label + '</button> ';
const canWriteReferrals = () => role === 'owner';

function renderAlerts(items) {
  const host = $('systemAlerts');
  if (!host) return;
  if (!items.length) {
    host.innerHTML = '<div class="alert-item neutral"><span class="alert-icon">✓</span><div><b>كل المؤشرات الأساسية طبيعية</b><small>لم يتم رصد حالة حرجة في آخر تحديث.</small></div></div>';
    return;
  }
  host.innerHTML = items.map((x) => '<div class="alert-item ' + x.level + '"><span class="alert-icon">' + x.icon + '</span><div><b>' + esc(x.title) + '</b><small>' + esc(x.detail) + '</small></div></div>').join('');
  if (browserNotifications && 'Notification' in window && Notification.permission === 'granted') {
    for (const x of items) {
      const key = x.key;
      if (notifiedStates.has(key)) continue;
      notifiedStates.add(key);
      try { new Notification('CHAOS ROOM — ' + x.title, { body: x.detail, tag: key }); } catch (_) {}
    }
  }
}
function analyzeMonitor(m) {
  const items = [], req = m.requests || {}, health = m.last_health || {};
  if (health.db_status === 'error') items.push({ key: 'db-error', level: 'critical', icon: '!', title: 'قاعدة البيانات غير متاحة', detail: 'فشل فحص الاتصال بقاعدة البيانات.' });
  if (health.redis_status === 'error') items.push({ key: 'redis-error', level: 'warning', icon: '!', title: 'مشكلة في Redis', detail: 'تعذر التحقق من اتصال Redis.' });
  if (Number(req.errors_5xx || 0) > 0) items.push({ key: 'http-5xx-' + Math.floor(Date.now() / 60000), level: 'critical', icon: '5xx', title: 'أخطاء خادم مرصودة', detail: 'تم تسجيل ' + req.errors_5xx + ' خطأ من فئة 5xx خلال آخر خمس دقائق.' });
  if (Number(req.errors_4xx || 0) >= 25) items.push({ key: 'http-4xx-' + Math.floor(Date.now() / 60000), level: 'warning', icon: '4xx', title: 'ارتفاع طلبات 4xx', detail: 'تم تسجيل ' + req.errors_4xx + ' استجابة 4xx خلال آخر خمس دقائق؛ راجع سجل الطلبات.' });
  renderAlerts(items);
}
async function loadAlerts() {
  if (role !== 'owner' || !session) return;
  const status = $('alertStatus') ? $('alertStatus').value : 'open';
  const severity = $('alertSeverity') ? $('alertSeverity').value : '';
  const query = '?limit=100&status=' + encodeURIComponent(status) + (severity ? '&severity=' + encodeURIComponent(severity) : '');
  const data = await api('/alerts' + query);
  const items = data.items || [];
  $('alertCount').textContent = String(data.open_count || 0);
  $('alertSummary').textContent = 'التنبيهات المفتوحة: ' + (data.open_count || 0) + ' — المعروض: ' + items.length;
  if (!items.length) { $('alertsTable').innerHTML = '<div class="health-state">لا توجد تنبيهات في هذا العرض.</div>'; return; }
  const severityAr = { critical: 'حرج', warning: 'تحذير', info: 'معلومات' };
  const statusAr = { new: 'جديد', acknowledged: 'تمت المراجعة', closed: 'مغلق' };
  $('alertsTable').innerHTML = table(['الخطورة', 'التنبيه', 'الفئة', 'التكرار', 'أول ظهور', 'آخر ظهور', 'الحالة', 'الإجراءات'], items.map(x => '<tr><td class="severity-' + esc(x.severity) + '">' + esc(severityAr[x.severity] || x.severity) + '</td><td><b>' + esc(x.title) + '</b><br><small>' + esc(x.detail) + '</small></td><td dir="ltr">' + esc(x.category) + '</td><td>' + esc(x.occurrences) + '</td><td>' + fmt(x.created) + '</td><td>' + fmt(x.last_seen) + '</td><td class="status-' + esc(x.status) + '">' + esc(statusAr[x.status] || x.status) + '</td><td><div class="alert-actions">' + (x.status === 'new' ? '<button class="g" data-alert-action="acknowledge" data-alert-id="' + esc(x.id) + '">مراجعة</button>' : '') + (x.status !== 'closed' ? '<button class="r" data-alert-action="close" data-alert-id="' + esc(x.id) + '">إغلاق</button>' : '') + '</div></td></tr>'));
  if (browserNotifications && 'Notification' in window && Notification.permission === 'granted') {
    for (const x of items) if (x.status === 'new' && !notifiedStates.has('persisted:' + x.id)) { notifiedStates.add('persisted:' + x.id); try { new Notification('CHAOS ROOM — ' + x.title, { body: x.detail, tag: 'persisted:' + x.id }); } catch (_) {} }
  }
}
async function load() {
  try {
    const o = await api('/overview');
    $('ov').innerHTML = [['اللاعبون', o.players], ['جدد (24 ساعة)', o.players_24h], ['الزيارات المُسجلة', o.visits], ['مشاهدات الصفحات (24 ساعة)', o.page_views_24h], ['الأحداث (24 ساعة)', o.events_24h], ['عناوين محظورة', o.blocked_networks]].concat(Object.entries(o.referrals).map(([k, v]) => ['إحالات ' + k, v]), Object.entries(o.rewards).map(([k, v]) => ['مكافآت ' + k, v.count + ' / ' + v.amount]), Object.entries(o.withdrawals).map(([k, v]) => ['سحب ' + k, v])).map((x) => '<div class="card"><b>' + esc(x[1]) + '</b>' + esc(x[0]) + '</div>').join('');
    const s = await api('/settings');
    $('sf').innerHTML = SET.map(([k, l]) => { const flag = ['referral_enabled', 'registration_enabled', 'withdrawals_enabled', 'maintenance_mode'].includes(k); const disabled = role === 'owner' ? '' : ' disabled'; if (flag) return '<label>' + l + '<select data-k="' + k + '"' + disabled + '><option value="1"' + (s[k] ? ' selected' : '') + '>مفعل</option><option value="0"' + (!s[k] ? ' selected' : '') + '>متوقف</option></select></label>'; return '<label>' + l + '<input data-k="' + k + '" value="' + esc(s[k] == null ? '' : s[k]) + '"' + disabled + '></label>'; }).join('');
    $('setbox').classList.toggle('hide', false); $('ssave').classList.toggle('hide', role !== 'owner');
    const rw = await api('/rewards' + ($('rf').value ? '?status=' + $('rf').value : ''));
    $('rw').innerHTML = table(['الكود', '#', 'المبلغ', 'الحالة', 'التاريخ', ''], rw.map((r) => '<tr><td>' + esc(r.ref_code) + '</td><td>' + r.block_index + '</td><td>' + r.amount + '</td><td>' + esc(r.status) + '</td><td>' + fmt(r.created) + '</td><td>' + (role === 'owner' ? (r.status === 'pending' ? '<span class="muted">الاعتماد متوقف حتى التحقق من حل اللعبة</span> ' + btn('rw', r.id, 'rejected', 'r', 'رفض') : '') : '') + '</td></tr>'));
    const wd = await api('/withdrawals' + ($('wf').value ? '?status=' + $('wf').value : ''));
    $('wd').innerHTML = table(['الكود', 'المبلغ', 'بيانات الاستلام', 'الحالة', 'التاريخ', ''], wd.map((r) => '<tr><td>' + esc(r.ref_code) + '</td><td>' + r.amount + '</td><td><span data-details-for="' + esc(r.id) + '">مخفية</span> ' + (role === 'owner' ? btn('wdd', r.id, 'view', 's', 'عرض البيانات') : '') + '</td><td>' + esc(r.status) + '</td><td>' + fmt(r.created) + '</td><td>' + (role === 'owner' && r.status === 'requested' ? '<span class="muted">الدفع متوقف حتى التحقق من اللعب</span> ' + btn('wd', r.id, 'rejected', 'r', 'رفض') : '') + '</td></tr>'));
    const fr = await api('/referrals' + ($('ff').value ? '?status=' + $('ff').value : ''));
    $('fr').innerHTML = table(['صاحب الدعوة', 'الحالة', 'السبب', 'التاريخ', ''], fr.map((r) => '<tr><td>' + esc(r.referrer_code) + '</td><td>' + esc(r.status) + '</td><td>' + esc(r.reason || '') + '</td><td>' + fmt(r.created) + '</td><td>' + (canWriteReferrals() && (r.status === 'review' || r.status === 'pending') ? btn('fr', r.id, 'qualified', 'g', 'اعتماد') + btn('fr', r.id, 'rejected', 'r', 'رفض') : '') + '</td></tr>'));
    const activity = await api('/activity?limit=100');
    $('activity').innerHTML = table(['الوقت', 'الحدث', 'المسار', 'بصمة الشبكة', 'تفاصيل'], activity.map((r) => '<tr><td>' + fmt(r.created) + '</td><td>' + esc(r.event) + '</td><td dir="ltr">' + esc(r.route) + '</td><td dir="ltr">' + esc(r.network_fingerprint) + '</td><td>' + esc(r.detail || '') + '</td></tr>'));
    if (role === 'owner') { const blocks = await api('/blocks?limit=100'); $('blocks').innerHTML = table(['بصمة الشبكة', 'السبب', 'المدة', 'الحالة', ''], blocks.map((r) => '<tr><td dir="ltr">' + esc(r.network_fingerprint) + '</td><td>' + esc(r.reason) + '</td><td>' + (r.expires ? fmt(r.expires) : 'دائم') + '</td><td>' + (r.active ? 'نشط' : 'مرفوع') + '</td><td>' + (r.active ? '<button data-unblock="' + esc(r.id) + '" class="r">فك الحظر</button>' : '') + '</td></tr>'));
      $('blockbox').classList.remove('hide'); $('health').classList.remove('hide');
    } else { $('blockbox').classList.add('hide'); $('health').classList.add('hide'); }
    const au = await api('/audit?limit=50');
    $('au').innerHTML = table(['الوقت', 'الدور', 'الإجراء', 'التفاصيل'], au.map((r) => '<tr><td>' + fmt(r.created) + '</td><td>' + esc(r.actor) + '</td><td>' + esc(r.action) + '</td><td dir="ltr">' + esc(r.detail) + '</td></tr>'));
    await loadAlerts();
    say('');
  } catch (e) { if (e.status === 401) return showLogin(e.message); say('خطأ: ' + e.message); }
}
async function refreshMonitor() {
  if (role !== 'owner' || !session) return;
  try {
    const cursor = lastRequestId ? '&after_created=' + encodeURIComponent(lastRequestCreated) + '&after_id=' + encodeURIComponent(lastRequestId) : '';
    const m = await api('/monitor?limit=100' + cursor);
    analyzeMonitor(m);
    await loadAlerts();
    const b = m.requests || {}, st = m.storage || {};
    $('monitorcards').innerHTML = [['طلبات آخر 5 دقائق', b.total], ['أخطاء 4xx', b.errors_4xx], ['أخطاء 5xx', b.errors_5xx], ['متوسط الاستجابة', b.average_ms == null ? '—' : Math.round(b.average_ms) + ' ms'], ['حجم قاعدة البيانات', st.database_bytes == null ? 'غير متاح' : (st.database_bytes / 1048576).toFixed(2) + ' MB'], ['الاتصالات النشطة', st.active_connections == null ? 'غير متاح' : st.active_connections], ['PostgreSQL', m.last_health ? m.last_health.db_status : 'غير معروف'], ['Redis', m.last_health ? m.last_health.redis_status : 'غير معروف']].map(x => '<div class="card"><b>' + esc(x[1]) + '</b>' + esc(x[0]) + '</div>').join('');
    const incoming = m.latest_requests || [];
    for (const r of incoming) if (!seenRequestIds.has(r.id)) { seenRequestIds.add(r.id); requestRows.unshift(r); }
    if (incoming.length) {
      const newest = incoming.reduce((a, r) => !a || r.created > a.created || (r.created === a.created && r.id > a.id) ? r : a, null);
      if (newest && (newest.created > lastRequestCreated || (newest.created === lastRequestCreated && newest.id > lastRequestId))) { lastRequestCreated = newest.created; lastRequestId = newest.id; }
    }
    requestRows.sort((a, b) => b.created - a.created || String(b.id).localeCompare(String(a.id)));
    while (requestRows.length > 500) { const removed = requestRows.pop(); seenRequestIds.delete(removed.id); }
    $('requesthistory').innerHTML = table(['الوقت', 'الطريقة', 'المسار', 'الاستجابة', 'الزمن'], requestRows.map(r => '<tr><td>' + fmt(r.created) + '</td><td>' + esc(r.method) + '</td><td dir="ltr">' + esc(r.route) + '</td><td>' + esc(r.status) + '</td><td>' + esc(r.duration_ms) + ' ms</td></tr>'));
  } catch (e) { $('monitorcards').textContent = 'تعذر تحديث المراقبة: ' + e.message; }
}
function startMonitor() { if (monitorTimer) clearInterval(monitorTimer); refreshMonitor(); monitorTimer = setInterval(refreshMonitor, 5000); }
$('alertStatus').addEventListener('change', () => loadAlerts().catch(e => say('تعذر تحميل التنبيهات: ' + e.message)));
$('alertSeverity').addEventListener('change', () => loadAlerts().catch(e => say('تعذر تحميل التنبيهات: ' + e.message)));
$('refreshAlerts').addEventListener('click', async () => withBusy($('refreshAlerts'), loadAlerts, 'جارٍ التحديث...'));
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-alert-action]'); if (!b || role !== 'owner' || b.disabled) return;
  const action = b.dataset.alertAction, id = b.dataset.alertId;
  if (!/^[a-f0-9-]{1,64}$/i.test(id || '') || !['acknowledge', 'close'].includes(action)) return;
  if (action === 'close' && !confirm('تأكيد إغلاق التنبيه؟ سيتم الاحتفاظ به في السجل.')) return;
  await withBusy(b, async () => { try { await api('/alerts/' + encodeURIComponent(id) + '/' + action, 'POST', {}); await loadAlerts(); say(action === 'close' ? 'تم إغلاق التنبيه مع الاحتفاظ بسجله.' : 'تم تسجيل مراجعة التنبيه.'); } catch (er) { say('تعذر تحديث التنبيه: ' + er.message); } }, 'جارٍ الحفظ...');
});
function showLogin(m) { if (monitorTimer) clearInterval(monitorTimer); monitorTimer = null; lastRequestCreated = 0; lastRequestId = ''; requestRows = []; seenRequestIds.clear(); session = ''; role = ''; csrf = ''; $('app').classList.add('hide'); $('lf').classList.remove('hide'); say(m || ''); }
async function showApp(r, s) { role = r; session = s; try { const state = await api('/session'); if (!state.csrf) throw new Error('csrf'); csrf = state.csrf; } catch (e) { showLogin('انتهت الجلسة، سجّل الدخول من جديد'); return; } $('lf').classList.add('hide'); $('app').classList.remove('hide'); $('who').textContent = ROLE_AR[r] || 'غير مصرح'; load(); startMonitor(); }

$('lf').addEventListener('submit', async (e) => {
  e.preventDefault(); say(''); const button = $('login');
  await withBusy(button, async () => {
    try { const r = await api('/login', 'POST', { token: $('tok').value.trim(), otp: $('otp').value.trim() }); $('tok').value = ''; $('otp').value = ''; await showApp(r.role, r.session); }
    catch (er) { say('خطأ: ' + er.message); }
  }, 'جارٍ التحقق...');
});
$('logout').addEventListener('click', async () => withBusy($('logout'), async () => { try { await api('/logout', 'POST', {}); } catch (e) {} showLogin('تم تسجيل الخروج'); }, 'جارٍ تسجيل الخروج...'));
$('ssave').addEventListener('click', async () => withBusy($('ssave'), async () => {
  const b = {}; document.querySelectorAll('[data-k]').forEach((i) => { b[i.dataset.k] = i.value.trim(); });
  try { await api('/settings', 'PUT', b); say('تم الحفظ'); await load(); } catch (e) { say('خطأ: ' + e.message); }
}, 'جارٍ الحفظ...'));
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-a]'); if (!b || b.disabled) return;
  if (b.dataset.a === 'wdd') {
    await withBusy(b, async () => {
      try {
        const data = await api('/withdrawals/' + b.dataset.id + '/details');
        const target = document.querySelector('[data-details-for="' + b.dataset.id + '"]');
        if (target) target.textContent = data.details;
        b.remove();
      } catch (er) { say('تعذر عرض بيانات الاستلام: ' + er.message); }
    }, 'جارٍ التحميل...');
    return;
  }
  const p = { rw: '/rewards/', wd: '/withdrawals/', fr: '/referrals/' }[b.dataset.a]; if (!p) return;
  let confirmation = 'تأكيد؟';
  if (b.dataset.a === 'wd' && b.dataset.s === 'paid') {
    try {
      const data = await api('/withdrawals/' + b.dataset.id + '/details');
      confirmation = 'تأكيد دفع مبلغ ' + data.amount + ' إلى ' + data.details + '؟';
    } catch (er) { say('يجب عرض بيانات الاستلام أولًا: ' + er.message); return; }
  }
  if (!confirm(confirmation)) return;
  await withBusy(b, async () => { try { await api(p + b.dataset.id, 'POST', { status: b.dataset.s }); say('تم'); await load(); } catch (er) { say('خطأ: ' + er.message); } }, 'جارٍ التنفيذ...');
});
['rf', 'wf', 'ff'].forEach((i) => { $(i).onchange = load; });
$('blockadd').addEventListener('click', async () => withBusy($('blockadd'), async () => {
  if (role !== 'owner') return;
  const ip = $('blockip').value.trim(), reason = $('blockreason').value.trim(), raw = $('blockduration').value;
  if (!ip || reason.length < 3) return say('أدخل IP وسببًا واضحًا للحظر');
  try { await api('/blocks', 'POST', { ip, reason, duration_minutes: raw === 'permanent' ? null : Number(raw) }); $('blockip').value = ''; $('blockreason').value = ''; say('تم تسجيل الحظر'); await load(); }
  catch (e) { say('تعذر الحظر: ' + e.message); }
}, 'جارٍ الحظر...'));
document.addEventListener('click', async (e) => { const b = e.target.closest('[data-unblock]'); if (!b || role !== 'owner' || !confirm('تأكيد فك الحظر؟')) return; await withBusy(b, async () => { try { await api('/blocks/' + encodeURIComponent(b.dataset.unblock), 'POST', { action: 'unblock' }); say('تم فك الحظر'); await load(); } catch (er) { say('خطأ: ' + er.message); } }, 'جارٍ فك الحظر...'); });
$('health').addEventListener('click', async () => withBusy($('health'), async () => { try { const h = await api('/health'); $('healthstate').textContent = 'قاعدة البيانات: ' + h.db + ' (' + h.db_ms + 'ms) — Redis: ' + h.redis + (h.redis_ms == null ? '' : ' (' + h.redis_ms + 'ms)'); $('healthhistory').innerHTML = table(['الوقت', 'DB', 'الزمن', 'Redis', 'الزمن'], (h.history || []).map((r) => '<tr><td>' + fmt(r.created) + '</td><td>' + esc(r.db_status) + '</td><td>' + esc(r.db_ms) + 'ms</td><td>' + esc(r.redis_status) + '</td><td>' + esc(r.redis_ms) + 'ms</td></tr>')); } catch (e) { $('healthstate').textContent = 'فشل الفحص: ' + e.message; } }, 'جارٍ الفحص...'));
$('notifyEnable').addEventListener('click', async () => {
  if (!('Notification' in window)) { say('المتصفح لا يدعم إشعارات سطح المكتب.'); return; }
  try {
    const permission = await Notification.requestPermission();
    browserNotifications = permission === 'granted';
    $('notifyEnable').textContent = browserNotifications ? 'التنبيهات مفعّلة' : 'لم يتم السماح بالتنبيهات';
    say(browserNotifications ? 'تم تفعيل تنبيهات المتصفح لهذه الجلسة.' : 'لم يمنح المتصفح إذن التنبيهات.');
  } catch (_) { say('تعذر تفعيل التنبيهات من هذا المتصفح.'); }
});
$('refreshAll').addEventListener('click', async () => { await withBusy($('refreshAll'), async () => { await load(); await refreshMonitor(); }, 'جارٍ التحديث...'); });
$('cleanupLogs').addEventListener('click', async () => {
  const b = $('cleanupLogs');
  if (role !== 'owner') return;
  const ok = confirm('سيتم حذف السجلات التي تجاوزت سياسة الاحتفاظ فقط: سجلات التشغيل حتى 365 يومًا وطلبات API حتى 30 يومًا. سجل التدقيق لا يُمسح يدويًا. هل تريد المتابعة؟');
  if (!ok) return;
  await withBusy(b, async () => {
    try {
      const result = await api('/cleanup', 'POST', { confirm: 'CLEANUP_OLD_LOGS' });
      const counts = Object.entries(result.deleted || {}).map(([k, v]) => k + ': ' + v).join(' | ');
      say('اكتملت صيانة السجلات. ' + counts);
      await load();
    } catch (e) { say('تعذر تنظيف السجلات: ' + e.message); }
  }, 'جارٍ تنظيف السجلات...');
});
document.querySelectorAll('.side-nav a').forEach((a) => a.addEventListener('click', () => {
  document.querySelectorAll('.side-nav a').forEach((x) => x.classList.remove('active'));
  a.classList.add('active');
}));
// Session is intentionally memory-only. Reloading the page requires a fresh admin login.
say('مركز التحكم الخاص — سجّل الدخول للمتابعة');
