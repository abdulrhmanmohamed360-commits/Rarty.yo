# CHAOS ROOM v1.0.7

2D top-down puzzle escape game with a Vercel API, PostgreSQL-backed accounts/referrals/rewards, and a separately deployed owner control panel.

## Current scope
- One administrative identity only: OWNER.
- Owner-only IP controls, activity records, operational monitoring, and maintenance controls.
- API request telemetry with incremental dashboard polling every 5 seconds.
- Database/Redis health checks and PostgreSQL storage/connection metrics where supported.
- Security controls for sessions, rate limits, CSP, registration abuse, rewards, withdrawals, and backups.

## Run / deploy
- Local preview: serve `public/` with a static HTTP server. Online accounts and admin functions require the API and PostgreSQL.
- Deploy the API project from the repository root and the admin UI as a separate Vercel project with Root Directory `control-panel`.
- Follow `SETUP.md`, `control-panel/README.md`, `OPERATIONS.md`, `SECURITY.md`, and `TESTING.md`.
- The consolidated project status, security scope, test evidence, and remaining release gates are in `CHAOS-ROOM-SECURITY-AUDIT-v1.0.7.md`.

## Verification status
The three serial test groups pass 174/174 (62 + 46 + 66). All 48 JavaScript files pass `node --check`, and `npm run csp:check` passes. v1.0.7 additionally canonicalizes fully expanded IPv4-mapped IPv6 spellings; v1.0.6 added IPv6 /48 canonical network bucketing and moves suspicious leaderboard filtering before SQL LIMIT. PostgreSQL integration, dependency audit, live Vercel verification, load testing, and independent penetration testing remain outstanding. Do not treat this ZIP as production-certified.

## Important production gate
Production registration requires Turnstile configuration. New reward qualification and withdrawals/payout completion are deliberately paused until deterministic server-side game replay verification is implemented. The public leaderboard remains time-based and is not proof of a solved puzzle. See `CHAOS-ROOM-SECURITY-AUDIT-v1.0.7.md`.

## Alerts
Owner-only Telegram and Resend email alerts are implemented. Critical event call sites now await bounded delivery; Redis is used for shared alert throttling when configured. Configure provider credentials only in the API project environment; a separate uptime monitor is still required to detect a total hosting outage.


v1.0.7 adds regression coverage for expanded IPv4-mapped IPv6; v1.0.6 added regression coverage for IPv6 /48 grouping and pre-LIMIT leaderboard filtering; v1.0.5 introduced the proof-of-work/Turnstile and referral-proof fixes. See CHANGELOG-v1.0.6.md and CHAOS-ROOM-SECURITY-AUDIT-v1.0.7.md.
