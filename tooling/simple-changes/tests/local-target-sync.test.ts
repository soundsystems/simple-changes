import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import { EXIT_CODES } from "../../../skills/simple-changes/scripts/lib/errors.ts";
import {
  captureInventory,
  compareSnapshots,
} from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  branchReservation,
  checkoutsHoldingBranch,
  checkoutsHoldingBranches,
} from "../../../skills/simple-changes/scripts/lib/local-target-sync.ts";
import {
  finalizeLoop,
  grantLoopOverride,
  holdScopedUnit,
  prepareAgentWorktree,
  readLoopLease,
  recordShipmentOutcome,
  recordShipmentScope,
  startLoop,
  verifyLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { buildPreviewPlan } from "../../../skills/simple-changes/scripts/lib/planner.ts";
import {
  type RefusalEntry,
  refusalLogGeneration,
  refusalLogGenerations,
} from "../../../skills/simple-changes/scripts/lib/refusal-log.ts";
import { draftShipmentOutcome } from "../../../skills/simple-changes/scripts/lib/shipment-outcome-draft.ts";
import type { ChangeUnit } from "../../../skills/simple-changes/scripts/lib/types.ts";
import { claimWorktree } from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";
import { runWithFakeGit } from "./fake-git.ts";
import {
  commitWithFile,
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

/**
 * Finalize's own move of the local target branch (#22 item 4): it
 * fast-forwards `main` to the `origin/main` the run resolved, never
 * fetching, only when the move is proven safe, and otherwise leaves it with
 * the reason in the receipt, the blocker, and the next step.
 */

// Native paths in diagnostics use the host separator. Commands quote the
// backslashes for a POSIX shell, even in an otherwise simple fixture path.
const fixtureWord = (root: string) =>
  process.platform === "win32" ? `'${root.replaceAll("'", "'\\''")}'` : root;
const recordMessage = (message: string) =>
  message
    .replaceAll("rebase-merge/", `rebase-merge${sep}`)
    .replaceAll("rebase-apply/", `rebase-apply${sep}`);

setDefaultTimeout(
  Number(process.env.SIMPLE_CHANGES_TEST_TIMEOUT_MS ?? "") || 60_000
);

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) {
    cleanup();
  }
  cleanups = [];
});

const repository = (initArguments: readonly string[] = []): TestRepository => {
  const fixture = createTestRepository(initArguments);
  cleanups.push(fixture.cleanup);
  return fixture;
};

// Git keeps refs in the reftable format from 2.45 on, with a regular file
// where `refs/heads` would be. An older Git cannot make such a repository,
// and the tests that need one are skipped.
const REFTABLE = ["--ref-format=reftable"];
const reftableSupported = ((): boolean => {
  const probe = mkdtempSync(join(tmpdir(), "simple-changes-reftable-"));
  try {
    return (
      spawnSync(["git", "init", "-q", ...REFTABLE, probe], {
        stderr: "pipe",
        stdout: "pipe",
      }).exitCode === 0
    );
  } finally {
    rmSync(probe, { force: true, recursive: true });
  }
})();
const REFTABLE_TITLE = reftableSupported
  ? "refs kept in the reftable format"
  : "refs kept in the reftable format (skipped: this Git cannot make a reftable repository, which needs Git 2.45)";

const BEHIND = "Update local target branch main";
const MISSING = "Create local target branch main";

/** What a real `rebase --update-refs` that will move `branch` holds it by. */
const updateRefsHold = (branch: string, checkout: string): string =>
  `reserved by a rebase --update-refs that will move refs/heads/${branch} (rebase-merge/update-refs) in ${checkout}`;

interface Run {
  author: string;
  base: string;
  /** The commit main and origin/main were at before the author's work. */
  opening: string;
  root: string;
  runId: string;
  /** origin/main, which already holds the author's commit. */
  target: string;
}

/**
 * An Integrate run whose target, origin/main, already holds an author's
 * commit that the local main lacks, as after a fetch. `setup` shapes the
 * primary checkout before the run starts; the controller runs from the
 * author checkout unless `fromPrimary`. `initArguments` go to `git init`.
 */
const behindRun = (
  setup: (fixture: Omit<Run, "runId">) => void = () => undefined,
  fromPrimary = false,
  initArguments: readonly string[] = []
): Run => {
  const { base, root } = repository(initArguments);
  git(root, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(root, [
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  ]);
  const opening = git(root, ["rev-parse", "HEAD"]);
  const author = join(base, "author");
  git(root, ["worktree", "add", "-q", "-b", "author", author]);
  writeFixture(author, "delivered.txt", "Delivered\n");
  writeFixture(author, "README.md", "# Fixture, delivered\n");
  git(author, ["add", "."]);
  git(author, ["commit", "-q", "-m", "Delivered change"]);
  const target = git(author, ["rev-parse", "HEAD"]);
  git(root, ["update-ref", "refs/remotes/origin/main", target]);
  const fixture = { author, base, opening, root, target };
  setup(fixture);
  const lease = startLoop(
    fromPrimary ? root : author,
    "controller",
    "integrate"
  );
  return { ...fixture, runId: lease.runId };
};

const finalize = (run: Run, from = run.author) =>
  finalizeLoop(from, run.runId, "controller", "Delivered the change.");

// The primary leaves main for a branch of its own and keeps unrelated work,
// so finalize neither switches nor fast-forwards it, and no checkout holds
// main.
const dirtyOnSide = ({ root }: { root: string }): void => {
  git(root, ["switch", "-q", "-c", "side"]);
  writeFixture(root, "personal.txt", "Unrelated work\n");
};

/** A commit with `parent` and `parent`'s tree, made without any checkout. */
const commitOn = (root: string, parent: string, message: string): string =>
  git(root, ["commit-tree", `${parent}^{tree}`, "-p", parent, "-m", message]);

const branchAt = (root: string, name = "main"): string =>
  git(root, ["rev-parse", `refs/heads/${name}`]);

const gitExitCode = (root: string, args: string[]): number =>
  spawnSync(["git", "-C", root, ...args], { stderr: "pipe", stdout: "pipe" })
    .exitCode;

const blockerFor = (blockers: string[], start: string): string | undefined =>
  blockers.find((blocker) => blocker.startsWith(start));

/** A test with refs kept as files, and again in the reftable format. */
const eachBackend = (
  title: string,
  body: (initArguments: readonly string[]) => void
): void => {
  test(`${title} (files)`, () => body([]));
  test.skipIf(!reftableSupported)(`${title} (reftable)`, () => body(REFTABLE));
};

/**
 * Another agent's checkout, `other`, on a branch of its own off main, which
 * is at `main` (the opening commit unless given), whose real `git rebase
 * --update-refs` onto a new root stopped at once on a conflict: main, and
 * every other branch no checkout holds at main's commit, is reserved for an
 * update, and HEAD is detached. Git's own `branch -f` refuses to move main.
 */
const stopRebaseReservingMain = (
  fixture: Omit<Run, "runId">,
  main = fixture.opening
): string => {
  const other = join(fixture.base, "other");
  git(fixture.root, ["worktree", "add", "-q", "-b", "feature", other, main]);
  writeFixture(other, "feature.txt", "Feature\n");
  git(other, ["add", "feature.txt"]);
  git(other, ["commit", "-q", "-m", "Feature"]);
  // A new root whose README.md conflicts with main's, so the rebase of
  // main's commit and the feature onto it stops at once.
  const upstream = commitWithFile(
    fixture.root,
    fixture.base,
    fixture.opening,
    "README.md",
    "# Upstream\n",
    []
  );
  expect(gitExitCode(other, ["rebase", "-q", "--update-refs", upstream])).toBe(
    1
  );
  const gitDirectory = git(other, ["rev-parse", "--absolute-git-dir"]);
  expect(
    readFileSync(join(gitDirectory, "rebase-merge/update-refs"), "utf8")
  ).toContain(`refs/heads/main\n${main}\n`);
  expect(gitExitCode(other, ["symbolic-ref", "-q", "HEAD"])).toBe(1);
  expect(
    gitExitCode(fixture.root, ["branch", "-f", "main", fixture.target])
  ).toBe(128);
  return other;
};

/** Resolves the stopped rebase's conflict and continues it: its exit code. */
const finishRebase = (other: string): number => {
  writeFixture(other, "README.md", "# Resolved\n");
  git(other, ["add", "README.md"]);
  return spawnSync(
    ["git", "-C", other, "-c", "core.editor=true", "rebase", "--continue"],
    { stderr: "pipe", stdout: "pipe" }
  ).exitCode;
};

/**
 * A finalization whose primary stayed off main, already at `target`, while
 * `other`'s real `rebase --update-refs` reserves main: the refusal is
 * recorded with `from` equal to `to`, and the next step names the
 * reservation and its owner, with the inventory as its command, never a
 * switch. Main stays at the target.
 */
const expectReservedAtTarget = (
  result: ReturnType<typeof finalizeLoop>,
  root: string,
  target: string,
  other: string
): void => {
  expect(result.cleanup.primaryUpdated).toBe(false);
  expect(result.cleanup.localTarget).toEqual({
    branch: "main",
    from: target,
    left: {
      kind: "checked-out",
      reason: `it is ${updateRefsHold("main", other)}, which is not the run's primary checkout, and finalize never changes another checkout`,
    },
    result: "left",
    to: target,
  });
  expect(result.receipt.cleanup.localTarget).toEqual(
    result.cleanup.localTarget
  );
  expect(blockerFor(result.blockers, BEHIND)).toBeUndefined();
  expect(blockerFor(result.blockers, MISSING)).toBeUndefined();
  const step = result.receipt.nextStep;
  expect(step?.kind).toBe("primary-off-target");
  expect(step?.summary).toContain(
    `The primary checkout is not on main. Finalize left main: it is ${updateRefsHold("main", other)}`
  );
  expect(step?.summary).toContain(
    "Ask that checkout's owner to finish or abort the rebase or bisect that reserves it"
  );
  expect(step?.summary).not.toContain("switch it back");
  expect(step?.summary).not.toContain("switch main");
  expect(step?.command).toBe(
    `simple-changes inventory --json --repo ${fixtureWord(root)}`
  );
  expect(step?.command).not.toContain("switch");
  expect(branchAt(root)).toBe(target);
};

type BareRun = Run & { bare: string };

/**
 * An Integrate run in `checkout`, a linked checkout on `side` of the bare
 * repository `bare.git`, whose HEAD names main; origin/main holds a commit
 * the local main lacks, and no checkout is on main. The primary is the
 * first linked checkout by path, so `setup` names any other one after it.
 * With `work`, the primary keeps work of its own, so finalize neither
 * switches nor fast-forwards it. `root` and `author` are the primary.
 */
const bareRun = (
  initArguments: readonly string[],
  work: boolean,
  setup: (fixture: { bare: string; base: string }) => void = () => undefined
): BareRun => {
  const { base, root } = repository(initArguments);
  const opening = git(root, ["rev-parse", "HEAD"]);
  git(root, [
    "update-ref",
    "refs/heads/delivered",
    commitOn(root, opening, "Delivered change"),
  ]);
  const bare = join(base, "bare.git");
  git(base, ["init", "-q", "--bare", "-b", "main", ...initArguments, bare]);
  git(bare, [
    "fetch",
    "-q",
    root,
    "main:main",
    "delivered:refs/remotes/origin/main",
  ]);
  git(bare, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
  git(bare, [
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  ]);
  const primary = join(base, "checkout");
  git(bare, ["worktree", "add", "-q", "-b", "side", primary, "main"]);
  if (work) {
    writeFixture(primary, "personal.txt", "Unrelated work\n");
  }
  expect(git(bare, ["rev-parse", "--is-bare-repository"])).toBe("true");
  expect(git(bare, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
  setup({ bare, base });
  const lease = startLoop(primary, "controller", "integrate");
  return {
    author: primary,
    bare,
    base,
    opening,
    root: primary,
    runId: lease.runId,
    target: git(bare, ["rev-parse", "refs/remotes/origin/main"]),
  };
};

describe("a local target behind the target", () => {
  test("not checked out anywhere: fast-forwarded by compare-and-swap", () => {
    const run = behindRun(dirtyOnSide);
    const result = finalize(run);
    expect(result.cleanup.localTarget).toEqual({
      branch: "main",
      from: run.opening,
      method: "update-ref",
      result: "fast-forwarded",
      to: run.target,
    });
    expect(branchAt(run.root)).toBe(run.target);
    expect(blockerFor(result.blockers, BEHIND)).toBeUndefined();
    expect(result.receipt.cleanup.localTarget?.result).toBe("fast-forwarded");
    // The primary stays where it was, with its work.
    expect(git(run.root, ["branch", "--show-current"])).toBe("side");
    expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.opening);
    expect(readFileSync(join(run.root, "personal.txt"), "utf8")).toBe(
      "Unrelated work\n"
    );
    // The move names the run in the branch's reflog.
    expect(git(run.root, ["reflog", "-1", "--format=%gs", "main"])).toBe(
      `simple-changes: finalize ${run.runId} moves main to origin/main`
    );
  });

  test("checked out in the clean primary: fast-forwarded with its files, and the run completes", () => {
    const run = behindRun(() => undefined, true);
    const result = finalize(run, run.root);
    expect(result.outcome).toBe("completed");
    expect(result.blockers).toEqual([]);
    expect(result.receipt.cleanupStatus).toBe("complete");
    expect(result.cleanup.primaryUpdated).toBe(true);
    expect(result.cleanup.localTarget).toEqual({
      branch: "main",
      from: run.opening,
      method: "merge-ff-only",
      result: "fast-forwarded",
      to: run.target,
    });
    expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.target);
    expect(git(run.root, ["branch", "--show-current"])).toBe("main");
    expect(readFileSync(join(run.root, "delivered.txt"), "utf8")).toBe(
      "Delivered\n"
    );
    expect(
      git(run.root, ["status", "--porcelain=v1", "--untracked-files=all"])
    ).toBe("");
    expect(readLoopLease(run.root)).toBeNull();
  });

  test("already at the target: nothing to do and nothing recorded", () => {
    const run = behindRun((fixture) => {
      dirtyOnSide(fixture);
      git(fixture.root, ["branch", "-f", "main", fixture.target]);
    });
    const result = finalize(run);
    expect(result.cleanup.localTarget).toBeUndefined();
    expect(branchAt(run.root)).toBe(run.target);
    expect(blockerFor(result.blockers, BEHIND)).toBeUndefined();
  });

  test.each(["ahead", "diverged"] as const)(
    "%s of the target: left, with the reason in the blocker",
    (shape) => {
      let local = "";
      const run = behindRun((fixture) => {
        dirtyOnSide(fixture);
        local = commitOn(
          fixture.root,
          shape === "ahead" ? fixture.target : fixture.opening,
          `Local ${shape} commit`
        );
        git(fixture.root, ["branch", "-f", "main", local]);
      });
      const result = finalize(run);
      expect(result.cleanup.localTarget).toMatchObject({
        branch: "main",
        from: local,
        left: { kind: "not-behind" },
        result: "left",
        to: run.target,
      });
      expect(branchAt(run.root)).toBe(local);
      expect(blockerFor(result.blockers, BEHIND)).toContain(
        `Finalize did not fast-forward it: its commit ${local} is not an ancestor of ${run.target} on real history`
      );
    }
  );

  test("checked out in a primary with preserved changes: left, and its work stays", () => {
    const run = behindRun(({ root }) => {
      writeFixture(root, "personal.txt", "Unrelated work\n");
    });
    const result = finalize(run);
    expect(result.cleanup.localTarget).toMatchObject({
      from: run.opening,
      left: { kind: "primary-unproven" },
      result: "left",
    });
    expect(result.cleanup.localTarget?.left?.reason).toContain(
      `it is checked out in the primary checkout ${run.root}, which is not proven clean: it has 1 changed path`
    );
    expect(branchAt(run.root)).toBe(run.opening);
    expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.opening);
    expect(readFileSync(join(run.root, "personal.txt"), "utf8")).toBe(
      "Unrelated work\n"
    );
    expect(blockerFor(result.blockers, BEHIND)).toContain(
      "Finalize did not fast-forward it: it is checked out in the primary checkout"
    );
  });

  test.each(["assume-unchanged", "skip-worktree"] as const)(
    "checked out in a clean-looking primary whose index hides an edit (%s): left, and the edit stays",
    (flag) => {
      const run = behindRun(({ root }) => {
        writeFixture(root, "README.md", "# Fixture, edited by hand\n");
        git(root, ["update-index", `--${flag}`, "README.md"]);
      }, true);
      // Status sees nothing, so only the whole-index proof stops the merge,
      // which would write the target's README.md over the hidden edit.
      expect(
        git(run.root, ["status", "--porcelain=v1", "--untracked-files=all"])
      ).toBe("");
      const result = finalize(run, run.root);
      expect(result.outcome).toBe("relinquished");
      expect(result.cleanup.primaryUpdated).toBe(false);
      // The merge is never tried, so Git's own refusal is not what stops it.
      expect(result.cleanup.errors).toEqual([]);
      expect(result.cleanup.localTarget).toMatchObject({
        left: { kind: "primary-unproven" },
        result: "left",
      });
      expect(result.cleanup.localTarget?.left?.reason).toContain(
        "its index marks README.md assume-unchanged or skip-worktree"
      );
      expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.opening);
      expect(readFileSync(join(run.root, "README.md"), "utf8")).toBe(
        "# Fixture, edited by hand\n"
      );
      expect(blockerFor(result.blockers, BEHIND)).toBeDefined();
    }
  );

  test("checked out in another agent's worktree: never touched", () => {
    let other = "";
    const run = behindRun((fixture) => {
      dirtyOnSide(fixture);
      other = join(fixture.base, "other");
      git(fixture.root, ["worktree", "add", "-q", other, "main"]);
      claimWorktree(fixture.root, "other-agent", other, "codex");
    });
    const result = finalize(run);
    expect(result.cleanup.localTarget).toMatchObject({
      left: { kind: "checked-out" },
      result: "left",
    });
    expect(result.cleanup.localTarget?.left?.reason).toContain(
      `it is checked out in ${other}, which is not the run's primary checkout`
    );
    expect(branchAt(run.root)).toBe(run.opening);
    expect(git(other, ["rev-parse", "HEAD"])).toBe(run.opening);
    expect(
      git(other, ["status", "--porcelain=v1", "--untracked-files=all"])
    ).toBe("");
  });

  test("a rebase in progress on another checkout holds the branch", () => {
    let other = "";
    const run = behindRun((fixture) => {
      dirtyOnSide(fixture);
      other = join(fixture.base, "other");
      git(fixture.root, ["worktree", "add", "-q", "--detach", other]);
      writeFixture(other, "untracked-work.txt", "Work in progress\n");
      // What `git rebase` leaves in the checkout's Git directory while it
      // runs: HEAD detached, and the branch it started from.
      const gitDirectory = git(other, ["rev-parse", "--absolute-git-dir"]);
      git(other, ["update-ref", "--no-deref", "HEAD", fixture.opening]);
      writeFixture(gitDirectory, "rebase-merge/head-name", "refs/heads/main\n");
    });
    const result = finalize(run);
    expect(result.cleanup.localTarget).toMatchObject({
      left: { kind: "checked-out" },
      result: "left",
    });
    expect(branchAt(run.root)).toBe(run.opening);
  });

  test("a concurrent change between the checks and the move: the compare-and-swap refuses, and the change stays", () => {
    let concurrent = "";
    const run = behindRun((fixture) => {
      dirtyOnSide(fixture);
      concurrent = commitOn(fixture.root, fixture.opening, "Concurrent work");
    });
    process.env.SIMPLE_CHANGES_TEST_MOVE_LOCAL_TARGET = `${run.runId} ${concurrent}`;
    let result: ReturnType<typeof finalize>;
    try {
      result = finalize(run);
    } finally {
      delete process.env.SIMPLE_CHANGES_TEST_MOVE_LOCAL_TARGET;
    }
    expect(result.cleanup.localTarget).toMatchObject({
      from: run.opening,
      left: { kind: "changed" },
      result: "left",
    });
    expect(result.cleanup.localTarget?.left?.reason).toContain(
      "Git refused the compare-and-swap"
    );
    expect(branchAt(run.root)).toBe(concurrent);
    expect(blockerFor(result.blockers, BEHIND)).toContain(
      `from ${concurrent} to ${run.target}`
    );
  });

  test.each(["replace", "graft"] as const)(
    "a %s that shows a diverged branch as an ancestor: real history leaves it",
    (kind) => {
      let local = "";
      const run = behindRun((fixture) => {
        dirtyOnSide(fixture);
        local = commitOn(fixture.root, fixture.opening, "Diverged commit");
        git(fixture.root, ["branch", "-f", "main", local]);
        // The target's commit, shown with the diverged commit as its parent.
        if (kind === "replace") {
          git(fixture.root, ["replace", "--graft", fixture.target, local]);
        } else {
          const common = git(fixture.root, ["rev-parse", "--git-common-dir"]);
          writeFixture(
            join(fixture.root, common),
            "info/grafts",
            `${fixture.target} ${local}\n`
          );
        }
      });
      // check:receipt intentionally forces real history for the full suite.
      // Only this negative control on the fixture needs the alternate view.
      // The production check below still inherits the guarded environment.
      const {
        GIT_GRAFT_FILE: _grafts,
        GIT_NO_REPLACE_OBJECTS: _replacements,
        ...alternateView
      } = process.env;
      const ancestry = ["merge-base", "--is-ancestor", local, run.target];
      expect(
        spawnSync(["git", "-C", run.root, ...ancestry], {
          env: alternateView,
          stderr: "pipe",
          stdout: "pipe",
        }).exitCode
      ).toBe(0);
      expect(
        spawnSync(["git", "-C", run.root, ...ancestry], {
          env: {
            ...process.env,
            GIT_GRAFT_FILE: "/dev/null/no-grafts",
            GIT_NO_REPLACE_OBJECTS: "1",
          },
          stderr: "pipe",
          stdout: "pipe",
        }).exitCode
      ).toBe(1);
      const result = finalize(run);
      expect(result.cleanup.localTarget).toMatchObject({
        left: { kind: "not-behind" },
        result: "left",
      });
      expect(branchAt(run.root)).toBe(local);
    }
  );
});

