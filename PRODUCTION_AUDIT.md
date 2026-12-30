# PicCatchy production audit — 30 December 2026

## Verified in this audit

- Route-motion unit test: early single font stylesheet, 180 ms fade without layout movement, no first-load animation, reduced-motion support, repeat-navigation and history guards.
- Existing mobile/admin UI regression checks passed before the latest connection-error copy change.
- Site-audit integration checks passed: 14 public routes and metadata, custom 404, new sitemap, robots, HEAD response, non-leaking synthetic static 500.
- Browser smoke: isolated login page rendered; empty email submission displayed an accessible validation error and focused the input. Wrong-password submission could not be verified because the fixture process was terminated by the environment before the request completed.
- Node syntax checks and Git whitespace check passed. No new production configuration, payment, deployment, or data deletion was performed.

## Changes

Landing and dashboard now load the shared font and previously late styles in the head. On slow font downloads, `display=optional` deliberately favors a stable system fallback for the first page visit instead of replacing the font mid-render. Route changes use a short opacity-only transition; reduced-motion users receive no transition. Network connection failures display a helpful message instead of a raw browser error.

SEO documents list public pages only; private gallery, proofing, API and owner paths remain outside the sitemap. A custom static-handler 500 response hides internal details; this does not cover failures generated upstream by the hosting platform.

## Reproducible browser and load checks (prepared, not executed)

The fixture strips inherited application environment variables, never loads production `.env`, uses a temporary local catalog, and binds only loopback on port 18191. Browser tests intercept external requests. It is not a production simulator for Razorpay or cloud services.

In a verified clean development environment with npm registry access, install `@playwright/test` and `@axe-core/playwright` as development dependencies. They are not installed or committed yet. Run `npm run test:browser` for installed Chrome/Edge plus emulated phone/tablet. For the separate Firefox/WebKit matrix, install those Playwright browser binaries from the official distribution, set `PIC_FULL_BROWSER_MATRIX=1` and run the same test command. Keep the matrices separate to preserve the normal fixture login rate limit. Real Safari, Android and iPhone hardware still require device tests. Accessibility failures are reported with affected DOM selectors rather than silently suppressed.

For a small, local-only k6 smoke, start `node test/browser-fixture.js` in a clean test environment and run `k6 run test/k6-local-smoke.js`. This covers bounded public HTTP traffic only and is not a camera, ZIP, full SaaS, or production capacity benchmark. Do not point a stress test at live customer infrastructure.

## Pending release gates

1. Full regression and executed Playwright/axe matrix, including actual payment and guest workflows. The audit environment blocked broad test execution due to an unexpected external Visual Studio telemetry connection; its payload and authorization were not established. Do not bypass that block.
2. Lighthouse or equivalent browser measurements, repeatable mobile and desktop LCP/CLS and actual field INP. The user's target metrics have not yet been measured for this release.
3. Dependency vulnerability scan (`npm audit`), authorized OWASP ZAP security scan on isolated staging, and verification of no frontend secret exposure. No clean vulnerability report is claimed.
4. Real device and browser testing, including actual Safari rather than emulation. Live payment and add-on capture/webhook/renewal/cancellation tests remain separate from test-mode and offline billing results.
5. Production PostgreSQL backup/restore on a separate staging database; verified rollback, uptime/error alert delivery and end-to-end monitoring. Existing hosted health and retention reports supplied by the user passed, and prior isolated Tigris upload/download/deletion tests passed; these do not establish current live end-to-end success.
6. Deploy and recheck canonical URLs, sitemap, robots, production UI, cloud settings and webhook delivery only after release approval.

Manual physical camera testing intentionally excluded from this audit as requested.

## Follow-up: actual production browser and dependency measurements

Production alias served READY deployment `ddde08d` (Fix PWA installation and detect already installed apps). Local audit fixes are not deployed. Vercel confirms multiple previous READY deployments and rollback candidates; no rollback was executed. Production and Preview have a shared `DATABASE_URL` configuration, so Preview must not be treated as isolated staging for writes, restore or stress tests.

Real Chrome DevTools Lighthouse, incognito, one navigation run per device mode, public landing route `/admin#/`:

| Metric | Mobile | Desktop |
| --- | ---: | ---: |
| Performance | 95 | 96 |
| Accessibility | 98 | 98 |
| Best practices | 100 | 100 |
| SEO | 100 | 100 |
| FCP | 2.4 s | 1.0 s |
| LCP | 2.4 s | 1.0 s |
| TBT | 30 ms | 0 ms |
| CLS | 0 | 0.003 |
| Speed Index | 2.6 s | 1.2 s |

Both observed LCP and CLS meet the requested targets. These are lab measurements, not real-device or field INP results. Lighthouse displayed an IndexedDB warning even in the newly opened incognito window; record the limitation. A repeat audit after deploying local fixes is required. Mobile render-blocking estimate was 530ms, including Google Fonts; efficient cache lifetimes and image delivery were additional opportunities. Accessibility flagged the preview's `Guest gallery` and footer `Explore` heading levels; corrected both locally (including the related legal heading), preserving their visual styles. Also corrected a narrow 265px header clipping condition with a <=300px adaptive logo and flexible controls. Mobile static regression passed; post-deployment visual and Lighthouse verification still pending.

- `npm audit --omit=dev --ignore-scripts`: registry response reported 0 vulnerabilities (69 dependency entries, production and optional), exit 0. This is not an OWASP ZAP or application penetration test.
- Targeted scan: 34 tracked public HTML/JS/CSS/JSON/manifest files, five common hard-coded credential patterns, zero matching files. This limited pattern scan cannot rule out arbitrary or obfuscated secrets.
- `node test/catalog-backup.test.js`: PASS tenant relationships, snapshot integrity, encrypted synthetic backup round trip, wrong key/tamper and overwrite rejection. This is not a real PostgreSQL restoration. No `pg_dump`, `pg_restore` or `psql` executable was found in PATH, and no separate staging URL was identified.
- Playwright and axe installation remains blocked by external telemetry review; registry install initially failed with an inaccessible npm cache and the subsequent authorized installation was stopped due to unexpected unrelated Visual Studio telemetry. No dependency additions confirmed. k6 and OWASP ZAP are not installed. Do not label these checks executed.
- Real live Razorpay recurring checkout requires the user's explicit charge authorization; no charge created. Real Android/iPhone/Safari require physical device access. No customer data was moved or changed.
- Fresh hosted read-only script result: hosted health and PostgreSQL connected PASS; shared storage configuration PASS; hosted retention scheduler healthy PASS (no cleanup invoked). Direct laptop-to-PostgreSQL TLS/catalog connection FAIL (the script intentionally omits credentials and detailed error; cause not established). This distinction is important for the backup/restore gate.
