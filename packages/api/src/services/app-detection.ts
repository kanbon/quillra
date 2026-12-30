/**
 * Finds the website inside a repository.
 *
 * Many repositories are workspaces: the root `package.json` only wires
 * packages together, and the site lives in a subfolder next to an API server,
 * shared libraries or mock-up packages. Quillra needs to know which folder is
 * the site to start its dev server and to store uploaded images.
 *
 * Detection is deterministic and reads only manifests:
 *   1. list the root and every workspace package,
 *   2. keep the ones that look like a website (a known web framework, or a
 *      `dev` script next to an `index.html`),
 *   3. score them and pick the best one.
 * An admin can pin the folder per project, which skips the scoring.
 */
import fs from "node:fs";
import path from "node:path";
import { assertProjectDirectory, readProjectFile } from "../lib/project-files.js";
import { detectFromManifest, type FrameworkDef } from "./framework-registry.js";
import { type ProjectPackageJson, readProjectPackageJson } from "./project-manifest.js";

const MAX_WORKSPACE_PACKAGES = 200;
const MAX_GLOB_DEPTH = 4;
const IGNORED_DIRECTORIES = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo"]);

export type AppCandidate = {
  /** Repo-relative folder with forward slashes; "" is the repository root. */
  dir: string;
  packageName: string | null;
  framework: FrameworkDef | null;
  hasDevScript: boolean;
  score: number;
};

export type AppSelection = {
  /** The folder Quillra treats as the site. "" is the repository root. */
  appDir: string;
  /** How the folder was chosen. */
  source: "pinned" | "detected" | "root";
  /** True when another folder scored as high as the chosen one. */
  ambiguous: boolean;
  candidates: AppCandidate[];
};

