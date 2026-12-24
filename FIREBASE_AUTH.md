# PicCatchy Firebase social sign-in

## Configuration (disabled until explicitly configured)

Use the existing Firebase project. Enable Google in Authentication > Sign-in method, register the Web app, and add the production hostname and localhost in Authorized domains. Do not enable Firebase Hosting, Firestore or Storage for this integration.

Set the following two environment variables in the local .env file (do not commit it) and in the approved Vercel deployment's environment. Use the actual values from Firebase > Project settings > General > Your apps. Copy only the public web configuration, not a service-account key.

```dotenv
FIREBASE_WEB_CONFIG={"apiKey":"ACTUAL_WEB_API_KEY","authDomain":"ACTUAL_PROJECT.firebaseapp.com","projectId":"ACTUAL_PROJECT","appId":"1:123456789:web:abc123"}
FIREBASE_AUTH_PROVIDERS=google.com
```

Use one-line valid JSON with quoted keys/values, not JavaScript's const declaration. Other web configuration properties are ignored. The project must retain the default firebaseapp.com auth domain. The server verifies Firebase ID tokens with Google's rotating public signing certificates, so a Firebase service-account key is not required. Firebase clients are loaded from the documented CDN when configured; no permanent browser Firebase session is stored.

Microsoft: register an application in [Microsoft Entra](https://entra.microsoft.com/) with your chosen supported accounts (organizational and personal for the public SaaS). In Authentication, choose Web redirect URI and use the exact callback shown by Firebase's Microsoft provider, normally https://ACTUAL_PROJECT.firebaseapp.com/__/auth/handler. In Certificates & secrets create a client secret; copy its **Value** into the Microsoft provider settings in Firebase along with the Application (client) ID. Never add the secret to PicCatchy's browser config, Git, or chat. After enabling and saving the provider, change FIREBASE_AUTH_PROVIDERS to google.com,microsoft.com. Check the secret expiration and rotate before expiry.

## Account behavior

Existing password accounts are not linked by email alone. The user must confirm the current PicCatchy password after successful provider authentication with a verified email. Their existing studio ID, data and plan are retained. New users with a verified email receive a Free studio. A social-only account does not support PicCatchy password changes. For unverified provider emails, the UI offers a verification email and a new sign-in attempt. Provider identity mappings are bound to the Firebase project, Firebase UID and provider subject. A second already-linked Firebase provider on that same Firebase account is accepted only when the old provider subject remains present and verified email matches. If Firebase reports an existing email with a different credential, use the original provider; a self-service cross-provider account-linking screen is not included yet.

The verifier enforces signature, issuer, audience, expiration, fresh authentication (5 minutes), provider allowlist and email verification. It uses public certificates, not Firebase Admin credentials; it does not query Firebase for revocation/disabled-user status after token issuance. PicCatchy sessions retain the existing 8-hour lifetime. Providers are enabled only when valid config and explicit allowlist are present. Existing password authentication is unchanged.

## Testing and rollout

If a Google sign-in returns a social identity conflict after the Firebase user was recreated, the studio sign-in can recover a changed Firebase UID when the project, verified email and unique previously linked Google provider ID all match. The live Firebase account lookup must also confirm that provider ID. Automatic recovery is limited to a single Google-linked studio, with an unclaimed incoming UID and no duplicate email or provider identity. Suspended accounts remain blocked. The existing studio ID and catalog are retained; prior studio sessions are invalidated. Ambiguous records and multi-provider conflicts require support review; do not delete or merge accounts to bypass this check. The separate owner console's configured UID and MFA requirements are unchanged.

Run npm run test:social and npm run test:offline. Tests use generated RSA keys and synthetic claims, local isolated catalog and mocked browser SDK. No real Firebase/Entra credentials or production data are used. Verify actual popup sign-in, mobile browser popup behavior, linking, sign-out and verified-email flow on staging before activating production. Confirm authenticated Firebase provider identity and PicCatchy studio ID remain the same across sign-ins. No new paid service, project deployment or real provider activation has been performed by this code change.

Official references:
- https://firebase.google.com/docs/auth/admin/verify-id-tokens
- https://firebase.google.com/docs/auth/web/google-signin
- https://firebase.google.com/docs/auth/web/microsoft-oauth
- https://firebase.google.com/docs/web/alt-setup

