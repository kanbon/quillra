import { beforeEach, describe, expect, it, vi } from "vitest";
import { sqlRun, useFreshDatabase } from "../test-support/database.js";

beforeEach(async () => {
  await useFreshDatabase();
  vi.resetModules();
});

describe("client-scoped usage limits", () => {
  it("does not inherit the underlying user's owner cap exemption", async () => {
    const { shouldBlockRun } = await import("./usage-limits.js");
    const now = new Date();
    await sqlRun(
      `INSERT INTO "user"
         (id, name, email, "emailVerified", instance_role, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, true, 'owner', $4, $5)`,
      ["owner-1", "Owner", "owner@example.com", now, now],
    );
    await sqlRun(
      `INSERT INTO usage_limits (scope, target, hard_usd, updated_at)
       VALUES ('role', 'client', 1, $1)`,
      [now],
    );
    await sqlRun(
      `INSERT INTO agent_runs (id, project_id, user_id, cost_usd, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      ["run-1", "project-1", "owner-1", "2", now],
    );

    await expect(shouldBlockRun("owner-1", "client", now)).resolves.toMatchObject({
      blocked: false,
    });
    await expect(
      shouldBlockRun("owner-1", "client", now, { allowOwnerExemption: false }),
    ).resolves.toMatchObject({
      blocked: true,
      spend: 2,
      limits: { hardUsd: 1, hardSource: "role" },
    });
  });
});
