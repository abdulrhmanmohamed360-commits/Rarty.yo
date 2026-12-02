# CHAOS ROOM v1.0.7 - setup (Vercel + Postgres)

## 1. One-time setup
1. Create a free Postgres database (Neon, Supabase or Vercel Postgres) and copy its connection string.
2. Vercel > Project > Settings > Environment Variables:

| Name | Required | What it is |
|---|---|---|
| `DATABASE_URL` | yes | Postgres connection string |
| `HASH_SALT` | yes | long random secret (40+ characters). **Never change it later** (it would break every player login and referral link) |
| `ADMIN_TOKEN` | yes | long random password of the **owner** (everything) |
| `ADMIN_TOTP_SECRET` | **required** | base32 secret for an authenticator app (Aegis / Google Authenticator). Admin login fails closed unless this is set and a valid 6-digit code is supplied. Generate it with `node scripts/gen-secrets.js` and store it only in Vercel Environment Variables. |
| `ADMIN_REQUIRE_TOTP` | no | defaults to `true`; do not set to `false` in production |
| `ADMIN_ORIGIN` | required for the separate panel | exact HTTPS origin of the separately deployed control panel; no trailing slash |
| `PAYOUT_DETAILS_KEY` | **required** | 64-character hex key for AES-256-GCM encryption of payout destinations in the database |
| `PAYOUT_DETAILS_KEY_PREVIOUS` | optional during rotation | Comma-separated previous 64-character hex keys; retain only until old payout records are re-encrypted |
| `TRUST_PROXY_HEADER` | **required on Vercel** | Set to `1` (Vercel is the trusted edge proxy). Since v1.0.1 the API answers `503 service_unavailable` on Vercel without it, because every visitor would otherwise share one "network" and anyone could lock the admin login. After deploying, open the site from two different devices and compare the network fingerprint in the admin activity log |
| `BACKUP_PASSPHRASE` / `BACKUP_HMAC_KEY` | **required for production backups** | encrypt backups / sign them so tampering is detected. Keep them outside the backup files. See `OPERATIONS.md` |
| `POW_BITS` | no | sign-up proof-of-work difficulty. Production floor and default is 20 bits (v1.0.1); the server adds up to 4 extra bits automatically when the hourly sign-up quota fills. Max 24 |
| `TURNSTILE_SECRET` | **required in Vercel production/preview** | Cloudflare Turnstile secret stored only in the API project. Registration fails closed if it is missing. |
| `TURNSTILE_HOSTNAMES` | **required in Vercel production/preview** | Comma-separated exact hostnames returned by Turnstile, e.g. `chaos-room.example.com,chaos-room-preview.vercel.app`. Do not include schemes or paths. |
| `CRON_SECRET` | recommended | 32+ random characters; protects `/api/maintenance/health` and `/api/maintenance/cleanup` for external monitoring/cleanup calls |
| `ALERT_TELEGRAM_BOT_TOKEN` | optional | Telegram bot token; server-only. Create a private bot and never publish this token |
| `ALERT_TELEGRAM_CHAT_ID` | optional | The OWNER's private Telegram chat ID only; never use a public group/channel |
| `ALERT_EMAIL_API_KEY` | optional | Resend API key (`re_...`), server-only |
| `ALERT_EMAIL_TO` | optional | OWNER email recipient only |
| `ALERT_EMAIL_FROM` | optional | Sender address verified with Resend |

At least one complete channel must be configured. Telegram requires both bot token and chat ID. Email requires the Resend key, owner recipient, and verified sender. Incomplete channel settings are ignored. Alerts use fixed HTTPS provider endpoints, no caller-supplied URLs, 4-second request timeouts, and per-category 60-second throttling. Do not put any alert secret in `public/`, `control-panel/public/`, Git, or a ZIP shared publicly.

   Generate all the random values at once with `node scripts/gen-secrets.js` (run it on your own computer).
