import { beforeEach, describe, expect, it, vi } from "vitest";
import { sqlAll, sqlGet, sqlRun, useFreshDatabase } from "../test-support/database.js";
import type { BalanceMail } from "./billing-balance.js";
import type { StripeBillingGateway } from "./billing-stripe.js";

type Balance = typeof import("./billing-balance.js");

let balance: Balance;
let setSettings: typeof import("./instance-settings.js")["setInstanceSettingsAtomically"];
let mails: BalanceMail[];
let runCounter = 0;

const EUR = 1_000_000;
const DAY_MS = 24 * 60 * 60_000;
/** With the markup at 0 and the rate at 1, one dollar of usage costs one euro. */
const PLAIN_PRICING = [
  { key: "BILLING_AI_MARKUP_PERCENT", value: "0" },
  { key: "BILLING_USD_EUR_RATE", value: "1" },
];

/**
 * Switch billing on. The websites that exist at that point count as paid
 * for: their first fee went through, so each has its free credit.
 */
async function enableBilling(extra: { key: string; value: string }[] = PLAIN_PRICING) {
  await setSettings([
    { key: "BILLING_ENABLED", value: "true" },
    { key: "STRIPE_SECRET_KEY", value: "sk_test_quillra" },
    ...(extra as Parameters<typeof setSettings>[0]),
  ]);
  const sites = await sqlAll<{ id: string; billing_user_id: string }>(
    "SELECT id, billing_user_id FROM projects WHERE billing_user_id IS NOT NULL",
  );
  for (const site of sites) await balance.bookWelcomeCredit(site.billing_user_id, site.id);
}

async function addProject(id: string, billingUserId: string | null, name = id) {
  await sqlRun(
    `INSERT INTO projects (id, name, github_repo_full_name, billing_user_id)
     VALUES ($1, $2, 'example/site', $3)`,
    [id, name, billingUserId],
  );
}

/** One AI run of `usd` dollars on a website, booked the way the chat books it. */
function use(usd: number, projectId = "p1", runUserId = "client", billingUserId = "friend") {
  runCounter += 1;
  return balance.chargeRun(
    { agentRunId: `run-${runCounter}`, projectId, billingUserId, runUserId, costUsd: usd },
    { sendMail: async (mail) => void mails.push(mail) },
  );
}

/** Usage that happened in the past, to build up a week of history. */
async function addPastUsage(euros: number, daysAgo: number, userId = "friend") {
  runCounter += 1;
  await sqlRun(
    `INSERT INTO billing_ledger (id, user_id, kind, amount_micros, project_id, reference, created_at)
     VALUES ($1, $2, 'usage', $3, 'p1', $4, $5)`,
    [
      `past-${runCounter}`,
      userId,
      -euros * EUR,
      `run:past-${runCounter}`,
      new Date(Date.now() - daysAgo * DAY_MS),
    ],
  );
}

async function addCredit(euros: number, kind: "top_up" | "adjustment" = "top_up") {
  runCounter += 1;
  await sqlRun(
    `INSERT INTO billing_ledger (id, user_id, kind, amount_micros, reference)
     VALUES ($1, 'friend', $2, $3, $4)`,
    [`credit-${runCounter}`, kind, euros * EUR, `test:${runCounter}`],
  );
}

beforeEach(async () => {
  await useFreshDatabase();
  vi.resetModules();
  vi.stubEnv("QUILLRA_ENCRYPTION_KEY", "ab".repeat(32));
  balance = await import("./billing-balance.js");
  ({ setInstanceSettingsAtomically: setSettings } = await import("./instance-settings.js"));
  mails = [];
  for (const [id, role] of [
    ["owner", "owner"],
    ["friend", "member"],
    ["client", "member"],
  ]) {
    await sqlRun(
      `INSERT INTO "user" (id, name, email, "emailVerified", instance_role)
       VALUES ($1, $2, $3, true, $4)`,
      [id, `Name ${id}`, `${id}@example.test`, role],
    );
  }
});

