import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { targetContainsRevision } from "./cleanup-core.ts";
import { EXIT_CODES, SimpleChangesError, wrappedRefusal } from "./errors.ts";
import {
  completeLine,
  completeListing,
  completeObjectId,
  confirmedAbsent,
  LostGitAnswerError,
} from "./git-complete.ts";
import { sha256Json } from "./hash.ts";
import { locateRepository, parseWorktreeList } from "./inventory.ts";
import {
  readImmutableRecoveryEvent,
  recoveryHistoryDirectory,
  requiredRunId,
  STATE_DIRECTORY,
  targetFullRefs,
  withStateLock,
  writeImmutableRecoveryEvent,
} from "./loop-lease-core.ts";
import { readControllerLease } from "./loop-lease-mutation.ts";
import {
  checkoutEntry,
  linkedCheckoutDirectories,
} from "./managed-worktrees.ts";
import { assertNoSymlinkAncestors } from "./path-safety.ts";
import { type LoadedPolicy, loadPolicy, repositoryKindOf } from "./policy.ts";
import {
  REAL_HISTORY_ENVIRONMENT,
  runGit,
  runGitBytes,
  runInProcessGroup,
} from "./process.ts";
import {
  redactArgv,
  redactSecrets,
  URL_CREDENTIALS_PATTERN,
} from "./redact.ts";
import type { RefusalGuardId } from "./refusal-guards.ts";
import { validateSchema } from "./schema.ts";
import type { LoopLease, RepositoryKind } from "./types.ts";

// A release install is the outward step that puts a tagged skill where every
// agent on the machine runs it. It needs the user's approval, like a merge
// or a tag, so it happens outside `loop finalize`, which must finish without
// one. This module records the proof that it happened: the installed copy is
// byte for byte the tagged tree, and a named smoke command passed against
// it. It never writes the install itself.

/** Forks `update-local-forks discover` found, against the installed release. */
export interface ReleaseInstallForkSyncs {
  /** Forks already pinned at the installed release. */
  current: number;
  /** Forks still pinned to another commit: named follow-ups, never blockers. */
  pending: Array<{
    name: string;
    path: string;
    pin: string;
    repository: string | null;
  }>;
  reason: string;
  /** Forks in a linked worktree, which update in their primary checkout. */
  skippedLinkedWorktrees: number;
  status: "listed" | "not-checked" | "not-applicable";
}

export interface ReleaseInstallReceipt {
  agentId: string;
  /** Who approved installing this release. */
  approvedBy: string;
  forkSyncs: ReleaseInstallForkSyncs;
  install: { digest: string; files: number; path: string };
  kind: "release-install";
  recordedAt: string;
  repositoryKind: RepositoryKind | null;
  runId: string;
  schemaVersion: 1;
  skill: { name: string | null; path: string; tree: string };
  /** The argv that ran, redacted to its plainly safe arguments (`redactArgv`). */
  smoke: { command: string[]; exitCode: 0 };
  tag: { commit: string; name: string };
}

export interface ReleaseInstallInput {
  agentId: string;
  approvedBy: string;
  /** The parsed output of `update-local-forks discover --json`, if any. */
  forkDiscovery?: unknown;
  installPath: string;
  repositoryPath: string;
  runId: string;
  skillPath: string;
  smoke: string[];
  /** A caller may shorten, never extend, the ten-minute smoke deadline. */
  smokeTimeoutMs?: number;
  tag: string;
}

export interface ReleaseInstallResult {
  receipt: ReleaseInstallReceipt;
  receiptPath: string;
}

const RECEIPT_PATTERN = /^release-install-([0-9a-f]{64})\.json$/u;
const PIN_PATTERN = /^[0-9a-f]{7,64}$/u;
const TREE_ENTRY_PATTERN =
  /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]+)$/u;
const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;
const SKILL_NAME_PATTERN = /^name:[ \t]*["']?([A-Za-z0-9._-]+)["']?[ \t]*$/mu;
const TRAILING_SLASHES_PATTERN = /\/+$/u;
const OBJECT_FORMAT_PATTERN = /^(?:sha1|sha256)$/u;
const OBJECT_TYPE_PATTERN = /^(?:blob|tree|commit|tag)$/u;
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const FORKED_SKILL = "simple-changes";
const LISTED_DIFFERENCES = 20;

// A fixed order, independent of locale, so a digest never depends on it.
const byCodeUnit = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

const refused = (message: string, guard: RefusalGuardId): SimpleChangesError =>
  new SimpleChangesError(message, EXIT_CODES.unsafe, { guard });

const requiredText = (value: string, label: string): string => {
  const text = value.trim();
  if (!text) {
    throw new SimpleChangesError(`${label} is required.`, EXIT_CODES.usage);
  }
  return text;
};

/** A packaged skill path inside the tagged tree, in Git's form. */
const normalizedSkillPath = (input: string): string => {
  const path = requiredText(input, "--skill-path").replace(
    TRAILING_SLASHES_PATTERN,
    ""
  );
  if (
    isAbsolute(path) ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new SimpleChangesError(
      `--skill-path must be a repository-relative directory such as skills/<name>, not ${JSON.stringify(input)}.`,
      EXIT_CODES.usage
    );
  }
  return path;
};

const isInside = (parent: string, child: string): boolean => {
  const path = relative(parent, child);
  return (
    path === "" ||
    !(path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path))
  );
};

