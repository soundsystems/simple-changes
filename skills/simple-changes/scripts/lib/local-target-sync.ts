import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { completeLine, type LineAnswer } from "./git-complete.ts";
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
 * - the branch is a real ref, not a symbolic ref, which an update would
 *   follow to the ref it names: Git's own answer says so and, only where
 *   refs are kept as files, so does the loose ref file (see
 *   `symbolicBranchTarget`);
 * - no checkout holds the branch, by every source Git's own branch.c
 *   (`prepare_checked_out_branches`) counts, read from Git's worktree
 *   records on disk, not from a listing a lost answer could cut (see
 *   `checkoutsHoldingBranches`); a record that cannot be read whole leaves
 *   it. Those records stay files when refs are kept in reftable, and each
 *   checkout's HEAD is asked of Git, never read from its file; a bare
 *   repository's HEAD names no checkout, and does not count; and
 * - the update is a compare-and-swap that never follows a symbolic ref
 *   (`git update-ref --no-deref <ref> <new> <old>`), so a branch that
 *   changed after the checks keeps its commit.
 *
 * A branch the clean primary checkout holds is fast-forwarded with the
 * primary's files by the primary synchronization, never here, and only when
 * the primary's HEAD names it directly. A branch any other checkout holds is
 * never touched: every move, whichever path makes it, the primary's switch
 * to the branch or to a new one, its fast-forward, or the compare-and-swap
 * here, first passes the same scan of every checkout, immediately before
 * it. Every answer lost or failed on the way leaves the branch as
 * `unknown`, with its reason, never as another kind.
 */

export type LocalTargetSyncResult = "created" | "fast-forwarded" | "left";

/** Why finalize left the local target branch where it was. */
export type LocalTargetLeftKind =
  | "changed"
  | "checked-out"
  | "held"
  | "not-behind"
  | "primary-unproven"
  | "symbolic"
  | "unknown";

/** Why finalize left the local target branch, and the evidence, in words. */
export interface LocalTargetLeft {
  kind: LocalTargetLeftKind;
  reason: string;
}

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
  left?: LocalTargetLeft;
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

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const OBJECT_TYPE = /^(?:blob|commit|tag|tree)$/u;

/**
 * What `rev-parse --verify --quiet` reads a ref as: its object ID, read
 * whole; `missing` only when Git exits 1, which is how it says no such ref
 * exists and which a lost answer cannot fake; or `failed`, with Git's own
 * error or the lost answer, for any other exit or an answer twice lost,
 * which never reads as missing.
 */
export type RefReading =
  | { objectId: string; state: "present" }
  | { state: "missing" }
  | { reason: string; state: "failed" };

export const readRef = (cwd: string, ref: string): RefReading => {
  const args = ["rev-parse", "--verify", "--quiet", ref];
  let answer: LineAnswer;
  try {
    answer = completeLine(cwd, args, OBJECT_ID);
  } catch (error) {
    return {
      reason: `lost Git's answer (${error instanceof Error ? error.message : String(error)})`,
      state: "failed",
    };
  }
  if (answer.line !== null) {
    return { objectId: answer.line, state: "present" };
  }
  if (answer.exitCode === 1) {
    return { state: "missing" };
  }
  return {
    reason: `failed (git ${args.join(" ")} exited ${answer.exitCode}${answer.stderr.trim() ? `: ${answer.stderr.trim()}` : ""})`,
    state: "failed",
  };
};

/**
 * A branch's own commit, read whole: null only when Git says no such branch
 * exists (`readRef`), and `not-commit` when the ref names some other object,
 * by that object's own type, so a branch that moves between the reads is
 * never taken for one. A lost or failed answer throws, with Git's error.
 */
export const localBranchCommit = (
  cwd: string,
  branch: string
): string | null | "not-commit" => {
  const ref = `refs/heads/${branch}`;
  const read = readRef(cwd, ref);
  if (read.state === "failed") {
    throw new Error(`reading ${ref} ${read.reason}`);
  }
  if (read.state === "missing") {
    return null;
  }
  const type = completeLine(
    cwd,
    ["cat-file", "-t", read.objectId],
    OBJECT_TYPE,
    REAL_HISTORY_ENVIRONMENT
  );
  if (type.line === null) {
    throw new Error(
      `git cat-file -t ${read.objectId}, the object ${ref} names, failed: ${type.stderr.trim() || `exit ${type.exitCode}`}`
    );
  }
  return type.line === "commit" ? read.objectId : "not-commit";
};

