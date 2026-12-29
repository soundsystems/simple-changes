import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  captureInventory,
  compareSnapshots,
} from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  finalizeLoop,
  guardLoopMutation,
  loopLeasePath,
  loopStatus,
  prepareAgentWorktree,
  readLoopLease,
  recordShipmentOutcome,
  recordShipmentScope,
  startLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { offerCleanup } from "../../../skills/simple-changes/scripts/lib/loop-lease-finalize.ts";
import { buildPreviewPlan } from "../../../skills/simple-changes/scripts/lib/planner.ts";
import { withGitDeadline } from "../../../skills/simple-changes/scripts/lib/process.ts";
import type {
  ChangePlan,
  ShipmentOutcomeReceipt,
} from "../../../skills/simple-changes/scripts/lib/types.ts";
import {
  claimWorktree,
  readWorktreeCoordination,
} from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";
import {
  createTestRepository,
  git,
  prepareLegacyLayoutAgentWorktree,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

const fixtures: TestRepository[] = [];
setDefaultTimeout(60_000);
afterEach(() => {
  for (const fixture of fixtures) {
    fixture.cleanup();
  }
  fixtures.length = 0;
});

function deliveredFixture(
  squash = false,
  excludePrimary = false,
  runCreated = false,
  // Runs just before `prepare-agent`, to set up its managed parent folders.
  beforePrepare?: (base: string) => void,
  // Prepares the author in the older managed layout, as an older runtime did.
  legacyLayout = false
) {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  if (runCreated) {
    git(fixture.root, [
      "remote",
      "add",
      "origin",
      "https://example.invalid/repo.git",
    ]);
    git(fixture.root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(fixture.root, [
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ]);
  }
  writeFixture(fixture.root, "personal.txt", "unrelated work\n");
  const author = join(fixture.base, "shipping");
  const authorBranch = "shipping";
  git(fixture.root, ["worktree", "add", "-b", authorBranch, author]);
  writeFixture(author, "feature.txt", "shipped feature\n");
  const lease = startLoop(author, "controller", "ship");
  const opening = captureInventory(author);
  const current = captureInventory(author);
  const preview = buildPreviewPlan(
    opening,
    current,
    compareSnapshots(opening, current)
  );
  const plan: ChangePlan = {
    ...preview,
    exclusions: excludePrimary
      ? [
          {
            path: "personal.txt",
            reason: "Outside shipment scope.",
            worktreePath: fixture.root,
          },
        ]
      : preview.exclusions,
    preserved: excludePrimary
      ? []
      : [
          {
            classification: "paused",
            paths: ["personal.txt"],
            reason: "User's unrelated work stays in place.",
            worktreePath: fixture.root,
          },
        ],
    units: preview.units
      .filter((unit) => unit.sourceWorktree === author)
      .map((unit) => ({
        ...unit,
        operations: ["commit"],
        requiredAuthority: ["local-write"],
      })),
  };
  recordShipmentScope(author, lease.runId, "controller", plan);
  beforePrepare?.(fixture.base);
  const prepare = legacyLayout
    ? prepareLegacyLayoutAgentWorktree
    : prepareAgentWorktree;
  const prepared = runCreated
    ? prepare(author, lease.runId, "delivery-author", "delivery")
    : null;
  git(author, ["add", "feature.txt"]);
  git(author, ["commit", "-m", "Feature"]);
  if (prepared) {
    git(prepared.path, ["merge", "--ff-only", authorBranch]);
  }
  if (runCreated) {
    git(fixture.root, [
      "update-ref",
      "refs/remotes/origin/main",
      git(author, ["rev-parse", "HEAD"]),
    ]);
  } else if (squash) {
    git(fixture.root, ["merge", "--squash", authorBranch]);
    git(fixture.root, ["commit", "-m", "Squash feature"]);
  } else {
    git(fixture.root, ["merge", "--ff-only", authorBranch]);
  }
  const target = git(fixture.root, [
    "rev-parse",
    runCreated ? "origin/main" : "HEAD",
  ]);
  const blob = git(fixture.root, ["rev-parse", `${target}:feature.txt`]);
  const outcome: ShipmentOutcomeReceipt = {
    additionalPaths: [],
    runId: lease.runId,
    schemaVersion: 1,
    targetRevision: target,
    units: plan.units.map((unit) => ({
      disposition: "delivered",
      evidence: ["Target contains the reviewed feature."],
      finalPaths: [{ entry: `100644:blob:${blob}`, path: "feature.txt" }],
      originalPaths: [],
      summary: "Feature integrated",
      unitId: unit.id,
    })),
  };
  recordShipmentOutcome(author, lease.runId, "controller", outcome);
  return { ...fixture, author, lease, outcome, plan, prepared };
}

describe("shipment finalization", () => {
  test("proves delivery for a shipment packaged from a changed primary checkout", () => {
    const fixture = createTestRepository();
    fixtures.push(fixture);
    git(fixture.root, [
      "remote",
      "add",
      "origin",
      "https://example.invalid/repo.git",
    ]);
    git(fixture.root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(fixture.root, [
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ]);
    // Shippable work sits uncommitted in the dirty primary next to unrelated work.
    writeFixture(fixture.root, "feature.txt", "draft feature\n");
    writeFixture(fixture.root, "helper.txt", "final helper\n");
    writeFixture(fixture.root, "personal.txt", "unrelated work\n");
    const baselineHead = git(fixture.root, ["rev-parse", "HEAD"]);
    const lease = startLoop(fixture.root, "controller", "ship");
    const opening = captureInventory(fixture.root);
    const preview = buildPreviewPlan(
      opening,
      opening,
      compareSnapshots(opening, opening)
    );
    const plan: ChangePlan = {
      ...preview,
      exclusions: [
        {
          path: "personal.txt",
          reason: "Outside shipment scope.",
          worktreePath: fixture.root,
        },
      ],
      preserved: [],
      units: preview.units
        .map((unit) => ({
          ...unit,
          operations: ["commit"] as ChangePlan["units"][number]["operations"],
          paths: unit.paths.filter((path) => path !== "personal.txt"),
          requiredAuthority: [
            "local-write",
          ] as ChangePlan["units"][number]["requiredAuthority"],
        }))
        .filter((unit) => unit.paths.length > 0),
    };
    recordShipmentScope(fixture.root, lease.runId, "controller", plan);
    const primaryBefore = captureInventory(fixture.root).worktrees.find(
      (item) => item.isPrimary
    );

    // The work is copied into a run-prepared author worktree, where review
    // changes the bytes that actually ship.
    const prepared = prepareAgentWorktree(
      fixture.root,
      lease.runId,
      "delivery-author",
      "delivery"
    );
    writeFixture(prepared.path, "feature.txt", "reviewed feature\n");
    writeFixture(prepared.path, "helper.txt", "final helper\n");
    git(prepared.path, ["add", "feature.txt", "helper.txt"]);
    git(prepared.path, ["commit", "-m", "Reviewed feature"]);
    const reviewed = git(prepared.path, ["rev-parse", "HEAD"]);
    const receiptFor = (target: string): ShipmentOutcomeReceipt => ({
      additionalPaths: [],
      runId: lease.runId,
      schemaVersion: 1,
      targetRevision: target,
      units: plan.units.map((unit) => ({
        disposition: "delivered",
        evidence: ["Review changed the feature before merge."],
        finalPaths: unit.paths.map((path) => ({
          entry: `100644:blob:${git(fixture.root, ["rev-parse", `${target}:${path}`])}`,
          path,
        })),
        originalPaths: [],
        summary: "Reviewed feature integrated",
        unitId: unit.id,
      })),
    });

    // A target holding the reviewed bytes without the primary's history does
    // not prove the primary's work was delivered.
    const orphan = git(fixture.root, [
      "commit-tree",
      `${reviewed}^{tree}`,
      "-m",
      "Rewritten history",
    ]);
    git(fixture.root, ["update-ref", "refs/remotes/origin/main", orphan]);
    expect(() =>
      recordShipmentOutcome(
        fixture.root,
        lease.runId,
        "controller",
        receiptFor(orphan)
      )
    ).toThrow("contained in the bound target");

    git(fixture.root, ["update-ref", "refs/remotes/origin/main", reviewed]);
    // A primary edited after the scope opened cannot launder its edits.
    writeFixture(fixture.root, "feature.txt", "tampered after opening\n");
    expect(() =>
      recordShipmentOutcome(
        fixture.root,
        lease.runId,
        "controller",
        receiptFor(reviewed)
      )
    ).toThrow("does not match its exact opening source result");
    writeFixture(fixture.root, "feature.txt", "draft feature\n");

    recordShipmentOutcome(
      fixture.root,
      lease.runId,
      "controller",
      receiptFor(reviewed)
    );
    const result = finalizeLoop(
      fixture.root,
      lease.runId,
      "controller",
      "Close the reviewed shipment."
    );
    expect(result.blockers).toEqual([]);
    expect(result.outcome).toBe("completed");
    expect(result.receipt.deliveryStatus).toBe("verified");
    expect(result.cleanup.cleanedPrimaryPaths).toHaveLength(0);
    expect(result.cleanup.primaryUpdated).toBe(false);
    expect(result.cleanup.removedWorktrees).toEqual([]);
    expect(existsSync(prepared.path)).toBe(true);
    expect(readLoopLease(fixture.root)).toBeNull();
    const primaryAfter = captureInventory(fixture.root).worktrees.find(
      (item) => item.isPrimary
    );
    expect(primaryAfter?.changeDigest).toBe(primaryBefore?.changeDigest);
    expect(primaryAfter?.headSha).toBe(baselineHead);
    expect(readFileSync(join(fixture.root, "feature.txt"), "utf8")).toBe(
      "draft feature\n"
    );
    expect(readFileSync(join(fixture.root, "helper.txt"), "utf8")).toBe(
      "final helper\n"
    );
    expect(readFileSync(join(fixture.root, "personal.txt"), "utf8")).toBe(
      "unrelated work\n"
    );
  });

  test.each(["wrong-owner", "wrong-run"])(
    "a %s finalization request cannot relinquish a working controller",
    (kind) => {
      const fixture = createTestRepository();
      fixtures.push(fixture);
      const lease = startLoop(fixture.root, "controller", "integrate");

      expect(() =>
        finalizeLoop(
          fixture.root,
          kind === "wrong-run" ? "run-wrong" : lease.runId,
          kind === "wrong-owner" ? "other-controller" : "controller",
          "Unauthorized finalization."
        )
      ).toThrow();
      expect(readLoopLease(fixture.root)).toEqual(lease);
    }
  );

  test("an archive failure preserves cleanup evidence saved during finalization", () => {
    const fixture = createTestRepository();
    fixtures.push(fixture);
    const candidate = join(fixture.base, "already-merged");
    git(fixture.root, ["worktree", "add", "-b", "already-merged", candidate]);
    const lease = startLoop(fixture.root, "controller", "integrate");
    writeFileSync(
      join(lease.commonGitDirectory, "simple-changes", "history"),
      "archive unavailable\n"
    );

    expect(() =>
      finalizeLoop(fixture.root, lease.runId, "controller", "Finish cleanup.")
    ).toThrow();

    const retained = readLoopLease(fixture.root);
    expect(retained?.controller?.status).toBe("relinquished");
    expect(existsSync(candidate)).toBe(true);
    expect(retained?.dispositions ?? []).toEqual([]);
  });

  test("relinquishes after a finalization archive error and resumes the preserved shipment", () => {
    const fixture = deliveredFixture(false, true);
    const historyPath = join(
      fixture.lease.commonGitDirectory,
      "simple-changes",
      "history"
    );
    // A blocked archive must fail finalization without retaining control.
    writeFileSync(historyPath, "archive unavailable\n");
    const before = readLoopLease(fixture.root);
    const worktrees = git(fixture.root, ["worktree", "list", "--porcelain"]);
    const branches = git(fixture.root, ["show-ref", "--heads"]);

    expect(() =>
      finalizeLoop(
        fixture.author,
        fixture.lease.runId,
        "controller",
        "Finish the shipment."
      )
    ).toThrow();

    const retained = readLoopLease(fixture.root);
    expect(retained?.controller?.status).toBe("relinquished");
    expect(retained?.controller?.reason).toContain("Finalization failed:");
    expect(retained?.shipmentScopeFrozenAt).toBeTruthy();
    expect(retained?.shipmentScope).toEqual(before?.shipmentScope);
    expect(retained?.shipmentOutcome).toEqual(before?.shipmentOutcome);
    expect(
      retained?.worktrees.find((worktree) => worktree.role === "controller")
        ?.mutationAllowed
    ).toBe(false);
    expect(() =>
      guardLoopMutation(fixture.author, fixture.lease.runId, "controller")
    ).toThrow("relinquished");
    expect(git(fixture.root, ["worktree", "list", "--porcelain"])).toBe(
      worktrees
    );
    expect(git(fixture.root, ["show-ref", "--heads"])).toBe(branches);
    expect(readFileSync(join(fixture.root, "personal.txt"), "utf8")).toBe(
      "unrelated work\n"
    );

    rmSync(historyPath);
    expect(startLoop(fixture.author, "next-controller", "resume").runId).toBe(
      fixture.lease.runId
    );
    expect(
      finalizeLoop(
        fixture.author,
        fixture.lease.runId,
        "next-controller",
        "Retry after restoring the archive."
      ).outcome
    ).toBe("completed");
    expect(readLoopLease(fixture.root)).toBeNull();
  });

  test("closes exact delivery with explicit exclusions without changing unrelated claims or primary bytes", () => {
    const fixture = deliveredFixture(false, true);
    const otherPath = join(fixture.base, "other-author");
    git(fixture.root, ["worktree", "add", "-b", "other-author", otherPath]);
    claimWorktree(fixture.root, "other", otherPath, "test");
    const claims = readWorktreeCoordination(fixture.root);
    const primaryBefore = captureInventory(fixture.root).worktrees.find(
      (item) => item.isPrimary
    );
    const result = finalizeLoop(
      fixture.author,
      fixture.lease.runId,
      "controller",
      "Close only delivered scope."
    );
    expect(result.outcome).toBe("completed");
    expect(result.receipt.blocksNextShipment).toBe(false);
    expect(result.receipt.deliveryStatus).toBe("verified");
    expect(result.cleanup.cleanedPrimaryPaths).toHaveLength(0);
    expect(result.cleanup.primaryUpdated).toBe(false);
    expect(readWorktreeCoordination(fixture.root)).toEqual(claims);
    const primaryAfter = captureInventory(fixture.root).worktrees.find(
      (item) => item.isPrimary
    );
    expect(primaryAfter?.changeDigest).toBe(primaryBefore?.changeDigest);
    expect(primaryAfter?.headSha).toBe(primaryBefore?.headSha);
    expect(readFileSync(join(fixture.root, "personal.txt"), "utf8")).toBe(
      "unrelated work\n"
    );
    expect(existsSync(otherPath)).toBe(true);
    expect(readLoopLease(fixture.root)).toBeNull();
  });

  test("explicit-exclusion finalization never enters run-created author removal", async () => {
    const fixture = deliveredFixture(false, true, true);
    if (!fixture.prepared) {
      throw new Error("Missing run-created delivery author fixture");
    }
    const removedAuthor = fixture.prepared.path;
    const moduleUrl = pathToFileURL(
      join(
        import.meta.dir,
        "../../../skills/simple-changes/scripts/lib/loop-lease.ts"
      )
    ).href;
    const child = spawn(
      process.execPath,
      [
        "-e",
        `import { finalizeLoop } from ${JSON.stringify(moduleUrl)}; finalizeLoop(${JSON.stringify(fixture.root)}, ${JSON.stringify(fixture.lease.runId)}, "controller", "Crash after audited removal.");`,
      ],
      {
        env: {
          ...process.env,
          NODE_ENV: "test",
          SIMPLE_CHANGES_TEST_CRASH_AFTER_WORKTREE_REMOVE: removedAuthor,
        },
        stdio: ["ignore", "ignore", "pipe"],
      }
    );
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    const termination = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolveExit) =>
      child.once("exit", (code, signal) => resolveExit({ code, signal }))
    );
    expect({ ...termination, stderr }).toEqual({
      code: 0,
      signal: null,
      stderr: "",
    });
    expect(existsSync(removedAuthor)).toBe(true);
    expect(readLoopLease(fixture.root)).toBeNull();
    expect(readFileSync(join(fixture.root, "personal.txt"), "utf8")).toBe(
      "unrelated work\n"
    );
  });

  test("offers a prepared worktree and leaves it beside the primary", () => {
    let before: string[] = [];
    const fixture = deliveredFixture(false, true, true, (base) => {
      before = readdirSync(base).sort();
    });
    if (!fixture.prepared) {
      throw new Error("Missing run-created delivery author fixture");
    }
    expect(dirname(fixture.prepared.path)).toBe(fixture.base);
    expect(readdirSync(fixture.base).sort()).toEqual(
      [...before, basename(fixture.prepared.path)].sort()
    );
    const result = finalizeLoop(
      fixture.root,
      fixture.lease.runId,
      "controller",
      "Close and offer the prepared author."
    );
    expect(result.outcome).toBe("completed");
    expect(result.cleanup.removedWorktrees).toEqual([]);
    expect(existsSync(fixture.prepared.path)).toBe(true);
    expect(readdirSync(fixture.base)).toEqual(expect.arrayContaining(before));
    expect(result.cleanup.errors).toEqual([]);
    expect(result.cleanup.offer?.question).toBeTruthy();
  });

  test("keeps the older layout and offers the prepared worktree", () => {
    const fixture = deliveredFixture(false, true, true, undefined, true);
    if (!fixture.prepared) {
      throw new Error("Missing run-created delivery author fixture");
    }
    const repositoryDirectory = dirname(fixture.prepared.path);
    const managedRoot = dirname(repositoryDirectory);
    expect(managedRoot).toBe(join(fixture.base, ".simple-changes-worktrees"));
    const result = finalizeLoop(
      fixture.root,
      fixture.lease.runId,
      "controller",
      "Close and offer the prepared author."
    );
    expect(result.outcome).toBe("completed");
    expect(result.cleanup.removedWorktrees).toEqual([]);
    expect(existsSync(fixture.prepared.path)).toBe(true);
    expect(readdirSync(repositoryDirectory)).toHaveLength(1);
    expect(readdirSync(managedRoot)).toEqual(["repo"]);
    expect(result.cleanup.errors).toEqual([]);
    expect(result.cleanup.offer?.checkouts.map((item) => item.path)).toContain(
      fixture.prepared.path
    );
  });

  test("does not include other repositories in the offer", () => {
    const fixture = deliveredFixture(false, true, true, undefined, true);
    if (!fixture.prepared) {
      throw new Error("Missing run-created delivery author fixture");
    }
    const repositoryDirectory = dirname(fixture.prepared.path);
    const managedRoot = dirname(repositoryDirectory);
    writeFixture(managedRoot, "other-repository/notes.txt", "keep\n");
    const result = finalizeLoop(
      fixture.root,
      fixture.lease.runId,
      "controller",
      "Close and offer the prepared author."
    );
    expect(result.outcome).toBe("completed");
    expect(result.cleanup.removedWorktrees).toEqual([]);
    expect(existsSync(fixture.prepared.path)).toBe(true);
    expect(existsSync(repositoryDirectory)).toBe(true);
    expect(
      readFileSync(join(managedRoot, "other-repository/notes.txt"), "utf8")
    ).toBe("keep\n");
    expect(result.cleanup.notes.join(" ")).not.toContain("other-repository");
  });

  test("keeps older-layout managed folders a person made before prepare-agent", () => {
    const fixture = deliveredFixture(
      false,
      true,
      true,
      (base) => {
        mkdirSync(join(base, ".simple-changes-worktrees", "repo"), {
          recursive: true,
        });
        writeFileSync(
          join(base, ".simple-changes-worktrees", "repo", "mine.txt"),
          "mine\n"
        );
      },
      true
    );
    if (!fixture.prepared) {
      throw new Error("Missing run-created delivery author fixture");
    }
    const repositoryDirectory = dirname(fixture.prepared.path);
    const result = finalizeLoop(
      fixture.root,
      fixture.lease.runId,
      "controller",
      "Close and offer the prepared author."
    );
    expect(result.outcome).toBe("completed");
    expect(result.cleanup.removedWorktrees).toEqual([]);
    expect(existsSync(fixture.prepared.path)).toBe(true);
    expect(readFileSync(join(repositoryDirectory, "mine.txt"), "utf8")).toBe(
      "mine\n"
    );
    expect(result.cleanup.notes.join(" ")).not.toContain("mine.txt");
  });

  test("never removes or names anything through a symbolically linked managed root", () => {
    const fixture = deliveredFixture(
      false,
      true,
      true,
      (base) => {
        mkdirSync(join(base, "shared"));
        symlinkSync(
          join(base, "shared"),
          join(base, ".simple-changes-worktrees"),
          process.platform === "win32" ? "junction" : "dir"
        );
      },
      true
    );
    if (!fixture.prepared) {
      throw new Error("Missing run-created delivery author fixture");
    }
    const linkedRoot = join(fixture.base, ".simple-changes-worktrees");
    const sharedRepository = join(fixture.base, "shared", "repo");
    expect(dirname(fixture.prepared.path)).toBe(sharedRepository);
    const result = finalizeLoop(
      fixture.root,
      fixture.lease.runId,
      "controller",
      "Close and offer the prepared author."
    );
    expect(result.outcome).toBe("completed");
    expect(result.cleanup.removedWorktrees).toEqual([]);
    expect(existsSync(fixture.prepared.path)).toBe(true);
    expect(existsSync(sharedRepository)).toBe(true);
    expect(lstatSync(linkedRoot).isSymbolicLink()).toBe(true);
    expect(result.cleanup.notes.join(" ")).not.toContain(linkedRoot);
  });

  test("explicit exclusions do not excuse a missing source without removal evidence", () => {
    const fixture = deliveredFixture(false, true);
    git(fixture.root, ["worktree", "remove", fixture.author]);
    const result = finalizeLoop(
      fixture.root,
      fixture.lease.runId,
      "controller",
      "Do not assume removal was safe."
    );
    expect(result.outcome).toBe("relinquished");
    expect(result.receipt.deliveryStatus).not.toBe("verified");
    expect(result.receipt.blocksNextShipment).toBe(true);
  });

  test.each(["changed-bytes", "unclassified-path"])(
    "explicit exclusions never accept %s",
    (kind) => {
      const fixture = deliveredFixture(false, true);
      writeFixture(
        fixture.root,
        kind === "changed-bytes" ? "personal.txt" : "extra.txt",
        "new work\n"
      );
      const result = finalizeLoop(
        fixture.author,
        fixture.lease.runId,
        "controller",
        "Preserve changed work."
      );
      expect(result.outcome).toBe("relinquished");
      expect(result.receipt.blocksNextShipment).toBe(true);
      expect(readLoopLease(fixture.root)).not.toBeNull();
    }
  );

  test("closes a verified squash merge while preserving unrelated work", () => {
    const fixture = deliveredFixture(true);
    const result = finalizeLoop(
      fixture.author,
      fixture.lease.runId,
      "controller",
      "Squash merge verified."
    );
    expect(result.outcome).toBe("completed");
    expect(result.receipt.deliveryStatus).toBe("verified");
    expect(readFileSync(join(fixture.root, "personal.txt"), "utf8")).toBe(
      "unrelated work\n"
    );
  });

  test("releases its own delivered source claim and keeps another author's claim", () => {
    const fixture = deliveredFixture();
    const own = claimWorktree(
      fixture.root,
      "controller",
      fixture.author,
      "test"
    );
    const otherPath = join(fixture.base, "other-author");
    git(fixture.root, ["worktree", "add", "-b", "other-author", otherPath]);
    const other = claimWorktree(fixture.root, "other", otherPath, "test");
    const result = finalizeLoop(
      fixture.author,
      fixture.lease.runId,
      "controller",
      "Delivered and verified."
    );
    expect(result.outcome).toBe("completed");
    const { claims } = readWorktreeCoordination(fixture.root);
    expect(claims.find((claim) => claim.claimId === own.claimId)).toMatchObject(
      { releaseReason: "shipped", state: "released" }
    );
    expect(claims.find((claim) => claim.claimId === other.claimId)?.state).toBe(
      "active"
    );
    expect(result.cleanup.releasedClaims).toContainEqual({
      claimId: own.claimId,
      path: fixture.author,
      releaseReason: "shipped",
    });
  });

  test("closes delivered work while preserving unrelated dirty primary state", () => {
    const fixture = deliveredFixture();
    const result = finalizeLoop(
      fixture.author,
      fixture.lease.runId,
      "controller",
      "Finish the delivered unit."
    );
    expect(result.outcome).toBe("completed");
    expect(result.receipt).toMatchObject({
      blocksNextShipment: false,
      controllerStatus: "released",
      deliveryStatus: "verified",
      shipmentStatus: "closed",
    });
    expect(result.receipt.preservedWorktrees).toContain(fixture.root);
    expect(readFileSync(join(fixture.root, "personal.txt"), "utf8")).toBe(
      "unrelated work\n"
    );
    expect(readLoopLease(fixture.root)).toBeNull();
    expect(existsSync(result.receiptPath)).toBe(true);
    const archived = JSON.parse(readFileSync(result.receiptPath, "utf8"));
    expect(archived.lease.shipmentOutcome.receipt).toEqual(fixture.outcome);
    expect(archived.receipt).toEqual(result.receipt);
    expect(
      startLoop(fixture.root, "next-controller", "integrate").runId
    ).not.toBe(fixture.lease.runId);
  });

  test("preserves late clean and dirty worktrees without registering them for cleanup", () => {
    const fixture = deliveredFixture();
    for (const name of ["late-clean", "late-dirty"]) {
      const path = join(fixture.base, name);
      git(fixture.root, ["worktree", "add", "-b", name, path]);
      if (name === "late-dirty") {
        writeFixture(path, "new.txt", "other task\n");
      }
    }
    const result = finalizeLoop(
      fixture.author,
      fixture.lease.runId,
      "controller",
      "Preserve concurrent arrivals."
    );
    expect(result.outcome).toBe("completed");
    for (const name of ["late-clean", "late-dirty"]) {
      expect(existsSync(join(fixture.base, name))).toBe(true);
      expect(result.cleanup.removedWorktrees).not.toContain(
        join(fixture.base, name)
      );
      expect(result.receipt.preservedWorktrees).toContain(
        join(fixture.base, name)
      );
    }
  });

  test("keeps an outcome bound to a stale target open", () => {
    const fixture = deliveredFixture();
    writeFixture(fixture.author, "later.txt", "unaccounted target change\n");
    git(fixture.author, ["add", "later.txt"]);
    git(fixture.author, ["commit", "-m", "Later work"]);
    git(fixture.root, ["merge", "--ff-only", "shipping"]);
    const result = finalizeLoop(
      fixture.author,
      fixture.lease.runId,
      "controller",
      "Target changed."
    );
    expect(result.outcome).toBe("relinquished");
    expect(result.receipt).toMatchObject({
      blocksNextShipment: true,
      controllerStatus: "relinquished",
      shipmentStatus: "open",
    });
    expect(result.blockers.join(" ")).toContain("Shipment outcome targets");
  });

  test("directs an authorized agent to resume a relinquished run without takeover approval", () => {
    const fixture = createTestRepository();
    fixtures.push(fixture);
    const lease = startLoop(fixture.root, "first", "ship");
    writeFixture(fixture.root, "unfinished.txt", "unfinished\n");
    finalizeLoop(fixture.root, lease.runId, "first", "Work remains.");
    const { guidance } = loopStatus(fixture.root);
    expect(guidance.nextCommands[0]).toContain("--mode resume");
    expect(guidance.nextCommands[0]).not.toContain("--approved-by");
    expect(startLoop(fixture.root, "second", "resume").ownerAgentId).toBe(
      "second"
    );
  });

  test("keeps new work in a delivered source open even when the primary is clean", () => {
    const fixture = deliveredFixture();
    // Account for the original unrelated file before checking source drift.
    git(fixture.root, ["clean", "-f", "--", "personal.txt"]);
    writeFixture(fixture.author, "unfinished.txt", "new source work\n");
    const result = finalizeLoop(
      fixture.author,
      fixture.lease.runId,
      "controller",
      "Source changed."
    );
    expect(result.outcome).toBe("relinquished");
    expect(result.blockers.join(" ")).toContain("unaccounted source changes");
    expect(readFileSync(join(fixture.author, "unfinished.txt"), "utf8")).toBe(
      "new source work\n"
    );
    expect(readLoopLease(fixture.root)).not.toBeNull();
  });

  test("does not close over changed preserved work or remote destinations", () => {
    const fixture = deliveredFixture();
    writeFixture(fixture.root, "personal.txt", "changed unrelated work\n");
    git(fixture.root, [
      "remote",
      "add",
      "other",
      "https://example.invalid/other.git",
    ]);
    const result = finalizeLoop(
      fixture.author,
      fixture.lease.runId,
      "controller",
      "Preservation evidence changed."
    );
    expect(result.outcome).toBe("relinquished");
    expect(result.verification.violations.map((item) => item.code)).toContain(
      "remote-destination-changed"
    );
    expect(result.verification.violations.map((item) => item.code)).toContain(
      "preserved-worktree-changed"
    );
  });
});

function externalTargetFixture(advance = true) {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  writeFixture(fixture.root, "personal.txt", "unrelated work\n");
  const author = join(fixture.base, "ready-author");
  git(fixture.root, ["worktree", "add", "-b", "ready-author", author]);
  writeFixture(author, "feature.txt", "already committed repair\n");
  git(author, ["add", "feature.txt"]);
  git(author, ["commit", "-m", "Reviewed repair"]);
  claimWorktree(fixture.root, "independent-author", author, "test");
  const lease = startLoop(fixture.root, "controller", "ship");
  const inventory = captureInventory(fixture.root);
  const preview = buildPreviewPlan(
    inventory,
    inventory,
    compareSnapshots(inventory, inventory)
  );
  const plan: ChangePlan = {
    ...preview,
    preserved: [
      {
        classification: "paused",
        paths: ["personal.txt"],
        reason: "Preserve unrelated primary work.",
        worktreePath: fixture.root,
      },
    ],
    units: [],
  };
  recordShipmentScope(fixture.root, lease.runId, "controller", plan);
  if (advance) {
    git(fixture.root, ["merge", "--ff-only", "ready-author"]);
  }
  const targetRevision = git(fixture.root, ["rev-parse", "HEAD"]);
  const outcome: ShipmentOutcomeReceipt = {
    additionalPaths: advance
      ? [
          {
            classification: "external-target-change",
            entry: `100644:blob:${git(fixture.root, ["rev-parse", "HEAD:feature.txt"])}`,
            path: "feature.txt",
            reason:
              "Exact reviewed clean branch merged outside the dirty-path scope.",
          },
        ]
      : [],
    runId: lease.runId,
    schemaVersion: 1,
    targetRevision,
    units: [],
  };
  recordShipmentOutcome(fixture.root, lease.runId, "controller", outcome);
  return { ...fixture, author, lease, outcome };
}

test("reconciled external-only target delivery closes with excluded primary and claims preserved", () => {
  const fixture = externalTargetFixture();
  const claims = readWorktreeCoordination(fixture.root);
  const result = finalizeLoop(
    fixture.root,
    fixture.lease.runId,
    "controller",
    "Reviewed external target delta reconciled."
  );
  expect(result.outcome).toBe("completed");
  expect(result.receipt.deliveryStatus).toBe("verified");
  expect(result.cleanup.releasedClaims).toHaveLength(0);
  expect(readWorktreeCoordination(fixture.root)).toEqual(claims);
  expect(readFileSync(join(fixture.root, "personal.txt"), "utf8")).toBe(
    "unrelated work\n"
  );
  expect(existsSync(fixture.author)).toBe(true);
});

test("empty outcome without target delivery does not close around excluded primary", () => {
  const fixture = externalTargetFixture(false);
  const result = finalizeLoop(
    fixture.root,
    fixture.lease.runId,
    "controller",
    "No verified target delivery."
  );
  expect(result.outcome).toBe("relinquished");
  expect(result.receipt.deliveryStatus).not.toBe("verified");
});

test.each(["target", "excluded-primary"])(
  "external target delivery still blocks %s drift",
  (kind) => {
    const fixture = externalTargetFixture();
    if (kind === "target") {
      git(fixture.root, ["commit", "--allow-empty", "-m", "Later target"]);
    } else {
      writeFixture(fixture.root, "personal.txt", "new unrelated edit\n");
    }
    const result = finalizeLoop(
      fixture.root,
      fixture.lease.runId,
      "controller",
      "Changed evidence must remain open."
    );
    expect(result.outcome).toBe("relinquished");
  }
);

test("external-only outcome refuses wrong target entry before finalization", () => {
  const fixture = externalTargetFixture();
  const invalid = structuredClone(fixture.outcome);
  const [entry] = invalid.additionalPaths;
  if (!entry) {
    throw new Error("Missing fixture entry");
  }
  entry.entry = `100644:blob:${"a".repeat(40)}`;
  expect(() =>
    recordShipmentOutcome(
      fixture.root,
      fixture.lease.runId,
      "controller",
      invalid
    )
  ).toThrow();
});

test.each(["dirty", "unique-commit"])(
  "additional target paths do not bypass %s scoped source",
  (kind) => {
    const fixture = deliveredFixture();
    writeFixture(fixture.root, "release.txt", "external target change\n");
    git(fixture.root, ["add", "release.txt"]);
    git(fixture.root, ["commit", "-m", "Release reconciliation"]);
    const targetRevision = git(fixture.root, ["rev-parse", "HEAD"]);
    recordShipmentOutcome(fixture.author, fixture.lease.runId, "controller", {
      ...fixture.outcome,
      additionalPaths: [
        {
          classification: "external-target-change",
          entry: `100644:blob:${git(fixture.root, ["rev-parse", "HEAD:release.txt"])}`,
          path: "release.txt",
          reason: "Reconciled external target delta.",
        },
      ],
      targetRevision,
    });
    writeFixture(fixture.author, "leftover.txt", "unaccounted source work\n");
    if (kind === "unique-commit") {
      git(fixture.author, ["add", "leftover.txt"]);
      git(fixture.author, ["commit", "-m", "Unaccounted source work"]);
    }
    const result = finalizeLoop(
      fixture.author,
      fixture.lease.runId,
      "controller",
      "Scoped source remains outstanding."
    );
    expect(result.outcome).toBe("relinquished");
    expect(result.receipt.deliveryStatus).not.toBe("verified");
  }
);

test("finalize never deletes a later branch named like a 0.33.0 opening name", () => {
  // 0.33.0 recorded each opening branch by Git's display name, which reads
  // heads/parked while a tag is also named parked.
  const fixture = createTestRepository();
  fixtures.push(fixture);
  const { root } = fixture;
  git(root, ["branch", "parked"]);
  git(root, ["tag", "parked"]);
  const head = git(root, ["rev-parse", "HEAD"]);
  const lease = startLoop(root, "controller", "integrate");
  writeFileSync(
    loopLeasePath(captureInventory(root).repository.commonGitDirectory),
    `${JSON.stringify(
      {
        ...readLoopLease(root),
        openingBranches: [
          { name: "heads/parked", sha: head },
          { name: "main", sha: head },
        ],
      },
      null,
      2
    )}\n`,
    { encoding: "utf8", mode: 0o600 }
  );
  // Another agent then makes a branch literally named heads/parked at the
  // same commit; a matching name and commit are not the opening branch.
  git(root, ["branch", "heads/parked", head]);

  const finalized = finalizeLoop(
    root,
    lease.runId,
    "controller",
    "Clean up after a run 0.33.0 opened."
  );

  const removed = finalized.cleanup.removedBranches.map(
    (entry) => entry.branch
  );
  expect(finalized.cleanup.offer?.branches).toEqual([]);
  expect(removed).not.toContain("heads/parked");
  expect(removed).not.toContain("parked");
  expect(git(root, ["branch", "--list", "heads/parked"])).not.toBe("");
  expect(git(root, ["branch", "--list", "parked"])).not.toBe("");
});

test.each([".env.local", "node_modules/pkg/generated.js"])(
  "keeps an ignored file in a prepared author without reopening delivery: %s",
  (file) => {
    const fixture = deliveredFixture(false, true, true);
    const author = fixture.prepared;
    if (!author) {
      throw new Error("Missing prepared author");
    }
    const exclude = join(fixture.root, ".git", "info", "exclude");
    writeFileSync(exclude, "\n.env.local\nnode_modules/\n", { flag: "a" });
    writeFixture(author.path, file, "Only copy\n");
    expect(git(author.path, ["status", "--porcelain"])).toBe("");
    const head = git(author.path, ["rev-parse", "HEAD"]);
    const result = finalizeLoop(
      fixture.root,
      fixture.lease.runId,
      "controller",
      "Verify delivery and keep private files."
    );
    expect(result.outcome).toBe("completed");
    expect(result.receipt.deliveryStatus).toBe("verified");
    expect(result.receipt.blocksNextShipment).toBe(false);
    expect(result.receipt.preservedWorktrees).toContain(author.path);
    expect(result.cleanup.removedWorktrees).not.toContain(author.path);
    expect(result.cleanup.notes.join(" ")).toContain(
      file.startsWith("node_modules/") ? "node_modules/" : file
    );
    expect(
      result.cleanup.offer?.checkouts.some((item) => item.path === author.path)
    ).toBe(false);
    expect(readFileSync(join(author.path, file), "utf8")).toBe("Only copy\n");
    expect(git(fixture.root, ["rev-parse", author.branch])).toBe(head);
    expect(readLoopLease(fixture.root)).toBeNull();
  }
);

test("an exhausted housekeeping budget keeps all copies without a question", () => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  const { root } = fixture;
  git(root, ["branch", "loose"]);
  const lease = startLoop(root, "controller", "integrate");
  const snapshot = captureInventory(root);
  const result = finalizeLoop(root, lease.runId, "controller", "Kept copies.");
  const { offer, ...rest } = result.cleanup;
  expect(offer?.question).toBeTruthy();
  const cleanup: typeof result.cleanup = { ...rest, notes: [] };
  withGitDeadline(0, () => offerCleanup(lease, snapshot, cleanup, true));
  expect(cleanup.offer).toBeUndefined();
  expect(cleanup.notes.join(" ")).toContain("Kept all local copies");
  expect(git(root, ["rev-parse", "loose"])).toBe(
    git(root, ["rev-parse", "HEAD"])
  );
});

