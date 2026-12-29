import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cloneMock = vi.hoisted(() => vi.fn());
const e2bRuntimeMock = vi.hoisted(() => ({
  cancelPendingPreviewStart: vi.fn(),
  destroyProject: vi.fn(async (_fence: { projectId: string }) => undefined),
  stopPreview: vi.fn(async () => undefined),
}));

vi.mock("simple-git", () => {
  // Updating an existing clone fetches and fast-forwards; those calls only
  // need to succeed here.
  const git = {
    clone: cloneMock,
    fetch: vi.fn(async () => undefined),
    checkout: vi.fn(async () => undefined),
    raw: vi.fn(async () => ""),
    remote: vi.fn(async () => ""),
    getRemotes: vi.fn(async () => []),
    addConfig: vi.fn(async () => undefined),
  };
  return { simpleGit: () => ({ ...git, env: () => git }) };
});

vi.mock("./project-github-token.js", () => ({
  assertProjectGithubBinding: vi.fn(async () => undefined),
  resolveProjectGitToken: vi.fn(async () => ({
    token: "test-installation-token",
    fullName: "example/site",
  })),
}));

vi.mock("./e2b-runtime.js", () => ({
  E2BProjectFenceError: class E2BProjectFenceError extends Error {},
  getDefaultE2BRuntime: () => e2bRuntimeMock,
}));

import { sqlAll, sqlRun } from "../test-support/database.js";
import { memberWorkspaceId } from "./member-workspace.js";
import { assertProjectGithubBinding, resolveProjectGitToken } from "./project-github-token.js";
import {
  cancelAndWaitForProjectWriters,
  registerProjectWriter,
} from "./project-workspace-lifecycle.js";
import {
  beginProjectDeletion,
  clearProjectRepoClone,
  destroyProjectExecution,
  ensureRepoCloned,
  projectRepoPath,
  removeDeletedProjectWorkspace,
  removeMemberWorkspace,
  runInProjectLock,
  workspaceRoot,
} from "./workspace.js";

const originalWorkspaceDirectory = process.env.WORKSPACE_DIR;
const cleanupProjectIds = new Set<string>();
let tempDirectory: string;

beforeEach(() => {
  tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "quillra-member-drafts-"));
  process.env.WORKSPACE_DIR = path.join(tempDirectory, "workspaces");
  vi.stubEnv("BETTER_AUTH_SECRET", "member-drafts-test-secret");
  cloneMock.mockReset();
  cloneMock.mockImplementation(async (_url: string, destination: string) => {
    fs.mkdirSync(path.join(destination, ".git", "info"), { recursive: true });
    fs.writeFileSync(path.join(destination, "index.html"), "published");
  });
  vi.mocked(assertProjectGithubBinding).mockClear();
  vi.mocked(resolveProjectGitToken).mockClear();
  for (const mock of Object.values(e2bRuntimeMock)) mock.mockClear();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const projectId of cleanupProjectIds) {
    beginProjectDeletion(projectId);
    await removeDeletedProjectWorkspace(projectId).catch(() => undefined);
    await sqlRun("DELETE FROM projects WHERE id = $1", [projectId]);
  }
  cleanupProjectIds.clear();
  if (originalWorkspaceDirectory === undefined) {
    Reflect.deleteProperty(process.env, "WORKSPACE_DIR");
  } else {
    process.env.WORKSPACE_DIR = originalWorkspaceDirectory;
  }
  fs.rmSync(tempDirectory, { recursive: true, force: true });
});

async function createProject(projectId: string): Promise<void> {
  cleanupProjectIds.add(projectId);
  await sqlRun(
    `INSERT INTO projects
       (id, name, github_repo_full_name, github_binding_generation, default_branch)
     VALUES ($1, $1, 'example/site', 1, 'main')
     ON CONFLICT DO NOTHING`,
    [projectId],
  );
}

function prepare(workspaceId: string): Promise<string> {
  return ensureRepoCloned(workspaceId, "example/site", "main", { expectedBindingGeneration: 1 });
}

function destroyedWorkspaceIds(): string[] {
  return e2bRuntimeMock.destroyProject.mock.calls.map(([fence]) => fence.projectId).sort();
}

