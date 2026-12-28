import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sqlGet, sqlRun, useFreshDatabase } from "../test-support/database.js";

const CONTROLLED_ENV_KEYS = [
  "BETTER_AUTH_SECRET",
  "QUILLRA_ENCRYPTION_KEY",
  "EMAIL_PROVIDER",
  "RESEND_API_KEY",
  "BETTER_AUTH_URL",
  "NODE_ENV",
] as const;

const originalEnv = new Map(CONTROLLED_ENV_KEYS.map((key) => [key, process.env[key]]));
const TEST_AUTH_SECRET = "quillra-client-login-test-auth-secret";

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

function signedBetterAuthCookie(token: string): string {
  const signature = createHmac("sha256", TEST_AUTH_SECRET).update(token).digest("base64");
  return encodeURIComponent(`${token}.${signature}`);
}

function mockResend() {
  const send = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
    Response.json({ id: "email-1" }),
  );
  vi.stubGlobal("fetch", send);
  return send;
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
  process.env.BETTER_AUTH_SECRET = TEST_AUTH_SECRET;
  process.env.QUILLRA_ENCRYPTION_KEY = "a".repeat(64);
  process.env.EMAIL_PROVIDER = "none";
  process.env.NODE_ENV = "test";
  // biome-ignore lint/performance/noDelete: tests opt into mail delivery explicitly
  delete process.env.RESEND_API_KEY;
  // biome-ignore lint/performance/noDelete: tests verify the controlled local fallback
  delete process.env.BETTER_AUTH_URL;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  restoreEnvironment();
});