const realOrResolved = (path: string): string =>
  checkoutEntry(path) ? realpathSync(path) : resolve(path);

/**
 * Every place that holds this repository's files or Git data: its common
 * Git directory and each checkout that shares it, real paths. Git's
 * worktree listing is read whole per record, and each linked worktree's
 * record under the common directory's `worktrees/` is read too, so a
 * listing cut at a record's end still leaves no checkout out.
 */
const repositoryPlaces = (
  lease: Pick<LoopLease, "commonGitDirectory" | "primaryCheckout">,
  invokedFrom: string[]
): string[] => {
  const places = new Set(
    [lease.commonGitDirectory, lease.primaryCheckout, ...invokedFrom].map(
      realOrResolved
    )
  );
  const listing = completeListing(
    lease.primaryCheckout,
    ["worktree", "list", "--porcelain"],
    "\n\n",
    false
  );
  for (const worktree of parseWorktreeList(listing.stdout)) {
    places.add(worktree.path);
  }
  for (const { checkout } of linkedCheckoutDirectories(
    lease.commonGitDirectory
  )) {
    places.add(realOrResolved(checkout));
  }
  return [...places];
};

// A linked checkout moved outside Git still has a .git marker pointing to
// the source even though the common directory's backlink names its old path.
// Check every enclosing marker: a nested repository must not mask its parent.
const sourceCheckoutOf = (
  installPath: string,
  common: string
): string | undefined => {
  const source = realpathSync(common);
  let path = installPath;
  for (;;) {
    const marker = checkoutEntry(join(path, ".git"));
    if (marker) {
      if (!(marker.isDirectory() || marker.isFile())) {
        throw new Error("Cannot verify the enclosing Git checkout.");
      }
      if (locateRepository(path).repository.commonGitDirectory === source) {
        return path;
      }
    }
    const parent = dirname(path);
    if (path === parent) {
      return;
    }
    path = parent;
  }
};

/**
 * Why `installPath`, a real path, cannot be an install: it lies inside a
 * checkout or the Git directory of this repository, whose contents are
 * the repository's, not an install's. Null when it lies outside them all.
 */
const installInsideRepository = (
  lease: Pick<LoopLease, "commonGitDirectory" | "primaryCheckout">,
  installPath: string,
  invokedFrom: string[] = []
): string | null => {
  let place: string | undefined;
  try {
    const canonical = realpathSync(installPath);
    place =
      repositoryPlaces(lease, invokedFrom).find((path) =>
        isInside(path, canonical)
      ) ?? sourceCheckoutOf(canonical, lease.commonGitDirectory);
  } catch (error) {
    if (error instanceof SimpleChangesError) {
      throw error;
    }
    return "Could not verify checkout metadata and the install location. Check the worktree records and retry.";
  }
  return place
    ? `The install ${installPath} is inside this repository's checkout or Git directory at ${place}, so comparing it with the tag would prove nothing about an install.`
    : null;
};

type ObjectHasher = (type: "blob" | "tree", bytes: Buffer) => string;

// Every Git answer that decides a receipt or a delivery is read whole
// (git-complete.ts): one lost or cut short is asked again, then refused, so
// it never stands in for a tag, tree, or target it does not name. Each is
// read from real history (`REAL_HISTORY_ENVIRONMENT`), so a replacement ref
// or graft left from local inspection never shows another commit's tree or
// parents in place of the tag's.
const objectHasher = (cwd: string): ObjectHasher => {
  const format = completeLine(
    cwd,
    ["rev-parse", "--show-object-format"],
    OBJECT_FORMAT_PATTERN,
    REAL_HISTORY_ENVIRONMENT
  ).line;
  if (!format) {
    throw refused(
      "Could not read this repository's object format; retry the command.",
      "release-tree-unreadable"
    );
  }
  return (type, bytes) =>
    createHash(format)
      .update(`${type} ${bytes.length}\0`)
      .update(bytes)
      .digest("hex");
};

interface TreeNode {
  directories: Map<string, TreeNode>;
  files: Map<string, { mode: string; objectId: string }>;
}

// Git orders tree entries by name bytes, with a directory compared as if
// its name ended in "/".
const treeOrder = (left: { key: Buffer }, right: { key: Buffer }): number =>
  Buffer.compare(left.key, right.key);

// The tree ID Git would give these entries, built the way Git builds trees.
const treeObjectId = (node: TreeNode, hash: ObjectHasher): string => {
  const entries = [
    ...[...node.files].map(([name, file]) => ({
      key: Buffer.from(name),
      mode: file.mode,
      name,
      objectId: file.objectId,
    })),
    ...[...node.directories].map(([name, child]) => ({
      key: Buffer.from(`${name}/`),
      mode: "40000",
      name,
      objectId: treeObjectId(child, hash),
    })),
  ].sort(treeOrder);
  return hash(
    "tree",
    Buffer.concat(
      entries.flatMap((entry) => [
        Buffer.from(`${entry.mode} ${entry.name}\0`),
        Buffer.from(entry.objectId, "hex"),
      ])
    )
  );
};

/**
 * Every file in the tagged skill tree, by path, with its blob ID. The
 * listing must rebuild the exact tree ID, so a listing cut short at an
 * entry's end, which would hide a file the install also lacks, is refused.
 */
