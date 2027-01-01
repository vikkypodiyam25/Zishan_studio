# Zishan Studio

Responsive storefront and commerce API for Zishan Studio.

## Local setup

1. Install Node.js 20 or newer and PostgreSQL.
2. Install packages with `npm install`.
3. Copy `.env.example` to `.env`, set `DATABASE_URL`, a random `JWT_SECRET` (32+ characters), and a unique `BOOTSTRAP_ADMIN_PASSWORD` (14+ characters).
4. Run `npm run db:migrate` once to create the commerce schema.
5. Run `npm run dev`. Vite serves the site on port 5173 and the API on port 3001.

The API creates or synchronizes the single admin account from the bootstrap email/password when it starts. The password is only used on the server and is never shipped to the browser.

## Vercel deployment

The `api/[...path].js` function handles the commerce API on the same origin as the Vite storefront. Vercel builds the frontend without opening a database connection. Run `npm run db:migrate` once against the production database before the first deployment, and rerun it when `server/schema.sql` changes. Set `DATABASE_URL`, `JWT_SECRET`, `BOOTSTRAP_ADMIN_EMAIL`, and `BOOTSTRAP_ADMIN_PASSWORD` in the Vercel Production and Preview environments. `DATABASE_URL` must point to a PostgreSQL server reachable from Vercel Functions. The configured bootstrap credentials synchronize the one admin account at API initialization, so changing them and redeploying resets the sign-in credentials.

## Storefront

- `/shop` lists published products, `/shop/:slug` shows a product and its sizes/colours.
- `/cart` stores the current shopping bag in the browser.
- `/account` registers or signs customers in with an HTTP-only session cookie.
- `/checkout` recalculates stock, shipping, and the final total on the server. India COD appears only when Shiprocket reports COD serviceability. International orders are prepaid.
- `/orders` and `/orders/:id` show customer order history and tracking updates.
- `/admin` provides product, stock, customer, order, courier and return management.

Products, users, orders, order events, shipments and return requests are stored in PostgreSQL. Product uploads are validated and stored under `uploads/` by default. Set `MEDIA_DIR` to persistent storage when deploying; local disk is not durable on many hosting platforms.

## Integrations

- Razorpay payment orders are created and verified server-side. Configure the server-only `RAZORPAY_*` variables and add the webhook URL `/api/webhooks/razorpay` in the Razorpay dashboard. International card acceptance needs merchant approval.
- Shiprocket calculates domestic and international rates, checks COD availability, creates shipments, assigns AWBs, schedules pickup, and returns tracking, label and invoice links. Configure the server-only Shiprocket variables, a registered pickup location and webhook URL `/api/webhooks/shiprocket` with the shared token.
- International products need HSN codes before booking. Shiprocket account eligibility, supported destinations, serviceability and wallet balance affect live booking.
- Customer email notices are sent when Resend variables are configured. Orders and tracking still remain in the database if email is not configured.

All payment, database and courier credentials belong in `.env` or the hosting provider's secret settings. Do not use `VITE_` prefixes for secrets or commit `.env` files. `.env.example` contains placeholders only.

## Production checklist

- Provision managed PostgreSQL and persistent image storage.
- Configure a production origin, HTTPS, `JWT_SECRET`, admin bootstrap credentials, payment keys/webhook secret, Shiprocket API user/pickup address/webhook token, and optional email provider.
- Add accurate shipping, refund/cancellation, privacy, terms and contact policies. Confirm tax/export details and HSN codes with the business before enabling international orders.
- Run migrations, complete provider KYC/approval, test in provider sandbox, then deploy the API and Vite build behind the same HTTPS origin (or configure CORS and cookie settings for the separate origins).

## Existing studio pages

Home, collections, gallery, about, services, bridal, FAQ, enquiry, contact, privacy and terms pages remain available. Enquiries still open WhatsApp; they are separate from paid store orders.

## Business details

Zishan Studio · Fashion Designer | Stitching | Handwork · Zishan Khan · +91 84279 01916 · zk088388@gmail.com · Book Market, Khanna, Punjab 141401, India.
