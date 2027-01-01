# Releasing M Chocolates & Cakes

**Start on a branch.** Open a pull request to main and wait for **Store regression and security**. Existing Render and Vercel Git integrations can deploy a merge independently of GitHub Actions. Check their settings before merging. Copying these files does not change any provider settings.

## Local checks

Use Node 24, npm and Docker Compose v2 with Linux containers. From the project root in PowerShell run

```powershell
npm --prefix backend ci --ignore-scripts
npm --prefix frontend ci --ignore-scripts
docker compose up --build --wait --wait-timeout 150
node ops/smoke.mjs local
$env:AUTH_TEST_PORT = "27869"
npm --prefix backend run test:coverage
npm --prefix backend run test:performance
node --test ops/release.test.mjs
npm --prefix frontend test
npm --prefix frontend run build
docker compose down -v
Remove-Item Env:AUTH_TEST_PORT
```

On macOS or Linux use `export AUTH_TEST_PORT=27869` and `unset AUTH_TEST_PORT`. Stop if Compose fails or a port is busy. The test runner creates and drops random test databases on loopback. To run just MongoDB, use `docker compose up --wait mongo`. No host installation of mongod or mongosh is needed.

Compose starts a single-node transaction-capable replica set on 127.0.0.1:27869 and the API on 127.0.0.1:5000. Use only on a trusted local machine. MongoDB has no password. Keep this stack separate from store data. Development signing and MFA keys change on restart. Payments, email, owner enrollment and uploads have no credentials. The catalog starts empty. The cleanup command discards this project's local volumes.

## Set up once, with approval

1. Protect main with reviewed pull requests, including reviews for changes to workflows, release scripts and infrastructure. Require **Store regression and security**. CI has no deployment credentials. It audits both lockfiles, blocks high or critical findings, scans the current source with Gitleaks, lints the workflows, starts the containers and runs the tests and build. Review weekly Dependabot PRs. Keep the checksum-pinned scanner and linter versions current manually.
2. Enable GitHub secret scanning and push protection where available. For CodeQL, use GitHub default setup or enable advanced setup with repository variable `ENABLE_CODEQL=true` if supported. Use one mode. Configure code scanning merge protection for findings. The optional analysis job uploads results and does not itself enforce severity thresholds.
3. Review the Render Blueprint diff in Works Office. It targets two existing Node web services on the free plan in Oregon. Check names, repository, branch, build filters, root directory and service IDs. Stop on any unexpected new service, replacement, region, cost or environment change. A Blueprint sync can change settings and trigger builds. Keep sync manual. For existing services, configuring the equivalent settings in the dashboard is also supported.
4. Confirm the intended environments **before** adopting the Blueprint. It assigns `mchocolates-staging` to staging and `MVP-project` to production. If the latter still uses staging credentials or test payments, postpone production adoption. Both run with NODE_ENV=production. Use separate database-scoped Atlas users and named databases. Match the URI database path to EXPECTED_DB_NAME. Only staging ends in _staging. Use different JWT and MFA keys per environment and preserve enrolled users' MFA keys. Set each FRONTEND_URL to its allowed HTTPS origin. Keep provider settings in Render. Review existing values manually because sync:false does not populate existing services on later syncs. Keep billing, payment and email testing separate from real transactions.
5. Before turning on releases, disable automatic Render deploys for both services. Leave Vercel's native build separate. Check the Vercel preview on the PR. For a coordinated launch, hold Vercel production promotion until the compatible API is ready. A main-branch frontend deploy can otherwise precede the API. Verify the public API base and session rewrite target refer to the same environment.
6. In GitHub Settings → Environments, create `staging` and `production`, restricted to main. Require production reviewers and prevent self-review. If protections or suitably restricted credentials are unavailable, keep automated production releases disabled and use reviewed manual promotion. Use environment secrets named `RENDER_API_KEY` with the least access available. Staging needs access only to staging. Production must also read staging to verify the tested release. Never give staging credentials production deploy access. Keep keys out of repository variables, Vercel and PR jobs.
7. Under GitHub Actions variables set repository variables `RENDER_STAGING_ID` and `RENDER_PRODUCTION_ID` to the respective Render service IDs. Set `ENABLE_RENDER_RELEASES=true` only after the staging setup is reviewed. Leave `ENABLE_PRODUCTION_RELEASES` unset until a staging rehearsal and production approval are complete.

## Promote one commit

- In Actions → Release API → Run workflow, select main and leave the SHA input blank for staging. CI reruns. The workflow checks the current main commit and the target service, records the previous live deployment ID and SHA, deploys the tested SHA, waits for Render to report it live and verifies the public API. An already-live SHA only runs verification. This workflow expects an existing live deployment for rollback.
- Check readiness, logs and the storefront preview. An empty catalog can pass the API contract check. Verify the expected catalog separately. Smoke checks make public GET requests only. They do not verify provider credentials or perform checkout, refunds or email delivery.
- For an approved production release, enable `ENABLE_PRODUCTION_RELEASES=true`, rerun with the full current 40-character main SHA and review the production environment approval. Staging must pass again. The production job rechecks main and staging before deploying. Confirm that the production job actually ran. Skipped jobs do not indicate a deployment.
- Record the previous and new deployment IDs and SHAs, Vercel release, config changes and any migration version. Check 5xx rates, readiness, webhook failures and queued jobs. Run `node ops/smoke.mjs staging` or `node ops/smoke.mjs production` to repeat checks.

## Basic rollback

1. If a job fails or times out, pause promotions. Inspect the specific deployment in Render. A timed-out request can still have succeeded. Avoid another deploy until its outcome is known. Failed smoke checks stop the workflow but cannot undo an already live release.
2. If the new version is serving errors, get rollback approval and select the recorded last healthy deployment in Render's deploy history. Check current environment settings and database compatibility first. Restore the matching Vercel deployment if required. Check whether provider auto-deploy settings changed after rollback.
3. Run the smoke checks again and verify the affected customer and owner flows with safe test data. Check pending jobs and payment events before resuming. Fix or revert the bad commit through a reviewed PR.
4. Keep database changes backward compatible across releases. Rehearse migrations in staging with verified backups. Follow the database operations runbook for separately approved recovery. An application rollback does not restore the database, undo payments or retract emails. Never restore an old snapshot over newer orders as an automatic rollback.
