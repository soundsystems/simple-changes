import { createHash } from "node:crypto";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import type { RefusalGuardId } from "./refusal-guards.ts";
import {
  holdReasons,
  mergedHeadDeletionCandidate,
  type RemoteBranchHolds,
} from "./remote-branch-prune.ts";
import {
  coverageDigest,
  remoteInventoryDigest,
  splitRemoteBranchReconciliationInput,
  validateLedgerBranchEntry,
  validateOpeningRemoteInventory,
  validateRemoteBranchReconciliation,
} from "./remote-branch-reconciliation.ts";
import { validateSchema } from "./schema.ts";
import type {
  RemoteBranchOpenProposalTarget,
  RemoteBranchReconciliationEntry,
  RemoteBranchReconciliationReceipt,
  RemoteInventoryCoverage,
} from "./types.ts";

/**
 * Builds remote-branch-reconciliation receipts from normalized provider pages.
 * This module never calls a provider: a fetcher behind the provider boundary
 * (for GitLab, `scripts/adapters/gitlab-remote-inventory.ts`) writes the
 * pages, and everything here is computed from them and from Git-free data.
 */

type ProposalState = "open" | "merged" | "closed";

export interface RemoteInventoryBranchItem {
  headRevision: string;
  name: string;
  protected: boolean;
}

export interface RemoteInventoryProposalItem {
  headRevision: string | null;
  objectId: string;
  sourceBranch: string;
  state: ProposalState;
}

export interface RemoteInventoryPages {
  branchPages: Array<{
    branches: RemoteInventoryBranchItem[];
    cursorIn: string | null;
    cursorOut: string | null;
    responseDigest?: string;
  }>;
  evidence?: string[];
  observedAt: string;
  project: string;
  proposalPages: Array<{
    cursorIn: string | null;
    cursorOut: string | null;
    /** Every open proposal on the raw page, from any project, and its target. */
    openProposalTargets?: RemoteBranchOpenProposalTarget[];
    proposals: RemoteInventoryProposalItem[];
    responseDigest?: string;
  }>;
  provider: string;
  schemaVersion: 1;
  targetBranch: string;
}

export interface RemoteInventoryDecisions {
  deletedBranches: Array<{
    evidence: string[];
    name: string;
    obsoleteProof?: "target-contains-head" | "provider-diff-empty";
    supersession?: {
      approvedBy: string;
      initialHeadRevision: string;
      reason: string;
      replacementRevisions: string[];
    };
  }>;
  schemaVersion: 1;
}

type ProposalRecord = RemoteBranchReconciliationEntry["proposals"][number];

/** A receipt branch entry as `loop reconcile-remote-branches` accepts it. */
export type RemoteInventoryBranchEntry = RemoteBranchReconciliationEntry & {
  /**
   * An opening branch deleted outside the run: no merged proposal or decision
   * proves it obsolete, so the build records it without claiming delivery,
   * merge, or obsolescence. `loop reconcile-remote-branches` keeps it in a
   * sidecar and pins the last head when it is present locally.
   */
  externalDeletion?: { lastHeadRevision: string };
  mergedHeadAncestry?: {
    initialHeadRevision: string;
    mergedHeadRevision: string;
    proposalObjectId: string;
  };
  supersession?: NonNullable<
    RemoteInventoryDecisions["deletedBranches"][number]["supersession"]
  >;
};

export type RemoteInventoryReceipt = Omit<
  RemoteBranchReconciliationReceipt,
  "branches"
> & {
  branches: RemoteInventoryBranchEntry[];
  /** Final receipts only, and only when every proposal page listed them. */
  openProposalTargets?: RemoteBranchOpenProposalTarget[];
};

/**
 * A preserved branch the build proposes deleting. It is only a proposal: each
 * deletion still goes through `loop guard`, an exact provider deletion,
 * `loop verify`, and a fresh final inventory that records it.
 */
export interface RemoteInventoryDeletionProposal {
  basis: "merged-proposal-head" | "decision";
  headRevision: string;
  name: string;
  proof:
    | "merged-proposal-head"
    | "target-contains-head"
    | "provider-diff-empty"
    | "supersession";
  proposalObjectId?: string;
}

