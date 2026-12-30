/**
 * Role-based tool permissions for the Claude Agent SDK, factored out
 * of agent.ts so the per-role allowlist is the only thing in this file.
 * The SDK's `canUseTool` option calls the returned callback for every
 * tool use, we decide allow/deny based on (project role, migration
 * mode, tool name, tool input).
 *
 * Every SDK file tool is confined to the project root first. Migration mode
 * then short-circuits the role-specific rules because it has to delete old
 * lockfiles, rewrite package.json, and run arbitrary project commands.
 *
 * Roles (defined in db/app-schema.ts):
 *  - admin, full control inside the project workspace
 *  - editor, read the workspace; write anything outside the fixed
 *              project setup; use the diagnostics MCP server; no shell
 *  - client, non-technical end user: read the workspace; write site
 *              files (content, images, pages, components, styles)
 *              inside the site's source directories and outside the
 *              fixed project setup; use the diagnostics MCP server so
 *              the agent can repair what it broke; no shell
 *
 * The fixed project setup is everything that decides how the site is
 * built, deployed and served: the CI and deployment pipeline, dependency
 * manifests and lockfiles, tool and framework configuration, hidden
 * files, shell scripts and server-side code. Editors and clients cannot
 * change it, and the denial message tells the agent to say so.
 *
 * Anything else is denied. That includes any tool the SDK adds in
 * future that we haven't explicitly thought about, fail closed.
 */
import fs from "node:fs";
import path from "node:path";
import type { HookCallbackMatcher, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import type { ProjectRole } from "../db/app-schema.js";

const FILE_TOOLS = new Set(["Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep"]);
const EXECUTION_BASH_TOOL = "mcp__quillra-execution__bash";
const PROMOTE_ATTACHMENT_TOOL = "mcp__quillra-execution__promote_attachment";

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..");
}

function requestedFilePath(toolName: string, input: Record<string, unknown>): string | null {
  if (toolName === "NotebookEdit") {
    return String(input.notebook_path ?? input.file_path ?? input.path ?? "").trim() || null;
  }
  return String(input.file_path ?? input.path ?? "").trim() || null;
}

function hasEscapingGlobPattern(toolName: string, input: Record<string, unknown>): boolean {
  if (toolName !== "Glob") return false;
  const pattern = String(input.pattern ?? "").replace(/\\/g, "/");
  return (
    pattern.includes("\0") ||
    pattern.includes("..") ||
    pattern.startsWith("~") ||
    pattern.startsWith("/") ||
    /^[A-Za-z]:\//.test(pattern)
  );
}

/**
 * Resolve a requested file path to its canonical workspace-relative target.
 * Walking each path component lets us reject both existing and dangling
 * symlinks that point outside the workspace. It also gives role checks the
 * resolved target, so `content/../package.json` and an in-workspace symlink to
 * `package.json` cannot masquerade as client-editable content.
 */
function canonicalWorkspacePath(workspaceRoot: string, requested: string): string | null {
  const rootAbsolute = path.resolve(workspaceRoot);
  const candidate = path.resolve(rootAbsolute, requested);
  if (!isInside(rootAbsolute, candidate)) return null;

  try {
    const rootReal = fs.realpathSync.native(rootAbsolute);
    const relative = path.relative(rootAbsolute, candidate);
    let current = rootReal;
    let pending = relative === "" ? [] : relative.split(path.sep);
    let followedSymlinks = 0;

    while (pending.length > 0) {
      const segment = pending.shift();
      if (!segment) continue;
      const next = path.resolve(current, segment);
      if (!isInside(rootReal, next)) return null;

      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(next);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
        const missingTarget = path.resolve(next, ...pending);
        if (!isInside(rootReal, missingTarget)) return null;
        return path.relative(rootReal, missingTarget).replace(/\\/g, "/");
      }

      if (!stat.isSymbolicLink()) {
        current = next;
        continue;
      }

      followedSymlinks += 1;
      if (followedSymlinks > 40) return null;
      const target = path.resolve(path.dirname(next), fs.readlinkSync(next));
      if (!isInside(rootReal, target)) return null;
      const targetRelative = path.relative(rootReal, target);
      pending = [...(targetRelative === "" ? [] : targetRelative.split(path.sep)), ...pending];
      current = rootReal;
    }

    return path.relative(rootReal, current).replace(/\\/g, "/");
  } catch {
    return null;
  }
}

