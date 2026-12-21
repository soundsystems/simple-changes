import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  syncAuthorityDirectory,
  writeExclusiveAuthorityFile,
} from "./durable-authority-state.ts";
import { ensureStateDirectory } from "./git-location.ts";
import { sha256, sha256Json } from "./hash.ts";
import {
  evaluateIndependentCoverage,
  type HistoricalCoverageAudit,
  type IndependentCoverageInput,
  knownContributorBlocker,
} from "./historical-import-coverage.ts";
import { observeHistoricalProtectedTarget } from "./historical-target-provider.ts";
import {
  type IndependentMergePreconditions,
  independentMergeBlocker,
} from "./independent-merge-guard.ts";
import { locateRepository } from "./inventory.ts";
import { withLoopStateLock } from "./loop-lease-core.ts";
import type { RuntimeIdentity } from "./review-ledger.ts";

export interface IndependentMergeBinding {
  checkout: string;
  ciEvidence: string;
  controllerSession: string;
  executorSession: string;
  head: string;
  holdEvidence: string;
  proposal: string;
  reviewEvidence: string;
  run: string;
  shipmentUnit: string;
  target: string;
  targetRef: string;
}

interface Snapshot {
  binding: IndependentMergeBinding;
  /** Fresh review ledger and verified target, not user-supplied preflight booleans. */
  coverage: IndependentCoverageInput;
  evidence: Omit<IndependentMergePreconditions, "nowMs" | "replayed">;
  /** Actual ledger-bound executor and reviewer identity. */
  executor: RuntimeIdentity;
  reviewer: RuntimeIdentity;
}

const bindingKeys = [
  "run",
  "controllerSession",
  "executorSession",
  "checkout",
  "shipmentUnit",
  "proposal",
  "head",
  "targetRef",
  "target",
  "reviewEvidence",
  "ciEvidence",
  "holdEvidence",
] as const;

const sameBinding = (
  expected: IndependentMergeBinding,
  actual: IndependentMergeBinding
) =>
  bindingKeys.every(
    (key) =>
      typeof expected[key] === "string" &&
      expected[key].trim().length > 0 &&
      expected[key] === actual[key]
  );

const TICKET_ID = /^[0-9a-f]{64}$/u;
const validId = (id: string) => TICKET_ID.test(id);
// Never persist the bearer token itself. A failed issuance may leave an
// audit file, but cannot give the caller the nonce needed to locate it.
const ticketFile = (id: string) => `ticket-v2-${sha256(id)}`;

const ledgerDirectory = (commonGitDirectory: string) =>
  ensureStateDirectory(
    commonGitDirectory,
    join(commonGitDirectory, "simple-changes", "independent-merge")
  );

interface Ticket {
  binding: IndependentMergeBinding;
  coverage: { audit: HistoricalCoverageAudit | null; authorsDigest: string };
  expiresAtMs: number;
}

const demandEligible = (
  evidence: Snapshot["evidence"],
  expiresAtMs: number,
  nowMs: number
) => {
  const blocker = independentMergeBlocker({
    ...evidence,
    expiresAtMs,
    nowMs,
    replayed: false,
  });
  if (blocker) {
    throw new Error(blocker);
  }
};

const recheckEligibility = (
  evidence: Snapshot["evidence"],
  expiresAtMs: number,
  startedAtMs: number,
  clock: () => number
): number => {
  const nowMs = clock();
  if (nowMs < startedAtMs) {
    throw new Error("handoff-expired");
  }
  demandEligible(evidence, expiresAtMs, nowMs);
  return nowMs;
};

const boundHistoricalReview = (
  binding: IndependentMergeBinding,
  coverage: IndependentCoverageInput
) => {
  // A provider adapter can hand off the exact clean review without restating
  // its waiver. Read only the attempt identified by the binding, never pick
  // an arbitrary historical waiver or reuse one from another review.
  const proposal = Object.hasOwn(coverage.ledger.proposals, binding.proposal)
    ? coverage.ledger.proposals[binding.proposal]
    : undefined;
  const review = proposal?.attempts.find(
    (attempt) =>
      attempt.accepted &&
      attempt.verdict === "clean" &&
      attempt.headRevision === binding.head &&
      sha256Json(attempt) === binding.reviewEvidence
  );
  const reviewWaiver = review?.coverageWaiverId ?? null;
  if (
    reviewWaiver !== null &&
    coverage.waiverId !== null &&
    reviewWaiver !== coverage.waiverId
  ) {
    throw new Error("historical-coverage-waiver-mismatch");
  }
  return { review, waiverId: reviewWaiver ?? coverage.waiverId };
};

