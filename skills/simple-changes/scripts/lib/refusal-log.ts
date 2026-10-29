import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  type Stats,
  writeSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import type { SimpleChangesError } from "./errors.ts";
import {
  FINALIZATION_BLOCKER_PATTERNS,
  FINALIZE_INCOMPLETE_GUARD,
  type FinalizationBlockerKind,
} from "./finalization-next-step.ts";
import { isCommonGitDirectory } from "./git-location.ts";
import { loopLeasePath } from "./loop-lease-core.ts";
import {
  redactArgv,
  redactSecrets,
  URL_CREDENTIALS_PATTERN,
} from "./redact.ts";
import { RUN_ID_PATTERN } from "./run-id.ts";

// ---------------------------------------------------------------------------
// The local refusal log
//
// A guard that refuses writes nothing, so nothing counted how often each one
// fired. The CLI's top-level handler, after it has reported a refusal, hands
// the error here, and one line naming the command, the guard's stable ID, the
// time, the run, and repository-relative paths is appended to
// `<common Git directory>/simple-changes/refusals.jsonl`. No message text,
// file contents, environment values, or credentials are recorded. The file
// is outside every strictly validated state file and nothing but
// `report refusals` reads it. It is written only where that state directory
// already exists, so a repository that holds no Simple Changes state is left
// without any. Logging is best effort: every failure is swallowed by the
// caller, and the refusal it would have recorded was already written and
// keeps its exit code.
//
// Concurrency: each entry is one `write` of one line under 4 KiB to a file
// opened with O_APPEND, so lines from concurrent writers never interleave.
// Once the file reaches ROTATE_BYTES, the next writer renames it to
// `refusals.1.jsonl`, replacing the generation before it, under a lock
// directory that only rotation takes. A writer that opened the file just before the rename
// appends to the renamed generation, so no entry is lost or cut, and no
// writer ever waits.

/** The current generation of the log, inside the state directory. */
export const REFUSAL_LOG_FILE = "refusals.jsonl";
/** The generation before it, replaced at each rotation. */
export const REFUSAL_LOG_PREVIOUS_FILE = "refusals.1.jsonl";
const ROTATION_LOCK = "refusals.rotate.lock";
const STATE_DIRECTORY = "simple-changes";

/** The current generation is rotated once it reaches this size. */
export const REFUSAL_LOG_ROTATE_BYTES = 512 * 1024;
/**
 * A current generation this large, which only a rotation that keeps failing
 * leaves behind, takes no more entries, so the two files stay near 1 MiB.
 */
export const REFUSAL_LOG_MAX_BYTES = 1024 * 1024;
// Linux keeps one write of this size to an O_APPEND file in one piece.
const MAX_LINE_BYTES = 4096;
// A rotation takes one rename; a lock older than this was left by a crash.
const STALE_ROTATION_LOCK_MS = 10_000;
// `report refusals` reads at most this much of either generation.
const MAX_READ_BYTES = 4 * 1024 * 1024;

const MAX_PATHS = 8;
const MAX_PATH_LENGTH = 256;
const MAX_TEXT_LENGTH = 128;
const COMMAND_WORD = /^[a-z][a-z-]{0,39}$/u;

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

/** The round-cap decision gate's reason codes (`proposal record-decision`). */
const CAP_DECISION_GUARDS = [
  "authoring-repair",
  "authors-not-recorded",
  "blocking-open",
  "cap-decision-ask",
  "cap-decisions-unreadable",
  "coverage-incomplete",
  "decider-identity-missing",
  "decider-is-author",
  "decider-is-controller",
  "decider-unresolved",
  "decision-conflict",
  "independence-unproven",
  "redesign-already-chosen",
  "round-cap-not-reached",
  "round-superseded",
  "stale-head",
  "stale-round",
] as const;

/** Agent-instance independence of reviewed receipts. */
const RECEIPT_INSTANCE_GUARDS = [
  "approver-is-reviewer",
  "independence-unproven",
  "reviewer-not-independent",
] as const;

