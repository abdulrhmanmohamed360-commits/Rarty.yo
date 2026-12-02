# CHAOS ROOM — Isolated Admin Control Panel

> **API origin (v1.0.1):** run `node control-panel/set-api-origin.js https://YOUR-API-DOMAIN` once. It writes `api-config.js` AND adds exactly that origin to the panel's CSP `connect-src` in `vercel.json`. Do not widen the CSP to `*` or `https:` by hand. Commit both files and redeploy.

This is the **admin browser application only**. It is deployed as a separate Vercel project from the public game. The public game build publishes only the root `public/` directory; it must never publish `control-panel/public/`.

## Deployment layout

- Public game + API project: repository root (`api/`, `lib/`, root `public/`, root `vercel.json`).
- Admin UI project: set Vercel **Root Directory** to `control-panel`; Framework Preset **Other**. Its `vercel.json` publishes only `control-panel/public/`.
- Admin UI files: `control-panel/public/index.html`, `admin.js`, `admin.css`, `api-config.js`.
- Admin API implementation remains server-side in `lib/admin.js`; it is not copied into browser assets.

## Required origin pairing

1. In `control-panel/public/api-config.js`, `CHAOS_API_ORIGIN` must be the exact HTTPS origin of the public API deployment, without a trailing slash.
2. In the public API project's Vercel Environment Variables, set `ADMIN_ORIGIN` to the exact HTTPS origin assigned to this separate admin project, without a trailing slash.
3. The admin project's `vercel.json` `connect-src` must allow the same public API origin configured in `api-config.js`.
4. Redeploy both projects after changing either origin. Do not use wildcard origins.

## Secrets and sessions

Keep `ADMIN_TOKEN` and `ADMIN_TOTP_SECRET` only in the **public API project's** Vercel Environment Variables. Never put them in this folder, Git, `api-config.js`, HTML, CSS, or browser JavaScript.

The login key is sent only to `/api/admin/login` over HTTPS. The API returns an opaque short-lived session token; the browser keeps it in JavaScript memory only. It is not stored in localStorage, sessionStorage, cookies, or files. Reloading the page signs out. The API stores only a hash of the session token.

The API checks the exact `ADMIN_ORIGIN`, role permissions, session expiry, network binding, rate limits, and production TOTP configuration. A separate UI origin is not a substitute for API authentication.

## Current scope

v1.0.2 panel modules: overview counts, runtime settings (maintenance/registration/referrals/withdrawals), rewards, withdrawals, referrals, admin audit, selected activity events, owner-only IP block/unblock, owner-only DB/Redis health checks, live request telemetry refreshed every 5 seconds, and database storage metrics. API request telemetry is retained for 30 days; audit/activity history is retained for 365 days. These controls call the API; they are not browser-only mock controls. The panel shows network fingerprints rather than raw IP addresses.


## API origin configuration (v0.9.2)
Before deploying this separate panel, set `window.CHAOS_API_ORIGIN` in `public/api-config.js` to the exact HTTPS origin of the CHAOS ROOM API (no trailing slash). The default is intentionally blank so a copied panel cannot silently target another deployment. Keep `ADMIN_ORIGIN` on the API equal to this panel's exact origin.

For a cross-origin API, also add that exact HTTPS origin to the `connect-src` directive in `vercel.json` for the control panel. Do not use a wildcard.


## v1.0.0 operations controls
- IP blocks are owner-only. IPv4 blocks match one exact address; IPv6 addresses are grouped by /64. Temporary durations are selected in the panel; permanent blocks are supported.
- The owner can toggle maintenance, registration, and withdrawals independently. The admin API remains available during maintenance.
- Activity events are selective and privacy-minimized; they are not a complete clickstream or a raw IP viewer.
- Health checks query PostgreSQL and Upstash Redis. Set `CRON_SECRET` and configure an independent uptime monitor to poll `/api/maintenance/health`; a monitor outside Vercel is needed to detect a complete deployment outage.

## v1.0.2 single-owner and monitoring
- Only `ADMIN_TOKEN` authenticates. Legacy `ADMIN_TOKEN_SUPPORT` and `ADMIN_TOKEN_VIEWER` are ignored; non-owner sessions are invalidated.
- `/api/admin/monitor` returns aggregate request metrics, recent request metadata, and database size/table metadata. It never stores request bodies, query strings, cookies, tokens, or payout details.
- The panel polls every 5 seconds and appends unseen request records without clearing the visible history (up to 500 rows in the browser; database audit/activity history is retained for 365 days; API request telemetry is retained for 30 days).
- PostgreSQL storage metrics use `pg_database_size`, `pg_total_relation_size`, and `pg_stat_activity`; SQLite metrics are test-only and report page allocation/table names.
- External outage notifications still require an independent uptime provider and owner contact configuration; a Vercel-hosted monitor cannot notify if the deployment itself is unavailable.
