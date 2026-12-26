# PicCatchy production hardening — verification and release gates

This change is local only. No deployment, production database mutation,
provider activation or customer-file deletion occurred during testing.

## Implemented

- Match tickets cover the complete result set. Guests fetch 48 results at a
  time, with a maximum of 300 per API page. Private/blocked photos are checked
  again on every page and download. Existing clients retain the initial
  300-photo response size.
- Guest download batches target 48 MiB, at most 80 photos (8 when watermarked).
  A failed batch is retried, and the next part is explicitly initiated by the
  guest to avoid browser multi-download blocking. ZIP completion is checked.
- Watermarks are rendered into actual JPEG pixels, including ZIP and proof
  previews. A bounded short-lived preview cache avoids repeated transforms.
  Processing failure never silently serves the unmarked original. Studio
  original backups retain their original bytes.
- Guest thumbnail retries, reconnect feedback, low-light detection fallback,
  and Tamil core journey translations. Language coverage of static legal,
  consent and service messages still needs review.
- Studio account/event request guards, transient raw upload retries, per-file
  retry controls, bulk management, original backup parts, storage usage and
  camera-token status refresh. Browser indexing is retried from durable
  pending-photo metadata; it still needs a running browser.
- Owner support inbox, report export, audit redaction and access isolation
  regression tests. Distributed guest matching rate limiting is configurable
  with GUEST_DISTRIBUTED_LIMITS=1; enable only after staging write-capacity tests.

## Verified isolated benchmark

Mock PostgreSQL (8 clients, simulated SQL latency) and mock R2:
10,000 photos, 20,000 synthetic face descriptors, 100 studios.

| Workload | Requests | p95 |
| --- | ---: | ---: |
| Guest searches during studio reads | 1000 | 377 ms |
| Studio dashboard reads | 100 | 282 ms |
| Ticket-authorized 32 KiB thumbnails | 1000 | 307 ms |
| Concurrent catalog writes | 100 | 7899 ms |

All benchmark requests succeeded and the test verified cross-tenant and
cross-ticket denial. These are synthetic handler timings, not real production
latency or face recognition accuracy. Watermarked image throughput was not
included in the load benchmark. The legacy serialized catalog remains a write
bottleneck.

## Required before commercial launch

1. Deploy a preview build and verify sharp native dependency support, correct
   font rendering, browser feedback and memory limits. Sharp requires Node
   20.9+; choose a supported Vercel Node runtime. Test real Android and iOS,
   slow connections, low-light selfies and actual camera uploads.
2. Configure authorized private R2 storage and staging CORS/lifecycle rules.
   Verify direct signed uploads, correct retention and cross-instance delivery.
   Do not activate payment or change storage routing without owner approval.
   The temporary PostgreSQL pool is still limited to 100 MiB.
3. Design, backfill and validate normalized event/photo/face tables in an
   isolated staging copy. Compare counts and checksums, test concurrent writes,
   rollback and restore, then approve a controlled cutover. No catalog schema
   migration is included in this change.
4. Introduce an independently hosted indexing worker with narrowly scoped
   credentials, durable leases, retries and backpressure; implement studio
   staff roles and permissions before exposing multi-operator accounts.
5. Verify live payment reconciliation, webhook failures, renewal and
   cancellation in a sanctioned Razorpay environment. Current tests mock
   payment responses; they do not certify live settlement.
6. Add external monitoring and durable unbounded/retention-governed audit
   storage. The existing persistent owner audit is capped at 500 records.
   Recheck hosted retention scheduler history and run an actual isolated
   PostgreSQL backup restore before production launch.

Current regressions were run on isolated files and mocked services. The
combined offline run's second result could not be retrieved because the
environment flagged a telemetry risk; targeted Node tests were run separately.
