import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  type CompleteIndex,
  checkoutIsCleanOutside,
  completeIndex,
  hiddenIndexChange,
  type IndexEntry,
  SPARSE_DIRECTORY_MODE,
} from "./git-complete.ts";
import { ensureStateDirectory } from "./git-location.ts";
import { sha256 } from "./hash.ts";
import { changeDigestOf, isLossyName } from "./inventory.ts";
import { requiredRunId, STATE_DIRECTORY } from "./loop-lease-core.ts";
import { assertNoSymlinkAncestors } from "./path-safety.ts";
import type { LoopLease, WorktreeInventory } from "./types.ts";

// A dirty checkout's change digest (`changeDigestOf`) records each listed
// path's file by its bytes alone and calls a dangling symbolic link
// "missing", so a retargeted dangling link, a non-UTF-8 link target, a mode
// change, or a change to an index entry's mode or other stages can leave it
// the same. Claims, receipts, manifests and overrides compare that digest
// across runtime versions, so it never changes. Proving a dirty checkout
// unchanged from a baseline instead compares this identity evidence, which
// the run records apart from the lease when the baseline is set, bound to
// the digest it was captured with. A checkout without such evidence, or
// holding a path this evidence cannot describe, is never proven unchanged.

const IDENTITY_DIRECTORY = "worktree-identity";
const IDENTITY_KIND = "worktree-identity-baselines";

/** One listed path's identity: what is at it and what the index holds. */
export interface PathIdentity {
  /** Each index entry for the path, as `<tag> <mode> <object ID> <stage>`. */
  index: string[];
  path: string;
  /**
   * `absent`, `file:<permissions>:<content SHA-256>`, or
   * `symlink:<permissions>:<target bytes SHA-256>`.
   */
  worktree: string;
}

/** The identity evidence one baseline recorded for one checkout. */
export interface WorktreeIdentityBaseline {
  /** The change digest the evidence was captured with. */
  changeDigest: string;
  paths: PathIdentity[];
  worktreePath: string;
}

/** A run's identity evidence, beside its lease. */
export interface WorktreeIdentityBaselines {
  kind: typeof IDENTITY_KIND;
  runId: string;
  schemaVersion: 1;
  worktrees: WorktreeIdentityBaseline[];
}

type RunState = Pick<LoopLease, "commonGitDirectory" | "runId">;

const byteOrder = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left), Buffer.from(right));

/* biome-ignore-start lint/suspicious/noBitwiseOperators: fs.open requires an OS flag bit mask */
const SAFE_REGULAR_FILE_OPEN_FLAGS =
  constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
const NO_FOLLOW_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW;
/* biome-ignore-end lint/suspicious/noBitwiseOperators: flag mask ends here */

/** A path's identity, and the identity `changeDigestOf` records for it. */
export interface PathRead {
  legacy: string;
  worktree: string;
}

const ABSENT: PathRead = { legacy: "missing", worktree: "absent" };

// lstat with nanosecond times, or null only when nothing is at the path.
// Any other failure, such as a file where a directory should be, a denied
// lookup or a loop, throws, so it reads as unknown, never as absence.
const lstatOrAbsent = (path: string): BigIntStats | null => {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
};

// Whether two reads of a path saw the same object, unchanged.
const sameObject = (before: BigIntStats, after: BigIntStats): boolean =>
  before.dev === after.dev &&
  before.ino === after.ino &&
  before.mode === after.mode &&
  before.size === after.size &&
  before.mtimeNs === after.mtimeNs &&
  before.ctimeNs === after.ctimeNs;

// The permission bits, as four octal digits.
const permissions = (status: BigIntStats): string =>
  (status.mode % 0o10000n).toString(8).padStart(4, "0");

