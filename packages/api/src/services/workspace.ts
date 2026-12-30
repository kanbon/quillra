import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { simpleGit } from "simple-git";
import { projectSandboxes, projects } from "../db/app-schema.js";
import { db } from "../db/index.js";
import { ensureProjectDirectory, ensureProjectGitExclude } from "../lib/project-files.js";
import { selectApp } from "./app-detection.js";
import { createSafeChildEnv } from "./child-process-env.js";
import { dependencyInstallFingerprint } from "./dependency-fingerprint.js";
import {
  parseProjectDevEngineEntries,
  projectDevEngineFailureIsBlocking,
  validateProjectDevEngineVersionRange,
} from "./dev-engines.js";
import type { E2BCommandResult } from "./e2b-adapter.js";
import {
  E2B_PREVIEW_TARGET_MAX_PORT,
  E2B_PREVIEW_TARGET_MIN_PORT,
  isE2BPreviewRelayUnavailable,
} from "./e2b-preview-relay.js";
import {
  type E2BPreviewMonitorFailure,
  type E2BProjectFence,
  E2BProjectFenceError,
  getDefaultE2BRuntime,
} from "./e2b-runtime.js";
import { detectFromManifest, getFrameworkById } from "./framework-registry.js";
import {
  type GitCommitIdentity,
  gitIdentityConfig,
  sanitizeProjectGitConfig,
} from "./git-config-sanitizer.js";
import type { GithubContentsPermission } from "./github-app.js";
import { requireGithubAppBotIdentity } from "./github-app.js";
import {
  isMemberWorkspaceOf,
  memberWorkspaceId,
  parseWorkspaceId,
  workspaceProjectId,
} from "./member-workspace.js";
import {
  issuePreviewCapability,
  issuePreviewHandoff,
  revokePreviewCapability,
} from "./preview-capability.js";
import {
  buildHostPreviewUrl,
  getPreviewOriginConfig,
  previewHostAuthorityForProject,
  previewHostnameForProject,
} from "./preview-origin.js";
import {
  deactivatePreviewPort,
  getPortByProject,
  getPreviewStatus,
  markPreviewPortActive,
  registerPreviewPort,
  setPreviewStatus,
  unregisterPreviewPort,
} from "./preview-status.js";
import {
  previewUpstreamUrl,
  registerPreviewUpstream,
  unregisterPreviewUpstream,
} from "./preview-upstream.js";
import {
  assertProjectGithubBinding,
  type ProjectGithubBindingSnapshot,
  resolveProjectGitToken,
} from "./project-github-token.js";
import { type ProjectPackageJson, readProjectPackageJson } from "./project-manifest.js";
import {
  beginProjectWriterReset,
  blockProjectWritersForDeletion,
  cancelAndWaitForProjectWriters,
  endProjectWriterReset,
  unblockProjectWritersAfterFailedDeletion,
} from "./project-workspace-lifecycle.js";

const previewProcesses = new Map<
  string,
  { launchToken: symbol; pid: number; port: number; githubBindingGeneration: number }
>();
const activePreviewLaunches = new Map<string, symbol>();
const lastPreviewExits = new Map<
  string,
  { launchToken: symbol; pid: number | null; exitCode: number | null }
>();
type PreviewStartResult = { port: number; label: string };
const previewStartQueues = new Map<string, Promise<PreviewStartResult>>();
const previewReservationQueues = new Map<string, Promise<void>>();
const previewTerminationQueues = new Map<string, Promise<void>>();
const resettingProjects = new Map<string, number>();
const deletingProjects = new Set<string>();
const deletedWorkspaceCleanupJobs = new Map<
  string,
  {
    attempt: number;
    completion: Promise<void>;
    options: DeletedWorkspaceCleanupOptions;
    resolve: () => void;
  }
>();
const DELETED_WORKSPACE_RETRY_DELAYS_MS = [250, 1_000, 5_000, 30_000, 60_000] as const;

export type DeletedWorkspaceCleanupOptions = {
  retryDelaysMs?: readonly number[];
  writerTimeoutMs?: number;
};

/**
 * Bounded ring buffer of the last ~200 log lines per running dev server
 * so the debug modal can show the bounded output captured when the remote
 * preview process exits.
 * Wiped whenever the dev server restarts.
 */
const MAX_LOG_LINES = 200;
const previewLogs = new Map<
  string,
  Array<{ t: number; stream: "stdout" | "stderr"; line: string }>
>();

function appendLog(projectId: string, stream: "stdout" | "stderr", chunk: string) {
  const buf = previewLogs.get(projectId) ?? [];
  for (const raw of chunk.split(/\r?\n/)) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escape codes from preview process output
    const line = raw.replace(/\u001b\[[0-9;]*m/g, "");
    if (!line) continue;
    buf.push({ t: Date.now(), stream, line });
  }
  while (buf.length > MAX_LOG_LINES) buf.shift();
  previewLogs.set(projectId, buf);
}

export function getPreviewLogs(projectId: string) {
  return previewLogs.get(projectId) ?? [];
}

export function clearPreviewLogs(projectId: string) {
  previewLogs.delete(projectId);
}

export function workspaceRoot(): string {
  const dir = process.env.WORKSPACE_DIR ?? path.join(process.cwd(), "data", "workspaces");
  fs.mkdirSync(dir, { recursive: true });
  return fs.realpathSync.native(path.resolve(dir));
}

/**
 * Throughout this module a `projectId` parameter is a workspace id (see
 * services/member-workspace.ts): `<projectId>.<userId>` names one member's
 * private draft, and a bare project id names the project as a whole. Locks,
 * previews, sandboxes and paths are keyed by the workspace id. Database rows,
 * GitHub tokens and the deletion marker belong to the project.
 *
 * On disk a project owns one directory, and each draft lives below it:
 *   <workspaces>/<projectId>/members/<userId>/repo
 * Removing the project directory therefore removes every draft.
 */
const MEMBER_WORKSPACES_DIR = "members";

function projectWorkspacePath(workspaceId: string): string {
  let parsed: ReturnType<typeof parseWorkspaceId>;
  try {
    parsed = parseWorkspaceId(workspaceId);
  } catch {
    throw new Error("Invalid project workspace path");
  }
  const { projectId, userId } = parsed;
  const root = path.resolve(workspaceRoot());
  const projectDir = path.resolve(root, projectId);
  if (projectDir === root || path.dirname(projectDir) !== root) {
    throw new Error("Invalid project workspace path");
  }
  if (userId === null) return projectDir;
  const membersDir = path.join(projectDir, MEMBER_WORKSPACES_DIR);
  const memberDir = path.resolve(membersDir, userId);
  if (path.dirname(memberDir) !== membersDir) {
    throw new Error("Invalid member workspace path");
  }
  return memberDir;
}

/**
 * Every draft workspace known for a project: directories on disk, previews
 * and queued work in this process, and sandbox rows. Project deletion and
 * repository rebinding use it to reach all members' drafts.
 */
