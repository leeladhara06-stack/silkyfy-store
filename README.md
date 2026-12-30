# SilkyChain — Cloudflare + TOPay hosted checkout

This branch retains the original 100-product HTML storefront, Google sign-in,
COD and the existing D1 database. It replaces the earlier TAPay adapter with
the distinct TOPay Standard Checkout API documented at
https://apidocs.topay.live/merchant/apidocs.html#integration-steps.

**Online checkout is disabled.** Production uses the existing `silkyfy-store`
Worker on `main`, with the original public route and a separate D1 database,
`silkychain-orders-live`. Cash on Delivery is available only with a verified
Google login. The payment choice remains visible but disabled. No merchant
credentials are required to run the current COD-only storefront.

Deploy with `npx wrangler deploy`. The public origins are
`https://www.silkychain.com` and `https://silkychain.com`. The database must
contain the schema from both SQL migration files before deploying. The separate
`tapay-cloudflare` branch and `silkychain-store` Worker remain for staging;
never copy test or merchant secrets into production source code.

TOPay remains disabled until merchant approval, fresh credentials, successful
isolated testing, and a separate authorized go-live decision.

## Integration flow

- The Worker uses the UAT or production API origin mapped from
  `TOPAY_ENVIRONMENT`, not a caller-supplied destination.
- GET /api/v1/checkout/token authenticates using x-api-key, x-api-secret,
  and x-merchant-id. Bearer tokens stay server-side.
- POST /api/v1/checkout/initialize sends the unique D1 order ID, the
  server-calculated amount in paise, INR, and the browser return URL.
- Only a documented HTTPS checkout URL on the configured gateway host with
  a matching gateway order ID can be returned to the browser. The D1
  payment_url stores that verified checkout link until payment confirmation;
  its path contains the gateway's order ID, so the existing schema suffices.
- GET /api/v1/checkout/order/status/{orderId} verifies the payment via an
  authenticated server request. Before marking PAID, the Worker checks the
  exact local and gateway order IDs, INR, exact paise amount, payment_success,
  and one matching successful transaction. Neither the browser return nor
  a webhook alone changes the order to paid.

## Merchant setup and go-live

Ask the merchant owner to verify approval, eligible instruments, settlement,
refund procedures, and any gateway access restrictions. The webhook endpoint
is `/api/topay/webhook` on the applicable configured origin. Obtain agreement
on a high-entropy custom header value and set the encrypted
`TOPAY_WEBHOOK_SECRET` (32 or more characters). The merchant should configure
the header `X-SilkyChain-Webhook-Secret` with the same value in ToPAY's
authorized webhook configuration and test it. Webhook requests are verified
and trigger a server-side status query; authenticated test events can return
200 without marking an order paid. Scheduled reconciliation also checks
recent unresolved orders when a browser or callback is missed.

The initial code does not allow real public checkout with UAT credentials.
Validate UAT end-to-end in an isolated environment before approving any
production payment. The private diagnostic is authorization-only, not an
end-to-end payment test. Once the merchant provides valid production
credentials and approvals, validate them and perform an authorized controlled
live checkout, payment verification and merchant reconciliation before
unrestricted activation. The production adapter uses
`TOPAY_ENVIRONMENT=production`; test-prefixed credentials are rejected in
production. Do not enable the public flag without these checks.
Preserve the current live domain routing until ready. Configure the exact
Google Authorized JavaScript origin for any new production origin.
A change of environment must be coordinated with retained orders; do not mix
test and live orders in the same database. Keep `PAYMENTS_ENABLED=false` to
stop new purchases while existing production payments reconcile.

## Operational limits

- A timed-out or ambiguous initialization is retained for manual review; no
  additional checkout is automatically created. If a gateway order ID was
  not persisted, the merchant must reconcile it manually.
- Unresolved orders may lock an identical cart. Review expiry, cancellation,
  settlement and refund procedures with the merchant before opening checkout.
- Only successful authenticated status checks update paid orders, and the
  unique gateway transaction ID prevents double-crediting. Gateway
  refunds/chargebacks are not automatically initiated or synchronized.
- D1 retains customer delivery details and order data. Restrict access, define
  retention/deletion, and reconcile balances before fulfillment.
- COD now requires a backend-verified Google session, validates the price and
  delivery details on the Worker, and stores the order in `cod_orders`.
  COD requests are saved as awaiting store confirmation; sharing the receipt
  by WhatsApp remains the existing merchant handoff. No automatic merchant
  notification, stock reservation, or shipment is introduced. Old local-only
  receipts are not imported as verified orders.
- The 100 existing product listings retain their IDs, prices, colours and size
  selections. The catalog no longer rotates randomly through stock photos or
  fabric claims. Reviewed existing photos are assigned to garment styles and
  marked as references; the 45 remaining listings use locally hosted, distinct
  AI-generated garment illustrations, explicitly labeled AI style references.
  These are not actual product photographs. The client must supply actual SKU-specific
  product photographs, verified fabric specifications, sizing and care details
  before the catalog can be considered complete. Do not pass off the existing
  stock photos as actual inventory.
- Scheduled reconciliation checks recent orders for up to seven days. Older
  unresolved orders require merchant review.
- No live API credentials or actual transactions are used by local tests.

## Local development

Use Node.js 24. Run `npm test` to exercise mocked Google verification, TOPay
authorization, checkout, deduplication, webhook authentication, strict payment
status validation, URL restrictions, catalog consistency, and authenticated COD order isolation. Update the authoritative catalog with
`npm run catalog` after product-price or shipping changes.

The Worker, D1 schema migrations, and static storefront are deployed through
Wrangler and the configured GitHub build. No actual payment has been verified.
