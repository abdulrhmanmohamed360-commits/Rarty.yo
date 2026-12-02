# CHAOS ROOM v1.0.7 — Patch security review

## Patch applied
The IP canonicalizer now converts IPv4 dotted tails to hexadecimal groups before IPv6 expansion and recognizes the IPv4-mapped prefix (`0000:0000:0000:0000:0000:ffff`). Both compressed and fully expanded mapped forms resolve to the same dotted IPv4 address. This closes an alternate textual representation that could otherwise split rate-limit identity buckets.

## Tests
- Regression tests cover compressed dotted IPv4-mapped, compressed hexadecimal mapped, fully expanded dotted mapped, and fully expanded hexadecimal mapped forms.
- The complete Node test suite and CSP consistency check are run for this patch; see the release test summary accompanying this ZIP.

## Not resolved / not claimed
- `package-lock.json` is absent. Attempting to create it offline failed because `pg` metadata is not cached; a network-enabled npm install attempt timed out. Therefore dependency pinning, `npm ci`, and `npm audit` are NOT verified.
- PostgreSQL integration, real Redis integration, live Vercel configuration, load testing, and independent penetration testing have not been performed.
- Proof-of-work remains a throttling cost, not a bot-proof guarantee. Server-timed room completion still cannot prove the puzzle was solved; rewards and withdrawals must remain disabled in production until deterministic server-side replay verification exists.
- IPv6 `/48` bucketing can group multiple subscribers and may cause false-positive shared limits; monitor before changing policy.

## Release decision
This is a narrow patch for IPv4-mapped IPv6 normalization. It is not a production security certification and does not close the release gates above.