function literalGlobPrefix(input: Record<string, unknown>): string | null {
  const pattern = String(input.pattern ?? "").replace(/\\/g, "/");
  const parts: string[] = [];
  for (const segment of pattern.split("/")) {
    if (!segment || /[*?[\]{}()!+@]/.test(segment)) break;
    parts.push(segment);
  }
  return parts.length > 0 ? parts.join(path.sep) : null;
}

function canonicalFileToolPath(
  toolName: string,
  input: Record<string, unknown>,
  workspaceRoot: string,
): string | null | undefined {
  if (hasEscapingGlobPattern(toolName, input)) return undefined;

  const requested = requestedFilePath(toolName, input);
  if (requested) return canonicalWorkspacePath(workspaceRoot, requested) ?? undefined;
  if (toolName === "Glob") {
    const prefix = literalGlobPrefix(input);
    if (prefix && canonicalWorkspacePath(workspaceRoot, prefix) === null) return undefined;
    return null;
  }
  if (toolName === "Grep") return null;
  return undefined;
}

export type FixedSetupArea = "hidden" | "pipeline" | "dependencies" | "configuration" | "server";

const PIPELINE_FILES =
  /^(dockerfile(\..+)?|(docker-)?compose(\..+)?\.ya?ml|caddyfile|procfile|makefile|jenkinsfile|railway\.(json|toml)|vercel\.json|netlify\.toml|wrangler\.(toml|jsonc?)|fly\.toml|render\.ya?ml|app\.ya?ml|firebase\.json|nixpacks\.toml|azure-pipelines\.ya?ml|bitbucket-pipelines\.ya?ml|cloudbuild\.ya?ml)$/;
const SHELL_SCRIPT = /\.(sh|bash|zsh|fish|ps1|bat|cmd)$/;
const DEPENDENCY_FILES =
  /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|deno\.jsonc?|deno\.lock)$/;
const CONFIGURATION_FILES =
  /(\.config\.[a-z]+$)|^((ts|js)config(\..+)?\.json|biome\.jsonc?|turbo\.json|nx\.json|lerna\.json|components\.json|gatsby-(config|node|ssr|browser)\.[a-z]+)$/;
const SERVER_FILES =
  /(\.server\.[a-z]+$)|^(\+server\.[a-z]+|middleware\.[a-z]+|proxy\.(ts|js|mjs)|route\.(ts|js|mjs|tsx|jsx)|instrumentation(-client)?\.[a-z]+)$/;
const SERVER_DIRECTORIES =
  /^(api|server|backend|functions|lambdas?|edge-functions|netlify|supabase|prisma|drizzle|migrations|ci|deploy|infra|docker|k8s|terraform|workers?)$|-(server|api|backend|worker)$/;
const TOOLING_DIRECTORIES = /^(scripts|bin)$/;
const SITE_SOURCE_DIRECTORIES =
  /^(src|app|pages|components|layouts|styles|content|data|public|static|assets|docs|blog|i18n|locales|_includes|_layouts|_data)$/;

/**
 * Which part of the fixed project setup a workspace-relative path belongs
 * to, or null when the path is ordinary site material. The check is on the
 * canonical path, so a symlink cannot disguise a fixed file.
 */
export function fixedSetupArea(filePath: string): FixedSetupArea | null {
  const segments = filePath
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .toLowerCase()
    .split("/")
    .filter(Boolean);
  const name = segments.at(-1) ?? "";
  const directories = segments.slice(0, -1);

  if (segments.some((segment) => segment.startsWith("."))) return "hidden";
  if (PIPELINE_FILES.test(name) || SHELL_SCRIPT.test(name)) return "pipeline";
  if (DEPENDENCY_FILES.test(name) || directories.includes("node_modules")) return "dependencies";
  if (CONFIGURATION_FILES.test(name)) return "configuration";
  if (SERVER_FILES.test(name)) return "server";
  if (directories.some((directory) => SERVER_DIRECTORIES.test(directory))) return "server";
  // `scripts/` and `bin/` hold build tooling at the top of a project or
  // package, but browser scripts when they sit inside the site's source.
  const firstTooling = directories.findIndex((directory) => TOOLING_DIRECTORIES.test(directory));
  if (
    firstTooling !== -1 &&
    !directories.slice(0, firstTooling).some((directory) => SITE_SOURCE_DIRECTORIES.test(directory))
  ) {
    return "pipeline";
  }
  return null;
}

