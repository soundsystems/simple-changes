import type { AuthoringSidecar } from "./authoring.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { completeChangedPaths } from "./git-complete.ts";
import { readHeldUnits } from "./held-units.ts";
import { provenCleanWorktree } from "./inventory.ts";
import {
  checkShipmentOutcomeInput,
  recordCheckedShipmentOutcomeUnderLocks,
  targetTreeEntry,
} from "./loop-lease-shipment.ts";
import { runGit } from "./process.ts";
import {
  heldLoopLock,
  type ReviewedProposalHead,
  reviewedProposalHeads,
} from "./review-ledger.ts";
import {
  type ShipmentOutcomeEvidence,
  type ShipmentOutcomeUnitEvidence,
  shipmentOutcomeEvidence,
} from "./shipment-outcome-draft.ts";
import type {
  LoopLease,
  RepositoryInventory,
  ShipmentOutcomeReceipt,
} from "./types.ts";

/**
 * `loop finalize` records the exact shipment outcome itself when Git proves
 * it: the same evidence `loop draft-outcome` reads, written as plain facts
 * instead of placeholders, then the same checks `loop record-outcome` runs.
 * A target change outside every scoped unit counts only when the review
 * ledger shows one of the run's own authors brought it in at a head
 * reviewed under the run's gate, and that author's checkout is proven
 * clean. Every Git answer it rests on is read whole or confirmed by an exit
 * code, and a lost one leaves the outcome alone. Anything Git cannot prove
 * stays for the agent, with the reason in the finalization receipt. See
 * references/cleanup-and-completion.md, "Record a proven outcome".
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
      /**
       * Run author checkouts automatic cleanup kept, because a retry with
       * the run's `--authoring-request` reads their heads: those it
       * attributed a path to, and those whose review needs the request.
       * Absent when no retry can record the outcome.
       */
      keptForRetry?: string[];
      /**
       * Why the outcome is left for the agent, in plain words, a reason
       * naming a step the agent can take now first.
       */
      reasons: string[];
      status: "not-recorded";
    };

