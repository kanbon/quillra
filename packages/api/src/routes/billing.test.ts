import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sqlRun, useFreshDatabase } from "../test-support/database.js";

type Session = { userId: string | null; clientProjectId?: string };

async function buildApp(session: Session) {
  const { billingRouter } = await import("./billing.js");
  const app = new Hono<{
    Variables: { user: { id: string } | null; clientSession: { projectId: string } | null };
  }>();
  app.use("*", async (c, next) => {
    c.set("user", session.userId ? { id: session.userId } : null);
    c.set("clientSession", session.clientProjectId ? { projectId: session.clientProjectId } : null);
    await next();
  });
  app.route("/", billingRouter as never);
  return app;
}

async function enableBilling() {
  const { setInstanceSettingsAtomically } = await import("../services/instance-settings.js");
  await setInstanceSettingsAtomically([
    { key: "BILLING_ENABLED", value: "true" },
    { key: "STRIPE_SECRET_KEY", value: "sk_test_quillra" },
    { key: "STRIPE_WEBHOOK_SECRET", value: "whsec_test" },
    { key: "BILLING_USD_EUR_RATE", value: "0.9" },
  ]);
}

beforeEach(async () => {
  await useFreshDatabase();
  vi.resetModules();
  vi.stubEnv("QUILLRA_ENCRYPTION_KEY", "ab".repeat(32));
  // Importing the database module applies the schema before rows are seeded.
  await import("../db/index.js");
  for (const [id, role] of [
    ["owner", "owner"],
    ["friend", "member"],
  ]) {
    await sqlRun(
      `INSERT INTO "user" (id, name, email, "emailVerified", instance_role)
       VALUES ($1, $1, $2, true, $3)`,
      [id, `${id}@example.test`, role],
    );
  }
});

