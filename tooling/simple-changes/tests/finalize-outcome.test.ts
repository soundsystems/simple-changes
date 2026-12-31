import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import { parseAuthoringRequest } from "../../../skills/simple-changes/scripts/lib/authoring.ts";
import {
  captureInventory,
  compareSnapshots,
} from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  finalizeLoop,
  holdScopedUnit,
  OUTCOME_DRAFT_MARKER,
  prepareAgentWorktree,
  readLoopLease,
  recordShipmentOutcome,
  recordShipmentScope,
  startLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { buildPreviewPlan } from "../../../skills/simple-changes/scripts/lib/planner.ts";
import {
  attestCommits,
  type ReviewLedgerResumeState,
  recordProposalAuthors,
  recordReviewAttempt,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import type {
  ChangePlan,
  ChangeUnit,
  LoopLease,
  ShipmentOutcomeReceipt,
} from "../../../skills/simple-changes/scripts/lib/types.ts";
import { claimWorktree } from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";
import { type FakeGitLoss, runWithFakeGit } from "./fake-git.ts";
import {
  createTestRepository,
  fixtureWord,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

// Spawn-heavy: the runner's `--timeout`, which SIMPLE_CHANGES_TEST_TIMEOUT_MS
// overrides, bounds each test.
setDefaultTimeout(60_000);

const CONTROLLER = "controller";
// The reason for a deletion Git pairs with a scoped addition as a rename.
const UNRENAMED_ORIGINAL =
  /old\.txt.*does not record the unit's source removing that path itself/u;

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

const commitAll = (root: string, message: string): string => {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
};

const cliPath = fileURLToPath(
  new URL(
    "../../../skills/simple-changes/scripts/simple-changes.ts",
    import.meta.url
  )
);

/**
 * A Ship run whose one unit is authored in its own worktree and scoped from
 * its opening bytes, with an unrelated file left in the primary. `seed`
 * prepares the target before the author branches, `edit` adds the author's
 * other opening changes, and `personal` makes the primary's preserved
 * personal.txt. The caller then ships it (or not) and finalizes without
 * recording an outcome.
 */
const shipFixture = (
  seed?: (root: string) => void,
  edit?: (author: string) => void,
  personal = (root: string) =>
    writeFixture(root, "personal.txt", "unrelated work\n"),
  authorName = "shipping"
) => {
  const fixture = repository();
  const { root } = fixture;
  seed?.(root);
  personal(root);
  const author = join(fixture.base, authorName);
  git(root, ["worktree", "add", "-q", "-b", "shipping", author]);
  writeFixture(author, "feature.txt", "shipped feature\n");
  edit?.(author);
  const lease = startLoop(author, CONTROLLER, "ship");
  const opening = captureInventory(author);
  const preview = buildPreviewPlan(
    opening,
    opening,
    compareSnapshots(opening, opening)
  );
  const plan: ChangePlan = {
    ...preview,
    preserved: [
      {
        classification: "paused",
        paths: ["personal.txt"],
        reason: "The user's unrelated work stays in place.",
        worktreePath: root,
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
  recordShipmentScope(author, lease.runId, CONTROLLER, plan);
  git(author, ["add", "-A"]);
  git(author, ["commit", "-q", "-m", "Feature"]);
  return { ...fixture, author, lease, plan };
};

// Ships the author's commit to the target by fast-forward.
const ship = (root: string): string => {
  git(root, ["merge", "-q", "--ff-only", "shipping"]);
  return git(root, ["rev-parse", "HEAD"]);
};

const libraryPath = (name: string): string =>
  fileURLToPath(
    new URL(
      `../../../skills/simple-changes/scripts/lib/${name}`,
      import.meta.url
    )
  );

const runFinalizeCli = (cwd: string, args: readonly string[]) => {
  const result = spawnSync(
    [process.execPath, cliPath, "loop", "finalize", ...args],
    {
      cwd,
      env: { ...process.env, SIMPLE_CHANGES_SKILL_ROOTS: "" },
      stderr: "pipe",
      stdout: "pipe",
    }
  );
  return {
    exitCode: result.exitCode,
    stderr: new TextDecoder().decode(result.stderr),
  };
};

const archived = (
  receiptPath: string
): { lease: LoopLease; receipt: Record<string, unknown> } =>
  JSON.parse(readFileSync(receiptPath, "utf8"));

describe("finalize records a proven shipment outcome", () => {
  test("records the exact outcome Git proves and closes as verified delivery", () => {
    const { author, lease, root } = shipFixture();
    const target = ship(root);
    const blob = git(root, ["rev-parse", `${target}:feature.txt`]);

    const result = finalizeLoop(
      author,
      lease.runId,
      CONTROLLER,
      "Shipped and verified."
    );

    expect(result.outcome).toBe("completed");
    expect(result.receipt).toMatchObject({
      deliveryStatus: "verified",
      outcomeRecording: { status: "recorded", units: [expect.any(String)] },
      shipmentStatus: "closed",
      targetRevision: target,
    });
    expect(result.receipt.nextStep).toBeUndefined();
    const stored = archived(result.receiptPath).lease.shipmentOutcome;
    expect(stored?.receipt.additionalPaths).toEqual([]);
    expect(stored?.receipt.units).toHaveLength(1);
    expect(stored?.receipt.units[0]).toMatchObject({
      disposition: "delivered",
      finalPaths: [{ entry: `100644:blob:${blob}`, path: "feature.txt" }],
      originalPaths: [],
    });
    // Plain facts, never placeholders, and never presented as review.
    const text = JSON.stringify(stored?.receipt);
    expect(text).not.toContain(OUTCOME_DRAFT_MARKER);
    expect(stored?.receipt.units[0]?.evidence[0]).toContain(
      "Recorded by loop finalize from Git"
    );
    expect(stored?.receipt.units[0]?.evidence[0]).toContain("not review");
    if (result.receipt.outcomeRecording?.status === "recorded") {
      expect(stored?.receiptDigest).toBe(
        result.receipt.outcomeRecording.receiptDigest
      );
    }
    // The unrelated primary work stays exactly as it was.
    expect(readFileSync(join(root, "personal.txt"), "utf8")).toBe(
      "unrelated work\n"
    );
    expect(readLoopLease(root)).toBeNull();
  });

  test("records the outcome for a run-created author and keeps its proven worktree", () => {
    const fixture = repository();
    const { root } = fixture;
    git(root, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(root, [
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ]);
    writeFixture(root, "feature.txt", "planned feature\n");
    const lease = startLoop(root, CONTROLLER, "ship");
    const opening = captureInventory(root);
    const preview = buildPreviewPlan(
      opening,
      opening,
      compareSnapshots(opening, opening)
    );
    recordShipmentScope(root, lease.runId, CONTROLLER, preview);
    const prepared = prepareAgentWorktree(
      root,
      lease.runId,
      "delivery-author",
      "delivery"
    );
    writeFixture(prepared.path, "feature.txt", "planned feature\n");
    const target = commitAll(prepared.path, "Feature");
    git(root, ["update-ref", "refs/remotes/origin/main", target]);
    // The primary still holds its own copy, which is exactly what shipped.

    const result = finalizeLoop(root, lease.runId, CONTROLLER, "Shipped.");

    expect(result.outcome).toBe("completed");
    expect(result.receipt).toMatchObject({
      deliveryStatus: "verified",
      outcomeRecording: { status: "recorded" },
      shipmentStatus: "closed",
    });
    expect(result.cleanup.removedWorktrees).toEqual([]);
    expect(existsSync(prepared.path)).toBe(true);
    expect(readFileSync(join(root, "feature.txt"), "utf8")).toBe(
      "planned feature\n"
    );
  });

  test("records a squash merge whose bytes match the scope", () => {
    const { author, lease, root } = shipFixture();
    git(root, ["merge", "-q", "--squash", "shipping"]);
    git(root, ["commit", "-q", "-m", "Squash feature"]);

    const result = finalizeLoop(author, lease.runId, CONTROLLER, "Squashed.");

    expect(result.outcome).toBe("completed");
    expect(result.receipt.deliveryStatus).toBe("verified");
    expect(result.receipt.outcomeRecording?.status).toBe("recorded");
  });

  test("leaves the outcome for the agent when another path changed on the target, and names the next command", () => {
    const { author, lease, root } = shipFixture();
    ship(root);
    writeFixture(root, "CHANGELOG.md", "# Changelog\n\n- Released.\n");
    git(root, ["add", "CHANGELOG.md"]);
    git(root, ["commit", "-q", "-m", "Prepare the release"]);

    const result = finalizeLoop(
      author,
      lease.runId,
      CONTROLLER,
      "Release preparation landed too."
    );

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording).toEqual({
      reasons: [expect.stringContaining("CHANGELOG.md")],
      status: "not-recorded",
    });
    expect(result.blockers.join(" ")).toContain(
      "Record the exact reviewed shipment outcome"
    );
    expect(result.receipt.nextStep).toMatchObject({
      command: expect.stringContaining(
        `simple-changes loop draft-outcome --run-id ${lease.runId}`
      ),
      kind: "outcome-missing",
    });
    expect(result.receipt.nextStep?.summary).toContain("CHANGELOG.md");
    // The archived receipt carries the same next step.
    expect(archived(result.receiptPath).receipt.nextStep).toEqual(
      result.receipt.nextStep
    );
  });

  test("leaves the outcome when the target holds other bytes than the scope recorded", () => {
    const { author, lease, root } = shipFixture();
    writeFixture(author, "feature.txt", "review-driven change\n");
    commitAll(author, "Address review");
    ship(root);

    const result = finalizeLoop(author, lease.runId, CONTROLLER, "Reviewed.");

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording).toEqual({
      reasons: [
        expect.stringContaining("differs from the result its scope recorded"),
      ],
      status: "not-recorded",
    });
  });

  test("leaves the outcome when the target removed a file Git pairs with the unit's addition as a rename", () => {
    // The unit adds feature.txt and keeps old.txt, which has the same bytes.
    const { author, lease, root } = shipFixture((seeded) => {
      writeFixture(seeded, "old.txt", "shipped feature\n");
      commitAll(seeded, "Keep a copy");
    });
    ship(root);
    // Someone else removes old.txt on the target.
    git(root, ["rm", "-q", "old.txt"]);
    git(root, ["commit", "-q", "-m", "Remove the old copy"]);

    const result = finalizeLoop(author, lease.runId, CONTROLLER, "Shipped.");

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording).toEqual({
      reasons: [expect.stringMatching(UNRENAMED_ORIGINAL)],
      status: "not-recorded",
    });
  });

  test("records a rename whose original the frozen scope recorded the source deleting", () => {
    // The source deletes old.txt and adds its bytes as new.txt, each a
    // change of its own in the frozen scope; the target pairs them.
    const { author, lease, root } = shipFixture(
      (seeded) => {
        writeFixture(seeded, "old.txt", "moved bytes\n");
        commitAll(seeded, "Track the original");
      },
      (source) => {
        rmSync(join(source, "old.txt"));
        writeFixture(source, "new.txt", "moved bytes\n");
      }
    );
    expect(readLoopLease(root)?.shipmentScope?.openingChanges).toContainEqual(
      expect.objectContaining({
        originalPath: null,
        path: "old.txt",
        sourceEntry: null,
      })
    );
    ship(root);

    const result = finalizeLoop(author, lease.runId, CONTROLLER, "Moved.");

    expect(result.outcome).toBe("completed");
    expect(result.receipt.outcomeRecording?.status).toBe("recorded");
    expect(
      archived(result.receiptPath).lease.shipmentOutcome?.receipt.units[0]
        ?.originalPaths
    ).toEqual([{ entry: null, path: "old.txt" }]);
  });

  test("leaves the outcome for a staged rename whose original the frozen scope records only as a pairing", () => {
    const { author, lease, root } = shipFixture(
      (seeded) => {
        writeFixture(seeded, "old.txt", "moved bytes\n");
        commitAll(seeded, "Track the original");
      },
      (source) => {
        git(source, ["mv", "old.txt", "new.txt"]);
      }
    );
    expect(readLoopLease(root)?.shipmentScope?.openingChanges).toContainEqual(
      expect.objectContaining({ originalPath: "old.txt", path: "new.txt" })
    );
    ship(root);

    const result = finalizeLoop(author, lease.runId, CONTROLLER, "Moved.");

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording).toEqual({
      reasons: [expect.stringMatching(UNRENAMED_ORIGINAL)],
      status: "not-recorded",
    });
  });

  test("leaves the outcome when the unit's addition is a copy and the target removes its original", () => {
    const fixture = repository();
    const { root } = fixture;
    writeFixture(root, "old.txt", "original bytes\n");
    commitAll(root, "Track the original");
    const author = join(fixture.base, "shipping");
    git(root, ["worktree", "add", "-q", "-b", "shipping", author]);
    // Status reports copies, so the frozen scope pairs new.txt with
    // old.txt, which the source edited and the plan excludes.
    git(author, ["config", "status.renames", "copies"]);
    writeFixture(author, "new.txt", "original bytes\n");
    writeFixture(author, "old.txt", "excluded edit\n");
    git(author, ["add", "new.txt", "old.txt"]);
    const lease = startLoop(author, CONTROLLER, "ship");
    const opening = captureInventory(author);
    const preview = buildPreviewPlan(
      opening,
      opening,
      compareSnapshots(opening, opening)
    );
    const [template] = preview.units.filter(
      (unit) => unit.sourceWorktree === author
    );
    if (!template) {
      throw new Error("Expected a previewed unit");
    }
    recordShipmentScope(author, lease.runId, CONTROLLER, {
      ...preview,
      preserved: [
        {
          classification: "paused",
          paths: ["old.txt"],
          reason: "The edit to the original stays out of this unit.",
          worktreePath: author,
        },
      ],
      units: [unitFrom(template, "copy", "Add the copy", ["new.txt"])],
    });
    expect(readLoopLease(root)?.shipmentScope?.openingChanges).toContainEqual(
      expect.objectContaining({ originalPath: "old.txt", path: "new.txt" })
    );
    commitAll(author, "Copy and edit");
    git(root, ["merge", "-q", "--ff-only", "shipping"]);
    // Someone else removes the original on the target.
    git(root, ["rm", "-q", "old.txt"]);
    git(root, ["commit", "-q", "-m", "Remove the original"]);

    const result = finalizeLoop(author, lease.runId, CONTROLLER, "Copied.");

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording).toEqual({
      reasons: [expect.stringMatching(UNRENAMED_ORIGINAL)],
      status: "not-recorded",
    });
  });

  test("leaves the outcome when the source has work the target lacks", () => {
    const { author, lease, root } = shipFixture();
    ship(root);
    writeFixture(author, "unfinished.txt", "new source work\n");

    const result = finalizeLoop(author, lease.runId, CONTROLLER, "More work.");

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording).toEqual({
      reasons: [expect.stringContaining("does not show its shipped head")],
      status: "not-recorded",
    });
    expect(readFileSync(join(author, "unfinished.txt"), "utf8")).toBe(
      "new source work\n"
    );
  });

  test("leaves the outcome while another author checkout the run prepared has unfinished work", () => {
    const { author, lease, root } = shipFixture();
    const other = prepareAgentWorktree(author, lease.runId, "other", "other");
    writeFixture(other.path, "unfinished.txt", "unfinished work\n");
    ship(root);

    const result = finalizeLoop(author, lease.runId, CONTROLLER, "Shipped.");

    expect(result.outcome).toBe("relinquished");
    expect(result.receipt.deliveryStatus).toBe("unverified");
    expect(readLoopLease(root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording).toEqual({
      reasons: [
        expect.stringContaining(
          "an author checkout this run prepared has staged, unstaged or untracked changes"
        ),
      ],
      status: "not-recorded",
    });
    expect(existsSync(join(other.path, "unfinished.txt"))).toBe(true);
  });

  test("records nothing while the run pauses for the user's answer", () => {
    const { author, lease, root } = shipFixture();
    ship(root);

    const result = finalizeLoop(author, lease.runId, CONTROLLER, "Ask first.", {
      awaitingUser: ["Ship the feature now?"],
    });

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording?.status).toBe("not-recorded");
    expect(result.receipt.nextStep).toMatchObject({
      command: expect.stringContaining("loop start --mode resume"),
      kind: "awaiting-user",
    });
  });

  test("keeps an outcome the agent recorded and reports no automatic recording", () => {
    const { author, lease, plan, root } = shipFixture();
    const target = ship(root);
    const blob = git(root, ["rev-parse", `${target}:feature.txt`]);
    const outcome: ShipmentOutcomeReceipt = {
      additionalPaths: [],
      runId: lease.runId,
      schemaVersion: 1,
      targetRevision: target,
      units: plan.units.map((unit) => ({
        disposition: "delivered",
        evidence: ["Reviewed at the final target."],
        finalPaths: [{ entry: `100644:blob:${blob}`, path: "feature.txt" }],
        originalPaths: [],
        summary: "Feature integrated",
        unitId: unit.id,
      })),
    };
    recordShipmentOutcome(author, lease.runId, CONTROLLER, outcome);

    const result = finalizeLoop(author, lease.runId, CONTROLLER, "Recorded.");

    expect(result.outcome).toBe("completed");
    expect(result.receipt.outcomeRecording).toBeUndefined();
    expect(archived(result.receiptPath).lease.shipmentOutcome?.receipt).toEqual(
      outcome
    );
  });

  test("prints the recorded outcome and the next step on the command line", () => {
    const { author, lease, root } = shipFixture();
    ship(root);
    writeFixture(root, "other.txt", "another change\n");
    git(root, ["add", "other.txt"]);
    git(root, ["commit", "-q", "-m", "Another change"]);
    const result = runFinalizeCli(author, [
      "--run-id",
      lease.runId,
      "--agent-id",
      CONTROLLER,
      "--reason",
      "Another change landed.",
    ]);
    const { stderr } = result;
    expect(result.exitCode).not.toBe(0);
    expect(stderr).toContain("Left the shipment outcome for you:");
    expect(stderr).toContain("other.txt");
    expect(stderr).toContain(
      "Next: Finalize could not prove the shipment outcome itself"
    );
    expect(stderr).toContain(
      `Run: simple-changes loop draft-outcome --run-id ${lease.runId}`
    );
  });
});

