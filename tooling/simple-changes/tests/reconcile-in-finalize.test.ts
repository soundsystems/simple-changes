import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { file, sleepSync, spawnSync } from "bun";
import { fetchGitLabRemoteInventory } from "../../../skills/simple-changes/scripts/adapters/gitlab-remote-inventory.ts";
import { captureInventory } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  executeLoopMutation,
  finalizeLoop,
  readLoopLease,
  recordRemoteBranchReconciliation,
  recordShipmentOutcome,
  startLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import {
  type FinalRemoteInventory,
  reconcileRemoteBranchesFromPages,
  reconciliationFailure,
  sameReconciliation,
} from "../../../skills/simple-changes/scripts/lib/loop-lease-remote.ts";
import { DEFAULT_POLICY } from "../../../skills/simple-changes/scripts/lib/policy.ts";
import {
  lastHeadRoutes,
  remoteBranchCleanupReport,
} from "../../../skills/simple-changes/scripts/lib/remote-branch-prune.ts";
import {
  splitRemoteBranchReconciliationInput,
  validateRemoteBranchReconciliation,
} from "../../../skills/simple-changes/scripts/lib/remote-branch-reconciliation.ts";
import {
  buildRemoteInventory,
  type RemoteInventoryPages,
} from "../../../skills/simple-changes/scripts/lib/remote-inventory.ts";
import type { ShipmentOutcomeReceipt } from "../../../skills/simple-changes/scripts/lib/types.ts";
import { runWithFakeGit } from "./fake-git.ts";
import {
  branchRow,
  type FakeGitLabState,
  fakeGet,
  installFakeGlab,
  mergeRequestRow,
} from "./fake-glab.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

setDefaultTimeout(180_000);

let repositories: TestRepository[] = [];
let cleanups: (() => void)[] = [];

afterEach(() => {
  for (const fixture of repositories) {
    fixture.cleanup();
  }
  repositories = [];
  for (const cleanup of cleanups.reverse()) {
    cleanup();
  }
  cleanups = [];
});

const cliPath = fileURLToPath(
  new URL(
    "../../../skills/simple-changes/scripts/simple-changes.ts",
    import.meta.url
  )
);
const decoder = new TextDecoder();
const DIGEST = /^[0-9a-f]{64}$/u;
const KEPT_REF_PROMISE = /GitLab (?:keeps|pins|has) /u;
const PROJECT_READ = /^projects\/[^/?]+$/u;