const LINE_END = /\r?\n$/u;
// Git trims every trailing line break from a record it reads as a name.
const LINE_ENDS = /[\r\n]+$/u;

// A path's own status, or null only when it does not exist: any other
// failure, such as a directory that cannot be searched, throws, so a record
// that may be there never reads as absent.
const presence = (path: string): Stats | null => {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
};

/** How a repository keeps its refs. */
export type RefStorageFormat = "files" | "reftable";

// What a Git older than 2.45 answers `rev-parse --show-ref-format` with: it
// echoes a flag it does not know, as it echoes any.
const UNKNOWN_FORMAT_OPTION = "--show-ref-format";

/**
 * How the repository at `cwd` keeps its refs, read whole: `rev-parse
 * --show-ref-format` (Git 2.45, with the reftable backend). A Git older
 * than that echoes the flag, and knows only the files backend, so that is
 * the whole answer; such a Git cannot open a reftable repository at all.
 * Any other answer, or a failure, throws; a lost one is asked once more,
 * then refused.
 */
export const refStorageFormat = (cwd: string): RefStorageFormat => {
  const answer = completeLine(cwd, ["rev-parse", UNKNOWN_FORMAT_OPTION]);
  if (answer.line === "files" || answer.line === "reftable") {
    return answer.line;
  }
  if (answer.line === UNKNOWN_FORMAT_OPTION) {
    return "files";
  }
  throw new Error(
    answer.line === null
      ? `git rev-parse ${UNKNOWN_FORMAT_OPTION} failed: ${answer.stderr.trim() || `exit ${answer.exitCode}`}`
      : `git rev-parse ${UNKNOWN_FORMAT_OPTION} answered ${JSON.stringify(answer.line)}, a ref storage format finalize does not know`
  );
};

/**
 * The ref `refs/heads/<branch>` names when it is a symbolic ref, or null
 * when it is not. Git's own answer (`symbolic-ref -q`, by exit code: 0 with
 * one whole line is, 1 is not) must say it is not and, when the repository
 * keeps its refs as files (`refStorageFormat`), so must the loose ref file,
 * a `ref:` line or a symbolic link; a packed ref is never symbolic. Reftable
 * keeps no loose ref files, and a regular file where `refs/heads` would be,
 * so there Git's answer is the whole answer. Any other answer throws.
 */
export const symbolicBranchTarget = (
  cwd: string,
  commonGitDirectory: string,
  branch: string
): string | null => {
  const ref = `refs/heads/${branch}`;
  const answer = completeLine(cwd, ["symbolic-ref", "-q", ref]);
  if (answer.line !== null) {
    return answer.line;
  }
  if (answer.exitCode !== 1) {
    throw new Error(
      `git symbolic-ref ${ref} failed: ${answer.stderr.trim() || `exit ${answer.exitCode}`}`
    );
  }
  if (refStorageFormat(cwd) !== "files") {
    return null;
  }
  const path = join(commonGitDirectory, ...ref.split("/"));
  const loose = presence(path);
  if (loose?.isSymbolicLink()) {
    return readlinkSync(path);
  }
  if (loose?.isFile()) {
    const text = readFileSync(path, "utf8");
    if (text.startsWith("ref:")) {
      return text.slice("ref:".length).trim();
    }
  }
  return null;
};

// How a Git older than 2.39 refuses `--no-recurse`, by name.
const NO_RECURSE_REFUSAL = /no-recurse/u;

/** What a checkout's HEAD names itself: the branch, another ref, or no ref. */
export type HeadNames = "branch" | "detached" | "other-ref";

const HEAD_FILE_REF = /^ref: (.+)\n$/u;

/**
 * What the HEAD of the checkout at `checkout`, whose Git directory is
 * `gitDirectory`, names itself, not through another symbolic ref: `git
 * symbolic-ref --no-recurse HEAD` (Git 2.39), whose exit 1 says HEAD is
 * detached. An older Git refuses the option, and predates the reftable
 * backend (Git 2.45), so its HEAD file is the whole answer, read only once
 * the repository is shown to keep its refs as files: reftable leaves a
 * placeholder there. Any other failure, or a HEAD file that is neither a
 * ref nor an object ID, throws.
 */
