# PicCatchy SFTP gateway — local prototype

This standalone receiver is not deployed on Vercel and listens only on `127.0.0.1`. It reuses the existing upload API, plan/quota checks and storage routing. It does not give cameras S3 credentials or disk access.

## Isolated verification

From the repository root, with the main application's dependencies installed:

```powershell
npm ci --prefix sftp-gateway --ignore-scripts --omit=optional
npm run test:camera:sftp
```

The wire and multi-account tests use a temporary local catalog, generated RSA host key, synthetic JPEGs, real encrypted SSH loopback, and an in-process HTTP adapter. They do not load `.env`, access production PostgreSQL, use Tigris or make payments. The signed-cloud route is simulated. The tests also verify credential isolation, token limits, queue restart recovery and revocation cleanup. `node sftp-gateway/capacity-test.js` additionally tests eight simultaneous authenticated clients, a four-transfer ceiling, a rejected fifth transfer that retries after capacity becomes available, and eight byte-verified synthetic upstream receipts. It is not a production throughput or camera certification test.

## Local-only configuration

Use a dedicated test event and restricted upload token. Never share credentials in chat or Git. Keep host private keys outside the repository. Set `PC_SFTP_API_ORIGIN`, `PC_SFTP_EVENT`, `PC_SFTP_UPLOAD_TOKEN`, `PC_SFTP_USER`, `PC_SFTP_PASSWORD` (random, at least 24 characters), `PC_SFTP_EXPIRES_AT` (ISO time within 24 hours), `PC_SFTP_HOST_KEY_FILE`, and optionally `PC_SFTP_PORT` (default 8022), `PC_SFTP_MAX_BYTES` (default 4200000, max 25000000), `PC_SFTP_FUNCTION`, `PC_SFTP_STORAGE_ORIGINS` (comma-separated HTTPS origins). The CLI prints the public host fingerprint; clients must verify it.

## Multi-studio mode (isolated only)

The application must explicitly enable `PC_SFTP_ENABLED=1`, provide `PC_SFTP_PUBLIC_HOST`, `PC_SFTP_PUBLIC_PORT`, the exact `PC_SFTP_FINGERPRINT` (`SHA256:...`), `PC_SFTP_GATEWAY_SECRET` and `PC_SFTP_CERTIFIED_MODELS`. Leave these disabled/empty in production until real device validation. Only certified models may issue a credential. Credentials consume the same plan camera-token allowance, are stored hashed, scoped to a single event, and displayed once. Revocation uses the normal camera token deletion endpoint.

The gateway process uses `PC_SFTP_GATEWAY_SECRET`, `PC_SFTP_API_ORIGIN`, `PC_SFTP_HOST_KEY_FILE`, `PC_SFTP_STORAGE_ORIGINS`, `PC_SFTP_SPOOL_DIR` (absolute dedicated private directory outside the repository), `PC_SFTP_QUEUE_KEY` (32 random bytes encoded as base64, kept separately), and `PC_SFTP_PORT`. It must run as a single process with exclusive access to the spool; use an OS-restricted service account and directory. The queue stores encrypted JPEGs and scoped credentials, never plaintext passwords or photos. A verified API receipt removes the job, and rejected/revoked or expired records are removed during recovery. Failed transfers are not acknowledged as successful; duplicates are handled by the API. Recovery runs every 30 seconds while the service is running. Corrupt or undecryptable records require operator review; do not rotate/lose the queue key while jobs remain.

## Boundaries and next steps

Multi-studio mode is available locally. One file per session, sequential JPEG writes, two active transfers and four connections by default; `PC_SFTP_MAX_TRANSFERS` (up to 8) and `PC_SFTP_MAX_CONNECTIONS` (up to 32) tune these bounds. One concurrent session per credential by default. No filesystem listing beyond an empty virtual root, no rename or resumable partial writes. The close response waits for the upstream receipt. The legacy single-event mode does not use the persistent queue. Real camera protocol compatibility remains unverified.

The optional `node --env-file=.env scripts/check-tigris-app-v3.js --sftp-check` validates local cloud configuration without transferring data. With explicit permission, `--sftp-run` attempts one synthetic JPEG through actual SSH, signed cloud delivery and deletion under a random isolated prefix; no production database or customer records are used. It can consume a small amount of provider quota. A blocked or failed run is not a cloud certification.

The local receiver now bounds raw TCP sockets before SSH identification, expires silent sockets after 15 seconds, and permits at most 20 password lookups per source and 120 globally per minute per process. The source is the actual peer, not an HTTP header. The limiter is in-memory and resets on process restart; it is not a distributed firewall. Live transfers and queue recovery share the same transfer limit. Aggregate `stats()` counters contain no credentials or addresses.

Before public deployment: select a persistent TCP host with an approved cost and a dedicated private volume, restrict inbound network access for the initial pilot, provision a persistent host key and private queue key, configure monitoring and failure alerts, independently review security, verify real cloud objects and camera interoperability, and benchmark throughput. Only then consider a controlled public listener on the dedicated host; the current listener deliberately stays loopback-only. Do not expose the laptop or this prototype publicly.

## Android / camera pilot checklist

- Native Android automatic transfer is not the WebUSB diagnostic. Test on a physical USB-host/OTG-capable Android phone with a DSLR/mirrorless camera that supports PTP/MTP or its own documented tethering protocol, a data-capable cable, and an OTG adapter when required by the phone. A pendrive tests only mass storage, not the camera capture protocol.
- Use an isolated event and JPEG settings; obtain permission from the photographer. Verify actual new capture detection, byte-exact delivery, disconnect/reconnect, duplicate protection, quota rejection, and event expiry. Do not delete the photos on the camera. Avoid claiming a model is certified until its exact firmware and connection mode pass.
- A physical phone can avoid the emulator overhead. Android SDK/JDK (and NDK only for a native camera library) are separate build-tool prerequisites. Do not require an app for guest photo viewing or downloading. Keep the existing desktop transfer fallback available.
