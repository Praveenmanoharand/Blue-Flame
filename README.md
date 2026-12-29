# VowLens

Private event photo delivery. The photographer uploads photos (or cameras auto-tether), guests scan a QR, take a selfie, and see **only their own photos** in real-time.

Node.js 18 or newer. Run `npm install` for FTP and PostgreSQL support.

---

## Run it

### Option 1: Double-Click Batch File (Windows)
- Run `start.bat` (Admin dashboard on `http://localhost:8080/admin`).
- Run `start-mobile.bat` (Starts Cloudflare HTTPS tunnel for live phone camera testing).

### Option 2: Command Line
```bash
node server.js
```
- Open **http://localhost:8080/admin** for Photographer Admin Portal (use your existing account or credentials configured in .env; a fresh local install generates credentials on startup).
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
- **Sony:** *Imaging Edge Desktop > Remote* (USB / Wi-Fi), or camera FTP via `ftp-bridge.js` (see below).
- **Nikon / Others:** Camera transfer utility, Wi-Fi SD card, or card copy.

### 2. Generate Camera Upload Token
In Admin Portal > **Settings > Camera uploader**:
1. Click **Make a token**.
2. Copy the generated ready-to-run command.

### 3. Run the Camera Watcher
```bash
node watch-folder.js --server http://localhost:8080 --token vlu_xxxx --event "Priya & Arun Wedding" --watch "D:\Canon=Canon" --watch "D:\Sony=Sony"
```
- Use the port your server prints on startup (this machine runs on `8090`).
- On the first watcher run, only new photos are uploaded (pass `--backfill` to include older photos). The watcher remembers its initial baseline and completed uploads for the same server, event, function and folders, and retries unfinished transfers after restart.
- Partial/in-progress writes (`.part`, `.tmp`) and hidden files are ignored until writing finishes.
- Identical photos arriving from multiple cameras are automatically deduplicated.

### Sony FTP (A7 IV / A7 V / A7R V and newer)
Cameras with `Network → FTP Transfer` push JPEGs straight from the camera. VowLens is HTTP-only, so run the bundled FTP bridge: it receives the camera's FTP uploads, saves them to an inbox folder, and starts `watch-folder.js` on that folder.

```bash
node ftp-bridge.js --pass BF-XXX-XXX --token vlu_xxxx --event EVENT_ID --session SESSION_ID --server http://localhost:8090
```

The bridge prints the exact camera values. By default it listens on port `2121`, uses username `vowlens`, and takes the **pair code** (`BF-XXX-XXX` from Admin → Connect camera) as the FTP password. Pass the current wizard pair code explicitly; automatic database lookup is disabled to avoid selecting another studio’s session.

On the camera:

| Setting | Value |
|---|---|
| Host Name | your PC's LAN IPv4 (`ipconfig`) |
| Port | `2121` |
| User Name | `vowlens` |
| Password | the pair code |
| Passive Mode | On |
| Destination Directory | `/` |
| Auto FTP Transfer | On |

The camera and PC must be on the same Wi-Fi/router. Allow TCP `2121` and `30000-30010` through Windows Firewall for Private networks only. FTP is unencrypted; use a trusted local event network, never expose it to the public internet. If the auto-detected IP is wrong (VPN/VM adapters), pass `--pasv-ip <ip>`.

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

## Real camera verification

1. Start the site and log in to your studio. Create or select the destination event; set it Live for guests.
2. Create an uploader token under Settings (keep it private). Open Connect camera, select model, destination event, and transfer method.
3. Copy the uploader command shown by the wizard. Replace YOUR_UPLOADER_TOKEN with your token; for folder transfer also replace C:/CameraPhotos with the actual tether folder. For FTP, use the LAN IPv4 printed by the bridge, not the public website hostname.
4. Run the command on the camera laptop. Keep the terminal and an authenticated admin tab with Live ingest enabled open. Take a NEW JPEG. The wizard confirms only when a newly uploaded event photo is associated with the current session. The verified status records a successful transfer, not an ongoing hardware heartbeat. Sessions expire after two hours.
5. Check Photos, then open the HTTPS guest link on a phone, allow selfie camera access, and scan. Verify matching, downloads and new photo updates.

### Verification and deployment limits

