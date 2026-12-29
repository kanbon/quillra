import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "../lib/auth.js";
import { sqlAll, sqlGet, sqlRun, useFreshDatabase } from "../test-support/database.js";

const CONTROLLED_ENV_KEYS = [
  "BETTER_AUTH_SECRET",
  "QUILLRA_ENCRYPTION_KEY",
  "QUILLRA_SETUP_TOKEN",
  "EMAIL_PROVIDER",
  "RESEND_API_KEY",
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

async function loadRuntime() {
  vi.resetModules();
  const [
    { teamRouter },
    { teamLoginRouter },
    { clientsRouter },
    { issuePreviewCapability, resolvePreviewCapability },
  ] = await Promise.all([
    import("./team.js"),
    import("./team-login.js"),
    import("./clients.js"),
    import("../services/preview-capability.js"),
  ]);
  return {
    clientsRouter,
    issuePreviewCapability,
    resolvePreviewCapability,
    teamRouter,
    teamLoginRouter,
  };
}

async function seedProject(projectId = "project-1") {
  const now = new Date();
  await sqlRun(
    `INSERT INTO "user"
       (id, name, email, "emailVerified", instance_role, "createdAt", "updatedAt")
     VALUES ('owner-1', 'Owner', 'owner@example.com', true, 'owner', $1, $2)
     ON CONFLICT DO NOTHING`,
    [now, now],
  );
  await sqlRun(
    `INSERT INTO projects (id, name, github_repo_full_name, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [projectId, projectId, `example/${projectId}`, now, now],
  );
  if (projectId === "project-1") {
    await sqlRun(
      `INSERT INTO project_members
         (id, project_id, user_id, role, invited_by_user_id, created_at)
       VALUES ('owner-membership', $1, 'owner-1', 'admin', NULL, $2)`,
      [projectId, now],
    );
  }
}

function teamApp(
  teamRouter: Awaited<ReturnType<typeof loadRuntime>>["teamRouter"],
): Hono<{ Variables: { user: SessionUser | null } }> {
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
  app.route("/", teamRouter);
  return app;
}

async function createInvite(
  app: ReturnType<typeof teamApp>,
  email: string,
  role: "admin" | "editor" | "client" = "editor",
  name?: string,
) {
  const response = await app.request("/projects/project-1/invites", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, role, name }),
  });
  expect(response.status).toBe(200);
  return response;
}

async function requestTeamCode(
  teamLoginRouter: Awaited<ReturnType<typeof loadRuntime>>["teamLoginRouter"],
  email: string,
) {
  const response = await teamLoginRouter.request("/request-code", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.10" },
    body: JSON.stringify({ email, accessToken: "quillra-invite-test-token" }),
  });
  const body = (await response.json()) as { devCode?: string; error?: string };
  return { response, body };
}

async function verifyTeamCode(
  teamLoginRouter: Awaited<ReturnType<typeof loadRuntime>>["teamLoginRouter"],
  email: string,
  code: string,
) {
  return teamLoginRouter.request("/verify-code", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.10" },
    body: JSON.stringify({ email, code }),
  });
}

function mockResend() {
  const send = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
    Response.json({ id: "email-1" }),
  );
  vi.stubGlobal("fetch", send);
  return send;
}

function deliveredLoginCode(send: ReturnType<typeof mockResend>): string {
  const loginEmailCall = send.mock.calls.find((call) => {
    const body = JSON.parse(String(call[1]?.body)) as { subject: string };
    return body.subject.includes("sign-in code");
  });
  if (!loginEmailCall) throw new Error("Expected a login-code email");
  const mailBody = JSON.parse(String(loginEmailCall[1]?.body)) as { text: string };
  const code = mailBody.text.match(/\b\d{6}\b/)?.[0];
  if (!code) throw new Error("Expected a six-digit code in the login email");
  return code;
}

function deliveredEmails(send: ReturnType<typeof mockResend>) {
  return send.mock.calls.map(
    (call) =>
      JSON.parse(String(call[1]?.body)) as {
        subject: string;
        html: string;
        text: string;
      },
  );
}

beforeEach(async () => {
  await useFreshDatabase();
  process.env.BETTER_AUTH_SECRET = "quillra-project-invite-test-auth-secret";
  process.env.QUILLRA_ENCRYPTION_KEY = "a".repeat(64);
  process.env.QUILLRA_SETUP_TOKEN = "quillra-invite-test-token";
  process.env.EMAIL_PROVIDER = "none";
  process.env.NODE_ENV = "test";
  // biome-ignore lint/performance/noDelete: tests opt into mail delivery explicitly
  delete process.env.RESEND_API_KEY;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  restoreEnvironment();
});

describe("project invite authorization", () => {
  it("sends project invitations with project branding and inherited group identity", async () => {
    process.env.EMAIL_PROVIDER = "resend";
    process.env.RESEND_API_KEY = "re_project_invite_test";
    const send = mockResend();
    const { teamRouter } = await loadRuntime();
    await seedProject();
    const now = new Date();
    await sqlRun(
      `INSERT INTO project_groups
           (id, name, slug, brand_logo_url, brand_accent_color,
            brand_display_name, brand_tagline, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        "group-1",
        "Internal agency group",
        "northstar",
        "https://assets.example.com/northstar-mark.png",
        "#7C3AED",
        "Northstar Group",
        "Editorial clarity, without the busywork.",
        now,
        now,
      ],
    );
    await sqlRun(
      `UPDATE projects
         SET name = $1, group_id = $2, brand_display_name = $3, brand_accent_color = $4
         WHERE id = $5`,
      ["internal-repository-label", "group-1", "Northstar Editorial", "#2D6A4F", "project-1"],
    );
    const app = teamApp(teamRouter);

    const response = await createInvite(app, "writer@example.com", "editor");

    await expect(response.json()).resolves.toMatchObject({
      emailConfigured: true,
      emailSent: true,
    });
    const [message] = deliveredEmails(send);
    expect(message.subject).toBe("Owner invited you to Northstar Editorial");
    expect(message.html).toContain("Northstar Editorial");
    expect(message.html).toContain("Editorial clarity, without the busywork.");
    expect(message.html).toContain("https://assets.example.com/northstar-mark.png");
    expect(message.html).toContain("#2D6A4F");
    expect(message.text).toContain("Northstar Editorial");
    expect(message.text).toContain("Editorial clarity, without the busywork.");
    for (const content of [message.subject, message.html, message.text]) {
      expect(content).not.toContain("internal-repository-label");
      expect(content).not.toContain("Northstar Group");
      expect(content).not.toContain("#7C3AED");
    }
  });

  it("does not leave access when an invite is revoked after a code was issued", async () => {
    const { teamRouter, teamLoginRouter } = await loadRuntime();
    await seedProject();
    const app = teamApp(teamRouter);
    const email = "revoked@example.com";

    const inviteResponse = await createInvite(app, email);
    await expect(inviteResponse.json()).resolves.toMatchObject({
      emailConfigured: false,
      emailSent: false,
    });
    expect(
      await sqlGet(`SELECT count(*)::int AS count FROM "user" WHERE email = $1`, [email]),
    ).toEqual({ count: 0 });
    expect(await sqlGet("SELECT count(*)::int AS count FROM project_members")).toEqual({
      count: 1,
    });

    const requested = await requestTeamCode(teamLoginRouter, email);
    expect(requested.response.status).toBe(200);
    expect(requested.body.devCode).toMatch(/^\d{6}$/);
    const invite = (await sqlGet("SELECT id FROM project_invites WHERE lower(email) = $1", [
      email,
    ])) as { id: string };
    const revoked = await app.request(`/projects/project-1/invites/${invite.id}`, {
      method: "DELETE",
    });
    expect(revoked.status).toBe(204);

    const verified = await verifyTeamCode(teamLoginRouter, email, requested.body.devCode as string);
    expect(verified.status).toBe(409);
    expect(
      await sqlGet(`SELECT count(*)::int AS count FROM "user" WHERE email = $1`, [email]),
    ).toEqual({ count: 0 });
    expect(await sqlGet("SELECT count(*)::int AS count FROM project_members")).toEqual({
      count: 1,
    });
    expect(await sqlGet("SELECT count(*)::int AS count FROM team_sessions")).toEqual({
      count: 0,
    });
  });

  it("rejects an invite that expires after a code was issued without granting access", async () => {
    const { teamRouter, teamLoginRouter } = await loadRuntime();
    await seedProject();
    const app = teamApp(teamRouter);
    const email = "expired@example.com";

    await createInvite(app, email);
    const requested = await requestTeamCode(teamLoginRouter, email);
    expect(requested.body.devCode).toMatch(/^\d{6}$/);
    await sqlRun("UPDATE project_invites SET expires_at = $1 WHERE lower(email) = $2", [
      new Date(Date.now() - 1),
      email,
    ]);

    const verified = await verifyTeamCode(teamLoginRouter, email, requested.body.devCode as string);
    expect(verified.status).toBe(409);
    expect(
      await sqlGet(`SELECT count(*)::int AS count FROM "user" WHERE email = $1`, [email]),
    ).toEqual({ count: 0 });
    expect(
      await sqlGet("SELECT count(*)::int AS count FROM project_members WHERE project_id = $1", [
        "project-1",
      ]),
    ).toEqual({ count: 1 });
    expect(await sqlGet("SELECT count(*)::int AS count FROM team_sessions")).toEqual({
      count: 0,
    });
  });

  it("atomically creates a member and project membership after successful verification", async () => {
    const { teamRouter, teamLoginRouter } = await loadRuntime();
    await seedProject();
    const app = teamApp(teamRouter);

    await createInvite(app, " New.Member@Example.COM ", "admin", "New Member");
    const requested = await requestTeamCode(teamLoginRouter, "NEW.member@example.com");
    const verified = await verifyTeamCode(
      teamLoginRouter,
      "new.member@EXAMPLE.com",
      requested.body.devCode as string,
    );

    expect(verified.status).toBe(200);
    expect(verified.headers.get("set-cookie")).toContain("quillra_team_session=");
    expect(
      await sqlGet(
        `SELECT id, name, email, instance_role AS role
           FROM "user" WHERE lower(email) = $1`,
        ["new.member@example.com"],
      ),
    ).toMatchObject({ name: "New Member", email: "new.member@example.com", role: "member" });
    const member =
      (await sqlGet(`SELECT user_id AS "userId", role, invited_by_user_id AS "invitedByUserId"
         FROM project_members
         WHERE project_id = 'project-1' AND user_id != 'owner-1'`)) as {
        userId: string;
        role: string;
        invitedByUserId: string;
      };
    expect(member).toMatchObject({ role: "admin", invitedByUserId: "owner-1" });
    expect(await sqlGet(`SELECT user_id AS "userId" FROM team_sessions`)).toEqual({
      userId: member.userId,
    });
    expect(await sqlGet(`SELECT accepted_at AS "acceptedAt" FROM project_invites`)).toEqual({
      acceptedAt: expect.any(Date),
    });
  });

  it("reuses a mixed-case user and preserves their other project membership", async () => {
    const { teamRouter, teamLoginRouter } = await loadRuntime();
    await seedProject();
    seedProject("other-project");
    const now = new Date();
    await sqlRun(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ('legacy-user', 'Legacy User', 'Legacy.User@Example.COM', true, $1, $2)`,
      [now, now],
    );
    await sqlRun(
      `INSERT INTO project_members
           (id, project_id, user_id, role, invited_by_user_id, created_at)
         VALUES ('other-membership', 'other-project', 'legacy-user', 'client', 'owner-1', $1)`,
      [now],
    );
    const app = teamApp(teamRouter);

    await createInvite(app, "legacy.user@example.com", "editor");
    const requested = await requestTeamCode(teamLoginRouter, "LEGACY.USER@example.com");
    const verified = await verifyTeamCode(
      teamLoginRouter,
      "legacy.user@EXAMPLE.com",
      requested.body.devCode as string,
    );

    expect(verified.status).toBe(200);
    expect(
      await sqlGet(`SELECT count(*)::int AS count FROM "user" WHERE lower(email) = $1`, [
        "legacy.user@example.com",
      ]),
    ).toEqual({ count: 1 });
    expect(
      await sqlGet(`SELECT instance_role AS role FROM "user" WHERE id = 'legacy-user'`),
    ).toEqual({ role: "member" });
    expect(
      await sqlAll(
        `SELECT project_id AS "projectId", role FROM project_members WHERE user_id = $1 ORDER BY project_id`,
        ["legacy-user"],
      ),
    ).toEqual([
      { projectId: "other-project", role: "client" },
      { projectId: "project-1", role: "editor" },
    ]);
  });

  it("accepts a client invite only after its project-scoped code is verified", async () => {
    process.env.EMAIL_PROVIDER = "resend";
    process.env.RESEND_API_KEY = "re_project_invite_test";
    const send = mockResend();
    const { clientsRouter, teamRouter } = await loadRuntime();
    await seedProject();
    const app = teamApp(teamRouter);
    const email = "client.user@example.com";

    await createInvite(app, " Client.User@Example.COM ", "client");
    expect(
      await sqlGet(`SELECT count(*)::int AS count FROM "user" WHERE email = $1`, [email]),
    ).toEqual({ count: 0 });
    expect(await sqlGet("SELECT count(*)::int AS count FROM project_members")).toEqual({
      count: 1,
    });

    const requested = await clientsRouter.request("/request-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "project-1", email: "CLIENT.USER@example.com" }),
    });
    expect(requested.status).toBe(200);
    const code = deliveredLoginCode(send);

    const verified = await clientsRouter.request("/verify-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId: "project-1",
        email: "client.user@EXAMPLE.com",
        code,
      }),
    });
    expect(verified.status).toBe(200);
    expect(verified.headers.get("set-cookie")).toContain("quillra_client_session=");
    expect(
      await sqlGet(`SELECT "user".email, "user".instance_role AS "instanceRole", project_members.role
           FROM "user"
           INNER JOIN project_members ON project_members.user_id = "user".id
           WHERE project_members.project_id = 'project-1' AND "user".id != 'owner-1'`),
    ).toEqual({ email, instanceRole: null, role: "client" });
    expect(await sqlGet(`SELECT accepted_at AS "acceptedAt" FROM project_invites`)).toEqual({
      acceptedAt: expect.any(Date),
    });
  });

  it("cannot redeem a client code after the invite is revoked", async () => {
    process.env.EMAIL_PROVIDER = "resend";
    process.env.RESEND_API_KEY = "re_project_invite_test";
    const send = mockResend();
    const { clientsRouter, teamRouter } = await loadRuntime();
    await seedProject();
    const app = teamApp(teamRouter);
    const email = "revoked.client@example.com";

    await createInvite(app, email, "client");
    const requested = await clientsRouter.request("/request-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "project-1", email }),
    });
    expect(requested.status).toBe(200);
    const code = deliveredLoginCode(send);
    const invite = (await sqlGet("SELECT id FROM project_invites")) as { id: string };
    expect(
      (
        await app.request(`/projects/project-1/invites/${invite.id}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);

    const verified = await clientsRouter.request("/verify-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "project-1", email, code }),
    });
    expect(verified.status).toBe(403);
    expect(
      await sqlGet(`SELECT count(*)::int AS count FROM "user" WHERE email = $1`, [email]),
    ).toEqual({ count: 0 });
    expect(await sqlGet("SELECT count(*)::int AS count FROM client_sessions")).toEqual({
      count: 0,
    });
    expect(await sqlGet("SELECT count(*)::int AS count FROM project_members")).toEqual({
      count: 1,
    });
  });

  it("cannot redeem a client code after the invite expires", async () => {
    process.env.EMAIL_PROVIDER = "resend";
    process.env.RESEND_API_KEY = "re_project_invite_test";
    const send = mockResend();
    const { clientsRouter, teamRouter } = await loadRuntime();
    await seedProject();
    const app = teamApp(teamRouter);
    const email = "expired.client@example.com";

    await createInvite(app, email, "client");
    expect(
      (
        await clientsRouter.request("/request-code", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId: "project-1", email }),
        })
      ).status,
    ).toBe(200);
    const code = deliveredLoginCode(send);
    await sqlRun("UPDATE project_invites SET expires_at = $1", [new Date(Date.now() - 1)]);

    const verified = await clientsRouter.request("/verify-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "project-1", email, code }),
    });
    expect(verified.status).toBe(403);
    expect(
      await sqlGet(`SELECT count(*)::int AS count FROM "user" WHERE email = $1`, [email]),
    ).toEqual({ count: 0 });
    expect(await sqlGet("SELECT count(*)::int AS count FROM client_sessions")).toEqual({
      count: 0,
    });
    expect(await sqlGet("SELECT count(*)::int AS count FROM project_members")).toEqual({
      count: 1,
    });
  });

  it("revokes the project preview capability only after a member is removed", async () => {
    const { issuePreviewCapability, resolvePreviewCapability, teamRouter } = await loadRuntime();
    await seedProject();
    const now = new Date();
    await sqlRun(
      `INSERT INTO "user"
           (id, name, email, "emailVerified", instance_role, "createdAt", "updatedAt")
         VALUES ('member-1', 'Member', 'member@example.com', true, 'member', $1, $2)`,
      [now, now],
    );
    await sqlRun(
      `INSERT INTO project_members
           (id, project_id, user_id, role, invited_by_user_id, created_at)
         VALUES ('member-row', 'project-1', 'member-1', 'editor', 'owner-1', $1)`,
      [now],
    );
    const app = teamApp(teamRouter);
    // Capabilities belong to one member's draft workspace. Removing member-1
    // must not touch the owner's preview in the same project.
    const capability = issuePreviewCapability("project-1.member-1", 4173);
    const ownerCapability = issuePreviewCapability("project-1.owner-1", 4174);

    expect(
      (
        await app.request("/projects/project-1/members/missing-member", {
          method: "DELETE",
        })
      ).status,
    ).toBe(404);
    expect(resolvePreviewCapability("4173", capability.token)).toMatchObject({
      ok: true,
      projectId: "project-1.member-1",
    });

    expect(
      (
        await app.request("/projects/project-1/members/member-row", {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
    expect(resolvePreviewCapability("4173", capability.token)).toEqual({ ok: false });
    expect(resolvePreviewCapability("4174", ownerCapability.token)).toMatchObject({
      ok: true,
      projectId: "project-1.owner-1",
    });
  });

  it("cancels active member writers and invalidates stale role checks on role change and removal", async () => {
    const { teamRouter } = await loadRuntime();
    const { projectWriterAuthorizationEpoch, registerProjectWriter } = await import(
      "../services/project-workspace-lifecycle.js"
    );
    await seedProject();
    const now = new Date();
    await sqlRun(
      `INSERT INTO "user"
           (id, name, email, "emailVerified", instance_role, "createdAt", "updatedAt")
         VALUES ('member-1', 'Member', 'member@example.com', true, 'member', $1, $2)`,
      [now, now],
    );
    await sqlRun(
      `INSERT INTO project_members
           (id, project_id, user_id, role, invited_by_user_id, created_at)
         VALUES ('member-row', 'project-1', 'member-1', 'editor', 'owner-1', $1)`,
      [now],
    );
    const app = teamApp(teamRouter);

    const staleEpoch = projectWriterAuthorizationEpoch("project-1", "member-1");
    const roleChangeCancel = vi.fn();
    const releaseRoleWriter = registerProjectWriter("project-1", roleChangeCancel, {
      userId: "member-1",
      expectedEpoch: staleEpoch,
    });
    const patched = await app.request("/projects/project-1/members/member-row", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "client" }),
    });
    expect(patched.status).toBe(200);
    expect(roleChangeCancel).toHaveBeenCalledOnce();
    expect(await sqlGet("SELECT role FROM project_members WHERE id = 'member-row'")).toEqual({
      role: "client",
    });
    expect(() =>
      registerProjectWriter("project-1", vi.fn(), {
        userId: "member-1",
        expectedEpoch: staleEpoch,
      }),
    ).toThrow("Project authorization changed");
    releaseRoleWriter();

    const freshEpoch = projectWriterAuthorizationEpoch("project-1", "member-1");
    const removalCancel = vi.fn();
    const releaseRemovalWriter = registerProjectWriter("project-1", removalCancel, {
      userId: "member-1",
      expectedEpoch: freshEpoch,
    });
    const removed = await app.request("/projects/project-1/members/member-row", {
      method: "DELETE",
    });
    expect(removed.status).toBe(204);
    expect(removalCancel).toHaveBeenCalledOnce();
    expect(
      await sqlGet("SELECT count(*)::int AS count FROM project_members WHERE id = 'member-row'"),
    ).toEqual({ count: 0 });
    releaseRemovalWriter();
  });
});
