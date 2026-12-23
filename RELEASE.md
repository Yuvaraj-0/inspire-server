# Inspire release runbook

Use this procedure for the single-process Express API and static React client.
See [platform operations](OPERATIONS.md) for the role bootstrap, mandatory
hosted settings and financial data coverage. Target Node 24+ with npm and
MongoDB 8 on a replica set. Local tests used Node 26.12.1. Pin the runtime
and package locks in your build.

## Install and run locally

Install with `npm ci` separately in `server/` and `client/`. On a fresh checkout
copy the corresponding `.env.example` to `server/.env` and `client/.env.local`.
Preserve existing local configuration. Start a development MongoDB, set the
database name and JWT secret, then run `npm run dev` in both directories.
Open [the client](http://localhost:8080) and [the API](http://localhost:3001).
A fresh development database supports new seller stores immediately. The old
shop, analytics and paid checkout need an explicitly designated legacy store.

| Setting | Where and how to configure it |
| --- | --- |
| VITE_BASE_URL | Public client build setting. Use the API origin without a trailing slash or path. Rebuild when it changes. |
| MONGODB_URI | Server-only connection string with an explicit database and access to collections and indexes. |
| JWT_SECRET | Server-only signing secret. Keep it stable across releases to preserve sessions. |
| PORT, CLIENT_BASE_URL | API port (3001 locally) and the exact browser origin (8080 locally). Scheme, hostname and port participate in CORS. |
| GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_CALLBACK_URL | Web OAuth credentials and the exact API callback URL. |
| CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_SECRET | Server-side Cloudinary settings for product assets. The API stores images under a store-specific folder. |
| RAZOR_TEST_API_KEY, RAZOR_KEY_SECRET | Matching Razorpay test key ID and secret. Checkout receives the public key ID. |
| RAZOR_BASIC_PLAN_ID, RAZOR_PREMIUM_PLAN_ID | Separate monthly INR plan IDs from the same Razorpay test account. |
| RAZOR_WEBHOOK_SECRET | Dedicated signing secret for the staging billing webhook. |

## Owner configuration

1. Register a Web application in Google Cloud. Configure the consent screen
   and test users as appropriate. Register the API's exact HTTPS
   `/auth/google/callback` URL and the localhost callback for development.
   The API exchanges the code and returns the seller to the client callback.
   Restart an in-progress Google sign-in after a cutover. Confirm a new account
   and an existing seller can complete the hosted account chooser.
   [Google web application OAuth](https://developers.google.com/identity/protocols/oauth2/web-server)
2. Supply Cloudinary credentials for the target environment. On staging, upload
   a small product image, refresh the public product, then replace the image
   and verify cleanup in that store's folder.
3. In Razorpay Test mode select monthly plans for **Basic ₹299** and **Premium ₹699**,
   quantity one. The API checks interval, currency and amount (29,900 or 69,900 paise) and requests
   120 monthly cycles. Enable the HTTPS API endpoint `/api/billing/webhook`
   with the configured signing secret. Subscribe to `subscription.authenticated`,
   `subscription.activated`, `subscription.charged`, `subscription.pending`,
   `subscription.halted`, `subscription.paused`, `subscription.resumed`,
   `subscription.cancelled`, `subscription.completed` and `refund.processed`. Forward the original
   bytes and signature header. Use a dedicated test store for hosted test-mode
   checkout. After a signed event, inspect authenticated `GET /api/billing/me`
   for `status: active`, a future `currentPeriodEnd` and the chosen plan.
   Expect a product limit of 100 for Basic or 500 for Premium.
   A checkout success screen alone cannot activate a plan.
   [Subscription integration](https://razorpay.com/docs/payments/subscriptions/integration-guide/),
   [webhook events](https://razorpay.com/docs/webhooks/subscriptions/)

   In sandbox mode, adding a paid offer or changing its price in Super Admin → Billing plans
   creates or reuses a monthly INR test plan. The API verifies the price before publishing it.
   Existing subscribers keep their renewal price. If a save times out, retry with the same
   plan code and price so the API can recover the previous request. If the request is still
   pending, wait two minutes before retrying. Automatic creation never uses live keys.
4. Use sandbox subscriptions only on staging. Production startup rejects sandbox
   keys. Keep live billing disabled pending approval. Use [Partner checkout](RAZORPAY_PARTNER.md) in test mode on staging.
   Production seller checkout defaults to off. The built-in Free and Basic plans allow 10 and 100 products. Premium has no product or customer account limit.
   Expiry preserves the catalog and blocks new creation at the effective limit.
   All plans support manual courier updates and WhatsApp checkout with a valid store number. Confirming the order reserves stock even if the buyer closes WhatsApp.
   Confirmed COD and verified online orders decrement tracked variant stock.
   Cancellation restores applied stock once. See [the inventory policy](OPERATIONS.md).

## Repeat the release checks

From a separate terminal start an empty MongoDB on a free local test port.
Keep the temporary directory separate from your development database. Stop
this process with Ctrl-C after the checks.

```sh
release_db_dir=$(mktemp -d)
mongod --dbpath "$release_db_dir" --bind_ip 127.0.0.1 --port 27287 --replSet inspireTest --nounixsocket
```

In another terminal initialize the new empty instance once and wait for a writable primary.

```sh
mongosh --port 27287 --quiet --eval 'rs.initiate({_id:"inspireTest",members:[{_id:0,host:"127.0.0.1:27287"}]})'
mongosh --port 27287 --quiet --eval 'db.hello().isWritablePrimary'
```

From the parent directory containing both repositories, run the following.
Tests generate unique databases on the specified localhost port and use
synthetic credentials. The integration and browser API processes disable
dotenv loading. Browser tests use ports 5173 and 31287 and their own production
build. Install Playwright Chromium once with `npx playwright install chromium`
from `client/` or set `CHROMIUM_PATH` to a compatible installed Chromium binary.

```sh
export RELEASE_TEST_PORT=27287
npm --prefix server test
npm --prefix client run typecheck
npm --prefix client test
npm --prefix client run lint
export RELEASE_DIST=$(mktemp -d)
VITE_BASE_URL=http://127.0.0.1:31287 npm --prefix client run build -- --outDir "$RELEASE_DIST"
npm --prefix client run test:release
UPLOADS_ONLY=1 npm --prefix client run test:release
node server/scripts/rehearsal.mjs
```

The same sequence is available via `bash server/scripts/check-release.sh`
with the test port exported. It uses client port 31288 by default. The final
step requires mongodump and mongorestore. The static client built here embeds
a disposable API origin and must never be published.

Modules 3–6 exercise the mounted APIs with signed JWTs, stubbed SDKs and signed
webhooks. Module 7 runs the migration CLI against fixtures, compares documents
and indexes, and performs a paid checkout after assignment. The browser harness
starts and stops its own API and SPA preview for each journey. Hosted provider
configuration, proxy behavior, and provider-console delivery require staging
smoke checks.

## Hosted staging smoke check

From the directory containing both repositories, run the following with the
owner-supplied staging origins. Use an existing, publicly visible fixture
product in an active staging store. Supply the slug and 24-character MongoDB
product ID together. Omitting both runs the remaining checks and reports the
product check as skipped.

```sh
npm --prefix client run smoke:staging -- --client "$STAGING_CLIENT_ORIGIN" --api "$STAGING_API_ORIGIN" --slug "$FIXTURE_SLUG" --product "$FIXTURE_PRODUCT_ID"
```

Install Chromium as described above. This command uses anonymous GET and
OPTIONS requests and a fresh browser. It checks API health, both CORS
decisions, the signed-out seller response, the billing sign-in destination,
and the product heading after direct entry and refresh. Browser traffic is
limited to the supplied origins. Asset delivery from Cloudinary is a separate
hosted check. Exit 0 means every attempted check passed; inspect the skipped
count. Exit 1 means a check failed and exit 2 indicates invalid arguments.
The disposable `test:release` harness also exercises the CLI against its
production preview, including the failure when the SPA URL is used as the API.

### Hosted write rehearsal

Use a dedicated staging database, two disposable seller accounts and test
provider settings. Record the staging build and pass/fail/skip for each step.
The owner identifies the staging targets and authorizes fixture writes and the
Razorpay Test subscription separately. Configure credentials on the host.

1. Sign in as seller A through the hosted Google chooser, create their store,
   and upload a priced variant and photo. Refresh and check the actual image
   loads from the staging Cloudinary account. Copy the public link.
2. Open it in a fresh guest context, select the priced variant and submit one
   COD order. Compare the confirmation total with the saved variant price.
   As A, find the order and update its status. Switch to B in the same
   browser and verify B's store link and orders belong to B.
3. On A's billing page use the authorized Razorpay Test plan. Dismiss and
   resume checkout, complete the test flow, and confirm provider delivery
   and the active period, plan and limit using the backend checks above.
4. With A's valid staging WhatsApp number, open the order handoff and check
   the number, items and total. Return to the cart, verify the items remain
   and the seller order count is unchanged. Stop at the message preview.

## Deployment topology

Build the client using `npm ci && npm run build` from `client/`. Set the
production API origin at build time, publish `dist/` on the HTTPS client
origin, serve static assets first and rewrite client routes to `/index.html`.
The existing `vercel.json` supplies the SPA rewrite for a client-root Vercel
project. Refresh `/dashboard/billing` and a real `/s/<slug>/products/<id>`
directly on the deployed host. Ensure the HTML entry revalidates at cutover.

On the API host run `npm ci`, inject server variables, set `NODE_ENV=production`
and run `npm start` from `server/`. Use a process supervisor. Express binds
to 127.0.0.1 by default. A private container can set BIND_HOST=0.0.0.0.
Put one TLS reverse proxy on that same trusted machine. Route the
entire API origin, including `/auth`, `/products`, `/checkout`, and `/api`.
Overwrite X-Forwarded-For with the connecting client IP and set
X-Forwarded-Proto and X-Forwarded-Host from the accepted connection. Expose
only the proxy externally. The API trusts loopback proxies in staging and production and
uses the socket address in development. Throttles are per process and per IP
over 15 minutes (12 login, 5 registration, 20 each for Google entry and
callback). A 429 includes Retry-After in seconds. Multiple API workers require
a shared limiter store or equivalent centralized throttling.
[Express proxy configuration](https://expressjs.com/en/guide/behind-proxies/)

Allow the Authorization header, CORS preflight, streaming admin notifications
and multipart image uploads. Disable proxy buffering on the notification path.
Set request-size and timeout limits compatible with the API's 5 MiB per image,
20-file upload limit. Record status, method, path without query, timing and a
request ID. Exclude bodies, Authorization, cookies, redirect Location headers,
OAuth parameters, provider payloads and signatures from proxy/APM logs.

## Cutover and migration

1. Stage matching client and server artifacts and retain the previous release.
   Identify the legacy shop owner by immutable user ID. Verify this selection
   with the owner and record the existing slug, if any. A first-time migration
   cannot infer the intended owner from unassigned records.
2. Take a database backup or managed snapshot. Restore to a separate database
   and verify access, user/product/order counts, indexes, a known paid-order
   reference and buyer history. Record its timestamp and the restore procedure.
3. Enable maintenance at the edge. Pause checkout initiation, drain or
   reconcile in-flight paid payments, then stop **all** writers (old API
   instances, background jobs, admin tools and webhook consumers). Return a
   retryable status or durably queue provider deliveries throughout maintenance.
   Capture the final consistent recovery point after draining. A writer that
   inserts after a collection scan can leave an unassigned record.
4. With the intended database selected, run the CLI from `server/`. Read its
   owner ID, slug and unassigned counts. Verify against your restore rehearsal.
   An existing owner store is reused. A missing owner, a mismatched designated
   owner or a conflicting slug stops execution. Run a single migration process.

   ```sh
   node scripts/migrate-multitenant.js --owner-id="<verified-id>" --slug="<verified-slug>" --dry-run
   node scripts/migrate-multitenant.js --owner-id="<verified-id>" --slug="<verified-slug>" --execute
   node scripts/migrate-multitenant.js --owner-id="<verified-id>" --slug="<verified-slug>" --dry-run
   ```

   Default and explicit dry-run perform reads only. Execute creates the
   schema-required store, product and order indexes, designates one legacy
   store and assigns missing/null storeId values. It preserves product slots,
   timestamps, IDs and buyer/payment references. If interrupted, keep writes
   closed, review the error, correct the cause, then rerun with the same owner.
   The collections are updated separately. Check for zero remaining in both.
5. In the intended database inspect these read-only checks with mongosh.
   Compare per-store counts to the baseline plus the reported assignments.
   Check one legacy store, unique owner/slug, partial unique legacy, product
   slot and order request indexes. Confirm a known second-store record by ID.

   ```javascript
   db.stores.find({legacy:true}, {_id:1,ownerId:1,slug:1})
   db.products.countDocuments({storeId:null})
   db.orders.countDocuments({storeId:null})
   for (const c of [db.products, db.orders]) printjson(c.aggregate([{$group:{_id:"$storeId",count:{$sum:1}}}]).toArray())
   for (const c of [db.stores, db.products, db.orders]) printjson(c.getIndexes())
   ```

6. Start the compatible API behind maintenance and verify GET / succeeds.
   Startup waits for model indexes. Inspect subscription user/provider/attempt
   uniqueness and checkout-intent order ID uniqueness. Release the matching
   client to smoke testers. Check the old shop, customer login and history,
   admin orders and analytics, seller count and storefront, Google callback,
   billing state, CORS and both SPA refresh paths. Run write/payment checks on
   staging test accounts. Keep a record of any authorized cutover smoke writes.
7. Reopen writes, resume provider delivery and reconcile deferred events.
   Check errors by route, webhook response codes, duplicate attempts and
   remaining unassigned counts. If a subscription creation timed out, use
   Billing to recover the existing attempt. Confirm its provider state before
   any manual reset.

## Rollback

Close writes and drain traffic before switching artifacts. Keep the current
database and a fresh snapshot for reconciliation. An older global catalog or
admin API can expose other tenants. Only route to a version that enforces the
same store boundary while multi-tenant data is present.

Before any post-cutover writes, a verified pre-cutover restore to a separate
database plus the matching previous API/client can recover the old release.
Validate counts, paid references, owner history and indexes before redirecting
traffic. After writes reopen, restoring the old backup alone loses newer
orders, store edits and subscription updates. Preserve and reconcile the
post-cutover records, confirmations and provider events by their immutable
IDs, or roll forward with a compatible patch. Keep writes paused until the
owner has reviewed the reconciliation and verified tenant isolation.
