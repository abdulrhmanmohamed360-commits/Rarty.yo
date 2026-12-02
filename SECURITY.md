# Security notes (v0.8.4)

This file answers two questions honestly: what is protected, and what is NOT.

## What the server enforces
| Risk | Protection | Where |
|---|---|---|
| Forged room completion | Server-timed runs: `run/start` records the server clock; `progress` consumes that run once and needs real elapsed time >= the room's physical minimum (shortest route from the map / max speed) and >= `min_room_seconds`; rooms in order | `lib/app.js`, `lib/levels.js` |
| **Fake times on the leaderboard (0.7.1)** | The stored time is **always the server-measured time** between `run/start` and `progress`. The `timeMs` sent by the browser is never stored and never ranks anybody (it is only compared and logged). Wait 60 s, send 10 s: 60 s is recorded. Pausing the game therefore counts against the player's time: that is the price of not trusting the browser | `lib/app.js`, `tests/leaderboard.test.js` |
| Mass fake accounts | Single-use signed proof of work at sign-up, scripts/crawlers refused, hard caps per network per day and site-wide per hour, IPv6 per /64, atomic limits | `lib/app.js`, `lib/util.js` |
| **Referral visits chosen by the browser (0.7.1)** | The browser no longer picks a `visitorId` (anything sent under that name is ignored). The visitor identity is a random value in a server-set HttpOnly cookie. Opening a referral link returns a **visit proof**: random, stored only as a hash, valid 24 h, **usable once, and only for the referral code it was issued for**. Registration with a forged, expired, reused or other-code proof goes to admin review (`bad_proof`); without one it goes to review (`no_visit`) | `lib/app.js`, `tests/visitproof.test.js` |
| Referral manipulation | Self / same-network / duplicate-network / burst rules -> admin review; rewards only from qualified referrals; every reward needs admin approval | `lib/app.js` |
| **Request floods (0.7.1)** | `/challenge` (default 60 per network per 10 min), `/leaderboard` (60 per network per minute), `/csp-report` (30 per minute), plus the existing limits on sign-up, visits, runs, names. Adjustable in the admin panel; atomic; normal use (page reloads, several sign-ups from one household) stays far below them | `lib/app.js`, `tests/ratelimit.test.js` |
| Player key in localStorage | HttpOnly + SameSite=Lax (+Secure) cookie; legacy keys migrated and deleted | `lib/app.js`, `referral.js` |
| Admin token in the public game | Admin UI is deployed as a separate Vercel project. Master token exists only in API environment variables and is submitted once over HTTPS to the API. The API returns an opaque bearer session held in memory only (never localStorage/sessionStorage/cookies); exact `ADMIN_ORIGIN` allowlist, 8 h expiry, login lockout, single OWNER identity only, optional TOTP, audit log | `lib/admin.js`, separate `control-panel/` project |
| Missing headers | CSP, HSTS, nosniff, Referrer-Policy, Permissions-Policy, anti-framing, generated from one config file | `csp.config.json`, `vercel.json` |
| **Tampered or unverified backups (0.7.1)** | Restore **refuses** any backup without a valid integrity proof (`<file>.sha256`): missing, empty, garbage, wrong hash or wrong size are all rejected, before anything is decrypted or written. Optional `BACKUP_HMAC_KEY` adds an HMAC so that rewriting both files is detected. Encrypted backups are also authenticated by AES-GCM. `--verify-only` checks a file without touching the database | `scripts/backup.js`, `tests/backup.test.js` |
| Concurrency | Rate limits, withdrawals, reward creation, proof use and admin decisions are atomic; covered by parallel-request tests | `tests/` |

