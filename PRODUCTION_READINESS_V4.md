# PicCatchy production hardening V4 — local implementation and release gates

This update builds on the uncommitted V3 changes. No production deployment,
database migration, paid service, payment, or customer file deletion was performed.

## Local implementation

- Independent CPU indexing process using the existing bundled face-api models
  and Sharp for web-size and thumbnail JPEGs. The worker uses durable catalog
  leases, five attempts with bounded backoff, retention checks, and no overwrite
  of an already completed browser result. It skips inaccessible laptop-only
  originals; the existing browser indexing path remains supported. Studio has
  progress and event-scoped retry controls; owner health has aggregate counts,
  heartbeat and backlog alerts.
- Opt-in IndexedDB upload recovery: pending original files are saved under the
  studio ID on the current browser/device; acknowledged uploads are removed.
  Resume saved uploads and clear saved uploads are explicit controls. A private
  device is required; storage quota/eviction may prevent recovery. This retries
  a file from the beginning (not byte-level multipart continuation). Files
  locally saved by the browser are not deleted by the hosted retention job.
- Guest original/smaller JPEG quality choice respects the event's compression
  setting and watermark rules for direct and ZIP downloads. Compressed-only
  originals cannot be fetched by requesting original quality. If the required
  variant is not ready, the guest receives a retryable error rather than the
  original. JPEG file extensions are corrected for compressed variants.
- Event-specific original-byte totals and single/ZIP request counts. This is
  not measured network bandwidth or an object-store billing statement.
- Normalized staging schema with composite ownership foreign keys and event
  indexes, strict legacy snapshot validation, explicit staging-only import.
  This is not the production read/write cutover. All hot-path catalog mutation
  still serializes through the existing KV advisory lock.
- Streaming encrypted backup file envelope (AES-256-GCM, scrypt, random salt
  and IV) with authenticated restore and no overwrite. Test data only; no
  actual PostgreSQL dump or restore was performed.

## Worker activation (requires owner approval and a separate persistent host)

Run from a dedicated host with Node 20.9+, package dependencies installed,
bundled models available, and a shared database/storage configuration:

    $env:INDEX_WORKER_ENABLED = "1"
    node --env-file=.env scripts/index-worker.js

The example assumes the authorized host already has its private .env; never
commit it. The process refuses Vercel. It uses the existing application database
credential schema; dedicated least-privilege worker credentials and a fully
normalized job queue remain release gates. Monitor worker heartbeat in owner
System health. Multiple workers may contend on the current global catalog lock.
An enrolled expired event cannot be processed after its deadline. Never launch
the worker against production while testing.

## Safe staging migration and backup drill

Create an isolated PostgreSQL instance/database named piccatchy_stage_<name>.
Use a verified backup and restore into that empty database using authorized
PostgreSQL tools (not installed in this workspace); never point the staging
URL at production. Stop writes to that staging copy during migration. Supply
STAGING_DATABASE_URL through the local environment and set
ALLOW_CATALOG_STAGING_MIGRATION=1. Do not include credentials in command
history, screenshots, Git or logs. Then run:

    npm run catalog:stage
    npm run catalog:stage -- --apply

The first command is read-only. The second creates a new staging schema in a
transaction, checks row counts and refuses an existing schema. Neither changes
the legacy tables. Referential or descriptor mismatches stop the import.
The schema is a migration prototype, not yet wired to live application routes;
full row checksums, concurrent dual-write/cutover, rollback, RLS policy and
real staging database testing are still needed.

The backup envelope accepts a file (for example a pg_dump custom-format
archive from an isolated test DB). Supply a strong unique passphrase (at
least 24 characters) privately in PICCATCHY_BACKUP_PASSPHRASE, store it
separately in a secure password manager, and use a private restricted folder
with adequate space. The envelope is not a substitute for pg_dump, provider
backups, or filesystem access controls. The decrypt operation temporarily
writes an unverified plaintext file to the output folder, deletes it on
verification failure, and publishes a complete authenticated file only on
success. Windows ACLs should be verified separately.

    npm run backup:file -- encrypt staging.dump staging.dump.enc
    npm run backup:file -- decrypt staging.dump.enc staging-restored.dump

Verify the archive using pg_restore into a fresh isolated database, compare
catalog, blobs, faces, subscription and audit data, test application startup
against the restored database, and measure recovery time. Also verify external
object backups/deletion policy; a database dump alone cannot recover R2
originals. Do not test restores on the live database.

## Test results

- New worker: actual bundled CPU inference on generated blank JPEG, valid
  preview bytes, tenant scope, failure recovery and compressed single/ZIP
  delivery. No real face accuracy conclusion from this fixture.
- New normalization/backup: strict parsing, cross-event descriptor rejection,
  orphan detection, encrypted restore byte equality, wrong key/tamper failure,
  no overwrite.
- Regression: PostgreSQL recovery/rollback, PostgreSQL cross-instance photo
  delivery and retention, retention policy, owner portal, security, billing
  including watermark and >300 pagination, settings UI, site and mobile
  syntax/controller checks passed. Fontconfig emitted cache warnings on
  watermark tests; assertions passed.
- Simulated scale benchmark: 10,000 photos, 20,000 synthetic descriptors,
  100 concurrent studio reads and 1,000 guest searches, mock SQL/R2.

| Workload | p95 |
|---|---:|
| 1,000 guest match requests | 457 ms |
| 100 studio reads | 347 ms |
| 1,000 ticketed 32 KiB thumbnail deliveries | 353 ms |
| 100 serialized catalog writes | 8,057 ms |

All requests succeeded in this isolated benchmark. These results are not real
hosted concurrency, face accuracy, original-size transfer or worker throughput.
The 8-second write bottleneck remains a production launch blocker.

## Still to complete before full commercial launch

1. Real staging PostgreSQL dump/restore, normalized migration and tested
   production read/write cutover; measure concurrent catalog write latency.
2. Approved independent worker host; validate real consenting images, many
   small faces, low light, multi-worker leases, process crashes and queue
   throughput on production-like compute. Worker host is not provisioned.
3. Private R2 configuration; direct signed 20–25 MB originals; real failure,
   CORS, retention and egress testing; temporary PostgreSQL limit unchanged.
4. Staff permission model and UI, personal data export/deletion workflows,
   true camera heartbeat/disconnection monitoring, branding and onboarding.
5. Real Android/iOS, slow networks and accessibility verification; full Tamil
   copy review; IndexedDB real-browser quota/restart/account-switch tests.
6. Provider-side Razorpay live reconciliation, settlements/refunds/renewals;
   no live charges. Owner durable global service alerts/traffic monitoring,
   extended audit retention, retry controls and business reports.
7. Distributed guest rate-limit production-like capacity test before activation;
   retention scheduler protected status/history recheck; fresh dependency audit,
   privacy/consent/legal-policy review and independent security assessment.
8. Preview deployment and controlled pilot; approval before Git push/deploy,
   database migrations or paid services.