describe("a local target missing", () => {
  test("no ref and no checkout holding it: created at the target by compare-and-swap", () => {
    const run = behindRun((fixture) => {
      dirtyOnSide(fixture);
      git(fixture.root, ["branch", "-q", "-D", "main"]);
    });
    const result = finalize(run);
    expect(result.cleanup.localTarget).toEqual({
      branch: "main",
      from: null,
      method: "update-ref",
      result: "created",
      to: run.target,
    });
    expect(branchAt(run.root)).toBe(run.target);
    expect(blockerFor(result.blockers, MISSING)).toBeUndefined();
  });

  test("a checkout on the unborn branch: left, with the reason in the blocker", () => {
    let orphan = "";
    const run = behindRun((fixture) => {
      dirtyOnSide(fixture);
      git(fixture.root, ["branch", "-q", "-D", "main"]);
      orphan = join(fixture.base, "orphan");
      git(fixture.root, [
        "worktree",
        "add",
        "-q",
        "--orphan",
        "-b",
        "main",
        orphan,
      ]);
      writeFixture(orphan, "orphan.txt", "Work on an unborn branch\n");
    });
    const result = finalize(run);
    expect(result.cleanup.localTarget).toMatchObject({
      from: null,
      left: { kind: "checked-out" },
      result: "left",
    });
    expect(
      gitExitCode(run.root, [
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/heads/main",
      ])
    ).toBe(1);
    expect(blockerFor(result.blockers, MISSING)).toContain(
      `Finalize did not create it: it is checked out in ${orphan}`
    );
    expect(result.receipt.nextStep?.kind).not.toBe("target-missing");
  });
});

