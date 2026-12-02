# CHAOS ROOM v1.0.8

## Durable owner alert center
- Added persistent operational alerts in the database, independent from Telegram/email delivery.
- Added severity levels, first/last seen timestamps, occurrence counts, and new/acknowledged/closed states.
- Added owner-only API endpoints to list, acknowledge, and close alerts; every state change is recorded in the immutable-by-UI audit trail.
- Added alert coalescing by category to prevent repeated incidents from flooding the alert list.
- Added a responsive alert center to the control panel with status/severity filters and a live open-alert count.
- Added alert table to backups; retention removes only closed alerts after 365 days and never auto-deletes unresolved alerts.
- Kept owner bearer sessions, OTP, CSRF, and server-side secrets unchanged.