const runCli = (
  cwd: string,
  args: string[],
  env: Record<string, string> = {}
) => {
  const result = spawnSync([process.execPath, cliPath, ...args], {
    cwd,
    env: { ...process.env, SIMPLE_CHANGES_SKILL_ROOTS: "", ...env },
    stderr: "pipe",
    stdout: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stderr: decoder.decode(result.stderr),
    stdout: decoder.decode(result.stdout),
  };
};

/** Pages from the real fetcher over a fake GitLab, in-process. */
const pagesFrom = (
  state: FakeGitLabState,
  confirmAbsent: readonly string[] = []
): RemoteInventoryPages =>
  fetchGitLabRemoteInventory(
    {
      confirmAbsent,
      output: "unused.json",
      project: "group/project",
      targetBranch: "main",
    },
    fakeGet(state)
  );

const treeEntry = (root: string, revision: string, path: string): string => {
  const [mode, type, object] = git(root, ["ls-tree", revision, "--", path])
    .split("\t")[0]
    ?.split(" ") ?? ["", "", ""];
  return `${mode}:${type}:${object}`;
};

/** A commit outside the target, reachable from no branch afterward. */
const danglingCommit = (root: string, name: string): string => {
  git(root, ["switch", "-q", "-c", name]);
  writeFixture(root, `${name.replaceAll("/", "-")}.txt`, `${name}\n`);
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", `Work on ${name}`]);
  const head = git(root, ["rev-parse", "HEAD"]);
  git(root, ["switch", "-q", "main"]);
  git(root, ["branch", "-q", "-D", name]);
  return head;
};

interface ShipRun {
  base: string;
  /** The final GitLab state after the merge, with overrides. */
  finalState: (overrides?: Partial<FakeGitLabState>) => FakeGitLabState;
  /** The main head before the merge. */
  openingHead: string;
  /** The opening branch names, which finalize confirms gone. */
  openingNames: string[];
  pages: (state: FakeGitLabState) => RemoteInventoryPages;
  releaseHead: string;
  root: string;
  runId: string;
  target: string;
}

/**
 * A GitLab Ship run that merges release/1 through MR !96 into main. The
 * opening inventory comes from the real fetcher over a fake GitLab, so it
 * carries the listing checks. By default the final state has GitLab
 * deleting release/1 after the merge.
 */
const shipRun = async (
  options: {
    /** Extra opening branch rows, made in the repository first. */
    extra?: (root: string) => Record<string, unknown>[];
    /** Extra opening merge request rows. */
    extraRequests?: (root: string) => Record<string, unknown>[];
    policy?: Record<string, unknown>;
    remoteUrl?: string;
    /** Stop after loop start, before any mutation. */
    untouched?: boolean;
  } = {}
): Promise<ShipRun> => {
  const fixture = createTestRepository();
  repositories.push(fixture);
  const { base, root } = fixture;
  if (options.policy) {
    writeFixture(
      root,
      ".simple-changes.json",
      `${JSON.stringify({ ...DEFAULT_POLICY, ...options.policy }, null, 2)}\n`
    );
    git(root, ["add", ".simple-changes.json"]);
    git(root, ["commit", "-q", "-m", "Set the policy"]);
  }
  git(root, [
    "remote",
    "add",
    "origin",
    options.remoteUrl ?? "git@gitlab.com:group/project.git",
  ]);
  const openingHead = git(root, ["rev-parse", "HEAD"]);
  git(root, ["switch", "-q", "-c", "release/1"]);
  writeFixture(root, "release.txt", "release\n");
  git(root, ["add", "release.txt"]);
  git(root, ["commit", "-q", "-m", "Release"]);
  const releaseHead = git(root, ["rev-parse", "HEAD"]);
  git(root, ["switch", "-q", "main"]);
  const extra = options.extra?.(root) ?? [];
  const extraRequests = options.extraRequests?.(root) ?? [];
  const openingState: FakeGitLabState = {
    branches: [
      branchRow("main", openingHead, true),
      branchRow("release/1", releaseHead),
      ...extra,
    ],
    mergeRequests: [
      mergeRequestRow(96, "release/1", "opened", releaseHead),
      ...extraRequests,
    ],
  };
  const opening = buildRemoteInventory(pagesFrom(openingState)).receipt;
  if (options.untouched) {
    // A Ship run that starts dirty owes a scope it has not recorded yet.
    writeFixture(root, "contact.ts", "export const email = 1;\n");
  }
  const lease = startLoop(root, "controller", "ship", opening);
  const openingNames = opening.branches.map((branch) => branch.name);
  if (options.untouched) {
    return {
      base,
      finalState: () => openingState,
      openingHead,
      openingNames,
      pages: (state) => pagesFrom(state, openingNames),
      releaseHead,
      root,
      runId: lease.runId,
      target: openingHead,
    };
  }
  const merged = await executeLoopMutation(root, lease.runId, "controller", [
    "git",
    "merge",
    "--no-ff",
    "-m",
    "Merge release/1 (!96)",
    "release/1",
  ]);
  expect(merged.result.exitCode).toBe(0);
  const target = git(root, ["rev-parse", "main"]);
  const outcome: ShipmentOutcomeReceipt = {
    additionalPaths: [
      {
        classification: "external-target-change",
        entry: treeEntry(root, target, "release.txt"),
        path: "release.txt",
        reason: "MR !96 merged the reviewed release branch.",
      },
    ],
    runId: lease.runId,
    schemaVersion: 1,
    targetRevision: target,
    units: [],
  };
  recordShipmentOutcome(root, lease.runId, "controller", outcome);
  return {
    base,
    finalState: (overrides = {}) => ({
      branches: [
        branchRow("main", target, true),
        ...extra.filter(
          (row) => !String((row as { name?: unknown }).name).startsWith("gone/")
        ),
      ],
      mergeRequests: [
        mergeRequestRow(96, "release/1", "merged", releaseHead),
        ...extraRequests,
      ],
      ...overrides,
    }),
    openingHead,
    openingNames,
    pages: (state) => pagesFrom(state, openingNames),
    releaseHead,
    root,
    runId: lease.runId,
    target,
  };
};

const supplied = (
  pages: unknown,
  decisions?: unknown
): FinalRemoteInventory => ({
  ...(decisions === undefined ? {} : { decisions }),
  kind: "pages",
  pages,
  source: "supplied",
});

const finalize = (
  run: Pick<ShipRun, "root" | "runId">,
  remoteInventory?: FinalRemoteInventory
) =>
  finalizeLoop(run.root, run.runId, "controller", "Shipped release/1.", {
    ...(remoteInventory ? { remoteInventory } : {}),
  });

const commonDirectory = (root: string): string =>
  captureInventory(root, { skipWorktreeStatus: true }).repository
    .commonGitDirectory;

/** Every file under the run's remote-branch sidecar folders. */
const sidecarFiles = (root: string): string[] => {
  const state = join(commonDirectory(root), "simple-changes");
  const files: string[] = [];
  for (const folder of [
    "remote-branch-ancestry",
    "remote-branch-supersession",
    "remote-branch-open-targets",
    "remote-branch-external-deletions",
    "remote-branch-orphaned-proposals",
  ]) {
    const path = join(state, folder);
    if (!existsSync(path)) {
      continue;
    }
    for (const entry of readdirSync(path, { recursive: true })) {
      files.push(join(folder, String(entry)));
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
};

const pinRefs = (root: string): string[] =>
  git(root, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    "refs/simple-changes/external/",
  ])
    .split("\n")
    .filter(Boolean);

const RESUME = "simple-changes loop start --mode resume --agent-id controller";

describe("finalize records the final remote-branch reconciliation", () => {
  test("1. a merged MR whose branch GitLab deleted: recorded with GET calls only, closed with cleanup complete", async () => {
    const run = await shipRun();
    const fake = installFakeGlab(run.base, {
      ...run.finalState(),
      lockPath: join(
        commonDirectory(run.root),
        "simple-changes",
        "active-loop.lock"
      ),
    });
    const finalized = runCli(
      run.root,
      [
        "loop",
        "finalize",
        "--run-id",
        run.runId,
        "--agent-id",
        "controller",
        "--reason",
        "Shipped release/1.",
        "--json",
      ],
      { PATH: `${fake.bin}:${process.env.PATH}` }
    );
    expect(finalized.stderr).toBe("");
    expect(finalized.exitCode).toBe(0);
    const result = JSON.parse(finalized.stdout) as ReturnType<
      typeof finalizeLoop
    >;
    expect(result.outcome).toBe("completed");
    expect(result.receipt.cleanupStatus).toBe("complete");
    expect(result.receipt.remoteReconciliation).toMatchObject({
      result: "recorded",
      source: "fetched",
    });
    expect(result.receipt.remoteReconciliation?.receiptDigest).toMatch(DIGEST);
    const calls = fake.calls();
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.args.slice(0, 2)).toEqual(["api", "--include"]);
      for (const forbidden of [
        "-X",
        "--method",
        "-f",
        "-F",
        "--input",
        "--paginate",
      ]) {
        expect(call.args).not.toContain(forbidden);
      }
      // 21. No loop lock is held during a network call.
      expect(call.locked).toBe(false);
    }
    // The deleted branch was confirmed gone by a direct read.
    expect(
      calls.some((call) =>
        call.args.at(-1)?.endsWith("/repository/branches/release%2F1")
      )
    ).toBe(true);
  });

  test("2. a merged MR whose branch survived: recorded and reported pending, and nothing is deleted", async () => {
    const run = await shipRun();
    const state = run.finalState({
      branches: [
        branchRow("main", run.target, true),
        branchRow("release/1", run.releaseHead),
      ],
    });
    const finalized = finalize(run, supplied(run.pages(state)));
    expect(finalized.outcome).toBe("completed");
    expect(finalized.receipt.cleanupStatus).toBe("pending");
    expect(finalized.receipt.remoteReconciliation).toMatchObject({
      result: "recorded",
      source: "supplied",
      summary: {
        deletionProposals: [
          {
            basis: "merged-proposal-head",
            name: "release/1",
            proof: "merged-proposal-head",
          },
        ],
      },
    });
    expect(finalized.receipt.remoteBranches?.pending).toEqual([
      {
        headRevision: run.releaseHead,
        name: "release/1",
        proof: "merged-proposal-head",
        proposalObjectId: "96",
      },
    ]);
  });

  test("3. a current manual receipt with nothing changed is kept unchanged, with no new sidecar", async () => {
    const run = await shipRun({
      extra: (root) => [
        branchRow("gone/feature", danglingCommit(root, "feature")),
      ],
    });
    const state = run.finalState();
    const manual = buildRemoteInventory(run.pages(state), {
      opening: readLoopLease(run.root)?.openingRemoteInventory,
    });
    recordRemoteBranchReconciliation(
      run.root,
      run.runId,
      "controller",
      manual.receipt
    );
    const before = sidecarFiles(run.root);
    expect(
      before.some((path) =>
        path.startsWith("remote-branch-external-deletions/")
      )
    ).toBe(true);
    const recorded = readLoopLease(run.root)?.remoteBranchReconciliation;
    // A later read of the same listing: new digests and times, same ledger.
    const finalized = finalize(run, supplied(run.pages(state)));
    expect(finalized.receipt.remoteReconciliation?.result).toBe("unchanged");
    expect(sidecarFiles(run.root)).toEqual(before);
    expect(finalized.outcome).toBe("completed");
    expect(finalized.receipt.remoteBranches?.deletedExternally?.[0]?.name).toBe(
      "gone/feature"
    );
    expect(recorded).toBeDefined();
  });

  test("5. a fetch failure without a receipt relinquishes, resumes, and writes nothing", async () => {
    const run = await shipRun();
    const before = sidecarFiles(run.root);
    const finalized = finalize(run, {
      failure: reconciliationFailure(
        "provider-unavailable",
        "glab api projects/group%2Fproject failed: 401 Unauthorized"
      ),
      kind: "failed",
      source: "fetched",
    });
    expect(finalized.outcome).toBe("relinquished");
    expect(finalized.receipt.nextStep?.kind).toBe(
      "remote-reconciliation-unreadable"
    );
    expect(finalized.receipt.nextStep?.command).toStartWith(RESUME);
    expect(finalized.receipt.remoteReconciliation).toMatchObject({
      failure: { kind: "provider-unavailable" },
      result: "failed",
      source: "fetched",
    });
    expect(finalized.receipt.remoteReconciliation?.next?.command).toStartWith(
      RESUME
    );
    expect(finalized.receipt.cleanupStatus).toBe("pending");
    expect(finalized.lease?.remoteBranchReconciliation).toBeUndefined();
    expect(sidecarFiles(run.root)).toEqual(before);
    expect(pinRefs(run.root)).toEqual([]);
  });

  test("6. the same failure with a current receipt closes with cleanup pending and names no resume", async () => {
    const run = await shipRun();
    const state = run.finalState();
    recordRemoteBranchReconciliation(
      run.root,
      run.runId,
      "controller",
      buildRemoteInventory(run.pages(state), {
        opening: readLoopLease(run.root)?.openingRemoteInventory,
      }).receipt
    );
    const failure: FinalRemoteInventory = {
      failure: reconciliationFailure(
        "provider-unavailable",
        "glab api projects/group%2Fproject failed: 401 Unauthorized"
      ),
      kind: "failed",
      source: "fetched",
    };
    const finalized = finalize(run, failure);
    expect(finalized.outcome).toBe("completed");
    expect(finalized.receipt.nextStep).toBeUndefined();
    expect(finalized.receipt.cleanupStatus).toBe("pending");
    expect(finalized.receipt.remoteReconciliation).toMatchObject({
      result: "kept-after-failure",
    });
    const next = finalized.receipt.remoteReconciliation?.next;
    expect(next?.summary).toContain("Nothing needs resuming");
    expect(next?.command).toContain("gitlab-remote-inventory.ts");
    expect(next?.command).toContain(
      "--project group/project --target-branch main"
    );
    expect(next?.command).not.toContain("loop start");
  });

  test("6b. the same failure on a run another blocker keeps open resumes", async () => {
    const reopened = await shipRun();
    recordRemoteBranchReconciliation(
      reopened.root,
      reopened.runId,
      "controller",
      buildRemoteInventory(reopened.pages(reopened.finalState()), {
        opening: readLoopLease(reopened.root)?.openingRemoteInventory,
      }).receipt
    );
    writeFixture(reopened.root, "README.md", "# Changed after the merge\n");
    const relinquished = finalize(reopened, {
      failure: reconciliationFailure("incomplete-listing", "short page"),
      kind: "failed",
      source: "fetched",
    });
    expect(relinquished.outcome).toBe("relinquished");
    expect(relinquished.receipt.remoteReconciliation?.result).toBe(
      "kept-after-failure"
    );
    expect(
      relinquished.receipt.remoteReconciliation?.next?.command
    ).toStartWith(RESUME);
  });

  test("7. a kept receipt whose record is gone no longer counts; reachable GitLab records it again", async () => {
    const run = await shipRun({
      extra: (root) => [
        branchRow("gone/feature", danglingCommit(root, "feature")),
      ],
    });
    const state = run.finalState();
    recordRemoteBranchReconciliation(
      run.root,
      run.runId,
      "controller",
      buildRemoteInventory(run.pages(state), {
        opening: readLoopLease(run.root)?.openingRemoteInventory,
      }).receipt
    );
    rmSync(
      join(
        commonDirectory(run.root),
        "simple-changes",
        "remote-branch-external-deletions",
        run.runId
      ),
      { force: true, recursive: true }
    );
    const failed = finalize(run, {
      failure: reconciliationFailure("provider-unavailable", "timeout"),
      kind: "failed",
      source: "fetched",
    });
    expect(failed.outcome).toBe("relinquished");
    expect(failed.receipt.remoteReconciliation?.result).toBe("failed");
    expect(failed.receipt.nextStep?.kind).toBe("remote-reconciliation-invalid");
    // Resume, and finalize again with GitLab reachable.
    startLoop(run.root, "controller", "resume");
    const refreshed = finalize(run, supplied(run.pages(state)));
    expect(refreshed.receipt.remoteReconciliation?.result).toBe("recorded");
    expect(refreshed.outcome).toBe("completed");
  });
});

