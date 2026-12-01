# Deploying BlueFlame to Vercel (1-Link Setup)

## Links After Deploying
- **Guest Permanent Banner QR**: `https://<your-app>.vercel.app/live` (also `/`)
- **Per-Event Guest Link**: `https://<your-app>.vercel.app/e/<token>`
- **Client Album Proofing**: `https://<your-app>.vercel.app/proof/<token>`
- **Admin Dashboard (Private)**: `https://<your-app>.vercel.app/admin`

## 1. Create Free Storage
1. **PostgreSQL (Neon)**: Create a free Neon Postgres project (or add Neon from Vercel Marketplace) and copy `DATABASE_URL`.
2. **Cloudflare R2 (Photo Storage)**:
   - Create an R2 bucket (e.g., `blueflame-photos`).
   - Create an R2 API Token (Object Read & Write) and copy `S3_ACCESS_KEY`, `S3_SECRET_KEY`, and your S3 endpoint (`https://<account_id>.r2.cloudflarestorage.com`).
   - In **R2 Bucket -> Settings -> CORS Policy**, allow `GET` and `PUT` from your Vercel URL (`https://<your-app>.vercel.app`):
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