const FIXED_SETUP_LABELS: Record<FixedSetupArea, string> = {
  hidden: "a hidden project settings file",
  pipeline: "part of the build and deployment pipeline",
  dependencies: "part of the installed packages",
  configuration: "a project configuration file",
  server: "server-side code",
};

/** Denial text for the agent. It doubles as the instruction for what to tell the user. */
export function fixedSetupMessage(area: FixedSetupArea): string {
  return [
    `This is ${FIXED_SETUP_LABELS[area]}, which belongs to the project's fixed setup.`,
    "The setup is fixed by design and cannot be changed in this editor.",
    "Do not look for another way to make this change.",
    "Tell the user in plain words that this part of their site is fixed by design and cannot be edited here, then offer what you can change instead.",
  ].join(" ");
}

const SHELL_DENIED_MESSAGE = [
  "Running commands is not available in this editor.",
  "Installing packages and changing how the site is built are part of the project's fixed setup.",
  "Tell the user in plain words that this is fixed by design and cannot be changed here, then offer what you can do with what the site already has.",
].join(" ");

const CLIENT_CONTENT_EXTENSIONS = /\.(md|markdown|mdx|txt|json|ya?ml|html?|csv)$/i;
const CLIENT_MEDIA_EXTENSIONS =
  /\.(jpe?g|png|gif|webp|svg|avif|ico|woff2?|ttf|otf|pdf|mp4|webm|mp3)$/i;
const CLIENT_SOURCE_EXTENSIONS = /\.(tsx?|jsx?|mjs|astro|vue|svelte|css|scss|sass|less|styl)$/i;

function isInSiteSource(filePath: string): boolean {
  const segments = filePath.replace(/\\/g, "/").toLowerCase().split("/");
  const name = segments.at(-1) ?? "";
  if (name === "index.html") return true;
  return segments.slice(0, -1).some((directory) => SITE_SOURCE_DIRECTORIES.test(directory));
}

/** True when a client may write this path: site material, outside the fixed setup. */
export function isClientWritablePath(filePath: string): boolean {
  if (fixedSetupArea(filePath) !== null) return false;
  if (!isInSiteSource(filePath)) return false;
  return (
    CLIENT_CONTENT_EXTENSIONS.test(filePath) ||
    CLIENT_MEDIA_EXTENSIONS.test(filePath) ||
    CLIENT_SOURCE_EXTENSIONS.test(filePath)
  );
}

/**
 * Files a client uploads are stored as content or media only. Code reaches
 * the project through the agent's own edits, never as an uploaded file.
 */
export function isClientUploadDestination(filePath: string): boolean {
  return (
    isClientWritablePath(filePath) &&
    (CLIENT_CONTENT_EXTENSIONS.test(filePath) || CLIENT_MEDIA_EXTENSIONS.test(filePath))
  );
}

/**
 * Git metadata is control-plane state, not project content. Letting an agent
 * edit `.git/config`, hooks, attributes, or refs would turn a later trusted
 * publish/fetch into a code-execution primitive inside the Quillra container.
 * This boundary applies even to admins and migration runs.
 */
function isGitMetadataPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\/+/, "");
  return normalized === ".git" || normalized.startsWith(".git/");
}