describe("client login codes", () => {
  it("sets and clears secure __Host client cookies in production", async () => {
    process.env.NODE_ENV = "production";
    process.env.BETTER_AUTH_URL = "https://quillra.example";
    vi.resetModules();
    const { clientsRouter } = await import("./clients.js");
    const { hashOtpCode } = await import("../lib/otp.js");
    const now = new Date();
    await sqlRun(
      `INSERT INTO projects (id, name, github_repo_full_name, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5)`,
      ["project-1", "Example", "example/repo", now, now],
    );
    await sqlRun(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, $4, $5)`,
      ["client-1", "Client", "client@example.com", now, now],
    );
    await sqlRun(
      `INSERT INTO project_members (id, project_id, user_id, role, created_at)
         VALUES ($1, $2, $3, 'client', $4)`,
      ["membership-1", "project-1", "client-1", now],
    );
    await sqlRun(
      `INSERT INTO client_login_codes
           (id, project_id, email, code_hash, expires_at, attempts)
         VALUES ($1, $2, $3, $4, $5, 0)`,
      [
        "client-code-1",
        "project-1",
        "client@example.com",
        hashOtpCode("123456"),
        new Date(now.getTime() + 60_000),
      ],
    );

    const verified = await clientsRouter.request("/verify-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId: "project-1",
        email: "client@example.com",
        code: "123456",
      }),
    });

    expect(verified.status).toBe(200);
    expect(verified.headers.get("set-cookie")).toContain("__Host-quillra_client_session=");
    expect(verified.headers.get("set-cookie")).toContain("Secure");
    const { token } = (await sqlGet("SELECT token FROM client_sessions WHERE user_id = $1", [
      "client-1",
    ])) as { token: string };

    const logout = await clientsRouter.request("/logout", {
      method: "POST",
      headers: { Cookie: `__Host-quillra_client_session=${token}` },
    });

    expect(logout.status).toBe(200);
    expect(logout.headers.get("set-cookie")).toContain("__Host-quillra_client_session=");
    expect(logout.headers.get("set-cookie")).toContain("Secure");
    expect(await sqlGet("SELECT count(*)::int AS count FROM client_sessions")).toEqual({
      count: 0,
    });
  });

  it("treats an anonymous client session probe as an expected empty state", async () => {
    vi.resetModules();
    const { clientsRouter } = await import("./clients.js");

    const response = await clientsRouter.request("/me");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ user: null });
  });

  it("serves an uploaded project logo anonymously with an image content type", async () => {
    vi.resetModules();
    const { clientsRouter } = await import("./clients.js");
    const now = new Date();
    await sqlRun(
      `INSERT INTO projects
           (id, name, github_repo_full_name, logo_url, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        "project-logo",
        "Northstar",
        "example/northstar",
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
        now,
        now,
      ],
    );

    const response = await clientsRouter.request("/branding/project-logo/logo");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect((await clientsRouter.request("/branding/missing/logo")).status).toBe(404);
  });

  it("does not create or disclose a code when email delivery is disabled", async () => {
    vi.resetModules();
    const { clientsRouter } = await import("./clients.js");
    const now = new Date();
    await sqlRun(
      `INSERT INTO projects (id, name, github_repo_full_name, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5)`,
      ["project-1", "Example", "example/repo", now, now],
    );
    await sqlRun(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, $4, $5)`,
      ["client-1", "Client", "client@example.com", now, now],
    );
    await sqlRun(
      `INSERT INTO project_members (id, project_id, user_id, role, created_at)
         VALUES ($1, $2, $3, 'client', $4)`,
      ["membership-1", "project-1", "client-1", now],
    );

    const response = await clientsRouter.request("/request-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "project-1", email: "client@example.com" }),
    });
    const body = (await response.json()) as { error?: string; devCode?: string };

    expect(response.status).toBe(503);
    expect(body.error).toBe(
      "Email sign-in is unavailable because email delivery is not configured.",
    );
    expect(body).not.toHaveProperty("devCode");

    const unknownResponse = await clientsRouter.request("/request-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "project-1", email: "unknown@example.com" }),
    });
    expect(unknownResponse.status).toBe(503);
    await expect(unknownResponse.json()).resolves.toEqual({
      error: "Email sign-in is unavailable because email delivery is not configured.",
    });
    expect(await sqlGet("SELECT count(*)::int AS count FROM client_login_codes")).toEqual({
      count: 0,
    });
  });

  it("sends sign-in codes with the inherited project-group brand", async () => {
    process.env.EMAIL_PROVIDER = "resend";
    process.env.RESEND_API_KEY = "re_client_brand_test";
    const send = mockResend();
    vi.resetModules();
    const { clientsRouter } = await import("./clients.js");
    const now = new Date();
    await sqlRun(
      `INSERT INTO project_groups
           (id, name, slug, brand_logo_url, brand_accent_color,
            brand_display_name, brand_tagline, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        "group-1",
        "Internal client group",
        "cedar-house",
        "https://assets.example.com/cedar-house.png",
        "#0A7A5C",
        "Cedar House",
        "Thoughtful publishing, made simple.",
        now,
        now,
      ],
    );
    await sqlRun(
      `INSERT INTO projects
           (id, name, github_repo_full_name, group_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        "project-1",
        "internal-client-repository",
        "example/internal-client-repository",
        "group-1",
        now,
        now,
      ],
    );
    await sqlRun(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, $4, $5)`,
      ["client-1", "Client", "client@example.com", now, now],
    );
    await sqlRun(
      `INSERT INTO project_members (id, project_id, user_id, role, created_at)
         VALUES ($1, $2, $3, 'client', $4)`,
      ["membership-1", "project-1", "client-1", now],
    );

    const response = await clientsRouter.request("/request-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "project-1", email: "client@example.com" }),
    });

    expect(response.status).toBe(200);
    const [message] = deliveredEmails(send);
    expect(message.subject).toMatch(/^Your Cedar House sign-in code: \d{6}$/);
    expect(message.html).toContain("Cedar House");
    expect(message.html).toContain("Thoughtful publishing, made simple.");
    expect(message.html).toContain("https://assets.example.com/cedar-house.png");
    expect(message.html).toContain("#0A7A5C");
    expect(message.text).toContain("Cedar House");
    expect(message.text).toContain("Thoughtful publishing, made simple.");
    for (const content of [message.subject, message.html, message.text]) {
      expect(content).not.toContain("internal-client-repository");
      expect(content).not.toContain("Internal client group");
    }
  });

  it("never builds an uploaded-logo email URL from an untrusted request host", async () => {
    process.env.EMAIL_PROVIDER = "resend";
    process.env.RESEND_API_KEY = "re_client_host_test";
    const send = mockResend();
    vi.resetModules();
    const { clientsRouter } = await import("./clients.js");
    const now = new Date();
    await sqlRun(
      `INSERT INTO projects
           (id, name, github_repo_full_name, logo_url, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        "project-1",
        "Northstar",
        "example/northstar",
        "data:image/png;base64,iVBORw0KGgo=",
        now,
        now,
      ],
    );
    await sqlRun(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, $4, $5)`,
      ["client-1", "Client", "client@example.com", now, now],
    );
    await sqlRun(
      `INSERT INTO project_members (id, project_id, user_id, role, created_at)
         VALUES ($1, $2, $3, 'client', $4)`,
      ["membership-1", "project-1", "client-1", now],
    );

    const response = await clientsRouter.request("http://attacker.example/request-code", {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "attacker.example" },
      body: JSON.stringify({ projectId: "project-1", email: "client@example.com" }),
    });

    expect(response.status).toBe(200);
    const [message] = deliveredEmails(send);
    expect(message.html).toContain("http://localhost:3000/api/clients/branding/project-1/logo");
    expect(message.html).not.toContain("attacker.example");
  });

  it("reuses a mixed-case user and replaces conflicting team and Better Auth sessions", async () => {
    vi.resetModules();
    const { clientsRouter } = await import("./clients.js");
    const { hashOtpCode } = await import("../lib/otp.js");
    const now = new Date();
    await sqlRun(
      `INSERT INTO projects (id, name, github_repo_full_name, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5)`,
      ["project-1", "Example", "example/repo", now, now],
    );
    await sqlRun(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, $4, $5)`,
      ["client-1", "Client", "Client.User@Example.COM", now, now],
    );
    await sqlRun(
      `INSERT INTO project_members (id, project_id, user_id, role, created_at)
         VALUES ($1, $2, $3, 'client', $4)`,
      ["membership-1", "project-1", "client-1", now],
    );
    await sqlRun(
      `INSERT INTO team_sessions (id, user_id, token, expires_at)
         VALUES ($1, $2, $3, $4)`,
      ["team-session-1", "client-1", "conflicting-team-token", new Date(now.getTime() + 60_000)],
    );
    await sqlRun(
      `INSERT INTO session (id, "expiresAt", token, "createdAt", "updatedAt", "userId")
         VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        "better-session-1",
        new Date(now.getTime() + 60_000),
        "conflicting-better-token",
        now,
        now,
        "client-1",
      ],
    );
    await sqlRun(
      `INSERT INTO client_login_codes
           (id, project_id, email, code_hash, expires_at, attempts)
         VALUES ($1, $2, $3, $4, $5, 0)`,
      [
        "client-code-1",
        "project-1",
        "client.user@example.com",
        hashOtpCode("123456"),
        new Date(now.getTime() + 60_000),
      ],
    );

    const response = await clientsRouter.request("/verify-code", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `quillra_team_session=conflicting-team-token; better-auth.session_token=${signedBetterAuthCookie("conflicting-better-token")}`,
      },
      body: JSON.stringify({
        projectId: "project-1",
        email: "CLIENT.USER@example.com",
        code: "123456",
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toContain("quillra_client_session=");
    expect(response.headers.get("set-cookie")).toContain("quillra_team_session=");
    expect(response.headers.get("set-cookie")).toContain("better-auth.session_token=");
    expect(
      await sqlGet(`SELECT count(*)::int AS count FROM "user" WHERE lower(email) = $1`, [
        "client.user@example.com",
      ]),
    ).toEqual({ count: 1 });
    expect(await sqlGet("SELECT count(*)::int AS count FROM team_sessions")).toEqual({
      count: 0,
    });
    expect(await sqlGet("SELECT count(*)::int AS count FROM session")).toEqual({ count: 0 });
    expect(await sqlGet(`SELECT user_id AS "userId" FROM client_sessions`)).toEqual({
      userId: "client-1",
    });
  });

  it("revokes an existing client session as soon as project membership is removed", async () => {
    vi.resetModules();
    const { getClientSessionFromCookie } = await import("./clients.js");
    const now = new Date();
    await sqlRun(
      `INSERT INTO projects (id, name, github_repo_full_name, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5)`,
      ["project-1", "Example", "example/repo", now, now],
    );
    await sqlRun(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, $4, $5)`,
      ["client-1", "Client", "client@example.com", now, now],
    );
    await sqlRun(
      `INSERT INTO project_members (id, project_id, user_id, role, created_at)
         VALUES ($1, $2, $3, 'client', $4)`,
      ["membership-1", "project-1", "client-1", now],
    );
    await sqlRun(
      `INSERT INTO client_sessions (id, user_id, project_id, token, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
      [
        "client-session-1",
        "client-1",
        "project-1",
        "client-token",
        new Date(now.getTime() + 60_000),
      ],
    );

    await expect(getClientSessionFromCookie("client-token")).resolves.toMatchObject({
      projectId: "project-1",
      user: { id: "client-1" },
    });
    await sqlRun("DELETE FROM project_members WHERE id = $1", ["membership-1"]);

    await expect(getClientSessionFromCookie("client-token")).resolves.toBeNull();
    expect(await sqlGet("SELECT count(*)::int AS count FROM client_sessions")).toEqual({
      count: 0,
    });
  });

  it("clears both custom session kinds and the Better Auth session on logout", async () => {
    vi.resetModules();
    const { clientsRouter } = await import("./clients.js");
    const expiresAt = new Date(Date.now() + 60_000);
    const now = new Date();
    await sqlRun(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, $4, $5)`,
      ["user-1", "User", "user@example.com", now, now],
    );
    await sqlRun(
      `INSERT INTO client_sessions (id, user_id, project_id, token, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
      ["client-session", "user-1", "project-1", "client-token", expiresAt],
    );
    await sqlRun(
      `INSERT INTO team_sessions (id, user_id, token, expires_at)
         VALUES ($1, $2, $3, $4)`,
      ["team-session", "user-1", "team-token", expiresAt],
    );
    await sqlRun(
      `INSERT INTO session (id, "expiresAt", token, "createdAt", "updatedAt", "userId")
         VALUES ($1, $2, $3, $4, $5, $6)`,
      ["better-session", expiresAt, "better-token", now, now, "user-1"],
    );

    const response = await clientsRouter.request("/logout", {
      method: "POST",
      headers: {
        Cookie: `quillra_client_session=client-token; quillra_team_session=team-token; better-auth.session_token=${signedBetterAuthCookie("better-token")}`,
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toContain("quillra_client_session=");
    expect(response.headers.get("set-cookie")).toContain("quillra_team_session=");
    expect(response.headers.get("set-cookie")).toContain("better-auth.session_token=");
    expect(await sqlGet("SELECT count(*)::int AS count FROM client_sessions")).toEqual({
      count: 0,
    });
    expect(await sqlGet("SELECT count(*)::int AS count FROM team_sessions")).toEqual({
      count: 0,
    });
    expect(await sqlGet("SELECT count(*)::int AS count FROM session")).toEqual({ count: 0 });
  });
});
