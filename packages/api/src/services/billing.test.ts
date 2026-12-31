import { beforeEach, describe, expect, it, vi } from "vitest";
import { sqlAll, sqlGet, sqlRun, useFreshDatabase } from "../test-support/database.js";
import type { StripeBillingGateway } from "./billing-stripe.js";

type Billing = typeof import("./billing.js");
type CreateInvoiceInput = Parameters<StripeBillingGateway["createInvoice"]>[0];

let billing: Billing;
let setSettings: typeof import("./instance-settings.js")["setInstanceSettingsAtomically"];

const PERIOD = "2026-11";
const IN_PERIOD = new Date("2026-11-15T12:00:00Z");

function fakeGateway(overrides: Partial<StripeBillingGateway> = {}) {
  const createInvoice = vi.fn(async (input: CreateInvoiceInput) => ({
    id: `in_${input.idempotencyKey}`,
    status: "open",
    hostedInvoiceUrl: "https://invoice.stripe.test/hosted",
  }));
  const gateway: StripeBillingGateway = {
    createCustomer: vi.fn(async ({ userId }) => `cus_${userId}`),
    createSetupSession: vi.fn(async () => "https://checkout.stripe.test/setup"),
    createPortalSession: vi.fn(async () => "https://billing.stripe.test/portal"),
    setDefaultPaymentMethod: vi.fn(async () => undefined),
    createTopUpSession: vi.fn(async () => "https://checkout.stripe.test/top-up"),
    createInvoice,
    parseWebhookEvent: vi.fn(async () => ({ type: "ignored" as const })),
    ...overrides,
  };
  return { gateway, createInvoice: gateway.createInvoice as typeof createInvoice };
}

async function addUser(id: string, instanceRole: "owner" | "member") {
  await sqlRun(
    `INSERT INTO "user" (id, name, email, "emailVerified", instance_role)
     VALUES ($1, $2, $3, true, $4)`,
    [id, `Name ${id}`, `${id}@example.test`, instanceRole],
  );
}

async function addProject(id: string, name: string, billingUserId: string | null) {
  await sqlRun(
    `INSERT INTO projects (id, name, github_repo_full_name, billing_user_id)
     VALUES ($1, $2, 'example/site', $3)`,
    [id, name, billingUserId],
  );
}

let runCounter = 0;
async function addRun(
  projectId: string,
  billingUserId: string | null,
  costUsd: number,
  createdAt: Date = IN_PERIOD,
) {
  runCounter += 1;
  await sqlRun(
    `INSERT INTO agent_runs (id, project_id, user_id, cost_usd, billing_user_id, created_at)
     VALUES ($1, $2, 'someone', $3, $4, $5)`,
    [`run-${runCounter}`, projectId, String(costUsd), billingUserId, createdAt],
  );
}

async function enableBilling(extra: { key: string; value: string }[] = []) {
  await setSettings([
    { key: "BILLING_ENABLED", value: "true" },
    { key: "STRIPE_SECRET_KEY", value: "sk_test_quillra" },
    ...(extra as Parameters<typeof setSettings>[0]),
  ]);
}

function run(gateway: StripeBillingGateway) {
  return billing.runMonthlyBilling(PERIOD, { gateway });
}

beforeEach(async () => {
  await useFreshDatabase();
  vi.resetModules();
  vi.stubEnv("QUILLRA_ENCRYPTION_KEY", "ab".repeat(32));
  billing = await import("./billing.js");
  ({ setInstanceSettingsAtomically: setSettings } = await import("./instance-settings.js"));
  await addUser("owner", "owner");
  await addUser("friend", "member");
});

describe("charge calculation", () => {
  it("charges the flat fee per active site and lists AI usage without invoicing it", () => {
    const charge = billing.computeCharge(
      [
        { projectId: "a", projectName: "Alpha", runs: 3, aiCostUsd: 10 },
        { projectId: "b", projectName: "Beta", runs: 1, aiCostUsd: 0.5 },
        { projectId: "c", projectName: "Idle", runs: 0, aiCostUsd: 0 },
      ],
      { siteFeeCents: 1400 },
    );

    expect(charge.activeSites).toBe(2);
    expect(charge.siteFeeCents).toBe(2800);
    // AI usage is paid from the prepaid balance and never invoiced.
    expect(charge.lines.map((line) => line.aiFeeCents)).toEqual([0, 0]);
    expect(charge.aiFeeCents).toBe(0);
    expect(charge.totalCents).toBe(2800);
    expect(charge.aiCostUsd).toBeCloseTo(10.5);
  });

  it("charges nothing when no site was active", () => {
    const charge = billing.computeCharge(
      [{ projectId: "c", projectName: "Idle", runs: 0, aiCostUsd: 0 }],
      { siteFeeCents: 1400 },
    );
    expect(charge).toMatchObject({ activeSites: 0, totalCents: 0, lines: [] });
  });
});

