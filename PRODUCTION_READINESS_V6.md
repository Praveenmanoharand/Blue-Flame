# PicCatchy Production Hardening V6

Local code changes only; no deployment, paid activation or customer-data access.

## Improvements
- Guest gallery API advertises the photographer's effective download quality; the frontend disables the original choice when compressed delivery is mandatory.
- Guest delivery revalidates event access, photo privacy and watermark/quality policy after async storage reads and immediately before delivery. ZIP preflight refreshes shared policy and rechecks it periodically during streaming; local checks continue per chunk. Photos already downloaded, cached, or covered by previously issued signed URLs cannot be recalled.
- Raw guest IP removed from the studio live-flow notification. Function counts use a null-prototype map.
- Retention job attempts bounded cleanup of only exact guest ticket keys older than nine hours (eight-hour maximum ticket validity plus allowance), using PostgreSQL time and a partial index. At most 1,000 rows per run, if budget remains. Cleanup failure is observable in the owner health alerts. The new SQL must be verified on staging before production.
- Photographer dashboard shows current-event indexing progress, auto-refreshes while visible, and protects against event-switch stale responses. Account deletion request status and withdrawal are available before owner review; no actual account deletion is automated.
- All-device dashboard session revocation increments session version. Camera tokens are intentionally unaffected; revoke them separately.
- Owner-only failed-index retry supports batches up to 50, requires a fresh authenticator code, skips active leases and ineligible events, and records an aggregate audit entry.

## Verified local tests
- PostgreSQL photo delivery and regression for privacy mutation during an asynchronous blob read, using fake SQL.
- PostgreSQL recovery, transaction rollback, ticket key and age cleanup filter using fake SQL, shared auth limits and heartbeat.
- Owner signed identity, TOTP, retry of seeded failed jobs, exclusion of leased/queued jobs and audit.
- Staff tenant isolation, export, deletion withdrawal, all-device sign-out with camera token remaining valid.
- Guest accessibility and translation controls (synthetic DOM), settings and session switching tests.
- Local retention and independent photo indexing worker tests (synthetic images).
- Security V3 tests (sessions, CSRF, sensitive paths, throttling).
- Complete offline suite was started but output collection was blocked by a tool review flagging potential unapproved external telemetry; it is not a verified full-suite pass. Investigate and isolate that telemetry before rerunning.

## Remaining gates
R2 staging and real 20–25 MB photos; real Android/iOS and low-light face-match false-positive/negative tests with consent; hosted worker and scheduler checks; production-like database restore, migration and concurrency; live Razorpay verification; external security review; privacy and deletion fulfillment workflow (including backups); controlled real pilot. No percentage or simulated workload should be treated as production capacity or a security certification.