export function buildCanUseTool(
  role: ProjectRole,
  opts: { workspaceRoot: string; migrationMode?: boolean },
) {
  return async (
    toolName: string,
    input: Record<string, unknown>,
    callOpts: {
      toolUseID: string;
      signal: AbortSignal;
    },
  ): Promise<PermissionResult> => {
    const id = callOpts.toolUseID;
    const canonicalFilePath = FILE_TOOLS.has(toolName)
      ? canonicalFileToolPath(toolName, input, opts.workspaceRoot)
      : null;

    if (FILE_TOOLS.has(toolName) && canonicalFilePath === undefined) {
      return {
        behavior: "deny",
        message: "File tools are limited to this project workspace.",
        toolUseID: id,
      };
    }

    if (
      FILE_TOOLS.has(toolName) &&
      typeof canonicalFilePath === "string" &&
      isGitMetadataPath(canonicalFilePath)
    ) {
      return {
        behavior: "deny",
        message: "Git metadata is managed by Quillra.",
        toolUseID: id,
      };
    }

    // Migration mode needs broad file writes and remote shell execution, but
    // still fails closed for every unknown/built-in tool. Bash is an alias for
    // the project-scoped E2B MCP tool, never the SDK's local shell.
    if (opts.migrationMode) {
      if (
        FILE_TOOLS.has(toolName) ||
        toolName === EXECUTION_BASH_TOOL ||
        toolName === PROMOTE_ATTACHMENT_TOOL ||
        toolName.startsWith("mcp__quillra-diagnostics__")
      ) {
        return { behavior: "allow", toolUseID: id };
      }
      return { behavior: "deny", message: "Tool not allowed for migration.", toolUseID: id };
    }

    if (role === "admin") {
      if (
        FILE_TOOLS.has(toolName) ||
        toolName === EXECUTION_BASH_TOOL ||
        toolName === PROMOTE_ATTACHMENT_TOOL ||
        toolName.startsWith("mcp__quillra-diagnostics__")
      ) {
        return { behavior: "allow", toolUseID: id };
      }
      return { behavior: "deny", message: "Tool not allowed for admins.", toolUseID: id };
    }

    if (role === "editor" || role === "client") {
      // In-process diagnostic MCP tools (preview status, logs, restart). The
      // agent needs them to notice and repair a page it has just broken.
      if (toolName.startsWith("mcp__quillra-diagnostics__")) {
        return { behavior: "allow", toolUseID: id };
      }
      if (toolName === PROMOTE_ATTACHMENT_TOOL) {
        return { behavior: "allow", toolUseID: id };
      }
      if (toolName === "Read" || toolName === "Glob" || toolName === "Grep") {
        return { behavior: "allow", toolUseID: id };
      }
      if (toolName === "Write" || toolName === "Edit" || toolName === "NotebookEdit") {
        const fp = canonicalFilePath ?? "";
        const fixedArea = fixedSetupArea(fp);
        if (fixedArea) {
          return { behavior: "deny", message: fixedSetupMessage(fixedArea), toolUseID: id };
        }
        // Editors may write anything else. Clients are additionally held to
        // site files inside the site's source directories.
        if (role === "client" && !isClientWritablePath(fp)) {
          return {
            behavior: "deny",
            message:
              "Clients can change site files only: content, images, pages, components and styles inside the site's source folders. This file is outside that. Tell the user in plain words that this part cannot be edited here.",
            toolUseID: id,
          };
        }
        return { behavior: "allow", toolUseID: id };
      }
      if (toolName === "Bash" || toolName === EXECUTION_BASH_TOOL) {
        return { behavior: "deny", message: SHELL_DENIED_MESSAGE, toolUseID: id };
      }
      return {
        behavior: "deny",
        message:
          role === "editor" ? "Tool not allowed for editors." : "Tool not allowed for clients.",
        toolUseID: id,
      };
    }

    return { behavior: "deny", message: "Unknown role.", toolUseID: id };
  };
}

/**
 * The merge-conflict agent is narrower than every interactive role: it may
 * only read or rewrite the exact conflicted targets. Git staging happens in
 * trusted server code after the agent exits, so it never receives Bash.
 */
