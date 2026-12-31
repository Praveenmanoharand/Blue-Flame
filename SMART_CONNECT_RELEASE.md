# Smart Connect 2.0 — release gates
## Multi-device monitoring
- Connect camera → Delivery devices refreshes every 20 seconds while visible (one request at a time).
- Independent uploaders use independent camera credentials, subject to the active plan allowance. A shared token is a single reporting identity; a watcher may ingest multiple sources. The Windows desktop app still supports one UI instance per Windows account.
- Uploader heartbeat/folder status is not physical camera or internet connectivity certification. SFTP status is last verified transfer, not an online heartbeat.
- Per-event retained photo counts include newly attributed uploads only; deduplicated and historic unattributed photos are not added to a device count. No credentials or photo contents are included in the monitoring API.
- Revocation stops the credential, not the event; stored photos remain. Securely paired setup receipts and check-in are bound to the redeemed token. Legacy CLI transfer remains supported.
- Run npm run test:camera:monitor to verify two independently paired device credentials, concurrent uploads, attribution, heartbeat states, revocation and tenant isolation.

## Mobile wireless automatic delivery — not released
Android native build tools are not installed in the inspected Windows development environment. Do not claim that a browser can watch arbitrary Android gallery folders continuously in the background. Use the existing proven Mobile USB workflow or explicit studio photo uploads over Wi-Fi in the meantime.
Next implementation: install JDK and Android SDK/Gradle, build a photographer-only native helper, use explicit folder permission and new-file baseline, persistent queue with OS-protected credential storage, short-lived QR pairing and event/function-scoped upload authorization, quota checks and existing verified direct-upload/complete protocol. Require foreground service or permitted background scheduling, with a visible stop action. Do not access unrelated folders or delete originals. Test background restrictions on the actual TECNO phone, airplane-mode recovery, reconnect, duplicate prevention, event closure and token revocation before enabling the option on the website. Guests remain web-only and free.

## Direct Cloud SFTP — not released
Local gateway remains loopback-only. Existing encrypted queue, token isolation, transfer admission and host-key checks are not proof of public deployment or physical camera protocol interoperability.
Before enabling it: approve a persistent TCP host and budget; provision an OS-restricted service account, private persistent spool, queue encryption key, stable SSH host key, TLS upstream origin, storage-origin allowlist and bounded connections/transfers. Verify health, rate limits, encrypted restart recovery, revocation, exact data delivery and deletion on real cloud storage; certify exact camera model/firmware, then enable only certified models on a controlled pilot. Do not forward the local laptop port or activate public access without review. See sftp-gateway/README.md for configuration and synthetic tests.

## Production release gate
- Review local preflight output with node --env-file=.env scripts/check-release-v3.js. A blocked V3 rollout flag/date is a real configuration gate; verify the intended values with the owner rather than silently changing billing policy.
- Run npm run test:camera:monitor, npm run test:camera:sftp, node test/camera-wizard-ui.test.js and node test/scalability-delivery.test.js.
- Real Tigris SFTP object verification requires explicit isolated cloud run and connectivity; --sftp-check only checks configuration.
- Run final real browser/mobile tests, installed Windows app validation, physical camera certification, actual hosted storage/scheduler and Razorpay Test Mode confirmation before production release. Real payment and paid public gateway need separate approval. No new paid service or production changes are implied by this checklist.

## Virtual camera and Android pilot
- `npm run camera:simulate -- 3 10 1000` creates three synthetic local camera folders with valid JPEGs, 10 captures each, 1-second intervals after a 15-second setup window. No network is opened by the generator. Use only disposable local test events, not production.
- `npm run test:camera:generator` verifies file generation, partial JPEG completion, exact duplicate content and bounds. `npm run test:camera:virtual` is the separate actual watcher/API integration fixture (result retrieval blocked by telemetry security review; not certified passing).
- `android-connect/` contains the Android v0.6 restricted pilot source. The debug APK has been built and tested locally on TECNO; do not distribute it as a general production app. See its README for hosted trial gates.