// Whether `directory` lists `name` byte for byte, so a filesystem that folds
// case or normalizes names cannot answer for another spelling of it.
const listsExactly = (
  directory: string,
  name: string,
  listings: Map<string, Uint8Array[]>
): boolean => {
  let entries = listings.get(directory);
  if (!entries) {
    entries = readdirSync(directory, { encoding: "buffer" });
    listings.set(directory, entries);
  }
  const wanted = Buffer.from(name);
  return entries.some((entry) => wanted.equals(entry));
};

// A regular file's bytes, hashed from a descriptor naming the object the
// path named before, all of them read; null when it is no longer a regular
// file, is another object, or changed size while it was read.
const fileContentDigest = (
  path: string,
  before: BigIntStats
): string | null => {
  const descriptor = openSync(path, SAFE_REGULAR_FILE_OPEN_FLAGS);
  const digest = createHash("sha256");
  let total = 0n;
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!(opened.isFile() && sameObject(before, opened))) {
      return null;
    }
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let count = readSync(descriptor, buffer, 0, buffer.length, null);
    while (count > 0) {
      digest.update(buffer.subarray(0, count));
      total += BigInt(count);
      count = readSync(descriptor, buffer, 0, buffer.length, null);
    }
  } finally {
    closeSync(descriptor);
  }
  return total === before.size ? digest.digest("hex") : null;
};

// A symbolic link by its target's raw bytes, so targets that differ only in
// bytes that are not UTF-8 stay apart, dangling or not. The change digest
// reads the target as UTF-8 text and calls a dangling link missing.
const linkRead = (path: string, before: BigIntStats): PathRead | null => {
  const target = readlinkSync(path, { encoding: "buffer" });
  const text = readlinkSync(path);
  const live = existsSync(path);
  const after = lstatOrAbsent(path);
  if (!(after && sameObject(before, after))) {
    return null;
  }
  return {
    legacy: live ? `symlink:${sha256(text)}` : "missing",
    worktree: `symlink:${permissions(before)}:${createHash("sha256").update(target).digest("hex")}`,
  };
};

const fileRead = (path: string, before: BigIntStats): PathRead | null => {
  const digest = fileContentDigest(path, before);
  const after = lstatOrAbsent(path);
  if (!(digest && after && sameObject(before, after))) {
    return null;
  }
  return {
    legacy: `file:${digest}`,
    worktree: `file:${permissions(before)}:${digest}`,
  };
};

// Whether every directory walked above a path is still the one walked.
const walkedUnchanged = (walked: readonly [string, BigIntStats][]): boolean =>
  walked.every(([path, before]) => {
    const after = lstatOrAbsent(path);
    return after?.isDirectory() === true && sameObject(before, after);
  });

/**
 * What is at `path`, a name relative to the checkout `root`, and the
 * identity `changeDigestOf` records for it, from the same reads; null when
 * it cannot be compared. Only lstat's "no such file" is absence, at the
 * path or at a directory above it. Every directory above it must be a real
 * directory, never a symbolic link or a file, and every name on the way must
 * be listed exactly. A regular file is its permissions and the SHA-256 of
 * its bytes, and a symbolic link its permissions and the SHA-256 of its
 * target's raw bytes, each read between two lstat calls that must agree on
 * device, inode, mode, size, and modification and change times. Anything
 * else, such as a directory, a special file, an unreadable path, or a read
 * that changed under it, cannot be compared.
 */
export const pathIdentity = (
  root: string,
  path: string,
  listings = new Map<string, Uint8Array[]>()
): PathRead | null => {
  const names = path.split("/");
  if (
    isLossyName(path) ||
    names.some((name) => name === "" || name === "." || name === "..")
  ) {
    return null;
  }
  try {
    const walked: [string, BigIntStats][] = [];
    let directory = root;
    for (const name of names.slice(0, -1)) {
      const child = join(directory, name);
      const status = lstatOrAbsent(child);
      if (status === null) {
        return walkedUnchanged(walked) ? ABSENT : null;
      }
      if (!(status.isDirectory() && listsExactly(directory, name, listings))) {
        return null;
      }
      walked.push([child, status]);
      directory = child;
    }
    const name = names.at(-1) ?? "";
    const target = join(directory, name);
    const before = lstatOrAbsent(target);
    let read: PathRead | null = null;
    if (before === null) {
      read = ABSENT;
    } else if (!listsExactly(directory, name, listings)) {
      read = null;
    } else if (before.isSymbolicLink()) {
      read = linkRead(target, before);
    } else if (before.isFile()) {
      read = fileRead(target, before);
    }
    return read && walkedUnchanged(walked) ? read : null;
  } catch {
    return null;
  }
};

