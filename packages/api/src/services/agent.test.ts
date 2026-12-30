import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  releaseProjectWriter: vi.fn(),
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: mocks.query,
}));

vi.mock("./agent-diagnostics-tools.js", () => ({
  buildAgentDiagnosticsMcpServer: vi.fn(() => ({})),
}));

vi.mock("./agent-execution-tools.js", () => ({
  AGENT_BASH_TOOL_ALIAS: "mcp__quillra-execution__bash",
  buildAgentExecutionMcpServer: vi.fn(() => ({})),
}));

vi.mock("./instance-settings.js", () => ({
  getInstanceSetting: vi.fn(async (key: string) =>
    key === "ANTHROPIC_API_KEY" ? "test-anthropic-key" : null,
  ),
}));

vi.mock("./project-workspace-lifecycle.js", () => ({
  registerProjectWriter: vi.fn(() => mocks.releaseProjectWriter),
}));

vi.mock("./role-prompts.js", () => ({
  getRolePrompt: vi.fn(async () => ""),
}));

import { type AgentRunUsage, type ProjectAgentParams, runProjectAgent } from "./agent.js";

const tempDirectories: string[] = [];

function asyncMessages(messages: unknown[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const message of messages) yield message;
    },
  };
}

function successResult(modelUsage: Record<string, unknown> = {}) {
  return {
    type: "result",
    subtype: "success",
    session_id: "session-success",
    result: "Done",
    total_cost_usd: 0.12,
    num_turns: 2,
    modelUsage,
  };
}

function errorResult(modelUsage: Record<string, unknown> = {}) {
  return {
    type: "result",
    subtype: "error_during_execution",
    session_id: "session-error",
    errors: ["The model request failed"],
    total_cost_usd: 0.08,
    num_turns: 1,
    modelUsage,
  };
}

function projectParams(
  cwd: string,
  onResult: (usage: AgentRunUsage) => void = vi.fn(),
): ProjectAgentParams {
  return {
    cwd,
    prompt: "Change the headline",
    role: "admin",
    projectId: "project-private-id",
    workspaceId: "project-private-id",
    githubBindingGeneration: 1,
    userId: "user-private-id",
    authorizationEpoch: 0,
    onResult,
  };
}

async function collectAgentEvents(params: ProjectAgentParams) {
  const events: Array<Record<string, unknown>> = [];
  for await (const event of runProjectAgent(params)) events.push(event);
  return events;
}

