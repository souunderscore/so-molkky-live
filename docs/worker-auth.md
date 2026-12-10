# SÖ Live: persistent Google authentication (draft)

## Deployment design
Serve worker-dist using Workers Static Assets with ASSETS binding, and worker/index.mjs as the Worker module. Use the existing so-molkky-live-api Worker only after verification. Keep the legacy GitHub Pages build and its Google token mode unchanged. Both iPhone Safari and Android Chrome must use the same HTTPS origin for the UI, OAuth callback, session and YouTube proxy. A changed origin means old localStorage drafts are not automatically migrated. Do not delete existing Google Cloud project or Score resources.

## Required bindings and settings (no credentials in Git)
- GOOGLE_CLIENT_ID (Text), GOOGLE_CLIENT_SECRET (Secret), GOOGLE_REDIRECT_URI (Text, exact deployed origin + /auth/callback): previously configured, preserve them.
- OWNER_EMAIL (Secret): actual Google login email of the sole authorized user, must be confirmed by the owner. Do not infer from contact address.
- TOKEN_ENCRYPTION_KEY (Secret): cryptographically random 32 bytes encoded as base64 or base64url.
- DB: dedicated D1 database initialized with worker/schema.sql. No Score data or bindings.
- ASSETS: static files from worker-dist (node scripts/build-worker.cjs). Route /auth/* and /api/* to Worker, not SPA fallback. No third-party cookies, CORS or browser Google tokens.

Google requests openid, email and youtube.force-ssl; verify the OAuth client's permitted scopes and personal mode. Google tokens are encrypted in D1, with a random, hashed session ID and 30-day absolute lifetime. OAuth state and PKCE are checked. Logout deletes only the current device session. Refresh occurs when access is needed, not on a scheduled job. A Google revocation, cookie removal or expiry may require reauthorization; OS home-screen apps may use separate cookie stores. User must confirm the channel displayed after connecting.

## Tests / release gates
- npm test and node --test tests/worker.mjs; node scripts/build-worker.cjs.
- Mock full OAuth callback / token refresh / concurrent logout, server errors, status recovery and browser session restoration. Mock OAuth lifecycle, encrypted storage, refresh, logout and shared creation/recovery tests are included. Real browser and API verification remain required.
- Worker mode uses a shared D1 ledger: atomic create claim, channel-wide pending guard, same title/time duplicate check, explicit recovery, deletion tombstones. This covers Worker-origin creates, not external YouTube Studio or legacy Pages writes. A matching title/time in legacy data is not automatically imported. Do not auto-retry writes. Confirm safe migration of outstanding draft/recovery records before switching origin.
- Test real Google OAuth and one explicitly authorized private reservation (create/edit/delete/thumbnail) on iPhone Safari, iPhone home screen, Android Chrome and Android home screen, plus expired token/relaunch/resume/logout. Do not create real YouTube reservations as part of automated tests. Confirm policy contact and all data handling before publishing.
- Do not merge or deploy the full application until these gates pass. A separate read-only validation entrypoint (worker/validation.mjs) may be deployed to the dedicated previously Hello World Worker; it serves only authentication, session restoration, logout and read-only YouTube list. All YouTube mutations are blocked server-side. It uses the exact configured callback origin and does not replace the existing Pages application.
