import { randomUUID } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spawnSync } from "bun";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import {
  completeConfigListing,
  completeLine,
  completeObjectId,
  LostGitAnswerError,
  remoteIsConfigured,
} from "./git-complete.ts";
import {
  ensureStateDirectory,
  ensureStateDirectoryOf,
} from "./git-location.ts";
import {
  currentHarnessSession,
  forgetControllerSession,
  recordControllerSession,
  requireHarnessSession,
} from "./harness-session.ts";
import { sha256, sha256Json } from "./hash.ts";
import {
  assertExactBranch,
  captureInventory,
  isLossyName,
  locateRepository,
} from "./inventory.ts";
import { reportLockAt, reportLockHolder } from "./lock-diagnostics.ts";
import { assertNoSymlinkAncestors } from "./path-safety.ts";
import { runGit } from "./process.ts";
import {
  type GitLabRemoteIdentity,
  gitLabIdentityFromRemoteUrl,
  UNSUPPORTED_GITLAB_REMOTE,
} from "./remote-inventory.ts";
import { RUN_ID_PATTERN } from "./run-id.ts";
import { validateSchema } from "./schema.ts";
import type {
  LoopControllerBinding,
  LoopControllerLifecycle,
  LoopControllerSession,
  LoopLease,
  LoopOverride,
  LoopOwnerProcess,
  LoopWorktreeDisposition,
  LoopWorktreeLease,
  LoopWorktreeRetirement,
  RepositoryInventory,
  WorktreeClaim,
  WorktreeCoordinationDocument,
  WorktreeInventory,
} from "./types.ts";
import { readCoordinationDocumentFromCommonDirectory } from "./worktree-coordination.ts";

const STATE_DIRECTORY = "simple-changes";

const STATE_FILENAME = "active-loop.json";

const LOCK_DIRECTORY = "active-loop.lock";

const LOCK_OWNER_FILENAME = "owner.json";

const RECOVERY_HISTORY_DIRECTORY = "history";

const REMOTE_BRANCH_ANCESTRY_DIRECTORY = "remote-branch-ancestry";

const REMOTE_BRANCH_SUPERSESSION_DIRECTORY = "remote-branch-supersession";

const REMOTE_BRANCH_OPEN_TARGETS_DIRECTORY = "remote-branch-open-targets";

const REMOTE_BRANCH_EXTERNAL_DELETIONS_DIRECTORY =
  "remote-branch-external-deletions";

// One immutable record per receipt digest, like external deletions: open
// merge requests that lost a branch. Older runtimes never open it.
const REMOTE_BRANCH_ORPHANED_PROPOSALS_DIRECTORY =
  "remote-branch-orphaned-proposals";

const PRESERVED_SOURCE_OVERRIDE_DIRECTORY = "preserved-source-override";

// Its own sidecar, so an older runtime's strict override reader never sees a
// handoff and an outcome carrying one fails closed there.
const PRESERVED_SOURCE_HANDOFF_DIRECTORY = "preserved-source-handoff";

// One immutable record per recorded outcome digest, outside that digest, so
// older runtimes, which never open it, still read the lease and the override
// and handoff sidecars exactly.
const PRESERVED_SOURCE_INSTANCES_DIRECTORY = "preserved-source-instances";

const CHANGELOG_AUTHOR_DIRECTORY = "changelog-author";

const HELD_UNITS_DIRECTORY = "held-units";

const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;

const PERMISSION_DENIED_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

const SCP_REMOTE_URL_PATTERN = /^[^@/\s]+@([^:/\s]+):(.+)$/u;

const REMOTE_PROJECT_PATH_PATTERN = /^\/+|\.git\/?$/gu;

const REMOTE_RECONCILIATION_MODES = new Set<LoopLease["mode"]>([
  "integrate",
  "ship",
  "reconcile",
  "resume",
]);

const MISSING_OPENING_REMOTE_INVENTORY_BLOCKER =
  "Cannot end a legacy GitLab loop without its opening remote inventory; only approved post-cleanup recovery may close it. Next: run `simple-changes loop recover-post-cleanup` when cleanup is already complete, or `simple-changes loop close-equivalent` when the work is already contained in the target.";

const MISSING_REMOTE_RECONCILIATION_BLOCKER =
  "Cannot end a GitLab integration loop before recording a complete remote-branch reconciliation receipt.";

const permissionDeniedLoopStateError = (
  lockPath: string,
  error: unknown
): SimpleChangesError | null => {
  const { code } = error as NodeJS.ErrnoException;
  if (!(code && PERMISSION_DENIED_CODES.has(code))) {
    return null;
  }
  return SimpleChangesError.withCause(
    `Simple Changes could not write local controller state at ${lockPath} because the harness or filesystem denied permission (${code}). This is not lock contention: do not pause other authors or recover/delete controller state. Fix the exact local permission and retry.`,
    EXIT_CODES.unsafe,
    error,
    { guard: "state-permission-denied" }
  );
};

const stateDirectory = (commonGitDirectory: string): string =>
  resolve(commonGitDirectory, STATE_DIRECTORY);

const recoveryHistoryDirectory = (
  commonGitDirectory: string,
  runId: string
): string =>
  assertNoSymlinkAncestors(
    commonGitDirectory,
    join(STATE_DIRECTORY, RECOVERY_HISTORY_DIRECTORY, requiredRunId(runId))
  );

const recoveryHistoryPath = (
  commonGitDirectory: string,
  runId: string,
  event: "intent" | "completed"
): string =>
  resolve(recoveryHistoryDirectory(commonGitDirectory, runId), `${event}.json`);

const readImmutableRecoveryEvent = <T extends object>(path: string): T => {
  let descriptor: number;
  let initial: BigIntStats;
  try {
    // O_NOFOLLOW is unavailable on Windows. Require an ordinary file and
    // a usable identity before opening, then verify the descriptor before reading.
    initial = lstatSync(path, { bigint: true });
    if (!initial.isFile() || initial.ino === 0n) {
      throw new Error("Missing regular audit file identity");
    }
    const flags =
      // biome-ignore lint/suspicious/noBitwiseOperators: POSIX open flags are a bitmask.
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    descriptor = openSync(path, flags);
  } catch (error) {
    throw SimpleChangesError.withCause(
      `Recovery audit event must be an existing regular file, not a link or special file: ${path}`,
      EXIT_CODES.unsafe,
      error,
      { guard: "audit-event-not-regular" }
    );
  }
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== initial.dev ||
      opened.ino !== initial.ino
    ) {
      throw new SimpleChangesError(
        `Recovery audit event must be a regular file: ${path}`,
        EXIT_CODES.unsafe,
        { guard: "audit-event-not-regular" }
      );
    }
    return JSON.parse(readFileSync(descriptor, "utf8")) as T;
  } finally {
    closeSync(descriptor);
  }
};

const writeImmutableRecoveryEvent = <T extends object>(
  path: string,
  value: T
): T => {
  if (existsSync(path)) {
    return readImmutableRecoveryEvent<T>(path);
  }
  ensureStateDirectoryOf(dirname(path));
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  renameSync(temporaryPath, path);
  return value;
};

export const loopLeasePath = (commonGitDirectory: string): string =>
  resolve(stateDirectory(commonGitDirectory), STATE_FILENAME);

export const loopLockPath = (commonGitDirectory: string): string =>
  resolve(stateDirectory(commonGitDirectory), LOCK_DIRECTORY);

const loopLockOwnerPath = (commonGitDirectory: string): string =>
  resolve(loopLockPath(commonGitDirectory), LOCK_OWNER_FILENAME);

export interface LoopLockOwner {
  childProcessId?: number;
  childStarting?: boolean;
  createdAt: string;
  hostname: string;
  operation: string;
  pid: number;
  processGroupId?: number;
  token: string;
}

const readLockOwner = (commonGitDirectory: string): LoopLockOwner | null => {
  const path = loopLockOwnerPath(commonGitDirectory);
  if (!existsSync(path)) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      readFileSync(path, "utf8")
    ) as Partial<LoopLockOwner>;
    if (
      typeof parsed.createdAt === "string" &&
      typeof parsed.hostname === "string" &&
      typeof parsed.operation === "string" &&
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      (parsed.childProcessId === undefined ||
        (typeof parsed.childProcessId === "number" &&
          Number.isInteger(parsed.childProcessId) &&
          parsed.childProcessId > 0)) &&
      (parsed.childStarting === undefined ||
        typeof parsed.childStarting === "boolean") &&
      (parsed.processGroupId === undefined ||
        (typeof parsed.processGroupId === "number" &&
          Number.isInteger(parsed.processGroupId) &&
          parsed.processGroupId > 0)) &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return parsed as LoopLockOwner;
    }
  } catch {
    return null;
  }
  return null;
};

