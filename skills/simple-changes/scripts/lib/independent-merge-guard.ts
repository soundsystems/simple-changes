// An eligibility check, not dispatch authority. Callers must derive these
// facts from locked lease state and fresh provider evidence, not user input.
export interface IndependentMergePreconditions {
  action: string;
  checkoutMatches: boolean;
  ciCurrent: boolean;
  controllerMatches: boolean;
  effectiveMode: string;
  expiresAtMs: number;
  headMatches: boolean;
  holdClear: boolean;
  independent: boolean;
  legacyContinuationAudited: boolean;
  nowMs: number;
  proposalMatches: boolean;
  replayed: boolean;
  reviewCurrent: boolean;
  scopeMatches: boolean;
  targetGuard: "atomic-expected-target" | "source-only" | "unknown";
  targetMatches: boolean;
}

const requiredEvidence = [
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
] as const;

const hasShipAuthority = (preconditions: IndependentMergePreconditions) =>
  preconditions.effectiveMode === "ship" ||
  (preconditions.effectiveMode === "resume" &&
    preconditions.legacyContinuationAudited === true);

export const independentMergeBlocker = (
  preconditions: IndependentMergePreconditions
) => {
  if (preconditions.action !== "provider-merge") {
    return "wrong-action";
  }
  if (!hasShipAuthority(preconditions)) {
    return "missing-ship-authority";
  }
  if (preconditions.targetGuard !== "atomic-expected-target") {
    return "atomic-target-unavailable";
  }
  if (preconditions.replayed !== false) {
    return "handoff-used";
  }
  if (
    !(
      Number.isFinite(preconditions.expiresAtMs) &&
      Number.isFinite(preconditions.nowMs)
    ) ||
    preconditions.nowMs >= preconditions.expiresAtMs
  ) {
    return "handoff-expired";
  }
  return (
    requiredEvidence.find(([key]) => preconditions[key] !== true)?.[1] ?? null
  );
};
