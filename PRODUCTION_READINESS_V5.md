# PicCatchy production hardening V5 — team, privacy, camera and guest accessibility

Builds on the local, uncommitted V3/V4 changes. No production customer data,
database migration, paid service, payment or deployment was performed.

## Studio team (local implementation)

- Each member has their own existing PicCatchy account. In Settings > Studio
  team, copy the account ID and share it with the studio owner. The Studio-plan
  owner chooses an event, enters the member ID and assigns Observer or Uploader.
  The member signs in with their own account and accepts in Settings.
- Observer sees assignment/event name and photo count only. Uploader can also
  accept JPEG/PNG/WebP uploads through raw upload or the existing signed
  object-store upload flow. The owner's event and plan control retention and
  storage. No impersonation, billing access, QR tokens, photo downloads,
  face embeddings, guest data, event modification or deletion permissions.
- Owner can revoke; member can leave; plan downgrade/owner suspension, event
  expiry, and event deletion close access. Signed upload receipts bind the
  actor, owner, event and specific staff grant. A revoked or replaced grant
  cannot finalize an existing ticket. Private staging object lifecycle still
  required on actual R2. A revoked signed PUT may still transfer to its
  unfinalized staging key until short URL expiry, but cannot publish a photo.
- Staff uploads need normal storage capacity and owner/browser or dedicated
  indexing worker. Large hosted uploads require R2; the staff UI rejects
  oversized direct uploads rather than silently reducing originals.
- Studio team is gated to Studio to preserve the plan's multi-photographer
  positioning. Cap: 200 event assignments per studio (includes invited
  assignments). This is an implementation decision; no existing pricing,
  retention or camera-token allowance has changed.

## Account privacy

Settings > Account privacy exports an own-account JSON snapshot (profile,
settings, event/photo metadata and own support messages). No password hashes,
sessions, signed links, guest face data, payment credentials or other tenant
records. Original gallery backup remains separate. Keep the downloaded JSON
private. This is not a comprehensive legal data-subject export.

Account deletion creates an authenticated, idempotent support request after
explicit confirmation. It does NOT delete the account. Owner support can see
the request; a reviewed identity verification, subscription cancellation,
storage/backup cleanup, identity-provider removal and audit process is still
required before production self-service deletion can be enabled.

## Camera uploader and owner health

- New token-scoped 60-second heartbeat from the folder watcher, checking
  configured folder readability and queued upload count; no local paths,
  filenames, or camera images in heartbeat records.
- Settings token status: no heartbeat, online, watched folder unavailable,
  or unreachable after 210 seconds without a heartbeat. Live studio dashboard
  polls approximately once per minute and shows a toast for a newly observed
  problem. No alert on old clients which have never reported a heartbeat.
- The existing downloadable uploader ZIP was updated with the current
  watch-folder.js and the embedded file SHA-256 verified. Existing users must
  download/update the uploader after approved deployment. Physical camera USB/
  Wi-Fi disconnection cannot be inferred solely from laptop heartbeat; real
  hardware and vendor SDK testing are separate requirements.
- PostgreSQL aggregate unexpected API error counts for the past hour and past
  seven days. No user ID, IP, path, photo name or exception message is
  persisted in the shared counter. Best-effort while the shared database is
  reachable; not an external uptime/error reporting SLA. New tables are
  additive on existing PostgreSQL initialization; staging permissions must
  be verified before deployment.
- Owner health shows Razorpay key prefix mode (test/live/unknown) only; no
  key or secret and no assertion that any live payment was verified.

## Guest changes

All defined English/Tamil guest dictionary keys and placeholders are now
paired; added previously untranslated control/footer labels and accessible
names. Static legal page bodies and all dynamic server errors still require
Tamil review. Modal focus isolation, keyboard trapping/restoration, visible
focus, inactive-screen inert/aria-hidden state and selected-state ARIA
attributes were added. Browser-tested accessibility compliance is not claimed.

The low-light fallback performs luminance-sensitive gamma correction directly
on image pixels, including browsers lacking canvas filter support. It runs
only after normal attempts fail; the server's matching threshold is unchanged.
Synthetic pixel test verifies correction, not demographic performance,
false positives or real low-light recognition accuracy.

## Verification (isolated fixtures)

- Team/privacy/camera: owner Studio gate; invite bound to account; accept,
  observer vs uploader, cross-tenant denial, own-data export, deletion request
  idempotency, heartbeat online/folder unavailable/unreachable, staff revoke
  and downgrade.
- Mock object-store: owner/staff receipt separation; revocation before
  completion; old grant ticket invalid even after re-invite; exact-byte
  owner retrieval; regular Free/Pro/Studio storage routes.
- Mock shared PostgreSQL: two adapters observe durable heartbeat/error totals,
  old heartbeat cannot overwrite newer state; TLS and auth limiting,
  transactions, rollback and photo/retention regression.
- Camera offline and Sony combined USB/FTP simulated pipeline: retry, duplicate
  rejection, partial-file safety. Not physical camera hardware testing.
- Guest dictionary/placeholder coverage, luminance fallback, modal inert state,
  focus trap and restoration (DOM-model test); admin/settings/social and
  retention panel regression; site route/controller syntax and owner tests.
- npm audit --omit=dev: found 0 vulnerabilities on this run. This does not
  constitute an independent penetration test or guarantee of security.
- Local Chromium real-browser smoke attempts failed in this environment
  (DevTools command timeout / headless process exit). No Android or iPhone
  physical-device or successful rendered browser test claimed.

## Remaining release gates

Actual Razorpay live settlement/reconciliation; provision and verify worker,
private R2, normalized database cutover and real backups; full account deletion
execution and privacy review; real light/dark consenting face validation;
Android/iPhone Safari and screen-reader testing, real camera disconnection
verification; external uptime monitoring and independent security assessment.
Run a staged preview/pilot only after owner approval. Existing V4 temporary
PostgreSQL storage and 8-second serialized-write bottleneck remain unchanged.
