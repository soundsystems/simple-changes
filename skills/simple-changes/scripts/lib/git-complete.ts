import { createHash } from "node:crypto";
import {
  type BigIntStats,
  lstatSync,
  readFileSync,
  readlinkSync,
} from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "bun";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import {
  parseIndexFile,
  type StoredIndex,
  type StoredIndexEntry,
} from "./index-file.ts";
import { gitExecutable, runGit, runGitWithInput } from "./process.ts";
import { redactSecrets } from "./redact.ts";

// The one way a Git answer that decides whether something is deleted,
// pruned, released, retired or counted as delivered is read: a commit
// listing, a changed-path listing, a commit count, a merge base, a patch
// ID, one line such as a configuration value or an object ID, the whole
// configuration, or the list of configured remotes. Under heavy load an
// answer has been seen to arrive
// empty or cut short with exit 0, and a partial answer that still parses
// would settle a decision on evidence Git never gave: a cut commit listing
// proves a range that leaves a commit out, a cut path listing hides a path,
// a lost patch ID reads as a miss, and a cut remote name reads as another
// remote. So every answer here is checked against an independent count or a
// self-checking form, asked once more when it fails the check, and then
// refused with a LostGitAnswerError. Callers treat that refusal as
// "unknown, keep it", never as proven and never as a settled miss.

/** A Git answer that was twice lost or cut short; retrying may succeed. */
export class LostGitAnswerError extends SimpleChangesError {
  constructor(message: string) {
    super(
      `${message} Refusing to act on a partial answer; retry the command.`,
      EXIT_CODES.inventory,
      { guard: "git-answer-lost" }
    );
  }
}

const ANSWER_LIMIT = 240;

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
// An index entry's name, decoded on its own, keeps a leading U+FEFF, as a
// listing does where the name follows the entry's header.
const nameDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

const quoted = (value: string): string =>
  value.length > ANSWER_LIMIT
    ? `${JSON.stringify(value.slice(0, ANSWER_LIMIT))} (first ${ANSWER_LIMIT} of ${value.length} characters)`
    : JSON.stringify(value);

const LOST_IN_TRANSIT = "on its way to this process (seen under heavy load).";

const COUNT_ANSWER = /^[0-9]+\n$/u;
const MERGE_BASE_ANSWER = /^([0-9a-f]{40}|[0-9a-f]{64})\n$/u;
const ONE_LINE_ANSWER = /^[^\n]*\n$/u;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
// The summary `--shortstat` prints: how many files changed, counted by Git
// apart from any listing. Git prints nothing when nothing changed.
const SHORTSTAT_ANSWER =
  /^ ([0-9]+) files? changed(?:, [0-9]+ insertions?\(\+\))?(?:, [0-9]+ deletions?\(-\))?\n$/u;
// One listed commit, followed by its parents when `--parents` asked for them.
const LISTED_COMMIT =
  /^(?:[0-9a-f]{40}|[0-9a-f]{64})(?: (?:[0-9a-f]{40}|[0-9a-f]{64}))*$/u;
const PATCH_ID_ANSWER = /^([0-9a-f]{40}|[0-9a-f]{64}) [0-9a-f]{40,64}\n$/u;
// One `--numstat -z` entry without renames: added, deleted, path.
const NUMSTAT_ENTRY = /^(?:[0-9]+|-)\t(?:[0-9]+|-)\t([\s\S]+)$/u;

/**
 * How many commits `range` holds. Git always prints digits and a line break
 * for this, so anything else is asked once more and then refused.
 */
export const completeRevisionCount = (cwd: string, range: string): number => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const counted = runGit(cwd, ["rev-list", "--count", range]).stdout;
    if (COUNT_ANSWER.test(counted)) {
      return Number.parseInt(counted, 10);
    }
  }
  throw new LostGitAnswerError(
    `git rev-list --count ${range} twice printed no whole count, so its answer was lost ${LOST_IN_TRANSIT}`
  );
};

/**
 * The lines a `rev-list` question lists, checked whole. Git is asked the
 * same question with `--count`; the listing must end with a line break,
 * hold one full object ID per line (followed by its parents' when
 * `--parents` is asked), and have exactly as many lines as the count. A
 * listing that fails is asked once more and then refused, so a partial
 * listing never reads as "these are all of them". `question` is everything
 * after `rev-list`; `gitOptions` go before it, and `stdin` feeds `--stdin`.
 */
export const completeRevisionList = (
  cwd: string,
  question: readonly string[],
  options: { gitOptions?: readonly string[]; stdin?: string } = {}
): string[] => {
  const ask = (count: boolean): string => {
    const args = [
      ...(options.gitOptions ?? []),
      "rev-list",
      ...(count ? ["--count"] : []),
      ...question,
    ];
    return (
      options.stdin === undefined
        ? runGit(cwd, args)
        : runGitWithInput(cwd, args, options.stdin)
    ).stdout;
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const listed = ask(false);
    const counted = ask(true);
    const lines = listed.split("\n");
    // A whole listing ends with a line break, which leaves one empty item.
    const ended = lines.pop() === "";
    if (
      COUNT_ANSWER.test(counted) &&
      ended &&
      lines.length === Number.parseInt(counted, 10) &&
      lines.every((line) => LISTED_COMMIT.test(line))
    ) {
      return lines;
    }
  }
  throw new LostGitAnswerError(
    `git rev-list ${quoted(question.join(" "))} twice gave a listing that did not match its own count, so the answer was lost or cut short ${LOST_IN_TRANSIT}`
  );
};