const DECISIONS = {
  deletedBranches: [
    {
      evidence: ["main contains docs/old's head."],
      name: "docs/old",
      obsoleteProof: "target-contains-head",
    },
  ],
  schemaVersion: 1,
};

/** A run whose provider also has docs/old, at a head main contains. */
const docsRun = () =>
  shipRun({
    extra: (root) => [branchRow("docs/old", git(root, ["rev-parse", "main"]))],
  });

const entryNamed = (lease: ReturnType<typeof readLoopLease>, name: string) =>
  lease?.remoteBranchReconciliation?.branches.find(
    (branch) => branch.name === name
  );

/** A branch entry of the receipt the finalization history recorded. */
const recordedEntry = (receiptPath: string, name: string) =>
  (
    JSON.parse(readFileSync(receiptPath, "utf8")) as {
      lease: NonNullable<ReturnType<typeof readLoopLease>>;
    }
  ).lease.remoteBranchReconciliation?.branches.find(
    (branch) => branch.name === name
  );

/** Moves main by one loop commit and records the outcome there again. */
const advanceTarget = async (run: ShipRun): Promise<string> => {
  const committed = await executeLoopMutation(
    run.root,
    run.runId,
    "controller",
    ["git", "commit", "--allow-empty", "-m", "Follow-up"]
  );
  expect(committed.result.exitCode).toBe(0);
  const target = git(run.root, ["rev-parse", "main"]);
  recordShipmentOutcome(run.root, run.runId, "controller", {
    additionalPaths: [
      {
        classification: "external-target-change",
        entry: treeEntry(run.root, target, "release.txt"),
        path: "release.txt",
        reason: "MR !96 merged the reviewed release branch.",
      },
    ],
    runId: run.runId,
    schemaVersion: 1,
    targetRevision: target,
    units: [],
  });
  return target;
};

describe("decisions at finalize", () => {
  test("4a. a present branch approved with --fetch, deleted the guarded way, then finalize with the same file records it", async () => {
    const run = await docsRun();
    const docsHead = run.openingHead;
    const present = run.finalState();
    const fetched = reconcileRemoteBranchesFromPages(
      run.root,
      run.runId,
      "controller",
      supplied(run.pages(present), DECISIONS) as Extract<
        FinalRemoteInventory,
        { kind: "pages" }
      >
    );
    expect(fetched.build?.summary.deletionProposals).toContainEqual({
      basis: "decision",
      headRevision: docsHead,
      name: "docs/old",
      proof: "target-contains-head",
    });
    // The approval is not remembered: the receipt keeps the branch.
    expect(entryNamed(readLoopLease(run.root), "docs/old")).toMatchObject({
      disposition: "preserved-ambiguous",
      obsoleteProof: null,
    });
    // The guarded deletion happened; GitLab no longer lists docs/old.
    const deleted = run.finalState({
      branches: [branchRow("main", run.target, true)],
    });
    const finalized = finalize(run, supplied(run.pages(deleted), DECISIONS));
    expect(finalized.receipt.remoteReconciliation?.result).toBe("recorded");
    expect(finalized.outcome).toBe("completed");
    expect(finalized.receipt.cleanupStatus).toBe("complete");
  });

  test("4b. without the file, the same deletion is treated as outside the run, pinned, and pending", async () => {
    const run = await docsRun();
    const deleted = run.finalState({
      branches: [branchRow("main", run.target, true)],
    });
    const finalized = finalize(run, supplied(run.pages(deleted)));
    expect(finalized.outcome).toBe("completed");
    expect(finalized.receipt.cleanupStatus).toBe("pending");
    const [item] = finalized.receipt.remoteBranches?.deletedExternally ?? [];
    expect(item?.name).toBe("docs/old");
    expect(item?.pinRef).toStartWith(
      `refs/simple-changes/external/${run.runId}/`
    );
    expect(item?.note).toContain(
      "If this run deleted it under a decisions file, pass that file to `loop finalize --decisions`."
    );
    expect(
      finalized.receipt.remoteReconciliation?.summary?.externallyDeletedBranches
    ).toEqual([{ lastHeadRevision: run.openingHead, name: "docs/old" }]);
  });

  test("4c. a recorded deletion carries its proof: unchanged, re-checked after the target moves, and dropped for an open MR", async () => {
    const run = await docsRun();
    const deleted = run.finalState({
      branches: [branchRow("main", run.target, true)],
    });
    reconcileRemoteBranchesFromPages(
      run.root,
      run.runId,
      "controller",
      supplied(run.pages(deleted), DECISIONS) as Extract<
        FinalRemoteInventory,
        { kind: "pages" }
      >
    );
    expect(entryNamed(readLoopLease(run.root), "docs/old")).toMatchObject({
      disposition: "deleted-proven-obsolete",
      obsoleteProof: "target-contains-head",
    });
    // Without the file the proof carries forward, so nothing changed.
    const unchanged = finalize(run, supplied(run.pages(deleted)));
    expect(unchanged.receipt.remoteReconciliation?.result).toBe("unchanged");
    expect(unchanged.outcome).toBe("completed");

    const moved = await docsRun();
    const movedDeleted = moved.finalState({
      branches: [branchRow("main", moved.target, true)],
    });
    reconcileRemoteBranchesFromPages(
      moved.root,
      moved.runId,
      "controller",
      supplied(moved.pages(movedDeleted), DECISIONS) as Extract<
        FinalRemoteInventory,
        { kind: "pages" }
      >
    );
    const next = await advanceTarget(moved);
    const refreshed = finalize(
      moved,
      supplied(
        moved.pages({
          ...movedDeleted,
          branches: [branchRow("main", next, true)],
        })
      )
    );
    expect(refreshed.receipt.remoteReconciliation?.result).toBe("recorded");
    expect(refreshed.outcome).toBe("completed");

    const needed = await docsRun();
    const neededDeleted = needed.finalState({
      branches: [branchRow("main", needed.target, true)],
    });
    reconcileRemoteBranchesFromPages(
      needed.root,
      needed.runId,
      "controller",
      supplied(needed.pages(neededDeleted), DECISIONS) as Extract<
        FinalRemoteInventory,
        { kind: "pages" }
      >
    );
    // A fork's merge request now targets the deleted branch.
    const fork = mergeRequestRow(70, "fix", "opened", null, "docs/old", 99);
    const dropped = finalize(
      needed,
      supplied(
        needed.pages({
          ...neededDeleted,
          mergeRequests: [...neededDeleted.mergeRequests, fork],
        })
      )
    );
    expect(dropped.receipt.remoteReconciliation?.result).toBe("recorded");
    const [item] =
      dropped.receipt.remoteBranches?.deletedWithOpenProposal ?? [];
    expect(item).toMatchObject({
      name: "docs/old",
      openProposals: [{ objectId: "70", relation: "target" }],
    });
    expect(dropped.receipt.cleanupStatus).toBe("pending");
    expect(dropped.outcome).toBe("completed");
  });
});

