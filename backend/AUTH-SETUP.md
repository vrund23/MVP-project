# Configuration, authentication and authorization

## Apply to a local checkout

Merge the changed files into the project root after checking for local edits. Keep existing private settings. Use Node.js 24 or newer and run `npm ci` in each application folder on a fresh checkout.

For local development copy `backend/.env.example` to `backend/.env` if you do not already have one. Use the hosting provider's secret store in production. The API and catalog seeder read the backend file regardless of the working directory. Variables supplied by the host take precedence, including empty values. Keep actual credentials out of version control, example files, frontend settings and logs. Restart the API after changing settings.

From the project root run `node backend/config/environment.js` before starting the API. This checks local settings and lists disabled services without contacting them. A passing check does not verify credentials, MongoDB availability or delivery of emails. The first invalid required setting stops startup before the database connection. Run the seeder only on a disposable local replica set. The CLI requires directConnection=true and a loopback host. It refuses Render, production runtime and named hosted environments.

Set `NODE_ENV` to `development` (default), `test` or `production`. Set `PORT` to a decimal TCP port (default 5000). Zero requests an automatically allocated port for testing.

## Hosted security rollout

Prepare host settings before deploying. Startup stops before listening when the database, deployment or payment settings disagree. Upgrading from the original bearer-only release invalidates its tokens. All users must sign in again. Schedule this change outside active checkouts.

| Setting | Isolated staging | Production |
| --- | --- | --- |
| NODE_ENV | production | production |
| STORE_ENV | staging | production |
| EXPECTED_DB_NAME | Dedicated name ending in _staging | Verified existing name without _staging |
| MONGODB_URI | Authenticated Atlas SRV URI with the staging database path | Authenticated Atlas SRV URI with the production database path |
| MFA_ENCRYPTION_KEY | Staging 32-byte key in lowercase hex | Independent production key in lowercase hex |
| FRONTEND_URL | Exact HTTPS staging origin | Exact HTTPS production origin |
| Razorpay | Test credentials and staging webhook secret | Live credentials and live webhook secret when approved |

1. Back up the current database and verify the actual database name in Atlas. Check where the existing users, orders and products reside. If the old URI omitted a database, check the default test database before migrating. Never change the name just to satisfy validation. A different path can open an empty store. Keep historical orders, including test orders, intact. Plan a separate reviewed migration if the current name is reserved.
2. Use separate Atlas projects or clusters and separate application users. Grant readWrite on only the intended database, including required index creation. Remove broad roles. In Network Access add only the corresponding Render outbound ranges and approved admin addresses. Verify connectivity before removing old entries. Avoid unrestricted IPv4 or IPv6 access. Validate backups and a restore into an isolated target. The API checks the configured name, authenticated Atlas SRV hostname and TLS settings. It cannot inspect provider firewall rules, roles, backups or the contents of an existing database.
3. Set EXPECTED_DB_NAME independently of the connection string. Configure each host privately. Keep distinct random JWT signing keys per environment and separate credentials for each provider. Leave OWNER_REGISTER_SECRET unset after bootstrap. Keep staging email disabled or isolated to test mailboxes. Use separate Cloudinary accounts or resources. Never copy production customer data into staging.
4. A Test key on production stops startup. For COD-only operation remove all three Razorpay settings together after resolving pending charges, refunds and webhook retries. Do not remove payment settings while reconciliation is outstanding. When enabled, require the correct key prefix, secret and independent webhook secret. Never reuse a staging webhook URL for live events.
5. Use the host secret manager. Validate with node backend/config/environment.js in a secure environment with equivalent settings. The check does not connect to Atlas. For Vercel set the project root to frontend. Only VITE_API_URL may be public. Use the corresponding HTTPS API URL. Keep production and preview settings separate. Preview deployments require a matching dedicated staging origin.
6. After approval, deploy staging first. Check readiness, exact-origin CORS, login, owner permissions, images, checkout, browser console CSP reports and signed webhook delivery. Confirm a staging token is rejected in production. After the approved rollout verify headers on the deployed storefront and monitor startup and HTTP failures. On failure retain the last healthy deployment and its matching configuration. Do not weaken TLS or repoint staging to production.