const taggedFiles = (
  cwd: string,
  tree: string,
  hash: ObjectHasher
): Map<string, string> => {
  const listing = completeListing(
    cwd,
    ["ls-tree", "-r", "-z", tree],
    "\0",
    false,
    REAL_HISTORY_ENVIRONMENT
  );
  const files = new Map<string, string>();
  const root: TreeNode = { directories: new Map(), files: new Map() };
  for (const entry of listing.stdout.split("\0").filter(Boolean)) {
    const match = TREE_ENTRY_PATTERN.exec(entry);
    if (!match) {
      throw refused(
        `Could not read the tagged skill tree entry ${JSON.stringify(entry)}; retry the command.`,
        "release-tree-unreadable"
      );
    }
    const [, mode, type, objectId, path] = match;
    if (type !== "blob" || !(mode === "100644" || mode === "100755")) {
      throw refused(
        `The tagged skill holds ${path} as ${mode} ${type}; a packaged skill holds only regular files, so its install cannot be proven byte for byte.`,
        "release-install-not-regular"
      );
    }
    files.set(path as string, objectId as string);
    const parts = (path as string).split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let child = node.directories.get(part);
      if (!child) {
        child = { directories: new Map(), files: new Map() };
        node.directories.set(part, child);
      }
      node = child;
    }
    node.files.set(parts.at(-1) as string, {
      mode: mode as string,
      objectId: objectId as string,
    });
  }
  if (treeObjectId(root, hash) !== tree) {
    throw refused(
      `The listing of the tagged skill tree ${tree} did not come back whole; retry the command.`,
      "release-tree-unreadable"
    );
  }
  return files;
};

/** Every file in the installed copy, by path, with its blob ID. */
const installedFiles = (
  root: string,
  hash: ObjectHasher
): Map<string, string> => {
  const files = new Map<string, string>();
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory).sort(byCodeUnit)) {
      const path = join(directory, name);
      const status = lstatSync(path);
      const relativePath = relative(root, path).split(sep).join("/");
      if (status.isDirectory()) {
        walk(path);
      } else if (status.isFile()) {
        files.set(relativePath, hash("blob", readFileSync(path)));
      } else {
        throw refused(
          `The installed copy holds ${relativePath}, which is not a regular file or directory; a packaged skill holds only regular files.`,
          "release-install-not-regular"
        );
      }
    }
  };
  walk(root);
  return files;
};

/** The digest an install receipt binds: every installed path and blob ID. */
export const installDigest = (files: Map<string, string>): string =>
  sha256Json(
    [...files.entries()].sort(([left], [right]) => byCodeUnit(left, right))
  );

const differences = (
  tagged: Map<string, string>,
  installed: Map<string, string>
): string[] => {
  const lines: string[] = [];
  for (const [path, objectId] of tagged) {
    const copy = installed.get(path);
    if (copy === undefined) {
      lines.push(`missing ${path}`);
    } else if (copy !== objectId) {
      lines.push(`changed ${path}`);
    }
  }
  for (const path of installed.keys()) {
    if (!tagged.has(path)) {
      lines.push(`extra ${path}`);
    }
  }
  return lines.sort(byCodeUnit);
};

const describeDifferences = (lines: string[]): string =>
  `${lines.slice(0, LISTED_DIFFERENCES).join("; ")}${lines.length > LISTED_DIFFERENCES ? `; and ${lines.length - LISTED_DIFFERENCES} more` : ""}`;

/**
 * The installed copy's digest and file count, or the reason it does not
 * match the tagged tree, naming each difference, or cannot be read.
 */
