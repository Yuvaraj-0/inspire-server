# Inspire API

Read [Platform operations](OPERATIONS.md) for the separate super-admin role,
MFA, hosting, payment modes, background jobs and recovery.

From this directory run `npm ci` using Node 24 or newer. On first setup copy
`.env.example` to `.env`, choose a development database, and set a strong
`JWT_SECRET`. Start Express with `npm run dev` (watch mode) or `npm start`.
The default URL is `http://localhost:3001`. Start Vite separately from the
client directory. Use the release runbook for migration, isolated regression
commands, HTTPS routing and rollback. [Release runbook](RELEASE.md)

## Premium storefront domains

Use the same Vercel project that serves the public storefront. Configure
`STOREFRONT_VERCEL_TOKEN`, `STOREFRONT_VERCEL_PROJECT` and, for team projects,
`STOREFRONT_VERCEL_TEAM` on the API. For hosted DNS approval, create a
[DoDomain app](https://dodomain.io/docs/getting-started) and save its live
`DODOMAIN_SECRET_KEY` as a server-only secret. Redeploy the API. Omitting the
key keeps manual DNS setup available. No webhook or merchant API token is required.

Premium sellers use `/dashboard/settings/domain`. DoDomain handles DNS approval
for supported zones and returns to the dashboard on techvstore.vercel.app.
The API requests the Vercel A or CNAME target and a per-host ownership TXT.
Keep `_dodomain-challenge` for automatic connections and `_inspire` for manual
connections. When Vercel requests additional proof, resume the provider flow
or follow the records displayed under manual setup. Review conflicts before
replacing an existing website. Disconnecting removes the hosting mapping.
Remove any leftover routing records in the DNS provider before releasing a domain.

The API checks ownership and routing independently on a timer for up to 24 hours
while running. Sellers can also check on demand. A successful browser redirect
alone cannot activate a domain. Plan loss pauses serving. A disabled provider,
quota limit or unsupported DNS provider leaves manual verification available.
The hosted flow is tested with isolated mocks using `DOMAIN_CONNECT_ONLY=1`
in the client release harness.

## Local plan preview

For the local dashboard on `http://localhost:8080`, start the preview MongoDB
on `127.0.0.1:27288` and run `npm run preview:local` from `server/`. This starts
the API on port 3001 with the `inspire_preview` database and free plan switching.
The first run creates private signing and MFA keys in the ignored `.env.preview.local`.
Keep this file between restarts so signed-in tabs keep working. The preview
reads only upload and seller support settings from `.env`. Normal development
and production startup continue to use their existing settings.

The local preview opens without typing credentials. Start the Vite client
with `VITE_BASE_URL=http://localhost:3001 npm run dev -- --host localhost` and
open [the dashboard](http://localhost:8080/dashboard). Only use the preview
on a trusted computer. Anyone with access to this local session can operate
the preview store and local admin console. Keep both ports off public tunnels.

An optional `LOCAL_PREVIEW_STORE_ID` in the ignored `.env.preview.local`
selects a specific local seller store by MongoDB ID. Without it, the preview
uses a dedicated test seller. Admin pages use a separate local operator.
Preview sessions stay in tab memory. Signing out opens the regular sign-in form
for protected pages and keeps this tab signed out across reloads. Use your local
credentials or choose **Continue with local preview**. To test the usual sign-in flow, restart
the API with `LOCAL_PREVIEW_LOGIN=false npm run preview:local` and reload.

See the [Premium development guide](PREMIUM.md) for the test checkout, local providers and feature walkthrough.

Set both `NODE_ENV=development` and `DEV_PLAN_SWITCHING=true` on the API
and open `/dashboard/billing`. Switching plans costs ₹0 and requires no
payment credentials. The authenticated `POST /api/billing/development-plan`
accepts only a plan, for example `{"plan":"premium"}`. It saves the selection
on the seller's own store. Without both flags the API ignores that field,
disables the switch and uses the existing verified Basic subscription flow.
Premium test checkout is optional and requires a separate verified test plan.

`GET /api/billing/me` returns the plan choices and current permissions.
`config/plans.js` sets the product limits for Free (10), Basic (100) and
Premium (unlimited, represented by null) and the displayed monthly prices.
All plans include manual courier tracking and WhatsApp ordering when the seller
has configured a valid number. Customers confirm a COD order before optionally
sharing a message. The seller records shipment and delivery manually. Downgrading preserves products and blocks new additions
until the store falls below its limit.

## Storefront style and publishing

Use the seller's existing bearer token for the following requests. The API resolves
the store from the signed-in account. Keep identity changes in `/api/store/me`.

- `GET /api/seller/website` returns the private draft, revision, timestamps, plan,
  allowed templates, supported fonts and `usingFallback`. A store without content
  starts at revision 0. Reading the defaults creates no document.
- `PUT /api/seller/website/draft` accepts the latest revision and the edited fields.
  Nested objects merge and arrays replace the previous list in display order.
  For example, the first save could send
  `{"revision":0,"draft":{"hero":{"heading":"Spring collection","buttonLink":"/products"}}}`.
  A successful save returns the updated GET response. On 409, keep local edits
  and reload the latest draft before resolving the conflict.
- `POST /api/seller/website/publish` accepts the current revision and optional
  draft edits. It revalidates the content and writes the draft and published
  snapshot together. A stale revision returns 409 without changing either.
- `GET /api/public/:slug/website` returns the active store's published appearance
  and enabled sections, falling back to a default design for a new store.
  The public response excludes the draft, subscription and owner details.
- `POST /api/seller/website/upload` accepts multipart `image` (PNG, JPEG or WebP
  up to 5 MiB) and `folder` (`branding`, `banners`, `categories`, `about` or `seo`).
  Use the returned `url` in the next draft save. An empty string removes a
  reference. Uploading or editing a draft never deletes an existing asset.

Free has Orbit. Basic has Orbit, Eclipse and Prism. Premium includes every
template. A locked choice returns 402. On a downgrade to Free, the public
response uses Orbit and sets `usingFallback` for a locked template while
retaining the original selection for reactivation. Empty branding colors and
fonts inherit the selected template's values. Internal links are relative to
the store root, such as `/products?category=tea`. Prefix them with the current
`/s/:slug` when rendering. Render text as plain text.

Open `/dashboard/website` or choose Storefront style in Settings. Saving a
draft leaves the live site unchanged. Publish updates the public store.
To run the focused tests with an isolated local MongoDB, use
`RELEASE_TEST_PORT=<port> node --test test/module9.test.js`.

## Subscription billing in test mode

Run the Express API from this directory with `npm start`. Start the client from
`client/` with `VITE_BASE_URL=http://localhost:3001 npm run dev`. Use the test credentials and plan settings described below.

1. In Razorpay Dashboard, switch to Test mode. Create a subscription plan for
   INR 299 per unit, billed every **one month**. Set `RAZOR_BASIC_PLAN_ID` to
   its plan ID. Use the existing test key pair. The server checks the plan and
   requests 120 monthly cycles with quantity one.
2. Add a test webhook pointing at your reachable HTTPS API URL followed by
   `/api/billing/webhook`. Set the same randomly generated webhook signing
   secret in the dashboard and `RAZOR_WEBHOOK_SECRET`. The API key secret
   (`RAZOR_KEY_SECRET`) and webhook signing secret serve separate purposes.
3. Select subscription.activated, subscription.charged, subscription.halted,
   subscription.cancelled and subscription.completed. Also enable
   subscription.authenticated, subscription.pending, subscription.paused and
   subscription.resumed to reflect authorization and collection interruptions.
4. Restart the server and open `/dashboard/billing`. Check a dismissed checkout,
   resume it, then use Razorpay's test payment flow. The server verifies current
   state via the subscriptions API; an active period uses Razorpay's
   `current_end` (Unix seconds). The public cart checks WhatsApp eligibility at
   display and click time. Use an international number in store settings, e.g.
   with +91 for India; ten-digit Indian mobile numbers are also accepted.
5. For offline provider verification start a **disposable localhost mongod** and
   run `MODULE6_TEST_PORT=<port> node --test test/module6.test.js`. The suite
   creates and drops its own database, stubs the SDK and signs synthetic events.

If creation times out, retry from Billing. The server looks for the existing
subscription using the attempt reference it recorded before calling Razorpay.
An inconclusive search leaves creation pending. Before resetting such an
attempt, an operator must confirm with Razorpay that no subscription was created.
Halted, pending-payment and paused subscriptions keep their existing provider ID;
resolve their state in Razorpay before initiating another mandate.

Provider references: [Subscriptions Checkout](https://razorpay.com/docs/payments/subscriptions/integration-guide/),
[create subscription](https://razorpay.com/docs/api/payments/subscriptions/create-subscription/),
[subscription events](https://razorpay.com/docs/webhooks/subscriptions/) and
[signature verification and testing](https://razorpay.com/docs/webhooks/validate-test/).
