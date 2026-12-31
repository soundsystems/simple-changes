import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  type Stats,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { EXIT_CODES } from "./errors.ts";
import { isCommonGitDirectory } from "./git-location.ts";
import { loopLeasePath } from "./loop-lease-core.ts";
import {
  redactArgv,
  redactSecrets,
  URL_CREDENTIALS_PATTERN,
} from "./redact.ts";
import {
  type RefusalGuardId,
  USAGE_GUARD,
  type UsageGuard,
} from "./refusal-guards.ts";
import { MINTED_RUN_ID_PATTERN, RUN_ID_PATTERN } from "./run-id.ts";

// ---------------------------------------------------------------------------
// The local refusal log
//
// A guard that refuses writes nothing, so nothing counted how often each one
// fired. The CLI, after it has reported a refusal, hands the refusal's
// registered guard ID here (`refusal-guards.ts`), and one line naming the
// command, that ID, the time, the run, and repository-relative paths is
// appended to the log in `<common Git directory>/simple-changes/`. No
// message text, file contents, environment values, or credentials are
// recorded, and the ID comes only from the refusal site, never from the
// message or the stack. The log is outside every strictly validated state
// file and used only for local diagnostics. It is written only where
// that state directory already exists, so a repository that holds no Simple
// Changes state is left without any. Logging is best effort: every failure
// is swallowed by the caller, and the refusal it would have recorded was
// already written and keeps its exit code.
//
// Concurrency: the log is a run of generations, `refusals.<n>.jsonl`,
// numbered from 1, that are never renamed. Each entry is one `write` of one
// line under 4 KiB to the newest generation, opened with O_APPEND, so lines
// from concurrent writers never interleave, and only when the line fits in
// it by its size at that moment. A generation is created only with O_EXCL,
// as the first or as the one after a newest one with no room, so exactly one
// writer creates each, and an append never creates one, so no writer brings
// back a generation another removed. Generations two or more below the
// newest a writer has seen are removed, so two remain. Nothing is locked,
// and no writer ever waits (see Generations below).

const STATE_DIRECTORY = "simple-changes";
/** How the documentation and `report refusals` name the generations. */
export const REFUSAL_LOG_GENERATIONS = "refusals.<n>.jsonl";
const GENERATION_NAME = /^refusals\.([1-9]\d{0,14})\.jsonl$/u;

/**
 * No generation takes a line past this size, whatever else filled it: a
 * line that would not fit in the newest goes to the next one, created then,
 * so the two kept hold at most 1 MiB of entries (see Generations below).
 */
export const REFUSAL_LOG_ROTATE_BYTES = 512 * 1024;
// Linux keeps one write of this size to an O_APPEND file in one piece.
const MAX_LINE_BYTES = 4096;
// `report refusals` reads at most this much of each generation.
const MAX_READ_BYTES = 4 * 1024 * 1024;

const MAX_PATHS = 8;
const MAX_PATH_LENGTH = 256;
const MAX_TEXT_LENGTH = 128;

/** One line of the log, schema version 1. */
export interface RefusalEntry {
  at: string;
  /** Finalization blocker kinds that stood, for an unfinished finalization. */
  blockers?: string[];
  command: string;
  exitCode: number;
  guard: string;
  /** Repository-relative paths the command was asked to act on. */
  paths: string[];
  runId: string | null;
  schemaVersion: 1;
  version: string;
}

// ---------------------------------------------------------------------------
// Guard IDs

/**
 * What a refusal hands the log: a thrown `SimpleChangesError`, or a result
 * a command refused with by returning its exit code.
 */
export interface RefusalMetadata {
  readonly blockers: readonly string[];
  readonly exitCode: number;
  readonly guard: RefusalGuardId | UsageGuard;
}

/** A refusal's guard ID and, for an unfinished finalization, its blockers. */
export interface RefusalGuard {
  blockers: string[];
  guard: RefusalGuardId | UsageGuard;
}

/**
 * Which guard refused: `usage` for a usage error, and otherwise the ID its
 * refusal site named. Never reads its message.
 */
export const refusalGuard = (refusal: RefusalMetadata): RefusalGuard => ({
  blockers: [...refusal.blockers],
  guard: refusal.exitCode === EXIT_CODES.usage ? USAGE_GUARD : refusal.guard,
});

// ---------------------------------------------------------------------------
// Where the log lives