/**
 * The feature ships, then an unrelated change lands on the target, so the
 * whole target delta is feature.txt and z-other.txt.
 */
const shippedBesideOther = () => {
  const run = shipFixture();
  ship(run.root);
  writeFixture(run.root, "z-other.txt", "another change\n");
  git(run.root, ["add", "z-other.txt"]);
  git(run.root, ["commit", "-q", "-m", "Another change"]);
  return { ...run, target: git(run.root, ["rev-parse", "HEAD"]) };
};

// Runs `body` in a child whose Git cuts each answer that names the run's
// opening and final target, `lost` times, after its first NUL entry: a
// target delta that names feature.txt alone.
const withCutTargetDelta = (
  run: ReturnType<typeof shippedBesideOther>,
  body: string,
  lost: number
) =>
  runWithFakeGit(
    {
      body,
      flag: `${run.lease.targetRevision} ${run.target} --`,
      lost,
      mode: "nul:1",
    },
    (cleanup) => cleanups.push(cleanup)
  );

describe("the automatic outcome with a target delta lost or cut short", () => {
  const finalizeInChild = (lost: number) => {
    const run = shippedBesideOther();
    return withCutTargetDelta(
      run,
      `import { finalizeLoop, readLoopLease } from ${JSON.stringify(libraryPath("loop-lease.ts"))};
const result = finalizeLoop(${JSON.stringify(run.author)}, ${JSON.stringify(run.lease.runId)}, ${JSON.stringify(CONTROLLER)}, "Shipped.");
console.log(JSON.stringify({
  outcome: result.outcome,
  recording: result.receipt.outcomeRecording ?? null,
  stored: readLoopLease(${JSON.stringify(run.root)})?.shipmentOutcome ?? null,
}));
`,
      lost
    );
  };

  test("with every answer kept, the unrelated change keeps the outcome manual (control)", () => {
    const { remaining, reply } = finalizeInChild(0);
    expect(remaining).toBe(0);
    expect(reply).toMatchObject({
      outcome: "relinquished",
      recording: {
        reasons: [expect.stringContaining("(z-other.txt)")],
        status: "not-recorded",
      },
      stored: null,
    });
  });

  test("a target delta cut short every time leaves the outcome manual instead of recording a partial one", () => {
    const { reply } = finalizeInChild(40);
    expect(reply).toMatchObject({
      outcome: "relinquished",
      recording: {
        reasons: [expect.stringContaining("retry the command")],
        status: "not-recorded",
      },
      stored: null,
    });
  });

  test("a target delta cut short once is asked again, so the unrelated change still keeps it manual", () => {
    const { remaining, reply } = finalizeInChild(1);
    expect(remaining).toBe(0);
    expect(reply).toMatchObject({
      outcome: "relinquished",
      recording: {
        reasons: [expect.stringContaining("(z-other.txt)")],
        status: "not-recorded",
      },
    });
  });

  test("loop record-outcome refuses an outcome a cut target delta would accept", () => {
    const run = shippedBesideOther();
    const blob = git(run.root, ["rev-parse", `${run.target}:feature.txt`]);
    const receipt: ShipmentOutcomeReceipt = {
      additionalPaths: [],
      runId: run.lease.runId,
      schemaVersion: 1,
      targetRevision: run.target,
      units: run.plan.units.map((unit) => ({
        disposition: "delivered",
        evidence: ["Reviewed at the final target."],
        finalPaths: [{ entry: `100644:blob:${blob}`, path: "feature.txt" }],
        originalPaths: [],
        summary: "Feature integrated",
        unitId: unit.id,
      })),
    };
    const record = (lost: number) =>
      withCutTargetDelta(
        run,
        `import { recordShipmentOutcome } from ${JSON.stringify(libraryPath("loop-lease.ts"))};
try {
  recordShipmentOutcome(${JSON.stringify(run.author)}, ${JSON.stringify(run.lease.runId)}, ${JSON.stringify(CONTROLLER)}, ${JSON.stringify(receipt)});
  console.log(JSON.stringify({ recorded: true }));
} catch (error) {
  console.log(JSON.stringify({ error: error.message }));
}
`,
        lost
      ).reply as { error?: string; recorded?: boolean };

    expect(record(0).error).toContain(
      "omits final target delta paths: z-other.txt"
    );
    expect(record(40).error).toContain("retry the command");
    expect(readLoopLease(run.root)?.shipmentOutcome).toBeUndefined();
  });

  test("a lost tree entry and failed direct lookup cannot prove a deletion", () => {
    const run = shipFixture(
      (seeded) => {
        writeFixture(seeded, "old.txt", "original\n");
        commitAll(seeded, "Track original");
      },
      (source) => rmSync(join(source, "old.txt"))
    );
    ship(run.root);
    writeFixture(run.root, "old.txt", "restored\n");
    git(run.root, ["add", "old.txt"]);
    git(run.root, ["commit", "-q", "-m", "Restore the deleted path"]);
    const target = git(run.root, ["rev-parse", "HEAD"]);
    const { reply } = runWithFakeGit(
      {
        body: `import { finalizeLoop, readLoopLease } from ${JSON.stringify(libraryPath("loop-lease.ts"))};
const result = finalizeLoop(${JSON.stringify(run.author)}, ${JSON.stringify(run.lease.runId)}, ${JSON.stringify(CONTROLLER)}, "Inspect.");
console.log(JSON.stringify({
  recording: result.receipt.outcomeRecording?.status,
  stored: readLoopLease(${JSON.stringify(run.root)})?.shipmentOutcome != null,
}));`,
        failFlag: `rev-parse --verify --quiet ${target}:old.txt`,
        failure: { exitCode: 128, stderr: "lookup failed" },
        flag: `ls-tree ${target} -- old.txt`,
        lost: 40,
      },
      (clean) => cleanups.push(clean)
    );
    expect(reply).toEqual({ recording: "not-recorded", stored: false });
  });

  test("only a complete absence reply can prove a missing path, even with a newline", () => {
    const { root } = repository();
    const revision = git(root, ["rev-parse", "HEAD"]);
    const read = (lost: number) =>
      runWithFakeGit(
        {
          body: `import { targetTreeEntry } from ${JSON.stringify(libraryPath("loop-lease-shipment.ts"))};
try {
  const entry = targetTreeEntry(${JSON.stringify(root)}, ${JSON.stringify(revision)}, "two\\nlines");
  console.log(JSON.stringify({ entry }));
} catch (error) {
  console.log(JSON.stringify({ error: error.message }));
}`,
          flag: "cat-file --batch-check=%(objectname)",
          lost,
          mode: "nul:1",
        },
        (clean) => cleanups.push(clean)
      );
    expect(read(0).reply).toEqual({ entry: null });
    expect(read(1)).toEqual({ remaining: 0, reply: { entry: null } });
    expect(read(2).reply).toMatchObject({
      error: expect.stringContaining("retry the command"),
    });
  });

  test("loop draft-outcome never drafts a present file as deleted from a lost tree entry", () => {
    const run = shipFixture();
    const target = ship(run.root);
    const blob = git(run.root, ["rev-parse", `${target}:feature.txt`]);
    const draft = (lost: number) =>
      runWithFakeGit(
        {
          body: `import { draftShipmentOutcome } from ${JSON.stringify(libraryPath("shipment-outcome-draft.ts"))};
try {
  const drafted = draftShipmentOutcome(${JSON.stringify(run.root)}, ${JSON.stringify(run.lease.runId)});
  console.log(JSON.stringify({ finalPaths: drafted.draft.units[0]?.finalPaths ?? null }));
} catch (error) {
  console.log(JSON.stringify({ error: error.message }));
}
`,
          flag: "ls-tree",
          lost,
        },
        (cleanup) => cleanups.push(cleanup)
      );
    const whole = [{ entry: `100644:blob:${blob}`, path: "feature.txt" }];

    expect(draft(0).reply).toEqual({ finalPaths: whole });
    const once = draft(1);
    expect(once.remaining).toBe(0);
    expect(once.reply).toEqual({ finalPaths: whole });
    expect((draft(2).reply as { error?: string }).error).toContain(
      "retry the command"
    );
  });
});