describe("billing routes", () => {
  it("requires a signed-in team member", async () => {
    expect((await (await buildApp({ userId: null })).request("/")).status).toBe(401);
    const asClient = await buildApp({ userId: "friend", clientProjectId: "project-1" });
    expect((await asClient.request("/")).status).toBe(403);
    expect((await asClient.request("/payment-method", { method: "POST" })).status).toBe(403);
    expect((await asClient.request("/admin/overview")).status).toBe(403);
  });

  it("reports billing as off until the owner enables it", async () => {
    const response = await (await buildApp({ userId: "friend" })).request("/");
    expect(await response.json()).toMatchObject({
      enabled: false,
      billable: false,
      pricing: { siteFeeCents: 1400, aiMarkupPercent: 5 },
      balance: null,
    });
  });

  it("shows a paying admin their estimate and never bills the owner", async () => {
    await enableBilling();
    await sqlRun(
      `INSERT INTO projects (id, name, github_repo_full_name, billing_user_id)
       VALUES ('p1', 'Alpha', 'example/site', 'friend')`,
    );
    await sqlRun(
      `INSERT INTO agent_runs (id, project_id, user_id, cost_usd, billing_user_id)
       VALUES ('run-1', 'p1', 'client-1', '10', 'friend')`,
    );

    // Before the website's first fee is paid there is no credit.
    const unpaid = await (await buildApp({ userId: "friend" })).request("/");
    expect(await unpaid.json()).toMatchObject({
      balance: {
        balanceCents: 0,
        blocked: true,
        entries: [],
        sites: [{ projectId: "p1", activation: null, creditGranted: false }],
      },
    });
    const { bookWelcomeCredit } = await import("../services/billing-balance.js");
    await bookWelcomeCredit("friend", "p1");

    const friend = await (await buildApp({ userId: "friend" })).request("/");
    expect(await friend.json()).toMatchObject({
      enabled: true,
      billable: true,
      hasPaymentMethod: false,
      // The invoice estimate holds the website fee only.
      estimate: { activeSites: 1, siteFeeCents: 1400, aiFeeCents: 0, totalCents: 1400 },
      invoices: [],
      // One paid website, so one free starting credit of 20 euros.
      balance: {
        balanceCents: 2000,
        blocked: false,
        welcomeCreditCents: 2000,
        warnings: { days: [3, 1], minCents: 2000, thresholdsCents: [] },
        topUp: { minCents: 1000, maxCents: 200000 },
        entries: [{ kind: "welcome_credit", amountCents: 2000, projectName: "Alpha" }],
      },
    });

    const owner = await (await buildApp({ userId: "owner" })).request("/");
    expect(await owner.json()).toMatchObject({
      enabled: true,
      billable: false,
      estimate: null,
      balance: null,
    });
  });

  it("validates top-ups and warning settings and shows usage per client", async () => {
    await enableBilling();
    await sqlRun(
      `INSERT INTO projects (id, name, github_repo_full_name, billing_user_id)
       VALUES ('p1', 'Alpha', 'example/site', 'friend')`,
    );
    const app = await buildApp({ userId: "friend" });
    const send = (path: string, method: string, body: unknown) =>
      app.request(path, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    expect((await send("/top-up", "POST", { amountCents: 500 })).status).toBe(400);
    expect((await send("/top-up", "POST", { amountCents: 10.5 })).status).toBe(400);
    expect((await send("/top-up", "POST", { amountCents: 500_000 })).status).toBe(400);

    expect((await send("/balance-warnings", "PUT", { days: [], minCents: 0 })).status).toBe(400);
    expect((await send("/balance-warnings", "PUT", { days: [0], minCents: 0 })).status).toBe(400);
    const saved = await send("/balance-warnings", "PUT", { days: [2, 5], minCents: 5000 });
    expect(await saved.json()).toMatchObject({ warnings: { days: [5, 2], minCents: 5000 } });

    expect((await send("/sites/p1/budget", "PUT", { monthlyBudgetCents: 12.5 })).status).toBe(400);
    expect((await send("/sites/nope/budget", "PUT", { monthlyBudgetCents: 500 })).status).toBe(404);
    const budget = await send("/sites/p1/budget", "PUT", { monthlyBudgetCents: 500 });
    expect(await budget.json()).toMatchObject({
      sites: [{ projectId: "p1", monthlyBudgetCents: 500, budgetReached: false }],
    });
    expect((await send("/sites/nope/activate", "POST", {})).status).toBe(404);

    const { chargeRun } = await import("../services/billing-balance.js");
    await chargeRun({
      agentRunId: "run-1",
      projectId: "p1",
      billingUserId: "friend",
      runUserId: "friend",
      costUsd: 10,
    });
    const usage = await app.request("/usage");
    expect(await usage.json()).toMatchObject({
      // 10 USD plus 5% at the fixed rate of 0.9.
      totalCents: 945,
      sites: [{ projectName: "Alpha", runs: 1, costCents: 945, members: [{ userId: "friend" }] }],
    });
    expect((await app.request("/usage?period=2026-13")).status).toBe(400);
  });

  it("lets only the owner adjust an admin's balance", async () => {
    await enableBilling();
    await sqlRun(
      `INSERT INTO projects (id, name, github_repo_full_name, billing_user_id)
       VALUES ('p1', 'Alpha', 'example/site', 'friend')`,
    );
    const credit = (userId: string, body: unknown) =>
      buildApp({ userId }).then((app) =>
        app.request("/admin/credit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

    expect((await credit("friend", { userId: "friend", amountCents: 5000 })).status).toBe(403);
    expect((await credit("owner", { userId: "friend", amountCents: 0 })).status).toBe(400);
    expect((await credit("owner", { userId: "owner", amountCents: 5000 })).status).toBe(404);
    const granted = await credit("owner", { userId: "friend", amountCents: 5000, note: "Launch" });
    expect(await granted.json()).toEqual({ balanceCents: 5000 });

    const overview = await (await buildApp({ userId: "owner" })).request("/admin/overview");
    expect(await overview.json()).toMatchObject({
      pricing: { siteFeeCents: 1400, welcomeCreditCents: 2000 },
      admins: [{ userId: "friend", balanceCents: 5000 }],
    });
  });

  it("keeps the overview and the manual run for the owner", async () => {
    await enableBilling();
    const asFriend = await buildApp({ userId: "friend" });
    expect((await asFriend.request("/admin/overview")).status).toBe(403);
    expect((await asFriend.request("/admin/run", { method: "POST" })).status).toBe(403);

    const asOwner = await buildApp({ userId: "owner" });
    const overview = await asOwner.request("/admin/overview");
    expect(await overview.json()).toMatchObject({
      enabled: true,
      stripeConfigured: true,
      webhookConfigured: true,
      admins: [],
    });
    const currentMonth = new Date().toISOString().slice(0, 7);
    const tooEarly = await asOwner.request("/admin/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ period: currentMonth }),
    });
    expect(tooEarly.status).toBe(400);
    const run = await asOwner.request("/admin/run", { method: "POST" });
    expect(await run.json()).toMatchObject({ skipped: null, invoiced: 0, failed: 0 });
  });

  it("rejects webhook calls without a valid Stripe signature", async () => {
    await enableBilling();
    const app = await buildApp({ userId: null });

    expect((await app.request("/webhook", { method: "POST", body: "{}" })).status).toBe(400);
    const forged = await app.request("/webhook", {
      method: "POST",
      headers: { "stripe-signature": "t=1,v1=deadbeef" },
      body: JSON.stringify({ type: "invoice.paid", data: { object: { id: "in_1" } } }),
    });
    expect(forged.status).toBe(400);
  });
});