describe("newer and older observations", () => {
  test("12. a newer receipt is never replaced by an older snapshot, and a newer invalid one fails as stale", async () => {
    const run = await shipRun({
      extra: (root) => [
        branchRow("gone/feature", danglingCommit(root, "feature")),
      ],
    });
    const older = run.pages(run.finalState());
    const opening = readLoopLease(run.root)?.openingRemoteInventory;
    const newer = run.finalState({
      branches: [
        branchRow("main", run.target, true),
        branchRow("late/arrival", run.target),
      ],
    });
    // Recorded between Phase A and the lock, from a later read.
    sleepSync(5);
    recordRemoteBranchReconciliation(
      run.root,
      run.runId,
      "controller",
      buildRemoteInventory(run.pages(newer), { opening }).receipt
    );
    const kept = finalize(run, supplied(older));
    expect(kept.receipt.remoteReconciliation?.result).toBe("kept-newer");
    expect(kept.outcome).toBe("completed");

    const stale = await shipRun({
      extra: (root) => [
        branchRow("gone/feature", danglingCommit(root, "feature")),
      ],
    });
    const staleOlder = stale.pages(stale.finalState());
    sleepSync(5);
    recordRemoteBranchReconciliation(
      stale.root,
      stale.runId,
      "controller",
      buildRemoteInventory(stale.pages(stale.finalState()), {
        opening: readLoopLease(stale.root)?.openingRemoteInventory,
      }).receipt
    );
    rmSync(
      join(
        commonDirectory(stale.root),
        "simple-changes",
        "remote-branch-external-deletions"
      ),
      { force: true, recursive: true }
    );
    const failed = finalize(stale, supplied(staleOlder));
    expect(failed.receipt.remoteReconciliation?.failure?.kind).toBe(
      "stale-snapshot"
    );
    expect(failed.outcome).toBe("relinquished");
  });
});

describe("#25 item 2: open merge requests that lost a branch", () => {
  test("14. a branch deleted while an MR from it is open is recorded, pinned, and pending", async () => {
    let topicHead = "";
    const run = await shipRun({
      extra: (root) => {
        topicHead = danglingCommit(root, "topic");
        return [branchRow("gone/topic", topicHead)];
      },
      extraRequests: () => [
        mergeRequestRow(12, "gone/topic", "opened", topicHead),
      ],
    });
    const state = run.finalState();
    const finalized = finalize(run, supplied(run.pages(state)));
    expect(finalized.outcome).toBe("completed");
    expect(finalized.receipt.cleanupStatus).toBe("pending");
    const [item, ...others] =
      finalized.receipt.remoteBranches?.deletedWithOpenProposal ?? [];
    expect(others).toEqual([]);
    expect(item).toMatchObject({
      lastHeadRevision: topicHead,
      name: "gone/topic",
      openProposals: [
        { headRevision: topicHead, objectId: "12", relation: "source" },
      ],
    });
    expect(item?.pinRef).toStartWith(
      `refs/simple-changes/external/${run.runId}/${topicHead}/`
    );
    expect(item?.note).toContain(
      "This branch was deleted while merge request !12 from it was still open, so that merge request cannot merge."
    );
    expect(finalized.receipt.remoteBranches?.deletedExternally).toBeUndefined();
    expect(
      sidecarFiles(run.root).some((path) =>
        path.startsWith("remote-branch-orphaned-proposals/")
      )
    ).toBe(true);

    // An explicit decision for it refuses the build.
    const decided = await shipRun({
      extra: (root) => {
        topicHead = danglingCommit(root, "topic");
        return [branchRow("gone/topic", topicHead)];
      },
      extraRequests: () => [
        mergeRequestRow(12, "gone/topic", "opened", topicHead),
      ],
    });
    const refused = finalize(
      decided,
      supplied(decided.pages(decided.finalState()), {
        deletedBranches: [
          {
            evidence: ["main contains it."],
            name: "gone/topic",
            obsoleteProof: "target-contains-head",
          },
        ],
        schemaVersion: 1,
      })
    );
    expect(refused.outcome).toBe("relinquished");
    expect(refused.receipt.remoteReconciliation?.failure?.kind).toBe(
      "build-refused"
    );
    expect(refused.receipt.remoteReconciliation?.failure?.detail).toContain(
      "cannot record its deletion: merge request !12 is open from or into it"
    );
    expect(refused.receipt.nextStep?.kind).toBe(
      "remote-reconciliation-refused"
    );

    // GitLab answering 200 for the missing branch refuses the fetch.
    expect(() =>
      decided.pages({
        ...decided.finalState(),
        absent: {
          "gone/topic": {
            body: branchRow("gone/topic", topicHead),
            status: 200,
          },
        },
      })
    ).toThrow("the listing skipped branch gone/topic, or it was just created");

    // Pages without the absence check refuse, as in 0.33.0.
    const pages = decided.pages(decided.finalState());
    const { absenceChecks: _absent, ...withoutAbsence } = pages;
    expect(() =>
      buildRemoteInventory(withoutAbsence, {
        opening: readLoopLease(decided.root)?.openingRemoteInventory,
      })
    ).toThrow("was deleted while a proposal on it is still open");
  });

  test.each([7, 99])(
    "15. F1: a deleted branch an open MR targets is never recorded as merged (source project %i)",
    async (sourceProjectId) => {
      let topicHead = "";
      let subHead = "";
      const run = await shipRun({
        extra: (root) => {
          topicHead = danglingCommit(root, "topic");
          subHead = danglingCommit(root, "sub");
          return [
            branchRow("gone/topic", topicHead),
            branchRow("sub", subHead),
          ];
        },
        extraRequests: () => [
          mergeRequestRow(1, "gone/topic", "merged", topicHead),
          mergeRequestRow(
            15,
            "sub",
            "opened",
            subHead,
            "gone/topic",
            sourceProjectId
          ),
        ],
      });
      const finalized = finalize(run, supplied(run.pages(run.finalState())));
      expect(recordedEntry(finalized.receiptPath, "gone/topic")).toMatchObject({
        classification: "ambiguous",
        disposition: "deleted-proven-obsolete",
        obsoleteProof: null,
      });
      expect(finalized.outcome).toBe("completed");
      expect(finalized.receipt.cleanupStatus).toBe("pending");
      const [item] =
        finalized.receipt.remoteBranches?.deletedWithOpenProposal ?? [];
      expect(item).toMatchObject({
        name: "gone/topic",
        openProposals: [{ objectId: "15", relation: "target" }],
      });
      expect(item?.pinRef).toStartWith(
        `refs/simple-changes/external/${run.runId}/${topicHead}/`
      );
      expect(item?.note).toContain(
        "This branch was deleted while merge request !15 into it was still open, so that merge request has no target branch."
      );
      expect(item?.note).toContain(
        "To give !15 its target again, restore the branch from its last head above, or retarget or close !15."
      );
      expect(item?.note).not.toContain("refs/merge-requests/15/head");
    }
  );

  test("16. a branchless open MR at the opening no longer stops the run, and is recorded and pending at the end", async () => {
    const run = await shipRun({
      extraRequests: () => [
        mergeRequestRow(21, "feature/x", "opened", "d".repeat(40)),
      ],
    });
    // The opening build accepted it with GitLab's 404, and loop start too.
    const lease = readLoopLease(run.root);
    expect(
      lease?.openingRemoteInventory?.branches.map((branch) => branch.name)
    ).not.toContain("feature/x");
    const finalized = finalize(run, supplied(run.pages(run.finalState())));
    expect(finalized.outcome).toBe("completed");
    expect(finalized.receipt.cleanupStatus).toBe("pending");
    expect(finalized.receipt.remoteBranches?.branchlessProposals).toEqual([
      {
        headRevision: "d".repeat(40),
        note: `Merge request !21 is open, but its source branch feature/x no longer exists. It was open at ${"d".repeat(40)} when this run last read it, so GitLab likely still has that head at refs/merge-requests/21/head. Fetch that ref, and restore the branch only if the fetched commit is exactly ${"d".repeat(40)}. Or close the merge request.`,
        objectId: "21",
        sourceBranch: "feature/x",
      },
    ]);
    expect(
      finalized.receipt.remoteReconciliation?.summary?.branchlessProposals
    ).toEqual([
      {
        headRevision: "d".repeat(40),
        objectId: "21",
        sourceBranch: "feature/x",
      },
    ]);
  });
});