- `npm run test:camera:offline` exercises the actual API handlers using isolated temporary data without a network socket.
- `npm test` requires loopback networking, and storage tests require a local mock HTTP listener.
- Uploads have timeouts, bounded concurrency, duplicate detection and retry handling. Rejected files remain on disk; correct the token/plan/file issue and allow retry.
- The browser still performs indexing: keep the admin tab awake. Production-scale traffic requires real load testing with representative event sizes, a durable database, object storage, and monitoring; the JSON/KV and browser indexing architecture is not a guarantee of unlimited capacity.
- Real camera interoperability, HTTPS phone permissions, payment flows and cloud storage need end-to-end validation on the target environment.

## Sony model coverage and combined mode

The Sony catalog distinguishes USB Remote and Wi-Fi Remote based on [Sony supported devices](https://support.d-imaging.sony.co.jp/app/imagingedge/en/devices/) and [model-specific connection instructions](https://support.d-imaging.sony.co.jp/app/imagingedge/en/instruction/4_1_connection.php). FTP is conditional: check the exact model/firmware for passive ordinary FTP, and use the matching Sony Help Guide. Cameras without remote transfer can import JPEGs using a dedicated card-copy folder. No direct Camera Remote SDK, SFTP, vendor-cloud or RAW/HEIF ingestion is implemented.

- USB: connect a data-capable cable, select Remote Shooting or PC Remote, start Sony Imaging Edge Desktop Remote and choose a dedicated JPEG save folder. Copy the wizard folder command and replace its path and uploader token.
- Wi-Fi Remote: use the same folder pipeline after connecting via the camera-specific supported wireless procedure.
- FTP: start the bridge and configure its printed IP and port (default 2121), username vowlens, pair code password, passive FTP, JPEG only, and destination /. Secure protocol must be off for this plain FTP bridge. Keep it on a trusted private LAN; do not forward ports publicly. If the selected LAN IP is wrong, use --pasv-ip with the correct laptop IPv4.
- Combined mode: select FTP + USB/Wi-Fi folder (combined) in Connect camera. The command adds --watch "C:/CameraPhotos=Sony-USB" alongside the dedicated FTP inbox, with --label Sony-FTP. Replace the folder with your real Sony Remote save location. The wizard waits for a new valid upload from EACH source before verifying. A single camera may not be able to use both modes concurrently; switch modes or use two cameras.
- FTP stores JPEGs in a private staging file until transfer completes; partial uploads are discarded, size is capped at 25 MB, and same-named files are retained under unique names. Existing external tether files are skipped on first combined start; only the event/session-specific FTP inbox is replayed. Use --backfill only with folders containing photos for the selected event. Old session inboxes remain on disk and must be recovered intentionally if switching sessions.

Run `npm run test:camera:all` for offline regression tests: the actual FTP file receiver, folder watcher, and API handlers are exercised with isolated test data and in-process HTTP transport. This is not a physical camera certification. Run `npm run test:camera:wire` to exercise a local FTP control and passive data connection. It requires local network socket access.

### Sony Alpha 7 V (ILCE-7M5) combined verification

Sony documents [USB and Wi-Fi Remote Shooting](https://helpguide.sony.net/ilc/2540/v1/en/contents/0903_pc_remote_function.html) and [FTP server registration](https://helpguide.sony.net/di/ftp_2540/v1/en/contents/FTP_server_registration.html). In combined mode use the local PicCatchy server for the verification transfer and send JPEGs from Sony Remote and the FTP bridge. Sequential transfers are acceptable; simultaneous use of both functions on one physical body is not certified. The same JPEG may arrive twice: PicCatchy confirms both transfer receipts without storing a duplicate gallery entry. Plain FTP is unencrypted; use only a trusted private LAN. For public-network transfer use an encrypted solution, not this bridge.

Run `npm run test:offline` for the isolated regression suite. It does not perform real payments or write to your configured PostgreSQL database.

### Shared photo storage for remote guests

PostgreSQL stores metadata and face codes. Free-plan camera originals and previews remain on the photographer laptop (run the laptop server for local delivery). Pro/Studio use private R2/S3 when configured. Set S3_BUCKET, S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY, S3_SECRET_KEY and matching S3_PREFIX in the laptop environment and the hosted guest environment. Configure the same DATABASE_URL on both. Do not expose object storage credentials to the browser. Without shared storage, photos uploaded on the laptop cannot be downloaded from a separate hosted guest server. New photo uploads on a hosted server with no permitted shared storage are rejected instead of being silently written to temporary storage. Previously local-only photos are not automatically migrated. Direct uploads require a signed receipt and hash/size verification.

### Production rollout: plans, privacy and Cloudflare

- Free: 1 active event, 250 photos/event, 1 uploader token, 4.2 MB limit; local photo storage. Pro: 4 active events, 2,000 photos/event, 2 tokens, 10 MB. Studio: 15 active events, 10,000 photos/event, 20 tokens, 25 MB. Fixed photo retention from first upload: Free 6 hours, Pro 18 hours, Studio 24 hours. Both paid plans use R2/S3 when configured; Studio adds PIN proofing and white-label. Existing galleries are not deleted on downgrade; excess uploader tokens are inactive until revoked or the account is upgraded. Lower paid tiers require ending the existing paid period first. Upgrades are verified by the provider, and renewal dates follow Razorpay's actual paid period. Use Refresh Billing if a prior subscription cancellation needs retrying.
- Keep PostgreSQL for accounts, metadata and subscription records. R2 is object storage, not a drop-in SQL database replacement. For R2 create a private bucket and a bucket-scoped API token. Copy the S3 endpoint and credentials to both services, set S3_REGION=auto and identical bucket/prefix, configure bucket CORS for your trusted app origins (PUT/GET/HEAD), and run `npm run storage:check`. This checks configuration without exposing credentials or making a network request. Test actual private upload/download and deletion on a staging deployment before selling cloud storage. Never use a public bucket for private client galleries. If moving compute to Cloudflare Workers later, PostgreSQL can remain behind Hyperdrive; the Node server itself requires adaptation before running on Workers.
- Set PUBLIC_SITE_URL separately to the correct public origin for each deployment so social and canonical URLs are absolute. Private event/proof URLs are noindex. Consent-gated analytics aggregate a bounded set of paths/events and omit gallery tokens. Review privacy, terms, contact details, and local legal obligations before launch; this is not a compliance certification.
- Restart the local Node server after code edits. Use `npm run test:offline` for isolated regression coverage. Real R2, live Razorpay payments, browser accessibility across devices, and physical camera tests require a staging/hardware check. The load tests are in-process and must not be treated as deployed capacity.

### Customer camera setup centre

Open `/camera-compatibility` to browse the 93 listed camera models and manufacturer references. The signed-in `/#/app/connect` flow has illustrated instructions, a playable animated walkthrough (not real camera screen footage), and a downloadable customer uploader kit. Rebuild the ZIP after changing the watcher or bridge: `powershell -File scripts/build-camera-uploader.ps1`. The ZIP contains the watcher, FTP bridge, file receiver, dependency manifest and README only; never include .env or tokens.

The token-authenticated watcher check-in confirms that the laptop found its selected event and reached the API. The setup diagnostic separately displays actual event transfer receipts, processing, event publication and matching eligibility. This is not a heartbeat or hardware detection indicator. A verified transfer does not prove end-to-end remote guest delivery when photos are local-only. The public catalog includes configured workflows, not hardware certification; an unlisted model defaults to manual memory-card transfer until vendor support is established. There is no extra subscription requirement for the wizard; existing uploader limits apply.

### Final audit checkpoint

- Studio boot no longer trusts an old browser-cached auth flag or renders cached private event/stat data before the server confirms authentication. Camera setup history is scoped by authenticated studio ID; previous unscoped history is discarded. A failed sign-out is shown as unconfirmed instead of reporting success.
- Camera session read/demo routes consistently enforce expiry; the number of active setup sessions per account is bounded. Deleted transfer photos cannot retain a successful receipt in the visible setup wizard. `test/camera-wizard-ui.test.js` exercises all listed visible method/step render combinations in a VM, simulation/partial/removed receipt states, and studio history isolation. This complements the HTTP regression tests, not a complete authenticated browser click-through.
- Remaining launch gates: signed-in desktop/mobile click-through with a test studio account; real camera USB and FTP transfer (especially Sony A7 V); live private R2 upload/download, Razorpay test-mode checkout followed by live launch readiness, and deployed concurrent-user performance. Do not interpret in-process load numbers as a cloud SLA.

## Revenue V3 — staged release

Monthly usage is separate from concurrent gallery limits. Free: 4 creations / 1,000 photos per allowance window; Pro: 20 / 40,000 / 400 decimal GB; Studio: 40 / 400,000 / 10 decimal TB. Original upload data only (not thumbnail, request or download charges). The initial allowance is anchored to the first eligible period and renews on its monthly anniversary; paid annual plans also have monthly usage windows. Existing paid commitments that started before the configured cutoff are grandfathered through their current paid period. Deleting a gallery does not restore allowance. Existing started retention deadlines are unchanged.

Keep QUOTA_V3_ENABLED and QUOTA_V3_ADDONS_ENABLED disabled in production until staging validates real storage, recurring billing and one-time add-on checkout. Set QUOTA_V3_START_AT to the agreed UTC rollout instant. Add-on credits last 30 days from captured payment and work only on an eligible tier. Add-ons do not renew automatically; per-event and concurrent-event limits remain fixed. Enable payment.captured and refund.processed webhooks in the same Razorpay mode as the keys. Studio monthly list price is INR 3,499; annual remains INR 38,388. An old explicit RAZORPAY_PLAN_STUDIO_MONTHLY ID must be replaced with a verified new plan ID before launch; existing subscriptions are not repriced. Do not roll out new checkout pricing until old pending checkout reconciliation is complete.

Local fixtures cover processed partial/full add-on refunds, out-of-order delivery, repeated callbacks, camera quota pause/resume, and expiry/retry of tracked direct-upload staging objects. Existing untracked orphans are not removed by this cleanup. Remaining launch gates: real Tigris signed PUT/GET/delete including browser and camera client, provider lifecycle verification, real Razorpay checkout and webhook verification (test mode first), signed-in browser visual verification, packaged camera rebuild and hardware testing, and production cost monitoring against actual provider invoices. Add-ons remain disabled until these gates are signed off. No production secrets or settings are changed by these code changes.

Run npm run test:quota and npm run test:offline with isolated fixtures.

For a scoped Tigris check, `node --env-file=.env scripts/check-tigris-v3.js --check` validates the expected live bucket and endpoint without networking. Explicit `--run` writes two isolated randomly prefixed test objects (25 MB), verifies size-bound signed uploads and exact downloads, then deletes both and checks absence; it incurs normal provider usage. No production photo keys are touched. Do not enable add-ons or new quotas before the live gates are verified.

Release preflight: `node --env-file=.env scripts/check-release-v3.js` reads local config and checks the current camera scripts against the portable ZIP and embedded setup payload. It makes no network requests and prints no secret values. A blocked result prevents release sign-off; do not activate quota flags or alter live storage until test checkout and staging checks pass. Configure a separate `RAZORPAY_WEBHOOK_SECRET` in each deployment mode; webhook verification no longer falls back to API credentials. The guest contact/download/review integration fixture is included in the offline suite.

### Remaining production verification (camera hardware test excluded)
- Use `node --env-file=.env scripts/check-tigris-app-v3.js --run` for isolated real Tigris application upload, guest download and event cleanup. Only random test-prefix objects and a local disposable catalog are used. Provider requests may incur normal usage. The earlier 25 MB primitive smoke is not a substitute for this application flow.
- Use `node --env-file=.env scripts/check-hosted-readonly-v3.js --run` to check production PostgreSQL TLS and catalog connectivity (no customer rows and no writes), deployed health, and hosted retention status. This does not call the retention mutation endpoint. A separate staging database remains necessary for real database write/rollback testing.
- Use only `.env.razorpay-test` with `node --env-file=.env.razorpay-test scripts/start-razorpay-test.js pro` (or `studio`, separately). Do not point a test-mode webhook at production. Real provider delivery requires an isolated HTTPS endpoint and matching test webhook secret; local signed fixtures are not provider delivery evidence.
- Rebuild the camera bundle in an approved build environment, then verify exact ZIP/source/installer payload parity with `npm run check:release`. Do not release an old installer. Full post-change verification and production rollout remain pending.
