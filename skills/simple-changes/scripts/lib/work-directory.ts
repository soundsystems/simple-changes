import { randomUUID } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  sep,
} from "node:path";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { completeListing } from "./git-complete.ts";
import { ensureStateDirectory } from "./git-location.ts";
import { sha256 } from "./hash.ts";
import { locateRepository } from "./inventory.ts";
import { linkedCheckoutDirectories } from "./managed-worktrees.ts";
import { assertNoSymlinkAncestors } from "./path-safety.ts";
import { runGit } from "./process.ts";
import type { RefusalGuardId } from "./refusal-guards.ts";
import { RUN_ID_PATTERN } from "./run-id.ts";
import { checkWindowsWorkDirectory } from "./windows-workdir-guard.ts";

// Agents write provider pages, receipts, proposal bodies, and decision files
// that the CLI reads once. A checkout is the wrong home (untracked files make
// it dirty) and so is the Git common directory (the CLI's own state), so each
// agent works in a private directory. POSIX removes a finished run's
// directories. Native Windows preserves scratch and binding records.

export const WORK_ROOT_ENVIRONMENT = "SIMPLE_CHANGES_WORK_ROOT";

const BINDINGS_DIRECTORY = join("simple-changes", "work-directories");

// Older controllers recursively remove work-directories/run-*. Native
// records, including retained temporary files, must never enter that tree.
const WINDOWS_BINDINGS_DIRECTORY = join(
  "simple-changes",
  "windows-work-directories"
);

export interface WorkDirectoryRepository {
  /** Every registered checkout; a work directory is never inside one. */
  checkouts: string[];
  commonGitDirectory: string;
}

interface WorkDirectoryBinding {
  agentId: string;
  nativeIdentity?: string;
  nativeRunId?: string;
  path: string;
  schemaVersion: 1;
  /** The harness session that holds it (`harness:id`), when known. */
  session: string | null;
}

export interface RunWorkDirectoryBinding {
  path: string;
  session: string | null;
}

export interface RunWorkDirectoryRemoval {
  kept: { path: string; reason: string }[];
  removed: string[];
}

const WORKTREE_LINE = /^worktree (.+)$/u;
const WINDOWS_REPO_KEY = /^[a-z0-9-]+-[a-f0-9]{12}$/u;
const WINDOWS_AGENT_LEAF =
  /^[a-z0-9-]+-[a-f0-9]{8}\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const WINDOWS_SESSION = /^[a-z0-9-]+:\S+$/u;
