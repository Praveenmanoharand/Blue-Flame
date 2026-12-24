# PicCatchy Scalability V2

## Scope and compatibility

This is an incremental upgrade, not a replacement of the existing catalog format. The UI, studio accounts, billing entitlements, event links, camera flows, face thresholds and temporary PostgreSQL photo mode are retained. No production database, R2 bucket, environment file or deployment was modified by this work.

* PostgreSQL: coalesced metadata refresh, version-checked writes under the existing advisory lock, no reload of unchanged binary faces, batched guest counters and ticket writes (acknowledged only after SQL succeeds), batched blob availability checks, in-flight-only blob/ticket read sharing, bounded ticket cache and independent uploader-use counters.
* Matching: event photo index and per-event face index updates; exact 128-component distance and existing thresholds are unchanged. Existing privacy, blocked-photo, event-token and ticket checks run on every request; no cross-guest match cache.
* Background ingest: a single owner-scoped pending poll with round-robin selection, at most 12 jobs per tick and two concurrent browser preparation tasks; face inference remains serialized. Pending metadata survives restarts; this is still a browser-driven processor, not a separate hosted worker. Camera uploader backs off with jitter and respects Retry-After; the downloadable uploader ZIP has been rebuilt.
* Object storage: signed staging PUT, streamed SHA-256/size/MIME verification, conditional ETag copy to the final key, and short-lived download links. Optional signed previews are off by default. URLs are bearer capabilities; keep R2 private, and configure only your application origins in CORS. Existing in-flight direct upload tickets must be restarted after the upgrade. Stage lifecycle cleanup is required for abandoned or replayed staging objects.
* ZIP: bounded metadata preflight; one opened object/file at a time, true-size checks, closure of each stream, and disconnect-aware backpressure. The 256 MiB archive ceiling and two active ZIPs per instance remain. ZIPs are still produced by the backend, not stored as background jobs.

## Reproduce the benchmark safely

```
npm run test:offline
npm run test:scale
```

`test:scale` uses the actual production request handler, pgkv implementation, signed session/ticket validation, event matching and object-store adapter, but all network dependencies are simulated. No local/production database URL or live R2 credentials are read. The fixture contains 100 distinct studios/events, 10,000 photo records and 20,000 synthetic face descriptors. SQL has an eight-client simulated pool with 3 ms delay per query; mocked R2 adds 5 ms latency and 32 KiB thumbnails. Authentication sessions are pre-seeded, not login floods. The 1,000 guests share one simulated IP and explicitly use `GUEST_MATCH_IP_PER_MIN=1500`. Default production rate limits remain unchanged.

Example successful run on the development machine:

| Workload | Passed | Wall time | p95 per request |
| --- | ---: | ---: | ---: |
| Concurrent face matches alongside studio reads | 1,000/1,000 | 475 ms | 432 ms |
| Studio dashboard reads in the same burst | 100/100 | 476 ms mixed burst | 318 ms |
| Thumbnail responses | 1,000/1,000 | 338 ms | 321 ms |
| Concurrent studio catalog writes (separate burst) | 100/100 | 8,700 ms | 8,395 ms |

The mixed read/search burst used 116 simulated SQL operations including initial setup, compared with 2,108 in a pre-batching development run. Only one catalog read and one face catalog read were required across the measured test including the 100 writes. Cross-studio and cross-ticket access were rejected. These timings are **not a live Vercel/Supabase/R2 capacity guarantee**. Actual client-side selfie inference, WAN transfer, provider throttling, concurrent upload throughput, cold starts, and real SQL execution are not represented.

## Configuration and deployment (only after approval)

1. Keep `PHOTO_STORAGE=postgres` and the existing DATABASE_URL on both servers initially. The temporary logical photo byte budget remains 100 MiB, with 4.2 MB max per blob. The new uploader-usage table is created on normal PostgreSQL initialization; existing catalog, face, and guest ticket data formats remain unchanged. Take a backup before deploying.
2. For later R2 use, configure the private bucket and matching `S3_*` variables on both servers, CORS for the actual admin/guest origins, a lifecycle rule on the staging prefix, and then explicitly set `PHOTO_STORAGE=auto`. Ordinary free-tier local storage and paid plan R2 routing stay the same. Keep historical PostgreSQL images until a separate verified migration is complete.
3. Keep `PG_POOL_MAX=8` unless the database/pooler connection budget allows more. Each server instance can have its own pool. Tune `GUEST_MATCH_IP_PER_MIN` only for known shared-IP venues (default 400; max 3,000), and use provider/WAF abuse controls before opening to large public traffic. Request limits remain per process, not distributed.
4. `R2_VERIFY_CONCURRENCY` defaults to 4 per instance; normal uploads remain capped at 6 per instance, and ZIPs at 2. Clients must retry overload responses. `R2_DIRECT_PREVIEWS=1` is optional after verifying private-bucket CORS and existing thumbnail/web objects.
5. In a dedicated staging deployment, test mixed guest searches, downloads, real camera uploads and concurrent studio mutations at 100, 250, 500, then 1,000 guests. Track p95, errors (including 429/503), PG connections, memory, object operation counts, and network egress. Do not stress a live event or customer gallery.

## Remaining production bottlenecks

100 admin writes passed but remain substantially slower than reads. Catalog mutations still serialize under the shared advisory lock and rewrite one JSON catalog; large face-index updates still rewrite the binary face file. This prevents lost writes but is not sufficient for high sustained upload throughput across hundreds of studios. Guest refresh waits for pending mutations on the same instance. For the next scale phase, migrate to relational, tenant-scoped event/photo/face tables, indexed event-specific reads and writes, and independently partitioned mutations using an audited dual-write/backfill migration. Add an expiry/retention job for stored guest tickets and staging objects, a truly durable background job queue for preview/index/ZIP jobs, and distributed rate limits before claiming 10,000+ active guests. Keep the existing storage mode as rollback until the migration and live load test pass.