export const headNames = (
  checkout: string,
  gitDirectory: string,
  branch: string
): HeadNames => {
  const ref = `refs/heads/${branch}`;
  const answer = completeLine(checkout, [
    "symbolic-ref",
    "-q",
    "--no-recurse",
    "HEAD",
  ]);
  if (answer.line !== null) {
    return answer.line === ref ? "branch" : "other-ref";
  }
  if (answer.exitCode === 1) {
    return "detached";
  }
  if (answer.exitCode !== 129 || !NO_RECURSE_REFUSAL.test(answer.stderr)) {
    throw new Error(
      `git symbolic-ref --no-recurse HEAD failed in ${checkout}: ${answer.stderr.trim() || `exit ${answer.exitCode}`}`
    );
  }
  const format = refStorageFormat(checkout);
  if (format !== "files") {
    throw new Error(
      `git symbolic-ref refused --no-recurse in ${checkout}, whose refs are kept in the ${format} format, where the HEAD file is only a placeholder, so whether HEAD names ${ref} itself is unknown`
    );
  }
  const head = join(gitDirectory, "HEAD");
  const text = readRecord(head);
  const named = HEAD_FILE_REF.exec(text)?.[1];
  if (named !== undefined) {
    return named === ref ? "branch" : "other-ref";
  }
  if (OBJECT_ID.test(text.replace(LINE_END, ""))) {
    return "detached";
  }
  throw new Error(
    `${head} is neither a ref nor an object ID, so what HEAD names is unknown`
  );
};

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

interface CheckoutDirectory extends BranchHolder {
  /** Whether its HEAD names a checkout's branch: not a bare repository's. */
  headCounts: boolean;
}

const IS_BARE_ANSWER = /^(?:true|false)$/u;

/**
 * Whether the common Git directory is a bare repository's, whose HEAD
 * names no checkout's branch: `rev-parse --is-bare-repository` asked of
 * that directory itself (`--git-dir`), so Git settles it from the
 * repository's own `core.bare` rather than from the checkout `cwd` is in,
 * read whole. Null when the answer is lost or Git fails.
 */
const commonDirectoryIsBare = (
  cwd: string,
  commonGitDirectory: string
): boolean | null => {
  try {
    const answer = completeLine(
      cwd,
      [`--git-dir=${commonGitDirectory}`, "rev-parse", "--is-bare-repository"],
      IS_BARE_ANSWER
    );
    return answer.line === null ? null : answer.line === "true";
  } catch {
    return null;
  }
};

// Every Git directory a checkout of this repository can use: the common
// directory, whose HEAD is the main checkout's unless the repository is
// bare, as Git's worktree.c (`is_shared_symref`) and branch.c skip a bare
// main worktree, and each linked record Git keeps under `worktrees/`, with
// the checkout it names. A bareness answer lost or failed counts the
// common directory's HEAD, as for a checkout. Its rebase and bisect
// records count either way, stricter than Git.
const checkoutDirectories = (
  cwd: string,
  commonGitDirectory: string
): CheckoutDirectory[] => {
  const directories = [
    {
      checkout:
        basename(commonGitDirectory) === ".git"
          ? dirname(commonGitDirectory)
          : commonGitDirectory,
      gitDirectory: commonGitDirectory,
      headCounts: commonDirectoryIsBare(cwd, commonGitDirectory) !== true,
    },
  ];
  const records = join(commonGitDirectory, "worktrees");
  if (presence(records) === null) {
    return directories;
  }
  for (const name of readdirSync(records)) {
    const gitDirectory = join(records, name);
    const gitFile = join(gitDirectory, "gitdir");
    // `gitdir` names the checkout's `.git` file, relative to the record when
    // Git writes relative worktree paths.
    const checkout = presence(gitFile)
      ? resolve(
          gitDirectory,
          readFileSync(gitFile, "utf8").replace(LINE_END, ""),
          ".."
        )
      : gitDirectory;
    directories.push({ checkout, gitDirectory, headCounts: true });
  }
  return directories;
};

// A record's text; one that cannot be read throws, naming it.
const readRecord = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(
      `${path} cannot be read (${error instanceof Error ? error.message : String(error)})`,
      { cause: error }
    );
  }
};

// The branch a `head-name` or `BISECT_START` record names, as Git's
// worktree.c (`get_branch`) reads it: trailing line breaks trimmed, then
// `refs/heads/` dropped. An empty record throws.
const recordNamesBranch = (path: string, branch: string): boolean => {
  const named = readRecord(path).replace(LINE_ENDS, "");
  if (named === "") {
    throw new Error(`${path} is empty, so which branch it names is unknown`);
  }
  return named === `refs/heads/${branch}` || named === branch;
};