describe("billing periods", () => {
  it("uses UTC calendar months", () => {
    expect(billing.billingPeriodOf(new Date("2026-11-30T23:59:59Z"))).toBe("2026-11");
    expect(billing.previousBillingPeriod(new Date("2027-01-01T00:00:00Z"))).toBe("2026-12");
    expect(billing.billingPeriodRange("2026-12")).toEqual({
      from: new Date("2026-12-01T00:00:00Z"),
      until: new Date("2027-01-01T00:00:00Z"),
    });
    expect(() => billing.billingPeriodRange("2026-13")).toThrow();
  });
});

describe("monthly invoicing", () => {
  it("does nothing while billing is switched off", async () => {
    await addProject("p1", "Alpha", "friend");
    await addRun("p1", "friend", 10);
    const { gateway, createInvoice } = fakeGateway();

    await expect(run(gateway)).resolves.toMatchObject({ skipped: "disabled", invoiced: 0 });
    expect(createInvoice).not.toHaveBeenCalled();
  });

  it("invoices the paying admin the fee of 14 euros per active site, once", async () => {
    await enableBilling();
    await addProject("p1", "Alpha", "friend");
    await addProject("p2", "Beta", "friend");
    await addProject("p3", "Idle", "friend");
    await addProject("own", "Owner site", null);
    await addRun("p1", "friend", 6);
    await addRun("p1", "friend", 4);
    await addRun("p2", "friend", 0.5);
    // Not billed: the owner's site, usage outside the month, and a run that
    // happened while billing was off (no billing user stamped on it).
    await addRun("own", null, 99);
    await addRun("p3", "friend", 50, new Date("2026-10-31T23:59:59Z"));
    await addRun("p3", "friend", 50, new Date("2026-12-01T00:00:00Z"));
    await addRun("p2", null, 77);
    const { gateway, createInvoice } = fakeGateway();

    await expect(run(gateway)).resolves.toMatchObject({ invoiced: 1, failed: 0 });

    expect(createInvoice).toHaveBeenCalledOnce();
    const input = createInvoice.mock.calls[0]?.[0];
    expect(input).toMatchObject({
      customerId: "cus_friend",
      idempotencyKey: `quillra-friend-${PERIOD}`,
      chargeAutomatically: false,
      automaticTax: false,
    });
    expect(input?.lines).toEqual([
      { description: 'Website "Alpha": monthly fee', amountCents: 1400 },
      { description: 'Website "Beta": monthly fee', amountCents: 1400 },
    ]);

    expect(
      await sqlGet(
        `SELECT user_id, period, status, active_sites, site_fee_cents, ai_fee_cents, total_cents,
                stripe_invoice_id
           FROM billing_invoices`,
      ),
    ).toEqual({
      user_id: "friend",
      period: PERIOD,
      status: "open",
      active_sites: 2,
      site_fee_cents: 2800,
      ai_fee_cents: 0,
      total_cents: 2800,
      stripe_invoice_id: `in_quillra-friend-${PERIOD}`,
    });

    // A second run, for example the next daily tick, must not bill again.
    await expect(run(gateway)).resolves.toMatchObject({ invoiced: 0, alreadyInvoiced: 1 });
    expect(createInvoice).toHaveBeenCalledOnce();
    expect(await sqlAll("SELECT id FROM billing_invoices")).toHaveLength(1);
  });

  it("applies the configured site fee and tax setting", async () => {
    await enableBilling([
      { key: "BILLING_SITE_FEE_EUR", value: "30" },
      { key: "BILLING_AUTOMATIC_TAX", value: "true" },
    ]);
    await addProject("p1", "Alpha", "friend");
    await addRun("p1", "friend", 10);
    const { gateway, createInvoice } = fakeGateway();

    await billing.runMonthlyBilling(PERIOD, { gateway });

    const input = createInvoice.mock.calls[0]?.[0];
    expect(input?.lines.map((line) => line.amountCents)).toEqual([3000]);
    expect(input?.automaticTax).toBe(true);
  });

  it("charges a saved payment method automatically", async () => {
    await enableBilling();
    await addProject("p1", "Alpha", "friend");
    await addRun("p1", "friend", 1);
    await sqlRun(
      `INSERT INTO billing_customers (user_id, stripe_customer_id, default_payment_method_id)
       VALUES ('friend', 'cus_existing', 'pm_card')`,
    );
    const { gateway, createInvoice } = fakeGateway();

    await run(gateway);

    expect(gateway.createCustomer).not.toHaveBeenCalled();
    expect(createInvoice.mock.calls[0]?.[0]).toMatchObject({
      customerId: "cus_existing",
      chargeAutomatically: true,
    });
  });

  it("never bills the instance owner, even if runs carry their id", async () => {
    await enableBilling();
    await addProject("own", "Owner site", "owner");
    await addRun("own", "owner", 10);
    const { gateway, createInvoice } = fakeGateway();

    await expect(run(gateway)).resolves.toMatchObject({ invoiced: 0, failed: 0 });
    expect(createInvoice).not.toHaveBeenCalled();
  });

  it("still bills usage of a site that was deleted during the month", async () => {
    await enableBilling();
    await addRun("gone", "friend", 10);
    const { gateway, createInvoice } = fakeGateway();

    await run(gateway);

    expect(createInvoice.mock.calls[0]?.[0].lines[0]?.description).toContain("(deleted website)");
  });

  it("retries a failed invoice with the amounts it first claimed", async () => {
    await enableBilling();
    await addProject("p1", "Alpha", "friend");
    await addRun("p1", "friend", 10);
    const failing = fakeGateway({
      createInvoice: vi.fn(async () => {
        throw new Error("Stripe is unavailable");
      }),
    });

    await expect(run(failing.gateway)).resolves.toMatchObject({ invoiced: 0, failed: 1 });
    expect(await sqlGet("SELECT status, error FROM billing_invoices")).toEqual({
      status: "error",
      error: "Stripe is unavailable",
    });

    // A second site becomes active late and the fee changes before the retry.
    await addProject("p2", "Beta", "friend");
    await addRun("p2", "friend", 100);
    await setSettings([{ key: "BILLING_SITE_FEE_EUR", value: "99" }]);
    const working = fakeGateway();
    await expect(
      billing.runMonthlyBilling(PERIOD, { gateway: working.gateway }),
    ).resolves.toMatchObject({ invoiced: 1, failed: 0 });

    expect(working.createInvoice.mock.calls[0]?.[0].lines.map((line) => line.amountCents)).toEqual([
      1400,
    ]);
    expect(await sqlGet("SELECT status, error, total_cents FROM billing_invoices")).toEqual({
      status: "open",
      error: null,
      total_cents: 1400,
    });
  });
});