const unitFrom = (
  template: ChangeUnit,
  id: string,
  title: string,
  paths: string[]
): ChangeUnit => ({
  ...template,
  dependencies: [],
  id,
  operations: ["commit"],
  outcome: `${title}.`,
  paths,
  requiredAuthority: ["local-write"],
  title,
});

describe("finalize never records an outcome for a held unit", () => {
  test("leaves the whole outcome for the agent even when every other unit is proven", () => {
    const fixture = repository();
    const { root } = fixture;
    git(root, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(root, [
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ]);
    git(root, ["switch", "-q", "-c", "work"]);
    writeFixture(root, "feature.txt", "draft feature\n");
    writeFixture(root, "role/check.ts", "export const check = 1;\n");
    const lease = startLoop(root, CONTROLLER, "ship");
    const opening = captureInventory(root);
    const preview = buildPreviewPlan(
      opening,
      opening,
      compareSnapshots(opening, opening)
    );
    const [template] = preview.units;
    if (!template) {
      throw new Error("Expected a previewed unit");
    }
    recordShipmentScope(root, lease.runId, CONTROLLER, {
      ...preview,
      units: [
        unitFrom(template, "feature", "Ship the feature", ["feature.txt"]),
        unitFrom(template, "role", "Add role checks", ["role/check.ts"]),
      ],
    });
    // The feature ships byte for byte through a prepared author.
    const prepared = prepareAgentWorktree(
      root,
      lease.runId,
      "delivery-author",
      "delivery"
    );
    writeFixture(prepared.path, "feature.txt", "draft feature\n");
    const target = commitAll(prepared.path, "Feature");
    git(root, ["update-ref", "refs/remotes/origin/main", target]);
    commitAll(root, "Work in progress");
    const request = {
      agentId: CONTROLLER,
      readinessEvidence: ["role: failed review."],
      reason: "Independent review found a defect.",
      runId: lease.runId,
      unitId: "role",
    };
    const observed = holdScopedUnit(root, request);
    holdScopedUnit(root, {
      ...request,
      approval: {
        approvalReference: "chat:user-approval-1",
        approvedBy: "repository-owner",
        observationDigest: observed.observationDigest,
      },
    });

    const result = finalizeLoop(root, lease.runId, CONTROLLER, "Held.");

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording).toEqual({
      reasons: [expect.stringContaining("unit(s) role are held")],
      status: "not-recorded",
    });
    expect(result.receipt.nextStep?.kind).toBe("outcome-missing");
    expect(result.receipt.heldUnits?.map((unit) => unit.unitId)).toEqual([
      "role",
    ]);
  });
});

const PROPOSAL = "group/project!7";
const AUTHOR = "delivery-author";
const AUTHOR_SESSION = { CLAUDE_CODE_SESSION_ID: "author-session" };

/**
 * A Ship run that starts clean, so its conserved scope has no unit, and
 * prepares one author whose committed head is recorded for review. The
 * caller reviews it, merges a head by moving the remote-tracking target, and
 * finalizes without recording an outcome. `seed` commits more of the target
 * before the run starts.
 */