### Credential rotation

If a connection string ever entered Git history, assume exposure even after the file was deleted. Create a new least-privileged Atlas database user with a unique generated password and the same verified database target. Update the secret in the host dashboard, deploy with approval and verify readiness and authorized reads. Revoke the old user promptly and review access logs. Revoke immediately on suspected misuse. Coordinate history cleanup separately with all repository owners and replace affected backups and clones. Never copy the old URI into a ticket or a shell command.

## API logging

The API writes one JSON object per line. Information goes to standard output. Warnings and errors go to standard error. The API creates no log files. Set `LOG_LEVEL` in the backend environment and restart to change the minimum severity.

| Setting | Events included |
| --- | --- |
| `info` (default) | All levels, including successful requests and health checks |
| `warn` | Warnings including HTTP 4xx, rate limits and disabled services, plus errors |
| `error` | HTTP 5xx, interrupted requests, startup failures and background errors |

Use the response's `X-Request-ID` to find its `requestId` and any related email or upload cleanup records. Successful public catalog responses omit this header so caches cannot reuse it. Each request has a single completion or interruption record at the applicable level. The record includes a UTC timestamp, method, configured route template when available, verified role or `anonymous`, status and elapsed milliseconds. An interrupted request can have a null status or a status sent before the interruption. Check order history before repeating a write.

The application excludes raw URLs, query strings, request and response bodies, headers, IP addresses, account IDs and raw exceptions. A safe `code` on a failure can distinguish a database outage from an unavailable integration. Keep hosting logs access-controlled and configure retention with the hosting provider. Review any proxy logs separately.

## Authentication

- Set JWT_SECRET to a random value of at least 32 bytes. Startup stops before connecting to MongoDB if it is missing or too short. Rotating the value invalidates existing tokens.
- Set MFA_ENCRYPTION_KEY before deploying the backend. Hosted startup requires exactly 64 lowercase hex characters. Use the generator below, independently of JWT_SECRET. In local development the key is required for owner access. All instances serving the same owner database must agree on the encryption key. Use different keys for staging and production.
- Back up this key in a private secret manager separate from the database. Replacing it directly makes existing authenticator seeds unreadable. Plan an authenticated decrypt and re-encrypt migration before rotating the encryption key. Keep the old key available for encrypted backup restores. This release does not include a key migration tool.
- To enroll a new or existing owner, temporarily set OWNER_REGISTER_SECRET to a separate random value of at least 32 bytes on the enrollment service. A new owner uses the passcode during registration. An existing owner signs in and enters the passcode when prompted. Never share it in chat. Enter the displayed setup key in an authenticator app using time-based codes, SHA-1, six digits and a 30-second period. Verify a code, privately save the eight single-use recovery codes and sign out. Confirm a fresh login with the next code. Remove OWNER_REGISTER_SECRET and restart once enrollment is complete. Keep the MFA encryption key.
- The passcode cannot replace an enrolled factor. After losing an authenticator, use a saved code with the password for one login. Device replacement requires a separate identity-verified administrator procedure. There is no public reset endpoint. Never disable MFA or roll back to password-only access to bypass a lockout.
- To generate each value locally, run the following separately in a private terminal. Keep the output private.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

## Encryption at rest

