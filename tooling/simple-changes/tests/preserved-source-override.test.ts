import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import { sha256Json } from "../../../skills/simple-changes/scripts/lib/hash.ts";
import {
  captureInventory,
  compareSnapshots,
} from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  endLoop,
  finalizeLoop,
  loopLeasePath,
  loopReplanStatus,
  readLoopLease,
  recordShipmentOutcome,
  recordShipmentScope,
  replanLoop,
  startLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { buildPreviewPlan } from "../../../skills/simple-changes/scripts/lib/planner.ts";
import {
  type PreservedSourceOverrideContext,
  preservedSourceOverrideFailure,
  splitShipmentOutcomeInput,
} from "../../../skills/simple-changes/scripts/lib/preserved-source-override.ts";
import { validateSchema } from "../../../skills/simple-changes/scripts/lib/schema.ts";
import type {
  ChangePlan,
  LoopLease,
  LoopOpeningWorktree,
  LoopWorktreeLease,
  PreservedSourceOverrideReceipt,
  PreservedSourceOverrideRecord,
  ShipmentOutcomeInput,
  ShipmentOutcomeReceipt,
  WorktreeClaim,
  WorktreeInventory,
} from "../../../skills/simple-changes/scripts/lib/types.ts";
import {
  claimWorktree,
  readWorktreeCoordination,
  withWorktreeCoordinationLock,
} from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";
import { type FakeGitLoss, runWithFakeGit } from "./fake-git.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

// Ported from the Thoronath fork, where this override closed a real shipment.

const SOURCE = "/tmp/fork-author-checkout";
const SOURCE_BRANCH = "codex/messages-layout";
const SOURCE_HEAD = "1".repeat(40);
const TARGET_HEAD = "2".repeat(40);
const SOURCE_DIGEST = "3".repeat(64);
const SOURCE_ENTRY = `100644:blob:${"4".repeat(40)}`;
const TARGET_ENTRY = `100644:blob:${"5".repeat(40)}`;
const PATH = "src/features/messages/messaging-screen.tsx";
const FROZEN_ERROR = /frozen/;
const CLAIM_ERROR = /active author claim/;
const TARGET_ERROR = /target entry changed/;
const PROCESS_ERROR = /process evidence/;
const APPROVAL_ERROR = /manual user approval/;
const PATH_ERROR = /cover every scoped/;
const DIRTY_ERROR = /dirty, claimed/;
const COORDINATION_BUSY = /Worktree coordination state is busy/;

const context = (): PreservedSourceOverrideContext => {
  const current: WorktreeInventory = {
    bare: false,
    branch: SOURCE_BRANCH,
    changeDigest: SOURCE_DIGEST,
    changes: [
      {
        conflicted: false,
        indexStatus: " ",
        originalPath: null,
        path: PATH,
        symlink: false,
        untracked: false,
        worktreePath: SOURCE,
        worktreeStatus: "M",
      },
    ],
    detached: false,
    headSha: SOURCE_HEAD,
    isCurrent: false,
    isPrimary: false,
    locked: false,
    path: SOURCE,
    prunable: false,
  };
  const registered: LoopWorktreeLease = {
    agentId: "author",
    baselineChangeDigest: SOURCE_DIGEST,
    baselineHeadSha: SOURCE_HEAD,
    branch: current.branch,
    claimId: "claim-1",
    createdByRun: false,
    mutationAllowed: true,
    path: SOURCE,
    role: "concurrent-author",
  };
  const opening: LoopOpeningWorktree = {
    branch: current.branch,
    changeDigest: SOURCE_DIGEST,
    headSha: SOURCE_HEAD,
    path: SOURCE,
  };
  const claim: WorktreeClaim = {
    branch: current.branch,
    changeDigest: SOURCE_DIGEST,
    claimId: "claim-1",
    commonGitDirectory: "/tmp/fork-repository.git",
    createdAt: "2026-10-03T00:00:00.000Z",
    headSha: SOURCE_HEAD,
    owner: { adapter: "codex", agentId: "author", ownerRef: null },
    path: SOURCE,
    repositoryId: "fork-repository",
    schemaVersion: 1,
    state: "active",
    updatedAt: "2026-10-03T00:00:00.000Z",
  };
  const override: PreservedSourceOverrideReceipt = {
    approvalReason: "Preserve the reviewed dirty messaging checkout",
    approvalReference: "codex-thread:user-message-123",
    approvedAt: "2026-10-03T00:15:00.000Z",
    approvedBy: "repository-owner",
    claimId: "claim-1",
    decision: "semantically-equivalent",
    paths: [
      { path: PATH, sourceEntry: SOURCE_ENTRY, targetEntry: TARGET_ENTRY },
    ],
    reviewedAt: "2026-10-03T00:00:00.000Z",
    reviewerAgentId: "independent-reviewer",
    reviewReference: "https://forge.invalid/reviews/123",
    runId: "run-reviewed-source",
    sourceBranch: SOURCE_BRANCH,
    sourceChangeDigest: SOURCE_DIGEST,
    sourceHeadRevision: SOURCE_HEAD,
    sourceWorktree: SOURCE,
    targetRevision: TARGET_HEAD,
    unitId: "messaging",
  };
  return {
    claim,
    controllerAgentId: "controller",
    current,
    disposition: "target-equivalent",
    finalPaths: [{ entry: TARGET_ENTRY, path: PATH }],
    opening,
    openingEntries: new Map([[PATH, SOURCE_ENTRY]]),
    originalPaths: [],
    override,
    registered,
    runId: "run-reviewed-source",
    scopePaths: [PATH],
    sourceEntry: () => SOURCE_ENTRY,
    sourceWorktree: SOURCE,
    targetEntry: () => TARGET_ENTRY,
    targetRevision: TARGET_HEAD,
    unitId: "messaging",
  };
};

