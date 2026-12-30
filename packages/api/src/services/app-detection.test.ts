import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectAppCandidates,
  isUsableAppDir,
  normalizeAppDir,
  parsePnpmWorkspacePackages,
  selectApp,
} from "./app-detection.js";
import { detectFramework } from "./framework.js";

const tempDirectories: string[] = [];

type Files = Record<string, string | object>;

function makeRepo(name: string, files: Files): string {
  const parent = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "quillra-app-detection-")),
  );
  tempDirectories.push(parent);
  const root = path.join(parent, name);
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

const viteSite = (name: string) => ({
  name,
  scripts: { dev: "vite --config vite.config.ts --host 0.0.0.0" },
  dependencies: { react: "19.1.0" },
  devDependencies: { vite: "^7.3.0" },
});

/** The layout app builders such as Replit generate. */
function generatedWorkspace(): string {
  return makeRepo("camping-gerli-site", {
    "package.json": { name: "workspace", scripts: { build: "pnpm -r run build" } },
    "pnpm-workspace.yaml":
      "packages:\n  - artifacts/*\n  - lib/*\n  - scripts\n\ncatalog:\n  vite: ^7.3.0\n",
    "artifacts/camping-gerli/package.json": viteSite("@workspace/camping-gerli"),
    "artifacts/camping-gerli/index.html": "<html></html>",
    "artifacts/camping-gerli/src/main.tsx": "",
    "artifacts/camping-gerli/src/pages/home.tsx": "",
    "artifacts/mockup-sandbox/package.json": viteSite("@workspace/mockup-sandbox"),
    "artifacts/mockup-sandbox/index.html": "<html></html>",
    "artifacts/api-server/package.json": {
      name: "@workspace/api-server",
      scripts: { dev: "node dist/index.mjs" },
      dependencies: { express: "^5.0.0" },
    },
    "lib/db/package.json": { name: "@workspace/db", dependencies: { "drizzle-orm": "^0.45.0" } },
    "scripts/package.json": { name: "@workspace/scripts", scripts: { dev: "tsx run.ts" } },
  });
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("finding the site in a repository", () => {
  it("keeps a single-app repository at its root", () => {
    const repo = makeRepo("site", { "package.json": viteSite("site"), "index.html": "" });

    expect(selectApp(repo)).toMatchObject({ appDir: "", source: "root", ambiguous: false });
    expect(detectFramework(repo).assetsDir).toBe("public/images");
  });

  it("picks the website package of a generated workspace", () => {
    const repo = generatedWorkspace();

    const selection = selectApp(repo);
    expect(selection).toMatchObject({
      appDir: "artifacts/camping-gerli",
      source: "detected",
      ambiguous: false,
    });
    // The API server, the shared library and the scripts package are not sites.
    expect(selection.candidates.map((candidate) => candidate.dir)).toEqual([
      "artifacts/camping-gerli",
      "artifacts/mockup-sandbox",
    ]);
    expect(selection.candidates[0]?.packageName).toBe("@workspace/camping-gerli");
  });

  it("stores uploads inside the detected site", () => {
    const repo = generatedWorkspace();

    expect(detectFramework(repo)).toMatchObject({
      id: "vite",
      assetsDir: "artifacts/camping-gerli/public/images",
    });
    expect(detectFramework(repo, "artifacts/mockup-sandbox").assetsDir).toBe(
      "artifacts/mockup-sandbox/public/images",
    );
  });

  it("notices a manifest that changes after the first detection", () => {
    const repo = makeRepo("plain", { "package.json": { name: "plain" } });
    expect(detectFramework(repo).id).toBe("unknown");

    const manifest = path.join(repo, "package.json");
    fs.writeFileSync(manifest, JSON.stringify(viteSite("plain")));
    fs.utimesSync(manifest, new Date(), new Date(Date.now() + 5_000));
    expect(detectFramework(repo).id).toBe("vite");
  });

  it("reads npm and yarn workspaces from package.json", () => {
    const repo = makeRepo("mono", {
      "package.json": { name: "mono", workspaces: { packages: ["apps/*", "!apps/legacy"] } },
      "apps/web/package.json": {
        name: "web",
        scripts: { dev: "next dev" },
        dependencies: { next: "16.0.0" },
      },
      "apps/legacy/package.json": viteSite("legacy"),
    });

    const selection = selectApp(repo);
    expect(selection.appDir).toBe("apps/web");
    expect(selection.candidates.map((candidate) => candidate.dir)).toEqual(["apps/web"]);
    expect(selection.candidates[0]?.framework?.id).toBe("next");
  });

  it("reports when two packages are equally likely", () => {
    const repo = makeRepo("mono", {
      "package.json": { name: "mono", workspaces: ["apps/*"] },
      "apps/one/package.json": viteSite("one"),
      "apps/two/package.json": viteSite("two"),
    });

    expect(selectApp(repo)).toMatchObject({ appDir: "apps/one", ambiguous: true });
  });

  it("uses a pinned folder and ignores an unusable one", () => {
    const repo = generatedWorkspace();
    fs.mkdirSync(path.join(repo, ".hidden"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "quillra-outside-"));
    tempDirectories.push(outside);
    fs.writeFileSync(path.join(outside, "package.json"), JSON.stringify(viteSite("outside")));
    fs.symlinkSync(outside, path.join(repo, "artifacts", "linked"));

    expect(selectApp(repo, "artifacts/mockup-sandbox/")).toMatchObject({
      appDir: "artifacts/mockup-sandbox",
      source: "pinned",
    });
    for (const unusable of ["../elsewhere", "/etc", ".hidden", "artifacts/linked", "missing"]) {
      expect(isUsableAppDir(repo, normalizeAppDir(unusable)), unusable).toBe(false);
      expect(selectApp(repo, unusable).appDir, unusable).toBe("artifacts/camping-gerli");
    }
    // A symlinked workspace package is never treated as a candidate.
    expect(detectAppCandidates(repo).map((candidate) => candidate.dir)).not.toContain(
      "artifacts/linked",
    );
  });

  it("falls back to the root when nothing looks like a website", () => {
    const repo = makeRepo("library", {
      "package.json": { name: "library", workspaces: ["packages/*"] },
      "packages/core/package.json": { name: "core" },
    });

    expect(selectApp(repo)).toMatchObject({ appDir: "", source: "root", candidates: [] });
  });
});

describe("pnpm workspace file", () => {
  it("reads block and inline package lists and stops at the next key", () => {
    expect(
      parsePnpmWorkspacePackages(
        "# comment\npackages:\n  - 'apps/*'\n  - \"packages/**\" # trailing\n  - '!apps/old'\ncatalog:\n  - not-a-package\n",
      ),
    ).toEqual(["apps/*", "packages/**", "!apps/old"]);
    expect(parsePnpmWorkspacePackages("packages: [apps/*, 'site']\nother: 1\n")).toEqual([
      "apps/*",
      "site",
    ]);
    expect(parsePnpmWorkspacePackages("catalog:\n  vite: 7\n")).toEqual([]);
  });
});