/** The checkout a command ran in, found from the filesystem alone. */
export interface RefusalLogLocation {
  /** The checkout's root, which recorded paths are relative to; null when bare. */
  checkout: string | null;
  commonGitDirectory: string;
  /**
   * The primary checkout, whose `.simple-changes.json` is the policy; null
   * when it cannot be located from the filesystem, as for a bare repository
   * or a linked worktree of one whose Git directory is kept apart from its
   * checkout (`git init --separate-git-dir`).
   */
  primaryCheckout: string | null;
}

const lstatOrNull = (path: string): Stats | null => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

const realpathOrNull = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

const LINE_ENDS = /[\r\n]+$/u;
const GITDIR_PREFIX = "gitdir: ";

const ceilingDirectories = (
  environment: Record<string, string | undefined>
): Set<string> =>
  new Set(
    (environment.GIT_CEILING_DIRECTORIES ?? "")
      .split(":")
      .filter((entry) => isAbsolute(entry))
      .map((entry) => realpathOrNull(entry) ?? resolve(entry))
  );

// The Git directory a checkout's `.git` entry names, or null.
const markerGitDirectory = (root: string): string | null => {
  const marker = join(root, ".git");
  const entry = lstatOrNull(marker);
  if (entry === null) {
    return null;
  }
  if (entry.isDirectory()) {
    return realpathOrNull(marker);
  }
  if (!entry.isFile()) {
    return null;
  }
  const text = readFileSync(marker, "utf8");
  return text.startsWith(GITDIR_PREFIX)
    ? realpathOrNull(
        resolve(root, text.slice(GITDIR_PREFIX.length).replace(LINE_ENDS, ""))
      )
    : null;
};

const commonDirectoryOf = (gitDirectory: string): string | null => {
  const pointer = join(gitDirectory, "commondir");
  if (!lstatOrNull(pointer)?.isFile()) {
    return gitDirectory;
  }
  return realpathOrNull(
    resolve(gitDirectory, readFileSync(pointer, "utf8").replace(LINE_ENDS, ""))
  );
};

// The location of the checkout at `root`, whose `.git` entry names
// `gitDirectory`. A checkout whose Git directory is the common directory is
// the primary one; a linked worktree's primary checkout is found only where
// its `.git` entry names the common directory, which then sits in it as
// `.git`. A common directory kept apart from its checkout records no path
// back to it, so that primary checkout is unknown.
const checkoutLocation = (
  root: string,
  gitDirectory: string
): RefusalLogLocation | null => {
  const common = commonDirectoryOf(gitDirectory);
  if (common === null || !isCommonGitDirectory(common)) {
    return null;
  }
  let primaryCheckout: string | null = null;
  if (gitDirectory === common) {
    primaryCheckout = root;
  } else if (markerGitDirectory(dirname(common)) === common) {
    primaryCheckout = dirname(common);
  }
  return { checkout: root, commonGitDirectory: common, primaryCheckout };
};

/**
 * Finds the repository `directory` belongs to by reading `.git` entries
 * upward, as Git does, stopping below each `GIT_CEILING_DIRECTORIES` entry,
 * without starting Git: the refusal it records may be Git's own failure.
 * Null when no repository is found, or when GIT_DIR or GIT_COMMON_DIR may
 * point Git elsewhere.
 */
export const locateRefusalLog = (
  directory: string,
  environment: Record<string, string | undefined> = process.env
): RefusalLogLocation | null => {
  if (environment.GIT_DIR || environment.GIT_COMMON_DIR) {
    return null;
  }
  const ceilings = ceilingDirectories(environment);
  let current = realpathOrNull(directory);
  while (current !== null) {
    const gitDirectory = markerGitDirectory(current);
    if (gitDirectory !== null) {
      return checkoutLocation(current, gitDirectory);
    }
    if (isCommonGitDirectory(current)) {
      return {
        checkout: null,
        commonGitDirectory: current,
        primaryCheckout: null,
      };
    }
    const parent = dirname(current);
    if (parent === current || ceilings.has(parent)) {
      return null;
    }
    current = parent;
  }
  return null;
};

/** The file name of one generation of the log. */
export const refusalLogGeneration = (generation: number): string =>
  `refusals.${generation}.jsonl`;

/** The path of one generation of a repository's log. */
export const refusalLogPath = (
  commonGitDirectory: string,
  generation: number
): string =>
  join(commonGitDirectory, STATE_DIRECTORY, refusalLogGeneration(generation));