3. Keep `ADMIN_REQUIRE_TOTP` unset (secure default) or set it to `true`. Never set it to `false` in production. The old player identity headers (`x-player-id` / `x-player-key`) and legacy admin cookies are rejected; players must use the HttpOnly player cookie and the separate control panel must use its short-lived bearer session.
4. Upload the complete public API project to GitHub (keep `api/`, `lib/`, `public/`, `package.json`, `vercel.json`) and redeploy. Vercel serves only `public/` as the website; backend code, tests and scripts are not static website files. Tables and new columns are created automatically on the first request (safe for an existing v0.6 database).
5. Open `https://YOUR-SITE/api/health` to confirm basic API liveness (`{"ok":true}`). Then sign in to the separate admin panel and run the owner-only PostgreSQL/Redis health check. For external monitoring, configure `CRON_SECRET` and poll `/api/maintenance/health` with its Bearer header.
6. Deploy the separate `control-panel/` project (see its README), set `ADMIN_ORIGIN` to its exact Vercel URL in the API project's Environment Variables, redeploy the API, then open the control-panel URL to log in. Reward amount, qualified players per reward, minimum withdrawal and currency have NO defaults: until you set them no reward is ever created.

## 2. Settings (admin panel)
| Setting | Default | Meaning |
|---|---|---|
| `reward_amount`, `visits_per_reward`, `min_withdrawal`, `currency` | none | the money rules |
| `qualify_rooms` | 3 | rooms a referred player must clear (server-verified) to count |
| `min_room_seconds` | 10 | global minimum per room (each room also has its own map-based minimum) |
| `visit_limit_hour` | 30 | counted referral visits per network per hour |
| `reg_limit_day` | 3 | referred sign-ups per network per day before the rest need review |
| `acct_limit_day` | 30 | **hard** cap: accounts per network per day (mobile carriers share addresses, so it is not tiny) |
| `reg_global_hour` | 600 | **hard** cap: accounts per hour for the whole site |
| `ref_burst_hour` | 10 | referrals one player may receive per hour before the rest need review |
| `challenge_limit` | 60 | sign-up challenges per network per 10 minutes (one is used per sign-up) |
| `leaderboard_limit` | 60 | leaderboard requests per network per minute |
| `referral_enabled` | 1 | 0 switches referrals off |
| `registration_enabled` | 1 | 0 blocks new registrations at the API |
| `withdrawals_enabled` | 1 | 0 blocks new withdrawal requests |
| `maintenance_mode` | 0 | 1 pauses public API gameplay routes while keeping authenticated admin controls available |

## 3. Referral rules enforced by the server
- Finishing N server-timed rooms moves a referral to manual review; elapsed time alone is not proof that the puzzle was solved. Only an administrator may qualify it after review, and qualification is rejected until the player has enough recorded rooms.
- Self referrals are rejected. These go to **review** (the admin decides): same network as the referrer, a second sign-up from the same network for the same referrer, a burst, a sign-up with a code but no recorded visit, too many referred sign-ups from one network.
- Bots, repeat visits within 30 minutes and per-network floods are not counted.
- Rewards start as Pending. Only the admin can Approve/Reject. A withdrawal request locks the approved rewards; "Paid" is set by the owner after you pay outside the system.

## 4. Content-Security-Policy
`csp.config.json` controls it. v0.8.2 ships in `strict` mode: same-origin scripts, no third-party frames/connections. Advertising is disabled until it can be isolated on a separate origin. After editing it run `npm run csp:build`.

## 5. After every deploy
`npm test` locally (or in CI) must pass. Then follow the short checklist in `TESTING.md` (ads and devices). Advertising is intentionally disabled in v0.8.2; do not re-enable a third-party script in the game origin.