export type MergeBaseAnswer =
  | { mergeBase: string }
  /** Git found no common commit: exit 1 with nothing printed. */
  | { mergeBase: null }
  /** Git could not answer, with its reason. */
  | { failure: string };

/**
 * The merge base of `left` and `right`. A whole answer is one full object ID
 * and a line break; exit 1 with nothing printed means no common commit.
 * Anything else that exits 0 is asked once more and then refused.
 */
export const completeMergeBase = (
  cwd: string,
  left: string,
  right: string,
  gitOptions: readonly string[] = []
): MergeBaseAnswer => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = runGit(
      cwd,
      [...gitOptions, "merge-base", left, right],
      true
    );
    if (result.exitCode === 0) {
      const mergeBase = MERGE_BASE_ANSWER.exec(result.stdout)?.[1];
      if (mergeBase) {
        return { mergeBase };
      }
      continue;
    }
    if (
      result.exitCode === 1 &&
      result.stdout === "" &&
      result.stderr.trim() === ""
    ) {
      return { mergeBase: null };
    }
    return { failure: result.stderr.trim() || `exit ${result.exitCode}` };
  }
  throw new LostGitAnswerError(
    `git merge-base ${left} ${right} twice gave an answer that is not one whole commit ID, so it was lost or cut short ${LOST_IN_TRANSIT}`
  );
};

// The entries of a NUL-terminated listing, or null when it does not end
// with a NUL and so was cut short.
const nulEntries = (output: string): string[] | null => {
  if (output === "") {
    return [];
  }
  return output.endsWith("\0") ? output.slice(0, -1).split("\0") : null;
};

// How many files `--shortstat` says changed, or null when its line was cut.
const shortstatCount = (output: string): number | null => {
  if (output === "") {
    return 0;
  }
  const counted = SHORTSTAT_ANSWER.exec(output)?.[1];
  return counted === undefined ? null : Number.parseInt(counted, 10);
};

/**
 * The paths a `diff` or `diff-tree` question changes, checked whole. Git is
 * asked for the names (`--name-only -z`), for the per-path counts
 * (`--numstat -z`), and for how many files changed (`--shortstat`), a
 * number that does not depend on either listing's length. Both listings
 * must end with a NUL, list the same paths in the same order, and hold as
 * many paths as that number, so two listings cut at the same entry never
 * agree into a whole answer. When everything is empty, the diff's exit code
 * alone (`--quiet`), which a lost answer cannot fake, must agree that
 * nothing changed. Anything else is asked once more and then refused, so a
 * listing cut short never hides a path. `options` must turn renames off.
 */
export const completeChangedPaths = (
  cwd: string,
  subcommand: "diff" | "diff-tree",
  options: readonly string[],
  revisions: readonly string[]
): string[] => {
  const ask = (format: readonly string[]): string =>
    runGit(cwd, [subcommand, ...options, ...format, ...revisions]).stdout;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const names = nulEntries(ask(["--name-only", "-z"]));
    const statPaths = nulEntries(ask(["--numstat", "-z"]))?.map(
      (entry) => NUMSTAT_ENTRY.exec(entry)?.[1] ?? null
    );
    const counted = shortstatCount(ask(["--shortstat"]));
    if (
      !(names && statPaths) ||
      counted !== names.length ||
      names.length !== statPaths.length ||
      names.some((name, index) => name === "" || name !== statPaths[index])
    ) {
      continue;
    }
    if (names.length > 0) {
      return names;
    }
    const quiet = runGit(
      cwd,
      [subcommand, ...options, "--quiet", ...revisions],
      true
    );
    if (quiet.exitCode === 0) {
      return [];
    }
    if (quiet.exitCode !== 1) {
      throw new SimpleChangesError(
        `git ${subcommand} --quiet failed: ${quiet.stderr.trim() || `exit ${quiet.exitCode}`}`,
        EXIT_CODES.inventory,
        { guard: "git-command-failed" }
      );
    }
  }
  throw new LostGitAnswerError(
    `git ${subcommand} ${quoted(revisions.join(" "))} twice listed changed paths that its own counts did not confirm, so the answer was lost or cut short ${LOST_IN_TRANSIT}`
  );
};

export type LineAnswer =
  | { exitCode: 0; line: string }
  | { exitCode: number; line: null; stderr: string };

/**
 * A question Git answers, when it succeeds, with exactly one line: a
 * configuration value, an object ID, a path, a branch's upstream. A whole
 * answer ends with its line break (and matches `form`, when given), so an
 * answer lost or cut short is asked once more and then refused. A failure
 * is returned with its exit code for the caller to read, such as 1 for an
 * unset `config --get` key; a lost answer cannot fake an exit code.
 * `environment` is added to Git's, such as `REAL_HISTORY_ENVIRONMENT`.
 */
export const completeLine = (
  cwd: string,
  args: readonly string[],
  form?: RegExp,
  environment: Record<string, string> = {}
): LineAnswer => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = runGit(cwd, args, true, environment);
    if (result.exitCode !== 0) {
      return { exitCode: result.exitCode, line: null, stderr: result.stderr };
    }
    if (ONE_LINE_ANSWER.test(result.stdout)) {
      const line = result.stdout.slice(0, -1);
      if (!form || form.test(line)) {
        return { exitCode: 0, line };
      }
    }
  }
  throw new LostGitAnswerError(
    `git ${quoted(args.join(" "))} twice gave an answer that is not one whole line, so it was lost or cut short ${LOST_IN_TRANSIT}`
  );
};

