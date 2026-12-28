import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sqlAll, sqlGet, sqlRun, useFreshDatabase } from "../test-support/database.js";

const originalAuthSecret = process.env.BETTER_AUTH_SECRET;
const originalEncryptionKey = process.env.QUILLRA_ENCRYPTION_KEY;
const originalGithubAppId = process.env.GITHUB_APP_ID;
const originalGithubAppPrivateKey = process.env.GITHUB_APP_PRIVATE_KEY;
const originalGithubAppClientId = process.env.GITHUB_APP_CLIENT_ID;
const originalGithubAppClientSecret = process.env.GITHUB_APP_CLIENT_SECRET;

async function loadRuntime() {
  vi.resetModules();
  const service = await import("./github-user-connection.js");
  const { encryptSecret } = await import("./crypto.js");
  return { service, encryptSecret };
}

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(async () => {
  await useFreshDatabase();
  process.env.BETTER_AUTH_SECRET = "github-user-test-secret";
  process.env.QUILLRA_ENCRYPTION_KEY = "b".repeat(64);
  process.env.GITHUB_APP_ID = "42";
  process.env.GITHUB_APP_PRIVATE_KEY = "test-private-key";
  process.env.GITHUB_APP_CLIENT_ID = "Iv1.test-client";
  process.env.GITHUB_APP_CLIENT_SECRET = "test-client-secret";
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  restoreEnv("BETTER_AUTH_SECRET", originalAuthSecret);
  restoreEnv("QUILLRA_ENCRYPTION_KEY", originalEncryptionKey);
  restoreEnv("GITHUB_APP_ID", originalGithubAppId);
  restoreEnv("GITHUB_APP_PRIVATE_KEY", originalGithubAppPrivateKey);
  restoreEnv("GITHUB_APP_CLIENT_ID", originalGithubAppClientId);
  restoreEnv("GITHUB_APP_CLIENT_SECRET", originalGithubAppClientSecret);
});