// Index modes whose entry is a file's or a symbolic link's whole content.
const COMPARABLE_INDEX_MODES = new Set(["100644", "100755", "120000"]);

// A cached entry at stage 0 or an unmerged one at stages 1 to 3, holding a
// file or a symbolic link. Skip-worktree and assume-unchanged entries tell
// Git to look away from the file, and a gitlink records only a nested HEAD.
// A stored skip-worktree entry Git lists as cached is a file a sparse
// checkout left out that is back on disk, which Git compares again.
const comparableEntry = (entry: IndexEntry): boolean =>
  COMPARABLE_INDEX_MODES.has(entry.mode) &&
  !entry.assumeUnchanged &&
  ((entry.tag === "H" && entry.stage === 0) ||
    (entry.tag === "M" && entry.stage > 0 && !entry.skipWorktree));

const entryText = (entry: IndexEntry): string =>
  `${entry.tag} ${entry.mode} ${entry.objectId} ${entry.stage}`;

/** Why a checkout's identity could not be read (see `UnchangedProofFailure`). */
export type IdentityReadFailure = "incomparable" | "index" | "listing";

/** A checkout's identity evidence and the change digest its reads give. */
export type IdentityRead =
  | { changeDigest: string; paths: PathIdentity[] }
  | { failure: IdentityReadFailure; path: string | null };

// Whether `name` is under one of `paths`: a path names everything under it.
const underAny = (name: string, paths: ReadonlySet<string>): boolean => {
  for (let at = name.indexOf("/"); at >= 0; at = name.indexOf("/", at + 1)) {
    const directory = name.slice(0, at);
    if (paths.has(directory) || paths.has(`${directory}/`)) {
      return true;
    }
  }
  return false;
};

// Each of `paths`' entries, every stage, from the whole index, or the first
// name that keeps them from being compared: an entry under one of them, or
// one of them under a sparse directory, whose own entries are not stored.
const entriesOfPaths = (
  index: readonly IndexEntry[],
  paths: readonly string[]
): { entries: Map<string, IndexEntry[]> } | { foreign: string } => {
  const wanted = new Set(paths);
  const entries = new Map<string, IndexEntry[]>();
  const sparseDirectories = new Set<string>();
  for (const entry of index) {
    if (entry.mode === SPARSE_DIRECTORY_MODE) {
      sparseDirectories.add(entry.name);
    }
    if (wanted.has(entry.name)) {
      entries.set(entry.name, [...(entries.get(entry.name) ?? []), entry]);
    } else if (underAny(entry.name, wanted)) {
      return { foreign: entry.name };
    }
  }
  const sparse = paths.find((path) => underAny(path, sparseDirectories));
  return sparse === undefined ? { entries } : { foreign: sparse };
};

/**
 * The identity of every path a captured checkout's status listed, and of
 * each rename original it does not list, with the change digest those same
 * reads give. Each path's index entries, every stage of them, come from the
 * checkout's whole index read once and checked entry by entry
 * (`completeIndex`), or from `index` when the caller read it, and each file
 * from `pathIdentity`. A path that cannot be compared, a name in the index
 * under a listed path or a sparse directory above one, or an entry other
 * than a cached or unmerged file or symbolic link is `incomparable`; an
 * index that cannot be read whole is `index`; a rename original still in
 * the index or on disk means the listing left something out, and an index
 * answer lost twice may have, so both are `listing`.
 */
