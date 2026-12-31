import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import { resolve, sep } from "node:path";
import { inspectChangelogCoordination } from "./changelog-coordination.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { inspectPreset, presetPolicy } from "./full-self-drive.ts";
import { checkoutIsClean, completeListing } from "./git-complete.ts";
import { gitReportedPath, verifiedGitDirectories } from "./git-location.ts";
import { sha256 } from "./hash.ts";
import { objectStoreHealth } from "./object-store.ts";
import { assertSafeRelativePath } from "./path-safety.ts";
import { loadPolicy } from "./policy.ts";
import { type CommandResult, runGit, runGitConcurrently } from "./process.ts";
import { validateSchema } from "./schema.ts";
import type {
  BranchInventory,
  Capability,
  GitChange,
  RemoteBinding,
  RepositoryInventory,
  SnapshotComparison,
  StashInventory,
  WorktreeInventory,
} from "./types.ts";

interface RawWorktree {
  bare: boolean;
  branch: string | null;
  detached: boolean;
  headSha: string | null;
  locked: boolean;
  path: string;
  prunable: boolean;
}

const ZERO_SHA_PATTERN = /^0+$/u;
const WORKTREE_BLOCK_PATTERN = /\n\n+/u;
const TRAILING_LINE_ENDS = /[\r\n]+$/u;
const AHEAD_PATTERN = /ahead ([0-9]+)/u;
const BEHIND_PATTERN = /behind ([0-9]+)/u;
const HTTP_REMOTE_CREDENTIAL_PATTERN = /^(https?:\/\/)[^/@]+@/iu;
const SCP_REMOTE_PATTERN = /^[^@]+@([^:]+):/u;
const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const TRAILING_NEWLINE_PATTERN = /\n$/u;

const nullableSha = (value: string | undefined): string | null => {
  if (!value || ZERO_SHA_PATTERN.test(value)) {
    return null;
  }
  return value;
};

// Git output is decoded as UTF-8 with replacement (process.ts), so each byte
// that is not valid UTF-8 reads as U+FFFD, and names made of different such
// bytes, such as `release/\x80` and `release/\x81`, read the same. A name
// that really holds U+FFFD reads the same way, so no decoded name holding it
// can be shown to be one exact name.
export const LOSSY_NAME_CHARACTER = "\uFFFD";

/** Whether a decoded Git name may stand for more than one exact name. */
export const isLossyName = (name: string | null): boolean =>
  name?.includes(LOSSY_NAME_CHARACTER) === true;

const EXACT_BRANCH_NEXT_STEP =
  "Rename the branch to a valid UTF-8 name without U+FFFD, then retry.";

/**
 * Why `branch` cannot be recorded as evidence in `what`, or null when its
 * decoded name is exact. For a step that reports instead of throwing, such as
 * finalization's automatic cleanup.
 */
export const exactBranchRefusal = (
  branch: string | null,
  what: string,
  next = EXACT_BRANCH_NEXT_STEP
): string | null =>
  isLossyName(branch)
    ? `Branch ${JSON.stringify(branch)} is not valid UTF-8 or contains the replacement character U+FFFD, so Simple Changes cannot name it exactly and will not record it in ${what}. ${next}`
    : null;

/**
 * Refuses to record `branch` as evidence in `what` unless its decoded name is
 * the branch's exact name. Evidence is compared with what Git reports as
 * text, so recording only exact names means a lossy observation can never
 * equal a recorded branch. A detached checkout (null) is exact.
 */
export const assertExactBranch = (
  branch: string | null,
  what: string,
  next = EXACT_BRANCH_NEXT_STEP
): void => {
  const refusal = exactBranchRefusal(branch, what, next);
  if (refusal) {
    throw new SimpleChangesError(refusal, EXIT_CODES.unsafe, {
      guard: "branch-name-inexact",
    });
  }
};

// Git output ends in line breaks; only those are removed. `trim()` would also
// drop non-ASCII whitespace such as U+00A0, which Git allows at the end of a
// branch name, and report a different branch than the checkout's.
const withoutLineEnds = (output: string): string =>
  output.replace(TRAILING_LINE_ENDS, "");

export const parseWorktreeList = (output: string): RawWorktree[] =>
  withoutLineEnds(output)
    .split(WORKTREE_BLOCK_PATTERN)
    .filter(Boolean)
    .map((block) => {
      const lines = block.split("\n");
      const pathLine = lines.find((line) => line.startsWith("worktree "));
      if (!pathLine) {
        throw new Error("Git worktree record is missing its path");
      }
      const listedPath = pathLine.slice("worktree ".length);
      const headLine = lines.find((line) => line.startsWith("HEAD "));
      const branchLine = lines.find((line) => line.startsWith("branch "));
      return {
        bare: lines.includes("bare"),
        branch: branchLine
          ? branchLine.slice("branch refs/heads/".length)
          : null,
        detached: lines.includes("detached"),
        headSha: nullableSha(headLine?.slice("HEAD ".length)),
        locked: lines.some((line) => line.startsWith("locked")),
        path: existsSync(listedPath)
          ? realpathSync(listedPath)
          : resolve(listedPath),
        prunable: lines.some((line) => line.startsWith("prunable")),
      };
    });