async function insertUser(id: string, email: string) {
  const now = new Date();
  await sqlRun(
    `INSERT INTO "user"
      (id, name, email, "emailVerified", instance_role, "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, id, email, true, "member", now, now],
  );
}

describe("GitHub App user connections", () => {
  it("binds OAuth state to one user and consumes it only once", async () => {
    const { service } = await loadRuntime();
    await insertUser("user-a", "a@example.com");
    await insertUser("user-b", "b@example.com");

    const flow = await service.issueGithubOauthState("user-a", "//attacker.example/path");
    expect(flow.state).not.toContain("=");
    expect(flow.codeChallenge).not.toContain("=");
    expect(await service.consumeGithubOauthState("user-b", flow.state)).toBeNull();

    const consumed = await service.consumeGithubOauthState("user-a", flow.state);
    expect(consumed?.returnTo).toBe("/");
    expect(consumed?.codeVerifier.length).toBeGreaterThan(40);
    expect(await service.consumeGithubOauthState("user-a", flow.state)).toBeNull();
  });

  it("returns only repositories where the user has write access", async () => {
    const { service, encryptSecret } = await loadRuntime();
    await insertUser("user-a", "a@example.com");
    const now = new Date();
    await sqlRun(
      `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      ["user-a", "1", "alice", encryptSecret("user-token"), now, now],
    );

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        if (url.pathname === "/user/installations") {
          return Response.json({
            installations: [{ id: 11, permissions: { contents: "write" } }],
          });
        }
        if (url.pathname === "/user/installations/11/repositories") {
          return Response.json({
            repositories: [
              {
                id: 101,
                full_name: "alice/writeable",
                default_branch: "main",
                permissions: { push: true, pull: true },
              },
              {
                id: 102,
                full_name: "customer/read-only",
                default_branch: "main",
                permissions: { push: false, pull: true },
              },
            ],
          });
        }
        if (url.pathname === "/repos/alice/writeable/contents/package.json") {
          return new Response('{"devDependencies":{"vite":"^7"}}');
        }
        return Response.json({ message: "not found" }, { status: 404 });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(service.listGithubRepositoriesForUser("user-a")).resolves.toEqual([
      {
        repositoryId: "101",
        installationId: "11",
        fullName: "alice/writeable",
        defaultBranch: "main",
      },
    ]);
    await expect(service.getGithubRepositoryForUser("user-a", "11", "101")).resolves.toEqual({
      repositoryId: "101",
      installationId: "11",
      fullName: "alice/writeable",
      defaultBranch: "main",
    });
    await expect(
      service.githubTextForUserRepository(
        "user-a",
        {
          repositoryId: "101",
          installationId: "11",
          fullName: "alice/writeable",
          defaultBranch: "main",
        },
        "/repos/alice/writeable/contents/package.json?ref=main",
        1024 * 1024,
      ),
    ).resolves.toContain('"vite"');
    await expect(service.getGithubRepositoryForUser("user-a", "11", "102")).rejects.toBeInstanceOf(
      service.GithubRepositoryAccessError,
    );

    for (const call of fetchMock.mock.calls) {
      expect(call[1]?.headers).toMatchObject({ Authorization: "Bearer user-token" });
      expect(new URL(String(call[0])).pathname).not.toBe("/user/installations/11");
    }
    const packageCall = fetchMock.mock.calls.find(
      ([input]) =>
        new URL(String(input)).pathname === "/repos/alice/writeable/contents/package.json",
    );
    expect(packageCall?.[1]?.headers).toMatchObject({
      Accept: "application/vnd.github.raw+json",
    });
  });

  it("does not misreport GitHub provider failures as missing write access", async () => {
    const { service, encryptSecret } = await loadRuntime();
    await insertUser("user-a", "a@example.com");
    const now = new Date();
    await sqlRun(
      `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      ["user-a", "1", "alice", encryptSecret("user-token"), now, now],
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ message: "unavailable" }, { status: 503 })),
    );

    await expect(service.getGithubRepositoryForUser("user-a", "11", "101")).rejects.toMatchObject({
      name: "GithubProviderError",
      code: "github_provider_error",
      upstreamStatus: 503,
    });
  });

  it("continues installation and repository pagination beyond the first page", async () => {
    const { service, encryptSecret } = await loadRuntime();
    await insertUser("user-a", "a@example.com");
    const now = new Date();
    await sqlRun(
      `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      ["user-a", "1", "alice", encryptSecret("user-token"), now, now],
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        const page = url.searchParams.get("page");
        if (url.pathname === "/user/installations") {
          return Response.json({
            installations:
              page === "1"
                ? Array.from({ length: 100 }, (_, index) => ({
                    id: index + 1,
                    permissions: { contents: "read" },
                  }))
                : [{ id: 101, permissions: { contents: "write" } }],
          });
        }
        if (url.pathname === "/user/installations/101/repositories") {
          return Response.json({
            repositories:
              page === "1"
                ? Array.from({ length: 100 }, (_, index) => ({
                    id: index + 1,
                    full_name: `alice/read-only-${index + 1}`,
                    default_branch: "main",
                    permissions: { push: false, pull: true },
                  }))
                : [
                    {
                      id: 999,
                      full_name: "alice/page-two",
                      default_branch: "main",
                      permissions: { push: true, pull: true },
                    },
                  ],
          });
        }
        return Response.json({ message: "not found" }, { status: 404 });
      }),
    );

    await expect(service.getGithubRepositoryForUser("user-a", "101", "999")).resolves.toEqual({
      repositoryId: "999",
      installationId: "101",
      fullName: "alice/page-two",
      defaultBranch: "main",
    });
  });

  it("reports the pagination safety ceiling as a provider error, not missing access", async () => {
    const { service, encryptSecret } = await loadRuntime();
    await insertUser("user-a", "a@example.com");
    const now = new Date();
    await sqlRun(
      `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      ["user-a", "1", "alice", encryptSecret("user-token"), now, now],
    );
    const fetchMock = vi.fn(async () =>
      Response.json({
        installations: Array.from({ length: 100 }, (_, index) => ({
          id: index + 1,
          permissions: { contents: "read" },
        })),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(service.getGithubRepositoryForUser("user-a", "999", "999")).rejects.toMatchObject({
      name: "GithubProviderError",
      code: "github_provider_error",
      message: "GitHub returned too many installation pages to inspect safely.",
    });
    expect(fetchMock).toHaveBeenCalledTimes(50);
  });

  it.each(["declared", "streamed"] as const)(
    "rejects an oversized %s raw repository response before buffering it",
    async (kind) => {
      const { service, encryptSecret } = await loadRuntime();
      await insertUser("user-a", "a@example.com");
      const now = new Date();
      await sqlRun(
        `INSERT INTO github_user_connections
            (user_id, github_user_id, github_login, access_token, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
        ["user-a", "1", "alice", encryptSecret("user-token"), now, now],
      );

      const cancelBody = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = new URL(String(input));
          if (url.pathname === "/user/installations") {
            return Response.json({
              installations: [{ id: 11, permissions: { contents: "write" } }],
            });
          }
          if (url.pathname === "/user/installations/11/repositories") {
            return Response.json({
              repositories: [
                {
                  id: 101,
                  full_name: "alice/writeable",
                  default_branch: "main",
                  permissions: { push: true, pull: true },
                },
              ],
            });
          }
          if (url.pathname === "/repos/alice/writeable/contents/package.json") {
            if (kind === "declared") {
              return new Response(
                new ReadableStream<Uint8Array>({
                  cancel: cancelBody,
                }),
                { headers: { "Content-Length": "1025" } },
              );
            }
            let pulls = 0;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  controller.enqueue(new Uint8Array(700));
                  pulls++;
                  if (pulls > 2) controller.close();
                },
                cancel: cancelBody,
              }),
            );
          }
          return Response.json({ message: "not found" }, { status: 404 });
        }),
      );

      await expect(
        service.githubTextForUserRepository(
          "user-a",
          {
            repositoryId: "101",
            installationId: "11",
            fullName: "alice/writeable",
            defaultBranch: "main",
          },
          "/repos/alice/writeable/contents/package.json?ref=main",
          1024,
        ),
      ).rejects.toBeInstanceOf(service.GithubResponseTooLargeError);
      expect(cancelBody).toHaveBeenCalledOnce();
    },
  );

  it("classifies GitHub's HTTP 403 rate-limit response as temporary", async () => {
    const { service, encryptSecret } = await loadRuntime();
    await insertUser("user-a", "a@example.com");
    const now = new Date();
    await sqlRun(
      `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      ["user-a", "1", "alice", encryptSecret("user-token"), now, now],
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { message: "rate limit exceeded" },
          { status: 403, headers: { "X-RateLimit-Remaining": "0" } },
        ),
      ),
    );

    await expect(service.getGithubRepositoryForUser("user-a", "11", "101")).rejects.toMatchObject({
      name: "GithubProviderError",
      code: "github_provider_error",
      upstreamStatus: 403,
      rateLimited: true,
      message: "GitHub's API rate limit has been reached. Try again later.",
    });
  });

  it("revokes the complete GitHub grant before deleting the local connection", async () => {
    const { service, encryptSecret } = await loadRuntime();
    await insertUser("user-a", "a@example.com");
    const now = new Date();
    await sqlRun(
      `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, refresh_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        "user-a",
        "1",
        "alice",
        encryptSecret("user-token"),
        encryptSecret("refresh-token"),
        now,
        now,
      ],
    );
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await service.disconnectGithubUser("user-a");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [input, init] = fetchMock.mock.calls[0]!;
    expect(String(input)).toBe("https://api.github.com/applications/Iv1.test-client/grant");
    expect(init).toMatchObject({
      method: "DELETE",
      body: JSON.stringify({ access_token: "user-token" }),
    });
    expect(
      await sqlGet("SELECT user_id FROM github_user_connections WHERE user_id = $1", ["user-a"]),
    ).toBeUndefined();
  });

  it.each([404, 503])(
    "keeps the local connection when GitHub grant revocation returns HTTP %s",
    async (status) => {
      const { service, encryptSecret } = await loadRuntime();
      await insertUser("user-a", "a@example.com");
      const now = new Date();
      await sqlRun(
        `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        ["user-a", "1", "alice", encryptSecret("user-token"), now, now],
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({}, { status })),
      );

      await expect(service.disconnectGithubUser("user-a")).rejects.toThrow(/revocation failed/);
      expect(
        await sqlGet("SELECT user_id FROM github_user_connections WHERE user_id = $1", ["user-a"]),
      ).toEqual({ user_id: "user-a" });
    },
  );

  it("refreshes a near-expiry access token before revoking the grant", async () => {
    const { service, encryptSecret } = await loadRuntime();
    await insertUser("user-a", "a@example.com");
    const now = new Date();
    await sqlRun(
      `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, refresh_token,
           access_token_expires_at, refresh_token_expires_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        "user-a",
        "1",
        "alice",
        encryptSecret("nearly-expired-token"),
        encryptSecret("refresh-token"),
        new Date(now.getTime() + 30_000),
        new Date(now.getTime() + 60_000),
        now,
        now,
      ],
    );
    const revokedTokens: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://github.com/login/oauth/access_token") {
          expect(new URLSearchParams(String(init?.body)).get("grant_type")).toBe("refresh_token");
          return Response.json({
            access_token: "fresh-token",
            expires_in: 28_800,
            refresh_token: "rotated-refresh-token",
            refresh_token_expires_in: 15_897_600,
          });
        }
        if (url.endsWith("/applications/Iv1.test-client/grant")) {
          revokedTokens.push(
            (JSON.parse(String(init?.body)) as { access_token: string }).access_token,
          );
          return new Response(null, { status: 204 });
        }
        return Response.json({}, { status: 404 });
      }),
    );

    await service.disconnectGithubUser("user-a");

    expect(revokedTokens).toEqual(["fresh-token"]);
    expect(
      await sqlGet("SELECT user_id FROM github_user_connections WHERE user_id = $1", ["user-a"]),
    ).toBeUndefined();
  });

  it("waits for an in-flight reconnect and revokes the newest grant", async () => {
    const { service, encryptSecret } = await loadRuntime();
    await insertUser("user-a", "a@example.com");
    const now = new Date();
    await sqlRun(
      `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      ["user-a", "1", "alice", encryptSecret("old-token"), now, now],
    );

    let releaseExchange!: () => void;
    const exchangeGate = new Promise<void>((resolve) => {
      releaseExchange = resolve;
    });
    const revokedTokens: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://github.com/login/oauth/access_token") {
          await exchangeGate;
          return Response.json({ access_token: "new-token" });
        }
        if (url === "https://api.github.com/user") {
          return Response.json({ id: 1, login: "alice" });
        }
        if (url.endsWith("/applications/Iv1.test-client/grant")) {
          revokedTokens.push(
            (JSON.parse(String(init?.body)) as { access_token: string }).access_token,
          );
          return new Response(null, { status: 204 });
        }
        return Response.json({}, { status: 404 });
      }),
    );

    const reconnect = service.completeGithubConnection({
      userId: "user-a",
      code: "oauth-code",
      codeVerifier: "pkce-verifier",
      redirectUri: "https://quillra.test/api/github/connect/callback",
    });
    const disconnect = service.disconnectGithubUser("user-a");
    releaseExchange();

    await expect(reconnect).resolves.toEqual({ githubLogin: "alice" });
    await expect(disconnect).resolves.toBeUndefined();
    expect(revokedTokens).toEqual(["new-token"]);
    expect(
      await sqlGet("SELECT user_id FROM github_user_connections WHERE user_id = $1", ["user-a"]),
    ).toBeUndefined();
  });

  async function runRefreshReconnectRace(mode: "disconnect" | "reset") {
    const { service, encryptSecret } = await loadRuntime();
    await insertUser("user-a", "a@example.com");
    const now = new Date();
    await sqlRun(
      `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, refresh_token,
           access_token_expires_at, refresh_token_expires_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        "user-a",
        "1",
        "alice",
        encryptSecret("expired-token"),
        encryptSecret("refresh-token"),
        new Date(now.getTime() - 1),
        new Date(now.getTime() + 60_000),
        now,
        now,
      ],
    );

    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let releaseReconnect!: () => void;
    const reconnectGate = new Promise<void>((resolve) => {
      releaseReconnect = resolve;
    });
    let markReconnectStarted!: () => void;
    const reconnectStarted = new Promise<void>((resolve) => {
      markReconnectStarted = resolve;
    });
    const revokedTokens: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://github.com/login/oauth/access_token") {
          const params = new URLSearchParams(String(init?.body));
          if (params.get("grant_type") === "refresh_token") {
            await refreshGate;
            return Response.json({
              access_token: "refreshed-token",
              expires_in: 28_800,
              refresh_token: "rotated-refresh-token",
              refresh_token_expires_in: 15_897_600,
            });
          }
          markReconnectStarted();
          await reconnectGate;
          return Response.json({ access_token: "reconnected-token" });
        }
        if (url === "https://api.github.com/user") {
          return Response.json({ id: 1, login: "alice" });
        }
        if (url.endsWith("/applications/Iv1.test-client/grant")) {
          revokedTokens.push(
            (JSON.parse(String(init?.body)) as { access_token: string }).access_token,
          );
          return new Response(null, { status: 204 });
        }
        return Response.json({}, { status: 404 });
      }),
    );

    const refresh = service.getGithubUserAccessToken("user-a");
    const reconnect = service.completeGithubConnection({
      userId: "user-a",
      code: "oauth-code",
      codeVerifier: "pkce-verifier",
      redirectUri: "https://quillra.test/api/github/connect/callback",
    });
    const finalize = vi.fn();
    const lifecycle =
      mode === "disconnect"
        ? service.disconnectGithubUser("user-a")
        : service.disconnectAllGithubUsers(finalize);

    releaseRefresh();
    await reconnectStarted;
    expect(revokedTokens).toEqual([]);
    releaseReconnect();

    await expect(refresh).resolves.toBe("refreshed-token");
    await expect(reconnect).resolves.toEqual({ githubLogin: "alice" });
    await expect(lifecycle).resolves.toBeUndefined();
    expect(revokedTokens).toEqual(["reconnected-token"]);
    expect(
      await sqlGet("SELECT user_id FROM github_user_connections WHERE user_id = $1", ["user-a"]),
    ).toBeUndefined();
    if (mode === "reset") expect(finalize).toHaveBeenCalledOnce();
  }

  it("tracks a refresh-waiting reconnect before disconnect starts", async () => {
    await runRefreshReconnectRace("disconnect");
  });

  it("tracks a refresh-waiting reconnect before bulk reset starts", async () => {
    await runRefreshReconnectRace("reset");
  });

  it("revokes every user grant before finalizing an App reset", async () => {
    const { service, encryptSecret } = await loadRuntime();
    await insertUser("user-a", "a@example.com");
    await insertUser("user-b", "b@example.com");
    const now = new Date();
    const insertConnection = (userId: string, githubUserId: string, login: string, token: string) =>
      sqlRun(
        `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [userId, githubUserId, login, encryptSecret(token), now, now],
      );
    await insertConnection("user-a", "1", "alice", "token-a");
    await insertConnection("user-b", "2", "bob", "token-b");

    const revokedTokens: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        revokedTokens.push(
          (JSON.parse(String(init?.body)) as { access_token: string }).access_token,
        );
        return new Response(null, { status: 204 });
      }),
    );
    let finalized = false;

    await service.disconnectAllGithubUsers(() => {
      finalized = true;
    });

    expect(revokedTokens.sort()).toEqual(["token-a", "token-b"]);
    expect(finalized).toBe(true);
    expect(await sqlAll("SELECT user_id FROM github_user_connections")).toHaveLength(0);
  });

  it("keeps App credentials available for retry when a bulk revocation fails", async () => {
    const { service, encryptSecret } = await loadRuntime();
    await insertUser("user-a", "a@example.com");
    const now = new Date();
    await sqlRun(
      `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      ["user-a", "1", "alice", encryptSecret("token-a"), now, now],
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({}, { status: 503 })),
    );
    const finalize = vi.fn();

    await expect(service.disconnectAllGithubUsers(finalize)).rejects.toThrow(/revocation failed/);

    expect(finalize).not.toHaveBeenCalled();
    expect(await sqlAll("SELECT user_id FROM github_user_connections")).toEqual([
      { user_id: "user-a" },
    ]);
  });

  it("invalidates stale local grants without a network call when the App is gone", async () => {
    const { service, encryptSecret } = await loadRuntime();
    await insertUser("user-a", "a@example.com");
    const now = new Date();
    await sqlRun(
      `INSERT INTO github_user_connections
          (user_id, github_user_id, github_login, access_token, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
      ["user-a", "1", "alice", encryptSecret("token-a"), now, now],
    );
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const finalize = vi.fn();

    await service.invalidateAllGithubUsers(finalize);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(finalize).toHaveBeenCalledOnce();
    expect(await sqlAll("SELECT user_id FROM github_user_connections")).toHaveLength(0);
  });
});