export interface RemoteInventoryBuild {
  phase: "opening" | "final";
  receipt: RemoteInventoryReceipt;
  summary: {
    arrivedBranches: string[];
    branches: number;
    deletedBranches: string[];
    deletionProposals: RemoteInventoryDeletionProposal[];
    /**
     * Opening branches deleted outside the run, which no merged proposal or
     * decision proves obsolete. Also listed in `deletedBranches`.
     */
    externallyDeletedBranches: Array<{
      lastHeadRevision: string;
      name: string;
    }>;
    /** Merged-proposal heads not proposed, with every reason. */
    heldBranches: Array<{
      headRevision: string;
      name: string;
      reasons: string[];
    }>;
    movedBranches: string[];
    proposals: number;
    targetRevision: string;
  };
}

/**
 * Local holds for the final build, resolved once the target revision is
 * known. It throws when the holds cannot be read, and the build then proposes
 * nothing.
 */
export type RemoteInventoryHoldResolver = (
  targetBranch: string,
  targetRevision: string
) => RemoteBranchHolds;

interface Snapshot {
  branches: Map<string, RemoteInventoryBranchItem>;
  branchPages: RemoteInventoryPages["branchPages"];
  input: RemoteInventoryPages;
  /** Null when any proposal page omits its open proposal targets. */
  openTargets: RemoteBranchOpenProposalTarget[] | null;
  proposalPages: RemoteInventoryPages["proposalPages"];
  proposalsByBranch: Map<string, ProposalRecord[]>;
  target: RemoteInventoryBranchItem;
}

const fail = (message: string, guard: RefusalGuardId): never => {
  throw new SimpleChangesError(
    `Cannot build the remote inventory: ${message}`,
    EXIT_CODES.validation,
    { guard }
  );
};

const digestJson = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const byName = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
};

const assertCursorChain = (
  kind: string,
  pages: ReadonlyArray<{ cursorIn: string | null; cursorOut: string | null }>
): void => {
  if (pages[0]?.cursorIn !== null || pages.at(-1)?.cursorOut !== null) {
    fail(
      `${kind} pages must start at the first page (cursorIn null) and end at the last (cursorOut null)`,
      "remote-pages-incomplete"
    );
  }
  for (let index = 1; index < pages.length; index += 1) {
    const cursor = pages[index]?.cursorIn;
    if (cursor === null || cursor !== pages[index - 1]?.cursorOut) {
      fail(
        `${kind} page ${index + 1} does not continue from the cursor page ${index} returned; only the first page starts and only the last page ends`,
        "remote-pages-incomplete"
      );
    }
  }
};

/**
 * Open proposal targets are known only when every proposal page lists them,
 * and each list must name every open proposal its own page carries, so a
 * fetcher that dropped one cannot hide a target.
 */
const readOpenTargets = (
  input: RemoteInventoryPages
): RemoteBranchOpenProposalTarget[] | null => {
  if (input.proposalPages.some((page) => !page.openProposalTargets)) {
    return null;
  }
  const targets: RemoteBranchOpenProposalTarget[] = [];
  const seen = new Set<string>();
  for (const [index, page] of input.proposalPages.entries()) {
    const listed = page.openProposalTargets ?? [];
    for (const target of listed) {
      if (seen.has(target.objectId)) {
        fail(
          `open proposal ${target.objectId} is listed twice in openProposalTargets; the provider listing shifted during pagination, so fetch it again`,
          "remote-pages-incomplete"
        );
      }
      seen.add(target.objectId);
      targets.push({
        objectId: target.objectId,
        targetBranch: target.targetBranch,
      });
    }
    for (const proposal of page.proposals) {
      if (
        proposal.state === "open" &&
        !listed.some((target) => target.objectId === proposal.objectId)
      ) {
        fail(
          `open proposal ${proposal.objectId} on proposal page ${index + 1} is missing from that page's openProposalTargets`,
          "remote-pages-incomplete"
        );
      }
    }
  }
  return targets.sort((left, right) => byName(left.objectId, right.objectId));
};