const parseStatus = (worktreePath: string, output: string): GitChange[] => {
  const records = output.split("\0");
  const changes: GitChange[] = [];
  let recordIndex = 0;
  while (recordIndex < records.length) {
    const record = records[recordIndex];
    recordIndex += 1;
    if (!record) {
      continue;
    }
    const status = record.slice(0, 2);
    const path = record.slice(3);
    let originalPath: string | null = null;
    if (status.includes("R") || status.includes("C")) {
      originalPath = records[recordIndex] || null;
      recordIndex += 1;
    }
    const safePath = assertSafeRelativePath(worktreePath, path);
    if (originalPath) {
      assertSafeRelativePath(worktreePath, originalPath);
    }
    changes.push({
      conflicted: CONFLICT_CODES.has(status),
      indexStatus: status[0] ?? " ",
      originalPath,
      path,
      symlink: safePath.symlink,
      untracked: status === "??",
      worktreePath,
      worktreeStatus: status[1] ?? " ",
    });
  }
  return changes.sort((left, right) => left.path.localeCompare(right.path));
};

/* biome-ignore-start lint/suspicious/noBitwiseOperators: fs.open requires an OS flag bit mask */
const SAFE_REGULAR_FILE_OPEN_FLAGS =
  constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
/* biome-ignore-end lint/suspicious/noBitwiseOperators: flag mask ends here */

const digestRegularFile = (path: string): string => {
  const digest = createHash("sha256");
  const descriptor = openSync(path, SAFE_REGULAR_FILE_OPEN_FLAGS);
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    if (!fstatSync(descriptor).isFile()) {
      return "not-regular-after-open";
    }
    let count = readSync(descriptor, buffer, 0, buffer.length, null);
    while (count > 0) {
      digest.update(buffer.subarray(0, count));
      count = readSync(descriptor, buffer, 0, buffer.length, null);
    }
  } finally {
    closeSync(descriptor);
  }
  return digest.digest("hex");
};

const filesystemIdentity = (path: string): string => {
  if (!existsSync(path)) {
    return "missing";
  }
  const status = lstatSync(path);
  if (status.isSymbolicLink()) {
    return `symlink:${sha256(readlinkSync(path))}`;
  }
  if (status.isFile()) {
    return `file:${digestRegularFile(path)}`;
  }
  let kind = "special";
  if (status.isDirectory()) {
    kind = "directory";
  } else if (status.isFIFO()) {
    kind = "fifo";
  } else if (status.isSocket()) {
    kind = "socket";
  } else if (status.isCharacterDevice()) {
    kind = "character-device";
  } else if (status.isBlockDevice()) {
    kind = "block-device";
  }
  return `${kind}:${status.mode}:${status.size}`;
};

const revisionIndexObjectId = (
  worktreePath: string,
  path: string
): string | null => {
  const index = runGit(
    worktreePath,
    ["rev-parse", "--verify", `:${path}`],
    true
  );
  return index.exitCode === 0 && index.stdout.trim()
    ? index.stdout.trim()
    : null;
};

