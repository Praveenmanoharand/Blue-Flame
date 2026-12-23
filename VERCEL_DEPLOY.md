# Deploying BlueFlame to Vercel (1-Link Setup)

## Links After Deploying
- **Guest Permanent Banner QR**: `https://<your-app>.vercel.app/live` (also `/`)
- **Per-Event Guest Link**: `https://<your-app>.vercel.app/e/<token>`
- **Client Album Proofing**: `https://<your-app>.vercel.app/proof/<token>`
- **Admin Dashboard (Private)**: `https://<your-app>.vercel.app/admin`

## 1. Storage Setup (Supabase Postgres Ready)
**Temporary PostgreSQL photo delivery (no R2 or tunnel):** Set `PHOTO_STORAGE=postgres` in both the local `.env` and Vercel environment, with the same `DATABASE_URL`. Redeploy and restart the laptop server. Verify `/api/health` on both servers returns `photoStorage: postgres`. New photos are stored privately in `vl_blobs` (4.2 MB per file, 100 MiB total logical blob bytes). Existing plan quotas and guest match tickets still apply; this is a temporary override of local/R2 routing for all plans. The updated laptop server automatically recovers verified local originals for live events in small batches. `npm run photos:diagnose` prints a read-only count of photo records and actual database/laptop files. Re-upload an identical missing original if recovery cannot find it; the existing record and face index are preserved. For a manual migration use `node --env-file=.env scripts/migrate-event-photos-to-postgres.js --active` for a dry run, then repeat with `--apply` if exactly one eligible gallery is live. Use `--list` and `--event EVENT_ID` if there are multiple. Local originals are kept. This mode is the default when a database is configured without S3 credentials; set `PHOTO_STORAGE=auto` to restore normal routing for new photos. Already migrated photos remain readable from PostgreSQL.

1. **PostgreSQL (`DATABASE_URL`)**: Connected to your Supabase / Neon Postgres database (`vl_kv` for events/face codes and `vl_blobs` as built-in photo storage fallback).
2. **Cloudflare R2 (Optional Upgrade for Full-Res >4.5 MB DSLR Originals)**:
   - Free-plan photos and previews stay on the photographer's laptop. PostgreSQL stores metadata and face codes, not new photo files. Vercel can find matches but cannot deliver laptop-only files. For temporary phone testing, run the local photographer dashboard and `powershell -NoProfile -ExecutionPolicy Bypass -File .\start-guest-tunnel.ps1` in a separate terminal. Set the dashboard's Guest page URL to the temporary HTTPS URL printed by cloudflared, then display a fresh QR. Keep both services running; the temporary link changes when restarted. Use only test photos on this development tunnel. For hosted delivery, paid users need configured shared storage and previously local photos must be migrated separately.
   - When ready to switch, create a **private** R2 bucket (e.g., `blueflame-photos`), create a bucket-scoped R2 API Token (Object Read & Write), and add `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION=auto`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`. Keep `PHOTO_STORAGE=postgres` until you have verified the staging deployment; set `PHOTO_STORAGE=auto` on both servers to enable plan-based R2 routing. Plan-specific original limits remain unchanged (Pro 10 MB, Studio 25 MB). R2 storage and API operations may cost money.
   - Scalability V2 issues signed PUT URLs only for a temporary `upload_p_...` object key, verifies the SHA-256 and MIME, and conditionally copies the verified ETag to the final private key. Set an R2 lifecycle expiration rule for staging objects with the `S3_PREFIX` + `upload_` prefix (e.g. `events/upload_`), not for the final gallery keys. In-flight upload receipts from before the upgrade must be restarted. Existing PostgreSQL photos remain readable; changing the storage mode does not migrate them.
   - Optional `R2_DIRECT_PREVIEWS=1` returns 60-second signed thumbnail/web URLs after the normal authorization checks. Keep it off until CORS and all preview copies are verified; previously issued signed URLs remain usable until expiry. Never make the bucket public.
   - In **R2 Bucket -> Settings -> CORS Policy**, allow `GET`, `PUT`, `HEAD` from your Vercel URL (`https://<your-app>.vercel.app`):
     ```json
     [
       {
         "AllowedOrigins": ["https://<your-app>.vercel.app"],
         "AllowedMethods": ["GET", "PUT", "HEAD"],
         "AllowedHeaders": ["*"],
         "MaxAgeSeconds": 3600
       }
     ]
     ```

See [SCALABILITY_V2.md](SCALABILITY_V2.md) for the benchmark, limits, operational checklist, and remaining architecture work. No infrastructure needs to be activated to run the offline benchmarks.

## 2. Import & Deploy on Vercel
1. Go to [vercel.com/new](https://vercel.com/new) and import `Praveenmanoharand/Blue-Flame`.
2. Leave **Root Directory** as `./` and **Framework Preset** as `Other`.
3. Add these **Environment Variables**:
   - `ADMIN_EMAIL`
   - `ADMIN_PASSWORD`
   - `SESSION_SECRET` (any long random string)
   - `DATABASE_URL`
   - `S3_BUCKET`
   - `S3_ENDPOINT`
   - `S3_REGION` (`auto` for Cloudflare R2)
   - `S3_ACCESS_KEY`
   - `S3_SECRET_KEY`
4. Click **Deploy**!

## Event retention V2
See RETENTION_V2.md for policy, existing-event enrollment, job authentication,
local/hosted scheduling and optional email configuration. The expiry gates work
without a scheduled job, but physical purge and reminders require an approved
scheduler. No Vercel cron schedule is automatically installed.
