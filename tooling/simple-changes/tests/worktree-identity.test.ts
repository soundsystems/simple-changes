import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { spawnSync } from "bun";
import { captureInventory } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  finalizeLoop,
  grantLoopOverride,
  startLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import type { WorktreeInventory } from "../../../skills/simple-changes/scripts/lib/types.ts";
import {
  pathIdentity,
  provenUnchangedFrom,
  readIdentityBaselines,
  readWorktreeIdentity,
  recordIdentityBaselines,
} from "../../../skills/simple-changes/scripts/lib/worktree-identity.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

setDefaultTimeout(
  Number(process.env.SIMPLE_CHANGES_TEST_TIMEOUT_MS ?? "") || 60_000
);

let fixtures: TestRepository[] = [];
afterEach(() => {
  for (const fixture of fixtures) {
    fixture.cleanup();
  }
  fixtures = [];
});

const repository = (): TestRepository => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  return fixture;
};

const RUN_ID = "run-identity-test";
const FILE_IDENTITY = /^file:0644:[0-9a-f]{64}$/u;

const primaryOf = (root: string): WorktreeInventory => {
  const primary = captureInventory(root).worktrees.find(
    (worktree) => worktree.isPrimary
  );
  if (!primary) {
    throw new Error("Expected a primary checkout");
  }
  return primary;
};

const runOf = (root: string) => ({
  commonGitDirectory: captureInventory(root).repository.commonGitDirectory,
  runId: RUN_ID,
});

const identityFile = (root: string, runId = RUN_ID): string =>
  join(
    runOf(root).commonGitDirectory,
    "simple-changes",
    "worktree-identity",
    `${runId}.json`
  );

/**
 * Records the primary's identity as a baseline, as loop start does, then
 * applies `change` and proves a fresh capture against that baseline.
 * `digestKept` reports whether the change digest alone could tell.
 */
const proveAfter = (root: string, change: (root: string) => void) => {
  const run = runOf(root);
  const baseline = primaryOf(root);
  recordIdentityBaselines(run, [
    { changeDigest: baseline.changeDigest, worktree: baseline },
  ]);
  change(root);
  const current = primaryOf(root);
  return {
    digestKept: current.changeDigest === baseline.changeDigest,
    proof: provenUnchangedFrom(run, current, baseline.changeDigest),
  };
};