## What is NOT solved (please read)
1. **Room completion is still reported by the browser.** The server proves that a room took at least the physical minimum of real time, that the run was started, and that rooms are in order. It cannot prove the puzzle was solved: a determined cheater can write a bot that waits the required time and then reports success. Full proof needs a deterministic game the server can replay. Until then **every reward needs your approval**; the `review` queue is where suspicious referrals land.
2. **A visit proof does not prove a real human.** It proves the server saw a visit to that referral code, once. A script that keeps cookies can obtain a proof like a browser does. What stops mass abuse is the combination of proof of work, per-network caps, review rules and your approval of rewards, not the proof alone. Do not read "has a proof" as "is a person".
3. **Ads:** the code can check that the ad container received content and was on screen. It cannot know whether Adsterra counted a paid impression; check Adsterra's statistics.
4. **No payment gateway:** payouts are manual. Backups contain payout details (use `BACKUP_PASSPHRASE`).
5. **Network address:** limits rely on the address given by the host. On Vercel the platform sets it. Behind another proxy it must set `x-real-ip` / `x-forwarded-for` itself.
6. **Shared addresses:** many people share one mobile-carrier address, so hard caps are generous; stricter rules only send referrals to review.
7. **Backup checksum without a key detects damage, not a determined attacker:** someone who can rewrite both the backup and its proof can recompute a SHA-256. Set `BACKUP_HMAC_KEY` (kept separate from the files) to close this.
8. **Not penetration-tested.** Based on code review and automatic tests. The Postgres path (advisory locks) could not be run in the build environment: run `npm run test:pg` once on a throw-away Postgres (see `TESTING.md`).
9. Times stored by v0.7.0 (before this fix) came from the browser but were validated to be between the physical minimum and the server time; they are not rewritten.

## Content-Security-Policy and ads
The current policy is generated from `csp.config.json` by `node scripts/build-csp.js`. The build fails if the mode is not `strict` or if third-party script hosts are configured. The game origin uses same-origin scripts and connections, and `frame-src 'none'`. Third-party ads remain disabled. Do not reintroduce external ad scripts on the authenticated game origin.

The control panel and API have separate restrictive policies. Run `npm run csp:check` and `npm test` before deployment.

## Rotating secrets
- Suspect a leak of `ADMIN_TOKEN*`: change the variable in the API project's Vercel Environment Variables and redeploy; old bearer sessions stay valid until they expire (max 8 h) or you delete rows from `admin_sessions`. The session token exists only in the control panel's live page memory and is lost on reload.
- Never change `HASH_SALT`.


## v0.8.4 hardening notes
- Production admin login now fails closed unless `ADMIN_TOTP_SECRET` is configured; do not set `ADMIN_REQUIRE_TOTP=false` outside isolated tests.
- Legacy admin cookie sessions are no longer accepted. The separate control panel must use its short-lived in-memory bearer session.
- Legacy player identity headers (`x-player-id` / `x-player-key`) are rejected; only the HttpOnly player cookie is accepted.
- Public health responses no longer reveal configuration flags or the selected database driver.
- Raw exception messages are no longer returned to clients or sent to alert webhooks, because driver errors can contain sensitive connection details.
- The ZIP audit cannot inspect Git history, Vercel settings, deployed environment variables, or the live database. Those require separate checks before production.


## v0.8.4 security hardening
- Third-party advertising code is disabled and removed from the public document. Do not re-enable it in the game origin; any future ad integration must be isolated on a separate origin with a sandboxed iframe and no access to authenticated game APIs.
- The enforced CSP is strict: scripts, frames, and connections are same-origin only.
- Referrals that reach the room-count threshold move to manual review; elapsed time is not accepted as proof that a puzzle was solved. Rewards are created only after an administrator explicitly qualifies the referral.
- Admin TOTP time-steps are single-use, sessions are bound to the network hash that created them, and production refuses weak/missing admin configuration.
- Registration applies the per-network quota before the global quota; referral burst checks are serialized per referrer.
- Reward approval and withdrawal reservation share a transaction lock. Reward decisions are one-way from pending to approved/rejected.
- Production backups require encryption and an HMAC key; snapshots use repeatable-read isolation and restore aborts on any row conflict.
- Production requires DATABASE_URL and a HASH_SALT of at least 32 characters.