/**
 * The full object ID `revision` names (`rev-parse --verify --quiet`), or
 * null when Git exits with a failure, which a lost answer cannot fake. An
 * ID lost or cut short is asked once more and then refused.
 */
export const completeObjectId = (
  cwd: string,
  revision: string,
  gitOptions: readonly string[] = [],
  environment: Record<string, string> = {}
): string | null => {
  const answer = completeLine(
    cwd,
    [...gitOptions, "rev-parse", "--verify", "--quiet", revision],
    OBJECT_ID,
    environment
  );
  return answer.line;
};

/**
 * A listing whose entries each end with `terminator`, such as a
 * `for-each-ref` line, a `config -z` entry, or a `worktree list
 * --porcelain` record (a blank line). Git gives no count for these, so this
 * checks only the end: an answer cut inside an entry, which could still
 * parse as a shorter one, is asked once more and then refused. A listing
 * lost entirely, or cut at an entry's end, still reads as whole, so a
 * caller uses this only where a missing entry keeps something, or confirms
 * each absence that would decide otherwise by an exit code. A failure is
 * returned as is, or thrown without `allowFailure`.
 */
export const completeListing = (
  cwd: string,
  args: readonly string[],
  terminator: "\0" | "\n" | "\n\n",
  allowFailure = true,
  environment: Record<string, string> = {}
): { exitCode: number; stderr: string; stdout: string } => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = runGit(cwd, args, allowFailure, environment);
    if (
      result.exitCode !== 0 ||
      result.stdout === "" ||
      result.stdout.endsWith(terminator)
    ) {
      return result;
    }
  }
  throw new LostGitAnswerError(
    `git ${quoted(args.join(" "))} twice gave a listing that stops inside an entry, so it was cut short ${LOST_IN_TRANSIT}`
  );
};

// A nonzero exit alone never proves absence. The direct lookup must
// specifically report a miss (it resolves gitlinks even without a local
// object), and a separate successful batch must name the missing path and
// echo the exact target afterward. A truncated answer cannot include both.
export const confirmedAbsent = (
  root: string,
  revision: string,
  path: string,
  environment: Record<string, string> = {}
): boolean => {
  const spec = `${revision}:${path}`;
  const check = runGit(
    root,
    ["rev-parse", "--verify", "--quiet", spec],
    true,
    environment
  );
  if (check.exitCode !== 1 || check.stderr || check.stdout) {
    return false;
  }
  // Use line mode on older Git, requiring -Z only for paths that
  // cannot be unambiguously represented on a single line.
  const multiline = path.includes("\n") || path.includes("\r");
  const end = multiline ? "\0" : "\n";
  const batch = runGitWithInput(
    root,
    ["cat-file", "--batch-check=%(objectname)", ...(multiline ? ["-Z"] : [])],
    `${spec}${end}${revision}${end}`,
    { ...environment, GIT_NO_LAZY_FETCH: "1" }
  );
  return (
    !batch.stderr && batch.stdout === `${spec} missing${end}${revision}${end}`
  );
};

const GLOB_CHARACTERS = /[*?[\\]/u;

// The flag `refUnderPrefixExists` passes to `rev-parse`, which prints a flag
// it does not know back as is, to mark where Git's answer ends.
const REF_GLOB_END_FLAG = "--simple-changes-answer-end";

/**
 * Whether any ref under `prefix` (which ends with `/`) exists, whatever
 * object it names: commit, tag, tree, blob, or one this clone lacks. Git
 * gives no count of refs, so the question carries its own end: `rev-parse
 * --glob=<prefix>* <end flag>` prints each matching ref's object ID, one per
 * line, then the end flag with a fresh value. A whole answer ends with
 * exactly that flag after nothing but object IDs, and an answer lost or cut
 * short does not, so it is asked once more and then refused. A listing that
 * names no ref under the prefix is whole only when this says none is there.
 */
export const refUnderPrefixExists = (cwd: string, prefix: string): boolean => {
  if (!prefix.endsWith("/") || GLOB_CHARACTERS.test(prefix)) {
    throw new SimpleChangesError(
      `Cannot count refs under ${quoted(prefix)}: a prefix ends with a slash and holds no glob character.`,
      EXIT_CODES.inventory,
      { guard: "ref-prefix-unsafe" }
    );
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const end = `${REF_GLOB_END_FLAG}=${crypto.randomUUID()}`;
    const lines = runGit(cwd, [
      "rev-parse",
      `--glob=${prefix}*`,
      end,
    ]).stdout.split("\n");
    if (
      lines.pop() === "" &&
      lines.pop() === end &&
      lines.every((line) => OBJECT_ID.test(line))
    ) {
      return lines.length > 0;
    }
  }
  throw new LostGitAnswerError(
    `git rev-parse --glob=${prefix}* twice gave an answer without the flag that ends it, so the answer was lost or cut short ${LOST_IN_TRANSIT}`
  );
};

export interface ConfigEntry {
  /** As Git prints it: section and variable lowercased, subsection as is. */
  key: string;
  /** Null for a key written without a value (`[section] key`). */
  value: string | null;
}

// The entry `completeConfigListing` sets on the command line to mark where
// Git's answer ends.
const CONFIG_END_KEY = "simple-changes.answer-end";

/**
 * Every configuration entry Git reads (`config -z --list`), in Git's own
 * order, checked whole. Git gives no count for these, and a listing cut at
 * an entry's end still parses, so the question carries its own end: an
 * entry set on the command line with a fresh value, which Git reads after
 * every configuration file. A whole answer ends with exactly that entry,
 * and an answer lost or cut short anywhere does not, so it is asked once
 * more and then refused. A configuration Git cannot read throws.
 */
export const completeConfigListing = (cwd: string): ConfigEntry[] => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const end = crypto.randomUUID();
    const entries = nulEntries(
      runGit(cwd, ["-c", `${CONFIG_END_KEY}=${end}`, "config", "-z", "--list"])
        .stdout
    );
    if (entries?.pop() === `${CONFIG_END_KEY}\n${end}`) {
      return entries.map((entry) => {
        const split = entry.indexOf("\n");
        return split === -1
          ? { key: entry, value: null }
          : { key: entry.slice(0, split), value: entry.slice(split + 1) };
      });
    }
  }
  throw new LostGitAnswerError(
    `git config --list twice gave a listing without the entry that ends it, so the answer was lost or cut short ${LOST_IN_TRANSIT}`
  );
};

