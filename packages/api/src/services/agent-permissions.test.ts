import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCanUseTool,
  buildConflictResolverCanUseTool,
  fixedSetupArea,
  isClientUploadDestination,
  isClientWritablePath,
} from "./agent-permissions.js";

const tempDirectories: string[] = [];

function makeWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quillra-permissions-"));
  tempDirectories.push(root);
  fs.mkdirSync(path.join(root, "content"));
  fs.mkdirSync(path.join(root, "docs"));
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, ".git"));
  fs.writeFileSync(path.join(root, "content", "page.md"), "hello");
  fs.writeFileSync(path.join(root, ".git", "config"), "[core]\n\thooksPath = /tmp/evil\n");
  fs.writeFileSync(path.join(root, "package.json"), "{}");
  fs.writeFileSync(path.join(root, "src", "index.ts"), "export {};");
  return root;
}

async function check(
  role: "admin" | "editor" | "client",
  workspaceRoot: string,
  toolName: string,
  input: Record<string, unknown>,
  migrationMode = false,
) {
  return buildCanUseTool(role, { workspaceRoot, migrationMode })(toolName, input, {
    toolUseID: "tool-1",
    signal: new AbortController().signal,
  });
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("buildCanUseTool workspace boundary", () => {
  it("allows in-workspace reads and client content edits", async () => {
    const root = makeWorkspace();

    await expect(
      check("admin", root, "Read", { file_path: "content/page.md" }),
    ).resolves.toMatchObject({ behavior: "allow" });
    await expect(
      check("client", root, "Edit", { file_path: path.join(root, "content", "page.md") }),
    ).resolves.toMatchObject({ behavior: "allow" });
  });

  it.each(["admin", "editor", "client"] as const)(
    "denies traversal for the %s role",
    async (role) => {
      const root = makeWorkspace();
      await expect(
        check(role, root, "Read", { file_path: "../../etc/passwd" }),
      ).resolves.toMatchObject({ behavior: "deny" });
    },
  );

  it("keeps the workspace boundary in migration mode", async () => {
    const root = makeWorkspace();

    await expect(
      check(
        "admin",
        root,
        "Write",
        { file_path: path.join(path.dirname(root), "outside.txt") },
        true,
      ),
    ).resolves.toMatchObject({ behavior: "deny" });
  });

  it.each(["admin", "editor", "client"] as const)(
    "denies direct Git metadata access for the %s role",
    async (role) => {
      const root = makeWorkspace();
      await expect(check(role, root, "Read", { file_path: ".git/config" })).resolves.toMatchObject({
        behavior: "deny",
      });
      await expect(
        check(role, root, "Write", { file_path: path.join(root, ".git", "config") }, true),
      ).resolves.toMatchObject({ behavior: "deny" });
    },
  );

  it("applies editor path rules to notebook paths", async () => {
    const root = makeWorkspace();
    fs.mkdirSync(path.join(root, "scripts"));
    fs.writeFileSync(path.join(root, "scripts", "analysis.ipynb"), "{}");
    fs.writeFileSync(path.join(root, "src", "analysis.ipynb"), "{}");

    await expect(
      check("editor", root, "NotebookEdit", { notebook_path: "scripts/analysis.ipynb" }),
    ).resolves.toMatchObject({ behavior: "deny" });
    await expect(
      check("editor", root, "NotebookEdit", { notebook_path: "src/analysis.ipynb" }),
    ).resolves.toMatchObject({ behavior: "allow" });
  });

  it("denies reads through a symlink that points outside the workspace", async () => {
    const root = makeWorkspace();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "quillra-outside-"));
    tempDirectories.push(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
    fs.symlinkSync(outside, path.join(root, "linked"));

    await expect(
      check("admin", root, "Read", { file_path: "linked/secret.txt" }),
    ).resolves.toMatchObject({ behavior: "deny" });
  });

  it("classifies client writes by their canonical target", async () => {
    const root = makeWorkspace();
    fs.symlinkSync("../package.json", path.join(root, "content", "package-alias.json"));

    await expect(
      check("client", root, "Edit", { file_path: "content/../package.json" }),
    ).resolves.toMatchObject({ behavior: "deny" });
    await expect(
      check("client", root, "Edit", { file_path: "content/package-alias.json" }),
    ).resolves.toMatchObject({ behavior: "deny" });
  });

  it("does not let an editor disguise a fixed-setup target behind a symlink", async () => {
    const root = makeWorkspace();
    fs.symlinkSync("../package.json", path.join(root, "docs", "notes.txt"));

    await expect(
      check("editor", root, "Edit", { file_path: "docs/notes.txt" }),
    ).resolves.toMatchObject({ behavior: "deny" });
  });

  it("rejects dangling symlinks that point outside the workspace", async () => {
    const root = makeWorkspace();
    const outsideTarget = path.join(path.dirname(root), "not-created", "secret.md");
    fs.symlinkSync(outsideTarget, path.join(root, "content", "dangling.md"));

    await expect(
      check("client", root, "Write", { file_path: "content/dangling.md" }),
    ).resolves.toMatchObject({ behavior: "deny" });
  });

  it("allows only the project-scoped E2B shell tool for admins and migrations", async () => {
    const root = makeWorkspace();
    for (const command of [
      "npm --version; cat /etc/passwd",
      'node -e "console.log(process.env.ANTHROPIC_API_KEY)"',
      "git -c alias.escape='!sh' escape",
    ]) {
      await expect(check("editor", root, "Bash", { command })).resolves.toMatchObject({
        behavior: "deny",
      });
    }

    await expect(
      check("admin", root, "Bash", { command: "node --version" }),
    ).resolves.toMatchObject({ behavior: "deny" });
    await expect(
      check("editor", root, "Bash", { command: "node --version" }, true),
    ).resolves.toMatchObject({ behavior: "deny" });
    await expect(
      check("admin", root, "mcp__quillra-execution__bash", {
        command: "node --version",
      }),
    ).resolves.toMatchObject({ behavior: "allow" });
    await expect(
      check("editor", root, "mcp__quillra-execution__bash", { command: "node --version" }, true),
    ).resolves.toMatchObject({ behavior: "allow" });
    await expect(
      check("client", root, "mcp__quillra-execution__bash", {
        command: "node --version",
      }),
    ).resolves.toMatchObject({ behavior: "deny" });
  });

  it("fails closed for unknown tools while permitting attachment promotion", async () => {
    const root = makeWorkspace();
    await expect(check("admin", root, "FutureDangerousTool", {})).resolves.toMatchObject({
      behavior: "deny",
    });
    await expect(
      check("client", root, "mcp__quillra-execution__promote_attachment", {
        source: ".quillra-temp/upload.png",
        destination: "public/upload.png",
      }),
    ).resolves.toMatchObject({ behavior: "allow" });
  });

  it("allows pathless searches but denies escaping glob patterns", async () => {
    const root = makeWorkspace();

    await expect(check("client", root, "Grep", { pattern: "hello" })).resolves.toMatchObject({
      behavior: "allow",
    });
    await expect(check("admin", root, "Glob", { pattern: "../../**/*" })).resolves.toMatchObject({
      behavior: "deny",
    });
  });
});