/** The newest finalization record of a run: its lease and receipt. */
const finalizationRecord = (root: string, runId: string) => {
  const folder = join(
    commonDirectory(root),
    "simple-changes",
    "history",
    runId
  );
  const [newest] = readdirSync(folder)
    .filter((name) => name.startsWith("finalization-"))
    .map((name) => join(folder, name))
    .sort((left, right) => file(right).lastModified - file(left).lastModified);
  const text = readFileSync(newest ?? "", "utf8");
  return {
    text,
    value: JSON.parse(text) as {
      lease: NonNullable<ReturnType<typeof readLoopLease>>;
      receipt: ReturnType<typeof finalizeLoop>["receipt"];
    },
  };
};

const cliFinalize = (
  run: Pick<ShipRun, "root" | "runId">,
  bin: string | null,
  extra: string[] = [],
  env: Record<string, string> = {}
) =>
  runCli(
    run.root,
    [
      "loop",
      "finalize",
      "--run-id",
      run.runId,
      "--agent-id",
      "controller",
      "--reason",
      "Shipped release/1.",
      "--json",
      ...extra,
    ],
    { ...(bin ? { PATH: `${bin}:${process.env.PATH}` } : {}), ...env }
  );

describe("when finalize reads GitLab, and when it does not", () => {
  test("9. an untouched Ship run closes without a call and stays untouched", async () => {
    const run = await shipRun({ untouched: true });
    const fake = installFakeGlab(run.base, run.finalState());
    // The repository moved, so the scope can no longer be recorded.
    writeFixture(run.root, "later.ts", "export const later = 1;\n");
    const finalized = cliFinalize(run, fake.bin);
    expect(finalized.stderr).toBe("");
    expect(JSON.parse(finalized.stdout).outcome).toBe(
      "closed-without-mutation"
    );
    expect(fake.calls()).toEqual([]);
    expect(
      finalizationRecord(run.root, run.runId).value.lease.firstMutationAt
    ).toBeNull();
  });

  test("10. a legacy run without opening evidence makes no call and keeps its close-only blocker", async () => {
    const run = await shipRun();
    const path = join(
      commonDirectory(run.root),
      "simple-changes",
      "active-loop.json"
    );
    const stored = JSON.parse(readFileSync(path, "utf8")) as Record<
      string,
      unknown
    >;
    stored.openingRemoteInventory = undefined;
    writeFileSync(path, `${JSON.stringify(stored, null, 2)}\n`);
    const fake = installFakeGlab(run.base, run.finalState());
    const finalized = cliFinalize(run, fake.bin);
    expect(finalized.exitCode).toBe(5);
    expect(finalized.stderr).toContain("Cannot end a legacy GitLab loop");
    expect(fake.calls()).toEqual([]);
    expect(
      finalizationRecord(run.root, run.runId).value.receipt.remoteReconciliation
    ).toMatchObject({ result: "skipped", skippedBecause: "legacy" });
  });

  test("11. --awaiting-user and --no-remote-fetch make no call", async () => {
    const paused = await shipRun();
    const fake = installFakeGlab(paused.base, paused.finalState());
    const pausedResult = cliFinalize(paused, fake.bin, [
      "--awaiting-user",
      "Ship the follow-up too?",
    ]);
    expect(pausedResult.exitCode).toBe(0);
    expect(
      JSON.parse(pausedResult.stdout).receipt.remoteReconciliation
    ).toMatchObject({ result: "skipped", skippedBecause: "paused" });
    const optedOut = await shipRun();
    const optedOutResult = cliFinalize(optedOut, fake.bin, [
      "--no-remote-fetch",
    ]);
    expect(optedOutResult.exitCode).toBe(5);
    expect(
      finalizationRecord(optedOut.root, optedOut.runId).value.receipt
        .remoteReconciliation
    ).toMatchObject({ result: "skipped", skippedBecause: "opted-out" });
    expect(fake.calls()).toEqual([]);
    const both = cliFinalize(optedOut, fake.bin, [
      "--no-remote-fetch",
      "--final-remote-pages",
      join(optedOut.base, "pages.json"),
    ]);
    expect(both.exitCode).toBe(2);
    expect(both.stderr).toContain(
      "Pass --final-remote-pages or --no-remote-fetch, not both."
    );
  });

  test("19. a token-shaped string from glab never reaches the blocker, receipt, or output", async () => {
    const run = await shipRun();
    const token = "glpat-abcdefghijklmnopqrst";
    const fake = installFakeGlab(run.base, {
      ...run.finalState(),
      fail: { exitCode: 1, stderr: `401 Unauthorized ${token}` },
    });
    const finalized = cliFinalize(run, fake.bin);
    expect(finalized.exitCode).toBe(5);
    expect(finalized.stderr).toContain(
      "Finalize could not read a complete listing from GitLab"
    );
    expect(finalized.stderr).toContain("[REDACTED]");
    expect(finalized.stderr).toContain(
      "install or sign in to `glab` for gitlab.com yourself"
    );
    expect(`${finalized.stdout}${finalized.stderr}`).not.toContain(token);
    const record = finalizationRecord(run.root, run.runId);
    expect(record.text).not.toContain(token);
    expect(record.value.receipt.nextStep?.kind).toBe(
      "remote-reconciliation-unreadable"
    );
  });

  test("22. a glab that never answers is cut off: relinquished without a receipt, closed with one", async () => {
    const run = await shipRun();
    const fake = installFakeGlab(run.base, {
      ...run.finalState(),
      sleepSeconds: 20,
    });
    const limits = { SIMPLE_CHANGES_TEST_GLAB_CALL_TIMEOUT_MS: "500" };
    const started = Date.now();
    const relinquished = cliFinalize(run, fake.bin, [], limits);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(relinquished.exitCode).toBe(5);
    expect(relinquished.stderr).toContain("did not answer within");
    // With a current receipt, the same timeout closes the run.
    const current = await shipRun();
    recordRemoteBranchReconciliation(
      current.root,
      current.runId,
      "controller",
      buildRemoteInventory(current.pages(current.finalState()), {
        opening: readLoopLease(current.root)?.openingRemoteInventory,
      }).receipt
    );
    const closed = cliFinalize(current, fake.bin, [], {
      SIMPLE_CHANGES_TEST_REMOTE_INVENTORY_DEADLINE_MS: "1",
    });
    expect(closed.exitCode).toBe(0);
    expect(
      JSON.parse(closed.stdout).receipt.remoteReconciliation
    ).toMatchObject({
      failure: { kind: "provider-unavailable" },
      result: "kept-after-failure",
    });
  });

  test("23. a self-managed GitLab is read with --hostname from the target remote", async () => {
    const run = await shipRun({
      remoteUrl: "git@gitlab.example.com:group/project.git",
    });
    const fake = installFakeGlab(run.base, run.finalState());
    const finalized = cliFinalize(run, fake.bin);
    expect(finalized.stderr).toBe("");
    expect(
      JSON.parse(finalized.stdout).receipt.remoteReconciliation.result
    ).toBe("recorded");
    for (const call of fake.calls()) {
      expect(call.args.slice(0, 4)).toEqual([
        "api",
        "--hostname",
        "gitlab.example.com",
        "--include",
      ]);
    }
  });

  test("24. reconcile-remote-branches --fetch records, names the decisions file, and a later finalize finds it unchanged", async () => {
    const run = await docsRun();
    const fake = installFakeGlab(run.base, run.finalState());
    const decisions = join(run.base, "decisions.json");
    writeFileSync(decisions, JSON.stringify(DECISIONS));
    const fetched = runCli(
      run.root,
      [
        "loop",
        "reconcile-remote-branches",
        "--run-id",
        run.runId,
        "--agent-id",
        "controller",
        "--fetch",
        "--decisions",
        decisions,
      ],
      { PATH: `${fake.bin}:${process.env.PATH}` }
    );
    expect(fetched.stderr).toBe("");
    expect(fetched.exitCode).toBe(0);
    expect(fetched.stdout).toContain(
      "Recorded the GitLab remote-branch reconciliation"
    );
    expect(fetched.stdout).toContain(
      "docs/old at " // the proposal line
    );
    expect(fetched.stdout).toContain(
      "Pass the same `--decisions` file to `loop finalize` after deleting these branches; the receipt does not keep a decision for a branch that is still present."
    );
    const finalized = cliFinalize(run, fake.bin);
    expect(finalized.stderr).toBe("");
    expect(
      JSON.parse(finalized.stdout).receipt.remoteReconciliation.result
    ).toBe("unchanged");
  });
});

