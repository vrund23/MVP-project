# Configuration, authentication and authorization

## Apply to a local checkout

Merge the changed files into the project root after checking for local edits. Keep existing private settings. Use Node.js 24 or newer and run `npm ci` in each application folder on a fresh checkout.

For local development copy `backend/.env.example` to `backend/.env` if you do not already have one. Use the hosting provider's secret store in production. The API and catalog seeder read the backend file regardless of the working directory. Variables supplied by the host take precedence, including empty values. Keep actual credentials out of version control, example files, frontend settings and logs. Restart the API after changing settings.

From the project root run `node backend/config/environment.js` before starting the API. This checks local settings and lists disabled services without contacting them. A passing check does not verify credentials, MongoDB availability or delivery of emails. The first invalid required setting stops startup before the database connection. The seeder needs only `MONGODB_URI` and writes to the database when run.

Set `NODE_ENV` to `development` (default), `test` or `production`. Set `PORT` to a decimal TCP port (default 5000). Zero requests an automatically allocated port for testing.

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
- Only to register the first owner, set OWNER_REGISTER_SECRET to a different random value of at least 32 bytes. Use that value in the owner passcode field. Remove the variable and restart the backend after registration. Existing owners can sign in without it.
- To generate each value locally, run the following separately in a private terminal. Keep the output private.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

## Database setup

Set `MONGODB_URI` in the backend environment. Use the connection string for the intended database on a writable replica set or sharded cluster. The API and seeder use the host's DNS resolver and primary reads. Both stop on standalone MongoDB because checkout, cancellation and catalog updates use transactions.

Before listening, the API waits for user, product and order indexes. The database account needs permission to create the required indexes. Existing indexes are retained, so allow time and disk space for index builds on the first restart. Duplicate owner accounts or conflicting indexes prevent startup. Review and resolve those conflicts before restarting. The application does not remove data or indexes automatically.

The pool uses 2 to 10 connections per server per process. Waiting for a pool connection and selecting a server each have a five-second limit. A failed response can follow a committed write. Check order history before submitting checkout again.

## Sign-in after an update

Restart the backend and frontend. Existing owners with old 30-day tokens must sign in again. Owner tokens last 12 hours and customer tokens last 30 days. Registration requires at least 12 characters excluding surrounding whitespace and at most 72 UTF-8 bytes. Existing accounts retain their previous sign-in credentials.

## Rate limits behind Render

On a Render web service (`RENDER=true` and `RENDER_SERVICE_TYPE=web`), Express trusts one proxy hop. The API, login and checkout limits use the rightmost address in `X-Forwarded-For`. Elsewhere Express uses the socket address. Render supplies both settings automatically.

This assumes every public request goes through an ingress that appends or overwrites the rightmost address with the client IP. After deploying, check the `RateLimit-Remaining` header on two unauthenticated `GET /api/auth/me` requests from one network and one from another. Expect 401 responses and independent counters (99, 98 and 99 for fresh IPv4 addresses). If they share a counter, verify the actual ingress chain before changing proxy trust.

## Browser access

Set `FRONTEND_URL` on the backend to the storefront's origin, such as `https://shop.example.com`. A trailing slash is fine. Production requires a single HTTPS origin at startup. Browser requests with an Origin header must match it. Outside production, localhost on ports 3000 and 5173 is also allowed.

The browser uses `http://localhost:5000/api` in development and `/api` in production by default. Route `/api` to the backend on the storefront host. If hosted separately, set the public `VITE_API_URL` in the frontend build environment to the HTTPS API base including the mount path, such as `https://api.example.com/api`. Rebuild after changes. Vite also accepts a root-relative base and permits HTTP loopback addresses for local builds. All `VITE_` settings are public.

Requests without an Origin header still go through the normal authentication and permission checks. The storefront can read the `Retry-After` header on rate-limited responses.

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

Resolve any in-flight online payments before switching versions. A callback for an older order without a stored Razorpay order ID cannot be matched safely. Check the gateway record before retrying a payment. A signed checkout callback is separate from settlement, capture, webhook reconciliation and refunds. Cancellation restores inventory and does not issue a refund.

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

Signing out clears the token from browser storage. A previously copied bearer token can remain valid until expiry, account deletion, a role change or signing key rotation. The server checks the current account on each protected request.
