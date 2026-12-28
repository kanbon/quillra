# Billing site admins with Stripe

Quillra can invoice the people who run websites on your instance. It is off
until the instance owner enables it under Organization Settings, Billing.

## Who pays, and what

- The paying admin of a website is the team member who created it. Clients
  and editors never pay. Websites created by the instance owner are not
  billed.
- Each calendar month (UTC), a paying admin is invoiced, net:
  - a flat fee for every active website (default EUR 20). A website is active
    in a month when it had at least one AI run that month.
  - the AI usage of those websites: the recorded API cost of every run on the
    site, whoever started it, plus a markup (default 5%).
- AI cost is recorded in US dollars. Invoices are in euros, converted at the
  European Central Bank reference rate of the day the invoice is created, or
  at a fixed rate if you set one.
- Usage counts only from the moment billing is enabled. Enabling billing in
  the middle of a month never bills what happened before.

## Setup

1. In Stripe, create a restricted or secret API key and a webhook endpoint for
   `https://<your Quillra domain>/api/billing/webhook` with the events
   `checkout.session.completed`, `invoice.paid`, `invoice.payment_failed`, and
   `invoice.voided`.
2. In Organization Settings, Billing, enter the secret key and the webhook
   signing secret, check the prices, and switch billing on. Start with a test
   mode key: nothing is charged until a live key is entered.
3. If you want Stripe to add VAT, enable Stripe Tax in your Stripe account and
   switch on "Automatic tax". Customers enter their address and tax id in the
   Stripe billing portal.
4. Each paying admin opens Billing in Quillra and saves a payment method. With
   billing on, a paying admin needs one before they can add a website.

## How invoicing runs

Once a day Quillra invoices the previous month for every paying admin who had
an active website. The run is safe to repeat: a month that already has an
invoice is skipped, and a month that failed before it reached Stripe is
retried with the amounts it first calculated. The owner can also start the
run from the Billing tab.

An admin with a saved payment method is charged automatically. Without one,
Stripe emails an invoice that is due in 14 days. Stripe reports payments back
through the webhook, and the status shows up in Quillra.

## Things Quillra does not do

- It does not stop a website when an invoice is unpaid. That decision stays
  with you.
- It does not issue refunds or credit notes. Use Stripe for those.
- Sandbox (E2B) cost is not passed on. Only the flat fee and AI usage are.