describe("free starting credit", () => {
  it("is booked once per website and never by itself", async () => {
    await addProject("p1", "friend");
    await addProject("p2", "friend");
    await enableBilling();
    await expect(balance.getBalanceCents("friend")).resolves.toBe(4000);

    // A website whose first fee is not paid adds nothing, however often the
    // balance is read or used.
    await addProject("p3", "friend");
    await use(1, "p3");
    await expect(balance.getBalanceCents("friend")).resolves.toBe(3900);

    await balance.bookWelcomeCredit("friend", "p3");
    await balance.bookWelcomeCredit("friend", "p3");
    await expect(balance.getBalanceCents("friend")).resolves.toBe(5900);
    expect(
      await sqlAll("SELECT id FROM billing_ledger WHERE kind = 'welcome_credit'"),
    ).toHaveLength(3);
  });

  it("uses the configured amount", async () => {
    await addProject("p1", "friend");
    await enableBilling([{ key: "BILLING_WELCOME_CREDIT_EUR", value: "7.5" }]);
    await expect(balance.getBalanceCents("friend")).resolves.toBe(750);
  });
});

describe("booking usage", () => {
  it("deducts the API cost plus the markup in euros, once per run", async () => {
    await addProject("p1", "friend");
    await enableBilling([
      { key: "BILLING_AI_MARKUP_PERCENT", value: "5" },
      { key: "BILLING_USD_EUR_RATE", value: "0.9" },
    ]);

    // 10 USD * 1.05 * 0.9 = 9.45 EUR.
    const charge = {
      agentRunId: "run-a",
      projectId: "p1",
      billingUserId: "friend",
      runUserId: "client",
      costUsd: 10,
    };
    await balance.chargeRun(charge);
    await balance.chargeRun(charge);

    await expect(balance.getBalanceCents("friend")).resolves.toBe(2000 - 945);
    expect(
      await sqlGet(
        "SELECT amount_micros::float8 AS micros, cost_usd, usd_to_eur_rate, markup_percent, run_user_id FROM billing_ledger WHERE kind = 'usage'",
      ),
    ).toEqual({
      micros: -9_450_000,
      cost_usd: 10,
      usd_to_eur_rate: 0.9,
      markup_percent: 5,
      run_user_id: "client",
    });
  });

  it("keeps sub-cent runs exact", async () => {
    await addProject("p1", "friend");
    await enableBilling();
    for (let index = 0; index < 30; index += 1) await use(0.004);
    // 30 runs of 0.4 cents are 12 cents, which whole-cent rounding would lose.
    await expect(balance.getBalanceCents("friend")).resolves.toBe(2000 - 12);
  });

  it("books nothing for runs without a paying admin or while billing is off", async () => {
    await addProject("p1", "friend");
    await balance.chargeRun({
      agentRunId: "off",
      projectId: "p1",
      billingUserId: "friend",
      runUserId: "client",
      costUsd: 5,
    });
    await enableBilling();
    await balance.chargeRun({
      agentRunId: "unbilled",
      projectId: "p1",
      billingUserId: null,
      runUserId: "client",
      costUsd: 5,
    });
    expect(await sqlAll("SELECT id FROM billing_ledger WHERE kind = 'usage'")).toHaveLength(0);
  });

  it("still books a run when the exchange rate feed is down", async () => {
    await addProject("p1", "friend");
    await enableBilling([{ key: "BILLING_AI_MARKUP_PERCENT", value: "0" }]);
    const charge = (id: string, fetchUsdToEurRate: () => Promise<number>) =>
      balance.chargeRun(
        {
          agentRunId: id,
          projectId: "p1",
          billingUserId: "friend",
          runUserId: "client",
          costUsd: 1,
        },
        { fetchUsdToEurRate },
      );

    await charge("first", async () => 0.8);
    await charge("second", async () => {
      throw new Error("feed down");
    });

    // The second run reuses the rate of the last booking.
    await expect(balance.getBalanceCents("friend")).resolves.toBe(2000 - 160);
  });
});

