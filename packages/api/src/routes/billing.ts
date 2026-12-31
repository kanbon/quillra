/**
 * Billing endpoints.
 *
 * Team members reach their own billing here: status, the running month's
 * estimate, past invoices, and links to Stripe's hosted pages for saving a
 * payment method and managing invoices. Client sessions never see billing.
 * The instance owner additionally gets an overview and a manual run.
 * Stripe calls the webhook to report saved payment methods and payments.
 */
import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { user } from "../db/auth-schema.js";
import { db } from "../db/index.js";
import type { SessionUser } from "../lib/auth.js";
import {
  billingPeriodOf,
  createBillingPortalUrl,
  createPaymentSetupUrl,
  estimateBillingPeriod,
  getBillingSettings,
  handleStripeWebhook,
  hasPaymentMethod,
  listBillingAdmins,
  listBillingInvoices,
  runMonthlyBilling,
  startSiteActivation,
} from "../services/billing.js";
import {
  adjustBalance,
  createTopUpUrl,
  getBalanceCents,
  getBalanceOverview,
  getWarningsView,
  listBilledSites,
  setSiteBudget,
  TOP_UP_LIMITS,
  updateWarningSettings,
  usageByClient,
} from "../services/billing-balance.js";

type Variables = {
  user: SessionUser | null;
  clientSession: { projectId: string } | null | undefined;
};

type BillingContext = Context<{ Variables: Variables }>;

async function requireTeamUser(c: BillingContext) {
  const sessionUser = c.get("user");
  if (!sessionUser) return { error: c.json({ error: "Unauthorized" }, 401) };
  // A client login is scoped to one project and never carries billing.
  if (c.get("clientSession")) return { error: c.json({ error: "Forbidden" }, 403) };
  const [row] = await db
    .select({ instanceRole: user.instanceRole })
    .from(user)
    .where(eq(user.id, sessionUser.id))
    .limit(1);
  if (!row) return { error: c.json({ error: "Unauthorized" }, 401) };
  return { user: sessionUser, isOwner: row.instanceRole === "owner" };
}

async function requireOwner(c: BillingContext) {
  const r = await requireTeamUser(c);
  if ("error" in r) return r;
  if (!r.isOwner) return { error: c.json({ error: "Owner access required" }, 403) };
  return r;
}

function billingReturnUrl(): string {
  const base = (
    process.env.BETTER_AUTH_URL ?? `http://localhost:${process.env.PORT ?? 3000}`
  ).replace(/\/+$/, "");
  return `${base}/billing`;
}