/**
 * The configured remotes (`git remote`), checked whole: one name per line,
 * ending with a line break, and naming every remote in `known`, which the
 * caller knows is configured, so a listing lost or cut short is asked once
 * more and then refused. A listing cut at a line's end can still leave out
 * another remote, so a caller treats a name it does not find as unknown and
 * keeps whatever that name would decide.
 */
export const completeRemoteNames = (
  cwd: string,
  known: readonly string[]
): string[] => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const listed = runGit(cwd, ["remote"]).stdout;
    const names = listed.split("\n");
    if (
      names.pop() === "" &&
      names.every(Boolean) &&
      known.every((name) => names.includes(name))
    ) {
      return names;
    }
  }
  throw new LostGitAnswerError(
    `git remote twice listed remotes without ${quoted(known.join(" "))} or without its final line break, so the answer was lost or cut short ${LOST_IN_TRANSIT}`
  );
};

/**
 * Whether `name` is a configured remote, answered by the exit code of
 * `git remote get-url`: 0 for a configured remote, 2 for none. A lost or
 * cut answer cannot change an exit code; any other failure throws, so an
 * unknown answer never reads as "not a remote".
 */
export const remoteIsConfigured = (cwd: string, name: string): boolean => {
  const result = runGit(cwd, ["remote", "get-url", name], true);
  if (result.exitCode === 0 || result.exitCode === 2) {
    return result.exitCode === 0;
  }
  throw new SimpleChangesError(
    `Could not tell whether ${name} is a configured remote: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
    EXIT_CODES.inventory,
    { guard: "git-command-failed" }
  );
};

// Whether a question Git answers by exit code alone found something: 0 for
// nothing, 1 for something. Any other answer throws, so an unknown answer
// never reads as nothing.
const exitCodeFound = (
  cwd: string,
  args: readonly string[],
  found: 0 | 1,
  environment: Record<string, string> = {}
): boolean => {
  const result = runGit(cwd, args, true, environment);
  if (result.exitCode === 0 || result.exitCode === 1) {
    return result.exitCode === found;
  }
  throw new SimpleChangesError(
    `git ${args.join(" ")} failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
    EXIT_CODES.inventory,
    { guard: "git-command-failed" }
  );
};

/**
 * Whether a checkout has nothing staged, unstaged or untracked. Its status
 * (`status --porcelain=v1 -z --untracked-files=all`) must list nothing, but
 * an empty status cannot be told from one lost on its way, so three exit
 * codes, which a lost answer cannot fake, must agree: `diff --cached
 * --quiet` for the index, `diff --quiet` for the files, and `ls-files
 * --others --exclude-standard --error-unmatch`, which fails only when no
 * untracked file matches. Status and diff look away from an entry marked
 * assume-unchanged or skip-worktree, so its whole index must also hide no
 * change (`hiddenIndexChange`), read from `index` when the caller already
 * read it whole. Submodules count, as the status shows them. A failed
 * question throws. `cwd` is the checkout's top level.
 */
export const checkoutIsClean = (cwd: string, index?: CompleteIndex): boolean =>
  !changedByExitCodes(cwd, ["."]) &&
  runGit(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])
    .stdout === "" &&
  hiddenIndexChange(cwd, index) === null;

// Whether anything the pathspecs match is staged, unstaged or untracked, by
// three exit codes (see `checkoutIsClean`). A failed question throws.
const changedByExitCodes = (
  cwd: string,
  pathspecs: readonly string[],
  environment: Record<string, string> = {}
): boolean => {
  const diff = ["--no-ext-diff", "--no-textconv", "--ignore-submodules=none"];
  return (
    exitCodeFound(
      cwd,
      ["diff", "--cached", "--quiet", ...diff, "--", ...pathspecs],
      1,
      environment
    ) ||
    exitCodeFound(
      cwd,
      ["diff", "--quiet", ...diff, "--", ...pathspecs],
      1,
      environment
    ) ||
    exitCodeFound(
      cwd,
      [
        "ls-files",
        "--others",
        "--exclude-standard",
        "--error-unmatch",
        "--",
        ...pathspecs,
      ],
      0,
      environment
    )
  );
};