## v0.8.4 release status
- Gameplay is enabled: the browser can start a run and report a completion; the server checks ordering, one active run, one-time consumption, rate limits and server elapsed-time lower bounds.
- This is **not full puzzle verification**. A bot can wait out the minimum time and submit a completion. Leaderboard data is therefore timed-only and not suitable for monetary rewards.
- Referral visits and review/rejection workflows remain enabled. Qualifying a referral to mint a reward is blocked in production until a deterministic server-side replay/state verifier is implemented and independently tested.
- Strict CSP is enforced; compatibility CSP and third-party script hosts are rejected by the build script.
- Deep health, player profile and admin-session reads have rate limits.
- Before production: test with a disposable PostgreSQL database, set all required secrets, deploy to staging, verify control-panel origin and cookie behavior, and run a security review against the deployed environment.


## v1.0.0 operational security controls
- Owner-only IP blocks are enforced at the API layer, not only in the browser panel. IPv4 matches one normalized address; IPv6 uses the same /48 grouping as network rate limiting. Blocks can expire or be permanent and are recorded with a reason and admin audit entry.
- Activity events are limited to meaningful events and page views. Raw IP addresses, player cookies, auth tokens, payout destinations, and arbitrary request bodies are not included; the system stores salted network hashes and bounded metadata. The panel shows a short network fingerprint, not a raw address.
- PostgreSQL and Redis health checks are owner-only in the panel. `/api/maintenance/health` requires `CRON_SECRET` and is intended for an independent uptime monitor. A monitor outside the Vercel deployment is necessary to detect a total outage.
- Maintenance mode, registration, and withdrawals are enforced by the server. The authenticated admin API remains reachable during maintenance.
- These controls do not add Vercel CPU/memory metrics, a durable SIEM, full clickstream capture, CIDR range blocks, or a security guarantee. See `CHAOS-ROOM-SECURITY-AUDIT-v1.0.6.md` for the consolidated release limitations and production gates.

## v1.0.6 operational controls
- Admin authentication accepts only `ADMIN_TOKEN`; old support/viewer tokens cannot log in. Legacy sessions with a non-owner role are deleted when presented.
- Request telemetry stores only method, path, status, duration, HMAC-derived network hash, and timestamp. No request body, query string, cookie, authorization header, or payout details are stored.
- API request telemetry is retained for 30 days; audit/activity/health records are retained for 365 days by the scheduled cleanup job.
- Monitoring endpoint is owner-session protected and reports request aggregates, latest requests, database allocated size, PostgreSQL table sizes, and active connections.
- The dashboard refreshes every five seconds; it keeps newly seen rows in the current page rather than clearing the list.
- Production PostgreSQL and deployment behavior still require environment-specific integration testing.

- v1.0.6 sends owner-only notifications through fixed Telegram and Resend HTTPS endpoints. The recipient is set only in server environment variables; the legacy arbitrary webhook URL is not used. Notifications are best-effort and do not replace independent uptime monitoring.

## v1.0.6 security gates
- API request telemetry is sampled (errors/slow requests plus 1%) and capped at 20,000 rows/day; referral visits are also capped at the source-table write path, not merely the event log.
- Production/Vercel registration fails closed unless Turnstile secret and an explicit hostname allow-list are configured. The verification checks success, action `player_register`, and exact request hostname. The public site key must be placed in `public/turnstile-config.js`.
- Critical alert call sites await bounded Telegram/Resend delivery. Redis-backed throttling is used when configured; process-local throttling is only a fallback.
- Payout destinations are no longer decrypted in the bulk withdrawal list. Owner must request each destination separately; access is rate-limited and audited. Payment confirmation includes amount and destination.
- Referral qualification is disabled in secure/production mode until deterministic server-side puzzle replay verification exists. Existing time-based leaderboard values remain non-proof of puzzle solving; do not enable monetary rewards based on them.
- Player credential server-side lifetime is aligned to the 30-day cookie lifetime; no account recovery mechanism is included.
- These source changes do not replace a full PostgreSQL/Redis/Vercel test run or dependency audit.

- Owner bearer sessions are capped at one hour in v1.0.6; the old `ADMIN_SESSION_HOURS` override is no longer used.
