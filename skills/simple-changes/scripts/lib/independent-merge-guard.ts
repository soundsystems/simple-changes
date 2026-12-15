// An eligibility check, not dispatch authority. Callers must derive these
// facts from locked lease state and fresh provider evidence, not user input.
export interface IndependentMergePreconditions {
  action: string;
  targetGuard: "atomic-expected-target" | "source-only" | "unknown";
  effectiveMode: string;
  independent: boolean;
  checkoutMatches: boolean;
  scopeMatches: boolean;
  proposalMatches: boolean;
  headMatches: boolean;
  targetMatches: boolean;
  controllerMatches: boolean;
  reviewCurrent: boolean;
  ciCurrent: boolean;
  holdClear: boolean;
  legacyContinuationAudited: boolean;
  replayed: boolean;
  expiresAtMs: number;
  nowMs: number;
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
    !Number.isFinite(preconditions.expiresAtMs) ||
    !Number.isFinite(preconditions.nowMs) ||
    preconditions.nowMs >= preconditions.expiresAtMs
  ) {
    return "handoff-expired";
  }
  return (
    requiredEvidence.find(([key]) => preconditions[key] !== true)?.[1] ?? null
  );
};