describe("first fee of a website", () => {
  const balanceOf = async (userId: string) =>
    (await import("./billing-balance.js")).getBalanceCents(userId);
  const activation = () =>
    sqlGet<{ status: string; period: string; fee_cents: number; stripe_invoice_id: string | null }>(
      "SELECT status, period, fee_cents, stripe_invoice_id FROM billing_site_activations",
    );
  const currentPeriod = () => new Date().toISOString().slice(0, 7);

  it("charges the first month at once and credits the 20 euros only when it is paid", async () => {
    await enableBilling();
    await addProject("p1", "Alpha", "friend");
    await sqlRun(
      `INSERT INTO billing_customers (user_id, stripe_customer_id, default_payment_method_id)
       VALUES ('friend', 'cus_friend', 'pm_card')`,
    );
    const { gateway, createInvoice } = fakeGateway();

    await expect(billing.startSiteActivation("p1", { gateway })).resolves.toMatchObject({
      status: "open",
      hostedInvoiceUrl: "https://invoice.stripe.test/hosted",
    });
    expect(createInvoice.mock.calls[0]?.[0]).toMatchObject({
      customerId: "cus_friend",
      idempotencyKey: "quillra-activation-p1",
      chargeAutomatically: true,
      lines: [
        {
          description: `Website "Alpha": monthly fee, first month (${currentPeriod()})`,
          amountCents: 1400,
        },
      ],
    });
    // Invoiced, but not paid yet: no credit.
    await expect(balanceOf("friend")).resolves.toBe(0);

    const paid = { type: "invoice_paid" as const, invoiceId: "in_quillra-activation-p1" };
    await billing.applyStripeBillingEvent(paid, gateway);
    await billing.applyStripeBillingEvent(paid, gateway);

    await expect(balanceOf("friend")).resolves.toBe(2000);
    expect(await activation()).toMatchObject({ status: "paid", fee_cents: 1400 });

    // Asking again never invoices the website a second time.
    await expect(billing.startSiteActivation("p1", { gateway })).resolves.toMatchObject({
      status: "paid",
    });
    expect(createInvoice).toHaveBeenCalledOnce();
  });

  it("gives no credit while the payment fails, and gives it once the invoice is paid", async () => {
    await enableBilling();
    await addProject("p1", "Alpha", "friend");
    const { gateway } = fakeGateway();
    await billing.startSiteActivation("p1", { gateway });

    await billing.applyStripeBillingEvent(
      { type: "invoice_payment_failed", invoiceId: "in_quillra-activation-p1" },
      gateway,
    );
    expect(await activation()).toMatchObject({ status: "payment_failed" });
    await expect(balanceOf("friend")).resolves.toBe(0);

    await billing.applyStripeBillingEvent(
      { type: "invoice_paid", invoiceId: "in_quillra-activation-p1" },
      gateway,
    );
    await expect(balanceOf("friend")).resolves.toBe(2000);
  });

  it("credits at once when Stripe reports the invoice as paid right away", async () => {
    await enableBilling();
    await addProject("p1", "Alpha", "friend");
    const { gateway } = fakeGateway({
      createInvoice: vi.fn(async () => ({ id: "in_now", status: "paid", hostedInvoiceUrl: null })),
    });

    await expect(billing.startSiteActivation("p1", { gateway })).resolves.toMatchObject({
      status: "paid",
    });
    await expect(balanceOf("friend")).resolves.toBe(2000);
  });

  it("tries again after Stripe was unreachable, with the fee it first claimed", async () => {
    await enableBilling();
    await addProject("p1", "Alpha", "friend");
    const failing = fakeGateway({
      createInvoice: vi.fn(async () => {
        throw new Error("Stripe is unavailable");
      }),
    });
    await expect(
      billing.startSiteActivation("p1", { gateway: failing.gateway }),
    ).resolves.toMatchObject({ status: "error" });
    await expect(balanceOf("friend")).resolves.toBe(0);

    await setSettings([{ key: "BILLING_SITE_FEE_EUR", value: "99" }]);
    const working = fakeGateway();
    await expect(
      billing.startSiteActivation("p1", { gateway: working.gateway }),
    ).resolves.toMatchObject({ status: "open" });
    expect(working.createInvoice.mock.calls[0]?.[0].lines[0]?.amountCents).toBe(1400);
  });

  it("does not apply to unbilled websites", async () => {
    await addProject("p1", "Alpha", "friend");
    const { gateway, createInvoice } = fakeGateway();
    // Billing is off.
    await expect(billing.startSiteActivation("p1", { gateway })).resolves.toBeNull();

    await enableBilling();
    await addProject("own", "Owner site", null);
    await addProject("own2", "Owner site 2", "owner");
    await expect(billing.startSiteActivation("own", { gateway })).resolves.toBeNull();
    await expect(billing.startSiteActivation("own2", { gateway })).resolves.toBeNull();
    await expect(billing.startSiteActivation("missing", { gateway })).resolves.toBeNull();
    expect(createInvoice).not.toHaveBeenCalled();
  });

  it("needs no payment when the website fee is zero", async () => {
    await enableBilling([{ key: "BILLING_SITE_FEE_EUR", value: "0" }]);
    await addProject("p1", "Alpha", "friend");
    const { gateway, createInvoice } = fakeGateway();

    await expect(billing.startSiteActivation("p1", { gateway })).resolves.toMatchObject({
      status: "paid",
    });
    expect(createInvoice).not.toHaveBeenCalled();
    await expect(balanceOf("friend")).resolves.toBe(2000);
  });

  it("keeps the monthly run from invoicing the month the first fee covers", async () => {
    await enableBilling();
    await addProject("p1", "Alpha", "friend");
    await addProject("p2", "Beta", "friend");
    const first = fakeGateway();
    await billing.startSiteActivation("p1", { gateway: first.gateway });
    // The first fee was charged in the invoiced month; Beta was already there.
    await sqlRun("UPDATE billing_site_activations SET period = $1", [PERIOD]);
    await addRun("p1", "friend", 5);
    await addRun("p2", "friend", 5);
    await addRun("p1", "friend", 5, new Date("2026-12-10T12:00:00Z"));

    const monthly = fakeGateway();
    await run(monthly.gateway);
    expect(monthly.createInvoice.mock.calls[0]?.[0].lines).toEqual([
      { description: 'Website "Beta": monthly fee', amountCents: 1400 },
    ]);

    // The month after is invoiced as usual.
    const next = fakeGateway();
    await billing.runMonthlyBilling("2026-12", { gateway: next.gateway });
    expect(next.createInvoice.mock.calls[0]?.[0].lines).toEqual([
      { description: 'Website "Alpha": monthly fee', amountCents: 1400 },
    ]);
  });
});