const readSnapshot = (value: unknown): Snapshot => {
  const input = validateSchema<RemoteInventoryPages>(
    "remote-inventory-pages",
    value
  );
  assertCursorChain("branch", input.branchPages);
  assertCursorChain("proposal", input.proposalPages);
  const branches = new Map<string, RemoteInventoryBranchItem>();
  for (const item of input.branchPages.flatMap((page) => page.branches)) {
    if (branches.has(item.name)) {
      fail(
        `branch ${item.name} appears on two pages; the provider listing shifted during pagination, so fetch it again`,
        "remote-pages-incomplete"
      );
    }
    branches.set(item.name, item);
  }
  const target = branches.get(input.targetBranch);
  if (!target) {
    fail(
      `target branch ${input.targetBranch} is not in the branch pages`,
      "remote-pages-incomplete"
    );
  }
  const seenProposals = new Set<string>();
  const proposalsByBranch = new Map<string, ProposalRecord[]>();
  for (const item of input.proposalPages.flatMap((page) => page.proposals)) {
    if (seenProposals.has(item.objectId)) {
      fail(
        `proposal ${item.objectId} appears twice; the provider listing shifted during pagination, so fetch it again`,
        "remote-pages-incomplete"
      );
    }
    seenProposals.add(item.objectId);
    const records = proposalsByBranch.get(item.sourceBranch) ?? [];
    records.push({
      headRevision: item.headRevision,
      objectId: item.objectId,
      state: item.state,
    });
    proposalsByBranch.set(item.sourceBranch, records);
  }
  return {
    branches,
    branchPages: input.branchPages,
    input,
    openTargets: readOpenTargets(input),
    proposalPages: input.proposalPages,
    proposalsByBranch,
    target: target as RemoteInventoryBranchItem,
  };
};

/**
 * Coverage pages for one snapshot. A branch page accounts every branch on it;
 * a proposal page accounts only the proposals whose source branch is in the
 * ledger, which is the count the receipt validator expects.
 */
const coveragePages = (
  snapshot: Snapshot,
  ledgerBranches: ReadonlySet<string>
) => ({
  branches: snapshot.branchPages.map((page) => ({
    cursorIn: page.cursorIn,
    cursorOut: page.cursorOut,
    itemCount: page.branches.length,
    responseDigest: page.responseDigest ?? digestJson(page.branches),
  })),
  proposals: snapshot.proposalPages.map((page) => ({
    cursorIn: page.cursorIn,
    cursorOut: page.cursorOut,
    itemCount: page.proposals.filter((proposal) =>
      ledgerBranches.has(proposal.sourceBranch)
    ).length,
    responseDigest: page.responseDigest ?? digestJson(page.proposals),
  })),
});

/**
 * Fills each coverage proof's `ledgerDigest` from the receipt itself, with the
 * same function the validator uses.
 */
const withLedgerDigests = (
  receipt: RemoteBranchReconciliationReceipt,
  phase: "initial" | "final",
  pages: ReturnType<typeof coveragePages>
): RemoteInventoryCoverage => ({
  branches: {
    ledgerDigest: coverageDigest(
      receipt,
      phase,
      "branches",
      pages.branches.map((page) => page.responseDigest)
    ),
    pages: pages.branches,
  },
  proposalStates: ["closed", "merged", "open"],
  proposals: {
    ledgerDigest: coverageDigest(
      receipt,
      phase,
      "proposals",
      pages.proposals.map((page) => page.responseDigest)
    ),
    pages: pages.proposals,
  },
});

const PLACEHOLDER_COVERAGE: RemoteInventoryCoverage = {
  branches: { ledgerDigest: "", pages: [] },
  proposalStates: ["closed", "merged", "open"],
  proposals: { ledgerDigest: "", pages: [] },
};

const preservedClassification = (
  name: string,
  isProtected: boolean,
  targetBranch: string,
  moved: boolean,
  proposals: readonly ProposalRecord[]
): Pick<RemoteBranchReconciliationEntry, "classification" | "disposition"> => {
  if (name === targetBranch) {
    return {
      classification: "canonical-target",
      disposition: "preserved-target",
    };
  }
  if (isProtected) {
    return { classification: "protected", disposition: "preserved-protected" };
  }
  if (
    !moved &&
    proposals.some(
      (proposal) =>
        proposal.state === "open" && proposal.observedFinally !== false
    )
  ) {
    return {
      classification: "open-proposal",
      disposition: "preserved-open-proposal",
    };
  }
  // Every other preserved branch stays ambiguous: a builder cannot audit it.
  return { classification: "ambiguous", disposition: "preserved-ambiguous" };
};

const inputEvidence = (snapshot: Snapshot): string[] =>
  snapshot.input.evidence ?? [];

/**
 * An open proposal names a branch the ledger must preserve, so one whose
 * source branch is missing from the ledger cannot be accounted and refuses.
 * Merged and closed proposals of long-deleted branches are history.
 */
const assertOpenProposalsAccounted = (
  snapshot: Snapshot,
  ledger: ReadonlySet<string>
): void => {
  for (const [branch, proposals] of snapshot.proposalsByBranch) {
    const open = proposals.find((proposal) => proposal.state === "open");
    if (open && !ledger.has(branch)) {
      fail(
        `proposal ${open.objectId} is open on ${branch}, which no inventory lists; restore or close it, or report it, then fetch again`,
        "remote-open-proposal-unlisted"
      );
    }
  }
};

