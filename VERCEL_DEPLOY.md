# Deploying BlueFlame to Vercel (1-Link Setup)

## Links After Deploying
- **Guest Permanent Banner QR**: `https://<your-app>.vercel.app/live` (also `/`)
- **Per-Event Guest Link**: `https://<your-app>.vercel.app/e/<token>`
- **Client Album Proofing**: `https://<your-app>.vercel.app/proof/<token>`
- **Admin Dashboard (Private)**: `https://<your-app>.vercel.app/admin`

## 1. Storage Setup (Supabase Postgres Ready)
1. **PostgreSQL (`DATABASE_URL`)**: Connected to your Supabase / Neon Postgres database (`vl_kv` for events/face codes and `vl_blobs` as built-in photo storage fallback).
2. **Cloudflare R2 (Optional Upgrade for Full-Res >4.5 MB DSLR Originals)**:
   - Without `S3_*`, photos automatically fall back to 1600px web JPEGs stored in Postgres `vl_blobs` (so everything works immediately on Vercel!).
   - To store unlimited 25 MB originals with zero egress fees, create an R2 bucket (e.g., `blueflame-photos`), create an R2 API Token (Object Read & Write), and add `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION=auto`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`.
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