// The refs a `rebase --update-refs` reserves, from `rebase-merge/update-refs`
// as Git's sequencer.c (`sequencer_get_update_refs_state`) writes it: for
// each ref, its full name, the object ID before, and the one after, each on
// a line of its own. Git drops a malformed file and reserves nothing; here
// it throws.
const reservedRefs = (path: string): string[] => {
  const text = readRecord(path);
  if (text === "") {
    return [];
  }
  const lines = text.split("\n");
  // A whole file ends with a line break, which leaves one empty item.
  if (lines.pop() !== "" || lines.length % 3 !== 0) {
    throw new Error(
      `${path} is not whole records of a ref and two object IDs, so what it reserves is unknown`
    );
  }
  const refs: string[] = [];
  for (let index = 0; index < lines.length; index += 3) {
    const [ref, before, after] = lines.slice(index, index + 3);
    if (
      !(
        ref?.startsWith("refs/") &&
        OBJECT_ID.test(before ?? "") &&
        OBJECT_ID.test(after ?? "")
      )
    ) {
      throw new Error(
        `${path} holds a record that is not a ref and two object IDs, so what it reserves is unknown`
      );
    }
    refs.push(ref);
  }
  return refs;
};

// The ref the HEAD of the checkout whose Git directory is `gitDirectory`
// names, fully resolved: `symbolic-ref -q HEAD`, whose exit 1 says HEAD is
// detached (null). Any other failure throws.
const resolvedHead = (cwd: string, gitDirectory: string): string | null => {
  const head = completeLine(cwd, [
    `--git-dir=${gitDirectory}`,
    "symbolic-ref",
    "-q",
    "HEAD",
  ]);
  if (head.line !== null) {
    return head.line;
  }
  if (head.exitCode !== 1) {
    throw new Error(
      `git symbolic-ref HEAD failed in ${gitDirectory}: ${head.stderr.trim() || `exit ${head.exitCode}`}`
    );
  }
  return null;
};

/**
 * Whether the HEAD of the checkout whose Git directory is `gitDirectory`,
 * fully resolved, names `ref`: `symbolic-ref -q HEAD`, whose exit 1 says
 * HEAD is detached. Any other failure throws.
 */
export const headResolvesTo = (
  cwd: string,
  gitDirectory: string,
  ref: string
): boolean => resolvedHead(cwd, gitDirectory) === ref;

// The rebase or bisect in the Git directory that started from `branch`, in
// words with the record that says so, or null when none did.
const startedFromBranch = (
  gitDirectory: string,
  branch: string
): string | null => {
  for (const backend of ["rebase-merge", "rebase-apply"]) {
    const directory = join(gitDirectory, backend);
    if (presence(directory) === null) {
      continue;
    }
    const headName = join(directory, "head-name");
    if (presence(headName) !== null) {
      if (recordNamesBranch(headName, branch)) {
        return `a rebase that started from ${branch} (${backend}/head-name)`;
      }
    } else if (
      // `git am` keeps its state in `rebase-apply`, marked by `applying`,
      // and starts from no branch.
      !(
        backend === "rebase-apply" &&
        presence(join(directory, "applying")) !== null
      )
    ) {
      throw new Error(
        `${directory} has no head-name, so which branch its rebase started from is unknown`
      );
    }
  }
  const bisectStart = join(gitDirectory, "BISECT_START");
  if (presence(bisectStart) !== null) {
    return recordNamesBranch(bisectStart, branch)
      ? `a bisect that started from ${branch} (BISECT_START)`
      : null;
  }
  if (presence(join(gitDirectory, "BISECT_LOG")) !== null) {
    throw new Error(
      `${gitDirectory} has a BISECT_LOG without BISECT_START, so which branch its bisect started from is unknown`
    );
  }
  return null;
};

/**
 * What in the Git directory reserves `branch` apart from HEAD, in words
 * with the record that says so, or null when nothing does: the branch a
 * rebase (`rebase-merge/head-name`, `rebase-apply/head-name`) or a bisect
 * (`BISECT_START`) started from, or a ref a `rebase --update-refs` will
 * move (`rebase-merge/update-refs`). A record that cannot be read whole
 * throws (see `checkoutsHoldingBranches`).
 */
export const branchReservation = (
  gitDirectory: string,
  branch: string
): string | null => {
  const started = startedFromBranch(gitDirectory, branch);
  if (started !== null) {
    return started;
  }
  const ref = `refs/heads/${branch}`;
  const updateRefs = join(gitDirectory, "rebase-merge", "update-refs");
  return presence(updateRefs) !== null && reservedRefs(updateRefs).includes(ref)
    ? `a rebase --update-refs that will move ${ref} (rebase-merge/update-refs)`
    : null;
};