describe("blocking at an empty balance", () => {
  it("blocks the website once its admin's balance is used up", async () => {
    await addProject("p1", "friend");
    await expect(balance.isBalanceExhausted("friend")).resolves.toBe(false);

    await enableBilling();
    const site = { id: "p1", billingUserId: "friend", aiBudgetCents: null };
    await expect(balance.runBlockMessage(site)).resolves.toBeNull();
    await expect(balance.isBalanceExhausted("friend")).resolves.toBe(false);
    await use(19.99);
    await expect(balance.isBalanceExhausted("friend")).resolves.toBe(false);
    // A run that is already going may overdraw; the next one is refused.
    await use(3);
    await expect(balance.getBalanceCents("friend")).resolves.toBe(-299);
    await expect(balance.isBalanceExhausted("friend")).resolves.toBe(true);
    await expect(balance.runBlockMessage(site)).resolves.toBe(balance.BALANCE_EXHAUSTED_MESSAGE);

    await addCredit(10);
    await expect(balance.isBalanceExhausted("friend")).resolves.toBe(false);
  });

  it("never blocks sites without a paying admin or the owner's sites", async () => {
    await enableBilling();
    await expect(balance.isBalanceExhausted(null)).resolves.toBe(false);
    await expect(balance.isBalanceExhausted("owner")).resolves.toBe(false);
    // An admin without any website has no credit and is blocked.
    await expect(balance.isBalanceExhausted("friend")).resolves.toBe(true);
  });
});

describe("monthly budget per website", () => {
  const budgetMails: import("./billing-balance.js").BudgetMail[] = [];
  const useOn = (usd: number, projectId: string) => {
    runCounter += 1;
    return balance.chargeRun(
      {
        agentRunId: `run-${runCounter}`,
        projectId,
        billingUserId: "friend",
        runUserId: "client",
        costUsd: usd,
      },
      {
        sendMail: async (mail) => void mails.push(mail),
        sendBudgetMail: async (mail) => void budgetMails.push(mail),
      },
    );
  };
  const blockOf = async (projectId: string) => {
    const row = await sqlGet<{ ai_budget_cents: number | null }>(
      "SELECT ai_budget_cents FROM projects WHERE id = $1",
      [projectId],
    );
    return balance.runBlockMessage({
      id: projectId,
      billingUserId: "friend",
      aiBudgetCents: row?.ai_budget_cents ?? null,
    });
  };

  beforeEach(async () => {
    budgetMails.length = 0;
    await addProject("p1", "friend", "Bakery");
    await addProject("p2", "friend", "Atelier");
    await enableBilling();
    await addCredit(500);
  });

  it("pauses only the website that reached its budget and tells the admin once", async () => {
    await expect(balance.setSiteBudget("friend", "p1", 1000)).resolves.toBe(true);

    await useOn(9.99, "p1");
    await expect(blockOf("p1")).resolves.toBeNull();
    expect(budgetMails).toEqual([]);

    await useOn(0.5, "p1");
    await expect(blockOf("p1")).resolves.toBe(balance.SITE_BUDGET_EXHAUSTED_MESSAGE);
    await expect(blockOf("p2")).resolves.toBeNull();
    await useOn(0.5, "p1");
    expect(budgetMails).toHaveLength(1);
    expect(budgetMails[0]).toMatchObject({
      to: "friend@example.test",
      projectName: "Bakery",
      budgetCents: 1000,
    });

    await expect(balance.listBilledSites("friend")).resolves.toEqual([
      expect.objectContaining({
        projectName: "Atelier",
        monthlyBudgetCents: null,
        usedThisMonthCents: 0,
        budgetReached: false,
        creditGranted: true,
        activation: null,
      }),
      expect.objectContaining({
        projectName: "Bakery",
        monthlyBudgetCents: 1000,
        usedThisMonthCents: 1099,
        budgetReached: true,
      }),
    ]);
  });

  it("starts fresh every calendar month", async () => {
    await balance.setSiteBudget("friend", "p1", 1000);
    await useOn(30, "p1");
    await expect(blockOf("p1")).resolves.toBe(balance.SITE_BUDGET_EXHAUSTED_MESSAGE);

    await sqlRun(
      `UPDATE billing_ledger SET created_at = created_at - interval '40 days' WHERE kind = 'usage'`,
    );
    await expect(blockOf("p1")).resolves.toBeNull();
  });

  it("lets the admin raise or remove the budget, and nobody else set it", async () => {
    await balance.setSiteBudget("friend", "p1", 1000);
    await useOn(12, "p1");
    expect(budgetMails).toHaveLength(1);

    await balance.setSiteBudget("friend", "p1", 2000);
    await expect(blockOf("p1")).resolves.toBeNull();
    // The raised budget is announced again when it is reached.
    await useOn(9, "p1");
    expect(budgetMails).toHaveLength(2);

    await balance.setSiteBudget("friend", "p1", null);
    await expect(blockOf("p1")).resolves.toBeNull();

    await expect(balance.setSiteBudget("client", "p1", 5)).resolves.toBe(false);
    await expect(balance.setSiteBudget("friend", "missing", 5)).resolves.toBe(false);
    // A budget of zero pauses the website right away.
    await balance.setSiteBudget("friend", "p2", 0);
    await expect(blockOf("p2")).resolves.toBe(balance.SITE_BUDGET_EXHAUSTED_MESSAGE);
  });
});