export const inspectInstalledCopy = (
  cwd: string,
  tree: string,
  installPath: string
): { digest: string; files: number } | { reason: string } => {
  let tagged: Map<string, string>;
  let installed: Map<string, string>;
  try {
    const hash = objectHasher(cwd);
    tagged = taggedFiles(cwd, tree, hash);
    installed = installedFiles(installPath, hash);
  } catch (error) {
    return { reason: (error as Error).message };
  }
  const lines = differences(tagged, installed);
  if (lines.length > 0) {
    return {
      reason: `The installed copy at ${installPath} is not byte for byte the tagged skill tree: ${describeDifferences(lines)}.`,
    };
  }
  return { digest: installDigest(installed), files: installed.size };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The forks `update-local-forks discover --json` listed, compared with the
 * installed release commit. It discovers forks of Simple Changes only, so
 * another skill's release has none to list. Never a blocker.
 */
export const forkSyncFollowUps = (
  discovery: unknown,
  skillName: string | null,
  releaseCommit: string
): ReleaseInstallForkSyncs => {
  const none = {
    current: 0,
    pending: [],
    skippedLinkedWorktrees: 0,
  };
  if (discovery === undefined) {
    return {
      ...none,
      reason:
        "No fork discovery was given. Pass the output of `update-local-forks discover --json` as --fork-discovery to list forks still pinned to an older release.",
      status: "not-checked",
    };
  }
  if (!(isRecord(discovery) && Array.isArray(discovery.forks))) {
    throw new SimpleChangesError(
      "--fork-discovery must be the JSON that `update-local-forks discover --json` printed, with a forks list.",
      EXIT_CODES.usage
    );
  }
  const forks = discovery.forks.map((fork) => {
    if (
      !(
        isRecord(fork) &&
        typeof fork.name === "string" &&
        typeof fork.path === "string" &&
        typeof fork.pin === "string" &&
        PIN_PATTERN.test(fork.pin) &&
        (fork.repository === null ||
          (isRecord(fork.repository) &&
            typeof fork.repository.root === "string" &&
            typeof fork.repository.linkedWorktree === "boolean"))
      )
    ) {
      throw new SimpleChangesError(
        `--fork-discovery lists a fork this release cannot read: ${JSON.stringify(fork)}.`,
        EXIT_CODES.usage
      );
    }
    return {
      linkedWorktree:
        isRecord(fork.repository) && fork.repository.linkedWorktree === true,
      name: fork.name,
      path: fork.path,
      pin: fork.pin,
      repository: isRecord(fork.repository)
        ? (fork.repository.root as string)
        : null,
    };
  });
  if (skillName !== FORKED_SKILL) {
    return {
      ...none,
      reason: `update-local-forks discovers forks of ${FORKED_SKILL} only, and this release installs ${skillName ?? "a skill with no readable name"}.`,
      status: "not-applicable",
    };
  }
  const primaries = forks.filter((fork) => !fork.linkedWorktree);
  const pending = primaries
    .filter((fork) => !releaseCommit.startsWith(fork.pin))
    .map(({ name, path, pin, repository }) => ({ name, path, pin, repository }))
    .sort((left, right) => byCodeUnit(left.path, right.path));
  return {
    current: primaries.length - pending.length,
    pending,
    reason:
      pending.length === 0
        ? "Every discovered fork is pinned at the installed release."
        : "Each pending fork syncs under its own repository's policy with update-local-forks; a pending sync never counts against this release's delivery.",
    skippedLinkedWorktrees: forks.length - primaries.length,
    status: "listed",
  };
};

// The skill's name from its tagged SKILL.md, whose bytes must hash to the
// blob ID Git named, so a file cut short never reads as another name.
const skillNameAt = (
  cwd: string,
  commit: string,
  skillPath: string,
  hash: ObjectHasher
): string | null => {
  const blob = completeObjectId(
    cwd,
    `${commit}:${skillPath}/SKILL.md`,
    [],
    REAL_HISTORY_ENVIRONMENT
  );
  if (!blob) {
    return null;
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = runGitBytes(
      cwd,
      ["cat-file", "blob", blob],
      REAL_HISTORY_ENVIRONMENT
    );
    if (result.exitCode !== 0) {
      return null;
    }
    if (hash("blob", result.stdout) === blob) {
      const text = result.stdout.toString("utf8");
      const frontmatter = FRONTMATTER_PATTERN.exec(text)?.[1] ?? "";
      return SKILL_NAME_PATTERN.exec(frontmatter)?.[1] ?? null;
    }
  }
  throw new LostGitAnswerError(
    `git cat-file blob ${blob} twice gave bytes that do not hash to that ID, so the answer was cut short.`
  );
};

/** The commit a release tag names, when the tag exists locally. */
export const releaseTagCommit = (cwd: string, tag: string): string | null =>
  completeObjectId(
    cwd,
    `refs/tags/${tag}^{commit}`,
    [],
    REAL_HISTORY_ENVIRONMENT
  );

// The run's target as it is now, each candidate ref read whole.
const currentTarget = (lease: LoopLease): string | null => {
  for (const ref of targetFullRefs(lease)) {
    const revision = completeObjectId(
      lease.primaryCheckout,
      `${ref}^{commit}`,
      [],
      REAL_HISTORY_ENVIRONMENT
    );
    if (revision) {
      return revision;
    }
  }
  return null;
};

// The tree a commit holds at `skillPath`, or null when it holds none.
const skillTreeAt = (
  cwd: string,
  commit: string,
  skillPath: string
): string | null => {
  const tree = completeObjectId(
    cwd,
    `${commit}:${skillPath}`,
    [],
    REAL_HISTORY_ENVIRONMENT
  );
  return tree &&
    completeLine(
      cwd,
      ["cat-file", "-t", tree],
      OBJECT_TYPE_PATTERN,
      REAL_HISTORY_ENVIRONMENT
    ).line === "tree"
    ? tree
    : null;
};

const smokeCommand = (smoke: string[]): string[] => {
  if (
    smoke.length === 0 ||
    smoke.some((part) => typeof part !== "string" || part.length === 0)
  ) {
    throw new SimpleChangesError(
      '--smoke must be a non-empty JSON array of non-empty strings, such as ["bun","scripts/simple-changes.ts","skill","check"].',
      EXIT_CODES.usage
    );
  }
  return smoke;
};

/**
 * `message`, about why the smoke command could not run, as it may be shown:
 * every argument `redactArgv` replaced becomes its recorded form, longest
 * first, so none is left half replaced inside a longer one; then URL
 * credentials and likely credentials are removed.
 */
const redactSmokeMessage = (
  message: string,
  smoke: string[],
  recorded: string[]
): string => {
  const replaced = smoke
    .map((part, index) => ({ part, shown: recorded[index] as string }))
    .filter(({ part, shown }) => part !== shown)
    .sort((left, right) => right.part.length - left.part.length);
  let redacted = message;
  for (const { part, shown } of replaced) {
    redacted = redacted.split(part).join(shown);
  }
  return redactSecrets(
    redacted.replace(URL_CREDENTIALS_PATTERN, "$1[REDACTED]@")
  );
};

/**
 * Runs the smoke command as given, in the installed copy, and refuses unless
 * it exits 0. Only `recorded`, its redacted form, ever reaches a receipt or
 * an error. Its output is read and dropped, never kept, shown, or passed
 * through, so a credential in the argv or the output is used but never kept
 * or shown; a failing command's refusal says where to run it again to see
 * its output.
 */
const runSmoke = async (
  smoke: string[],
  recorded: string[],
  installPath: string,
  timeoutMs = 600_000
): Promise<void> => {
  const [command, ...args] = smoke as [string, ...string[]];
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 600_000
  ) {
    throw new SimpleChangesError(
      "Invalid release smoke deadline.",
      EXIT_CODES.usage
    );
  }
  let exitCode: number;
  let timedOut: boolean | undefined;
  try {
    ({ exitCode, timedOut } = await runInProcessGroup(
      command,
      args,
      installPath,
      () => undefined,
      {
        discardOutput: true,
        environment: {},
        streamOutputToStderr: false,
        timeoutMs,
      }
    ));
  } catch (error) {
    // biome-ignore lint/style/useErrorCause: the cause would carry the argv unredacted.
    throw new SimpleChangesError(
      `The smoke command ${JSON.stringify(recorded)} could not run in ${installPath}: ${redactSmokeMessage((error as Error).message, smoke, recorded)}`,
      ...wrappedRefusal(error, "release-smoke-failed")
    );
  }
  if (timedOut) {
    throw refused(
      `Smoke check in ${installPath} did not finish within ${timeoutMs} ms; no install receipt was recorded. Check for processes that left the command group before retrying.`,
      "release-smoke-failed"
    );
  }
  if (exitCode !== 0) {
    throw refused(
      `The smoke command ${JSON.stringify(recorded)} exited ${exitCode} in ${installPath}; no install receipt was recorded. Its output is never shown or kept; to inspect it, ask the user to run the smoke command they approved in ${installPath}.`,
      "release-smoke-failed"
    );
  }
};