/** The numbers of the generations in a state directory, oldest first. */
export const refusalLogGenerations = (stateDirectory: string): number[] =>
  readdirSync(stateDirectory)
    .flatMap((name) => {
      const match = GENERATION_NAME.exec(name);
      return match ? [Number(match[1])] : [];
    })
    .sort((left, right) => left - right);

// ---------------------------------------------------------------------------
// The opt-out

/** Whether the log is on for a repository, and why. */
export interface RefusalLogSetting {
  enabled: boolean;
  reason: string;
}

/**
 * Reads `refusalLog` from the primary checkout's `.simple-changes.json`
 * alone, leniently, so a policy another runtime wrote still answers: absent,
 * or any value but `"off"`, is on. A policy file that is not a regular file
 * or not JSON could hold the opt-out, so it turns logging off, and so does a
 * primary checkout that cannot be located. Personal preferences and a
 * run-only request never decide it.
 */
export const refusalLogSetting = (
  primaryCheckout: string | null
): RefusalLogSetting => {
  if (primaryCheckout === null) {
    return {
      enabled: false,
      reason:
        "the primary checkout, whose .simple-changes.json may turn it off, cannot be located",
    };
  }
  const path = join(primaryCheckout, ".simple-changes.json");
  const unknown: RefusalLogSetting = {
    enabled: false,
    reason: ".simple-changes.json cannot be read, so its refusalLog is unknown",
  };
  try {
    if (!lstatSync(path).isFile()) {
      return unknown;
    }
  } catch (error) {
    // A failed inspection does not prove the opt-out policy is absent.
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { enabled: true, reason: "no repository policy" }
      : unknown;
  }
  try {
    const policy = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (
      typeof policy === "object" &&
      policy !== null &&
      (policy as { refusalLog?: unknown }).refusalLog === "off"
    ) {
      return {
        enabled: false,
        reason: 'refusalLog is "off" in .simple-changes.json',
      };
    }
    return { enabled: true, reason: "the repository policy leaves it on" };
  } catch {
    return unknown;
  }
};

// ---------------------------------------------------------------------------
// Writing

const bounded = (text: string, limit = MAX_TEXT_LENGTH): string =>
  redactSecrets(text)
    .replace(URL_CREDENTIALS_PATTERN, "$1[REDACTED]@")
    .slice(0, limit);

/**
 * Repository-relative forms of `paths`, inside `checkout` only: a path
 * outside it, or one that may hold a credential (`redactArgv`), is dropped.
 */
const repositoryPaths = (
  checkout: string | null,
  paths: readonly string[]
): string[] => {
  if (checkout === null) {
    return [];
  }
  const relativePaths = paths.flatMap((path) => {
    const absolute = resolve(path);
    const real = realpathOrNull(absolute) ?? absolute;
    const offset = relative(checkout, real).split(sep).join("/");
    return offset === ".." ||
      offset.startsWith("../") ||
      isAbsolute(offset) ||
      offset.length > MAX_PATH_LENGTH
      ? []
      : [offset === "" ? "." : offset];
  });
  const [, ...kept] = redactArgv(["paths", ...relativePaths]);
  return [...new Set(kept.filter((path) => path !== "[REDACTED]"))].slice(
    0,
    MAX_PATHS
  );
};

// The run the repository's active loop names, when its lease can be read.
const activeRunId = (commonGitDirectory: string): string | null => {
  try {
    const path = loopLeasePath(commonGitDirectory);
    if (!lstatOrNull(path)?.isFile()) {
      return null;
    }
    const { runId } = JSON.parse(readFileSync(path, "utf8")) as {
      runId?: unknown;
    };
    return typeof runId === "string" ? runId : null;
  } catch {
    return null;
  }
};

/**
 * The run ID the log keeps: one in the exact shape `loop start` mints, whose
 * random hex `redactArgv` would often refuse; otherwise one in the run-ID
 * grammar that `redactArgv` keeps whole as an argument, since it keeps only
 * what is plainly safe; and otherwise none. Both `--run-id` and the active
 * loop's lease pass through it, so a run ID shaped like a credential is
 * never kept.
 */
const keptRunId = (runId: string | null): string | null =>
  runId !== null &&
  (MINTED_RUN_ID_PATTERN.test(runId) ||
    (RUN_ID_PATTERN.test(runId) &&
      redactArgv(["refusal-log", runId])[1] === runId))
    ? runId
    : null;