async function memberWorkspaceIdsForProject(projectId: string): Promise<string[]> {
  const ids = new Set<string>(memberWorkspaceIdsInMemory(projectId));
  const membersDir = path.join(projectWorkspacePath(projectId), MEMBER_WORKSPACES_DIR);
  try {
    for (const entry of fs.readdirSync(membersDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        ids.add(memberWorkspaceId(projectId, entry.name));
      } catch {
        // Not a member directory Quillra created; the project-level cleanup
        // removes it together with the project directory.
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    const sandboxes = await db
      .select({ workspaceId: projectSandboxes.workspaceId })
      .from(projectSandboxes)
      .where(eq(projectSandboxes.projectId, projectId));
    for (const { workspaceId } of sandboxes) {
      if (isMemberWorkspaceOf(workspaceId, projectId)) ids.add(workspaceId);
    }
  } catch (error) {
    console.warn(`[workspace] could not list sandboxes for ${projectId}:`, error);
  }
  return [...ids];
}

function memberWorkspaceIdsInMemory(projectId: string): string[] {
  const ids = new Set<string>();
  for (const keys of [
    previewProcesses.keys(),
    activePreviewLaunches.keys(),
    previewStartQueues.keys(),
    previewLogs.keys(),
    repoOpQueue.keys(),
  ]) {
    for (const key of keys) {
      if (isMemberWorkspaceOf(key, projectId)) ids.add(key);
    }
  }
  return [...ids];
}

/** True when the id names a whole project, so an operation covers all its drafts. */
function isWholeProject(workspaceId: string): boolean {
  return parseWorkspaceId(workspaceId).userId === null;
}

export function projectRepoPath(projectId: string): string {
  return path.join(projectWorkspacePath(projectId), "repo");
}

async function projectFence(
  projectId: string,
  expectedBindingGeneration?: number,
): Promise<E2BProjectFence> {
  if (expectedBindingGeneration !== undefined) {
    return { projectId, githubBindingGeneration: expectedBindingGeneration };
  }
  const [row] = await db
    .select({ githubBindingGeneration: projects.githubBindingGeneration })
    .from(projects)
    .where(eq(projects.id, workspaceProjectId(projectId)))
    .limit(1);
  if (!row) throw new Error("Project not found");
  return { projectId, githubBindingGeneration: row.githubBindingGeneration };
}

async function assertCurrentProjectFence(fence: E2BProjectFence): Promise<void> {
  const current = await projectFence(fence.projectId);
  if (current.githubBindingGeneration !== fence.githubBindingGeneration) {
    throw new E2BProjectFenceError();
  }
}

function projectIsBeingDeleted(workspaceId: string): boolean {
  return deletingProjects.has(workspaceProjectId(workspaceId));
}

function projectWorkspaceBlocked(workspaceId: string): boolean {
  return (
    (resettingProjects.get(workspaceId) ?? 0) > 0 ||
    (resettingProjects.get(workspaceProjectId(workspaceId)) ?? 0) > 0 ||
    projectIsBeingDeleted(workspaceId)
  );
}

function assertProjectWorkspaceAvailable(workspaceId: string): void {
  if (projectWorkspaceBlocked(workspaceId)) {
    throw new Error(
      projectIsBeingDeleted(workspaceId)
        ? "Project is being deleted"
        : "Project workspace is being reset",
    );
  }
}

/** Folder inside the cloned repo where chat attachments live until the
 *  agent either promotes them to a real asset path or leaves them be.
 *  Path is relative to the repo root, join with projectRepoPath() to
 *  get an absolute path. */
export const QUILLRA_TEMP_DIR = ".quillra-temp";

/**
 * Make sure the `.quillra-temp/` folder is hidden from git without
 * modifying the committed `.gitignore`. We use `.git/info/exclude`
 * instead, it's a local-only ignore file that git reads alongside
 * `.gitignore` but never commits. Safe to call on every clone/refresh.
 *
 * See: https://git-scm.com/docs/gitignore#_description, "Patterns
 * which a user wants git to ignore in all situations should go into
 * a file specified by core.excludesFile (...), or for repository-
 * specific ignores into `$GIT_DIR/info/exclude`".
 */
export function ensureQuillraTempIgnored(repoPath: string): void {
  try {
    ensureProjectGitExclude(repoPath, QUILLRA_TEMP_DIR);
    // Belt-and-suspenders: also make sure the directory exists so the
    // upload handler can write to it without mkdir races.
    ensureProjectDirectory(repoPath, QUILLRA_TEMP_DIR);
  } catch (e) {
    console.warn("[workspace] failed to register .quillra-temp/ with git exclude:", e);
  }
}

const PREVIEW_PORT_SLOTS = 2_000;

function previewPortBase(): number {
  const configured = Number(process.env.PREVIEW_PORT_BASE ?? 4_321);
  return Number.isInteger(configured) &&
    configured >= E2B_PREVIEW_TARGET_MIN_PORT &&
    configured <= E2B_PREVIEW_TARGET_MAX_PORT - PREVIEW_PORT_SLOTS + 1
    ? configured
    : 4_321;
}

function previewPortOffset(projectId: string): number {
  let h = 0;
  for (let i = 0; i < projectId.length; i++) h = (h * 31 + projectId.charCodeAt(i)) >>> 0;
  return h % PREVIEW_PORT_SLOTS;
}

/**
 * Reserve a stable virtual port. The port lives inside the project's E2B
 * microVM, not in Quillra's container, so only the in-process ownership map
 * needs to be unique.
 */
async function reserveAvailablePreviewPortNow(
  projectId: string,
  _verifyExisting = false,
): Promise<number> {
  const existing = getPortByProject(projectId);
  if (existing !== undefined) {
    assertProjectWorkspaceAvailable(projectId);
    return existing;
  }

  const base = previewPortBase();
  const offset = previewPortOffset(projectId);
  for (let attempt = 0; attempt < PREVIEW_PORT_SLOTS; attempt++) {
    const port = base + ((offset + attempt) % PREVIEW_PORT_SLOTS);
    if (!registerPreviewPort(port, projectId)) continue;
    if (projectWorkspaceBlocked(projectId)) {
      unregisterPreviewPort(projectId, port);
      assertProjectWorkspaceAvailable(projectId);
    }
    return port;
  }
  throw new Error("No preview ports are available");
}

/** Serialize meta/debug/start reservations for the same project. */
export function reserveAvailablePreviewPort(
  projectId: string,
  verifyExisting = false,
): Promise<number> {
  assertProjectWorkspaceAvailable(projectId);
  const previous = previewReservationQueues.get(projectId) ?? Promise.resolve();
  const next = previous.then(
    () => {
      assertProjectWorkspaceAvailable(projectId);
      return reserveAvailablePreviewPortNow(projectId, verifyExisting);
    },
    () => {
      assertProjectWorkspaceAvailable(projectId);
      return reserveAvailablePreviewPortNow(projectId, verifyExisting);
    },
  );
  const drained = next.then(
    () => undefined,
    () => undefined,
  );
  const tracked = drained.finally(() => {
    if (previewReservationQueues.get(projectId) === tracked) {
      previewReservationQueues.delete(projectId);
    }
  });
  previewReservationQueues.set(projectId, tracked);
  return next;
}

export type PackageManagerName = "yarn" | "pnpm" | "npm";

export type PackageManagerSelection = {
  name: PackageManagerName;
  /** Corepack version or range from package.json, excluding the manager name. */
  version: string | null;
};

const PACKAGE_MANAGER_DECLARATION = /^([^@]+)@(.+)$/;
const EXACT_SEMVER =
  "(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";
const COREPACK_INTEGRITY =
  "(?:\\+sha224\\.[0-9a-f]{56}|\\+sha256\\.[0-9a-f]{64}|\\+sha384\\.[0-9a-f]{96}|\\+sha512\\.[0-9a-f]{128})?";
const SAFE_PACKAGE_MANAGER_REFERENCE = new RegExp(`^${EXACT_SEMVER}${COREPACK_INTEGRITY}$`, "i");
const SAFE_PACKAGE_MANAGER_RANGE = /^[0-9A-Za-z*+.<>=^~| -]+$/;
const MAX_PACKAGE_MANAGER_REFERENCE_LENGTH = 256;
const COREPACK_ENVIRONMENT = [
  "COREPACK_ENABLE_AUTO_PIN=0",
  "COREPACK_DEFAULT_TO_LATEST=0",
  "COREPACK_ENABLE_PROJECT_SPEC=0",
] as const;

function packageManagerName(value: string, source: string): PackageManagerName {
  const normalized = value.toLowerCase();
  if (normalized === "yarn" || normalized === "pnpm" || normalized === "npm") {
    return normalized;
  }
  throw new Error(
    `Unsupported package manager "${value}" in ${source}. Quillra supports npm, pnpm, and Yarn.`,
  );
}

function exactPackageManagerVersion(value: unknown, source: string): string | null {
  if (value === undefined) return null;
  if (
    typeof value !== "string" ||
    value.length > MAX_PACKAGE_MANAGER_REFERENCE_LENGTH ||
    !SAFE_PACKAGE_MANAGER_REFERENCE.test(value)
  ) {
    throw new Error(`${source} must use an exact semantic version.`);
  }
  return value;
}

function topLevelPackageManager(value: unknown): PackageManagerSelection {
  if (typeof value !== "string") {
    throw new Error(
      "packageManager must be a string such as pnpm@10.34.0, yarn@4.9.1, or npm@11.5.1.",
    );
  }
  const match = value.match(PACKAGE_MANAGER_DECLARATION);
  if (!match?.[1] || !match[2]) {
    throw new Error("packageManager must include an exact version, such as pnpm@10.34.0.");
  }
  return {
    name: packageManagerName(match[1], "packageManager"),
    version: exactPackageManagerVersion(match[2], "packageManager version"),
  };
}

function devEnginesPackageManagerVersion(value: string | undefined, source: string): string | null {
  if (value === undefined || value === "*") return null;
  if (
    value.length > MAX_PACKAGE_MANAGER_REFERENCE_LENGTH ||
    !SAFE_PACKAGE_MANAGER_RANGE.test(value)
  ) {
    throw new Error(`${source} must use a safe semantic version range.`);
  }
  return validateProjectDevEngineVersionRange(value, source);
}

function lockfilePackageManager(repoPath: string): PackageManagerName | null {
  if (fs.existsSync(path.join(repoPath, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(repoPath, "pnpm-lock.yaml"))) return "pnpm";
  if (
    fs.existsSync(path.join(repoPath, "package-lock.json")) ||
    fs.existsSync(path.join(repoPath, "npm-shrinkwrap.json"))
  ) {
    return "npm";
  }
  return null;
}

function unsupportedPackageManagerLockfile(repoPath: string): string | null {
  for (const lockfile of ["bun.lock", "bun.lockb"]) {
    if (fs.existsSync(path.join(repoPath, lockfile))) return lockfile;
  }
  return null;
}

function devEnginesPackageManager(
  value: unknown,
  preferredName: PackageManagerName | null,
): PackageManagerSelection | null {
  const entries = parseProjectDevEngineEntries(value, "devEngines.packageManager");
  if (entries.length === 0) return null;

  const selections: PackageManagerSelection[] = [];
  let firstError: Error | undefined;
  for (const entry of entries) {
    try {
      selections.push({
        name: packageManagerName(entry.name, "devEngines.packageManager"),
        version: devEnginesPackageManagerVersion(
          entry.version,
          "devEngines.packageManager.version",
        ),
      });
    } catch (error) {
      firstError ??=
        error instanceof Error
          ? error
          : new Error("Quillra could not resolve devEngines.packageManager.");
    }
  }

  const preferred = preferredName
    ? selections.find((selection) => selection.name === preferredName)
    : undefined;
  const selected = preferred ?? selections[0];
  if (selected) return selected;
  if (!projectDevEngineFailureIsBlocking(entries)) return null;
  throw firstError ?? new Error("devEngines.packageManager has no supported alternative.");
}

function declaredPackageManager(
  manifest: ProjectPackageJson | null,
  preferredName: PackageManagerName | null,
): PackageManagerSelection | null {
  if (!manifest) return null;
  if (Object.hasOwn(manifest, "packageManager")) {
    return topLevelPackageManager(manifest.packageManager);
  }

  const devEngines = manifest.devEngines;
  if (!devEngines || typeof devEngines !== "object" || Array.isArray(devEngines)) return null;
  if (!Object.hasOwn(devEngines, "packageManager")) return null;
  return devEnginesPackageManager(
    (devEngines as { packageManager?: unknown }).packageManager,
    preferredName,
  );
}

export function resolvePackageManager(repoPath: string): PackageManagerSelection {
  const lockfileManager = lockfilePackageManager(repoPath);
  const declared = declaredPackageManager(readProjectPackageJson(repoPath), lockfileManager);
  if (declared) return declared;
  if (lockfileManager) return { name: lockfileManager, version: null };
  const unsupportedLockfile = unsupportedPackageManagerLockfile(repoPath);
  if (unsupportedLockfile) {
    throw new Error(
      `Unsupported package manager lockfile "${unsupportedLockfile}". Quillra supports npm, pnpm, and Yarn.`,
    );
  }
  return { name: "pnpm", version: null };
}

export function getPackageManager(repoPath: string): PackageManagerName {
  return resolvePackageManager(repoPath).name;
}

function corepackDescriptor(manager: PackageManagerSelection): string {
  return manager.version ? `${manager.name}@${manager.version}` : manager.name;
}

function corepackDevCommand(args: string[], label: string): Omit<DevCmd, "appDir"> {
  return {
    command: "env",
    args: [...COREPACK_ENVIRONMENT, "corepack", ...args],
    label,
  };
}

function packageBinaryCommand(
  manager: PackageManagerSelection,
  binary: string,
  args: string[],
  label: string,
): Omit<DevCmd, "appDir"> {
  if (manager.name === "pnpm") {
    return corepackDevCommand([corepackDescriptor(manager), "exec", binary, ...args], label);
  }
  if (manager.name === "yarn") {
    return corepackDevCommand([corepackDescriptor(manager), "run", binary, ...args], label);
  }
  if (manager.version) {
    return corepackDevCommand([corepackDescriptor(manager), "exec", "--", binary, ...args], label);
  }
  return { command: "npx", args: [binary, ...args], label };
}

export function packageInstallCommand(repoPath: string): string | null {
  if (!readProjectPackageJson(repoPath)) return null;
  const environment = "NODE_ENV=development NPM_CONFIG_PRODUCTION=false";
  const manager = resolvePackageManager(repoPath);
  const corepackEnvironment = COREPACK_ENVIRONMENT.join(" ");
  switch (manager.name) {
    case "yarn":
      return `${environment} ${corepackEnvironment} ${shellCommand("corepack", [
        corepackDescriptor(manager),
        "install",
      ])}`;
    case "pnpm":
      return `${environment} ${corepackEnvironment} ${shellCommand("corepack", [
        corepackDescriptor(manager),
        "install",
        "--prod=false",
      ])}`;
    default:
      if (manager.version) {
        return `${environment} ${corepackEnvironment} ${shellCommand("corepack", [
          corepackDescriptor(manager),
          "install",
          "--include=dev",
        ])}`;
      }
      return `${environment} ${shellCommand("npm", ["install", "--include=dev"])}`;
  }
}

type FiniteProjectCommandOptions = {
  expectedBindingGeneration?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void | Promise<void>;
  onStderr?: (chunk: string) => void | Promise<void>;
  onPreviewStopped?: () => void | Promise<void>;
  /** Ensure the selected project's dependencies before an agent shell command. */
  ensureDependencies?: boolean;
};

async function runFiniteProjectCommandWithLockHeld(
  projectId: string,
  repoPath: string,
  command: string,
  options: FiniteProjectCommandOptions = {},
): Promise<E2BCommandResult> {
  const fence = await projectFence(projectId, options.expectedBindingGeneration);
  const setupCommand = options.ensureDependencies ? packageInstallCommand(repoPath) : null;
  const packageManager = setupCommand ? resolvePackageManager(repoPath) : null;
  const setupCacheKey =
    setupCommand && packageManager
      ? dependencyInstallFingerprint(repoPath, packageManager)
      : undefined;
  await stopPreviewAndWait(projectId, fence.githubBindingGeneration);
  await options.onPreviewStopped?.();
  return getDefaultE2BRuntime().runCommand(fence, {
    localRoot: repoPath,
    command,
    setupCommand: setupCommand ?? undefined,
    setupCacheKey,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    onStdout: options.onStdout,
    onStderr: options.onStderr,
  });
}

export function runFiniteProjectCommand(
  projectId: string,
  repoPath: string,
  command: string,
  options: FiniteProjectCommandOptions = {},
): Promise<E2BCommandResult> {
  return runInProjectLock(projectId, () =>
    runFiniteProjectCommandWithLockHeld(projectId, repoPath, command, options),
  );
}

async function installDependenciesWithRunner(
  repoPath: string,
  projectId: string,
  expectedBindingGeneration?: number,
  runCommand: (
    command: string,
    options: FiniteProjectCommandOptions,
  ) => Promise<E2BCommandResult> = (command, options) =>
    runFiniteProjectCommand(projectId, repoPath, command, options),
): Promise<void> {
  const command = packageInstallCommand(repoPath);
  if (!command) return;
  const pm = getPackageManager(repoPath);
  let ownsPreviewStatus = false;
  let result: E2BCommandResult;
  try {
    result = await runCommand(command, {
      expectedBindingGeneration,
      timeoutMs: 30 * 60_000,
      onPreviewStopped: () => {
        ownsPreviewStatus = true;
        setPreviewStatus(projectId, "installing", `Running ${pm} install in E2B`);
      },
    });
  } catch (error) {
    if (ownsPreviewStatus) {
      setPreviewStatus(projectId, "error", `${pm} install could not run in E2B`);
    }
    throw error;
  }
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).slice(-800);
    setPreviewStatus(projectId, "error", `${pm} install failed in E2B`);
    throw new Error(`${pm} install failed in the secure sandbox: ${detail}`);
  }
  setPreviewStatus(projectId, "idle", "Project dependencies are ready");
}

export function installDependenciesIfNeeded(
  repoPath: string,
  projectId: string,
  expectedBindingGeneration?: number,
): Promise<void> {
  return installDependenciesWithRunner(repoPath, projectId, expectedBindingGeneration);
}

type DevCmd = {
  command: string;
  args: string[];
  label: string;
  /** Repo-relative folder the command runs in; "" is the repository root. */
  appDir: string;
};

/**
 * What a project fixes about its preview. `devCommand` is a complete shell
 * command an admin wrote; it runs from the repository root and replaces all
 * detection. `appDir` pins the site folder of a workspace repository. With
 * neither, Quillra detects both (services/app-detection.ts).
 */
export type PreviewSettings = {
  devCommand?: string | null;
  appDir?: string | null;
};

/** Callers may still pass just the command override. */
export type PreviewSettingsInput = PreviewSettings | string | null | undefined;

export function normalizePreviewSettings(input: PreviewSettingsInput): PreviewSettings {
  if (input == null) return {};
  return typeof input === "string" ? { devCommand: input } : input;
}

function readPkgJson(repoPath: string) {
  return readProjectPackageJson(repoPath);
}

export function resolveDevCommand(
  repoPath: string,
  port: number,
  settingsInput: PreviewSettingsInput,
): DevCmd {
  const settings = normalizePreviewSettings(settingsInput);
  // 1) Project-level override always wins
  const interpolated = (settings.devCommand?.trim() ?? "")
    .replace(/\{port\}/g, String(port))
    .replace(/\$PORT/g, String(port));
  if (interpolated) {
    if (process.platform === "win32") {
      return {
        command: process.env.ComSpec || "cmd.exe",
        args: ["/d", "/s", "/c", interpolated],
        label: "Custom",
        appDir: "",
      };
    }
    return { command: "sh", args: ["-c", interpolated], label: "Custom", appDir: "" };
  }

  // 2) Find the site: the repository root, or one package of a workspace.
  //    The package manager is always resolved at the root, where the lockfile
  //    lives; the command itself runs inside the site folder.
  const { appDir } = selectApp(repoPath, settings.appDir);
  const appPath = appDir === "" ? repoPath : path.join(repoPath, appDir);
  const inApp = (command: Omit<DevCmd, "appDir">): DevCmd => ({
    ...command,
    label: appDir === "" ? command.label : `${command.label} in ${appDir}`,
    appDir,
  });

  // 3) Detect via the central framework registry
  const pkg = readPkgJson(appPath);
  const def = detectFromManifest({ packageJson: pkg });
  if (def) {
    const args = def.devCommand.args.map((a) => a.replace(/\{port\}/g, String(port)));
    if (def.devCommand.binary === "npx") {
      const [binary, ...binaryArgs] = args;
      if (binary) {
        return inApp(
          packageBinaryCommand(resolvePackageManager(repoPath), binary, binaryArgs, def.label),
        );
      }
    }
    return inApp({ command: def.devCommand.binary, args, label: def.label });
  }

  // 4) Fall back to whatever `dev` script is in package.json
  const pm = resolvePackageManager(repoPath);
  if (pkg?.scripts?.dev) {
    if (pm.name === "yarn") {
      return inApp(corepackDevCommand([corepackDescriptor(pm), "run", "dev"], "yarn dev"));
    }
    if (pm.name === "pnpm") {
      return inApp(corepackDevCommand([corepackDescriptor(pm), "run", "dev"], "pnpm dev"));
    }
    if (pm.version) {
      return inApp(corepackDevCommand([corepackDescriptor(pm), "run", "dev"], "npm run dev"));
    }
    return inApp({ command: "npm", args: ["run", "dev"], label: "npm run dev" });
  }

  // 5) Last-resort default
  if (!pkg) {
    return inApp({
      command: "npx",
      args: ["vite", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
      label: "Static site",
    });
  }
  return inApp(
    packageBinaryCommand(
      pm,
      "vite",
      ["--host", "127.0.0.1", "--port", String(port), "--strictPort"],
      "Static site",
    ),
  );
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function shellCommand(command: string, args: string[]): string {
  return [command, ...args].map(shellQuote).join(" ");
}

// Re-exported so other modules can resolve a framework by id without importing the registry directly
export { getFrameworkById };

/** Returns non-sensitive metadata about the remote preview process. */
export function getPreviewProcessInfo(projectId: string): {
  running: boolean;
  pid: number | null;
  exitCode: number | null;
  signalCode: string | null;
} {
  const process = previewProcesses.get(projectId);
  if (process) {
    return {
      running: true,
      pid: process.pid,
      exitCode: null,
      signalCode: null,
    };
  }
  const exit = lastPreviewExits.get(projectId);
  return {
    running: false,
    pid: exit?.pid ?? null,
    exitCode: exit?.exitCode ?? null,
    signalCode: null,
  };
}

function previewExitError(result: E2BCommandResult): Error {
  return new Error(`The E2B dev server exited during startup with code ${result.exitCode}.`);
}

function previewMonitorError(failure: E2BPreviewMonitorFailure): Error {
  return new Error(failure.message);
}

export type PreviewStartupFailure = {
  /** The draft whose preview failed (a workspace id). */
  workspaceId: string;
  message: string;
  /** The last lines the dev server printed before it exited. */
  logTail: string;
};

let previewStartupFailureListener: ((failure: PreviewStartupFailure) => void) | null = null;

/**
 * Called when a dev server exits before its preview ever became ready. The
 * automatic preview setup registers here; this module does not know about it.
 */
export function setPreviewStartupFailureListener(
  listener: ((failure: PreviewStartupFailure) => void) | null,
): void {
  previewStartupFailureListener = listener;
}

function finalizeUnexpectedPreviewExit(
  projectId: string,
  launchToken: symbol,
  port: number,
  pid: number | null,
  result: E2BCommandResult,
): boolean {
  if (activePreviewLaunches.get(projectId) !== launchToken) return false;

  activePreviewLaunches.delete(projectId);
  const current = previewProcesses.get(projectId);
  if (current?.launchToken === launchToken) previewProcesses.delete(projectId);
  lastPreviewExits.set(projectId, {
    launchToken,
    pid: current?.pid ?? pid,
    exitCode: result.exitCode,
  });
  unregisterPreviewUpstream(projectId, port);
  // Keep only the authenticated status reservation alive. The active route
  // and E2B upstream are already gone, so project HTTP/WebSocket traffic stays
  // fail-closed while the boot document can still display the real error.
  deactivatePreviewPort(projectId, port);
  const neverBecameReady = getPreviewStatus(projectId).stage !== "ready";
  const message = `Dev server exited with code ${result.exitCode}`;
  setPreviewStatus(projectId, "error", message);
  if (neverBecameReady && previewStartupFailureListener) {
    const logTail = getPreviewLogs(projectId)
      .slice(-60)
      .map((entry) => entry.line)
      .join("\n");
    try {
      previewStartupFailureListener({ workspaceId: projectId, message, logTail });
    } catch (error) {
      console.warn("[workspace] preview failure listener threw:", error);
    }
  }
  return true;
}

function finalizePreviewMonitorFailure(
  projectId: string,
  launchToken: symbol,
  port: number,
  pid: number | null,
  failure: E2BPreviewMonitorFailure,
): boolean {
  if (activePreviewLaunches.get(projectId) !== launchToken) return false;

  activePreviewLaunches.delete(projectId);
  const current = previewProcesses.get(projectId);
  if (current?.launchToken === launchToken) previewProcesses.delete(projectId);
  lastPreviewExits.set(projectId, {
    launchToken,
    pid: current?.pid ?? pid,
    exitCode: null,
  });
  unregisterPreviewUpstream(projectId, port);
  deactivatePreviewPort(projectId, port);
  setPreviewStatus(projectId, "error", failure.message);
  return true;
}

async function removeManagedProjectPath(target: string): Promise<void> {
  await fs.promises.rm(target, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
}

/**
 * Mark a project as permanently unavailable before its database row is
 * removed. Every queued clone, Git operation, and preview start re-checks this
 * marker when it gets to the front of its queue.
 */
export function beginProjectDeletion(projectId: string): void {
  deletingProjects.add(projectId);
  blockProjectWritersForDeletion(projectId);
  for (const workspaceId of [projectId, ...memberWorkspaceIdsInMemory(projectId)]) {
    clearPreviewLogs(workspaceId);
    stopPreview(workspaceId);
  }
}

/** Undo the in-memory deletion marker when the database delete itself fails. */
export function cancelProjectDeletion(projectId: string): void {
  deletingProjects.delete(projectId);
  unblockProjectWritersAfterFailedDeletion(projectId);
}

async function destroyWorkspaceExecution(
  workspaceId: string,
  expectedBindingGeneration: number,
): Promise<void> {
  await stopPreviewAndWait(workspaceId, expectedBindingGeneration);
  await getDefaultE2BRuntime().destroyProject(
    await projectFence(workspaceId, expectedBindingGeneration),
  );
  activePreviewLaunches.delete(workspaceId);
  previewProcesses.delete(workspaceId);
  lastPreviewExits.delete(workspaceId);
  unregisterPreviewUpstream(workspaceId);
}

/**
 * Destroy all remote state before rebind or DB deletion. Given a project id
 * this covers every member's draft; given a member workspace id only that one.
 */
export async function destroyProjectExecution(
  projectId: string,
  expectedBindingGeneration: number,
): Promise<void> {
  const workspaceIds = isWholeProject(projectId)
    ? [projectId, ...(await memberWorkspaceIdsForProject(projectId))]
    : [projectId];
  for (const workspaceId of workspaceIds) {
    await destroyWorkspaceExecution(workspaceId, expectedBindingGeneration);
  }
}

/**
 * Remove the whole managed project directory after its database row has been
 * deleted. The deletion marker intentionally remains for the lifetime of this
 * process so an already-authorized in-flight request cannot recreate the
 * workspace after cleanup.
 */
export async function removeDeletedProjectWorkspace(
  projectId: string,
  writerTimeoutMs?: number,
): Promise<void> {
  deletingProjects.add(projectId);
  blockProjectWritersForDeletion(projectId);
  const writersStopped = await cancelAndWaitForProjectWriters(projectId, writerTimeoutMs);
  if (!writersStopped) {
    console.warn(
      `[workspace] project writers did not stop before cleanup timeout for ${projectId}; cleanup will be retried`,
    );
  }
  // Quiesce every draft before the shared project directory disappears.
  const memberWorkspaceIds = isWholeProject(projectId)
    ? await memberWorkspaceIdsForProject(projectId)
    : [];
  for (const workspaceId of memberWorkspaceIds) {
    await stopPreviewAndWait(workspaceId);
    await (previewStartQueues.get(workspaceId) ?? Promise.resolve());
    await stopPreviewAndWait(workspaceId);
    await withRepoLock(workspaceId, async () => undefined);
  }
  await stopPreviewAndWait(projectId);
  await (previewStartQueues.get(projectId) ?? Promise.resolve());
  await stopPreviewAndWait(projectId);
  await withRepoLock(projectId, async () => {
    await removeManagedProjectPath(projectWorkspacePath(projectId));
  });
  if (!writersStopped) {
    // The timed-out writer may still recreate files after this attempt. Force
    // the scheduler to make another pass until the writer lease is released.
    throw new Error(`Project writers are still active for deleted project ${projectId}`);
  }
}

function deletedWorkspaceRetryDelay(
  attempt: number,
  configuredDelays: readonly number[] = DELETED_WORKSPACE_RETRY_DELAYS_MS,
): number {
  const delays = configuredDelays.length > 0 ? configuredDelays : DELETED_WORKSPACE_RETRY_DELAYS_MS;
  return (
    delays[Math.min(attempt, delays.length - 1)] ??
    DELETED_WORKSPACE_RETRY_DELAYS_MS[DELETED_WORKSPACE_RETRY_DELAYS_MS.length - 1]
  );
}

/**
 * Keep retrying a deleted project's physical cleanup without holding the HTTP
 * response open. Each attempt has a bounded writer-cancellation wait, and the
 * unref'd retry timer does not prevent a clean process shutdown.
 */
export function scheduleDeletedProjectWorkspaceCleanup(
  projectId: string,
  options: DeletedWorkspaceCleanupOptions = {},
): Promise<void> {
  const existing = deletedWorkspaceCleanupJobs.get(projectId);
  if (existing) return existing.completion;

  let resolveCompletion: (() => void) | undefined;
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });
  const job = {
    attempt: 0,
    completion,
    options,
    resolve: () => resolveCompletion?.(),
  };
  deletedWorkspaceCleanupJobs.set(projectId, job);

  const runAttempt = async (): Promise<void> => {
    try {
      await removeDeletedProjectWorkspace(projectId, job.options.writerTimeoutMs);
      if (deletedWorkspaceCleanupJobs.get(projectId) === job) {
        deletedWorkspaceCleanupJobs.delete(projectId);
      }
      job.resolve();
    } catch (error) {
      const delayMs = deletedWorkspaceRetryDelay(job.attempt, job.options.retryDelaysMs);
      job.attempt += 1;
      console.warn(
        `[workspace] cleanup attempt ${job.attempt} failed for deleted project ${projectId}; retrying in ${delayMs}ms:`,
        error,
      );
      const timer = setTimeout(() => {
        void runAttempt();
      }, delayMs);
      timer.unref();
    }
  };

  void runAttempt();
  return completion;
}

/**
 * Find workspace directories that no longer have a project row. Running this
 * at boot recovers cleanup work lost to a process/container restart.
 */
export function sweepOrphanedProjectWorkspaces(
  activeProjectIds: Iterable<string>,
): Promise<void>[] {
  const active = new Set(activeProjectIds);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(workspaceRoot(), { withFileTypes: true });
  } catch (error) {
    console.warn("[workspace] failed to scan for orphaned project workspaces:", error);
    return [];
  }

  return entries
    .filter((entry) => !active.has(entry.name))
    .map((entry) => scheduleDeletedProjectWorkspaceCleanup(entry.name));
}

async function clearWorkspaceClone(workspaceId: string, writerTimeoutMs?: number): Promise<void> {
  resettingProjects.set(workspaceId, (resettingProjects.get(workspaceId) ?? 0) + 1);
  beginProjectWriterReset(workspaceId);
  try {
    if (!(await cancelAndWaitForProjectWriters(workspaceId, writerTimeoutMs))) {
      throw new Error(`Project writers are still active for ${workspaceId}`);
    }
    await stopPreviewAndWait(workspaceId);
    await (previewStartQueues.get(workspaceId) ?? Promise.resolve());
    await stopPreviewAndWait(workspaceId);
    await getDefaultE2BRuntime().destroyProject(await projectFence(workspaceId));
    await withRepoLock(workspaceId, async () => {
      // A project id removes the legacy shared clone; member drafts keep
      // their own directory so only the clone inside it goes.
      await removeManagedProjectPath(projectRepoPath(workspaceId));
    });
  } finally {
    const remaining = (resettingProjects.get(workspaceId) ?? 1) - 1;
    if (remaining > 0) resettingProjects.set(workspaceId, remaining);
    else resettingProjects.delete(workspaceId);
    endProjectWriterReset(workspaceId);
  }
}

/**
 * Remove cloned workspaces so the next ensureRepoCloned does a fresh clone.
 * A project id (repository or branch change) resets every member's draft and
 * blocks the whole project meanwhile; a member workspace id resets one draft.
 */
export async function clearProjectRepoClone(
  projectId: string,
  writerTimeoutMs?: number,
  afterClear?: () => Promise<void>,
): Promise<void> {
  if (!isWholeProject(projectId)) {
    await clearWorkspaceClone(projectId, writerTimeoutMs);
    await afterClear?.();
    return;
  }
  resettingProjects.set(projectId, (resettingProjects.get(projectId) ?? 0) + 1);
  beginProjectWriterReset(projectId);
  try {
    if (!(await cancelAndWaitForProjectWriters(projectId, writerTimeoutMs))) {
      throw new Error(`Project writers are still active for ${projectId}`);
    }
    for (const workspaceId of await memberWorkspaceIdsForProject(projectId)) {
      await clearWorkspaceClone(workspaceId, writerTimeoutMs);
    }
    await clearWorkspaceClone(projectId, writerTimeoutMs);
    await withRepoLock(projectId, async () => {
      await afterClear?.();
    });
  } finally {
    const remaining = (resettingProjects.get(projectId) ?? 1) - 1;
    if (remaining > 0) resettingProjects.set(projectId, remaining);
    else resettingProjects.delete(projectId);
    endProjectWriterReset(projectId);
  }
}

/**
 * Throw away one member's draft completely: preview, sandbox and working
 * copy. Used when a member leaves the project.
 */
export async function removeMemberWorkspace(projectId: string, userId: string): Promise<void> {
  const workspaceId = memberWorkspaceId(projectId, userId);
  await clearWorkspaceClone(workspaceId);
  await withRepoLock(workspaceId, async () => {
    await removeManagedProjectPath(projectWorkspacePath(workspaceId));
  });
  clearPreviewLogs(workspaceId);
}

/**
 * Wipe node_modules + lockfile-fresh reinstall without re-cloning the repo.
 * Used when a previous install was broken (e.g. ran with NODE_ENV=production
 * and skipped devDependencies) and you want to heal without losing local
 * edits or re-downloading the whole repo.
 */
export async function reinstallProjectDependencies(
  projectId: string,
  writerTimeoutMs?: number,
): Promise<void> {
  resettingProjects.set(projectId, (resettingProjects.get(projectId) ?? 0) + 1);
  beginProjectWriterReset(projectId);
  try {
    if (!(await cancelAndWaitForProjectWriters(projectId, writerTimeoutMs))) {
      throw new Error(`Project writers are still active for ${projectId}`);
    }
    await stopPreviewAndWait(projectId);
    await withRepoLock(projectId, async () => {
      const dir = projectRepoPath(projectId);
      if (!fs.existsSync(dir)) throw new Error("Workspace not cloned");
      const fence = await projectFence(projectId);
      await getDefaultE2BRuntime().destroyProject(fence);
      await installDependenciesWithRunner(
        dir,
        projectId,
        fence.githubBindingGeneration,
        (command, options) => runFiniteProjectCommandWithLockHeld(projectId, dir, command, options),
      );
    });
  } finally {
    const remaining = (resettingProjects.get(projectId) ?? 1) - 1;
    if (remaining > 0) resettingProjects.set(projectId, remaining);
    else resettingProjects.delete(projectId);
    endProjectWriterReset(projectId);
  }
}

/**
 * Remove any stale `.git/index.lock` left behind by a previous crashed
 * git operation. A container OOM-kill or process restart mid-`git
 * commit` can leave this file, after which every subsequent checkout /
 * pull fails with "Another git process seems to be running". This is
 * safe to delete unconditionally, simple-git operations are sequential
 * within a single repo dir, so if the file exists AND we're about to
 * start a new operation, nobody else is holding it.
 */
function sweepStaleGitLocks(repoPath: string): void {
  const lockPath = path.join(repoPath, ".git", "index.lock");
  try {
    if (fs.existsSync(lockPath)) {
      fs.unlinkSync(lockPath);
      console.warn(`[workspace] removed stale .git/index.lock in ${repoPath}`);
    }
  } catch {
    /* non-fatal */
  }
}

/**
 * Per-project in-process mutex for anything touching `.git/`. Concurrent
 * chat turns on the same project used to race on git-fetch/pull and
 * die with `fatal: Unable to create ... index.lock: File exists.`. Git
 * itself locks at the filesystem level, so the cleanest fix is to
 * serialise the operations before they reach git at all.
 *
 * Keyed by projectId. The map holds the *tail* promise of each
 * project's queue; new operations chain `.then(op)` and replace the
 * tail. The chain never retains old resolved promises, GC frees them
 * as soon as the next op attaches.
 */
const repoOpQueue = new Map<string, Promise<unknown>>();
const repoPreparationRequests = new Map<string, Promise<string>>();
type RepoLockContext = {
  projectId: string;
  active: boolean;
  parent?: RepoLockContext;
};
const heldRepoLocks = new AsyncLocalStorage<RepoLockContext>();

function contextHoldsRepoLock(context: RepoLockContext | undefined, projectId: string): boolean {
  for (let current = context; current; current = current.parent) {
    if (current.active && current.projectId === projectId) return true;
  }
  return false;
}

/**
 * Run an async operation while holding the per-project git lock. Exposed
 * so the sync service (pull, merge, conflict-resolver) shares the same
 * serialisation as the chat turn, avoiding `.git/index.lock` races when
 * a remote-sync fetch collides with an in-flight chat.
 */
export function runInProjectLock<T>(
  projectId: string,
  op: () => Promise<T>,
  expectedBinding?: ProjectGithubBindingSnapshot,
): Promise<T> {
  assertProjectWorkspaceAvailable(projectId);
  return withRepoLock(projectId, async () => {
    assertProjectWorkspaceAvailable(projectId);
    if (expectedBinding)
      await assertProjectGithubBinding(workspaceProjectId(projectId), expectedBinding);
    return op();
  });
}

function withRepoLock<T>(projectId: string, op: () => Promise<T>): Promise<T> {
  const held = heldRepoLocks.getStore();
  if (contextHoldsRepoLock(held, projectId)) {
    return op();
  }

  const prev = repoOpQueue.get(projectId) ?? Promise.resolve();
  const start = () => {
    const context: RepoLockContext = { projectId, active: true, parent: held };
    return heldRepoLocks.run(context, async () => {
      try {
        return await op();
      } finally {
        // Async resources created by op retain this context. Marking the
        // lease inactive prevents fire-and-forget work from bypassing the
        // queue after the actual critical section has finished.
        context.active = false;
      }
    });
  };
  const next = prev.then(start, start); // run op whether prev resolved or rejected
  // Store the "drained" version so errors don't poison the chain for
  // subsequent ops on this project.
  repoOpQueue.set(
    projectId,
    next.catch(() => undefined),
  );
  return next;
}

function credentialFreeGithubUrl(githubRepoFullName: string): string {
  return `https://github.com/${githubRepoFullName}.git`;
}

function gitEnvironment(token?: string | null): NodeJS.ProcessEnv {
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  const config: Array<[string, string]> = [
    ["core.hooksPath", nullDevice],
    ["credential.helper", ""],
    ["credential.interactive", "never"],
  ];
  if (token) {
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    config.push(["http.https://github.com/.extraHeader", `Authorization: Basic ${basic}`]);
  }

  const overrides: Record<string, string> = {
    GIT_CONFIG_COUNT: String(config.length),
    GIT_CONFIG_GLOBAL: nullDevice,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  config.forEach(([key, value], index) => {
    overrides[`GIT_CONFIG_KEY_${index}`] = key;
    overrides[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return createSafeChildEnv(overrides);
}

// simple-git blocks security-sensitive Git config by default. These four
// exceptions apply only to the fixed environment assembled above: no caller or
// repository can add config keys through this object. Protocol overrides,
// custom binaries, pack helpers, templates, and all other unsafe categories
// remain blocked.
const CONTROLLED_GIT_UNSAFE_OPTIONS = {
  allowUnsafeConfigEnvCount: true,
  allowUnsafeConfigPaths: true,
  allowUnsafeCredentialHelper: true,
  allowUnsafeHooksPath: true,
} as const;

// simple-git 4 additionally strips or rejects Git-affecting environment
// variables and config keys unless they are named. These are exactly the ones
// gitEnvironment() sets: the hardened config entries (at most four) and the
// switches that turn off global config, system config and prompts.
const GIT_ENVIRONMENT_CONFIG_SLOTS = 4;
const CONTROLLED_GIT_ENVIRONMENT = [
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_TERMINAL_PROMPT",
  ...Array.from({ length: GIT_ENVIRONMENT_CONFIG_SLOTS }, (_, index) => [
    `GIT_CONFIG_KEY_${index}`,
    `GIT_CONFIG_VALUE_${index}`,
  ]).flat(),
] as const;
const CONTROLLED_GIT_CONFIG_KEYS = [
  "core.hooksPath",
  "credential.helper",
  "credential.interactive",
  "http.https://github.com/.extraHeader",
] as const;
const CONTROLLED_GIT_OPTIONS = {
  unsafe: CONTROLLED_GIT_UNSAFE_OPTIONS,
  allowEnvironment: CONTROLLED_GIT_ENVIRONMENT,
  allowConfig: CONTROLLED_GIT_CONFIG_KEYS,
} as const;

function simpleGitForClone(token?: string | null) {
  return simpleGit(CONTROLLED_GIT_OPTIONS).env(gitEnvironment(token));
}

function sanitizedProjectGit(
  repoPath: string,
  token?: string | null,
  identity?: GitCommitIdentity,
) {
  const git = simpleGit({
    baseDir: repoPath,
    config: gitIdentityConfig(identity),
    maxConcurrentProcesses: 1,
    ...CONTROLLED_GIT_OPTIONS,
  }).env(gitEnvironment(token));

  const guarded = new Proxy(git, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        sanitizeProjectGitConfig(repoPath);
        const result: unknown = Reflect.apply(value, target, args);
        if (
          result !== null &&
          (typeof result === "object" || typeof result === "function") &&
          "then" in result &&
          typeof result.then === "function"
        ) {
          return Promise.resolve(result).finally(() => sanitizeProjectGitConfig(repoPath));
        }
        return result === target ? receiver : result;
      };
    },
  });
  return guarded;
}

/**
 * Every project Git command gets a small environment and a disabled hooks
 * path. Before and after each invocation, repository-local config is rebuilt
 * from inert data so a legacy project cannot persist an executable fsmonitor,
 * filter, diff/merge driver, include, alias, helper, proxy, or SSH command.
 */
export function simpleGitForProject(repoPath: string, identity?: GitCommitIdentity) {
  return sanitizedProjectGit(repoPath, null, identity);
}

function simpleGitForNetwork(repoPath: string, token: string) {
  return sanitizedProjectGit(repoPath, token);
}

export async function scrubGitRemoteCredentials(
  repoPath: string,
  githubRepoFullName: string,
): Promise<void> {
  sanitizeProjectGitConfig(repoPath, { githubRepoFullName });
}

export async function authenticatedGitForProject(
  projectId: string,
  repoPath: string,
  _githubRepoFullName: string,
  contents: GithubContentsPermission = "read",
) {
  const access = await resolveProjectGitToken(workspaceProjectId(projectId), contents);
  // Also scrubs credentials persisted by releases that embedded the token in
  // origin. Authentication for network commands is injected only in env.
  await scrubGitRemoteCredentials(repoPath, access.fullName);
  return simpleGitForNetwork(repoPath, access.token);
}

/**
 * Before drafts were per member, a project had one shared working copy at
 * `<workspaces>/<projectId>/repo`. The first member who opens the project
 * after the upgrade takes it over as their draft, so unpublished changes are
 * kept. The sandbox that belonged to the shared copy is destroyed.
 */
async function adoptSharedWorkingCopy(workspaceId: string, memberRepoPath: string): Promise<void> {
  const { projectId, userId } = parseWorkspaceId(workspaceId);
  if (userId === null) return;
  const sharedRepoPath = projectRepoPath(projectId);
  if (fs.existsSync(memberRepoPath) || !fs.existsSync(path.join(sharedRepoPath, ".git"))) return;

  // The project-wide lock makes two members who arrive together take turns.
  await withRepoLock(projectId, async () => {
    if (fs.existsSync(memberRepoPath) || !fs.existsSync(path.join(sharedRepoPath, ".git"))) return;
    await stopPreviewAndWait(projectId).catch(() => undefined);
    try {
      await getDefaultE2BRuntime().destroyProject(await projectFence(projectId));
    } catch (error) {
      console.warn(`[workspace] could not remove the shared sandbox of ${projectId}:`, error);
    }
    fs.mkdirSync(path.dirname(memberRepoPath), { recursive: true });
    fs.renameSync(sharedRepoPath, memberRepoPath);
    console.info(`[workspace] ${workspaceId} adopted the shared working copy of ${projectId}`);
  });
}

async function prepareProjectRepository(
  projectId: string,
  githubRepoFullName: string,
  branch: string,
  opts: {
    /** Monotonic binding epoch captured with the caller's project row. */
    expectedBindingGeneration: number;
  },
): Promise<string> {
  assertProjectWorkspaceAvailable(projectId);
  const dir = projectRepoPath(projectId);
  const gitDir = path.join(dir, ".git");
  await adoptSharedWorkingCopy(projectId, dir);

  // Serialise every git touch per-project. Concurrent chat turns on
  // the same project would otherwise race on `.git/index.lock` and
  // one of them would die with a cryptic `File exists` message.
  await withRepoLock(projectId, async () => {
    assertProjectWorkspaceAvailable(projectId);
    await assertProjectGithubBinding(workspaceProjectId(projectId), {
      githubRepoFullName,
      defaultBranch: branch,
      githubBindingGeneration: opts.expectedBindingGeneration,
    });
    const access = await resolveProjectGitToken(workspaceProjectId(projectId), "read");
    const url = credentialFreeGithubUrl(access.fullName);
    if (fs.existsSync(gitDir)) {
      sweepStaleGitLocks(dir);
      await scrubGitRemoteCredentials(dir, access.fullName);
      const networkGit = simpleGitForNetwork(dir, access.token);
      await networkGit.fetch("origin", branch);
      const localGit = simpleGitForProject(dir);
      await localGit.checkout(branch);
      await localGit.raw(["merge", "--ff-only", `origin/${branch}`]).catch(() => undefined);
    } else {
      // A killed clone or an interrupted workspace reset can leave regular
      // files behind after `.git/` is already gone. Git refuses to clone into
      // that non-empty destination, so discard only this managed repo clone
      // before retrying. The per-project lock keeps a concurrent clone from
      // being mistaken for stale state.
      if (fs.existsSync(dir)) {
        console.warn(`[workspace] removing incomplete clone for ${projectId}`);
        await removeManagedProjectPath(dir);
      }
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      await simpleGitForClone(access.token).clone(url, dir, [
        "--branch",
        branch,
        "--single-branch",
        "--depth",
        "1",
      ]);
    }
    // Register .quillra-temp/ with git's local exclude so chat
    // attachments never show up in a diff, a status, or a commit.
    ensureQuillraTempIgnored(dir);
  });
  return dir;
}

/**
 * Editor load makes several independent requests that all need the same
 * repository snapshot. Share only concurrently active preparations for the
 * exact project binding; settled requests are discarded so later calls still
 * fetch normally.
 */
export async function ensureRepoCloned(
  projectId: string,
  githubRepoFullName: string,
  branch: string,
  opts: {
    /** Monotonic binding epoch captured with the caller's project row. */
    expectedBindingGeneration: number;
  },
): Promise<string> {
  assertProjectWorkspaceAvailable(projectId);
  const requestKey = JSON.stringify([
    projectId,
    githubRepoFullName,
    branch,
    opts.expectedBindingGeneration,
  ]);

  let request = repoPreparationRequests.get(requestKey);
  if (!request) {
    request = prepareProjectRepository(projectId, githubRepoFullName, branch, opts);
    repoPreparationRequests.set(requestKey, request);
    request.then(
      () => {
        if (repoPreparationRequests.get(requestKey) === request) {
          repoPreparationRequests.delete(requestKey);
        }
      },
      () => {
        if (repoPreparationRequests.get(requestKey) === request) {
          repoPreparationRequests.delete(requestKey);
        }
      },
    );
  }

  const dir = await request;

  // Each joined caller still gets its own final workspace and binding fence.
  // This prevents a deletion or repository rebind that happened while the
  // shared network request was running from leaking the prepared workspace.
  assertProjectWorkspaceAvailable(projectId);
  await assertProjectGithubBinding(workspaceProjectId(projectId), {
    githubRepoFullName,
    defaultBranch: branch,
    githubBindingGeneration: opts.expectedBindingGeneration,
  });
  return dir;
}

async function stopPreviewAndWait(
  projectId: string,
  expectedBindingGeneration?: number,
  options: { preserveStatusReservation?: boolean } = {},
): Promise<void> {
  if (expectedBindingGeneration !== undefined) {
    await assertCurrentProjectFence({
      projectId,
      githubBindingGeneration: expectedBindingGeneration,
    });
  }
  const process = previewProcesses.get(projectId);
  activePreviewLaunches.delete(projectId);
  previewProcesses.delete(projectId);
  lastPreviewExits.delete(projectId);
  if (options.preserveStatusReservation) {
    deactivatePreviewPort(projectId);
  } else {
    revokePreviewCapability(projectId);
    unregisterPreviewPort(projectId);
  }
  unregisterPreviewUpstream(projectId);
  setPreviewStatus(
    projectId,
    options.preserveStatusReservation ? "starting" : "idle",
    options.preserveStatusReservation
      ? "Preparing the isolated preview"
      : "Preview stopped while project files are being updated",
  );

  const existingTermination = previewTerminationQueues.get(projectId);
  if (existingTermination) {
    try {
      await existingTermination;
    } catch (error) {
      setPreviewStatus(projectId, "error", "The preview could not be stopped safely");
      throw error;
    }
    return;
  }

  const termination = (async () => {
    let fence: E2BProjectFence | null = null;
    try {
      fence = await projectFence(
        projectId,
        expectedBindingGeneration ?? process?.githubBindingGeneration,
      );
    } catch {
      // A successful project deletion destroys the sandbox before deleting
      // its row. Post-delete filesystem cleanup therefore has nothing remote
      // left to stop.
    }
    if (fence) {
      await getDefaultE2BRuntime().stopPreview(fence);
    }
  })();
  previewTerminationQueues.set(projectId, termination);
  try {
    await termination;
  } catch (error) {
    setPreviewStatus(projectId, "error", "The preview could not be stopped safely");
    throw error;
  } finally {
    if (previewTerminationQueues.get(projectId) === termination) {
      previewTerminationQueues.delete(projectId);
    }
  }
}

export function stopPreview(projectId: string): void {
  void stopPreviewAndWait(projectId).catch((error) => {
    console.warn(`[workspace] failed to stop preview ${projectId}:`, error);
  });
}

async function startDevPreviewNow(
  projectId: string,
  repoPath: string,
  previewCommandOverride: PreviewSettingsInput,
  expectedBindingGeneration?: number,
): Promise<{ port: number; label: string }> {
  assertProjectWorkspaceAvailable(projectId);
  const previous = previewProcesses.get(projectId);
  const previousGeneration = expectedBindingGeneration ?? previous?.githubBindingGeneration;
  if (previousGeneration !== undefined) {
    await assertCurrentProjectFence({
      projectId,
      githubBindingGeneration: previousGeneration,
    });
  }
  const fence = await projectFence(projectId, previousGeneration);
  // Abort only an unfinished start for this exact repository binding. This is
  // a local controller operation: it does not reconnect to E2B or stop a
  // sandbox, and lets the replacement avoid waiting behind a long setup.
  getDefaultE2BRuntime().cancelPendingPreviewStart(fence);
  await (previewTerminationQueues.get(projectId) ?? Promise.resolve());
  assertProjectWorkspaceAvailable(projectId);
  const port = await reserveAvailablePreviewPort(projectId, true);
  assertProjectWorkspaceAvailable(projectId);
  const dev = resolveDevCommand(repoPath, port, previewCommandOverride);
  const install = packageInstallCommand(repoPath);
  const packageManager = install ? resolvePackageManager(repoPath) : null;
  const setupCacheKey =
    install && packageManager ? dependencyInstallFingerprint(repoPath, packageManager) : undefined;
  const additionalAllowedHost = previewBrowserHostname(projectId);
  // The start recipe: run inside the site folder and provide the variables
  // that generated project templates require before they start. PORT and
  // HOST match the arguments Quillra passes; BASE_PATH is the path the site
  // is served under, which is the root of its preview host.
  const launch =
    dev.appDir === ""
      ? `exec ${shellCommand(dev.command, dev.args)}`
      : `cd ${shellQuote(dev.appDir)} && exec ${shellCommand(dev.command, dev.args)}`;
  const command = [
    "export HOST=127.0.0.1",
    `export PORT=${port}`,
    "export BASE_PATH=/",
    "export NODE_ENV=development",
    "export FORCE_COLOR=0",
    "export BROWSER=none",
    `export __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=${shellQuote(additionalAllowedHost)}`,
    launch,
  ].join("; ");

  // A new E2B preview launch already quiesces every project-owned process
  // before syncing and rebinding the trusted relay. Repeating stopPreview()
  // here added a second provider reconnect and made warm starts needlessly
  // slow. Revoke the local route immediately, supersede old callbacks, and
  // let the single start operation perform the remote replacement.
  activePreviewLaunches.delete(projectId);
  previewProcesses.delete(projectId);
  lastPreviewExits.delete(projectId);
  deactivatePreviewPort(projectId);
  unregisterPreviewUpstream(projectId);
  setPreviewStatus(
    projectId,
    install ? "cloning" : "starting",
    install ? "Preparing the isolated project" : "Launching dev server",
    "warm",
  );

  clearPreviewLogs(projectId);
  const launchToken = Symbol(projectId);
  activePreviewLaunches.set(projectId, launchToken);
  lastPreviewExits.delete(projectId);
  let exitResult: E2BCommandResult | null = null;
  let monitorFailure: E2BPreviewMonitorFailure | null = null;
  let startedPid: number | null = null;
  try {
    const remote = await getDefaultE2BRuntime().startPreview(fence, {
      localRoot: repoPath,
      setupCommand: install ?? undefined,
      setupCacheKey,
      command,
      port,
      setupTimeoutMs: 30 * 60_000,
      defaultNodeRuntime: true,
      onStdout: (chunk) => appendLog(projectId, "stdout", chunk),
      onStderr: (chunk) => appendLog(projectId, "stderr", chunk),
      onSetupStart: () => {
        if (activePreviewLaunches.get(projectId) === launchToken && packageManager) {
          setPreviewStatus(
            projectId,
            "installing",
            `Running ${packageManager.name} install in the E2B preview`,
            "cold",
          );
        }
      },
      onSetupComplete: () => {
        if (activePreviewLaunches.get(projectId) === launchToken) {
          setPreviewStatus(projectId, "starting", `Launching ${dev.label}`);
        }
      },
      onExit: (result) => {
        exitResult = result;
        finalizeUnexpectedPreviewExit(projectId, launchToken, port, startedPid, result);
      },
      onMonitorFailure: (failure) => {
        monitorFailure = failure;
        finalizePreviewMonitorFailure(projectId, launchToken, port, startedPid, failure);
      },
    });
    startedPid = remote.pid;
    if (exitResult) {
      const recordedExit = lastPreviewExits.get(projectId);
      if (recordedExit?.launchToken === launchToken && recordedExit.pid === null) {
        lastPreviewExits.set(projectId, { ...recordedExit, pid: remote.pid });
      }
      throw previewExitError(exitResult);
    }
    if (monitorFailure) {
      const recordedExit = lastPreviewExits.get(projectId);
      if (recordedExit?.launchToken === launchToken && recordedExit.pid === null) {
        lastPreviewExits.set(projectId, { ...recordedExit, pid: remote.pid });
      }
      throw previewMonitorError(monitorFailure);
    }
    if (activePreviewLaunches.get(projectId) !== launchToken) {
      throw new Error("The preview start was stopped.");
    }
    setPreviewStatus(projectId, "starting", `Waiting for ${dev.label} to respond`);
    previewProcesses.set(projectId, {
      launchToken,
      pid: remote.pid,
      port,
      githubBindingGeneration: fence.githubBindingGeneration,
    });
    if (
      exitResult ||
      monitorFailure ||
      activePreviewLaunches.get(projectId) !== launchToken ||
      previewProcesses.get(projectId)?.launchToken !== launchToken
    ) {
      throw exitResult
        ? previewExitError(exitResult)
        : monitorFailure
          ? previewMonitorError(monitorFailure)
          : new Error("The preview start was stopped.");
    }
    registerPreviewUpstream(projectId, port, remote.access);
  } catch (error) {
    if (activePreviewLaunches.get(projectId) === launchToken) {
      activePreviewLaunches.delete(projectId);
      if (previewProcesses.get(projectId)?.launchToken === launchToken) {
        previewProcesses.delete(projectId);
      }
      setPreviewStatus(
        projectId,
        "error",
        error instanceof Error ? error.message : "Failed to start preview",
      );
    }
    // Preserve only the authenticated status surface so the existing boot
    // page can render this error. Project traffic remains unroutable because
    // the port is inactive and the E2B upstream is removed.
    deactivatePreviewPort(projectId, port);
    unregisterPreviewUpstream(projectId, port);
    await getDefaultE2BRuntime()
      .stopPreview(fence)
      .catch(() => undefined);
    throw error;
  }

  const markReady = () => {
    if (previewProcesses.get(projectId)?.launchToken !== launchToken) return;
    if (markPreviewPortActive(projectId, port)) setPreviewStatus(projectId, "ready");
  };

  // Probe through the same authenticated E2B route used by the gateway. No
  // loopback request or project process ever runs inside Quillra's container.
  void (async () => {
    for (let attempt = 0; ; attempt++) {
      if (previewProcesses.get(projectId)?.launchToken !== launchToken) return;
      const upstream = previewUpstreamUrl(projectId, port, "/");
      if (!upstream) return;
      try {
        const response = await fetch(upstream.url, {
          headers: upstream.headers,
          signal: AbortSignal.timeout(500),
          redirect: "manual",
        });
        if (response.status > 0 && !isE2BPreviewRelayUnavailable(response)) {
          markReady();
          return;
        }
      } catch {
        // Still booting.
      }
      // Package installation can legitimately take several minutes. Keep the
      // readiness probe alive for the lifetime of this exact preview process,
      // but back off after the first minute to avoid needless provider traffic.
      const delayMs = attempt < 120 ? 500 : 5_000;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  })();
  return { port, label: dev.label };
}

/** Share an in-flight launch so two editor tabs cannot trigger serial restarts. */
export function startDevPreview(
  projectId: string,
  repoPath: string,
  previewCommandOverride: PreviewSettingsInput,
  expectedBindingGeneration?: number,
): Promise<PreviewStartResult> {
  assertProjectWorkspaceAvailable(projectId);
  const existing = previewStartQueues.get(projectId);
  if (existing) return existing;

  const start = Promise.resolve().then(() => {
    assertProjectWorkspaceAvailable(projectId);
    return startDevPreviewNow(
      projectId,
      repoPath,
      previewCommandOverride,
      expectedBindingGeneration,
    );
  });
  previewStartQueues.set(projectId, start);
  void start.then(
    () => {
      if (previewStartQueues.get(projectId) === start) previewStartQueues.delete(projectId);
    },
    () => {
      if (previewStartQueues.get(projectId) === start) previewStartQueues.delete(projectId);
    },
  );
  return start;
}

export type PreviewAddress = { url: string; mode: "host" | "path" };

/**
 * Return the exact browser-facing hostname for framework dev servers that
 * implement their own Host allowlist. Vite consumes this through its official
 * __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS sandbox integration.
 */
export function previewBrowserHostname(
  projectId: string,
  environment: Record<string, string | undefined> = process.env,
): string {
  const hostConfig = getPreviewOriginConfig(environment);
  if (hostConfig) return previewHostnameForProject(projectId, hostConfig, environment);
  const controlUrl = new URL(
    environment.BETTER_AUTH_URL ?? `http://localhost:${environment.PORT ?? "3000"}`,
  );
  return controlUrl.hostname.toLowerCase().replace(/\.$/, "");
}

export function getPreviewAddress(projectId: string, port: number): PreviewAddress {
  const base = (
    process.env.BETTER_AUTH_URL ?? `http://localhost:${process.env.PORT ?? 3000}`
  ).replace(/\/+$/, "");
  const capability = issuePreviewCapability(projectId, port);
  const hostConfig = getPreviewOriginConfig();
  if (hostConfig) {
    const host = previewHostAuthorityForProject(projectId, hostConfig);
    const handoff = issuePreviewHandoff(projectId, port, host);
    return {
      url: buildHostPreviewUrl(projectId, handoff.token, hostConfig),
      mode: "host",
    };
  }
  return { url: `${base}/__preview/${port}/${capability.token}/`, mode: "path" };
}

export function getPreviewUrl(projectId: string, port: number): string {
  return getPreviewAddress(projectId, port).url;
}

export async function pushToGitHub(
  projectId: string,
  repoPath: string,
  branch: string,
  _githubRepoFullName: string,
  author?: { name: string | null; email: string | null } | null,
  commitMessage?: string | null,
  /**
   * Combines the member's committed draft with whatever others published
   * since. Returning a message cancels the publish and leaves the draft
   * committed locally.
   */
  integrateRemote?: (context: {
    git: ReturnType<typeof simpleGitForProject>;
    remoteRef: string;
  }) => Promise<{ ok: true } | { ok: false; message: string }>,
): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
  // Always resolve a short-lived installation token via the GitHub App. We used
  // to accept an explicit `userToken` parameter here and the publish
  // route was passing the signed-in user's OAuth access token, which
  // (a) meant pushes happened under the human's credentials instead
  // of the App's bot identity and (b) exposed the user's broader
  // authorization to repos they didn't necessarily intend to push.
  // The exact-repository installation token is the right credential.
  const access = await resolveProjectGitToken(workspaceProjectId(projectId), "write");

  await scrubGitRemoteCredentials(repoPath, access.fullName);
  const networkGit = simpleGitForNetwork(repoPath, access.token);

  // Commits are always committed by the App's bot (`<slug>[bot]`, shown on
  // github.com with the robot icon). The human who drove the change remains the
  // git author. Fail closed when GitHub cannot verify the bot identity instead
  // of silently creating a human-committed publish.
  const committer: GitCommitIdentity = await requireGithubAppBotIdentity(access.token);
  const g = simpleGitForProject(repoPath, committer);

  const status = await g.status();
  if (!status.isClean()) {
    await g.add("-A");
    // Fall back to a filename-listing message only when no AI-generated
    // message was supplied. The caller (routes/projects.ts publish)
    // generates a real subject + body with Claude Haiku before calling
    // pushToGitHub, so this branch is rarely hit in practice.
    let message = commitMessage?.trim();
    if (!message) {
      const changed = [
        ...status.modified,
        ...status.created,
        ...status.not_added,
        ...status.deleted,
      ];
      const list =
        changed.length <= 3
          ? changed.join(", ")
          : `${changed.slice(0, 3).join(", ")} and ${changed.length - 3} more`;
      message = `Update ${list}`;
    }
    const commitArgs: string[] = [];
    // Attribute authorship to the human who triggered the publish while the
    // verified App bot remains the committer.
    if (author?.name && author?.email) {
      commitArgs.push(`--author=${author.name} <${author.email}>`);
    }
    await g.commit(message, commitArgs);
  }

  const branches = await g.branch(["-r"]);
  const hasRemote = branches.all.includes(`origin/${branch}`);

  if (!hasRemote) {
    try {
      await networkGit.push(["--set-upstream", "origin", branch]);
    } catch {
      await networkGit.push("origin", branch);
    }
    return {
      ok: true,
      message: `Published ${branch} to GitHub. Your host can deploy from this branch.`,
    };
  }

  // Each member publishes from a private draft, so the branch on GitHub has
  // usually moved since this draft was last updated. Fetch it and merge it in
  // before pushing; a plain push would be rejected as non-fast-forward.
  await networkGit.fetch("origin", branch);
  const behind = await g.log({ from: "HEAD", to: `origin/${branch}`, maxCount: 1 });
  if (behind.total > 0) {
    const ahead = await g.log({ from: `origin/${branch}`, to: "HEAD", maxCount: 1 });
    if (ahead.total === 0) {
      await g.raw(["merge", "--ff-only", `origin/${branch}`]);
    } else if (integrateRemote) {
      const integrated = await integrateRemote({ git: g, remoteRef: `origin/${branch}` });
      if (!integrated.ok) return integrated;
    } else {
      return {
        ok: false,
        message: "The site changed on GitHub since this draft was started. Sync it first.",
      };
    }
  }

  const log = await g.log({ from: `origin/${branch}`, to: "HEAD", maxCount: 100 });
  if (log.total === 0) {
    return { ok: false, message: "Nothing new to push, already in sync with GitHub." };
  }

  try {
    await networkGit.push("origin", branch);
  } catch {
    await networkGit.push(["--set-upstream", "origin", branch]);
  }
  return {
    ok: true,
    message: `Published ${log.total} commit(s) to GitHub.`,
  };
}