const buildOpening = (snapshot: Snapshot): RemoteInventoryBuild => {
  const names = [...snapshot.branches.keys()].sort(byName);
  assertOpenProposalsAccounted(snapshot, new Set(names));
  const branches: RemoteInventoryBranchEntry[] = names.map((name) => {
    const branch = snapshot.branches.get(name) as RemoteInventoryBranchItem;
    const proposals = snapshot.proposalsByBranch.get(name) ?? [];
    return {
      ...preservedClassification(
        name,
        branch.protected,
        snapshot.input.targetBranch,
        false,
        proposals
      ),
      evidence: [
        `Complete paginated ${snapshot.input.provider} branch and all-state proposal inventory observed at ${snapshot.input.observedAt}; every branch is preserved at opening.`,
        ...inputEvidence(snapshot),
      ],
      finalHeadRevision: branch.headRevision,
      initialHeadRevision: branch.headRevision,
      name,
      obsoleteProof: null,
      proposals,
      protected: branch.protected,
    };
  });
  const pages = coveragePages(snapshot, new Set(names));
  const draft: RemoteBranchReconciliationReceipt = {
    branches,
    finalBranchCount: branches.length,
    finalCoverage: PLACEHOLDER_COVERAGE,
    finalInventoryComplete: true,
    initialBranchCount: branches.length,
    initialCoverage: PLACEHOLDER_COVERAGE,
    initialInventoryComplete: true,
    observedAt: snapshot.input.observedAt,
    project: snapshot.input.project,
    provider: snapshot.input.provider,
    schemaVersion: 1,
    targetBranch: snapshot.input.targetBranch,
    targetRevision: snapshot.target.headRevision,
  };
  const coverage = withLedgerDigests(draft, "initial", pages);
  const receipt = {
    ...draft,
    finalCoverage: coverage,
    initialCoverage: coverage,
  };
  validateOpeningRemoteInventory(receipt);
  return {
    phase: "opening",
    receipt,
    summary: {
      arrivedBranches: [],
      branches: branches.length,
      deletedBranches: [],
      deletionProposals: [],
      externallyDeletedBranches: [],
      heldBranches: [],
      movedBranches: [],
      proposals: branches.reduce(
        (total, branch) => total + branch.proposals.length,
        0
      ),
      targetRevision: receipt.targetRevision,
    },
  };
};

const sameProposal = (left: ProposalRecord, right: ProposalRecord): boolean =>
  left.objectId === right.objectId &&
  left.state === right.state &&
  left.headRevision === right.headRevision;

/**
 * The ledger keeps one record for a proposal seen unchanged in both
 * inventories, and two when it changed: the opening record marked
 * `observedFinally: false`, then the final one marked `observedInitially:
 * false`. Opening records keep their opening order so the receipt's initial
 * phase reproduces the opening inventory exactly.
 */
const mergedProposalRecords = (
  opening: readonly ProposalRecord[],
  final: readonly ProposalRecord[]
): ProposalRecord[] => {
  const records: ProposalRecord[] = [];
  const unchanged = new Set<string>();
  for (const proposal of opening) {
    const { headRevision, objectId, state } = proposal;
    const current = final.find((item) => item.objectId === objectId);
    if (current && sameProposal(current, proposal)) {
      unchanged.add(objectId);
      records.push({ headRevision, objectId, state });
    } else {
      records.push({ headRevision, objectId, observedFinally: false, state });
    }
  }
  for (const proposal of final) {
    if (!unchanged.has(proposal.objectId)) {
      records.push({ ...proposal, observedInitially: false });
    }
  }
  return records;
};

const decisionFor = (
  decisions: RemoteInventoryDecisions | null,
  name: string
): RemoteInventoryDecisions["deletedBranches"][number] | undefined =>
  decisions?.deletedBranches.find((decision) => decision.name === name);

/**
 * Mechanical deletion proof from provider records alone: a final merged
 * record at the exact opening head, or the one proposal open at the opening
 * head that later merged at another head. `loop reconcile-remote-branches`
 * still checks the second case's ancestry and target containment with Git.
 */
const mergedProof = (
  initialHead: string,
  proposals: readonly ProposalRecord[]
): Pick<
  RemoteInventoryBranchEntry,
  | "classification"
  | "disposition"
  | "evidence"
  | "mergedHeadAncestry"
  | "obsoleteProof"
