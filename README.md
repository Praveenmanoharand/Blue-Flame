# VowLens

Private event photo delivery. The photographer uploads photos (or cameras auto-tether), guests scan a QR, take a selfie, and see **only their own photos** in real-time.

Zero dependencies required out of the box. Node.js 18 or newer.

---

## Run it

### Option 1: Double-Click Batch File (Windows)
- Run `start.bat` (Admin dashboard on `http://localhost:8080/admin`).
- Run `start-mobile.bat` (Starts Cloudflare HTTPS tunnel for live phone camera testing).

### Option 2: Command Line
```bash
node server.js
```
- Open **http://localhost:8080/admin** for Photographer Admin Portal (`admin@vowlens.app` / `admin123`).
- Open **http://localhost:8080/guest** or `/e/<token>` for the Guest Selfie & Matching Website.

---

## How It Works

| Component | Execution Location |
|---|---|
| **Face Detection & Embeddings** (128 floats per face) | **Client Browser** (TensorFlow.js / `@vladmandic/face-api`) |
| **Guest Selfie** | Never stored on server. Only 128 numbers sent for matching and discarded immediately |
| **Photo Storage & Matching** | `server.js` (Local disk by default, or S3 / Cloudflare R2 / PostgreSQL when configured) |
| **Camera Live Tethering** | `watch-folder.js` watches folders from Canon, Sony, Nikon, etc., and uploads automatically |
| **Live Ingestion** | Admin tab processes background camera uploads (thumbnails, 1600px web copies, face codes) |
| **Guest Live Refresh** | Guest page polls `/api/e/:token/rev` and live-refreshes when new matching photos are ingested |

---

## Cameras: Canon + Sony Live Wi-Fi Tethering

VowLens works with any camera brand. Camera manufacturer software puts JPEGs into folders on the laptop, and `watch-folder.js` watches those folders and uploads them automatically.

### 1. Configure Camera Utility
- **Canon:** Canon *Image Transfer Utility 2* (Wi-Fi auto-transfer) or *EOS Utility* (USB tether).
- **Sony:** *Imaging Edge Desktop > Remote* (USB / Wi-Fi) or camera FTP transfer.
- **Nikon / Others:** Camera transfer utility, Wi-Fi SD card, or card copy.

### 2. Generate Camera Upload Token
In Admin Portal > **Settings > Camera uploader**:
1. Click **Make a token**.
2. Copy the generated ready-to-run command.

### 3. Run the Camera Watcher
```bash
node watch-folder.js --server http://localhost:8080 --token vlu_xxxx --event "Priya & Arun Wedding" --watch "D:\Canon=Canon" --watch "D:\Sony=Sony"
```
- Only new photos are uploaded (pass `--backfill` to also upload existing photos).
- Partial/in-progress writes (`.part`, `.tmp`) and hidden files are ignored until writing finishes.
- Identical photos arriving from multiple cameras are automatically deduplicated.

### 4. Enable Live Ingest
In Admin Portal > **Photos**:
- Check **"Live ingest"**. Keep this browser tab open during the event.
- As new camera photos arrive, the browser automatically extracts faces and generates web-compressed copies in seconds.
- Guests' phones receive a **"New photos of you"** alert and see fresh photos appear without re-scanning.

---

## Cloud Storage & Database Scaling (pgkv & s3)

### PostgreSQL Storage Adapter (`pgkv.js`)
By default, database and binary face codes live in `data/db.json` and `data/faces.bin`. To scale to cloud PostgreSQL:

1. Install the optional `pg` package:
   ```bash
   npm install pg
   ```
2. Set the `DATABASE_URL` environment variable:
   ```bash
   DATABASE_URL="postgres://user:password@hostname:5432/vowlens" node server.js
   ```
   *(For SSL connections, set `PGSSL=1`).*
- Automatically stores state and face codes in table `vl_kv`.

### S3 / Cloudflare R2 Object Store Adapter (`s3.js`)
Zero external dependencies. Works with AWS S3, Cloudflare R2, MinIO, or Backblaze B2 using AWS Signature V4.

Set the following environment variables:
```bash
S3_BUCKET="my-vowlens-photos"
S3_ACCESS_KEY="my_access_key"
S3_SECRET_KEY="my_secret_key"
S3_REGION="us-east-1"
# For Cloudflare R2 or MinIO:
S3_ENDPOINT="https://<account-id>.r2.cloudflarestorage.com"
```
- Photo originals, thumbnails (`.t`), and web versions (`.w`) are saved directly to and served from the S3 bucket.

---

## Auto-Retention Cleanup

In Admin Portal > **Settings > Retention**:
- Configure **Originals**: `30 days after event`, `90 days after event`, `1 year after event`, or `Until I delete`.
- Background scheduler checks hourly and automatically prunes expired event photos and database records.

---

## Running the Tests

To run the complete test suite:
```bash
npm test
```
Or run individually:
- **Core API & Server Lifecycle (23 tests):**
  ```bash
  node test/api.test.js
  ```
- **Camera Watcher & Multi-Camera Tethering (6 tests):**
  ```bash
  node test/watch.test.js
  ```
- **S3 (SigV4) & PostgreSQL Key-Value Adapters:**
  ```bash
  node test/storage.test.js
  ```
