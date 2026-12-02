# Testing — CHAOS ROOM v1.0.0

## Automatic tests
Run before every deploy:

```bash
npm test
npm run csp:check
```

The local suite uses in-memory SQLite and does not require a live database. v1.0.0 contains 154 tests across 18 files, including IP block enforcement, privacy-minimized activity events, maintenance/registration/withdrawal switches, DB/Redis health endpoints, authentication, rewards, backups, CSP and gameplay regressions. During release verification the files were run individually; a single aggregate run exceeded the available execution window.

## PostgreSQL integration test
Use a disposable, empty PostgreSQL database only:

```bash
TEST_DATABASE_URL="postgres://..." npm run test:pg
```

The test runner wipes project tables. Never point `TEST_DATABASE_URL` at production. This test is required before claiming the PostgreSQL locking and concurrency paths are verified.

## Manual device checks
Test on Chrome Android, Safari iOS, and desktop Chrome/Firefox:

| Check | Result |
|---|---|
| Menu, room list and settings fit portrait and landscape screens | |
| Joystick and ACT button do not overlap the HUD | |
| Rooms can be started, paused, resumed, completed and retried | |
| Room unlocks and local progress persist after reload | |
| Share & Earn screen, referral link and visit statistics display correctly | |
| Leaderboard name submission and server-timed entries work | |
| Admin panel login, roles, audit log and settings work | |
| Owner can block/unblock a test IP and the API enforces it | |
| Activity feed receives page views and selected game/account events | |
| Owner health check shows PostgreSQL/Redis status and recent latency | |
| Maintenance/registration/withdrawal switches are enforced server-side | |
| Ads remain disabled and no third-party ad script is requested | |
| CSP does not block first-party game or control-panel assets | |

## Referral and reward safety
Referral visits and the review/rejection queue can be tested. In production, qualifying a referral to create a monetary reward intentionally returns `verification_unavailable` until a deterministic server-side puzzle verifier exists. Do not attempt to bypass this gate or manually write reward rows.

## Security smoke test
Replace `YOUR-SITE` with the staging domain:

```bash
curl -i https://YOUR-SITE/
curl -s -X POST https://YOUR-SITE/api/progress -H 'content-type: application/json' -d '{"room":1,"timeMs":50000}'
curl -s -X POST https://YOUR-SITE/api/register -d '{}'
curl -s https://YOUR-SITE/api/admin/overview
```

Confirm the home page returns the expected security headers, unauthenticated API calls are rejected, and admin endpoints require a session. Do not run flood tests against production.

## Backup drill
Create a backup and verify it without restoring:

```bash
node scripts/backup.js
node scripts/restore.js backups/<file> --verify-only
```

Perform an actual restore only into a disposable database.

Release: CHAOS ROOM v1.0.0
Test command: npm test