export const readWorktreeIdentity = (
  worktree: WorktreeInventory,
  index?: CompleteIndex
): IdentityRead => {
  const listed = new Set(worktree.changes.map((change) => change.path));
  const originals = new Set(
    worktree.changes.flatMap((change) =>
      change.originalPath === null || listed.has(change.originalPath)
        ? []
        : [change.originalPath]
    )
  );
  const paths = [...listed, ...originals].sort(byteOrder);
  const lossy = paths.find(isLossyName);
  if (lossy !== undefined) {
    return { failure: "incomparable", path: lossy };
  }
  let whole = index;
  if (!whole) {
    try {
      whole = completeIndex(worktree.path);
    } catch {
      // A twice-lost index answer is unknown.
      return { failure: "listing", path: null };
    }
  }
  if ("unreadable" in whole) {
    return { failure: "index", path: null };
  }
  const entries = entriesOfPaths(whole.entries, paths);
  if ("foreign" in entries) {
    return { failure: "incomparable", path: entries.foreign };
  }
  const listings = new Map<string, Uint8Array[]>();
  const identities = new Map<string, string>();
  const objectIds = new Map<string, string | null>();
  const read: PathIdentity[] = [];
  for (const path of paths) {
    const pathEntries = entries.entries.get(path) ?? [];
    const file = pathIdentity(worktree.path, path, listings);
    if (!file || pathEntries.some((entry) => !comparableEntry(entry))) {
      return { failure: "incomparable", path };
    }
    if (
      originals.has(path) &&
      (pathEntries.length > 0 || file.worktree !== ABSENT.worktree)
    ) {
      return { failure: "listing", path };
    }
    identities.set(path, file.legacy);
    objectIds.set(
      path,
      pathEntries.find((entry) => entry.stage === 0)?.objectId ?? null
    );
    read.push({
      index: pathEntries.map(entryText),
      path,
      worktree: file.worktree,
    });
  }
  return {
    changeDigest: changeDigestOf(
      worktree.path,
      worktree.changes,
      objectIds,
      identities
    ),
    paths: read,
  };
};

const sameIdentities = (
  left: readonly PathIdentity[],
  right: readonly PathIdentity[]
): boolean =>
  left.length === right.length &&
  left.every((item, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      item.path === other.path &&
      item.worktree === other.worktree &&
      item.index.join("\n") === other.index.join("\n")
    );
  });

const identityBaselinesPath = (
  commonGitDirectory: string,
  runId: string
): string =>
  assertNoSymlinkAncestors(
    commonGitDirectory,
    join(STATE_DIRECTORY, IDENTITY_DIRECTORY, `${requiredRunId(runId)}.json`)
  );

const DIGEST = /^[0-9a-f]{64}$/u;
const WORKTREE_IDENTITY =
  /^(?:absent|(?:file|symlink):[0-7]{4}:[0-9a-f]{64})$/u;
const INDEX_IDENTITY =
  /^(?:H (?:100644|100755|120000) (?:[0-9a-f]{40}|[0-9a-f]{64}) 0|M (?:100644|100755|120000) (?:[0-9a-f]{40}|[0-9a-f]{64}) [1-3])$/u;

const hasExactly = (
  value: unknown,
  keys: readonly string[]
): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  JSON.stringify(Object.keys(value).sort()) ===
    JSON.stringify([...keys].sort());

const validPath = (value: unknown): value is PathIdentity =>
  hasExactly(value, ["index", "path", "worktree"]) &&
  typeof value.path === "string" &&
  value.path !== "" &&
  typeof value.worktree === "string" &&
  WORKTREE_IDENTITY.test(value.worktree) &&
  Array.isArray(value.index) &&
  value.index.every(
    (entry) => typeof entry === "string" && INDEX_IDENTITY.test(entry)
  );