/** Where one install receipt lives in its run's history. */
const receiptPathFor = (lease: LoopLease, digest: string): string =>
  resolve(
    recoveryHistoryDirectory(lease.commonGitDirectory, lease.runId),
    `release-install-${digest}.json`
  );

/**
 * Records that an approved install of a tagged release is byte for byte the
 * tagged skill tree and passed its smoke command. Only the run's active
 * controller may record one; it refuses a tag that is not on the run's
 * target, an install that differs by any file, and a failing smoke command.
 */
export const recordReleaseInstall = async (
  input: ReleaseInstallInput
): Promise<ReleaseInstallResult> => {
  const approvedBy = requiredText(input.approvedBy, "--approved-by");
  const tag = requiredText(input.tag, "--tag");
  const skillPath = normalizedSkillPath(input.skillPath);
  const smoke = smokeCommand(input.smoke);
  const recordedSmoke = redactArgv(smoke);
  const lease = readControllerLease(
    input.repositoryPath,
    input.runId,
    input.agentId
  );
  const cwd = lease.primaryCheckout;
  if (
    runGit(cwd, ["check-ref-format", `refs/tags/${tag}`], true).exitCode !== 0
  ) {
    throw new SimpleChangesError(
      `--tag ${JSON.stringify(tag)} is not a valid tag name.`,
      EXIT_CODES.usage
    );
  }
  if (
    !(
      existsSync(input.installPath) &&
      lstatSync(input.installPath).isDirectory()
    )
  ) {
    throw refused(
      `The install ${input.installPath} is not a directory. Install the release with the user's approval first, then record it.`,
      "release-install-missing"
    );
  }
  const installPath = realpathSync(input.installPath);
  const inside = installInsideRepository(lease, installPath, [
    input.repositoryPath,
  ]);
  if (inside) {
    throw refused(inside, "release-install-path-unsafe");
  }
  const commit = releaseTagCommit(cwd, tag);
  if (!commit) {
    throw refused(
      `No local tag ${tag} names a commit. Tag the release with release-tag first.`,
      "release-install-missing"
    );
  }
  const target = currentTarget(lease);
  if (
    !(
      target &&
      targetContainsRevision(cwd, target, commit, REAL_HISTORY_ENVIRONMENT)
    )
  ) {
    throw refused(
      `Tag ${tag} (${commit}) is not on ${lease.targetRef}. Install only a release the target branch contains.`,
      "release-install-missing"
    );
  }
  const tree = skillTreeAt(cwd, commit, skillPath);
  if (!tree) {
    throw refused(
      `Tag ${tag} has no directory ${skillPath}.`,
      "release-install-missing"
    );
  }
  const before = inspectInstalledCopy(cwd, tree, installPath);
  if ("reason" in before) {
    throw refused(before.reason, "release-install-mismatch");
  }
  const skillName = skillNameAt(cwd, commit, skillPath, objectHasher(cwd));
  const forkSyncs = forkSyncFollowUps(input.forkDiscovery, skillName, commit);
  await runSmoke(smoke, recordedSmoke, installPath, input.smokeTimeoutMs);
  const after = inspectInstalledCopy(cwd, tree, installPath);
  if ("reason" in after || after.digest !== before.digest) {
    throw refused(
      `The installed copy at ${installPath} changed while its smoke command ran; no install receipt was recorded.`,
      "release-install-mismatch"
    );
  }
  return withStateLock(lease.commonGitDirectory, "release-install", () => {
    const current = readControllerLease(
      input.repositoryPath,
      input.runId,
      input.agentId
    );
    // Smoke can take long enough for the checkout set to change. Require
    // current proof at the write boundary as well as before invoking it.
    const changed = installInsideRepository(current, installPath, [
      input.repositoryPath,
    ]);
    if (changed) {
      throw refused(changed, "release-install-path-unsafe");
    }
    const receipt = validateSchema<ReleaseInstallReceipt>(
      "release-install-receipt",
      {
        agentId: current.ownerAgentId,
        approvedBy,
        forkSyncs,
        install: {
          digest: after.digest,
          files: after.files,
          path: installPath,
        },
        kind: "release-install",
        recordedAt: new Date().toISOString(),
        repositoryKind: repositoryKindOf(
          loadPolicy(cwd, { commonGitDirectory: current.commonGitDirectory })
        ),
        runId: current.runId,
        schemaVersion: 1,
        skill: { name: skillName, path: skillPath, tree },
        smoke: { command: recordedSmoke, exitCode: 0 },
        tag: { commit, name: tag },
      }
    );
    const receiptPath = receiptPathFor(current, sha256Json(receipt));
    writeImmutableRecoveryEvent(receiptPath, receipt);
    return { receipt, receiptPath };
  });
};

