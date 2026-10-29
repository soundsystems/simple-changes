import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { completeLine, completeObjectId } from "./git-complete.ts";
import { REAL_HISTORY_ENVIRONMENT, runGit } from "./process.ts";

/**
 * Finalize's own move of the local target branch, such as `main`, to the
 * remote-tracking target it already resolved for the run, such as
 * `origin/main`. It never fetches, so the target it moves to is the one the
 * run's receipts were checked against, and moving the local branch never
 * changes that target. The move is made only when it is proven safe:
 *
 * - the branch's commit is a strict ancestor of the target on real history
 *   (`merge-base --is-ancestor` exit codes under `REAL_HISTORY_ENVIRONMENT`,
 *   so no replacement ref or graft can fake one), and every revision is read
 *   whole, so a lost answer leaves it;
 * - no checkout holds the branch: Git's own worktree records are read from
 *   disk, not from a listing a lost answer could cut, and a rebase or bisect
 *   started from the branch counts as holding it; and
 * - the update is a compare-and-swap (`git update-ref <ref> <new> <old>`),
 *   so a branch that changed after the checks keeps its commit.
 *
 * A branch the clean primary checkout holds is fast-forwarded with the
 * primary's files by the primary synchronization, never here. A branch any
 * other checkout holds is never touched.
 */

export type LocalTargetSyncResult = "created" | "fast-forwarded" | "left";

/** Why finalize left the local target branch where it was. */
export type LocalTargetLeftKind =
  | "changed"
  | "checked-out"
  | "held"
  | "not-behind"
  | "primary-unproven"
  | "unknown";

/**
 * What finalization did about a local target branch that was behind the
 * target or missing, in the receipt's `cleanup.localTarget`. Absent when the
 * branch was already at the target.
 */
export interface FinalizationLocalTarget {
  branch: string;
  /** The branch's commit before, or null when it did not exist. */
  from: string | null;
  /** Why it was left, when `result` is `left`. */
  left?: { kind: LocalTargetLeftKind; reason: string };
  /**
   * How it moved: `update-ref`, a compare-and-swap on a branch no checkout
   * holds; `merge-ff-only`, a fast-forward in the clean primary checkout;
   * `switch-create`, the clean primary's switch to a new branch.
   */
  method?: "merge-ff-only" | "switch-create" | "update-ref";
  result: LocalTargetSyncResult;
  /** The remote-tracking target revision finalize resolved for the run. */
  to: string;
}

export type RealAncestry = "ancestor" | "not-ancestor" | "unknown";

/**
 * Whether `revision` is an ancestor of `target` on real history, by
 * `merge-base --is-ancestor` exit codes alone: 0 is, 1 is not, and any
 * other answer, such as a missing object, is unknown.
 */
export const realAncestry = (
  cwd: string,
  revision: string,
  target: string
): RealAncestry => {
  const { exitCode } = runGit(
    cwd,
    [
      "merge-base",
      "--is-ancestor",
      `${revision}^{commit}`,
      `${target}^{commit}`,
    ],
    true,
    REAL_HISTORY_ENVIRONMENT
  );
  if (exitCode === 0) {
    return "ancestor";
  }
  return exitCode === 1 ? "not-ancestor" : "unknown";
};

/**
 * A branch's own commit, read whole: null when no such branch exists, and
 * `not-commit` when the ref names some other object. A lost answer throws.
 */
export const localBranchCommit = (
  cwd: string,
  branch: string
): string | null | "not-commit" => {
  const ref = `refs/heads/${branch}`;
  const value = completeObjectId(cwd, ref);
  if (value === null) {
    return null;
  }
  return completeObjectId(cwd, `${ref}^{commit}`) === value
    ? value
    : "not-commit";
};

const LINE_END = /\r?\n$/u;

const realOrResolved = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** A checkout's Git directory and, as far as its record says, its path. */
export interface BranchHolder {
  checkout: string;
  gitDirectory: string;
}