// Pathspec magic as written, whatever the environment asks: a `literal`
// exclusion must not widen into a glob or ignore case.
const EXACT_PATHSPECS = {
  GIT_GLOB_PATHSPECS: "0",
  GIT_ICASE_PATHSPECS: "0",
  GIT_LITERAL_PATHSPECS: "0",
  GIT_NOGLOB_PATHSPECS: "0",
};
// Beyond this many bytes of exclusions the command line may not fit.
const EXCLUSION_LIMIT_BYTES = 64 * 1024;

/**
 * Whether a checkout has nothing staged, unstaged or untracked apart from
 * `paths`, answered by the exit codes `checkoutIsClean` reads, with each
 * path excluded by a literal pathspec, so no status listing, which can be
 * cut at an entry's end and still read as whole, decides it, and with its
 * whole `index` hiding no change (`hiddenIndexChange`), whatever paths it
 * names. Paths are relative to `cwd`, the checkout's top level, and must be
 * exact names; a path names everything under it. Too many paths to name on
 * one command line counts as changed. A failed question throws.
 */
export const checkoutIsCleanOutside = (
  cwd: string,
  paths: readonly string[],
  index: CompleteIndex = completeIndex(cwd)
): boolean => {
  const exclusions = paths.map((path) => `:(exclude,literal)${path}`);
  if (
    exclusions.reduce((bytes, item) => bytes + Buffer.byteLength(item) + 1, 0) >
    EXCLUSION_LIMIT_BYTES
  ) {
    return false;
  }
  return (
    !changedByExitCodes(cwd, [".", ...exclusions], EXACT_PATHSPECS) &&
    hiddenIndexChange(cwd, index) === null
  );
};

// One `ls-files --stage -v -z` entry: its tag (`H` cached, `M` unmerged,
// `S` skip-worktree, lowercase when marked assume-unchanged), mode, object
// ID, stage and name.
const INDEX_ENTRY =
  /^([A-Za-z]) ([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-3])\t([\s\S]+)$/u;
const OBJECT_FORMAT = /^(?:sha1|sha256)$/u;
/** The mode of a sparse index's sparse directory entry. */
export const SPARSE_DIRECTORY_MODE = "040000";

/**
 * One index entry as `ls-files --stage -v` lists it, with the flags and the
 * exact name the index file stores. In a sparse checkout Git clears
 * skip-worktree, as it reads the index, from each file present on disk, so
 * a stored skip-worktree entry may list as cached (`H`).
 */
export interface IndexEntry {
  /** Stored as assume-unchanged. */
  assumeUnchanged: boolean;
  /** Stored as intent-to-add, whose object ID is only a placeholder. */
  intentToAdd: boolean;
  mode: string;
  /** The name as Git lists it, decoded as text. */
  name: string;
  objectId: string;
  /** Stored as skip-worktree. */
  skipWorktree: boolean;
  stage: number;
  /** The name as the index stores it, byte for byte. */
  storedName: Buffer;
  tag: string;
}

/** A checkout's whole index, or why it cannot be read whole. */
export type CompleteIndex = { entries: IndexEntry[] } | { unreadable: string };

// The tag `ls-files -v` lists a stored entry with.
const listedTag = (
  entry: StoredIndexEntry,
  skipWorktree = entry.skipWorktree
): string => {
  let tag = "H";
  if (entry.stage > 0) {
    tag = "M";
  } else if (skipWorktree) {
    tag = "S";
  }
  return entry.assumeUnchanged ? tag.toLowerCase() : tag;
};

// Whether a listed entry is the stored one (see `IndexEntry`).
const listsStored = (
  listed: RegExpExecArray,
  stored: StoredIndexEntry
): boolean =>
  listed[2] === stored.mode &&
  listed[3] === stored.objectId &&
  Number(listed[4]) === stored.stage &&
  listed[5] === nameDecoder.decode(stored.name) &&
  (listed[1] === listedTag(stored) ||
    (stored.stage === 0 && listed[1] === listedTag(stored, false)));

// lstat with nanosecond times, or null only when nothing is at the path.
// Any other failure, such as a file where a directory should be, throws.
const lstatOrAbsent = (path: Buffer): BigIntStats | null => {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
};

const SLASH = 0x2f;
const DOT = Buffer.from(".");
const DOT_DOT = Buffer.from("..");

// The names an index entry's name walks through, ending with its own; a
// sparse directory's ends with a slash, which names the same directory.
// Null for a name no checkout path can have.
const walkedNames = (name: Buffer): Buffer[] | null => {
  const names: Buffer[] = [];
  let start = 0;
  for (let at = 0; at <= name.length; at += 1) {
    if (at === name.length || name[at] === SLASH) {
      names.push(name.subarray(start, at));
      start = at + 1;
    }
  }
  if (names.length > 1 && names.at(-1)?.length === 0) {
    names.pop();
  }
  return names.some(
    (part) => part.length === 0 || part.equals(DOT) || part.equals(DOT_DOT)
  )
    ? null
    : names;
};

/**
 * What is at an index entry's path in the checkout `root`: null when
 * nothing is, at it or at a directory above it, by lstat's "no such file";
 * otherwise its lstat, when every directory above it is a real directory,
 * never a symbolic link or a file. Anything else throws. `seen` holds each
 * directory above already walked, so entries a sparse checkout leaves out
 * share one lstat per directory.
 */
