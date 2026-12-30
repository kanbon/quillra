import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sqlAll, sqlGet, sqlRun, useFreshDatabase } from "../test-support/database.js";

type Autoconfig = typeof import("./preview-autoconfig.js");
type Dependencies = import("./preview-autoconfig.js").AutoconfigDependencies;

const WORKSPACE_ID = "p1.admin1";
let autoconfig: Autoconfig;
let tempDirectory: string;
let repoPath: string;

const failure = {
  workspaceId: WORKSPACE_ID,
  message: "Dev server exited with code 254",
  logTail: 'ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command "vite" not found',
};

const usage = {
  totalCostUsd: 0.12,
  numTurns: 6,
  inputTokens: 1000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  modelUsage: { "claude-sonnet-4-6": { costUSD: 0.12 } },
};

function dependencies(
  proposal: { appDir: string; command: string | null; reason: string } | null,
  ready = true,
) {
  const deps = {
    propose: vi.fn(async () => ({ proposal, usage })),
    startAndWaitUntilReady: vi.fn(async () => ready),
    headCommit: vi.fn(async () => "abc123"),
  } satisfies Dependencies;
  return deps;
}

function writeRepoFile(file: string, content: object | string) {
  const target = path.join(repoPath, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
}

const projectSettings = () =>
  sqlGet<{
    preview_dev_command: string | null;
    app_dir: string | null;
    preview_config_source: string | null;
  }>("SELECT preview_dev_command, app_dir, preview_config_source FROM projects WHERE id = 'p1'");

beforeEach(async () => {
  await useFreshDatabase();
  vi.resetModules();
  vi.stubEnv("QUILLRA_ENCRYPTION_KEY", "ab".repeat(32));
  tempDirectory = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "quillra-preview-autoconfig-")),
  );
  vi.stubEnv("WORKSPACE_DIR", path.join(tempDirectory, "workspaces"));
  autoconfig = await import("./preview-autoconfig.js");
  const { projectRepoPath } = await import("./workspace.js");
  repoPath = projectRepoPath(WORKSPACE_ID);

  // A workspace repository with two site packages; detection picks apps/site.
  writeRepoFile("package.json", { name: "workspace", workspaces: ["apps/*"] });
  writeRepoFile("apps/site/package.json", {
    name: "site",
    scripts: { dev: "vite" },
    devDependencies: { vite: "^7.0.0" },
  });
  writeRepoFile("apps/site/index.html", "");
  writeRepoFile("apps/site/src/pages/home.tsx", "");
  writeRepoFile("apps/other/package.json", {
    name: "other",
    scripts: { dev: "vite" },
    devDependencies: { vite: "^7.0.0" },
  });

  await sqlRun(
    `INSERT INTO "user" (id, name, email, "emailVerified", instance_role)
     VALUES ('admin1', 'Admin', 'admin@example.test', true, 'member')`,
  );
  await sqlRun(
    `INSERT INTO projects (id, name, github_repo_full_name) VALUES ('p1', 'Site', 'example/site')`,
  );
  await sqlRun(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ('m1', 'p1', 'admin1', 'admin')`,
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tempDirectory, { recursive: true, force: true });
});

describe("proposal validation", () => {
  it("accepts a real folder and a plain one-line command", () => {
    expect(
      autoconfig.validateProposal(repoPath, {
        appDir: "./apps/site/",
        command: "  PORT={port} BASE_PATH=/ pnpm --filter site run dev  ",
        reason: "The config requires BASE_PATH.",
      }),
    ).toEqual({
      appDir: "apps/site",
      command: "PORT={port} BASE_PATH=/ pnpm --filter site run dev",
      reason: "The config requires BASE_PATH.",
    });
    expect(autoconfig.validateProposal(repoPath, { appDir: "", command: null })).toEqual({
      appDir: "",
      command: null,
      reason: "",
    });
  });

  it("rejects folders outside the repository and unreadable commands", () => {
    for (const raw of [
      null,
      "apps/site",
      { appDir: "../elsewhere", command: null },
      { appDir: "missing", command: null },
      { appDir: ".git", command: null },
      { appDir: 7, command: null },
      { appDir: "apps/site", command: "line one\nline two" },
      { appDir: "apps/site", command: "x".repeat(401) },
      { appDir: "apps/site", command: 42 },
    ]) {
      expect(autoconfig.validateProposal(repoPath, raw), JSON.stringify(raw)).toBeNull();
    }
  });
});

describe("automatic preview setup", () => {
  it("stores a working proposal, marks it as automatic and records the cost", async () => {
    const deps = dependencies({
      appDir: "apps/other",
      command: "PORT={port} pnpm --filter other run dev",
      reason: "The site is the other package.",
    });

    await expect(autoconfig.runPreviewAutoconfig(failure, deps)).resolves.toBe("applied");

    expect(deps.startAndWaitUntilReady).toHaveBeenCalledWith({
      workspaceId: WORKSPACE_ID,
      repoPath,
      settings: { devCommand: "PORT={port} pnpm --filter other run dev", appDir: "apps/other" },
      githubBindingGeneration: 1,
    });
    expect(await projectSettings()).toEqual({
      preview_dev_command: "PORT={port} pnpm --filter other run dev",
      app_dir: "apps/other",
      preview_config_source: "agent",
    });
    expect(await sqlGet("SELECT project_id, user_id, cost_usd, num_turns FROM agent_runs")).toEqual(
      { project_id: "p1", user_id: "admin1", cost_usd: "0.12", num_turns: 6 },
    );
  });

  it("does not pin the folder that detection already finds", async () => {
    const deps = dependencies({
      appDir: "apps/site",
      command: "BASE_PATH=/ pnpm --filter site run dev",
      reason: "The config requires BASE_PATH.",
    });

    await expect(autoconfig.runPreviewAutoconfig(failure, deps)).resolves.toBe("applied");
    expect(await projectSettings()).toMatchObject({ app_dir: null });
  });

  it("analyses one repository state only once", async () => {
    const deps = dependencies({ appDir: "apps/other", command: null, reason: "" }, false);

    await expect(autoconfig.runPreviewAutoconfig(failure, deps)).resolves.toBe("reverted");
    await expect(autoconfig.runPreviewAutoconfig(failure, deps)).resolves.toBe("already-tried");
    expect(deps.propose).toHaveBeenCalledOnce();
    expect(await sqlAll("SELECT id FROM agent_runs")).toHaveLength(1);
  });

  it("restores the previous settings when the proposal does not start either", async () => {
    const deps = dependencies(
      { appDir: "apps/other", command: "pnpm --filter other run dev", reason: "" },
      false,
    );

    await expect(autoconfig.runPreviewAutoconfig(failure, deps)).resolves.toBe("reverted");
    expect(await projectSettings()).toEqual({
      preview_dev_command: null,
      app_dir: null,
      preview_config_source: null,
    });
    const { getPreviewStatus } = await import("./preview-status.js");
    expect(getPreviewStatus(WORKSPACE_ID)).toMatchObject({ stage: "error" });
  });

  it("does not restart the preview for a proposal that changes nothing", async () => {
    const deps = dependencies({ appDir: "apps/site", command: null, reason: "" });

    await expect(autoconfig.runPreviewAutoconfig(failure, deps)).resolves.toBe("unchanged");
    expect(deps.startAndWaitUntilReady).not.toHaveBeenCalled();
  });

  it("leaves a command that an admin wrote alone", async () => {
    await sqlRun("UPDATE projects SET preview_dev_command = 'pnpm dev' WHERE id = 'p1'");
    const deps = dependencies({ appDir: "apps/other", command: null, reason: "" });

    await expect(autoconfig.runPreviewAutoconfig(failure, deps)).resolves.toBe("not-applicable");
    expect(deps.propose).not.toHaveBeenCalled();
  });

  it("reconsiders settings that an earlier automatic run wrote", async () => {
    await sqlRun(
      `UPDATE projects SET preview_dev_command = 'pnpm broken', preview_config_source = 'agent'
       WHERE id = 'p1'`,
    );
    const deps = dependencies({ appDir: "apps/site", command: null, reason: "" });

    await expect(autoconfig.runPreviewAutoconfig(failure, deps)).resolves.toBe("applied");
    expect(await projectSettings()).toMatchObject({
      preview_dev_command: null,
      preview_config_source: "agent",
    });
  });

  it("spends nothing once the member is over their limit", async () => {
    await sqlRun(`INSERT INTO usage_limits (scope, target, hard_usd) VALUES ('user', 'admin1', 1)`);
    await sqlRun(
      `INSERT INTO agent_runs (id, project_id, user_id, cost_usd) VALUES ('r0', 'p1', 'admin1', '5')`,
    );
    const deps = dependencies({ appDir: "apps/other", command: null, reason: "" });

    await expect(autoconfig.runPreviewAutoconfig(failure, deps)).resolves.toBe("over-budget");
    expect(deps.propose).not.toHaveBeenCalled();
  });

  it("ignores failures that do not belong to a project member's draft", async () => {
    const deps = dependencies({ appDir: "apps/other", command: null, reason: "" });

    await expect(
      autoconfig.runPreviewAutoconfig({ ...failure, workspaceId: "p1" }, deps),
    ).resolves.toBe("not-applicable");
    await expect(
      autoconfig.runPreviewAutoconfig({ ...failure, workspaceId: "p1.stranger" }, deps),
    ).resolves.toBe("not-applicable");
    await expect(
      autoconfig.runPreviewAutoconfig({ ...failure, workspaceId: "gone.admin1" }, deps),
    ).resolves.toBe("not-applicable");
    expect(deps.propose).not.toHaveBeenCalled();
  });
});
