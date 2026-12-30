# PicCatchy Owner Control Center

The new `/super-admin` portal is separate from `/admin`. Owner access is disabled unless explicitly configured. No photographer role, password, uploader token or legacy admin key grants owner privileges. Hosted owner access requires working PostgreSQL and an authorized Google Firebase UID. No new paid API is required.

## Setup (after reviewing and approving deployment)
1. In Firebase Authentication > Users, locate the existing Google account you personally control. Copy its exact UID (not email or PicCatchy studio ID). Add it to Vercel Production `SUPER_ADMIN_FIREBASE_UID`. Never use another person's UID. Existing Firebase config must enable Google.
2. Generate a fresh 160-bit TOTP secret privately on your laptop in the repo: `node -e "console.log(require('./owner-control').encodeBase32(require('crypto').randomBytes(20)))" | Set-Clipboard`. Paste into your authenticator's manual setup (time-based, 6 digits, 30-second period; label PicCatchy Owner). Paste the **same** secret into Vercel Production `SUPER_ADMIN_TOTP_SECRET`. Do not put it in chat, screenshots, repository, logs, URLs or client code. Store a secure offline recovery copy; there is no weak recovery bypass. Clear clipboard when finished.
3. Set `SUPER_ADMIN_ENABLED=1`, optionally `SUPER_ADMIN_SESSION_EPOCH=1`. Confirm production DB is configured and TLS works. Redeploy only after approval. Open `/super-admin` and sign in with your authorized Google account, then the fresh authenticator code. A second privileged operation in the same 30-second interval needs the next code. The session expires in 30 minutes; sign out when finished.
4. Change `SUPER_ADMIN_SESSION_EPOCH` and redeploy to invalidate all owner sessions, or disable owner access. Rotate the TOTP secret if compromised (update authenticator and Vercel together). Never share the code. For local development, set these variables only in a private local environment and use localhost with an isolated data directory.

## Scope and metric integrity
- The overview, photographer list, event counts, original photo bytes, remaining storage, plan mix and scheduler state use actual catalog/adapter data. All private responses are no-store. Email masked; no guest tokens, private URLs, face descriptors, images, hashes or API credentials returned. The owner may see studio metadata only. No delete-gallery, raw data export, impersonation or plan override controls.
- Gross recorded charges are from verified Razorpay `subscription.charged` events with captured INR payment amounts and a known subscription; payment IDs deduplicate. Prior transactions, missed events, refunds, fees, net revenue, settlement, MRR and ARR are NOT reconciled yet. The UI labels coverage; no invented values. Existing plan logic unchanged. Counts are for retained events, not unique guest attendance or global concurrency.
- Status changes require a fresh TOTP and enumerated reason. Suspension increments the photographer session version and prevents new regular studio access and uploader authentication; existing guest links and already-authorized/in-flight operations may continue until they expire. Restoring allows previously valid scoped camera tokens to resume. No photos are deleted and subscription state does not change. Owner's authorized Google UID and environment admin account are protected.
- Announcements are capped to 100 active, targeted by current plan, delivered through the existing notification bell; read status is per studio. Support requests are studio-authenticated, tenant-scoped and rate-limited; owner replies appear in the studio Support page and notification bell. Ticket bodies never enter the audit log. Support stores text only, caps threads, and does not accept uploads. Audit stores the last 500 privileged actions; UI shows the latest 100 without secrets or ticket content. Health reports the current request database result, configured providers, scheduler observation and per-instance counters; it does not claim global uptime or production capacity. No raw logs are exposed. Optional Vercel deployment status needs a server-only read token and project ID; without them it is marked not configured.
- The current catalog is PostgreSQL KV rather than normalized event/analytics tables; owner actions are rare but lock the catalog transaction. This is an initial implementation. At high volume move admin summaries, audit and billing ledger into indexed dedicated tables and reconcile provider reports. Do not blindly increase polling frequency. Paid services and deployment remain subject to owner approval.

## Owner support inbox and deployment health

Studio users can open support requests from Dashboard → Help & Support. Their tickets are visible only to their own studio and the owner console. Owner replies require a fresh authenticator code, create a privacy-safe audit entry and appear in the studio notification bell. Support is in-app; this implementation sends no email.

Usage Trends uses the existing 7/30/90 day UTC filter. New studios, events, accepted photos and consent-based guest page views are aggregate counts; guest page views are not unique people. Existing opt-in analytics retention remains 30 days.

