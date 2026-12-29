import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "bun";
import {
  readLoopLease,
  startLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { loopLeasePath } from "../../../skills/simple-changes/scripts/lib/loop-lease-core.ts";
import {
  type FinalRemoteInventory,
  reconcileRemoteBranchesFromPages,
} from "../../../skills/simple-changes/scripts/lib/loop-lease-remote.ts";
import { remoteBranchReconciliationDigest } from "../../../skills/simple-changes/scripts/lib/remote-branch-reconciliation.ts";
import { branchRow, installFakeGlab, mergeRequestRow } from "./fake-glab.ts";
import {
  shipRun as baseShipRun,
  cliFinalize,
  commonDirectory,
  danglingCommit,
  finalizationRecord,
  runCli,
  type ShipRun,
  supplied,
} from "./gitlab-run-fixture.ts";
import {
  createTestRepository,
  expectedWorkDirectoryWarning,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

/**
 * Tests 25 to 27 of the reconcile-in-finalize design: the real 0.33.0 CLI,
 * extracted from the release commit every 0.34.0 branch contains, runs
 * against state this runtime wrote, and so does this runtime's own CLI.
 */

setDefaultTimeout(300_000);

const RELEASE_0_33_0 = "7062734bd586fcf2e9396db357526be8918a49b4";
const repositoryRoot = resolve(import.meta.dir, "../../..");
const decoder = new TextDecoder();

const RELEASE_0_53_0 = "a2f127b88f94d390068a7c8e8e1a2e9b617b5bf2";
let archive = "";
let windowsArchive = "";
let repositories: TestRepository[] = [];
const leases: unknown[] = [];

beforeAll(() => {
  const known = spawnSync(
    [
      "git",
      "-C",
      repositoryRoot,
      "cat-file",
      "-e",
      `${RELEASE_0_33_0}^{commit}`,
    ],
    { stderr: "pipe" }
  );
  if (known.exitCode !== 0) {
    throw new Error(
      `The 0.33.0 release commit ${RELEASE_0_33_0} is not in this clone, so the mixed-runtime tests cannot run the real 0.33.0 CLI. Run \`git fetch --unshallow\` and run the tests again.`
    );
  }
  archive = mkdtempSync(join(tmpdir(), "simple-changes-0.33.0-"));
  extractSkills(RELEASE_0_33_0, archive);
  if (process.platform === "win32") {
    windowsArchive = mkdtempSync(join(tmpdir(), "simple-changes-0.53.0-"));
    extractSkills(RELEASE_0_53_0, windowsArchive);
  }
});

function extractSkills(revision: string, destination: string) {
  const tar = spawnSync(
    [
      "sh",
      "-c",
      'git -C "$1" archive --format=tar "$2" skills/simple-changes | tar -x -C "$3"',
      "sh",
      repositoryRoot,
      revision,
      destination,
    ],
    { stderr: "pipe" }
  );
  if (tar.exitCode !== 0) {
    throw new Error(`git archive failed: ${decoder.decode(tar.stderr)}`);
  }
}

afterAll(() => {
  if (windowsArchive) {
    rmSync(windowsArchive, { force: true, recursive: true });
  }
  if (archive) {
    rmSync(archive, { force: true, recursive: true });
  }
});

afterEach(() => {
  for (const fixture of repositories) {
    fixture.cleanup();
  }
  repositories = [];
});

const shipRun = (options: Parameters<typeof baseShipRun>[1] = {}) =>
  baseShipRun((fixture) => repositories.push(fixture), options);

/** Runs the unmodified 0.33.0 CLI unless explicitly given another archive. */
const old = (root: string, args: string[], release = archive) => {
  const result = spawnSync(
    [
      process.execPath,
      join(release, "skills/simple-changes/scripts/simple-changes.ts"),
      ...args,
    ],
    {
      cwd: root,
      env: { ...process.env, SIMPLE_CHANGES_SKILL_ROOTS: "" },
      stderr: "pipe",
      stdout: "pipe",
    }
  );
  return {
    exitCode: result.exitCode,
    stderr: decoder.decode(result.stderr),
    stdout: decoder.decode(result.stdout),
  };
};

const runArgs = (
  run: Pick<ShipRun, "runId">,
  action: string,
  extra: string[] = []
) => [
  "loop",
  action,
  "--run-id",
  run.runId,
  "--agent-id",
  "controller",
  ...extra,
];

type Shape = "branchless" | "source" | "target" | "plain";

const HEAD = "d".repeat(40);

/**
 * A run whose receipt this runtime recorded, in one of the shapes: a
 * branchless open MR, a branch deleted with an open MR from it or into it,
 * or a plain receipt.
 */
const recordedRun = async (
  shape: Shape
): Promise<ShipRun & { recordPath: string | null }> => {
  let topic = "";
  let sub = "";
  const run = await shipRun({
    extra: (root) => {
      if (shape === "source" || shape === "target") {
        topic = danglingCommit(root, "topic");
      }
      if (shape === "target") {
        sub = danglingCommit(root, "sub");
      }
      return [
        ...(topic ? [branchRow("gone/topic", topic)] : []),
        ...(sub ? [branchRow("sub", sub)] : []),
      ];
    },
    extraRequests: () => {
      if (shape === "branchless") {
        return [mergeRequestRow(21, "feature/x", "opened", HEAD)];
      }
      if (shape === "source") {
        return [mergeRequestRow(12, "gone/topic", "opened", topic)];
      }
      if (shape === "target") {
        return [
          mergeRequestRow(1, "gone/topic", "merged", topic),
          mergeRequestRow(15, "sub", "opened", sub, "gone/topic"),
        ];
      }
      return [];
    },
  });
  reconcileRemoteBranchesFromPages(
    run.root,
    run.runId,
    "controller",
    supplied(run.pages(run.finalState())) as Extract<
      FinalRemoteInventory,
      { kind: "pages" }
    >
  );
  const lease = readLoopLease(run.root);
  leases.push(lease);
  const receipt = lease?.remoteBranchReconciliation;
  const recordPath = receipt
    ? join(
        commonDirectory(run.root),
        "simple-changes",
        "remote-branch-orphaned-proposals",
        run.runId,
        `${remoteBranchReconciliationDigest(receipt)}.json`
      )
    : null;
  return {
    ...run,
    recordPath: recordPath && existsSync(recordPath) ? recordPath : null,
  };
};

const VALIDATOR_REFUSALS: Record<"branchless" | "source", string> = {
  branchless: "the branch must appear in the initial or final inventory",
  source: "an open proposal branch cannot be deleted",
};

describe("25. under the real 0.33.0 CLI", () => {
  test.each(["branchless", "source"] as const)(
    "a %s receipt: loop end exits unsafe, and finalize relinquishes with cleanup pending",
    async (shape) => {
      const run = await recordedRun(shape);
      expect(run.recordPath).not.toBeNull();
      const ended = old(run.root, runArgs(run, "end"));
      expect(ended.exitCode).toBe(5);
      expect(ended.stderr).toContain(VALIDATOR_REFUSALS[shape]);
      const finalized = old(
        run.root,
        runArgs(run, "finalize", ["--reason", "Mixed runtimes.", "--json"])
      );
      expect(finalized.exitCode).toBe(5);
      const { receipt } = finalizationRecord(run.root, run.runId).value;
      expect(receipt.controllerStatus).toBe("relinquished");
      expect(receipt.cleanupStatus).toBe("pending");
      expect(receipt.blockers.join("\n")).toContain(VALIDATOR_REFUSALS[shape]);
    }
  );

  test("a target receipt reads as a plain external deletion: closes with cleanup pending", async () => {
    const run = await recordedRun("target");
    const finalized = old(
      run.root,
      runArgs(run, "finalize", ["--reason", "Mixed runtimes.", "--json"])
    );
    expect(finalized.stderr).toBe("");
    const result = JSON.parse(finalized.stdout);
    expect(result.outcome).toBe("completed");
    expect(result.receipt.cleanupStatus).toBe("pending");
    expect(
      result.receipt.remoteBranches.deletedExternally.map(
        (item: { name: string }) => item.name
      )
    ).toEqual(["gone/topic"]);
  });

  test("a plain receipt behaves as before", async () => {
    const run = await recordedRun("plain");
    const finalized = old(
      run.root,
      runArgs(run, "finalize", ["--reason", "Mixed runtimes.", "--json"])
    );
    expect(finalized.stderr).toBe("");
    const result = JSON.parse(finalized.stdout);
    expect(result.outcome).toBe("completed");
    expect(result.receipt.cleanupStatus).toBe("complete");
  });

  test("close-equivalent closes and writes no cleanup status", async () => {
    const run = await recordedRun("branchless");
    const closed = old(
      run.root,
      runArgs(run, "close-equivalent", [
        "--approved-by",
        "user",
        "--reason",
        "The target already contains the work.",
        "--json",
      ])
    );
    expect(closed.stderr).toBe("");
    expect(closed.exitCode).toBe(0);
    const record = JSON.parse(
      readFileSync(
        join(
          commonDirectory(run.root),
          "simple-changes",
          "history",
          run.runId,
          "close-equivalent.json"
        ),
        "utf8"
      )
    );
    expect(record).not.toHaveProperty("cleanupStatus");
  });
});

const finalizeNew = (run: ShipRun, bin: string | null = null) =>
  cliFinalize(run, bin, bin ? [] : ["--no-remote-fetch"]);

/** Resumes a relinquished run and finalizes it with GitLab reachable. */
const refreshThroughGitLab = (run: ShipRun) => {
  const resumed = runCli(run.root, [
    "loop",
    "start",
    "--mode",
    "resume",
    "--agent-id",
    "controller",
  ]);
  expect(resumed.exitCode).toBe(0);
  // A lease this runtime relinquished and resumed.
  leases.push(readLoopLease(run.root));
  const fake = installFakeGlab(run.base, run.finalState());
  const finalized = finalizeNew(run, fake.bin);
  expect(finalized.stderr).toBe(expectedWorkDirectoryWarning(run));
  const result = JSON.parse(finalized.stdout);
  expect(result.outcome).toBe("completed");
  expect(result.receipt.remoteReconciliation.result).toBe("recorded");
};

/** Another run's orphaned-proposal record, for a mismatched file. */
const foreignRecord = async (): Promise<string> =>
  (await recordedRun("source")).recordPath ?? "";

describe("26. under this runtime's CLI", () => {
  test.each([
    ["branchless", "branchlessProposals"],
    ["source", "deletedWithOpenProposal"],
    ["target", "deletedWithOpenProposal"],
  ] as const)("a %s receipt reads as pending under %s", async (shape, list) => {
    const run = await recordedRun(shape);
    const finalized = finalizeNew(run);
    expect(finalized.stderr).toBe(expectedWorkDirectoryWarning(run));
    const result = JSON.parse(finalized.stdout);
    expect(result.outcome).toBe("completed");
    expect(result.receipt.cleanupStatus).toBe("pending");
    expect(result.receipt.remoteBranches[list]).toHaveLength(1);
    expect(result.receipt.remoteBranches.errors).toEqual([]);
  });

  test.each([
    ["branchless", "removed"],
    ["source", "removed"],
    ["branchless", "replaced"],
  ] as const)(
    "26a. a required %s record %s: loop end refuses, finalize relinquishes, and a fetch records it again",
    async (shape, change) => {
      const run = await recordedRun(shape);
      const replacement = change === "replaced" ? await foreignRecord() : null;
      if (replacement) {
        copyFileSync(replacement, run.recordPath ?? "");
      } else {
        rmSync(run.recordPath ?? "");
      }
      const ended = runCli(run.root, runArgs(run, "end"));
      expect(ended.exitCode).toBe(5);
      expect(ended.stderr).toContain(
        "remote-branch reconciliation receipt that no longer validates"
      );
      const finalized = finalizeNew(run);
      expect(finalized.exitCode).toBe(5);
      const { receipt } = finalizationRecord(run.root, run.runId).value;
      expect(receipt.nextStep?.kind).toBe("remote-reconciliation-invalid");
      expect(receipt.cleanupStatus).toBe("pending");
      expect(receipt.remoteBranches?.errors.length).toBeGreaterThan(0);
      refreshThroughGitLab(run);
    }
  );

  test("26b. the optional target record missing: still valid, listed from the open targets, and loop end accepts", async () => {
    const run = await recordedRun("target");
    rmSync(run.recordPath ?? "");
    const finalized = finalizeNew(run);
    expect(finalized.stderr).toBe(expectedWorkDirectoryWarning(run));
    const result = JSON.parse(finalized.stdout);
    expect(result.outcome).toBe("completed");
    expect(result.receipt.cleanupStatus).toBe("pending");
    expect(result.receipt.remoteBranches.errors).toEqual([]);
    expect(result.receipt.remoteBranches.deletedWithOpenProposal).toMatchObject(
      [
        {
          name: "gone/topic",
          openProposals: [{ objectId: "15", relation: "target" }],
        },
      ]
    );

    const ending = await recordedRun("target");
    rmSync(ending.recordPath ?? "");
    // loop end also wants local cleanup done; only the remote gate is tested.
    git(ending.root, ["branch", "-q", "-D", "release/1"]);
    const ended = runCli(ending.root, runArgs(ending, "end"));
    expect(ended.stderr).toBe(expectedWorkDirectoryWarning(ending));
    expect(ended.exitCode).toBe(0);

    const unknown = await recordedRun("target");
    rmSync(unknown.recordPath ?? "");
    const targets = join(
      commonDirectory(unknown.root),
      "simple-changes",
      "remote-branch-open-targets",
      `${unknown.runId}.json`
    );
    rmSync(targets);
    const unknownResult = JSON.parse(finalizeNew(unknown).stdout);
    expect(unknownResult.receipt.cleanupStatus).toBe("pending");
    expect(
      unknownResult.receipt.remoteBranches.deletedExternally.map(
        (item: { name: string }) => item.name
      )
    ).toEqual(["gone/topic"]);
    expect(unknownResult.receipt.remoteBranches.errors).toContain(
      "Open merge request targets were not recorded, so no deleted branch can be confirmed free of an open merge request into it."
    );
  });

  test.each(["replaced", "tampered"] as const)(
    "26c. an existing target record that does not re-join (%s): the gate refuses, and a fetch records a fresh receipt",
    async (change) => {
      const run = await recordedRun("target");
      const path = run.recordPath ?? "";
      if (change === "replaced") {
        copyFileSync(await foreignRecord(), path);
      } else {
        const record = JSON.parse(readFileSync(path, "utf8"));
        record.entries[0].openProposals.push({
          objectId: "99",
          relation: "target",
        });
        writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
      }
      const ended = runCli(run.root, runArgs(run, "end"));
      expect(ended.exitCode).toBe(5);
      const finalized = finalizeNew(run);
      expect(finalized.exitCode).toBe(5);
      expect(
        finalizationRecord(run.root, run.runId).value.receipt.nextStep?.kind
      ).toBe("remote-reconciliation-invalid");
      refreshThroughGitLab(run);
    }
  );
});

describe("27. schema compatibility", () => {
  test("the 0.33.0 lease schema accepts every lease this runtime wrote here", async () => {
    if (leases.length === 0) {
      leases.push(readLoopLease((await recordedRun("branchless")).root));
    }
    const { validateSchema } = (await import(
      join(archive, "skills/simple-changes/scripts/lib/schema.ts")
    )) as { validateSchema: (name: string, value: unknown) => unknown };
    for (const lease of leases) {
      expect(() => validateSchema("loop-lease", lease)).not.toThrow();
    }
    expect(readdirSync(archive)).toEqual(["skills"]);
  });
});

/**
 * An Integrate run whose origin/main holds an author's commit the local
 * main lacks, while the primary keeps unrelated work on a branch of its
 * own, so no checkout holds main and the run stays open for the primary.
 */
const behindRun = () => {
  const fixture = createTestRepository();
  repositories.push(fixture);
  const { base, root } = fixture;
  git(root, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
  const opening = git(root, ["rev-parse", "HEAD"]);
  const author = join(base, "author");
  git(root, ["worktree", "add", "-q", "-b", "author", author]);
  writeFixture(author, "delivered.txt", "Delivered\n");
  git(author, ["add", "."]);
  git(author, ["commit", "-q", "-m", "Delivered change"]);
  const target = git(author, ["rev-parse", "HEAD"]);
  git(root, ["update-ref", "refs/remotes/origin/main", target]);
  git(root, [
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  ]);
  git(root, ["switch", "-q", "-c", "side"]);
  writeFixture(root, "personal.txt", "Unrelated work\n");
  const { runId } = startLoop(author, "controller", "integrate");
  return { author, opening, root, runId, target };
};

const BEHIND_LINE = "Update local target branch main";

describe("28. the local target sync under mixed runtimes", () => {
  test("this runtime moves main and relinquishes; verify native resume and 0.33.0 schema and finalization", async () => {
    const run = behindRun();
    const finalized = cliFinalize(
      { root: run.author, runId: run.runId },
      null,
      ["--no-remote-fetch"]
    );
    expect(finalized.exitCode).toBe(5);
    const first = finalizationRecord(run.root, run.runId).value;
    expect(first.receipt.cleanup.localTarget).toEqual({
      branch: "main",
      from: run.opening,
      method: "update-ref",
      result: "fast-forwarded",
      to: run.target,
    });
    expect(git(run.root, ["rev-parse", "main"])).toBe(run.target);

    const { validateSchema } = (await import(
      join(archive, "skills/simple-changes/scripts/lib/schema.ts")
    )) as { validateSchema: (name: string, value: unknown) => unknown };
    expect(() =>
      validateSchema("loop-lease", readLoopLease(run.author))
    ).not.toThrow();
    expect(() => validateSchema("loop-lease", first.lease)).not.toThrow();

    const resume = [
      "loop",
      "start",
      "--mode",
      "resume",
      "--agent-id",
      "controller",
    ];
    const leasePath = loopLeasePath(commonDirectory(run.author));
    const savedLease = readFileSync(leasePath);
    const savedRecord = finalizationRecord(run.root, run.runId).text;
    const resumed = old(run.author, resume);
    if (process.platform === "win32") {
      // 0.33 requires POSIX ancestor mode bits even on Windows. Preserve
      // that real refusal, then require the last released CLI to resume.
      expect(resumed.exitCode).toBe(5);
      expect(resumed.stdout).toBe("");
      expect(resumed.stderr).toBe(
        `simple-changes: Refusing a work directory under ${realpathSync(tmpdir())}, which another user could replace. Remove it or set SIMPLE_CHANGES_WORK_ROOT to a private directory outside every checkout.\n`
      );
      expect(readFileSync(leasePath)).toEqual(savedLease);
      expect(finalizationRecord(run.root, run.runId).text).toBe(savedRecord);
      expect(git(run.root, ["rev-parse", "main"])).toBe(run.target);
      expect(readFileSync(join(run.root, "personal.txt"), "utf8")).toBe(
        "Unrelated work\n"
      );
      expect(git(run.author, ["status", "--porcelain"])).toBe("");
      const status = old(run.author, ["loop", "status", "--json"]);
      expect(status.exitCode).toBe(0);
      expect(JSON.parse(status.stdout).lease.runId).toBe(run.runId);
      const supported = old(run.author, resume, windowsArchive);
      expect(supported.stderr).toBe(
        expectedWorkDirectoryWarning({ root: run.root })
      );
      expect(supported.exitCode).toBe(0);
    } else {
      expect(resumed.stderr).toBe("");
      expect(resumed.exitCode).toBe(0);
    }
    const again = old(
      run.author,
      runArgs(run, "finalize", ["--reason", "Mixed runtimes.", "--json"])
    );
    expect(again.exitCode).toBe(5);
    const second = finalizationRecord(run.root, run.runId).value.receipt;
    expect(second.controllerStatus).toBe("relinquished");
    expect(second.blockers.join("\n")).not.toContain(BEHIND_LINE);
    expect(second.cleanup).not.toHaveProperty("localTarget");
    expect(git(run.root, ["rev-parse", "main"])).toBe(run.target);
  });

  test("the 0.33.0 CLI leaves main behind; this runtime resumes the run and moves it", () => {
    const run = behindRun();
    const before = old(
      run.author,
      runArgs(run, "finalize", ["--reason", "Mixed runtimes.", "--json"])
    );
    expect(before.exitCode).toBe(5);
    const first = finalizationRecord(run.root, run.runId).value.receipt;
    expect(first.blockers).toContain(
      `${BEHIND_LINE} from ${run.opening} to ${run.target} before ending the loop.`
    );
    expect(git(run.root, ["rev-parse", "main"])).toBe(run.opening);

    const resumed = runCli(run.author, [
      "loop",
      "start",
      "--mode",
      "resume",
      "--agent-id",
      "controller",
    ]);
    expect(resumed.exitCode).toBe(0);
    const finalized = cliFinalize(
      { root: run.author, runId: run.runId },
      null,
      ["--no-remote-fetch"]
    );
    expect(finalized.exitCode).toBe(5);
    const second = finalizationRecord(run.root, run.runId).value.receipt;
    expect(second.cleanup.localTarget?.result).toBe("fast-forwarded");
    expect(second.blockers.join("\n")).not.toContain(BEHIND_LINE);
    expect(git(run.root, ["rev-parse", "main"])).toBe(run.target);
  });
});