const WINDOWS_IDENTITY = /^[a-f0-9]{48}$/u;
const WINDOWS_HEAD = /^HEAD (?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const WINDOWS_BRANCH = /^branch refs\/heads\/.+$/u;
const WINDOWS_ANNOTATION = /^(?:locked|prunable)(?: .+)?$/su;
const WINDOWS_PRESERVATION =
  "Windows work-directory cleanup is disabled; all scratch and binding records are preserved pending a separate reviewed ownership lifecycle.";
const PLAIN_SHELL_WORD_PATTERN = /^[\w./-]+$/u;

// One shell word, quoted unless it is plainly safe as it is.
const shellWord = (value: string): string =>
  PLAIN_SHELL_WORD_PATTERN.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`;

/**
 * The directory, at the top of a work directory, that holds a file-level copy
 * of uncommitted work, which may be its only copy, so a run's clean close
 * keeps the work directory. The agent makes it read-only, so a recursive
 * delete by an older runtime, which lacks this check, fails inside it.
 */
export const PRESERVATION_COPY = "preservation-copy";

/** Every checkout Git has registered for the repository at `directory`. */
export const registeredCheckouts = (directory: string): string[] =>
  runGit(directory, ["worktree", "list", "--porcelain"])
    .stdout.split("\n")
    .map((line) => WORKTREE_LINE.exec(line)?.[1])
    .filter((path): path is string => path !== undefined);

export const locateWorkDirectoryRepository = (
  directory: string
): WorkDirectoryRepository => ({
  checkouts: registeredCheckouts(directory),
  commonGitDirectory: locateRepository(directory).repository.commonGitDirectory,
});

/** Sessions match unless both are known and differ. */
export const sameSession = (
  left: string | null,
  right: string | null
): boolean =>
  process.platform === "win32"
    ? left !== null && left === right
    : left === null || right === null || left === right;

// The checkout that owns `<checkout>/.git`; a bare repository is its own.
const owningCheckout = (commonGitDirectory: string): string =>
  basename(commonGitDirectory) === ".git"
    ? dirname(commonGitDirectory)
    : commonGitDirectory;

const slug = (value: string, fallback: string): string => {
  const normalized = value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40);
  return normalized || fallback;
};

// Names this repository's directory under the root, readable and unique.
const repositoryKey = (repository: WorkDirectoryRepository): string =>
  `${slug(basename(owningCheckout(repository.commonGitDirectory)), "repository")}-${sha256(
    repository.commonGitDirectory
  ).slice(0, 12)}`;

export const configuredWorkRoot = (environment: NodeJS.ProcessEnv): string => {
  const override = environment[WORK_ROOT_ENVIRONMENT]?.trim();
  if (override) {
    if (!isAbsolute(override)) {
      throw new SimpleChangesError(
        `${WORK_ROOT_ENVIRONMENT} must be an absolute path: ${override}`,
        EXIT_CODES.usage
      );
    }
    return override;
  }
  return process.platform === "win32"
    ? join(homedir(), ".simple-changes-work")
    : join(tmpdir(), `simple-changes-${process.getuid?.() ?? "user"}`);
};

// The deepest existing ancestor of `path` (or `path` itself), resolved.
const deepestExisting = (path: string): string => {
  let existing = path;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) {
      break;
    }
    existing = parent;
  }
  return realpathSync(existing);
};

// `path` with its deepest existing ancestor resolved once, so a directory
// that does not exist yet still compares against real checkouts, and later
// steps never re-resolve a link another user could retarget.
const canonicalPath = (
  path: string
): { existing: string; missing: string[]; path: string } => {
  const existing = deepestExisting(path);
  let current = path;
  const missing: string[] = [];
  while (!existsSync(current)) {
    missing.unshift(basename(current));
    current = dirname(current);
  }
  return { existing, missing, path: join(existing, ...missing) };
};

const isWithin = (parent: string, child: string): boolean => {
  const path = relative(parent, child);
  return !(path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path));
};

const unsafe = (message: string, guard: RefusalGuardId): SimpleChangesError =>
  new SimpleChangesError(
    process.platform === "win32"
      ? `${message} Preserve existing files; choose a verified private ${WORK_ROOT_ENVIRONMENT} outside every checkout.`
      : `${message} Remove it or set ${WORK_ROOT_ENVIRONMENT} to a private directory outside every checkout.`,
    EXIT_CODES.unsafe,
    { guard }
  );

// Windows cannot use synthetic POSIX permissions or ambiguous existence.
const windowsGuard = (
  action: Parameters<typeof checkWindowsWorkDirectory>[0],
  path: string
): ReturnType<typeof checkWindowsWorkDirectory> => {
  try {
    return checkWindowsWorkDirectory(action, path);
  } catch (cause) {
    throw unsafe(
      `Refusing Windows work directory ${path}: ${String(cause)}.`,
      "workdir-unsafe"
    );
  }
};

// Scratch and its binding may live under different ACLs. Check both
// binding namespaces before loop start creates a lease. Publication still
// validates every component and the actual record under the loop lock.
export const preflightBindingDirectories = ({
  commonGitDirectory,
}: WorkDirectoryRepository): void => {
  if (process.platform !== "win32") {
    return;
  }
  const state = join(commonGitDirectory, "simple-changes");
  const native = join(commonGitDirectory, WINDOWS_BINDINGS_DIRECTORY);
  try {
    windowsGuard("prefix", join(commonGitDirectory, BINDINGS_DIRECTORY));
    for (const path of [state, native]) {
      if (windowsGuard("prefix", path).exists) {
        windowsGuard("private", path);
      }
    }
  } catch (cause) {
    throw SimpleChangesError.withCause(
      "Windows cannot verify the checkout's Git state directories for private bindings. Use a checkout under a trusted private parent. Changing the scratch root alone cannot repair the checkout ACL.",
      EXIT_CODES.unsafe,
      cause,
      { guard: "workdir-unsafe" }
    );
  }
};

const windowsPathExists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    if (windowsGuard("prefix", path).exists) {
      throw new Error(
        "Windows native proof disagrees with filesystem absence.",
        { cause: error }
      );
    }
    return false;
  }
};

const windowsCanonicalPath = (
  path: string
): { existing: string; missing: string[]; path: string } => {
  windowsGuard("prefix", path);
  let current = path;
  const missing: string[] = [];
  while (!windowsPathExists(current)) {
    const parent = dirname(current);
    if (parent === current) {
      throw new Error("Cannot verify existing Windows ancestor.");
    }
    missing.unshift(basename(current));
    current = parent;
  }
  const existing = realpathSync(current);
  return { existing, missing, path: join(existing, ...missing) };
};

const windowsRegisteredCheckouts = (directory: string): string[] => {
  const listing = completeListing(
    directory,
    ["worktree", "list", "--porcelain", "-z"],
    "\0",
    false
  ).stdout;
  if (!listing.endsWith("\0\0")) {
    throw new Error("Git worktree listing is incomplete.");
  }
  return listing
    .slice(0, -2)
    .split("\0\0")
    .map((record) => {
      const [first, head, branch, ...annotations] = record.split("\0");
      if (!(first?.startsWith("worktree ") && isAbsolute(first.slice(9)))) {
        throw new Error("Invalid checkout path.");
      }
      if (head === "bare") {
        if (branch !== undefined || annotations.length) {
          throw new Error("Invalid bare checkout record.");
        }
      } else if (
        !(
          head &&
          WINDOWS_HEAD.test(head) &&
          (branch === "detached" || (branch && WINDOWS_BRANCH.test(branch)))
        ) ||
        annotations.some((line) => !WINDOWS_ANNOTATION.test(line))
      ) {
        throw new Error("Incomplete checkout metadata.");
      }
      return first.slice(9);
    });
};

const protectedPaths = (repository: WorkDirectoryRepository): string[] => [
  ...new Set([
    owningCheckout(repository.commonGitDirectory),
    repository.commonGitDirectory,
    ...repository.checkouts,
  ]),
];

const assertOutsideRepository = (
  repository: WorkDirectoryRepository,
  path: string
): void => {
  if (process.platform === "win32") {
    const owner = owningCheckout(repository.commonGitDirectory);
    const targets = new Set([
      ...protectedPaths(repository),
      ...windowsRegisteredCheckouts(owner),
      ...linkedCheckoutDirectories(repository.commonGitDirectory).map(
        ({ checkout }) => checkout
      ),
    ]);
    const ancestors = new Set(windowsGuard("identity-prefix", path).identities);
    for (const target of targets) {
      const canonical = realpathSync(target);
      const identity = windowsGuard("identity", canonical).identities.at(-1);
      if (
        isWithin(canonical, path) ||
        (identity !== undefined && ancestors.has(identity))
      ) {
        throw unsafe(
          `Refusing a work directory inside ${target}: ${path}.`,
          "workdir-unsafe"
        );
      }
    }
    return;
  }
  for (const protectedPath of protectedPaths(repository)) {
    if (isWithin(canonicalPath(protectedPath).path, path)) {
      throw unsafe(
        `Refusing a work directory inside ${protectedPath}: ${path}.`,
        "workdir-unsafe"
      );
    }
  }
};

// A checkout someone placed inside a work directory survives its removal.
const assertHoldsNoCheckout = (
  repository: WorkDirectoryRepository,
  path: string
): void => {
  for (const protectedPath of protectedPaths(repository)) {
    if (isWithin(path, canonicalPath(protectedPath).path)) {
      throw unsafe(
        `Refusing to remove ${path}, which holds ${protectedPath}.`,
        "workdir-unsafe"
      );
    }
  }
};

// The group-write (0o020) and other-write (0o002) permission bits.
const writableByOthers = (mode: number): boolean =>
  Math.floor(mode / 0o20) % 2 === 1 || Math.floor(mode / 0o2) % 2 === 1;

const isSticky = (mode: number): boolean => Math.floor(mode / 0o1000) % 2 === 1;

const currentUser = (): number | undefined => process.getuid?.();

// Another user could otherwise pre-create a shared temporary path and read or
// plant the files an agent passes to the CLI.
const assertPrivateDirectory = (path: string): void => {
  if (process.platform === "win32") {
    windowsGuard("private", path);
    return;
  }
  const metadata = lstatSync(path);
  const uid = currentUser();
  if (
    metadata.isSymbolicLink() ||
    !metadata.isDirectory() ||
    (uid !== undefined && metadata.uid !== uid) ||
    writableByOthers(metadata.mode)
  ) {
    throw unsafe(
      `Refusing a work directory that is a symlink, not a directory, owned by another user, or writable by others: ${path}.`,
      "workdir-unsafe"
    );
  }
};

// Only this user or root may rename anything above the root, or replace it:
// a writable ancestor must be sticky, as /tmp is. Each step is checked
// without following links, so a link swapped into the path is refused.
const assertTrustedAncestors = (realPath: string): void => {
  if (process.platform === "win32") {
    windowsGuard("ancestor", realPath);
    return;
  }
  const uid = currentUser();
  let current = realPath;
  for (;;) {
    const metadata = lstatSync(current);
    if (
      !metadata.isDirectory() ||
      (uid !== undefined && metadata.uid !== uid && metadata.uid !== 0) ||
      (writableByOthers(metadata.mode) && !isSticky(metadata.mode))
    ) {
      throw unsafe(
        `Refusing a work directory under ${current}, which another user could replace.`,
        "workdir-unsafe"
      );
    }
    const parent = dirname(current);
    if (parent === current) {
      return;
    }
    current = parent;
  }
};

const ensurePrivateDirectory = (path: string): void => {
  if (process.platform === "win32") {
    windowsGuard("ensure", path);
    return;
  }
  if (!existsSync(path)) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }
  assertPrivateDirectory(path);
};

// A Windows work root must be independent of any managed repository/agent
// layout, even another repository's key or an existing 8.3 alias.
const assertIndependentWindowsRoot = (root: string): void => {
  let current = windowsCanonicalPath(root).path;
  for (;;) {
    if (
      WINDOWS_REPO_KEY.test(basename(current)) ||
      WINDOWS_AGENT_LEAF.test(basename(current))
    ) {
      throw unsafe(
        `Refusing nested managed Windows work root: ${root}.`,
        "workdir-unsafe"
      );
    }
    const parent = dirname(current);
    if (parent === current) {
      return;
    }
    current = parent;
  }
};

/**
 * Validates the root and this repository's directory under it, creating
 * them when missing, and returns the directory's real path.
 */
export const repositoryWorkDirectory = (
  repository: WorkDirectoryRepository,
  environment: NodeJS.ProcessEnv = process.env
): string => {
  const configured = configuredWorkRoot(environment);
  if (process.platform === "win32") {
    assertIndependentWindowsRoot(configured);
  }
  // Resolve the ancestors once, never the root itself: a root that is a
  // symlink must be refused, not followed.
  const parent =
    process.platform === "win32"
      ? windowsCanonicalPath(dirname(configured))
      : canonicalPath(dirname(configured));
  const root = join(parent.path, basename(configured));
  assertOutsideRepository(repository, root);
  assertTrustedAncestors(parent.existing);
  // Create each missing parent alone and check it before descending, so a
  // link swapped in is refused before anything is made through it.
  let created = parent.existing;
  for (const segment of parent.missing) {
    created = join(created, segment);
    ensurePrivateDirectory(created);
  }
  assertTrustedAncestors(parent.path);
  ensurePrivateDirectory(root);
  const directory = join(root, repositoryKey(repository));
  if (process.platform === "win32") {
    assertOutsideRepository(repository, directory);
  }
  ensurePrivateDirectory(directory);
  return directory;
};

const agentPrefix = (agentId: string): string =>
  `${slug(agentId, "agent")}-${sha256(agentId).slice(0, 8)}.`;

/** Creates a new, unique, private work directory for the agent. */
export const createWorkDirectory = (
  repository: WorkDirectoryRepository,
  agentId: string,
  environment: NodeJS.ProcessEnv = process.env
): string => {
  const directory = repositoryWorkDirectory(repository, environment);
  if (process.platform === "win32") {
    const path = join(directory, agentPrefix(agentId) + randomUUID());
    windowsGuard("create", path);
    assertPrivateDirectory(path);
    const real = realpathSync(path);
    assertOutsideRepository(repository, real);
    return real;
  }
  const path = mkdtempSync(join(directory, agentPrefix(agentId)));
  assertPrivateDirectory(path);
  return path;
};

// A path is one of this repository's work directories only when it is a
// private directory, directly inside a private directory named for this
// repository, under a private root with trusted ancestors. Bindings are read
// from disk, so nothing else is ever removed.
const assertRepositoryWorkDirectory = (
  repository: WorkDirectoryRepository,
  path: string
): void => {
  const parent = dirname(path);
  const root = dirname(parent);
  if (
    !isAbsolute(path) ||
    normalize(path) !== path ||
    path.endsWith(sep) ||
    basename(parent) !== repositoryKey(repository)
  ) {
    throw unsafe(
      `Not a work directory of this repository: ${path}.`,
      "workdir-foreign"
    );
  }
  if (process.platform === "win32") {
    if (!WINDOWS_AGENT_LEAF.test(basename(path))) {
      throw unsafe("Unverified Windows managed agent leaf.", "workdir-foreign");
    }
    assertIndependentWindowsRoot(root);
  }
  assertTrustedAncestors(dirname(root));
  assertPrivateDirectory(root);
  assertPrivateDirectory(parent);
  assertPrivateDirectory(path);
  if (realpathSync(path) !== path) {
    throw unsafe(
      `Not a work directory of this repository: ${path}.`,
      "workdir-foreign"
    );
  }
  assertOutsideRepository(repository, path);
};

/** The work directory holding `filePath`, when it is in one. */
export const workDirectoryContaining = (
  repository: WorkDirectoryRepository,
  filePath: string
): string | null => {
  if (process.platform === "win32") {
    return null;
  }
  let current = dirname(realpathSync(filePath));
  for (;;) {
    if (basename(dirname(current)) === repositoryKey(repository)) {
      try {
        assertRepositoryWorkDirectory(repository, current);
        return current;
      } catch {
        return null;
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
};

const bindingsRoot = (commonGitDirectory: string): string =>
  assertNoSymlinkAncestors(commonGitDirectory, BINDINGS_DIRECTORY);

// A run's bindings directory is removed recursively when the run closes, so
// its ID must name exactly one entry under the bindings root: `..` would
// name the Simple Changes state directory itself, and `.` every run's.
const bindingsDirectory = (
  commonGitDirectory: string,
  runId: string,
  registry = BINDINGS_DIRECTORY
): string => {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new SimpleChangesError(
      `Invalid run ID ${JSON.stringify(runId)}: it must match run-[a-z0-9-]+.`,
      EXIT_CODES.validation,
      { guard: "run-id-invalid" }
    );
  }
  return assertNoSymlinkAncestors(commonGitDirectory, join(registry, runId));
};

const bindingPath = (
  commonGitDirectory: string,
  runId: string,
  agentId: string,
  registry = BINDINGS_DIRECTORY
): string =>
  join(
    bindingsDirectory(commonGitDirectory, runId, registry),
    `${sha256(agentId).slice(0, 16)}.json`
  );

const readBinding = (path: string): WorkDirectoryBinding | null => {
  try {
    const value = JSON.parse(
      readFileSync(path, "utf8")
    ) as Partial<WorkDirectoryBinding>;
    return typeof value.agentId === "string" &&
      typeof value.path === "string" &&
      value.schemaVersion === 1
      ? {
          agentId: value.agentId,
          path: value.path,
          schemaVersion: 1,
          session: typeof value.session === "string" ? value.session : null,
        }
      : null;
  } catch {
    return null;
  }
};

// Every binding file a run holds, with its parsed binding when valid.
const runBindings = (
  commonGitDirectory: string,
  runId: string
): { binding: WorkDirectoryBinding | null; file: string }[] => {
  const directory = bindingsDirectory(commonGitDirectory, runId);
  if (!(existsSync(directory) && lstatSync(directory).isDirectory())) {
    return [];
  }
  return readdirSync(directory).map((name) => {
    const file = join(directory, name);
    return { binding: readBinding(file), file };
  });
};

// The runs that hold bindings, excluding malformed entries.
const boundRuns = (commonGitDirectory: string): string[] => {
  const root = bindingsRoot(commonGitDirectory);
  return existsSync(root)
    ? readdirSync(root).filter((runId) => RUN_ID_PATTERN.test(runId))
    : [];
};

const readWindowsBinding = (
  repository: WorkDirectoryRepository,
  runId: string,
  agentId: string
): WorkDirectoryBinding | null => {
  const legacy = bindingPath(repository.commonGitDirectory, runId, agentId);
  if (windowsPathExists(legacy)) {
    throw new Error(
      "Legacy Windows binding exists. Preserving all records and scratch."
    );
  }
  const file = bindingPath(
    repository.commonGitDirectory,
    runId,
    agentId,
    WINDOWS_BINDINGS_DIRECTORY
  );
  if (!windowsPathExists(file)) {
    return null;
  }
  if (!lstatSync(file).isFile()) {
    throw new Error("Windows binding is not an ordinary file.");
  }
  windowsGuard("private", dirname(file));
  windowsGuard("file", file);
  const value = JSON.parse(
    readFileSync(file, "utf8")
  ) as Partial<WorkDirectoryBinding>;
  if (
    value.schemaVersion !== 1 ||
    value.agentId !== agentId ||
    value.nativeRunId !== runId ||
    typeof value.path !== "string" ||
    typeof value.nativeIdentity !== "string" ||
    !WINDOWS_IDENTITY.test(value.nativeIdentity) ||
    typeof value.session !== "string" ||
    !WINDOWS_SESSION.test(value.session)
  ) {
    throw new Error(
      "Unverified Windows binding; preserving all records and scratch."
    );
  }
  assertRepositoryWorkDirectory(repository, value.path);
  if (
    !basename(value.path).startsWith(agentPrefix(agentId)) ||
    windowsGuard("identity", value.path).identities.at(-1) !==
      value.nativeIdentity
  ) {
    throw new Error(
      "Windows work-directory ownership does not match its recorded physical identity."
    );
  }
  return value as WorkDirectoryBinding;
};

/** The directory bound to this agent in this run, when it still exists. */
export const runWorkDirectoryBinding = (
  repository: WorkDirectoryRepository,
  runId: string,
  agentId: string
): RunWorkDirectoryBinding | null => {
  if (process.platform === "win32") {
    const native = readWindowsBinding(repository, runId, agentId);
    return native ? { path: native.path, session: native.session } : null;
  }
  const binding = readBinding(
    bindingPath(repository.commonGitDirectory, runId, agentId)
  );
  return binding && existsSync(binding.path)
    ? { path: binding.path, session: binding.session }
    : null;
};

const writeBinding = (
  repository: WorkDirectoryRepository,
  runId: string,
  binding: WorkDirectoryBinding
): void => {
  const target = bindingPath(
    repository.commonGitDirectory,
    runId,
    binding.agentId
  );
  ensureStateDirectory(repository.commonGitDirectory, dirname(target));
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(binding, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  renameSync(temporary, target);
};

// Windows publishes only from a verified private temporary record into a
// verified private state directory. Exclusive copy cannot replace any
// existing authoritative record. A partial failure remains preserved and
// fails closed on lookup; temporary records are never deletion authority.
const writeWindowsBinding = (
  repository: WorkDirectoryRepository,
  runId: string,
  binding: WorkDirectoryBinding
): void => {
  const target = bindingPath(
    repository.commonGitDirectory,
    runId,
    binding.agentId,
    WINDOWS_BINDINGS_DIRECTORY
  );
  const state = join(repository.commonGitDirectory, "simple-changes");
  const roots = [
    state,
    join(repository.commonGitDirectory, WINDOWS_BINDINGS_DIRECTORY),
    dirname(target),
  ];
  for (const root of roots) {
    windowsGuard("prefix", root);
    windowsGuard("ensure", root);
    windowsGuard("private", root);
  }
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(binding, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  windowsGuard("file", temporary);
  copyFileSync(temporary, target, constants.COPYFILE_EXCL);
  windowsGuard("file", target);
};

// No transfer or adoption on Windows. Existing ownership stays intact and
// a different known session must not silently claim it.
const bindWindowsWorkDirectory = (
  repository: WorkDirectoryRepository,
  runId: string,
  agentId: string,
  session: string | null,
  environment: NodeJS.ProcessEnv
): string => {
  // An unidentified prepare-agent may need scratch, but cannot establish
  // authority or reuse another preparation. Every such call is fresh/unbound.
  if (session === null) {
    return createWorkDirectory(repository, agentId, environment);
  }
  if (!WINDOWS_SESSION.test(session)) {
    throw new Error("Invalid Windows harness-session binding.");
  }
  const existing = readWindowsBinding(repository, runId, agentId);
  if (existing) {
    if (existing.session !== session) {
      throw new Error(
        "Windows binding belongs to another known session; preserving it."
      );
    }
    return existing.path;
  }
  const path = createWorkDirectory(repository, agentId, environment);
  const nativeIdentity = windowsGuard("identity", path).identities.at(-1);
  if (!nativeIdentity) {
    throw new Error("Windows work directory identity unavailable.");
  }
  writeWindowsBinding(repository, runId, {
    agentId,
    nativeIdentity,
    nativeRunId: runId,
    path,
    schemaVersion: 1,
    session,
  });
  const verified = readWindowsBinding(repository, runId, agentId);
  if (verified?.path !== path || verified.session !== session) {
    throw new Error("Windows binding readback failed; scratch preserved.");
  }
  return path;
};

/**
 * Records the run's work directory for this agent and returns it: the one
 * already bound, else `candidate` (the directory holding the opening
 * inventory), else a new one. Callers bind the run's controller and authors,
 * and any other agent the run's `workdir` serves, so a clean close removes
 * every directory the run used; the binding follows the agent to `session`.
 */
export const bindRunWorkDirectory = (
  repository: WorkDirectoryRepository,
  runId: string,
  agentId: string,
  session: string | null,
  candidate: string | null,
  environment: NodeJS.ProcessEnv = process.env
): string => {
  if (process.platform === "win32") {
    return bindWindowsWorkDirectory(
      repository,
      runId,
      agentId,
      session,
      environment
    );
  }
  const existing = runWorkDirectoryBinding(repository, runId, agentId);
  if (existing) {
    assertRepositoryWorkDirectory(repository, existing.path);
    if (session !== null && existing.session !== session) {
      writeBinding(repository, runId, {
        agentId,
        path: existing.path,
        schemaVersion: 1,
        session,
      });
    }
    return existing.path;
  }
  if (candidate) {
    // Only one run is live, so a candidate another run still records belongs
    // to a finished run: move it here before that run's directories go.
    for (const otherRun of boundRuns(repository.commonGitDirectory)) {
      for (const { binding, file } of runBindings(
        repository.commonGitDirectory,
        otherRun
      )) {
        if (otherRun !== runId && binding?.path === candidate) {
          rmSync(file, { force: true });
        }
      }
    }
  }
  const path =
    candidate ?? createWorkDirectory(repository, agentId, environment);
  assertRepositoryWorkDirectory(repository, path);
  writeBinding(repository, runId, { agentId, path, schemaVersion: 1, session });
  return path;
};

// Present in any form, even as a dangling link, the copy keeps the directory.
const assertNoPreservationCopy = (path: string): void => {
  const copy = join(path, PRESERVATION_COPY);
  try {
    lstatSync(copy);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  throw new SimpleChangesError(
    `It holds ${PRESERVATION_COPY}, so it may hold the only copy of uncommitted work. Once the target or a pushed branch is proven to contain that work, run \`chmod -R u+w ${shellWord(copy)}\` and \`simple-changes workdir remove ${shellWord(path)}\`.`,
    EXIT_CODES.unsafe,
    { guard: "workdir-holds-preservation" }
  );
};