interface StateLock {
  release: () => void;
  retain: () => void;
  update: (updates: Partial<LoopLockOwner>) => LoopLockOwner;
}

const writeLockOwner = (
  commonGitDirectory: string,
  owner: LoopLockOwner,
  exclusive: boolean
): void => {
  const ownerPath = loopLockOwnerPath(commonGitDirectory);
  if (exclusive) {
    writeFileSync(ownerPath, `${JSON.stringify(owner, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    return;
  }
  const temporaryPath = resolve(
    loopLockPath(commonGitDirectory),
    `${LOCK_OWNER_FILENAME}.${process.pid}.${randomUUID()}.tmp`
  );
  writeFileSync(temporaryPath, `${JSON.stringify(owner, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  renameSync(temporaryPath, ownerPath);
};

// A stale-looking PID is diagnostic only. It cannot identify a successor,
// prove earlier children exited or authorize moving either lock.
const lockGuidance = (directory: string, owner: LoopLockOwner | null) => {
  if (!owner) {
    return "Ownership metadata is missing or invalid. Preserve the locks and inspect the original session.";
  }
  if (owner.hostname !== hostname()) {
    return "Another host is recorded. Check the original host before retrying.";
  }
  if (processIsAlive(owner.pid)) {
    return `Local PID ${owner.pid} may still be active. Wait for it to finish or use --wait-lock on supported metadata writes.`;
  }
  if (owner.childStarting || owner.childProcessId || owner.processGroupId) {
    return "The owner PID is absent but child work may remain. Inspect the original operation and preserve both locks.";
  }
  try {
    if (
      lstatSync(join(directory, "worktree-coordination.lock"), {
        throwIfNoEntry: false,
      })
    ) {
      return `The local owner PID is absent and a coordination lock also exists. Preserve both locks. Coordination: ${reportLockAt(join(directory, "worktree-coordination.lock"))} Ask the original controller to inspect both owners and child processes. A different session cannot recover them by claiming its identity. If the original controller is unavailable, inspect loop status --json and report blocked recovery to the owner; do not repeatedly retry stale-lease recovery or remove either lock by hand.`;
    }
  } catch {
    return "Cannot inspect the coordination lock. Check local permissions before retrying.";
  }
  return "Local PID absent. Only the original authorized owner may use loop recover after checking for surviving children.";
};

const acquireStateLock = (
  commonGitDirectory: string,
  operationName: string
): StateLock => {
  const directory = stateDirectory(commonGitDirectory);
  const lockPath = loopLockPath(commonGitDirectory);
  ensureStateDirectory(commonGitDirectory, directory);
  try {
    mkdirSync(lockPath, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const owner = readLockOwner(commonGitDirectory);
      throw SimpleChangesError.withCause(
        `Active-loop state is busy at the repository lock. ${reportLockHolder(owner)} ${lockGuidance(directory, owner)}`,
        EXIT_CODES.unsafe,
        error,
        { guard: "state-lock-busy" }
      );
    }
    const permissionError = permissionDeniedLoopStateError(lockPath, error);
    if (permissionError) {
      throw permissionError;
    }
    throw error;
  }
  let owner: LoopLockOwner = {
    createdAt: new Date().toISOString(),
    hostname: hostname(),
    operation: operationName,
    pid: process.pid,
    token: randomUUID(),
  };
  let retained = false;
  try {
    writeLockOwner(commonGitDirectory, owner, true);
  } catch (error) {
    rmSync(lockPath, { force: true, recursive: true });
    const permissionError = permissionDeniedLoopStateError(lockPath, error);
    if (permissionError) {
      throw permissionError;
    }
    throw error;
  }
  return {
    release: () => {
      if (retained) {
        return;
      }
      const currentOwner = readLockOwner(commonGitDirectory);
      if (currentOwner?.token === owner.token) {
        rmSync(lockPath, { force: true, recursive: true });
      }
    },
    retain: () => {
      const currentOwner = readLockOwner(commonGitDirectory);
      if (currentOwner?.token !== owner.token) {
        throw new SimpleChangesError(
          "Active-loop lock ownership changed before it could be retained.",
          EXIT_CODES.unsafe,
          { guard: "state-lock-ownership-changed" }
        );
      }
      retained = true;
    },
    update: (updates) => {
      const currentOwner = readLockOwner(commonGitDirectory);
      if (currentOwner?.token !== owner.token) {
        throw new SimpleChangesError(
          "Active-loop lock ownership changed during the guarded operation.",
          EXIT_CODES.unsafe,
          { guard: "state-lock-ownership-changed" }
        );
      }
      owner = { ...owner, ...updates };
      writeLockOwner(commonGitDirectory, owner, false);
      return owner;
    },
  };
};

const withStateLock = <T>(
  commonGitDirectory: string,
  operationName: string,
  operation: () => T
): T => {
  const lock = acquireStateLock(commonGitDirectory, operationName);
  try {
    return operation();
  } finally {
    lock.release();
  }
};

// Standalone maintenance shares this short lock without acquiring a controller
// lease, so its inventory cannot race a registration or integration mutation.
export { withStateLock as withLoopStateLock };

// Only another holder's lock is waited out: a permission or filesystem
// failure is reported at once, never retried.
const isStateLockBusy = (error: unknown): boolean =>
  error instanceof SimpleChangesError &&
  (error.cause as NodeJS.ErrnoException | undefined)?.code === "EEXIST";

/**
 * `withLoopStateLock` for a short operation that should wait out another
 * holder, such as a controller's `loop exec`, instead of failing at once: it
 * polls every `intervalMs` and reports the busy lock as `withLoopStateLock`
 * does only once `waitMs` has passed. `onWait` runs once, when the first
 * attempt finds the lock busy. The operation itself runs synchronously
 * under the lock, so it must re-read any state it decides on.
 */
export const withLoopStateLockWaiting = <T>(
  commonGitDirectory: string,
  operationName: string,
  operation: () => T,
  options: { intervalMs: number; onWait?: () => void; waitMs: number }
): Promise<T> => {
  const deadline = Date.now() + options.waitMs;
  let waiting = false;
  // Polls by recursion, as process-group waits do, one attempt at a time.
  const attempt = async (): Promise<T> => {
    let lock: StateLock;
    try {
      lock = acquireStateLock(commonGitDirectory, operationName);
    } catch (error) {
      const remaining = deadline - Date.now();
      if (!isStateLockBusy(error) || remaining <= 0) {
        throw error;
      }
      if (!waiting) {
        waiting = true;
        options.onWait?.();
      }
      await delay(Math.min(options.intervalMs, remaining));
      return attempt();
    }
    try {
      return operation();
    } finally {
      lock.release();
    }
  };
  return attempt();
};

/** `--wait-lock`: how long a metadata writer may wait for the loop lock. */
export interface LoopLockWait {
  /** Base poll interval; each poll adds up to as much again at random. */
  intervalMs?: number;
  timeoutMs: number;
}

/** `--wait-lock` without `--timeout-ms` waits this long. */
export const LOOP_LOCK_WAIT_DEFAULT_MS = 60_000;

/** The longest `--timeout-ms` a metadata writer accepts. */
export const LOOP_LOCK_WAIT_MAX_MS = 600_000;

const LOOP_LOCK_WAIT_POLL_MS = 100;

/**
 * Why a bounded wait ended without the lock: the timeout passed, the owner's
 * process is gone on this host (only `loop recover` may clear its lock), this
 * command runs inside the owner's own process tree, so the owner cannot
 * finish first, or this host's process list could not be read while the
 * owner runs a child this command may be part of.
 */
export type LoopLockWaitOutcome =
  | "timed-out"
  | "owner-not-running"
  | "caller-inside-owner"
  | "caller-ancestry-unknown";

/** The lock owner as a bounded wait reports it, without its token. */
export type LoopLockOwnerSummary = Omit<LoopLockOwner, "token">;

export interface LoopLockWaitReport {
  /** Always false: the operation never ran, so nothing was written. */
  executed: false;
  /** The operation that waited, such as `author attest`. */
  operation: string;
  outcome: LoopLockWaitOutcome;
  /** The holder when the wait ended; null when its metadata was unreadable. */
  owner: LoopLockOwnerSummary | null;
  timeoutMs: number;
  waitedMs: number;
}

/** The existing lock-busy exit, with the structured report of the wait. */
export class LoopLockWaitError extends SimpleChangesError {
  readonly lockWait: LoopLockWaitReport;

  constructor(message: string, report: LoopLockWaitReport, cause: unknown) {
    super(message, EXIT_CODES.unsafe, {
      cause,
      guard: "state-lock-wait-ended",
    });
    this.name = "LoopLockWaitError";
    this.lockWait = report;
  }
}

// A synchronous pause: the ledger and metadata writers are synchronous, and
// nothing else runs in their process while they wait.
const sleepSync = (milliseconds: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

interface CallerProcessTree {
  ancestors: Set<number>;
  /** False when the process list could not be read. */
  known: boolean;
  processGroupId: number | null;
}

let callerProcessTreeCache: CallerProcessTree | undefined;

const PROCESS_LIST_FIELDS = /\s+/u;

// `ps -A -o pid=,ppid=,pgid=`: each process's parent, and this process's
// group.
const processParents = (
  listing: string
): { parents: Map<number, number>; processGroupId: number | null } => {
  const parents = new Map<number, number>();
  let processGroupId: number | null = null;
  for (const line of listing.split("\n")) {
    const [pid, ppid, pgid] = line
      .trim()
      .split(PROCESS_LIST_FIELDS)
      .map(Number) as [number, number, number];
    if (Number.isSafeInteger(pid) && Number.isSafeInteger(ppid)) {
      parents.set(pid, ppid);
      if (pid === process.pid && Number.isSafeInteger(pgid)) {
        processGroupId = pgid;
      }
    }
  }
  return { parents, processGroupId };
};

// The process list, or null when it cannot be read. Tests make it
// unavailable to cover a host without `ps`.
const readProcessList = (): string | null => {
  if (
    process.platform === "win32" ||
    (process.env.NODE_ENV === "test" &&
      process.env.SIMPLE_CHANGES_TEST_PROCESS_LIST === "unavailable")
  ) {
    return null;
  }
  try {
    const listed = spawnSync(["ps", "-A", "-o", "pid=,ppid=,pgid="], {
      stderr: "ignore",
      stdout: "pipe",
      timeout: 5000,
    });
    return listed.exitCode === 0 ? listed.stdout.toString() : null;
  } catch {
    return null;
  }
};

// This process and every ancestor, read once from `ps`. When `ps` cannot be
// read, only this process and its parent are known, and `known` is false.
const callerProcessTree = (): CallerProcessTree => {
  if (callerProcessTreeCache) {
    return callerProcessTreeCache;
  }
  const ancestors = new Set([process.pid, process.ppid]);
  const listing = readProcessList();
  const { parents, processGroupId } = processParents(listing ?? "");
  let current = parents.get(process.ppid);
  while (current !== undefined && current > 0 && !ancestors.has(current)) {
    ancestors.add(current);
    current = parents.get(current);
  }
  callerProcessTreeCache = {
    ancestors,
    known: listing !== null,
    processGroupId,
  };
  return callerProcessTreeCache;
};

// Whether this command runs inside the owner: true, false, or null when the
// process list could not be read and nothing known proves it.
const callerRunsInsideOwner = (owner: LoopLockOwner): boolean | null => {
  if (owner.hostname !== hostname()) {
    return false;
  }
  const tree = callerProcessTree();
  if (
    tree.ancestors.has(owner.pid) ||
    (owner.childProcessId !== undefined &&
      tree.ancestors.has(owner.childProcessId)) ||
    (owner.processGroupId !== undefined &&
      tree.processGroupId === owner.processGroupId)
  ) {
    return true;
  }
  return tree.known ? false : null;
};

// Only an owner running a child command, as `loop exec` does, can have this
// command inside it without being its direct parent.
const ownerRunsChild = (owner: LoopLockOwner): boolean =>
  owner.childStarting === true ||
  owner.childProcessId !== undefined ||
  owner.processGroupId !== undefined;

const lockOwnerSummary = (
  owner: LoopLockOwner | null
): LoopLockOwnerSummary | null => {
  if (!owner) {
    return null;
  }
  const { token: _token, ...summary } = owner;
  return summary;
};

const LOCK_WAIT_ENDINGS: Record<
  LoopLockWaitOutcome,
  (owner: LoopLockOwner | null, waited: string) => string
> = {
  "caller-ancestry-unknown": (owner, waited) =>
    `This host's process list could not be read, so it is unknown whether this command runs inside ${owner?.operation ?? "the owner"}, which runs a child command; it does not wait on it, and ${waited}. Run it after that operation returns.`,
  "caller-inside-owner": (owner, waited) =>
    `This command runs inside ${owner?.operation ?? "the owner"} itself, so waiting cannot end before it does; ${waited}. Run it after that operation returns.`,
  "owner-not-running": (owner, waited) =>
    `Its owner PID ${owner?.pid ?? "unknown"} is not running on this host, so waiting cannot free it; ${waited}. A wait never recovers a lock: follow the stale-lock rules of loop recover.`,
  "timed-out": (_owner, waited) =>
    `${waited}. Recheck the recorded holder and retry only after its operation finishes. Do not extend waits indefinitely while ownership remains unresolved.`,
};

const loopLockWaitError = (
  busy: unknown,
  outcome: LoopLockWaitOutcome,
  owner: LoopLockOwner | null,
  operationName: string,
  wait: LoopLockWait,
  waitedMs: number
): LoopLockWaitError => {
  const waited = `${operationName} waited ${waitedMs}ms of its ${wait.timeoutMs}ms bound, did not run, and wrote nothing`;
  return new LoopLockWaitError(
    `${(busy as Error).message} ${LOCK_WAIT_ENDINGS[outcome](owner, waited)}`,
    {
      executed: false,
      operation: operationName,
      outcome,
      owner: lockOwnerSummary(owner),
      timeoutMs: wait.timeoutMs,
      waitedMs,
    },
    busy
  );
};

// Why a bounded wait must end now, or null to keep waiting. A missing owner
// file may be one another holder is still writing, so only a readable owner
// ends the wait early.
const lockWaitEnding = (
  commonGitDirectory: string,
  owner: LoopLockOwner | null,
  wait: LoopLockWait,
  waitedMs: number
): LoopLockWaitOutcome | null => {
  const inside = owner ? callerRunsInsideOwner(owner) : false;
  if (inside === true) {
    return "caller-inside-owner";
  }
  if (inside === null && owner && ownerRunsChild(owner)) {
    return "caller-ancestry-unknown";
  }
  if (
    owner &&
    owner.hostname === hostname() &&
    !processIsAlive(owner.pid) &&
    // An owner that released its lock and exited after it was read is not
    // stale: only a lock still holding the dead owner's token is.
    readLockOwner(commonGitDirectory)?.token === owner.token
  ) {
    return "owner-not-running";
  }
  return waitedMs >= wait.timeoutMs ? "timed-out" : null;
};

/**
 * `withLoopStateLock` with an optional bounded wait (`--wait-lock`). Without
 * `wait` it is exactly `withLoopStateLock`. With it, a lock another live
 * holder owns is polled until it frees or `timeoutMs` passes; the wait never
 * breaks, steals, takes over, or recovers the lock. It stops at once when the
 * owner's process is gone on this host, when this command runs inside the
 * owner, and, without a readable process list, when the owner runs a child
 * this command may be part of. No acquisition starts after the bound. Only
 * a failed acquisition is retried: once the lock is held the operation runs
 * exactly once, and an error from it is never retried.
 */
export const withLoopStateLockBounded = <T>(
  commonGitDirectory: string,
  operationName: string,
  operation: () => T,
  wait?: LoopLockWait
): T => {
  if (!wait) {
    return withStateLock(commonGitDirectory, operationName, operation);
  }
  const startedAt = Date.now();
  const intervalMs = wait.intervalMs ?? LOOP_LOCK_WAIT_POLL_MS;
  let lock: StateLock | null = null;
  let busy: { error: unknown; owner: LoopLockOwner | null } | null = null;
  while (!lock) {
    // No acquisition starts past the bound, even when a pause overslept it.
    const elapsedMs = Date.now() - startedAt;
    if (busy && elapsedMs > wait.timeoutMs) {
      throw loopLockWaitError(
        busy.error,
        "timed-out",
        busy.owner,
        operationName,
        wait,
        elapsedMs
      );
    }
    try {
      lock = acquireStateLock(commonGitDirectory, operationName);
    } catch (error) {
      if (!isStateLockBusy(error)) {
        throw error;
      }
      const owner = readLockOwner(commonGitDirectory);
      busy = { error, owner };
      const waitedMs = Date.now() - startedAt;
      const outcome = lockWaitEnding(commonGitDirectory, owner, wait, waitedMs);
      if (outcome) {
        throw loopLockWaitError(
          error,
          outcome,
          owner,
          operationName,
          wait,
          waitedMs
        );
      }
      sleepSync(
        Math.min(
          intervalMs + Math.floor(Math.random() * intervalMs),
          wait.timeoutMs - waitedMs
        )
      );
    }
  }
  try {
    return operation();
  } finally {
    lock.release();
  }
};

const withAsyncStateLock = async <T>(
  commonGitDirectory: string,
  operationName: string,
  operation: (lock: StateLock) => Promise<T>
): Promise<T> => {
  const lock = acquireStateLock(commonGitDirectory, operationName);
  try {
    return await operation(lock);
  } finally {
    lock.release();
  }
};

export const readLeaseFromCommonDirectory = (
  commonGitDirectory: string
): LoopLease | null => {
  const path = loopLeasePath(commonGitDirectory);
  if (!existsSync(path)) {
    return null;
  }
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<
    string,
    unknown
  >;
  const legacyReconciliation = parsed.remoteBranchReconciliation;
  if (
    legacyReconciliation &&
    typeof legacyReconciliation === "object" &&
    !(
      "initialCoverage" in legacyReconciliation &&
      "finalCoverage" in legacyReconciliation
    )
  ) {
    // A pre-0.12.2 receipt cannot prove complete paginated coverage. Keep the
    // controller recoverable, but force fresh reconciliation before finalize.
    Reflect.deleteProperty(parsed, "remoteBranchReconciliation");
  }
  return validateSchema<LoopLease>("loop-lease", parsed);
};

const writeLease = (lease: LoopLease): LoopLease => {
  const validated = validateSchema<LoopLease>("loop-lease", lease);
  const directory = stateDirectory(validated.commonGitDirectory);
  ensureStateDirectory(validated.commonGitDirectory, directory);
  const temporaryPath = resolve(
    directory,
    `${STATE_FILENAME}.${process.pid}.${randomUUID()}.tmp`
  );
  writeFileSync(temporaryPath, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  renameSync(temporaryPath, loopLeasePath(validated.commonGitDirectory));
  return validated;
};

const requiredText = (value: string, name: string): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new SimpleChangesError(`${name} is required.`, EXIT_CODES.usage);
  }
  return trimmed;
};

const controllerLifecycle = (lease: LoopLease): LoopControllerLifecycle =>
  lease.controller ?? {
    acquiredAt: lease.createdAt,
    handoffs: [],
    reason: null,
    relinquishedAt: null,
    status: "active",
  };

const CONTROLLER_BINDING_FILENAME = "active-loop-controller.json";

export const controllerBindingPath = (commonGitDirectory: string): string =>
  resolve(stateDirectory(commonGitDirectory), CONTROLLER_BINDING_FILENAME);

const isControllerSession = (
  value: unknown
): value is LoopControllerSession => {
  const session = value as Partial<LoopControllerSession> | null;
  return Boolean(
    session &&
      (session.harness === "claude-code" || session.harness === "codex") &&
      typeof session.sessionId === "string" &&
      typeof session.hostname === "string" &&
      (session.hostPid === null || Number.isSafeInteger(session.hostPid))
  );
};

const stringList = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((item) => typeof item === "string")
    ? (value as string[])
    : null;

/**
 * The controller binding for this exact run and owner, or null. It is advisory
 * evidence kept beside the lease: a missing, unreadable, or mismatched file
 * means no session binding and no recorded questions, never an error.
 */
export const readControllerBinding = (
  lease: Pick<
    LoopLease,
    "commonGitDirectory" | "controller" | "createdAt" | "ownerAgentId" | "runId"
  >
): LoopControllerBinding | null => {
  try {
    const parsed = JSON.parse(
      readFileSync(controllerBindingPath(lease.commonGitDirectory), "utf8")
    ) as Partial<LoopControllerBinding>;
    // Matching the controller's acquisition time ties the binding to this
    // exact controller tenure, so a resume or takeover by a runtime that does
    // not write bindings leaves the old one behind as inert.
    if (
      parsed.schemaVersion !== 1 ||
      parsed.runId !== lease.runId ||
      parsed.ownerAgentId !== lease.ownerAgentId ||
      parsed.controllerAcquiredAt !==
        (lease.controller?.acquiredAt ?? lease.createdAt)
    ) {
      return null;
    }
    const questions = stringList(parsed.awaitingUser?.questions);
    return {
      awaitingUser:
        questions && typeof parsed.awaitingUser?.recordedAt === "string"
          ? { questions, recordedAt: parsed.awaitingUser.recordedAt }
          : null,
      controllerAcquiredAt: parsed.controllerAcquiredAt,
      inheritedAwaitingUser: stringList(parsed.inheritedAwaitingUser),
      ownerAgentId: parsed.ownerAgentId,
      runId: parsed.runId,
      schemaVersion: 1,
      session: isControllerSession(parsed.session) ? parsed.session : null,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return null;
  }
};

// Best effort: the binding never gates a loop operation, so a write failure
// leaves the run without a session binding rather than failing the command.
const writeControllerBinding = (
  lease: LoopLease,
  changes: Partial<
    Pick<
      LoopControllerBinding,
      "awaitingUser" | "inheritedAwaitingUser" | "session"
    >
  >
): void => {
  const current = readControllerBinding(lease);
  const binding: LoopControllerBinding = {
    awaitingUser: current?.awaitingUser ?? null,
    controllerAcquiredAt: controllerLifecycle(lease).acquiredAt,
    inheritedAwaitingUser: current?.inheritedAwaitingUser ?? null,
    ownerAgentId: lease.ownerAgentId,
    runId: lease.runId,
    schemaVersion: 1,
    session: current?.session ?? null,
    updatedAt: new Date().toISOString(),
    ...changes,
  };
  try {
    const path = controllerBindingPath(lease.commonGitDirectory);
    ensureStateDirectory(lease.commonGitDirectory, dirname(path));
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(binding, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(temporary, path);
  } catch {
    // The run continues without a binding; turn-end hooks find nothing.
  }
  if (binding.session) {
    recordControllerSession(
      binding.session,
      lease.commonGitDirectory,
      lease.runId
    );
  }
};

const removeControllerBinding = (lease: LoopLease): void => {
  rmSync(controllerBindingPath(lease.commonGitDirectory), { force: true });
};

/**
 * Bind the run to the harness session issuing an owner command, so a restarted
 * harness process or a resumed session keeps a current binding. Only commands
 * that already proved ownership call this. When the environment names
 * sessions of two harnesses and the command did not say which is its own,
 * the binding stays as it was.
 */
const refreshControllerSession = (lease: LoopLease): void => {
  const session = currentHarnessSession();
  if (!session) {
    return;
  }
  const current = readControllerBinding(lease)?.session;
  if (
    current?.sessionId === session.sessionId &&
    current.hostPid === session.hostPid &&
    current.hostname === session.hostname
  ) {
    return;
  }
  if (current && current.sessionId !== session.sessionId) {
    forgetControllerSession(current.sessionId, lease.runId);
  }
  writeControllerBinding(lease, { session });
};

// The session index is only a pointer for turn-end hooks; drop it whenever
// this session stops controlling the run.
const forgetLeaseSession = (lease: LoopLease): void => {
  const session = readControllerBinding(lease)?.session;
  if (session) {
    forgetControllerSession(session.sessionId, lease.runId);
  }
};

/**
 * The step every controller owes before it replies to the user. Commands that
 * touch shared state repeat it, because an agent reads command output far more
 * reliably than a rule it read once in the skill.
 */
export const turnEndReminder = (lease: LoopLease): string =>
  `Before you reply to the user, run \`simple-changes loop finalize --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --reason "<why>" --json\` (add \`--awaiting-user "<question>"\` when you are about to ask them to decide something), then \`simple-changes loop status --json\` to confirm the controller is released or paused.`;

const effectiveShipmentScopeFrozenAt = (lease: LoopLease): string | null => {
  if (lease.shipmentScopeFrozenAt !== undefined) {
    return lease.shipmentScopeFrozenAt;
  }
  const lifecycle = controllerLifecycle(lease);
  if (lifecycle.status === "relinquished") {
    return lifecycle.relinquishedAt ?? lifecycle.acquiredAt;
  }
  return lifecycle.handoffs.at(0)?.at ?? null;
};

// Durable evidence that the run began changing shared state or recording run
// evidence. It is set once, in the same write as the first such change, and is
// never cleared or replaced, so `loop end` can tell an untouched run apart.
const withMutationEvidence = (lease: LoopLease, at: string): LoopLease => ({
  ...lease,
  firstMutationAt: lease.firstMutationAt ?? at,
});

const assertControllerActive = (lease: LoopLease): void => {
  if (controllerLifecycle(lease).status === "relinquished") {
    throw new SimpleChangesError(
      `Integration-controller loop ${lease.runId} was relinquished by ${lease.ownerAgentId}; resume it with a new controller before mutating it. Next: start the loop again in resume mode to continue its frozen shipment, or run \`simple-changes loop close-equivalent --run-id ${lease.runId} --approved-by <you> --reason <why>\` if the work is already contained in the target.`,
      EXIT_CODES.unsafe,
      { guard: "loop-relinquished" }
    );
  }
};

const assertNewAuthorPreparationAllowed = (lease: LoopLease): void => {
  const frozenAt = effectiveShipmentScopeFrozenAt(lease);
  if (frozenAt) {
    throw new SimpleChangesError(
      `Shipment scope for ${lease.runId} froze when its controller relinquished at ${frozenAt}. A resumed controller may finish registered work, reconcile, deploy, clean up, and close this shipment, but cannot prepare a new author for a later shipment. Close this loop and start a fresh one. Next: if this work is already contained in the target, run \`simple-changes loop close-equivalent --run-id ${lease.runId} --approved-by <you> --reason <why>\`.`,
      EXIT_CODES.unsafe,
      { guard: "scope-frozen" }
    );
  }
};

const transferController = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  nextAgentId: string,
  kind: "resume" | "takeover",
  reason: string,
  approvedBy: string | null
): LoopLease => {
  const currentPath = inventory.repository.currentCheckout;
  if (!lease.worktrees.some((worktree) => worktree.path === currentPath)) {
    throw new SimpleChangesError(
      `Controller transfer must run from a worktree registered in ${lease.runId}: ${currentPath}.`,
      EXIT_CODES.unsafe,
      { guard: "controller-transfer-unregistered" }
    );
  }
  const now = new Date().toISOString();
  const previous = controllerLifecycle(lease);
  const frozenAt = effectiveShipmentScopeFrozenAt(lease);
  // The run binds to the new controller's own session, so with sessions of
  // two harnesses in the environment the command must say which is its own.
  const session = requireHarnessSession(
    kind === "resume" ? "loop start --mode resume" : "loop takeover"
  );
  const previousBinding = readControllerBinding(lease);
  const mayRebindLegacyDestinations =
    !lease.remoteBindings &&
    (previous.status === "relinquished" ||
      (kind === "takeover" && approvedBy !== null));
  if (!(lease.remoteBindings || mayRebindLegacyDestinations)) {
    throw new SimpleChangesError(
      "Legacy controller transfer requires an explicit relinquished resume or user-authorized takeover before binding current remote destinations.",
      EXIT_CODES.unsafe,
      { guard: "legacy-controller-transfer" }
    );
  }
  forgetLeaseSession(lease);
  const transferred = writeLease({
    ...withMutationEvidence(lease, now),
    controller: {
      acquiredAt: now,
      handoffs: [
        ...previous.handoffs,
        {
          approvedBy,
          at: now,
          fromAgentId: lease.ownerAgentId,
          kind,
          reason,
          toAgentId: nextAgentId,
        },
      ],
      reason: null,
      relinquishedAt: null,
      status: "active",
    },
    openingBranches:
      lease.openingBranches ??
      inventory.branches.map(({ name, sha }) => ({ name, sha })),
    ownerAgentId: nextAgentId,
    remoteBindings: lease.remoteBindings ?? inventory.repository.remoteBindings,
    shipmentScopeFrozenAt:
      frozenAt ??
      (previous.status === "relinquished"
        ? (previous.relinquishedAt ?? now)
        : null),
    updatedAt: now,
    worktrees: lease.worktrees.map((worktree) => {
      if (worktree.path === currentPath) {
        return {
          ...worktree,
          agentId: nextAgentId,
          mutationAllowed: true,
          role: "controller",
        };
      }
      if (worktree.role === "controller") {
        return {
          ...worktree,
          agentId: null,
          mutationAllowed: false,
          role: "preserved",
        };
      }
      return worktree;
    }),
  });
  writeControllerBinding(transferred, {
    awaitingUser: null,
    inheritedAwaitingUser: previousBinding?.awaitingUser?.questions ?? null,
    session,
  });
  return transferred;
};

const requiredRunId = (value: string): string => {
  const runId = requiredText(value, "run ID");
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new SimpleChangesError(
      "run ID must match run-[a-z0-9-]+.",
      EXIT_CODES.usage
    );
  }
  return runId;
};

const processIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") {
      return false;
    }
    return true;
  }
};

const processGroupIsAlive = (processGroupId: number): boolean => {
  if (process.platform === "win32") {
    return true;
  }
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") {
      return false;
    }
    return true;
  }
};