/**
 * For each of `branches`, the checkouts that hold it, with real Git
 * directory paths, from one read of every checkout's HEAD and records. A
 * checkout holds a branch by every source Git's branch.c
 * (`prepare_checked_out_branches`, Git 2.38) counts as a branch in use:
 *
 * - HEAD, fully resolved, as Git's worktree records it (Git 2.5), unless it
 *   is a bare repository's (see `checkoutDirectories`);
 * - `rebase-merge/head-name` and `rebase-apply/head-name`, the branch a
 *   rebase started from, and `BISECT_START`, the one a bisect did (both
 *   Git 2.9, counted by the same check since Git 2.38); and
 * - `rebase-merge/update-refs`, the refs a `rebase --update-refs` will move
 *   (Git 2.38).
 *
 * It is stricter than Git where Git cannot tell. A `BISECT_START` counts
 * without the `BISECT_LOG` Git also asks for, and a `rebase-apply`
 * head-name even when an `applying` file says `git am`. A rebase directory
 * without its head-name, a bisect log without its start record, an empty
 * record, a malformed update-refs file, which Git ignores, or any record or
 * answer that cannot be read whole throws, so the caller leaves every
 * branch where it is.
 */
export const checkoutsHoldingBranches = (
  cwd: string,
  commonGitDirectory: string,
  branches: readonly string[]
): Map<string, BranchHolder[]> => {
  const holders = new Map<string, BranchHolder[]>(
    branches.map((branch) => [branch, []])
  );
  for (const directory of checkoutDirectories(cwd, commonGitDirectory)) {
    const head = directory.headCounts
      ? resolvedHead(cwd, directory.gitDirectory)
      : null;
    for (const branch of branches) {
      if (
        head === `refs/heads/${branch}` ||
        branchReservation(directory.gitDirectory, branch) !== null
      ) {
        holders.get(branch)?.push({
          checkout: directory.checkout,
          gitDirectory: realOrResolved(directory.gitDirectory),
        });
      }
    }
  }
  return holders;
};

/**
 * The checkouts that hold `branch` (see `checkoutsHoldingBranches`). Throws
 * when a record cannot be read, which leaves the branch where it is.
 */
export const checkoutsHoldingBranch = (
  cwd: string,
  commonGitDirectory: string,
  branch: string
): BranchHolder[] =>
  checkoutsHoldingBranches(cwd, commonGitDirectory, [branch]).get(branch) ?? [];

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
 * `to` by compare-and-swap, and reads it back whole. `--no-deref` makes Git
 * update `refs/heads/<branch>` itself even if it became a symbolic ref after
 * the checks, never the ref it names. Returns null when it moved, or why it
 * did not: `changed` only when the branch reads back whole at a commit other
 * than the one the swap expected, or as missing by Git's own exit code
 * (`readRef`), and `unknown` when Git refused while the branch still reads
 * as expected, or a read back was lost or failed.
 */
export const swapLocalTarget = (
  cwd: string,
  runId: string,
  branch: string,
  from: string | null,
  to: string,
  message: string
): LocalTargetLeft | null => {
  const ref = `refs/heads/${branch}`;
  crossesTestSeam(runId, ref, cwd);
  // A zero ID as the old value means the ref must not exist yet.
  const old = from ?? "0".repeat(to.length);
  const swapped = runGit(
    cwd,
    ["update-ref", "--no-deref", "-m", message, ref, to, old],
    true
  );
  const reads = (read: RefReading): string =>
    read.state === "present" ? read.objectId : "missing";
  if (swapped.exitCode !== 0) {
    const refused = `Git refused the compare-and-swap (${swapped.stderr.trim() || `exit ${swapped.exitCode}`})`;
    const now = readRef(cwd, ref);
    if (now.state === "failed") {
      return {
        kind: "unknown",
        reason: `${refused}, and reading ${branch} back ${now.reason}`,
      };
    }
    return reads(now) === (from ?? "missing")
      ? {
          kind: "unknown",
          reason: `${refused}, though ${branch} still reads ${from ?? "missing"}, so why it refused is unknown`,
        }
      : {
          kind: "changed",
          reason: `${refused}: ${branch} changed after finalize checked it, and reads ${reads(now)}, not ${from ?? "missing"}`,
        };
  }
  const after = readRef(cwd, ref);
  if (after.state === "failed") {
    return {
      kind: "unknown",
      reason: `the compare-and-swap ran, but reading ${branch} back ${after.reason}, so whether it reached ${to} is unknown`,
    };
  }
  return reads(after) === to
    ? null
    : {
        kind: "changed",
        reason: `${branch} reads ${reads(after)} after the update, not ${to}`,
      };
};