const DAY = 24 * 60 * 60 * 1000;
// Heads this clone never had: pushed from another clone, then deleted.
const ELSEWHERE = {
  moved: "e".repeat(40),
  sub: "5".repeat(40),
  topic: "c".repeat(40),
};

const occurrences = (text: string | undefined, part: string): number =>
  (text ?? "").split(part).length - 1;

/** The F1 fixture: topic deleted while !15 from sub targets it. */
const targetRun = (
  requests: (topic: string) => Record<string, unknown>[],
  topic = ELSEWHERE.topic
) =>
  shipRun({
    extra: () => [
      branchRow("gone/topic", topic),
      branchRow("sub", ELSEWHERE.sub),
    ],
    extraRequests: () => [
      ...requests(topic),
      mergeRequestRow(15, "sub", "opened", ELSEWHERE.sub, "gone/topic"),
    ],
  });

describe("30. last heads and pins in the report (R2-2, R3-1)", () => {
  test("30a. a pinned last head names the live pin and its expiry under the policy", async () => {
    const run = await shipRun({
      extra: (root) => [
        branchRow("gone/feature", danglingCommit(root, "feature")),
      ],
      policy: { archiveRetention: { days: 3 } },
    });
    const finalized = finalize(run, supplied(run.pages(run.finalState())));
    const [item] = finalized.receipt.remoteBranches?.deletedExternally ?? [];
    const pinnedAt = Number(item?.pinRef?.split("/").at(-1));
    expect(item?.pinExpiresAt).toBe(new Date(pinnedAt + 3 * DAY).toISOString());
    expect(item?.note).toContain(
      `is pinned at ${item?.pinRef} until ${item?.pinExpiresAt}.`
    );
  });

  test("30b. a source dependent not in this clone: one likely route, checked against its exact head", async () => {
    const run = await shipRun({
      extra: () => [branchRow("gone/topic", ELSEWHERE.topic)],
      extraRequests: () => [
        mergeRequestRow(12, "gone/topic", "opened", ELSEWHERE.topic),
      ],
    });
    const finalized = finalize(run, supplied(run.pages(run.finalState())));
    expect(pinRefs(run.root)).toEqual([]);
    const [item] =
      finalized.receipt.remoteBranches?.deletedWithOpenProposal ?? [];
    expect(item?.pinRef).toBeNull();
    expect(item).not.toHaveProperty("pinExpiresAt");
    expect(item?.note).toContain(
      `Its last head this run observed, ${ELSEWHERE.topic}, is not in this clone, so nothing pins it.`
    );
    expect(item?.note).toContain(
      `Merge request !12 from this branch was open at ${ELSEWHERE.topic} when this run last read it, so GitLab likely still has that head at refs/merge-requests/12/head. Fetch that ref, and restore the branch only if the fetched commit is exactly ${ELSEWHERE.topic}.`
    );
    expect(item?.note).toContain(
      "To let !12 merge, restore the branch at that head, or close !12."
    );
    expect(occurrences(item?.note, "refs/merge-requests/12/head")).toBe(1);
  });

  test.each([["merged"], ["closed"]] as const)(
    "30b. a target dependent whose own MR was %s at the head: a possible route of unknown availability, even long after",
    async (state) => {
      const noteFor = async (mergedAt: string | null) => {
        const run = await targetRun((topic) => [
          {
            ...mergeRequestRow(1, "gone/topic", state, topic),
            merged_at: mergedAt,
          },
        ]);
        const calls: string[] = [];
        const pages = fetchGitLabRemoteInventory(
          {
            confirmAbsent: run.openingNames,
            output: "unused.json",
            project: "group/project",
            targetBranch: "main",
          },
          fakeGet(run.finalState(), calls)
        );
        // Finalize never asks for the merge request head ref.
        expect(
          calls.filter((endpoint) => endpoint.includes("merge_requests/"))
        ).toEqual([]);
        const finalized = finalize(run, supplied(pages));
        const [item] =
          finalized.receipt.remoteBranches?.deletedWithOpenProposal ?? [];
        expect(item?.note).toContain(
          `Merge request !1 from this branch was ${state} at ${ELSEWHERE.topic} when this run last read it. GitLab deletes a merge request's head ref 14 days after it merges or closes, and this run did not check whether refs/merge-requests/1/head still exists. If it does, fetch it, and restore the branch only if the fetched commit is exactly ${ELSEWHERE.topic}; otherwise fetch ${ELSEWHERE.topic} from a clone that has it if the work is still needed.`
        );
        expect(item?.note).not.toContain("refs/merge-requests/15/head");
        expect(item?.note).not.toMatch(KEPT_REF_PROMISE);
        return item?.note ?? "";
      };
      const recent = await noteFor(null);
      // The expired-ref case: GitLab would no longer have the ref.
      const expired = await noteFor(
        new Date(Date.now() - 30 * DAY).toISOString()
      );
      // Word for word the same, because the receipt records no merge time.
      expect(expired).toBe(recent);
    }
  );

  test("30b. a changed head names no route for the old head; the source recovery checks the new one", async () => {
    const run = await shipRun({
      extra: () => [branchRow("gone/topic", ELSEWHERE.topic)],
      extraRequests: () => [
        mergeRequestRow(1, "gone/topic", "opened", ELSEWHERE.topic),
      ],
    });
    const state = run.finalState({
      mergeRequests: [
        mergeRequestRow(96, "release/1", "merged", run.releaseHead),
        mergeRequestRow(1, "gone/topic", "opened", ELSEWHERE.moved),
      ],
    });
    const finalized = finalize(run, supplied(run.pages(state)));
    const [item] =
      finalized.receipt.remoteBranches?.deletedWithOpenProposal ?? [];
    expect(item?.note).toContain(
      "No merge request from this branch was at that head when this run last read it; fetch it from a clone that has it if the work is still needed."
    );
    expect(item?.note).toContain(
      `To let !1 merge, restore the branch at its head ${ELSEWHERE.moved}. !1 was open at ${ELSEWHERE.moved} when this run last read it, so GitLab likely still has that head at refs/merge-requests/1/head. Fetch that ref, and restore the branch only if the fetched commit is exactly ${ELSEWHERE.moved}. Or close !1.`
    );
    expect(item?.note).not.toContain(`exactly ${ELSEWHERE.topic}`);
    // A variant: !1 merges at the new head, and !15 targets the branch.
    const merged = await targetRun((topic) => [
      mergeRequestRow(1, "gone/topic", "opened", topic),
    ]);
    const mergedState = merged.finalState({
      mergeRequests: [
        mergeRequestRow(96, "release/1", "merged", merged.releaseHead),
        mergeRequestRow(1, "gone/topic", "merged", ELSEWHERE.moved),
        mergeRequestRow(15, "sub", "opened", ELSEWHERE.sub, "gone/topic"),
      ],
    });
    const variant = finalize(merged, supplied(merged.pages(mergedState)));
    const [other] =
      variant.receipt.remoteBranches?.deletedWithOpenProposal ?? [];
    expect(other?.note).not.toContain("refs/merge-requests/1/head");
  });

  test("30b. lastHeadRoutes takes only final observations at exactly the head, open first", () => {
    const head = "1".repeat(40);
    expect(
      lastHeadRoutes(
        [
          { headRevision: head, objectId: "9", state: "merged" },
          {
            headRevision: head,
            objectId: "12",
            observedInitially: false,
            state: "open",
          },
          { headRevision: head, objectId: "3", state: "open" },
          {
            headRevision: head,
            objectId: "4",
            observedFinally: false,
            state: "open",
          },
          { headRevision: "2".repeat(40), objectId: "5", state: "open" },
          { headRevision: head, objectId: "2", state: "closed" },
        ],
        head
      ).map((route) => route.objectId)
    ).toEqual(["3", "12", "2", "9"]);
  });

  test("30b. a branchless MR with no head names no ref", async () => {
    const run = await shipRun({
      extraRequests: () => [mergeRequestRow(21, "feature/x", "opened", null)],
    });
    const finalized = finalize(run, supplied(run.pages(run.finalState())));
    const [item] = finalized.receipt.remoteBranches?.branchlessProposals ?? [];
    expect(item?.note).toBe(
      "Merge request !21 is open, but its source branch feature/x no longer exists. GitLab records no head for it, so close it, or restore the branch from a clone that has its work."
    );
  });

  test("30c/30e. a pin removed after recording is never claimed, for a branch deleted outside the run", async () => {
    const run = await shipRun({
      extra: (root) => [
        branchRow("gone/feature", danglingCommit(root, "feature")),
      ],
    });
    const deleted = run.pages(run.finalState());
    reconcileRemoteBranchesFromPages(
      run.root,
      run.runId,
      "controller",
      supplied(deleted) as Extract<FinalRemoteInventory, { kind: "pages" }>
    );
    const [pin] = pinRefs(run.root);
    git(run.root, ["update-ref", "-d", pin?.split(" ")[0] ?? ""]);
    const finalized = finalize(run, { because: "opted-out", kind: "skipped" });
    const [item] = finalized.receipt.remoteBranches?.deletedExternally ?? [];
    expect(item?.pinRef).toBeNull();
    expect(item).not.toHaveProperty("pinExpiresAt");
    expect(item?.note).toContain(
      "is in this clone, but nothing pins it, so Git may remove it"
    );
  });

  test("30d. a pin listing that fails keeps the item, unchecked, with an error", async () => {
    let topicHead = "";
    const run = await shipRun({
      extra: (root) => {
        topicHead = danglingCommit(root, "topic");
        return [branchRow("gone/topic", topicHead)];
      },
      extraRequests: () => [
        mergeRequestRow(12, "gone/topic", "opened", topicHead),
      ],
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
    const library = (name: string) =>
      JSON.stringify(
        fileURLToPath(
          new URL(
            `../../../skills/simple-changes/scripts/lib/${name}`,
            import.meta.url
          )
        )
      );
    const { reply } = runWithFakeGit(
      {
        body: `import { captureInventory } from ${library("inventory.ts")};
import { readLoopLease } from ${library("loop-lease.ts")};
import { recordedOpenProposalTargets, recordedOrphanedProposals } from ${library("loop-lease-remote.ts")};
import { remoteBranchCleanupReport } from ${library("remote-branch-prune.ts")};
const lease = readLoopLease(${JSON.stringify(run.root)});
const report = remoteBranchCleanupReport({
  claims: [],
  inventory: captureInventory(${JSON.stringify(run.root)}, { skipWorktreeStatus: true }),
  openTargets: recordedOpenProposalTargets(lease),
  orphaned: recordedOrphanedProposals(lease),
  receipt: lease.remoteBranchReconciliation,
  runId: lease.runId,
});
console.log(JSON.stringify(report));
`,
        failFlag: `refs/simple-changes/external/${run.runId}/${topicHead}/`,
        flag: "",
        lost: 0,
      },
      (cleanup) => cleanups.push(cleanup)
    );
    const report = reply as ReturnType<typeof remoteBranchCleanupReport>;
    const [item] = report.deletedWithOpenProposal ?? [];
    expect(item?.pinRef).toBeNull();
    expect(item?.note).toContain(
      `Whether a pin keeps its last head, ${topicHead}, could not be checked.`
    );
    expect(report.errors.join("\n")).toContain(
      "Whether a pin keeps the last head of gone/topic could not be checked"
    );
  });
});

describe("F1 and older receipts", () => {
  const tamperedReceipt = async () => {
    const run = await targetRun((head) => [
      mergeRequestRow(1, "gone/topic", "merged", head),
    ]);
    const built = buildRemoteInventory(run.pages(run.finalState()), {
      opening: readLoopLease(run.root)?.openingRemoteInventory,
    });
    // As 0.33.0 built it: deleted-merged, its MR merged at its exact head.
    const receipt = structuredClone(built.receipt);
    const topic = receipt.branches.find(
      (branch) => branch.name === "gone/topic"
    );
    if (topic) {
      Reflect.deleteProperty(topic, "externalDeletion");
      Reflect.deleteProperty(topic, "orphanedProposals");
      topic.classification = "merged-obsolete";
      topic.disposition = "deleted-merged";
      topic.obsoleteProof = "merged-proposal-head";
    }
    return { receipt, run };
  };

  test("15. the validator refuses a proven deletion that a recorded open target names", async () => {
    const { receipt } = await tamperedReceipt();
    const split = splitRemoteBranchReconciliationInput(receipt);
    expect(() =>
      validateRemoteBranchReconciliation(split.receipt, [], [], [], {
        openProposalTargets: split.openProposalTargets,
      })
    ).toThrow(
      "an open merge request targets this deleted branch, so its deletion cannot be recorded as proven"
    );
    // Without the targets, the shape alone is what 0.33.0 accepted.
    expect(() =>
      validateRemoteBranchReconciliation(split.receipt)
    ).not.toThrow();
  });

  test("15. the report on such a receipt is pending with an error, and unknown targets with any deletion are pending", async () => {
    const { receipt, run } = await tamperedReceipt();
    const split = splitRemoteBranchReconciliationInput(receipt);
    const valid = validateRemoteBranchReconciliation(split.receipt);
    const inventory = captureInventory(run.root, { skipWorktreeStatus: true });
    const report = remoteBranchCleanupReport({
      claims: [],
      inventory,
      openTargets: split.openProposalTargets,
      receipt: valid,
      runId: run.runId,
    });
    expect(report.deletedWithOpenProposal?.map((item) => item.name)).toEqual([
      "gone/topic",
    ]);
    expect(report.errors.join("\n")).toContain(
      "is recorded as proven deleted, but open merge request !15 targets it"
    );
    const unknown = remoteBranchCleanupReport({
      claims: [],
      inventory,
      openTargets: null,
      receipt: valid,
      runId: run.runId,
    });
    expect(unknown.errors).toContain(
      "Open merge request targets were not recorded, so no deleted branch can be confirmed free of an open merge request into it."
    );
  });
});

describe("28. sameReconciliation", () => {
  test("ignores digests and times, and notices a relation, an open target, or a disposition", async () => {
    const run = await targetRun((topic) => [
      mergeRequestRow(1, "gone/topic", "merged", topic),
    ]);
    const opening = readLoopLease(run.root)?.openingRemoteInventory;
    const validated = (pages: RemoteInventoryPages) => {
      const { receipt: input } = buildRemoteInventory(pages, { opening });
      const split = splitRemoteBranchReconciliationInput(input);
      return {
        receipt: validateRemoteBranchReconciliation(
          split.receipt,
          split.ancestryProofs,
          split.supersessions,
          split.externalDeletions,
          {
            openProposalTargets: split.openProposalTargets,
            orphanedProposals: split.orphanedProposals,
          }
        ),
        split,
      };
    };
    const asRecorded = (built: ReturnType<typeof validated>) => ({
      evidence: {
        ancestryProofs: built.split.ancestryProofs,
        externalDeletions: built.split.externalDeletions,
        openProposalTargets: built.split.openProposalTargets,
        orphanedProposals: built.split.orphanedProposals,
        supersessions: built.split.supersessions,
      },
      receipt: built.receipt,
    });
    const first = validated(run.pages(run.finalState()));
    sleepSync(5);
    // Another read: new page digests, absence digests, and times.
    const again = validated(
      run.pages({
        ...run.finalState(),
        project: { description: "edited", id: 7 },
      })
    );
    expect(again.receipt.observedAt).not.toBe(first.receipt.observedAt);
    expect(sameReconciliation(asRecorded(first), again)).toBe(true);
    // Another relation: !15 now comes from a fork.
    const fork = validated(
      run.pages(
        run.finalState({
          mergeRequests: [
            mergeRequestRow(96, "release/1", "merged", run.releaseHead),
            mergeRequestRow(1, "gone/topic", "merged", ELSEWHERE.topic),
            mergeRequestRow(15, "sub", "opened", ELSEWHERE.sub, "gone/topic"),
            mergeRequestRow(16, "fix", "opened", null, "sub", 99),
          ],
        })
      )
    );
    expect(sameReconciliation(asRecorded(first), fork)).toBe(false);
    // Another disposition: the open MR into it closed, so the merge proves it.
    const closed = validated(
      run.pages(
        run.finalState({
          mergeRequests: [
            mergeRequestRow(96, "release/1", "merged", run.releaseHead),
            mergeRequestRow(1, "gone/topic", "merged", ELSEWHERE.topic),
            mergeRequestRow(15, "sub", "closed", ELSEWHERE.sub, "gone/topic"),
          ],
        })
      )
    );
    expect(sameReconciliation(asRecorded(first), closed)).toBe(false);
  });
});

describe("29. a raw row that cannot be read refuses at finalize", () => {
  test("29a/29b. an open MR without source_project_id: one read, nothing recorded, and a current receipt is kept", async () => {
    const run = await shipRun();
    const bad = {
      ...mergeRequestRow(2, "release/1", "opened", run.releaseHead),
    };
    bad.source_project_id = undefined;
    const state = run.finalState({
      mergeRequests: [
        mergeRequestRow(96, "release/1", "merged", run.releaseHead),
        bad,
      ],
    });
    const fake = installFakeGlab(run.base, state);
    const relinquished = cliFinalize(run, fake.bin);
    expect(relinquished.exitCode).toBe(5);
    expect(relinquished.stderr).toContain("without `source_project_id`");
    expect(
      fake.calls().filter((call) => PROJECT_READ.test(call.args.at(-1) ?? ""))
    ).toHaveLength(1);
    const record = finalizationRecord(run.root, run.runId).value;
    expect(record.receipt.nextStep?.kind).toBe(
      "remote-reconciliation-unreadable"
    );
    expect(record.lease.remoteBranchReconciliation).toBeUndefined();
    // With a current receipt the same refusal keeps it, and cleanup stays pending.
    const current = await shipRun();
    recordRemoteBranchReconciliation(
      current.root,
      current.runId,
      "controller",
      buildRemoteInventory(current.pages(current.finalState()), {
        opening: readLoopLease(current.root)?.openingRemoteInventory,
      }).receipt
    );
    fake.update({
      ...current.finalState(),
      mergeRequests: state.mergeRequests,
    });
    const kept = cliFinalize(current, fake.bin);
    expect(kept.exitCode).toBe(0);
    const keptReceipt = JSON.parse(kept.stdout).receipt;
    expect(keptReceipt.remoteReconciliation.result).toBe("kept-after-failure");
    expect(keptReceipt.cleanupStatus).toBe("pending");
  });
});

describe("13. a shallow clone", () => {
  test("records a plain receipt with report errors", async () => {
    const run = await shipRun();
    // Git reads a shallow boundary from this file.
    writeFileSync(
      join(commonDirectory(run.root), "shallow"),
      `${git(run.root, ["rev-parse", "main~1"])}\n`
    );
    const finalized = finalize(run, supplied(run.pages(run.finalState())));
    expect(finalized.receipt.remoteReconciliation?.result).toBe("recorded");
    expect(finalized.outcome).toBe("completed");
    expect(finalized.receipt.remoteBranches?.errors.join("\n")).toContain(
      "git fetch --unshallow"
    );
    expect(finalized.receipt.cleanupStatus).toBe("pending");
  });

  test("refuses a carried target-contains-head proof Git cannot prove", async () => {
    const run = await docsRun();
    // release/1 survives, so docs/old's carried proof is the only deletion
    // Git must prove.
    const release = branchRow("release/1", run.releaseHead);
    const deleted = run.finalState({
      branches: [branchRow("main", run.target, true), release],
    });
    reconcileRemoteBranchesFromPages(
      run.root,
      run.runId,
      "controller",
      supplied(run.pages(deleted), DECISIONS) as Extract<
        FinalRemoteInventory,
        { kind: "pages" }
      >
    );
    const next = await advanceTarget(run);
    // The new target is a shallow boundary: its history is hidden.
    writeFileSync(join(commonDirectory(run.root), "shallow"), `${next}\n`);
    const finalized = finalize(
      run,
      supplied(
        run.pages({
          ...deleted,
          branches: [branchRow("main", next, true), release],
        })
      )
    );
    expect(finalized.receipt.remoteReconciliation?.failure?.kind).toBe(
      "record-refused"
    );
    expect(finalized.receipt.remoteReconciliation?.failure?.detail).toContain(
      "cannot be verified in a shallow clone"
    );
    expect(finalized.outcome).toBe("relinquished");
  });
});
