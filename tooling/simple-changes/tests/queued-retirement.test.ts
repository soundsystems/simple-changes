import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { spawnSync } from "bun";
import {
  finalizeLoop,
  prepareAgentWorktree,
  startLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import {
  type QueuedWorktreesRecord,
  queuedTargetBinding,
  readQueuedWorktreesRecords,
  safeTargetAddress,
} from "../../../skills/simple-changes/scripts/lib/queued-worktrees.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

// Any regression moving a folder is confined to a disposable test directory. However it is run, with the
// preload or without it, that is a private temporary folder: the variable
// is set here as well, before any test starts, and every command line a
// test starts inherits it. No test here can reach the real Trash.
const TRASH_VARIABLE = "SIMPLE_CHANGES_TRASH_DIR";
const environmentTrash = realpathSync(
  mkdtempSync(join(tmpdir(), "simple-changes-test-trash-"))
);
process.env[TRASH_VARIABLE] = environmentTrash;

const fixtures: TestRepository[] = [];
setDefaultTimeout(120_000);
afterEach(() => {
  for (const fixture of fixtures) {
    fixture.cleanup();
  }
  fixtures.length = 0;
  // Only this file's own stand-in folder is emptied.
  for (const name of readdirSync(environmentTrash)) {
    rmSync(join(environmentTrash, name), { force: true, recursive: true });
  }
});

const REGISTRATION_FILE = "simple-changes-queued-worktree";
const NO_REVIEWS = "The shared folder remote has no reviews.";
const APP = 'def greet():\n    print("hello")\n';
const QUEUED_LINE = '    print("queued")\n';

interface Project extends TestRepository {
  remote: string;
  /** This project's own stand-in for the Trash. */
  trash: string;
}

/**
 * A project as a newcomer has it: a pushed main branch that tracks a link
 * and ignores `.env.local`, with `origin` as its one remote.
 */
const createProject = (): Project => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  writeFixture(
    fixture.root,
    ".gitignore",
    ".env.local\nnode_modules/\n*.log\n"
  );
  writeFixture(fixture.root, "app.py", APP);
  symlinkSync("README.md", join(fixture.root, "README.link"));
  git(fixture.root, ["add", ".gitignore", "app.py", "README.link"]);
  git(fixture.root, ["commit", "-m", "Project files"]);
  const remote = join(fixture.base, "remote.git");
  git(fixture.base, ["init", "--bare", "-b", "main", remote]);
  git(fixture.root, ["remote", "add", "origin", remote]);
  git(fixture.root, ["push", "-u", "origin", "main:main"]);
  git(fixture.root, ["remote", "set-head", "origin", "main"]);
  return { ...fixture, remote, trash: join(fixture.base, "Trash") };
};

const start = (project: Project, agentId: string) => ({
  lease: startLoop(project.root, agentId, "queue"),
});
interface PutUpOptions {
  /** Runs after the push and before the run closes. */
  beforeClose?: (prepared: { branch: string; path: string }) => void;
  contents?: string;
  file?: string;
  remote?: string;
}

/**
 * One finished "put my change up": a Queue run that packages an edit in its
 * own worktree, pushes the branch, and closes queued for review, keeping
 * the worktree.
 */
const putUp = (
  project: Project,
  name: string,
  {
    beforeClose,
    contents = `${APP}${QUEUED_LINE}`,
    file = "app.py",
    remote = "origin",
  }: PutUpOptions = {}
) => {
  const { lease } = start(project, `controller-${name}`);
  const prepared = prepareAgentWorktree(
    project.root,
    lease.runId,
    `author-${name}`,
    `put up ${name}`
  );
  writeFixture(prepared.path, file, contents);
  git(prepared.path, ["add", file]);
  git(prepared.path, ["commit", "-m", `Put up ${name}`]);
  git(prepared.path, [
    "push",
    "-u",
    remote,
    `${prepared.branch}:${prepared.branch}`,
  ]);
  beforeClose?.(prepared);
  const closed = finalizeLoop(
    project.root,
    lease.runId,
    `controller-${name}`,
    "The change is up for review.",
    { noProposal: NO_REVIEWS }
  );
  expect(closed.blockers).toEqual([]);
  expect(closed.outcome).toBe("completed");
  return {
    ...prepared,
    closed,
    head: git(prepared.path, ["rev-parse", "HEAD"]),
    runId: lease.runId,
  };
};

type Copy = ReturnType<typeof putUp>;

let clones = 0;

/**
 * A reviewer lands something on the remote's main. The project then
 * fetches, unless the test leaves this machine behind the remote.
 */
const landOnRemote = (
  project: Project,
  land: (clone: string) => void,
  remote = project.remote,
  fetch = true
): void => {
  clones += 1;
  const clone = join(project.base, `reviewer-${clones}`);
  git(project.base, ["clone", remote, clone]);
  git(clone, ["config", "user.name", "A Reviewer"]);
  git(clone, ["config", "user.email", "reviewer@simple-changes.invalid"]);
  land(clone);
  git(clone, ["push", "origin", "main:main"]);
  if (fetch) {
    git(project.root, ["fetch", "--all"]);
  }
};

