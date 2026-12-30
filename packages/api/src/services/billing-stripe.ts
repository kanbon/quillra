/**
 * The few Stripe operations billing needs, behind an interface so the
 * billing logic can be tested without talking to Stripe.
 */
import Stripe from "stripe";

export type StripeInvoiceLine = { description: string; amountCents: number };

export type CreatedStripeInvoice = {
  id: string;
  status: string | null;
  hostedInvoiceUrl: string | null;
};

export type StripeBillingEvent =
  | { type: "payment_method_saved"; customerId: string; paymentMethodId: string }
  | { type: "invoice_paid"; invoiceId: string }
  | { type: "invoice_payment_failed"; invoiceId: string }
  | { type: "invoice_voided"; invoiceId: string }
  /** A balance top-up was paid; `amountCents` is the net amount to credit. */
  | { type: "top_up_paid"; sessionId: string; customerId: string; amountCents: number }
  | { type: "ignored" };

export interface StripeBillingGateway {
  createCustomer(input: { userId: string; email: string; name: string | null }): Promise<string>;
  /** Hosted page where the admin saves a card or SEPA mandate for later charges. */
  createSetupSession(input: {
    customerId: string;
    successUrl: string;
    cancelUrl: string;
  }): Promise<string>;
  /** Hosted page for invoices, payment methods, address and tax id. */
  createPortalSession(input: { customerId: string; returnUrl: string }): Promise<string>;
  setDefaultPaymentMethod(customerId: string, paymentMethodId: string): Promise<void>;
  /** Hosted page where the admin pays a one-off amount into their AI balance. */
  createTopUpSession(input: {
    customerId: string;
    userId: string;
    /** Net amount; Stripe adds tax on top when automatic tax is on. */
    amountCents: number;
    automaticTax: boolean;
    successUrl: string;
    cancelUrl: string;
  }): Promise<string>;
  createInvoice(input: {
    customerId: string;
    /** Stable per customer and period, so a retried run cannot bill twice. */
    idempotencyKey: string;
    description: string;
    lines: StripeInvoiceLine[];
    chargeAutomatically: boolean;
    automaticTax: boolean;
    metadata: Record<string, string>;
  }): Promise<CreatedStripeInvoice>;
  parseWebhookEvent(rawBody: string, signature: string): Promise<StripeBillingEvent>;
}

const DAYS_UNTIL_DUE = 14;

