import { readHeldUnits } from "./held-units.ts";
import {
  checkShipmentOutcomeInput,
  recordCheckedShipmentOutcomeUnderLocks,
} from "./loop-lease-shipment.ts";
import {
  type ShipmentOutcomeEvidence,
  shipmentOutcomeEvidence,
} from "./shipment-outcome-draft.ts";
import type { LoopLease, ShipmentOutcomeReceipt } from "./types.ts";

/**
 * `loop finalize` records the exact shipment outcome itself when Git proves
 * it: the same evidence `loop draft-outcome` reads, written as plain facts
 * instead of placeholders, then the same checks `loop record-outcome` runs.
 * Anything Git cannot prove stays for the agent, with the reason in the
 * finalization receipt. See references/cleanup-and-completion.md, "Record a
 * proven outcome".
 */

/** What finalization did about a missing shipment outcome. */
export type FinalizationOutcomeRecording =
  | {
      receiptDigest: string;
      recordedAt: string;
      status: "recorded";
      units: string[];
    }
  | {
      /** Why the outcome is left for the agent, in plain words. */
      reasons: string[];
      status: "not-recorded";
    };

const PATH_LIMIT = 5;
const TEXT_LIMIT = 500;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const listed = (paths: readonly string[]): string => {
  const more = paths.length - PATH_LIMIT;
  return `${paths.slice(0, PATH_LIMIT).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
};

/**
 * Why Git does not prove this outcome, or nothing when it does: every scoped
 * unit's final target entries are exactly the opening source result its
 * frozen scope recorded, and no other path changed on the target.
 */
const unprovenReasons = (evidence: ShipmentOutcomeEvidence): string[] => {
  const reasons: string[] = [];
  if (evidence.units.length === 0) {
    reasons.push(
      "the scope has no unit to deliver, so there is no delivery to prove"
    );
  }
  for (const unit of evidence.units) {
    if (unit.mismatchedPaths.length > 0) {
      reasons.push(
        `unit ${unit.unitId}'s final target entry for ${listed(unit.mismatchedPaths)} differs from the result its scope recorded, so the target does not show it shipped as scoped`
      );
    }
  }
  if (evidence.additionalPaths.length > 0) {
    reasons.push(
      `${evidence.additionalPaths.length} path(s) changed on the target outside every scoped unit (${listed(evidence.additionalPaths.map((item) => item.path))}); only a reviewer can say whether each was release preparation, another change, or unscoped work`
    );
  }
  return reasons;
};

/**
 * The receipt Git proves, in facts rather than placeholders. It says what
 * the bytes show and that it is not review evidence, since controller-written
 * outcome data never proves independent review.
 */
const provenReceipt = (
  lease: LoopLease,
  evidence: ShipmentOutcomeEvidence
): ShipmentOutcomeReceipt => {
  const target = evidence.targetRevision.slice(0, 12);
  return {
    additionalPaths: [],
    runId: lease.runId,
    schemaVersion: 1,
    targetRevision: evidence.targetRevision,
    units: evidence.units.map((unit) => ({
      disposition: unit.disposition,
      evidence: [
        `Recorded by loop finalize from Git: each of the ${unit.finalPaths.length} scoped path(s) has, at target ${target}, exactly the entry the frozen scope recorded from its source (${unit.commits}). This proves the bytes, not review.`.slice(
          0,
          TEXT_LIMIT
        ),
      ],
      finalPaths: unit.finalPaths,
      originalPaths: unit.originalPaths,
      summary:
        `${unit.disposition === "delivered" ? "Delivered" : "Already in the target"}: unit ${unit.unitId}, ${unit.title}`.slice(
          0,
          TEXT_LIMIT
        ),
      unitId: unit.unitId,
    })),
  };
};

