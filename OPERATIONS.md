# Operations: monitoring, backup, restore

## Monitoring (30 minutes to set up, free)
1. **Health endpoint (manual/staging verification for now):** set `CRON_SECRET` (32+ random characters) in Vercel only when you are ready to test `/api/maintenance/health`. It checks PostgreSQL and Redis and returns HTTP 503 if a dependency is unhealthy. External uptime monitoring must run outside Vercel. v1.0.6 supports owner-only Telegram and Resend email alerts for detected application/dependency events; configure their credentials only in the API project environment variables.
2. **Errors and attacks:** review protected Vercel function logs and the owner activity/security records. Do not configure the retired `ALERT_WEBHOOK_URL`; v1.0.6 ignores it. Configure `ALERT_TELEGRAM_BOT_TOKEN` + `ALERT_TELEGRAM_CHAT_ID` and/or `ALERT_EMAIL_API_KEY` + `ALERT_EMAIL_TO` + `ALERT_EMAIL_FROM` as described in `SETUP.md`.
3. **Logs:** Vercel > Project > Logs. The server prints one JSON line per notable event: `register_blocked` (why: bot / global / ip_limit), `progress_rejected` (too_fast / clock), `admin_login_failed`, `admin_locked`, `server_error`. Filter by the word `event`. A sudden rise of `register_blocked` or `progress_rejected` means someone is probing.
4. **Admin panel:** Overview includes page views/events and active block counts. The Activity feed records page views, registrations, referral visits, room completions, and successful withdrawal requests. Owner-only panels manage IP blocks and check PostgreSQL/Redis latency. Settings can pause maintenance, registrations, referrals, and withdrawals.
5. **Provider status:** review Vercel usage/error dashboards and the database provider dashboard manually. Detected dependency and security events can be delivered to the configured owner Telegram/email channels. A total Vercel outage must be detected by an independent uptime provider, because the application cannot send a message while it is unavailable.

## Backup
- **Primary:** turn on the database provider's automatic backups / point-in-time recovery (Neon: History retention; Supabase: daily backups on paid plans). Check that it is really on.
- **Independent copy (weekly, and before any change):**
  ```
  DATABASE_URL="postgres://..." BACKUP_PASSPHRASE="a long passphrase" node scripts/backup.js
  ```
  writes `backups/chaos-room-<time>.json.enc` and its integrity proof `<file>.sha256` (JSON: sha256, size, and an HMAC when `BACKUP_HMAC_KEY` is set). **Keep the two files together: a backup without its proof will not be restored.** It contains players, referrals, rooms, rewards, withdrawals (with payout details), settings and the audit log. Keep the passphrase somewhere safe, separate from the file. Store the copy outside Vercel (private drive). The `backups/` folder is in `.gitignore`: never commit it.
- Temporary tables (rate limits, active runs, sessions) are intentionally not backed up. v1.0.0 also includes IP block records, activity events, and health history in the data-table backup set; event and health rows are subject to retention cleanup.

## Restore
1. Create a new EMPTY database and set `DATABASE_URL` to it (the app creates the tables on first request; or run `node -e "require('./lib/db').db()"` once).
2. ```
   DATABASE_URL="postgres://NEW..." BACKUP_PASSPHRASE="..." node scripts/restore.js backups/<file> --confirm
   ```
   The script refuses to run if the proof file is missing/invalid, the checksum or size does not match, `BACKUP_HMAC_KEY` is set and the HMAC is missing or wrong, the passphrase is wrong, or any data table already has rows. Check a file first without touching anything: `node scripts/restore.js backups/<file> --verify-only`.
   Set `BACKUP_HMAC_KEY` (a long random value stored separately, e.g. in your password manager) both when backing up and when restoring; without it the checksum only detects damage, not deliberate rewriting of both files.
3. Point the Vercel variable `DATABASE_URL` to the new database and redeploy, then check `/api/health?deep=1` and the admin overview numbers.
4. **Do a restore drill once** on a throw-away database so you know it works before you need it.