const validWorktree = (value: unknown): value is WorktreeIdentityBaseline =>
  hasExactly(value, ["changeDigest", "paths", "worktreePath"]) &&
  typeof value.changeDigest === "string" &&
  DIGEST.test(value.changeDigest) &&
  typeof value.worktreePath === "string" &&
  isAbsolute(value.worktreePath) &&
  Array.isArray(value.paths) &&
  value.paths.length > 0 &&
  value.paths.every(validPath) &&
  new Set(value.paths.map((item) => item.path)).size === value.paths.length;

// The record when it is exactly this version's shape for `runId`.
const validBaselines = (
  value: unknown,
  runId: string
): WorktreeIdentityBaselines | null => {
  if (
    !(
      hasExactly(value, ["kind", "runId", "schemaVersion", "worktrees"]) &&
      value.kind === IDENTITY_KIND &&
      value.runId === runId &&
      value.schemaVersion === 1 &&
      Array.isArray(value.worktrees) &&
      value.worktrees.every(validWorktree)
    )
  ) {
    return null;
  }
  const worktrees = value.worktrees as WorktreeIdentityBaseline[];
  const keys = new Set(
    worktrees.map((item) => `${item.worktreePath}\0${item.changeDigest}`)
  );
  return keys.size === worktrees.length
    ? (value as unknown as WorktreeIdentityBaselines)
    : null;
};

/**
 * The run's identity evidence, or null when there is none to use: no file,
 * as for a run an older runtime started, or one that is not exactly this
 * version's shape for this run. Never throws, so evidence that cannot be
 * read only leaves a checkout unproven.
 */
export const readIdentityBaselines = (
  lease: RunState
): WorktreeIdentityBaselines | null => {
  try {
    const path = identityBaselinesPath(lease.commonGitDirectory, lease.runId);
    if (!existsSync(path)) {
      return null;
    }
    const descriptor = openSync(path, NO_FOLLOW_READ_FLAGS);
    let text: string;
    try {
      if (!fstatSync(descriptor).isFile()) {
        return null;
      }
      text = readFileSync(descriptor, "utf8");
    } finally {
      closeSync(descriptor);
    }
    return validBaselines(JSON.parse(text), lease.runId);
  } catch {
    return null;
  }
};

// Writes the run's evidence atomically and removes every other file beside
// it: only the active run keeps identity evidence.
const writeIdentityBaselines = (
  lease: RunState,
  worktrees: readonly WorktreeIdentityBaseline[]
): void => {
  const path = identityBaselinesPath(lease.commonGitDirectory, lease.runId);
  const directory = dirname(path);
  ensureStateDirectory(lease.commonGitDirectory, directory);
  for (const name of readdirSync(directory)) {
    if (name !== basename(path)) {
      rmSync(join(directory, name), { force: true, recursive: true });
    }
  }
  if (worktrees.length === 0) {
    rmSync(path, { force: true });
    return;
  }
  const record: WorktreeIdentityBaselines = {
    kind: IDENTITY_KIND,
    runId: lease.runId,
    schemaVersion: 1,
    worktrees: [...worktrees].sort(
      (left, right) =>
        byteOrder(left.worktreePath, right.worktreePath) ||
        byteOrder(left.changeDigest, right.changeDigest)
    ),
  };
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  renameSync(temporaryPath, path);
};

// The evidence a capture records for `worktree` at the baseline whose
// change digest is `changeDigest`, or null when its reads cannot be
// compared or do not give that digest again.
const capturedPaths = (
  worktree: WorktreeInventory,
  changeDigest: string
): PathIdentity[] | null => {
  if (
    worktree.bare ||
    worktree.prunable ||
    worktree.changeDigest !== changeDigest ||
    !existsSync(worktree.path)
  ) {
    return null;
  }
  try {
    const read = readWorktreeIdentity(worktree);
    return "failure" in read || read.changeDigest !== changeDigest
      ? null
      : read.paths;
  } catch {
    return null;
  }
};