> | null => {
  const atHead = proposals.find(
    (proposal) =>
      proposal.observedFinally !== false &&
      proposal.state === "merged" &&
      proposal.headRevision === initialHead
  );
  if (atHead) {
    return {
      classification: "merged-obsolete",
      disposition: "deleted-merged",
      evidence: [
        `Proposal ${atHead.objectId} merged at the exact opening head ${initialHead}, and the branch is absent from the final inventory.`,
      ],
      obsoleteProof: "merged-proposal-head",
    };
  }
  const openedAtHead = proposals.filter(
    (proposal) =>
      proposal.state === "open" &&
      proposal.headRevision === initialHead &&
      proposal.observedFinally === false
  );
  const mergedLater = proposals.filter(
    (proposal) =>
      proposal.state === "merged" &&
      proposal.observedInitially === false &&
      openedAtHead.some((open) => open.objectId === proposal.objectId)
  );
  const [merged] = mergedLater;
  if (
    !(
      openedAtHead.length === 1 &&
      mergedLater.length === 1 &&
      merged?.headRevision
    )
  ) {
    return null;
  }
  return {
    classification: "merged-obsolete",
    disposition: "deleted-merged",
    evidence: [
      `Proposal ${merged.objectId} was open at the opening head ${initialHead} and merged at ${merged.headRevision}; loop reconcile-remote-branches verifies with Git that the opening head is that merged head's ancestor and that the target contains it.`,
    ],
    mergedHeadAncestry: {
      initialHeadRevision: initialHead,
      mergedHeadRevision: merged.headRevision,
      proposalObjectId: merged.objectId,
    },
    obsoleteProof: "merged-proposal-head",
  };
};

const deletedEntry = (
  opening: RemoteBranchReconciliationEntry,
  proposals: ProposalRecord[],
  decisions: RemoteInventoryDecisions | null
): RemoteInventoryBranchEntry => {
  const initialHead = opening.initialHeadRevision as string;
  const base = {
    finalHeadRevision: null,
    initialHeadRevision: initialHead,
    name: opening.name,
    proposals,
    protected: opening.protected,
  };
  const finalRecords = proposals.filter(
    (proposal) => proposal.observedFinally !== false
  );
  if (finalRecords.some((proposal) => proposal.state === "open")) {
    fail(
      `branch ${opening.name} was deleted while a proposal on it is still open; no receipt can record that deletion, so report the branch, its opening head ${initialHead}, and the open proposal to the user`,
      "remote-deletion-decision-invalid"
    );
  }
  const decision = decisionFor(decisions, opening.name);
  const merged = mergedProof(initialHead, proposals);
  if (merged && decision) {
    fail(
      `branch ${opening.name} is already proven obsolete by its merged proposal; remove its decision`,
      "remote-deletion-decision-invalid"
    );
  }
  if (merged) {
    return { ...base, ...merged };
  }
  if (!decision) {
    // Nothing proves the work obsolete and this run never proposed or
    // approved deleting it, so it was deleted outside the run. Record that
    // truthfully: ambiguous, with no proof, and never delivered or obsolete.
    return {
      ...base,
      classification: "ambiguous",
      disposition: "deleted-proven-obsolete",
      evidence: [
        `Deleted outside this run: present at ${initialHead} in the opening inventory and absent from the final inventory, with no merged proposal or decision that proves it obsolete. This records no delivery, merge, or obsolescence; its last known head is ${initialHead}.`,
      ],
      externalDeletion: { lastHeadRevision: initialHead },
      obsoleteProof: null,
    };
  }
  // The validator judges an audited deletion by the final proposal records.
  const states = new Set(finalRecords.map((proposal) => proposal.state));
  let classification: "closed-unmerged" | "no-proposal";
  if (states.size === 0) {
    classification = "no-proposal";
  } else if (states.has("closed") && !states.has("merged")) {
    classification = "closed-unmerged";
  } else {
    return fail(
      `branch ${opening.name} has a merged proposal record that does not prove its deletion, so no decision can record it; report it to the user`,
      "remote-deletion-decision-invalid"
    );
  }
  if (Boolean(decision.obsoleteProof) === Boolean(decision.supersession)) {
    fail(
      `the decision for ${opening.name} must name exactly one of obsoleteProof or supersession`,
      "remote-deletion-decision-invalid"
    );
  }
  return {
    ...base,
    classification,
    disposition: "deleted-proven-obsolete",
    evidence: decision.evidence,
    obsoleteProof: decision.obsoleteProof ?? null,
    ...(decision.supersession ? { supersession: decision.supersession } : {}),
  };
};

