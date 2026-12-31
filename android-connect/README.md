# PicCatchy Android Connect - wireless delivery pilot

## Hosted trial release gate

Production is disabled by default. A controlled hosted trial requires
PC_MOBILE_WIRELESS_ENABLED=1 and PC_MOBILE_WIRELESS_TEST_EMAIL set to one
existing dedicated Pro/Studio test account. The hosted server checks the
account, storage route and HTTPS Tigris endpoint before allowing pairing,
redemption or token use; the hosted mobile raw upload endpoint is disabled.
Use a new empty event and a dedicated folder of synthetic JPEGs. Never use
personal or customer photos for the trial. Validate Tigris usage/billing
before enabling the flag; do not buy any service automatically. A successful
mock provider test is not proof of a real-cloud upload.

For a new isolated local fixture, its optional mobile-test-fault file
simulates HTTP 503 for mobile tokens for 60 seconds from the file's
modification time. It does not disable the actual network, change phone
settings, or affect production. The fault test needs a freshly started
fixture and pairing; preserve the previous folder and original photos.
This is a server-outage simulation, not a physical offline test.

## Version 0.6 - delivery recovery

Pending metadata remains on-device using the same JSON format and preference
keys. Only server-confirmed photos leave the queue. Retries use monotonic
elapsed time and back off from 10 to at most 60 seconds; a failed request
also resets the heartbeat schedule. Unavailable source files remain pending
but no longer block other available photos. A newly observed, fingerprint-
verified identical copy can replace a missing pending source. A changed
photo is never silently uploaded under an older hash. The approved UI is
unchanged. Originals must remain accessible: this is metadata preservation,
not an independent backup of photo contents. PendingDeliveryTest exercises
these scheduling rules without Android hardware or network. Local screen-off delivery has passed on the TECNO pilot. Physical offline/reconnect, process restart and real cloud tests remain release gates.

## Version 0.5 - connection dashboard

The companion now uses the existing PicCatchy brand icon and a native violet
dashboard with event details, confirmed/pending counters, monitoring status,
folder selection and event pairing. Existing persisted pairing, source-folder
permissions and delivery history use the same keys as version 0.4. Stop
monitoring before installing the updated APK in place. The UI does not claim
that pairing alone establishes a working network connection. Confirmed counts
include server-confirmed duplicates. The production feature flag remains off.
Physical-device layout validation and actual retry/cloud delivery remain
separate release gates.

## Version 0.4 - current test gate

The previous local-only modes are preserved. Pairing is optional, and the
server feature flag PC_MOBILE_WIRELESS_ENABLED defaults to off. Generate a
90-second one-time code in Studio > Connect camera > Mobile Wi-Fi pilot; paste
it into the phone and explicitly start monitoring. Existing folder files are
excluded at the first paired start. Select only a dedicated event test folder.
The credential is encrypted with Android Keystore. Queue metadata persists;
original JPEGs remain in their source folder, so missing or changed originals
cannot be recovered by the helper. Confirmed delivery includes server-confirmed
duplicates. No production deployment or real cloud transfer is implied.

For isolated testing, run from the repository root:

```powershell
node test/mobile-wireless-fixture.js
```

Use the fixture's printed synthetic login at http://127.0.0.1:18235/admin.
Create a test event, generate a pairing code and use the debug app's local
test checkbox after running adb reverse tcp:18235 tcp:18235. The debug-only
loopback exception does not permit cleartext in a release build.
Wait for the wireless baseline, then copy a new synthetic JPEG into the folder.
Check that the event gallery receives it and that a renamed duplicate does not
increase the photo count. Remove the reverse mapping after testing with
adb reverse --remove tcp:18235. Stop the fixture with Ctrl+C.

The following sections describe historical local-only versions, not the
network behavior of version 0.4. Actual phone upload, offline retry,
screen-off behavior, production Tigris and public Wi-Fi delivery still need
verification.

This source is not an APK or a certified wireless uploader. It tests Android's
folder picker, persistent read-only folder access, initial exclusion of existing
JPEGs, stable new-file detection and persistent pending metadata. It has no
network permission, does not copy or delete photos, and stops scanning when the
activity is obscured. Only direct JPEG children of the selected folder are
considered. 25 MB per-file validation and 10,000-entry bounds protect the pilot.
Use a dedicated test folder and synthetic/non-private photos. Changing the folder
requires confirmation and clears local queue metadata. No guest app is needed.

## Lightweight build prerequisites (no Android emulator)

- JDK 17; Android SDK command-line tools; SDK platform 35, build-tools 35.0.0,
  platform-tools; Gradle 8.9. No NDK or emulator is required for this phase.
- Official SDK instructions: https://developer.android.com/tools/sdkmanager
- Set JAVA_HOME and ANDROID_HOME appropriately. Accept Android SDK licenses
  yourself. From this directory, with Gradle installed:

```powershell
gradle :app:assembleDebug
adb devices
adb install -r app\build\outputs\apk\debug\app-debug.apk
```

Enable USB debugging on your own TECNO phone, approve the PC's debugging prompt,
then disable USB debugging after testing. Build and device verification are
pending; no SDK/JDK/Gradle was present on the development machine. No package was
installed automatically. Do not distribute the debug APK as a production app.

## Next gate

Implement event-scoped short-lived pairing and credentials, encrypted durable
queue, verified upload/presign/complete and retry policy; foreground data-sync
service with a visible stop action and system timeouts; test phone sleep, loss
of Wi-Fi, restart, changing folder, quotas and token revocation. Keep the public
website option disabled until these pass. This pilot deliberately does not use
existing broad desktop upload tokens or request all-files access.

## Version 0.2 local pilot - duplicate detection

The 0.2 update fingerprints complete JPEG content using SHA-256 and persists
unique hashes, duplicate observations, and processed document versions. Identical
copies with renamed filenames count once; a changed document version is checked
again. The initial baseline is excluded by document identity and by fingerprints
of readable complete JPEGs. This is exact-byte deduplication, not visual similarity.
During upgrade, previously pending document IDs are re-read and deduplicated in
one persisted migration. If a legacy pending photo is missing or unreadable,
the migration stops without clearing the previous history. Keep the test folder
intact and install the new APK in place (adb install -r); do not clear app data.
The pilot still pauses when the activity is not visible. No upload is implemented.

Local Java regression: test/PhotoLedgerTest.java verifies 14 synthetic entries
become 7 unique and 7 duplicate, repeated scans, reconstructed ledger state,
baseline exclusion, changed content, expected-size and JPEG boundary validation.

## Version 0.3 - foreground-service background monitoring

The scanner now runs in a user-started, non-exported dataSync foreground
service; the activity can be minimized. A visible ongoing notification has
a Stop action; notification permission is required by this pilot. It uses
the same folder and hash history, checks every five seconds while Android
allows execution, and avoids rewriting unchanged history. Stopping or
swiping away the app task stops the service. Android process death, force
stop, reboot and system limits require an explicit Start to resume. Android
15 dataSync timeout is handled by stopping safely. No wakelock, boot
receiver, Internet permission or photo upload. Screen-off/OEM behavior
is not guaranteed and must be tested on the TECNO phone.