/**
 * Every install receipt this run's history holds, newest first. A file that
 * is not one `release-install` wrote for this run, under its own digest, is
 * skipped: it proves nothing, so the run reads as having no install.
 */
export const readReleaseInstallReceipts = (
  lease: Pick<LoopLease, "commonGitDirectory" | "runId">
): Array<{ path: string; receipt: ReleaseInstallReceipt }> => {
  const directory = recoveryHistoryDirectory(
    lease.commonGitDirectory,
    lease.runId
  );
  if (!existsSync(directory)) {
    return [];
  }
  const receipts: Array<{ path: string; receipt: ReleaseInstallReceipt }> = [];
  for (const name of readdirSync(directory)) {
    const digest = RECEIPT_PATTERN.exec(name)?.[1];
    if (!digest) {
      continue;
    }
    const path = resolve(directory, name);
    try {
      const receipt = validateSchema<ReleaseInstallReceipt>(
        "release-install-receipt",
        readImmutableRecoveryEvent<object>(path)
      );
      if (receipt.runId === lease.runId && sha256Json(receipt) === digest) {
        receipts.push({ path, receipt });
      }
    } catch {
      // Not a receipt this command wrote; it proves nothing.
    }
  }
  return receipts.sort((left, right) =>
    right.receipt.recordedAt.localeCompare(left.receipt.recordedAt)
  );
};

// `<common-git-dir>/simple-changes/opening-repository-kind/<run-id>.json`:
// a sidecar of its own, so `loop start` leaves the run's history as before.
const OPENING_KIND_DIRECTORY = "opening-repository-kind";
const REPOSITORY_KINDS: ReadonlySet<unknown> = new Set([
  "application",
  "skill",
  "library",
]);

interface OpeningRepositoryKindRecord {
  kind: "opening-repository-kind";
  recordedAt: string;
  repositoryKind: RepositoryKind | null;
  runId: string;
  schemaVersion: 1;
}

/** A kind, none, or `unknown` when the kind a run opened under is unreadable. */
export type OpeningRepositoryKind = RepositoryKind | null | "unknown";

const openingKindPath = (
  lease: Pick<LoopLease, "commonGitDirectory" | "runId">
): string =>
  assertNoSymlinkAncestors(
    lease.commonGitDirectory,
    join(
      STATE_DIRECTORY,
      OPENING_KIND_DIRECTORY,
      `${requiredRunId(lease.runId)}.json`
    )
  );

/**
 * Records, as `loop start` opens a run, the repository kind its policy
 * names, so a policy rewritten during the run never removes the delivery
 * rule the run opened under. It is a sidecar file of its own, so the lease
 * keeps the shape older runtimes read.
 */
export const recordOpeningRepositoryKind = (
  lease: Pick<LoopLease, "commonGitDirectory" | "createdAt" | "runId">,
  policy: Pick<LoadedPolicy, "source" | "value">
): void => {
  writeImmutableRecoveryEvent<OpeningRepositoryKindRecord>(
    openingKindPath(lease),
    {
      kind: "opening-repository-kind",
      recordedAt: lease.createdAt,
      repositoryKind: repositoryKindOf(policy),
      runId: lease.runId,
      schemaVersion: 1,
    }
  );
};

// The kind `loop start` recorded, or undefined only for a missing
// record. A present but unreadable record must keep the install requirement.
const recordedOpeningKind = (
  lease: Pick<LoopLease, "commonGitDirectory" | "runId">
): OpeningRepositoryKind | undefined => {
  try {
    const path = openingKindPath(lease);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) {
      return;
    }
    if (!info.isFile()) {
      return "unknown";
    }
    const record =
      readImmutableRecoveryEvent<Partial<OpeningRepositoryKindRecord>>(path);
    if (
      record.schemaVersion === 1 &&
      record.kind === "opening-repository-kind" &&
      typeof record.recordedAt === "string" &&
      Number.isFinite(Date.parse(record.recordedAt)) &&
      record.runId === lease.runId &&
      (record.repositoryKind === null ||
        REPOSITORY_KINDS.has(record.repositoryKind))
    ) {
      return record.repositoryKind;
    }
  } catch {
    // Do not fall back to a target that may predate the saved policy.
  }
  return "unknown";
};

