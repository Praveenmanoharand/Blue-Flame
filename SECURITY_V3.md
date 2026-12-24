# BlueFlame Security V3

## Implemented
- Unique signed session nonce and durable server-side revocation on logout; an old copied cookie is rejected after a successful logout, including after a restart. Other sessions remain signed in. Password changes invalidate earlier sessions as before. Existing legacy cookies remain compatible when their owner matches.
- Auth expiry and identity validation, malformed cookie rejection, no predictable signing-secret fallback.
- Auth throttling: PostgreSQL atomic shared counters for login IP, login account, signup, social login, password changes and proof PIN attempts. The keys are HMAC hashes (not raw email/IP). Expired counters are pruned periodically on authentication traffic. Local-only deployments use a bounded in-memory limiter; this is not a full distributed DDoS firewall.
- Firebase signatures still validated locally, then Firebase accounts:lookup checks the identity, disabled state and revocation boundary when returned. Provider errors fail closed. A service-account credential is not required. This applies on new BlueFlame social logins, not to every existing 8-hour BlueFlame session.
- Cookie-authenticated admin mutations enforce same-origin browser requests and the previously required custom CSRF header. No changes to camera bearer scope or webhook signature verification.
- Proofing PIN entry uses a request header; a one-hour event-specific signed grant (bounded by retention) authorizes images and selection/submit. PIN changes invalidate grants. Legacy initial PIN query links remain readable for compatibility. A stale open proof gallery must refresh and unlock again.
- Explicit public asset allowlist and real-path boundary; local backup HTML files, .env, DB, source and hidden paths cannot be served by the handler. Deployment ignore rules exclude local snapshots and private data.
- HTTPS remote PostgreSQL connections use certificate/hostname verification (sslmode=verify-full). Local loopback database may use plaintext if not configured for SSL. If a provider uses a private CA, configure its trusted CA rather than disabling verification.
- Admin originals/downloads use no-store, preview caching is private and shortened, and security headers include camera-only permission for same-origin. Original customer photos and face descriptors were not modified.
- Unexpected API errors no longer log raw error objects. Generated bootstrap password is not printed on hosted deployments.

## Required deployment checks (before approving production)
1. Verify on a staging deployment using synthetic accounts and photos; confirm PostgreSQL certificate verification works with the actual provider. The new vl_auth_limits table is created by the existing database initialization path; DB role needs CREATE permission.
2. Verify real Google sign-in and account lookup; ensure Identity Toolkit API is allowed for the Firebase web API key, and authorized domains are limited to intended hosts; no Microsoft activation required.
3. Run npm audit --omit=dev from a network that can reach registry.npmjs.org. Do not run npm audit fix --force blindly. The audit registry was unavailable in the development environment, so dependency vulnerability status is unknown.
4. Review GitHub secret scanning, Vercel environment access, MFA on GitHub/Google/Vercel/database accounts; rotate any exposed credentials. Verify no private artifacts are included in direct Vercel deployments.
5. Validate provider-managed encryption at rest, backups and a tested restore in a staging database. This implementation does not add application-level encryption for face vectors or photo bytes, which requires a separate key management and migration design.
6. Do not treat QR links, proof access grants or face matches as proof of identity. Shared QR/guest links and signed URLs are intentionally bearer capabilities; recipients may copy them. Previously downloaded/cached images cannot be remotely recalled. Consider explicit guest consent and access policies before launch.
7. Configure hosting firewall/rate protections for volumetric abuse; guest limits are intentionally in-memory for capacity and not globally enforced. CSP still permits inline scripts/eval for current UI/face libraries; a strict nonce-based migration remains future work. Use only trusted third-party scripts.
8. Firebase revocation on an already issued BlueFlame cookie requires a separate session revocation flow (or a Firebase Admin SDK integration). Logout and password change protect BlueFlame cookies now.

## Verification
npm run test:security
npm run test:offline
npm run test:scale

Tests use synthetic fixtures, mock PostgreSQL/object storage, and signed fake Firebase accounts. They are not a production penetration test or guarantee of zero vulnerabilities. No push, deployment, paid activation, production DB queries, customer photo access or real credential output was performed.

## FTP dependency audit follow-up
The owner audit reported GHSA-2p57-rm9w-gvfp (ip), GHSA-w5hq-g745-h8pq (uuid), and the transitive ftp-srv finding. Do not downgrade ftp-srv via npm audit fix --force. The installed upstream runtime only used ip for peer equality and uuid for v4 IDs, not the vulnerable public classification or buffer APIs. The maintained MIT-licensed local camera runtime fork in vendor/camera-ftp removes all three npm package entries; peer validation uses Node net and SocketAddress, IDs use crypto.randomUUID. Remaining runtime dependencies are explicitly declared in the root and uploader manifests. This does not assert the fork has no other vulnerabilities. The downloadable uploader ZIP contains the fork, license, and pruned lockfile; use a fresh extracted copy and npm ci. Plain FTP remains private LAN only.

Verification: npm run test:ftp-security (address matching and dependency lock), npm run test:camera:all (simulated pipeline), npm run test:camera:wire (real loopback; run on the photographer computer if the sandbox denies sockets). Run npm audit --omit=dev against the public registry; the agent environment cannot reach it. No confirmed clean audit is claimed until the owner can run it.