## Incident checklist (suspected abuse)
1. Admin panel > Settings: set `referral_enabled` to 0 (stops new referrals/rewards immediately).
2. Raise `POW_BITS` (e.g. 20) and lower `acct_limit_day` / `reg_global_hour` if sign-ups are flooding.
3. Review `review` referrals and pending rewards; reject suspicious ones. Check the audit log.
4. Do not approve withdrawals until the review is finished (rewards locked by a request can be released by rejecting the withdrawal).


## v0.8.2 release gate
- Ads remain disabled. Do not restore the Adsterra script into the public game origin.
- Do not enable monetary rewards until a real PostgreSQL concurrency test has passed and an owner has reviewed the payout workflow.
- Production startup requires PostgreSQL and a 32+ character HASH_SALT. Admin login additionally requires a strong owner token, valid TOTP secret, and exact HTTPS ADMIN_ORIGIN.
- Production backup/restore requires BACKUP_PASSPHRASE (16+) and BACKUP_HMAC_KEY (32+). Keep these separate from the database and backup storage.
- Run `npm test`, `npm run csp:check`, and `npm run test:pg` against a disposable PostgreSQL database only. The PostgreSQL test script deletes its target test tables.


## Edge protection, request limits and cache (v0.8.5)

- Put the production hostname behind Cloudflare proxy (orange cloud). Enable the managed WAF rules and Bot Fight Mode where available. Keep the Vercel origin hostname private; use a Cloudflare-only origin allowlist/secret-header design where the hosting plan supports it. A public Vercel deployment URL can otherwise bypass Cloudflare edge rules.
- Add Cloudflare rate-limit rules for `/api/*` (start around 120 requests/minute per IP), `/api/admin/*` (lower, e.g. 30/minute per IP), and `/api/register` (e.g. 5/minute per IP). Tune after observing real traffic and account for shared mobile-carrier NAT. These are edge rules; Redis also enforces app-level token buckets.
- Enable Cloudflare managed WAF protections for common injection, protocol abuse and known malicious payloads. Do not create a broad rule that challenges or blocks all POST requests: gameplay and admin actions use POST.
- This API has no file-upload endpoint. Multipart, binary, image, audio and video request bodies are rejected. JSON bodies are limited to 16 KiB (CSP reports 8 KiB). If a future feature needs uploads, store them in isolated object storage, validate magic bytes and file signatures, scan with an AV service, generate server-side filenames, and never execute or serve uploaded content from the application origin.
- Configure Upstash Redis REST credentials as `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. Production fails closed if these are absent or Redis is unavailable. Redis holds distributed token buckets and short-lived caches: settings (30 seconds) and leaderboard (10 seconds). The leaderboard cache is invalidated after room progress or name changes; settings cache is invalidated after admin updates.
- Use the provider's pooled PostgreSQL connection URL in `DATABASE_URL`. The application pool is capped at 2 connections per warm function instance, connection establishment is bounded, and query/statement timeouts are set. Added indexes cover referral lookups, visit deduplication, room ranking, reward balances and withdrawal history.
- Never use Redis as the source of truth for balances, rewards, withdrawals, player identity or room progress. Those remain in PostgreSQL transactions. Cache is disposable and may be cleared at any time.


## CHAOS ROOM v1.0.0 operations notes
- IP addresses are not stored in the activity feed as raw values. The API stores salted network hashes; the admin panel shows a short fingerprint. IP blocking accepts an address entered by the owner (IPv4 exact match; IPv6 /48 grouping).
- The basic `/api/health` endpoint remains a minimal public liveness response. Use the `CRON_SECRET`-protected `/api/maintenance/health` for external dependency monitoring.
- The app can check its database and Redis dependencies, but Vercel CPU/memory, provider incidents, and a full deployment outage require provider dashboards and an independent monitor.
- Maintenance mode blocks public API gameplay routes but leaves authenticated admin routes available so the owner can disable maintenance.