/** What the CLI hands over after it has reported a refusal. */
export interface RefusalInput {
  /**
   * The registered command and subcommand words (`refusal-commands.ts`),
   * never a word the user typed that is not one.
   */
  command: string;
  now?: Date;
  /** Paths the command was asked to act on; only repository-relative forms are kept. */
  paths: readonly string[];
  refusal: RefusalMetadata;
  /** The directory the command acted on: `--repo`, or the working directory. */
  repository: string;
  /**
   * `--run-id`, when given; otherwise the active loop's run is recorded. A
   * run ID that is not plainly safe (`keptRunId`) is recorded as null.
   */
  runId: string | null;
  version: string;
}

export type RefusalRecordOutcome =
  | "disabled"
  // The line did not fit in the generation it reached last.
  | "full"
  | "no-repository"
  | "no-state-directory"
  // Other writers removed the generations it opened, twice.
  | "overtaken"
  | "recorded"
  | "unsafe-destination";

const serialized = (entry: RefusalEntry): Buffer | null => {
  for (const candidate of [
    entry,
    { ...entry, paths: [] },
    { ...entry, blockers: undefined, paths: [] },
  ]) {
    const line = Buffer.from(`${JSON.stringify(candidate)}\n`, "utf8");
    if (line.length <= MAX_LINE_BYTES) {
      return line;
    }
  }
  return null;
};

// ---------------------------------------------------------------------------
// Generations
//
// A writer lists the generations and opens the newest to append, without
// O_CREAT. When the line would take that one past ROTATE_BYTES, it creates
// the next number with O_EXCL instead, or appends to it when another writer
// created it first; with none, it creates the first. Before it writes, it
// lists the generations again and removes, oldest first, every one two or
// more below the newest it has seen; when that is the one it opened, it
// starts again, once. So a generation is removed only once two newer ones
// exist, which no later removal undoes, and no file is ever replaced or
// renamed: a line written to either of the two newest generations stays
// until two newer ones exist. O_EXCL cannot also check that no newer number
// exists, so a writer that paused while the next two generations filled may
// create a number that was already removed; its second listing shows two
// newer ones, so it removes that empty file before anything is written to it.
//
// Other writers may fill or remove the generation a writer opened while it
// pauses, so right before its one write it reads that generation's size and
// links again through its descriptor. When the line no longer fits, or the
// generation was removed, it writes nothing and starts again, within the
// same one restart. Nothing runs between that check and the write, so only
// writers whose checks and writes overlap can take a generation past
// ROTATE_BYTES, each by one line.

/** Pauses a test can hold a writer at, to run other writers there. */
export interface RefusalLogSteps {
  /**
   * After it opened `generation` to append, having created it when
   * `created`, before it lists the generations again.
   */
  afterOpen?: (generation: number, created: boolean) => void;
  /** After it listed the generations to find the newest. */
  afterScan?: () => void;
  /**
   * After it found no room for the line in the newest generation, before it
   * creates the next.
   */
  beforeCreate?: () => void;
  /**
   * After it found `generation` among the two newest, before it checks the
   * room left in it and writes.
   */
  beforeWrite?: (generation: number) => void;
}

// Appends, never through a symbolic link, and never waits on a FIFO.
const APPEND =
  // biome-ignore lint/suspicious/noBitwiseOperators: open(2) flags.
  constants.O_WRONLY |
  constants.O_APPEND |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;
// biome-ignore lint/suspicious/noBitwiseOperators: open(2) flags.
const CREATE = APPEND | constants.O_CREAT | constants.O_EXCL;

interface OpenedGeneration {
  created: boolean;
  descriptor: number;
  generation: number;
}

// "again" when another writer removed what this one was about to open.
type Target = OpenedGeneration | "again" | "unsafe-destination";

// Opens `generation` to append. With `create`, it is created with O_EXCL,
// or opened when another writer created it first; otherwise it is opened only
// if it exists.
const openGeneration = (
  stateDirectory: string,
  generation: number,
  create: boolean
): Target => {
  const path = join(stateDirectory, refusalLogGeneration(generation));
  const existing = lstatOrNull(path);
  if (existing && !existing.isFile()) {
    return "unsafe-destination";
  }
  let descriptor: number;
  try {
    descriptor = openSync(
      path,
      create && existing === null ? CREATE : APPEND,
      0o600
    );
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "EEXIST") {
      return openGeneration(stateDirectory, generation, false);
    }
    if (code === "ENOENT") {
      return "again";
    }
    throw error;
  }
  const opened = fstatSync(descriptor);
  // A second link would carry the entry to another file.
  if (!opened.isFile() || opened.nlink !== 1) {
    closeSync(descriptor);
    return "unsafe-destination";
  }
  return { created: create && existing === null, descriptor, generation };
};