const mergeBranches = (project: Project, ...copies: Copy[]): void =>
  landOnRemote(project, (clone) => {
    for (const copy of copies) {
      git(clone, [
        "merge",
        "--no-ff",
        "-m",
        `Merge ${copy.branch}`,
        `origin/${copy.branch}`,
      ]);
    }
  });

const recordPath = (project: Project, runId: string): string =>
  join(
    project.root,
    ".git",
    "simple-changes",
    "queued-worktrees",
    `${runId}.json`
  );

const readRecord = (project: Project, runId: string): QueuedWorktreesRecord =>
  JSON.parse(
    readFileSync(recordPath(project, runId), "utf8")
  ) as QueuedWorktreesRecord;

const privateGitDirectory = (path: string): string =>
  git(path, ["rev-parse", "--absolute-git-dir"]);

const branchHead = (project: Project, branch: string): string | null => {
  const result = spawnSync([
    "git",
    "-C",
    project.root,
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${branch}`,
  ]);
  return result.exitCode === 0
    ? new TextDecoder().decode(result.stdout).trim()
    : null;
};

const listedWorktrees = (project: Project): string[] =>
  git(project.root, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).replaceAll("/", sep));

/** The copy is exactly as the run left it: folder, registration, branch. */
const expectKept = (project: Project, copy: Copy): void => {
  expect(existsSync(copy.path)).toBe(true);
  expect(git(copy.path, ["rev-parse", "HEAD"])).toBe(copy.head);
  expect(branchHead(project, copy.branch)).toBe(copy.head);
  expect(listedWorktrees(project)).toContain(copy.path);
};

describe("what a Queue run records about the worktree it kept", () => {
  test("keeps immutable Queue evidence without writing legacy Trash authority", () => {
    const project = createProject();
    const copy = putUp(project, "one", {
      beforeClose: ({ path }) => {
        const marker = join(privateGitDirectory(path), REGISTRATION_FILE);
        expect(existsSync(marker)).toBe(false);
        expect(existsSync(`${marker}.folder`)).toBe(false);
      },
    });
    expect(existsSync(recordPath(project, copy.runId))).toBe(false);
    const stored = JSON.parse(readFileSync(copy.closed.receiptPath, "utf8"));
    expect(stored.receipt.queued.keptWorktrees).toEqual([copy.path]);
    expect(copy.closed.receipt.queued?.summary).toContain(
      "Later runs keep these copies unless you separately approve cleanup."
    );
    expectKept(project, copy);
  });

  test("a target with more than one remote address is not bound, so its worktrees are never moved", () => {
    const project = createProject();
    git(project.root, [
      "remote",
      "set-url",
      "--add",
      "origin",
      join(project.base, "mirror.git"),
    ]);

    expect(queuedTargetBinding(project.root, "origin/main")).toEqual({
      unbound: "origin does not have exactly one address to ask",
    });
    expect(queuedTargetBinding(project.root, "main")).toEqual({
      unbound: "main is not a branch on a remote",
    });
  });

  test("a tracking ref that two remotes could own is not bound", () => {
    const project = createProject();
    // `team/fork` has a branch `main`; `team` could as well have a branch
    // named `fork/main`, so `refs/remotes/team/fork/main` reads two ways.
    git(project.root, ["remote", "add", "team/fork", project.remote]);
    git(project.root, ["fetch", "team/fork"]);
    git(project.root, [
      "config",
      "remote.team.fetch",
      "+refs/heads/*:refs/remotes/team/*",
    ]);

    expect(queuedTargetBinding(project.root, "team/fork/main")).toEqual({
      unbound: "team/fork/main does not name one branch on exactly one remote",
    });
  });
});

describe("a remote address is recorded only in a form that is safe to keep", () => {
  test("a web address loses its user name and password, and nothing else", () => {
    expect(
      safeTargetAddress("https://alice:s3cret@example.com/team/repo.git")
    ).toBe("https://example.com/team/repo.git");
    expect(safeTargetAddress("https://token@example.com/team/repo.git")).toBe(
      "https://example.com/team/repo.git"
    );
    expect(safeTargetAddress("https://example.com/team/repo.git")).toBe(
      "https://example.com/team/repo.git"
    );
  });

  test("two SSH users stay two addresses, because the same path can be two repositories", () => {
    const alice = safeTargetAddress("ssh://alice@host.example/~/repo.git");
    const bob = safeTargetAddress("ssh://bob@host.example/~/repo.git");

    expect(alice).toBe("ssh://alice@host.example/~/repo.git");
    expect(bob).toBe("ssh://bob@host.example/~/repo.git");
    expect(safeTargetAddress("alice@host.example:repo.git")).toBe(
      "alice@host.example:repo.git"
    );
    expect(safeTargetAddress("bob@host.example:repo.git")).toBe(
      "bob@host.example:repo.git"
    );
  });

  test("an address that cannot be read safely is declined", () => {
    for (const address of [
      // A helper form hides its own address, here with a password in it.
      "https::https://user:password@host.example/repo.git",
      "ext::ssh -i key host.example repo",
      // A password where none belongs.
      "ssh://alice:s3cret@host.example/repo.git",
      "file://alice:s3cret@host.example/srv/repo.git",
      "user:s3cret@host.example:repo.git",
      // A query or fragment can carry a token.
      "https://host.example/repo.git?private_token=abc",
      "https://host.example/repo.git#abc",
      // A scheme this does not know.
      "codecommit://profile@repo",
      // A relative path, which Git could read as a remote's name.
      "upstream",
      "../repo.git",
      "team/fork",
      // An option, an empty address, a line break.
      "--upload-pack=touch /tmp/x",
      "",
      "https://host.example/repo.git\nhttps://other.example/x.git",
    ]) {
      expect(safeTargetAddress(address)).toBeNull();
    }
    expect(safeTargetAddress("/srv/git/repo.git")).toBe("/srv/git/repo.git");
    expect(safeTargetAddress("file:///srv/git/repo.git")).toBe(
      "file:///srv/git/repo.git"
    );
    expect(safeTargetAddress("git://host.example/repo.git")).toBe(
      "git://host.example/repo.git"
    );
  });

  test("a relative or helper address leaves the target unbound", () => {
    const project = createProject();
    git(project.root, ["remote", "set-url", "origin", "../remote.git"]);
    expect(queuedTargetBinding(project.root, "origin/main")).toEqual({
      unbound:
        "the address of origin is not in a form that can be recorded safely",
    });

    git(project.root, [
      "remote",
      "set-url",
      "origin",
      "https::https://user:password@host.example/repo.git",
    ]);
    expect(queuedTargetBinding(project.root, "origin/main")).toEqual({
      unbound:
        "the address of origin is not in a form that can be recorded safely",
    });
  });

  test("a password in the remote address reaches neither the record nor the report", () => {
    const project = createProject();
    // Fetches go to an address with a password in it, which nothing
    // listens on; pushes go to the shared folder.
    git(project.root, [
      "remote",
      "set-url",
      "origin",
      "http://alice:s3cret@127.0.0.1:1/team/repo.git",
    ]);
    git(project.root, [
      "remote",
      "set-url",
      "--push",
      "origin",
      project.remote,
    ]);
    const copy = putUp(project, "one");

    expect(existsSync(recordPath(project, copy.runId))).toBe(false);
    const recorded = JSON.stringify(copy.closed.receipt.queued);
    expect(recorded).not.toContain("s3cret");
    expect(recorded).not.toContain("alice");

    start(project, "next");
    expectKept(project, copy);
  });
});

for (const mode of ["queue", "sweep"] as const) {
  for (const ignored of [true, false]) {
    test(`a fresh ${mode} preserves a merged checkout with ignored files: ${ignored}`, () => {
      const project = createProject();
      const copy = putUp(project, "one");
      mergeBranches(project, copy);
      const path = join(copy.path, ".env.local");
      if (ignored) {
        writeFileSync(path, "preserve");
      }
      // Recreate an exact pre-0.50 receipt and registration that a legacy
      // runtime would have treated as eligible. The new reader preserves it.
      const directory = privateGitDirectory(copy.path);
      const stamp = lstatSync(copy.path, { bigint: true });
      const registrationId = "11111111-2222-4333-8444-555555555555";
      writeFileSync(join(directory, REGISTRATION_FILE), `${registrationId}\n`);
      writeFileSync(
        join(directory, `${REGISTRATION_FILE}.folder`),
        `${stamp.dev}:${stamp.ino}:${stamp.birthtimeNs}\n${copy.runId}\n`
      );
      const file = recordPath(project, copy.runId);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          closedAt: copy.closed.receipt.finalizedAt,
          kind: "queued-worktrees",
          mode: "queue",
          runId: copy.runId,
          schemaVersion: 1,
          worktrees: [
            {
              branch: copy.branch,
              path: copy.path,
              registrationId,
              target: {
                ref: "refs/heads/main",
                remote: "origin",
                url: project.remote,
              },
            },
          ],
        })
      );
      const before = readRecord(project, copy.runId);
      expect(readQueuedWorktreesRecords(join(project.root, ".git"))).toEqual([
        before,
      ]);
      const next = startLoop(project.root, "next", mode);
      expect(next.worktrees.some((item) => item.path === copy.path)).toBe(true);
      expectKept(project, copy);
      expect(readRecord(project, copy.runId)).toEqual(before);
      expect(readdirSync(environmentTrash)).toEqual([]);
      if (ignored) {
        expect(readFileSync(path, "utf8")).toBe("preserve");
      }
    });
  }
}