type Captures = readonly {
  changeDigest: string;
  worktree: WorktreeInventory;
}[];

// Do not publish additions with the removals. A failed commit would
// otherwise give previously unproven checkouts proof for a different state.
const stageBaselines = (
  previous: WorktreeIdentityBaselines | null,
  captures: Captures
) => {
  const retained = [...(previous?.worktrees ?? [])];
  const additions: WorktreeIdentityBaseline[] = [];
  for (const { changeDigest, worktree } of captures) {
    if (worktree.changes.length === 0) {
      continue;
    }
    const paths = capturedPaths(worktree, changeDigest);
    const index = retained.findIndex(
      (item) =>
        item.worktreePath === worktree.path &&
        item.changeDigest === changeDigest
    );
    const recorded = retained[index];
    if (recorded) {
      if (!(paths && sameIdentities(recorded.paths, paths))) {
        retained.splice(index, 1);
      }
    } else if (paths) {
      additions.push({ changeDigest, paths, worktreePath: worktree.path });
    }
  }
  return { additions, retained };
};

/**
 * Records identity evidence for each dirty checkout whose baseline is set
 * now, bound to the change digest that baseline records: loop start's
 * registrations, an accepted pause's, and an approved override's. It reads
 * each checkout again (`readWorktreeIdentity`) and records it only when
 * those reads give that digest again; a clean checkout needs none. Evidence
 * already recorded for the same checkout and digest stays only while this
 * capture gives the same evidence, so one record never stands for two
 * states the digest cannot tell apart. Callers hold the state lock. New proof is
 * optional, but retiring conflicting proof is not. Do that before accepting
 * the baseline: interruption on either side of the lease write can leave
 * proof missing, never a new baseline paired with the old proof or vice versa.
 */
export const recordIdentityBaselines = <T extends RunState>(
  lease: T,
  captures: Captures,
  accept: () => T = () => lease
): T => {
  const path = identityBaselinesPath(lease.commonGitDirectory, lease.runId);
  const previous = readIdentityBaselines(lease);
  if (!previous && lstatOrAbsent(path)) {
    throw new Error(
      "Cannot verify existing checkout identity evidence before accepting a new baseline."
    );
  }
  const { retained, additions } = stageBaselines(previous, captures);
  if (previous && retained.length !== previous.worktrees.length) {
    writeIdentityBaselines(lease, retained);
    const retired =
      retained.length === 0
        ? lstatOrAbsent(path) === null
        : JSON.stringify(readIdentityBaselines(lease)?.worktrees) ===
          JSON.stringify(retained);
    if (!retired) {
      throw new Error(
        "Cannot verify retirement of conflicting checkout identity evidence."
      );
    }
  }
  const written = accept();
  if (!previous || additions.length > 0) {
    try {
      writeIdentityBaselines(written, [...retained, ...additions]);
    } catch {
      // Missing new evidence only makes the checkout unproven.
    }
  }
  return written;
};

/** Removes the run's identity evidence, with its other per-run state. */
export const removeIdentityBaselines = (lease: RunState): void => {
  try {
    rmSync(identityBaselinesPath(lease.commonGitDirectory, lease.runId), {
      force: true,
    });
  } catch {
    // A later run's first capture removes it.
  }
};

/**
 * Why a dirty checkout is not proven unchanged from its baseline:
 * `baseline` when it differs from it (its change digest or its identity
 * evidence), `listing` when Git found a change its status left out, a
 * listed path changed after the status was read, or Git's index answer was
 * lost, `unrecorded` when the run recorded no identity evidence for that
 * baseline, as for a run an older runtime started, `incomparable` when it
 * holds a listed path whose identity cannot be compared, and `index` when
 * its index cannot be read whole or holds an entry marked assume-unchanged
 * or skip-worktree, which status and diff look away from, that is not
 * proven to match its file (`hiddenIndexChange`).
 */