export function createStripeBillingGateway(options: {
  secretKey: string;
  webhookSecret?: string | null;
}): StripeBillingGateway {
  const stripe = new Stripe(options.secretKey, {
    appInfo: { name: "Quillra" },
    maxNetworkRetries: 2,
  });

  return {
    async createCustomer({ userId, email, name }) {
      const customer = await stripe.customers.create(
        { email, name: name ?? undefined, metadata: { quillra_user_id: userId } },
        { idempotencyKey: `quillra-customer-${userId}` },
      );
      return customer.id;
    },

    async createSetupSession({ customerId, successUrl, cancelUrl }) {
      const session = await stripe.checkout.sessions.create({
        mode: "setup",
        customer: customerId,
        currency: "eur",
        success_url: successUrl,
        cancel_url: cancelUrl,
      });
      if (!session.url) throw new Error("Stripe did not return a setup page.");
      return session.url;
    },

    async createPortalSession({ customerId, returnUrl }) {
      const session = await stripe.billingPortal.sessions.create({
        customer: customerId,
        return_url: returnUrl,
      });
      return session.url;
    },

    async createTopUpSession(input) {
      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        customer: input.customerId,
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: "eur",
              unit_amount: input.amountCents,
              tax_behavior: "exclusive",
              product_data: { name: "Quillra AI balance" },
            },
          },
        ],
        automatic_tax: { enabled: input.automaticTax },
        // Automatic tax needs the customer's address on the customer object.
        ...(input.automaticTax ? { customer_update: { address: "auto" as const } } : {}),
        // A proper invoice for the admin's bookkeeping.
        invoice_creation: { enabled: true },
        metadata: { quillra_user_id: input.userId, quillra_top_up: "1" },
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
      });
      if (!session.url) throw new Error("Stripe did not return a payment page.");
      return session.url;
    },

    async setDefaultPaymentMethod(customerId, paymentMethodId) {
      await stripe.customers.update(customerId, {
        invoice_settings: { default_payment_method: paymentMethodId },
      });
    },

    async createInvoice(input) {
      const invoice = await stripe.invoices.create(
        {
          customer: input.customerId,
          currency: "eur",
          description: input.description,
          auto_advance: true,
          pending_invoice_items_behavior: "exclude",
          automatic_tax: { enabled: input.automaticTax },
          metadata: input.metadata,
          ...(input.chargeAutomatically
            ? { collection_method: "charge_automatically" as const }
            : { collection_method: "send_invoice" as const, days_until_due: DAYS_UNTIL_DUE }),
        },
        { idempotencyKey: `${input.idempotencyKey}-invoice` },
      );
      if (!invoice.id) throw new Error("Stripe did not return an invoice id.");
      for (const [index, line] of input.lines.entries()) {
        await stripe.invoiceItems.create(
          {
            customer: input.customerId,
            invoice: invoice.id,
            currency: "eur",
            amount: line.amountCents,
            description: line.description,
          },
          { idempotencyKey: `${input.idempotencyKey}-line-${index}` },
        );
      }
      const finalized = await stripe.invoices.finalizeInvoice(
        invoice.id,
        { auto_advance: true },
        { idempotencyKey: `${input.idempotencyKey}-finalize` },
      );
      return {
        id: invoice.id,
        status: finalized.status ?? null,
        hostedInvoiceUrl: finalized.hosted_invoice_url ?? null,
      };
    },

    async parseWebhookEvent(rawBody, signature) {
      if (!options.webhookSecret) throw new Error("STRIPE_WEBHOOK_SECRET is not configured.");
      const event = await stripe.webhooks.constructEventAsync(
        rawBody,
        signature,
        options.webhookSecret,
      );
      switch (event.type) {
        case "checkout.session.completed":
        case "checkout.session.async_payment_succeeded": {
          const session = event.data.object;
          if (session.mode === "payment") {
            // Delayed methods such as SEPA complete first and pay later; only
            // a paid session is credited, and the later event repeats this.
            if (
              session.metadata?.quillra_top_up !== "1" ||
              session.payment_status !== "paid" ||
              !session.customer ||
              !session.amount_subtotal
            ) {
              return { type: "ignored" };
            }
            return {
              type: "top_up_paid",
              sessionId: session.id,
              customerId:
                typeof session.customer === "string" ? session.customer : session.customer.id,
              amountCents: session.amount_subtotal,
            };
          }
          if (session.mode !== "setup" || !session.setup_intent || !session.customer) {
            return { type: "ignored" };
          }
          const setupIntentId =
            typeof session.setup_intent === "string"
              ? session.setup_intent
              : session.setup_intent.id;
          const setupIntent = await stripe.setupIntents.retrieve(setupIntentId);
          const paymentMethod = setupIntent.payment_method;
          if (!paymentMethod) return { type: "ignored" };
          return {
            type: "payment_method_saved",
            customerId:
              typeof session.customer === "string" ? session.customer : session.customer.id,
            paymentMethodId: typeof paymentMethod === "string" ? paymentMethod : paymentMethod.id,
          };
        }
        case "invoice.paid":
          return event.data.object.id
            ? { type: "invoice_paid", invoiceId: event.data.object.id }
            : { type: "ignored" };
        case "invoice.payment_failed":
          return event.data.object.id
            ? { type: "invoice_payment_failed", invoiceId: event.data.object.id }
            : { type: "ignored" };
        case "invoice.voided":
          return event.data.object.id
            ? { type: "invoice_voided", invoiceId: event.data.object.id }
            : { type: "ignored" };
        default:
          return { type: "ignored" };
      }
    },
  };
}