// Git with `input` on its standard input.
const gitWithInput = (cwd: string, args: string[], input: string): string => {
  const result = spawnSync(["git", "-C", cwd, ...args], {
    stderr: "pipe",
    stdin: Buffer.from(input),
    stdout: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed`);
  }
  return new TextDecoder().decode(result.stdout).trim();
};

const retarget = (root: string, path: string, target: string | Buffer) => {
  rmSync(join(root, path));
  symlinkSync(target, join(root, path));
};

const NOT_FROM_BASELINE = { proven: false, reason: "baseline" } as const;

describe("proving a dirty checkout unchanged from its recorded identity", () => {
  test("an unchanged file, dangling link, staged file and rename are proven unchanged (control)", () => {
    const { root } = repository();
    writeFixture(root, "tracked.txt", "tracked\n");
    git(root, ["add", "tracked.txt"]);
    git(root, ["commit", "-q", "-m", "Track"]);
    writeFixture(root, "personal.txt", "kept\n");
    symlinkSync("missing-a", join(root, "link"));
    writeFixture(root, "staged.txt", "staged\n");
    git(root, ["add", "staged.txt"]);
    git(root, ["mv", "tracked.txt", "renamed.txt"]);

    expect(proveAfter(root, () => undefined)).toEqual({
      digestKept: true,
      proof: { proven: true },
    });
  });

  test("a retargeted dangling link keeps its change digest but is not unchanged", () => {
    const { root } = repository();
    symlinkSync("missing-a", join(root, "personal.txt"));

    expect(
      proveAfter(root, () => retarget(root, "personal.txt", "missing-b"))
    ).toEqual({ digestKept: true, proof: NOT_FROM_BASELINE });
  });

  test("link targets that differ only in bytes that are not UTF-8 stay apart, dangling or live", () => {
    const { base, root } = repository();
    const bytes = (last: number) =>
      Buffer.concat([Buffer.from("../out-"), Buffer.from([last])]);
    // Dangling.
    symlinkSync(bytes(0x80), join(root, "personal.txt"));
    const dangling = proveAfter(root, () =>
      retarget(root, "personal.txt", bytes(0x81))
    );
    expect(dangling).toEqual({ digestKept: true, proof: NOT_FROM_BASELINE });
    // Live: both targets exist outside the checkout.
    for (const last of [0x80, 0x81]) {
      writeFileSync(
        Buffer.concat([Buffer.from(`${base}/out-`), Buffer.from([last])]),
        "outside\n"
      );
    }
    retarget(root, "personal.txt", bytes(0x80));
    const live = proveAfter(root, () =>
      retarget(root, "personal.txt", bytes(0x81))
    );
    expect(live).toEqual({ digestKept: true, proof: NOT_FROM_BASELINE });
    // The evidence itself keeps them apart.
    const read = readWorktreeIdentity(primaryOf(root));
    retarget(root, "personal.txt", bytes(0x80));
    const other = readWorktreeIdentity(primaryOf(root));
    expect("paths" in read && "paths" in other).toBe(true);
    if ("paths" in read && "paths" in other) {
      expect(read.paths[0]?.worktree).not.toBe(other.paths[0]?.worktree);
    }
  });

  test("dangling and live transitions are never unchanged", () => {
    const { base, root } = repository();
    symlinkSync("../outside", join(root, "personal.txt"));
    expect(
      proveAfter(root, () => writeFileSync(join(base, "outside"), "now live\n"))
        .proof
    ).toEqual(NOT_FROM_BASELINE);
    expect(proveAfter(root, () => rmSync(join(base, "outside"))).proof).toEqual(
      NOT_FROM_BASELINE
    );
  });

  test("link, file, absence and type transitions are never unchanged", () => {
    const transitions: [
      string,
      (root: string) => void,
      (root: string) => void,
    ][] = [
      [
        "a dangling link becomes a file",
        (root) => symlinkSync("missing", join(root, "personal.txt")),
        (root) => {
          rmSync(join(root, "personal.txt"));
          writeFixture(root, "personal.txt", "missing");
        },
      ],
      [
        "a file becomes a dangling link",
        (root) => writeFixture(root, "personal.txt", "kept\n"),
        (root) => retarget(root, "personal.txt", "missing"),
      ],
      [
        "a modified tracked file is removed",
        (root) => writeFixture(root, "README.md", "edited\n"),
        (root) => rmSync(join(root, "README.md")),
      ],
      [
        "a modified tracked file becomes a dangling link",
        (root) => writeFixture(root, "README.md", "edited\n"),
        (root) => retarget(root, "README.md", "missing"),
      ],
      [
        "a file becomes a directory",
        (root) => writeFixture(root, "personal.txt", "kept\n"),
        (root) => {
          rmSync(join(root, "personal.txt"));
          writeFixture(root, "personal.txt/inner.txt", "kept\n");
        },
      ],
    ];
    for (const [name, setup, change] of transitions) {
      const { root } = repository();
      setup(root);
      expect([name, proveAfter(root, change).proof.proven]).toEqual([
        name,
        false,
      ]);
    }
  });

  test("a same-content mode change keeps the change digest but is not unchanged", () => {
    const { root } = repository();
    writeFixture(root, "personal.txt", "kept\n");
    chmodSync(join(root, "personal.txt"), 0o644);
    writeFixture(root, "README.md", "edited\n");
    chmodSync(join(root, "README.md"), 0o644);

    for (const path of ["personal.txt", "README.md"]) {
      expect(
        proveAfter(root, () => chmodSync(join(root, path), 0o755))
      ).toEqual({ digestKept: true, proof: NOT_FROM_BASELINE });
      chmodSync(join(root, path), 0o644);
    }
  });

  test("an index-mode-only change keeps the change digest but is not unchanged", () => {
    const { root } = repository();
    // Git then ignores the file's own mode, so only the index changes.
    git(root, ["config", "core.fileMode", "false"]);
    writeFixture(root, "staged.txt", "staged\n");
    git(root, ["add", "staged.txt"]);

    expect(
      proveAfter(root, () =>
        git(root, ["update-index", "--chmod=+x", "staged.txt"])
      )
    ).toEqual({ digestKept: true, proof: NOT_FROM_BASELINE });
  });

  test("a conflicted path compares every stage, so a changed stage is not unchanged", () => {
    const { root } = repository();
    writeFixture(root, "conflict.txt", "base\n");
    git(root, ["add", "conflict.txt"]);
    git(root, ["commit", "-q", "-m", "Base"]);
    git(root, ["switch", "-q", "-c", "other"]);
    writeFixture(root, "conflict.txt", "theirs\n");
    git(root, ["commit", "-q", "-am", "Theirs"]);
    git(root, ["switch", "-q", "main"]);
    writeFixture(root, "conflict.txt", "ours\n");
    git(root, ["commit", "-q", "-am", "Ours"]);
    expect(() => git(root, ["merge", "-q", "other"])).toThrow();
    const stage = (content: string) => {
      const objectId = gitWithInput(
        root,
        ["hash-object", "-w", "--stdin"],
        content
      );
      gitWithInput(
        root,
        ["update-index", "--index-info"],
        `100644 ${objectId} 3\tconflict.txt\n`
      );
    };

    expect(proveAfter(root, () => undefined)).toEqual({
      digestKept: true,
      proof: { proven: true },
    });
    expect(proveAfter(root, () => stage("replaced theirs\n"))).toEqual({
      digestKept: true,
      proof: NOT_FROM_BASELINE,
    });
  });

  test("an intent-to-add entry and an unchanged hard link compare exactly", () => {
    const { base, root } = repository();
    writeFixture(root, "added.txt", "");
    git(root, ["add", "--intent-to-add", "added.txt"]);
    writeFileSync(join(base, "elsewhere.txt"), "linked\n");
    linkSync(join(base, "elsewhere.txt"), join(root, "linked.txt"));

    expect(proveAfter(root, () => undefined).proof).toEqual({ proven: true });
    expect(
      proveAfter(root, () => git(root, ["add", "added.txt"])).proof.proven
    ).toBe(false);
    expect(
      proveAfter(root, () =>
        writeFileSync(join(base, "elsewhere.txt"), "changed elsewhere\n")
      ).proof.proven
    ).toBe(false);
  });
});

describe("identities that cannot be compared fail toward keeping", () => {
  test("a skip-worktree or assume-unchanged entry is never proven unchanged", () => {
    for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
      const { root } = repository();
      writeFixture(root, "README.md", "staged\n");
      git(root, ["add", "README.md"]);
      git(root, ["update-index", flag, "README.md"]);

      const { proof } = proveAfter(root, () => undefined);
      expect([flag, proof]).toEqual([
        flag,
        { proven: false, reason: "incomparable" },
      ]);
      expect(readIdentityBaselines(runOf(root))).toBeNull();
    }
  });

  test("a nested repository is never proven unchanged", () => {
    const { root } = repository();
    git(root, ["init", "--quiet", "nested"]);
    writeFixture(root, "nested/inner.txt", "inner\n");

    expect(proveAfter(root, () => undefined).proof).toEqual({
      proven: false,
      reason: "incomparable",
    });
  });

  test("only lstat's absence is absence; directories, files above a path, links above it and unreadable files are unknown", () => {
    const { base, root } = repository();
    writeFixture(root, "dir/inside.txt", "inside\n");
    writeFixture(root, "file.txt", "file\n");
    symlinkSync(base, join(root, "linked-dir"));
    symlinkSync("missing", join(root, "dangling-dir"));

    expect(pathIdentity(root, "dir/absent.txt")).toEqual({
      legacy: "missing",
      worktree: "absent",
    });
    expect(pathIdentity(root, "gone/absent.txt")).toEqual({
      legacy: "missing",
      worktree: "absent",
    });
    expect(pathIdentity(root, "dir")).toBeNull();
    expect(pathIdentity(root, "file.txt/inside.txt")).toBeNull();
    expect(pathIdentity(root, "linked-dir/repo/README.md")).toBeNull();
    expect(pathIdentity(root, "dangling-dir/inside.txt")).toBeNull();
    expect(pathIdentity(root, "dir/../file.txt")).toBeNull();
    expect(pathIdentity(root, "dir//inside.txt")).toBeNull();
    if (process.getuid?.() !== 0) {
      chmodSync(join(root, "file.txt"), 0o000);
      expect(pathIdentity(root, "file.txt")).toBeNull();
      chmodSync(join(root, "file.txt"), 0o644);
      chmodSync(join(root, "dir"), 0o000);
      expect(pathIdentity(root, "dir/inside.txt")).toBeNull();
      expect(pathIdentity(root, "dir/absent.txt")).toBeNull();
      chmodSync(join(root, "dir"), 0o755);
    }
    expect(pathIdentity(root, "file.txt")?.worktree).toMatch(FILE_IDENTITY);
  });
});

describe("the run's identity evidence file", () => {
  test("is never manufactured: without a recorded baseline a checkout is unrecorded", () => {
    const { root } = repository();
    writeFixture(root, "personal.txt", "kept\n");
    const primary = primaryOf(root);

    expect(
      provenUnchangedFrom(runOf(root), primary, primary.changeDigest)
    ).toEqual({ proven: false, reason: "unrecorded" });
    expect(existsSync(identityFile(root))).toBe(false);
  });

  test("a malformed, mismatched or unknown file is no evidence, never an error", () => {
    const { root } = repository();
    writeFixture(root, "personal.txt", "kept\n");
    const primary = primaryOf(root);
    recordIdentityBaselines(runOf(root), [
      { changeDigest: primary.changeDigest, worktree: primary },
    ]);
    const valid = readFileSync(identityFile(root), "utf8");
    const record = JSON.parse(valid);
    const variants = [
      "{",
      JSON.stringify({ ...record, runId: "run-another" }),
      JSON.stringify({ ...record, schemaVersion: 2 }),
      JSON.stringify({ ...record, extra: true }),
      JSON.stringify({
        ...record,
        worktrees: [{ ...record.worktrees[0], paths: [] }],
      }),
      JSON.stringify({
        ...record,
        worktrees: [record.worktrees[0], record.worktrees[0]],
      }),
    ];
    for (const variant of variants) {
      writeFileSync(identityFile(root), variant);
      expect(readIdentityBaselines(runOf(root))).toBeNull();
      expect(
        provenUnchangedFrom(runOf(root), primaryOf(root), primary.changeDigest)
      ).toEqual({ proven: false, reason: "unrecorded" });
    }
    writeFileSync(identityFile(root), valid);
    expect(
      provenUnchangedFrom(runOf(root), primaryOf(root), primary.changeDigest)
    ).toEqual({ proven: true });
  });

  test("a later baseline with the same digest but other identity drops the evidence, and a read that misses the digest records none", () => {
    const { root } = repository();
    symlinkSync("missing-a", join(root, "personal.txt"));
    const first = primaryOf(root);
    recordIdentityBaselines(runOf(root), [
      { changeDigest: first.changeDigest, worktree: first },
    ]);
    retarget(root, "personal.txt", "missing-b");
    const second = primaryOf(root);
    expect(second.changeDigest).toBe(first.changeDigest);
    recordIdentityBaselines(runOf(root), [
      { changeDigest: second.changeDigest, worktree: second },
    ]);
    expect(
      provenUnchangedFrom(runOf(root), primaryOf(root), first.changeDigest)
    ).toEqual({ proven: false, reason: "unrecorded" });

    // Captured before an edit, read after it: the reads miss the digest.
    writeFixture(root, "notes.txt", "draft\n");
    const stale = primaryOf(root);
    writeFixture(root, "notes.txt", "edited\n");
    recordIdentityBaselines(runOf(root), [
      { changeDigest: stale.changeDigest, worktree: stale },
    ]);
    expect(readIdentityBaselines(runOf(root))).toBeNull();
  });

  test("loop start records each dirty registration, keeps only the active run's file, and a completed finalize removes it", () => {
    const { root } = repository();
    writeFixture(root, "personal.txt", "kept\n");
    const directory = join(
      runOf(root).commonGitDirectory,
      "simple-changes",
      "worktree-identity"
    );
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "run-earlier.json"), "{}\n");

    const lease = startLoop(root, "controller", "integrate");
    const run = {
      commonGitDirectory: lease.commonGitDirectory,
      runId: lease.runId,
    };
    const stored = readIdentityBaselines(run);
    const registered = lease.worktrees.find((item) => item.path === root);
    expect(stored?.worktrees).toEqual([
      {
        changeDigest: registered?.baselineChangeDigest ?? "",
        paths: [
          {
            index: [],
            path: "personal.txt",
            worktree: expect.stringMatching(FILE_IDENTITY),
          },
        ],
        worktreePath: root,
      },
    ]);
    expect(readdirSync(directory)).toEqual([`${lease.runId}.json`]);

    // Resuming records nothing new.
    const before = readFileSync(identityFile(root, lease.runId), "utf8");
    startLoop(root, "controller", "integrate");
    expect(readFileSync(identityFile(root, lease.runId), "utf8")).toBe(before);

    rmSync(join(root, "personal.txt"));
    const result = finalizeLoop(root, lease.runId, "controller", "Done.");
    expect(result.blockers).toEqual([]);
    expect(existsSync(identityFile(root, lease.runId))).toBe(false);
  });

  test("an approved override records the approved state as its own baseline", () => {
    const { base, root } = repository();
    const other = join(base, "other");
    git(root, ["worktree", "add", "-q", "-b", "other", other]);
    const lease = startLoop(root, "controller", "integrate");
    symlinkSync("missing-a", join(other, "notes"));
    const current = captureInventory(root).worktrees.find(
      (item) => item.path === other
    );
    if (!current) {
      throw new Error("Expected the other checkout");
    }

    grantLoopOverride(
      root,
      lease.runId,
      "controller",
      other,
      current.changeDigest,
      "repository-owner",
      "The user approved this exact state."
    );

    const run = {
      commonGitDirectory: lease.commonGitDirectory,
      runId: lease.runId,
    };
    const approved = (): WorktreeInventory => {
      const found = captureInventory(root).worktrees.find(
        (item) => item.path === other
      );
      if (!found) {
        throw new Error("Expected the other checkout");
      }
      return found;
    };
    expect(provenUnchangedFrom(run, approved(), current.changeDigest)).toEqual({
      proven: true,
    });
    retarget(other, "notes", "missing-b");
    expect(provenUnchangedFrom(run, approved(), current.changeDigest)).toEqual(
      NOT_FROM_BASELINE
    );
  });
});