const PATH_LIMIT = 5;
const TEXT_LIMIT = 500;
// How a reviewed range's changed paths are read: the same listing as the
// target delta, so a path is compared with the path it names.
const RANGE_DIFF_OPTIONS = [
  "--no-renames",
  "--no-ext-diff",
  "--ignore-submodules=none",
] as const;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const listed = (paths: readonly string[]): string => {
  const more = paths.length - PATH_LIMIT;
  return `${paths.slice(0, PATH_LIMIT).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
};

// Exit 0 is yes and 1 is no; any other answer is no answer, never a no.
const isAncestor = (
  root: string,
  ancestor: string,
  descendant: string
): boolean => {
  const result = runGit(
    root,
    ["merge-base", "--is-ancestor", ancestor, descendant],
    true
  );
  if (result.exitCode === 0 || result.exitCode === 1) {
    return result.exitCode === 0;
  }
  throw new SimpleChangesError(
    `Cannot tell whether ${descendant} contains ${ancestor}: ${result.stderr.trim() || `git merge-base exited ${result.exitCode}`}.`,
    EXIT_CODES.unsafe,
    { guard: "git-command-failed" }
  );
};

/** One of the run's own authors at a head an accepted clean review covers. */
interface ReviewedAuthorHead {
  agentId: string;
  attemptId: string;
  /** The reviewed range is `base..head`, as `record-authors` recorded it. */
  base: string;
  head: string;
  /** The author's checkout. */
  path: string;
  proposalId: string;
}

/** A target change outside every scoped unit, and the author head it came from. */
interface AuthorAttribution {
  author: ReviewedAuthorHead;
  entry: string | null;
  path: string;
}

/** The run's author heads that reached the target, by how their review stands. */
interface RunAuthorHeads {
  /**
   * Covered only under the saved settings, which finalize cannot trust
   * without the run's `--authoring-request`.
   */
  needRequest: ReviewedAuthorHead[];
  /** Covered by an accepted clean review under the run's gate. */
  reviewed: ReviewedAuthorHead[];
  /**
   * Run authors whose head reached the target but whose checkout is not
   * proven clean, so their work may not be finished.
   */
  unfinished: { agentId: string; path: string }[];
}

/**
 * The authors this run prepared (registered as `author` and created by the
 * run) whose current head is a proposal's latest recorded head with an
 * accepted clean review that still passes the gate `loop start --mode
 * resume` applies with the run's `request`, and which reached the target
 * during the run: the target contains it and the opening target did not.
 * Only a checkout proven clean counts: one with any change still holds work
 * the target lacks, so its head is not the author's finished delivery, and
 * an empty status alone could be one lost on its way.
 * The caller holds the loop lock.
 */
const reviewedRunAuthorHeads = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  targetRevision: string,
  request: AuthoringSidecar | undefined
): RunAuthorHeads => {
  const authors = lease.worktrees.filter(
    (worktree) =>
      worktree.role === "author" && worktree.createdByRun && worktree.agentId
  );
  if (authors.length === 0) {
    return { needRequest: [], reviewed: [], unfinished: [] };
  }
  const root = lease.primaryCheckout;
  const ledger = reviewedProposalHeads(
    heldLoopLock(lease.commonGitDirectory, "loop finalize"),
    root,
    request === undefined ? {} : { request }
  );
  // Each author whose head reached the target during the run.
  const arrived = authors.flatMap((registered) => {
    const worktree = inventory.worktrees.find(
      (item) => item.path === registered.path
    );
    const head = worktree?.headSha;
    return worktree &&
      head &&
      isAncestor(root, head, targetRevision) &&
      !isAncestor(root, head, lease.targetRevision)
      ? [{ agentId: registered.agentId as string, head, worktree }]
      : [];
  });
  const clean = arrived.filter(({ worktree }) => provenCleanWorktree(worktree));
  const delivered = (
    covered: readonly ReviewedProposalHead[]
  ): ReviewedAuthorHead[] =>
    clean.flatMap(({ agentId, head, worktree }): ReviewedAuthorHead[] => {
      const review = covered.find((item) => item.head === head);
      return review ? [{ ...review, agentId, path: worktree.path }] : [];
    });
  return {
    needRequest: delivered(ledger.needRequest),
    reviewed: delivered(ledger.heads),
    unfinished: arrived
      .filter(({ worktree }) => !provenCleanWorktree(worktree))
      .map(({ agentId, worktree }) => ({ agentId, path: worktree.path })),
  };
};

/**
 * Attributes each target change outside every scoped unit to the one
 * reviewed author head whose reviewed range changed that path to exactly
 * its final target entry, a deletion included. A path no such head
 * explains, or that two heads would explain, stays unexplained.
 */
interface AuthorAttributions {
  attributed: AuthorAttribution[];
  /** Run author heads whose review counts only with the run's request. */
  needRequest: ReviewedAuthorHead[];
  unexplained: string[];
  unfinished: RunAuthorHeads["unfinished"];
}

const authorAttributions = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  evidence: ShipmentOutcomeEvidence,
  request: AuthoringSidecar | undefined
): AuthorAttributions => {
  if (evidence.additionalPaths.length === 0) {
    return { attributed: [], needRequest: [], unexplained: [], unfinished: [] };
  }
  const root = lease.primaryCheckout;
  const heads = reviewedRunAuthorHeads(
    lease,
    inventory,
    evidence.targetRevision,
    request
  );
  const ranges = heads.reviewed.map((author) => ({
    author,
    paths: new Set(
      completeChangedPaths(root, "diff", RANGE_DIFF_OPTIONS, [
        `${author.base}...${author.head}`,
      ])
    ),
  }));
  const attributed: AuthorAttribution[] = [];
  const unexplained: string[] = [];
  for (const item of evidence.additionalPaths) {
    const sources = ranges.filter(
      ({ author, paths }) =>
        paths.has(item.path) &&
        targetTreeEntry(root, author.head, item.path) === item.entry
    );
    const [source] = sources;
    if (
      source &&
      new Set(sources.map(({ author }) => author.head)).size === 1
    ) {
      attributed.push({
        author: source.author,
        entry: item.entry,
        path: item.path,
      });
    } else {
      unexplained.push(item.path);
    }
  }
  return {
    attributed,
    needRequest: heads.needRequest,
    unexplained,
    unfinished: heads.unfinished,
  };
};

// Whether a retry with the run's request could attribute what is now
// unexplained: some run author head counts only under it.
const retriesWithRequest = (attributions: AuthorAttributions): boolean =>
  attributions.unexplained.length > 0 && attributions.needRequest.length > 0;

/**
 * A unit's rename originals its frozen scope does not show its source
 * removed. Git pairs any deletion with an added copy of the same bytes as a
 * rename, whoever made either, and the frozen scope's rename or copy pairing
 * does not say which of the two Git saw, so neither pairing is evidence. An
 * original counts only when the target no longer has it and it is one of
 * the unit's scoped paths that the frozen scope recorded, as a change of its
 * own in the unit's source, as removed. Anything else, a copy, a rename
 * without that recorded deletion, or a record without its pairing field,
 * stays for a reviewer.
 */
const unprovenOriginals = (
  lease: LoopLease,
  unit: ShipmentOutcomeUnitEvidence
): string[] => {
  const planned = lease.shipmentScope?.plan.units.find(
    (item) => item.id === unit.unitId
  );
  const scoped = new Set(planned?.paths ?? []);
  const removedBySource = (path: string): boolean => {
    const records = (lease.shipmentScope?.openingChanges ?? []).filter(
      (change) =>
        change.worktreePath === planned?.sourceWorktree && change.path === path
    );
    return (
      records.length === 1 &&
      records[0]?.originalPath === null &&
      records[0]?.sourceEntry === null
    );
  };
  return unit.originalPaths
    .filter(
      (item) =>
        !(
          item.entry === null &&
          scoped.has(item.path) &&
          removedBySource(item.path)
        )
    )
    .map((item) => item.path);
};

/**
 * Why Git does not prove this outcome, or nothing when it does: every scoped
 * unit's final target entries, rename originals included, are exactly the
 * opening source result its frozen scope recorded, every other path that
 * changed on the target came from a reviewed run author head whose checkout
 * is clean, and something was delivered. A reason naming a step the agent
 * can take now comes first, since the next step leads with it.
 */
const unprovenReasons = (
  lease: LoopLease,
  evidence: ShipmentOutcomeEvidence,
  attributions: AuthorAttributions
): string[] => {
  const reasons: string[] = [];
  if (retriesWithRequest(attributions)) {
    reasons.push(
      `pass the run's --authoring-request to loop finalize, as to loop start --mode resume: review attempt(s) ${attributions.needRequest.map((author) => author.attemptId).join(", ")} accept a head of this run's authors only under the saved review gate, and a run's request can make the gate adversarial, so without it finalize counts only a review that passes that gate`
    );
  }
  if (attributions.unfinished.length > 0) {
    reasons.push(
      `run author checkout(s) ${attributions.unfinished.map((author) => `${author.path} (${author.agentId})`).join(", ")} brought a head into the target but have staged, unstaged or untracked changes, or a status Git could not read whole or confirm, so their work may not be finished; finish or remove that work, and finalize attributes nothing to a checkout until it is proven clean`
    );
  }
  if (evidence.units.length === 0 && attributions.attributed.length === 0) {
    reasons.push(
      "the scope has no unit to deliver and no reviewed run author brought a change into the target, so there is no delivery to prove"
    );
  }
  for (const unit of evidence.units) {
    if (unit.mismatchedPaths.length > 0) {
      reasons.push(
        `unit ${unit.unitId}'s final target entry for ${listed(unit.mismatchedPaths)} differs from the result its scope recorded, so the target does not show it shipped as scoped`
      );
    }
    const originals = unprovenOriginals(lease, unit);
    if (originals.length > 0) {
      reasons.push(
        `Git pairs ${listed(originals)} with unit ${unit.unitId}'s scoped path(s) as a rename or copy original, but the frozen scope does not record the unit's source removing that path itself, so only a reviewer can say who removed or kept it`
      );
    }
  }
  if (attributions.unexplained.length > 0) {
    reasons.push(
      `${attributions.unexplained.length} path(s) changed on the target outside every scoped unit, and no reviewed head of a clean checkout of this run's own authors brought exactly that entry (${listed(attributions.unexplained)}); only a reviewer can say whether each was release preparation, another change, or unscoped work`
    );
  }
  return reasons;
};