/** Normalize a repo-relative folder: forward slashes, no leading "./", no trailing slash. */
export function normalizeAppDir(value: string | null | undefined): string {
  const normalized = (value ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  return normalized === "." ? "" : normalized;
}

/** True when the folder is safe to use: inside the repo, no dot segments, no symlink hops. */
export function isUsableAppDir(repoPath: string, appDir: string): boolean {
  if (appDir === "") return true;
  if (appDir.length > 300 || appDir.startsWith("/") || /(^|\/)\.\.?(\/|$)/.test(appDir)) {
    return false;
  }
  if (appDir.split("/").some((segment) => segment.startsWith("."))) return false;
  try {
    assertProjectDirectory(repoPath, appDir);
    return true;
  } catch {
    return false;
  }
}

function readTextFile(repoPath: string, file: string): string | null {
  try {
    const content = readProjectFile(repoPath, file);
    return content.length > 256 * 1024 ? null : content.toString("utf8");
  } catch {
    return null;
  }
}

/** The `packages:` list of a pnpm-workspace.yaml, without pulling in a YAML parser. */
export function parsePnpmWorkspacePackages(yaml: string): string[] {
  const patterns: string[] = [];
  let inPackages = false;
  for (const rawLine of yaml.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, "");
    if (/^packages\s*:/.test(line)) {
      inPackages = true;
      const inline = /^packages\s*:\s*\[(.*)\]\s*$/.exec(line);
      if (inline?.[1]) {
        for (const item of inline[1].split(",")) {
          const value = item.trim().replace(/^['"]|['"]$/g, "");
          if (value) patterns.push(value);
        }
        inPackages = false;
      }
      continue;
    }
    if (!inPackages) continue;
    const item = /^\s+-\s+(.+?)\s*$/.exec(line);
    if (item?.[1]) {
      patterns.push(item[1].replace(/^['"]|['"]$/g, ""));
      continue;
    }
    // A new top-level key ends the list.
    if (/^\S/.test(line)) inPackages = false;
  }
  return patterns;
}

function workspacePatterns(repoPath: string, rootManifest: ProjectPackageJson | null): string[] {
  const patterns: string[] = [];
  const yaml = readTextFile(repoPath, "pnpm-workspace.yaml");
  if (yaml) patterns.push(...parsePnpmWorkspacePackages(yaml));
  const workspaces = (rootManifest as { workspaces?: unknown } | null)?.workspaces;
  const declared = Array.isArray(workspaces)
    ? workspaces
    : workspaces && typeof workspaces === "object"
      ? (workspaces as { packages?: unknown }).packages
      : null;
  if (Array.isArray(declared)) {
    for (const pattern of declared) if (typeof pattern === "string") patterns.push(pattern);
  }
  return patterns;
}

function listDirectories(repoPath: string, dir: string): string[] {
  let absolute: string;
  try {
    absolute = dir === "" ? repoPath : assertProjectDirectory(repoPath, dir);
  } catch {
    return [];
  }
  try {
    return fs
      .readdirSync(absolute, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.isSymbolicLink() &&
          !entry.name.startsWith(".") &&
          !IGNORED_DIRECTORIES.has(entry.name),
      )
      .map((entry) => (dir === "" ? entry.name : `${dir}/${entry.name}`));
  } catch {
    return [];
  }
}

/** Expand one workspace pattern such as `apps/*`, `packages/**` or `site`. */
function expandPattern(repoPath: string, pattern: string): string[] {
  const segments = normalizeAppDir(pattern).split("/").filter(Boolean);
  let current = [""];
  for (const [index, segment] of segments.entries()) {
    if (index >= MAX_GLOB_DEPTH) break;
    const next: string[] = [];
    for (const base of current) {
      if (segment === "**") {
        // Every folder below `base`, up to the depth limit.
        let frontier = [base];
        for (let depth = 0; depth < MAX_GLOB_DEPTH; depth += 1) {
          frontier = frontier.flatMap((dir) => listDirectories(repoPath, dir));
          next.push(...frontier);
        }
      } else if (segment.includes("*")) {
        const matcher = new RegExp(
          `^${segment
            .split("*")
            .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
            .join("[^/]*")}$`,
        );
        next.push(
          ...listDirectories(repoPath, base).filter((dir) =>
            matcher.test(dir.split("/").at(-1) ?? ""),
          ),
        );
      } else if (!segment.startsWith(".")) {
        next.push(base === "" ? segment : `${base}/${segment}`);
      }
    }
    current = next.slice(0, MAX_WORKSPACE_PACKAGES);
  }
  return current;
}

function workspacePackageDirs(repoPath: string, rootManifest: ProjectPackageJson | null): string[] {
  const included = new Set<string>();
  const excluded = new Set<string>();
  for (const pattern of workspacePatterns(repoPath, rootManifest)) {
    const negated = pattern.startsWith("!");
    for (const dir of expandPattern(repoPath, negated ? pattern.slice(1) : pattern)) {
      (negated ? excluded : included).add(dir);
    }
  }
  return [...included]
    .filter((dir) => dir !== "" && !excluded.has(dir) && isUsableAppDir(repoPath, dir))
    .slice(0, MAX_WORKSPACE_PACKAGES);
}

function fileExists(repoPath: string, file: string): boolean {
  try {
    const info = fs.lstatSync(path.join(repoPath, file));
    return info.isFile();
  } catch {
    return false;
  }
}

const SERVER_ONLY_DEPENDENCIES = ["express", "fastify", "koa", "@nestjs/core", "@hono/node-server"];
const UNLIKELY_SITE_NAME =
  /(^|[-_/@])(mock-?ups?|sandbox|playground|storybook|examples?|demo|e2e|tests?|docs?|api|server|backend|scripts?|tools?|config|lib|shared|utils?)($|[-_/])/i;

function describeCandidate(repoPath: string, dir: string): AppCandidate | null {
  const manifest = readProjectPackageJson(dir === "" ? repoPath : path.join(repoPath, dir));
  if (!manifest) return null;
  const framework = detectFromManifest({ packageJson: manifest });
  const hasDevScript = typeof manifest.scripts?.dev === "string";
  const hasIndexHtml = fileExists(repoPath, dir === "" ? "index.html" : `${dir}/index.html`);
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  const serverOnly = !framework && SERVER_ONLY_DEPENDENCIES.some((name) => name in dependencies);
  // A site needs something to serve: a web framework, or a dev script with an
  // HTML entry point. Plain libraries and API servers are not candidates.
  if (serverOnly || (!framework && !(hasDevScript && hasIndexHtml))) return null;

  const packageName =
    typeof (manifest as { name?: unknown }).name === "string"
      ? (manifest as { name: string }).name
      : null;
  let score = 0;
  if (framework) score += 10;
  if (hasDevScript) score += 3;
  if (hasIndexHtml) score += 2;
  if (fileExists(repoPath, dir === "" ? "src/main.tsx" : `${dir}/src/main.tsx`)) score += 1;
  for (const pagesDir of ["src/pages", "src/app", "app", "pages", "src/routes"]) {
    try {
      assertProjectDirectory(repoPath, dir === "" ? pagesDir : `${dir}/${pagesDir}`);
      score += 2;
      break;
    } catch {
      // Not present.
    }
  }
  if (UNLIKELY_SITE_NAME.test(dir) || (packageName && UNLIKELY_SITE_NAME.test(packageName))) {
    score -= 6;
  }
  // The folder that shares the repository's name is usually the product.
  const repoName = path.basename(repoPath).toLowerCase();
  const leaf = (dir.split("/").at(-1) ?? "").toLowerCase();
  if (leaf && (repoName.includes(leaf) || leaf.includes(repoName))) score += 2;
  return { dir, packageName, framework, hasDevScript, score };
}

/** Every folder in the repository that looks like a website, best first. */
export function detectAppCandidates(repoPath: string): AppCandidate[] {
  const rootManifest = readProjectPackageJson(repoPath);
  const dirs = ["", ...workspacePackageDirs(repoPath, rootManifest)];
  const candidates: AppCandidate[] = [];
  for (const dir of new Set(dirs)) {
    const candidate = describeCandidate(repoPath, dir);
    if (candidate) candidates.push(candidate);
  }
  return candidates.sort(
    (a, b) => b.score - a.score || a.dir.length - b.dir.length || a.dir.localeCompare(b.dir),
  );
}

/**
 * Decide which folder is the site. A pinned folder wins when it is usable. A
 * root that is itself a website keeps today's behaviour. Otherwise the best
 * workspace package is used, and the root is the fallback.
 */
export function selectApp(repoPath: string, pinnedAppDir?: string | null): AppSelection {
  const candidates = detectAppCandidates(repoPath);
  const pinned = normalizeAppDir(pinnedAppDir);
  if (pinnedAppDir != null && pinnedAppDir !== "" && isUsableAppDir(repoPath, pinned)) {
    return { appDir: pinned, source: "pinned", ambiguous: false, candidates };
  }
  const root = candidates.find((candidate) => candidate.dir === "");
  if (root?.framework) {
    return { appDir: "", source: "root", ambiguous: false, candidates };
  }
  const [best, second] = candidates;
  if (!best || best.score <= 0) {
    return { appDir: "", source: "root", ambiguous: false, candidates };
  }
  return {
    appDir: best.dir,
    source: best.dir === "" ? "root" : "detected",
    ambiguous: Boolean(second && second.score === best.score),
    candidates,
  };
}

/** Join an app folder and a path inside it into a repo-relative path. */
export function joinAppPath(appDir: string, relative: string): string {
  return appDir === "" ? relative : `${appDir}/${relative}`;
}
