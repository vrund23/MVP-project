# Storefront API

All paths start at the API origin. Send the signed-in account’s bearer token in the
`Authorization` header for protected operations. Use `application/json` for the
request bodies below. The JSON size limit is 10 KiB.

## Authentication

- POST /api/auth/register returns 201. POST /api/auth/login returns 200 on successful password verification. Customers receive a session. For an existing unenrolled owner, needsPasscode means repeat login with ownerPasscode. Owner registration also requires that passcode.
- A challengeId response grants no session. On first setup, store setupKey privately in an authenticator. POST /api/auth/mfa with challengeId and code as strings. A challenge lasts five minutes, allows five verification attempts and is superseded by a newer challenge. Use a six-digit authenticator code or an unused 32-character lowercase hex recovery code. The first successful enrollment returns recoveryCodes once.
- Session responses contain token, expiresIn in seconds, sessionId and user. Keep the access token in memory and include credentials on requests that set or use the HttpOnly refresh cookie. Session responses use Cache-Control no-store.
- GET /api/auth/csrf returns csrf for the current cookie. Send it as X-CSRF-Token with an approved Origin, credentials and an empty JSON object on POST /api/auth/refresh, /api/auth/logout or /api/auth/logout-all. The last also needs the matching bearer token. Refresh rotates the cookie and invalidates the previous proof. Serialize refreshes across tabs. Both logout operations return 204. Business API writes use bearer authentication only. Razorpay webhook verification uses the signed raw request body.

## Finding resources

A successful creation returns `201 Created` with a root-relative `Location`.
Use the API origin when resolving this header, especially when the storefront
runs on a different host.

| Creation | Follow with GET | Who can read it |
| --- | --- | --- |
| `POST /api/auth/register` | `/api/auth/me` | The registered account after sign-in and any required MFA |
| `POST /api/products` for a visible item | `/api/products/{id}` | Anyone while the item is visible |
| `POST /api/products` for a hidden item | `/api/products/owner/catalog/{id}` | Owner only |
| `POST /api/orders` | `/api/orders/{id}` | Buyer or owner |

The owner can read all products at `GET /api/products/owner/catalog`.
Public catalog responses require cache revalidation. Private responses use
`Cache-Control: no-store`.

## Changing products and orders

| Request | Access and behavior |
| --- | --- |
| `PATCH /api/products/{id}` | The owner sends changed fields, such as `{"isAvailable":true}`. Include the product’s last `updatedAt` as `expectedUpdatedAt` to detect concurrent edits. |
| `DELETE /api/products/{id}` | The owner hides the product. Its order references and inventory remain intact. |
| `PATCH /api/orders/{id}` | The owner may supply `orderStatus`, `paymentStatus`, or both. Online payments still require gateway verification. |
| `PUT /api/orders/{id}/cancellation` | The buyer or owner sends `{}` or a text `reason` after explicit confirmation. Only placed and confirmed orders can be cancelled. |

A product patch can omit the entire `variants` field. If supplied, it replaces
the list. Send all retained variants with their `variantId` and editable fields.
Omit database IDs. Omitted stock on a retained variant keeps the current count.
An unsupported patch field rejects the entire request.

Existing clients can continue using `PUT /api/products/{id}`,
`PUT /api/orders/{id}/status`, and `PUT /api/orders/{id}/cancel`.
Use `OPTIONS` to discover supported methods. The `Allow` header lists them,
and `Accept-Patch` identifies the patch format where supported.

## Order history

`GET /api/orders/my-orders?page=1&limit=20` returns the signed-in buyer’s orders,
newest first. The default page size is 20 and the maximum is 50. The response
includes `data`, `count`, `total`, `page`, `limit`, and `pages`. Follow the
`Link` header’s `next` and `prev` URLs when present. A new order can move the
page boundaries, so refresh page one after checkout.

## Handling errors

Storefront API errors normally return `success: false` with a public `message`.
The database readiness check uses a `status` field instead. A broken connection
can leave the response incomplete. Treat a missing or malformed acknowledgement
as an unknown result. Never display a raw response body or stack trace.

- Include the `X-Request-ID` reference when reporting a server failure. The server
  logs the reference with the method and route template.
- For `429`, wait for the `Retry-After` interval before making another request.
- For a failed read, retry the read. A failure to load orders says nothing about
  order counts, customer totals or revenue.
- For a failed write, refresh the affected record before deciding what to do next.
  This includes `500` and `503` responses where the database may have committed
  the change. A checkout can also be recovered with its original key as described below.
- A `502` from payment initiation or image upload indicates an upstream failure.
  The Razorpay API client uses a 15-second request timeout. Check My Orders before
  starting another payment. Cleanup of newly created assets after a failed upload
  is best effort.

## Conflicts and retries

- On a stale edit (`409`), reload the current resource and review your changes.
- Repeating cancellation cannot restore stock twice. A repeated or racing
  request can return `400` or `409`. Read the order to confirm its state.

## Checkout retries

For each deliberate purchase, create a fresh random `Idempotency-Key` and send
it as a header on `POST /api/orders`. A UUID works. Keys are case sensitive and
accept 16 to 128 letters, digits, periods, underscores, colons or hyphens.

- A new checkout returns `201`. The order and its key are saved in the same
  transaction as the stock deductions. Failed transactions do not claim keys.
- If the response was lost, resend the same cart, fulfillment, notes and payment
  method with the same key. The same buyer receives `200` and the original
  `Location`, with the order's current status, even after cancellation. No stock
  is deducted and no receipt is sent on replay.
- Reusing a key for different choices returns `409`. Keys belong to the signed-in
  buyer and remain attached to the order. Older clients can omit the header,
  but each such request can create another order.