describe("warning levels", () => {
  const levels = (dailyEuros: number | null, funded: boolean, days = [3, 1], minEuros = 20) =>
    balance
      .warningLevels({
        dailyBurnMicros: dailyEuros === null ? null : dailyEuros * EUR,
        days,
        minMicros: minEuros * EUR,
        funded,
      })
      .map((level) => level / EUR);

  it("warns at 3 days and 1 day of the last week's daily usage", () => {
    expect(levels(10, true)).toEqual([30, 10]);
    expect(levels(10, false)).toEqual([30, 10]);
  });

  it("uses the fixed 20 euros when a week of usage is not known yet", () => {
    expect(levels(null, true)).toEqual([20]);
  });

  it("uses the fixed 20 euros when 3 days of usage are worth less", () => {
    // 2 euros a day: 3 days are 6 euros, below the minimum.
    expect(levels(2, true)).toEqual([20, 2]);
    expect(levels(0, true)).toEqual([20]);
    // Exactly 20 euros in 3 days is no longer "under".
    expect(levels(20 / 3, true)[0]).toBeCloseTo(20);
  });

  it("leaves the fixed minimum out while the balance is free credit only", () => {
    expect(levels(null, false)).toEqual([]);
    expect(levels(2, false)).toEqual([6, 2]);
  });

  it("follows the configured days and minimum", () => {
    expect(levels(10, true, [7, 2, 5], 50)).toEqual([70, 50, 20]);
    expect(levels(1, true, [5], 0)).toEqual([5]);
    expect(balance.parseWarnDays("5, 2,2,x,0,61")).toEqual([5, 2]);
    expect(balance.parseWarnDays(null)).toEqual([3, 1]);
  });

  it("maps a balance to its stage", () => {
    expect(balance.warningStage(31 * EUR, [30 * EUR, 10 * EUR])).toBe(0);
    expect(balance.warningStage(30 * EUR, [30 * EUR, 10 * EUR])).toBe(1);
    expect(balance.warningStage(5 * EUR, [30 * EUR, 10 * EUR])).toBe(2);
    expect(balance.warningStage(0, [30 * EUR, 10 * EUR])).toBe(balance.EMPTY_STAGE);
  });
});

