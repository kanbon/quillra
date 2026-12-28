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
      pricing: { siteFeeCents: 2000, aiMarkupPercent: 5 },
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

    const friend = await (await buildApp({ userId: "friend" })).request("/");
    expect(await friend.json()).toMatchObject({
      enabled: true,
      billable: true,
      hasPaymentMethod: false,
      estimate: { activeSites: 1, siteFeeCents: 2000, aiFeeCents: 945, totalCents: 2945 },
      invoices: [],
    });

    const owner = await (await buildApp({ userId: "owner" })).request("/");
    expect(await owner.json()).toMatchObject({ enabled: true, billable: false, estimate: null });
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