export type UnchangedProofFailure =
  | "baseline"
  | "incomparable"
  | "index"
  | "listing"
  | "unrecorded";

export type UnchangedProof =
  | { proven: true }
  | { proven: false; reason: UnchangedProofFailure };

const NOT_FROM_BASELINE: UnchangedProof = {
  proven: false,
  reason: "baseline",
};

const unchangedProof = (
  lease: RunState,
  worktree: WorktreeInventory,
  baselineDigest: string | null
): UnchangedProof => {
  if (
    worktree.bare ||
    worktree.prunable ||
    worktree.changes.length === 0 ||
    worktree.changeDigest !== baselineDigest ||
    !existsSync(worktree.path)
  ) {
    return NOT_FROM_BASELINE;
  }
  // One whole read of the index gives every listed path's entries and
  // every entry the clean proof outside them must audit.
  let index: CompleteIndex;
  try {
    index = completeIndex(worktree.path);
  } catch {
    return { proven: false, reason: "listing" };
  }
  const read = readWorktreeIdentity(worktree, index);
  if ("failure" in read) {
    return { proven: false, reason: read.failure };
  }
  let whole = false;
  try {
    whole =
      read.changeDigest === worktree.changeDigest &&
      checkoutIsCleanOutside(
        worktree.path,
        read.paths.map((item) => item.path),
        index
      );
  } catch {
    whole = false;
  }
  if (!whole) {
    return {
      proven: false,
      reason: indexHidesChange(worktree.path, index) ? "index" : "listing",
    };
  }
  const baseline = readIdentityBaselines(lease)?.worktrees.find(
    (item) =>
      item.worktreePath === worktree.path &&
      item.changeDigest === baselineDigest
  );
  if (!baseline) {
    return { proven: false, reason: "unrecorded" };
  }
  return sameIdentities(baseline.paths, read.paths)
    ? { proven: true }
    : NOT_FROM_BASELINE;
};

/**
 * Whether the checkout `cwd`'s index, read whole, may hide a change from
 * status and diff (`hiddenIndexChange`), to say why a proof failed. A
 * failed question reads as false: the proof then says only that it cannot
 * tell.
 */
export const indexHidesChange = (
  cwd: string,
  index?: CompleteIndex
): boolean => {
  try {
    return hiddenIndexChange(cwd, index) !== null;
  } catch {
    return false;
  }
};

const proofs = new WeakMap<WorktreeInventory, Map<string, UnchangedProof>>();

/**
 * Whether a captured dirty checkout is proven unchanged from the baseline
 * whose change digest is `baselineDigest`: its change digest still is that
 * digest; its listed paths' identities, read again with every index entry
 * from one whole read of its index, give that digest again; Git's exit
 * codes find nothing staged, unstaged or untracked outside them, and that
 * index hides no change (`checkoutIsCleanOutside`), so no status listing cut
 * at an entry's end decides it; and the run recorded identity evidence when
 * it set that baseline, bound to that digest, which those identities equal
 * exactly. Anything else is not proven, with the reason. Finalization never
 * records evidence, so a proof asks each checkout once per capture and
 * baseline.
 */
export const provenUnchangedFrom = (
  lease: RunState,
  worktree: WorktreeInventory,
  baselineDigest: string | null | undefined
): UnchangedProof => {
  const key = `${lease.commonGitDirectory}\0${lease.runId}\0${baselineDigest ?? ""}`;
  let known = proofs.get(worktree);
  if (!known) {
    known = new Map();
    proofs.set(worktree, known);
  }
  let proof = known.get(key);
  if (!proof) {
    try {
      proof = unchangedProof(lease, worktree, baselineDigest ?? null);
    } catch {
      proof = { proven: false, reason: "incomparable" };
    }
    known.set(key, proof);
  }
  return proof;
};