The storefront remembers the last unacknowledged attempt in the current tab.
With session storage and Web Crypto available, an opaque key and a digest
survive refresh. The cart itself is held in memory. Check My Orders if unsure.

For a saved pending online order, use **Retry payment** in My Orders. This uses
the saved order ID. If the payment window returned a payment but verification
failed, use **Retry verification** in the same view to submit the signed result
again. The signature is held only in memory. If the page was reloaded after a
debit and the payment still shows as pending, contact the store before paying again.

## Catalog and owner pages

Deploy the backend first and the matching storefront immediately afterwards.
Older clients can display only the first page when talking to the new API.
Refresh existing browser tabs once both builds are ready.

All list routes below accept positive integer `page` and `limit` values. They
default to page 1 and 20 rows with a maximum of 50 rows. The storefront requests
12 products per page. The response includes `data`, `count` on this page, `total`
matching rows, `page`, `limit` and `pages`. Empty results have zero pages.
Changing a filter should reset the page to 1.

| GET endpoint | Scope and filters |
| --- | --- |
| `/api/products` | Visible products only. Use `category`, `subcategory`, `badge` and literal title `search`. |
| `/api/products/owner/catalog` | Owner only. Same filters, including hidden products in the results. |
| `/api/orders` | Owner only. Filter by `status`, fulfillment `date` in India, or `search` for an item title, 8-digit order suffix or full 24-digit hexadecimal ID. |
| `/api/orders/customers` | Owner only. Customers with orders, sorted by net paid spend including paid COD, then customer ID. |

On owner orders, `summary=counts` returns status counts and the total across
statuses for the current search and date. `summary=dashboard&limit=5` adds
the full catalog size and online revenue in paise, with compact recent orders.
Revenue and customer spend exclude unpaid and cancelled orders and subtract
recorded refunds. Page and summary queries run independently, so refresh
after a concurrent write. Public catalog ETags save response bytes on unchanged
pages. Each revalidation still reads MongoDB to reflect current inventory.

## Performance checks

An authenticated owner can read `GET /api/orders/performance`. The response
is private and reports process uptime, cumulative CPU milliseconds, resident
memory in bytes, and how many milliseconds the oldest queued job is overdue.
A disabled provider can leave a job queued. Check worker configuration before
interpreting delay as overload.

Metrics are per process and reset on restart. Counts and failures cover the
process lifetime. Timing percentiles cover the most recent 256 observations per
label. HTTP failures count 5xx responses and interrupted requests. Database
timings cover the named list operations including population and counts.
Compare two snapshots over a known interval to measure changes in CPU use.

With a disposable local MongoDB replica set running, set `AUTH_TEST_PORT` to
its numeric port and run this command from the project root.

```sh
npm --prefix backend run test:performance
```

The test starts a loopback API and uses a randomly named database on
127.0.0.1. It mocks email and payment providers, checks gzip, Brotli and 304
responses, runs 48 catalog reads at concurrency 6 and eight simulated checkouts
at concurrency 4, verifies stock and job delivery, then drops its own database.
Compare repeated runs on the same machine. The small repeated fixtures compress
well and the results do not predict live throughput or external provider latency.

## Self-managed delivery by PIN code

### Initial setup

Deploy the backend and matching storefront together. No new environment
variables or paid Maps account are needed. Each database starts with no
delivery zones. Until the owner saves an enabled zone, customers can choose
free pickup. Previously placed orders retain their saved fees and totals.

1. Sign in as the owner and open **Delivery zones**.
2. Choose **Add zone**. Name the area and enter its six-digit Indian PIN codes,
   separated by commas or spaces. Give each PIN to one zone only.
3. Enter the fee in rupees. An empty minimum means zero. An empty free delivery
   threshold keeps the regular fee for every qualifying order. Thresholds
   include equality and apply to the item subtotal before the fee.
4. Select **Enabled** and **Save zones**. To pause an area, clear Enabled and
   save. The editor saves all zones together. Removing the last active zone
   and saving leaves only pickup.
5. Use a serviceable and an unsupported PIN at checkout to verify the fee
   and the pickup alternative without placing an order.

On delivery orders, **Directions in Google Maps** opens the street, city,
PIN and country after an owner click. The link omits the recipient name and
phone fields. Serviceability is determined by PIN membership. Check the street
and city before dispatch because PIN membership alone cannot verify an address.

### API contract

All three operations require a signed-in account and return private,
non-cacheable responses. Monetary amounts in these endpoints are integer
paise. The existing order pricing fields remain in rupees.

- Owner `GET /api/delivery/zones` returns `data.revision` and `data.zones`.
- Owner `PUT /api/delivery/zones` replaces the list atomically. Send the
  revision last read and a zones array. Each entry includes `name`, `enabled`,
  `pincodes` (strings), `feePaise`, `minimumPaise`, and `freeFromPaise`
  (nullable). Duplicate PINs, including paused entries, are rejected. A stale
  revision returns 409. Reload before editing again. The 10 KB JSON limit applies.
- `POST /api/delivery/quote` accepts `pincode` and the same `items` as checkout.
  The backend reads product prices and stock. The result contains `itemsPaise`,
  `feePaise` and `freeFromPaise`. No stock is reserved. Unsupported PINs and
  orders below the minimum return 422.

For delivery, include the previewed `itemsPaise` and `feePaise` in a top-level
`deliveryQuote` object on `POST /api/orders`. Checkout rechecks fees in the
stock transaction. A missing or mismatched preview returns 409. Refresh the
quote and let the shopper approve the new total. Reuse the original idempotency
key for an uncertain response with unchanged customer choices. A committed
order replays at its original price even if the owner subsequently pauses the
zone. Pickup needs no quote.