describe("a symbolic local target", () => {
  test("main naming a branch dirty in another checkout: left, and neither branch nor checkout moves", () => {
    let other = "";
    const run = behindRun((fixture) => {
      dirtyOnSide(fixture);
      // Another agent's checkout on `linked`, with an edit to a tracked file.
      other = join(fixture.base, "other");
      git(fixture.root, ["worktree", "add", "-q", "-b", "linked", other]);
      writeFixture(other, "README.md", "# Fixture, edited elsewhere\n");
      git(fixture.root, ["branch", "-q", "-D", "main"]);
      git(fixture.root, [
        "symbolic-ref",
        "refs/heads/main",
        "refs/heads/linked",
      ]);
    });
    const result = finalize(run);
    expect(result.cleanup.localTarget).toMatchObject({
      branch: "main",
      // Read whole through the symbolic ref, so recorded.
      from: run.opening,
      left: { kind: "symbolic" },
      result: "left",
      to: run.target,
    });
    expect(result.cleanup.localTarget?.left?.reason).toContain(
      "refs/heads/main is a symbolic ref to refs/heads/linked"
    );
    expect(git(run.root, ["symbolic-ref", "refs/heads/main"])).toBe(
      "refs/heads/linked"
    );
    expect(branchAt(run.root, "linked")).toBe(run.opening);
    expect(git(other, ["rev-parse", "HEAD"])).toBe(run.opening);
    expect(git(other, ["diff", "--name-only"])).toBe("README.md");
  });

  test("main naming a branch already at the target, and a primary on side with preserved work: nothing moves, and the switch finalize never tried is refused as symbolic", () => {
    let other = "";
    const run = behindRun((fixture) => {
      dirtyOnSide(fixture);
      other = join(fixture.base, "other");
      git(fixture.root, [
        "worktree",
        "add",
        "-q",
        "-b",
        "linked",
        other,
        fixture.target,
      ]);
      writeFixture(other, "untracked-work.txt", "Work in progress\n");
      git(fixture.root, ["branch", "-q", "-D", "main"]);
      git(fixture.root, [
        "symbolic-ref",
        "refs/heads/main",
        "refs/heads/linked",
      ]);
    });
    const result = finalize(run);
    expect(result.cleanup.localTarget).toEqual({
      branch: "main",
      from: run.target,
      left: {
        kind: "symbolic",
        reason:
          "refs/heads/main is a symbolic ref to refs/heads/linked, and updating it would move refs/heads/linked instead, so finalize never moves or creates it",
      },
      result: "left",
      to: run.target,
    });
    const step = result.receipt.nextStep;
    expect(step?.kind).toBe("primary-off-target");
    expect(step?.summary).toContain(
      "Git commands follow a symbolic ref to the ref it names"
    );
    expect(step?.command).toBe(
      `simple-changes inventory --json --repo ${fixtureWord(run.root)}`
    );
    expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
    expect(git(run.root, ["symbolic-ref", "refs/heads/main"])).toBe(
      "refs/heads/linked"
    );
    expect(branchAt(run.root, "linked")).toBe(run.target);
  });

  eachBackend(
    "main already at the target through a symbolic ref, and a clean primary on side: the refused switch is recorded, and the next step names no switch",
    (initArguments) => {
      let other = "";
      const run = behindRun(
        (fixture) => {
          git(fixture.root, ["switch", "-q", "-c", "side"]);
          other = join(fixture.base, "other");
          git(fixture.root, [
            "worktree",
            "add",
            "-q",
            "-b",
            "linked",
            other,
            fixture.target,
          ]);
          // Work of its own keeps the checkout, and `linked`, through
          // finalize's cleanup.
          writeFixture(other, "untracked-work.txt", "Work in progress\n");
          git(fixture.root, ["branch", "-q", "-D", "main"]);
          git(fixture.root, [
            "symbolic-ref",
            "refs/heads/main",
            "refs/heads/linked",
          ]);
        },
        true,
        initArguments
      );
      const result = finalize(run, run.root);
      expect(result.cleanup.primaryUpdated).toBe(false);
      expect(result.cleanup.localTarget).toMatchObject({
        branch: "main",
        from: run.target,
        left: { kind: "symbolic" },
        result: "left",
        to: run.target,
      });
      expect(blockerFor(result.blockers, BEHIND)).toBeUndefined();
      const step = result.receipt.nextStep;
      expect(step?.kind).toBe("primary-off-target");
      expect(step?.summary).toContain(
        "The primary checkout is not on main. Finalize left main: refs/heads/main is a symbolic ref to refs/heads/linked"
      );
      expect(step?.summary).toContain(
        "Git commands follow a symbolic ref to the ref it names"
      );
      expect(step?.command).toBe(
        `simple-changes inventory --json --repo ${fixtureWord(run.root)}`
      );
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
      expect(git(run.root, ["symbolic-ref", "refs/heads/main"])).toBe(
        "refs/heads/linked"
      );
      expect(git(other, ["rev-parse", "HEAD"])).toBe(run.target);
    }
  );

  test("main naming a branch no checkout holds, with a clean primary elsewhere: neither switched to nor moved", () => {
    let parked = "";
    const run = behindRun(({ root }) => {
      git(root, ["switch", "-q", "-c", "side"]);
      // Work of its own keeps `parked` through finalize's branch cleanup.
      parked = commitOn(root, "main", "Parked");
      git(root, ["branch", "-q", "parked", parked]);
      git(root, ["branch", "-q", "-D", "main"]);
      git(root, ["symbolic-ref", "refs/heads/main", "refs/heads/parked"]);
    }, true);
    const result = finalize(run, run.root);
    expect(result.cleanup.localTarget).toMatchObject({
      left: { kind: "symbolic" },
      result: "left",
    });
    expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
    expect(git(run.root, ["symbolic-ref", "refs/heads/main"])).toBe(
      "refs/heads/parked"
    );
    expect(branchAt(run.root, "parked")).toBe(parked);
  });

  test("main missing, its name a symbolic ref to a missing branch: never created through it", () => {
    const run = behindRun((fixture) => {
      dirtyOnSide(fixture);
      git(fixture.root, ["branch", "-q", "-D", "main"]);
      git(fixture.root, [
        "symbolic-ref",
        "refs/heads/main",
        "refs/heads/elsewhere",
      ]);
    });
    const result = finalize(run);
    expect(result.cleanup.localTarget).toMatchObject({
      // Git says by exit 1 that the branch it names does not exist.
      from: null,
      left: { kind: "symbolic" },
      result: "left",
    });
    expect(git(run.root, ["symbolic-ref", "refs/heads/main"])).toBe(
      "refs/heads/elsewhere"
    );
    expect(
      gitExitCode(run.root, [
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/heads/elsewhere",
      ])
    ).toBe(1);
  });

  test("a clean primary whose HEAD reaches main only through a symbolic ref: left, with nothing merged", () => {
    const run = behindRun(({ root }) => {
      // Outside refs/heads, so no cleanup takes it for a branch.
      git(root, ["symbolic-ref", "refs/aliases/main", "refs/heads/main"]);
      git(root, ["symbolic-ref", "HEAD", "refs/aliases/main"]);
    }, true);
    const result = finalize(run, run.root);
    expect(result.cleanup.primaryUpdated).toBe(false);
    expect(result.cleanup.localTarget).toMatchObject({
      left: { kind: "symbolic" },
      result: "left",
    });
    expect(result.cleanup.localTarget?.left?.reason).toContain(
      "reaches main only through a symbolic ref"
    );
    expect(branchAt(run.root)).toBe(run.opening);
    expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.opening);
  });
});

describe("a branch Git counts as in use", () => {
  test("a primary detached by a bisect started from main, with preserved work: left as checked out by the bisect, never as symbolic", () => {
    const run = behindRun(({ root }) => {
      git(root, ["bisect", "start"]);
      git(root, ["switch", "-q", "--detach"]);
      writeFixture(root, "personal.txt", "Preserved work\n");
    });
    expect(gitExitCode(run.root, ["symbolic-ref", "-q", "HEAD"])).toBe(1);
    const result = finalize(run);
    expect(result.cleanup.localTarget).toMatchObject({
      from: run.opening,
      left: { kind: "checked-out" },
      result: "left",
    });
    const reason = result.cleanup.localTarget?.left?.reason ?? "";
    expect(reason).toContain(
      `reserved in the primary checkout ${run.root} by a bisect that started from main (BISECT_START), whose HEAD is detached`
    );
    expect(reason).not.toContain("symbolic");
    expect(branchAt(run.root)).toBe(run.opening);
    expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.opening);
    expect(readFileSync(join(run.root, ".git", "BISECT_START"), "utf8")).toBe(
      "main\n"
    );
    expect(readFileSync(join(run.root, "personal.txt"), "utf8")).toBe(
      "Preserved work\n"
    );
  });

  test("reserved by a conflicted `git rebase --update-refs` in another checkout: left, and the rebase can still finish", () => {
    let other = "";
    const run = behindRun((fixture) => {
      dirtyOnSide(fixture);
      other = stopRebaseReservingMain(fixture);
    });
    expect(
      checkoutsHoldingBranch(run.root, join(run.root, ".git"), "main").map(
        ({ checkout }) => checkout
      )
    ).toEqual([other]);
    const result = finalize(run);
    expect(result.cleanup.localTarget).toMatchObject({
      left: { kind: "checked-out" },
      result: "left",
    });
    expect(result.cleanup.localTarget?.left?.reason).toContain(
      `it is ${updateRefsHold("main", other)}, which is not the run's primary checkout`
    );
    expect(branchAt(run.root)).toBe(run.opening);
    // The rebase finishes, and moves main as it planned to.
    expect(finishRebase(other)).toBe(0);
    expect(branchAt(run.root)).not.toBe(run.opening);
  });

  const reservation =
    (contents: string | null) => (fixture: Omit<Run, "runId">) => {
      dirtyOnSide(fixture);
      const other = join(fixture.base, "other");
      git(fixture.root, ["worktree", "add", "-q", "--detach", other]);
      // Work of its own keeps the checkout through finalize's cleanup.
      writeFixture(other, "untracked-work.txt", "Work in progress\n");
      const gitDirectory = git(other, ["rev-parse", "--absolute-git-dir"]);
      writeFixture(gitDirectory, "rebase-merge/head-name", "detached HEAD\n");
      if (contents === null) {
        // A directory where the record should be: it cannot be read.
        mkdirSync(join(gitDirectory, "rebase-merge/update-refs"));
      } else {
        writeFixture(gitDirectory, "rebase-merge/update-refs", contents);
      }
    };

  test.each([
    ["a record cut short", "refs/heads/main\n"],
    [
      "an object ID that is not one",
      "refs/heads/other\nnot-an-id\nnot-an-id\n",
    ],
    ["a last line without its line break", null],
    ["a record that cannot be read", null],
  ] as const)(
    "an update-refs file with %s: left as unknown",
    (shape, given) => {
      const id = "0".repeat(40);
      const contents =
        shape === "a last line without its line break"
          ? `refs/heads/other\n${id}\n${id}`
          : given;
      const run = behindRun(reservation(contents));
      const result = finalize(run);
      expect(result.cleanup.localTarget).toMatchObject({
        left: { kind: "unknown" },
        result: "left",
      });
      expect(result.cleanup.localTarget?.left?.reason).toContain("update-refs");
      expect(branchAt(run.root)).toBe(run.opening);
    }
  );

  test("an update-refs file reserving only other branches: main is fast-forwarded", () => {
    const id = "0".repeat(40);
    const run = behindRun(reservation(`refs/heads/other\n${id}\n${id}\n`));
    const result = finalize(run);
    expect(result.cleanup.localTarget).toMatchObject({
      method: "update-ref",
      result: "fast-forwarded",
    });
    expect(branchAt(run.root)).toBe(run.target);
  });

  test.each([
    ["a bisect started from main", "BISECT_START", "main\n", true],
    [
      "a rebase record without its head-name",
      "rebase-merge/msgnum",
      "1\n",
      false,
    ],
    ["a bisect log without its start record", "BISECT_LOG", "# bad\n", false],
    ["an empty head-name", "rebase-apply/head-name", "\n", false],
  ] as const)("%s in another checkout: left", (_, file, contents, held) => {
    const run = behindRun((fixture) => {
      dirtyOnSide(fixture);
      const other = join(fixture.base, "other");
      git(fixture.root, ["worktree", "add", "-q", "--detach", other]);
      writeFixture(other, "untracked-work.txt", "Work in progress\n");
      const gitDirectory = git(other, ["rev-parse", "--absolute-git-dir"]);
      writeFixture(gitDirectory, file, contents);
    });
    const result = finalize(run);
    expect(result.cleanup.localTarget).toMatchObject({
      left: { kind: held ? "checked-out" : "unknown" },
      result: "left",
    });
    expect(branchAt(run.root)).toBe(run.opening);
  });
});

