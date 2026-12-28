import { createHash, randomBytes } from "node:crypto";
import { and, eq, lte, or } from "drizzle-orm";
import { githubOauthStates, githubUserConnections } from "../db/app-schema.js";
import { db } from "../db/index.js";
import { decryptSecret, encryptSecret } from "./crypto.js";
import { getGithubAppCredentials } from "./github-app.js";

const GITHUB_API = "https://api.github.com";
const GITHUB_OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";
const API_VERSION = "2022-11-28";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const TOKEN_REFRESH_SKEW_MS = 2 * 60 * 1000;
const tokenRefreshes = new Map<string, Promise<string>>();
const connectingUsers = new Set<string>();
const connections = new Map<string, Promise<{ githubLogin: string }>>();
const disconnectingUsers = new Set<string>();
const disconnects = new Map<string, Promise<void>>();
let githubAppReset: Promise<void> | null = null;
let githubAppResetting = false;

type GithubConnectionRow = {
  user_id: string;
  github_user_id: string;
  github_login: string;
  access_token: string;
  refresh_token: string | null;
  access_token_expires_at: number | null;
  refresh_token_expires_at: number | null;
};

type GithubTokenResponse = {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
};

type GithubRepositoryResponse = {
  id: number;
  full_name: string;
  default_branch: string;
  permissions?: {
    admin?: boolean;
    maintain?: boolean;
    push?: boolean;
    triage?: boolean;
    pull?: boolean;
  };
};

export type GithubUserRepository = {
  repositoryId: string;
  installationId: string;
  fullName: string;
  defaultBranch: string;
};

export class GithubConnectionRequiredError extends Error {
  readonly code = "github_connection_required";

  constructor(message = "Connect your GitHub account to choose a repository.") {
    super(message);
    this.name = "GithubConnectionRequiredError";
  }
}

export class GithubRepositoryAccessError extends Error {
  readonly code = "github_repository_access_denied";

  constructor(message = "You do not have write access to that GitHub repository.") {
    super(message);
    this.name = "GithubRepositoryAccessError";
  }
}

export class GithubProviderError extends Error {
  readonly code = "github_provider_error";
  readonly rateLimited: boolean;

  constructor(
    readonly upstreamStatus: number | null,
    options: { rateLimited?: boolean; message?: string } = {},
  ) {
    const rateLimited = options.rateLimited === true;
    const message =
      options.message ??
      (rateLimited
        ? "GitHub's API rate limit has been reached. Try again later."
        : upstreamStatus === 403
          ? "GitHub refused the repository request. Review the GitHub App access and try again."
          : upstreamStatus === 404
            ? "GitHub could not find the requested repository resource."
            : upstreamStatus === 422
              ? "GitHub rejected the repository request."
              : upstreamStatus === null || upstreamStatus >= 500
                ? "GitHub is temporarily unavailable. Try again."
                : "GitHub could not complete the repository request.");
    super(message);
    this.name = "GithubProviderError";
    this.rateLimited = rateLimited;
  }
}

export class GithubResponseTooLargeError extends Error {
  readonly code = "github_response_too_large";

  constructor() {
    super("The GitHub repository file is too large for Quillra to inspect.");
    this.name = "GithubResponseTooLargeError";
  }
}

