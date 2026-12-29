import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "../lib/auth.js";
import { sqlGet, sqlRun, useFreshDatabase } from "../test-support/database.js";

const CONTROLLED_ENV_KEYS = [
  "QUILLRA_ENCRYPTION_KEY",
  "EMAIL_PROVIDER",
  "RESEND_API_KEY",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_CLIENT_ID",
  "GITHUB_APP_CLIENT_SECRET",
  "NODE_ENV",
] as const;

const originalEnv = new Map(CONTROLLED_ENV_KEYS.map((key) => [key, process.env[key]]));

function restoreEnvironment() {
  for (const key of CONTROLLED_ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

beforeEach(async () => {
  await useFreshDatabase();
  process.env.QUILLRA_ENCRYPTION_KEY = "a".repeat(64);
  process.env.EMAIL_PROVIDER = "none";
  process.env.GITHUB_APP_ID = "42";
  process.env.GITHUB_APP_PRIVATE_KEY = "admin-test-private-key";
  process.env.GITHUB_APP_CLIENT_ID = "Iv1.admin-test";
  process.env.GITHUB_APP_CLIENT_SECRET = "admin-test-secret";
  process.env.NODE_ENV = "test";
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  restoreEnvironment();
});

describe("instance invites", () => {
  it("does not let a project-scoped client session inherit the owner's global role", async () => {
    vi.resetModules();
    const { adminRouter } = await import("./admin.js");
    const now = new Date();
    await sqlRun(
      `INSERT INTO "user"
           (id, name, email, "emailVerified", instance_role, "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, 'owner', $4, $5)`,
      ["owner-1", "Owner", "owner@example.com", now, now],
    );

    const owner = {
      id: "owner-1",
      name: "Owner",
      email: "owner@example.com",
    } as SessionUser;
    const app = new Hono<{
      Variables: {
        user: SessionUser | null;
        clientSession: { projectId: string } | null;
      };
    }>();
    app.use("*", async (c, next) => {
      c.set("user", owner);
      c.set("clientSession", { projectId: "project-1" });
      await next();
    });
    app.route("/", adminRouter);

    const response = await app.request("/members");
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "Owner access required" });
  });

  it("normalizes and refreshes a mixed-case invite without duplicating it", async () => {
    vi.resetModules();
    const { adminRouter } = await import("./admin.js");
    const now = new Date();
    await sqlRun(
      `INSERT INTO "user"
           (id, name, email, "emailVerified", instance_role, "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, 'owner', $4, $5)`,
      ["owner-1", "Owner", "owner@example.com", now, now],
    );
    await sqlRun(
      `INSERT INTO instance_invites
           (id, email, token_hash, invited_by_user_id, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
      [
        "legacy-invite",
        "New.Member@Example.COM",
        "old-hash",
        "owner-1",
        new Date(now.getTime() - 1),
      ],
    );

    const owner = {
      id: "owner-1",
      name: "Owner",
      email: "owner@example.com",
    } as SessionUser;
    const app = new Hono<{ Variables: { user: SessionUser | null } }>();
    app.use("*", async (c, next) => {
      c.set("user", owner);
      await next();
    });
    app.route("/", adminRouter);

    for (const email of [" new.member@example.com ", "NEW.MEMBER@example.com"]) {
      const response = await app.request("/invites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        email: "new.member@example.com",
        emailConfigured: false,
        emailed: false,
      });
    }

    expect(
      await sqlGet(
        `SELECT id, email, count(*) OVER ()::int AS count, expires_at AS "expiresAt"
           FROM instance_invites WHERE lower(email) = $1`,
        ["new.member@example.com"],
      ),
    ).toMatchObject({
      id: "legacy-invite",
      email: "new.member@example.com",
      count: 1,
      expiresAt: expect.any(Date),
    });
    const invite = (await sqlGet(
      `SELECT expires_at AS "expiresAt" FROM instance_invites WHERE id = $1`,
      ["legacy-invite"],
    )) as { expiresAt: Date };
    expect(invite.expiresAt.getTime()).toBeGreaterThan(now.getTime());
  });

  it("delivers instance invitations with the configured instance brand", async () => {
    vi.resetModules();
    const { adminRouter } = await import("./admin.js");
    const { setInstanceSetting } = await import("../services/instance-settings.js");
    const now = new Date();
    await sqlRun(
      `INSERT INTO "user"
           (id, name, email, "emailVerified", instance_role, "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, 'owner', $4, $5)`,
      ["owner-1", "Avery Owner", "owner@example.com", now, now],
    );
    await setInstanceSetting("EMAIL_PROVIDER", "resend");
    await setInstanceSetting("RESEND_API_KEY", "re_instance_invite_test");
    await setInstanceSetting("INSTANCE_NAME", "Atelier North");
    await setInstanceSetting("INSTANCE_LOGO_URL", "https://assets.example.test/atelier-north.png");
    await setInstanceSetting("INSTANCE_ACCENT_COLOR", "#1f6f5b");

    const send = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ id: "instance-invite-email-1" }),
    );
    vi.stubGlobal("fetch", send);
    const owner = {
      id: "owner-1",
      name: "Avery Owner",
      email: "owner@example.com",
    } as SessionUser;
    const app = new Hono<{ Variables: { user: SessionUser | null } }>();
    app.use("*", async (c, next) => {
      c.set("user", owner);
      await next();
    });
    app.route("/", adminRouter);

    const response = await app.request("/invites", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "new.member@example.com" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      email: "new.member@example.com",
      emailConfigured: true,
      emailed: true,
    });
    expect(send).toHaveBeenCalledOnce();
    const [requestUrl, requestInit] = send.mock.calls[0];
    expect(requestUrl).toBe("https://api.resend.com/emails");
    const message = JSON.parse(String(requestInit?.body)) as {
      to: string[];
      subject: string;
      html: string;
      text: string;
    };
    expect(message.to).toEqual(["new.member@example.com"]);
    expect(message.subject).toBe("You're invited to Atelier North");
    expect(message.html).toContain("Atelier North");
    expect(message.html).toContain("https://assets.example.test/atelier-north.png");
    expect(message.html).toContain("#1F6F5B");
    expect(message.text).toContain("Atelier North");
    expect(message.text).toContain("Avery Owner invited you to Atelier North.");
  });

  it("revokes preview capabilities for every project when an instance member is removed", async () => {
    vi.resetModules();
    const { adminRouter } = await import("./admin.js");
    const { issuePreviewCapability, resolvePreviewCapability } = await import(
      "../services/preview-capability.js"
    );
    const { projectWriterAuthorizationEpoch, registerProjectWriter } = await import(
      "../services/project-workspace-lifecycle.js"
    );
    const { encryptSecret } = await import("../services/crypto.js");
    const now = new Date();
    await sqlRun(
      `INSERT INTO "user"
           (id, name, email, "emailVerified", instance_role, "createdAt", "updatedAt")
         VALUES
           ('owner-1', 'Owner', 'owner@example.com', true, 'owner', $1, $2),
           ('member-1', 'Member', 'member@example.com', true, 'member', $3, $4)`,
      [now, now, now, now],
    );
    await sqlRun(
      `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      ["member-1", "101", "member", encryptSecret("member-user-token"), now, now],
    );
    for (const projectId of ["project-1", "project-2", "project-3"]) {
      await sqlRun(
        `INSERT INTO projects (id, name, github_repo_full_name, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5)`,
        [projectId, projectId, `example/${projectId}`, now, now],
      );
    }
    for (const projectId of ["project-1", "project-2"]) {
      await sqlRun(
        `INSERT INTO project_members (id, project_id, user_id, role, created_at)
           VALUES ($1, $2, 'member-1', 'editor', $3)`,
        [`membership-${projectId}`, projectId, now],
      );
    }

    // Each member previews a private draft, so capabilities are keyed by the
    // member's workspace id. Removing member-1 must leave the owner's preview
    // in the same project alone.
    const affectedOne = issuePreviewCapability("project-1.member-1", 4173);
    const affectedTwo = issuePreviewCapability("project-2.member-1", 4174);
    const unaffected = issuePreviewCapability("project-3.member-1", 4175);
    const otherMember = issuePreviewCapability("project-1.owner-1", 4176);
    const owner = {
      id: "owner-1",
      name: "Owner",
      email: "owner@example.com",
    } as SessionUser;
    const app = new Hono<{ Variables: { user: SessionUser | null } }>();
    app.use("*", async (c, next) => {
      c.set("user", owner);
      await next();
    });
    app.route("/", adminRouter);
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const writerCancel = vi.fn();
    const releaseWriter = registerProjectWriter("project-1", writerCancel, {
      userId: "member-1",
      expectedEpoch: projectWriterAuthorizationEpoch("project-1", "member-1"),
    });

    const response = await app.request("/members/member-1", { method: "DELETE" });

    expect(response.status).toBe(204);
    expect(writerCancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/applications/Iv1.admin-test/grant",
      expect.objectContaining({
        method: "DELETE",
        body: JSON.stringify({ access_token: "member-user-token" }),
      }),
    );
    expect(resolvePreviewCapability("4173", affectedOne.token)).toEqual({ ok: false });
    expect(resolvePreviewCapability("4174", affectedTwo.token)).toEqual({ ok: false });
    expect(resolvePreviewCapability("4175", unaffected.token)).toMatchObject({
      ok: true,
      projectId: "project-3.member-1",
    });
    expect(resolvePreviewCapability("4176", otherMember.token)).toMatchObject({
      ok: true,
      projectId: "project-1.owner-1",
    });
    expect(
      await sqlGet(`SELECT count(*)::int AS count FROM "user" WHERE id = $1`, ["member-1"]),
    ).toEqual({ count: 0 });
    expect(
      await sqlGet("SELECT count(*)::int AS count FROM project_members WHERE user_id = $1", [
        "member-1",
      ]),
    ).toEqual({ count: 0 });
    releaseWriter();
  });
});