test("one optional question covers only the safe batch and names what stays", () => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  const { root, base } = fixture;
  const merged = join(base, "merged");
  const keep = join(base, "keep");
  git(root, ["branch", "loose"]);
  git(root, ["worktree", "add", "-b", "merged", merged]);
  git(root, ["worktree", "add", "-b", "keep", keep]);
  writeFileSync(join(root, ".git", "info", "exclude"), "\n.env.local\n", {
    flag: "a",
  });
  writeFixture(keep, ".env.local", "private contents");
  writeFixture(keep, "unmerged.txt", "not shipped");
  git(keep, ["add", "unmerged.txt"]);
  git(keep, ["commit", "-m", "Keep this change"]);
  const unique = git(keep, ["rev-parse", "HEAD"]);
  const head = git(root, ["rev-parse", "HEAD"]);
  const lease = startLoop(root, "controller", "integrate");
  const result = finalizeLoop(
    root,
    lease.runId,
    "controller",
    "No local cleanup approved."
  );
  expect(result.outcome).toBe("completed");
  expect(result.cleanup.offer?.checkouts).toEqual([
    { branch: "merged", head, path: merged },
  ]);
  expect(result.cleanup.offer?.branches).toEqual([{ branch: "loose", head }]);
  expect(
    result.cleanup.notes.filter((note) =>
      note.includes("Which of these merged")
    )
  ).toHaveLength(1);
  const notes = result.cleanup.notes.join(" ");
  expect(notes).toContain(".env.local");
  expect(notes).toContain(unique);
  expect(notes).not.toContain("private contents");
  expect(readFileSync(join(keep, ".env.local"), "utf8")).toBe(
    "private contents"
  );
  expect(git(merged, ["rev-parse", "HEAD"])).toBe(head);
  expect(git(root, ["rev-parse", "loose"])).toBe(head);
  expect(readLoopLease(root)).toBeNull();
});