To enable the optional latest production deployment check, set `VERCEL_ACCESS_TOKEN` (read-only, project-scoped), `VERCEL_PROJECT_ID`, and optionally `VERCEL_TEAM_ID` as server-side Vercel environment variables, then redeploy. Never place the access token in client variables or Git. No Vercel API request is made unless token and project ID are both configured. The console reports only status and timestamp.

## Verification
`npm run test:owner` uses synthetic Firebase tokens, temporary local files, and no real customer data, provider requests or production database. `npm run test:offline` runs existing regressions. Physical authenticator sign-in against real Google, hosted environment, Vercel API credentials and production load need owner setup and approval. This first health view reports the runtime instance and latest scheduler execution; it is not a multi-region monitoring service.

## Recommended origin separation
For stronger browser-level isolation, configure a dedicated HTTPS alias/hostname on the same deployment and set `SUPER_ADMIN_EXCLUSIVE_HOST` to the exact hostname (without scheme or slash). Authorize that hostname in Firebase Authentication. With this option active, owner pages/APIs are served only on that hostname and all photographer/guest paths are denied there; the regular PicCatchy hostname cannot reach owner endpoints. Do not set this to your existing public hostname or it will intentionally block normal PicCatchy pages there. This optional infrastructure setup has not been activated or verified against Vercel. Without it, the owner portal shares the public site's browser origin: keep owner sessions short and do not use the photographer portal in the same browser session. The aggregate revenue CSV export is audited and excludes payment identifiers and customer information.
## Cost monitoring

The Storage and Revenue sections show the configured provider pricing model (Tigris Standard when S3_ENDPOINT is t3.storage.dev; otherwise the R2 planning benchmark) original-photo monthly
run-rate estimate and the hypothetical estimate if existing PostgreSQL originals
move to that object-store pricing model. The Photographers table shows both estimates per studio, including
cost share against its current plan's monthly list-price equivalent (annual
plans are divided by 12; Free and plan overrides have no paid benchmark).
An alert flags object-store estimates at or above 50% of that benchmark, or
unpriced accounts with object-store originals. Optional server configuration:
`OWNER_R2_USD_PER_GB_MONTH` (default 0.0185), `OWNER_COST_INR_PER_USD` (default 90),
and `OWNER_R2_MONTHLY_BUDGET_INR` (no default threshold). These are assumptions,
not live rates or invoices; changing them does not change subscriptions.

Estimates use current original catalog bytes, including expired originals still
awaiting physical cleanup. Local and unknown-provider originals are excluded
from the cloud forecast. S3-compatible originals are modeled using configured endpoint pricing, not billed-provider rates. Variants, orphan objects, temporary ZIPs,
request charges, free allowances, taxes, actual PostgreSQL charges and all
other operating expenses are not measured. Historical daily storage, actual
invoices and net profit are not available. Existing captured charge reporting
is independent. No storage provider is activated, no payment is initiated,
and no customer photo or credentials are returned by this monitoring feature.

### Tigris and billing monitoring
- Tigris Standard rate defaults to USD 0.020/GB-month (OWNER_TIGRIS_USD_PER_GB_MONTH); published free allowance: 5 GB-month, 10,000 Class A and 100,000 Class B requests, zero egress fees. Catalog size is a point-in-time comparison only, not provider byte-month usage or remaining allowance. Actual request counts, invoice and account-wide storage must be checked in the provider console. No provider API calls are made by routine monitoring. The generic optional OWNER_STORAGE_MONTHLY_BUDGET_INR overrides the legacy R2 budget setting; it is an alert, not a spending cap.
- New charge ledger entries are tagged with the configured Razorpay key mode. Revenue and CSV totals exclude test and older untagged charges, which are displayed separately; provider reconciliation is still required. Existing ledger rows are not rewritten or deleted.
- Owner health shows quota rollout readiness as configuration only, not evidence of an actual paid transaction. Background refresh failures preserve the last successful snapshot and mark it stale.

### Redesigned command map
- The supplied standalone design is retained locally in `design-source/super-dashboard.html` and excluded from Git and deployment. Its preview fetch override is never used by the application.
- `/super-admin` and `/super-dashboard.html` serve the same protected owner interface. Google identity, fresh TOTP, secure sessions, and server-side authorization remain unchanged.
- The map and inspector use the real overview and health API responses; changes in the activity feed are differences between successful snapshots, not a provider event stream. Automatic refresh runs every 60 seconds when idle, with stale-state indication when requests fail.
- Provider configuration and catalog estimates are not invoices or verified provider telemetry. Browsers must sign in to the deployed owner interface to read actual production records.