/** Review-ledger writes: attestation completion and replay records. */
const LEDGER_GUARDS = [
  "identity-completion-conflict",
  "identity-completion-unanchored",
  "identity-completion-unmatched",
  "ledger-cycle",
  "replay-correction-drops-source",
  "replay-cycle",
] as const;

/** Guards the refusal site names explicitly. */
const RUNTIME_GUARDS = [
  FINALIZE_INCOMPLETE_GUARD,
  "git-answer-lost",
  "state-lock-busy",
  "state-lock-wait-ended",
] as const;

const FINALIZATION_GUARDS: readonly FinalizationBlockerKind[] = [
  ...FINALIZATION_BLOCKER_PATTERNS.map(([kind]) => kind),
  "cleanup-error",
];

/**
 * Every named guard ID, each documented with the rule it counts in
 * `references/setup-and-policy.md`. A refusal whose message starts with one
 * of these and `: ` counts under it; any other refusal counts under its
 * site (`site:<module>.<function>`), as `refusalGuard` describes.
 */
export const NAMED_GUARDS: ReadonlySet<string> = new Set([
  ...CAP_DECISION_GUARDS,
  ...RECEIPT_INSTANCE_GUARDS,
  ...LEDGER_GUARDS,
  ...RUNTIME_GUARDS,
  ...FINALIZATION_GUARDS,
]);

const MESSAGE_CODE = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)+): /u;
const SCRIPTS_DIRECTORY = resolve(
  dirname(fileURLToPath(import.meta.url)),
  ".."
);
const ERRORS_MODULE = join(SCRIPTS_DIRECTORY, "lib", "errors.ts");
const FRAME = /^\s*at (?:(.+?) \((.+)\)|(.+))$/u;
const FRAME_POSITION = /:(\d+)(?::\d+)?$/u;
const FUNCTION_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/u;
const LEADING_ASYNC = /^async /u;
const TYPESCRIPT_EXTENSION = /\.ts$/u;
const LIBRARY_PREFIX = /^lib\//u;

interface StackFrame {
  file: string;
  line: string;
  name: string | null;
}

const stackFrames = (stack: string): StackFrame[] =>
  stack.split("\n").flatMap((line) => {
    const match = FRAME.exec(line);
    if (!match) {
      return [];
    }
    const location = match[2] ?? match[3] ?? "";
    const name = (match[1] ?? "").replace(LEADING_ASYNC, "");
    return [
      {
        file: location.replace(FRAME_POSITION, ""),
        line: FRAME_POSITION.exec(location)?.[1] ?? "0",
        name: FUNCTION_NAME.test(name) ? name : null,
      },
    ];
  });

/**
 * The refusal site's ID: the module that built the error, under
 * `scripts/`, without `lib/` or `.ts`, then `.` and the function that built
 * it (`site:loop-lease-core.requireLease`), or, when the stack names none,
 * as for an async function after its first await, `:` and the line
 * (`site:simple-changes:5231`). A function's ID holds while the function
 * keeps its name; a line's holds only within one version, which every entry
 * records.
 */
const siteGuard = (stack: string | undefined): string | null => {
  const frames = stackFrames(stack ?? "").filter(
    ({ file }) =>
      file.startsWith(`${SCRIPTS_DIRECTORY}${sep}`) &&
      TYPESCRIPT_EXTENSION.test(file) &&
      file !== ERRORS_MODULE
  );
  const [site] = frames;
  if (!site) {
    return null;
  }
  const module = relative(SCRIPTS_DIRECTORY, site.file)
    .split(sep)
    .join("/")
    .replace(TYPESCRIPT_EXTENSION, "")
    .replace(LIBRARY_PREFIX, "");
  return site.name === null
    ? `site:${module}:${site.line}`
    : `site:${module}.${site.name}`;
};

/** A refusal's guard ID and, for an unfinished finalization, its blockers. */
export interface RefusalGuard {
  blockers: string[];
  guard: string;
}

/**
 * Which guard refused: the ID the refusal site named; else the named guard
 * its message starts with, as `<id>: `; else its site; else
 * `unclassified`. Never reads more of the message than that prefix.
 */