describe("who pays", () => {
  it("makes the creating admin the billing user and exempts the owner", async () => {
    await expect(billing.billingUserForNewProject("friend")).resolves.toBe("friend");
    await expect(billing.billingUserForNewProject("owner")).resolves.toBeNull();
  });

  it("stamps runs with the billing user only while billing is enabled", async () => {
    await expect(billing.billingUserForRun("friend")).resolves.toBeNull();
    await enableBilling();
    await expect(billing.billingUserForRun("friend")).resolves.toBe("friend");
    await expect(billing.billingUserForRun(null)).resolves.toBeNull();
  });

  it("requires a payment method before a paying admin adds a site", async () => {
    await expect(billing.assertCanCreateBilledProject("friend")).resolves.toBeUndefined();
    await enableBilling();
    await expect(billing.assertCanCreateBilledProject("owner")).resolves.toBeUndefined();
    await expect(billing.assertCanCreateBilledProject("friend")).rejects.toBeInstanceOf(
      billing.BillingSetupRequiredError,
    );

    await sqlRun(
      `INSERT INTO billing_customers (user_id, stripe_customer_id, default_payment_method_id)
       VALUES ('friend', 'cus_friend', 'pm_card')`,
    );
    await expect(billing.assertCanCreateBilledProject("friend")).resolves.toBeUndefined();
  });
});

