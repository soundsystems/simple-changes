import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "bun";
import { captureInventory } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  loopLeasePath,
  readLoopLease,
} from "../../../skills/simple-changes/scripts/lib/loop-lease-core.ts";
import {
  type PreparedAgentWorktree,
  prepareAgentWorktree,
} from "../../../skills/simple-changes/scripts/lib/loop-lease-worktrees.ts";
import { slug } from "../../../skills/simple-changes/scripts/lib/managed-worktrees.ts";

const decoder = new TextDecoder();

export const git = (cwd: string, args: string[]): string => {
  const result = spawnSync(["git", "-C", cwd, ...args], {
    stderr: "pipe",
    stdout: "pipe",
  });
  const stdout = decoder.decode(result.stdout);
  const stderr = decoder.decode(result.stderr);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${stderr || stdout}`);
  }
  return stdout.trim();
};

export interface TestRepository {
  base: string;
  cleanup: () => void;
  root: string;
}

/** `initArguments` go to `git init`, such as `--ref-format=reftable`. */
export const createTestRepository = (
  initArguments: readonly string[] = []
): TestRepository => {
  const temporaryBase = mkdtempSync(join(tmpdir(), "simple-changes-test-"));
  const base = realpathSync(temporaryBase);
  const repositoryPath = join(base, "repo");
  mkdirSync(repositoryPath);
  const root = realpathSync(repositoryPath);
  git(root, ["init", "-b", "main", ...initArguments]);
  git(root, ["config", "user.name", "Simple Changes Tests"]);
  git(root, ["config", "user.email", "tests@simple-changes.invalid"]);
  writeFileSync(join(root, "README.md"), "# Fixture\n");
  git(root, ["add", "README.md"]);
  git(root, ["commit", "-m", "Initial fixture"]);
  return {
    base,
    cleanup: () => rmSync(temporaryBase, { force: true, recursive: true }),
    root,
  };
};

/**
 * A commit with `parents` whose tree is `commit`'s, except that `path` holds
 * `contents`, written through an index of its own under `base`, so no
 * branch, index, or checkout changes: what a `git replace` ref or a graft
 * can show in place of a real commit.
 */
export const commitWithFile = (
  root: string,
  base: string,
  commit: string,
  path: string,
  contents: string,
  parents: string[]
): string => {
  const index = join(mkdtempSync(join(base, "index-")), "index");
  const run = (args: string[], stdin?: string): string => {
    const result = spawnSync(["git", "-C", root, ...args], {
      env: { ...process.env, GIT_INDEX_FILE: index },
      stderr: "pipe",
      ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }),
      stdout: "pipe",
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed: ${decoder.decode(result.stderr)}`
      );
    }
    return decoder.decode(result.stdout).trim();
  };
  run(["read-tree", commit]);
  const blob = run(["hash-object", "-w", "--stdin"], contents);
  run(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`]);
  const tree = run(["write-tree"]);
  return run([
    "commit-tree",
    tree,
    ...parents.flatMap((parent) => ["-p", parent]),
    "-m",
    `Stand-in for ${commit}`,
  ]);
};

export const writeFixture = (
  root: string,
  relativePath: string,
  contents: string
): void => {
  const path = join(root, relativePath);
  const separator = relativePath.lastIndexOf("/");
  if (separator >= 0) {
    mkdirSync(join(root, relativePath.slice(0, separator)), {
      recursive: true,
    });
  }
  writeFileSync(path, contents);
};

/**
 * The older managed layout's path for an agent's prepared worktree:
 * `<parent of the primary>/.simple-changes-worktrees/<repository>/<run>-<purpose>-<agent>`.
 */
export const legacyPreparedWorktreePath = (
  primaryCheckout: string,
  runId: string,
  agentId: string,
  purpose: string
): string =>
  join(
    dirname(primaryCheckout),
    ".simple-changes-worktrees",
    slug(basename(primaryCheckout), "repository"),
    `${runId.slice(4, 16)}-${slug(purpose, "work")}-${slug(agentId, "agent")}`
  );

/**
 * Records a pending preparation in the older managed layout, as an older
 * runtime that stopped after writing it would leave it, then lets
 * `prepare-agent` resume it. With `createParents`, the older runtime's
 * parent folders exist first, as that runtime made them before Git ran.
 */
export const prepareLegacyLayoutAgentWorktree = (
  repositoryPath: string,
  runId: string,
  agentId: string,
  purpose: string,
  createParents = true
): PreparedAgentWorktree => {
  const lease = readLoopLease(repositoryPath);
  if (!lease) {
    throw new Error("Expected an active loop lease");
  }
  const path = legacyPreparedWorktreePath(
    lease.primaryCheckout,
    runId,
    agentId,
    purpose
  );
  if (createParents) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const purposeSlug = slug(purpose, "work");
  writeFileSync(
    loopLeasePath(lease.commonGitDirectory),
    `${JSON.stringify(
      {
        ...lease,
        preparations: [
          ...lease.preparations,
          {
            agentId,
            baseRevision: lease.targetRevision,
            branch: `simple-changes/${purposeSlug}-${slug(agentId, "agent")}-${runId.slice(4, 16)}`,
            createdAt: new Date().toISOString(),
            path,
            purpose: purposeSlug,
          },
        ],
      },
      null,
      2
    )}\n`
  );
  return prepareAgentWorktree(repositoryPath, runId, agentId, purpose);
};

// Native paths in diagnostics use the host separator. Commands quote the
// backslashes for a POSIX shell, even in an otherwise simple fixture path.
export const fixtureWord = (root: string) =>
  process.platform === "win32" ? `'${root.replaceAll("'", "'\\''")}'` : root;

export const expectedWorkDirectoryWarning = (run: {
  root: string;
  runId?: string;
}) =>
  process.platform === "win32"
    ? `Warning: kept work directory ${join(captureInventory(run.root, { skipWorktreeStatus: true }).repository.commonGitDirectory, "simple-changes", "windows-work-directories", run.runId ?? "")}: Windows work-directory cleanup is disabled; all scratch and binding records are preserved pending a separate reviewed ownership lifecycle.\n`
    : "";

export const writeTestAdapter = (root: string) => {
  const directory = join(root, "adapter");
  mkdirSync(directory);
  if (process.platform === "win32") {
    const source = join(directory, "adapter.ts");
    const binary = join(directory, "adapter.exe");
    writeFileSync(source, 'process.stdout.write("applied");');
    const result = spawnSync([
      process.execPath,
      "build",
      "--compile",
      source,
      "--outfile",
      binary,
    ]);
    if (result.exitCode !== 0) {
      throw new Error(new TextDecoder().decode(result.stderr));
    }
    return binary;
  }
  const script = join(directory, "adapter.sh");
  writeFileSync(script, "#!/bin/sh\nprintf applied\n", { mode: 0o700 });
  chmodSync(script, 0o700);
  return script;
};

// These fixtures print simple words or single-quoted paths. The owner-ref
// case with embedded quotes is executed separately through a real shell.
export const printedArgs = (command: string) =>
  (command.match(/'[^']*'|[^ ]+/gu) ?? [])
    .slice(1)
    .map((word) =>
      word.startsWith("'") && word.endsWith("'") ? word.slice(1, -1) : word
    );