describe("reservation records read whole and in Git's own formats", () => {
  const ID = "0".repeat(40);

  /**
   * A detached checkout, `name`, with work of its own, so finalize's cleanup
   * keeps it, and `records` written into its Git directory, as bytes when
   * given so.
   */
  const checkoutWithRecords = (
    fixture: { base: string; root: string },
    name: string,
    records: Readonly<Record<string, string | Uint8Array>>
  ): { checkout: string; gitDirectory: string } => {
    const checkout = join(fixture.base, name);
    git(fixture.root, ["worktree", "add", "-q", "--detach", checkout]);
    writeFixture(checkout, "untracked-work.txt", "Work in progress\n");
    const gitDirectory = git(checkout, ["rev-parse", "--absolute-git-dir"]);
    for (const [record, contents] of Object.entries(records)) {
      if (typeof contents === "string") {
        writeFixture(gitDirectory, record, contents);
      } else {
        mkdirSync(join(gitDirectory, record, ".."), { recursive: true });
        writeFileSync(join(gitDirectory, record), contents);
      }
    }
    return { checkout, gitDirectory };
  };

  // Records Git never writes: each leaves every branch, and its reason
  // names the record and what is wrong with it.
  const REFUSED = [
    [
      "a head-name with an extra line",
      { "rebase-merge/head-name": "refs/heads/main\nmalformed\n" },
      "rebase-merge/head-name holds more than one line",
    ],
    [
      "a head-name with an empty extra line",
      { "rebase-merge/head-name": "refs/heads/main\n\n" },
      "rebase-merge/head-name holds more than one line",
    ],
    [
      "a head-name cut short before its line break",
      { "rebase-merge/head-name": "refs/heads/mai" },
      "rebase-merge/head-name does not end with its line break",
    ],
    [
      "an empty head-name",
      { "rebase-merge/head-name": "" },
      "rebase-merge/head-name is empty",
    ],
    [
      "a head-name of only a line break",
      { "rebase-apply/head-name": "\n" },
      "rebase-apply/head-name is empty",
    ],
    [
      "a head-name ending in a carriage return",
      { "rebase-merge/head-name": "refs/heads/main\r\n" },
      'rebase-merge/head-name names "refs/heads/main\\r"',
    ],
    [
      "a head-name naming a branch's short name",
      { "rebase-apply/head-name": "main\n" },
      'rebase-apply/head-name names "main"',
    ],
    [
      "a head-name naming a tag",
      { "rebase-merge/head-name": "refs/tags/v1\n" },
      'rebase-merge/head-name names "refs/tags/v1"',
    ],
    [
      "a head-name naming a branch Git's rules refuse",
      { "rebase-merge/head-name": "refs/heads/ma..in\n" },
      'rebase-merge/head-name names "refs/heads/ma..in"',
    ],
    [
      "a head-name that is not UTF-8",
      {
        "rebase-merge/head-name": new Uint8Array([
          ...new TextEncoder().encode("refs/heads/ma"),
          0xff,
          0x0a,
        ]),
      },
      "rebase-merge/head-name is not UTF-8 text",
    ],
    [
      "a BISECT_START naming no valid branch",
      { BISECT_LOG: "# bad\n", BISECT_START: "main malformed\n" },
      'BISECT_START names "main malformed"',
    ],
    [
      "a BISECT_START with an extra line",
      { BISECT_LOG: "# bad\n", BISECT_START: "main\nmalformed\n" },
      "BISECT_START holds more than one line",
    ],
    [
      "a BISECT_START cut short before its line break",
      { BISECT_LOG: "# bad\n", BISECT_START: "mai" },
      "BISECT_START does not end with its line break",
    ],
    [
      "a BISECT_START naming a branch Git's rules refuse",
      { BISECT_LOG: "# bad\n", BISECT_START: "main.lock\n" },
      'BISECT_START names "main.lock"',
    ],
    [
      "an empty BISECT_START",
      { BISECT_LOG: "# bad\n", BISECT_START: "" },
      "BISECT_START is empty",
    ],
    [
      "an update-refs naming no valid ref",
      {
        "rebase-merge/head-name": "detached HEAD\n",
        "rebase-merge/update-refs": `refs/heads/main malformed\n${ID}\n${ID}\n`,
      },
      'rebase-merge/update-refs names "refs/heads/main malformed"',
    ],
    [
      "an update-refs naming a ref Git's rules refuse",
      {
        "rebase-merge/head-name": "detached HEAD\n",
        "rebase-merge/update-refs": `refs/heads/ma..in\n${ID}\n${ID}\n`,
      },
      'rebase-merge/update-refs names "refs/heads/ma..in"',
    ],
    [
      "an update-refs naming a ref outside refs/",
      {
        "rebase-merge/head-name": "detached HEAD\n",
        "rebase-merge/update-refs": `heads/main\n${ID}\n${ID}\n`,
      },
      'rebase-merge/update-refs names "heads/main"',
    ],
    [
      "an update-refs with object IDs of two kinds",
      {
        "rebase-merge/head-name": "detached HEAD\n",
        "rebase-merge/update-refs": `refs/heads/main\n${ID}\n${"0".repeat(64)}\n`,
      },
      "rebase-merge/update-refs holds a record for refs/heads/main without two object IDs of one kind",
    ],
    [
      "an empty update-refs, which Git removes instead",
      {
        "rebase-merge/head-name": "detached HEAD\n",
        "rebase-merge/update-refs": "",
      },
      "rebase-merge/update-refs is empty",
    ],
  ] as const;

  // Records as Git writes them, and the branches each reserves of main and
  // other.
  const ACCEPTED = [
    [
      "a rebase started detached",
      { "rebase-merge/head-name": "detached HEAD\n" },
      [],
    ],
    [
      "a rebase started from another branch",
      { "rebase-merge/head-name": "refs/heads/other\n" },
      [["other", "a rebase that started from other (rebase-merge/head-name)"]],
    ],
    [
      "an apply-backend rebase started from main",
      { "rebase-apply/head-name": "refs/heads/main\n" },
      [["main", "a rebase that started from main (rebase-apply/head-name)"]],
    ],
    [
      "a `git am`, which keeps no head-name",
      { "rebase-apply/applying": "" },
      [],
    ],
    [
      "a bisect started detached",
      { BISECT_LOG: "# bad\n", BISECT_START: `${ID}\n` },
      [],
    ],
    [
      "a bisect started from another branch",
      { BISECT_LOG: "# bad\n", BISECT_START: "other\n" },
      [["other", "a bisect that started from other (BISECT_START)"]],
    ],
    [
      "a bisect start record Git itself reads without refs/heads/",
      { BISECT_LOG: "# bad\n", BISECT_START: "refs/heads/main\n" },
      [["main", "a bisect that started from main (BISECT_START)"]],
    ],
    [
      "an update-refs reserving another branch",
      {
        "rebase-merge/head-name": "detached HEAD\n",
        "rebase-merge/update-refs": `refs/heads/other\n${ID}\n${ID}\n`,
      },
      [
        [
          "other",
          "a rebase --update-refs that will move refs/heads/other (rebase-merge/update-refs)",
        ],
      ],
    ],
  ] as const;

  describe("the scan of every checkout's records", () => {
    test.each(REFUSED)(
      "%s: refused, naming the record",
      (_, records, expected) => {
        const { base, root } = repository();
        checkoutWithRecords({ base, root }, "other", records);
        expect(() =>
          checkoutsHoldingBranches(root, join(root, ".git"), ["main", "other"])
        ).toThrow(recordMessage(expected));
      }
    );

    test.each(ACCEPTED)("%s: read as Git does", (_, records, reserved) => {
      const { base, root } = repository();
      const { checkout } = checkoutWithRecords(
        { base, root },
        "other",
        records
      );
      const holders = checkoutsHoldingBranches(root, join(root, ".git"), [
        "main",
        "other",
      ]);
      // The primary's HEAD names main.
      expect(
        [...holders.entries()].flatMap(([branch, found]) =>
          found
            .filter((holder) => holder.checkout === checkout)
            .map((holder) => [branch, holder.by])
        )
      ).toEqual(reserved.map(([branch, by]) => [branch, by]));
    });

    test.each([
      [
        "its HEAD on main",
        { BISECT_LOG: "# bad\n", BISECT_START: "main malformed\n" },
        'BISECT_START names "main malformed"',
      ],
      [
        "a rebase's head-name, beside a bisect record cut short,",
        {
          BISECT_LOG: "# bad\n",
          BISECT_START: "mai",
          "rebase-merge/head-name": "refs/heads/main\n",
        },
        "BISECT_START does not end with its line break",
      ],
      [
        "a rebase's head-name, beside a malformed update-refs,",
        {
          "rebase-merge/head-name": "refs/heads/main\n",
          "rebase-merge/update-refs": `refs/heads/main malformed\n${ID}\n${ID}\n`,
        },
        'rebase-merge/update-refs names "refs/heads/main malformed"',
      ],
    ] as const)(
      "a checkout holding main by %s never hides a malformed record of its own",
      (shape, records, expected) => {
        const { base, root } = repository();
        // Main moves off the primary, so the other checkout may hold it.
        git(root, ["switch", "-q", "-c", "side"]);
        const other = join(base, "other");
        git(
          root,
          shape === "its HEAD on main"
            ? ["worktree", "add", "-q", other, "main"]
            : ["worktree", "add", "-q", "--detach", other]
        );
        const gitDirectory = git(other, ["rev-parse", "--absolute-git-dir"]);
        for (const [record, contents] of Object.entries(records)) {
          writeFixture(gitDirectory, record, contents);
        }
        expect(() =>
          checkoutsHoldingBranch(root, join(root, ".git"), "main")
        ).toThrow(recordMessage(expected));
        expect(() => branchReservation(gitDirectory, "main")).toThrow(
          recordMessage(expected)
        );
      }
    );
  });

  /**
   * Each path finalize moves main by, from a run whose target holds a commit
   * main lacks, with `parked`, at main's commit and held by no checkout, a
   * branch finalize deletes once the scan is whole: the primary with work
   * of its own on `side`, so main moves by compare-and-swap; a clean primary
   * on `side`, switched to main and fast-forwarded; a clean primary on
   * `side` without main, switched to a new one; and a clean primary on
   * main, fast-forwarded.
   */
  const PATHS = [
    {
      fromPrimary: false,
      moved: { method: "update-ref", result: "fast-forwarded" },
      name: "the compare-and-swap",
      primaryAfter: "refs/heads/side",
      primaryBefore: "refs/heads/side",
      setup: dirtyOnSide,
    },
    {
      fromPrimary: true,
      moved: { method: "merge-ff-only", result: "fast-forwarded" },
      name: "the clean primary's switch and fast-forward",
      primaryAfter: "refs/heads/main",
      primaryBefore: "refs/heads/side",
      setup: ({ root }: { root: string }) => {
        git(root, ["switch", "-q", "-c", "side"]);
      },
    },
    {
      fromPrimary: true,
      moved: { method: "switch-create", result: "created" },
      name: "the clean primary's switch to a new main",
      primaryAfter: "refs/heads/main",
      primaryBefore: "refs/heads/side",
      setup: ({ root }: { root: string }) => {
        git(root, ["switch", "-q", "-c", "side"]);
        git(root, ["branch", "-q", "-D", "main"]);
      },
    },
    {
      fromPrimary: true,
      moved: { method: "merge-ff-only", result: "fast-forwarded" },
      name: "the clean primary's fast-forward",
      primaryAfter: "refs/heads/main",
      primaryBefore: "refs/heads/main",
      setup: () => undefined,
    },
  ] as const;

  const MALFORMED = [
    "a head-name with an extra line",
    "a head-name cut short before its line break",
    "a BISECT_START naming no valid branch",
    "an update-refs naming no valid ref",
  ] as const;

  const resume = (root: string): string =>
    `simple-changes loop start --mode resume --agent-id controller --repo ${fixtureWord(root)}`;

  for (const path of PATHS) {
    for (const shape of MALFORMED) {
      const [, records, expected] =
        REFUSED.find(([name]) => name === shape) ?? [];
      eachBackend(
        `${path.name}, with ${shape} in another checkout: unknown, nothing moves, no branch is deleted, and the reason names the record`,
        (initArguments) => {
          const run = behindRun(
            (fixture) => {
              git(fixture.root, ["branch", "-q", "parked", fixture.opening]);
              path.setup(fixture);
              checkoutWithRecords(fixture, "other", records ?? {});
            },
            path.fromPrimary,
            initArguments
          );
          const mainBefore = gitExitCode(run.root, [
            "rev-parse",
            "--verify",
            "-q",
            "refs/heads/main",
          ]);
          const from = path.fromPrimary ? run.root : run.author;
          const result = finalize(run, from);
          expect(result.cleanup.localTarget).toMatchObject({
            branch: "main",
            left: { kind: "unknown" },
            result: "left",
            to: run.target,
          });
          const reason = result.cleanup.localTarget?.left?.reason ?? "";
          expect(reason).toContain(recordMessage(expected ?? ""));
          expect(reason).not.toContain("checked out in");
          // Main is where it was, or still missing.
          if (mainBefore === 0) {
            expect(branchAt(run.root)).toBe(run.opening);
          } else {
            expect(
              gitExitCode(run.root, [
                "rev-parse",
                "--verify",
                "-q",
                "refs/heads/main",
              ])
            ).toBe(1);
          }
          // The primary keeps its branch and commit.
          expect(result.cleanup.primaryUpdated).toBe(false);
          expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe(
            path.primaryBefore
          );
          expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.opening);
          // No branch is deleted while the scan is unsettled.
          expect(
            result.cleanup.removedBranches.map(({ branch }) => branch)
          ).toEqual([]);
          expect(branchAt(run.root, "parked")).toBe(run.opening);
          // The actual refusal above identifies the faulty reservation.
          // A blocked run does not run another optional cleanup scan.
          expect(result.cleanup.offer).toBeUndefined();
          expect(result.outcome).toBe("relinquished");
          expect(result.receipt.nextStep?.command).toBe(resume(from));
        }
      );
    }

    eachBackend(
      `${path.name}, with records Git writes for detached and unrelated-branch rebases and bisects in other checkouts: main moves, and parked stays`,
      (initArguments) => {
        const run = behindRun(
          (fixture) => {
            git(fixture.root, ["branch", "-q", "parked", fixture.opening]);
            path.setup(fixture);
            checkoutWithRecords(fixture, "detached", {
              BISECT_LOG: "# bad\n",
              BISECT_START: `${fixture.opening}\n`,
              "rebase-merge/head-name": "detached HEAD\n",
              "rebase-merge/update-refs": `refs/heads/unrelated\n${ID}\n${ID}\n`,
            });
            checkoutWithRecords(fixture, "unrelated", {
              BISECT_LOG: "# bad\n",
              BISECT_START: "unrelated\n",
              "rebase-apply/head-name": "refs/heads/unrelated\n",
            });
          },
          path.fromPrimary,
          initArguments
        );
        const result = finalize(run, path.fromPrimary ? run.root : run.author);
        expect(result.cleanup.localTarget).toMatchObject({
          branch: "main",
          ...path.moved,
          to: run.target,
        });
        expect(branchAt(run.root)).toBe(run.target);
        expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe(path.primaryAfter);
        expect(
          result.cleanup.removedBranches.map(({ branch }) => branch)
        ).not.toContain("parked");
        expect(
          gitExitCode(run.root, [
            "rev-parse",
            "--verify",
            "-q",
            "refs/heads/parked",
          ])
        ).toBe(0);
      }
    );
  }
});

