# CHAOS ROOM v2.0.0 — reward and referral groundwork

## Included in this branch

- Reuses the existing referral implementation: per-player referral codes, `?ref=` links, server-issued one-time visit proofs, deduplication, rate limits, and manual review for suspicious referrals.
- Persists the 20-distinct-room milestone in `player_milestones`. The milestone is created once per player and remains `pending_verification`.
- Exposes the milestone status through `GET /me`.
- Keeps a failed room-completion request retryable. The game no longer advances to the next room or exits the final screen until the server accepts the completion.
- Adds tests for one-time milestone creation and confirms that reaching 20 rooms does not create a payout.

## Important verification boundary

The current `/run/start` + `/progress` flow proves that a server-timed run lasted at least the configured minimum. It does **not** prove that the player solved the puzzle: the game simulation and movement are still client-side. The API therefore labels the milestone `verification_level: time_gate_only` and leaves it `pending_verification`.

A trustworthy automatic reward requires a server-authoritative or deterministic replay verifier that validates player inputs against the exact room map, collision rules, switches, hazards, moving obstacles, and chaos-state transitions. This branch does not claim that verifier is implemented.

## Payout safety

- The 20-room milestone never creates a reward row or changes a balance.
- Referral rewards remain subject to the existing owner review and reward settings.
- Do not enable withdrawals or pay any 20-room milestone until deterministic verification and abuse testing are complete.

## Release status

This is a development branch, not a production release. Run the complete test suite and review the diff before merging or deploying.