const presentEntry = (
  opening: RemoteBranchReconciliationEntry | undefined,
  current: RemoteInventoryBranchItem,
  proposals: ProposalRecord[],
  targetBranch: string
): RemoteInventoryBranchEntry => {
  const initialHead = opening?.initialHeadRevision ?? null;
  const moved = initialHead !== null && initialHead !== current.headRevision;
  let evidence: string;
  if (!opening) {
    evidence = `Arrived after the opening inventory at ${current.headRevision}; preserved.`;
  } else if (moved) {
    evidence = `Moved from ${initialHead} to ${current.headRevision} after the opening inventory; preserved.`;
  } else {
    evidence = `Present at ${current.headRevision} in the opening and final inventories; preserved.`;
  }
  return {
    ...preservedClassification(
      current.name,
      current.protected,
      targetBranch,
      opening === undefined || moved,
      proposals
    ),
    evidence: [evidence],
    finalHeadRevision: current.headRevision,
    initialHeadRevision: initialHead,
    name: current.name,
    obsoleteProof: null,
    proposals,
    protected: current.protected,
  };
};

const assertDecisionsUsed = (
  decisions: RemoteInventoryDecisions | null,
  used: ReadonlySet<string>
): void => {
  const names = (decisions?.deletedBranches ?? []).map(
    (decision) => decision.name
  );
  if (new Set(names).size !== names.length) {
    fail(
      "each deleted branch may have only one decision",
      "remote-deletion-decision-invalid"
    );
  }
  const unused = names.filter((name) => !used.has(name));
  if (unused.length > 0) {
    fail(
      `decisions name branches that were neither deleted during the run nor present in both inventories: ${unused.join(", ")}`,
      "remote-deletion-decision-invalid"
    );
  }
};

/** Why the build cannot propose deleting a branch at a head, if anything. */
type DeletionBlockers = (name: string, headRevision: string) => string[];

const deletionBlockers = (
  snapshot: Snapshot,
  resolveHolds: RemoteInventoryHoldResolver | undefined
): DeletionBlockers => {
  const general: string[] = [];
  let holds: RemoteBranchHolds | null = null;
  if (resolveHolds) {
    try {
      holds = resolveHolds(
        snapshot.input.targetBranch,
        snapshot.target.headRevision
      );
    } catch (error) {
      general.push(
        `live worktrees and claims could not be checked (${error instanceof Error ? error.message : String(error)})`
      );
    }
  } else {
    general.push(
      "no repository was available to check live worktrees and claims"
    );
  }
  if (snapshot.openTargets === null) {
    general.push(
      "the proposal pages do not list open proposal targets, so an open proposal targeting the branch cannot be ruled out"
    );
  }
  return (name, headRevision) => [
    ...general,
    ...(holds
      ? holdReasons(name, headRevision, holds, snapshot.openTargets)
      : []),
  ];
};

/**
 * A decision for a branch still present approves deleting it: the build
 * proposes the deletion, and once the branch is gone the same decision
 * records it. Rather than restating the receipt's rules, it builds the entry
 * exactly as the later build will and judges it with the receipt's own
 * per-branch validator, so a proposal is made only when the identical
 * decision will record the deletion. On top of that it refuses what the
 * receipt cannot see: a head that moved during the run (the receipt would
 * check the opening head, not the deleted one), an open proposal into the
 * branch, and a live worktree or claim.
 */
