'use strict';

// Retention cleanup is deliberately independent of the request rate limiter / Redis.
// It is invoked by a Vercel Cron endpoint protected with CRON_SECRET.
const { now } = require('./util');

async function cleanup(d, at = now()) {
  const day = 86400000;
  const retention = 365 * day;
  const apiRetention = 30 * day;
  const counts = {};
  const jobs = [
    ['rate', 'DELETE FROM rate WHERE t<?', [at - day]],
    ['pow_used', 'DELETE FROM pow_used WHERE t<?', [at - day]],
    ['runs', 'DELETE FROM runs WHERE started<?', [at - day]],
    ['visit_proofs', 'DELETE FROM visit_proofs WHERE expires<?', [at - day]],
    ['admin_sessions', 'DELETE FROM admin_sessions WHERE expires<?', [at]],
    ['audit', 'DELETE FROM audit WHERE created<?', [at - retention]],
    // Closed alerts follow the 365-day retention policy; unresolved alerts are never auto-deleted.
    ['closed_alerts', "DELETE FROM ops_alerts WHERE status='closed' AND closed_at<?", [at - retention]],
    ['visits', 'DELETE FROM visits WHERE created<?', [at - retention]],
    // Owner-approved retention: monitoring and operational history are retained for 365 days.
    
    ['activity_events', 'DELETE FROM activity_events WHERE created<?', [at - retention]],
    ['health_checks', 'DELETE FROM health_checks WHERE created<?', [at - retention]],
    ['api_requests', 'DELETE FROM api_requests WHERE created<?', [at - apiRetention]],
    ['expired_ip_blocks', 'UPDATE ip_blocks SET active=0,updated=? WHERE active=1 AND expires IS NOT NULL AND expires<=?', [at, at]],
    ['old_ip_blocks', 'DELETE FROM ip_blocks WHERE active=0 AND updated<?', [at - retention]]
  ];
  for (const [name, sql, params] of jobs) {
    const result = await d.run(sql, params);
    counts[name] = Number(result && result.rowCount || 0);
  }
  return { ok: true, deleted: counts, retention_days: 365, api_requests_retention_days: 30 };
}

module.exports = { cleanup };
