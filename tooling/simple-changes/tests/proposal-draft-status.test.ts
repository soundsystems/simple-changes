import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "bun";
import type {
  RemoteInventoryBranchItem,
  RemoteInventoryProposalItem,
} from "../../../skills/simple-changes/scripts/lib/remote-inventory.ts";
import { attestCommits } from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import { claimWorktree } from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

setDefaultTimeout(60_000);
const repositories: TestRepository[] = [];
afterEach(() => {
  for (const fixture of repositories.splice(0)) {
    fixture.cleanup();
  }
});

const commit = (root: string, name: string) => {
  writeFixture(root, name, name);
  git(root, ["add", name]);
  git(root, ["commit", "-m", name]);
  return git(root, ["rev-parse", "HEAD"]);
};

const fixture = (claimed = false) => {
  const repo = createTestRepository();
  repositories.push(repo);
  const { base } = repo;
  let { root } = repo;
  git(root, ["remote", "add", "origin", "https://gitlab.com/unit/test.git"]);
  const target = git(root, ["rev-parse", "HEAD"]);
  git(root, ["update-ref", "refs/remotes/origin/main", target]);
  if (claimed) {
    root = join(base, "unit");
    git(repo.root, ["worktree", "add", "-b", "first", root, "main"]);
    claimWorktree(root, "author", root, "test-adapter");
  } else {
    git(root, ["switch", "-c", "first"]);
  }
  const head = commit(root, "feature");
  const file = join(base, "pages.json");
  const branches: RemoteInventoryBranchItem[] = [
    { headRevision: target, name: "main", protected: true },
  ];
  const proposals: RemoteInventoryProposalItem[] = [];
  const targets: { objectId: string; targetBranch: string }[] = [];
  const addMR = (
    sourceBranch: string,
    headRevision: string,
    targetBranch = "main"
  ) => {
    const objectId = String(proposals.length + 1);
    proposals.push({ headRevision, objectId, sourceBranch, state: "open" });
    targets.push({ objectId, targetBranch });
  };
  const run = (sha = head, override: Record<string, unknown> = {}) => {
    writeFileSync(
      file,
      JSON.stringify({
        branchPages: [
          {
            branches,
            cursorIn: null,
            cursorOut: null,
            rawItemCount: branches.length,
          },
        ],
        hostname: "gitlab.com",
        listing: {
          branches: { advertisedTotal: branches.length },
          perPage: 100,
          projectId: 200,
          proposals: {
            advertisedTotal: proposals.length,
            openCount: targets.length,
          },
        },
        observedAt: "2026-11-08T00:00:00.000Z",
        project: "unit/test",
        proposalPages: [
          {
            cursorIn: null,
            cursorOut: null,
            openProposalTargets: targets,
            proposals,
            rawItemCount: proposals.length,
            setAside: [],
          },
        ],
        provider: "gitlab",
        schemaVersion: 1,
        targetBranch: "main",
        ...override,
      })
    );
    const cli = resolve(
      import.meta.dir,
      "../../../skills/simple-changes/scripts/simple-changes.ts"
    );
    const result = spawnSync(
      [
        process.execPath,
        cli,
        "proposal",
        "draft-status",
        "--pages",
        file,
        "--source-branch",
        "first",
        "--head",
        sha,
        "--target",
        "origin/main",
        "--json",
        "--repo",
        root,
      ],
      { env: { ...process.env, SIMPLE_CHANGES_HOST_RESTRICTION: "read-only" } }
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString());
    }
    return JSON.parse(result.stdout.toString());
  };
  return { addMR, branches, head, proposals, root, run, target };
};

test("first commit, interrupted creation and retry report facts without writing or granting authority", () => {
  const { addMR, branches, head, root, run } = fixture();
  expect(run()).toMatchObject({
    advisoryOnly: true,
    authorCoverage: "incomplete",
    dirty: false,
    status: "local-only",
  });
  branches.push({ headRevision: head, name: "first", protected: false });
  const first = run();
  expect(first.status).toBe("pushed-without-proposal");
  expect(run()).toEqual(first);
  addMR("first", head);
  expect(run()).toMatchObject({
    matches: [{ match: "exact", objectId: "1" }],
    status: "covered",
  });
  const second = commit(root, "another");
  expect(run(second)).toMatchObject({
    localCommitsBeyondPublished: 1,
    status: "ahead-of-proposal",
  });
  writeFixture(root, "unsaved", "private");
  expect(run(second)).toMatchObject({ dirty: true, status: "local-edits" });
  expect(git(root, ["status", "--porcelain"])).toContain("?? unsaved");
  expect(existsSync(join(root, ".git", "simple-changes"))).toBe(false);
});