/**
 * How long a lease may go without a heartbeat before an unprovable owner makes
 * it stale. Exported so callers and tests reference one definition instead of
 * re-deriving a timeout. Agent harnesses run each loop command as a short-lived
 * process, so the recorded command process is almost never provable; two
 * hours covers long checks and reviews without leaving an abandoned run
 * looking live for half a working day.
 */
export const LEASE_STALE_AFTER_MS = 2 * 60 * 60 * 1000;

/**
 * How long a run whose recorded harness session process has exited may stay
 * live, so a restarted harness can refresh its binding with its next command.
 */
export const SESSION_EXIT_GRACE_MS = 10 * 60 * 1000;

// When this process runs inside a harness that exports its own PID but cannot
// see it, it sits in a separate process namespace where liveness checks of
// recorded harness PIDs are meaningless.
const harnessProcessesVisible = (): boolean => {
  const own = Number.parseInt(process.env.CLAUDE_PID ?? "", 10);
  return !(Number.isSafeInteger(own) && own > 0) || processIsAlive(own);
};

export interface LeaseLiveness {
  ageMs: number | null;
  lastUpdatedAt: string;
  ownerProcessProvable: boolean;
  /**
   * The harness session that acquired the controller recorded its own process,
   * and that process has exited on this host: the owner is provably gone.
   */
  ownerSessionEnded: boolean;
  state: "live" | "stale" | "unknown";
}