describe("one holder scan before every move of a branch", () => {
  eachBackend(
    "a clean primary on another branch while a real `rebase --update-refs` in another checkout reserves main: neither switched to nor merged, and the rebase still finishes",
    (initArguments) => {
      let other = "";
      const run = behindRun(
        (fixture) => {
          git(fixture.root, ["switch", "-q", "-c", "side"]);
          other = stopRebaseReservingMain(fixture);
          // Git's own switch does not count the reservation.
          expect(gitExitCode(fixture.root, ["switch", "-q", "main"])).toBe(0);
          git(fixture.root, ["switch", "-q", "side"]);
        },
        true,
        initArguments
      );
      const result = finalize(run, run.root);
      expect(result.cleanup.primaryUpdated).toBe(false);
      expect(result.cleanup.localTarget).toMatchObject({
        branch: "main",
        from: run.opening,
        left: { kind: "checked-out" },
        result: "left",
        to: run.target,
      });
      expect(result.cleanup.localTarget?.left?.reason).toContain(
        `it is ${updateRefsHold("main", other)}, which is not the run's primary checkout`
      );
      expect(result.cleanup.notes).toContainEqual(
        expect.stringContaining(
          `Did not switch primary checkout ${run.root} to main: it is ${updateRefsHold("main", other)}, which is not the run's primary checkout`
        )
      );
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
      expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.opening);
      expect(branchAt(run.root)).toBe(run.opening);
      // The rebase finishes, and moves main as it planned to.
      expect(finishRebase(other)).toBe(0);
      expect(branchAt(run.root)).not.toBe(run.opening);
    }
  );

  eachBackend(
    "a clean primary on side, main behind, and a real `rebase --update-refs` in another checkout reserving main: both blockers stay, and the next step names the reservation and its owner, never a switch",
    (initArguments) => {
      let other = "";
      const run = behindRun(
        (fixture) => {
          git(fixture.root, ["switch", "-q", "-c", "side"]);
          other = stopRebaseReservingMain(fixture);
        },
        true,
        initArguments
      );
      const result = finalize(run, run.root);
      expect(result.cleanup.localTarget).toMatchObject({
        branch: "main",
        from: run.opening,
        left: { kind: "checked-out" },
        result: "left",
        to: run.target,
      });
      expect(
        blockerFor(
          result.blockers,
          `Restore primary checkout ${run.root} to local target branch main`
        )
      ).toBeDefined();
      expect(blockerFor(result.blockers, BEHIND)).toBeDefined();
      const step = result.receipt.nextStep;
      expect(step?.kind).toBe("primary-off-target");
      expect(step?.summary).toContain(
        `The primary checkout is not on main. Finalize left main: it is ${updateRefsHold("main", other)}, which is not the run's primary checkout`
      );
      expect(step?.summary).toContain(
        "Ask that checkout's owner to finish or abort the rebase or bisect that reserves it"
      );
      expect(step?.command).toBe(
        `simple-changes inventory --json --repo ${fixtureWord(run.root)}`
      );
      expect(step?.command).not.toContain("switch");
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
      expect(branchAt(run.root)).toBe(run.opening);
      expect(finishRebase(other)).toBe(0);
    }
  );

  eachBackend(
    "main already at the target, a clean primary on side, and a real `rebase --update-refs` in another checkout reserving main: the refusal is recorded, and the next step names the reservation and its owner, never a switch",
    (initArguments) => {
      let other = "";
      const run = behindRun(
        (fixture) => {
          git(fixture.root, ["switch", "-q", "-c", "side"]);
          git(fixture.root, ["branch", "-f", "main", fixture.target]);
          other = stopRebaseReservingMain(fixture, fixture.target);
          // Git's own switch does not count the reservation.
          expect(gitExitCode(fixture.root, ["switch", "-q", "main"])).toBe(0);
          git(fixture.root, ["switch", "-q", "side"]);
        },
        true,
        initArguments
      );
      const result = finalize(run, run.root);
      expect(result.cleanup.primaryUpdated).toBe(false);
      expect(result.cleanup.localTarget).toMatchObject({
        branch: "main",
        from: run.target,
        left: { kind: "checked-out" },
        result: "left",
        to: run.target,
      });
      expect(result.cleanup.localTarget?.left?.reason).toContain(
        `it is ${updateRefsHold("main", other)}, which is not the run's primary checkout`
      );
      expect(result.receipt.cleanup.localTarget).toEqual(
        result.cleanup.localTarget
      );
      expect(
        blockerFor(
          result.blockers,
          `Restore primary checkout ${run.root} to local target branch main`
        )
      ).toBeDefined();
      expect(blockerFor(result.blockers, BEHIND)).toBeUndefined();
      expect(blockerFor(result.blockers, MISSING)).toBeUndefined();
      const step = result.receipt.nextStep;
      expect(step?.kind).toBe("primary-off-target");
      expect(step?.summary).toContain(
        `The primary checkout is not on main. Finalize left main: it is ${updateRefsHold("main", other)}, which is not the run's primary checkout`
      );
      expect(step?.summary).toContain(
        "Ask that checkout's owner to finish or abort the rebase or bisect that reserves it"
      );
      expect(step?.summary).not.toContain("switch it back");
      expect(step?.command).toBe(
        `simple-changes inventory --json --repo ${fixtureWord(run.root)}`
      );
      expect(step?.command).not.toContain("switch");
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
      expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.opening);
      expect(branchAt(run.root)).toBe(run.target);
      // The rebase finishes, and moves main as it planned to. The target's
      // own commit edits README.md too, so it stops once more on the way.
      expect(finishRebase(other)).toBe(1);
      expect(finishRebase(other)).toBe(0);
      expect(branchAt(run.root)).not.toBe(run.target);
    }
  );

  eachBackend(
    "main already at the target, a primary on side with preserved work, and a real `rebase --update-refs` in another checkout reserving main: the switch finalize never tried is refused all the same, and the next step names the reservation, never a switch",
    (initArguments) => {
      let other = "";
      const run = behindRun(
        (fixture) => {
          dirtyOnSide(fixture);
          git(fixture.root, ["branch", "-f", "main", fixture.target]);
          other = stopRebaseReservingMain(fixture, fixture.target);
        },
        false,
        initArguments
      );
      const result = finalize(run);
      expectReservedAtTarget(result, run.root, run.target, other);
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
      expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.opening);
      expect(readFileSync(join(run.root, "personal.txt"), "utf8")).toBe(
        "Unrelated work\n"
      );
      expect(
        git(run.root, ["status", "--porcelain=v1", "--untracked-files=all"])
      ).toBe("?? personal.txt");
      expect(finishRebase(other)).toBe(1);
      expect(finishRebase(other)).toBe(0);
    }
  );

  eachBackend(
    "main already at the target, a clean primary changed from its baseline on side, and a real `rebase --update-refs` in another checkout reserving main: the switch finalize never tried is refused all the same, and the next step names the reservation, never a switch",
    (initArguments) => {
      let other = "";
      const run = behindRun(
        (fixture) => {
          git(fixture.root, ["switch", "-q", "-c", "side"]);
          git(fixture.root, ["branch", "-f", "main", fixture.target]);
          other = stopRebaseReservingMain(fixture, fixture.target);
        },
        false,
        initArguments
      );
      // The primary, a preserved checkout the controller does not run in,
      // moves after the run's baseline, and the user approves that exact
      // state: the manifest holds, but finalize never synchronizes it.
      writeFixture(run.root, "later.txt", "Later work\n");
      git(run.root, ["add", "later.txt"]);
      git(run.root, ["commit", "-q", "-m", "Later work"]);
      const moved = git(run.root, ["rev-parse", "HEAD"]);
      const digest = verifyLoop(run.author).violations.find(
        (violation) =>
          violation.code === "preserved-worktree-changed" &&
          violation.path === run.root
      )?.changeDigest;
      expect(digest).toEqual(expect.any(String));
      grantLoopOverride(
        run.author,
        run.runId,
        "controller",
        run.root,
        digest as string,
        "user",
        "Keep the later work."
      );
      const result = finalize(run);
      expectReservedAtTarget(result, run.root, run.target, other);
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
      expect(git(run.root, ["rev-parse", "HEAD"])).toBe(moved);
      expect(readFileSync(join(run.root, "later.txt"), "utf8")).toBe(
        "Later work\n"
      );
      expect(
        git(run.root, ["status", "--porcelain=v1", "--untracked-files=all"])
      ).toBe("");
      expect(finishRebase(other)).toBe(1);
      expect(finishRebase(other)).toBe(0);
    }
  );

  eachBackend(
    "main already at the target and a primary on side with preserved work, with no reservation: nothing is recorded, and the next step still says to switch it back",
    (initArguments) => {
      const run = behindRun(
        (fixture) => {
          dirtyOnSide(fixture);
          git(fixture.root, ["branch", "-f", "main", fixture.target]);
        },
        false,
        initArguments
      );
      const result = finalize(run);
      expect(result.cleanup.localTarget).toBeUndefined();
      const step = result.receipt.nextStep;
      expect(step?.kind).toBe("primary-off-target");
      expect(step?.summary).toBe(
        "The primary checkout is not on main. Once its work is shipped, preserved, or excluded, switch it back."
      );
      expect(step?.command).toBe(`git -C ${fixtureWord(run.root)} switch main`);
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
      expect(branchAt(run.root)).toBe(run.target);
    }
  );

  eachBackend(
    "a clean primary on another branch, main missing, and another checkout on the unborn main: the primary never creates it",
    (initArguments) => {
      let orphan = "";
      const run = behindRun(
        (fixture) => {
          git(fixture.root, ["switch", "-q", "-c", "side"]);
          git(fixture.root, ["branch", "-q", "-D", "main"]);
          orphan = join(fixture.base, "orphan");
          git(fixture.root, [
            "worktree",
            "add",
            "-q",
            "--orphan",
            "-b",
            "main",
            orphan,
          ]);
          writeFixture(orphan, "orphan.txt", "Work on an unborn branch\n");
        },
        true,
        initArguments
      );
      const result = finalize(run, run.root);
      expect(result.cleanup.primaryUpdated).toBe(false);
      expect(result.cleanup.localTarget).toMatchObject({
        from: null,
        left: { kind: "checked-out" },
        result: "left",
      });
      expect(result.cleanup.localTarget?.left?.reason).toContain(
        `it is checked out in ${orphan}`
      );
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
      expect(
        gitExitCode(run.root, [
          "rev-parse",
          "--verify",
          "--quiet",
          "refs/heads/main",
        ])
      ).toBe(1);
    }
  );

  eachBackend(
    "a clean primary on another branch, main missing, and no checkout holding it: switched to a new main at the target, read back",
    (initArguments) => {
      const run = behindRun(
        ({ root }) => {
          git(root, ["switch", "-q", "-c", "side"]);
          git(root, ["branch", "-q", "-D", "main"]);
        },
        true,
        initArguments
      );
      const result = finalize(run, run.root);
      expect(result.cleanup.errors).toEqual([]);
      expect(result.cleanup.localTarget).toEqual({
        branch: "main",
        from: null,
        method: "switch-create",
        result: "created",
        to: run.target,
      });
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
      expect(branchAt(run.root)).toBe(run.target);
    }
  );

  eachBackend(
    "a target-contained branch a real `rebase --update-refs` in another checkout reserves: never deleted, and the rebase still finishes",
    (initArguments) => {
      let other = "";
      const run = behindRun(
        (fixture) => {
          dirtyOnSide(fixture);
          // At main's commit, which the target contains, and held by no
          // checkout's HEAD, so finalize deletes it when nothing reserves it.
          git(fixture.root, ["branch", "-q", "parked", fixture.opening]);
          other = stopRebaseReservingMain(fixture);
          const gitDirectory = git(other, ["rev-parse", "--absolute-git-dir"]);
          expect(
            readFileSync(join(gitDirectory, "rebase-merge/update-refs"), "utf8")
          ).toContain(`refs/heads/parked\n${fixture.opening}\n`);
        },
        false,
        initArguments
      );
      const result = finalize(run);
      expect(
        result.cleanup.removedBranches.map(({ branch }) => branch)
      ).not.toContain("parked");
      expect(branchAt(run.root, "parked")).toBe(run.opening);
      expect(result.cleanup.offer).toBeUndefined();
      expect(result.outcome).toBe("relinquished");
      expect(
        blockerFor(result.blockers, "Delete local branches contained")
      ).toBeUndefined();
      // The rebase finishes, and moves parked as it planned to.
      expect(finishRebase(other)).toBe(0);
      expect(branchAt(run.root, "parked")).not.toBe(run.opening);
    }
  );
});

describe("the refusal log of a finalization the holder scan leaves open", () => {
  const cliPath = fileURLToPath(
    new URL(
      "../../../skills/simple-changes/scripts/simple-changes.ts",
      import.meta.url
    )
  );

  // Every entry of the run's refusal log, oldest first.
  const logged = (root: string): RefusalEntry[] => {
    const state = join(root, ".git", "simple-changes");
    return refusalLogGenerations(state).flatMap((generation) =>
      readFileSync(join(state, refusalLogGeneration(generation)), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as RefusalEntry)
    );
  };

  test.each([
    ["already at the target", true, ["primary-off-target"]],
    ["behind the target", false, ["primary-off-target", "target-behind"]],
  ] as const)(
    "main %s and reserved by a real `rebase --update-refs` in another checkout, with a clean primary on side: the CLI counts the refusal under the step's own blocker kind, with every kind that stood",
    (_, atTarget: boolean, kinds) => {
      const run = behindRun((fixture) => {
        git(fixture.root, ["switch", "-q", "-c", "side"]);
        if (atTarget) {
          git(fixture.root, ["branch", "-f", "main", fixture.target]);
        }
        stopRebaseReservingMain(
          fixture,
          atTarget ? fixture.target : fixture.opening
        );
      }, true);
      const finalized = spawnSync(
        [
          process.execPath,
          cliPath,
          "loop",
          "finalize",
          "--run-id",
          run.runId,
          "--agent-id",
          "controller",
          "--reason",
          "Delivered the change.",
          "--repo",
          run.root,
        ],
        {
          env: { ...process.env, SIMPLE_CHANGES_SKILL_ROOTS: "" },
          stderr: "pipe",
          stdout: "pipe",
        }
      );
      expect(finalized.exitCode).toBe(EXIT_CODES.unsafe);
      expect(new TextDecoder().decode(finalized.stderr)).toContain(
        `Relinquished ${run.runId}`
      );
      expect(logged(run.root).at(-1)).toMatchObject({
        blockers: [...kinds],
        command: "loop finalize",
        exitCode: EXIT_CODES.unsafe,
        guard: "primary-off-target",
        runId: run.runId,
      });
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
    }
  );
});

