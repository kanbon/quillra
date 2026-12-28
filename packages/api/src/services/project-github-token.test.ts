import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sqlGet, sqlRun, useFreshDatabase } from "../test-support/database.js";

const githubMocks = vi.hoisted(() => ({
  configured: vi.fn(() => true),
  token: vi.fn(async () => "scoped-token"),
}));

vi.mock("./github-app.js", () => ({
  isGithubAppConfigured: githubMocks.configured,
  getInstallationToken: githubMocks.token,
}));

beforeEach(async () => {
  await useFreshDatabase();
  githubMocks.configured.mockReturnValue(true);
  githubMocks.token.mockReset();
  githubMocks.token.mockResolvedValue("scoped-token");
});

afterEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
});

async function loadProject(project: {
  id: string;
  fullName: string;
  installationId?: string;
  repositoryId?: string;
}) {
  vi.resetModules();
  const service = await import("./project-github-token.js");
  await sqlRun(
    `INSERT INTO projects
      (id, name, github_repo_full_name, github_installation_id, github_repository_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      project.id,
      project.id,
      project.fullName,
      project.installationId ?? null,
      project.repositoryId ?? null,
    ],
  );
  return service;
}

describe("project GitHub token binding", () => {
  it("mints a token for the exact stored installation and repository ids", async () => {
    const service = await loadProject({
      id: "project-1",
      fullName: "customer/old-name",
      installationId: "100",
      repositoryId: "200",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          total_count: 1,
          repositories: [{ id: 200, full_name: "customer/canonical-site" }],
        }),
      ),
    );

    await expect(service.resolveProjectGitToken("project-1", "write")).resolves.toEqual({
      token: "scoped-token",
      fullName: "customer/canonical-site",
    });
    expect(githubMocks.token).toHaveBeenCalledWith("100", "200", "write");
    expect(
      await sqlGet("SELECT github_repo_full_name FROM projects WHERE id = $1", ["project-1"]),
    ).toEqual({ github_repo_full_name: "customer/canonical-site" });
  });

  it("accepts a canonical rename but rejects changed ids or binding generation", async () => {
    const service = await loadProject({
      id: "renamed-project",
      fullName: "customer/old-name",
      installationId: "100",
      repositoryId: "200",
    });
    const requestBinding = {
      githubRepoFullName: "customer/old-name",
      githubInstallationId: "100",
      githubRepositoryId: "200",
      defaultBranch: "main",
      githubBindingGeneration: 1,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          total_count: 1,
          repositories: [{ id: 200, full_name: "customer/canonical-site" }],
        }),
      ),
    );

    await service.resolveProjectGitToken("renamed-project", "read");
    await expect(
      service.assertProjectGithubBinding("renamed-project", requestBinding),
    ).resolves.toBeUndefined();

    await sqlRun("UPDATE projects SET github_repository_id = $1 WHERE id = $2", [
      "201",
      "renamed-project",
    ]);
    await expect(
      service.assertProjectGithubBinding("renamed-project", requestBinding),
    ).rejects.toBeInstanceOf(service.ProjectGithubBindingChangedError);

    await sqlRun(
      `UPDATE projects
       SET github_repository_id = $1, github_installation_id = $2
       WHERE id = $3`,
      ["200", "101", "renamed-project"],
    );
    await expect(
      service.assertProjectGithubBinding("renamed-project", requestBinding),
    ).rejects.toBeInstanceOf(service.ProjectGithubBindingChangedError);

    await sqlRun(
      `UPDATE projects
       SET github_installation_id = $1, github_binding_generation = $2
       WHERE id = $3`,
      ["100", 2, "renamed-project"],
    );
    await expect(
      service.assertProjectGithubBinding("renamed-project", requestBinding),
    ).rejects.toBeInstanceOf(service.ProjectGithubBindingChangedError);
  });

  it("fails closed for legacy or missing project bindings", async () => {
    const service = await loadProject({
      id: "legacy-project",
      fullName: "customer/legacy",
    });

    await expect(service.resolveProjectGitToken("legacy-project", "read")).rejects.toThrow(
      /reconnected/,
    );
    await expect(service.resolveProjectGitToken("missing-project", "read")).rejects.toThrow(
      /does not exist/,
    );
    expect(githubMocks.token).not.toHaveBeenCalled();
  });
});