## Production security requirements (v0.8.2)
Set these only in the Vercel server project environment, never in `public/` or the control-panel static files:
- `DATABASE_URL`: PostgreSQL connection string.
- `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`: HTTPS REST endpoint and token for Upstash Redis. Required in production for shared rate limiting and caching; keep both server-only.
- `HASH_SALT`: at least 32 random characters; keep stable after launch because it participates in player-key and visitor hashes.
- `ADMIN_TOKEN`: at least 32 random characters.
- `ADMIN_TOTP_SECRET`: valid Base32 secret (at least 16 Base32 characters); MFA is mandatory in production.
- `ADMIN_ORIGIN`: exact HTTPS origin of the separately deployed control panel (origin only, no path).
- `BACKUP_PASSPHRASE`: at least 16 characters.
- `BACKUP_HMAC_KEY`: at least 32 random characters, stored separately from backup files.
- `PAYOUT_DETAILS_KEY`: exactly 64 hexadecimal characters for encrypting payout details in the database.
- `PAYOUT_DETAILS_KEY_PREVIOUS`: optional comma-separated old keys during controlled rotation.
- `TRUST_PROXY_HEADER=1`: enables reading the Vercel-overwritten `x-forwarded-for` header; do not enable behind an untrusted proxy.
Do not deploy production until all required values are set and verified. Third-party ads are disabled in this build.


## v1.0.0 operational controls
- Owner-only IP block/unblock controls are in the admin panel. IPv4 input blocks the exact address; IPv6 is grouped by /48. IP activity is stored as salted hashes/fingerprints, not raw IP text.
- The Activity feed includes page views, successful registrations, referral visits, completed rooms and successful withdrawal requests. It intentionally excludes raw request bodies, cookies, tokens and payout destinations.
- Owner-only health checks test PostgreSQL and Upstash Redis. Configure an external monitor against `https://YOUR-SITE/api/maintenance/health` with `Authorization: Bearer CRON_SECRET`; the monitor must alert if the endpoint is unreachable or returns non-200.
- After deploy, check that the new tables (`ip_blocks`, `activity_events`, `health_checks`) were created automatically on first API request.

## v1.0.6 owner-only setup
- Configure only `ADMIN_TOKEN` (at least 32 random characters in production) and `ADMIN_TOTP_SECRET`. Do not configure support/viewer tokens; they are ignored.
- Keep `TRUST_PROXY_HEADER=1`, `DATABASE_URL`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `HASH_SALT`, `PAYOUT_DETAILS_KEY`, and exact `ADMIN_ORIGIN` as required by the production checks.
- `api_requests` is created automatically during DB initialization. It stores request metadata only and is retained for 30 days.
- The separate owner panel polls `/api/admin/monitor` every 5 seconds. v1.0.6 adds owner-only Telegram and Resend email alerts. Configure the optional notification secrets above in the API project only. The application can notify about detected failures while it is running; a separate external uptime monitor must detect a total Vercel outage and send its own missed-check alert.

### Cloudflare Turnstile (optional, recommended)
1. Add the private `TURNSTILE_SECRET` to the public API Vercel project environment variables only.
2. Put the public site key (not the secret) in `public/turnstile-config.js` as `window.CHAOS_TURNSTILE_SITE_KEY`.
3. The game renders the Turnstile challenge during first player registration. The server requires Turnstile in Vercel production/preview and verifies success, the exact allowed hostname, and the `player_register` action.
4. The CSP generator allows only the exact `https://challenges.cloudflare.com` origin for script, frame, and connect directives; no wildcard is used. `csp.config.json` must keep `turnstileEnabled: true`, then run `npm run csp:check`.

## v1.0.6 security behavior
- API request telemetry is sampled/capped and retained for 30 days; audit/activity/health logs retain 365 days.
- Payout destination details are not included in the bulk withdrawals response. The owner must reveal each item individually; the view is audited and rate-limited.
- New withdrawals and referral reward approvals are paused in secure/production mode until server-side deterministic game replay verification is implemented. This is deliberate: elapsed time alone is not proof of solving.
- Critical alerts are awaited with bounded provider requests. Configure Telegram/Resend credentials in API environment variables only.
- Do not set `NODE_ENV=test` or `ALLOW_INSECURE_DEV=1` in Vercel production/preview. Vercel secure mode remains enabled based on `VERCEL_ENV`.