// `:<n>:<path>` (n in 0-3) names an index stage rather than a path, and
// `rev-parse` first tries the whole argument as a revision expression, so a
// name containing range, reflog, ancestry, or `describe` syntax may resolve to
// something other than its index entry; see gitrevisions(7).
const REVISION_STAGE_PREFIX_PATTERN = /^[0-3]:/u;
const REVISION_SYNTAX_PATTERN = /\.\.|@\{|[~^]|-g[0-9a-f]{4,}$/iu;
// Beyond this many paths, or this many argument bytes, one full listing is
// cheaper than matching every index entry against every pathspec and stays
// clear of command-line length limits.
const PATHSPEC_LISTING_LIMIT = 256;
const PATHSPEC_LISTING_BYTES = 64 * 1024;

// Names the listing cannot answer byte for byte keep the per-path lookup: a
// decoded replacement character, a name Git would normalize to another form,
// or a name `rev-parse` may read as revision syntax.
const needsRevisionLookup = (path: string): boolean =>
  path.includes(LOSSY_NAME_CHARACTER) ||
  path.normalize("NFC") !== path ||
  REVISION_STAGE_PREFIX_PATTERN.test(path) ||
  REVISION_SYNTAX_PATTERN.test(path);

// Lists stage-0 index entries for the given literal paths, or the whole index
// when there are many. Returns null when Git cannot read the index, so callers
// fall back to the per-path lookup and its null results.
const stageZeroIndexEntries = (
  worktreePath: string,
  paths: readonly string[]
): Map<string, string> | null => {
  const listAll =
    paths.length > PATHSPEC_LISTING_LIMIT ||
    paths.reduce((bytes, path) => bytes + Buffer.byteLength(path) + 1, 0) >
      PATHSPEC_LISTING_BYTES;
  const pathspecs = listAll ? [] : ["--", ...paths];
  const listing = runGit(
    worktreePath,
    ["--literal-pathspecs", "ls-files", "--stage", "-z", ...pathspecs],
    true
  );
  if (listing.exitCode !== 0) {
    return null;
  }
  const entries = new Map<string, string>();
  for (const record of listing.stdout.split("\0")) {
    const tab = record.indexOf("\t");
    const [, objectId, stage] = record.slice(0, tab).split(" ");
    if (tab >= 0 && objectId && stage === "0") {
      entries.set(record.slice(tab + 1), objectId);
    }
  }
  return entries;
};

/**
 * Resolves the index object ID that `git rev-parse --verify :<path>` would
 * print for each path, listing those paths' index entries in one `ls-files`
 * call instead of starting one Git process per path. Names the listing cannot
 * answer exactly, and every name when the index cannot be read, keep the
 * per-path lookup so change digests stay identical.
 */
export const indexObjectIds = (
  worktreePath: string,
  paths: readonly string[]
): Map<string, string | null> => {
  const objectIds = new Map<string, string | null>();
  const listable = [
    ...new Set(paths.filter((path) => !needsRevisionLookup(path))),
  ];
  const entries =
    listable.length > 0
      ? stageZeroIndexEntries(worktreePath, listable)
      : new Map<string, string>();
  for (const path of paths) {
    objectIds.set(
      path,
      entries === null || needsRevisionLookup(path)
        ? revisionIndexObjectId(worktreePath, path)
        : (entries.get(path) ?? null)
    );
  }
  return objectIds;
};

/**
 * A worktree's change digest: its listed changes with each path's index
 * object and file identity. `identities` holds identities already read.
 * Claims, receipts, manifests, overrides and status observations compare
 * this digest across runtime versions, so it never changes for any shape;
 * stronger evidence lives apart from it (`worktree-identity.ts`).
 */
export const changeDigestOf = (
  worktreePath: string,
  changes: readonly GitChange[],
  objectIds: ReadonlyMap<string, string | null>,
  identities: ReadonlyMap<string, string>
): string => {
  const contentIdentities = changes.map((change) => ({
    indexObjectId: objectIds.get(change.path) ?? null,
    path: change.path,
    worktreeIdentity:
      identities.get(change.path) ??
      filesystemIdentity(
        assertSafeRelativePath(worktreePath, change.path).absolutePath
      ),
  }));
  return sha256(JSON.stringify({ changes, contentIdentities }));
};

const WORKTREE_STATUS_ARGS = [
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=all",
] as const;

const inventoryWorktree = (
  worktree: RawWorktree,
  status: string | null,
  primaryPath: string,
  currentPath: string
): WorktreeInventory => {
  let changes: GitChange[] = [];
  let changeDigest = sha256("");
  if (status !== null) {
    changes = parseStatus(worktree.path, status);
    const objectIds = indexObjectIds(
      worktree.path,
      changes.map((change) => change.path)
    );
    changeDigest = changeDigestOf(worktree.path, changes, objectIds, new Map());
  }
  return {
    ...worktree,
    changeDigest,
    changes,
    isCurrent: worktree.path === currentPath,
    isPrimary: worktree.path === primaryPath,
  };
};

// What `provenCleanWorktree` found for each captured worktree, so one
// decision asks Git once per capture.
const provenClean = new WeakMap<WorktreeInventory, boolean>();

/**
 * Whether a captured worktree is proven clean: Git read its status, which
 * lists nothing staged, unstaged or untracked, and its exit codes confirm it
 * now (see `checkoutIsClean`). An inventory's empty status cannot be told
 * from one lost on its way, so a decision that a checkout holds no work, such
 * as counting its head as delivered, removing it, or releasing its claim,
 * asks this, never `changes.length` alone. A checkout that cannot be read,
 * or whose Git fails, is not proven clean.
 */
export const provenCleanWorktree = (worktree: WorktreeInventory): boolean => {
  const known = provenClean.get(worktree);
  if (known !== undefined) {
    return known;
  }
  let clean = false;
  if (
    !(worktree.bare || worktree.prunable) &&
    worktree.changes.length === 0 &&
    existsSync(worktree.path)
  ) {
    try {
      clean = checkoutIsClean(worktree.path);
    } catch {
      clean = false;
    }
  }
  provenClean.set(worktree, clean);
  return clean;
};

// Each worktree's status reads only its own index and files, so the statuses
// run concurrently; a repository with many agent worktrees otherwise waits on
// one Git process per worktree in turn.
const inventoryWorktrees = (
  rawWorktrees: readonly RawWorktree[],
  primaryPath: string,
  currentPath: string,
  skipStatus = false
): WorktreeInventory[] => {
  const readable = skipStatus
    ? []
    : rawWorktrees.filter(
        (worktree) =>
          !(worktree.bare || worktree.prunable) && existsSync(worktree.path)
      );
  const statuses = runGitConcurrently(
    readable.map((worktree) => ({
      args: WORKTREE_STATUS_ARGS,
      cwd: worktree.path,
    }))
  );
  const statusByPath = new Map(
    readable.map((worktree, index) => [
      worktree.path,
      statuses[index]?.stdout ?? "",
    ])
  );
  return rawWorktrees.map((worktree) =>
    inventoryWorktree(
      worktree,
      statusByPath.get(worktree.path) ?? null,
      primaryPath,
      currentPath
    )
  );
};

const parseTracking = (tracking: string): { ahead: number; behind: number } => {
  const aheadMatch = AHEAD_PATTERN.exec(tracking);
  const behindMatch = BEHIND_PATTERN.exec(tracking);
  return {
    ahead: Number(aheadMatch?.[1] ?? 0),
    behind: Number(behindMatch?.[1] ?? 0),
  };
};

// `name` stays Git's display name (`%(refname:short)`), which Git
// disambiguates (`heads/main` when a tag is also named `main`), because
// leases record it and their readers compare it as written. `exactName` is
// `%(refname)` without this prefix, the name the worktree listing, claims
// and `refs/heads/<name>` use.
const HEADS_PREFIX = "refs/heads/";

const inventoryBranches = (root: string): BranchInventory[] => {
  const format = [
    "%(refname:short)",
    "%(objectname)",
    "%(upstream:short)",
    "%(upstream:track)",
    "%(worktreepath)",
    "%(HEAD)",
    "%(refname)",
  ].join("%00");
  // A line cut short could drop a branch's worktree path and read a
  // checked-out branch as free to delete, so the listing must end whole.
  const output = completeListing(
    root,
    ["for-each-ref", `--format=${format}`, "refs/heads"],
    "\n",
    false
  ).stdout;
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, sha, upstream, tracking, worktreePath, head, ref = ""] =
        line.split("\0");
      const counts = parseTracking(tracking ?? "");
      return {
        ahead: counts.ahead,
        behind: counts.behind,
        current: head === "*",
        exactName: ref.startsWith(HEADS_PREFIX)
          ? ref.slice(HEADS_PREFIX.length)
          : "",
        name: name ?? "",
        sha: sha ?? "",
        upstream: upstream || null,
        // Git emits forward slashes on Windows. Match the native separators
        // in the worktree listing without folding case or resolving aliases.
        worktreePath: worktreePath?.replaceAll("/", sep) || null,
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
};

const inventoryStashes = (root: string): StashInventory[] => {
  const output = runGit(
    root,
    ["stash", "list", "--format=%gd%x00%H%x00%gs"],
    true
  ).stdout;
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ref, sha, subject] = line.split("\0");
      return {
        ref: ref ?? "",
        sha: sha ?? "",
        subject: subject ?? "",
      };
    });
};

