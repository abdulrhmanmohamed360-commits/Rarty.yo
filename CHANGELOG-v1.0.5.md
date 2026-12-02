# CHAOS ROOM v1.0.5

## Targeted security fixes
- Registration validates the local proof-of-work before calling Cloudflare Turnstile, preventing invalid/fabricated CAPTCHA tokens from triggering outbound verification requests.
- When the counted-referral-visit daily cap is reached, the API still issues a short-lived, single-use, referral-bound proof while skipping the counted `visits` row and analytics event. This prevents the cap alone from converting all subsequent legitimate referrals into `bad_proof` review cases; the existing per-network hourly limiter remains in place.
- Corrected the stale SETUP.md retention statement: `api_requests` retention is 30 days; audit/activity/health retention remains 365 days.
- Updated runtime/package version to 1.0.5.

## Regression coverage
- Added a test proving invalid proof-of-work does not call Turnstile, while valid proof-of-work proceeds to Turnstile.
- Added a test proving the daily counted-visit cap does not suppress a valid referral proof and does not add a row to the capped `visits` table.
- Tightened referral-qualification regression assertions to accept only the exact verification-gate response or the explicit Redis fail-closed prerequisite response.

## Still open / not verified
- No package-lock.json; `npm ci` and `npm audit` remain blocked until a connected npm environment generates and audits the lockfile.
- PostgreSQL and Redis integration/concurrency tests were not run against live isolated services.
- Turnstile, Telegram, email, and Vercel production configuration still require live credentials and staging verification.
- Game completion is still time-based, not deterministic server-side replay verified. Monetary rewards and withdrawals remain disabled in secure production mode as mitigation.
- Global registration quota exhaustion, weak 20-bit proof-of-work, IPv6 /64 rotation, leaderboard LIMIT-before-filter, cookie-only visitor identity, and account recovery remain separate open issues.
- No independent penetration test or production load test was performed.