const RECORDED_AT = "2026-10-03T00:30:00.000Z";
const failure = (
  snapshot: PreservedSourceOverrideContext,
  recordedAt = RECORDED_AT
) => preservedSourceOverrideFailure(snapshot, recordedAt);

test("accepts a freshly approved preserved dirty source with exact target bytes", () => {
  expect(failure(context())).toBeNull();
});

test("keeps a frozen source valid when only its claim snapshot is stale", () => {
  const snapshot = context();
  if (snapshot.claim) {
    snapshot.claim.headSha = "8".repeat(40);
    snapshot.claim.changeDigest = "9".repeat(64);
  }
  expect(failure(snapshot)).toBeNull();
});

test("splits the structured manual override out of the shipment receipt", () => {
  const snapshot = context();
  if (!snapshot.override) {
    throw new Error("Fixture override missing");
  }
  const unit = {
    disposition: "target-equivalent" as const,
    evidence: ["Independent review compared source and target behavior"],
    finalPaths: [{ entry: TARGET_ENTRY, path: PATH }],
    originalPaths: [],
    summary: "Reviewed equivalent target result",
    unitId: "messaging",
  };
  const input: ShipmentOutcomeInput = {
    additionalPaths: [],
    runId: "run-reviewed-source",
    schemaVersion: 1,
    targetRevision: TARGET_HEAD,
    units: [{ ...unit, preservedSourceOverride: snapshot.override }],
  };
  const split = splitShipmentOutcomeInput(structuredClone(input));
  // The lease keeps the original receipt shape that older clients validate.
  expect(split.receipt).toEqual({ ...input, units: [unit] });
  expect(
    validateSchema<ShipmentOutcomeReceipt>("shipment-outcome", split.receipt)
  ).toEqual(split.receipt);
  expect(split.overrides).toEqual([snapshot.override]);
  expect(() =>
    validateSchema("shipment-outcome", structuredClone(input))
  ).toThrow();

  const invalid = structuredClone(input);
  const [invalidUnit] = invalid.units;
  if (invalidUnit?.preservedSourceOverride) {
    invalidUnit.preservedSourceOverride.sourceChangeDigest = "invalid";
  }
  expect(() => splitShipmentOutcomeInput(invalid)).toThrow();

  const misplaced = structuredClone(input);
  const [misplacedUnit] = misplaced.units;
  if (misplacedUnit?.preservedSourceOverride) {
    misplacedUnit.preservedSourceOverride.unitId = "other-unit";
  }
  expect(() => splitShipmentOutcomeInput(misplaced)).toThrow(
    "must be an object naming that unit"
  );
});