const ownerProcessEvidence = (recordedAt: string): LoopOwnerProcess => ({
  hostname: hostname(),
  pid: process.pid,
  recordedAt,
});

/**
 * Decide whether a lease still has a living owner. A lease is `stale` when its
 * owner cannot be proven alive (no recorded process, a process recorded on
 * another host, or a recorded PID that is gone) and either its last heartbeat
 * is older than the threshold, or the harness session process bound to the
 * controller has exited on this host and the heartbeat is older than the
 * short grace period. A lease whose `updatedAt` cannot be parsed is `unknown`,
 * never stale: unreadable evidence is not proof of death.
 */
export const leaseLiveness = (
  lease: LoopLease,
  now: number = Date.now(),
  staleAfterMs: number = LEASE_STALE_AFTER_MS
): LeaseLiveness => {
  const ownerProcessProvable = Boolean(
    lease.ownerProcess &&
      lease.ownerProcess.hostname === hostname() &&
      processIsAlive(lease.ownerProcess.pid)
  );
  const updatedAt = Date.parse(lease.updatedAt);
  const ageMs = Number.isFinite(updatedAt)
    ? Math.max(0, now - updatedAt)
    : null;
  const session = readControllerBinding(lease)?.session;
  // A restarted harness refreshes the binding on its next owner command, so a
  // dead session process counts only after a short quiet period, and only when
  // this process can see its own harness process: inside a sandbox with its
  // own process namespace, an invisible PID proves nothing.
  const ownerSessionEnded = Boolean(
    !ownerProcessProvable &&
      ageMs !== null &&
      ageMs > SESSION_EXIT_GRACE_MS &&
      session?.hostPid &&
      session.hostname === hostname() &&
      harnessProcessesVisible() &&
      !processIsAlive(session.hostPid)
  );
  const evidence = {
    ageMs,
    lastUpdatedAt: lease.updatedAt,
    ownerProcessProvable,
    ownerSessionEnded,
  };
  if (ownerProcessProvable) {
    return { ...evidence, state: "live" };
  }
  if (ownerSessionEnded) {
    return { ...evidence, state: "stale" };
  }
  if (ageMs === null) {
    return { ...evidence, state: "unknown" };
  }
  return { ...evidence, state: ageMs > staleAfterMs ? "stale" : "live" };
};