const providerFromRemote = (remoteUrl: string): string => {
  const normalized = remoteUrl.toLowerCase();
  if (normalized.includes("github.com")) {
    return "github";
  }
  if (normalized.includes("gitlab")) {
    return "gitlab";
  }
  if (normalized.includes("codeberg.org")) {
    return "codeberg";
  }
  if (normalized.startsWith("rad://")) {
    return "radicle";
  }
  try {
    return new URL(remoteUrl).hostname || "generic-forge";
  } catch {
    const scpHost = SCP_REMOTE_PATTERN.exec(remoteUrl)?.[1];
    return scpHost ?? "generic-forge";
  }
};

type ReadGit = (
  cwd: string,
  args: readonly string[],
  allowFailure?: boolean
) => CommandResult;

// Target, remote, and capability discovery ask Git the same read-only
// questions several times; answer each exact call once per capture.
const memoizedGitReader = (): ReadGit => {
  const results = new Map<string, CommandResult>();
  return (cwd, args, allowFailure = false) => {
    const key = JSON.stringify([cwd, args, allowFailure]);
    const cached = results.get(key);
    if (cached) {
      return cached;
    }
    const result = runGit(cwd, args, allowFailure);
    results.set(key, result);
    return result;
  };
};

const remoteUrls = (
  readGit: ReadGit,
  root: string,
  remote: string,
  push: boolean
): string[] => {
  const result = readGit(
    root,
    ["remote", "get-url", ...(push ? ["--push"] : []), "--all", remote],
    true
  );
  return result.exitCode === 0
    ? [...new Set(result.stdout.split("\n").filter(Boolean))].sort()
    : [];
};