const entryStatus = (
  root: string,
  name: Buffer,
  seen: Map<string, boolean>
): BigIntStats | null => {
  const names = walkedNames(name);
  if (!names) {
    throw new Error(
      `index entry ${quoted(nameDecoder.decode(name))} cannot be a checkout path`
    );
  }
  let path = Buffer.from(root);
  for (const [index, part] of names.entries()) {
    path = Buffer.concat([path, Buffer.from("/"), part]);
    if (index === names.length - 1) {
      return lstatOrAbsent(path);
    }
    const key = path.toString("latin1");
    let present = seen.get(key);
    if (present === undefined) {
      const status = lstatOrAbsent(path);
      if (status && !status.isDirectory()) {
        throw new Error(
          `${quoted(nameDecoder.decode(path))} is not a directory`
        );
      }
      present = status !== null;
      seen.set(key, present);
    }
    if (!present) {
      return null;
    }
  }
  return null;
};

// Whether nothing is at an index entry's path (see `entryStatus`); false
// when that cannot be told.
const absentFrom = (
  root: string,
  name: Buffer,
  seen: Map<string, boolean>
): boolean => {
  try {
    return entryStatus(root, name, seen) === null;
  } catch {
    return false;
  }
};

// The index file Git uses for the checkout `cwd`, and how long its object
// IDs are.
const indexFileOf = (cwd: string): { hashBytes: 20 | 32; path: string } => {
  const path = completeLine(cwd, ["rev-parse", "--git-path", "index"]);
  const format = completeLine(
    cwd,
    ["rev-parse", "--show-object-format"],
    OBJECT_FORMAT
  );
  const unanswered = (stderr: string) =>
    new SimpleChangesError(
      `Could not find the index Git keeps for ${cwd}: ${stderr.trim() || "Git failed"}`,
      EXIT_CODES.inventory,
      { guard: "git-command-failed" }
    );
  if (path.line === null) {
    throw unanswered(path.stderr);
  }
  if (format.line === null) {
    throw unanswered(format.stderr);
  }
  return {
    hashBytes: format.line === "sha256" ? 32 : 20,
    path: resolve(cwd, path.line),
  };
};

// The index as its file stores it. No file is an empty index, as Git reads
// it.
const storedIndexAt = (path: string, hashBytes: 20 | 32): StoredIndex => {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { entries: [], sparse: false };
    }
    throw error;
  }
  return parseIndexFile(bytes, hashBytes);
};

/**
 * A checkout's whole index, checked entry by entry against the index file
 * Git keeps for it (`rev-parse --git-path index`), which does not travel
 * through a pipe: `ls-files --stage -v -z`, with `--sparse` for a sparse
 * index so its sparse directory entries list as stored, must list exactly
 * as many entries as the file's header counts, each with the name, mode,
 * object ID, stage and tag the file stores (see `IndexEntry`), so a listing
 * cut short, even at an entry's end, never reads as the whole index. A
 * mismatch, as when the answer was lost or cut short or the index changed
 * while it was read, is asked once more and then refused. The file must be
 * a form read whole (`parseIndexFile`); one that is not, such as a split
 * index, and a sparse directory entry present on disk, which Git expands as
 * it reads the index, are `unreadable`. `cwd` is the checkout's top level.
 */
export const completeIndex = (cwd: string): CompleteIndex => {
  const { hashBytes, path } = indexFileOf(cwd);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const stored = storedIndexAt(path, hashBytes);
    if ("unreadable" in stored) {
      return {
        unreadable: `the index ${path} cannot be read whole: ${stored.unreadable}`,
      };
    }
    const seen = new Map<string, boolean>();
    const expanded = stored.entries.find(
      (entry) =>
        entry.mode === SPARSE_DIRECTORY_MODE &&
        !absentFrom(cwd, entry.name, seen)
    );
    if (expanded) {
      return {
        unreadable: `the sparse directory ${quoted(nameDecoder.decode(expanded.name))} may be present on disk, so Git may read the index ${path} otherwise than it is stored`,
      };
    }
    const listed = nulEntries(
      runGit(cwd, [
        "ls-files",
        "--stage",
        "-v",
        "-z",
        ...(stored.sparse ? ["--sparse"] : []),
      ]).stdout
    )?.map((entry) => INDEX_ENTRY.exec(entry));
    if (
      listed?.length === stored.entries.length &&
      stored.entries.every((entry, index) => {
        const match = listed[index];
        return match ? listsStored(match, entry) : false;
      })
    ) {
      return {
        entries: stored.entries.map((entry, index) => ({
          assumeUnchanged: entry.assumeUnchanged,
          intentToAdd: entry.intentToAdd,
          mode: entry.mode,
          name: listed[index]?.[5] ?? "",
          objectId: entry.objectId,
          skipWorktree: entry.skipWorktree,
          stage: entry.stage,
          storedName: entry.name,
          tag: listed[index]?.[1] ?? "",
        })),
      };
    }
  }
  throw new LostGitAnswerError(
    `git ls-files --stage twice listed an index that did not match the index file Git keeps for ${cwd} entry for entry, so the answer was lost or cut short ${LOST_IN_TRANSIT}`
  );
};