const staleLeaseRecoveryCommand = (lease: LoopLease): string =>
  `simple-changes loop recover --stale-lease --run-id ${lease.runId} --agent-id <you> --approved-by <user> --reason <why>`;

const worktreeLease = (
  worktree: WorktreeInventory,
  role: LoopWorktreeLease["role"],
  agentId: string | null,
  createdByRun: boolean
): LoopWorktreeLease => ({
  agentId,
  baselineChangeDigest: worktree.changeDigest,
  baselineHeadSha: worktree.headSha,
  branch: worktree.branch,
  createdByRun,
  mutationAllowed: role !== "preserved" && role !== "retained",
  path: worktree.path,
  role,
});

/**
 * `worktreeLease` for a registration that records an observed branch, which
 * must be the branch's exact name. Loop start, admission, rebaseline,
 * adoption, acceptance, prepare-agent, and retain-worktree register through
 * it. Finalization checks the branch itself first, because it reports a
 * refusal as a cleanup error instead of stopping.
 */
const exactWorktreeLease = (
  worktree: WorktreeInventory,
  role: LoopWorktreeLease["role"],
  agentId: string | null,
  createdByRun: boolean
): LoopWorktreeLease => {
  assertExactBranch(
    worktree.branch,
    `the loop registration of ${worktree.path}`
  );
  return worktreeLease(worktree, role, agentId, createdByRun);
};

