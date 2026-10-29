import { describe, expect, test } from "bun:test";
import {
  FINALIZATION_BLOCKER_PATTERNS,
  type FinalizationBlockerKind,
  finalizationBlockerKind,
  finalizationNextStep,
  type NextStepContext,
} from "../../../skills/simple-changes/scripts/lib/finalization-next-step.ts";
import type {
  LoopLease,
  LoopVerification,
} from "../../../skills/simple-changes/scripts/lib/types.ts";

const RUN = "run-mvsabcde-12345678";
const PRIMARY = "/work/repo";
const REVISION = "a".repeat(40);

const lease = {
  ownerAgentId: "controller",
  primaryCheckout: PRIMARY,
  runId: RUN,
  targetRef: "origin/main",
  worktrees: [{ path: PRIMARY, role: "controller" }],
} as unknown as LoopLease;

const verification = (
  violations: LoopVerification["violations"] = []
): LoopVerification =>
  ({ ok: violations.length === 0, violations }) as unknown as LoopVerification;

const context = (
  overrides: Partial<NextStepContext> = {}
): NextStepContext => ({
  cleanupErrors: [],
  outcomeReasons: [],
  primaryBranch: "main",
  targetBranch: "main",
  targetRevision: REVISION,
  verification: verification(),
  ...overrides,
});

// The blocker lines finalization writes, one per kind, as the runtime and
// earlier runtimes word them.
const BLOCKERS: Record<
  Exclude<FinalizationBlockerKind, "cleanup-error" | "other">,
  string
> = {
  "awaiting-user":
    "Paused for the user's answer before this run can continue: Ship now?",
  "contained-branches": "Delete local branches contained in main: topic",
  "contained-worktrees":
    "Remove clean worktrees whose branches are contained in main: /work/topic",
  "delivery-unverified":
    "Reconcile delivered source worktrees and the exact current target before finalization; unaccounted source changes must remain open.",
  "emergency-shipping":
    "Emergency Shipping remains incomplete: record the deployment.",
  "held-target-moved": `Every scoped unit of ${RUN} is held, so it delivered nothing, but the target moved from a to b.`,
  "legacy-remote-inventory":
    "Cannot end a legacy GitLab loop without its opening remote inventory; only approved post-cleanup recovery may close it.",
  "manifest-violations":
    "manifest violations: preserved-worktree-changed:/work/repo",
  "outcome-missing":
    "Record the exact reviewed shipment outcome before completion; every scoped unit and final target delta must be accounted for.",
  "outcome-stale": `Shipment outcome targets ${REVISION}, but the current target is b. Reconcile the exact final target again.`,
  "preserved-source-changed":
    "Manually approved preserved source /work/author changed after recording: the claim changed",
  "primary-dirty":
    "Clean primary checkout /work/repo before ending the loop; preserve uncertain changes instead of discarding them.",
  "primary-off-target":
    "Restore primary checkout /work/repo to local target branch main before ending the loop.",
  "remote-reconciliation-missing":
    "Cannot end a GitLab integration loop before recording a complete remote-branch reconciliation receipt.",
  "remote-reconciliation-stale":
    "Cannot end the loop with a stale or mismatched remote-branch reconciliation receipt; refresh every GitLab branch and record the final accounted inventory again.",
  "run-created-worktrees":
    "Remove run-created worktrees before ending the loop: /work/author",
  "scope-missing":
    "Record the comprehensive shipment scope and pre-ship brief before ending this Ship run.",
  "target-behind": `Update local target branch main from b to ${REVISION} before ending the loop.`,
  "target-missing": `Create local target branch main at ${REVISION} before ending the loop.`,
  "target-unresolved":
    "Refresh unresolved target ref origin/main before ending the loop.",
};

describe("finalization blocker kinds", () => {
  test("classifies every blocker line finalization writes", () => {
    for (const [kind, line] of Object.entries(BLOCKERS)) {
      expect(finalizationBlockerKind(line)).toBe(
        kind as FinalizationBlockerKind
      );
    }
    // Every patterned kind has a line above.
    const byName = (left: string, right: string) => left.localeCompare(right);
    expect(
      FINALIZATION_BLOCKER_PATTERNS.map(([kind]): string => kind).sort(byName)
    ).toEqual(Object.keys(BLOCKERS).sort(byName));
    expect(finalizationBlockerKind("Something new went wrong.")).toBe("other");
  });

  test("other outcome-stale lines are still stale outcomes", () => {
    for (const line of [
      "Shipment outcome entry changed after review: feature.txt",
      "Shipment outcome omits scoped unit role, which is not held. Record the outcome again.",
      "Shipment outcome reports held unit role; a held unit is preserved and never delivered or target-equivalent.",
    ]) {
      expect(finalizationBlockerKind(line)).toBe("outcome-stale");
    }
  });
});

