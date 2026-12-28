import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type SimpleGit, simpleGit } from "simple-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.hoisted(() => vi.fn());

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: queryMock,
}));

import { mergeRemoteRef } from "./sync.js";

/**
 * These tests run real Git against a local bare repository that stands in for
 * GitHub. Two shallow clones play two members' drafts, exactly like the
 * depth-1 clones Quillra creates.
 */
let root: string;
let originPath: string;

async function configure(git: SimpleGit, name: string): Promise<void> {
  await git.addConfig("user.name", name);
  await git.addConfig("user.email", `${name}@example.test`);
  await git.addConfig("commit.gpgsign", "false");
}

async function cloneDraft(name: string): Promise<{ git: SimpleGit; dir: string }> {
  const dir = path.join(root, name);
  await simpleGit().clone(`file://${originPath}`, dir, [
    "--branch",
    "main",
    "--single-branch",
    "--depth",
    "1",
  ]);
  const git = simpleGit(dir);
  await configure(git, name);
  return { git, dir };
}

async function commitFile(
  draft: { git: SimpleGit; dir: string },
  file: string,
  content: string,
  message: string,
): Promise<void> {
  fs.writeFileSync(path.join(draft.dir, file), content);
  await draft.git.add("-A");
  await draft.git.commit(message);
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "quillra-publish-merge-"));
  originPath = path.join(root, "origin.git");
  await simpleGit().init(["--bare", "--initial-branch=main", originPath]);

  const seedDir = path.join(root, "seed");
  await simpleGit().clone(`file://${originPath}`, seedDir);
  const seed = simpleGit(seedDir);
  await configure(seed, "seed");
  await seed.raw(["checkout", "-B", "main"]);
  fs.writeFileSync(path.join(seedDir, "home.md"), "# Home\n\nWelcome.\n");
  fs.writeFileSync(path.join(seedDir, "prices.md"), "# Prices\n\nAdult: 8\n");
  await seed.add("-A");
  await seed.commit("Initial site");
  await seed.push("origin", "main");

  queryMock.mockReset();
  vi.stubEnv("QUILLRA_ENCRYPTION_KEY", "ab".repeat(32));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("combining a draft with newer published changes", () => {
  it("merges changes that two members made to different parts of the site", async () => {
    const alice = await cloneDraft("alice");
    const bob = await cloneDraft("bob");

    await commitFile(alice, "home.md", "# Home\n\nWelcome to spring.\n", "Update the greeting");
    await alice.git.push("origin", "main");

    await commitFile(bob, "prices.md", "# Prices\n\nAdult: 9\n", "Raise the adult price");
    await bob.git.fetch("origin", "main");
    const outcome = await mergeRemoteRef(bob.git, bob.dir, "origin/main", {
      abortOnFailure: true,
    });

    expect(outcome.state).toBe("merged_clean");
    expect(fs.readFileSync(path.join(bob.dir, "home.md"), "utf8")).toContain("spring");
    expect(fs.readFileSync(path.join(bob.dir, "prices.md"), "utf8")).toContain("Adult: 9");

    // The merged result is a fast-forward for the published branch.
    await bob.git.push("origin", "main");
    const published = simpleGit(originPath);
    expect(await published.raw(["show", "main:home.md"])).toContain("spring");
    expect(await published.raw(["show", "main:prices.md"])).toContain("Adult: 9");
  });

  it("leaves the draft untouched when overlapping changes cannot be combined", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const alice = await cloneDraft("alice");
    const bob = await cloneDraft("bob");

    await commitFile(alice, "prices.md", "# Prices\n\nAdult: 10\n", "Alice sets the price");
    await alice.git.push("origin", "main");

    await commitFile(bob, "prices.md", "# Prices\n\nAdult: 12\n", "Bob sets the price");
    const bobHead = (await bob.git.revparse(["HEAD"])).trim();
    await bob.git.fetch("origin", "main");
    const outcome = await mergeRemoteRef(bob.git, bob.dir, "origin/main", {
      abortOnFailure: true,
    });

    expect(outcome).toMatchObject({
      state: "conflicts_unresolved",
      conflictedFiles: ["prices.md"],
    });
    expect(queryMock).not.toHaveBeenCalled();
    // The merge was rolled back: Bob's commit and file are exactly as before.
    expect((await bob.git.revparse(["HEAD"])).trim()).toBe(bobHead);
    expect((await bob.git.status()).isClean()).toBe(true);
    expect(fs.existsSync(path.join(bob.dir, ".git", "MERGE_HEAD"))).toBe(false);
    expect(fs.readFileSync(path.join(bob.dir, "prices.md"), "utf8")).toBe(
      "# Prices\n\nAdult: 12\n",
    );
  });

  it("commits a merge that the conflict resolver completed", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const alice = await cloneDraft("alice");
    const bob = await cloneDraft("bob");

    await commitFile(alice, "prices.md", "# Prices\n\nAdult: 10\n", "Alice sets the price");
    await alice.git.push("origin", "main");
    await commitFile(bob, "prices.md", "# Prices\n\nAdult: 8\nChild: 4\n", "Bob adds children");

    // Stand-in for the resolver agent: it rewrites the conflicted file.
    queryMock.mockImplementation(({ options }: { options: { cwd: string } }) => {
      return (async function* () {
        fs.writeFileSync(path.join(options.cwd, "prices.md"), "# Prices\n\nAdult: 10\nChild: 4\n");
        yield { type: "result" };
      })();
    });

    await bob.git.fetch("origin", "main");
    const outcome = await mergeRemoteRef(bob.git, bob.dir, "origin/main", {
      abortOnFailure: true,
    });

    expect(outcome).toMatchObject({ state: "conflicts_resolved", resolvedFiles: ["prices.md"] });
    expect((await bob.git.status()).isClean()).toBe(true);
    expect(await bob.git.raw(["show", "HEAD:prices.md"])).toBe("# Prices\n\nAdult: 10\nChild: 4\n");
    // A merge commit that contains both members' work, so pushing it is a
    // fast-forward for the published branch.
    const parents = (await bob.git.raw(["rev-list", "--parents", "-n", "1", "HEAD"])).trim();
    expect(parents.split(" ")).toHaveLength(3);
    expect((await bob.git.raw(["rev-list", "--count", "HEAD..origin/main"])).trim()).toBe("0");
  });
});
