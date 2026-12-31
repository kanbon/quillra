/**
 * Billing of site admins through Stripe.
 *
 * Who pays: the admin who created a project (`projects.billing_user_id`).
 * Clients and editors never pay, and projects created by the instance owner
 * are not billed.
 *
 * What this module invoices, per calendar month (UTC), net: a flat fee for
 * every active site, which is a project with at least one AI run in that
 * month. The fee is charged to the admin's saved card.
 *
 * AI usage is not on that invoice. It is paid in advance from the admin's
 * prepaid balance (services/billing-balance.ts).
 *
 * A run counts towards a bill only when it carries a billing user, and that
 * is copied onto the run only while billing is enabled. Switching billing on
 * therefore never bills usage from before that moment.
 */
import { and, desc, eq, gte, isNotNull, lt, ne, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import cron, { type ScheduledTask } from "node-cron";
import {
  agentRuns,
  type BillingInvoiceStatus,
  billingCustomers,
  billingInvoices,
  billingSiteActivations,
  projects,
  type SiteActivationStatus,
} from "../db/app-schema.js";
import { user } from "../db/auth-schema.js";
import { db } from "../db/index.js";
import {
  createStripeBillingGateway,
  type StripeBillingEvent,
  type StripeBillingGateway,
} from "./billing-stripe.js";
import { getInstanceSetting } from "./instance-settings.js";

const DEFAULT_SITE_FEE_EUR = 14;
const DEFAULT_WELCOME_CREDIT_EUR = 20;
const DEFAULT_AI_MARKUP_PERCENT = 5;

export type BillingSettings = {
  /** True only when the switch is on and a Stripe key is configured. */
  enabled: boolean;
  siteFeeCents: number;
  /** Free AI credit that every new website adds to its admin's balance. */
  welcomeCreditCents: number;
  aiMarkupPercent: number;
  /** Operator-set euros per dollar; null means "use the ECB reference rate". */
  fixedUsdToEurRate: number | null;
  automaticTax: boolean;
  stripeSecretKey: string | null;
  stripeWebhookSecret: string | null;
};

function parseNonNegative(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw.replace(",", "."));
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export async function getBillingSettings(): Promise<BillingSettings> {
  const [
    enabledFlag,
    secretKey,
    webhookSecret,
    siteFee,
    markup,
    fixedRate,
    automaticTax,
    welcomeCredit,
  ] = await Promise.all([
    getInstanceSetting("BILLING_ENABLED"),
    getInstanceSetting("STRIPE_SECRET_KEY"),
    getInstanceSetting("STRIPE_WEBHOOK_SECRET"),
    getInstanceSetting("BILLING_SITE_FEE_EUR"),
    getInstanceSetting("BILLING_AI_MARKUP_PERCENT"),
    getInstanceSetting("BILLING_USD_EUR_RATE"),
    getInstanceSetting("BILLING_AUTOMATIC_TAX"),
    getInstanceSetting("BILLING_WELCOME_CREDIT_EUR"),
  ]);
  const rate = parseNonNegative(fixedRate, 0);
  return {
    enabled: enabledFlag === "true" && Boolean(secretKey),
    siteFeeCents: Math.round(parseNonNegative(siteFee, DEFAULT_SITE_FEE_EUR) * 100),
    welcomeCreditCents: Math.round(
      parseNonNegative(welcomeCredit, DEFAULT_WELCOME_CREDIT_EUR) * 100,
    ),
    aiMarkupPercent: parseNonNegative(markup, DEFAULT_AI_MARKUP_PERCENT),
    fixedUsdToEurRate: rate > 0 ? rate : null,
    automaticTax: automaticTax === "true",
    stripeSecretKey: secretKey ?? null,
    stripeWebhookSecret: webhookSecret ?? null,
  };
}

// --- Periods -----------------------------------------------------------------

/** "YYYY-MM" of the UTC calendar month that contains `date`. */
export function billingPeriodOf(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** The month before the one that contains `now`: the period that is due. */
export function previousBillingPeriod(now: Date = new Date()): string {
  return billingPeriodOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
}

export function billingPeriodRange(period: string): { from: Date; until: Date } {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(period);
  if (!match) throw new Error(`Invalid billing period: ${period}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  return {
    from: new Date(Date.UTC(year, month - 1, 1)),
    until: new Date(Date.UTC(year, month, 1)),
  };
}

// --- Charge calculation --------------------------------------------------------

export type SiteUsage = {
  projectId: string;
  projectName: string;
  runs: number;
  aiCostUsd: number;
};

export type ChargeLine = SiteUsage & {
  siteFeeCents: number;
  aiFeeCents: number;
};

export type Charge = {
  lines: ChargeLine[];
  activeSites: number;
  siteFeeCents: number;
  aiCostUsd: number;
  aiFeeCents: number;
  totalCents: number;
};

/**
 * Turn a month's usage into the invoiced amounts. Only sites with at least
 * one run are active, and each active site pays the flat fee. AI usage is
 * listed for information; it was already paid from the prepaid balance, so
 * its invoiced amount is zero.
 */
export function computeCharge(
  usage: readonly SiteUsage[],
  pricing: { siteFeeCents: number },
): Charge {
  const lines = usage
    .filter((site) => site.runs > 0)
    .map((site) => ({
      ...site,
      siteFeeCents: pricing.siteFeeCents,
      aiFeeCents: 0,
    }))
    .sort(
      (a, b) =>
        a.projectName.localeCompare(b.projectName) || a.projectId.localeCompare(b.projectId),
    );
  const siteFeeCents = lines.reduce((sum, line) => sum + line.siteFeeCents, 0);
  const aiFeeCents = lines.reduce((sum, line) => sum + line.aiFeeCents, 0);
  return {
    lines,
    activeSites: lines.length,
    siteFeeCents,
    aiCostUsd: lines.reduce((sum, line) => sum + line.aiCostUsd, 0),
    aiFeeCents,
    totalCents: siteFeeCents + aiFeeCents,
  };
}

function formatEuro(cents: number): string {
  return `EUR ${(cents / 100).toFixed(2)}`;
}

function invoiceLines(charge: Charge): { description: string; amountCents: number }[] {
  return charge.lines.map((line) => ({
    description: `Website "${line.projectName}": monthly fee`,
    amountCents: line.siteFeeCents,
  }));
}

// --- Usage and rates -----------------------------------------------------------

export async function siteUsageForBillingUser(
  userId: string,
  period: string,
): Promise<SiteUsage[]> {
  const { from, until } = billingPeriodRange(period);
  const rows = await db
    .select({
      projectId: agentRuns.projectId,
      projectName: sql<string>`coalesce(max(${projects.name}), '(deleted website)')`,
      runs: sql<number>`count(*)::int`,
      aiCostUsd: sql<number>`coalesce(sum(${agentRuns.costUsd}::double precision), 0)::double precision`,
    })
    .from(agentRuns)
    .leftJoin(projects, eq(projects.id, agentRuns.projectId))
    .where(
      and(
        eq(agentRuns.billingUserId, userId),
        gte(agentRuns.createdAt, from),
        lt(agentRuns.createdAt, until),
      ),
    )
    .groupBy(agentRuns.projectId);
  return rows;
}

// --- Who is billed -------------------------------------------------------------

export async function isInstanceOwner(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ instanceRole: user.instanceRole })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return row?.instanceRole === "owner";
}

/** The admin who will pay for a project they create; null for the owner. */
export async function billingUserForNewProject(creatorUserId: string): Promise<string | null> {
  return (await isInstanceOwner(creatorUserId)) ? null : creatorUserId;
}

/**
 * The billing user to stamp on an AI run. Null while billing is switched off,
 * so usage from before billing was enabled is never invoiced.
 */
export async function billingUserForRun(
  projectBillingUserId: string | null,
): Promise<string | null> {
  if (!projectBillingUserId) return null;
  return (await getBillingSettings()).enabled ? projectBillingUserId : null;
}

export class BillingSetupRequiredError extends Error {
  constructor() {
    super("Add a payment method under Billing before you create a website.");
    this.name = "BillingSetupRequiredError";
  }
}

/** With billing on, a paying admin needs a saved payment method to add sites. */
export async function assertCanCreateBilledProject(creatorUserId: string): Promise<void> {
  if (!(await getBillingSettings()).enabled) return;
  if (await isInstanceOwner(creatorUserId)) return;
  if (!(await hasPaymentMethod(creatorUserId))) throw new BillingSetupRequiredError();
}

// --- Stripe customer -----------------------------------------------------------

export function gatewayFor(settings: BillingSettings): StripeBillingGateway {
  if (!settings.stripeSecretKey) throw new Error("STRIPE_SECRET_KEY is not configured.");
  return createStripeBillingGateway({
    secretKey: settings.stripeSecretKey,
    webhookSecret: settings.stripeWebhookSecret,
  });
}

export async function hasPaymentMethod(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ paymentMethod: billingCustomers.defaultPaymentMethodId })
    .from(billingCustomers)
    .where(eq(billingCustomers.userId, userId))
    .limit(1);
  return Boolean(row?.paymentMethod);
}

export async function ensureStripeCustomer(
  userId: string,
  gateway: StripeBillingGateway,
): Promise<string> {
  const [existing] = await db
    .select({ stripeCustomerId: billingCustomers.stripeCustomerId })
    .from(billingCustomers)
    .where(eq(billingCustomers.userId, userId))
    .limit(1);
  if (existing) return existing.stripeCustomerId;

  const [account] = await db
    .select({ email: user.email, name: user.name })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!account) throw new Error("Billing user not found.");
  // Stripe deduplicates the create call per user, so two simultaneous
  // requests end up with the same customer and the same row.
  const stripeCustomerId = await gateway.createCustomer({
    userId,
    email: account.email,
    name: account.name,
  });
  await db
    .insert(billingCustomers)
    .values({ userId, stripeCustomerId })
    .onConflictDoNothing({ target: billingCustomers.userId });
  const [row] = await db
    .select({ stripeCustomerId: billingCustomers.stripeCustomerId })
    .from(billingCustomers)
    .where(eq(billingCustomers.userId, userId))
    .limit(1);
  return row?.stripeCustomerId ?? stripeCustomerId;
}

export async function createPaymentSetupUrl(
  userId: string,
  returnUrl: string,
  gateway?: StripeBillingGateway,
): Promise<string> {
  const settings = await getBillingSettings();
  const stripe = gateway ?? gatewayFor(settings);
  const customerId = await ensureStripeCustomer(userId, stripe);
  return stripe.createSetupSession({
    customerId,
    successUrl: `${returnUrl}?billing=saved`,
    cancelUrl: `${returnUrl}?billing=cancelled`,
  });
}

export async function createBillingPortalUrl(
  userId: string,
  returnUrl: string,
  gateway?: StripeBillingGateway,
): Promise<string> {
  const settings = await getBillingSettings();
  const stripe = gateway ?? gatewayFor(settings);
  const customerId = await ensureStripeCustomer(userId, stripe);
  return stripe.createPortalSession({ customerId, returnUrl });
}

// --- First fee of a website ----------------------------------------------------

export type SiteActivationView = {
  projectId: string;
  status: SiteActivationStatus;
  hostedInvoiceUrl: string | null;
};

/** The free AI credit follows the payment: book it once the fee is paid. */
async function releaseWelcomeCredit(userId: string, projectId: string): Promise<void> {
  // Loaded here because the balance module builds on this one.
  const { bookWelcomeCredit } = await import("./billing-balance.js");
  await bookWelcomeCredit(userId, projectId);
}

/**
 * Invoice the first monthly fee of a website now and charge it to the
 * admin's card. The website's free AI credit is booked only when Stripe
 * reports this invoice as paid. The fee covers the current calendar month,
 * so the monthly run does not invoice that month for this website again.
 *
 * Safe to call repeatedly: a website has one activation, and only one that
 * never reached Stripe is tried again. Returns null when the website is not
 * billed (billing off, no paying admin, or the owner's website).
 */
export async function startSiteActivation(
  projectId: string,
  dependencies: BillingRunDependencies = {},
): Promise<SiteActivationView | null> {
  const settings = await getBillingSettings();
  if (!settings.enabled) return null;
  const [project] = await db
    .select({ name: projects.name, billingUserId: projects.billingUserId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const userId = project?.billingUserId;
  if (!project || !userId || (await isInstanceOwner(userId))) return null;

  const claimed = await db
    .insert(billingSiteActivations)
    .values({
      projectId,
      userId,
      period: billingPeriodOf(new Date()),
      status: "pending",
      feeCents: settings.siteFeeCents,
      projectName: project.name,
    })
    .onConflictDoNothing({ target: billingSiteActivations.projectId })
    .returning();
  let row = claimed[0];
  if (!row) {
    const [existing] = await db
      .select()
      .from(billingSiteActivations)
      .where(eq(billingSiteActivations.projectId, projectId))
      .limit(1);
    if (!existing) return null;
    if (existing.stripeInvoiceId || existing.status !== "error") {
      return {
        projectId,
        status: existing.status,
        hostedInvoiceUrl: existing.hostedInvoiceUrl,
      };
    }
    row = existing;
  }

  try {
    // With a fee of zero there is nothing to pay, so the credit is free.
    if (row.feeCents <= 0) {
      await db
        .update(billingSiteActivations)
        .set({ status: "paid", error: null })
        .where(eq(billingSiteActivations.projectId, projectId));
      await releaseWelcomeCredit(userId, projectId);
      return { projectId, status: "paid", hostedInvoiceUrl: null };
    }
    const gateway = dependencies.gateway ?? gatewayFor(settings);
    const customerId = await ensureStripeCustomer(userId, gateway);
    const created = await gateway.createInvoice({
      customerId,
      idempotencyKey: `quillra-activation-${projectId}`,
      description: `Quillra website "${row.projectName}"`,
      lines: [
        {
          description: `Website "${row.projectName}": monthly fee, first month (${row.period})`,
          amountCents: row.feeCents,
        },
      ],
      chargeAutomatically: await hasPaymentMethod(userId),
      automaticTax: settings.automaticTax,
      metadata: { quillra_user_id: userId, quillra_project_id: projectId },
    });
    const status: SiteActivationStatus = created.status === "paid" ? "paid" : "open";
    await db
      .update(billingSiteActivations)
      .set({
        status,
        stripeInvoiceId: created.id,
        hostedInvoiceUrl: created.hostedInvoiceUrl,
        error: null,
      })
      .where(eq(billingSiteActivations.projectId, projectId));
    if (status === "paid") await releaseWelcomeCredit(userId, projectId);
    return { projectId, status, hostedInvoiceUrl: created.hostedInvoiceUrl };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[billing] first fee of website ${projectId} failed:`, message);
    await db
      .update(billingSiteActivations)
      .set({ status: "error", error: message.slice(0, 500) })
      .where(eq(billingSiteActivations.projectId, projectId));
    return { projectId, status: "error", hostedInvoiceUrl: null };
  }
}

/** Websites whose first fee already covers `period`, so the monthly run skips them. */
async function sitesCoveredByFirstFee(userId: string, period: string): Promise<Set<string>> {
  const rows = await db
    .select({ projectId: billingSiteActivations.projectId })
    .from(billingSiteActivations)
    .where(
      and(
        eq(billingSiteActivations.userId, userId),
        eq(billingSiteActivations.period, period),
        isNotNull(billingSiteActivations.stripeInvoiceId),
        ne(billingSiteActivations.status, "void"),
      ),
    );
  return new Set(rows.map((row) => row.projectId));
}

// --- Monthly invoicing ---------------------------------------------------------

export type BillingRunDependencies = {
  gateway?: StripeBillingGateway;
};

export type BillingRunResult = {
  period: string;
  skipped: "disabled" | null;
  invoiced: number;
  alreadyInvoiced: number;
  failed: number;
};

type InvoiceOutcome = "invoiced" | "already" | "nothing" | "failed";

async function invoiceBillingUser(
  userId: string,
  period: string,
  settings: BillingSettings,
  usdToEurRate: number,
  gateway: StripeBillingGateway,
): Promise<InvoiceOutcome> {
  if (await isInstanceOwner(userId)) return "nothing";
  const covered = await sitesCoveredByFirstFee(userId, period);
  const usage = (await siteUsageForBillingUser(userId, period)).filter(
    (site) => !covered.has(site.projectId),
  );
  const charge = computeCharge(usage, { siteFeeCents: settings.siteFeeCents });
  if (charge.activeSites === 0 || charge.totalCents <= 0) return "nothing";

  // Claim the period before anything reaches Stripe. The unique index lets
  // exactly one run (or replica) win; everyone else sees the existing row.
  const invoiceId = nanoid();
  const claimed = await db
    .insert(billingInvoices)
    .values({
      id: invoiceId,
      userId,
      period,
      status: "pending",
      activeSites: charge.activeSites,
      siteFeeCents: charge.siteFeeCents,
      aiCostUsd: charge.aiCostUsd,
      aiMarkupPercent: settings.aiMarkupPercent,
      usdToEurRate,
      aiFeeCents: charge.aiFeeCents,
      totalCents: charge.totalCents,
      lines: JSON.stringify(charge.lines),
    })
    .onConflictDoNothing({ target: [billingInvoices.userId, billingInvoices.period] })
    .returning({ id: billingInvoices.id });

  let rowId = claimed[0]?.id;
  let lines = invoiceLines(charge);
  if (!rowId) {
    const [existing] = await db
      .select()
      .from(billingInvoices)
      .where(and(eq(billingInvoices.userId, userId), eq(billingInvoices.period, period)))
      .limit(1);
    // Only a claim that never produced a Stripe invoice is retried, and it is
    // retried with the amounts that were claimed, not recomputed ones.
    if (!existing || existing.stripeInvoiceId || existing.status !== "error") return "already";
    rowId = existing.id;
    const storedLines = JSON.parse(existing.lines) as ChargeLine[];
    lines = invoiceLines({ ...charge, lines: storedLines });
  }

  try {
    const customerId = await ensureStripeCustomer(userId, gateway);
    const created = await gateway.createInvoice({
      customerId,
      idempotencyKey: `quillra-${userId}-${period}`,
      description: `Quillra websites, ${period}`,
      lines,
      chargeAutomatically: await hasPaymentMethod(userId),
      automaticTax: settings.automaticTax,
      metadata: { quillra_user_id: userId, quillra_period: period, quillra_invoice_id: rowId },
    });
    await db
      .update(billingInvoices)
      .set({
        status: created.status === "paid" ? "paid" : "open",
        stripeInvoiceId: created.id,
        hostedInvoiceUrl: created.hostedInvoiceUrl,
        error: null,
      })
      .where(eq(billingInvoices.id, rowId));
    return "invoiced";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[billing] invoicing ${userId} for ${period} failed:`, message);
    await db
      .update(billingInvoices)
      .set({ status: "error", error: message.slice(0, 500) })
      .where(eq(billingInvoices.id, rowId));
    return "failed";
  }
}

/**
 * Invoice every billing admin for one period. Safe to run repeatedly: a
 * period that already has an invoice is skipped, and one that failed before
 * it reached Stripe is retried.
 */
export async function runMonthlyBilling(
  period: string = previousBillingPeriod(),
  dependencies: BillingRunDependencies = {},
): Promise<BillingRunResult> {
  const settings = await getBillingSettings();
  const result: BillingRunResult = {
    period,
    skipped: null,
    invoiced: 0,
    alreadyInvoiced: 0,
    failed: 0,
  };
  if (!settings.enabled) return { ...result, skipped: "disabled" };

  const { from, until } = billingPeriodRange(period);
  const billingUsers = await db
    .selectDistinct({ userId: agentRuns.billingUserId })
    .from(agentRuns)
    .where(
      and(
        isNotNull(agentRuns.billingUserId),
        gte(agentRuns.createdAt, from),
        lt(agentRuns.createdAt, until),
      ),
    );
  if (billingUsers.length === 0) return result;

  const gateway = dependencies.gateway ?? gatewayFor(settings);
  // The invoice holds euro fees only, so it needs no exchange rate. The
  // column stays for the invoices of the earlier model.
  const usdToEurRate = 0;

  for (const { userId } of billingUsers) {
    if (!userId) continue;
    const outcome = await invoiceBillingUser(userId, period, settings, usdToEurRate, gateway);
    if (outcome === "invoiced") result.invoiced += 1;
    else if (outcome === "already") result.alreadyInvoiced += 1;
    else if (outcome === "failed") result.failed += 1;
  }
  return result;
}

// --- Stripe events -------------------------------------------------------------

async function setInvoiceStatus(stripeInvoiceId: string, status: BillingInvoiceStatus) {
  await db
    .update(billingInvoices)
    .set({ status })
    .where(eq(billingInvoices.stripeInvoiceId, stripeInvoiceId));
  // The invoice may be a website's first fee; its payment releases the credit.
  const activations = await db
    .update(billingSiteActivations)
    .set({ status })
    .where(eq(billingSiteActivations.stripeInvoiceId, stripeInvoiceId))
    .returning({
      projectId: billingSiteActivations.projectId,
      userId: billingSiteActivations.userId,
    });
  if (status !== "paid") return;
  for (const activation of activations) {
    await releaseWelcomeCredit(activation.userId, activation.projectId);
  }
}

export async function applyStripeBillingEvent(
  event: StripeBillingEvent,
  gateway: StripeBillingGateway,
): Promise<void> {
  switch (event.type) {
    case "payment_method_saved": {
      await gateway.setDefaultPaymentMethod(event.customerId, event.paymentMethodId);
      await db
        .update(billingCustomers)
        .set({ defaultPaymentMethodId: event.paymentMethodId })
        .where(eq(billingCustomers.stripeCustomerId, event.customerId));
      return;
    }
    case "invoice_paid":
      return setInvoiceStatus(event.invoiceId, "paid");
    case "invoice_payment_failed":
      return setInvoiceStatus(event.invoiceId, "payment_failed");
    case "invoice_voided":
      return setInvoiceStatus(event.invoiceId, "void");
    case "top_up_paid": {
      // Loaded here because the balance module builds on this one.
      const { applyTopUpPaid } = await import("./billing-balance.js");
      return applyTopUpPaid(event);
    }
    case "ignored":
      return;
  }
}

export async function handleStripeWebhook(rawBody: string, signature: string): Promise<void> {
  const gateway = gatewayFor(await getBillingSettings());
  await applyStripeBillingEvent(await gateway.parseWebhookEvent(rawBody, signature), gateway);
}

// --- Views for the UI ----------------------------------------------------------

export type BillingInvoiceView = {
  id: string;
  period: string;
  status: BillingInvoiceStatus;
  activeSites: number;
  totalCents: number;
  hostedInvoiceUrl: string | null;
};

export async function listBillingInvoices(
  userId: string,
  limit = 24,
): Promise<BillingInvoiceView[]> {
  return db
    .select({
      id: billingInvoices.id,
      period: billingInvoices.period,
      status: billingInvoices.status,
      activeSites: billingInvoices.activeSites,
      totalCents: billingInvoices.totalCents,
      hostedInvoiceUrl: billingInvoices.hostedInvoiceUrl,
    })
    .from(billingInvoices)
    .where(eq(billingInvoices.userId, userId))
    .orderBy(desc(billingInvoices.period))
    .limit(limit);
}

export type BillingEstimate = Charge & {
  period: string;
  /** Always null since AI usage left the invoice; kept for the API shape. */
  usdToEurRate: number | null;
};

/** The website fees the running month would be invoiced for so far. */
export async function estimateBillingPeriod(
  userId: string,
  period: string = billingPeriodOf(new Date()),
): Promise<BillingEstimate> {
  const settings = await getBillingSettings();
  const usdToEurRate: number | null = null;
  const charge = computeCharge(await siteUsageForBillingUser(userId, period), {
    siteFeeCents: settings.siteFeeCents,
  });
  return { ...charge, period, usdToEurRate };
}

export type BillingAdminRow = {
  userId: string;
  name: string;
  email: string;
  hasPaymentMethod: boolean;
  sites: number;
};

/** Every admin who pays for at least one site, for the owner's overview. */
export async function listBillingAdmins(): Promise<BillingAdminRow[]> {
  const rows = await db
    .select({
      userId: user.id,
      name: user.name,
      email: user.email,
      paymentMethod: sql<string | null>`max(${billingCustomers.defaultPaymentMethodId})`,
      sites: sql<number>`count(${projects.id})::int`,
    })
    .from(projects)
    .innerJoin(user, eq(user.id, projects.billingUserId))
    .leftJoin(billingCustomers, eq(billingCustomers.userId, user.id))
    .groupBy(user.id, user.name, user.email)
    .orderBy(user.name);
  return rows.map((row) => ({
    userId: row.userId,
    name: row.name,
    email: row.email,
    hasPaymentMethod: Boolean(row.paymentMethod),
    sites: row.sites,
  }));
}

export { formatEuro };

// --- Scheduler -----------------------------------------------------------------

let task: ScheduledTask | null = null;

/**
 * Invoice the previous month once a day. The run is idempotent, so the daily
 * repetition is what retries a month that failed (Stripe outage, no exchange
 * rate) and what catches up after downtime on the first of the month.
 */
export function startBillingScheduler(): void {
  if (task) return;
  const run = () =>
    void runMonthlyBilling()
      .then((result) => {
        if (result.invoiced > 0 || result.failed > 0) {
          console.info(
            `[billing] ${result.period}: ${result.invoiced} invoiced, ${result.failed} failed, ${result.alreadyInvoiced} already done`,
          );
        }
      })
      .catch((error) => console.warn("[billing] monthly run failed:", error));
  task = cron.schedule("17 4 * * *", run);
  run();
}