describe("warning mails", () => {
  it("mails once when the free credit is used up, without a low-balance mail before", async () => {
    await addProject("p1", "friend");
    await enableBilling();

    await use(5);
    await use(14);
    expect(mails).toEqual([]);
    await use(2);
    await use(1);

    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ kind: "empty", to: "friend@example.test", balanceCents: 0 });
    expect(mails[0]?.billingUrl).toMatch(/\/billing$/);
  });

  it("mails at the fixed minimum once the admin has paid in, then again when empty", async () => {
    await addProject("p1", "friend");
    await enableBilling();
    await addCredit(30);

    await use(29);
    expect(mails).toEqual([]);
    await use(2);
    await use(1);
    expect(mails.map((mail) => [mail.kind, mail.balanceCents])).toEqual([["low", 1900]]);

    await use(18);
    expect(mails.map((mail) => mail.kind)).toEqual(["low", "empty"]);
  });

  it("mails at 3 days and at 1 day of runway from the last week's usage", async () => {
    await addProject("p1", "friend");
    await enableBilling();
    await addCredit(400);
    // 70 euros in the last 7 days with history older than a week: 10 a day.
    await addPastUsage(1, 9);
    for (let day = 1; day <= 7; day += 1) await addPastUsage(10, day - 0.5);
    // Balance: 20 free + 400 - 71 = 349. Each run below adds to the weekly
    // usage, so the levels move with it.
    // Weekly usage 170, about 24.3 a day: 249 left is far above 3 days (72.9).
    await use(100);
    expect(mails).toEqual([]);

    // Weekly usage 350, 50 a day: 69 left is under 3 days (150), above 1 day.
    await use(180);
    expect(mails.map((mail) => mail.kind)).toEqual(["low"]);
    expect(mails[0]?.runwayDays).toBeCloseTo(69 / 50, 2);

    // Weekly usage 380, about 54.3 a day: 39 left is under 1 day.
    await use(30);
    expect(mails.map((mail) => mail.kind)).toEqual(["low", "low"]);
    await use(1);
    expect(mails).toHaveLength(2);
  });

  it("arms the warnings again after a top-up", async () => {
    await addProject("p1", "friend");
    await enableBilling();
    await addCredit(10);
    await use(15);
    expect(mails.map((mail) => mail.kind)).toEqual(["low"]);

    await sqlRun(
      `INSERT INTO billing_customers (user_id, stripe_customer_id) VALUES ('friend', 'cus_friend')`,
    );
    await balance.applyTopUpPaid({
      sessionId: "cs_1",
      customerId: "cus_friend",
      amountCents: 5000,
    });
    expect(await sqlGet("SELECT warn_stage FROM billing_balance_settings")).toEqual({
      warn_stage: 0,
    });

    await use(46);
    expect(mails.map((mail) => mail.kind)).toEqual(["low", "low"]);
  });

  it("respects the admin's own thresholds and does not mail for a settings change", async () => {
    await addProject("p1", "friend");
    await enableBilling();
    await addCredit(100);

    await balance.updateWarningSettings("friend", { days: [3, 1], minCents: 11_500 });
    expect(mails).toEqual([]);
    await expect(balance.getWarningsView("friend")).resolves.toMatchObject({
      days: [3, 1],
      minCents: 11_500,
      thresholdsCents: [11_500],
      defaults: { days: [3, 1], minCents: 2000 },
    });

    // 120 is above 115; one euro of usage is still above, six more is below.
    await use(1);
    expect(mails).toEqual([]);
    await balance.updateWarningSettings("friend", { days: [3, 1], minCents: 10_000 });
    await use(20);
    expect(mails.map((mail) => [mail.kind, mail.balanceCents])).toEqual([["low", 9900]]);
  });
});