describe("the next step", () => {
  test("is null when nothing blocks", () => {
    expect(finalizationNextStep(lease, [], context())).toBeNull();
  });

  test("addresses the outcome before local cleanup and the provider's branches", () => {
    const step = finalizationNextStep(
      lease,
      [
        BLOCKERS["remote-reconciliation-missing"],
        BLOCKERS["primary-dirty"],
        BLOCKERS["outcome-missing"],
      ],
      context({
        outcomeReasons: [
          "1 path(s) changed on the target outside every scoped unit (CHANGELOG.md)",
        ],
      })
    );
    expect(step).toEqual({
      command: `simple-changes loop draft-outcome --run-id ${RUN} --output <outcome.json> --repo ${PRIMARY}`,
      kind: "outcome-missing",
      summary: expect.stringContaining("CHANGELOG.md"),
    });
  });

  test("puts a pause for the user's answer first", () => {
    const step = finalizationNextStep(
      lease,
      [BLOCKERS["outcome-missing"], BLOCKERS["awaiting-user"]],
      context()
    );
    expect(step?.kind).toBe("awaiting-user");
    expect(step?.command).toBe(
      `simple-changes loop start --mode resume --agent-id controller --repo ${PRIMARY}`
    );
  });

  test("names the first violation fix loop status suggests", () => {
    const step = finalizationNextStep(
      lease,
      [BLOCKERS["manifest-violations"], BLOCKERS["primary-dirty"]],
      context({
        verification: verification([
          {
            changeDigest: "d".repeat(64),
            code: "preserved-worktree-changed",
            message: "changed",
            path: PRIMARY,
          },
        ] as unknown as LoopVerification["violations"]),
      })
    );
    expect(step?.kind).toBe("manifest-violations");
    expect(step?.command).toBe(
      `simple-changes loop allow --run-id ${RUN} --agent-id controller --worktree ${PRIMARY} --status-digest ${"d".repeat(64)} --approved-by <user> --reason <why>`
    );
  });

  test("treats cleanup errors as their own kind", () => {
    const error = "git ls-tree twice gave no whole entry for a.txt";
    const step = finalizationNextStep(
      lease,
      [error, BLOCKERS["primary-dirty"]],
      context({ cleanupErrors: [error] })
    );
    expect(step?.kind).toBe("cleanup-error");
    expect(step?.summary).toContain(error);
  });

  test("fast-forwards a behind target in place or by ref, never by force", () => {
    const onTarget = finalizationNextStep(
      lease,
      [BLOCKERS["target-behind"]],
      context()
    );
    expect(onTarget?.command).toBe(
      `git -C ${PRIMARY} merge --ff-only ${REVISION}`
    );
    const elsewhere = finalizationNextStep(
      lease,
      [BLOCKERS["target-behind"]],
      context({ primaryBranch: "topic" })
    );
    expect(elsewhere?.command).toBe(
      `git -C ${PRIMARY} fetch . ${REVISION}:refs/heads/main`
    );
  });

  test("names the reconciliation command for a GitLab run", () => {
    const step = finalizationNextStep(
      lease,
      [BLOCKERS["remote-reconciliation-missing"]],
      context()
    );
    expect(step?.command).toBe(
      `simple-changes loop reconcile-remote-branches --run-id ${RUN} --agent-id controller --receipt <final-inventory.json> --repo ${PRIMARY}`
    );
  });

  test("quotes paths a shell would split", () => {
    const spaced = {
      ...lease,
      primaryCheckout: "/work/my repo",
      worktrees: [{ path: "/work/my repo", role: "controller" }],
    } as unknown as LoopLease;
    const step = finalizationNextStep(
      spaced,
      [BLOCKERS["primary-dirty"]],
      context()
    );
    expect(step?.command).toBe(
      "simple-changes inventory --json --repo '/work/my repo'"
    );
  });

  test("falls back to loop status for a blocker it does not know", () => {
    const step = finalizationNextStep(
      lease,
      ["Something new went wrong."],
      context()
    );
    expect(step).toEqual({
      command: `simple-changes loop status --json --repo ${PRIMARY}`,
      kind: "other",
      summary: expect.stringContaining("Something new went wrong."),
    });
  });

  test("gives every kind a summary and a command", () => {
    for (const line of Object.values(BLOCKERS)) {
      const step = finalizationNextStep(lease, [line], context());
      expect(step?.summary.length).toBeGreaterThan(0);
      expect(step?.command).toBeTruthy();
    }
  });
});