describe("a bare repository with linked worktrees", () => {
  eachBackend(
    "its HEAD naming main, every checkout off main, and a primary with work of its own: main is fast-forwarded by compare-and-swap",
    (initArguments) => {
      const run = bareRun(initArguments, true);
      expect(
        checkoutsHoldingBranch(run.root, run.bare, "main").map(
          ({ checkout }) => checkout
        )
      ).toEqual([]);
      const result = finalize(run);
      expect(result.cleanup.localTarget).toEqual({
        branch: "main",
        from: run.opening,
        method: "update-ref",
        result: "fast-forwarded",
        to: run.target,
      });
      expect(branchAt(run.bare)).toBe(run.target);
      expect(git(run.bare, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
      expect(readFileSync(join(run.root, "personal.txt"), "utf8")).toBe(
        "Unrelated work\n"
      );
    }
  );

  eachBackend(
    "its HEAD naming main, and a clean primary on another branch: switched to main, which is fast-forwarded",
    (initArguments) => {
      const run = bareRun(initArguments, false);
      const result = finalize(run);
      expect(result.cleanup.errors).toEqual([]);
      expect(result.cleanup.localTarget).toEqual({
        branch: "main",
        from: run.opening,
        method: "merge-ff-only",
        result: "fast-forwarded",
        to: run.target,
      });
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
      expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.target);
    }
  );

  eachBackend(
    "a linked checkout on main: it still holds main, which is left",
    (initArguments) => {
      let other = "";
      const run = bareRun(initArguments, true, ({ bare, base }) => {
        other = join(base, "other");
        git(bare, ["worktree", "add", "-q", other, "main"]);
        writeFixture(other, "untracked-work.txt", "Work in progress\n");
      });
      const result = finalize(run);
      expect(result.cleanup.localTarget).toMatchObject({
        left: { kind: "checked-out" },
        result: "left",
      });
      const reason = result.cleanup.localTarget?.left?.reason ?? "";
      expect(reason).toContain(`it is checked out in ${other}`);
      expect(reason).not.toContain(run.bare);
      expect(branchAt(run.bare)).toBe(run.opening);
    }
  );
});

describe.skipIf(!reftableSupported)(REFTABLE_TITLE, () => {
  // Git keeps a regular file where the files backend's `refs/heads` folder
  // would be, so no loose ref path under it can be read.
  const reftableRun = (
    setup: (fixture: Omit<Run, "runId">) => void = () => undefined,
    fromPrimary = false
  ): Run => {
    const run = behindRun(setup, fromPrimary, REFTABLE);
    expect(git(run.root, ["rev-parse", "--show-ref-format"])).toBe("reftable");
    expect(lstatSync(join(run.root, ".git", "refs", "heads")).isFile()).toBe(
      true
    );
    return run;
  };

  test("checked out in the clean primary: fast-forwarded with its files, and the run completes", () => {
    const run = reftableRun(() => undefined, true);
    const result = finalize(run, run.root);
    expect(result.blockers).toEqual([]);
    expect(result.outcome).toBe("completed");
    expect(result.cleanup.localTarget).toEqual({
      branch: "main",
      from: run.opening,
      method: "merge-ff-only",
      result: "fast-forwarded",
      to: run.target,
    });
    expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.target);
    expect(git(run.root, ["branch", "--show-current"])).toBe("main");
    expect(readFileSync(join(run.root, "delivered.txt"), "utf8")).toBe(
      "Delivered\n"
    );
    expect(readLoopLease(run.root)).toBeNull();
  });

  test("a clean primary on another branch: switched to main, which is fast-forwarded", () => {
    const run = reftableRun(({ root }) => {
      git(root, ["switch", "-q", "-c", "side"]);
    }, true);
    const result = finalize(run, run.root);
    expect(result.cleanup.errors).toEqual([]);
    expect(result.cleanup.localTarget).toMatchObject({
      method: "merge-ff-only",
      result: "fast-forwarded",
    });
    expect(git(run.root, ["branch", "--show-current"])).toBe("main");
    expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.target);
  });

  test("not checked out anywhere: fast-forwarded by compare-and-swap", () => {
    const run = reftableRun(dirtyOnSide);
    const result = finalize(run);
    expect(result.cleanup.localTarget).toEqual({
      branch: "main",
      from: run.opening,
      method: "update-ref",
      result: "fast-forwarded",
      to: run.target,
    });
    expect(branchAt(run.root)).toBe(run.target);
    expect(git(run.root, ["branch", "--show-current"])).toBe("side");
    expect(readFileSync(join(run.root, "personal.txt"), "utf8")).toBe(
      "Unrelated work\n"
    );
  });

  test("missing, and no checkout holding it: created by compare-and-swap", () => {
    const run = reftableRun((fixture) => {
      dirtyOnSide(fixture);
      git(fixture.root, ["branch", "-q", "-D", "main"]);
    });
    const result = finalize(run);
    expect(result.cleanup.localTarget).toEqual({
      branch: "main",
      from: null,
      method: "update-ref",
      result: "created",
      to: run.target,
    });
    expect(branchAt(run.root)).toBe(run.target);
  });

  test("a symbolic ref naming a branch dirty in another checkout: left, and neither moves", () => {
    let other = "";
    const run = reftableRun((fixture) => {
      dirtyOnSide(fixture);
      other = join(fixture.base, "other");
      git(fixture.root, ["worktree", "add", "-q", "-b", "linked", other]);
      writeFixture(other, "README.md", "# Fixture, edited elsewhere\n");
      git(fixture.root, ["branch", "-q", "-D", "main"]);
      git(fixture.root, [
        "symbolic-ref",
        "refs/heads/main",
        "refs/heads/linked",
      ]);
    });
    const result = finalize(run);
    expect(result.cleanup.localTarget).toMatchObject({
      from: run.opening,
      left: { kind: "symbolic" },
      result: "left",
    });
    expect(result.cleanup.localTarget?.left?.reason).toContain(
      "refs/heads/main is a symbolic ref to refs/heads/linked"
    );
    expect(git(run.root, ["symbolic-ref", "refs/heads/main"])).toBe(
      "refs/heads/linked"
    );
    expect(branchAt(run.root, "linked")).toBe(run.opening);
    expect(git(other, ["diff", "--name-only"])).toBe("README.md");
  });

  const id = "0".repeat(40);
  test.each([
    ["its HEAD", null, "", null],
    [
      "a rebase's head-name",
      "rebase-merge/head-name",
      "refs/heads/main\n",
      "a rebase that started from main (rebase-merge/head-name)",
    ],
    [
      "a rebase's update-refs",
      "rebase-merge/update-refs",
      `refs/heads/main\n${id}\n${id}\n`,
      "a rebase --update-refs that will move refs/heads/main (rebase-merge/update-refs)",
    ],
    [
      "a bisect's start record",
      "BISECT_START",
      "main\n",
      "a bisect that started from main (BISECT_START)",
    ],
  ] as const)(
    "held by another checkout through %s, records Git keeps as files: left",
    (_, record, contents, by) => {
      let other = "";
      const run = reftableRun((fixture) => {
        dirtyOnSide(fixture);
        other = join(fixture.base, "other");
        git(
          fixture.root,
          record === null
            ? ["worktree", "add", "-q", other, "main"]
            : ["worktree", "add", "-q", "--detach", other]
        );
        // Work of its own keeps the checkout through finalize's cleanup.
        writeFixture(other, "untracked-work.txt", "Work in progress\n");
        if (record !== null) {
          const gitDirectory = git(other, ["rev-parse", "--absolute-git-dir"]);
          if (record === "rebase-merge/update-refs") {
            writeFixture(
              gitDirectory,
              "rebase-merge/head-name",
              "detached HEAD\n"
            );
          }
          writeFixture(gitDirectory, record, contents);
        }
      });
      expect(
        checkoutsHoldingBranch(run.root, join(run.root, ".git"), "main").map(
          (holder) => [holder.checkout, holder.by]
        )
      ).toEqual([[other, by]]);
      const result = finalize(run);
      expect(result.cleanup.localTarget).toMatchObject({
        left: { kind: "checked-out" },
        result: "left",
      });
      expect(result.cleanup.localTarget?.left?.reason).toContain(
        by === null
          ? `it is checked out in ${other}`
          : `it is reserved by ${by} in ${other}`
      );
      expect(branchAt(run.root)).toBe(run.opening);
    }
  );
});