// Whether `line` fits in a generation of `size` bytes.
const fits = ({ size }: Stats, line: Buffer): boolean =>
  size + line.length <= REFUSAL_LOG_ROTATE_BYTES;

// The generation to append `line` to: the newest, the next one when the line
// does not fit in the newest, or the first when there is none.
const openNewest = (
  stateDirectory: string,
  line: Buffer,
  steps: RefusalLogSteps
): Target => {
  const newest = refusalLogGenerations(stateDirectory).at(-1);
  steps.afterScan?.();
  if (newest === undefined) {
    return openGeneration(stateDirectory, 1, true);
  }
  const target = openGeneration(stateDirectory, newest, false);
  if (typeof target === "string" || fits(fstatSync(target.descriptor), line)) {
    return target;
  }
  closeSync(target.descriptor);
  steps.beforeCreate?.();
  return openGeneration(stateDirectory, newest + 1, true);
};

// Removes, oldest first, every generation in `seen` two or more below
// `newest`, which this writer has seen exist.
const removeOldGenerations = (
  stateDirectory: string,
  seen: readonly number[],
  newest: number
): void => {
  for (const generation of seen) {
    if (generation >= newest - 1) {
      return;
    }
    try {
      unlinkSync(join(stateDirectory, refusalLogGeneration(generation)));
    } catch {
      // Another writer removed it first.
    }
  }
};

const appendToNewest = (
  stateDirectory: string,
  line: Buffer,
  steps: RefusalLogSteps
): RefusalRecordOutcome => {
  let outcome: RefusalRecordOutcome = "overtaken";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const target = openNewest(stateDirectory, line, steps);
    if (target === "unsafe-destination") {
      return target;
    }
    if (target === "again") {
      outcome = "overtaken";
      continue;
    }
    try {
      steps.afterOpen?.(target.generation, target.created);
      const seen = refusalLogGenerations(stateDirectory);
      const newest = Math.max(target.generation, seen.at(-1) ?? 0);
      removeOldGenerations(stateDirectory, seen, newest);
      if (target.generation < newest - 1) {
        outcome = "overtaken";
        continue;
      }
      steps.beforeWrite?.(target.generation);
      // Its size and links now, not when it was opened: writers may have
      // filled or removed it since. Nothing runs between this and the write.
      const current = fstatSync(target.descriptor);
      if (current.nlink === 0) {
        outcome = "overtaken";
        continue;
      }
      if (!fits(current, line)) {
        outcome = "full";
        continue;
      }
      writeSync(target.descriptor, line);
      return "recorded";
    } finally {
      closeSync(target.descriptor);
    }
  }
  return outcome;
};

/**
 * Appends one entry for a refusal the CLI already reported. Throws only on
 * an unexpected filesystem failure, which the caller swallows.
 */
export const recordRefusal = (
  input: RefusalInput,
  steps: RefusalLogSteps = {}
): RefusalRecordOutcome => {
  const location = locateRefusalLog(input.repository);
  if (location === null) {
    return "no-repository";
  }
  // Never created here: a repository without Simple Changes state keeps
  // none, and one whose state directory is a link records nothing.
  const stateDirectory = join(location.commonGitDirectory, STATE_DIRECTORY);
  const state = lstatOrNull(stateDirectory);
  if (state === null) {
    return "no-state-directory";
  }
  if (!state.isDirectory()) {
    return "unsafe-destination";
  }
  if (!refusalLogSetting(location.primaryCheckout).enabled) {
    return "disabled";
  }
  const { blockers, guard } = refusalGuard(input.refusal);
  const runId = keptRunId(
    input.runId ?? activeRunId(location.commonGitDirectory)
  );
  const line = serialized({
    at: (input.now ?? new Date()).toISOString(),
    ...(blockers.length > 0
      ? { blockers: blockers.map((kind) => bounded(kind, 64)) }
      : {}),
    command: bounded(input.command, 64),
    exitCode: input.refusal.exitCode,
    guard: bounded(guard),
    paths: repositoryPaths(location.checkout, input.paths).map((relativePath) =>
      bounded(relativePath, MAX_PATH_LENGTH)
    ),
    runId: runId === null ? null : bounded(runId),
    schemaVersion: 1,
    version: bounded(input.version, 32),
  });
  if (line === null) {
    return "full";
  }
  return appendToNewest(stateDirectory, line, steps);
};

