# CHAOS ROOM v1.0.6

## Security hardening
- Canonicalize IPv6 addresses, including expanded/compressed forms and IPv4-mapped forms, before applying network identity controls. IPv6 network buckets now use /48 to reduce evasion by rotating delegated /64 prefixes inside one /48.
- Exclude implausibly-fast room records in the leaderboard SQL query before ordering and applying the 1000-row candidate cap. Suspicious accounts can no longer crowd legitimate candidates out of the pre-filter window.
- Updated active setup/security documentation and runtime/package version to 1.0.6.

## Regression coverage
- IPv6 tests cover canonical compressed/expanded forms, IPv4-mapped forms, and /48 grouping.
- Operations test confirms an IPv6 block applies across a different /64 inside the same /48.
- Leaderboard test guards that SQL suspicious-record exclusion occurs before LIMIT 1000.

## Remaining release gates
- No package-lock.json; dependency lock and `npm audit` are still outstanding.
- PostgreSQL/Redis live integration, Vercel deployment checks, external load testing, and independent penetration testing were not performed.
- Deterministic server-side game replay verification is not implemented. Rewards and withdrawals remain disabled in secure production mode.
- /48 grouping is a deliberate anti-evasion tradeoff and may group multiple subscribers sharing a delegated /48; monitor false positives.
- Proof-of-work remains a low-cost abuse friction, not a defense against distributed or GPU-backed attacks. External rate limiting/WAF and monitoring remain recommended.