async function githubOauthCredentials(): Promise<{ clientId: string; clientSecret: string }> {
  const creds = await getGithubAppCredentials();
  if (!creds?.clientId || !creds.clientSecret) {
    throw new Error("Quillra GitHub App OAuth is not configured.");
  }
  return { clientId: creds.clientId, clientSecret: creds.clientSecret };
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function stateHash(state: string): string {
  return sha256(state).toString("hex");
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function sanitizeGithubReturnTo(value: string | undefined | null): string {
  if (!value || value.length > 2_048 || !value.startsWith("/") || value.startsWith("//")) {
    return "/";
  }
  if (value.includes("\\") || hasControlCharacters(value)) return "/";
  try {
    const parsed = new URL(value, "https://quillra.invalid");
    if (parsed.origin !== "https://quillra.invalid") return "/";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

export async function issueGithubOauthState(
  userId: string,
  returnTo: string | undefined | null,
): Promise<{ state: string; codeChallenge: string }> {
  if (githubAppResetting) {
    throw new GithubConnectionRequiredError("The GitHub App is being reset. Try again.");
  }
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const now = new Date();
  await db.transaction(async (transaction) => {
    await transaction
      .delete(githubOauthStates)
      .where(or(lte(githubOauthStates.expiresAt, now), eq(githubOauthStates.userId, userId)));
    await transaction.insert(githubOauthStates).values({
      stateHash: stateHash(state),
      userId,
      codeVerifier: encryptSecret(verifier),
      returnTo: sanitizeGithubReturnTo(returnTo),
      expiresAt: new Date(now.getTime() + OAUTH_STATE_TTL_MS),
      createdAt: now,
    });
  });
  return {
    state,
    codeChallenge: sha256(verifier).toString("base64url"),
  };
}

export async function consumeGithubOauthState(
  userId: string,
  state: string,
): Promise<{ codeVerifier: string; returnTo: string } | null> {
  if (!state || state.length > 512) return null;
  // One DELETE ... RETURNING both reads and burns the state, so a replayed
  // callback racing with this one finds no row.
  const [row] = await db
    .delete(githubOauthStates)
    .where(
      and(eq(githubOauthStates.stateHash, stateHash(state)), eq(githubOauthStates.userId, userId)),
    )
    .returning({
      codeVerifier: githubOauthStates.codeVerifier,
      returnTo: githubOauthStates.returnTo,
      expiresAt: githubOauthStates.expiresAt,
    });
  if (!row || row.expiresAt.getTime() <= Date.now()) return null;
  return {
    codeVerifier: decryptSecret(row.codeVerifier),
    returnTo: sanitizeGithubReturnTo(row.returnTo),
  };
}

function tokenExpiry(now: number, seconds: number | undefined): Date | null {
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
    ? new Date(now + seconds * 1_000)
    : null;
}

async function exchangeToken(body: URLSearchParams): Promise<GithubTokenResponse> {
  const res = await fetch(GITHUB_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "Quillra-Self-Hosted",
    },
    body,
  });
  const data = (await res.json().catch(() => ({}))) as GithubTokenResponse;
  if (!res.ok || data.error || !data.access_token) {
    const detail = data.error_description || data.error || `HTTP ${res.status}`;
    throw new Error(`GitHub OAuth token exchange failed: ${detail}`);
  }
  return data;
}

async function githubUserResponse(
  token: string,
  path: string,
  accept = "application/vnd.github+json",
): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${GITHUB_API}${path}`, {
      headers: {
        Accept: accept,
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "Quillra-Self-Hosted",
      },
    });
  } catch {
    throw new GithubProviderError(null);
  }
  if (!res.ok) {
    if (res.status === 401) {
      throw new GithubConnectionRequiredError(
        "Your GitHub authorization is no longer valid. Connect GitHub again.",
      );
    }
    const rateLimited =
      res.status === 429 ||
      (res.status === 403 &&
        (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after")));
    throw new GithubProviderError(res.status, { rateLimited });
  }
  return res;
}

async function githubUserJson<T>(token: string, path: string): Promise<T> {
  const res = await githubUserResponse(token, path);
  try {
    return (await res.json()) as T;
  } catch {
    throw new GithubProviderError(null);
  }
}

async function githubUserText(token: string, path: string, maxBytes: number): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error("A positive GitHub response limit is required.");
  }
  const res = await githubUserResponse(token, path, "application/vnd.github.raw+json");
  const declaredLength = Number(res.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength >= 0 && declaredLength > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new GithubResponseTooLargeError();
  }
  if (!res.body) return "";

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new GithubResponseTooLargeError();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof GithubResponseTooLargeError) throw error;
    throw new GithubProviderError(null);
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

async function performGithubConnection(args: {
  userId: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}): Promise<{ githubLogin: string }> {
  // A refresh of the previous grant must not overwrite the newly exchanged
  // authorization after it completes.
  const refresh = tokenRefreshes.get(args.userId);
  if (refresh) await refresh.catch(() => undefined);

  const { clientId, clientSecret } = await githubOauthCredentials();
  const token = await exchangeToken(
    new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code: args.code,
      redirect_uri: args.redirectUri,
      code_verifier: args.codeVerifier,
    }),
  );
  const profile = await githubUserJson<{ id: number; login: string }>(token.access_token!, "/user");
  if (!Number.isSafeInteger(profile.id) || profile.id <= 0 || !profile.login) {
    throw new Error("GitHub returned an invalid user profile.");
  }

  const now = Date.now();
  const connection = {
    githubUserId: String(profile.id),
    githubLogin: profile.login,
    accessToken: encryptSecret(token.access_token!),
    refreshToken: token.refresh_token ? encryptSecret(token.refresh_token) : null,
    accessTokenExpiresAt: tokenExpiry(now, token.expires_in),
    refreshTokenExpiresAt: tokenExpiry(now, token.refresh_token_expires_in),
    updatedAt: new Date(now),
  };
  await db
    .insert(githubUserConnections)
    .values({ userId: args.userId, ...connection, createdAt: new Date(now) })
    .onConflictDoUpdate({ target: githubUserConnections.userId, set: connection });
  return { githubLogin: profile.login };
}

export function completeGithubConnection(args: {
  userId: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}): Promise<{ githubLogin: string }> {
  if (githubAppResetting) {
    return Promise.reject(
      new GithubConnectionRequiredError("The GitHub App is being reset. Try again."),
    );
  }
  if (disconnectingUsers.has(args.userId)) {
    return Promise.reject(
      new GithubConnectionRequiredError("Your GitHub connection is being disconnected."),
    );
  }
  if (connectingUsers.has(args.userId)) {
    return Promise.reject(new Error("A GitHub connection is already in progress."));
  }

  connectingUsers.add(args.userId);
  // Register the connection before performGithubConnection can reach its
  // initial wait for an in-flight refresh. Disconnect and bulk reset use this
  // promise as their lifecycle barrier; starting the async function directly
  // would leave a small window where connectingUsers was set but connections
  // did not yet contain the reconnect they needed to await.
  const connection = Promise.resolve().then(() => performGithubConnection(args));
  connections.set(args.userId, connection);
  const cleanup = () => {
    connectingUsers.delete(args.userId);
    if (connections.get(args.userId) === connection) connections.delete(args.userId);
  };
  void connection.then(cleanup, cleanup);
  return connection;
}

async function connectionForUser(userId: string): Promise<GithubConnectionRow | null> {
  const [row] = await db
    .select()
    .from(githubUserConnections)
    .where(eq(githubUserConnections.userId, userId))
    .limit(1);
  if (!row) return null;
  return {
    user_id: row.userId,
    github_user_id: row.githubUserId,
    github_login: row.githubLogin,
    access_token: row.accessToken,
    refresh_token: row.refreshToken,
    access_token_expires_at: row.accessTokenExpiresAt?.getTime() ?? null,
    refresh_token_expires_at: row.refreshTokenExpiresAt?.getTime() ?? null,
  };
}

export async function getGithubConnectionStatus(userId: string): Promise<{
  connected: boolean;
  githubLogin?: string;
}> {
  const row = await connectionForUser(userId);
  return row ? { connected: true, githubLogin: row.github_login } : { connected: false };
}

async function refreshGithubUserToken(row: GithubConnectionRow): Promise<string> {
  if (
    !row.refresh_token ||
    (row.refresh_token_expires_at !== null && row.refresh_token_expires_at <= Date.now())
  ) {
    throw new GithubConnectionRequiredError(
      "Your GitHub connection expired. Connect GitHub again.",
    );
  }
  const { clientId, clientSecret } = await githubOauthCredentials();
  const token = await exchangeToken(
    new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "refresh_token",
      refresh_token: decryptSecret(row.refresh_token),
    }),
  );
  const now = Date.now();
  await db
    .update(githubUserConnections)
    .set({
      accessToken: encryptSecret(token.access_token!),
      refreshToken: token.refresh_token ? encryptSecret(token.refresh_token) : row.refresh_token,
      accessTokenExpiresAt: tokenExpiry(now, token.expires_in),
      refreshTokenExpiresAt: token.refresh_token
        ? tokenExpiry(now, token.refresh_token_expires_in)
        : row.refresh_token_expires_at === null
          ? null
          : new Date(row.refresh_token_expires_at),
      updatedAt: new Date(now),
    })
    .where(eq(githubUserConnections.userId, row.user_id));
  return token.access_token!;
}

export async function getGithubUserAccessToken(userId: string): Promise<string> {
  if (githubAppResetting || disconnectingUsers.has(userId) || connectingUsers.has(userId)) {
    throw new GithubConnectionRequiredError("Your GitHub connection is changing. Try again.");
  }
  const row = await connectionForUser(userId);
  if (!row) throw new GithubConnectionRequiredError();
  if (
    row.access_token_expires_at === null ||
    row.access_token_expires_at > Date.now() + TOKEN_REFRESH_SKEW_MS
  ) {
    return decryptSecret(row.access_token);
  }
  const existingRefresh = tokenRefreshes.get(userId);
  if (existingRefresh) return existingRefresh;
  const refresh = refreshGithubUserToken(row);
  tokenRefreshes.set(userId, refresh);
  try {
    return await refresh;
  } finally {
    if (tokenRefreshes.get(userId) === refresh) tokenRefreshes.delete(userId);
  }
}

async function performGithubDisconnect(userId: string): Promise<void> {
  disconnectingUsers.add(userId);
  try {
    // A connection exchange that started first is allowed to finish; its
    // newest grant is then the one revoked below. New exchanges are rejected
    // while disconnectingUsers contains this user.
    const connection = connections.get(userId);
    if (connection) await connection.catch(() => undefined);

    // A refresh rotates both the access and refresh token. Let an already
    // running refresh finish, then revoke the newest grant so no rotated token
    // survives the disconnect.
    const refresh = tokenRefreshes.get(userId);
    if (refresh) await refresh.catch(() => undefined);

    const row = await connectionForUser(userId);
    if (row) {
      const { clientId, clientSecret } = await githubOauthCredentials();
      // GitHub's grant-deletion endpoint requires a valid access token. Refresh
      // an expired or near-expiry token while disconnectingUsers blocks new
      // token readers/reconnects and after any previous refresh has settled.
      // A refresh failure leaves the encrypted local row intact for retry.
      const accessToken =
        row.access_token_expires_at !== null &&
        row.access_token_expires_at <= Date.now() + TOKEN_REFRESH_SKEW_MS
          ? await refreshGithubUserToken(row)
          : decryptSecret(row.access_token);
      const response = await fetch(
        `${GITHUB_API}/applications/${encodeURIComponent(clientId)}/grant`,
        {
          method: "DELETE",
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": API_VERSION,
            "User-Agent": "Quillra-Self-Hosted",
          },
          body: JSON.stringify({ access_token: accessToken }),
        },
      );
      // GitHub documents 204 as the only successful grant deletion. A 404 can
      // also mean the supplied token is invalid, so treating it as success
      // could discard the only refresh token while a remote grant survives.
      if (response.status !== 204) {
        throw new Error(`GitHub authorization revocation failed with HTTP ${response.status}`);
      }
    }

    // Keep the local connection when GitHub is unavailable so the user can
    // retry the revocation. Deleting locally first would strand a still-valid
    // remote grant and its refresh token.
    await db.transaction(async (transaction) => {
      await transaction.delete(githubOauthStates).where(eq(githubOauthStates.userId, userId));
      await transaction
        .delete(githubUserConnections)
        .where(eq(githubUserConnections.userId, userId));
    });
  } finally {
    disconnectingUsers.delete(userId);
  }
}

export function disconnectGithubUser(userId: string): Promise<void> {
  const existing = disconnects.get(userId);
  if (existing) return existing;
  const disconnect = performGithubDisconnect(userId);
  disconnects.set(userId, disconnect);
  const cleanup = () => {
    if (disconnects.get(userId) === disconnect) disconnects.delete(userId);
  };
  void disconnect.then(cleanup, cleanup);
  return disconnect;
}

async function performGithubAppReset(
  revokeRemote: boolean,
  finalize: () => void | Promise<void>,
): Promise<void> {
  githubAppResetting = true;
  try {
    // Let exchanges that started before the reset settle. New exchanges and
    // token reads are blocked until credentials and local rows are consistent.
    await Promise.all(
      [...connections.values()].map((connection) => connection.catch(() => undefined)),
    );

    const userIds = (
      await db.select({ userId: githubUserConnections.userId }).from(githubUserConnections)
    ).map((row) => row.userId);

    if (revokeRemote) {
      // Revoke every grant while the old client secret still exists. If
      // GitHub is unavailable, keep both the credentials and the remaining
      // local rows so the owner can retry instead of stranding live grants.
      for (const userId of userIds) {
        await disconnectGithubUser(userId);
      }
    } else {
      // The App itself is confirmed deleted remotely, so its grants are
      // already unusable and only stale local state needs invalidation.
      await db.transaction(async (transaction) => {
        await transaction.delete(githubOauthStates);
        await transaction.delete(githubUserConnections);
      });
    }

    await db.delete(githubOauthStates);
    await finalize();
  } finally {
    githubAppResetting = false;
  }
}

function resetGithubUserConnections(
  revokeRemote: boolean,
  finalize: () => void | Promise<void>,
): Promise<void> {
  if (githubAppReset) return githubAppReset;
  const reset = performGithubAppReset(revokeRemote, finalize);
  githubAppReset = reset;
  const cleanup = () => {
    if (githubAppReset === reset) githubAppReset = null;
  };
  void reset.then(cleanup, cleanup);
  return reset;
}

/** Revoke every user grant, then atomically finalize the App reset locally. */
export function disconnectAllGithubUsers(finalize: () => void | Promise<void>): Promise<void> {
  return resetGithubUserConnections(true, finalize);
}

/** Clear stale local grants after GitHub confirms that the App is gone. */
export function invalidateAllGithubUsers(finalize: () => void | Promise<void>): Promise<void> {
  return resetGithubUserConnections(false, finalize);
}

function canWriteRepository(repo: GithubRepositoryResponse): boolean {
  return (
    repo.permissions?.push === true ||
    repo.permissions?.maintain === true ||
    repo.permissions?.admin === true
  );
}

function validGithubId(value: string): boolean {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

const MAX_GITHUB_PAGES = 50;

async function listRepositoriesForInstallation(
  token: string,
  installationId: string,
): Promise<GithubRepositoryResponse[]> {
  if (!validGithubId(installationId)) throw new GithubRepositoryAccessError();
  const repositories: GithubRepositoryResponse[] = [];
  for (let page = 1; ; page++) {
    if (page > MAX_GITHUB_PAGES) {
      throw new GithubProviderError(null, {
        message: "GitHub returned too many repository pages to inspect safely.",
      });
    }
    const data = await githubUserJson<{
      repositories: GithubRepositoryResponse[];
    }>(token, `/user/installations/${installationId}/repositories?per_page=100&page=${page}`);
    if (!Array.isArray(data.repositories)) throw new GithubProviderError(null);
    repositories.push(...data.repositories);
    if (data.repositories.length < 100) break;
  }
  return repositories;
}

type GithubInstallationResponse = {
  id: number;
  permissions?: { contents?: "read" | "write" };
};

async function listInstallationsForUser(token: string): Promise<GithubInstallationResponse[]> {
  const installations: GithubInstallationResponse[] = [];
  for (let page = 1; ; page++) {
    if (page > MAX_GITHUB_PAGES) {
      throw new GithubProviderError(null, {
        message: "GitHub returned too many installation pages to inspect safely.",
      });
    }
    const data = await githubUserJson<{
      installations: GithubInstallationResponse[];
    }>(token, `/user/installations?per_page=100&page=${page}`);
    if (!Array.isArray(data.installations)) throw new GithubProviderError(null);
    installations.push(...data.installations);
    if (data.installations.length < 100) break;
  }
  return installations;
}

export async function listGithubRepositoriesForUser(
  userId: string,
): Promise<GithubUserRepository[]> {
  const token = await getGithubUserAccessToken(userId);
  const installations = await listInstallationsForUser(token);

  const byRepositoryId = new Map<string, GithubUserRepository>();
  for (const installation of installations) {
    if (!Number.isSafeInteger(installation.id) || installation.id <= 0) continue;
    if (installation.permissions?.contents !== "write") continue;
    const installationId = String(installation.id);
    const repos = await listRepositoriesForInstallation(token, installationId);
    for (const repo of repos) {
      if (!Number.isSafeInteger(repo.id) || repo.id <= 0 || !canWriteRepository(repo)) continue;
      byRepositoryId.set(String(repo.id), {
        repositoryId: String(repo.id),
        installationId,
        fullName: repo.full_name,
        defaultBranch: repo.default_branch || "main",
      });
    }
  }
  return [...byRepositoryId.values()].sort((a, b) =>
    a.fullName.localeCompare(b.fullName, undefined, { sensitivity: "base" }),
  );
}

export async function getGithubRepositoryForUser(
  userId: string,
  installationId: string,
  repositoryId: string,
): Promise<GithubUserRepository> {
  if (!validGithubId(installationId) || !validGithubId(repositoryId)) {
    throw new GithubRepositoryAccessError();
  }
  const token = await getGithubUserAccessToken(userId);
  const installation = (await listInstallationsForUser(token)).find(
    (candidate) => String(candidate.id) === installationId,
  );
  if (!installation || installation.permissions?.contents !== "write") {
    throw new GithubRepositoryAccessError();
  }
  const repos = await listRepositoriesForInstallation(token, installationId);
  const repo = repos.find((candidate) => String(candidate.id) === repositoryId);
  if (!repo || !canWriteRepository(repo)) throw new GithubRepositoryAccessError();
  return {
    repositoryId,
    installationId,
    fullName: repo.full_name,
    defaultBranch: repo.default_branch || "main",
  };
}

export async function getGithubRepositoryForUserByFullName(
  userId: string,
  fullName: string,
): Promise<GithubUserRepository> {
  const normalized = fullName.toLowerCase();
  const repo = (await listGithubRepositoriesForUser(userId)).find(
    (candidate) => candidate.fullName.toLowerCase() === normalized,
  );
  if (!repo) throw new GithubRepositoryAccessError();
  return repo;
}

export async function githubJsonForUserRepository<T>(
  userId: string,
  repository: GithubUserRepository,
  path: string,
): Promise<T> {
  // Re-verify immediately before every discovery/inspection request. The user
  // token itself is also an intersection of user and App access, so revoked
  // repository access fails closed at GitHub even across this small TOCTOU gap.
  const verified = await getGithubRepositoryForUser(
    userId,
    repository.installationId,
    repository.repositoryId,
  );
  if (verified.fullName !== repository.fullName) {
    throw new GithubRepositoryAccessError();
  }
  return githubUserJson<T>(await getGithubUserAccessToken(userId), path);
}

export async function githubTextForUserRepository(
  userId: string,
  repository: GithubUserRepository,
  path: string,
  maxBytes: number,
): Promise<string> {
  const verified = await getGithubRepositoryForUser(
    userId,
    repository.installationId,
    repository.repositoryId,
  );
  if (verified.fullName !== repository.fullName) {
    throw new GithubRepositoryAccessError();
  }
  return githubUserText(await getGithubUserAccessToken(userId), path, maxBytes);
}
