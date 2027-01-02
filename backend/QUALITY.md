# Checking a store release

Work from the repository root with the latest Node 24 patch, Docker Compose v2 and k6 2.4.0. The CI runner installs its own checksum-verified k6 binary. Local checks use the application's normal middleware and a disposable MongoDB replica set. Never point the fixture port at a database that contains store data.

## Windows PowerShell

```powershell
npm --prefix backend ci --ignore-scripts
npm --prefix frontend ci --ignore-scripts
npm --prefix backend run quality
docker compose -p mchocolates-quality up --wait mongo
```

Stop if the port is already in use or Compose fails. Once the disposable instance is healthy, run the following commands in the same terminal.

```powershell
$env:AUTH_TEST_PORT = "27869"
npm --prefix backend run test:coverage
npm --prefix backend run test:performance
npm --prefix backend run test:k6
npm --prefix frontend test
npm --prefix frontend run build
node --test ops/release.test.mjs
docker compose -p mchocolates-quality down -v
Remove-Item Env:AUTH_TEST_PORT
```

Use `npm --prefix backend run test:section-h` for a faster targeted rerun while the database is available. The full coverage run includes these tests. On macOS and Linux use `export AUTH_TEST_PORT=27869` and `unset AUTH_TEST_PORT`. Cleanup removes only this Compose project's disposable data.

## What each check establishes

- **H1.** CI and release jobs select Node from the backend version file. Both application manifests declare the same major. The quality command checks the actual local runtime. The restart test starts two fresh API processes with environment-only configuration and checks that an existing database-backed session works on both. Existing startup tests check indexes and shutdown. Render can override version files through NODE_VERSION. Verify the actual runtime in staging build logs after an approved deployment. Keep customer data, uploads and durable jobs outside the application filesystem. Keep secrets in the host secret store.
- **H2.** The OpenAPI 3.1 document in `openapi.json` describes JSON and multipart requests under /api. Validate schema references locally. Route discovery checks documented methods. Tests send storefront requests using the actual frontend API client through a loopback transport, check selected request and response shapes and exercise signed simulated payment callbacks. Update the spec with the implementation. After the first baseline, pull requests use oasdiff to block error-level incompatibilities against the base commit. For intentional breaking changes, preserve the existing route while introducing and testing the successor.
- **H3.** The isolated k6 test sends 12 browsing requests followed by a burst of 60 across 12 virtual users. It requires 72 correct responses, zero HTTP failures and a burst p95 below 2 seconds. The separate Node benchmark checks 48 catalog requests and eight checkouts with simulated providers. Its p95 limits are 2 and 5 seconds respectively. These are initial regression limits on local fixtures. Establish real capacity and business latency targets separately. The final-unit test races purchases, replays the winning key and repeats cancellation. Inventory and order integrity must hold even under contention.
- **H4.** A database disconnect should make readiness return 503 while liveness stays at 200. The test explicitly reconnects and checks the prior account and order. An upload adapter simulation exercises failure, circuit opening and recovery. Existing suites cover payment uncertainty, throttled mail and abandoned worker leases. No live faults or external transactions are required.
- **H6.** The privacy checks use synthetic records to test customer isolation, authorized owner access, no-store responses, password and refresh-token handling, logout deletion, TTL indexes and data minimization in logs, jobs and payment records. Account creation alone grants no marketing permission. MongoDB TTL cleanup is asynchronous. Order deletion and legal retention periods require a separate business decision.
- **H7.** ESLint checks backend JavaScript. Prettier covers the new quality scripts, Section H integration tests and lint configuration to avoid a legacy reformat. The backend coverage run fails below 95% lines, 90% branches or 95% functions. Keep the Store regression and security check required on main.

## Privacy and launch review

Before collecting real customer data, record each purpose, recipient, retention period and deletion owner. Limit delivery and allergy details to fulfillment. Review customer notices, explicit marketing opt-in and withdrawal, applicable Indian data protection obligations, grievance handling and the approved access, correction and erasure process. Rehearse those requests with synthetic records, including copies stored by email providers, backups and any legal retention exceptions. Never solicit card details or authentication secrets in notes. Use hosted payment entry and confirm applicable PCI DSS responsibilities with the payment provider. Review access logs and incident reporting procedures. Automated tests do not establish legal compliance, a penetration-test result or production capacity.
