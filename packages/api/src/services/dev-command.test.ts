import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveDevCommand } from "./workspace.js";

const tempDirectories: string[] = [];

function makeRepo(files: Record<string, object | string>): string {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "quillra-dev-command-")),
  );
  tempDirectories.push(root);
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

const workspace = () =>
  makeRepo({
    "package.json": { name: "workspace", packageManager: "pnpm@10.11.1" },
    "pnpm-workspace.yaml": "packages:\n  - artifacts/*\n",
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "artifacts/site/package.json": {
      name: "@workspace/site",
      scripts: { dev: "vite --config vite.config.ts --host 0.0.0.0" },
      devDependencies: { vite: "^7.3.0" },
    },
    "artifacts/site/index.html": "",
    "artifacts/tool/package.json": { name: "@workspace/tool", scripts: { dev: "node tool.js" } },
    "artifacts/tool/index.html": "",
  });

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("resolveDevCommand", () => {
  it("starts the detected site of a workspace inside its own folder", () => {
    const dev = resolveDevCommand(workspace(), 4321, null);

    expect(dev.appDir).toBe("artifacts/site");
    expect(dev.label).toBe("Vite in artifacts/site");
    // The package manager comes from the root; the binary runs in the site.
    expect([dev.command, ...dev.args].join(" ")).toContain("corepack pnpm@10.11.1 exec vite");
    expect(dev.args).toEqual(expect.arrayContaining(["--port", "4321"]));
  });

  it("runs the dev script of a pinned package that has no known framework", () => {
    const dev = resolveDevCommand(workspace(), 4321, { appDir: "artifacts/tool" });

    expect(dev.appDir).toBe("artifacts/tool");
    expect([dev.command, ...dev.args].join(" ")).toContain("corepack pnpm@10.11.1 run dev");
    expect(dev.label).toBe("pnpm dev in artifacts/tool");
  });

  it("runs an admin's own command from the repository root", () => {
    for (const settings of [
      "PORT={port} pnpm --filter site dev",
      { devCommand: "PORT=$PORT pnpm --filter site dev", appDir: "artifacts/site" },
    ]) {
      const dev = resolveDevCommand(workspace(), 4321, settings);
      expect(dev).toMatchObject({
        command: "sh",
        args: ["-c", "PORT=4321 pnpm --filter site dev"],
        label: "Custom",
        appDir: "",
      });
    }
  });

  it("keeps a single-app repository at the root", () => {
    const repo = makeRepo({
      "package.json": { name: "site", devDependencies: { astro: "^5.0.0" } },
    });

    expect(resolveDevCommand(repo, 4000, undefined)).toMatchObject({ appDir: "", label: "Astro" });
  });
});
