# Order jobs and scheduled work

The API saves jobs in MongoDB with the order or payment change. If the jobs cannot be saved, the transaction rolls back. No external provider runs in that transaction. Each order, event and action combination is unique. The API starts processing due jobs after startup unless JOB_WORKER=external. No Redis, separate message broker, public cron route or new secret is required.

## Staging rollout

1. Check the deployment target, Atlas access, email sender and kitchen mailbox. Use a separate staging database, Razorpay Test Mode and controlled test inboxes. Starting a worker can send **real emails** if a provider is configured. Keep email disabled for offline testing. No email jobs are created for events that occur while mail is disabled. Existing jobs wait if their provider is disabled.
2. Use the same backend release and configuration for all processes. Keep the signed Razorpay webhook enabled. The scheduled checks require valid API credentials and a separate webhook secret. Check both the API and worker startup logs for disabled integrations.
3. Allow the API to initialize the jobs collection and its indexes on the writable replica set before sending traffic. No manual migration or replay of historical orders is required. Only new events create work.
4. In an approved staging test, check one COD receipt and kitchen ticket, a status change and a cancellation. Check captured payment and refund state against Razorpay Test Mode. Verify the queue drains and no emails repeat on checkout replay. Monitor failures and overdue work. Future reminders and payment checks normally stay queued.

## Worker options

With JOB_WORKER unset, the web service polls every five seconds while awake, up to 25 jobs per batch. It stops claiming work on shutdown. Leases prevent concurrent claims. Several API instances can share the same queue. A sleeping web service cannot guarantee a deadline. Outstanding jobs survive sleep and restarts.

For predictable timing, arrange an always-on process or a private scheduler. An external scheduler can run this example every minute with the same protected backend configuration. Check the paths and provide settings through the host's secret manager. Prevent overlapping scheduler runs. Each invocation handles up to 25 jobs. Check the due count and the scheduler exit status. An individual failed job is tracked in MongoDB even when the batch command succeeds.

```cron
* * * * * /usr/bin/node /srv/store/backend/maintenance/jobs.js once
```

Set JOB_WORKER=external on the API only after the separate runner is working. Removing the setting restores the built-in worker on restart. If an immediate pause is needed, stop the external schedule as well. The API continues recording new jobs in external mode. Never copy a production queue to staging or start a second release against another environment's database.

## Schedule and safety

| Trigger | Work |
| --- | --- |
| COD placement or verified capture | Separate buyer receipt, kitchen ticket and low-stock check. The kitchen gets one stock summary per order when purchased variants have three or fewer units remaining. |
| Owner status transition or cancellation | Notify the stored buyer. Skip superseded updates, cancelled tickets and inactive reminders when reloading the order. |
| Upcoming pickup or delivery | One kitchen reminder 24 hours before the chosen slot in India time. Orders already inside that window use the initial ticket. |
| Pending online checkout | Check every 10 minutes for up to one day. After 15 minutes send one kitchen review notice if still pending. No automatic cancellation or stock release. |
| Captured payment | Check after 15 minutes and again after a day. Signed webhooks remain the primary source of later changes. |
| Online cancellation or detected partial refund | Recheck at 15-minute intervals during the first day of the watch, then every six hours up to seven days. An outstanding paid cancellation then requires review. |
| Finished work | MongoDB expires done, skipped and manually resolved jobs after seven days using its TTL monitor. Failed jobs remain for review. |

Checks fetch payment details from the configured account and validate the gateway order, payment ID, currency, amount and capture. Refund totals must match processed provider records. Jobs never create charges or issue refunds. Cancellation and restocking still require the existing authorized transaction.

Keep daily encrypted backups on the separate maintenance host described in [Database operations](DATABASE-OPERATIONS.md). The application backup omits jobs to avoid sending old messages after recovery. Provider snapshots can include jobs, so isolate a restored database, disable workers and review queued actions before reconnecting providers.

## Operations