beforeEach(() => {
  mocks.query.mockReset();
  mocks.releaseProjectWriter.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("runProjectAgent Claude SDK options", () => {
  it("uses a cacheable system prompt and persists sessions on the API data volume", async () => {
    const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "quillra-agent-data-"));
    tempDirectories.push(dataDirectory);
    const workspace = path.join(dataDirectory, "workspaces", "project-private-id", "repo");
    vi.stubEnv("QUILLRA_DATA_DIR", dataDirectory);
    vi.stubEnv("E2B_API_KEY", "control-plane-secret");
    mocks.query.mockReturnValue(asyncMessages([successResult()]));

    await collectAgentEvents(projectParams(workspace));

    expect(mocks.query).toHaveBeenCalledTimes(1);
    const request = mocks.query.mock.calls[0]?.[0] as {
      options: {
        env: Record<string, string | undefined>;
        persistSession: boolean;
        systemPrompt: {
          append: string;
          excludeDynamicSections: boolean;
          preset: string;
          type: string;
        };
      };
    };
    const expectedConfigDirectory = path.join(dataDirectory, "claude-agent");

    expect(request.options.systemPrompt).toMatchObject({
      type: "preset",
      preset: "claude_code",
      excludeDynamicSections: true,
    });
    expect(request.options.persistSession).toBe(true);
    expect(request.options.env.CLAUDE_CONFIG_DIR).toBe(expectedConfigDirectory);
    expect(request.options.env.ANTHROPIC_API_KEY).toBe("test-anthropic-key");
    expect(request.options.env.E2B_API_KEY).toBeUndefined();
    expect(fs.statSync(expectedConfigDirectory).mode & 0o777).toBe(0o700);

    const systemPrompt = JSON.stringify(request.options.systemPrompt);
    expect(systemPrompt).not.toContain("control-plane-secret");
    expect(systemPrompt).not.toContain("project-private-id");
    expect(systemPrompt).not.toContain("user-private-id");
    expect(systemPrompt).not.toContain(workspace);
  });

  it("gates every tool call with a hook and never runs in a bypass mode", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "quillra-agent-gate-"));
    tempDirectories.push(workspace);
    vi.stubEnv("QUILLRA_DATA_DIR", fs.mkdtempSync(path.join(os.tmpdir(), "quillra-agent-data-")));
    mocks.query.mockReturnValue(asyncMessages([successResult()]));

    await collectAgentEvents({ ...projectParams(workspace), role: "client" });

    const request = mocks.query.mock.calls[0]?.[0] as {
      options: {
        permissionMode?: string;
        allowDangerouslySkipPermissions?: boolean;
        canUseTool?: unknown;
        toolAliases?: Record<string, string>;
        tools?: string[];
        hooks?: {
          PreToolUse?: Array<{
            matcher?: string;
            onFailure?: string;
            hooks: Array<
              (
                input: Record<string, unknown>,
                toolUseID: string,
                options: { signal: AbortSignal },
              ) => Promise<unknown>
            >;
          }>;
        };
      };
    };
    expect(request.options.permissionMode).toBe("default");
    expect(request.options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(request.options.canUseTool).toBeTypeOf("function");
    // A client gets no Bash alias and no local shell tool.
    expect(request.options.toolAliases).toEqual({});
    expect(request.options.tools).not.toContain("Bash");

    const gates = request.options.hooks?.PreToolUse ?? [];
    expect(gates).toHaveLength(1);
    expect(gates[0]?.matcher).toBeUndefined();
    expect(gates[0]?.onFailure).toBe("block");
    const gate = gates[0]?.hooks[0];
    if (!gate) throw new Error("gate hook missing");
    const call = (toolName: string, toolInput: unknown) =>
      gate({ hook_event_name: "PreToolUse", tool_name: toolName, tool_input: toolInput }, "t1", {
        signal: new AbortController().signal,
      });

    // The client role's rules are what the live session enforces.
    await expect(call("Write", { file_path: "src/pages/home.tsx" })).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: "allow" },
    });
    for (const [toolName, toolInput] of [
      ["Write", { file_path: "package.json" }],
      ["Read", { file_path: "/proc/self/environ" }],
      ["Bash", { command: "env" }],
      ["mcp__quillra-execution__bash", { command: "env" }],
    ] as const) {
      await expect(call(toolName, toolInput), toolName).resolves.toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
    }
  });

  it("reports billed usage for both successful and failed terminal results", async () => {
    const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "quillra-agent-usage-"));
    tempDirectories.push(dataDirectory);
    vi.stubEnv("QUILLRA_DATA_DIR", dataDirectory);
    const modelUsage = {
      "claude-sonnet-test": {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadInputTokens: 75,
        cacheCreationInputTokens: 10,
      },
    };
    const successUsage = vi.fn();
    const errorUsage = vi.fn();

    mocks.query.mockReturnValueOnce(asyncMessages([successResult(modelUsage)]));
    const successEvents = await collectAgentEvents(
      projectParams(path.join(dataDirectory, "success-repo"), successUsage),
    );
    mocks.query.mockReturnValueOnce(asyncMessages([errorResult(modelUsage)]));
    const errorEvents = await collectAgentEvents(
      projectParams(path.join(dataDirectory, "error-repo"), errorUsage),
    );

    expect(successUsage).toHaveBeenCalledOnce();
    expect(successUsage).toHaveBeenCalledWith({
      totalCostUsd: 0.12,
      numTurns: 2,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 75,
      cacheCreationTokens: 10,
      modelUsage,
    });
    expect(errorUsage).toHaveBeenCalledOnce();
    expect(errorUsage).toHaveBeenCalledWith({
      totalCostUsd: 0.08,
      numTurns: 1,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 75,
      cacheCreationTokens: 10,
      modelUsage,
    });
    expect(successEvents).toEqual([{ type: "done", result: "Done", costUsd: 0.12 }]);
    expect(errorEvents).toEqual([
      {
        type: "error",
        message: "The model request failed",
        errors: ["The model request failed"],
      },
    ]);
  });
});