// A name as Git's C-style quoting writes it, which `--stdin-paths` reads
// back byte for byte, whatever bytes it holds.
const cQuoted = (name: Buffer): string => {
  let quotedName = '"';
  for (const byte of name) {
    if (byte === 0x22 || byte === 0x5c) {
      quotedName += `\\${String.fromCharCode(byte)}`;
    } else if (byte < 0x20 || byte >= 0x7f) {
      quotedName += `\\${byte.toString(8).padStart(3, "0")}`;
    } else {
      quotedName += String.fromCharCode(byte);
    }
  }
  return `${quotedName}"`;
};

// The object each named file's bytes would be, filtered as `git add` would
// filter them at that path (`hash-object --stdin-paths`), checked whole:
// one full object ID per name, each line ended. Asked once more, then
// refused.
const fileObjectIds = (cwd: string, names: readonly Buffer[]): string[] => {
  const input = names.map((name) => `${cQuoted(name)}\n`).join("");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const lines = runGitWithInput(
      cwd,
      ["hash-object", "--stdin-paths"],
      input
    ).stdout.split("\n");
    if (
      lines.pop() === "" &&
      lines.length === names.length &&
      lines.every((line) => OBJECT_ID.test(line))
    ) {
      return lines;
    }
  }
  throw new LostGitAnswerError(
    `git hash-object --stdin-paths twice gave fewer whole object IDs than the ${names.length} files it was asked about, so its answer was lost or cut short ${LOST_IN_TRANSIT}`
  );
};

// The blob object a symbolic link's raw target bytes are, as Git stores a
// link, in the hash the object ID's length names.
const linkObjectId = (target: Buffer, objectId: string): string =>
  createHash(objectId.length === 64 ? "sha256" : "sha1")
    .update(`blob ${target.length}\0`)
    .update(target)
    .digest("hex");

// Whether two lstat calls saw the same object, unchanged.
const sameObject = (before: BigIntStats, after: BigIntStats | null): boolean =>
  after !== null &&
  before.dev === after.dev &&
  before.ino === after.ino &&
  before.mode === after.mode &&
  before.size === after.size &&
  before.mtimeNs === after.mtimeNs &&
  before.ctimeNs === after.ctimeNs;

const EXECUTABLE_BY_OWNER = 0o100n;

// A regular file whose bytes must still be hashed, as lstat saw it.
interface FileToHash {
  before: BigIntStats;
  entry: IndexEntry;
  path: Buffer;
}

// Whether an entry marked assume-unchanged or skip-worktree is proven to
// hide nothing (see `hiddenIndexChange`): true when it is, the regular file
// whose bytes must still match it, or null when it is not proven.
const flaggedEntryProof = (
  cwd: string,
  entry: IndexEntry,
  seen: Map<string, boolean>
): FileToHash | true | null => {
  // An intent-to-add entry's empty blob stands in for a file never added,
  // so neither its absence nor any bytes can show it shipped.
  if (entry.stage !== 0 || entry.intentToAdd) {
    return null;
  }
  let status: BigIntStats | null;
  try {
    status = entryStatus(cwd, entry.storedName, seen);
  } catch {
    return null;
  }
  if (status === null) {
    return entry.skipWorktree ? true : null;
  }
  const path = Buffer.concat([Buffer.from(`${cwd}/`), entry.storedName]);
  if (entry.mode === "120000" && status.isSymbolicLink()) {
    try {
      const target = readlinkSync(path, { encoding: "buffer" });
      return linkObjectId(target, entry.objectId) === entry.objectId &&
        sameObject(status, lstatOrAbsent(path))
        ? true
        : null;
    } catch {
      return null;
    }
  }
  const executable = (status.mode / EXECUTABLE_BY_OWNER) % 2n === 1n;
  return status.isFile() &&
    ((entry.mode === "100644" && !executable) ||
      (entry.mode === "100755" && executable))
    ? { before: status, entry, path }
    : null;
};

/**
 * Why a checkout's index may hide a change from status and diff, or null
 * when it cannot: the reason its index cannot be read whole
 * (`completeIndex`), or the name of an entry Git is told not to compare
 * with its file, by `update-index --assume-unchanged` or by skip-worktree as
 * a sparse checkout sets it, that is not proven to match it. Status, diff
 * and their exit codes all look away from such an entry, so each one stored
 * is proven here: it is at stage 0 and not intent-to-add, whose object only
 * stands in for a file never added, and either its path is absent and it is
 * skip-worktree, which is how a sparse checkout leaves a path out, or its
 * path holds what the entry records: a regular file with the entry's
 * executable bit whose bytes, filtered as `git add` would filter them at
 * that path (`hash-object --stdin-paths`), are the entry's object, or a
 * symbolic link whose raw target bytes are, read between two lstat calls
 * that agree. A sparse directory entry, a gitlink, or anything else present
 * is not proven. A file that cannot be read is not proven; a failed Git
 * question throws. `cwd` is the checkout's top level.
 */