export const credentialFreeRemoteUrl = (remoteUrl: string): string => {
  try {
    const parsed = new URL(remoteUrl);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return remoteUrl.replace(HTTP_REMOTE_CREDENTIAL_PATTERN, "$1");
  }
};

const inventoryRemoteBindings = (
  readGit: ReadGit,
  root: string
): RemoteBinding[] =>
  readGit(root, ["remote"], true)
    .stdout.split("\n")
    .filter(Boolean)
    .sort()
    .map((name) => {
      const fetchUrls = remoteUrls(readGit, root, name, false).map(
        credentialFreeRemoteUrl
      );
      const pushUrls = remoteUrls(readGit, root, name, true).map(
        credentialFreeRemoteUrl
      );
      return {
        fetchUrls,
        name,
        provider: providerFromRemote(pushUrls[0] ?? fetchUrls[0] ?? ""),
        pushUrls,
      };
    });

export interface CaptureInventoryOptions {
  changelogEnvironment?: Record<string, string | undefined>;
  changelogHomeDirectory?: string;
  /** Diagnostic only: never read during internal comparisons or included in identity. */
  includeObjectStore?: boolean;
  /**
   * Skip `git status` in every worktree, so no filter, filesystem monitor, or
   * index refresh runs. Worktree changes then read as empty with a synthetic
   * digest, which callers must not treat as observed content.
   */
  skipWorktreeStatus?: boolean;
}

const discoverCapabilities = (
  readGit: ReadGit,
  root: string,
  options: CaptureInventoryOptions
): Capability[] => {
  const capabilities: Capability[] = [
    {
      category: "git",
      detail: "Local Git inventory is available.",
      provider: "git",
      status: "supported",
    },
  ];
  const remotes = readGit(root, ["remote"], true)
    .stdout.split("\n")
    .filter(Boolean);
  if (remotes.length === 0) {
    capabilities.push({
      category: "forge",
      detail:
        "No Git remote is configured; provider operations are unavailable.",
      provider: "unconfigured",
      status: "configuration",
    });
  } else {
    const providers = new Set<string>();
    for (const remote of remotes) {
      const url = readGit(
        root,
        ["remote", "get-url", remote],
        true
      ).stdout.trim();
      if (url) {
        providers.add(providerFromRemote(url));
      }
    }
    for (const provider of [...providers].sort()) {
      capabilities.push({
        category: "forge",
        detail:
          "Provider was discovered from Git; authentication was not contacted during read-only inventory.",
        provider,
        status: "configuration",
      });
    }
  }

  const deploymentMarkers: [string, string][] = [
    ["vercel.json", "vercel"],
    ["railway.json", "railway"],
    ["fly.toml", "fly"],
    ["wrangler.toml", "cloudflare"],
    ["netlify.toml", "netlify"],
    ["render.yaml", "render"],
  ];
  const discoveredDeployments = deploymentMarkers
    .filter(([filename]) => existsSync(resolve(root, filename)))
    .map(([, provider]) => provider);
  if (discoveredDeployments.length === 0) {
    capabilities.push({
      category: "deployment",
      detail: "No supported deployment marker was discovered.",
      provider: "repository-native",
      status: "unsupported",
    });
  } else {
    for (const provider of discoveredDeployments) {
      capabilities.push({
        category: "deployment",
        detail:
          "Repository configuration was discovered; credentials and remote targets were not inspected.",
        provider,
        status: "configuration",
      });
    }
  }
  const changelog = inspectChangelogCoordination(root, {
    ...(options.changelogEnvironment
      ? { environment: options.changelogEnvironment }
      : {}),
    ...(options.changelogHomeDirectory
      ? { homeDirectory: options.changelogHomeDirectory }
      : {}),
  });
  let changelogDetail =
    "No changelog surfaces or compatible changelog skill were discovered.";
  let changelogProvider = "repository-native";
  let changelogStatus: Capability["status"] = "unsupported";
  if (changelog.relevant) {
    changelogDetail =
      "Changelog surfaces were discovered, but no compatible changelog skill is available.";
    changelogStatus = "configuration";
  }
  if (changelog.capabilityStatus === "not-applicable") {
    changelogDetail = `Simple Changelogs ${changelog.providerDistribution ?? "discovery-only"} distribution discovered at ${changelog.providers.length} path(s); its marker advertises no request or receipt protocol, so release delegation is not applicable.`;
    changelogProvider = "simple-changelogs";
    changelogStatus = "unsupported";
  }
  if (changelog.capabilityAvailable) {
    changelogDetail = `Compatible changelog capability discovered at ${changelog.providers.length} path(s).`;
    changelogProvider = "simple-changelogs";
    changelogStatus = "supported";
  }
  capabilities.push({
    category: "changelog",
    detail: changelogDetail,
    provider: changelogProvider,
    status: changelogStatus,
  });
  return capabilities;
};