const assertMatchingRun = (lease: LoopLease, runId: string): void => {
  if (lease.runId !== requiredRunId(runId)) {
    throw new SimpleChangesError(
      `Active loop is ${lease.runId}, not ${runId}. Refusing to act on a different lease.`,
      EXIT_CODES.unsafe,
      { guard: "run-mismatch" }
    );
  }
};

const matchingOverride = (
  lease: LoopLease,
  worktree: WorktreeInventory
): LoopOverride | undefined =>
  lease.overrides.find(
    (override) =>
      override.path === worktree.path &&
      override.headSha === worktree.headSha &&
      override.changeDigest === worktree.changeDigest
  );

/**
 * The full refs a lease's short target name may mean, most specific first.
 * Git resolves a short name to a same-named tag before a branch, so reading
 * the target only through refs/remotes or refs/heads keeps a tag named
 * `main` or `origin/main` from standing in for it. A target under a bound
 * remote is that remote-tracking ref; a lease without bindings tries the
 * remote-tracking ref before the local branch.
 */
const targetFullRefs = (
  lease: Pick<LoopLease, "remoteBindings" | "targetRef">
): string[] => {
  const { targetRef } = lease;
  if (targetRef.startsWith("refs/")) {
    return [targetRef];
  }
  const bindings = lease.remoteBindings;
  if (bindings && bindings.length > 0) {
    return bindings.some((binding) => targetRef.startsWith(`${binding.name}/`))
      ? [`refs/remotes/${targetRef}`]
      : [`refs/heads/${targetRef}`];
  }
  return targetRef.includes("/")
    ? [`refs/remotes/${targetRef}`, `refs/heads/${targetRef}`]
    : [`refs/heads/${targetRef}`];
};

/**
 * The commit the run's target names now, or null when no candidate ref
 * resolves. Each candidate is read whole (`completeObjectId`): only Git's
 * exit code, which a lost answer cannot fake, moves on to the next one, so
 * an answer lost or cut short is asked again and then refused, never read
 * as another ref's commit or a shortened ID.
 */
export const resolvedCurrentTargetRevision = (
  lease: LoopLease
): string | null => {
  for (const ref of targetFullRefs(lease)) {
    const revision = completeObjectId(lease.primaryCheckout, `${ref}^{commit}`);
    if (revision) {
      return revision;
    }
  }
  return null;
};

const matchingRemovalDisposition = (
  lease: LoopLease,
  worktree: WorktreeInventory
): LoopWorktreeDisposition | undefined =>
  (lease.dispositions ?? []).find(
    (disposition) =>
      disposition.outcome === "remove-after-audit" &&
      disposition.path === worktree.path &&
      disposition.branch === worktree.branch &&
      disposition.headSha === worktree.headSha &&
      disposition.changeDigest === worktree.changeDigest &&
      disposition.targetRef === lease.targetRef &&
      disposition.targetRevision === resolvedCurrentTargetRevision(lease)
  );

const retirementForRegistration = (
  lease: LoopLease,
  registered: LoopWorktreeLease
): LoopWorktreeRetirement | undefined =>
  (lease.retirements ?? []).find(
    (retirement) =>
      retirement.path === registered.path &&
      retirement.baselineChangeDigest === registered.baselineChangeDigest &&
      retirement.baselineHeadSha === registered.baselineHeadSha
  );

const ONE_LINE_ANSWER = /^[^\n]*\n$/u;

// Nothing at all may sit at the path: a dangling symlink is not absence.
const nothingAtPath = (path: string): boolean => {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return true;
    }
    throw error;
  }
};

// The full ref name `targetRef` stands for, "" when Git twice names none,
// or null when Git fails. A whole name is one line; one cut short, or an
// empty answer, which may be a name lost on its way, is asked once more,
// and a name cut short twice is refused.
const symbolicFullName = (
  repositoryPath: string,
  targetRef: string
): string | null => {
  let cut = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const resolved = runGit(
      repositoryPath,
      ["rev-parse", "--symbolic-full-name", targetRef],
      true
    );
    if (resolved.exitCode !== 0) {
      return null;
    }
    if (ONE_LINE_ANSWER.test(resolved.stdout)) {
      return resolved.stdout.slice(0, -1);
    }
    cut = resolved.stdout !== "";
  }
  if (cut) {
    throw new LostGitAnswerError(
      `git rev-parse --symbolic-full-name ${targetRef} twice gave a name that is not one whole line, so it was cut short on its way to this process.`
    );
  }
  return "";
};

// The branch part of a full `refs/heads/` or `refs/remotes/` name, or
// undefined for any other name.
const branchOfFullRef = (ref: string): string | null | undefined => {
  if (ref.startsWith("refs/heads/")) {
    return ref.slice("refs/heads/".length);
  }
  if (ref.startsWith("refs/remotes/")) {
    const remoteAndBranch = ref.slice("refs/remotes/".length);
    const separator = remoteAndBranch.indexOf("/");
    return separator === -1 ? null : remoteAndBranch.slice(separator + 1);
  }
};

// An empty name may be one lost twice, so a full `targetRef` is then read
// as itself. Whether the part before a slash is a remote is answered by
// Git's exit code, never a listing of remotes that a cut answer could leave
// it out of.
const targetBranchForRef = (
  repositoryPath: string,
  targetRef: string
): string | null => {
  const symbolic = symbolicFullName(repositoryPath, targetRef);
  const named =
    branchOfFullRef(symbolic ?? "") ??
    (symbolic === "" ? branchOfFullRef(targetRef) : undefined);
  if (named !== undefined) {
    return named;
  }
  const separator = targetRef.indexOf("/");
  if (
    separator > 0 &&
    remoteIsConfigured(repositoryPath, targetRef.slice(0, separator))
  ) {
    return targetRef.slice(separator + 1) || null;
  }
  return targetRef || null;
};

const targetUsesGitLab = (inventory: RepositoryInventory): boolean => {
  const { targetRemote } = inventory.repository;
  return Boolean(
    targetRemote &&
      inventory.repository.remoteBindings.some(
        (binding) =>
          binding.name === targetRemote && binding.provider === "gitlab"
      )
  );
};

const projectPathFromRemoteUrl = (remoteUrl: string): string | null => {
  const scpLike = remoteUrl.match(SCP_REMOTE_URL_PATTERN);
  let path: string;
  if (scpLike) {
    path = scpLike[2] ?? "";
  } else {
    try {
      path = new URL(remoteUrl).pathname;
    } catch {
      return null;
    }
  }
  const normalized = path.replace(REMOTE_PROJECT_PATH_PATTERN, "");
  return normalized.includes("/") ? normalized : null;
};

const REMOTE_URL_KEY = /^remote\.(.+)\.url$/u;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The remote the target ref tracks, or else the only remote with a URL that
 * names GitLab, with every `url` value the configuration gives it, or why
 * neither can be named. Every answer is read whole (lib/git-complete.ts):
 * the configuration as one self-checking listing, so a remote or a URL left
 * out of a lost or cut answer never makes another remote look like the only
 * GitLab one, or a remote look like it has one URL.
 */
const targetRemoteUrls = (
  repositoryPath: string,
  targetRef: string
): { remote: string; urls: (string | null)[] } | { failure: string } => {
  let symbolic: string | null;
  const urls = new Map<string, (string | null)[]>();
  try {
    symbolic = symbolicFullName(repositoryPath, targetRef);
    for (const { key, value } of completeConfigListing(repositoryPath)) {
      const remote = REMOTE_URL_KEY.exec(key)?.[1];
      if (remote !== undefined) {
        urls.set(remote, [...(urls.get(remote) ?? []), value]);
      }
    }
  } catch (error) {
    return {
      failure: `the target remote could not be read (${errorText(error)})`,
    };
  }
  if (symbolic === null) {
    return { failure: `Git cannot resolve target ${targetRef}` };
  }
  const remoteAndBranch = symbolic.startsWith("refs/remotes/")
    ? symbolic.slice("refs/remotes/".length)
    : "";
  const separator = remoteAndBranch.indexOf("/");
  if (separator > 0) {
    const remote = remoteAndBranch.slice(0, separator);
    const configured = urls.get(remote);
    return configured
      ? { remote, urls: configured }
      : {
          failure: `target ${targetRef} tracks remote ${remote}, which has no URL`,
        };
  }
  const gitLab = [...urls].filter(([, values]) =>
    values.some((url) => url?.toLowerCase().includes("gitlab"))
  );
  const [only] = gitLab;
  return gitLab.length === 1 && only
    ? { remote: only[0], urls: only[1] }
    : {
        failure: `target ${targetRef} tracks no remote, and ${gitLab.length === 0 ? "no remote names" : `${gitLab.length} remotes name`} GitLab`,
      };
};

