# PicCatchy event photo retention (V2)

## Policy
- Free: **6 hours**. Pro: **12 hours**. Studio: **24 hours**.
- The duration is fixed by plan (6/12/24 hours); the persisted days field retains backward compatibility (0.25, 0.5, 1). The clock starts at the first accepted original upload, not event creation or the event date. All timestamps are UTC milliseconds.
- The owner may apply the current plan to a draft or extend an ongoing event after an upgrade. Existing started events retain their original deadlines. Extensions are anchored to the original start, not the extension date. Active periods cannot be shortened; manual deletion remains available. Subscription expiry does not confiscate a previously approved period; a pending event is capped to the effective plan at its first accepted upload.
- Before expiry: in-app warnings (no email required) at the 3-hour and 1-hour thresholds (legacy multi-day events keep their longer warning thresholds). If the scheduler was unavailable, the next run issues the current most urgent warning, not obsolete ones. A new deadline supersedes old notices. The expiry and successful purge are also notified. Dashboard notifications are owner-scoped.
- At expiry: guests cannot match, use old tickets, open proofing or start ZIP downloads; uploads, indexing and opening the expired event again are blocked. Short-lived signed URLs/cache TTLs are bounded by the deadline. A completed download or already cached copy outside PicCatchy cannot be revoked.
- Cleanup deletes managed originals and thumbnail/web variants, face descriptors and proofing photo selections. Event history, guest counters and original camera/watch-folder files remain. Previously migrated laptop copies are intentionally preserved as backups. Manual deletion closes access immediately; large galleries queue physical deletion in durable batches and remove the event when cleanup completes.
- Existing events with photos but no retention record remain readable. An owner must explicitly select retention in Events before uploading additional photos. Enrollment starts a new full plan-limited grace period; no old event date is used to delete customer files. Existing empty events start on the first new upload.

## Job activation (code ready; hosted activation after deployment approval)
The deadline is enforced by the API even when no job is running. Physical deletion and warning delivery require a scheduled worker. Never use a production database for tests.

For a continuously running authorized laptop/server:
```powershell
$env:RETENTION_RUN_LOCAL = "1"
npm start
```
The local worker checks approximately once per minute. This also handles managed laptop-only files; the hosted worker cannot remove files on a photographer's laptop. Actual camera watch-folder originals are never deleted.

For a hosted deployment, configure a randomly generated secret of at least 16 characters as RETENTION_JOB_SECRET (or CRON_SECRET). Configure an authorized external scheduler to make an authenticated GET to /api/jobs/retention every 1–5 minutes, using Authorization: Bearer <secret>. Do not expose the secret to client code, query strings, logs or Git. No paid scheduler, cron plan or R2 bucket has been activated. A daily-only scheduler cannot provide the 1-hour reminder reliably.

### Hosted scheduler: cron-job.org (free external service)
1. After approving the code deployment, generate the secret in PowerShell: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))" | Set-Clipboard`. Paste it into Vercel Production environment variable RETENTION_JOB_SECRET. Never paste it into chat, Git, or a URL.
2. Deploy the approved PicCatchy code/env change. The status endpoint must exist before scheduling.
3. At https://cron-job.org/en/ create a job named PicCatchy Retention; URL https://blue-flame-rho.vercel.app/api/jobs/retention (replace with the actual production URL if different), method GET, every 5 minutes. Add the custom HTTP header Authorization with value Bearer followed by a space and the same secret. Enable failure notifications to the operator if desired. Do not include the secret in the job name or URL. This is an operational alert, not guest/photographer email.
4. Turn on the job only after the deployment and deletion policy are approved. The next invocation runs actual deletion for enrolled expired events.
5. Verify without performing cleanup: set the secret in the current PowerShell environment (e.g. $env:RETENTION_JOB_SECRET = (Get-Clipboard)), then run `npm run retention:status -- https://blue-flame-rho.vercel.app`. The protected status endpoint reports the last hosted/local run, whether it is stale, failures and pending event counts. A successful authorized status read does NOT trigger cleanup. The CLI exits 2 until the hosted job has a recent successful invocation.
6. Check scheduler execution history. Five-minute calls are approximately 288 requests per day and consume hosting/database quota. A free external scheduler is best-effort, not a guaranteed SLA. Pause the job if usage or persistent failures require investigation.

Never set a sub-daily cron in vercel.json on a Hobby plan; the supported deployment path here uses external HTTP scheduling.

In-app notifications are the selected policy. No sender, email API key, or external email service is needed. The bell updates on sign-in, once per minute and when the dashboard becomes visible. A photographer can see due notices even if the scheduler is late. This does not send alerts while the browser is closed. Email transport remains optional, disabled unless RETENTION_EMAIL_ENABLED=1 is explicitly set with both credentials; no email service is being activated.

Deletion persists a per-event lease, works in bounded batches, is idempotent, and retries failed bytes with bounded backoff. Access closes at the timestamp even if the worker is offline or storage deletion takes longer. Large cloud galleries can process up to 200 photos (800 exact original, staging and variant keys) per claim through S3 multi-object deletion, with individual deletion fallback for unsupported providers. A photo is removed from the catalog only after every managed key is confirmed deleted and local managed-copy cleanup completes. Other storage modes use 24-photo claims. Large galleries or unavailable storage can require multiple passes; monitor failed counts and oldest pending expiry. Hosted workers skip laptop-only copies and the laptop worker must run to remove them. The production catalog is still serialized via PostgreSQL; a dedicated normalized job table and workers are the next step if cleanup backlog grows substantially. Live provider compatibility and scheduler throughput must be measured before cloud activation.

## Cloudflare R2 readiness
Temporary PostgreSQL photo mode is retained; R2 is not required for retention. Existing entitlement-based R2 signing is kept. When R2 is authorized, configure private bucket access and an object lifecycle rule for the abandoned staging prefix (upload_), after an appropriate interval such as one day. Do not apply a broad rule to finalized originals: event-specific retention is managed by the API. Direct-upload URLs expire quickly; verified original IDs are separate from staging keys. Use a staging environment to check the R2 CORS, lifecycle and vendor operation timing before production activation.

## Verification
- npm run test:retention — fake-time first upload, strict Free cap, tenant isolation, reminders, mocked email retry/idempotency, expiry gates, failed delete retry, original-source safety, restart and legacy enrollment.
- npm run test:postgres-photos — real adapter against mock SQL, cross-instance guest delivery, expiry, variant and face purge, preserved migrated laptop backup.
- node test/storage-plan.test.js — mock R2 checks, all plan storage routes, 6/12/24-hour fixed durations, 1/4/15 active event limits, manual deletion and Studio 10,000-photo entitlement, object-store deletion failure/retry.
- npm run test:offline — broad isolated regression suite.
- npm run test:scale — synthetic 100 photographer / 1,000 guest workload, not a production capacity guarantee.

No database credentials, customer photos, deployed project, payment service or real email provider were changed by the implementation/tests.