describe("Stripe events", () => {
  it("stores a saved payment method and makes it the default for invoices", async () => {
    await sqlRun(
      `INSERT INTO billing_customers (user_id, stripe_customer_id) VALUES ('friend', 'cus_friend')`,
    );
    const { gateway } = fakeGateway();

    await billing.applyStripeBillingEvent(
      { type: "payment_method_saved", customerId: "cus_friend", paymentMethodId: "pm_new" },
      gateway,
    );

    expect(gateway.setDefaultPaymentMethod).toHaveBeenCalledWith("cus_friend", "pm_new");
    await expect(billing.hasPaymentMethod("friend")).resolves.toBe(true);
  });

  it.each([
    ["invoice_paid", "paid"],
    ["invoice_payment_failed", "payment_failed"],
    ["invoice_voided", "void"],
  ] as const)("records %s as %s", async (type, status) => {
    await sqlRun(
      `INSERT INTO billing_invoices
         (id, user_id, period, status, stripe_invoice_id, active_sites, site_fee_cents,
          ai_cost_usd, ai_markup_percent, usd_to_eur_rate, ai_fee_cents, total_cents, lines)
       VALUES ('inv-1', 'friend', $1, 'open', 'in_1', 1, 2000, 0, 5, 0.9, 0, 2000, '[]')`,
      [PERIOD],
    );
    const { gateway } = fakeGateway();

    await billing.applyStripeBillingEvent({ type, invoiceId: "in_1" }, gateway);

    expect(await sqlGet("SELECT status FROM billing_invoices WHERE id = 'inv-1'")).toEqual({
      status,
    });
  });
});

describe("exchange rate feed", () => {
  it("reads the dollar rate from the ECB reference feed", async () => {
    const { parseEcbUsdPerEur, fetchEcbUsdToEurRate } = await import("./exchange-rate.js");
    const xml = `<Cube><Cube time='2026-12-28'><Cube currency='USD' rate='1.2500'/><Cube currency='JPY' rate='160.1'/></Cube></Cube>`;

    expect(parseEcbUsdPerEur(xml)).toBe(1.25);
    expect(parseEcbUsdPerEur("<Cube/>")).toBeNull();
    await expect(
      fetchEcbUsdToEurRate(async () => new Response(xml, { status: 200 })),
    ).resolves.toBeCloseTo(0.8);
    await expect(
      fetchEcbUsdToEurRate(async () => new Response("down", { status: 503 })),
    ).rejects.toThrow("HTTP 503");
  });
});