/**
 * Removes every work directory bound to the run, then its bindings. A path
 * that fails validation, or still holds a preservation copy, is kept,
 * reported, and never removed.
 */
export const removeRunWorkDirectories = (
  repository: WorkDirectoryRepository,
  runId: string
): RunWorkDirectoryRemoval => {
  if (process.platform === "win32") {
    return {
      kept: [
        {
          path: join(
            repository.commonGitDirectory,
            WINDOWS_BINDINGS_DIRECTORY,
            runId
          ),
          reason: WINDOWS_PRESERVATION,
        },
      ],
      removed: [],
    };
  }
  const result: RunWorkDirectoryRemoval = { kept: [], removed: [] };
  for (const { binding } of runBindings(repository.commonGitDirectory, runId)) {
    if (!(binding && existsSync(binding.path))) {
      continue;
    }
    try {
      assertRepositoryWorkDirectory(repository, binding.path);
      assertHoldsNoCheckout(repository, binding.path);
      assertNoPreservationCopy(binding.path);
      rmSync(binding.path, { force: true, recursive: true });
      result.removed.push(binding.path);
    } catch (error) {
      result.kept.push({
        path: binding.path,
        reason: (error as Error).message,
      });
    }
  }
  rmSync(bindingsDirectory(repository.commonGitDirectory, runId), {
    force: true,
    recursive: true,
  });
  result.removed.sort((left, right) => left.localeCompare(right));
  return result;
};

