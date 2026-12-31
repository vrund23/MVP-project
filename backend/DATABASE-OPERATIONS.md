# Database operations for M Chocolates & Cakes

Use Node 24 or newer with the backend dependencies installed. Run the npm commands from the repository root. The API never runs migrations, backups or recovery jobs at startup. Keep these commands on a trusted maintenance host. No new API or Vercel environment settings are required.

## Before connecting

1. In Atlas, check the project, cluster, database name, tier, backup schedule, latest successful snapshot and restore options. Record the actual recovery window. A replica set also replicates accidental deletions. Keep an independent, protected backup.
2. Use separate credentials per database and task. Grant database-scoped read access for backups and checks, including listing collections and indexes. Use database-scoped read/write for approved migrations. Allow only the maintenance host's necessary IP address. Keep production access separate from staging.
3. Use a secret manager to supply the following variables, or point DB_OPERATIONS_FILE to a private dotenv-format file outside the checkout. When supplied, this file replaces shell database settings. The CLI never loads the API's .env automatically. Keep credentials and backup keys out of Git, screenshots and command arguments.

| Variable | Purpose |
| --- | --- |
| STORE_ENV | staging or production for Atlas. Use local only for an isolated local replica set. |
| EXPECTED_DB_NAME | Exact source database name, for example mchocolates_staging. Only staging uses the _staging suffix on Atlas. |
| MONGODB_URI | Authenticated Atlas SRV connection with the explicit database path. Local drills require 127.0.0.1 or ::1, directConnection=true and a database ending in _local or starting with store_test_. |
| BACKUP_DIR | Absolute private path on persistent storage outside the checkout. Use a different directory per source. |
| BACKUP_ENCRYPTION_KEY | Independent random 32-byte key encoded as 64 lowercase hex characters. Keep recoverable copies separately in a secret manager. Retain older keys until the associated backups expire. |
| RESTORE_MONGODB_URI | Only for drills. Use an isolated, access-controlled local MongoDB server on 127.0.0.1 or ::1 with directConnection=true and permission to create a new recovery database. |

Generate the backup key once in a private terminal and store the result securely. Never reuse the JWT or MFA keys. The original MFA key is also required when a restored store serves users.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

## Staging preflight and backup

In PowerShell, set the path to your own protected operations file. In Bash use export DB_OPERATIONS_FILE=/secure/store-staging.env instead.

```powershell
$env:DB_OPERATIONS_FILE = 'C:\StoreOps\staging.env'
npm --prefix backend run db:check
npm --prefix backend run db:migrate
npm --prefix backend run db:backup
```

The first command reports writable session support, topology, advertised members when available and configured pool limits. It does not report secondary lag or prove failover. Check Atlas metrics for replication lag, elections, connections and query latency. Each client uses 2–10 pooled connections per server plus monitoring sockets. Allow for every process and overlapping deploys. The driver uses primary reads, majority write concern and supported read/write retries. Avoid retrying a whole checkout automatically.

The second command is a read-only plan. The last creates an authenticated AES-256-GCM archive, reads it back and prints a filename and counts. A nonzero exit means the operation failed. Monitor failures and late backups. Ignore incomplete .partial files. No archive should be the only copy of the database.

The export reads a transaction snapshot of regular application collections, including migration history. It excludes sessions, pending MFA challenges, background jobs and system collections. After a restore, reconcile outstanding payments, stock and notifications manually before opening the store. See JOBS.md. Index definitions are read separately. Pause collection and index changes during backup. This small-store tool rejects more than 64 MiB of raw documents or unsupported collections such as views and collections with custom options. Switch to provider snapshots or supported MongoDB backup tools before reaching the limit. Account for memory and transaction time limits. Cloudinary assets, platform configuration, secrets and Razorpay records require separate recovery arrangements.

## Schedule and retention

After an approved staging drill, schedule the backup command on an always-on trusted host with persistent encrypted storage. Never depend on a sleeping web instance or ephemeral deploy filesystem. Example daily cron entry, using absolute paths to the installed Node binary and release directory:

```cron
15 2 * * * DB_OPERATIONS_FILE=/secure/store-staging.env /usr/bin/node /srv/store/backend/maintenance/cli.js backup
```

On Windows use Task Scheduler with a daily trigger under the restricted maintenance account. Run powershell.exe with the following arguments, substituting the installed paths. Enable retries on failure and prevent overlapping runs.

```text
-NoProfile -NonInteractive -Command "$env:DB_OPERATIONS_FILE='C:\StoreOps\staging.env'; & 'C:\Program Files\nodejs\node.exe' 'C:\Store\backend\maintenance\cli.js' backup; exit $LASTEXITCODE"
```

Suggested starting policy for review: keep 30 daily copies in separate access-controlled storage with versioning and retention rules. Confirm successful off-host copy and alert on failed jobs or no fresh archive within 25 hours. The command never deletes old archives. Daily snapshots alone can lose up to a day's orders. Choose a shorter interval or Atlas point-in-time recovery if the business requires less data loss. Test recovery monthly and before major changes.

## Recovery drill

Use a private machine with encrypted disk and a separate local database instance. Use the matching source name, environment and backup key. Verification and restoration do not connect to the source URI. Substitute the actual archive path from the backup destination.

```powershell
npm --prefix backend run db:verify -- "C:\StoreBackups\archive.mcb"
npm --prefix backend run db:restore -- "C:\StoreBackups\archive.mcb"
```

Restore creates a fresh mcc_restore_ database, rebuilds saved indexes and verifies counts. It cannot overwrite a named target. If a restore fails, quarantine any partial recovery database. Successful restores contain sensitive records. Limit access and remove drill copies under the retention policy.

For a real incident, stop writes and preserve the affected database first. Restore into isolation, compare counts and indexes, validate users, orders, stock, cancellations, checkout keys, refunds and dietary requests, and reconcile newer payments with Razorpay. Account for password and MFA changes since the snapshot. Keep notifications and payment calls disabled during drills. Record the recovery time and data gap. Obtain approval before promoting recovered data to a new verified Atlas target or switching application settings. Recheck readiness, login and catalog, then resume writes. Keep the previous target for incident review.

## Versioned migrations

Start with the read-only plan above. Version 001 adds authVersion 0 only to older users missing it. Existing versions and password hashes stay unchanged. No data transfer from the old test database is involved. If nextAffected is zero the application already works without this backfill.

During an approved maintenance window, pause writes, verify the target, ensure a recovery drill has passed and review the migration. Each write command first creates and verifies a fresh backup. Example staging commands follow. Run rollback only when explicitly reverting the last applied version.

```powershell
npm --prefix backend run db:migrate -- apply 001-user-auth-version mchocolates_staging
npm --prefix backend run db:migrate
```

```powershell
npm --prefix backend run db:migrate -- rollback 001-user-auth-version mchocolates_staging
```

History records and updates commit in one transaction. Repeated apply skips the data change. An unexpected history checksum, out-of-order request or rollback conflict stops the operation. Inspect the plan after any interrupted command. Never reset user versions manually. Append new versions in order, keep released functions immutable and test both directions on fixtures. The first version stops above 10,000 affected accounts so larger changes can be reviewed and batched.

## Catalog cache and regression checks

Public product responses use ETags with mandatory revalidation. The browser can reuse an unchanged response after a 304. MongoDB is still queried. Owner catalogs, account data, orders and errors must remain no-store. Recheck price, stock, hide and unhide on staging. See AUTH-SETUP.md for the disposable loopback test suite. Never run election or outage drills on a shared cluster without a separate approved plan.