/**
 * The URL Git fetches the target remote from, as `git remote get-url` names
 * it with `url.<base>.insteadOf` applied (one whole line), and how many
 * `url` values the configuration gives that remote, or why neither can be
 * read. A `pushurl` is never read, because nothing here pushes.
 */
const targetRemoteFetchUrl = (
  repositoryPath: string,
  targetRef: string
): { remote: string; url: string; urlCount: number } | { failure: string } => {
  const target = targetRemoteUrls(repositoryPath, targetRef);
  if ("failure" in target) {
    return target;
  }
  const { remote, urls } = target;
  let answer: ReturnType<typeof completeLine>;
  try {
    // `remote get-url` exits 2 for a name that is not a remote, where
    // `ls-remote --get-url` would print the name back as a URL.
    answer = completeLine(repositoryPath, ["remote", "get-url", "--", remote]);
  } catch (error) {
    return {
      failure: `the target remote could not be read (${errorText(error)})`,
    };
  }
  return answer.line
    ? { remote, url: answer.line, urlCount: urls.length }
    : {
        failure: `Git could not name the URL of the target remote ${remote} (exit ${answer.exitCode})`,
      };
};

/**
 * The project path a receipt binds: the project of the URL Git fetches the
 * target remote from. For a remote automatic reconciliation reads, that is
 * the project its calls name. Any other remote, such as one with a port,
 * credentials, or a second URL, still binds that URL's path, so a receipt
 * recorded by hand keeps the manual path open while nothing is read
 * automatically.
 */
const gitLabProjectForTargetRef = (
  repositoryPath: string,
  targetRef: string
): string | null => {
  const target = targetRemoteFetchUrl(repositoryPath, targetRef);
  if ("failure" in target) {
    return null;
  }
  const identity = gitLabIdentityFromRemoteUrl(target.url);
  return "project" in identity
    ? identity.project
    : projectPathFromRemoteUrl(target.url);
};

/**
 * The GitLab endpoint of the target remote, host and project, for
 * everything automatic reconciliation does: every `glab api --hostname
 * HOST` call, gitlab.com included, on `projects/<project>`; the check that
 * pages came from that host and project; and the recovery command. The
 * remote needs exactly one `url` value, whatever the order of several: Git
 * fetches from the first and pushes to every one, and an empty value resets
 * the list, so a second URL leaves no single endpoint. That URL must have a
 * shape `gitLabIdentityFromRemoteUrl` reads. Otherwise this says why and no
 * call is made, because glab would reach another endpoint or choose a host
 * itself.
 */
const gitLabRemoteForTargetRef = (
  repositoryPath: string,
  targetRef: string
): GitLabRemoteIdentity | { failure: string } => {
  const target = targetRemoteFetchUrl(repositoryPath, targetRef);
  if ("failure" in target) {
    return target;
  }
  if (target.urlCount !== 1) {
    return {
      failure: `the target remote ${target.remote} has ${target.urlCount} URLs, so it names no GitLab host; ${UNSUPPORTED_GITLAB_REMOTE}`,
    };
  }
  const identity = gitLabIdentityFromRemoteUrl(target.url);
  return "shape" in identity
    ? {
        failure: `the target remote ${target.remote}'s URL is ${identity.shape}, so it names no GitLab host; ${UNSUPPORTED_GITLAB_REMOTE}`,
      }
    : identity;
};

const currentTargetRevision = (lease: LoopLease): string => {
  const revision = resolvedCurrentTargetRevision(lease);
  if (!revision) {
    throw new SimpleChangesError(
      `Cannot resolve current target ${lease.targetRef}.`,
      EXIT_CODES.unsafe,
      { guard: "target-unresolved" }
    );
  }
  return revision;
};

type ReceiptSidecarDirectory =
  | typeof CHANGELOG_AUTHOR_DIRECTORY
  | typeof HELD_UNITS_DIRECTORY
  | typeof PRESERVED_SOURCE_HANDOFF_DIRECTORY
  | typeof PRESERVED_SOURCE_INSTANCES_DIRECTORY
  | typeof PRESERVED_SOURCE_OVERRIDE_DIRECTORY
  | typeof REMOTE_BRANCH_ANCESTRY_DIRECTORY
  | typeof REMOTE_BRANCH_SUPERSESSION_DIRECTORY
  | typeof REMOTE_BRANCH_OPEN_TARGETS_DIRECTORY
  | typeof REMOTE_BRANCH_EXTERNAL_DELETIONS_DIRECTORY
  | typeof REMOTE_BRANCH_ORPHANED_PROPOSALS_DIRECTORY;

/**
 * A receipt sidecar's path: `<directory>/<runId>.json`, or, for a sidecar
 * kept per receipt, `<directory>/<runId>/<receipt digest>.json`.
 */
const receiptSidecarPath = (
  commonGitDirectory: string,
  directory: ReceiptSidecarDirectory,
  runId: string,
  receiptDigest?: string
): string => {
  if (receiptDigest !== undefined && !DIGEST_PATTERN.test(receiptDigest)) {
    throw new SimpleChangesError(
      `Invalid receipt digest for a ${directory} sidecar: ${receiptDigest}`,
      EXIT_CODES.validation,
      { guard: "sidecar-invalid" }
    );
  }
  return assertNoSymlinkAncestors(
    commonGitDirectory,
    receiptDigest === undefined
      ? join(STATE_DIRECTORY, directory, `${requiredRunId(runId)}.json`)
      : join(
          STATE_DIRECTORY,
          directory,
          requiredRunId(runId),
          `${receiptDigest}.json`
        )
  );
};

const readReceiptSidecar = (
  commonGitDirectory: string,
  directory: ReceiptSidecarDirectory,
  runId: string,
  receiptDigest?: string
): unknown => {
  const path = receiptSidecarPath(
    commonGitDirectory,
    directory,
    runId,
    receiptDigest
  );
  if (!existsSync(path)) {
    return null;
  }
  return readImmutableRecoveryEvent<object>(path);
};

/** A create-only sidecar as stored: absent, or whatever its file holds. */
export type StoredReceiptSidecar =
  | { present: false }
  | { present: true; value: unknown };

/**
 * Reads a create-only receipt sidecar, telling a missing file apart from
 * any content, JSON `null` included: only a missing file is absent. Content
 * that is not JSON refuses.
 */