describe("per-member draft workspaces", () => {
  it("keeps every member's draft in its own directory below the project", async () => {
    await createProject("layout");
    const alice = memberWorkspaceId("layout", "alice");
    const bob = memberWorkspaceId("layout", "bob");
    const root = workspaceRoot();

    expect(projectRepoPath(alice)).toBe(path.join(root, "layout", "members", "alice", "repo"));
    expect(projectRepoPath(bob)).toBe(path.join(root, "layout", "members", "bob", "repo"));
    expect(projectRepoPath("layout")).toBe(path.join(root, "layout", "repo"));

    const alicePath = await prepare(alice);
    const bobPath = await prepare(bob);

    expect(cloneMock).toHaveBeenCalledTimes(2);
    fs.writeFileSync(path.join(alicePath, "index.html"), "alice's draft");
    expect(fs.readFileSync(path.join(bobPath, "index.html"), "utf8")).toBe("published");
  });

  it("resolves the repository binding and Git token through the project", async () => {
    await createProject("binding");
    await prepare(memberWorkspaceId("binding", "alice"));

    for (const [projectId] of vi.mocked(assertProjectGithubBinding).mock.calls) {
      expect(projectId).toBe("binding");
    }
    for (const [projectId] of vi.mocked(resolveProjectGitToken).mock.calls) {
      expect(projectId).toBe("binding");
    }
    expect(vi.mocked(resolveProjectGitToken)).toHaveBeenCalled();
  });

  it("lets two members work at the same time while one member's work stays serialized", async () => {
    await createProject("locks");
    const alice = memberWorkspaceId("locks", "alice");
    const bob = memberWorkspaceId("locks", "bob");
    const order: string[] = [];
    let releaseAlice: (() => void) | undefined;
    const aliceGate = new Promise<void>((resolve) => {
      releaseAlice = resolve;
    });

    const aliceFirst = runInProjectLock(alice, async () => {
      order.push("alice-1 start");
      await aliceGate;
      order.push("alice-1 end");
    });
    const aliceSecond = runInProjectLock(alice, async () => {
      order.push("alice-2");
    });
    // Bob does not wait for Alice's long-running turn.
    await runInProjectLock(bob, async () => {
      order.push("bob");
    });
    expect(order).toEqual(["alice-1 start", "bob"]);

    releaseAlice?.();
    await Promise.all([aliceFirst, aliceSecond]);
    expect(order).toEqual(["alice-1 start", "bob", "alice-1 end", "alice-2"]);
  });

  it("hands a pre-existing shared working copy to the first member who opens the project", async () => {
    await createProject("adopt");
    const sharedRepo = projectRepoPath("adopt");
    fs.mkdirSync(path.join(sharedRepo, ".git", "info"), { recursive: true });
    fs.writeFileSync(path.join(sharedRepo, "index.html"), "unpublished shared edit");

    const alicePath = await prepare(memberWorkspaceId("adopt", "alice"));

    expect(fs.readFileSync(path.join(alicePath, "index.html"), "utf8")).toBe(
      "unpublished shared edit",
    );
    expect(fs.existsSync(sharedRepo)).toBe(false);
    expect(cloneMock).not.toHaveBeenCalled();
    // The sandbox that served the shared copy is removed.
    expect(destroyedWorkspaceIds()).toEqual(["adopt"]);

    const bobPath = await prepare(memberWorkspaceId("adopt", "bob"));
    expect(cloneMock).toHaveBeenCalledOnce();
    expect(fs.readFileSync(path.join(bobPath, "index.html"), "utf8")).toBe("published");
  });

  it("removes one member's draft without touching anyone else's", async () => {
    await createProject("leave");
    const alice = memberWorkspaceId("leave", "alice");
    const bob = memberWorkspaceId("leave", "bob");
    const alicePath = await prepare(alice);
    const bobPath = await prepare(bob);
    const bobCancel = vi.fn();
    const releaseBob = registerProjectWriter("leave", bobCancel, {
      userId: "bob",
      expectedEpoch: 0,
    });

    await removeMemberWorkspace("leave", "alice");

    expect(fs.existsSync(path.dirname(alicePath))).toBe(false);
    expect(fs.existsSync(bobPath)).toBe(true);
    expect(destroyedWorkspaceIds()).toEqual([alice]);
    expect(bobCancel).not.toHaveBeenCalled();
    releaseBob();
  });

  it("cancels only the affected member's writers when one draft is reset", async () => {
    await createProject("scoped-reset");
    const aliceCancel = vi.fn();
    const bobCancel = vi.fn();
    const releaseAlice = registerProjectWriter("scoped-reset", aliceCancel, {
      userId: "alice",
      expectedEpoch: 0,
    });
    const releaseBob = registerProjectWriter("scoped-reset", bobCancel, {
      userId: "bob",
      expectedEpoch: 0,
    });

    const waiting = cancelAndWaitForProjectWriters(
      memberWorkspaceId("scoped-reset", "alice"),
      1_000,
    );
    expect(aliceCancel).toHaveBeenCalledOnce();
    expect(bobCancel).not.toHaveBeenCalled();
    releaseAlice();
    await expect(waiting).resolves.toBe(true);
    releaseBob();
  });

  it("resets every member's draft when the project's repository changes", async () => {
    await createProject("rebind");
    const alice = memberWorkspaceId("rebind", "alice");
    const bob = memberWorkspaceId("rebind", "bob");
    const alicePath = await prepare(alice);
    const bobPath = await prepare(bob);
    const afterClear = vi.fn(async () => undefined);

    await clearProjectRepoClone("rebind", undefined, afterClear);

    expect(fs.existsSync(alicePath)).toBe(false);
    expect(fs.existsSync(bobPath)).toBe(false);
    expect(destroyedWorkspaceIds()).toEqual([alice, bob, "rebind"].sort());
    expect(afterClear).toHaveBeenCalledOnce();
  });

  it("destroys every draft's sandbox, including ones only known from the database", async () => {
    await createProject("teardown");
    const alice = memberWorkspaceId("teardown", "alice");
    await prepare(alice);
    await sqlRun(
      `INSERT INTO project_sandboxes
         (workspace_id, project_id, sandbox_id, github_binding_generation, template_id)
       VALUES ($1, 'teardown', 'sandbox-carol', 1, 'template')`,
      [memberWorkspaceId("teardown", "carol")],
    );

    await destroyProjectExecution("teardown", 1);

    expect(destroyedWorkspaceIds()).toEqual(
      [alice, memberWorkspaceId("teardown", "carol"), "teardown"].sort(),
    );
  });

  it("blocks every draft and removes them all when the project is deleted", async () => {
    await createProject("delete-all");
    const alice = memberWorkspaceId("delete-all", "alice");
    const bob = memberWorkspaceId("delete-all", "bob");
    await prepare(alice);
    await prepare(bob);

    beginProjectDeletion("delete-all");
    await expect(prepare(alice)).rejects.toThrow("Project is being deleted");
    expect(() => runInProjectLock(bob, async () => undefined)).toThrow("Project is being deleted");
    await removeDeletedProjectWorkspace("delete-all");

    expect(fs.existsSync(path.join(workspaceRoot(), "delete-all"))).toBe(false);
  });

  it("keeps sandbox rows per draft and removes them with the project", async () => {
    await createProject("rows");
    for (const member of ["alice", "bob"]) {
      await sqlRun(
        `INSERT INTO project_sandboxes
           (workspace_id, project_id, sandbox_id, github_binding_generation, template_id)
         VALUES ($1, 'rows', $2, 1, 'template')`,
        [memberWorkspaceId("rows", member), `sandbox-${member}`],
      );
    }
    expect(
      await sqlAll("SELECT workspace_id FROM project_sandboxes WHERE project_id = 'rows'"),
    ).toHaveLength(2);

    await sqlRun("DELETE FROM projects WHERE id = 'rows'");

    expect(
      await sqlAll("SELECT workspace_id FROM project_sandboxes WHERE project_id = 'rows'"),
    ).toHaveLength(0);
  });
});
