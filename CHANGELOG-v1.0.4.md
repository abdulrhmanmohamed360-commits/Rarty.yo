# CHAOS ROOM v1.0.4

## Security changes
- Reduced database exhaustion risk: sampled API telemetry, hard daily telemetry cap, daily cap on actual referral visit rows, and 30-day retention for API telemetry (365 days remains for audit/activity/health records).
- Awaited bounded alert delivery at critical event sites; Redis-backed shared throttling when configured.
- Enforced Turnstile in secure/production runtime, including success, hostname allow-list, and `player_register` action verification.
- Prevented referral qualification and reward creation in secure/production runtime until deterministic server-side game replay verification is available.
- Changed withdrawal queue to return metadata only. Payout details are revealed individually, rate-limited, and audited; payment confirmation includes amount and destination.
- Made Vercel production/preview runtime remain in secure mode regardless of `ALLOW_INSECURE_DEV` or a mis-set `NODE_ENV`.
- Aligned player credential expiry with the 30-day cookie age.
- Corrected reported runtime version to 1.0.4.

## Remaining release blockers
- No package-lock.json; npm ci and npm audit could not be completed without npm registry access.
- PostgreSQL/Redis integration and Vercel deployment tests not run.
- Deterministic server-side puzzle replay verifier not implemented; leaderboard remains time-based and can be spoofed. Monetary referral qualification is disabled in production as a mitigation.
- No account recovery workflow.
- No independent penetration test or production load test.
