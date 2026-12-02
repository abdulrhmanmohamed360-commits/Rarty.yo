'use strict';
// Durable operational alerts. Database persistence is independent from external delivery.
const U = require('./util');
const { uid, now } = U;
const LEVELS = new Set(['info', 'warning', 'critical']);
const CATEGORY_LEVEL = {
  admin_auth: 'critical', admin_login_replay: 'critical', server_error: 'critical',
  database_unavailable: 'critical', dependency_health: 'critical', redis_unavailable: 'warning',
  registration_flood: 'warning', ip_block: 'info', withdrawal_request: 'info'
};
function clean(value, max) { return String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max); }
async function raise(d, title, category = 'general', severity) {
  const safeCategory = clean(category, 48).replace(/[^a-z0-9_-]/gi, '') || 'general';
  const safeTitle = clean(title, 180) || 'Operational event';
  const level = LEVELS.has(severity) ? severity : (CATEGORY_LEVEL[safeCategory] || 'warning');
  let created = false, persistenceFailed = false;
  if (d) {
    try {
      await d.tx(async (t) => {
        await t.lock('ops-alert:' + safeCategory);
        const existing = (await t.all("SELECT id FROM ops_alerts WHERE category=? AND status IN ('new','acknowledged') ORDER BY created DESC LIMIT 1", [safeCategory]))[0];
        if (existing) {
          await t.run('UPDATE ops_alerts SET occurrences=occurrences+1,last_seen=?,severity=? WHERE id=?', [now(), level, existing.id]);
        } else {
          await t.run('INSERT INTO ops_alerts(id,category,severity,title,detail,status,occurrences,created,last_seen) VALUES(?,?,?,?,?,?,?,?,?)', [uid(), safeCategory, level, safeTitle, safeTitle, 'new', 1, now(), now()]);
          created = true;
        }
      });
    } catch (e) {
      persistenceFailed = true;
      U.log('alert_persistence_failed', { category: safeCategory, type: String(e && e.name || 'Error').slice(0, 40) });
    }
  }
  // External owner notification is a fallback if persistence fails, and is sent once for each new incident.
  if (created || persistenceFailed || !d) {
    try { await U.alert(safeTitle, safeCategory); } catch (_) { /* notification failure never breaks app flow */ }
  }
  return { created, persistenceFailed };
}
module.exports = { raise };