export const billingRouter = new Hono<{ Variables: Variables }>()
  .get("/", async (c) => {
    const r = await requireTeamUser(c);
    if ("error" in r) return r.error;
    const settings = await getBillingSettings();
    const pricing = {
      siteFeeCents: settings.siteFeeCents,
      aiMarkupPercent: settings.aiMarkupPercent,
    };
    // The owner runs the instance and is never billed.
    if (!settings.enabled || r.isOwner) {
      return c.json({
        enabled: settings.enabled,
        billable: false,
        hasPaymentMethod: false,
        pricing,
        estimate: null,
        invoices: [],
        balance: null,
      });
    }
    const [paymentMethod, estimate, invoices, balance] = await Promise.all([
      hasPaymentMethod(r.user.id),
      estimateBillingPeriod(r.user.id),
      listBillingInvoices(r.user.id),
      getBalanceOverview(r.user.id),
    ]);
    return c.json({
      enabled: true,
      billable: true,
      hasPaymentMethod: paymentMethod,
      pricing,
      estimate,
      invoices,
      balance,
    });
  })
  /** Pay a one-off amount into the prepaid AI balance on Stripe's page. */
  .post("/top-up", async (c) => {
    const r = await requireTeamUser(c);
    if ("error" in r) return r.error;
    if (!(await getBillingSettings()).enabled || r.isOwner) {
      return c.json({ error: "Billing is not enabled." }, 400);
    }
    const parsed = z
      .object({
        amountCents: z.number().int().min(TOP_UP_LIMITS.minCents).max(TOP_UP_LIMITS.maxCents),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          error: `Choose an amount between EUR ${TOP_UP_LIMITS.minCents / 100} and EUR ${
            TOP_UP_LIMITS.maxCents / 100
          }.`,
        },
        400,
      );
    }
    try {
      return c.json({
        url: await createTopUpUrl(r.user.id, parsed.data.amountCents, billingReturnUrl()),
      });
    } catch (error) {
      console.error("[billing] could not start a top-up:", error);
      return c.json({ error: "Stripe could not open the payment page. Try again later." }, 502);
    }
  })
  .put("/balance-warnings", async (c) => {
    const r = await requireTeamUser(c);
    if ("error" in r) return r.error;
    if (!(await getBillingSettings()).enabled || r.isOwner) {
      return c.json({ error: "Billing is not enabled." }, 400);
    }
    const parsed = z
      .object({
        days: z.array(z.number().int().min(1).max(60)).min(1).max(3),
        minCents: z.number().int().min(0).max(100_000),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        { error: "Give one to three whole numbers of days and a minimum of at most EUR 1000." },
        400,
      );
    }
    await updateWarningSettings(r.user.id, parsed.data);
    return c.json({ warnings: await getWarningsView(r.user.id) });
  })
  /** Charge a website's first fee now; its payment releases the free credit. */
  .post("/sites/:projectId/activate", async (c) => {
    const r = await requireTeamUser(c);
    if ("error" in r) return r.error;
    if (!(await getBillingSettings()).enabled || r.isOwner) {
      return c.json({ error: "Billing is not enabled." }, 400);
    }
    const projectId = c.req.param("projectId");
    const sites = await listBilledSites(r.user.id);
    if (!sites.some((site) => site.projectId === projectId)) {
      return c.json({ error: "Not found" }, 404);
    }
    const activation = await startSiteActivation(projectId);
    if (!activation) return c.json({ error: "This website is not billed." }, 400);
    if (activation.status === "error") {
      return c.json({ error: "Stripe could not create the invoice. Try again later." }, 502);
    }
    return c.json({ activation });
  })
  /** Set or clear the monthly AI budget of one website. */
  .put("/sites/:projectId/budget", async (c) => {
    const r = await requireTeamUser(c);
    if ("error" in r) return r.error;
    const parsed = z
      .object({ monthlyBudgetCents: z.number().int().min(0).max(10_000_000).nullable() })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: "Give a budget in whole cents, or null for no limit." }, 400);
    }
    const saved = await setSiteBudget(
      r.user.id,
      c.req.param("projectId"),
      parsed.data.monthlyBudgetCents,
    );
    if (!saved) return c.json({ error: "Not found" }, 404);
    return c.json({ sites: await listBilledSites(r.user.id) });
  })
  /** What each website and person used, so an admin can bill their clients. */
  .get("/usage", async (c) => {
    const r = await requireTeamUser(c);
    if ("error" in r) return r.error;
    const period = c.req.query("period");
    if (period !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
      return c.json({ error: "Period must look like 2026-11." }, 400);
    }
    return c.json(await usageByClient(r.user.id, period));
  })
  .post("/payment-method", async (c) => {
    const r = await requireTeamUser(c);
    if ("error" in r) return r.error;
    if (!(await getBillingSettings()).enabled) {
      return c.json({ error: "Billing is not enabled." }, 400);
    }
    try {
      return c.json({ url: await createPaymentSetupUrl(r.user.id, billingReturnUrl()) });
    } catch (error) {
      console.error("[billing] could not start payment method setup:", error);
      return c.json({ error: "Stripe could not open the payment page. Try again later." }, 502);
    }
  })
  .post("/portal", async (c) => {
    const r = await requireTeamUser(c);
    if ("error" in r) return r.error;
    if (!(await getBillingSettings()).enabled) {
      return c.json({ error: "Billing is not enabled." }, 400);
    }
    try {
      return c.json({ url: await createBillingPortalUrl(r.user.id, billingReturnUrl()) });
    } catch (error) {
      console.error("[billing] could not open the billing portal:", error);
      return c.json({ error: "Stripe could not open the billing portal. Try again later." }, 502);
    }
  })
  /**
   * Stripe's server-to-server callback. It is authenticated by the signature
   * over the raw body, never by a session.
   */
  .post("/webhook", async (c) => {
    const signature = c.req.header("stripe-signature");
    if (!signature) return c.json({ error: "Missing signature" }, 400);
    const rawBody = await c.req.text();
    try {
      await handleStripeWebhook(rawBody, signature);
    } catch (error) {
      console.warn("[billing] rejected a Stripe webhook:", error);
      return c.json({ error: "Invalid webhook" }, 400);
    }
    return c.json({ received: true });
  })
  .get("/admin/overview", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const settings = await getBillingSettings();
    const period = billingPeriodOf(new Date());
    const admins = await listBillingAdmins();
    const rows = await Promise.all(
      admins.map(async (admin) => {
        const [estimate, invoices, balanceCents] = await Promise.all([
          estimateBillingPeriod(admin.userId, period),
          listBillingInvoices(admin.userId, 6),
          settings.enabled ? getBalanceCents(admin.userId) : Promise.resolve(0),
        ]);
        return {
          ...admin,
          balanceCents,
          estimate: {
            activeSites: estimate.activeSites,
            aiCostUsd: estimate.aiCostUsd,
            totalCents: estimate.totalCents,
            usdToEurRate: estimate.usdToEurRate,
          },
          invoices,
        };
      }),
    );
    return c.json({
      enabled: settings.enabled,
      stripeConfigured: Boolean(settings.stripeSecretKey),
      webhookConfigured: Boolean(settings.stripeWebhookSecret),
      pricing: {
        siteFeeCents: settings.siteFeeCents,
        welcomeCreditCents: settings.welcomeCreditCents,
        aiMarkupPercent: settings.aiMarkupPercent,
        fixedUsdToEurRate: settings.fixedUsdToEurRate,
        automaticTax: settings.automaticTax,
      },
      period,
      admins: rows,
    });
  })
  /** The owner adds or removes AI credit for an admin by hand. */
  .post("/admin/credit", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const parsed = z
      .object({
        userId: z.string().min(1),
        amountCents: z
          .number()
          .int()
          .min(-1_000_000)
          .max(1_000_000)
          .refine((value) => value !== 0),
        note: z.string().trim().max(200).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Give a user and a non-zero amount." }, 400);
    const admins = await listBillingAdmins();
    if (!admins.some((admin) => admin.userId === parsed.data.userId)) {
      return c.json({ error: "This user does not pay for any website." }, 404);
    }
    const balanceCents = await adjustBalance({
      userId: parsed.data.userId,
      amountCents: parsed.data.amountCents,
      note: parsed.data.note || null,
    });
    return c.json({ balanceCents });
  })
  /** Invoice a period now instead of waiting for the daily run. Idempotent. */
  .post("/admin/run", async (c) => {
    const r = await requireOwner(c);
    if ("error" in r) return r.error;
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        period: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
          .optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: "Period must look like 2026-11." }, 400);
    if (parsed.data.period && parsed.data.period >= billingPeriodOf(new Date())) {
      return c.json({ error: "Only months that have ended can be invoiced." }, 400);
    }
    try {
      return c.json(await runMonthlyBilling(parsed.data.period));
    } catch (error) {
      console.error("[billing] manual run failed:", error);
      return c.json({ error: "The billing run failed. See the server log." }, 500);
    }
  });