// ---------------------------------------------------------------------------
// Reading and reporting

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

const parsedEntry = (line: string): RefusalEntry | null => {
  let value: unknown;
  try {
    value = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const entry = value as Record<string, unknown>;
  const valid =
    entry.schemaVersion === 1 &&
    typeof entry.at === "string" &&
    ISO_TIME.test(entry.at) &&
    typeof entry.command === "string" &&
    typeof entry.guard === "string" &&
    entry.guard.length > 0 &&
    typeof entry.exitCode === "number" &&
    Number.isInteger(entry.exitCode) &&
    (entry.runId === null || typeof entry.runId === "string") &&
    typeof entry.version === "string" &&
    isStringArray(entry.paths) &&
    (entry.blockers === undefined || isStringArray(entry.blockers));
  return valid ? (entry as unknown as RefusalEntry) : null;
};

// Reads, never through a symbolic link, and never waits on a FIFO.
const READ =
  // biome-ignore lint/suspicious/noBitwiseOperators: open(2) flags.
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// Open errors that mean there is no generation to read: one a writer removed
// after it was listed, a symbolic link, or a socket.
const NOT_A_GENERATION = new Set(["ELOOP", "ENOENT", "ENXIO"]);

// A generation's text, or its last MAX_READ_BYTES from a whole line on, read
// through one descriptor, so a writer that removes it once it is open takes
// nothing away. Null when it is gone or not a regular file.
const generationText = (path: string): string | null => {
  let descriptor: number;
  let initial: BigIntStats;
  try {
    // Native Windows lacks O_NOFOLLOW. Reject links before opening and
    // verify the opened identity before reading even a single byte.
    initial = lstatSync(path, { bigint: true });
    if (!initial.isFile() || initial.ino === 0n) {
      return null;
    }
    descriptor = openSync(path, READ);
  } catch (error) {
    if (NOT_A_GENERATION.has((error as NodeJS.ErrnoException).code ?? "")) {
      return null;
    }
    throw error;
  }
  try {
    const actual = fstatSync(descriptor, { bigint: true });
    if (
      !actual.isFile() ||
      actual.dev !== initial.dev ||
      actual.ino !== initial.ino
    ) {
      return null;
    }
    const size = Number(actual.size);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error("Refusal log generation size is not representable.");
    }
    const length = Math.min(size, MAX_READ_BYTES);
    const start = size - length;
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const count = readSync(
        descriptor,
        buffer,
        read,
        length - read,
        start + read
      );
      if (count === 0) {
        break;
      }
      read += count;
    }
    const text = buffer.subarray(0, read).toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(descriptor);
  }
};

/** Every entry the generations hold, oldest generation first. */
export interface RefusalLogContents {
  entries: RefusalEntry[];
  /** The numbers of the generations read, oldest first. */
  generations: number[];
  /** Lines that are not a valid entry: cut, foreign, or from a newer schema. */
  skipped: number;
}

// The generations listed in `directory`, or none once it is gone.
const listedGenerations = (directory: string): number[] => {
  if (!lstatOrNull(directory)?.isDirectory()) {
    return [];
  }
  try {
    return refusalLogGenerations(directory);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return [];
    }
    throw error;
  }
};

/**
 * Reads all generations by default. Skip invalid lines and generations
 * that writers removed between listing and opening them.
 */
export const readRefusalLog = (
  commonGitDirectory: string,
  newest = Number.POSITIVE_INFINITY
): RefusalLogContents => {
  const directory = join(commonGitDirectory, STATE_DIRECTORY);
  const generations: number[] = [];
  const entries: RefusalEntry[] = [];
  let skipped = 0;
  for (const generation of listedGenerations(directory).slice(-newest)) {
    const text = generationText(
      join(directory, refusalLogGeneration(generation))
    );
    if (text === null) {
      continue;
    }
    generations.push(generation);
    for (const line of text.split("\n")) {
      if (line.trim() === "") {
        continue;
      }
      const entry = parsedEntry(line);
      if (entry) {
        entries.push(entry);
      } else {
        skipped += 1;
      }
    }
  }
  return { entries, generations, skipped };
};