const authorRun = (seed?: (root: string) => void) => {
  const fixture = repository();
  const { root } = fixture;
  seed?.(root);
  git(root, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(root, [
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  ]);
  // A clean start records its empty scope itself.
  const lease = startLoop(root, CONTROLLER, "ship");
  expect(lease.shipmentScope?.plan.units).toEqual([]);
  const prepared = prepareAgentWorktree(root, lease.runId, AUTHOR, "delivery");
  writeFixture(prepared.path, "feature.txt", "reviewed feature\n");
  const head = commitAll(prepared.path, "Feature");
  attestCommits({
    agent: "model-alpha",
    commits: [head],
    environment: AUTHOR_SESSION,
    instance: "author-instance",
    logicalId: AUTHOR,
    repositoryPath: prepared.path,
  });
  recordProposalAuthors({
    base: lease.targetRevision,
    environment: AUTHOR_SESSION,
    head,
    proposalId: PROPOSAL,
    repositoryPath: prepared.path,
  });
  return { ...fixture, author: prepared.path, head, lease };
};

// An independent review of `head`, in another instance and harness.
const review = (cwd: string, head: string, verdict: "clean" | "findings") =>
  recordReviewAttempt({
    attemptId: randomUUID(),
    head,
    proposalId: PROPOSAL,
    receipt: {
      effort: "xhigh",
      effortSource: "configured",
      findingsCount: verdict === "clean" ? 0 : 1,
      requested: { effort: "xhigh", harness: "codex", model: "model-beta" },
      verdict,
      verified: {
        agent: "model-beta",
        harness: "codex",
        instance: "reviewer-instance",
        session: "reviewer-thread",
      },
    },
    repositoryPath: cwd,
  });

const merge = (root: string, head: string): void => {
  git(root, ["update-ref", "refs/remotes/origin/main", head]);
};

// A clean review by another instance of the author's own model and harness:
// the default gate accepts it, and an adversarial one does not.
const sameModelReview = (cwd: string, head: string) =>
  recordReviewAttempt({
    attemptId: randomUUID(),
    head,
    proposalId: PROPOSAL,
    receipt: {
      effort: "xhigh",
      effortSource: "configured",
      findingsCount: 0,
      requested: {
        effort: "xhigh",
        harness: "claude-code",
        model: "model-alpha",
      },
      verdict: "clean",
      verified: {
        agent: "model-alpha",
        harness: "claude-code",
        instance: "reviewer-instance",
        session: "reviewer-session",
      },
    },
    repositoryPath: cwd,
  });

// The run's request: it makes the review gate adversarial for this run.
const ADVERSARIAL_REQUEST = parseAuthoringRequest(
  JSON.stringify({
    harnesses: {},
    roles: { review: { adversarial: true, harness: "running" } },
    schemaVersion: 1,
  })
);

// The next step when finalize kept an author's checkout for a retry with the
// run's request.
const RETRY_STEP =
  /^Finalize could not prove the shipment outcome itself: pass the run's --authoring-request to loop finalize/u;

// A request that defines nothing, so the saved settings are the run's gate.
const SAVED_GATE_REQUEST = parseAuthoringRequest(
  JSON.stringify({ harnesses: {}, roles: {}, schemaVersion: 1 })
);

describe("finalize records target changes the run's reviewed authors brought in", () => {
  test("records a committed author's reviewed, merged head as additional paths and closes verified", () => {
    const run = authorRun();
    const reviewed = review(run.author, run.head, "clean");
    expect(reviewed.attempt.accepted).toBe(true);
    merge(run.root, run.head);
    const blob = git(run.root, ["rev-parse", `${run.head}:feature.txt`]);

    const result = finalizeLoop(
      run.root,
      run.lease.runId,
      CONTROLLER,
      "Merged the reviewed head."
    );

    expect(result.outcome).toBe("completed");
    expect(result.receipt).toMatchObject({
      deliveryStatus: "verified",
      outcomeRecording: { status: "recorded", units: [] },
      shipmentStatus: "closed",
    });
    const stored = archived(result.receiptPath).lease.shipmentOutcome?.receipt;
    expect(stored?.units).toEqual([]);
    expect(stored?.additionalPaths).toEqual([
      {
        classification: "external-target-change",
        entry: `100644:blob:${blob}`,
        path: "feature.txt",
        reason: expect.stringContaining(reviewed.attempt.attemptId),
      },
    ]);
    const reason = stored?.additionalPaths[0]?.reason ?? "";
    expect(reason).toContain(AUTHOR);
    expect(reason).toContain(run.head.slice(0, 12));
    expect(reason).toContain(PROPOSAL);
    expect(result.cleanup.removedWorktrees).toEqual([]);
    expect(existsSync(run.author)).toBe(true);
  });

  test("leaves the outcome when a change from outside the run also reached the target", () => {
    const run = authorRun();
    review(run.author, run.head, "clean");
    // Another person's change lands on the target beside the merge.
    writeFixture(run.root, "other.txt", "another person's change\n");
    commitAll(run.root, "Another change");
    git(run.root, ["merge", "-q", "--no-edit", run.head]);
    merge(run.root, git(run.root, ["rev-parse", "HEAD"]));

    const result = finalizeLoop(
      run.root,
      run.lease.runId,
      CONTROLLER,
      "Merged."
    );

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(run.root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording).toEqual({
      reasons: [expect.stringContaining("(other.txt)")],
      status: "not-recorded",
    });
  });

  test("leaves the outcome when the merged head has a commit after the reviewed one", () => {
    const run = authorRun();
    review(run.author, run.head, "clean");
    writeFixture(run.author, "feature.txt", "changed after review\n");
    merge(run.root, commitAll(run.author, "Unreviewed change"));

    const result = finalizeLoop(
      run.root,
      run.lease.runId,
      CONTROLLER,
      "Merged."
    );

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(run.root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording).toEqual({
      reasons: [
        expect.stringContaining("the scope has no unit to deliver"),
        expect.stringContaining("(feature.txt)"),
      ],
      status: "not-recorded",
    });
  });

  test("keeps the outcome manual when the run's request rejects a review, as resume does", () => {
    const run = authorRun();
    expect(sameModelReview(run.author, run.head).attempt.accepted).toBe(true);
    // Pause, then resume under the run's adversarial request: resume
    // rejects the attempt.
    finalizeLoop(run.root, run.lease.runId, CONTROLLER, "Ask first.", {
      awaitingUser: ["Merge the proposal?"],
    });
    let resumed: ReviewLedgerResumeState | null = null;
    startLoop(run.root, "controller-2", "resume", undefined, {
      onReviewLedger: (state) => {
        resumed = state;
      },
      request: ADVERSARIAL_REQUEST,
    });
    expect(
      (resumed as unknown as ReviewLedgerResumeState).proposals[0]
    ).toMatchObject({
      attempts: [
        { revalidated: false, revalidationReason: "reviewer-not-distinct" },
      ],
      reviewedAttemptId: null,
    });
    merge(run.root, run.head);

    const result = finalizeLoop(
      run.root,
      run.lease.runId,
      "controller-2",
      "Merged.",
      { authoringRequest: ADVERSARIAL_REQUEST }
    );

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(run.root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording).toEqual({
      reasons: [
        expect.stringContaining("the scope has no unit to deliver"),
        expect.stringContaining("(feature.txt)"),
      ],
      status: "not-recorded",
    });
    // The request was applied, never saved.
    expect(existsSync(join(run.root, ".simple-changes-authoring.json"))).toBe(
      false
    );
  });

  test("without the run's request, counts only a review that passes the gate a request can set, and says to pass it", () => {
    const run = authorRun();
    const reviewed = sameModelReview(run.author, run.head);
    merge(run.root, run.head);

    const result = finalizeLoop(
      run.root,
      run.lease.runId,
      CONTROLLER,
      "Merged."
    );

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(run.root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording).toEqual({
      keptForRetry: [run.author],
      reasons: [
        expect.stringContaining(
          `review attempt(s) ${reviewed.attempt.attemptId}`
        ),
        expect.stringContaining("the scope has no unit to deliver"),
        expect.stringContaining("(feature.txt)"),
      ],
      status: "not-recorded",
    });
    expect(
      result.receipt.outcomeRecording?.status === "not-recorded" &&
        result.receipt.outcomeRecording.reasons[0]
    ).toStartWith("pass the run's --authoring-request to loop finalize");
  });

  test("records a review the run's own request accepts under the saved gate", () => {
    const run = authorRun();
    const reviewed = sameModelReview(run.author, run.head);
    merge(run.root, run.head);

    const result = finalizeLoop(
      run.root,
      run.lease.runId,
      CONTROLLER,
      "Merged.",
      { authoringRequest: SAVED_GATE_REQUEST }
    );

    expect(result.outcome).toBe("completed");
    expect(result.receipt.outcomeRecording?.status).toBe("recorded");
    expect(
      archived(result.receiptPath).lease.shipmentOutcome?.receipt
        .additionalPaths[0]?.reason
    ).toContain(reviewed.attempt.attemptId);
  });

  test("loop finalize refuses an invalid --authoring-request before it changes anything", () => {
    const { author, lease, root } = shipFixture();
    ship(root);

    const result = runFinalizeCli(author, [
      "--run-id",
      lease.runId,
      "--agent-id",
      CONTROLLER,
      "--reason",
      "Shipped.",
      "--authoring-request",
      "{not json",
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("--authoring-request must be JSON");
    expect(readLoopLease(root)?.runId).toBe(lease.runId);
    expect(readLoopLease(root)?.shipmentOutcome).toBeUndefined();
  });

  test("leaves the outcome while the author's checkout has work the target lacks, and names the checkout", () => {
    const run = authorRun();
    review(run.author, run.head, "clean");
    merge(run.root, run.head);
    // The author started more work after its reviewed head merged.
    writeFixture(run.author, "unfinished.txt", "unfinished work\n");

    const result = finalizeLoop(
      run.root,
      run.lease.runId,
      CONTROLLER,
      "Merged."
    );

    expect(result.outcome).toBe("relinquished");
    expect(result.receipt).toMatchObject({
      deliveryStatus: "unverified",
      shipmentStatus: "open",
    });
    expect(readLoopLease(run.root)?.shipmentOutcome).toBeUndefined();
    const recording = result.receipt.outcomeRecording;
    expect(recording?.status).toBe("not-recorded");
    const [first] =
      recording?.status === "not-recorded" ? recording.reasons : [];
    expect(first).toContain(run.author);
    expect(first).toContain(AUTHOR);
    expect(result.receipt.nextStep?.summary).toContain(run.author);
    expect(readFileSync(join(run.author, "unfinished.txt"), "utf8")).toBe(
      "unfinished work\n"
    );
  });

  test("never verifies a recorded outcome's delivery while a run author's checkout has work the target lacks", () => {
    const run = authorRun();
    review(run.author, run.head, "clean");
    merge(run.root, run.head);
    writeFixture(run.author, "unfinished.txt", "unfinished work\n");
    const blob = git(run.root, ["rev-parse", `${run.head}:feature.txt`]);
    // The agent records the merge itself, as loop record-outcome would.
    recordShipmentOutcome(run.root, run.lease.runId, CONTROLLER, {
      additionalPaths: [
        {
          classification: "external-target-change",
          entry: `100644:blob:${blob}`,
          path: "feature.txt",
          reason: "Merged reviewed head of the run's author.",
        },
      ],
      runId: run.lease.runId,
      schemaVersion: 1,
      targetRevision: run.head,
      units: [],
    } satisfies ShipmentOutcomeReceipt);

    const result = finalizeLoop(
      run.root,
      run.lease.runId,
      CONTROLLER,
      "Merged."
    );

    expect(result.outcome).toBe("relinquished");
    expect(result.receipt).toMatchObject({
      deliveryStatus: "unverified",
      shipmentStatus: "open",
    });
    expect(existsSync(join(run.author, "unfinished.txt"))).toBe(true);
  });

  test("keeps the author's checkout for a retry with the run's request, and the next step leads with it", () => {
    const run = authorRun();
    sameModelReview(run.author, run.head);
    merge(run.root, run.head);

    const result = finalizeLoop(
      run.root,
      run.lease.runId,
      CONTROLLER,
      "Merged."
    );

    expect(result.outcome).toBe("relinquished");
    const recording = result.receipt.outcomeRecording;
    expect(recording).toMatchObject({
      keptForRetry: [run.author],
      status: "not-recorded",
    });
    // Cleanup kept the checkout whose head a retry attributes.
    expect(result.cleanup.removedWorktrees).not.toContain(run.author);
    expect(existsSync(run.author)).toBe(true);
    expect(result.receipt.nextStep).toEqual({
      command: `simple-changes loop start --mode resume --agent-id controller --authoring-request @<request.json> --repo ${fixtureWord(run.root)}`,
      kind: "outcome-missing",
      summary: expect.stringMatching(RETRY_STEP),
    });

    // The retry the step names records the outcome.
    startLoop(run.root, "controller-2", "resume", undefined, {
      request: SAVED_GATE_REQUEST,
    });
    const retried = finalizeLoop(
      run.root,
      run.lease.runId,
      "controller-2",
      "Merged.",
      { authoringRequest: SAVED_GATE_REQUEST }
    );

    expect(retried.outcome).toBe("completed");
    expect(retried.receipt.outcomeRecording?.status).toBe("recorded");
    expect(retried.cleanup.removedWorktrees).toEqual([]);
    expect(existsSync(run.author)).toBe(true);
  });

  test("leaves the outcome when the review found problems", () => {
    const run = authorRun();
    review(run.author, run.head, "findings");
    merge(run.root, run.head);

    const result = finalizeLoop(
      run.root,
      run.lease.runId,
      CONTROLLER,
      "Merged."
    );

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(run.root)?.shipmentOutcome).toBeUndefined();
    expect(result.receipt.outcomeRecording?.status).toBe("not-recorded");
    expect(result.receipt.nextStep?.kind).toBe("outcome-missing");
  });
});

// Runs finalize in a child whose Git loses `lost` answers to the status of
// `checkout` (see fake-git.ts), or cuts them short as `mode` says, and
// returns what finalize decided.
const finalizeWithLostStatus = (
  repositoryPath: string,
  runId: string,
  checkout: string,
  lost: number,
  mode: FakeGitLoss = "empty"
) =>
  finalizeWithFakeGit(repositoryPath, runId, `${checkout} status`, lost, mode);

// Finalizes in a child whose Git loses `lost` answers to calls naming
// `flag` (see fake-git.ts), and returns what the receipt says.
const finalizeWithFakeGit = (
  repositoryPath: string,
  runId: string,
  flag: string,
  lost: number,
  mode: FakeGitLoss = "empty"
) =>
  runWithFakeGit(
    {
      body: `import { finalizeLoop, readLoopLease } from ${JSON.stringify(libraryPath("loop-lease.ts"))};
const result = finalizeLoop(${JSON.stringify(repositoryPath)}, ${JSON.stringify(runId)}, ${JSON.stringify(CONTROLLER)}, "Merged.");
console.log(JSON.stringify({
  blockers: result.blockers,
  deliveryStatus: result.receipt.deliveryStatus,
  nextStep: result.receipt.nextStep ?? null,
  outcome: result.outcome,
  recording: result.receipt.outcomeRecording ?? null,
  shipmentStatus: result.receipt.shipmentStatus,
  stored: readLoopLease(${JSON.stringify(repositoryPath)})?.shipmentOutcome ?? null,
}));
`,
      flag,
      lost,
      mode,
    },
    (cleanup) => cleanups.push(cleanup)
  ).reply as {
    blockers: string[];
    deliveryStatus: string;
    nextStep: { command: string | null; kind: string; summary: string } | null;
    outcome: string;
    recording: { reasons?: string[]; status: string } | null;
    shipmentStatus: string;
    stored: unknown;
  };

describe("the automatic outcome and verified delivery with a lost status answer", () => {
  // An empty status answer cannot be told from a lost one, so a checkout
  // counts as clean only when Git's exit codes confirm nothing is staged,
  // unstaged or untracked.
  test("a lost status answer never lets a run author's unfinished checkout attribute its head", () => {
    for (const lost of [1, 40]) {
      const run = authorRun();
      review(run.author, run.head, "clean");
      merge(run.root, run.head);
      writeFixture(run.author, "unfinished.txt", "unfinished work\n");

      const reply = finalizeWithLostStatus(
        run.root,
        run.lease.runId,
        run.author,
        lost
      );

      expect(reply).toMatchObject({
        deliveryStatus: "unverified",
        outcome: "relinquished",
        recording: { status: "not-recorded" },
        stored: null,
      });
      expect(reply.recording?.reasons?.[0]).toContain(run.author);
      expect(readFileSync(join(run.author, "unfinished.txt"), "utf8")).toBe(
        "unfinished work\n"
      );
    }
  });

  test("a claimed run author's checkout with its status lost throughout never closes as verified delivery", () => {
    const run = authorRun();
    review(run.author, run.head, "clean");
    merge(run.root, run.head);
    writeFixture(run.author, "unfinished.txt", "unfinished work\n");
    const blob = git(run.root, ["rev-parse", `${run.head}:feature.txt`]);
    recordShipmentOutcome(run.root, run.lease.runId, CONTROLLER, {
      additionalPaths: [
        {
          classification: "external-target-change",
          entry: `100644:blob:${blob}`,
          path: "feature.txt",
          reason: "Merged reviewed head of the run's author.",
        },
      ],
      runId: run.lease.runId,
      schemaVersion: 1,
      targetRevision: run.head,
      units: [],
    } satisfies ShipmentOutcomeReceipt);
    // The author's active claim keeps cleanup from trying the checkout.
    claimWorktree(run.root, AUTHOR, run.author, "codex");

    const reply = finalizeWithLostStatus(
      run.root,
      run.lease.runId,
      run.author,
      40
    );

    expect(reply).toMatchObject({
      deliveryStatus: "unverified",
      outcome: "relinquished",
    });
    expect(existsSync(join(run.author, "unfinished.txt"))).toBe(true);
  });

  test("a unit source's lost status never reads as its shipped head", () => {
    const { author, lease, root } = shipFixture();
    ship(root);
    writeFixture(author, "unfinished.txt", "new source work\n");

    const reply = finalizeWithLostStatus(author, lease.runId, author, 40);

    expect(reply).toMatchObject({
      deliveryStatus: "unverified",
      outcome: "relinquished",
      recording: {
        reasons: [expect.stringContaining("does not show its shipped head")],
        status: "not-recorded",
      },
      stored: null,
    });
    expect(readFileSync(join(author, "unfinished.txt"), "utf8")).toBe(
      "new source work\n"
    );
  });

  test("a primary checkout's lost status never closes the run", () => {
    const run = authorRun();
    review(run.author, run.head, "clean");
    merge(run.root, run.head);
    writeFixture(run.root, "stray.txt", "work in the primary\n");

    const reply = finalizeWithLostStatus(
      run.root,
      run.lease.runId,
      run.root,
      40
    );

    expect(reply.outcome).toBe("relinquished");
    expect(reply.blockers).toContainEqual(
      expect.stringContaining(`Clean primary checkout ${run.root}`)
    );
    expect(readFileSync(join(run.root, "stray.txt"), "utf8")).toBe(
      "work in the primary\n"
    );
  });
});

// Why finalize does not count a primary whose status may have been cut.
const CUT_PRIMARY_REASON = "is not proven to hold only what its status listed";

describe("a primary status cut at an entry's end never proves the primary unchanged", () => {
  // The fixture's primary keeps the preserved personal.txt, and new,
  // unclassified work sorts after it, so a status cut after its first entry
  // lists only the preserved file and matches the baseline's digest.
  const unfinishedPrimary = () => {
    const fixture = shipFixture();
    const target = ship(fixture.root);
    writeFixture(fixture.root, "zz-unfinished.txt", "unfinished work\n");
    return { ...fixture, target };
  };
  const expectBothFilesKept = (root: string) => {
    expect(readFileSync(join(root, "personal.txt"), "utf8")).toBe(
      "unrelated work\n"
    );
    expect(readFileSync(join(root, "zz-unfinished.txt"), "utf8")).toBe(
      "unfinished work\n"
    );
  };

  test("records no outcome, keeps delivery unverified and the shipment open, and says why", () => {
    const { author, lease, root } = unfinishedPrimary();

    const reply = finalizeWithLostStatus(
      author,
      lease.runId,
      root,
      40,
      "nul:1"
    );

    expect(reply).toMatchObject({
      deliveryStatus: "unverified",
      outcome: "relinquished",
      recording: { status: "not-recorded" },
      shipmentStatus: "open",
      stored: null,
    });
    expect(reply.recording?.reasons?.[0]).toContain(root);
    expect(reply.recording?.reasons?.[0]).toContain(CUT_PRIMARY_REASON);
    expect(reply.nextStep?.kind).toBe("outcome-missing");
    expect(reply.nextStep?.summary).toContain(CUT_PRIMARY_REASON);
    expect(reply.nextStep?.command).toContain("loop draft-outcome");
    expectBothFilesKept(root);
  });

  test("never closes a recorded outcome as verified, and says why", () => {
    const { author, lease, plan, root, target } = unfinishedPrimary();
    const blob = git(root, ["rev-parse", `${target}:feature.txt`]);
    recordShipmentOutcome(author, lease.runId, CONTROLLER, {
      additionalPaths: [],
      runId: lease.runId,
      schemaVersion: 1,
      targetRevision: target,
      units: plan.units.map((unit) => ({
        disposition: "delivered",
        evidence: ["Reviewed at the final target."],
        finalPaths: [{ entry: `100644:blob:${blob}`, path: "feature.txt" }],
        originalPaths: [],
        summary: "Feature integrated",
        unitId: unit.id,
      })),
    });

    const reply = finalizeWithLostStatus(
      author,
      lease.runId,
      root,
      40,
      "nul:1"
    );

    expect(reply).toMatchObject({
      deliveryStatus: "unverified",
      outcome: "relinquished",
      shipmentStatus: "open",
    });
    // The reason stays on the receipt. The shipment moved the primary, and
    // only a verified delivery accepts that, so the step repairs the
    // manifest first, as it does when the status arrives whole.
    expect(reply.blockers).toContainEqual(
      expect.stringContaining(`${root} ${CUT_PRIMARY_REASON}`)
    );
    expect(reply.blockers).toContainEqual(
      `manifest violations: preserved-worktree-changed:${root}`
    );
    expect(reply.nextStep?.kind).toBe("manifest-violations");
    expect(reply.nextStep?.command).toContain("loop start --mode resume");
    expectBothFilesKept(root);
  });

  test("with every answer kept, an unchanged preserved primary closes verified and one with more work stays open (control)", () => {
    const unchanged = shipFixture();
    ship(unchanged.root);
    const closed = finalizeWithLostStatus(
      unchanged.author,
      unchanged.lease.runId,
      unchanged.root,
      0
    );
    expect(closed).toMatchObject({
      deliveryStatus: "verified",
      outcome: "completed",
      recording: { status: "recorded" },
      shipmentStatus: "closed",
    });

    const { author, lease, root } = unfinishedPrimary();
    const open = finalizeWithLostStatus(author, lease.runId, root, 0);
    expect(open).toMatchObject({
      deliveryStatus: "unverified",
      outcome: "relinquished",
      recording: { status: "not-recorded" },
      shipmentStatus: "open",
      stored: null,
    });
    expectBothFilesKept(root);
  });

  test("a clean primary still records the outcome and closes verified with its status cut", () => {
    const run = authorRun();
    review(run.author, run.head, "clean");
    merge(run.root, run.head);

    const reply = finalizeWithLostStatus(
      run.root,
      run.lease.runId,
      run.root,
      40,
      "nul:1"
    );

    expect(reply).toMatchObject({
      deliveryStatus: "verified",
      outcome: "completed",
      recording: { status: "recorded" },
      shipmentStatus: "closed",
    });
    expect(reply.nextStep).toBeNull();
  });
});

// Why finalize does not count a primary that differs from its baseline, one
// whose baseline has no identity evidence, and one it cannot compare.
const CHANGED_PRIMARY_REASON =
  "has changes not proven unchanged from the run's baseline";
const UNRECORDED_PRIMARY_REASON =
  "has changes whose baseline this run recorded without identity evidence";
const INCOMPARABLE_PRIMARY_REASON =
  "holds a change whose identity cannot be compared";

describe("finalize proves a dirty primary unchanged by the identity loop start recorded", () => {
  // Each fixture preserves personal.txt in the primary, ships the author's
  // scoped feature, then changes personal.txt in a way its change digest
  // cannot see before finalizing.
  const changedPrimary = (
    personal: (root: string) => void,
    change: (root: string) => void
  ) => {
    const fixture = shipFixture(undefined, undefined, personal);
    ship(fixture.root);
    const before = captureInventory(fixture.root).worktrees.find(
      (worktree) => worktree.isPrimary
    )?.changeDigest;
    change(fixture.root);
    const after = captureInventory(fixture.root).worktrees.find(
      (worktree) => worktree.isPrimary
    )?.changeDigest;
    // The change digest alone cannot tell.
    expect(after).toBe(before);
    return fixture;
  };
  const link = (target: string | Buffer) => (root: string) =>
    symlinkSync(target, join(root, "personal.txt"));
  const relink = (target: string | Buffer) => (root: string) => {
    rmSync(join(root, "personal.txt"));
    symlinkSync(target, join(root, "personal.txt"));
  };
  const expectKeptOpen = (
    result: ReturnType<typeof finalizeLoop>,
    root: string,
    reason: string
  ) => {
    expect(result.outcome).toBe("relinquished");
    expect(result.receipt).toMatchObject({
      deliveryStatus: "unverified",
      outcomeRecording: { status: "not-recorded" },
      shipmentStatus: "open",
    });
    const recording = result.receipt.outcomeRecording;
    expect(
      recording?.status === "not-recorded" ? recording.reasons[0] : ""
    ).toContain(`${root} ${reason}`);
    expect(result.receipt.nextStep?.summary).toContain(reason);
    expect(readLoopLease(root)?.shipmentOutcome).toBeUndefined();
  };
  const finalize = (fixture: ReturnType<typeof shipFixture>) =>
    finalizeLoop(fixture.author, fixture.lease.runId, CONTROLLER, "Shipped.");

  test("a retargeted dangling link keeps the run open with delivery unverified", () => {
    const fixture = changedPrimary(link("missing-a"), relink("missing-b"));

    expectKeptOpen(finalize(fixture), fixture.root, CHANGED_PRIMARY_REASON);
    expect(readlinkSync(join(fixture.root, "personal.txt"))).toBe("missing-b");
  });

  test("retargeting a dangling link to a byte-distinct spelling keeps the run open", () => {
    const bytes = (last: number) =>
      Buffer.concat([Buffer.from("missing-"), Buffer.from([last])]);
    // Windows link creation accepts Unicode, not arbitrary POSIX bytes.
    // Use two canonically equivalent spellings whose UTF-8 encodings differ.
    const fixture =
      process.platform === "win32"
        ? changedPrimary(link("missing-\u00e9"), relink("missing-e\u0301"))
        : changedPrimary(link(bytes(0x80)), relink(bytes(0x81)));

    expectKeptOpen(finalize(fixture), fixture.root, CHANGED_PRIMARY_REASON);
  });

  test("a same-content mode change keeps the run open", () => {
    const fixture = changedPrimary(
      (root) => {
        writeFixture(root, "personal.txt", "unrelated work\n");
        chmodSync(join(root, "personal.txt"), 0o644);
      },
      (root) => {
        const path = join(root, "personal.txt");
        const before = lstatSync(path).mode;
        // Windows exposes the read-only attribute, not the executable bit.
        chmodSync(path, process.platform === "win32" ? 0o444 : 0o755);
        expect(lstatSync(path).mode).not.toBe(before);
      }
    );

    expectKeptOpen(finalize(fixture), fixture.root, CHANGED_PRIMARY_REASON);
  });

  test("an index-mode-only change keeps the run open", () => {
    const fixture = changedPrimary(
      (root) => {
        git(root, ["config", "core.fileMode", "false"]);
        writeFixture(root, "personal.txt", "unrelated work\n");
        git(root, ["add", "personal.txt"]);
      },
      (root) => git(root, ["update-index", "--chmod=+x", "personal.txt"])
    );

    expectKeptOpen(finalize(fixture), fixture.root, CHANGED_PRIMARY_REASON);
  });

  test("dangling, live, file and absent transitions keep the run open", () => {
    const transitions: [(root: string) => void, (root: string) => void][] = [
      // The link's target, outside the checkout, appears.
      [
        link("../outside"),
        (root) => writeFileSync(join(root, "..", "outside"), "live\n"),
      ],
      [
        link("missing"),
        (root) => {
          rmSync(join(root, "personal.txt"));
          writeFixture(root, "personal.txt", "missing");
        },
      ],
      [link("missing"), (root) => rmSync(join(root, "personal.txt"))],
    ];
    for (const [personal, change] of transitions) {
      const fixture = shipFixture(undefined, undefined, personal);
      ship(fixture.root);
      change(fixture.root);
      const result = finalize(fixture);
      expect(result.outcome).toBe("relinquished");
      expect(result.receipt.deliveryStatus).toBe("unverified");
      expect(readLoopLease(fixture.root)?.shipmentOutcome).toBeUndefined();
    }
  });

  test("an unchanged preserved dangling link still records the outcome and closes verified (control)", () => {
    const fixture = shipFixture(undefined, undefined, link("missing-a"));
    ship(fixture.root);

    const result = finalize(fixture);

    expect(result.outcome).toBe("completed");
    expect(result.receipt).toMatchObject({
      deliveryStatus: "verified",
      outcomeRecording: { status: "recorded" },
      shipmentStatus: "closed",
    });
    expect(readlinkSync(join(fixture.root, "personal.txt"))).toBe("missing-a");
  });

  test("a preserved entry Git is told to look away from is never proven unchanged", () => {
    const fixture = changedPrimary(
      (root) => {
        writeFixture(root, "personal.txt", "unrelated work\n");
        git(root, ["add", "personal.txt"]);
        git(root, ["update-index", "--assume-unchanged", "personal.txt"]);
      },
      () => undefined
    );

    expectKeptOpen(
      finalize(fixture),
      fixture.root,
      INCOMPARABLE_PRIMARY_REASON
    );
  });
});

describe("a run an older Simple Changes started, without identity evidence", () => {
  // The lease and every other record keep their shape, so removing the
  // identity file leaves exactly the state a 0.33.0 loop start writes.
  const withoutEvidence = (lease: LoopLease) =>
    rmSync(
      join(
        lease.commonGitDirectory,
        "simple-changes",
        "worktree-identity",
        `${lease.runId}.json`
      ),
      { force: true }
    );

  test("an unchanged dirty primary stays open, says why, and finalize records no evidence", () => {
    const { author, lease, root } = shipFixture();
    withoutEvidence(lease);
    ship(root);

    const result = finalizeLoop(author, lease.runId, CONTROLLER, "Shipped.");

    expect(result.outcome).toBe("relinquished");
    expect(result.receipt).toMatchObject({
      deliveryStatus: "unverified",
      outcomeRecording: { status: "not-recorded" },
      shipmentStatus: "open",
    });
    const recording = result.receipt.outcomeRecording;
    expect(
      recording?.status === "not-recorded" ? recording.reasons[0] : ""
    ).toContain(`${root} ${UNRECORDED_PRIMARY_REASON}`);
    expect(result.receipt.nextStep).toMatchObject({
      command: expect.stringContaining("loop draft-outcome"),
      kind: "outcome-missing",
      summary: expect.stringContaining(UNRECORDED_PRIMARY_REASON),
    });
    expect(
      existsSync(
        join(
          lease.commonGitDirectory,
          "simple-changes",
          "worktree-identity",
          `${lease.runId}.json`
        )
      )
    ).toBe(false);
    expect(readFileSync(join(root, "personal.txt"), "utf8")).toBe(
      "unrelated work\n"
    );
  });

  test("a clean primary still records the outcome and closes verified", () => {
    const run = authorRun();
    withoutEvidence(run.lease);
    review(run.author, run.head, "clean");
    merge(run.root, run.head);

    const result = finalizeLoop(
      run.root,
      run.lease.runId,
      CONTROLLER,
      "Merged."
    );

    expect(result.outcome).toBe("completed");
    expect(result.receipt).toMatchObject({
      deliveryStatus: "verified",
      outcomeRecording: { status: "recorded" },
      shipmentStatus: "closed",
    });
  });
});

/**
 * Prepares a run author that commits `file` and records its head for review
 * as `proposalId`.
 */
const preparedAuthor = (
  root: string,
  runId: string,
  agentId: string,
  file: string,
  proposalId: string,
  base: string
) => {
  const prepared = prepareAgentWorktree(root, runId, agentId, agentId);
  writeFixture(prepared.path, file, `${agentId}'s change\n`);
  const head = commitAll(prepared.path, `Change ${file}`);
  const environment = { CLAUDE_CODE_SESSION_ID: `${agentId}-session` };
  attestCommits({
    agent: "model-alpha",
    commits: [head],
    environment,
    instance: `${agentId}-instance`,
    logicalId: agentId,
    repositoryPath: prepared.path,
  });
  recordProposalAuthors({
    base,
    environment,
    head,
    proposalId,
    repositoryPath: prepared.path,
  });
  return { head, path: prepared.path, proposalId };
};

// A clean review of `head` as `proposalId`: by another model and harness,
// which passes an adversarial gate, or by another instance of the author's
// own, which only the default gate accepts.
const reviewAs = (
  cwd: string,
  proposalId: string,
  head: string,
  reviewer: "other-model" | "same-model"
) =>
  recordReviewAttempt({
    attemptId: randomUUID(),
    head,
    proposalId,
    receipt: {
      effort: "xhigh",
      effortSource: "configured",
      findingsCount: 0,
      requested: {
        effort: "xhigh",
        harness: reviewer === "other-model" ? "codex" : "claude-code",
        model: reviewer === "other-model" ? "model-beta" : "model-alpha",
      },
      verdict: "clean",
      verified: {
        agent: reviewer === "other-model" ? "model-beta" : "model-alpha",
        harness: reviewer === "other-model" ? "codex" : "claude-code",
        instance: "reviewer-instance",
        session: "reviewer-session",
      },
    },
    repositoryPath: cwd,
  });

describe("a retry with the run's request keeps every author checkout the outcome needs", () => {
  test("keeps an attributed author's checkout beside one that needs the request, and the retry records both", () => {
    const fixture = repository();
    const { root } = fixture;
    git(root, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(root, [
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ]);
    const lease = startLoop(root, CONTROLLER, "ship");
    const first = preparedAuthor(
      root,
      lease.runId,
      "author-a",
      "a.txt",
      "group/project!1",
      lease.targetRevision
    );
    const second = preparedAuthor(
      root,
      lease.runId,
      "author-b",
      "b.txt",
      "group/project!2",
      lease.targetRevision
    );
    // A's review passes the adversarial gate; B's counts only under the
    // saved gate, so B needs the run's request.
    expect(
      reviewAs(first.path, first.proposalId, first.head, "other-model").attempt
        .accepted
    ).toBe(true);
    expect(
      reviewAs(second.path, second.proposalId, second.head, "same-model")
        .attempt.accepted
    ).toBe(true);
    const target = git(root, [
      "commit-tree",
      "-p",
      first.head,
      "-p",
      second.head,
      "-m",
      "Merge both authors",
      git(root, [
        "merge-tree",
        "--write-tree",
        "--allow-unrelated-histories",
        first.head,
        second.head,
      ]),
    ]);
    merge(root, target);

    const result = finalizeLoop(root, lease.runId, CONTROLLER, "Merged.");

    expect(result.outcome).toBe("relinquished");
    expect(readLoopLease(root)?.shipmentOutcome).toBeUndefined();
    const recording = result.receipt.outcomeRecording;
    expect(recording?.status).toBe("not-recorded");
    expect(
      recording?.status === "not-recorded"
        ? [...(recording.keptForRetry ?? [])].sort()
        : null
    ).toEqual([first.path, second.path].sort());
    expect(existsSync(first.path)).toBe(true);
    expect(existsSync(second.path)).toBe(true);

    // The retry the step names records the whole outcome, and cleanup then
    // removes both kept checkouts.
    startLoop(root, "controller-2", "resume", undefined, {
      request: SAVED_GATE_REQUEST,
    });
    const retried = finalizeLoop(root, lease.runId, "controller-2", "Merged.", {
      authoringRequest: SAVED_GATE_REQUEST,
    });

    expect(retried.outcome).toBe("completed");
    expect(retried.receipt.outcomeRecording?.status).toBe("recorded");
    expect(
      archived(retried.receiptPath)
        .lease.shipmentOutcome?.receipt.additionalPaths.map((item) => item.path)
        .sort()
    ).toEqual(["a.txt", "b.txt"]);
    expect(retried.cleanup.removedWorktrees).toEqual([]);
    expect(existsSync(first.path)).toBe(true);
    expect(existsSync(second.path)).toBe(true);
  });
});

// Every listing of the index, whole or for some paths.
const INDEX_LISTING = "--stage -v -z";

// Why finalize does not count a primary whose index may hide a change.
const INDEX_PRIMARY_REASON =
  "is not proven to hide no change from Git's status";

describe("finalize never closes over an edit Git is told to look away from", () => {
  // A tracked file, clean when the run starts, is marked and then edited
  // once the work has shipped. Status, diff and their exit codes never see
  // the edit, and no status lists the file.
  const FLAGS = ["--assume-unchanged", "--skip-worktree"] as const;
  const hide = (checkout: string, flag: string, path = "README.md") => {
    git(checkout, ["update-index", flag, path]);
    writeFixture(checkout, path, "hidden edit\n");
    expect(git(checkout, ["status", "--porcelain"])).not.toContain(path);
  };
  const expectKept = (checkout: string, path = "README.md") =>
    expect(readFileSync(join(checkout, path), "utf8")).toBe("hidden edit\n");
  const summary = (result: ReturnType<typeof finalizeLoop>) => ({
    deliveryStatus: result.receipt.deliveryStatus,
    outcome: result.outcome,
    shipmentStatus: result.receipt.shipmentStatus,
  });
  const OPEN = {
    deliveryStatus: "unverified",
    outcome: "relinquished",
    shipmentStatus: "open",
  } as const;

  test("a preserved dirty primary with a hidden edit outside its listed paths stays open, and says why", () => {
    for (const flag of FLAGS) {
      const fixture = shipFixture();
      ship(fixture.root);
      hide(fixture.root, flag);

      const result = finalizeLoop(
        fixture.author,
        fixture.lease.runId,
        CONTROLLER,
        "Shipped."
      );

      expect({ flag, ...summary(result) }).toEqual({ flag, ...OPEN });
      const recording = result.receipt.outcomeRecording;
      expect(
        recording?.status === "not-recorded" ? recording.reasons[0] : ""
      ).toContain(`${fixture.root} ${INDEX_PRIMARY_REASON}`);
      expect(result.receipt.nextStep?.summary).toContain(INDEX_PRIMARY_REASON);
      expectKept(fixture.root);
    }
  });

  test("a clean primary with a hidden edit stays open", () => {
    for (const flag of FLAGS) {
      const run = authorRun();
      review(run.author, run.head, "clean");
      merge(run.root, run.head);
      hide(run.root, flag);

      const result = finalizeLoop(
        run.root,
        run.lease.runId,
        CONTROLLER,
        "Merged."
      );

      expect({ flag, ...summary(result) }).toEqual({ flag, ...OPEN });
      expect(result.blockers).toContainEqual(
        expect.stringContaining(`Clean primary checkout ${run.root}`)
      );
      expectKept(run.root);
    }
  });

  test("a run author's checkout with a hidden edit is kept and never closes verified", () => {
    for (const flag of FLAGS) {
      const run = authorRun();
      review(run.author, run.head, "clean");
      merge(run.root, run.head);
      hide(run.author, flag);

      const result = finalizeLoop(
        run.root,
        run.lease.runId,
        CONTROLLER,
        "Merged."
      );

      expect({ flag, ...summary(result) }).toEqual({ flag, ...OPEN });
      expect(result.receipt.cleanup.removedWorktrees).not.toContain(run.author);
      expectKept(run.author);
    }
  });

  describe("a run author's empty file marked after `add --intent-to-add` is kept, records nothing and never closes verified", () => {
    // The target never got the file. Its entry holds only the empty blob as
    // a placeholder, which an empty file hashes to, and a mark hides it from
    // status, diff and their exit codes; an absent one also looks like a
    // path a sparse checkout left out. Unmarked, status lists it (control).
    const NAME = "empty-unshipped.txt";
    const cases = [
      { marks: [], present: true },
      { marks: ["--assume-unchanged"], present: true },
      { marks: ["--skip-worktree"], present: true },
      { marks: ["--assume-unchanged", "--skip-worktree"], present: true },
      { marks: ["--skip-worktree"], present: false },
    ] as const;
    for (const { marks, present } of cases) {
      test(`${marks.join(" ") || "unmarked"} (${present ? "present" : "absent"})`, () => {
        const run = authorRun();
        review(run.author, run.head, "clean");
        merge(run.root, run.head);
        writeFixture(run.author, NAME, "");
        git(run.author, ["add", "--intent-to-add", NAME]);
        // One mark per call: update-index applies only the first it is given.
        for (const mark of marks) {
          git(run.author, ["update-index", mark, NAME]);
        }
        if (!present) {
          rmSync(join(run.author, NAME));
        }
        // ` A`, trimmed, for the unmarked one.
        expect(git(run.author, ["status", "--porcelain"])).toBe(
          marks.length === 0 ? `A ${NAME}` : ""
        );

        const result = finalizeLoop(
          run.root,
          run.lease.runId,
          CONTROLLER,
          "Merged."
        );

        expect({
          marks,
          present,
          recording: result.receipt.outcomeRecording?.status,
          ...summary(result),
        }).toEqual({ marks, present, recording: "not-recorded", ...OPEN });
        expect(
          archived(result.receiptPath).lease.shipmentOutcome
        ).toBeUndefined();
        expect(result.receipt.cleanup.removedWorktrees).not.toContain(
          run.author
        );
        expect(existsSync(join(run.author, NAME))).toBe(present);
        expect(git(run.author, ["ls-files", "--", NAME])).toBe(NAME);
      });
    }
  });

  test("an index listing cut at an entry's end at finalize never closes over a hidden edit", () => {
    // z.txt sorts after README.md, so a listing cut after one entry leaves
    // out the marked file.
    const run = authorRun((root) => {
      writeFixture(root, "z.txt", "z\n");
      commitAll(root, "Track z");
    });
    review(run.author, run.head, "clean");
    merge(run.root, run.head);
    hide(run.root, "--assume-unchanged", "z.txt");

    const reply = finalizeWithFakeGit(
      run.root,
      run.lease.runId,
      INDEX_LISTING,
      40,
      "nul:1"
    );

    expect(reply).toMatchObject({
      deliveryStatus: "unverified",
      outcome: "relinquished",
    });
    expectKept(run.root, "z.txt");
  });
});

describe("a sparse checkout still finishes", () => {
  // The target holds docs/guide.md and src/app.ts, and the primary checks
  // out only src/, so Git removes docs/ and marks docs/guide.md
  // skip-worktree, or stores docs/ as one sparse directory entry in a
  // sparse index.
  const sparseRun = (sparseIndex: boolean) => {
    const run = authorRun((root) => {
      writeFixture(root, "docs/guide.md", "guide\n");
      writeFixture(root, "src/app.ts", "app\n");
      commitAll(root, "Sources");
    });
    review(run.author, run.head, "clean");
    merge(run.root, run.head);
    git(run.root, [
      "sparse-checkout",
      "set",
      "--cone",
      sparseIndex ? "--sparse-index" : "--no-sparse-index",
      "src",
    ]);
    expect(existsSync(join(run.root, "docs"))).toBe(false);
    return run;
  };
  const finalize = (run: ReturnType<typeof sparseRun>) =>
    finalizeLoop(run.root, run.lease.runId, CONTROLLER, "Merged.");
  const expectClosedVerified = (result: ReturnType<typeof finalizeLoop>) => {
    expect(result.outcome).toBe("completed");
    expect(result.receipt).toMatchObject({
      deliveryStatus: "verified",
      outcomeRecording: { status: "recorded" },
      shipmentStatus: "closed",
    });
  };

  test("a primary whose left-out paths are absent records the outcome and closes verified", () => {
    for (const sparseIndex of [false, true]) {
      expectClosedVerified(finalize(sparseRun(sparseIndex)));
    }
  });

  test("a left-out file back on disk unchanged still closes verified, and a changed one does not", () => {
    const unchanged = sparseRun(false);
    writeFixture(unchanged.root, "docs/guide.md", "guide\n");
    expectClosedVerified(finalize(unchanged));

    const changed = sparseRun(false);
    writeFixture(changed.root, "docs/guide.md", "changed\n");
    expect(finalize(changed).receipt.deliveryStatus).toBe("unverified");
    expect(readFileSync(join(changed.root, "docs/guide.md"), "utf8")).toBe(
      "changed\n"
    );
  });
});

describe("proof a prepared checkout is gone", () => {
  for (const state of [
    "unreadable",
    "dangling",
    "absent",
    "prunable link",
  ] as const) {
    test(`a prepared checkout omitted or prunable: ${state}`, () => {
      // Sort the shipped source before the prepared checkout so Git's
      // truncated listing ends cleanly after the two complete entries.
      const { author, lease, root } = shipFixture(
        undefined,
        undefined,
        undefined,
        "!shipping"
      );
      const other = prepareAgentWorktree(author, lease.runId, "other", "other");
      ship(root);
      expect(
        git(root, ["worktree", "list", "--porcelain"]).split("\n")[8]
      ).toBe(`worktree ${other.path.replaceAll(sep, "/")}`);
      const saved = `${other.path}.saved`;
      if (state === "unreadable") {
        writeFixture(other.path, "unfinished.txt", "unfinished work\n");
      } else {
        renameSync(other.path, saved);
        if (state !== "absent") {
          symlinkSync(
            `${other.path}.missing`,
            other.path,
            process.platform === "win32" ? "junction" : "dir"
          );
        }
      }
      const { reply, remaining } = runWithFakeGit(
        {
          body: `import fs from "node:fs";
import { mock } from "bun:test";
const hidden = ${JSON.stringify(other.path)};
// Simulate a failed existence query while the directory is still readable
// by lstat. Also exercise the strict fallback when lstat itself fails.
if (${state === "unreadable"}) {
  mock.module("node:fs", () => ({
    ...fs,
    existsSync: path => path === hidden ? false : fs.existsSync(path),
    lstatSync: (path, ...rest) => {
      if (path === hidden + ".fault") throw Object.assign(new Error("read failed"), { code: "EIO" });
      return fs.lstatSync(path, ...rest);
    }
  }));
}
const { finalizeLoop } = await import(${JSON.stringify(libraryPath("loop-lease.ts"))});
if (${state === "unreadable"}) {
  const { provenCheckoutAbsent } = await import(${JSON.stringify(libraryPath("managed-worktrees.ts"))});
  if (provenCheckoutAbsent(hidden + ".fault")) throw new Error("EIO certified absence");
}
const result = finalizeLoop(${JSON.stringify(author)}, ${JSON.stringify(lease.runId)}, ${JSON.stringify(CONTROLLER)}, "Shipped.");
console.log(JSON.stringify({ delivery: result.receipt.deliveryStatus, recording: result.receipt.outcomeRecording?.status }));
`,
          flag: "worktree list --porcelain",
          lost: state === "prunable link" ? 0 : 40,
          mode: "lines:8",
        },
        (cleanup) => cleanups.push(cleanup)
      );
      expect(remaining).toBeLessThan(40);
      expect(reply).toEqual(
        state === "absent"
          ? { delivery: "verified", recording: "recorded" }
          : { delivery: "unverified", recording: "not-recorded" }
      );
      if (state === "unreadable") {
        expect(readFileSync(join(other.path, "unfinished.txt"), "utf8")).toBe(
          "unfinished work\n"
        );
      } else if (state !== "absent") {
        expect(readlinkSync(other.path)).toBe(`${other.path}.missing`);
      }
    });
  }
});