/**
 * The receipt Git proves, in facts rather than placeholders. It says what
 * the bytes show and that it is not review evidence, since controller-written
 * outcome data never proves independent review; an attributed path names
 * the review the ledger holds for it.
 */
const provenReceipt = (
  lease: LoopLease,
  evidence: ShipmentOutcomeEvidence,
  attributed: readonly AuthorAttribution[]
): ShipmentOutcomeReceipt => {
  const target = evidence.targetRevision.slice(0, 12);
  return {
    additionalPaths: attributed.map(({ author, entry, path }) => ({
      classification: "external-target-change" as const,
      entry,
      path,
      reason:
        `Recorded by loop finalize from Git and the review ledger: at target ${target} this path has exactly its entry at head ${author.head.slice(0, 12)} of run author ${author.agentId}, which the target contains and whose reviewed range changed it; review attempt ${author.attemptId} of proposal ${author.proposalId} accepted that head clean.`.slice(
          0,
          TEXT_LIMIT
        ),
    })),
    runId: lease.runId,
    schemaVersion: 1,
    targetRevision: evidence.targetRevision,
    units: evidence.units.map((unit) => ({
      disposition: unit.disposition,
      evidence: [
        `Recorded by loop finalize from Git: each of the ${unit.finalPaths.length} scoped path(s) has, at target ${target}, exactly the entry the frozen scope recorded from its source. This proves the bytes, not review.`.slice(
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
  /**
   * The run's `--authoring-request`, applied to review revalidation as
   * `loop start --mode resume` applies it and never persisted.
   */
  authoringRequest?: AuthoringSidecar | undefined;
  /** The run is pausing for the user's answer. */
  awaitingUser: boolean;
  /**
   * Whether the run would prove verified delivery with this outcome
   * recorded: every unit's source shows its shipped head in the target, no
   * other author checkout the run prepared has a change, and the primary
   * checkout is proven clean or unchanged from its baseline.
   */
  deliveryVerified: (candidate: LoopLease) => boolean;
  /**
   * Why the primary checkout keeps delivery unverified with this outcome
   * recorded, or null when it does not.
   */
  primaryIssue: (candidate: LoopLease) => string | null;
  /**
   * Whether manifest verification passes as finalization judges it with
   * this outcome recorded, which accepts an unchanged primary the delivery
   * proof covers and late arrivals.
   */
  verificationOk: (candidate: LoopLease) => boolean;
}

/**
 * Records the outcome Git proves for a run with a frozen scope and no
 * outcome yet, at the worktree heads `inventory` shows. The caller holds the
 * loop and worktree-coordination locks.
 * Returns the lease to continue with and what happened, or a null recording
 * when no outcome was owed. Every refusal keeps the lease as it was.
 */
export const recordProvenShipmentOutcome = (
  repositoryPath: string,
  lease: LoopLease,
  inventory: RepositoryInventory,
  checks: ProvenOutcomeChecks
): { lease: LoopLease; recording: FinalizationOutcomeRecording | null } => {
  if (!lease.shipmentScope || lease.shipmentOutcome) {
    return { lease, recording: null };
  }
  const notRecorded = (why: string[], keptForRetry: string[] = []) => ({
    lease,
    recording: {
      ...(keptForRetry.length > 0 ? { keptForRetry } : {}),
      reasons: why,
      status: "not-recorded" as const,
    },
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
  let attributions: ReturnType<typeof authorAttributions>;
  try {
    attributions = authorAttributions(
      lease,
      inventory,
      evidence,
      checks.authoringRequest
    );
  } catch (error) {
    return notRecorded([
      `the review ledger and Git could not show which reviewed author head brought each other target change: ${errorText(error)}`,
    ]);
  }
  const reasons = unprovenReasons(lease, evidence, attributions);
  if (reasons.length > 0) {
    // Cleanup keeps every checkout a retry with the run's request reads,
    // those already attributed and those that need the request, or the
    // retry the first reason names could no longer attribute their heads
    // and would leave the whole outcome for the agent.
    return notRecorded(
      reasons,
      retriesWithRequest(attributions)
        ? [
            ...new Set(
              [
                ...attributions.attributed.map(({ author }) => author),
                ...attributions.needRequest,
              ].map((author) => author.path)
            ),
          ]
        : []
    );
  }
  let checked: ReturnType<typeof checkShipmentOutcomeInput>;
  let verified = false;
  let primaryIssue: string | null = null;
  let consistent = false;
  try {
    checked = checkShipmentOutcomeInput(
      lease.ownerAgentId,
      provenReceipt(lease, evidence, attributions.attributed)
    );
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
    primaryIssue = verified ? null : checks.primaryIssue(candidate);
    consistent = verified && checks.verificationOk(candidate);
  } catch (error) {
    return notRecorded([
      `the proven outcome could not be checked: ${errorText(error)}`,
    ]);
  }
  if (!verified) {
    // The primary's reason names its own next step, so it leads.
    return notRecorded([
      ...(primaryIssue ? [primaryIssue] : []),
      "the target holds every scoped unit's exact result, but a unit's source checkout does not show its shipped head in the target (it has other changes, or the target does not contain its head), an author checkout this run prepared has staged, unstaged or untracked changes, or the target changes prove no delivery",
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
