import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "bun";
import { committedPreview } from "../../../skills/simple-changes/scripts/lib/committed-preview.ts";
import { EXIT_CODES } from "../../../skills/simple-changes/scripts/lib/errors.ts";
import { DEFAULT_POLICY } from "../../../skills/simple-changes/scripts/lib/policy.ts";
import {
  claimWorktree,
  worktreeCoordinationPath,
} from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

const fixtures: TestRepository[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.cleanup();
  }
});
const cli = resolve(
  import.meta.dir,
  "../../../skills/simple-changes/scripts/simple-changes.ts"
);
const config = ".simple-changes.json";

const fixtureFor = (
  edit: (author: string) => void = (author) =>
    writeFixture(author, "ui.txt", "approved\n")
) => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  const { root } = fixture;
  writeFixture(root, config, JSON.stringify(DEFAULT_POLICY));
  git(root, ["add", config]);
  git(root, ["commit", "-m", "Save policy"]);
  const base = git(root, ["rev-parse", "HEAD"]);
  git(root, ["branch", "sibling"]);
  const worktree = resolve(fixture.base, "author");
  git(root, ["worktree", "add", "-b", "feature", worktree]);
  edit(worktree);
  git(worktree, ["add", "-A"]);
  git(worktree, ["commit", "-m", "Approved feature"]);
  const head = git(worktree, ["rev-parse", "HEAD"]);
  const { claimId } = claimWorktree(root, "author", worktree, "test");
  writeFixture(root, config, JSON.stringify(DEFAULT_POLICY, null, 2));
  writeFixture(root, "local.txt", "preserve\n");
  return {
    base,
    claimId,
    head,
    repo: root,
    target: "refs/heads/main",
    worktree,
  };
};

const run = (
  {
    repo,
    worktree,
    head,
    base,
    target,
    claimId,
  }: ReturnType<typeof fixtureFor>,
  ...extras: string[]
) =>
  spawnSync(
    [
      process.execPath,
      cli,
      "preview",
      "committed",
      "--repo",
      repo,
      "--worktree",
      worktree,
      "--claim-id",
      claimId,
      "--head",
      head,
      "--base",
      base,
      "--target",
      target,
      ...extras,
    ],
    { stderr: "pipe", stdout: "pipe" }
  );

test("preview committed isolates a claimed commit and preserves unrelated dirty primary bytes, branches, indices and claims", () => {
  const selected = fixtureFor();
  const { repo, worktree } = selected;
  const state = () => ({
    branches: git(repo, ["show-ref", "--heads"]),
    claims: readFileSync(worktreeCoordinationPath(resolve(repo, ".git"))),
    indices: [repo, worktree].map((path) =>
      readFileSync(
        resolve(git(path, ["rev-parse", "--absolute-git-dir"]), "index")
      )
    ),
    local: readFileSync(resolve(repo, "local.txt")),
    policy: readFileSync(resolve(repo, config)),
    worktrees: git(repo, ["worktree", "list", "--porcelain"]),
  });
  const before = state();
  const result = run(selected, "--json");
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  const report = JSON.parse(result.stdout.toString());
  expect(report).toMatchObject({
    blockers: [],
    kind: "committed-preview",
    mutationCount: 0,
    mutationsAllowed: false,
    preserved: [{ paths: [config, "local.txt"], worktree: repo }],
    review: {
      base: selected.base,
      head: selected.head,
      paths: ["ui.txt"],
      sourceWorktree: worktree,
    },
  });
  expect(report).not.toHaveProperty("units");
  expect(state()).toEqual(before);
});

test("reports both committed rename endpoints and local staged rename overlap without changing claims", () => {
  const selected = fixtureFor((author) =>
    git(author, ["mv", "README.md", "guide.md"])
  );
  git(selected.repo, ["mv", "README.md", "notes.md"]);
  const claim = worktreeCoordinationPath(resolve(selected.repo, ".git"));
  const before = readFileSync(claim);
  const result = run(selected);
  expect(result.exitCode).toBe(EXIT_CODES.unsafe);
  const text = result.stdout.toString();
  expect(text).toContain("guide.md");
  expect(text).toContain("README.md conflicts with README.md");
  expect(text).toContain("notes.md");
  expect(readFileSync(claim)).toEqual(before);
});

test("blocks directory-prefix and case-folding collisions with untracked work", async () => {
  const selected = fixtureFor((author) =>
    writeFixture(author, "src/page.ts", "new")
  );
  writeFixture(selected.repo, "SRC", "local");
  const report = await committedPreview(selected, 0);
  expect(report.blockers.join(" ")).toContain("SRC conflicts with src/page.ts");
});

test("distinguishes policy edits from unrelated dirt", async () => {
  const selected = fixtureFor();
  writeFixture(
    selected.repo,
    config,
    JSON.stringify({ ...DEFAULT_POLICY, questions: "always" })
  );
  expect((await committedPreview(selected, 0)).blockers.join(" ")).toContain(
    "Primary policy edit"
  );
});

test("rejects stale or ambiguous inputs instead of falling back to the dirty preview", async () => {
  const selected = fixtureFor();
  expect(run({ ...selected, head: "HEAD" }).exitCode).toBe(EXIT_CODES.usage);
  expect(run(selected, "--head", selected.head).exitCode).toBe(
    EXIT_CODES.usage
  );
  expect(run({ ...selected, claimId: "other" }).stderr.toString()).toContain(
    "active claim"
  );
  expect(run({ ...selected, base: selected.head }).stderr.toString()).toContain(
    "Target drift"
  );
  git(selected.worktree, ["commit", "--allow-empty", "-m", "Move head"]);
  await expect(committedPreview(selected, 0)).rejects.toThrow(
    "reviewed branch head"
  );
});

test("hidden edits refuse scope even when Git status omits them", async () => {
  const selected = fixtureFor();
  git(selected.repo, ["update-index", "--assume-unchanged", "README.md"]);
  writeFixture(selected.repo, "README.md", "hidden");
  await expect(committedPreview(selected, 0)).rejects.toThrow("hidden changes");
});

test("drift during the settle window invalidates the entire preview", async () => {
  const selected = fixtureFor();
  const pending = committedPreview(selected, 10);
  writeFixture(selected.repo, "local.txt", "different preserved bytes\n");
  await expect(pending).rejects.toThrow("changed during preview");
});

test("identifies ignored primary content where a committed addition would land", async () => {
  const selected = fixtureFor();
  writeFixture(selected.repo, ".git/info/exclude", "ui.txt\n");
  writeFixture(selected.repo, "ui.txt", "keep this");
  const report = await committedPreview(selected, 0);
  expect(report.blockers.join(" ")).toContain(
    "ignored or unlisted primary content at ui.txt"
  );
  expect(readFileSync(resolve(selected.repo, "ui.txt"), "utf8")).toBe(
    "keep this"
  );
});