describe("fixed project setup", () => {
  const siteFiles = [
    "src/components/Hero.tsx",
    "src/pages/index.astro",
    "src/pages/preise.tsx",
    "src/styles/global.css",
    "src/content/de/entdecken.json",
    "src/scripts/menu.ts",
    "app/about/page.tsx",
    "public/images/hero.webp",
    "content/blog/spring.md",
    "index.html",
    "artifacts/camping-gerli/src/pages/home.tsx",
    "artifacts/camping-gerli/public/images/pool.jpg",
  ];
  const fixedFiles: Array<[string, string]> = [
    [".github/workflows/deploy.yml", "hidden"],
    [".env", "hidden"],
    ["public/.htaccess", "hidden"],
    ["Dockerfile", "pipeline"],
    ["docker-compose.yml", "pipeline"],
    ["railway.json", "pipeline"],
    ["vercel.json", "pipeline"],
    ["netlify.toml", "pipeline"],
    ["scripts/build.mjs", "pipeline"],
    ["src/deploy.sh", "pipeline"],
    ["package.json", "dependencies"],
    ["pnpm-lock.yaml", "dependencies"],
    ["artifacts/camping-gerli/package.json", "dependencies"],
    ["src/node_modules/left-pad/index.js", "dependencies"],
    ["vite.config.ts", "configuration"],
    ["astro.config.mjs", "configuration"],
    ["tailwind.config.js", "configuration"],
    ["tsconfig.json", "configuration"],
    ["tsconfig.app.json", "configuration"],
    ["src/pages/api/contact.ts", "server"],
    ["app/api/contact/route.ts", "server"],
    ["src/middleware.ts", "server"],
    ["src/routes/+page.server.ts", "server"],
    ["src/server/db.ts", "server"],
    ["artifacts/api-server/src/index.ts", "server"],
    ["netlify/functions/send.ts", "server"],
  ];

  it.each(siteFiles)("treats %s as site material a client may change", async (file) => {
    const root = makeWorkspace();
    expect(fixedSetupArea(file)).toBeNull();
    expect(isClientWritablePath(file)).toBe(true);
    await expect(check("client", root, "Write", { file_path: file })).resolves.toMatchObject({
      behavior: "allow",
    });
    await expect(check("editor", root, "Write", { file_path: file })).resolves.toMatchObject({
      behavior: "allow",
    });
  });

  it.each(fixedFiles)("keeps %s fixed for clients and editors (%s)", async (file, area) => {
    const root = makeWorkspace();
    expect(fixedSetupArea(file)).toBe(area);
    for (const role of ["client", "editor"] as const) {
      const result = await check(role, root, "Write", { file_path: file });
      expect(result).toMatchObject({ behavior: "deny" });
      expect(result.behavior === "deny" && result.message).toMatch(/fixed by design/i);
      expect(result.behavior === "deny" && result.message).toMatch(/tell the user/i);
    }
    await expect(check("admin", root, "Write", { file_path: file })).resolves.toMatchObject({
      behavior: "allow",
    });
  });

  it("holds clients to site folders and known file types", async () => {
    const root = makeWorkspace();
    for (const file of ["README.md", "notes/todo.md", "src/tool.py", "src/data.sqlite"]) {
      expect(isClientWritablePath(file)).toBe(false);
      await expect(check("client", root, "Write", { file_path: file })).resolves.toMatchObject({
        behavior: "deny",
      });
    }
    // Editors are not limited to site folders, only by the fixed setup.
    await expect(check("editor", root, "Write", { file_path: "README.md" })).resolves.toMatchObject(
      { behavior: "allow" },
    );
  });

  it("tells the agent that commands are part of the fixed setup", async () => {
    const root = makeWorkspace();
    for (const role of ["client", "editor"] as const) {
      const result = await check(role, root, "Bash", { command: "npm install swiper" });
      expect(result).toMatchObject({ behavior: "deny" });
      expect(result.behavior === "deny" && result.message).toMatch(/fixed by design/i);
    }
  });

  it("gives every role the preview diagnostics tools", async () => {
    const root = makeWorkspace();
    for (const role of ["admin", "editor", "client"] as const) {
      await expect(
        check(role, root, "mcp__quillra-diagnostics__get_preview_status", {}),
      ).resolves.toMatchObject({ behavior: "allow" });
    }
  });

  it("accepts client uploads as content or media only", () => {
    expect(isClientUploadDestination("public/images/hero.png")).toBe(true);
    expect(isClientUploadDestination("public/downloads/brochure.pdf")).toBe(true);
    expect(isClientUploadDestination("src/content/menu.json")).toBe(true);
    expect(isClientUploadDestination("src/components/Hero.tsx")).toBe(false);
    expect(isClientUploadDestination("assets/payload.js")).toBe(false);
    expect(isClientUploadDestination("package.json")).toBe(false);
  });
});

