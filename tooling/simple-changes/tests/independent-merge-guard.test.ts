import { describe, expect, test } from "bun:test";
import { independentMergeBlocker } from "../../../skills/simple-changes/scripts/lib/independent-merge-guard.ts";

const eligible = {
  action: "provider-merge",
  targetGuard: "atomic-expected-target",
  effectiveMode: "ship",
  independent: true,
  checkoutMatches: true,
  scopeMatches: true,
  proposalMatches: true,
  headMatches: true,
  targetMatches: true,
  controllerMatches: true,
  reviewCurrent: true,
  ciCurrent: true,
  holdClear: true,
  legacyContinuationAudited: false,
  replayed: false,
  expiresAtMs: 2000,
  nowMs: 1000,
} as const;

describe("independent merge handoff preconditions", () => {
  test("expects a provider that atomically enforces the target", () => {
    expect(independentMergeBlocker(eligible)).toBeNull();
    expect(
      independentMergeBlocker({ ...eligible, targetGuard: "source-only" })
    ).toBe("atomic-target-unavailable");
  });

  test("allows recorded resumed Ship but refuses unaudited legacy resume", () => {
    expect(
      independentMergeBlocker({ ...eligible, effectiveMode: "resume" })
    ).toBe("missing-ship-authority");
    expect(
      independentMergeBlocker({
        ...eligible,
        effectiveMode: "resume",
        legacyContinuationAudited: true,
      })
    ).toBeNull();
    for (const effectiveMode of ["queue", "sweep"] as const) {
      expect(
        independentMergeBlocker({
          ...eligible,
          effectiveMode,
          legacyContinuationAudited: true,
        })
      ).toBe("missing-ship-authority");
    }
  });

  test.each([
    ["checkoutMatches", "checkout-changed"],
    ["scopeMatches", "scope-changed"],
    ["proposalMatches", "proposal-changed"],
    ["headMatches", "source-changed"],
    ["targetMatches", "target-changed"],
    ["controllerMatches", "controller-changed"],
    ["independent", "independence-unproven"],
    ["reviewCurrent", "review-stale"],
    ["ciCurrent", "ci-stale"],
    ["holdClear", "hold-active"],
  ] as const)("refuses false %s", (predicate, blocker) => {
    expect(
      independentMergeBlocker({ ...eligible, [predicate]: false })
    ).toBe(blocker);
  });

  test("refuses unrelated action, replay and expiration", () => {
    expect(
      independentMergeBlocker({ ...eligible, action: "release" })
    ).toBe("wrong-action");
    expect(independentMergeBlocker({ ...eligible, replayed: true })).toBe(
      "handoff-used"
    );
    expect(
      independentMergeBlocker({ ...eligible, nowMs: eligible.expiresAtMs })
    ).toBe("handoff-expired");
  });
});
