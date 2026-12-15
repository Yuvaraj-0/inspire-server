# Premium development guide

Start the API with a local database, a private JWT secret, `NODE_ENV=development` and `DEV_PLAN_SWITCHING=true`. Keep the database outside temporary directories if the store must survive a restart. Use the normal Vite client. In [Billing](http://localhost:8080/dashboard/billing) choose **Try Premium for free**. The development selection is saved on the seller's store. It never creates a subscription. Commercial prices and quotas are in `config/plans.js`.

## Try the features

1. Create a product and note the store link. In Marketing, make a campaign, select a preset, edit its dates and tick **Publish on schedule**. The editor defaults to Indian Standard Time. Rotating messages use a vertical bar between messages.
2. Create an active coupon and try it on the store checkout. Empty product and category lists include all items. Selected products and categories are combined. Zero means unlimited for caps and usage limits. First-order and per-account restrictions require a signed-in customer.
3. In Payments choose **Enable online payments**. The checkout defaults to COD. Choose the simulation to exercise failure, cancellation, pending and success. A pending simulation can be completed by choosing success for the same basket. Simulation orders support fulfillment and tracking. Analytics excludes them from sales. Use a separate test COD order to exercise the gross sales charts.
4. Open the storefront in a separate browser profile. Save a product with the heart, sign in, and order it. As seller, mark the order delivered. As customer, open the order details and rate the product. Approve the review in Reviews to include it in public averages.
5. In Settings → Custom domain, enter the suggested store slug followed by `.test`. Simulate verification and open the mapped link. The development resolver navigates to the canonical storefront. No DNS or certificates change. Website → Store branding controls the browser identity, favicon and footer. Existing settings still control the name and cropped logo.
6. AI Studio uses local English and Tamil templates. Sales insights use that store's last 30 days of order data. The default daily quota is 30 per store and resets on UTC days. Adjust `AI_DAILY_LIMIT` to change it. Applying copy opens a draft. Review and save it manually.
7. Sign in as a customer and opt in on the store cart. In Marketing → Abandoned carts, set the local delay to zero and simulate the job. Links expire after 24 hours and require that customer account. The local preview sends no messages. Hosted delivery requires explicit opt-in and separate configuration. Uncheck reminders in the cart to opt out.
8. Use Customers to filter by repeat purchases, inactivity of more than 90 days, reminder consent, guest checkout or lifetime purchases of ₹5,000 or more. Separate guest purchases stay separate. Lifetime value excludes cancellations and simulated transactions.

## Marketing setup

In development with `DEV_PLAN_SWITCHING=true`, sign in to a Premium storefront and open **Account → Settings**. Turn on email or WhatsApp offers. In **Dashboard → Marketing**, choose **Bulk email** or **Bulk WhatsApp**, save a draft and review the simulation. Preview subscriptions stay separate from real subscriptions. These simulations send no external messages. The cart uses its own checkbox and preview inbox.

### Hosted delivery

Use the server's secret manager. Set `CLIENT_BASE_URL` to the frontend origin and `API_ORIGIN` to the public API origin, both HTTPS without trailing slashes. Keep development plan switching off. Configure each channel separately, then restart the API. Verify with accounts you control before inviting customers.

* **Email** uses [Resend](https://resend.com/docs/api-reference/emails/send-email). Set `EMAIL_FROM` to a sender on a verified domain, add `RESEND_API_KEY` and set `EMAIL_ENABLED=true`. Set `RECOVERY_EMAIL_ENABLED=true` for cart reminders and `MARKETING_EMAIL_ENABLED=true` for promotional campaigns. Either feature can run independently. A customer must verify their email and opt in separately for each. A purchase alone grants no consent.
* **Abandoned carts** allow a delay from 10 minutes to 30 days and an optional coupon code. Create and activate the coupon in **Marketing → Coupons** first. The reminder includes the saved items and a single-use restore link valid for 24 hours. Customers sign in as the original account to restore. Stopping reminders leaves promotional subscriptions unchanged.
* **WhatsApp** uses a shared Twilio WhatsApp sender. Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_WHATSAPP_FROM` to the account SID, auth token and international sender number such as `+12025550110`. Use an [approved marketing template](https://www.twilio.com/docs/content/send-templates-created-with-the-content-template-builder) and set its HX identifier in `TWILIO_CONTENT_SID`. The template needs three variables in order, for example “Offers from {{1}}. {{2}} Shop here {{3}}. Reply STOP to stop all offers from this sender.” Configure the sender's incoming message webhook to POST to `<API_ORIGIN>/api/marketing/whatsapp` without a trailing slash, redirect or extra query parameters. The API checks the [Twilio signature](https://www.twilio.com/docs/usage/webhooks/webhooks-security). Set `WHATSAPP_MARKETING_ENABLED=true` when ready.
* To join, a shopper sends the prefilled WhatsApp message within 15 minutes. The sending number becomes the subscriber. STOP removes that number across stores sharing this sender. Account settings apply to one store. Promotional emails have a store-specific unsubscribe link and one-click headers. Leave the inbound endpoints available for opt-outs.

### Campaign operations

The seller reviews the audience size, message and local time before confirming. Each campaign snapshots up to 5,000 opt-ins for one store and channel. The API checks consent, store access and plan again when processing. Cancelling stops remaining recipients. A submission already in progress may still complete.

The API checks due work every minute while running, with up to 30 campaign recipients per run per process. Sleeping hosts delay delivery. Use an always-running API for time-sensitive campaigns. The provider acceptance count does not confirm inbox delivery. Check the provider log before resending anything marked failed or under review. Interrupted submissions are never automatically replayed.

## Data and API boundaries

The seller tools use `/api/seller/premium` after JWT and store resolution. Storefront actions use `/api/public/:slug/premium`. Checkout quotes and COD orders retain the existing routes. Both use server-calculated prices and accept an optional coupon code. Order records store their discount snapshot. Coupon limits use an atomic version check and expiring holds. Store payment attempts expire after 15 minutes. Review photos and campaign artwork are downsampled into bounded JPEG data and saved with the corresponding record. Existing product, logo and website image upload paths remain unchanged.

The additional collections store reviews, campaigns, wishlists, coupons, merchant payment intents, store preferences, domain challenges, generation drafts and recovery consent. Downgrading removes access while retaining data. A matching in-progress payment can still finish, and opt-out remains available.

## Provider boundaries

- Development uses a local payment simulator. Keep the two development flags off in every deployed environment. Customer payments stay in test mode. The optional writing and email integrations are disabled by default. See [platform operations](OPERATIONS.md) for settings and safeguards.
- Outside the simulator, optional sandbox subscriptions use the platform test credentials, webhook secret and a distinct `RAZOR_PREMIUM_PLAN_ID` for the ₹699 monthly plan. `POST /api/billing/subscribe/premium` accepts no plan or owner fields. An existing subscription must finish before changing tiers. The verified provider record controls access.
- Customer test checkout uses independent merchant test credentials only. `STORE_TEST_MERCHANTS` is a server-only JSON map keyed by store ID. Each entry supplies the merchant account ID in `account`, sandbox `key`, `secret` and a distinct `webhook` secret. Leave this unset for simulation. The raw callback is `/api/merchant/:storeId/webhook`. Checkout methods, including UPI, depend on the merchant provider. No live transfers are enabled. Before live use, choose an approved merchant model such as [Razorpay Partner Auth](https://razorpay.com/docs/partners/aggregators/partner-auth/) or [Route](https://razorpay.com/docs/payments/route/), and address settlement, late captures, refunds and reconciliation.
- Public DNS verification uses a per-store TXT challenge at `_inspire.<host>`. Unverified claims expire after one day. Configure `PLATFORM_DOMAINS` as comma-separated reserved hostnames. A verified host remains SSL pending until an operator provisions HTTPS and explicitly includes it in `SSL_READY_DOMAINS`. A trusted edge can forward a verified hostname to the canonical platform path `/domain/<hostname>`. The API rechecks TXT ownership and resolves the active slug. The app does not proxy arbitrary hosts or pass tokens between origins.

## Release checks

Use the isolated test instructions in [RELEASE.md](RELEASE.md). The complete client release harness includes the Premium journey at 320 and 1440 pixels. Use `PREMIUM_ONLY=1` to run just those two tests. Set `RELEASE_WEB_PORT` when the default test port is occupied. Keep the fixture API on 31287. Never point the tests at the preview or production database.