export const refusalGuard = (error: SimpleChangesError): RefusalGuard => {
  const code = MESSAGE_CODE.exec(error.message)?.[1];
  const guard =
    error.guard ??
    (code !== undefined && NAMED_GUARDS.has(code) ? code : null) ??
    siteGuard(error.stack) ??
    "unclassified";
  return { blockers: [...error.blockers], guard };
};

// ---------------------------------------------------------------------------
// Where the log lives

/** The checkout a command ran in, found from the filesystem alone. */
export interface RefusalLogLocation {
  /** The checkout's root, which recorded paths are relative to; null when bare. */
  checkout: string | null;
  commonGitDirectory: string;
  /** The primary checkout, whose `.simple-changes.json` is the policy; null when bare. */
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
// `gitDirectory`; a linked worktree's primary checkout is the one whose
// `.git` directory is the common directory.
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
  } else if (basename(common) === ".git") {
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

/** The log's current generation for a repository. */
export const refusalLogPath = (commonGitDirectory: string): string =>
  join(commonGitDirectory, STATE_DIRECTORY, REFUSAL_LOG_FILE);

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
 * or not JSON could hold the opt-out, so it turns logging off. Personal
 * preferences and a run-only request never decide it.
 */
export const refusalLogSetting = (
  primaryCheckout: string | null
): RefusalLogSetting => {
  if (primaryCheckout === null) {
    return { enabled: true, reason: "no primary checkout holds a policy" };
  }
  const path = join(primaryCheckout, ".simple-changes.json");
  const entry = lstatOrNull(path);
  if (entry === null) {
    return { enabled: true, reason: "no repository policy" };
  }
  const unknown: RefusalLogSetting = {
    enabled: false,
    reason: ".simple-changes.json cannot be read, so its refusalLog is unknown",
  };
  if (!entry.isFile()) {
    return unknown;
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
 * The command as recorded: its first word, and for a command with
 * subcommands, the subcommand, each only when it is a plain lowercase word.
 */
export const refusalCommand = (
  command: string,
  subcommand: string | undefined
): string => {
  if (!COMMAND_WORD.test(command)) {
    return "unknown";
  }
  return subcommand !== undefined && COMMAND_WORD.test(subcommand)
    ? `${command} ${subcommand}`
    : command;
};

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
    return typeof runId === "string" && RUN_ID_PATTERN.test(runId)
      ? runId
      : null;
  } catch {
    return null;
  }
};

/** What the CLI hands over after it has reported a refusal. */
export interface RefusalInput {
  command: string;
  error: SimpleChangesError;
  now?: Date;
  /** Paths the command was asked to act on; only repository-relative forms are kept. */
  paths: readonly string[];
  /** The directory the command acted on: `--repo`, or the working directory. */
  repository: string;
  /** `--run-id`, when given; otherwise the active loop's run is recorded. */
  runId: string | null;
  version: string;
}

export type RefusalRecordOutcome =
  | "disabled"
  | "full"
  | "no-repository"
  | "no-state-directory"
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

const removeLock = (lock: string): void => {
  try {
    rmdirSync(lock);
  } catch {
    // Another writer removed it, or the next writer will.
  }
};

/**
 * Renames a current generation of at least ROTATE_BYTES over the previous
 * one. Only the writer that creates the lock directory rotates; the others
 * go on appending, and a lock left by a crash is removed for the next one.
 */
const rotate = (stateDirectory: string): void => {
  const lock = join(stateDirectory, ROTATION_LOCK);
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch {
    const held = lstatOrNull(lock);
    if (held && Date.now() - held.mtimeMs > STALE_ROTATION_LOCK_MS) {
      removeLock(lock);
    }
    return;
  }
  try {
    const current = join(stateDirectory, REFUSAL_LOG_FILE);
    const entry = lstatOrNull(current);
    if (entry?.isFile() && entry.size >= REFUSAL_LOG_ROTATE_BYTES) {
      renameSync(current, join(stateDirectory, REFUSAL_LOG_PREVIOUS_FILE));
    }
  } finally {
    removeLock(lock);
  }
};

const appendLine = (
  path: string,
  line: Buffer
): "full" | "recorded" | "unsafe-destination" => {
  const existing = lstatOrNull(path);
  if (existing && !existing.isFile()) {
    return "unsafe-destination";
  }
  if (existing && existing.size >= REFUSAL_LOG_MAX_BYTES) {
    return "full";
  }
  const descriptor = openSync(
    path,
    // biome-ignore lint/suspicious/noBitwiseOperators: open(2) flags.
    constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NOFOLLOW,
    0o600
  );
  try {
    const opened = fstatSync(descriptor);
    // A second link would carry the entry to another file.
    if (!opened.isFile() || opened.nlink !== 1) {
      return "unsafe-destination";
    }
    writeSync(descriptor, line);
    return "recorded";
  } finally {
    closeSync(descriptor);
  }
};

/**
 * Appends one entry for a refusal the CLI already reported. Throws only on
 * an unexpected filesystem failure, which the caller swallows.
 */
export const recordRefusal = (input: RefusalInput): RefusalRecordOutcome => {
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
  const { blockers, guard } = refusalGuard(input.error);
  const runId = input.runId ?? activeRunId(location.commonGitDirectory);
  const line = serialized({
    at: (input.now ?? new Date()).toISOString(),
    ...(blockers.length > 0
      ? { blockers: blockers.map((kind) => bounded(kind, 64)) }
      : {}),
    command: bounded(input.command, 64),
    exitCode: input.error.exitCode,
    guard: bounded(guard),
    paths: repositoryPaths(location.checkout, input.paths).map((relativePath) =>
      bounded(relativePath, MAX_PATH_LENGTH)
    ),
    runId: runId !== null && RUN_ID_PATTERN.test(runId) ? bounded(runId) : null,
    schemaVersion: 1,
    version: bounded(input.version, 32),
  });
  if (line === null) {
    return "full";
  }
  const path = join(stateDirectory, REFUSAL_LOG_FILE);
  if ((lstatOrNull(path)?.size ?? 0) >= REFUSAL_LOG_ROTATE_BYTES) {
    rotate(stateDirectory);
  }
  return appendLine(path, line);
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

// A generation's text, or its last MAX_READ_BYTES from a whole line on.
const generationText = (path: string): string | null => {
  const entry = lstatOrNull(path);
  if (!entry?.isFile()) {
    return null;
  }
  if (entry.size <= MAX_READ_BYTES) {
    return readFileSync(path, "utf8");
  }
  const descriptor = openSync(path, constants.O_RDONLY);
  try {
    const buffer = Buffer.alloc(MAX_READ_BYTES);
    const read = readSync(
      descriptor,
      buffer,
      0,
      MAX_READ_BYTES,
      entry.size - MAX_READ_BYTES
    );
    const text = buffer.subarray(0, read).toString("utf8");
    return text.slice(text.indexOf("\n") + 1);
  } finally {
    closeSync(descriptor);
  }
};

/** Every entry both generations hold, oldest first. */
export interface RefusalLogContents {
  entries: RefusalEntry[];
  /** Lines that are not a valid entry: cut, foreign, or from a newer schema. */
  skipped: number;
}

/** Reads both generations; a line that is not a valid entry is skipped. */
export const readRefusalLog = (
  commonGitDirectory: string
): RefusalLogContents => {
  const directory = join(commonGitDirectory, STATE_DIRECTORY);
  const entries: RefusalEntry[] = [];
  let skipped = 0;
  for (const name of [REFUSAL_LOG_PREVIOUS_FILE, REFUSAL_LOG_FILE]) {
    const text = generationText(join(directory, name));
    for (const line of text?.split("\n") ?? []) {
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
  return { entries, skipped };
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
  guards: Array<RefusalCount & { guard: string }>;
  lastAt: string | null;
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
  const { entries, skipped } = contents;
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
    guards: counted(entries, (entry) => [entry.guard]).map(
      ({ key, ...count }) => ({ guard: key, ...count })
    ),
    lastAt: times.at(-1) ?? null,
    log: refusalLogPath(location.commonGitDirectory),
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
    `Log: ${report.log}`,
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
