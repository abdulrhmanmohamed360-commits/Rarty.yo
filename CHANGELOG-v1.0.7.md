# CHAOS ROOM v1.0.7

- Fixed IPv4-mapped IPv6 normalization for fully expanded dotted-tail addresses (for example `0:0:0:0:0:ffff:192.0.2.1`) and fully expanded hexadecimal forms. These now map to the same IPv4 identity as compressed forms, preventing alternate spellings from creating separate rate-limit buckets.
- Added regression tests for both expanded forms.
- No gameplay, reward, withdrawal, UI, or admin-permission behavior was intentionally changed.

## Remaining release gates
- `package-lock.json` could not be generated in this environment because the npm registry was unreachable and the `pg` package metadata was not cached. Run `npm install --package-lock-only` in a network-enabled trusted environment, review the lockfile, then run `npm ci` and `npm audit --omit=dev`.
- PostgreSQL, Redis, live Vercel, load, and independent penetration tests remain outstanding.


## Admin console UI refresh (owner-only)
- Reworked the control-panel interface into a responsive dark command center with sidebar navigation, dashboard metric cards, monitoring panels, security operations, settings, and audit sections.
- Added a live operational alert strip and opt-in browser notifications for detected database/Redis failures and elevated HTTP error rates. Existing server-side owner alert delivery remains unchanged.
- Added an owner-only, CSRF-protected retention cleanup action. It invokes the existing bounded retention policy (operational history up to 365 days; API request history up to 30 days), requires an explicit confirmation phrase, and records the action in the audit trail. Audit history cannot be manually wiped from the panel.
- Preserved the existing in-memory admin session, TOTP, CSRF, and API behavior.