// Every Git directory a checkout of this repository can use: the common
// directory, whose HEAD is the main checkout's, and each linked record
// Git keeps under `worktrees/`, with the checkout it names.
const checkoutDirectories = (commonGitDirectory: string): BranchHolder[] => {
  const directories = [
    {
      checkout:
        basename(commonGitDirectory) === ".git"
          ? dirname(commonGitDirectory)
          : commonGitDirectory,
      gitDirectory: commonGitDirectory,
    },
  ];
  const records = join(commonGitDirectory, "worktrees");
  if (!existsSync(records)) {
    return directories;
  }
  for (const name of readdirSync(records)) {
    const gitDirectory = join(records, name);
    const gitFile = join(gitDirectory, "gitdir");
    // `gitdir` names the checkout's `.git` file, relative to the record when
    // Git writes relative worktree paths.
    const checkout = existsSync(gitFile)
      ? resolve(
          gitDirectory,
          readFileSync(gitFile, "utf8").replace(LINE_END, ""),
          ".."
        )
      : gitDirectory;
    directories.push({ checkout, gitDirectory });
  }
  return directories;
};

// Whether a checkout's Git directory holds `branch`: its HEAD names it, or a
// rebase or bisect there started from it. Any of those files that cannot
// be read throws, so the caller leaves the branch.
const holdsBranch = (
  cwd: string,
  gitDirectory: string,
  branch: string
): boolean => {
  const ref = `refs/heads/${branch}`;
  const head = completeLine(cwd, [
    `--git-dir=${gitDirectory}`,
    "symbolic-ref",
    "-q",
    "HEAD",
  ]);
  if (head.line !== null) {
    if (head.line === ref) {
      return true;
    }
  } else if (head.exitCode !== 1) {
    throw new Error(
      `git symbolic-ref HEAD failed in ${gitDirectory}: ${head.stderr.trim() || `exit ${head.exitCode}`}`
    );
  }
  for (const file of [
    "rebase-merge/head-name",
    "rebase-apply/head-name",
    "BISECT_START",
  ]) {
    const path = join(gitDirectory, file);
    if (existsSync(path)) {
      const named = readFileSync(path, "utf8").replace(LINE_END, "");
      if (named === ref || named === branch) {
        return true;
      }
    }
  }
  return false;
};

/**
 * The checkouts that hold `branch`, with real Git directory paths. Throws
 * when a record cannot be read, which leaves the branch where it is.
 */
export const checkoutsHoldingBranch = (
  cwd: string,
  commonGitDirectory: string,
  branch: string
): BranchHolder[] =>
  checkoutDirectories(commonGitDirectory)
    .filter(({ gitDirectory }) => holdsBranch(cwd, gitDirectory, branch))
    .map(({ checkout, gitDirectory }) => ({
      checkout,
      gitDirectory: realOrResolved(gitDirectory),
    }));

/** The real path of the Git directory the checkout at `path` uses. */
export const checkoutGitDirectory = (path: string): string | null => {
  const answer = completeLine(path, ["rev-parse", "--absolute-git-dir"]);
  return answer.line === null ? null : realOrResolved(answer.line);
};

const crossesTestSeam = (runId: string, ref: string, cwd: string): void => {
  // A concurrent change between the checks and the move, for tests only.
  const seam = process.env.SIMPLE_CHANGES_TEST_MOVE_LOCAL_TARGET;
  if (process.env.NODE_ENV !== "test" || !seam) {
    return;
  }
  const [seamRun, revision] = seam.split(" ");
  if (seamRun === runId && revision) {
    runGit(cwd, ["update-ref", ref, revision]);
  }
};

/**
 * Moves `branch`, which no checkout holds, from `from` (null: create it) to
 * `to` by compare-and-swap, and reads it back whole. Returns null when it
 * moved, or why it did not.
 */
export const swapLocalTarget = (
  cwd: string,
  runId: string,
  branch: string,
  from: string | null,
  to: string,
  message: string
): string | null => {
  const ref = `refs/heads/${branch}`;
  crossesTestSeam(runId, ref, cwd);
  // A zero ID as the old value means the ref must not exist yet.
  const old = from ?? "0".repeat(to.length);
  const swapped = runGit(
    cwd,
    ["update-ref", "-m", message, ref, to, old],
    true
  );
  if (swapped.exitCode !== 0) {
    return `Git refused the compare-and-swap, so ${branch} changed after finalize checked it (${swapped.stderr.trim() || `exit ${swapped.exitCode}`})`;
  }
  let after: string | null;
  try {
    after = completeObjectId(cwd, ref);
  } catch (error) {
    return `the compare-and-swap ran, but reading ${branch} back lost Git's answer (${error instanceof Error ? error.message : String(error)})`;
  }
  return after === to
    ? null
    : `${branch} reads ${after ?? "missing"} after the update, not ${to}`;
};