test("rejects source, claim, and target drift after approval", () => {
  const sourceDrift = context();
  if (sourceDrift.current) {
    sourceDrift.current.changeDigest = "6".repeat(64);
  }
  expect(failure(sourceDrift) ?? "").toMatch(FROZEN_ERROR);

  const claimDrift = context();
  if (claimDrift.claim) {
    claimDrift.claim.state = "released";
  }
  expect(failure(claimDrift) ?? "").toMatch(CLAIM_ERROR);

  const targetDrift = context();
  targetDrift.targetEntry = () => `100644:blob:${"7".repeat(40)}`;
  expect(failure(targetDrift) ?? "").toMatch(TARGET_ERROR);

  const bytesDrift = context();
  bytesDrift.sourceEntry = () => `100644:blob:${"7".repeat(40)}`;
  expect(failure(bytesDrift) ?? "").toMatch(TARGET_ERROR);
});

test("rejects invalid process evidence, missing paths, and an unpreserved source", () => {
  const selfReview = context();
  if (selfReview.override) {
    selfReview.override.reviewerAgentId = "author";
  }
  expect(failure(selfReview) ?? "").toMatch(PROCESS_ERROR);

  const paddedReviewer = context();
  if (paddedReviewer.override) {
    paddedReviewer.override.reviewerAgentId = " author ";
  }
  expect(failure(paddedReviewer) ?? "").toMatch(PROCESS_ERROR);

  const missingPath = context();
  if (missingPath.override) {
    missingPath.override.paths = [];
  }
  expect(failure(missingPath) ?? "").toMatch(PATH_ERROR);

  const unpreserved = context();
  if (unpreserved.current) {
    unpreserved.current.changes = [];
  }
  expect(failure(unpreserved) ?? "").toMatch(DIRTY_ERROR);
});

test("rejects missing, stale, premature, or mismatched manual approval", () => {
  const missing = context();
  missing.override = undefined;
  expect(failure(missing) ?? "").toMatch(APPROVAL_ERROR);

  const paddedApprover = context();
  if (paddedApprover.override) {
    paddedApprover.override.approvedBy = "controller ";
  }
  expect(failure(paddedApprover) ?? "").toMatch(APPROVAL_ERROR);

  const stale = context();
  if (stale.override) {
    stale.override.approvedAt = "2026-10-02T23:00:00.000Z";
  }
  expect(failure(stale) ?? "").toMatch(APPROVAL_ERROR);

  const premature = context();
  if (premature.override) {
    premature.override.approvedAt = "2026-10-02T23:59:59.000Z";
  }
  expect(failure(premature) ?? "").toMatch(APPROVAL_ERROR);

  const target = context();
  if (target.override) {
    target.override.targetRevision = "6".repeat(40);
  }
  expect(failure(target) ?? "").toMatch(PROCESS_ERROR);

  const unit = context();
  if (unit.override) {
    unit.override.unitId = "other-unit";
  }
  expect(failure(unit) ?? "").toMatch(PROCESS_ERROR);
});

