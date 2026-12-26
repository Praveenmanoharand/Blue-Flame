# PicCatchy Scalability V7 — local implementation and verification

No deployment, real database migration, customer-data access, R2 activation, or paid service configuration was performed.

## Changes
- Bounded validate-then-apply metadata and face-index transaction lanes (32 operations per batch by default). Event creation/edit, photo moderation and face indexing preserve tenant/session checks within the transaction. Invalid plans are skipped without editing; unexpected apply/SQL failures roll back, with acknowledgement only after commit. Face catalog is rebuilt once per face batch. Set CATALOG_BATCH_WRITES=0 for the individual-write fallback.
- PostgreSQL-only photo upload batching (up to eight operations). Photo bytes and catalog commit together. Pre-write quota rejections are isolated; unexpected storage failure rolls back the affected batch and returns a retryable 503. Default per-instance raw upload admission is 16 for PostgreSQL and 6 otherwise; existing uploader retry/backoff remains, with original files retained. The 100 MiB shared temporary storage and 4.2 MB per-photo limits are intentionally unchanged.
- Reuse the storage quota total only within a locked transaction, with correct replacement/deletion handling. No cached quota across instances or transactions.
- Single MVCC catalog delta query reads changed metadata and face bytes together, without transferring unchanged snapshots. Initialization/migration writes are revalidated under the advisory lock. Bounded SQL admission, smaller default hosted pool, single-drain batching, deduplicated guest-count and cold ticket reads, bounded presence and ticket-cache memory.
- Optional shared guest rate limiting batches atomic per-key counters in deterministic lock order. Requests crossing a rate-window boundary are conservatively rejected rather than admitted into an uncounted new window. Password/owner/auth limits retain the existing individual atomic path. No raw IPs or keys exposed.
- Event QR token lookup index rejects ambiguous/revoked tokens and invalidates on rotation; guest matching only constructs result metadata for qualifying, currently public event photos. Sliding-window in-process limit uses a cursor rather than copying all hits; per-studio indexing progress scans only scoped event groups.
- Request bodies reserve actual/declared bytes with a bounded reader count and enforce the actual byte limit; face requests capped at 512 KiB, sufficient for 60 x 128 numeric descriptors.
- Index worker claims up to eight jobs atomically with event fairness and lease checks. CPU inference stays sequential per worker; independent authorized worker processes can share the catalog. No hosted worker was activated.
- Owner-only health diagnostics show per-instance pool/queue limits, transaction batches, operations, and upload limits. These are not global concurrent-user estimates.
- Staging normalizer rejects inconsistent owner relationships and bulk-inserts up to 500 rows at a time in the existing isolated staging schema. No production normalized-table cutover.

## Measured isolated API benchmark
The benchmark uses the production handler and pgkv code, offline HTTP transport, a simulated eight-client SQL pool with per-query delay, synthetic face descriptors and mocked object-store responses. It does NOT contact Supabase, Vercel, R2, live users, or real photo files.

| Metric (100 studios + 1000 guests, 10k photos/20k descriptors) | V6 baseline | V7 batching, shared guest limit enabled |
| --- | ---: | ---: |
| Catalog write p95 | 8,528 ms | 324 ms |
| Catalog transactions for 100 edits | 100 | 4 |
| Guest search p95 | 419 ms (shared limiter off) | 245 ms (shared limiter on) |
| Studio dashboard read p95 | 308 ms | 96 ms |
| Thumbnail fetch p95 | 327 ms | 340 ms |
| Shared limiter test before grouped counters (within V7) | 2,114 ms / 1,023 SQL operations | 245 ms / 25 SQL operations |

Larger workload with shared guest limiter enabled: 500 studio reads and 3,000 guest searches together, 50,000 photo records and 100,000 synthetic descriptors. All successful. Guest search p95 579 ms; dashboard read p95 194 ms; simulated 32 KiB thumbnail fetch p95 1,164 ms; 500 catalog edits p95 2,089 ms and 16 transactions. Peak simulated pool use 3/8; peak measured process RSS in the benchmark 791 MiB. These are distinct workload phases, not proof of 500 simultaneous original-photo uploads or 3,000 sustained ZIP downloads.

Temporary PostgreSQL upload fixture: 100 small synthetic JPEGs to one event all accepted after 264 immediate 503 backpressure retry responses; 13 catalog commits; 151 ms measured in fake SQL with immediate retries (not live network speed). 100 face index submissions also passed. Injected blob/database failures rolled back, quota replacement/deletion tests passed.

## Verification commands (isolated fixtures only)
- node test/scalability-queue.test.js
- node test/postgres-recovery.test.js
- node test/postgres-photos.test.js
- node test/scalability-load.test.js
- In PowerShell: $env:SCALE_STUDIOS='500'; $env:SCALE_GUESTS='3000'; $env:SCALE_PHOTOS='100'; $env:SCALE_DISTRIBUTED='1'; node test/scalability-load.test.js
- node test/api.test.js --offline (24 checks)
- node test/retention.test.js
- node test/storage-plan.test.js
- node test/settings-isolation.test.js
- node test/super-admin.test.js
- node test/team-privacy-camera.test.js
- node test/guest-accessibility.test.js
- node test/index-worker.test.js
- node test/security-v3.test.js
- node test/catalog-backup.test.js

The complete npm offline suite was not rerun because of the prior external telemetry review block; individual tests above were run directly.

## Remaining deployment gates
- The live system still uses a shared legacy catalog snapshot and advisory lock; batching greatly reduces writes but cannot eliminate full-snapshot memory/work as the catalog grows. Run the bulk staging migration against a separately restored, authorized PostgreSQL staging DB and verify query plans, backup/restore, connection limits, consistency and a guarded cutover before moving real data to normalized tables.
- No local real PostgreSQL executable/service was available. New SQL is exercised through the fake transport, not certified on actual Supabase/PostgreSQL. Run real staging load tests (including distributed limits, cross-instance access, 20–25 MB originals through R2, slow networks, ZIPs and uploads) before claiming production capacity.
- Keep current temporary quota and existing subscription/retention policies; R2 integration/activation awaits approval. Verify hosted index worker/scheduler, production monitoring and payment workflow as previously documented. Never deploy, change production environment variables, or activate paid services without approval.