export interface ProvenOutcomeChecks {
  /** The run is pausing for the user's answer. */
  awaitingUser: boolean;
  /**
   * Whether the run would prove verified delivery with this outcome
   * recorded: every unit's source shows its shipped head in the target.
   */
  deliveryVerified: (candidate: LoopLease) => boolean;
  /**
   * Whether manifest verification passes as finalization judges it with
   * this outcome recorded, which accepts an unchanged primary the delivery
   * proof covers and late arrivals.
   */
  verificationOk: (candidate: LoopLease) => boolean;
}

/**
 * Records the outcome Git proves for a run with a frozen scope and no
 * outcome yet. The caller holds the loop and worktree-coordination locks.
 * Returns the lease to continue with and what happened, or a null recording
 * when no outcome was owed. Every refusal keeps the lease as it was.
 */
export const recordProvenShipmentOutcome = (
  repositoryPath: string,
  lease: LoopLease,
  checks: ProvenOutcomeChecks
): { lease: LoopLease; recording: FinalizationOutcomeRecording | null } => {
  if (!lease.shipmentScope || lease.shipmentOutcome) {
    return { lease, recording: null };
  }
  const notRecorded = (why: string[]) => ({
    lease,
    recording: { reasons: why, status: "not-recorded" as const },
  });
  if (checks.awaitingUser) {
    return notRecorded([
      "the run is pausing for the user's answer, so the outcome waits until they answer",
    ]);
  }
  try {
    // Never for a held unit: a run that holds one leaves the whole outcome
    // to the agent, so no filename match is ever read as a held unit's
    // delivery, and an unreadable hold record proves nothing.
    const holds = readHeldUnits(lease);
    if (holds.length > 0) {
      return notRecorded([
        `unit(s) ${holds.map((hold) => hold.unit.id).join(", ")} are held with loop hold-unit, and finalize never records an outcome for a run that holds a unit`,
      ]);
    }
  } catch (error) {
    return notRecorded([
      `the held-unit record cannot be read: ${errorText(error)}`,
    ]);
  }
  let evidence: ShipmentOutcomeEvidence;
  try {
    evidence = shipmentOutcomeEvidence(lease);
  } catch (error) {
    return notRecorded([
      `Git could not show the shipment evidence: ${errorText(error)}`,
    ]);
  }
  const reasons = unprovenReasons(evidence);
  if (reasons.length > 0) {
    return notRecorded(reasons);
  }
  let checked: ReturnType<typeof checkShipmentOutcomeInput>;
  let verified = false;
  let consistent = false;
  try {
    checked = checkShipmentOutcomeInput(provenReceipt(lease, evidence));
    const candidate: LoopLease = {
      ...lease,
      shipmentOutcome: {
        receipt: checked.receipt,
        receiptDigest: checked.receiptDigest,
        recordedAt: new Date().toISOString(),
      },
    };
    // The bytes alone are not delivery: each unit's source must also show
    // its shipped head in the target, and the run's worktrees must match its
    // records, exactly as finalization will judge them once it is recorded.
    verified = checks.deliveryVerified(candidate);
    consistent = verified && checks.verificationOk(candidate);
  } catch (error) {
    return notRecorded([
      `the proven outcome could not be checked: ${errorText(error)}`,
    ]);
  }
  if (!verified) {
    return notRecorded([
      "the target holds every scoped unit's exact result, but a unit's source checkout does not show its shipped head in the target: it has other changes, or the target does not contain its head",
    ]);
  }
  if (!consistent) {
    return notRecorded([
      "the run's worktrees no longer match its records, so finalize records nothing until each violation is resolved",
    ]);
  }
  try {
    const recorded = recordCheckedShipmentOutcomeUnderLocks(
      repositoryPath,
      lease.runId,
      lease.ownerAgentId,
      checked
    );
    return {
      lease: recorded.lease,
      recording: {
        receiptDigest: recorded.receiptDigest,
        recordedAt: recorded.recordedAt,
        status: "recorded",
        units: checked.receipt.units.map((unit) => unit.unitId),
      },
    };
  } catch (error) {
    return notRecorded([
      `loop record-outcome's checks refused it: ${errorText(error)}`,
    ]);
  }
};