const presentDecisionProposal = (
  opening: RemoteBranchReconciliationEntry,
  current: RemoteInventoryBranchItem,
  proposals: ProposalRecord[],
  decisions: RemoteInventoryDecisions,
  target: { targetBranch: string; targetRevision: string },
  blockers: DeletionBlockers
): RemoteInventoryDeletionProposal => {
  const { name } = current;
  const head = current.headRevision;
  const refuse = (why: string): never =>
    fail(
      `the decision for ${name} cannot approve deleting it: ${why}`,
      "remote-deletion-decision-invalid"
    );
  const reason = (error: unknown): string =>
    (error instanceof Error ? error.message : String(error)).replace(
      "Cannot build the remote inventory: ",
      ""
    );
  if (name === target.targetBranch || current.protected) {
    refuse("it is the canonical target or a protected branch");
  }
  if (opening.initialHeadRevision !== head) {
    refuse(
      `its head moved from ${opening.initialHeadRevision} to ${head} during the run; decide it from the next run's opening inventory`
    );
  }
  let deleted: RemoteInventoryBranchEntry;
  try {
    deleted = deletedEntry(opening, proposals, decisions);
  } catch (error) {
    return refuse(
      `once it is deleted, the build would refuse it (${reason(error)})`
    );
  }
  const { externalDeletion, mergedHeadAncestry, supersession, ...entry } =
    deleted;
  if (externalDeletion) {
    return refuse("it has no decision to record its deletion");
  }
  if (mergedHeadAncestry || entry.disposition === "deleted-merged") {
    return refuse("its merged proposal already proves it; remove its decision");
  }
  try {
    validateLedgerBranchEntry(
      entry,
      target,
      supersession ? { ...supersession, branch: name } : undefined
    );
  } catch (error) {
    refuse(
      `once it is deleted, the receipt would refuse it (${reason(error)})`
    );
  }
  const reasons = blockers(name, head);
  if (reasons.length > 0) {
    refuse(reasons.join("; "));
  }
  return {
    basis: "decision",
    headRevision: head,
    name,
    proof: entry.obsoleteProof ?? "supersession",
  };
};

/**
 * Merged-proposal heads the provider proves finished, split into deletion
 * proposals and branches held back with every reason.
 */
const mergedHeadProposals = (
  branches: readonly RemoteInventoryBranchEntry[],
  targetBranch: string,
  decided: ReadonlySet<string>,
  blockers: DeletionBlockers
): Pick<
  RemoteInventoryBuild["summary"],
  "deletionProposals" | "heldBranches"
> => {
  const deletionProposals: RemoteInventoryDeletionProposal[] = [];
  const heldBranches: RemoteInventoryBuild["summary"]["heldBranches"] = [];
  for (const branch of branches) {
    const candidate = decided.has(branch.name)
      ? null
      : mergedHeadDeletionCandidate(branch, targetBranch);
    if (!candidate) {
      continue;
    }
    const reasons = blockers(branch.name, candidate.headRevision);
    if (reasons.length > 0) {
      heldBranches.push({
        headRevision: candidate.headRevision,
        name: branch.name,
        reasons,
      });
      continue;
    }
    deletionProposals.push({
      basis: "merged-proposal-head",
      headRevision: candidate.headRevision,
      name: branch.name,
      proof: "merged-proposal-head",
      proposalObjectId: candidate.proposalObjectId,
    });
  }
  return { deletionProposals, heldBranches };
};

