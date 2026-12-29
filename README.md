# SilkyChain — Cloudflare + TAPay checkout

This branch keeps the original SilkyChain HTML storefront, catalog and COD flow, and adds a Cloudflare Worker and D1 database for online orders. The default configuration **does not accept online payments**. No real merchant keys are included.

## Files

- `public/index.html`: original storefront with online checkout, Google sign-in and online order history.
- `src/worker.mjs`: authenticated checkout, server-calculated totals, deduplication, webhooks and payment reconciliation.
- `src/auth.mjs`: Google ID token signature, audience, issuer, expiry, nonce and verified email checks; secure session cookies.
- `src/tapay.mjs`: hosted payment setup and signed payment status verification.
- `src/catalog.mjs`: authoritative copy of the original 100 products.
- `migrations/0001_initial.sql`: D1 schema.
- `wrangler.toml`: Worker configuration, disabled by default.

## Deployment (do not switch the live site until ready)

Use Node.js 24 and a Cloudflare account with permission to deploy Workers and D1. Keep your current GitHub Pages site running during preparation.

1. Check out this branch locally or download it from GitHub.
2. Open a terminal in the folder containing `wrangler.toml`:

   ```sh
   npm install
   npm test
   npx wrangler login
   npx wrangler d1 create silkychain-orders
   ```

3. Paste the returned database ID into `database_id` in `wrangler.toml`. Then run:

   ```sh
   npx wrangler d1 migrations apply silkychain-orders --remote
   npx wrangler deploy
   ```

4. For a staging hostname, use a separate worker and database, set `PUBLIC_ORIGIN` to that exact HTTPS origin, and authorize it in Google Console. The default production origin is `https://www.silkychain.com`. The existing Google OAuth web client ID is public and already present in the source; confirm you control it and authorize the exact production origin under Authorized JavaScript origins. No Google client secret is needed for this ID-token flow. Check sign-in, logout, carts and COD with payments disabled.

5. In Cloudflare Workers & Pages, choose the Worker, Settings → Domains & Routes, and add the production custom domain only after your staging checks and DNS migration plan are ready. Keep the existing DNS records documented, including email-related records. Do not accidentally route the apex and www to different checkout origins; redirect the apex to the canonical www origin with HTTPS. A custom domain requires the domain to be managed in Cloudflare. Do not replace the existing site's DNS until ready.

6. Obtain **SilkyChain's own** approved TAPay merchant API key and salt key. Never reuse another merchant's keys, put them in public GitHub files or send them in chat. Set secrets directly using Wrangler (it prompts for values) or Cloudflare's Worker Secrets UI:

   ```sh
   npx wrangler secret put TAPAY_API_KEY
   npx wrangler secret put TAPAY_SALT_KEY
   ```

7. Confirm the merchant is approved for live hosted checkout, INR, and the exact TAPay API version, signature contract, allowed payment URL host/path and expiry. Ask TAPay to configure the merchant notification endpoint:

   - Server callback: `https://www.silkychain.com/api/tapay/webhook` (POST).
   - Browser return: `https://www.silkychain.com/api/tapay/return` (POST; supplied with the gateway request).

8. Validate live merchant configuration with authorized, controlled merchant testing on a restricted staging environment. Confirm the same amount in the checkout, on TAPay, in D1 and in the merchant dashboard. Verify unsuccessful/cancelled payment handling, duplicate submission protection, callbacks and reconciliation, and fulfillment/refund procedure. **Do not enable unrestricted production payments until successful verification and merchant approval.** After approval, set `PAYMENTS_ENABLED = "true"` in the production Worker and deploy. Any verified Google-signed-in customer can then select online payment. COD remains available without verified Google login.

To stop new payments, set `PAYMENTS_ENABLED = "false"` and redeploy. Keep webhook/status verification available for already-existing orders.

## Payment operation and limitations

- Online payment starts with a D1 order and redirects to TAPay's hosted checkout. Customers never enter card or UPI payment credentials on this storefront.
- The backend calculates INR amounts in paise, ignores supplied product prices, and charges the existing ₹79 shipping fee below ₹999.
- Orders are marked paid only after an authenticated, signed status response matches order, amount, currency and captured successful transaction. The browser redirect alone cannot confirm payment.
- Ambiguous requests, gateway errors, expiry, refunds, surcharges, partial captures and uncertain status are not automatically marked paid or retried as new payments. An unresolved order can block an identical cart for safety; a merchant must reconcile it before allowing a replacement. No automated expired-order release or refund workflow is included.
- Scheduled reconciliation checks recent unresolved orders for up to seven days. Older unresolved orders require manual merchant review. Paid orders should be fulfilled only after confirmation and reconciliation with the merchant account.
- D1 stores online order and customer delivery data. The operator can review orders from the D1 dashboard; there is no new merchant administration or inventory interface. Restrict database access and establish retention/deletion and fulfillment procedures.
- Original COD receipt, preferences, and support tickets still use browser storage. COD is a WhatsApp-assisted local flow, not a durable server-side order. The original local profile is not authenticated and cannot authorize online payment.
- Review legal and privacy text, merchant and shipping rules, availability of UPI/cards/net banking, refund arrangements, Google origin settings, rate limits and pinned production frontend dependencies before launch.

## Development

Run `npm test` with Node 24. Tests use SQLite as a local D1 substitute, fake Google keys and mocked TAPay responses: no actual payment or real Google login occurs. These checks are not certification of the live merchant account or the Cloudflare/browser environment.

After changing product prices or shipping in the original storefront, run `npm run catalog` before deploying. Run the tests again. Production secrets must remain in the Worker secret manager, not in local files or GitHub.