const readStoredReceiptSidecar = (
  commonGitDirectory: string,
  directory: ReceiptSidecarDirectory,
  runId: string,
  receiptDigest: string
): StoredReceiptSidecar => {
  const path = receiptSidecarPath(
    commonGitDirectory,
    directory,
    runId,
    receiptDigest
  );
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    return { present: false };
  }
  try {
    return { present: true, value: readImmutableRecoveryEvent<object>(path) };
  } catch (error) {
    if (error instanceof SimpleChangesError) {
      throw error;
    }
    throw SimpleChangesError.withCause(
      `The ${directory} sidecar ${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
      EXIT_CODES.unsafe,
      error,
      { guard: "sidecar-invalid" }
    );
  }
};

/**
 * Publishes a receipt sidecar create-only: it is linked into place, so it
 * never replaces a file, a link, or anything else already at its path.
 * Returns false, writing nothing, when something is there. Callers hold the
 * state lock.
 */
const createReceiptSidecar = (
  lease: LoopLease,
  directory: ReceiptSidecarDirectory,
  record: object,
  receiptDigest: string
): boolean => {
  const path = receiptSidecarPath(
    lease.commonGitDirectory,
    directory,
    lease.runId,
    receiptDigest
  );
  ensureStateDirectory(lease.commonGitDirectory, dirname(path));
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  try {
    linkSync(temporaryPath, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw error;
  } finally {
    rmSync(temporaryPath, { force: true });
  }
};

/**
 * Writes or removes one receipt sidecar atomically. Callers hold the state
 * lock; a null record removes a stale sidecar from an earlier receipt.
 */
const writeReceiptSidecar = (
  lease: LoopLease,
  directory: ReceiptSidecarDirectory,
  record: object | null,
  receiptDigest?: string
): void => {
  const path = receiptSidecarPath(
    lease.commonGitDirectory,
    directory,
    lease.runId,
    receiptDigest
  );
  if (record === null) {
    rmSync(path, { force: true });
    return;
  }
  ensureStateDirectory(lease.commonGitDirectory, dirname(path));
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  renameSync(temporaryPath, path);
};

const concurrentClaimFor = (
  lease: Pick<
    LoopLease,
    "commonGitDirectory" | "concurrentWork" | "primaryCheckout"
  >,
  worktree: WorktreeInventory,
  document: WorktreeCoordinationDocument,
  primaryBranch: string | null,
  targetBranch: string | null
): WorktreeClaim | undefined => {
  if (
    lease.concurrentWork !== "allow-claimed" ||
    worktree.isPrimary ||
    worktree.path === lease.primaryCheckout ||
    !worktree.branch ||
    worktree.branch === primaryBranch ||
    worktree.branch === targetBranch
  ) {
    return;
  }
  return document.claims.find(
    (claim) =>
      claim.commonGitDirectory === lease.commonGitDirectory &&
      claim.path === worktree.path &&
      claim.branch === worktree.branch &&
      claim.state === "active"
  );
};

const resolvePrimaryAndTargetBranches = (
  lease: LoopLease,
  inventory: RepositoryInventory
): { primaryBranch: string | null; targetBranch: string | null } => ({
  primaryBranch:
    inventory.worktrees.find(
      (worktree) => worktree.path === lease.primaryCheckout
    )?.branch ?? null,
  targetBranch: targetBranchForRef(lease.primaryCheckout, lease.targetRef),
});

const withConcurrentAuthorAdmissions = (
  lease: LoopLease,
  inventory: RepositoryInventory
): LoopLease => {
  if (
    lease.concurrentWork !== "allow-claimed" ||
    effectiveShipmentScopeFrozenAt(lease)
  ) {
    return lease;
  }
  const registeredByPath = new Map(
    lease.worktrees.map((worktree) => [worktree.path, worktree])
  );
  const coordination = readCoordinationDocumentFromCommonDirectory(
    lease.commonGitDirectory
  );
  const { primaryBranch, targetBranch } = resolvePrimaryAndTargetBranches(
    lease,
    inventory
  );
  const admissions = new Map<string, LoopWorktreeLease>();
  for (const worktree of inventory.worktrees) {
    const claim = concurrentClaimFor(
      lease,
      worktree,
      coordination,
      primaryBranch,
      targetBranch
    );
    // Only a runtime before 0.32.0 could record a claim on a branch that is
    // not exact. Admission would record it again, and every loop command and
    // status read admits, so the claim is left unadmitted instead of refused:
    // the worktree keeps its registration or stays unregistered, and
    // verification refuses it by path.
    if (!claim || isLossyName(worktree.branch)) {
      continue;
    }
    const registered = registeredByPath.get(worktree.path);
    // Do not convert a controller takeover of a stale adopted pause into
    // concurrent work. A fresh pause and acceptance must bind the change.
    if (
      registered?.coordinationState === "adopted-preserved" &&
      claim.owner.agentId === lease.ownerAgentId
    ) {
      continue;
    }
    if (
      registered &&
      registered.role !== "preserved" &&
      registered.role !== "retained"
    ) {
      continue;
    }
    admissions.set(worktree.path, {
      ...exactWorktreeLease(
        worktree,
        "concurrent-author",
        claim.owner.agentId,
        false
      ),
      claimId: claim.claimId,
    });
  }
  if (admissions.size === 0) {
    return lease;
  }
  return {
    ...lease,
    updatedAt: new Date().toISOString(),
    worktrees: [
      ...lease.worktrees.map(
        (worktree) => admissions.get(worktree.path) ?? worktree
      ),
      ...[...admissions.values()].filter(
        (worktree) => !registeredByPath.has(worktree.path)
      ),
    ],
  };
};

const requireLease = (inventory: RepositoryInventory): LoopLease => {
  const lease = readLeaseFromCommonDirectory(
    inventory.repository.commonGitDirectory
  );
  if (!lease) {
    throw new SimpleChangesError(
      "No active Simple Changes integration loop was found.",
      EXIT_CODES.unsafe,
      { guard: "no-active-loop" }
    );
  }
  return withConcurrentAuthorAdmissions(lease, inventory);
};

const requireOwnedLease = (
  repositoryPath: string,
  runId: string,
  ownerAgentId: string,
  action: string
): { inventory: RepositoryInventory; lease: LoopLease } => {
  const inventory = captureInventory(repositoryPath);
  const lease = requireLease(inventory);
  assertMatchingRun(lease, runId);
  if (lease.ownerAgentId !== ownerAgentId) {
    throw new SimpleChangesError(
      `Only loop owner ${lease.ownerAgentId} may ${action}.`,
      EXIT_CODES.unsafe,
      { guard: "not-loop-owner" }
    );
  }
  return { inventory, lease };
};

const assertShipmentScopeRecorded = (lease: LoopLease): void => {
  if (lease.shipmentScopeRequired && !lease.shipmentScope) {
    throw new SimpleChangesError(
      "Record the comprehensive shipment scope before changing shared integration or worktree state.",
      EXIT_CODES.unsafe,
      { guard: "scope-missing" }
    );
  }
};

export const readLoopLease = (repositoryPath: string): LoopLease | null => {
  const inventory = locateRepository(repositoryPath);
  return readLeaseFromCommonDirectory(inventory.repository.commonGitDirectory);
};

// Repository facts a first shipment scope depends on besides worktree bytes:
// policy, discovered capabilities, remote bindings, and the target binding.
// None of them carries a timestamp, so an unchanged repository digests alike.
const scopeInvariantDigest = (inventory: RepositoryInventory): string =>
  sha256Json({
    capabilities: inventory.capabilities,
    policy: inventory.policy,
    remoteBindings: inventory.repository.remoteBindings,
    targetRef: inventory.targetRef,
    targetRemote: inventory.repository.targetRemote,
  });

// Liveness fields are deliberately excluded: a heartbeat must never invalidate
// a manifest digest that takeover and finalization compare against. The first
// mutation timestamp is excluded for the same reason: `loop guard` and
// `loop exec` stamp it on their heartbeat write and never changed the manifest.
export const loopManifestDigest = (lease: LoopLease): string => {
  const {
    firstMutationAt: _firstMutationAt,
    ownerProcess: _ownerProcess,
    updatedAt: _updatedAt,
    ...manifest
  } = lease;
  return sha256(JSON.stringify(manifest));
};

export {
  assertControllerActive,
  assertMatchingRun,
  assertNewAuthorPreparationAllowed,
  assertShipmentScopeRecorded,
  CHANGELOG_AUTHOR_DIRECTORY,
  concurrentClaimFor,
  controllerLifecycle,
  createReceiptSidecar,
  currentTargetRevision,
  DIGEST_PATTERN,
  effectiveShipmentScopeFrozenAt,
  exactWorktreeLease,
  forgetLeaseSession,
  gitLabProjectForTargetRef,
  gitLabRemoteForTargetRef,
  HELD_UNITS_DIRECTORY,
  MISSING_OPENING_REMOTE_INVENTORY_BLOCKER,
  MISSING_REMOTE_RECONCILIATION_BLOCKER,
  matchingOverride,
  matchingRemovalDisposition,
  nothingAtPath,
  ownerProcessEvidence,
  PRESERVED_SOURCE_HANDOFF_DIRECTORY,
  PRESERVED_SOURCE_INSTANCES_DIRECTORY,
  PRESERVED_SOURCE_OVERRIDE_DIRECTORY,
  processGroupIsAlive,
  processIsAlive,
  RECOVERY_HISTORY_DIRECTORY,
  REMOTE_BRANCH_ANCESTRY_DIRECTORY,
  REMOTE_BRANCH_EXTERNAL_DELETIONS_DIRECTORY,
  REMOTE_BRANCH_OPEN_TARGETS_DIRECTORY,
  REMOTE_BRANCH_ORPHANED_PROPOSALS_DIRECTORY,
  REMOTE_BRANCH_SUPERSESSION_DIRECTORY,
  REMOTE_RECONCILIATION_MODES,
  readImmutableRecoveryEvent,
  readLockOwner,
  readReceiptSidecar,
  readStoredReceiptSidecar,
  recoveryHistoryDirectory,
  recoveryHistoryPath,
  refreshControllerSession,
  removeControllerBinding,
  requiredRunId,
  requiredText,
  requireLease,
  requireOwnedLease,
  resolvePrimaryAndTargetBranches,
  retirementForRegistration,
  STATE_DIRECTORY,
  scopeInvariantDigest,
  staleLeaseRecoveryCommand,
  targetBranchForRef,
  targetFullRefs,
  targetUsesGitLab,
  transferController,
  withAsyncStateLock,
  withConcurrentAuthorAdmissions,
  withMutationEvidence,
  withStateLock,
  worktreeLease,
  writeControllerBinding,
  writeImmutableRecoveryEvent,
  writeLease,
  writeReceiptSidecar,
};
