# Billing site admins with Stripe

Quillra can charge the people who run websites on your instance. It is off
until the instance owner enables it under Organization Settings, Billing.

## Who pays, and what

The paying admin of a website is the team member who created it. Clients and
editors never pay. Websites created by the instance owner are not billed.

A paying admin pays two things, both net:

- **A monthly fee per active website** (default EUR 14), invoiced after the
  month and charged to their saved card. A website is active in a calendar
  month (UTC) when it had at least one AI run that month.
- **AI usage, in advance, from a prepaid balance.** Every AI run on the
  admin's websites, whoever started it, is deducted from the balance at the
  recorded API cost plus a markup (default 5%).

AI cost is recorded in US dollars and booked in euros at the European Central
Bank reference rate at the time of the run, or at a fixed rate if you set one.

Usage counts only from the moment billing is enabled. Enabling billing never
charges what happened before.

## The prepaid balance

- **Free starting credit:** each website adds a free credit to its admin's
  balance (default EUR 20), once per website. Websites that existed before
  billing was switched on get it too.
- **Top-up:** the admin pays an amount between EUR 10 and EUR 2000 on Stripe's
  payment page. The balance is credited when Stripe reports the payment, and
  Stripe issues an invoice for it.
- **Empty balance:** when the balance is used up, new AI runs on that admin's
  websites are refused with a message until they top up. A run that is
  already going finishes, so the balance can end slightly below zero. The
  websites and their previews are not affected.
- **One balance per admin.** It covers all of the admin's websites. The
  starting credit is not tied to the website that brought it.
- The owner can add or remove credit by hand in the Billing tab.

### Warning mails

The admin gets a mail when the balance is empty, and before that at warning
levels they can change on their Billing page:

- By default at 3 days and at 1 day of remaining runway. The runway is the
  balance divided by the average daily usage of the last 7 days.
- The first level is a fixed minimum instead (default EUR 20) when a full
  week of usage is not known yet, or when 3 days of usage are worth less than
  that minimum.
- The fixed minimum applies once the admin has paid in or received credit
  from the owner. A balance that is free starting credit only would otherwise
  be low from its first run; such an admin still gets the mail when the
  balance is empty.
- Each level is mailed once on the way down and is armed again by a top-up.

### Usage per client

The Billing page lists what each website and each person used per month, at
the amounts that were deducted from the balance, with a CSV download. Admins
use it to pass the cost on to their clients.

## Setup

1. In Stripe, create a restricted or secret API key and a webhook endpoint for
   `https://<your Quillra domain>/api/billing/webhook` with the events
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `invoice.paid`, `invoice.payment_failed`, and `invoice.voided`.
2. In Organization Settings, Billing, enter the secret key and the webhook
   signing secret, check the prices, and switch billing on. Start with a test
   mode key: nothing is charged until a live key is entered.
3. If you want Stripe to add VAT, enable Stripe Tax in your Stripe account and
   switch on "Automatic tax". Tax is then added on top of the website fee and
   of each top-up; the balance is credited with the net amount.
4. Each paying admin opens Billing in Quillra and saves a payment method. With
   billing on, a paying admin needs one before they can add a website.

## How the website fee is invoiced

Once a day Quillra invoices the previous month for every paying admin who had
an active website. The run is safe to repeat: a month that already has an
invoice is skipped, and a month that failed before it reached Stripe is
retried with the amounts it first calculated. The owner can also start the
run from the Billing tab.

An admin with a saved payment method is charged automatically. Without one,
Stripe emails an invoice that is due in 14 days. Stripe reports payments back
through the webhook, and the status shows up in Quillra.

## Things Quillra does not do

- It does not stop a website when a fee invoice is unpaid. That decision
  stays with you.
- It does not refund a balance or issue credit notes. Use Stripe for the
  payment and remove the credit in the Billing tab.
- It does not top up automatically from the saved card.
- Sandbox (E2B) cost is not passed on. Only the website fee and AI usage are.