// The kind the policy committed at the run's pinned opening target names,
// its bytes checked against their blob ID. A runtime before 0.34.0 opens no
// run under a policy that names a kind, so this decides only for a record
// lost since. A policy proven absent, or one without the key, names none;
// anything failed, lost, or unreadable is `unknown`.
const committedOpeningKind = (
  lease: Pick<LoopLease, "primaryCheckout" | "targetRevision">
): OpeningRepositoryKind => {
  const cwd = lease.primaryCheckout;
  try {
    const found = completeLine(
      cwd,
      [
        "rev-parse",
        "--verify",
        "--quiet",
        `${lease.targetRevision}:.simple-changes.json`,
      ],
      OBJECT_ID_PATTERN,
      REAL_HISTORY_ENVIRONMENT
    );
    if (found.line === null) {
      // Exit 1 says no such object, but so does a commit Git cannot read.
      // The policy is absent only when, besides, a listing of the commit's
      // tree succeeds and names no policy file; anything else is unknown.
      const listed =
        found.exitCode === 1 &&
        completeListing(
          cwd,
          [
            "ls-tree",
            "-z",
            "--full-tree",
            "--name-only",
            lease.targetRevision,
            "--",
            ".simple-changes.json",
          ],
          "\0",
          true,
          REAL_HISTORY_ENVIRONMENT
        );
      // Empty output alone can be a lost listing. Require a direct miss
      // and a complete, independently framed response for that exact path.
      return listed &&
        !found.stderr &&
        listed.exitCode === 0 &&
        !listed.stderr &&
        listed.stdout === "" &&
        confirmedAbsent(
          cwd,
          lease.targetRevision,
          ".simple-changes.json",
          REAL_HISTORY_ENVIRONMENT
        )
        ? null
        : "unknown";
    }
    const blob = found.line;
    const hash = objectHasher(cwd);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = runGitBytes(
        cwd,
        ["cat-file", "blob", blob],
        REAL_HISTORY_ENVIRONMENT
      );
      if (result.exitCode === 0 && hash("blob", result.stdout) === blob) {
        const policy = JSON.parse(result.stdout.toString("utf8")) as unknown;
        if (!isRecord(policy)) {
          return "unknown";
        }
        const kind = policy.repositoryKind;
        if (kind === undefined) {
          return null;
        }
        return REPOSITORY_KINDS.has(kind)
          ? (kind as RepositoryKind)
          : "unknown";
      }
    }
  } catch {
    // Unreadable reads as unknown.
  }
  return "unknown";
};

/** The repository kind the run opened under, as finalization reads it. */
export const openingRepositoryKind = (
  lease: Pick<
    LoopLease,
    "commonGitDirectory" | "primaryCheckout" | "runId" | "targetRevision"
  >
): OpeningRepositoryKind => {
  const recorded = recordedOpeningKind(lease);
  return recorded === undefined ? committedOpeningKind(lease) : recorded;
};

/**
 * What a finalization reports about the release install. Present only when
 * the policy names `skill`, now or when the run opened, or the run recorded
 * an install.
 */
export interface ReleaseInstallDelivery {
  /** The chosen receipt's fork follow-ups; never counted against delivery. */
  forkSyncs: ReleaseInstallForkSyncs | null;
  installPath: string | null;
  /** The kind the run opened under; see `openingRepositoryKind`. */
  openingRepositoryKind: OpeningRepositoryKind;
  reason: string;
  receiptPath: string | null;
  /** The kind the policy names now. */
  repositoryKind: RepositoryKind | null;
  /**
   * Whether verified delivery needs the install: the policy names `skill`
   * now or did when the run opened, or that opening kind is unreadable.
   */
  required: boolean;
  status: "verified" | "missing" | "not-matching";
  tag: string | null;
  /** Delivery to the target alone, as `deliveryStatus` reports it elsewhere. */
  targetDelivery: "verified" | "unverified";
}