export interface RefusalCount {
  count: number;
  lastAt: string;
}

/** What `report refusals` prints. */
export interface RefusalReport {
  blockers: Array<RefusalCount & { kind: string }>;
  commands: Array<RefusalCount & { command: string }>;
  enabled: boolean;
  entries: number;
  firstAt: string | null;
  /** The numbers of the generations read, oldest first. */
  generations: number[];
  guards: Array<RefusalCount & { guard: string }>;
  lastAt: string | null;
  /** Where the generations are, as `<state directory>/refusals.<n>.jsonl`. */
  log: string;
  reason: string;
  skipped: number;
}

const byCodeUnit = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

const counted = (
  entries: readonly RefusalEntry[],
  keys: (entry: RefusalEntry) => readonly string[]
): Array<RefusalCount & { key: string }> => {
  const counts = new Map<string, RefusalCount>();
  for (const entry of entries) {
    for (const key of new Set(keys(entry))) {
      const prior = counts.get(key);
      counts.set(key, {
        count: (prior?.count ?? 0) + 1,
        lastAt: prior && prior.lastAt > entry.at ? prior.lastAt : entry.at,
      });
    }
  }
  return [...counts]
    .map(([key, value]) => ({ key, ...value }))
    .sort(
      (left, right) =>
        right.count - left.count || byCodeUnit(left.key, right.key)
    );
};

/** Counts by guard, by finalization blocker, and by command. */
export const summarizeRefusals = (
  contents: RefusalLogContents,
  location: Pick<RefusalLogLocation, "commonGitDirectory" | "primaryCheckout">
): RefusalReport => {
  const { entries, generations, skipped } = contents;
  const times = entries.map((entry) => entry.at).sort(byCodeUnit);
  const setting = refusalLogSetting(location.primaryCheckout);
  return {
    blockers: counted(entries, (entry) => entry.blockers ?? []).map(
      ({ key, ...count }) => ({ kind: key, ...count })
    ),
    commands: counted(entries, (entry) => [entry.command]).map(
      ({ key, ...count }) => ({ command: key, ...count })
    ),
    enabled: setting.enabled,
    entries: entries.length,
    firstAt: times[0] ?? null,
    generations,
    guards: counted(entries, (entry) => [entry.guard]).map(
      ({ key, ...count }) => ({ guard: key, ...count })
    ),
    lastAt: times.at(-1) ?? null,
    log: join(
      location.commonGitDirectory,
      STATE_DIRECTORY,
      REFUSAL_LOG_GENERATIONS
    ),
    reason: setting.reason,
    skipped,
  };
};

const countLines = (
  rows: ReadonlyArray<RefusalCount & { label: string }>
): string[] =>
  rows.map(
    ({ count, label, lastAt }) =>
      `  ${String(count).padStart(6)}  ${label}  (last ${lastAt})`
  );

export const renderRefusalReport = (report: RefusalReport): string => {
  const lines = [
    "Simple Changes refusals",
    `Log: ${report.log}${report.generations.length > 0 ? ` (generations ${report.generations.join(", ")})` : ""}`,
    `Logging: ${report.enabled ? "on" : "off"} (${report.reason})`,
    `Entries: ${report.entries}${report.firstAt ? `, ${report.firstAt} to ${report.lastAt}` : ""}`,
  ];
  if (report.skipped > 0) {
    lines.push(`Skipped lines: ${report.skipped}`);
  }
  if (report.guards.length > 0) {
    lines.push(
      "",
      "By guard:",
      ...countLines(
        report.guards.map(({ guard, ...count }) => ({ label: guard, ...count }))
      )
    );
  }
  if (report.blockers.length > 0) {
    lines.push(
      "",
      "Finalization blockers:",
      ...countLines(
        report.blockers.map(({ kind, ...count }) => ({ label: kind, ...count }))
      )
    );
  }
  if (report.commands.length > 0) {
    lines.push(
      "",
      "By command:",
      ...countLines(
        report.commands.map(({ command, ...count }) => ({
          label: command,
          ...count,
        }))
      )
    );
  }
  lines.push(
    "",
    "Guard IDs map to rules in references/setup-and-policy.md, Refusal log."
  );
  return `${lines.join("\n")}\n`;
};