describe("loop record-outcome with a preserved-source override", () => {
  setDefaultTimeout(60_000);
  const repositories: TestRepository[] = [];
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.reverse()) {
      cleanup();
    }
    cleanups.length = 0;
    for (const fixture of repositories) {
      fixture.cleanup();
    }
    repositories.length = 0;
  });

  // `staged` stages the source's change, with Git ignoring files' own modes.
  // `options.source` adds to the source before the run starts, and
  // `options.start` starts it.
  const equivalentFixture = (
    staged = false,
    options: {
      source?: (author: string) => void;
      start?: (root: string) => LoopLease;
    } = {}
  ) => {
    const fixture = createTestRepository();
    repositories.push(fixture);
    const author = join(fixture.base, "author");
    git(fixture.root, ["worktree", "add", "-b", "author-feature", author]);
    writeFixture(author, "feature.ts", "export const value = 1;\n");
    if (staged) {
      git(fixture.root, ["config", "core.fileMode", "false"]);
      git(author, ["add", "feature.ts"]);
    }
    options.source?.(author);
    claimWorktree(author, "author", author, "codex");
    const lease = (
      options.start ?? ((root: string) => startLoop(root, "controller", "ship"))
    )(fixture.root);
    const opening = captureInventory(fixture.root);
    const preview = buildPreviewPlan(
      opening,
      opening,
      compareSnapshots(opening, opening)
    );
    const plan: ChangePlan = {
      ...preview,
      units: preview.units
        .filter((planned) => planned.sourceWorktree === author)
        .map((planned) => ({
          ...planned,
          operations: ["commit"],
          requiredAuthority: ["local-write"],
        })),
    };
    const [unit] = plan.units;
    if (!unit) {
      throw new Error("Expected the author's unit");
    }
    recordShipmentScope(fixture.root, lease.runId, "controller", plan);
    // The reviewed integration is equivalent but not byte-identical.
    writeFixture(
      fixture.root,
      "feature.ts",
      "// Reviewed form.\nexport const value = 1;\n"
    );
    git(fixture.root, ["add", "feature.ts"]);
    git(fixture.root, ["commit", "-m", "Reviewed feature"]);
    const target = git(fixture.root, ["rev-parse", "HEAD"]);
    const targetEntry = `100644:blob:${git(fixture.root, ["rev-parse", `${target}:feature.ts`])}`;
    const stored = readLoopLease(fixture.root);
    const registered = stored?.worktrees.find((item) => item.path === author);
    const sourceEntry =
      stored?.shipmentScope?.openingChanges.find(
        (change) =>
          change.worktreePath === author && change.path === "feature.ts"
      )?.sourceEntry ?? null;
    const source = captureInventory(fixture.root).worktrees.find(
      (item) => item.path === author
    );
    if (!(registered?.claimId && source?.headSha && source.branch)) {
      throw new Error("Expected a claimed author registration");
    }
    const now = Date.now();
    const override: PreservedSourceOverrideReceipt = {
      approvalReason: "Keep the author's checkout; its reviewed form shipped.",
      approvalReference: "chat:message-1",
      approvedAt: new Date(now - 1000).toISOString(),
      approvedBy: "repository-owner",
      claimId: registered.claimId,
      decision: "semantically-equivalent",
      paths: [{ path: "feature.ts", sourceEntry, targetEntry }],
      reviewedAt: new Date(now - 2000).toISOString(),
      reviewerAgentId: "independent-reviewer",
      reviewReference: "review:feature-equivalence",
      runId: lease.runId,
      sourceBranch: source.branch,
      sourceChangeDigest: source.changeDigest,
      sourceHeadRevision: source.headSha,
      sourceWorktree: author,
      targetRevision: target,
      unitId: unit.id,
    };
    const outcome = (withOverride: boolean): ShipmentOutcomeInput => ({
      additionalPaths: [],
      runId: lease.runId,
      schemaVersion: 1,
      targetRevision: target,
      units: [
        {
          disposition: "target-equivalent",
          evidence: ["Independent review found the target form equivalent."],
          finalPaths: [{ entry: targetEntry, path: "feature.ts" }],
          originalPaths: [],
          ...(withOverride ? { preservedSourceOverride: override } : {}),
          summary: "Reviewed equivalent target result",
          unitId: unit.id,
        },
      ],
    });
    const approval = {
      approvalReference: override.approvalReference,
      approvedBy: override.approvedBy,
    };
    const sidecarPath = join(
      captureInventory(fixture.root).repository.commonGitDirectory,
      "simple-changes",
      "preserved-source-override",
      `${lease.runId}.json`
    );
    return { ...fixture, approval, author, lease, outcome, sidecarPath };
  };

  test("refuses approval flags that are missing, mismatched, or without an override", () => {
    const fixture = equivalentFixture();
    const { lease } = fixture;
    expect(() =>
      recordShipmentOutcome(
        fixture.root,
        lease.runId,
        "controller",
        fixture.outcome(true)
      )
    ).toThrow("manual preserved-source approver");
    expect(() =>
      recordShipmentOutcome(
        fixture.root,
        lease.runId,
        "controller",
        fixture.outcome(true),
        { ...fixture.approval, approvalReference: "chat:other-message" }
      )
    ).toThrow("must match every exact outcome override");
    expect(() =>
      recordShipmentOutcome(
        fixture.root,
        lease.runId,
        "controller",
        fixture.outcome(false),
        fixture.approval
      )
    ).toThrow("require a preserved-source override");
    expect(readLoopLease(fixture.root)?.shipmentOutcome).toBeUndefined();
  });

  test("without an override, a different target form is not the source result", () => {
    const fixture = equivalentFixture();
    expect(() =>
      recordShipmentOutcome(
        fixture.root,
        fixture.lease.runId,
        "controller",
        fixture.outcome(false)
      )
    ).toThrow("does not match its exact opening source result");
  });

  test("records the approved override and closes with the author checkout preserved", () => {
    const fixture = equivalentFixture();
    recordShipmentOutcome(
      fixture.root,
      fixture.lease.runId,
      "controller",
      fixture.outcome(true),
      fixture.approval
    );
    const result = finalizeLoop(
      fixture.root,
      fixture.lease.runId,
      "controller",
      "Reviewed equivalent form shipped."
    );
    expect(result.blockers).toEqual([]);
    expect(result.outcome).not.toBe("relinquished");
    expect(readLoopLease(fixture.root)).toBeNull();
    expect(readFileSync(join(fixture.author, "feature.ts"), "utf8")).toBe(
      "export const value = 1;\n"
    );
    expect(
      readWorktreeCoordination(fixture.root).claims.some(
        (claim) => claim.path === fixture.author && claim.state === "active"
      )
    ).toBe(true);
  });

  // The source's change digest, its per-path entries and its status cannot
  // see an index-mode-only change; the identity loop start recorded can.
  test("a staged source unchanged since loop start closes verified, and one whose index mode changed does not", () => {
    const record = (fixture: ReturnType<typeof equivalentFixture>) =>
      recordShipmentOutcome(
        fixture.root,
        fixture.lease.runId,
        "controller",
        fixture.outcome(true),
        fixture.approval
      );
    const unchanged = equivalentFixture(true);
    record(unchanged);
    expect(
      finalizeLoop(
        unchanged.root,
        unchanged.lease.runId,
        "controller",
        "Reviewed equivalent form shipped."
      ).receipt.deliveryStatus
    ).toBe("verified");

    const changed = equivalentFixture(true);
    record(changed);
    git(changed.author, ["update-index", "--chmod=+x", "feature.ts"]);
    const result = finalizeLoop(
      changed.root,
      changed.lease.runId,
      "controller",
      "Index mode changed after approval."
    );
    expect(result.receipt.deliveryStatus).toBe("unverified");
  });

  describe("a source's conflict stages listed cut short", () => {
    // The source also keeps 0-conflict.txt unmerged at stages 1, 2 and 3,
    // which the plan preserves as unsafe. It sorts before every other entry
    // in the source's index, so a listing cut after its second stage still
    // ends with a NUL and parses, whether it names that path or the whole
    // index; the primary's index holds at most two entries, so the same cut
    // leaves its listings whole. Stage 3 then changes, with the file's bytes
    // and the source's change digest kept.
    const CUT: FakeGitLoss = "nul:2";
    const INDEX_LISTING = "--stage -v -z";
    const library = (name: string) =>
      fileURLToPath(
        new URL(
          `../../../skills/simple-changes/scripts/lib/${name}`,
          import.meta.url
        )
      );
    const inCutChild = (body: string, lost: number) =>
      runWithFakeGit(
        { body, flag: INDEX_LISTING, lost, mode: CUT },
        (cleanup) => cleanups.push(cleanup)
      ).reply;
    const stage = (author: string, side: string, at: number) => {
      const written = spawnSync(
        ["git", "-C", author, "hash-object", "-w", "--stdin"],
        { stdin: Buffer.from(`${side}\n`), stdout: "pipe" }
      );
      return `100644 ${written.stdout.toString().trim()} ${at}\t0-conflict.txt\n`;
    };
    const indexInfo = (author: string, entries: string) => {
      const result = spawnSync(
        ["git", "-C", author, "update-index", "--index-info"],
        { stdin: Buffer.from(entries) }
      );
      expect(result.exitCode).toBe(0);
    };
    const conflict = (author: string) => {
      writeFixture(author, "0-conflict.txt", "working\n");
      indexInfo(
        author,
        ["base", "ours", "theirs"]
          .map((side, at) => stage(author, side, at + 1))
          .join("")
      );
    };
    const startCut = (root: string): LoopLease =>
      inCutChild(
        `import { startLoop } from ${JSON.stringify(library("loop-lease.ts"))};
console.log(JSON.stringify(startLoop(${JSON.stringify(root)}, "controller", "ship")));
`,
        40
      ) as LoopLease;
    const finalized = (
      fixture: ReturnType<typeof equivalentFixture>,
      lost: number
    ) =>
      inCutChild(
        `import { finalizeLoop } from ${JSON.stringify(library("loop-lease.ts"))};
const result = finalizeLoop(${JSON.stringify(fixture.root)}, ${JSON.stringify(fixture.lease.runId)}, "controller", "Reviewed equivalent form shipped.");
console.log(JSON.stringify({ deliveryStatus: result.receipt.deliveryStatus, outcome: result.outcome, shipmentStatus: result.receipt.shipmentStatus }));
`,
        lost
      );
    const recorded = (cut: boolean) => {
      const fixture = equivalentFixture(false, {
        source: conflict,
        ...(cut ? { start: startCut } : {}),
      });
      recordShipmentOutcome(
        fixture.root,
        fixture.lease.runId,
        "controller",
        fixture.outcome(true),
        fixture.approval
      );
      return fixture;
    };
    const changeStageThree = (author: string) => {
      const digest = () =>
        captureInventory(author).worktrees.find((item) => item.path === author)
          ?.changeDigest;
      const before = digest();
      indexInfo(author, stage(author, "replaced theirs", 3));
      expect(digest()).toBe(before);
    };

    test("with every listing whole, the unchanged source closes verified (control)", () => {
      expect(finalized(recorded(false), 0)).toEqual({
        deliveryStatus: "verified",
        outcome: "completed",
        shipmentStatus: "closed",
      });
    });

    // The approved outcome still ends the run, as for any source not proven
    // unchanged; only a verified delivery says the source is the result.
    test("a changed stage 3 never verifies delivery, cut at loop start, at finalize, or both", () => {
      for (const phase of ["both", "loop start", "finalize"] as const) {
        const fixture = recorded(phase !== "finalize");
        changeStageThree(fixture.author);

        const reply = finalized(fixture, phase === "loop start" ? 0 : 40);
        expect({ phase, reply }).toEqual({
          phase,
          reply: expect.objectContaining({ deliveryStatus: "unverified" }),
        });
        expect(
          readFileSync(join(fixture.author, "0-conflict.txt"), "utf8")
        ).toBe("working\n");
      }
    });
  });

  test("a source whose baseline a run started without identity evidence never verifies delivery", () => {
    const fixture = equivalentFixture();
    rmSync(
      join(
        fixture.lease.commonGitDirectory,
        "simple-changes",
        "worktree-identity",
        `${fixture.lease.runId}.json`
      ),
      { force: true }
    );
    recordShipmentOutcome(
      fixture.root,
      fixture.lease.runId,
      "controller",
      fixture.outcome(true),
      fixture.approval
    );
    const result = finalizeLoop(
      fixture.root,
      fixture.lease.runId,
      "controller",
      "Reviewed equivalent form shipped."
    );
    expect(result.receipt.deliveryStatus).toBe("unverified");
    expect(readFileSync(join(fixture.author, "feature.ts"), "utf8")).toBe(
      "export const value = 1;\n"
    );
  });

  test("keeps the override beside the lease so older clients can read it", () => {
    const fixture = equivalentFixture();
    recordShipmentOutcome(
      fixture.root,
      fixture.lease.runId,
      "controller",
      fixture.outcome(true),
      fixture.approval
    );
    const lease = readLoopLease(fixture.root) as LoopLease;
    expect(JSON.stringify(lease)).not.toContain("preservedSourceOverride");
    expect(validateSchema<LoopLease>("loop-lease", lease)).toEqual(lease);
    const sidecar = JSON.parse(
      readFileSync(fixture.sidecarPath, "utf8")
    ) as PreservedSourceOverrideRecord;
    expect(sidecar).toMatchObject({
      receiptDigest: lease.shipmentOutcome?.receiptDigest,
      runId: fixture.lease.runId,
      schemaVersion: 1,
    });
    // The recorded digest covers the complete receipt as submitted, overrides
    // included, not only the receipt the lease stores.
    expect(lease.shipmentOutcome?.receiptDigest).toBe(
      sha256Json(fixture.outcome(true))
    );
    expect(lease.shipmentOutcome?.receiptDigest).not.toBe(
      sha256Json(lease.shipmentOutcome?.receipt)
    );
    expect(sidecar.overrides).toEqual(
      fixture
        .outcome(true)
        .units.flatMap((unit) =>
          unit.preservedSourceOverride ? [unit.preservedSourceOverride] : []
        )
    );
  });

  test.each(["missing", "mismatched"])(
    "a %s override sidecar keeps the run open",
    (condition) => {
      const fixture = equivalentFixture();
      recordShipmentOutcome(
        fixture.root,
        fixture.lease.runId,
        "controller",
        fixture.outcome(true),
        fixture.approval
      );
      if (condition === "missing") {
        rmSync(fixture.sidecarPath);
      } else {
        const sidecar = JSON.parse(readFileSync(fixture.sidecarPath, "utf8"));
        sidecar.receiptDigest = "0".repeat(64);
        writeFileSync(fixture.sidecarPath, JSON.stringify(sidecar));
      }
      const result = finalizeLoop(
        fixture.root,
        fixture.lease.runId,
        "controller",
        "Override evidence is gone."
      );
      expect(result.outcome).toBe("relinquished");
      expect(readFileSync(join(fixture.author, "feature.ts"), "utf8")).toBe(
        "export const value = 1;\n"
      );
    }
  );

  const tamper = (
    sidecarPath: string,
    edit: (override: PreservedSourceOverrideReceipt) => void
  ): void => {
    const sidecar = JSON.parse(
      readFileSync(sidecarPath, "utf8")
    ) as PreservedSourceOverrideRecord;
    const [override] = sidecar.overrides;
    if (!override) {
      throw new Error("Fixture override missing");
    }
    edit(override);
    // The sidecar's own digest still names the recorded outcome.
    writeFileSync(sidecarPath, JSON.stringify(sidecar));
  };

  test.each([
    ["approvedBy", "another-owner"],
    ["approvalReference", "chat:message-2"],
    ["approvalReason", "A different reason the user never gave."],
    ["reviewReference", "review:another-review"],
    ["reviewerAgentId", "another-reviewer"],
    ["path entry", `100644:blob:${"7".repeat(40)}`],
  ] as const)(
    "editing the recorded override's %s blocks completion",
    (field, value) => {
      const fixture = equivalentFixture();
      recordShipmentOutcome(
        fixture.root,
        fixture.lease.runId,
        "controller",
        fixture.outcome(true),
        fixture.approval
      );
      tamper(fixture.sidecarPath, (override) => {
        if (field === "path entry") {
          const [path] = override.paths;
          if (path) {
            path.targetEntry = value;
          }
        } else {
          override[field] = value;
        }
      });
      expect(() =>
        endLoop(fixture.root, fixture.lease.runId, "controller")
      ).toThrow("do not match this run's recorded shipment outcome");
      const result = finalizeLoop(
        fixture.root,
        fixture.lease.runId,
        "controller",
        "Override evidence was edited."
      );
      expect(result.outcome).toBe("relinquished");
      expect(result.blockers.join(" ")).toContain(
        "do not match this run's recorded shipment outcome"
      );
    }
  );

  test.each(["intact", "tampered", "missing"])(
    "archive-recorded with the override sidecar %s",
    (condition) => {
      const fixture = equivalentFixture();
      recordShipmentOutcome(
        fixture.root,
        fixture.lease.runId,
        "controller",
        fixture.outcome(true),
        fixture.approval
      );
      // Freeze the scope as a relinquished run that cannot finish would be.
      const leasePath = loopLeasePath(
        captureInventory(fixture.root).repository.commonGitDirectory
      );
      const stored = JSON.parse(readFileSync(leasePath, "utf8")) as LoopLease;
      stored.shipmentScopeFrozenAt = new Date().toISOString();
      writeFileSync(leasePath, JSON.stringify(stored));
      if (condition === "tampered") {
        tamper(fixture.sidecarPath, (override) => {
          override.approvedBy = "another-owner";
        });
      } else if (condition === "missing") {
        rmSync(fixture.sidecarPath);
      }
      const status = loopReplanStatus(fixture.root);
      expect(status.nextCommand).toContain("loop archive-recorded");
      const archive = () =>
        replanLoop(fixture.root, {
          agentId: status.agentId,
          approvedBy: "repository-owner",
          archiveRecordedOutcome: true,
          manifestDigest: status.manifestDigest,
          reason: "The approved equivalent shipment cannot finish.",
          runId: status.runId,
          statusDigest: status.statusDigest,
        });
      if (condition === "intact") {
        expect(archive().outcome).toBe("archived-unfinished");
        expect(readLoopLease(fixture.root)).toBeNull();
        return;
      }
      expect(archive).toThrow("intact historical receipt");
      expect(readLoopLease(fixture.root)?.runId).toBe(fixture.lease.runId);
    }
  );

  test.each(["intact", "tampered", "missing"])(
    "a pending archive-recorded retry re-proves the override sidecar %s",
    (condition) => {
      const fixture = equivalentFixture();
      recordShipmentOutcome(
        fixture.root,
        fixture.lease.runId,
        "controller",
        fixture.outcome(true),
        fixture.approval
      );
      const common = captureInventory(fixture.root).repository
        .commonGitDirectory;
      const leasePath = loopLeasePath(common);
      const stored = JSON.parse(readFileSync(leasePath, "utf8")) as LoopLease;
      stored.shipmentScopeFrozenAt = new Date().toISOString();
      writeFileSync(leasePath, JSON.stringify(stored));
      const status = loopReplanStatus(fixture.root);
      const request = {
        agentId: status.agentId,
        approvedBy: "repository-owner",
        archiveRecordedOutcome: true as const,
        manifestDigest: status.manifestDigest,
        reason: "The approved equivalent shipment cannot finish.",
        runId: status.runId,
        statusDigest: status.statusDigest,
      };
      expect(replanLoop(fixture.root, request).outcome).toBe(
        "archived-unfinished"
      );
      // Simulate a crash after the intent was written but before the rename:
      // the intent stays, and the lease is active again.
      renameSync(
        join(
          common,
          "simple-changes",
          "history",
          fixture.lease.runId,
          `archive-recorded-${sha256Json(request)}`,
          "replan-lease.json"
        ),
        leasePath
      );
      if (condition === "tampered") {
        tamper(fixture.sidecarPath, (override) => {
          override.approvedBy = "another-owner";
        });
      } else if (condition === "missing") {
        rmSync(fixture.sidecarPath);
      }
      if (condition === "intact") {
        expect(replanLoop(fixture.root, request).outcome).toBe(
          "archived-unfinished"
        );
        expect(readLoopLease(fixture.root)).toBeNull();
        return;
      }
      expect(() => replanLoop(fixture.root, request)).toThrow(
        "intact historical receipt"
      );
      expect(readLoopLease(fixture.root)?.runId).toBe(fixture.lease.runId);
    }
  );

  test("a source changed after recording blocks completion", () => {
    const fixture = equivalentFixture();
    recordShipmentOutcome(
      fixture.root,
      fixture.lease.runId,
      "controller",
      fixture.outcome(true),
      fixture.approval
    );
    writeFixture(fixture.author, "feature.ts", "export const value = 2;\n");
    const result = finalizeLoop(
      fixture.root,
      fixture.lease.runId,
      "controller",
      "Source moved after approval."
    );
    expect(result.outcome).toBe("relinquished");
    expect(result.blockers.join(" ")).toContain("changed after recording");
  });

  test("record-outcome and loop end wait for the claim coordination lock", () => {
    const fixture = equivalentFixture();
    const common = captureInventory(fixture.root).repository.commonGitDirectory;
    withWorktreeCoordinationLock(common, "claim transition", () => {
      expect(() =>
        recordShipmentOutcome(
          fixture.root,
          fixture.lease.runId,
          "controller",
          fixture.outcome(true),
          fixture.approval
        )
      ).toThrow(COORDINATION_BUSY);
      expect(() =>
        endLoop(fixture.root, fixture.lease.runId, "controller")
      ).toThrow(COORDINATION_BUSY);
    });
  });
});