// Why a recorded install no longer proves this run's delivery, or null.
const installMismatch = (
  lease: LoopLease,
  receipt: ReleaseInstallReceipt
): string | null => {
  const cwd = lease.primaryCheckout;
  const delivered = lease.shipmentOutcome?.receipt.targetRevision;
  if (!delivered) {
    return "The run recorded no shipment outcome, so no install can contain its delivery.";
  }
  if (releaseTagCommit(cwd, receipt.tag.name) !== receipt.tag.commit) {
    return `Tag ${receipt.tag.name} no longer names ${receipt.tag.commit}.`;
  }
  // The receipt's tree is checked against the tag, never trusted, so one
  // recorded from anything but the tag's own tree proves nothing.
  const tree = skillTreeAt(cwd, receipt.tag.commit, receipt.skill.path);
  if (tree !== receipt.skill.tree) {
    return `Tag ${receipt.tag.name} holds ${receipt.skill.path} as ${tree ?? "no directory"}, not the recorded skill tree ${receipt.skill.tree}.`;
  }
  if (
    !targetContainsRevision(
      cwd,
      receipt.tag.commit,
      delivered,
      REAL_HISTORY_ENVIRONMENT
    )
  ) {
    return `The installed release ${receipt.tag.name} does not contain this run's delivery at ${delivered}; install a release tagged at or after it.`;
  }
  const target = currentTarget(lease);
  if (
    !(
      target &&
      targetContainsRevision(
        cwd,
        target,
        receipt.tag.commit,
        REAL_HISTORY_ENVIRONMENT
      )
    )
  ) {
    return `Tag ${receipt.tag.name} is no longer on ${lease.targetRef}.`;
  }
  const inside = installInsideRepository(lease, receipt.install.path);
  if (inside) {
    return inside;
  }
  const copy = inspectInstalledCopy(cwd, tree, receipt.install.path);
  if ("reason" in copy) {
    return copy.reason;
  }
  return copy.digest === receipt.install.digest
    ? null
    : `The installed copy at ${receipt.install.path} changed after its receipt was recorded.`;
};

// Why delivery does or does not depend on the install, when the current
// policy alone does not say.
const kindNote = (
  repositoryKind: RepositoryKind | null,
  openingKind: OpeningRepositoryKind
): string => {
  if (repositoryKind === "skill") {
    return "";
  }
  if (openingKind === "skill") {
    return ' The run opened while the policy named repositoryKind "skill", so delivery still depends on the install.';
  }
  if (openingKind === "unknown") {
    return " The repository kind the run opened under could not be read, so delivery depends on the install, as in a skill repository.";
  }
  return ' This repository\'s policy does not name repositoryKind "skill", now or when the run opened, so delivery does not depend on the install.';
};

const MISSING_INSTALL_REASON =
  "No release install receipt was recorded in this run. In a skill repository, delivery is verified only once a release containing this run's delivery is installed with the user's approval and recorded with `release-install` before finalizing. A merge that is not released and installed reaches no one yet.";

/**
 * The delivery status a finalization reports, and its `releaseInstall`
 * field. In a `skill` repository, delivery to the target is reported
 * `verified` only with a recorded install that still matches its tag and
 * contains the run's delivery. The stricter of the kind the run opened
 * under and the current one applies, so removing `skill` during the run
 * keeps the rule. Any other kind, or none, keeps today's status, and
 * without an install receipt the receipt is unchanged. It never adds a
 * blocker, and an error reads as no proof.
 */
export const releaseInstallDelivery = (
  lease: LoopLease,
  policy: Pick<LoadedPolicy, "source" | "value">,
  targetDelivered: boolean
): {
  deliveryStatus: "verified" | "unverified";
  field: { releaseInstall?: ReleaseInstallDelivery };
} => {
  const repositoryKind = repositoryKindOf(policy);
  const openingKind = openingRepositoryKind(lease);
  const required =
    repositoryKind === "skill" ||
    openingKind === "skill" ||
    openingKind === "unknown";
  let receipts: Array<{ path: string; receipt: ReleaseInstallReceipt }> = [];
  try {
    receipts = readReleaseInstallReceipts(lease);
  } catch {
    // An unreadable history proves no install.
  }
  const targetDelivery = targetDelivered ? "verified" : "unverified";
  if (!required && receipts.length === 0) {
    return { deliveryStatus: targetDelivery, field: {} };
  }
  const checked = receipts.map((entry) => {
    let mismatch: string | null;
    try {
      mismatch = installMismatch(lease, entry.receipt);
    } catch (error) {
      mismatch = `The install could not be checked: ${(error as Error).message}`;
    }
    return { ...entry, mismatch };
  });
  const chosen =
    checked.find((entry) => entry.mismatch === null) ?? checked[0] ?? null;
  let status: ReleaseInstallDelivery["status"] = "missing";
  if (chosen) {
    status = chosen.mismatch === null ? "verified" : "not-matching";
  }
  let reason = MISSING_INSTALL_REASON;
  if (chosen) {
    reason =
      chosen.mismatch ??
      `The installed copy of ${chosen.receipt.tag.name} at ${chosen.receipt.install.path} matches the tag byte for byte and passed its smoke command.`;
  }
  reason = `${reason}${kindNote(repositoryKind, openingKind)}`;
  return {
    deliveryStatus:
      targetDelivered && (!required || status === "verified")
        ? "verified"
        : "unverified",
    field: {
      releaseInstall: {
        forkSyncs: chosen?.receipt.forkSyncs ?? null,
        installPath: chosen?.receipt.install.path ?? null,
        openingRepositoryKind: openingKind,
        reason,
        receiptPath: chosen?.path ?? null,
        repositoryKind,
        required,
        status,
        tag: chosen?.receipt.tag.name ?? null,
        targetDelivery,
      },
    },
  };
};

/**
 * Whether the run delivered to its target, whatever the install says: the
 * finished source claims a verified delivery releases depend on the target
 * alone.
 */
export const targetDeliveryVerified = (receipt: {
  deliveryStatus: "verified" | "unverified";
  releaseInstall?: Pick<ReleaseInstallDelivery, "targetDelivery">;
}): boolean =>
  receipt.deliveryStatus === "verified" ||
  receipt.releaseInstall?.targetDelivery === "verified";