const validateCoverage = (
  { binding, coverage, executor, reviewer }: Snapshot,
  commonGitDirectory: string
): Ticket["coverage"] => {
  if (
    coverage.proposal !== binding.proposal ||
    coverage.head !== binding.head ||
    coverage.target !== binding.target
  ) {
    throw new Error("historical-coverage-binding-changed");
  }
  const { review, waiverId } = boundHistoricalReview(binding, coverage);
  const decision = evaluateIndependentCoverage({
    ...coverage,
    waiverId,
  });
  if (!decision.ok) {
    throw new Error(decision.reason);
  }
  if (executor.session !== binding.executorSession) {
    throw new Error("executor-session-mismatch");
  }
  for (const [role, actor] of [
    ["reviewer", reviewer],
    ["executor", executor],
  ] as const) {
    const blocker = knownContributorBlocker(coverage, actor);
    if (blocker) {
      throw new Error(`${role}-${blocker}`);
    }
  }
  if (decision.audit) {
    if (
      locateRepository(coverage.repository).repository.commonGitDirectory !==
      commonGitDirectory
    ) {
      throw new Error("historical-coverage-repository-mismatch");
    }
    if (
      !review ||
      review.authorsDigest !== decision.authorsDigest ||
      review.coverageWaiverId !== decision.audit.waiverId ||
      sha256Json(review.verified) !== sha256Json(reviewer)
    ) {
      throw new Error("historical-review-receipt-missing-or-stale");
    }
    if (
      sha256Json(review.extensions?.historicalImportCoverage ?? null) !==
      sha256Json(decision.audit)
    ) {
      throw new Error("historical-coverage-evidence-changed");
    }
    // A prior review or locally recorded base cannot independently prove
    // this target is provider-protected, including at ticket consumption.
    if (
      observeHistoricalProtectedTarget(
        coverage.repository,
        binding.proposal,
        binding.head,
        binding.target,
        binding.targetRef
      ) !== binding.target
    ) {
      throw new Error("historical-target-proof-unavailable");
    }
  }
  return { audit: decision.audit, authorsDigest: decision.authorsDigest };
};

// Internal only. inspect must derive the requested binding and all evidence
// from the active lease and authoritative receipts, not command arguments.
export const issueIndependentMergeTicket = (
  commonGitDirectory: string,
  inspect: () => Snapshot,
  clock: () => number = Date.now,
  sync = syncAuthorityDirectory
): string =>
  withLoopStateLock(commonGitDirectory, "issue independent merge", () => {
    const snapshot = inspect();
    const { binding, evidence } = snapshot;
    const startedAtMs = clock();
    demandEligible(evidence, evidence.expiresAtMs, startedAtMs);
    if (!sameBinding(binding, binding)) {
      throw new Error("handoff-binding-missing");
    }
    const coverage = validateCoverage(snapshot, commonGitDirectory);
    const directory = ledgerDirectory(commonGitDirectory);
    const id = randomBytes(32).toString("hex");
    const ticket: Ticket = {
      binding,
      coverage,
      expiresAtMs: evidence.expiresAtMs,
    };
    const payload = JSON.stringify(ticket);
    const checkedAt = recheckEligibility(
      evidence,
      ticket.expiresAtMs,
      startedAtMs,
      clock
    );
    writeExclusiveAuthorityFile(join(directory, ticketFile(id)), payload);
    sync(commonGitDirectory, directory);
    recheckEligibility(evidence, ticket.expiresAtMs, checkedAt, clock);
    return id;
  });

const readTicket = (path: string) => {
  try {
    if (!lstatSync(path).isFile()) {
      throw new Error("handoff-record-invalid");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("handoff-record-invalid", { cause: error });
    }
    throw error;
  }
  const ticket = JSON.parse(readFileSync(path, "utf8")) as Partial<Ticket>;
  if (!(ticket.binding && typeof ticket.expiresAtMs === "number")) {
    throw new Error("handoff-record-invalid");
  }
  return {
    ...ticket,
    binding: ticket.binding,
    expiresAtMs: ticket.expiresAtMs,
  };
};

export const consumeIndependentMergeTicket = (
  commonGitDirectory: string,
  id: string,
  inspect: () => Snapshot,
  clock: () => number = Date.now,
  sync = syncAuthorityDirectory
): IndependentMergeBinding => {
  if (!validId(id)) {
    throw new Error("handoff-id-invalid");
  }
  return withLoopStateLock(
    commonGitDirectory,
    "consume independent merge",
    () => {
      const directory = ledgerDirectory(commonGitDirectory);
      const path = join(directory, ticketFile(id));
      const ticket = readTicket(path);
      const snapshot = inspect();
      const { binding, evidence } = snapshot;
      if (
        !(
          Number.isFinite(ticket.expiresAtMs) &&
          Number.isFinite(evidence.expiresAtMs)
        )
      ) {
        throw new Error("handoff-expired");
      }
      const expiresAtMs = Math.min(ticket.expiresAtMs, evidence.expiresAtMs);
      const startedAtMs = clock();
      demandEligible(evidence, expiresAtMs, startedAtMs);
      if (!sameBinding(ticket.binding, binding)) {
        throw new Error("handoff-binding-changed");
      }
      const coverage = validateCoverage(snapshot, commonGitDirectory);
      if (
        !ticket.coverage ||
        ticket.coverage.authorsDigest !== coverage.authorsDigest ||
        (ticket.coverage.audit?.approvalDigest ?? null) !==
          (coverage.audit?.approvalDigest ?? null)
      ) {
        throw new Error("historical-coverage-evidence-changed");
      }
      // Protected-target proof can require a bounded provider observation.
      // Do not spend the ticket if its original or fresh deadline elapsed.
      const checkedAt = recheckEligibility(
        evidence,
        expiresAtMs,
        startedAtMs,
        clock
      );
      try {
        // Spend before permitting dispatch. Never remove uncertain markers.
        writeExclusiveAuthorityFile(`${path}.spent`, "spent\n");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new Error("handoff-used", { cause: error });
        }
        throw error;
      }
      sync(commonGitDirectory, directory);
      // A successful flush can outlast the deadline. Do not return
      // authority then, but leave the durable one-use marker in place.
      recheckEligibility(evidence, expiresAtMs, checkedAt, clock);
      return binding;
    }
  );
};