[MongoDB Atlas encrypts storage volumes by default](https://www.mongodb.com/docs/atlas/architecture/current/data-encryption/) using AES-256 with cloud provider-managed keys. Customer-managed keys are optional. Authorized database readers can still read customer contact information, addresses and order notes. Limit database access and separately protect any exports.

The API also encrypts pending and enrolled owner authenticator secrets with AES-256-GCM bound to the owner's account ID. It stores bcrypt password hashes, keyed hashes of refresh tokens and hashes of random recovery codes and challenge IDs. Keep the matching MFA key available for authorized restores, separate from database backups.

## Database setup

Set `MONGODB_URI` in the backend environment. Use the connection string for the intended database on a writable replica set or sharded cluster. The API and seeder use the host's DNS resolver and primary reads. Both stop on standalone MongoDB because checkout, cancellation and catalog updates use transactions.

Before listening, the API waits for user, session, product and order indexes. The database account needs permission to create the required indexes. Existing indexes are retained, so allow time and disk space for index builds on the first restart. Duplicate owner accounts or conflicting indexes prevent startup. Review and resolve those conflicts before restarting. The application does not remove data or indexes automatically.

The pool uses 2 to 10 connections per server per process. Waiting for a pool connection and selecting a server each have a five-second limit. A failed response can follow a committed write. Check order history before submitting checkout again.

## Sign-in after an update

Restart the backend and frontend. Tokens require the API issuer and the matching deployment audience. Owner access tokens last 10 minutes and customer tokens last 15 minutes. Access credentials remain in tab memory. The local storage marker only coordinates session changes. Refresh credentials rotate on use and expire after a maximum of 12 hours for owners and 30 days for customers. Owner sessions end after 30 minutes without authenticated API activity. MongoDB TTL cleanup runs asynchronously. The service enforces expiry on every access. Changing a password via User.save() increments authVersion and clears pending owner verification. Future password change handlers must use this path. Registration requires at least 12 characters excluding surrounding whitespace and at most 72 UTF-8 bytes. Existing accounts retain their previous sign-in credentials.

## Rate limits behind Render

On a Render web service (`RENDER=true` and `RENDER_SERVICE_TYPE=web`), Express walks from the socket through loopback, private network and published Cloudflare proxy addresses. Rate limits use the first address outside those ranges. Elsewhere Express uses the socket address. Render supplies both settings automatically.

Restrict direct access to trusted services on the private network. Ingress must append the actual peer address or replace untrusted forwarding headers. Review the Cloudflare ranges in `config/environment.js` when the provider changes them. After deploying, check `RateLimit-Remaining` on three unauthenticated `GET /api/auth/me` requests from one stable network and one from another. Expect 401 responses and independent counters (99, 98, 97 and 99 for fresh IPv4 addresses).

## Browser access

Set `FRONTEND_URL` on the backend to the storefront's origin, such as `https://shop.example.com`. A trailing slash is fine. Production requires a single HTTPS origin at startup. Browser requests with an Origin header must match it. Outside production, localhost on ports 3000 and 5173 is also allowed.

The browser uses `http://localhost:5000/api` in development and `/api` in production by default. Route `/api` to the backend on the storefront host. If hosted separately, set the public `VITE_API_URL` in the frontend build environment to the HTTPS API base including the mount path, such as `https://api.example.com/api`. Rebuild after changes. Vite also accepts a root-relative base and permits HTTP loopback addresses for local builds. All `VITE_` settings are public.

For the current Vercel storefront with VITE_API_URL=https://mvp-project-814z.onrender.com/api, the frontend sends sign-in, MFA, refresh and sign-out through the first-party /session-api rewrite in frontend/vercel.json. Protected business requests continue to use the configured API directly. For a different deployment, use a same-site HTTPS API or change the proxy destination and matching frontend condition together. Do not point a production login at a staging host. In development use localhost consistently on both ports.

Deploy the API and UI together during a quiet period. Check the target domain, forwarded Origin and Set-Cookie handling on staging. Verify reload, logout and sign-out everywhere from two browser profiles. Confirm that an expired session returns to sign-in. Validate the proxy's client IP handling before launch. Ensure the previous API release cannot serve password-only owner logins after rollout.

Requests without Origin still go through the normal authentication and permission checks. Cookie-authenticated writes additionally require an approved Origin and the session CSRF header. The storefront can read the `Retry-After` header on rate-limited responses.

## Optional services

Missing or incomplete credentials disable the corresponding feature and produce a startup warning. Check those warnings before launch.

- Catalog image uploads and deletion require `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET`. Missing credentials return HTTP 503 for those operations.
- Gmail SMTP (default) requires `EMAIL_USER` (a mailbox) and `EMAIL_PASS` (a Gmail app password for Gmail SMTP). When disabled, orders can proceed without sending email. The default is `smtp.gmail.com` on port 587 with required STARTTLS. Port 465 uses implicit TLS. Use one mailbox for `KITCHEN_NOTIFICATION_EMAIL` and one sender for `EMAIL_FROM`, optionally with a display name such as `M Chocolates & Cakes <orders@example.com>`. Both default to `EMAIL_USER`.

### Gmail over HTTPS without a custom domain

Use a dedicated Gmail mailbox for the store. Only the store owner authorizes the sender. Customers do not sign in to Google.

1. Create a project at https://console.cloud.google.com/ and enable the Gmail API. Under Google Auth Platform configure Branding, Audience (External for personal Gmail) and Data Access. Request only `https://www.googleapis.com/auth/gmail.send`. Add the sender account as a test user during testing.
2. Create a Web application OAuth client. Its authorized redirect URI for setup is `https://developers.google.com/oauthplayground`.
3. In https://developers.google.com/oauthplayground open settings, enable **Use your own OAuth credentials**, enter that client ID and secret privately, select offline access and force consent. Authorize just the send scope above with the store mailbox. Exchange the authorization code for tokens. Keep the refresh token private. Never put tokens in chat, Git, frontend settings or screenshots.
4. Set the following backend variables together in Render after approval. Use `EMAIL_PROVIDER=gmail`, `EMAIL_USER` equal to the authorized Gmail address, `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, and optionally `KITCHEN_NOTIFICATION_EMAIL` (defaults to the sender). This mode ignores EMAIL_FROM, SMTP passwords and Resend settings. Missing OAuth credentials disable mail. Validate settings using `node backend/config/environment.js` in an environment with those settings. It does not contact Google.
5. For external apps in Testing, refresh tokens for Gmail generally expire after seven days. Before launch switch the OAuth audience to In production, meet applicable Google verification requirements and reauthorize to issue a fresh token. Gmail sending limits apply. Test customer and kitchen delivery with permission before relying on it. Messages are asynchronous with no durable retry queue.

### Resend HTTPS email on Render Free

Render Free blocks outbound SMTP ports 25, 465 and 587. For HTTPS delivery, verify your sending domain in Resend and create a sending-only key. Set these backend variables in the hosting dashboard after launch approval.

- `EMAIL_PROVIDER=resend`
- `RESEND_API_KEY` with the private sending key
- `EMAIL_FROM` with a sender at your verified domain
- `KITCHEN_NOTIFICATION_EMAIL` with the owner's single recipient mailbox

Keep the key out of Git and frontend settings. With Resend selected, a missing key disables email, and missing or invalid addresses with a configured key stop startup. SMTP settings are ignored. Run `node backend/config/environment.js` to check settings without sending. Provider acceptance does not guarantee inbox delivery. Email remains asynchronous and has no persistent retry queue. Verify delivery to both customer and kitchen with approval before launch.

### Availability

After deploying this version, open the Render web service's **Settings → Health Checks** and set **Health Check Path** to `/api/ready`. Verify a 200 response with `{"success":true,"status":"ready"}` and no `RateLimit-Remaining` header before enabling frequent checks.

- `/` and `/api/health` return 200 when the API process can respond, even during a database outage.
- `/api/ready` checks for a writable MongoDB replica set or sharded cluster with session support. The database command has a two-second timeout. A failed check returns 503 with `{"success":false,"status":"unavailable"}`. Concurrent probes share the same in-flight check. The next probe after completion checks again.

All three routes support GET and HEAD, send `Cache-Control: no-store` and leave the storefront quota available. Readiness does not test payment, email or upload providers.

## Payment compatibility

Online checkout needs both RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET. Without them new card and UPI orders return 503 before inventory is reserved. COD and retrieval of an already committed checkout remain available. Use test credentials for local checkout.

Enable automatic capture in Razorpay. After verifying the checkout signature, the server fetches the payment and checks the payment ID, stored gateway order ID, amount in paise, INR currency, capture and refund status. Until capture is confirmed, the order stays pending. Retry verification in the same browser session. If the session was lost or the buyer was charged, reconcile the order in the Razorpay dashboard before attempting another payment.

### Razorpay rollout and refunds

1. Keep Test Mode selected. In Account & Settings → Payment Capture, check that automatic capture is enabled. A Test payment must reach Captured before the order can be confirmed. Authorised alone is insufficient.
2. Use the matching Test key pair on an isolated backend with a disposable database and email disabled. Generate an independent random webhook secret of at least 32 characters without whitespace in a password manager. Save it privately as `RAZORPAY_WEBHOOK_SECRET` on the backend. Keep all secrets out of Vite, source control, logs and chat. Run `node backend/config/environment.js` locally with the intended environment. Resolve any warning about online payments or refund sync. This check only validates configuration.
3. After approval, deploy the matching backend and frontend. Check `GET /api/ready` returns 200. In Razorpay Test Mode under Webhooks, add the public HTTPS backend URL ending in `/api/payments/webhook`, enter the same webhook secret and select `payment.captured` and `refund.processed`. Do not use the frontend URL. A missing or invalid secret leaves webhook recovery disabled. Requests must preserve the exact JSON bytes, with a 10 KiB limit.
4. After approval, use Razorpay test instruments to check card and UPI success, dismissal and retry. Match the order ID, payment ID, INR total, Captured status and one confirmed order. Repeat with the browser callback interrupted. Check webhook delivery returned 200, refresh order history, then verify only one reservation and one confirmation. Review pending and failed deliveries in the dashboard. Reconcile against actual orders even after a 200 because unrelated events are acknowledged.
5. For a paid order cancel only in placed or confirmed. Verify stock returns once. Cancellation never transfers funds. The owner checks the payment ID, remaining balance and any pending refunds in Razorpay before initiating a refund there. Test partial then remaining refunds. Refresh both views after each processed event and check the amount and final Refunded status. A late capture on a cancelled order needs the same review. A refund by itself never cancels fulfillment or restores stock.
6. For missing events, compare the stored gateway order ID, transaction, currency and total in the dashboard, resolve the delivery error, then replay the event where available. Check pending refunds, ambiguous IDs, legacy orders and mismatched totals manually. Never ask the buyer to pay again while a debit is unresolved. Reconciliation checks up to 100 refund records per payment and rejects inconsistent totals.
7. Resolve all pending payments and refunds before switching modes. Keep Test and Live databases, keys and webhook secrets separate. After explicit launch approval confirm account activation, automatic capture and the Live webhook in Live Mode. Verify the approved live deployment and monitor the first authorized payment. If verification fails, pause new online checkout and reconcile existing payments before changing credentials.

## Local verification

Run these commands from the project root using Node.js 24 or newer. On a fresh checkout, install dependencies first with `npm --prefix backend ci` and `npm --prefix frontend ci`.

```sh
npm --prefix backend test
npm --prefix frontend test
npm --prefix frontend run build
```

The first two commands need no MongoDB server or provider credentials. Use the npm scripts so the backend test runner clears inherited application settings before loading the application. The CLI tests ignore local environment files. Tests use synthetic users and simulated providers. The frontend build uses the normal public build settings.

### MongoDB integration tests and backend coverage

Use a disposable, writable MongoDB replica set on your own machine. Set `AUTH_TEST_PORT` in the terminal to its actual TCP port. The examples assume port 27017. In PowerShell use `$env:AUTH_TEST_PORT = '27017'`. In Bash or Zsh use `export AUTH_TEST_PORT=27017`. Do not put a connection string or Atlas address here.

```sh
npm --prefix backend run test:integration
npm --prefix backend run test:coverage
```

The integration suite connects directly to 127.0.0.1. It creates randomly named databases, exercises real transactions and removes those databases during cleanup. A missing or invalid port, a standalone server or an unavailable replica set fails the run. The suite covers simultaneous checkouts, cancellation during a kitchen update, payment retries, catalog edits, repeated seeding, startup and indexes.

The coverage command runs both backend suites together. Use it on its own when you want the combined report. Node reports line, branch and function coverage for loaded application files, excluding tests and test helpers. This report does not measure browser behavior or external provider availability.

Signing out deletes the current server session. Signing out everywhere deletes all of the account's sessions. A deleted session cannot authorize another protected request even if the JWT remains within its lifetime. Requests already in progress may finish.