const buildFinal = (
  snapshot: Snapshot,
  openingValue: unknown,
  decisions: RemoteInventoryDecisions | null,
  resolveHolds: RemoteInventoryHoldResolver | undefined
): RemoteInventoryBuild => {
  const opening = validateOpeningRemoteInventory(openingValue);
  const { input } = snapshot;
  if (
    opening.provider !== input.provider ||
    opening.project !== input.project ||
    opening.targetBranch !== input.targetBranch
  ) {
    fail(
      `the final pages describe ${input.provider} ${input.project} ${input.targetBranch}, but the opening inventory describes ${opening.provider} ${opening.project} ${opening.targetBranch}`,
      "remote-reconciliation-mismatch"
    );
  }
  const openingNames = new Set(opening.branches.map((branch) => branch.name));
  const deleted = new Set<string>();
  const moved: string[] = [];
  const blockers = deletionBlockers(snapshot, resolveHolds);
  const approved: RemoteInventoryDeletionProposal[] = [];
  const branches: RemoteInventoryBranchEntry[] = opening.branches.map(
    (openingBranch) => {
      const current = snapshot.branches.get(openingBranch.name);
      const proposals = mergedProposalRecords(
        openingBranch.proposals,
        snapshot.proposalsByBranch.get(openingBranch.name) ?? []
      );
      if (!current) {
        if (
          openingBranch.name === input.targetBranch ||
          openingBranch.protected
        ) {
          fail(
            `${openingBranch.protected ? "protected branch" : "the canonical target"} ${openingBranch.name} is missing from the final inventory`,
            "remote-branch-changed"
          );
        }
        deleted.add(openingBranch.name);
        return deletedEntry(openingBranch, proposals, decisions);
      }
      if (current.protected !== openingBranch.protected) {
        fail(
          `branch ${current.name} changed protection during the run; a receipt cannot record both states, so report it and take a fresh opening inventory on the next run`,
          "remote-branch-changed"
        );
      }
      if (
        current.headRevision !== openingBranch.initialHeadRevision &&
        current.name !== input.targetBranch
      ) {
        moved.push(current.name);
      }
      if (decisions && decisionFor(decisions, current.name) !== undefined) {
        approved.push(
          presentDecisionProposal(
            openingBranch,
            current,
            proposals,
            decisions,
            {
              targetBranch: input.targetBranch,
              targetRevision: snapshot.target.headRevision,
            },
            blockers
          )
        );
      }
      return presentEntry(
        openingBranch,
        current,
        proposals,
        input.targetBranch
      );
    }
  );
  const decided = new Set(approved.map((proposal) => proposal.name));
  assertDecisionsUsed(decisions, new Set([...deleted, ...decided]));
  const arrived = [...snapshot.branches.keys()]
    .filter((name) => !openingNames.has(name))
    .sort(byName);
  for (const name of arrived) {
    branches.push(
      presentEntry(
        undefined,
        snapshot.branches.get(name) as RemoteInventoryBranchItem,
        (snapshot.proposalsByBranch.get(name) ?? []).map((proposal) => ({
          ...proposal,
          observedInitially: false,
        })),
        input.targetBranch
      )
    );
  }
  for (const branch of branches) {
    branch.evidence.push(...inputEvidence(snapshot));
  }
  const ledgerNames = new Set(branches.map((branch) => branch.name));
  assertOpenProposalsAccounted(snapshot, ledgerNames);
  const draft: RemoteBranchReconciliationReceipt = {
    branches,
    finalBranchCount: snapshot.branches.size,
    finalCoverage: PLACEHOLDER_COVERAGE,
    finalInventoryComplete: true,
    initialBranchCount: opening.initialBranchCount,
    initialCoverage: opening.initialCoverage,
    initialInventoryComplete: true,
    observedAt: input.observedAt,
    project: input.project,
    provider: input.provider,
    schemaVersion: 1,
    targetBranch: input.targetBranch,
    targetRevision: snapshot.target.headRevision,
  };
  const receipt: RemoteInventoryReceipt = {
    ...draft,
    branches,
    finalCoverage: withLedgerDigests(
      draft,
      "final",
      coveragePages(snapshot, ledgerNames)
    ),
    ...(snapshot.openTargets
      ? { openProposalTargets: snapshot.openTargets }
      : {}),
  };
  const split = splitRemoteBranchReconciliationInput(receipt);
  const validated = validateRemoteBranchReconciliation(
    split.receipt,
    split.ancestryProofs,
    split.supersessions,
    split.externalDeletions
  );
  if (
    remoteInventoryDigest(opening, "final") !==
    remoteInventoryDigest(validated, "initial")
  ) {
    fail(
      "the final receipt does not begin from the exact opening inventory",
      "remote-reconciliation-mismatch"
    );
  }
  const merged = mergedHeadProposals(
    branches,
    input.targetBranch,
    decided,
    blockers
  );
  return {
    phase: "final",
    receipt,
    summary: {
      arrivedBranches: arrived,
      branches: snapshot.branches.size,
      deletedBranches: [...deleted],
      deletionProposals: [...merged.deletionProposals, ...approved],
      externallyDeletedBranches: split.externalDeletions.map((deletion) => ({
        lastHeadRevision: deletion.lastHeadRevision,
        name: deletion.branch,
      })),
      heldBranches: merged.heldBranches,
      movedBranches: moved,
      proposals: branches.reduce(
        (total, branch) =>
          total +
          branch.proposals.filter(
            (proposal) => proposal.observedFinally !== false
          ).length,
        0
      ),
      targetRevision: receipt.targetRevision,
    },
  };
};

/**
 * Builds the opening receipt from one snapshot, or, given the exact opening
 * receipt the run started with, the final reconciliation receipt over the
 * union of both inventories. Either result is validated with the runtime's
 * own receipt validator before it is returned.
 */
export const buildRemoteInventory = (
  pages: unknown,
  options: {
    decisions?: unknown;
    opening?: unknown;
    resolveHolds?: RemoteInventoryHoldResolver;
  } = {}
): RemoteInventoryBuild => {
  const snapshot = readSnapshot(pages);
  if (options.opening === undefined) {
    if (options.decisions !== undefined) {
      fail(
        "deletion decisions apply only to a final inventory",
        "remote-deletion-decision-invalid"
      );
    }
    return buildOpening(snapshot);
  }
  const decisions =
    options.decisions === undefined
      ? null
      : validateSchema<RemoteInventoryDecisions>(
          "remote-inventory-decisions",
          options.decisions
        );
  return buildFinal(snapshot, options.opening, decisions, options.resolveHolds);
};