Run from the project root on a trusted host with backend settings. The status command prints counts, due work and up to 50 failed jobs with internal references. Keep its output private.

```sh
npm --prefix backend run jobs:status
```

The owner dashboard shows the number of failed jobs on load, on focus and on manual refresh. A missing count during an outage is shown as unavailable. The owner-only endpoint GET /api/orders/jobs/summary returns just the count. The protected CLI reports up to 20 recent failure and recovery events per listed job. Only a job in the failed state can be retried or resolved.

Temporary failures retry after 1, 2, 4 and 8 minutes plus up to 25% random jitter, up to five attempts total. A longer provider Retry-After takes precedence up to one day. Waiting behind an open circuit does not consume an attempt. A lost acknowledgement can still mean successful delivery. The system cannot guarantee exactly-once delivery across a provider outage.

- **DELIVERY_UNKNOWN** or **LEASE_EXPIRED** means a submission may already have succeeded. Check provider delivery history, the order and its current state first. Never retry a confirmed delivery. An expired three-minute claim on a safe gateway read is retried within the attempt limit.
- **PROVIDER_REJECTED** means a permanent provider rejection. Verify the destination, account permissions and credentials first.
- **RETRIES_EXHAUSTED** means check credentials and provider health before replaying.
- **REVIEW_REQUIRED** means check the order, buyer address or outstanding refund. Resolve the underlying problem before replaying.

To requeue one confirmed failed job, replace JOB_ID with its 24-character job ID from the status command. The command only accepts failed jobs. An active worker may pick it up immediately.

```sh
npm --prefix backend run jobs:retry -- JOB_ID
```

For an email marked DELIVERY_UNKNOWN or LEASE_EXPIRED, ordinary replay is blocked. Check provider records, the current order and any in-flight worker. Only after confirming that the earlier send did not succeed, use the explicit override below. If the provider already delivered it or the action has been handled separately, use resolve instead. Resolution records the decision and does not change order, payment or inventory state.

```sh
npm --prefix backend run jobs:retry -- JOB_ID --confirmed-unsent
npm --prefix backend run jobs:resolve -- JOB_ID
```

To run one batch manually on an approved target, use the command below. This can send mail and update payment records.

```sh
npm --prefix backend run jobs:once
```

## Reliability and recovery

The checkout key already supplied by the storefront identifies one normalized cart for one customer. Keep that key for retries. Clients that omit the optional key cannot deduplicate separate checkout submissions. Never switch an existing online order to COD automatically.

A MongoDB claim reserves Razorpay creation before the outbound call. A competing request may receive 409 while the first is running. After an uncertain result, allow 60 seconds for the claim to expire. The next request or scheduled check looks up the receipt and verifies the local order reference, amount and currency. An expired claim permits a lookup only. The worker never creates a gateway order. If no unique matching receipt can be verified, check the Razorpay dashboard and the local order before resolving the issue. Do not clear the claim, resend a charge, or release stock on the strength of a timeout. If an unpaid abandoned order is confirmed, use the normal authorized cancellation flow where eligible.

The API uses independent in-memory circuit breakers for gateway order creation, payment reads, email and catalog uploads. After three consecutive transient failures, calls pause for 30 seconds. Throttling or a provider retry hint can pause calls sooner. A single request probes recovery in each process. A restart clears that process's counters. MongoDB order claims, queued work, worker leases and failure history survive a process restart. Short-lived external runners share database safeguards but do not share circuit state.

When online checkout is paused, new COD purchases remain available. A valid checkout replay can still return its existing order. Independent payment verification and refund checks continue when their provider is available. A mail outage leaves work queued or held for review. Catalog reads remain available when uploads fail. Database outages must fail closed for transactions. Keep the existing Render readiness check on /api/ready.

For staging verification, use the local test suite with a disposable replica set first. Check the configured database and payment mode before any separately approved hosted exercise. Deploy the backend before the dashboard where possible. An older backend may show an unavailable job count until it is upgraded.