describe("top-ups", () => {
  function fakeGateway() {
    const createTopUpSession = vi.fn(
      async (_input: Parameters<StripeBillingGateway["createTopUpSession"]>[0]) =>
        "https://checkout.stripe.test/top-up",
    );
    const gateway = {
      createCustomer: vi.fn(async ({ userId }: { userId: string }) => `cus_${userId}`),
      createTopUpSession,
    } as unknown as StripeBillingGateway;
    return { gateway, createTopUpSession };
  }

  it("opens a Stripe payment for the net amount", async () => {
    await enableBilling([{ key: "BILLING_AUTOMATIC_TAX", value: "true" }]);
    const { gateway, createTopUpSession } = fakeGateway();

    await expect(
      balance.createTopUpUrl("friend", 5000, "https://cms.example/billing", gateway),
    ).resolves.toBe("https://checkout.stripe.test/top-up");
    expect(createTopUpSession).toHaveBeenCalledWith({
      customerId: "cus_friend",
      userId: "friend",
      amountCents: 5000,
      automaticTax: true,
      successUrl: "https://cms.example/billing?billing=topped-up",
      cancelUrl: "https://cms.example/billing?billing=cancelled",
    });

    for (const amount of [999, 200_001, 12.5]) {
      await expect(
        balance.createTopUpUrl("friend", amount, "https://cms.example/billing", gateway),
      ).rejects.toBeInstanceOf(RangeError);
    }
  });

  it("credits a paid top-up once, however often Stripe reports it", async () => {
    await addProject("p1", "friend");
    await enableBilling();
    await sqlRun(
      `INSERT INTO billing_customers (user_id, stripe_customer_id) VALUES ('friend', 'cus_friend')`,
    );
    const { applyStripeBillingEvent } = await import("./billing.js");
    const event = {
      type: "top_up_paid" as const,
      sessionId: "cs_1",
      customerId: "cus_friend",
      amountCents: 5000,
    };

    await applyStripeBillingEvent(event, fakeGateway().gateway);
    await applyStripeBillingEvent(event, fakeGateway().gateway);
    await applyStripeBillingEvent({ ...event, customerId: "cus_unknown" }, fakeGateway().gateway);

    await expect(balance.getBalanceCents("friend")).resolves.toBe(7000);
    await expect(balance.getBalanceOverview("friend")).resolves.toMatchObject({
      balanceCents: 7000,
      blocked: false,
      entries: expect.arrayContaining([
        expect.objectContaining({ kind: "top_up", amountCents: 5000, projectName: null }),
        expect.objectContaining({ kind: "welcome_credit", amountCents: 2000, projectName: "p1" }),
      ]),
    });
  });
});

describe("usage per client", () => {
  it("lists what each person used on each website in a month", async () => {
    await addProject("p1", "friend", "Bakery");
    await addProject("p2", "friend", "Atelier");
    await addProject("other", "owner", "Someone else");
    await sqlRun(
      `INSERT INTO project_members (id, project_id, user_id, role)
       VALUES ('m1', 'p1', 'client', 'client'), ('m2', 'p1', 'friend', 'admin')`,
    );
    await enableBilling();
    await addCredit(500);

    await use(3, "p1", "client");
    await use(2, "p1", "client");
    await use(1.5, "p1", "friend");
    await use(4, "p2", "gone-user");
    await use(9, "other", "client", "owner");
    await sqlRun(
      `UPDATE billing_ledger SET created_at = '2020-01-15T00:00:00Z' WHERE project_id = 'p2'`,
    );

    const current = new Date().toISOString().slice(0, 7);
    const usage = await balance.usageByClient("friend");
    expect(usage).toMatchObject({
      period: current,
      periods: [current, "2020-01"],
      totalCents: 650,
    });
    expect(usage.sites).toEqual([
      {
        projectId: "p1",
        projectName: "Bakery",
        runs: 3,
        costCents: 650,
        members: [
          {
            userId: "client",
            name: "Name client",
            email: "client@example.test",
            role: "client",
            runs: 2,
            costCents: 500,
          },
          {
            userId: "friend",
            name: "Name friend",
            email: "friend@example.test",
            role: "admin",
            runs: 1,
            costCents: 150,
          },
        ],
      },
    ]);

    await expect(balance.usageByClient("friend", "2020-01")).resolves.toMatchObject({
      totalCents: 400,
      sites: [
        {
          projectName: "Atelier",
          members: [{ userId: "gone-user", name: "(removed user)", email: null, role: null }],
        },
      ],
    });
  });
});