describe("held units", () => {
  const CONTROLLER = "controller";
  const commitAll = (root: string, message: string): string => {
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", message]);
    return git(root, ["rev-parse", "HEAD"]);
  };
  const unitFrom = (
    template: ChangeUnit,
    id: string,
    paths: string[]
  ): ChangeUnit => ({
    ...template,
    dependencies: [],
    id,
    operations: ["commit"],
    outcome: `${id}.`,
    paths,
    requiredAuthority: ["local-write"],
    title: id,
  });
  const hold = (root: string, runId: string, unitId: string) => {
    const request = {
      agentId: CONTROLLER,
      readinessEvidence: [`${unitId}: failed review.`],
      reason: "Independent review found a defect.",
      runId,
      unitId,
    };
    const preview = holdScopedUnit(root, request);
    return holdScopedUnit(root, {
      ...request,
      approval: {
        approvalReference: "chat:user-approval-1",
        approvedBy: "repository-owner",
        observationDigest: preview.observationDigest,
      },
    });
  };

  /**
   * A Ship run from a primary checkout on its own branch, `work`, whose
   * committed units are held; a prepared author's commit moved the target
   * past the local main, which no checkout holds.
   */
  const heldRun = (held: string[], onMain = false, unrelatedTarget = false) => {
    const { root } = repository();
    git(root, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(root, [
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ]);
    const opening = git(root, ["rev-parse", "HEAD"]);
    if (!onMain) {
      git(root, ["switch", "-q", "-c", "work"]);
    }
    writeFixture(root, "feature.txt", "draft feature\n");
    writeFixture(root, "role/check.ts", "export const check = 1;\n");
    const lease = startLoop(root, CONTROLLER, "ship");
    const inventory = captureInventory(root);
    const preview = buildPreviewPlan(
      inventory,
      inventory,
      compareSnapshots(inventory, inventory)
    );
    const [template] = preview.units;
    if (!template) {
      throw new Error("Expected a previewed unit");
    }
    recordShipmentScope(root, lease.runId, CONTROLLER, {
      ...preview,
      units: [
        unitFrom(template, "feature", ["feature.txt"]),
        unitFrom(template, "role", ["role/check.ts"]),
      ],
    });
    const prepared = prepareAgentWorktree(
      root,
      lease.runId,
      "delivery-author",
      "delivery"
    );
    // The target gains the feature, or, when every unit stays held, only
    // unrelated work.
    writeFixture(
      prepared.path,
      unrelatedTarget ? "unrelated.txt" : "feature.txt",
      unrelatedTarget ? "unrelated work\n" : "draft feature\n"
    );
    const target = commitAll(prepared.path, "Target work");
    git(root, ["update-ref", "refs/remotes/origin/main", target]);
    if (!onMain) {
      commitAll(root, "Work in progress");
    }
    for (const unitId of held) {
      expect(hold(root, lease.runId, unitId).status).toBe("held");
    }
    return { opening, root, runId: lease.runId, target };
  };

  test("a held unit on another branch does not hold main: fast-forwarded", () => {
    const run = heldRun(["role"]);
    const result = finalizeLoop(run.root, run.runId, CONTROLLER, "Held one.");
    expect(result.receipt.heldUnits?.map((unit) => unit.unitId)).toEqual([
      "role",
    ]);
    expect(result.cleanup.localTarget).toMatchObject({
      method: "update-ref",
      result: "fast-forwarded",
    });
    expect(branchAt(run.root)).toBe(run.target);
    expect(branchAt(run.root, "work")).toBe(
      git(run.root, ["rev-parse", "HEAD"])
    );
  });

  eachBackend(
    "main already at the target, a primary on side that is a held unit's source, and a real `rebase --update-refs` in another checkout reserving main: the switch finalize never tried is refused all the same, and the next step names the reservation, never a switch",
    (initArguments) => {
      // A Ship run packaged from the primary on side, whose `feature`
      // already reached the target and whose `role` is held; main is at
      // the target, and another checkout's rebase reserved it before the
      // run started.
      const { base, root } = repository(initArguments);
      git(root, [
        "remote",
        "add",
        "origin",
        "https://example.invalid/repo.git",
      ]);
      const opening = git(root, ["rev-parse", "HEAD"]);
      const target = commitWithFile(
        root,
        base,
        opening,
        "feature.txt",
        "draft feature\n",
        [opening]
      );
      git(root, ["update-ref", "refs/remotes/origin/main", target]);
      git(root, [
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/main",
      ]);
      git(root, ["switch", "-q", "-c", "side"]);
      git(root, ["branch", "-f", "main", target]);
      const other = stopRebaseReservingMain(
        { author: root, base, opening, root, target },
        target
      );
      writeFixture(root, "feature.txt", "draft feature\n");
      writeFixture(root, "role/check.ts", "export const check = 1;\n");
      const lease = startLoop(root, CONTROLLER, "ship");
      const inventory = captureInventory(root);
      const preview = buildPreviewPlan(
        inventory,
        inventory,
        compareSnapshots(inventory, inventory)
      );
      const [template] = preview.units;
      if (!template) {
        throw new Error("Expected a previewed unit");
      }
      recordShipmentScope(root, lease.runId, CONTROLLER, {
        ...preview,
        units: [
          unitFrom(template, "feature", ["feature.txt"]),
          unitFrom(template, "role", ["role/check.ts"]),
        ],
      });
      expect(hold(root, lease.runId, "role").status).toBe("held");
      const { draftReview: _review, ...draft } = draftShipmentOutcome(
        root,
        lease.runId
      ).draft;
      recordShipmentOutcome(root, lease.runId, CONTROLLER, {
        ...draft,
        units: draft.units.map((unit) => ({
          ...unit,
          evidence: ["Reviewed and checked at the final target."],
          summary: `Delivered ${unit.unitId}.`,
        })),
      });
      // Work the outcome does not cover keeps delivery unverified, so the
      // primary's place is a blocker and the next step speaks to it.
      writeFixture(root, "personal.txt", "Unrelated work\n");
      const result = finalizeLoop(root, lease.runId, CONTROLLER, "Held one.");
      expect(result.receipt.heldUnits?.map((unit) => unit.unitId)).toEqual([
        "role",
      ]);
      expectReservedAtTarget(result, root, target, other);
      expect(git(root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
      expect(git(root, ["rev-parse", "HEAD"])).toBe(opening);
      expect(readFileSync(join(root, "role/check.ts"), "utf8")).toBe(
        "export const check = 1;\n"
      );
      expect(readFileSync(join(root, "feature.txt"), "utf8")).toBe(
        "draft feature\n"
      );
      expect(readFileSync(join(root, "personal.txt"), "utf8")).toBe(
        "Unrelated work\n"
      );
      // The target edits no README.md, so the rebase stops only once.
      expect(finishRebase(other)).toBe(0);
    }
  );

  test("every unit held and the target moved: the pinned target's main stays", () => {
    const run = heldRun(["feature", "role"], false, true);
    const result = finalizeLoop(run.root, run.runId, CONTROLLER, "Held all.");
    expect(result.cleanup.localTarget).toMatchObject({
      left: { kind: "held" },
      result: "left",
    });
    expect(result.cleanup.localTarget?.left?.reason).toContain(
      `every scoped unit is held and the target moved from ${run.opening}`
    );
    expect(branchAt(run.root)).toBe(run.opening);
    expect(blockerFor(result.blockers, BEHIND)).toContain(
      "Finalize did not fast-forward it: every scoped unit is held"
    );
  });

  test("a held unit packaged from the primary on main: main keeps its commit", () => {
    const run = heldRun(["role"], true);
    const result = finalizeLoop(run.root, run.runId, CONTROLLER, "Held one.");
    expect(result.cleanup.localTarget).toMatchObject({
      left: { kind: "held" },
      result: "left",
    });
    expect(branchAt(run.root)).toBe(run.opening);
    expect(readFileSync(join(run.root, "role/check.ts"), "utf8")).toBe(
      "export const check = 1;\n"
    );
  });

  /**
   * A Ship run from a clean primary, whose units are uncommitted work in a
   * linked checkout, `source`, on `sourceBranch`; a prepared author's commit
   * moved the target past main. The primary, the run's controller, is on
   * `side`, so finalize may switch it to main, or, when the source is on
   * main too, on main, so finalize may fast-forward it.
   */
  const linkedHeldRun = (
    initArguments: readonly string[],
    held: string[],
    { sourceBranch = "work", unrelatedTarget = false } = {}
  ) => {
    const { base, root } = repository(initArguments);
    git(root, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(root, [
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ]);
    const opening = git(root, ["rev-parse", "HEAD"]);
    const source = join(base, "source");
    if (sourceBranch === "main") {
      git(root, ["worktree", "add", "-q", "--force", source, "main"]);
    } else {
      git(root, ["switch", "-q", "-c", "side"]);
      git(root, ["worktree", "add", "-q", "-b", sourceBranch, source]);
    }
    writeFixture(source, "feature.txt", "draft feature\n");
    writeFixture(source, "role/check.ts", "export const check = 1;\n");
    const lease = startLoop(root, CONTROLLER, "ship");
    const inventory = captureInventory(root);
    const preview = buildPreviewPlan(
      inventory,
      inventory,
      compareSnapshots(inventory, inventory)
    );
    const [template] = preview.units;
    if (!template) {
      throw new Error("Expected a previewed unit");
    }
    recordShipmentScope(root, lease.runId, CONTROLLER, {
      ...preview,
      units: [
        {
          ...unitFrom(template, "feature", ["feature.txt"]),
          sourceWorktree: source,
        },
        {
          ...unitFrom(template, "role", ["role/check.ts"]),
          sourceWorktree: source,
        },
      ],
    });
    const prepared = prepareAgentWorktree(
      root,
      lease.runId,
      "delivery-author",
      "delivery"
    );
    writeFixture(
      prepared.path,
      unrelatedTarget ? "unrelated.txt" : "feature.txt",
      unrelatedTarget ? "unrelated work\n" : "draft feature\n"
    );
    const target = commitAll(prepared.path, "Target work");
    git(root, ["update-ref", "refs/remotes/origin/main", target]);
    for (const unitId of held) {
      expect(hold(root, lease.runId, unitId).status).toBe("held");
    }
    return { opening, root, runId: lease.runId, source, target };
  };

  for (const missing of [false, true]) {
    eachBackend(
      `every unit held in another checkout and the target moved, main ${missing ? "missing" : "behind"}: the clean primary on side is never switched to main`,
      (initArguments) => {
        const run = linkedHeldRun(initArguments, ["feature", "role"], {
          unrelatedTarget: true,
        });
        if (missing) {
          git(run.root, ["branch", "-q", "-D", "main"]);
        }
        const result = finalizeLoop(
          run.root,
          run.runId,
          CONTROLLER,
          "Held all."
        );
        expect(result.cleanup.localTarget).toEqual({
          branch: "main",
          from: missing ? null : run.opening,
          left: {
            kind: "held",
            reason: `every scoped unit is held and the target moved from ${run.opening}, so the run closes only at its pinned target`,
          },
          result: "left",
          to: run.target,
        });
        expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
        expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.opening);
        expect(
          gitExitCode(run.root, [
            "rev-parse",
            "--verify",
            "-q",
            "refs/heads/main",
          ])
        ).toBe(missing ? 1 : 0);
        if (!missing) {
          expect(branchAt(run.root)).toBe(run.opening);
        }
      }
    );
  }

  eachBackend(
    "a clean primary on main, a held unit's source branch: main keeps its commit, and the primary its place",
    (initArguments) => {
      const run = linkedHeldRun(initArguments, ["role"], {
        sourceBranch: "main",
      });
      // The held checkout leaves main, with its work, after the hold; the
      // hold still names main as its source branch.
      git(run.source, ["switch", "-q", "-c", "elsewhere"]);
      const result = finalizeLoop(run.root, run.runId, CONTROLLER, "Held one.");
      expect(result.cleanup.localTarget).toEqual({
        branch: "main",
        from: run.opening,
        left: {
          kind: "held",
          reason:
            "main is a held unit's source branch, which keeps its commit as held",
        },
        result: "left",
        to: run.target,
      });
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
      expect(branchAt(run.root)).toBe(run.opening);
      expect(
        git(run.root, ["status", "--porcelain=v1", "--untracked-files=all"])
      ).toBe("");
    }
  );

  eachBackend(
    "a held unit in another checkout on its own branch: the clean primary is still switched to main and fast-forwarded",
    (initArguments) => {
      const run = linkedHeldRun(initArguments, ["role"]);
      const result = finalizeLoop(run.root, run.runId, CONTROLLER, "Held one.");
      expect(result.cleanup.localTarget).toEqual({
        branch: "main",
        from: run.opening,
        method: "merge-ff-only",
        result: "fast-forwarded",
        to: run.target,
      });
      expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
      expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.target);
      expect(branchAt(run.root, "work")).toBe(run.opening);
    }
  );
});

describe("a lost or failed Git answer", () => {
  const libraryPath = (name: string): string =>
    fileURLToPath(
      new URL(
        `../../../skills/simple-changes/scripts/lib/${name}`,
        import.meta.url
      )
    );

  const finalizeInChild = (
    run: Run,
    flag: string,
    lost: number,
    failFlag = "",
    from = run.author,
    failure?: { exitCode: number; stderr: string; stdout?: string },
    failures?: number
  ) => {
    const body = `import { finalizeLoop } from ${JSON.stringify(libraryPath("loop-lease.ts"))};
const result = finalizeLoop(${JSON.stringify(from)}, ${JSON.stringify(run.runId)}, "controller", "Delivered the change.");
console.log(JSON.stringify({ blockers: result.blockers, errors: result.cleanup.errors, localTarget: result.cleanup.localTarget ?? null, nextStep: result.receipt.nextStep ?? null, notes: result.cleanup.notes, removed: result.cleanup.removedBranches.map(({ branch }) => branch) }));
`;
    return runWithFakeGit(
      {
        body,
        failFlag,
        flag,
        lost,
        ...(failure ? { failure } : {}),
        ...(failures === undefined ? {} : { failures }),
      },
      (cleanup) => cleanups.push(cleanup)
    );
  };

  test("a lost list of incoming additions leaves the stale branch and primary in place", () => {
    const run = behindRun(({ root }) => {
      git(root, ["switch", "-q", "-c", "side"]);
    }, true);
    const { reply, remaining } = finalizeInChild(
      run,
      "--diff-filter=A --name-only --exit-code -z",
      1,
      "",
      run.root
    );
    expect(remaining).toBe(0);
    expect(reply).toMatchObject({
      localTarget: {
        left: {
          kind: "unknown",
          reason: expect.stringContaining("could not verify incoming paths"),
        },
        result: "left",
      },
    });
    expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
    expect(branchAt(run.root)).toBe(run.opening);
  });

  test("the branch's commit lost twice: left as unknown", () => {
    const run = behindRun(dirtyOnSide);
    const { reply } = finalizeInChild(
      run,
      "rev-parse --verify --quiet refs/heads/main",
      2
    );
    expect(reply).toMatchObject({
      localTarget: { left: { kind: "unknown" }, result: "left" },
    });
    expect(
      (reply as { localTarget: { left: { reason: string } } }).localTarget.left
        .reason
    ).toContain("retry the command");
    expect(branchAt(run.root)).toBe(run.opening);
  });

  test("the ancestry question failing: left as unknown", () => {
    const run = behindRun(dirtyOnSide);
    const { reply } = finalizeInChild(run, "", 0, "--is-ancestor");
    expect(reply).toMatchObject({
      localTarget: { left: { kind: "unknown" }, result: "left" },
    });
    expect(branchAt(run.root)).toBe(run.opening);
  });

  test("Git refusing the clean primary's fast-forward: left, with Git's refusal as the reason", () => {
    const run = behindRun(() => undefined, true);
    const { reply } = finalizeInChild(run, "", 0, "--ff-only", run.root);
    const { errors, localTarget } = reply as {
      errors: string[];
      localTarget: { left: { kind: string; reason: string } };
    };
    expect(errors).toEqual([
      `Could not fast-forward clean primary checkout to ${run.target}: error: simulated failure`,
    ]);
    expect(localTarget).toMatchObject({
      from: run.opening,
      left: { kind: "unknown" },
      result: "left",
    });
    expect(localTarget.left.reason).toBe(
      `Could not fast-forward clean primary checkout to ${run.target}: error: simulated failure`
    );
    expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.opening);
  });

  test("whether the branch is a symbolic ref lost twice: left as unknown", () => {
    const run = behindRun(dirtyOnSide);
    const { reply } = finalizeInChild(
      run,
      "symbolic-ref -q refs/heads/main",
      2
    );
    expect(reply).toMatchObject({
      localTarget: { left: { kind: "unknown" }, result: "left" },
    });
    expect(branchAt(run.root)).toBe(run.opening);
  });

  test.each([
    ["names main", true],
    ["reaches main through a symbolic ref", false],
  ] as const)(
    "a Git older than 2.39, without --no-recurse, and a clean primary whose HEAD file %s: the HEAD file decides",
    (_, direct) => {
      const run = behindRun(({ root }) => {
        if (!direct) {
          git(root, ["symbolic-ref", "refs/aliases/main", "refs/heads/main"]);
          git(root, ["symbolic-ref", "HEAD", "refs/aliases/main"]);
        }
      }, true);
      const { reply } = finalizeInChild(run, "", 0, "--no-recurse", run.root, {
        exitCode: 129,
        stderr: "error: unknown option `no-recurse'",
      });
      expect(reply).toMatchObject({
        localTarget: direct
          ? { method: "merge-ff-only", result: "fast-forwarded" }
          : { left: { kind: "symbolic" }, result: "left" },
      });
      expect(branchAt(run.root)).toBe(direct ? run.target : run.opening);
    }
  );

  interface Left {
    localTarget: {
      from: string | null;
      left: { kind: string; reason: string };
    };
    nextStep: { command: string; summary: string };
  }

  test("whether main is a symbolic ref lost twice while the clean primary holds it: left as unknown with the lost answer and a retry, never as a baseline change", () => {
    // The primary is unchanged from its baseline and clean, and every read
    // after the two lost answers succeeds.
    const run = behindRun(() => undefined, true);
    const { reply, remaining } = finalizeInChild(
      run,
      "symbolic-ref -q refs/heads/main",
      2,
      "",
      run.root
    );
    expect(remaining).toBe(0);
    const { localTarget, nextStep } = reply as Left;
    expect(localTarget).toMatchObject({
      from: run.opening,
      left: { kind: "unknown" },
      result: "left",
    });
    expect(localTarget.left.reason).toContain(
      'git "symbolic-ref -q refs/heads/main" exited 0 without printing its answer, twice'
    );
    expect(localTarget.left.reason).toContain("retry the command");
    expect(localTarget.left.reason).not.toContain("baseline");
    expect(nextStep.summary).toContain(
      "The local target branch main is behind the target. Finalize left it: "
    );
    expect(nextStep.summary).toContain(
      "Resume the run and finalize again to retry"
    );
    expect(nextStep.command).toBe(
      `simple-changes loop start --mode resume --agent-id controller --repo ${fixtureWord(run.root)}`
    );
    expect(branchAt(run.root)).toBe(run.opening);
    expect(git(run.root, ["rev-parse", "HEAD"])).toBe(run.opening);
  });

  test("Git refusing the compare-and-swap while main still reads its old commit: left as unknown, not as changed", () => {
    const run = behindRun(dirtyOnSide);
    const { reply } = finalizeInChild(
      run,
      "",
      0,
      "update-ref --no-deref -m",
      run.author,
      { exitCode: 128, stderr: "fatal: cannot lock ref 'refs/heads/main'" }
    );
    const { localTarget } = reply as Left;
    expect(localTarget).toMatchObject({
      from: run.opening,
      left: { kind: "unknown" },
      result: "left",
    });
    expect(localTarget.left.reason).toContain(
      "Git refused the compare-and-swap (fatal: cannot lock ref 'refs/heads/main')"
    );
    expect(localTarget.left.reason).toContain(
      `main still reads ${run.opening}`
    );
    expect(branchAt(run.root)).toBe(run.opening);
  });

  test("reading main back after the compare-and-swap lost twice: unknown, not changed", () => {
    const run = behindRun(dirtyOnSide);
    const body = `import { swapLocalTarget } from ${JSON.stringify(libraryPath("local-target-sync.ts"))};
console.log(JSON.stringify(swapLocalTarget(${JSON.stringify(run.root)}, "run", "main", ${JSON.stringify(run.opening)}, ${JSON.stringify(run.target)}, "test swap")));
`;
    const { reply, remaining } = runWithFakeGit(
      { body, flag: "rev-parse --verify --quiet refs/heads/main", lost: 2 },
      (cleanup) => cleanups.push(cleanup)
    );
    expect(remaining).toBe(0);
    expect(reply).toMatchObject({ kind: "unknown" });
    expect((reply as { reason: string }).reason).toContain(
      "the compare-and-swap ran, but reading main back lost Git's answer"
    );
    // The swap itself ran.
    expect(branchAt(run.root)).toBe(run.target);
  });

  const READ_MAIN = "rev-parse --verify --quiet refs/heads/main";
  const READ_FAILURE = {
    exitCode: 128,
    stderr: "fatal: simulated ref read failure",
  };

  test("one read of main failing with exit 128 while no checkout holds it: left as unknown with Git's error, never created and never changed", () => {
    const run = behindRun(dirtyOnSide);
    const { reply } = finalizeInChild(
      run,
      "",
      0,
      READ_MAIN,
      run.author,
      READ_FAILURE,
      1
    );
    const { localTarget } = reply as Left;
    expect(localTarget).toMatchObject({
      from: null,
      left: { kind: "unknown" },
      result: "left",
    });
    expect(localTarget.left.reason).toContain(
      `exited 128: ${READ_FAILURE.stderr}`
    );
    expect(localTarget.left.reason).not.toContain("appeared");
    expect(branchAt(run.root)).toBe(run.opening);
  });

  const swapInChild = (run: Run, from: string) =>
    runWithFakeGit(
      {
        body: `import { swapLocalTarget } from ${JSON.stringify(libraryPath("local-target-sync.ts"))};
console.log(JSON.stringify(swapLocalTarget(${JSON.stringify(run.root)}, "run", "main", ${JSON.stringify(from)}, ${JSON.stringify(run.target)}, "test swap")));
`,
        failFlag: READ_MAIN,
        failure: READ_FAILURE,
        flag: "",
        lost: 0,
      },
      (cleanup) => cleanups.push(cleanup)
    ).reply as { kind: string; reason: string };

  test("reading main back failing with exit 128 after the compare-and-swap ran: unknown, never changed or missing", () => {
    const run = behindRun(dirtyOnSide);
    const left = swapInChild(run, run.opening);
    expect(left.kind).toBe("unknown");
    expect(left.reason).toContain(
      `the compare-and-swap ran, but reading main back failed (git ${READ_MAIN} exited 128: ${READ_FAILURE.stderr})`
    );
    expect(left.reason).not.toContain("missing");
    // The swap itself ran, and main reached the target.
    expect(branchAt(run.root)).toBe(run.target);
  });

  test("reading main back failing with exit 128 after Git refused the compare-and-swap: unknown, never changed or missing", () => {
    const run = behindRun(dirtyOnSide);
    // An old value main is not at, so Git refuses.
    const left = swapInChild(run, "1".repeat(run.target.length));
    expect(left.kind).toBe("unknown");
    expect(left.reason).toContain("Git refused the compare-and-swap");
    expect(left.reason).toContain(
      `reading main back failed (git ${READ_MAIN} exited 128: ${READ_FAILURE.stderr})`
    );
    expect(left.reason).not.toContain("missing");
    expect(branchAt(run.root)).toBe(run.opening);
  });

  test("the ref storage format lost twice: left as unknown", () => {
    const run = behindRun(dirtyOnSide);
    const { reply } = finalizeInChild(run, "rev-parse --show-ref-format", 2);
    const { localTarget } = reply as Left;
    expect(localTarget.left.kind).toBe("unknown");
    expect(localTarget.left.reason).toContain("show-ref-format");
    expect(branchAt(run.root)).toBe(run.opening);
  });

  test("a Git older than 2.45, which echoes --show-ref-format: the files backend, and main is fast-forwarded", () => {
    const run = behindRun(dirtyOnSide);
    const { reply } = finalizeInChild(
      run,
      "",
      0,
      "rev-parse --show-ref-format",
      run.author,
      { exitCode: 0, stderr: "", stdout: "--show-ref-format" }
    );
    expect(reply).toMatchObject({
      localTarget: { method: "update-ref", result: "fast-forwarded" },
    });
    expect(branchAt(run.root)).toBe(run.target);
  });

  test("the files backend: a loose ref file naming another ref is symbolic even when Git's answer says it is not", () => {
    let linked = "";
    const run = behindRun((fixture) => {
      dirtyOnSide(fixture);
      // Work of its own keeps `linked` through finalize's branch cleanup.
      linked = commitOn(fixture.root, fixture.opening, "Linked work");
      git(fixture.root, ["branch", "-q", "linked", linked]);
      git(fixture.root, ["branch", "-q", "-D", "main"]);
      git(fixture.root, [
        "symbolic-ref",
        "refs/heads/main",
        "refs/heads/linked",
      ]);
    });
    expect(
      readFileSync(join(run.root, ".git", "refs", "heads", "main"), "utf8")
    ).toBe("ref: refs/heads/linked\n");
    const { reply } = finalizeInChild(
      run,
      "",
      0,
      "symbolic-ref -q refs/heads/main",
      run.author,
      { exitCode: 1, stderr: "" }
    );
    expect(reply).toMatchObject({
      localTarget: { left: { kind: "symbolic" }, result: "left" },
    });
    expect(branchAt(run.root, "linked")).toBe(linked);
  });

  test.skipIf(!reftableSupported)(
    "reftable, and a Git that refuses --no-recurse: the HEAD file, only a placeholder there, is never read",
    () => {
      const run = behindRun(() => undefined, true, REFTABLE);
      expect(readFileSync(join(run.root, ".git", "HEAD"), "utf8")).toBe(
        "ref: refs/heads/.invalid\n"
      );
      const { reply } = finalizeInChild(run, "", 0, "--no-recurse", run.root, {
        exitCode: 129,
        stderr: "error: unknown option `no-recurse'",
      });
      const { localTarget } = reply as Left;
      expect(localTarget.left.kind).toBe("unknown");
      expect(localTarget.left.reason).toContain("reftable");
      expect(branchAt(run.root)).toBe(run.opening);
    }
  );

  // Each question loses both its answers, so no scan settles bareness.
  const LOST_ANSWERS = 200;

  for (const how of ["lost twice", "failing with exit 128"] as const) {
    eachBackend(
      `whether a bare repository's common directory is bare ${how} at every question: main is left as unknown with that failure, nothing moves or is deleted, and the next step retries`,
      (initArguments) => {
        const run = bareRun(initArguments, true, ({ bare }) => {
          // At main's commit, which the target contains, and held by no
          // checkout, so a whole scan lets finalize delete it.
          git(bare, ["branch", "-q", "parked", "main"]);
        });
        const question = `--git-dir=${run.bare} rev-parse --is-bare-repository`;
        const { remaining, reply } =
          how === "lost twice"
            ? finalizeInChild(run, question, LOST_ANSWERS)
            : finalizeInChild(run, "", 0, question, run.author, {
                exitCode: 128,
                stderr: "fatal: simulated failure",
              });
        if (how === "lost twice") {
          // Asked, and every answer lost: each question lost two.
          expect(remaining).toBeGreaterThan(0);
          expect(remaining).toBeLessThan(LOST_ANSWERS);
          expect((LOST_ANSWERS - remaining) % 2).toBe(0);
        }
        const { localTarget, nextStep, notes, removed } = reply as Left & {
          notes: string[];
          removed: string[];
        };
        expect(localTarget).toMatchObject({
          branch: "main",
          from: run.opening,
          left: { kind: "unknown" },
          result: "left",
          to: run.target,
        });
        const detail =
          how === "lost twice"
            ? `lost Git's answer (git "${question}" exited 0 without printing its answer, twice`
            : `failed (git ${question} exited 128: fatal: simulated failure)`;
        expect(localTarget.left.reason).toContain(
          `reading whether ${run.bare} is a bare repository ${detail}`
        );
        expect(localTarget.left.reason).not.toContain("checked out in");
        // Nothing moves.
        expect(branchAt(run.bare)).toBe(run.opening);
        expect(git(run.root, ["symbolic-ref", "HEAD"])).toBe("refs/heads/side");
        expect(readFileSync(join(run.root, "personal.txt"), "utf8")).toBe(
          "Unrelated work\n"
        );
        // Nothing is deleted.
        expect(removed).toEqual([]);
        expect(branchAt(run.bare, "parked")).toBe(run.opening);
        expect(notes.join(" ")).not.toContain("Cleanup inventory");
        expect(notes.join(" ")).not.toContain("review for cleanup");
        // The next step retries.
        expect(nextStep.summary).toContain(
          "Resume the run and finalize again to retry"
        );
        expect(nextStep.command).toBe(
          `simple-changes loop start --mode resume --agent-id controller --repo ${fixtureWord(run.root)}`
        );
      }
    );
  }

  test("reading the primary back after its switch to a new main lost twice: left as unknown, never created", () => {
    const run = behindRun(({ root }) => {
      git(root, ["switch", "-q", "-c", "side"]);
      git(root, ["branch", "-q", "-D", "main"]);
    }, true);
    const { remaining, reply } = finalizeInChild(
      run,
      "rev-parse --verify --quiet HEAD",
      2,
      "",
      run.root
    );
    expect(remaining).toBe(0);
    const { errors, localTarget } = reply as Left & { errors: string[] };
    expect(localTarget).toMatchObject({
      from: null,
      left: { kind: "unknown" },
      result: "left",
    });
    expect(localTarget.left.reason).toContain(
      `Switched primary checkout ${run.root} to a new main, but reading it back failed`
    );
    expect(errors).toContain(`${localTarget.left.reason}.`);
    // The switch itself ran.
    expect(branchAt(run.root)).toBe(run.target);
  });

  test("which checkout holds the branch lost twice: left as unknown", () => {
    const run = behindRun(dirtyOnSide);
    const { reply } = finalizeInChild(run, "symbolic-ref -q HEAD", 2);
    expect(reply).toMatchObject({
      localTarget: { left: { kind: "unknown" }, result: "left" },
    });
    expect(branchAt(run.root)).toBe(run.opening);
  });
});

for (const directory of [false, true]) {
  test.each(["switch", "create", "merge", "switch-and-merge"] as const)(
    `protects ignored local bytes (${directory ? "directory" : "file"}) and the primary checkout during %s`,
    (step) => {
      const local = directory ? "delivered.txt/local" : "delivered.txt";
      const bytes = Buffer.from([0, 12, 147, 255, 0, 11]);
      const run = behindRun(({ root, target }) => {
        if (step !== "merge") {
          git(root, ["switch", "-q", "-c", "side"]);
          if (step === "switch") {
            git(root, ["branch", "-f", "main", target]);
          }
          if (step === "create") {
            git(root, ["branch", "-d", "main"]);
          }
        }
        writeFileSync(
          join(root, ".git", "info", "exclude"),
          "\n/delivered.txt\n",
          { flag: "a" }
        );
        if (directory) {
          mkdirSync(join(root, "delivered.txt"));
        }
        writeFileSync(join(root, local), bytes);
        expect(git(root, ["status", "--porcelain"])).toBe("");
      }, true);
      const state = () => ({
        branch: git(run.root, ["symbolic-ref", "HEAD"]),
        bytes: readFileSync(join(run.root, local)),
        head: git(run.root, ["rev-parse", "HEAD"]),
        index: git(run.root, ["ls-files", "--stage"]),
        readme: readFileSync(join(run.root, "README.md")),
        target: git(run.root, [
          "branch",
          "--list",
          "main",
          "--format=%(objectname)",
        ]),
      });
      const initial = state();
      const result = finalize(run, run.root);
      expect(state()).toEqual(initial);
      expect(result.outcome).toBe("relinquished");
      expect(result.cleanup.errors.join(" ")).toContain("delivered.txt");
    }
  );
}
