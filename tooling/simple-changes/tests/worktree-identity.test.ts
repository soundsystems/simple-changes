import {
  afterEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
// biome-ignore lint/performance/noNamespaceImport: simulate inaccessible Windows files only at fixture paths.
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import { captureInventory } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  finalizeLoop,
  grantLoopOverride,
  startLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import {
  loopLeasePath,
  readLoopLease,
} from "../../../skills/simple-changes/scripts/lib/loop-lease-core.ts";
import type { WorktreeInventory } from "../../../skills/simple-changes/scripts/lib/types.ts";
import {
  pathIdentity,
  provenUnchangedFrom,
  readIdentityBaselines,
  readWorktreeIdentity,
  recordIdentityBaselines,
} from "../../../skills/simple-changes/scripts/lib/worktree-identity.ts";
import { type FakeGitLoss, runWithFakeGit } from "./fake-git.ts";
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
let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) {
    cleanup();
  }
  cleanups = [];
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
const FILE_IDENTITY =
  process.platform === "win32"
    ? /^file:0666:[0-9a-f]{64}$/u
    : /^file:0644:[0-9a-f]{64}$/u;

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

  test("link targets stay apart by exact bytes, dangling or live", () => {
    const { base, root } = repository();
    const bytes = (last: number) =>
      Buffer.concat([Buffer.from("../out-"), Buffer.from([last])]);
    const proveRetarget = (
      fromTarget: string | Buffer,
      toTarget: string | Buffer,
      dangling = false
    ) => {
      retarget(root, "personal.txt", fromTarget);
      const before = readWorktreeIdentity(primaryOf(root));
      expect(
        proveAfter(root, () => retarget(root, "personal.txt", toTarget))
      ).toEqual({
        digestKept: dangling || fromTarget.toString() === toTarget.toString(),
        proof: NOT_FROM_BASELINE,
      });
      const after = readWorktreeIdentity(primaryOf(root));
      expect("paths" in before && "paths" in after).toBe(true);
      if ("paths" in before && "paths" in after) {
        expect(before.paths[0]?.worktree).not.toBe(after.paths[0]?.worktree);
      }
    };
    const link = join(root, "personal.txt");
    // NTFS links accept Unicode targets. Keep byte-distinct NFC and NFD
    // spellings separate even when both dangling targets have the same digest.
    const unicodeFrom = join("..", "out-\u00e9");
    const unicodeTo = join("..", "out-e\u0301");
    const writeUnicodeFiles = () => {
      for (const name of ["out-\u00e9", "out-e\u0301"]) {
        writeFileSync(join(base, name), "outside\n");
      }
    };
    const windows = process.platform === "win32";
    let from = windows ? unicodeFrom : bytes(0x80);
    let to = windows ? unicodeTo : bytes(0x81);
    symlinkSync(from, link);
    proveRetarget(from, to, true);
    if (windows) {
      writeUnicodeFiles();
    } else {
      try {
        for (const last of [0x80, 0x81]) {
          writeFileSync(
            Buffer.concat([Buffer.from(`${base}/out-`), Buffer.from([last])]),
            "outside\n"
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EILSEQ") {
          throw error;
        }
        // APFS refuses non-UTF-8 filenames. The two live link spellings
        // resolve to the same file there but must still have distinct proof.
        writeUnicodeFiles();
        from = unicodeFrom;
        to = unicodeTo;
      }
    }
    retarget(root, "personal.txt", from);
    expect(readFileSync(link, "utf8")).toBe("outside\n");
    proveRetarget(from, to);
    expect(readFileSync(link, "utf8")).toBe("outside\n");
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
        proveAfter(root, () => {
          const file = join(root, path);
          const before = lstatSync(file).mode;
          chmodSync(file, process.platform === "win32" ? 0o444 : 0o755);
          expect(lstatSync(file).mode).not.toBe(before);
        })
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

  test("links above a path leave its identity unknown", () => {
    const { base, root } = repository();
    symlinkSync(
      base,
      join(root, "linked-dir"),
      process.platform === "win32" ? "junction" : "dir"
    );
    expect(pathIdentity(root, "linked-dir/repo/README.md")).toBeNull();
  });

  test("a dangling link above a path leaves its identity unknown", () => {
    const { root } = repository();
    symlinkSync("missing", join(root, "dangling-dir"), "dir");
    expect(pathIdentity(root, "dangling-dir/inside.txt")).toBeNull();
  });

  test("only lstat's absence is absence; directories, files above a path and unreadable files are unknown", () => {
    const { root } = repository();
    writeFixture(root, "dir/inside.txt", "inside\n");
    writeFixture(root, "file.txt", "file\n");
    chmodSync(join(root, "file.txt"), 0o644);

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

    expect(pathIdentity(root, "dir/../file.txt")).toBeNull();
    expect(pathIdentity(root, "dir//inside.txt")).toBeNull();
    if (process.platform === "win32") {
      const open = fs.openSync;
      const stat = fs.lstatSync;
      const deniedFile = spyOn(fs, "openSync").mockImplementation(((
        path: fs.PathLike,
        flags: fs.OpenMode,
        mode?: fs.Mode
      ) => {
        if (String(path) === join(root, "file.txt")) {
          throw Object.assign(new Error("Permission denied"), {
            code: "EACCES",
          });
        }
        return open(path, flags, mode);
      }) as typeof fs.openSync);
      const deniedDirectory = spyOn(fs, "lstatSync").mockImplementation(((
        path: fs.PathLike,
        options?: fs.StatOptions
      ) => {
        if (String(path) === join(root, "dir")) {
          throw Object.assign(new Error("Permission denied"), {
            code: "EACCES",
          });
        }
        return stat(path, options);
      }) as typeof fs.lstatSync);
      try {
        expect(pathIdentity(root, "file.txt")).toBeNull();
        expect(pathIdentity(root, "dir/inside.txt")).toBeNull();
        expect(pathIdentity(root, "dir/absent.txt")).toBeNull();
      } finally {
        deniedDirectory.mockRestore();
        deniedFile.mockRestore();
      }
    } else if (process.getuid?.() !== 0) {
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
    // The recorded mode is evidence. Make the fixture independent of the caller’s umask.
    chmodSync(join(root, "personal.txt"), 0o644);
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

describe("an edit Git is told to look away from, outside the listed paths", () => {
  // personal.txt is the listed change; README.md is tracked and clean until
  // it is marked and then edited, which status, diff and their exit codes
  // never see.
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    test(`a ${flag} edit outside the listed paths is never proven unchanged`, () => {
      const { root } = repository();
      writeFixture(root, "personal.txt", "kept\n");

      expect(proveAfter(root, () => undefined).proof).toEqual({
        proven: true,
      });
      const { digestKept, proof } = proveAfter(root, () => {
        git(root, ["update-index", flag, "README.md"]);
        writeFixture(root, "README.md", "hidden edit\n");
      });
      expect(primaryOf(root).changes.map((change) => change.path)).toEqual([
        "personal.txt",
      ]);
      expect({ digestKept, proof }).toEqual({
        digestKept: true,
        proof: { proven: false, reason: "index" },
      });
      expect(readFileSync(join(root, "README.md"), "utf8")).toBe(
        "hidden edit\n"
      );
    });
  }
});

const libraryPath = (name: string): string =>
  fileURLToPath(
    new URL(
      `../../../skills/simple-changes/scripts/lib/${name}`,
      import.meta.url
    )
  );

describe("accepting a baseline with a colliding checkout digest", () => {
  for (const fault of [
    "remove",
    "lost removal",
    "replace",
    "read",
    "lease",
    "new proof",
    "none",
  ]) {
    test(`identity barrier: ${fault}`, () => {
      const { base, root } = repository();
      const other = join(base, "other");
      git(root, ["worktree", "add", "-q", "-b", "other", other]);
      // One unrelated entry makes invalidation an atomic replacement
      // rather than removal of the last proof.
      if (fault === "replace") {
        writeFixture(root, "retained", "unchanged\n");
      }
      const fresh = fault === "new proof";
      if (!fresh) {
        symlinkSync("missing-a", join(other, "notes"));
      }
      const lease = startLoop(root, "controller", "integrate");
      const current = () => {
        const item = captureInventory(root).worktrees.find(
          (w) => w.path === other
        );
        if (!item) {
          throw new Error("Missing checkout");
        }
        return item;
      };
      const digest = current().changeDigest;
      if (fresh) {
        symlinkSync("missing-b", join(other, "notes"));
      } else {
        retarget(other, "notes", "missing-b");
      }
      const second = current().changeDigest;
      if (!fresh) {
        expect(second).toBe(digest);
      }
      const result = spawnSync(
        [
          process.execPath,
          "-e",
          `
import fs from "node:fs";
import { mock } from "bun:test";
const original = { ...fs };
const proof = ${JSON.stringify(identityFile(root, lease.runId))};
const fault = ${JSON.stringify(fault)};
let hit = false;
function fail(kind, path) {
  if (kind === fault && path === proof && !hit) {
    hit = true;
    throw new Error("simulated storage failure");
  }
}
mock.module("node:fs", () => ({
  ...original,
  openSync(path, ...args) {
    fail("read", path);
    return original.openSync(path, ...args);
  },
  rmSync(path, ...args) {
    if (fault === "lost removal" && path === proof) { hit = true; return; }
    fail("remove", path);
    return original.rmSync(path, ...args);
  },
  renameSync(source, target) {
    if (target === ${JSON.stringify(loopLeasePath(lease.commonGitDirectory))}) fail("lease", proof);
    fail("replace", target);
    fail("new proof", target);
    return original.renameSync(source, target);
  }
}));
const { grantLoopOverride } = await import(${JSON.stringify(libraryPath("loop-lease.ts"))});
let refused = false;
try {
  grantLoopOverride(${JSON.stringify(root)}, ${JSON.stringify(lease.runId)}, "controller",
    ${JSON.stringify(other)}, ${JSON.stringify(second)}, "owner", "Approved the second state.");
} catch {
  refused = true;
}
console.log(JSON.stringify({ hit, refused }));
`,
        ],
        { stderr: "pipe", stdout: "pipe" }
      );
      if (result.exitCode !== 0) {
        throw new Error(result.stderr.toString());
      }
      const refused = !fresh && fault !== "none";
      const accepted = readLoopLease(root)?.overrides;
      if (!fresh) {
        retarget(other, "notes", "missing-a");
      }
      const proof = provenUnchangedFrom(lease, current(), second);
      expect({
        ...JSON.parse(result.stdout.toString()),
        accepted: accepted?.length,
        proven: proof.proven,
      }).toEqual({
        accepted: refused ? 0 : 1,
        hit: fault !== "none",
        // Interrupted lease commit leaves neither proof. Failed
        // invalidation keeps the original lease and its original proof.
        proven: refused && fault !== "lease",
        refused,
      });
      if (fault === "replace") {
        const primary = primaryOf(root);
        expect(
          provenUnchangedFrom(lease, primary, primary.changeDigest)
        ).toEqual({ proven: true });
      }
    });
  }
});

describe("a conflicted path's stages with every index listing cut at a stage boundary", () => {
  // 0-conflict.txt is unmerged at stages 1, 2 and 3 and sorts before
  // README.md, so a listing cut after its first or second stage still ends
  // with a NUL and parses, whether it names that path or the whole index.
  // Each child records the primary's evidence as loop start does, or proves
  // it unchanged, with every `ls-files --stage -v -z` answer cut by `cut`.
  const CUTS: FakeGitLoss[] = ["nul:1", "nul:2"];
  const blob = (root: string, content: string) =>
    gitWithInput(root, ["hash-object", "-w", "--stdin"], content);
  const conflicted = () => {
    const { root } = repository();
    writeFixture(root, "0-conflict.txt", "working\n");
    gitWithInput(
      root,
      ["update-index", "--index-info"],
      ["base", "ours", "theirs"]
        .map(
          (side, at) =>
            `100644 ${blob(root, `${side}\n`)} ${at + 1}\t0-conflict.txt\n`
        )
        .join("")
    );
    return root;
  };
  // Stage 3 changes; the file's bytes and the change digest do not.
  const changeStageThree = (root: string) => {
    const before = primaryOf(root).changeDigest;
    gitWithInput(
      root,
      ["update-index", "--index-info"],
      `100644 ${blob(root, "replaced theirs\n")} 3\t0-conflict.txt\n`
    );
    expect(primaryOf(root).changeDigest).toBe(before);
    expect(readFileSync(join(root, "0-conflict.txt"), "utf8")).toBe(
      "working\n"
    );
  };
  const inChild = (root: string, body: string, cut: FakeGitLoss | null) =>
    runWithFakeGit(
      {
        body: `import { readLoopLease } from "../../../skills/simple-changes/scripts/lib/loop-lease-core.ts";
import { captureInventory } from ${JSON.stringify(libraryPath("inventory.ts"))};
import { provenUnchangedFrom, readIdentityBaselines, recordIdentityBaselines } from ${JSON.stringify(libraryPath("worktree-identity.ts"))};
const inventory = captureInventory(${JSON.stringify(root)});
const worktree = inventory.worktrees.find((item) => item.isPrimary);
const run = { commonGitDirectory: inventory.repository.commonGitDirectory, runId: ${JSON.stringify(RUN_ID)} };
${body}
`,
        flag: "--stage -v -z",
        lost: cut ? 40 : 0,
        mode: cut ?? "empty",
      },
      (cleanup) => cleanups.push(cleanup)
    ).reply;
  // Records the primary's evidence as loop start does.
  const record = (root: string, cut: FakeGitLoss | null) =>
    inChild(
      root,
      `recordIdentityBaselines(run, [{ changeDigest: worktree.changeDigest, worktree }]);
console.log(JSON.stringify({ digest: worktree.changeDigest, evidence: readIdentityBaselines(run) }));`,
      cut
    ) as {
      digest: string;
      evidence: { worktrees: { paths: { index: string[] }[] }[] } | null;
    };
  const prove = (root: string, cut: FakeGitLoss | null, digest: string) =>
    inChild(
      root,
      `console.log(JSON.stringify(provenUnchangedFrom(run, worktree, ${JSON.stringify(digest)})));`,
      cut
    );

  test("with every listing whole, an unchanged conflict is proven and a changed stage 3 is not (control)", () => {
    const root = conflicted();
    const { digest, evidence } = record(root, null);
    expect(evidence?.worktrees[0]?.paths[0]?.index).toHaveLength(3);
    expect(prove(root, null, digest)).toEqual({ proven: true });
    changeStageThree(root);
    expect(prove(root, null, digest)).toEqual(NOT_FROM_BASELINE);
  });

  test("a capture whose listings are cut after a stage records no partial stage set", () => {
    for (const cut of CUTS) {
      const root = conflicted();
      expect({ cut, evidence: record(root, cut).evidence }).toEqual({
        cut,
        evidence: null,
      });
    }
  });

  test("with the capture and the proof both cut, a changed stage 3 is never proven unchanged", () => {
    for (const cut of CUTS) {
      const root = conflicted();
      const { digest } = record(root, cut);
      changeStageThree(root);
      expect({ cut, proof: prove(root, cut, digest) }).toEqual({
        cut,
        proof: expect.objectContaining({ proven: false }),
      });
    }
  });

  test("a whole capture proven with cut listings says the listing may be cut, never unchanged", () => {
    for (const cut of CUTS) {
      const root = conflicted();
      const { digest } = record(root, null);
      expect({ cut, proof: prove(root, cut, digest) }).toEqual({
        cut,
        proof: { proven: false, reason: "listing" },
      });
    }
  });
});