export const hiddenIndexChange = (
  cwd: string,
  index: CompleteIndex = completeIndex(cwd)
): string | null => {
  if ("unreadable" in index) {
    return index.unreadable;
  }
  const seen = new Map<string, boolean>();
  const files: FileToHash[] = [];
  for (const entry of index.entries) {
    if (entry.assumeUnchanged || entry.skipWorktree) {
      const proof = flaggedEntryProof(cwd, entry, seen);
      if (proof === null) {
        return entry.name;
      }
      if (proof !== true) {
        files.push(proof);
      }
    }
  }
  if (files.length === 0) {
    return null;
  }
  const objectIds = fileObjectIds(
    cwd,
    files.map((file) => file.entry.storedName)
  );
  for (const [position, file] of files.entries()) {
    let after: BigIntStats | null = null;
    try {
      after = lstatOrAbsent(file.path);
    } catch {
      // A path that cannot be read again is not proven.
    }
    if (
      objectIds[position] !== file.entry.objectId ||
      !sameObject(file.before, after)
    ) {
      return file.entry.name;
    }
  }
  return null;
};

// Git with bytes in and out, for diffs that must reach patch-id unchanged.
const binaryGit = (
  cwd: string,
  args: readonly string[],
  stdin: Uint8Array
): Uint8Array => {
  const result = spawnSync([gitExecutable(), "-C", cwd, ...args], {
    cwd,
    env: { ...process.env, LC_ALL: "C" },
    stderr: "pipe",
    stdin,
    stdout: "pipe",
  });
  if (result.exitCode !== 0) {
    const detail = redactSecrets(
      textDecoder.decode(result.stderr).trim() ||
        textDecoder.decode(result.stdout).trim()
    );
    throw new SimpleChangesError(
      `git ${args[0] ?? ""} failed${detail ? `: ${detail}` : ""}`,
      EXIT_CODES.inventory,
      { guard: "git-command-failed" }
    );
  }
  return new Uint8Array(result.stdout);
};

// A commit's diff, asked for twice in one answer. `diff-tree --stdin
// --always` prints the commit's ID line and then its diff for each line it
// reads, so a whole answer is the same block twice, and an answer lost or
// cut short anywhere is not, since no line of a diff can be the bare ID of
// the commit it shows. The diff is what `diff-tree --patch --no-commit-id`
// prints: nothing for a root commit, a merge, or a commit with its
// parent's tree. Null when the answer was not whole.
const wholeDiff = (cwd: string, sha: string): Buffer | null => {
  const answer = Buffer.from(
    binaryGit(
      cwd,
      ["diff-tree", "--stdin", "--always", "--patch", "--full-index"],
      textEncoder.encode(`${sha}\n${sha}\n`)
    )
  );
  const header = Buffer.from(`${sha}\n`);
  const half = answer.length / 2;
  if (!Number.isInteger(half) || half < header.length) {
    return null;
  }
  const first = answer.subarray(0, half);
  return first.subarray(0, header.length).equals(header) &&
    first.equals(answer.subarray(half))
    ? first.subarray(header.length)
    : null;
};

// A commit's patch ID, null when its diff is empty, or undefined when an
// answer it rests on was not whole. The diff fed to patch-id is the whole
// one, so a diff cut short, whose patch ID would be a valid ID of the part
// that arrived and could match a target commit that changed only that part,
// never reaches it; patch-id's own answer must be one whole line. A
// non-empty diff always needs that line: no answer is never read as "this
// diff has no patch ID", whatever Git's version says, since a version
// answer can itself arrive cut short. Git before 2.39 does give no patch ID
// for a diff without a hunk, such as a mode-only change; that is unknown
// evidence too, so it is refused like a lost answer and the branch is kept,
// never settled as a miss.
const wholePatchId = (cwd: string, sha: string): string | null | undefined => {
  const diff = wholeDiff(cwd, sha);
  if (diff === null) {
    return;
  }
  if (diff.length === 0) {
    return null;
  }
  const output = textDecoder.decode(
    binaryGit(cwd, ["patch-id", "--stable"], diff)
  );
  return PATCH_ID_ANSWER.exec(output)?.[1];
};

/**
 * A commit's stable patch ID, or null when the commit shows no diff (a
 * root commit, a merge, or a commit with its parent's tree). Patch evidence
 * is accepted only when it is whole; anything else is asked once more and
 * then refused, so lost or cut-short evidence never settles as a match or
 * as a miss.
 */
export const completePatchId = (cwd: string, sha: string): string | null => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const patchId = wholePatchId(cwd, sha);
    if (patchId !== undefined) {
      return patchId;
    }
  }
  throw new LostGitAnswerError(
    `Git's diff or patch ID for commit ${sha} was twice lost or cut short ${LOST_IN_TRANSIT} If it fails again, this Git may give no patch ID for a change without a hunk, such as a mode change (Git before 2.39); update Git.`
  );
};

// A clean status is not permission to erase files Git ignores. Ask about
// *all* paths outside the index, without any excludes; --directory avoids
// expanding large ignored dependency trees. A successful match keeps the
// checkout even when the listing itself was lost. Never print file contents.
export const outsideIndexHold = (cwd: string): string | null => {
  const unknown = "Git could not rule out ignored or untracked files.";
  try {
    const result = runGit(
      cwd,
      ["ls-files", "--others", "--directory", "--error-unmatch", "--", "."],
      true
    );
    if (result.exitCode === 0) {
      return "The checkout contains ignored or untracked files that Git would remove.";
    }
    return result.exitCode === 1 &&
      result.stdout === "" &&
      result.stderr.startsWith(
        "error: pathspec '.' did not match any file(s) known to git"
      ) &&
      !result.stderr.includes("warning:") &&
      !result.stderr.includes("fatal:")
      ? null
      : unknown;
  } catch {
    return unknown;
  }
};
