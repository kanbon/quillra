/**
 * Framework detection, thin wrapper around the central registry.
 *
 * The registry in framework-registry.ts is the single source of truth for
 * every framework Quillra supports (label, icon, dev command, assets dir,
 * detection rules). This file just inspects a cloned repo on disk and
 * matches it against the registry, with mtime-based caching.
 */
import fs from "node:fs";
import path from "node:path";
import { joinAppPath, selectApp } from "./app-detection.js";
import { type FrameworkDef, detectFromManifest } from "./framework-registry.js";
import { readProjectPackageJson } from "./project-manifest.js";

export type FrameworkInfo = {
  id: string;
  label: string;
  iconSlug: string;
  color: string;
  /** Repo-relative directory where new image assets should be written */
  assetsDir: string;
  /** True if the framework produces optimised image variants at build time */
  optimizes: boolean;
};

const UNKNOWN: FrameworkInfo = {
  id: "unknown",
  label: "Static site",
  iconSlug: "html5",
  color: "#737373",
  assetsDir: "images",
  optimizes: false,
};

function defToInfo(def: FrameworkDef): FrameworkInfo {
  return {
    id: def.id,
    label: def.label,
    iconSlug: def.iconSlug,
    color: def.color,
    assetsDir: def.assetsDir,
    optimizes: def.optimizes,
  };
}

type CacheEntry = { stamp: string; info: FrameworkInfo };
const cache = new Map<string, CacheEntry>();

function manifestStamp(directory: string): number {
  try {
    const info = fs.lstatSync(path.join(directory, "package.json"));
    return info.isFile() && !info.isSymbolicLink() ? info.mtimeMs : 0;
  } catch {
    return 0;
  }
}

function fileStamp(file: string): number {
  try {
    return fs.lstatSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Detect the framework of a project's site. In a workspace repository the
 * site is one package (see services/app-detection.ts); its asset folder is
 * returned relative to the repository root so uploads land inside the site.
 * `pinnedAppDir` is the project's own setting and skips the detection.
 *
 * Cached per repository and setting, and refreshed whenever the root
 * manifest, the workspace file or the site's manifest changes.
 */
export function detectFramework(repoPath: string, pinnedAppDir?: string | null): FrameworkInfo {
  const cacheKey = `${repoPath}\0${pinnedAppDir ?? ""}`;
  const rootStamp = `${manifestStamp(repoPath)}:${fileStamp(path.join(repoPath, "pnpm-workspace.yaml"))}`;
  const cached = cache.get(cacheKey);
  if (cached?.stamp.startsWith(`${rootStamp}|`)) {
    const [, appDir = "", appStamp] = cached.stamp.split("|");
    if (String(manifestStamp(path.join(repoPath, appDir))) === appStamp) return cached.info;
  }

  const { appDir } = selectApp(repoPath, pinnedAppDir);
  const appPath = appDir === "" ? repoPath : path.join(repoPath, appDir);
  const def = detectFromManifest({ packageJson: readProjectPackageJson(appPath) });
  const base = def ? defToInfo(def) : UNKNOWN;
  const info = { ...base, assetsDir: joinAppPath(appDir, base.assetsDir) };
  cache.set(cacheKey, { stamp: `${rootStamp}|${appDir}|${manifestStamp(appPath)}`, info });
  return info;
}