const DEFAULT_BRANCH_CANDIDATES = ["main", "master"];

const localBranchExists = (
  readGit: ReadGit,
  root: string,
  branch: string
): boolean =>
  readGit(
    root,
    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    true
  ).exitCode === 0;

const boundRemoteFor = (
  readGit: ReadGit,
  root: string,
  branch: string | null
): string => {
  if (!branch) {
    return "";
  }
  const remote = readGit(
    root,
    ["config", "--get", `branch.${branch}.remote`],
    true
  ).stdout.trim();
  return remote === "." ? "" : remote;
};

const localDefaultBranch = (readGit: ReadGit, root: string): string | null =>
  DEFAULT_BRANCH_CANDIDATES.find((candidate) =>
    localBranchExists(readGit, root, candidate)
  ) ?? null;

// Most branches configure no remote of their own, so the remote the
// repository's own integration branch is bound to decides the target before
// any fallback to a remote merely named "origin". A repository that
// integrates through a second remote and keeps origin as a read-only mirror
// would otherwise be audited against the mirror.
const resolveTargetRef = (
  readGit: ReadGit,
  root: string,
  branch: string | null
): string => {
  const remotes = readGit(root, ["remote"], true)
    .stdout.split("\n")
    .filter(Boolean);
  const defaultBranch = localDefaultBranch(readGit, root);
  const preferredRemotes = [
    boundRemoteFor(readGit, root, branch),
    defaultBranch === null ? "" : boundRemoteFor(readGit, root, defaultBranch),
    remotes.includes("origin") ? "origin" : "",
    ...remotes,
  ].filter(
    (remote, index, candidates) =>
      remote !== "" &&
      remotes.includes(remote) &&
      candidates.indexOf(remote) === index
  );
  for (const remote of preferredRemotes) {
    const symbolic = readGit(
      root,
      ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`],
      true
    );
    if (symbolic.exitCode === 0 && symbolic.stdout.trim()) {
      return symbolic.stdout.trim();
    }
    if (
      defaultBranch &&
      boundRemoteFor(readGit, root, defaultBranch) === remote
    ) {
      const mergeRef = readGit(
        root,
        ["config", "--get", `branch.${defaultBranch}.merge`],
        true
      ).stdout.trim();
      if (mergeRef.startsWith("refs/heads/")) {
        const candidate = `${remote}/${mergeRef.slice("refs/heads/".length)}`;
        if (
          readGit(
            root,
            ["show-ref", "--verify", "--quiet", `refs/remotes/${candidate}`],
            true
          ).exitCode === 0
        ) {
          return candidate;
        }
      }
    }
  }
  return defaultBranch ?? branch ?? "main";
};

const targetRemoteFor = (
  readGit: ReadGit,
  root: string,
  branch: string | null,
  targetRef: string,
  bindings: RemoteBinding[]
): string | null => {
  const [prefix] = targetRef.split("/", 1);
  if (prefix && bindings.some((binding) => binding.name === prefix)) {
    return prefix;
  }
  const configured = branch
    ? readGit(
        root,
        ["config", "--get", `branch.${branch}.remote`],
        true
      ).stdout.trim()
    : "";
  if (configured && bindings.some((binding) => binding.name === configured)) {
    return configured;
  }
  const onlyBinding = bindings.at(0);
  if (bindings.length === 1 && onlyBinding) {
    return onlyBinding.name;
  }
  return null;
};

const REPOSITORY_DIRECTORY_FLAGS = [
  "--is-bare-repository",
  "--absolute-git-dir",
  "--git-common-dir",
] as const;

// One rev-parse answers all three questions, one line each in flag order. A
// Git directory path containing a newline cannot be split that way, so it
// falls back to asking one flag at a time. The answers are verified to name
// one repository this checkout belongs to before anything uses them.
export const repositoryDirectories = (
  root: string,
  repository: string
): { bare: boolean; commonGitDirectory: string; gitDirectory: string } => {
  let lines = runGit(root, ["rev-parse", ...REPOSITORY_DIRECTORY_FLAGS])
    .stdout.replace(TRAILING_NEWLINE_PATTERN, "")
    .split("\n");
  if (lines.length !== REPOSITORY_DIRECTORY_FLAGS.length) {
    lines = REPOSITORY_DIRECTORY_FLAGS.map(
      (flag) => runGit(root, ["rev-parse", flag]).stdout
    );
  }
  const [bareOutput = "", gitDirectory = "", commonGitDirectory = ""] = lines;
  return {
    bare: bareOutput.trim() === "true",
    ...verifiedGitDirectories(
      root,
      { commonGitDirectory, gitDirectory },
      repository
    ),
  };
};

const repositoryRoot = (directory: string): string =>
  realpathSync(
    gitReportedPath(
      runGit(directory, ["rev-parse", "--show-toplevel"]).stdout,
      "--show-toplevel",
      { repository: directory }
    )
  );

export interface RepositoryLocation {
  repository: Pick<RepositoryInventory["repository"], "commonGitDirectory">;
}

/**
 * Locates the repository exactly as `captureInventory` would, without
 * inventorying any worktree. Commands use it to choose the lock to hold, then
 * capture the inventory they act on inside that lock.
 */
export const locateRepository = (directory: string): RepositoryLocation => {
  const root = repositoryRoot(directory);
  return {
    repository: {
      commonGitDirectory: repositoryDirectories(root, directory)
        .commonGitDirectory,
    },
  };
};

type InventoryDigestFields = Pick<
  RepositoryInventory,
  | "branches"
  | "capabilities"
  | "localChanges"
  | "policy"
  | "repository"
  | "stashes"
  | "targetRef"
  | "worktrees"
>;

/**
 * The exact text whose SHA-256 is an inventory's `baselineDigest`, so a
 * stored copy can be verified against that digest later.
 */
export const inventoryDigestInput = (fields: InventoryDigestFields): string =>
  JSON.stringify({
    // Without `exactName`, so a digest, and a stored copy of this text, stay
    // what 0.33.0 wrote for the same repository.
    branches: fields.branches.map(
      ({ ahead, behind, current, name, sha, upstream, worktreePath }) => ({
        ahead,
        behind,
        current,
        name,
        sha,
        upstream,
        worktreePath,
      })
    ),
    capabilities: fields.capabilities,
    localChanges: fields.localChanges,
    policy: fields.policy,
    repository: {
      bare: fields.repository.bare,
      branch: fields.repository.branch,
      commonGitDirectory: fields.repository.commonGitDirectory,
      currentCheckout: fields.repository.currentCheckout,
      gitDirectory: fields.repository.gitDirectory,
      headSha: fields.repository.headSha,
      primaryCheckout: fields.repository.primaryCheckout,
      remoteBindings: fields.repository.remoteBindings,
      root: fields.repository.root,
      targetRemote: fields.repository.targetRemote,
    },
    stashes: fields.stashes,
    targetRef: fields.targetRef,
    worktrees: fields.worktrees,
  });

const registeredWorktrees = (root: string) => {
  // Each record ends with a blank line, so a record cut short, which could
  // drop a checkout's branch, lock, or path, is asked again and refused.
  const rawWorktrees = parseWorktreeList(
    completeListing(root, ["worktree", "list", "--porcelain"], "\n\n", false)
      .stdout
  );
  const primaryCheckout =
    rawWorktrees.find((worktree) => !worktree.bare)?.path ?? root;
  return { primaryCheckout, rawWorktrees };
};

const assertTargetMetadata = (
  all: RawWorktree[],
  path: string,
  common: string
) => {
  const matches = all.filter((item) => item.path === path);
  const [target] = matches;
  if (!target) {
    return;
  }
  if (
    matches.length > 1 ||
    (target.branch &&
      all.some((item) => item !== target && item.branch === target.branch))
  ) {
    assertExactBranch(target.branch, `a checkout at ${path}`);
    throw new SimpleChangesError(
      "Ambiguous worktree registration.",
      EXIT_CODES.unsafe,
      { guard: "worktree-changed-since-observed" }
    );
  }
  if (target.bare || target.prunable || !existsSync(path)) {
    return;
  }
  const directories = repositoryDirectories(path, path);
  const index = resolve(directories.gitDirectory, "index");
  if (
    directories.commonGitDirectory !== common ||
    repositoryRoot(path) !== path ||
    (target.headSha && !lstatSync(index, { throwIfNoEntry: false })?.isFile())
  ) {
    throw new SimpleChangesError(
      "Worktree identity or index unavailable.",
      EXIT_CODES.unsafe,
      { guard: "worktree-changed-since-observed" }
    );
  }
};

// Never pass a partial scan to a merge, cleanup or whole-repository decision.
// Return only the named checkout, never synthetic clean siblings.
export const captureCoordinationTarget = (directory: string, path: string) => {
  const root = repositoryRoot(directory);
  const { commonGitDirectory } = repositoryDirectories(root, directory);
  const { primaryCheckout, rawWorktrees } = registeredWorktrees(root);
  assertTargetMetadata(rawWorktrees, path, commonGitDirectory);
  return {
    repository: { commonGitDirectory, primaryCheckout },
    worktrees: inventoryWorktrees(
      rawWorktrees.filter((item) => item.path === path),
      primaryCheckout,
      root
    ),
  };
};

export const captureInventory = (
  directory: string,
  options: CaptureInventoryOptions = {}
): RepositoryInventory => {
  const root = repositoryRoot(directory);
  const currentCheckout = root;
  const readGit = memoizedGitReader();
  const { bare, commonGitDirectory, gitDirectory } = repositoryDirectories(
    root,
    directory
  );
  const { primaryCheckout, rawWorktrees } = registeredWorktrees(root);
  const worktrees = inventoryWorktrees(
    rawWorktrees,
    primaryCheckout,
    currentCheckout,
    options.skipWorktreeStatus
  );
  const headResult = runGit(root, ["rev-parse", "--verify", "HEAD"], true);
  const branchResult = runGit(
    root,
    ["symbolic-ref", "--quiet", "--short", "HEAD"],
    true
  );
  const headSha =
    headResult.exitCode === 0 ? nullableSha(headResult.stdout.trim()) : null;
  const branchName = withoutLineEnds(branchResult.stdout);
  const branch =
    branchResult.exitCode === 0 && branchName !== "" ? branchName : null;
  const branches = inventoryBranches(root);
  const stashes = inventoryStashes(root);
  const localChanges = worktrees.flatMap((worktree) => worktree.changes);
  const targetRef = resolveTargetRef(readGit, root, branch);
  const remoteBindings = inventoryRemoteBindings(readGit, primaryCheckout);
  const targetRemote = targetRemoteFor(
    readGit,
    primaryCheckout,
    branch,
    targetRef,
    remoteBindings
  );
  const capabilities = discoverCapabilities(readGit, primaryCheckout, options);
  const base = loadPolicy(primaryCheckout, { commonGitDirectory });
  const policy =
    inspectPreset(primaryCheckout, commonGitDirectory)?.status === "enabled"
      ? { ...base, value: presetPolicy(base.value) }
      : base;
  const digestInput = inventoryDigestInput({
    branches,
    capabilities,
    localChanges,
    policy,
    repository: {
      bare,
      branch,
      commonGitDirectory,
      currentCheckout,
      gitDirectory,
      headSha,
      primaryCheckout,
      remoteBindings,
      root,
      targetRemote,
    },
    stashes,
    targetRef,
    worktrees,
  });
  const inventory: RepositoryInventory = {
    baselineDigest: sha256(digestInput),
    ...(options.includeObjectStore
      ? { objectStore: objectStoreHealth(root) }
      : {}),
    branches,
    capabilities,
    generatedAt: new Date().toISOString(),
    localChanges,
    policy,
    proposals: [],
    repository: {
      bare,
      branch,
      commonGitDirectory,
      currentCheckout,
      gitDirectory,
      headSha,
      primaryCheckout,
      remoteBindings,
      root,
      targetRemote,
    },
    schemaVersion: 1,
    stashes,
    targetRef,
    worktrees,
  };
  return validateSchema<RepositoryInventory>("inventory", inventory);
};

export const compareSnapshots = (
  opening: RepositoryInventory,
  current: RepositoryInventory
): SnapshotComparison => {
  const openingByPath = new Map(
    opening.worktrees.map((worktree) => [worktree.path, worktree])
  );
  const stableWorktrees: WorktreeInventory[] = [];
  const concurrentWorktrees: WorktreeInventory[] = [];
  const activelyChangingWorktrees: WorktreeInventory[] = [];
  for (const worktree of current.worktrees) {
    const original = openingByPath.get(worktree.path);
    if (!original) {
      concurrentWorktrees.push(worktree);
      continue;
    }
    if (
      original.headSha !== worktree.headSha ||
      original.changeDigest !== worktree.changeDigest
    ) {
      activelyChangingWorktrees.push(worktree);
      continue;
    }
    stableWorktrees.push(worktree);
  }
  return {
    activelyChangingWorktrees,
    concurrentWorktrees,
    stableWorktrees,
  };
};
