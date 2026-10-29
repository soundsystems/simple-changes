import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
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
  recordProposalAuthors,
  recordReviewAttempt,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import type {
  ChangePlan,
  ChangeUnit,
  LoopLease,
  ShipmentOutcomeReceipt,
} from "../../../skills/simple-changes/scripts/lib/types.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

// Spawn-heavy: the runner's `--timeout`, which SIMPLE_CHANGES_TEST_TIMEOUT_MS
// overrides, bounds each test.
setDefaultTimeout(60_000);

const CONTROLLER = "controller";
// The reason for a deletion Git pairs with a scoped addition as a rename.
const UNRENAMED_ORIGINAL = /old\.txt.*source did not rename it/u;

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
 * its opening bytes, with an unrelated file left in the primary. The caller
 * then ships it (or not) and finalizes without recording an outcome.
 */
const shipFixture = (seed?: (root: string) => void) => {
  const fixture = repository();
  const { root } = fixture;
  seed?.(root);
  writeFixture(root, "personal.txt", "unrelated work\n");
  const author = join(fixture.base, "shipping");
  git(root, ["worktree", "add", "-q", "-b", "shipping", author]);
  writeFixture(author, "feature.txt", "shipped feature\n");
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
  git(author, ["add", "feature.txt"]);
  git(author, ["commit", "-q", "-m", "Feature"]);
  return { ...fixture, author, lease, plan };
};

// Ships the author's commit to the target by fast-forward.
const ship = (root: string): string => {
  git(root, ["merge", "-q", "--ff-only", "shipping"]);
  return git(root, ["rev-parse", "HEAD"]);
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

  test("records the outcome for a run-created author and removes its proven worktree", () => {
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
    expect(result.cleanup.removedWorktrees).toContain(prepared.path);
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
    const result = spawnSync(
      [
        process.execPath,
        cliPath,
        "loop",
        "finalize",
        "--run-id",
        lease.runId,
        "--agent-id",
        CONTROLLER,
        "--reason",
        "Another change landed.",
      ],
      {
        cwd: author,
        env: { ...process.env, SIMPLE_CHANGES_SKILL_ROOTS: "" },
        stderr: "pipe",
        stdout: "pipe",
      }
    );
    const stderr = new TextDecoder().decode(result.stderr);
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
 * finalizes without recording an outcome.
 */
const authorRun = () => {
  const fixture = repository();
  const { root } = fixture;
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
    expect(result.cleanup.removedWorktrees).toContain(run.author);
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