describe("buildConflictResolverCanUseTool", () => {
  it("allows only exact conflicted files through Read, Edit, and Write", async () => {
    const root = makeWorkspace();
    const canUseTool = buildConflictResolverCanUseTool(root, ["src/index.ts"]);
    const call = (toolName: string, input: Record<string, unknown>) =>
      canUseTool(toolName, input, {
        toolUseID: "conflict-tool",
        signal: new AbortController().signal,
      });

    await expect(call("Read", { file_path: "src/index.ts" })).resolves.toMatchObject({
      behavior: "allow",
    });
    await expect(
      call("Edit", { file_path: path.join(root, "src", "index.ts") }),
    ).resolves.toMatchObject({ behavior: "allow" });
    await expect(call("Write", { file_path: "package.json" })).resolves.toMatchObject({
      behavior: "deny",
    });
    await expect(call("Bash", { command: "git add src/index.ts" })).resolves.toMatchObject({
      behavior: "deny",
    });
    await expect(call("Glob", { pattern: "**/*" })).resolves.toMatchObject({
      behavior: "deny",
    });
  });

  it("rejects path aliases to files outside the exact conflict set", async () => {
    const root = makeWorkspace();
    fs.symlinkSync("../package.json", path.join(root, "src", "alias.ts"));
    const canUseTool = buildConflictResolverCanUseTool(root, ["src/index.ts"]);

    await expect(
      canUseTool(
        "Edit",
        { file_path: "src/alias.ts" },
        {
          toolUseID: "conflict-tool",
          signal: new AbortController().signal,
        },
      ),
    ).resolves.toMatchObject({ behavior: "deny" });
  });

  it("does not treat a conflicted symlink as permission to edit its target", async () => {
    const root = makeWorkspace();
    fs.symlinkSync("../package.json", path.join(root, "src", "alias.ts"));
    const canUseTool = buildConflictResolverCanUseTool(root, ["src/alias.ts"]);

    await expect(
      canUseTool(
        "Edit",
        { file_path: "src/alias.ts" },
        {
          toolUseID: "conflict-tool",
          signal: new AbortController().signal,
        },
      ),
    ).resolves.toMatchObject({ behavior: "deny" });
  });
});