export function buildConflictResolverCanUseTool(workspaceRoot: string, conflictedFiles: string[]) {
  const allowedPaths = new Set(
    conflictedFiles
      .map((filePath) => {
        const canonical = canonicalWorkspacePath(workspaceRoot, filePath);
        const lexical = path
          .relative(path.resolve(workspaceRoot), path.resolve(workspaceRoot, filePath))
          .replace(/\\/g, "/");
        // File tools follow symlinks. A conflicted symlink must not turn an
        // otherwise exact allowlist entry into permission to edit its target.
        return canonical === lexical ? canonical : null;
      })
      .filter((filePath): filePath is string => filePath !== null),
  );

  return async (
    toolName: string,
    input: Record<string, unknown>,
    callOpts: { toolUseID: string; signal: AbortSignal },
  ): Promise<PermissionResult> => {
    const id = callOpts.toolUseID;
    if (toolName !== "Read" && toolName !== "Edit" && toolName !== "Write") {
      return {
        behavior: "deny",
        message: "The conflict resolver can only read or edit conflicted files.",
        toolUseID: id,
      };
    }

    const requested = requestedFilePath(toolName, input);
    const canonical = requested ? canonicalWorkspacePath(workspaceRoot, requested) : null;
    if (!canonical || !allowedPaths.has(canonical)) {
      return {
        behavior: "deny",
        message: "The conflict resolver can only touch the listed conflicted files.",
        toolUseID: id,
      };
    }
    return { behavior: "allow", toolUseID: id };
  };
}

/**
 * Read-only access for analysis runs that must not change the project: only
 * Read, Glob and Grep, confined to the workspace, and never Git metadata or
 * hidden files such as `.env`.
 */
export function buildReadOnlyCanUseTool(workspaceRoot: string) {
  return async (
    toolName: string,
    input: Record<string, unknown>,
    callOpts: { toolUseID: string; signal: AbortSignal },
  ): Promise<PermissionResult> => {
    const id = callOpts.toolUseID;
    if (toolName !== "Read" && toolName !== "Glob" && toolName !== "Grep") {
      return { behavior: "deny", message: "This run can only read files.", toolUseID: id };
    }
    const canonical = canonicalFileToolPath(toolName, input, workspaceRoot);
    if (canonical === undefined) {
      return {
        behavior: "deny",
        message: "File tools are limited to this project workspace.",
        toolUseID: id,
      };
    }
    if (
      typeof canonical === "string" &&
      (isGitMetadataPath(canonical) || fixedSetupArea(canonical) === "hidden")
    ) {
      return { behavior: "deny", message: "This file is not readable here.", toolUseID: id };
    }
    return { behavior: "allow", toolUseID: id };
  };
}

type ToolDecision = (
  toolName: string,
  input: Record<string, unknown>,
  callOpts: { toolUseID: string; signal: AbortSignal },
) => Promise<PermissionResult>;

/**
 * Gate every tool call with a PreToolUse hook.
 *
 * `canUseTool` alone is not a boundary: the SDK consults it only when a call
 * would otherwise prompt, and never in a permission mode that approves calls
 * on its own. A PreToolUse hook runs before every tool call in every mode, so
 * the role rules are enforced there. The hook answers every call with an
 * explicit allow or deny, and a hook that throws blocks the call.
 *
 * `aliases` mirrors the session's `toolAliases`: a call the SDK will route to
 * another tool is judged as that tool.
 */
export function buildToolGateHooks(
  decide: ToolDecision,
  aliases: Readonly<Record<string, string>> = {},
): { PreToolUse: HookCallbackMatcher[] } {
  return {
    PreToolUse: [
      {
        onFailure: "block",
        hooks: [
          async (input, toolUseID, { signal }) => {
            if (input.hook_event_name !== "PreToolUse") return {};
            const toolName = aliases[input.tool_name] ?? input.tool_name;
            const toolInput =
              input.tool_input !== null && typeof input.tool_input === "object"
                ? (input.tool_input as Record<string, unknown>)
                : {};
            const result = await decide(toolName, toolInput, {
              toolUseID: input.tool_use_id ?? toolUseID ?? "",
              signal,
            });
            if (result.behavior === "allow") {
              return {
                hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
              };
            }
            console.info(`[agent-permissions] denied ${input.tool_name}: ${result.message}`);
            return {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: result.message,
              },
            };
          },
        ],
      },
    ],
  };
}