/**
 * Removes the directories of every run other than `activeRunId`: only one
 * run is live in a repository, so the others closed, were archived, or were
 * replaced without a clean finalization.
 */
export const removeFinishedRunWorkDirectories = (
  repository: WorkDirectoryRepository,
  activeRunId: string
): RunWorkDirectoryRemoval => {
  if (process.platform === "win32") {
    return {
      kept: [
        {
          path: join(repository.commonGitDirectory, WINDOWS_BINDINGS_DIRECTORY),
          reason: WINDOWS_PRESERVATION,
        },
      ],
      removed: [],
    };
  }
  const result: RunWorkDirectoryRemoval = { kept: [], removed: [] };
  for (const runId of boundRuns(repository.commonGitDirectory)) {
    if (runId === activeRunId) {
      continue;
    }
    const removal = removeRunWorkDirectories(repository, runId);
    result.removed.push(...removal.removed);
    result.kept.push(...removal.kept);
  }
  return result;
};

/** Removes one work directory of this repository unless a live run holds it. */
export const removeWorkDirectory = (
  repository: WorkDirectoryRepository,
  path: string,
  activeRunId: string | null
): string => {
  if (process.platform === "win32") {
    throw new SimpleChangesError(WINDOWS_PRESERVATION, EXIT_CODES.unsafe, {
      guard: "workdir-unsafe",
    });
  }
  const real = realpathSync(path);
  assertRepositoryWorkDirectory(repository, real);
  if (
    activeRunId &&
    runBindings(repository.commonGitDirectory, activeRunId).some(
      ({ binding }) => binding?.path === real
    )
  ) {
    throw new SimpleChangesError(
      `${real} belongs to active run ${activeRunId}; its clean finalization removes it.`,
      EXIT_CODES.unsafe,
      { guard: "workdir-active-run" }
    );
  }
  assertHoldsNoCheckout(repository, real);
  rmSync(real, { force: true, recursive: true });
  return real;
};
