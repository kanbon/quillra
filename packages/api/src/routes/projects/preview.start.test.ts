import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUser } from "../../lib/auth.js";
import { sqlRun, useFreshDatabase } from "../../test-support/database.js";

const workspaceMocks = vi.hoisted(() => ({
  ensureRepoCloned: vi.fn(),
  getPackageManager: vi.fn(),
  getPreviewAddress: vi.fn(),
  getPreviewLogs: vi.fn(),
  getPreviewProcessInfo: vi.fn(),
  projectRepoPath: vi.fn(),
  reinstallProjectDependencies: vi.fn(),
  reserveAvailablePreviewPort: vi.fn(),
  resolveDevCommand: vi.fn(),
  runInProjectLock: vi.fn(),
  simpleGitForProject: vi.fn(),
  startDevPreview: vi.fn(),
  stopPreview: vi.fn(),
}));

vi.mock("../../services/workspace.js", () => workspaceMocks);

const CONTROLLED_ENV_KEYS = ["BETTER_AUTH_SECRET", "QUILLRA_ENCRYPTION_KEY", "NODE_ENV"] as const;
const originalEnvironment = new Map(CONTROLLED_ENV_KEYS.map((key) => [key, process.env[key]]));

let tempDirectory: string;

function restoreEnvironment() {
  for (const key of CONTROLLED_ENV_KEYS) {
    const value = originalEnvironment.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

beforeEach(async () => {
  await useFreshDatabase();
  tempDirectory = mkdtempSync(path.join(tmpdir(), "quillra-preview-start-"));
  process.env.BETTER_AUTH_SECRET = "quillra-preview-start-test-auth-secret";
  process.env.QUILLRA_ENCRYPTION_KEY = "a".repeat(64);
  process.env.NODE_ENV = "test";

  for (const mock of Object.values(workspaceMocks)) mock.mockReset();
  workspaceMocks.ensureRepoCloned.mockResolvedValue(path.join(tempDirectory, "repo"));
  workspaceMocks.startDevPreview.mockResolvedValue({ port: 4_321, label: "Vite" });
  workspaceMocks.reserveAvailablePreviewPort.mockResolvedValue(4_321);
  workspaceMocks.projectRepoPath.mockReturnValue(path.join(tempDirectory, "repo"));
  workspaceMocks.getPreviewProcessInfo.mockReturnValue({
    running: true,
    pid: 42,
    exitCode: null,
    signalCode: null,
  });
  workspaceMocks.getPreviewAddress.mockReturnValue({
    url: "https://preview.example.test",
    mode: "host",
  });
  workspaceMocks.runInProjectLock.mockImplementation(
    async (_projectId: string, operation: () => Promise<unknown>) => operation(),
  );
});

afterEach(() => {
  vi.resetModules();
  restoreEnvironment();
  rmSync(tempDirectory, { recursive: true, force: true });
});

async function createPreviewApp() {
  vi.resetModules();
  const [{ previewRouter }, previewStatus] = await Promise.all([
    import("./preview.js"),
    import("../../services/preview-status.js"),
  ]);
  const now = new Date();

  await sqlRun(
    `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     VALUES ('editor-1', 'Editor One', 'editor@example.com', true, $1, $2)`,
    [now, now],
  );
  await sqlRun(
    `INSERT INTO projects
       (id, name, github_repo_full_name, github_binding_generation, default_branch,
        created_at, updated_at)
     VALUES ('project-1', 'Preview project', 'example/site', 1, 'main', $1, $2)`,
    [now, now],
  );
  await sqlRun(
    `INSERT INTO project_members (id, project_id, user_id, role, created_at)
     VALUES ('member-1', 'project-1', 'editor-1', 'editor', $1)`,
    [now],
  );

  type Variables = {
    user: SessionUser | null;
    clientSession: { projectId: string } | null;
  };
  const app = new Hono<{ Variables: Variables }>();
  app.use("*", async (c, next) => {
    c.set("user", {
      id: "editor-1",
      name: "Editor One",
      email: "editor@example.com",
    } as SessionUser);
    c.set("clientSession", null);
    await next();
  });
  app.route("/projects", previewRouter);
  return { app, previewStatus };
}

// Preview state is keyed by the requesting member's private draft workspace.
const WORKSPACE_ID = "project-1.editor-1";

describe("preview start", () => {
  it("skips the redundant workspace install and lets the isolated preview install once", async () => {
    const { app } = await createPreviewApp();

    const response = await app.request("/projects/project-1/preview", { method: "POST" });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      url: "https://preview.example.test",
      previewMode: "host",
      port: 4_321,
      previewLabel: "Vite",
    });
    expect(workspaceMocks.runInProjectLock).toHaveBeenCalledWith(
      WORKSPACE_ID,
      expect.any(Function),
      expect.objectContaining({ id: "project-1", githubBindingGeneration: 1 }),
    );
    expect(workspaceMocks.projectRepoPath).toHaveBeenCalledWith(WORKSPACE_ID);
    expect(workspaceMocks.ensureRepoCloned).toHaveBeenCalledWith(
      WORKSPACE_ID,
      "example/site",
      "main",
      {
        expectedBindingGeneration: 1,
      },
    );
    expect(workspaceMocks.startDevPreview).toHaveBeenCalledWith(
      WORKSPACE_ID,
      path.join(tempDirectory, "repo"),
      { devCommand: null, appDir: null },
      1,
    );
    expect(workspaceMocks.getPreviewAddress).toHaveBeenCalledWith(WORKSPACE_ID, 4_321);
    expect(workspaceMocks.stopPreview).not.toHaveBeenCalled();
  });

  it("shares one complete preview start across concurrent editor requests", async () => {
    const { app } = await createPreviewApp();
    let finishStart: ((result: { port: number; label: string }) => void) | undefined;
    workspaceMocks.startDevPreview.mockReturnValueOnce(
      new Promise((resolve) => {
        finishStart = resolve;
      }),
    );

    const first = app.request("/projects/project-1/preview", { method: "POST" });
    await vi.waitFor(() => expect(workspaceMocks.startDevPreview).toHaveBeenCalledOnce());
    const second = app.request("/projects/project-1/preview", { method: "POST" });
    // Let the second request finish its independent auth/database checks and
    // reach the in-flight start before completing the shared E2B operation.
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(workspaceMocks.runInProjectLock).toHaveBeenCalledOnce();
    expect(workspaceMocks.ensureRepoCloned).toHaveBeenCalledOnce();
    expect(workspaceMocks.startDevPreview).toHaveBeenCalledOnce();

    finishStart?.({ port: 4_321, label: "Vite" });
    const [firstResponse, secondResponse] = await Promise.all([first, second]);

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);
    expect(workspaceMocks.runInProjectLock).toHaveBeenCalledOnce();
    expect(workspaceMocks.ensureRepoCloned).toHaveBeenCalledOnce();
    expect(workspaceMocks.startDevPreview).toHaveBeenCalledOnce();
  });

  it("queues an AI refresh behind an in-flight start and acknowledges it immediately", async () => {
    const { app } = await createPreviewApp();
    let finishInitial: ((result: { port: number; label: string }) => void) | undefined;
    let finishRefresh: ((result: { port: number; label: string }) => void) | undefined;
    workspaceMocks.startDevPreview
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishInitial = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishRefresh = resolve;
        }),
      );

    const initialRequest = app.request("/projects/project-1/preview", { method: "POST" });
    await vi.waitFor(() => expect(workspaceMocks.startDevPreview).toHaveBeenCalledOnce());

    const refreshResponse = await app.request("/projects/project-1/preview/refresh", {
      method: "POST",
    });

    expect(refreshResponse.status).toBe(202);
    await expect(refreshResponse.json()).resolves.toMatchObject({
      accepted: true,
      url: "https://preview.example.test",
      previewMode: "host",
      port: 4_321,
    });
    expect(workspaceMocks.startDevPreview).toHaveBeenCalledOnce();

    finishInitial?.({ port: 4_321, label: "Vite" });
    expect((await initialRequest).status).toBe(200);
    await vi.waitFor(() => expect(workspaceMocks.startDevPreview).toHaveBeenCalledTimes(2));

    finishRefresh?.({ port: 4_321, label: "Vite" });
  });

  it.each(["cloning", "installing", "starting"] as const)(
    "reports the %s lifecycle stage as in progress before the child process starts",
    async (stage) => {
      const { app, previewStatus } = await createPreviewApp();
      workspaceMocks.getPreviewProcessInfo.mockReturnValue({
        running: false,
        pid: null,
        exitCode: null,
        signalCode: null,
      });
      previewStatus.setPreviewStatus(WORKSPACE_ID, stage, "Preparing the secure preview");

      const response = await app.request("/projects/project-1/preview-meta");

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        url: "https://preview.example.test",
        previewMode: "host",
        previewActive: false,
        previewStarting: true,
        port: 4_321,
        previewLabel: "-",
      });
    },
  );

  it("preserves a terminal preview error reported by the lifecycle owner", async () => {
    const { app, previewStatus } = await createPreviewApp();
    workspaceMocks.startDevPreview.mockImplementationOnce(async () => {
      previewStatus.setPreviewStatus(WORKSPACE_ID, "error", "Dev server exited with code 1");
      throw new Error("The E2B dev server exited during startup with code 1.");
    });

    const response = await app.request("/projects/project-1/preview", { method: "POST" });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "The E2B dev server exited during startup with code 1.",
    });
    expect(previewStatus.getPreviewStatus(WORKSPACE_ID)).toMatchObject({
      stage: "error",
      message: "Dev server exited with code 1",
    });
  });

  it("does not let a stale request overwrite the replacement preview status", async () => {
    const { app, previewStatus } = await createPreviewApp();
    previewStatus.setPreviewStatus(WORKSPACE_ID, "ready", "Current preview");
    workspaceMocks.runInProjectLock.mockRejectedValueOnce(
      new Error("The project GitHub repository changed while this request was running."),
    );

    const response = await app.request("/projects/project-1/preview", { method: "POST" });

    expect(response.status).toBe(500);
    expect(previewStatus.getPreviewStatus(WORKSPACE_ID)).toMatchObject({
      stage: "ready",
      message: "Current preview",
    });
    expect(workspaceMocks.ensureRepoCloned).not.toHaveBeenCalled();
    expect(workspaceMocks.startDevPreview).not.toHaveBeenCalled();
  });
});