test("renamed, stacked, ambiguous and wrong-target proposals stay distinct", () => {
  const { addMR, branches, head, root, run } = fixture();
  git(root, ["switch", "-c", "renamed"]);
  const second = commit(root, "stack");
  git(root, ["switch", "first"]);
  branches.push({ headRevision: second, name: "renamed", protected: false });
  addMR("renamed", second);
  expect(run()).toMatchObject({
    matches: [{ match: "contains", sourceBranch: "renamed" }],
    status: "covered",
  });
  branches.push({ headRevision: head, name: "else", protected: false });
  addMR("else", head);
  expect(run().status).toBe("unresolved");
  const other = fixture();
  other.branches.push({
    headRevision: other.head,
    name: "alias",
    protected: false,
  });
  other.addMR("alias", other.head, "stable");
  expect(other.run().status).toBe("other-target");
});

test("stale proposal heads, missing objects and a force update cannot suggest retry", () => {
  const { addMR, branches, head, run, target } = fixture();
  const source = { headRevision: target, name: "first", protected: false };
  branches.push(source);
  expect(run().status).toBe("remote-moved");
  addMR("first", head);
  expect(run().status).toBe("unresolved");
  source.headRevision = "9".repeat(40);
  expect(run().status).toBe("unresolved");
});

test("scope and listing mismatches refuse; even refusals do not write", () => {
  const { run, head, root, target } = fixture();
  expect(() => run(target)).toThrow("current source branch");
  expect(() => run(head, { project: "unit/wrong" })).toThrow("exact fetch");
  expect(() => run(head, { listing: undefined })).toThrow(
    "complete GitLab pages"
  );
  git(root, ["update-ref", "refs/remotes/origin/main", head]);
  expect(() => run()).toThrow("Refresh the exact target");
  git(root, [
    "remote",
    "set-url",
    "--push",
    "origin",
    "https://gitlab.com/unit/other.git",
  ]);
  expect(() => run()).toThrow("exact fetch");
  expect(existsSync(join(root, ".git", "simple-changes"))).toBe(false);
});

test("a patch match never proves delivery; exact target ancestry does", () => {
  const { branches, root, head, run } = fixture();
  git(root, ["switch", "main"]);
  git(root, ["merge", "--squash", "first"]);
  git(root, ["commit", "-m", "squashed feature"]);
  const squash = git(root, ["rev-parse", "HEAD"]);
  git(root, ["switch", "first"]);
  const changeTarget = (sha: string) => {
    git(root, ["update-ref", "refs/remotes/origin/main", sha]);
    branches[0] = { headRevision: sha, name: "main", protected: true };
  };
  changeTarget(squash);
  expect(run().status).toBe("possible-equivalent");
  changeTarget(head);
  expect(run().status).toBe("target-contained");
});

test("inspect readiness only for an exact, covered, clean open head; never infer provider state", () => {
  const { addMR, branches, head, root, run } = fixture(true);
  branches.push({ headRevision: head, name: "first", protected: false });
  addMR("first", head);
  expect(run().inspectReadyState).toBe(false);
  attestCommits({
    agent: "model-alpha",
    commits: [head],
    environment: { CLAUDE_CODE_SESSION_ID: "session-a" },
    logicalId: "author",
    repositoryPath: root,
  });
  expect(run()).toMatchObject({
    advisoryOnly: true,
    authorCoverage: "covered",
    inspectReadyState: true,
    status: "covered",
  });
  writeFixture(root, "pending", "unpublished");
  expect(run().inspectReadyState).toBe(false);
});

test("do not resurrect closed work from a pushed branch", () => {
  const { branches, head, proposals, run } = fixture();
  branches.push({ headRevision: head, name: "first", protected: false });
  proposals.push({
    headRevision: head,
    objectId: "1",
    sourceBranch: "first",
    state: "closed",
  });
  expect(run()).toMatchObject({
    inspectReadyState: false,
    status: "prior-proposal",
  });
});
