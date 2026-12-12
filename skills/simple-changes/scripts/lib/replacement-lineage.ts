import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  localBranchForTargetRef,
  PATCH_EQUIVALENCE_MAX_COMMITS,
  REVIEWED_REPLACEMENT_METHOD,
  targetContainmentAudit,
  targetContainsRevision,
} from "./cleanup-core.ts";
import {
  EXIT_CODES,
  type RefusalArguments,
  SimpleChangesError,
} from "./errors.ts";
import { proveExactByteTargetContainment } from "./exact-byte-proof.ts";
import { decodeUtf8 } from "./extensions.ts";
import {
  completeLine,
  completeListing,
  completeRevisionList,
} from "./git-complete.ts";
import { sha256Json } from "./hash.ts";
import { parseWorktreeList } from "./inventory.ts";
import {
  type ArchiveRetentionPolicy,
  archiveRetentionPolicy,
} from "./policy.ts";
import { runGit, runGitBytes } from "./process.ts";
import {
  type CommitAttestations,
  commitAttestations,
  type InstanceParties,
  type InstanceSummary,
  instanceIndependence,
  instanceSummary,
  REVIEWER_INSTANCE_OPTION,
  replacementLineageInstancesRecord,
} from "./receipt-instances.ts";
import type { RefusalGuardId } from "./refusal-guards.ts";
import type { RuntimeIdentity } from "./review-ledger.ts";
import { validateSchema } from "./schema.ts";
import type {
  RepositoryInventory,
  WorktreeClaim,
  WorktreeCoordinationEvent,
  WorktreeInventory,
} from "./types.ts";
import {
  type ArchiveBranchConfig,
  type ArchiveCopy,
  type ArchivePinRef,
  applyRefTransaction,
  archivePinNamespace,
  assertArchiveCapacity,
  compareLiveWithManifest,
  copyWorktreeIntoArchive,
  DEFAULT_MAX_ARCHIVE_BYTES,
  discardArchiveDirectory,
  measureTree,
  newArchiveId,
  OBJECT_SCAN_LIMIT,
  oversizedScanFiles,
  type WorktreeArchiveManifest,
  worktreeArchivesRoot,
  writeWorktreeArchiveManifest,
} from "./worktree-archive.ts";
import {
  claimSessionMarks,
  readWorktreeTakeovers,
  repositoryIdFor,
} from "./worktree-coordination.ts";

/** The most unique source commits one receipt may map. */
export const REPLACEMENT_LINEAGE_MAX_COMMITS = PATCH_EQUIVALENCE_MAX_COMMITS;

/** How long a user's approval stays usable after it was given. */
export const REPLACEMENT_LINEAGE_APPROVAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The most commits that only the checkout's reflogs keep, which one archive
 * pins. A checkout whose reflogs name more is kept rather than archived with
 * part of that history.
 */
export const REFLOG_PIN_LIMIT = 2000;

const DAY_MS = 86_400_000;
const DIFFERENCE_SUMMARY_LIMIT = 5;

/**
 * Environment variables that redirect what every Git command reads or
 * removes: with one set, the inventory, the boundary's reads and
 * `git worktree remove`'s own check would look at another index, directory
 * or object store than the checkout's. A reviewed removal and a restore
 * refuse them.
 */
export const GIT_ENVIRONMENT_REDIRECTS = [
  "GIT_INDEX_FILE",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
] as const;

/** Refuses, writing nothing, when the environment redirects what Git reads. */
export const assertPlainGitEnvironment = (
  environment: Record<string, string | undefined> = process.env
): void => {
  const set = GIT_ENVIRONMENT_REDIRECTS.filter(
    (name) => environment[name] !== undefined
  );
  if (set.length > 0) {
    throw new SimpleChangesError(
      `The environment sets ${set.join(", ")}, which would make Git read or remove something other than the checkout itself. Unset ${set.length === 1 ? "it" : "them"} and run the command again. Nothing was written or removed.`,
      EXIT_CODES.unsafe,
      { guard: "git-environment-redirect" }
    );
  }
};

/**
 * The reviewed lineage of one clean local source checkout, as the controller
 * passes it to `prune` or `worktree cleanup` with `--lineage-receipt`.
 */
export interface ReplacementLineageReceipt {
  approval: {
    approvalReference: string;
    approvedAt: string;
    approvedBy: string;
    reason: string;
  };
  commits: Array<{ replacementCommits: string[]; sourceCommit: string }>;
  kind: "replacement-lineage-receipt";
  review: {
    decision: "replaced-in-target";
    reviewedAt: string;
    reviewerAgentId: string;
    reviewReference: string;
  };
  schemaVersion: 1;
  source: {
    authorAgentId: string;
    branch: string | null;
    changeDigest: string;
    headRevision: string;
    path: string;
  };
  targetRef: string;
  targetRevision: string;
}

export type ReplacementLineageByteProof =
  | { baseRevision: string; status: "proven"; touchedPaths: string[] }
  | { differingPaths: string[]; reason: string; status: "not-proven" };

/** What the archive of the checkout will be, measured before anything is written. */
export interface ReplacementLineageArchivePlan {
  /** Regular file bytes of the checkout folder and its private Git directory. */
  bytes: number;
  /** When automatic pruning may remove the archive, from the policy in force. */
  expiresAt: string;
  /** The per-archive cap this run applies. */
  maxArchiveBytes: number;
  /** `<common>/worktrees/<name>`, which `git worktree remove` deletes. */
  privateGitDirectory: string;
  retention: ArchiveRetentionPolicy;
}

export interface VerifiedReplacementLineage {
  archive: ReplacementLineageArchivePlan;
  byteProof: ReplacementLineageByteProof;
  commonGitDirectory: string;
  /** The identities the instance check compared, and what it read. */
  instances: {
    controller: RuntimeIdentity;
    reviewer: RuntimeIdentity;
    summary: InstanceSummary;
  };
  now: Date;
  /** The primary checkout every removal Git command runs from. */
  primaryCheckout: string;
  receipt: ReplacementLineageReceipt;
  receiptDigest: string;
  repositoryId: string;
  /** The current cleanup target revision, which contains the reviewed one. */
  targetRevision: string;
  uniqueCommits: string[];
  worktree: WorktreeInventory & { headSha: string };
}

/** The archive a removal made (or, in a plan, would make). */
export interface ReplacementLineageArchiveOutcome {
  /** Null in a plan: the ID is chosen when the archive is written. */
  archiveId: string | null;
  bytes: number;
  expiresAt: string;
  path: string | null;
  retention: { days: number; maxTotalBytes: number };
  /** Policy values that were not usable and fell back to the default. */
  retentionFallbacks: string[];
}

export interface ReplacementLineageOutcome {
  archive: ReplacementLineageArchiveOutcome;
  branch: string | null;
  branchDeleted: boolean;
  byteProof: ReplacementLineageByteProof;
  headSha: string;
  /**
   * The agent instances the reviewer was compared with. Output only: the
   * cleanup history, which older runtimes validate strictly, never holds it.
   */
  instances: InstanceSummary;
  method: typeof REVIEWED_REPLACEMENT_METHOD;
  path: string;
  /** The refs that keep the head and every object the checkout named. */
  pinRefs: string[];
  receiptDigest: string;
  recordPaths: string[];
  removalId: string | null;
  uniqueCommits: string[];
  worktreeRemoved: boolean;
}

export interface ReplacementLineageRemovalRecord {
  approvedBy: string;
  archive: {
    archiveId: string;
    bytes: number;
    expiresAt: string;
    path: string;
    retention: { days: number; maxTotalBytes: number };
  } | null;
  byteProof: ReplacementLineageByteProof;
  cleanupId: string | null;
  command: "prune" | "worktree-cleanup";
  controllerAgentId: string;
  kind: "replacement-lineage-removal";
  outcome: {
    branchDeleted: boolean;
    errors: string[];
    worktreeRemoved: boolean;
  } | null;
  phase: "intent" | "completed";
  pinRefs: ArchivePinRef[];
  reason: string;
  receipt: ReplacementLineageReceipt;
  receiptDigest: string;
  recordedAt: string;
  removalId: string;
  schemaVersion: 1;
  targetRevision: string;
  uniqueCommits: string[];
}

/** Strict shape check of a `--lineage-receipt` document; it reads no Git. */
export const parseReplacementLineageReceipt = (
  value: unknown
): ReplacementLineageReceipt =>
  validateSchema<ReplacementLineageReceipt>(
    "replacement-lineage-receipt",
    value
  );

export interface ReplacementLineageContext {
  approvedBy: string;
  /** Every event in the coordination document, for its claim session marks. */
  claimEvents: readonly WorktreeCoordinationEvent[];
  /** Every claim in the coordination document, released ones included. */
  claims: readonly WorktreeClaim[];
  controllerAgentId: string;
  /** The controller's executing identity, resolved at command entry. */
  controllerIdentity: RuntimeIdentity;
  inventory: RepositoryInventory;
  leaseBranches: ReadonlySet<string>;
  leasePaths: ReadonlyMap<string, string>;
  /** The per-archive size cap; the module default when absent. */
  maxArchiveBytes?: number | undefined;
  now: Date;
  receipt: ReplacementLineageReceipt;
  /** The reviewer's identity as the controller relayed it, or null. */
  reviewerInstance: RuntimeIdentity | null;
  targetRef: string;
  targetRevision: string;
}

// Independence compares agent IDs without surrounding whitespace, so a
// padded author or controller ID cannot pass as another reviewer.
const sameAgent = (left: string, right: string): boolean =>
  left.trim() === right.trim();

const commitExists = (repositoryPath: string, revision: string): boolean =>
  runGit(repositoryPath, ["cat-file", "-e", `${revision}^{commit}`], true)
    .exitCode === 0;

type Refuse = (message: string, ...refusal: RefusalArguments) => never;

const refusalFor =
  (path: string): Refuse =>
  (message, ...refusal) => {
    throw new SimpleChangesError(
      `Reviewed replacement lineage for ${path} is refused: ${message} Nothing was written or removed.`,
      ...refusal
    );
  };

// The review must come first, the approval after it, both in the past, and
// the approval within the freshness window.
const assertProcessEvidence = (
  context: ReplacementLineageContext,
  refuse: Refuse
): void => {
  const { approval, review } = context.receipt;
  if (!sameAgent(approval.approvedBy, context.approvedBy)) {
    refuse(
      `the approval names ${approval.approvedBy}, but this command runs on approval from ${context.approvedBy}.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-approval-invalid" }
    );
  }
  const reviewedAt = Date.parse(review.reviewedAt);
  const approvedAt = Date.parse(approval.approvedAt);
  const now = context.now.getTime();
  if (!(Number.isFinite(reviewedAt) && Number.isFinite(approvedAt))) {
    refuse(
      "the review or approval time is not a valid date-time.",
      EXIT_CODES.unsafe,
      { guard: "lineage-approval-invalid" }
    );
  }
  if (approvedAt < reviewedAt) {
    refuse(
      `the approval (${approval.approvedAt}) predates the review (${review.reviewedAt}); the user must approve after the independent review.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-approval-invalid" }
    );
  }
  if (reviewedAt > now || approvedAt > now) {
    refuse(
      "the review or approval is dated in the future.",
      EXIT_CODES.unsafe,
      { guard: "lineage-approval-invalid" }
    );
  }
  if (now - approvedAt > REPLACEMENT_LINEAGE_APPROVAL_MAX_AGE_MS) {
    refuse(
      `the approval (${approval.approvedAt}) is more than ${REPLACEMENT_LINEAGE_APPROVAL_MAX_AGE_MS / 3_600_000} hours old; ask the user to approve again.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-approval-invalid" }
    );
  }
};

// The exact checkout the review read: clean, unclaimed, unregistered, and
// at the reviewed branch and head.
const reviewedCheckout = (
  context: ReplacementLineageContext,
  refuse: Refuse
): WorktreeInventory & { headSha: string } => {
  const { inventory } = context;
  const { source } = context.receipt;
  const primary = inventory.repository.primaryCheckout;
  const worktree = inventory.worktrees.find(
    (candidate) => candidate.path === source.path
  );
  if (!worktree || worktree.prunable) {
    return refuse(
      "no live checkout is registered at that path.",
      EXIT_CODES.unsafe,
      { guard: "lineage-source-not-live" }
    );
  }
  if (worktree.isPrimary || worktree.bare) {
    refuse("the primary checkout is never removed.", EXIT_CODES.unsafe, {
      guard: "lineage-source-not-live",
    });
  }
  if (worktree.locked) {
    refuse(
      "the checkout is locked; its owner must unlock it first.",
      EXIT_CODES.unsafe,
      { guard: "lineage-source-not-live" }
    );
  }
  const targetBranch = localBranchForTargetRef(primary, context.targetRef);
  if (worktree.branch !== null && worktree.branch === targetBranch) {
    refuse(
      `the checkout is attached to target branch ${targetBranch}.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-source-not-live" }
    );
  }
  if (
    worktree.changes.length > 0 ||
    worktree.changeDigest !== source.changeDigest
  ) {
    refuse(
      "the checkout has uncommitted changes or a status digest that differs from the reviewed one.",
      EXIT_CODES.unsafe,
      { guard: "lineage-source-dirty" }
    );
  }
  if (worktree.branch !== source.branch) {
    refuse(
      `the checkout is on ${worktree.branch ?? "a detached HEAD"}, not the reviewed ${source.branch ?? "detached HEAD"}.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-source-moved" }
    );
  }
  if (worktree.headSha !== source.headRevision) {
    refuse(
      `the checkout's head is ${worktree.headSha ?? "unresolved"}, not the reviewed ${source.headRevision}; it moved after the review.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-source-moved" }
    );
  }
  const sharing = inventory.worktrees.find(
    (candidate) =>
      candidate.path !== source.path &&
      !candidate.prunable &&
      source.branch !== null &&
      candidate.branch === source.branch
  );
  if (sharing) {
    refuse(
      `checkout ${sharing.path} also has branch ${source.branch} checked out, so deleting the branch would break it.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-branch-shared" }
    );
  }
  const claim = context.claims.find(
    (candidate) =>
      candidate.state !== "released" &&
      (candidate.path === source.path ||
        (source.branch !== null && candidate.branch === source.branch))
  );
  if (claim) {
    refuse(
      `claim ${claim.claimId} (${claim.state}, owned by ${claim.owner.agentId}) still covers the checkout; only its owner or an approved takeover may release it.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-source-claimed" }
    );
  }
  if (
    context.leasePaths.has(source.path) ||
    (source.branch !== null && context.leaseBranches.has(source.branch))
  ) {
    refuse(
      "an open loop lease registers the checkout or its branch; its controller owns that cleanup.",
      EXIT_CODES.unsafe,
      { guard: "lineage-source-leased" }
    );
  }
  return worktree as WorktreeInventory & { headSha: string };
};

// Every commit the reviewed target lacks, oldest first, after showing that
// the existing proofs do not already remove the checkout.
const uniqueSourceCommits = (
  context: ReplacementLineageContext,
  refuse: Refuse
): string[] => {
  const { receipt } = context;
  const primary = context.inventory.repository.primaryCheckout;
  const head = receipt.source.headRevision;
  if (!commitExists(primary, receipt.targetRevision)) {
    refuse(
      `reviewed target ${receipt.targetRevision} is not present locally.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-target-mismatch" }
    );
  }
  if (
    !targetContainsRevision(
      primary,
      context.targetRevision,
      receipt.targetRevision
    )
  ) {
    refuse(
      `the current target ${context.targetRevision} does not contain the reviewed target ${receipt.targetRevision}; review again against the current target.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-target-mismatch" }
    );
  }
  const containment = targetContainmentAudit(
    primary,
    context.targetRevision,
    head
  ).method;
  if (containment) {
    refuse(
      `the target already contains head ${head} (${containment}), so cleanup removes it without a receipt. Run it again without --lineage-receipt.`,
      EXIT_CODES.validation,
      { guard: "lineage-receipt-unneeded" }
    );
  }
  if (
    runGit(primary, ["merge-base", head, receipt.targetRevision], true)
      .exitCode !== 0
  ) {
    refuse(
      `head ${head} shares no history with reviewed target ${receipt.targetRevision}.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-history-unrelated" }
    );
  }
  // Checked whole against Git's count, so a listing cut short never leaves
  // a source commit out of the mapping the receipt must cover.
  const unique = completeRevisionList(primary, [
    "--reverse",
    `${receipt.targetRevision}..${head}`,
  ]);
  if (unique.length > REPLACEMENT_LINEAGE_MAX_COMMITS) {
    refuse(
      `the source has ${unique.length} commits outside the reviewed target, more than the ${REPLACEMENT_LINEAGE_MAX_COMMITS} one receipt may map.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-too-many-commits" }
    );
  }
  return unique;
};

// The mapping covers exactly the unique commits, and every replacement is in
// the reviewed target and is not already part of the source.
const assertMapping = (
  context: ReplacementLineageContext,
  unique: readonly string[],
  refuse: Refuse
): void => {
  const { receipt } = context;
  const primary = context.inventory.repository.primaryCheckout;
  const mapping = new Map<string, string[]>();
  for (const entry of receipt.commits) {
    if (mapping.has(entry.sourceCommit)) {
      refuse(
        `source commit ${entry.sourceCommit} is mapped more than once.`,
        EXIT_CODES.unsafe,
        { guard: "lineage-mapping-invalid" }
      );
    }
    mapping.set(entry.sourceCommit, entry.replacementCommits);
  }
  const uniqueSet = new Set(unique);
  const unmapped = unique.filter((commit) => !mapping.has(commit));
  if (unmapped.length > 0) {
    refuse(
      `unique source commit(s) ${unmapped.join(", ")} have no reviewed replacement; that work stays outstanding.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-mapping-invalid" }
    );
  }
  const extra = [...mapping.keys()].filter((commit) => !uniqueSet.has(commit));
  if (extra.length > 0) {
    refuse(
      `the receipt maps ${extra.join(", ")}, which the source does not hold outside the reviewed target; the receipt does not describe this history.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-mapping-invalid" }
    );
  }
  for (const [sourceCommit, replacements] of mapping) {
    for (const replacement of replacements) {
      if (
        !(
          commitExists(primary, replacement) &&
          targetContainsRevision(primary, receipt.targetRevision, replacement)
        )
      ) {
        refuse(
          `replacement ${replacement} for ${sourceCommit} is not contained in reviewed target ${receipt.targetRevision} (or is missing locally).`,
          EXIT_CODES.unsafe,
          { guard: "lineage-replacement-invalid" }
        );
      }
      if (
        targetContainsRevision(
          primary,
          receipt.source.headRevision,
          replacement
        )
      ) {
        refuse(
          `replacement ${replacement} for ${sourceCommit} is already an ancestor of source head ${receipt.source.headRevision}, so it cannot be the work that replaced it.`,
          EXIT_CODES.unsafe,
          { guard: "lineage-replacement-invalid" }
        );
      }
    }
  }
};

// The reviewer and the approver are neither an author nor the controller.
// Authors are the declared one, the recorded owner of every claim on this
// checkout's path or branch (a released claim still records its last
// owner), both sides of every reassign takeover the history holds for those
// claims, and every agent the review ledger attests for a unique commit,
// directly, through a replay record's sources, or in a completion's
// records. The agent who carried out a release takeover never owned the
// claim and is not an author. A claim that visibly references a takeover
// the history does not hold refuses: its earlier owners cannot be read.
const TAKEOVER_OWNER_REFERENCE = "takeover:";

const claimsOnCheckout = (
  context: ReplacementLineageContext
): WorktreeClaim[] => {
  const { source } = context.receipt;
  return context.claims.filter(
    (claim) =>
      claim.path === source.path ||
      (source.branch !== null && claim.branch === source.branch)
  );
};

// Every agent the claims on this checkout and the takeover receipts for
// them show as an owner; refuses a claim whose takeover the history lacks.
const claimOwners = (
  context: ReplacementLineageContext,
  refuse: Refuse
): { claimIds: Set<string>; owners: Set<string> } => {
  const owners = new Set<string>();
  const claims = claimsOnCheckout(context);
  const claimIds = new Set(claims.map((claim) => claim.claimId));
  for (const claim of claims) {
    owners.add(claim.owner.agentId.trim());
  }
  const takeovers = readWorktreeTakeovers(
    context.inventory.repository.commonGitDirectory
  ).filter(
    (takeover) =>
      takeover.path === context.receipt.source.path ||
      claimIds.has(takeover.claimId)
  );
  for (const takeover of takeovers) {
    if (takeover.action === "reassign") {
      owners.add(takeover.previousOwner.agentId.trim());
      owners.add(takeover.newAgentId.trim());
      claimIds.add(takeover.claimId);
    }
  }
  for (const claim of claims) {
    const hasReceipt = (action: "reassign" | "release"): boolean =>
      takeovers.some(
        (takeover) =>
          takeover.action === action && takeover.claimId === claim.claimId
      );
    if (
      claim.owner.ownerRef?.startsWith(TAKEOVER_OWNER_REFERENCE) &&
      !hasReceipt("reassign")
    ) {
      refuse(
        `claim ${claim.claimId} records that a takeover handed it to ${claim.owner.agentId} (owner reference ${claim.owner.ownerRef}), but the takeover history holds no reassign receipt for it, so its earlier owners cannot be read. Restore the takeover history, or, if the owner reference was given by hand, release the claim and claim the checkout again without it. The removal is reversible once it runs, but the reviewer must still be shown independent.`,
        EXIT_CODES.unsafe,
        { guard: "lineage-takeover-history-incomplete" }
      );
    }
    if (claim.releaseReason === "takeover" && !hasReceipt("release")) {
      refuse(
        `claim ${claim.claimId} records that a takeover released it, but the takeover history holds no release receipt for it, so the history is incomplete. Restore the takeover history and run the command again.`,
        EXIT_CODES.unsafe,
        { guard: "lineage-takeover-history-incomplete" }
      );
    }
  }
  return { claimIds, owners };
};

// Every attestation the review ledger holds for a unique commit, directly,
// through a replay record's sources, or in a completion's records.
const uniqueCommitAttestations = (
  context: ReplacementLineageContext,
  unique: readonly string[],
  refuse: Refuse
): CommitAttestations => {
  const attestations = commitAttestations(
    context.inventory.repository.commonGitDirectory,
    unique
  );
  if (attestations === null) {
    return refuse(
      "the review ledger is malformed, so the source commits' attested authors cannot be read.",
      EXIT_CODES.unsafe,
      { guard: "ledger-malformed" }
    );
  }
  return attestations;
};

// Every agent the review ledger attests for a unique commit.
const attestedAuthors = (attestations: CommitAttestations): Set<string> => {
  const authors = new Set<string>();
  for (const { attestation } of [
    ...attestations.effective,
    ...attestations.recorded,
  ]) {
    if (attestation.logicalId) {
      authors.add(attestation.logicalId.trim());
    }
  }
  return authors;
};

// After every agent-ID rule, the reviewer must be shown to be another agent
// instance than the controller, every attested author of a unique commit,
// and every session that held a claim on the checkout. The declared author,
// an unattested commit, and an unmarked claim carry no identity record and
// stay under the agent-ID rule alone.
const instanceParties = (
  context: ReplacementLineageContext,
  attestations: CommitAttestations,
  claimIds: ReadonlySet<string>
): InstanceParties => ({
  attestations,
  claimMarks: claimSessionMarks({ events: context.claimEvents }, claimIds),
  controllers: [
    {
      agentId: context.controllerAgentId,
      identity: context.controllerIdentity,
      source: "executing",
    },
  ],
  reviewer: {
    agentId: context.receipt.review.reviewerAgentId,
    identity: context.reviewerInstance,
  },
  reviewerInput: REVIEWER_INSTANCE_OPTION,
  unshownAuthorStep:
    "Ask that author to run `simple-changes author attest --commit <sha> --complete-identity` from its own session, or keep the checkout and remove it by hand once its work is safe.",
});

const assertIndependence = (
  context: ReplacementLineageContext,
  unique: readonly string[],
  refuse: Refuse
): VerifiedReplacementLineage["instances"] => {
  const { approval, review, source } = context.receipt;
  const claimed = claimOwners(context, refuse);
  const attestations = uniqueCommitAttestations(context, unique, refuse);
  const authors = new Set<string>([
    source.authorAgentId.trim(),
    ...claimed.owners,
    ...attestedAuthors(attestations),
  ]);
  const reviewer = review.reviewerAgentId;
  if (sameAgent(reviewer, context.controllerAgentId)) {
    refuse(
      `reviewer ${reviewer} is the controller running this cleanup; the review must be independent.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-reviewer-not-independent" }
    );
  }
  if (authors.has(reviewer.trim())) {
    refuse(
      `reviewer ${reviewer} is an author of the source; the review must be independent.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-reviewer-not-independent" }
    );
  }
  if (
    sameAgent(approval.approvedBy, reviewer) ||
    sameAgent(approval.approvedBy, context.controllerAgentId) ||
    authors.has(approval.approvedBy.trim())
  ) {
    refuse(
      `approver ${approval.approvedBy} is the reviewer, the controller, or an author; the approval must come from the user.`,
      EXIT_CODES.unsafe,
      { guard: "approver-is-reviewer" }
    );
  }
  const parties = instanceParties(context, attestations, claimed.claimIds);
  const failure = instanceIndependence(parties);
  const reported = context.reviewerInstance;
  if (failure || reported === null) {
    return refuse(
      failure?.message ?? "independence-unproven.",
      EXIT_CODES.unsafe,
      {
        guard: failure?.code ?? "independence-unproven",
      }
    );
  }
  return {
    controller: context.controllerIdentity,
    reviewer: reported,
    summary: instanceSummary({
      ...parties,
      reviewer: { ...parties.reviewer, identity: reported },
    }),
  };
};

const isInside = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(`${parent}${sep}`);

// The checkout's private Git directory, which `git worktree remove` deletes
// and the archive must hold: `<common>/worktrees/<name>` of a linked
// checkout that lies outside the Git directory and the archives. The path
// is read as one whole line, so a path cut from `worktrees/fix1` to
// `worktrees/fix` never names another checkout's directory.
const sourcePrivateGitDirectory = (
  worktreePath: string,
  commonGitDirectory: string,
  refuse: Refuse
): string => {
  const listed = completeLine(worktreePath, [
    "rev-parse",
    "--absolute-git-dir",
  ]);
  if (listed.line === null) {
    return refuse(
      `Git could not name the checkout's private directory: ${listed.stderr.trim()}`,
      EXIT_CODES.unsafe,
      { guard: "lineage-not-linked-checkout" }
    );
  }
  const directory = realpathSync(listed.line);
  const common = realpathSync(commonGitDirectory);
  if (dirname(directory) !== resolve(common, "worktrees")) {
    refuse(
      `its private Git directory ${directory} is not under ${resolve(common, "worktrees")}, so it is not a linked checkout this command can archive.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-not-linked-checkout" }
    );
  }
  const real = realpathSync(worktreePath);
  if (isInside(real, common) || isInside(real, worktreeArchivesRoot(common))) {
    refuse(
      `the checkout ${worktreePath} lies inside the repository's Git directory or its archives, which an archive cannot hold.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-not-linked-checkout" }
    );
  }
  return directory;
};

// Measures and bounds the archive before anything is written, so a dry run
// reports the size and the expiry the user approves.
const archivePlan = (
  context: ReplacementLineageContext,
  worktreePath: string,
  refuse: Refuse
): ReplacementLineageArchivePlan => {
  const { commonGitDirectory } = context.inventory.repository;
  const privateGitDirectory = sourcePrivateGitDirectory(
    worktreePath,
    commonGitDirectory,
    refuse
  );
  const retention = archiveRetentionPolicy(context.inventory.policy.value);
  const maxArchiveBytes = context.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  const bytes =
    measureTree(worktreePath).bytes + measureTree(privateGitDirectory).bytes;
  assertArchiveCapacity({
    bytes,
    maxArchiveBytes,
    root: worktreeArchivesRoot(commonGitDirectory),
  });
  return {
    bytes,
    expiresAt: new Date(
      context.now.getTime() + retention.days * DAY_MS
    ).toISOString(),
    maxArchiveBytes,
    privateGitDirectory,
    retention,
  };
};

/**
 * Checks a reviewed replacement lineage receipt against live Git and the
 * coordination state, and returns what removal would rely on. It reads only,
 * and every refusal throws before anything is written.
 *
 * The receipt's facts must match the checkout exactly: path, branch, head,
 * and clean status digest. The checkout must be unclaimed, unregistered by
 * any open lease, unlocked, not the primary or a target checkout, and in a
 * full clone. Its head must lie outside the target (otherwise the existing
 * proofs remove it). Every commit the reviewed target lacks must be mapped
 * once, each to replacement commits the reviewed target contains and the
 * source head does not, and the current target must still contain the
 * reviewed target. The reviewer must be neither an author nor the
 * controller, by agent ID and then by agent instance, and the user's
 * approval must follow the review, name the approver this command runs for,
 * and be fresh.
 *
 * Byte identity is recorded, not required: when the replacement kept the
 * source's bytes, the exact-byte proof says so; when review changed them,
 * the reviewed mapping, the review, and the approval are the evidence.
 *
 * It also plans the archive the removal will make: the checkout's private
 * Git directory, the size of both, the per-archive cap and the free space,
 * and the expiry the retention policy gives, so a dry run shows the user
 * what the approval covers.
 */
export const verifyReplacementLineage = (
  context: ReplacementLineageContext
): VerifiedReplacementLineage => {
  const { receipt } = context;
  const refuse = refusalFor(receipt.source.path);
  assertPlainGitEnvironment();
  if (!isAbsolute(receipt.source.path)) {
    refuse("source.path must be an absolute checkout path.", EXIT_CODES.usage);
  }
  if (receipt.targetRef !== context.targetRef) {
    refuse(
      `the receipt was reviewed against ${receipt.targetRef}, but this cleanup targets ${context.targetRef}. Run it with --target ${receipt.targetRef}.`,
      EXIT_CODES.usage
    );
  }
  assertProcessEvidence(context, refuse);
  const primary = context.inventory.repository.primaryCheckout;
  if (
    runGit(
      primary,
      ["rev-parse", "--is-shallow-repository"],
      true
    ).stdout.trim() !== "false"
  ) {
    refuse(
      "this is a shallow clone, where Git cannot prove a replacement came after the source forked. Run `git fetch --unshallow` first.",
      EXIT_CODES.unsafe,
      { guard: "shallow-clone-unverifiable" }
    );
  }
  const worktree = reviewedCheckout(context, refuse);
  const unique = uniqueSourceCommits(context, refuse);
  assertMapping(context, unique, refuse);
  const instances = assertIndependence(context, unique, refuse);
  const proof = proveExactByteTargetContainment(primary, {
    sourceHead: receipt.source.headRevision,
    targetRevision: receipt.targetRevision,
  });
  const byteProof: ReplacementLineageByteProof =
    proof.status === "proven"
      ? {
          baseRevision: proof.baseRevision,
          status: "proven",
          touchedPaths: proof.touchedPaths,
        }
      : {
          differingPaths: proof.differingPaths,
          reason: proof.reason,
          status: "not-proven",
        };
  const receiptDigest = sha256Json(receipt);
  const { commonGitDirectory } = context.inventory.repository;
  return {
    archive: archivePlan(context, worktree.path, refuse),
    byteProof,
    commonGitDirectory,
    instances,
    now: context.now,
    primaryCheckout: primary,
    receipt,
    receiptDigest,
    repositoryId: repositoryIdFor(commonGitDirectory),
    targetRevision: context.targetRevision,
    uniqueCommits: unique,
    worktree,
  };
};

/** What a dry run reports: the verified plan, with nothing applied. */
export const plannedReplacementLineage = (
  verified: VerifiedReplacementLineage
): ReplacementLineageOutcome => ({
  archive: {
    archiveId: null,
    bytes: verified.archive.bytes,
    expiresAt: verified.archive.expiresAt,
    path: null,
    retention: {
      days: verified.archive.retention.days,
      maxTotalBytes: verified.archive.retention.maxTotalBytes,
    },
    retentionFallbacks: verified.archive.retention.fallbacks,
  },
  branch: verified.worktree.branch,
  branchDeleted: false,
  byteProof: verified.byteProof,
  headSha: verified.worktree.headSha,
  instances: verified.instances.summary,
  method: REVIEWED_REPLACEMENT_METHOD,
  path: verified.worktree.path,
  pinRefs: [],
  receiptDigest: verified.receiptDigest,
  recordPaths: [],
  removalId: null,
  uniqueCommits: verified.uniqueCommits,
  worktreeRemoved: false,
});

export const replacementLineageDirectory = (
  commonGitDirectory: string
): string =>
  resolve(commonGitDirectory, "simple-changes", "replacement-lineage");

const writeRecord = (
  commonGitDirectory: string,
  record: ReplacementLineageRemovalRecord
): string => {
  const valid = validateSchema<ReplacementLineageRemovalRecord>(
    "replacement-lineage-removal",
    record
  );
  const directory = replacementLineageDirectory(commonGitDirectory);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const path = resolve(directory, `${valid.removalId}-${valid.phase}.json`);
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(valid, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  renameSync(temporaryPath, path);
  return path;
};

// The instance record, beside the intent record and written just before it:
// created once, never replaced, read by no runtime.
const writeInstancesRecord = (
  commonGitDirectory: string,
  verified: VerifiedReplacementLineage,
  controllerAgentId: string,
  removalId: string
): string => {
  const record = replacementLineageInstancesRecord({
    controllerAgentId,
    controllerIdentity: verified.instances.controller,
    receiptDigest: verified.receiptDigest,
    recordedAt: new Date().toISOString(),
    removalId,
    reviewerAgentId: verified.receipt.review.reviewerAgentId,
    reviewerIdentity: verified.instances.reviewer,
  });
  const directory = replacementLineageDirectory(commonGitDirectory);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const path = resolve(directory, `${removalId}-instances.json`);
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  try {
    linkSync(temporaryPath, path);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
  return path;
};

// The reviewed removal's own Git boundary. From the check before the pin
// through branch deletion, every Git command runs with these options: no
// pager, no lazy fetch, hooks and fsmonitor off, and every filter driver
// either checkout's effective configuration defines emptied. With
// submodules, partial clones, configured hooks, and filter driver names the
// command line cannot override exactly refused, this keeps the programs it
// recognizes from running between reading the checkout and removing it. It
// is hardening, not a guarantee: as on the other removal paths, configured
// programs are trusted.
const CALLBACK_FREE_BASE = [
  "--no-pager",
  "--no-lazy-fetch",
  "--no-optional-locks",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
] as const;
const FILTER_COMMAND_KEYS = ["clean", "smudge", "process"] as const;
const FILTER_SECTION = "filter.";
const DRIVER_NAME_BREAKS = /[\n\r\u2028\u2029]/u;
const DISPLAYED_BREAKS = /[\u2028\u2029]/gu;
const CONFIGURED_HOOK_PATTERN = /^hook\./u;
const PROMISOR_KEY_PATTERN = /^remote\..+\.promisor$/u;
const FALSE_VALUES = new Set(["false", "no", "off", "0", ""]);
const LINE_ENDS = /[\r\n]+$/u;
const HEADS_PREFIX = /^refs\/heads\//u;

const boundaryRefusal = (
  path: string,
  detail: string,
  guard: RefusalGuardId
): SimpleChangesError =>
  new SimpleChangesError(
    `Refusing the reviewed replacement removal of ${path}: ${detail} Nothing was written or removed.`,
    EXIT_CODES.unsafe,
    { guard }
  );

// The boundary reads configuration as the bytes Git printed, held one
// character per byte, so a key that is not valid UTF-8 is compared exactly
// instead of being decoded into another key's name.
const byteString = (bytes: Buffer): string => bytes.toString("latin1");

// A byte-string key as a person reads it in a refusal, with quotes,
// control characters and line breaks escaped.
const readableKey = (key: string): string =>
  JSON.stringify(Buffer.from(key, "latin1").toString("utf8"))
    .slice(1, -1)
    .replace(
      DISPLAYED_BREAKS,
      (character) => `\\u${character.charCodeAt(0).toString(16)}`
    );

// Every `name value` pair of the effective configuration in one checkout,
// across system, global, local, worktree, included, and environment scopes,
// as byte strings: Git's `-z` records split on raw NUL and line feed bytes,
// never decoded. A key written without `=` has a null value, which Git
// reads as true. Null when Git could not list it, or twice listed it cut
// inside a record.
const effectiveConfig = (
  context: string,
  options: readonly string[]
): Array<{ key: string; value: string | null }> | null => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const listed = runGitBytes(context, [...options, "config", "--list", "-z"]);
    if (listed.exitCode !== 0) {
      return null;
    }
    const records = byteString(listed.stdout);
    if (records !== "" && !records.endsWith("\0")) {
      continue;
    }
    return records
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const split = entry.indexOf("\n");
        return split < 0
          ? { key: entry, value: null }
          : { key: entry.slice(0, split), value: entry.slice(split + 1) };
      });
  }
  return null;
};

// The driver name of a `filter.<driver>.<variable>` byte-string key, or
// null for any other key (Git ignores a filter key without a driver).
const filterDriverOf = (key: string): string | null => {
  if (!key.startsWith(FILTER_SECTION)) {
    return null;
  }
  const end = key.lastIndexOf(".");
  return end < FILTER_SECTION.length
    ? null
    : key.slice(FILTER_SECTION.length, end);
};

// Why `-c filter.<driver>.<key>=` could not name exactly this driver, or
// null when it can: arguments travel as UTF-8 text, `-c` splits at the
// first `=`, and a line break could split a record or escape a pattern.
// The name is a byte string.
const unoverridableDriver = (driver: string): string | null => {
  if (driver === "") {
    return "is empty";
  }
  const name = decodeUtf8(Buffer.from(driver, "latin1"));
  if (!name.exact) {
    return "is not valid UTF-8";
  }
  if (DRIVER_NAME_BREAKS.test(name.text)) {
    return "contains a line break";
  }
  return name.text.includes("=") ? "contains =" : null;
};

// Collects the filter drivers one checkout's effective configuration
// defines, as byte strings, and refuses a configured hook, a partial clone,
// a configuration Git could not list whole, or a driver name the command
// line cannot override exactly.
const scanContext = (
  context: string,
  source: string,
  drivers: Set<string>
): void => {
  const entries = effectiveConfig(context, CALLBACK_FREE_BASE);
  if (entries === null) {
    throw boundaryRefusal(
      source,
      `Git could not list the configuration in ${context} whole, so the filter drivers it defines could not all be emptied.`,
      "lineage-git-config-unsafe"
    );
  }
  for (const { key, value } of entries) {
    if (CONFIGURED_HOOK_PATTERN.test(key)) {
      throw boundaryRefusal(
        source,
        `${context} configures a hook through ${readableKey(key)}, which hooks off cannot stop.`,
        "lineage-git-config-unsafe"
      );
    }
    if (key === "core.virtualfilesystem" && value !== "") {
      throw boundaryRefusal(
        source,
        `${context} sets core.virtualFilesystem, a program some Git builds run during status.`,
        "lineage-git-config-unsafe"
      );
    }
    const promisor =
      PROMISOR_KEY_PATTERN.test(key) &&
      (value === null || !FALSE_VALUES.has(value.toLowerCase()));
    if (key === "extensions.partialclone" || promisor) {
      throw boundaryRefusal(
        source,
        `${context} is a partial clone (${readableKey(key)}), where reading a missing object would start a fetch.`,
        "lineage-git-config-unsafe"
      );
    }
    const driver = filterDriverOf(key);
    if (driver === null) {
      continue;
    }
    const reason = unoverridableDriver(driver);
    if (reason !== null) {
      throw boundaryRefusal(
        source,
        `filter configuration key "${readableKey(key)}" names a driver that ${reason}, so it cannot be overridden on the command line. Rename or remove that filter driver and run the command again.`,
        "lineage-git-config-unsafe"
      );
    }
    drivers.add(driver);
  }
};

// What one checkout does not read back as overridden. Keys are compared as
// the bytes Git printed, so two driver names that decode alike never
// confirm each other.
const unconfirmedIn = (
  context: string,
  overrides: readonly string[],
  drivers: ReadonlySet<string>
): string[] => {
  const effective = new Map<string, string | null>();
  for (const { key, value } of effectiveConfig(context, overrides) ?? []) {
    effective.set(key, value);
  }
  const wanted = new Map<string, string>([
    ["core.hookspath", "/dev/null"],
    ["core.fsmonitor", "false"],
  ]);
  for (const driver of drivers) {
    for (const key of FILTER_COMMAND_KEYS) {
      wanted.set(`filter.${driver}.${key}`, "");
    }
    wanted.set(`filter.${driver}.required`, "false");
  }
  const missing = [...wanted]
    .filter(([key, value]) => effective.get(key) !== value)
    .map(([key]) => `${readableKey(key)} in ${context}`);
  for (const key of effective.keys()) {
    const driver = filterDriverOf(key);
    if (driver !== null && !drivers.has(driver)) {
      missing.push(`${readableKey(key)} in ${context}`);
    }
  }
  const hooks = runGit(
    context,
    [...overrides, "rev-parse", "--git-path", "hooks"],
    true
  ).stdout.replace(LINE_ENDS, "");
  if (hooks !== "/dev/null") {
    missing.push(`the hooks directory in ${context}`);
  }
  return missing;
};

/**
 * The options that keep configured programs from running, confirmed in
 * effect in both the primary and the source checkout, whose effective
 * configurations differ (worktree config, `includeIf`). Throws, before
 * anything is written, when either checkout configures a hook through
 * `hook.*`, is a partial clone (a missing object would start a fetch), names
 * a filter driver the command line cannot override exactly (empty, not
 * valid UTF-8, or with a line break or `=`), or does not read back hooks at
 * /dev/null, fsmonitor off, and every driver emptied, byte for byte.
 */
const callbackFreeOverrides = (primary: string, source: string): string[] => {
  const contexts = [primary, source];
  const drivers = new Set<string>();
  for (const context of contexts) {
    scanContext(context, source, drivers);
  }
  const overrides: string[] = [...CALLBACK_FREE_BASE];
  for (const driver of [...drivers].sort()) {
    // Every name was checked to be valid UTF-8, so its text is its bytes.
    const name = Buffer.from(driver, "latin1").toString("utf8");
    for (const key of FILTER_COMMAND_KEYS) {
      overrides.push("-c", `filter.${name}.${key}=`);
    }
    overrides.push("-c", `filter.${name}.required=false`);
  }
  const unconfirmed = contexts.flatMap((context) =>
    unconfirmedIn(context, overrides, drivers)
  );
  if (unconfirmed.length > 0) {
    throw boundaryRefusal(
      source,
      `Git did not confirm the overrides that keep configured programs from running (${unconfirmed.join(", ")}).`,
      "lineage-git-config-unsafe"
    );
  }
  return overrides;
};

// Each record ends with a blank line, so a record cut short, which could
// drop another checkout's branch or lock, is asked again and refused.
const listedWorktrees = (primary: string, overrides: readonly string[]) =>
  parseWorktreeList(
    completeListing(
      primary,
      [...overrides, "worktree", "list", "--porcelain"],
      "\n\n",
      false
    ).stdout
  );

// Why the verified checkout no longer matches the receipt, or null when it
// still does. It runs inside the callback-free boundary and reads status
// first, then the head and branch, so nothing it runs can move the head
// after it was read: clean status, the reviewed head and branch, the same
// private Git directory, still registered and unlocked, and no other
// checkout on its branch.
const reviewedCheckoutDrift = (
  verified: VerifiedReplacementLineage,
  overrides: readonly string[]
): string | null => {
  const { path, headSha, branch } = verified.worktree;
  const staged = runGit(
    path,
    [...overrides, "ls-files", "--stage", "-z"],
    true
  );
  const modules = runGit(
    path,
    [
      ...overrides,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "modules",
    ],
    true
  ).stdout.replace(LINE_ENDS, "");
  if (
    staged.exitCode !== 0 ||
    staged.stdout.split("\0").some((line) => line.startsWith("160000 ")) ||
    existsSync(modules)
  ) {
    return "it has submodules, whose own configuration and status the boundary cannot cover";
  }
  const status = runGit(
    path,
    [
      ...overrides,
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=all",
    ],
    true
  );
  if (status.exitCode !== 0) {
    return `its status could not be read (${status.stderr.trim()})`;
  }
  if (status.stdout !== "") {
    return "it has uncommitted changes";
  }
  const head = runGit(
    path,
    [...overrides, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    true
  ).stdout.trim();
  if (head !== headSha) {
    return `its head is ${head || "unresolved"}, not the reviewed ${headSha}`;
  }
  const symbolic = runGit(
    path,
    [...overrides, "symbolic-ref", "--quiet", "HEAD"],
    true
  );
  const current =
    symbolic.exitCode === 0
      ? symbolic.stdout.replace(LINE_ENDS, "").replace(HEADS_PREFIX, "")
      : null;
  if (current !== branch) {
    return `it is on ${current ?? "a detached HEAD"}, not the reviewed ${branch ?? "detached HEAD"}`;
  }
  const privateDirectory =
    completeLine(path, [...overrides, "rev-parse", "--absolute-git-dir"])
      .line ?? "";
  if (
    !privateDirectory ||
    realpathSync(privateDirectory) !== verified.archive.privateGitDirectory
  ) {
    return `its private Git directory is ${privateDirectory || "unknown"}, not ${verified.archive.privateGitDirectory}`;
  }
  // A state file the object scan cannot read whole could name an object the
  // pins would miss, so it refuses rather than pin part of it.
  const oversized = oversizedScanFiles(verified.archive.privateGitDirectory);
  if (oversized.length > 0) {
    return `its private Git directory holds ${oversized.join(", ")}, larger than the ${OBJECT_SCAN_LIMIT} bytes the object scan reads, so the objects they name could not all be pinned; shrink or remove those files (for FETCH_HEAD, run \`git fetch\` without --append)`;
  }
  return registrationDrift(verified, overrides);
};

// The checkout as Git's registry sees it from the primary: registered,
// unlocked, and alone on its branch.
const registrationDrift = (
  verified: VerifiedReplacementLineage,
  overrides: readonly string[]
): string | null => {
  const { path, branch, headSha } = verified.worktree;
  const worktrees = listedWorktrees(verified.primaryCheckout, overrides);
  const entry = worktrees.find((worktree) => worktree.path === path);
  if (!entry || entry.prunable) {
    return "it is no longer a registered checkout";
  }
  if (entry.locked) {
    return "it is locked";
  }
  if (entry.headSha !== headSha || entry.branch !== branch) {
    return `Git registers it at ${entry.headSha ?? "no commit"} on ${entry.branch ?? "a detached HEAD"}, not the reviewed ${headSha} on ${branch ?? "detached HEAD"}`;
  }
  if (
    branch !== null &&
    worktrees.some(
      (worktree) =>
        worktree.path !== path &&
        !worktree.prunable &&
        worktree.branch === branch
    )
  ) {
    return `another checkout has branch ${branch} checked out`;
  }
  return null;
};

/** What the checkout's own refs name, read before it is copied. */
export interface ReviewedSourceState {
  /** The `branch.<name>.*` entries of the checkout's branch, restored with it. */
  branchConfig: ArchiveBranchConfig[];
  /** Each object a per-worktree ref or pseudo-ref names, with that name. */
  namedObjects: Array<{ name: string; object: string }>;
  /**
   * The commits the checkout's reflogs name that nothing kept after the
   * removal reaches, sorted; at most `REFLOG_PIN_LIMIT`.
   */
  reflogCommits: string[];
}

// The ref namespaces Git keeps per worktree, and the pseudo-refs that can
// name an object nothing else reaches (an autostash, a rebase's original
// head), read through Git so the ref backend does not matter.
const PER_WORKTREE_REF_NAMESPACES = [
  "refs/bisect",
  "refs/worktree",
  "refs/rewritten",
] as const;
const PSEUDO_REFS = [
  "ORIG_HEAD",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "REBASE_HEAD",
  "MERGE_AUTOSTASH",
  "AUTO_MERGE",
  "BISECT_EXPECTED_REV",
  "FETCH_HEAD",
] as const;
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const EXTENDED_REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/gu;

// The names of everything under `relative` in `root` that is not a folder,
// as paths from `root`, never following a link; none when it is absent.
const filesUnder = (root: string, relative: string): string[] => {
  const absolute = join(root, relative);
  const stats = lstatSync(absolute, { throwIfNoEntry: false });
  if (!stats) {
    return [];
  }
  if (!stats.isDirectory()) {
    return [relative];
  }
  return readdirSync(absolute).flatMap((name) =>
    filesUnder(root, `${relative}/${name}`)
  );
};

// Why Git's listing of the checkout's own refs is not confirmed, or null
// when it is. Git gives no count for that listing, and a listing lost
// entirely reads as "no refs", which would leave a ref's older commits,
// kept only by its reflog, unpinned when the removal deletes that reflog.
// Git keeps those refs, never packed, as files under `refs/` in the
// private Git directory and their reflogs under `logs/refs/`, so the
// listing must name exactly the ref files there and every reflog file. A
// ref store that keeps no such files (reftable) cannot be confirmed.
const unconfirmedOwnRefs = (
  privateGitDirectory: string,
  listed: ReadonlySet<string>
): string | null => {
  if (existsSync(join(privateGitDirectory, "reftable"))) {
    return "its refs are kept in Git's reftable format, so they cannot be checked against files on disk";
  }
  let refFiles: string[];
  let logFiles: string[];
  try {
    refFiles = filesUnder(privateGitDirectory, "refs");
    logFiles = filesUnder(privateGitDirectory, "logs/refs").map((name) =>
      name.slice("logs/".length)
    );
  } catch (error) {
    return `its private Git directory could not be read (${error instanceof Error ? error.message : String(error)})`;
  }
  const onDisk = new Set(refFiles);
  const byName = (left: string, right: string) => left.localeCompare(right);
  const unlisted = [...new Set([...refFiles, ...logFiles])]
    .filter((name) => !listed.has(name))
    .sort(byName);
  const missing = [...listed].filter((name) => !onDisk.has(name)).sort(byName);
  const problems = [
    unlisted.length > 0
      ? `${unlisted.join(", ")} on disk but not in Git's listing`
      : "",
    missing.length > 0
      ? `${missing.join(", ")} in Git's listing but not on disk`
      : "",
  ].filter(Boolean);
  return problems.length > 0 ? problems.join("; ") : null;
};

// A read that Git could not complete refuses: an object these refs name
// that went unpinned could be lost to a later gc. A listing or an ID cut
// short, which would drop the object as unparsable, is asked once more and
// then refused, and so is a listing the private Git directory does not
// confirm.
export const namedObjectsOf = (
  path: string,
  privateGitDirectory: string,
  overrides: readonly string[]
): ReviewedSourceState["namedObjects"] => {
  const found: ReviewedSourceState["namedObjects"] = [];
  const refs = completeListing(
    path,
    [
      ...overrides,
      "for-each-ref",
      "--format=%(refname)%00%(objectname)",
      ...PER_WORKTREE_REF_NAMESPACES,
    ],
    "\n"
  );
  if (refs.exitCode !== 0) {
    throw boundaryRefusal(
      path,
      `Git could not list the checkout's own refs (${refs.stderr.trim() || `exit ${refs.exitCode}`}), so the objects they name could not be pinned.`,
      "lineage-pins-incomplete"
    );
  }
  for (const line of refs.stdout.split("\n")) {
    const [name, object] = line.split("\0");
    if (name && object && OBJECT_ID_PATTERN.test(object)) {
      found.push({ name, object });
    }
  }
  const unconfirmed = unconfirmedOwnRefs(
    privateGitDirectory,
    new Set(found.map((entry) => entry.name))
  );
  if (unconfirmed !== null) {
    throw boundaryRefusal(
      path,
      `the checkout's own refs could not be confirmed: ${unconfirmed}. A ref Git did not list would lose the older commits only its reflog keeps, so the checkout was kept. Run the command again; if it refuses again, look at those refs before removing the checkout yourself.`,
      "lineage-pins-incomplete"
    );
  }
  for (const name of PSEUDO_REFS) {
    const resolved = completeLine(
      path,
      [...overrides, "rev-parse", "--verify", "--quiet", name],
      OBJECT_ID_PATTERN
    );
    if (resolved.line !== null) {
      found.push({ name, object: resolved.line });
    } else if (resolved.exitCode !== 1) {
      throw boundaryRefusal(
        path,
        `Git could not read ${name} (${resolved.stderr.trim() || `exit ${resolved.exitCode}`}), so the object it may name could not be pinned.`,
        "lineage-pins-incomplete"
      );
    }
  }
  return found;
};

// Simple Changes' own pins expire, so a commit only one of them reaches is
// not kept for as long as a new archive is.
const EXPIRING_PIN_REFS = "refs/simple-changes/*";

// A `rev-list` listing asked in the checkout, checked whole against Git's
// own count of it; a failure, or an answer lost or cut short twice, is the
// reason it could not be read.
const revisionListing = (
  path: string,
  overrides: readonly string[],
  question: readonly string[],
  stdin?: string
): { commits: string[] } | { failure: string } => {
  try {
    return {
      commits: completeRevisionList(path, question, {
        gitOptions: overrides,
        ...(stdin === undefined ? {} : { stdin }),
      }),
    };
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error) };
  }
};

// The commits the checkout's reflogs name (its HEAD's log, its branch's log
// and the logs of its own refs), read through Git so the ref backend does
// not matter, that nothing kept after the removal reaches: not the head,
// which is pinned, and no ref other than Simple Changes' own expiring pins.
// Removing the checkout and its branch deletes those reflogs, so without a
// pin a later gc could drop work such as an amended-away commit while the
// archive still claims to restore the checkout. A read Git could not
// complete refuses.
const reflogOnlyCommitsOf = (
  path: string,
  branch: string | null,
  headSha: string,
  namedObjects: ReviewedSourceState["namedObjects"],
  overrides: readonly string[]
): string[] => {
  const logs = [
    ...new Set([
      "HEAD",
      ...(branch === null ? [] : [`refs/heads/${branch}`]),
      ...namedObjects
        .map((entry) => entry.name)
        .filter((name) => name.startsWith("refs/")),
    ]),
  ];
  const walked = revisionListing(path, overrides, ["--walk-reflogs", ...logs]);
  if ("failure" in walked) {
    throw boundaryRefusal(
      path,
      `Git could not read the checkout's reflogs (${walked.failure}), so the commits only they keep could not be pinned.`,
      "lineage-pins-incomplete"
    );
  }
  const named = [...new Set(walked.commits)]
    .filter((commit) => commit !== headSha)
    .sort((left, right) => left.localeCompare(right));
  if (named.length === 0) {
    return [];
  }
  const unreached = revisionListing(
    path,
    overrides,
    [
      "--ignore-missing",
      "--stdin",
      "--not",
      `--exclude=${EXPIRING_PIN_REFS}`,
      "--all",
    ],
    `${[...named, `^${headSha}`].join("\n")}\n`
  );
  if ("failure" in unreached) {
    throw boundaryRefusal(
      path,
      `Git could not tell which commits in the checkout's reflogs other refs keep (${unreached.failure}), so they could not be pinned.`,
      "lineage-pins-incomplete"
    );
  }
  const unkept = new Set(unreached.commits);
  return named.filter((commit) => unkept.has(commit));
};

// The branch's configuration section in the shared local configuration,
// which branch deletion removes and restore puts back. A key written
// without `=` (true to Git) is kept as null. A read Git could not complete
// refuses: the section would be deleted with nothing to restore it from.
// So does a listing cut inside an entry, which would keep a value cut short.
const branchConfigurationOf = (
  primary: string,
  branch: string | null,
  overrides: readonly string[]
): ArchiveBranchConfig[] => {
  if (branch === null) {
    return [];
  }
  const listed = completeListing(
    primary,
    [
      ...overrides,
      "config",
      "--local",
      "-z",
      "--get-regexp",
      `^branch\\.${branch.replace(EXTENDED_REGEX_SPECIALS, "\\$&")}\\.`,
    ],
    "\0"
  );
  if (listed.exitCode === 1) {
    return [];
  }
  if (listed.exitCode !== 0) {
    throw boundaryRefusal(
      primary,
      `Git could not read the configuration of branch ${branch} (${listed.stderr.trim() || `exit ${listed.exitCode}`}), which the archive must keep.`,
      "lineage-pins-incomplete"
    );
  }
  return listed.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const split = entry.indexOf("\n");
      return split < 0
        ? { key: entry, value: null }
        : { key: entry.slice(0, split), value: entry.slice(split + 1) };
    })
    .filter((entry) => entry.key.startsWith(`branch.${branch}.`));
};

/**
 * Confirms the callback-free boundary and re-reads the verified checkout
 * inside it before a cleanup writes or removes anything, and refuses the
 * whole run when the boundary cannot be confirmed or the checkout changed,
 * or when its reflogs keep more commits than one archive pins. Returns what
 * the checkout's own refs and reflogs name and its branch configuration:
 * the last Git commands that run in the source before `git worktree
 * remove`, so that nothing rewrites it between the archive copy and the
 * comparison that precedes removal.
 */
export const assertReviewedReplacementUnchanged = (
  verified: VerifiedReplacementLineage
): ReviewedSourceState => {
  assertPlainGitEnvironment();
  const overrides = callbackFreeOverrides(
    verified.primaryCheckout,
    verified.worktree.path
  );
  const drift = reviewedCheckoutDrift(verified, overrides);
  if (drift) {
    throw boundaryRefusal(
      verified.worktree.path,
      `${drift}. Review the checkout again and write a new receipt.`,
      "lineage-source-drifted"
    );
  }
  const { branch, headSha, path } = verified.worktree;
  const namedObjects = namedObjectsOf(
    path,
    verified.archive.privateGitDirectory,
    overrides
  );
  const reflogCommits = reflogOnlyCommitsOf(
    path,
    branch,
    headSha,
    namedObjects,
    overrides
  );
  if (reflogCommits.length > REFLOG_PIN_LIMIT) {
    throw boundaryRefusal(
      path,
      `its reflogs name ${reflogCommits.length} commits that no branch, tag, remote branch or other ref keeps, more than the ${REFLOG_PIN_LIMIT} one archive pins, so it was kept rather than archived with part of that history. Put the work you still need on a branch, or remove the checkout yourself if none of it is needed.`,
      "lineage-pins-incomplete"
    );
  }
  return {
    branchConfig: branchConfigurationOf(
      verified.primaryCheckout,
      branch,
      overrides
    ),
    namedObjects,
    reflogCommits,
  };
};

export interface ReplacementLineageRemovalOptions {
  approvedBy: string;
  cleanupId: string | null;
  command: "prune" | "worktree-cleanup";
  commonGitDirectory: string;
  controllerAgentId: string;
  errors: string[];
  reason: string;
  /** From `assertReviewedReplacementUnchanged`, read just before this call. */
  source: ReviewedSourceState;
  verified: VerifiedReplacementLineage;
}

const summarizeDifferences = (differences: readonly string[]): string => {
  const shown = differences.slice(0, DIFFERENCE_SUMMARY_LIMIT).join("; ");
  const more = differences.length - DIFFERENCE_SUMMARY_LIMIT;
  return more > 0 ? `${shown}; and ${more} more` : shown;
};

interface ArchivedSource {
  directory: string;
  /** Why the pins are incomplete, or null; the manifest lists what was pinned. */
  failure: string | null;
  manifest: WorktreeArchiveManifest;
}

const zeroObject = (object: string): string => "0".repeat(object.length);

// Pins the head, every object the checkout named, and every commit only its
// reflogs keep under the archive's own namespace, each created only when
// absent and without dereferencing, so two archives never share a pin and
// nothing outside the namespace moves. Every pin written is appended to
// `pinRefs` once Git reports the write, so the caller holds the exact list
// to undo or to record even when a later step throws.
const pinArchive = (
  verified: VerifiedReplacementLineage,
  source: ReviewedSourceState,
  candidates: readonly string[],
  archiveId: string,
  overrides: readonly string[],
  pinRefs: ArchivePinRef[]
): string | null => {
  const primary = verified.primaryCheckout;
  const { headSha, branch, path } = verified.worktree;
  const namespace = archivePinNamespace(archiveId);
  const message = `simple-changes: archive ${archiveId} of ${branch ?? path}`;
  const write = (ref: string, object: string): string | null => {
    const written = runGit(
      primary,
      [
        ...overrides,
        "update-ref",
        "--no-deref",
        "-m",
        message,
        ref,
        object,
        zeroObject(object),
      ],
      true
    );
    if (written.exitCode !== 0) {
      return `Could not pin ${object} at ${ref}: ${written.stderr.trim()}`;
    }
    // Recorded the moment Git reports the write, before the read-back can
    // throw, so an undo always knows about it.
    pinRefs.push({ object, ref });
    if (
      process.env.NODE_ENV === "test" &&
      ref.endsWith(`/${process.env.SIMPLE_CHANGES_TEST_FAIL_PIN_READBACK}`)
    ) {
      throw new SimpleChangesError(
        `Simulated lost answer while reading back ${ref}.`,
        EXIT_CODES.unsafe,
        { guard: "test-injected-failure" }
      );
    }
    const readBack = runGit(
      primary,
      [...overrides, "rev-parse", "--verify", "--quiet", ref],
      true
    ).stdout.trim();
    if (readBack !== object) {
      return `Pinned ${ref}, but it reads back as ${readBack || "nothing"}, not ${object}.`;
    }
    return null;
  };
  const headFailure = write(`${namespace}/head`, headSha);
  if (headFailure) {
    return headFailure;
  }
  const named = new Map(
    source.namedObjects.map((entry) => [entry.object, entry.name] as const)
  );
  const objects = new Set<string>([...named.keys(), ...candidates]);
  objects.delete(headSha);
  for (const object of [...objects].sort()) {
    // `cat-file -e` exits 1 for a missing object and 128 when Git could not
    // answer; a scanned candidate may be missing, a named object may not.
    const known = runGit(
      primary,
      [...overrides, "cat-file", "-e", object],
      true
    );
    const name = named.get(object);
    if (known.exitCode === 1 && name === undefined) {
      continue;
    }
    if (known.exitCode !== 0) {
      return `Could not confirm that ${object}${name ? `, named by ${name},` : ""} is in the repository (${known.stderr.trim() || `exit ${known.exitCode}`}), so it was not pinned.`;
    }
    const failure = write(`${namespace}/objects/${object}`, object);
    if (failure) {
      return failure;
    }
  }
  return pinReflogCommits(
    primary,
    `${namespace}/objects`,
    source.reflogCommits.filter(
      (commit) => commit !== headSha && !objects.has(commit)
    ),
    { message, overrides },
    pinRefs
  );
};

// A test-only seam: the read-back of the reflog pins throws when one of
// their refs ends with the suffix the read-back seam names, as a Git spawn
// does when the process table is exhausted.
const throwOnPinReadBackForTests = (pins: readonly ArchivePinRef[]): void => {
  const suffix = process.env.SIMPLE_CHANGES_TEST_FAIL_PIN_READBACK;
  if (
    process.env.NODE_ENV === "test" &&
    suffix &&
    pins.some((pin) => pin.ref.endsWith(`/${suffix}`))
  ) {
    throw new SimpleChangesError(
      `Simulated spawn failure while reading back the pins under ${suffix}.`,
      EXIT_CODES.unsafe,
      { guard: "test-injected-failure" }
    );
  }
};

// The commits only the checkout's reflogs keep, under `<prefix>/<commit>`
// like every other object the checkout named, in one transaction that
// creates each only when absent, so a failure writes none of them and up to
// REFLOG_PIN_LIMIT need no Git command each. They are tracked the moment Git
// reports the write, before the read-back from one listing, so a read-back
// that throws (a spawn failing under load) still leaves every pin known to
// the undo.
const pinReflogCommits = (
  primary: string,
  prefix: string,
  commits: readonly string[],
  options: { message: string; overrides: readonly string[] },
  pinRefs: ArchivePinRef[]
): string | null => {
  if (commits.length === 0) {
    return null;
  }
  const pins = commits.map((object) => ({
    object,
    ref: `${prefix}/${object}`,
  }));
  const failure = applyRefTransaction(
    primary,
    options.overrides,
    pins.map((pin) => `create ${pin.ref} ${pin.object}`),
    options.message
  );
  if (failure === null) {
    pinRefs.push(...pins);
    throwOnPinReadBackForTests(pins);
  }
  const listed = runGit(
    primary,
    [
      ...options.overrides,
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      `${prefix}/`,
    ],
    true
  );
  const found = new Map(
    listed.stdout
      .split("\n")
      .filter(Boolean)
      .map((line): [string, string] => {
        const [ref = "", object = ""] = line.split(" ");
        return [ref, object];
      })
  );
  if (failure !== null) {
    // Git writes none of them when the transaction fails before it commits;
    // any it did write is tracked all the same, so nothing goes unrecorded.
    pinRefs.push(...pins.filter((pin) => found.get(pin.ref) === pin.object));
    return `Could not pin the ${pins.length} commit(s) only the checkout's reflogs keep under ${prefix}/: ${failure}`;
  }
  const unread = pins.find((pin) => found.get(pin.ref) !== pin.object);
  if (listed.exitCode !== 0 || unread) {
    return `Pinned the ${pins.length} commit(s) only the checkout's reflogs keep under ${prefix}/, but ${unread?.ref ?? "they"} did not read back (${listed.stderr.trim() || "missing from Git's listing"}).`;
  }
  return null;
};

// Measures and bounds the checkout again, copies it and its private Git
// directory into a new archive, pins what it names, and writes the manifest.
// A size, space or copy problem leaves no archive; a pin problem leaves the
// archive with the pins it got and reports it.
const archiveSource = (
  verified: VerifiedReplacementLineage,
  source: ReviewedSourceState,
  removalId: string,
  overrides: readonly string[]
): ArchivedSource => {
  const { archive, commonGitDirectory, receiptDigest, worktree } = verified;
  const bytes =
    measureTree(worktree.path).bytes +
    measureTree(archive.privateGitDirectory).bytes;
  assertArchiveCapacity({
    bytes,
    maxArchiveBytes: archive.maxArchiveBytes,
    root: worktreeArchivesRoot(commonGitDirectory),
  });
  const createdAt = new Date();
  const archiveId = newArchiveId(createdAt, receiptDigest);
  const copy = copyWorktreeIntoArchive({
    archiveId,
    checkoutPath: worktree.path,
    commonGitDirectory,
    privateGitDirectory: archive.privateGitDirectory,
  });
  const pinRefs: ArchivePinRef[] = [];
  try {
    return finishArchive(verified, source, removalId, overrides, {
      archiveId,
      copy,
      createdAt,
      pinRefs,
    });
  } catch (error) {
    return undoArchive(
      verified,
      { archiveId, directory: copy.directory, pinRefs },
      overrides,
      error
    );
  }
};

// Pins and the manifest, after the copy is complete. A failure here (for
// example no space left for the manifest) is undone by `undoArchive`.
const finishArchive = (
  verified: VerifiedReplacementLineage,
  source: ReviewedSourceState,
  removalId: string,
  overrides: readonly string[],
  copied: {
    archiveId: string;
    copy: ArchiveCopy;
    createdAt: Date;
    pinRefs: ArchivePinRef[];
  }
): ArchivedSource => {
  const { archive, commonGitDirectory, receipt, receiptDigest, worktree } =
    verified;
  const { archiveId, copy, createdAt, pinRefs } = copied;
  const pinFailure = pinArchive(
    verified,
    source,
    copy.objectIdCandidates,
    archiveId,
    overrides,
    pinRefs
  );
  if (
    process.env.NODE_ENV === "test" &&
    process.env.SIMPLE_CHANGES_TEST_FAIL_ARCHIVE_MANIFEST === worktree.path
  ) {
    throw new SimpleChangesError(
      "Simulated failure while writing the archive manifest.",
      EXIT_CODES.unsafe,
      { guard: "test-injected-failure" }
    );
  }
  const manifest: WorktreeArchiveManifest = {
    archiveId,
    branchConfig: source.branchConfig,
    checkout: copy.checkout,
    commonGitDirectory,
    createdAt: createdAt.toISOString(),
    expiresAt: archive.expiresAt,
    gitDirectory: copy.gitDirectory,
    kind: "worktree-archive",
    pinRefs: [...pinRefs],
    privateGitDirectory: archive.privateGitDirectory,
    receiptDigest,
    removalId,
    replacementCommits: [
      ...new Set(receipt.commits.flatMap((entry) => entry.replacementCommits)),
    ].sort(),
    repositoryId: verified.repositoryId,
    retention: {
      days: archive.retention.days,
      maxTotalBytes: archive.retention.maxTotalBytes,
    },
    schemaVersion: 1,
    source: {
      branch: worktree.branch,
      changeDigest: worktree.changeDigest,
      headSha: worktree.headSha,
      path: worktree.path,
    },
    targetRef: receipt.targetRef,
  };
  writeWorktreeArchiveManifest(copy.directory, manifest);
  return { directory: copy.directory, failure: pinFailure, manifest };
};

// A test-only seam: the deletion of the pin whose ref ends with the given
// suffix throws, as a Git spawn does when the process table is exhausted.
const throwForTests = (ref: string): void => {
  const suffix = process.env.SIMPLE_CHANGES_TEST_THROW_PIN_DELETE;
  if (process.env.NODE_ENV === "test" && suffix && ref.endsWith(`/${suffix}`)) {
    throw new Error(`Simulated spawn failure while deleting ${ref}.`);
  }
};

// One pin's deletion by exact value: null when it is gone, otherwise why it
// is still there. Nothing thrown by Git escapes: a spawn that fails under
// load is reported as a leftover like any other reason.
const deleteTrackedPin = (
  primaryCheckout: string,
  pin: ArchivePinRef,
  overrides: readonly string[]
): string | null => {
  try {
    throwForTests(pin.ref);
    const deleted = runGit(
      primaryCheckout,
      [...overrides, "update-ref", "--no-deref", "-d", pin.ref, pin.object],
      true
    );
    return deleted.exitCode === 0
      ? null
      : `${pin.ref} (${deleted.stderr.trim() || `exit ${deleted.exitCode}`})`;
  } catch (error) {
    return `${pin.ref} (${error instanceof Error ? error.message : String(error)})`;
  }
};

// All the pins in one transaction, as pruning deletes an archive's pins:
// one Git command however many there are, and all or none.
const deletedTogether = (
  primaryCheckout: string,
  pins: readonly ArchivePinRef[],
  overrides: readonly string[]
): boolean => {
  try {
    for (const pin of pins) {
      throwForTests(pin.ref);
    }
  } catch {
    return false;
  }
  return (
    applyRefTransaction(
      primaryCheckout,
      overrides,
      pins.map((pin) => `delete ${pin.ref} ${pin.object}`)
    ) === null
  );
};

/**
 * Deletes pins by their exact recorded value, never following a symbolic
 * ref, and returns the refs that could not be deleted with the reason, so
 * the caller reports exactly what remains. It never throws. The pins go in
 * one transaction first. When that fails it deleted none, and each pin is
 * then attempted on its own, whatever happened to the ones before it: the
 * caller is discarding an archive whose checkout was never removed, so no
 * kept archive depends on these pins, and fewer stray refs is better.
 */
export const deleteTrackedPins = (
  primaryCheckout: string,
  pins: readonly ArchivePinRef[],
  overrides: readonly string[] = []
): string[] =>
  pins.length === 0 || deletedTogether(primaryCheckout, pins, overrides)
    ? []
    : pins
        .map((pin) => deleteTrackedPin(primaryCheckout, pin, overrides))
        .filter((leftover): leftover is string => leftover !== null);

// Removes the archive folder and exactly the pins this run wrote (tracked
// as they were made, never rediscovered), so a refusal that says no archive
// was made is exact; what could not be undone is named.
const undoArchive = (
  verified: VerifiedReplacementLineage,
  made: {
    archiveId: string;
    directory: string;
    pinRefs: readonly ArchivePinRef[];
  },
  overrides: readonly string[],
  error: unknown
): never => {
  const leftovers = deleteTrackedPins(
    verified.primaryCheckout,
    made.pinRefs,
    overrides
  );
  try {
    discardArchiveDirectory(made.directory);
  } catch (removal) {
    leftovers.push(
      `${made.directory} (${removal instanceof Error ? removal.message : String(removal)})`
    );
  }
  const detail = error instanceof Error ? error.message : String(error);
  throw SimpleChangesError.wrapping(
    leftovers.length === 0
      ? `${detail} The partial archive ${made.archiveId} and its ${made.pinRefs.length} pin(s) were removed.`
      : `${detail} The partial archive ${made.archiveId} could not be fully removed; still present: ${leftovers.join(", ")}. Remove them by hand.`,
    error,
    "archive-io-failed"
  );
};

// A test-only seam: a clean commit in the checkout between the boundary
// read and the archive copy, which the final registry check must catch.
const commitBeforeArchiveForTests = (path: string): void => {
  if (
    process.env.NODE_ENV === "test" &&
    process.env.SIMPLE_CHANGES_TEST_COMMIT_BEFORE_ARCHIVE === path
  ) {
    const commit = runGit(path, [
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      "HEAD",
      "-m",
      "Clean unreviewed work",
    ]).stdout.trim();
    runGit(path, ["update-ref", "HEAD", commit]);
  }
};

// A test-only seam: a Git state file in the checkout's private directory
// grows past the object scan limit between the boundary read and the copy,
// which the copy must catch.
const growBeforeArchiveForTests = (): void => {
  const target = process.env.SIMPLE_CHANGES_TEST_GROW_BEFORE_ARCHIVE;
  if (process.env.NODE_ENV === "test" && target) {
    const line = `${"0".repeat(40)}\t\tbranch 'main' of a test remote\n`;
    writeFileSync(
      target,
      line.repeat(Math.ceil((OBJECT_SCAN_LIMIT + 1) / line.length)),
      { flag: "a" }
    );
  }
};

// A test-only seam: a change to the checkout between the archive copy and
// the comparison that precedes removal, which the comparison must catch.
const changeAfterArchiveForTests = (): void => {
  const target = process.env.SIMPLE_CHANGES_TEST_MUTATE_AFTER_ARCHIVE;
  if (process.env.NODE_ENV === "test" && target) {
    writeFileSync(target, "changed after the archive\n");
  }
};

// Why the archived checkout no longer matches its manifest, or null: a file
// comparison only, so no Git command touches the source between the copy
// and the removal, then the registry read from the primary.
const liveDrift = (
  verified: VerifiedReplacementLineage,
  manifest: WorktreeArchiveManifest,
  overrides: readonly string[]
): string | null => {
  const differences = compareLiveWithManifest(manifest);
  if (differences.length > 0) {
    return `it changed after it was archived (${summarizeDifferences(differences)})`;
  }
  return registrationDrift(verified, overrides);
};

// The checkout is no longer the one the archive describes, so the run
// refuses and keeps it. The archive is complete and verified, so it stays
// too, with its pins, and expires under retention: nothing is undone, and
// the records name exactly what exists. Returns the error line.
const keepAfterDrift = (
  verified: VerifiedReplacementLineage,
  archived: ArchivedSource,
  drift: string
): string => {
  const { manifest } = archived;
  return `Preserved reviewed replacement checkout ${verified.worktree.path}: ${drift}. Archive ${manifest.archiveId} at ${archived.directory} is complete and kept with its ${manifest.pinRefs.length} pin(s); it expires at ${manifest.expiresAt}, or prune it with \`simple-changes worktree prune-archives --archive ${manifest.archiveId} --approved-by <user> --reason <why>\`. Review the checkout again and write a new receipt.`;
};

// Deletes the source branch only while no checkout has it checked out and it
// still points at the pinned head, with an exact old-value ref update rather
// than a forced branch deletion, never following a symbolic ref, inside the
// callback-free boundary. Its configuration section goes with it, as
// `git branch -d` does; the manifest holds the entries for restore.
const deleteReviewedBranch = (
  verified: VerifiedReplacementLineage,
  branch: string,
  overrides: readonly string[],
  stepErrors: string[]
): boolean => {
  const primary = verified.primaryCheckout;
  const { headSha } = verified.worktree;
  const user = listedWorktrees(primary, overrides).find(
    (worktree) => !worktree.prunable && worktree.branch === branch
  );
  if (user) {
    stepErrors.push(
      `Kept branch ${branch}: checkout ${user.path} has it checked out.`
    );
    return false;
  }
  const tip = runGit(
    primary,
    [
      ...overrides,
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branch}^{commit}`,
    ],
    true
  ).stdout.trim();
  if (tip !== headSha) {
    stepErrors.push(
      `Kept branch ${branch}: it no longer points at the reviewed head ${headSha}.`
    );
    return false;
  }
  // The registry listing above has no count, and a ref deletion does not
  // refuse a checked-out branch the way `git branch -d` does, so the branch
  // itself says where it is checked out, in one whole line: empty when
  // nowhere.
  let checkedOutAt: string | null;
  try {
    checkedOutAt = completeLine(primary, [
      ...overrides,
      "for-each-ref",
      "--format=%(worktreepath)",
      `refs/heads/${branch}`,
    ]).line;
  } catch (error) {
    stepErrors.push(
      `Kept branch ${branch}: Git could not say whether a checkout has it checked out (${error instanceof Error ? error.message : String(error)}).`
    );
    return false;
  }
  if (checkedOutAt !== "") {
    stepErrors.push(
      checkedOutAt === null
        ? `Kept branch ${branch}: Git could not say whether a checkout has it checked out.`
        : `Kept branch ${branch}: checkout ${checkedOutAt} has it checked out.`
    );
    return false;
  }
  const deleted = runGit(
    primary,
    [
      ...overrides,
      "update-ref",
      "--no-deref",
      "-d",
      `refs/heads/${branch}`,
      headSha,
    ],
    true
  );
  if (deleted.exitCode !== 0) {
    stepErrors.push(
      `Could not delete reviewed replacement branch ${branch}; its head stays pinned in the archive: ${deleted.stderr.trim()}`
    );
    return false;
  }
  runGit(
    primary,
    [...overrides, "config", "--remove-section", `branch.${branch}`],
    true
  );
  return true;
};

/**
 * Removes a verified source checkout without forcing anything, with every
 * Git command inside the callback-free boundary, and reversibly: it measures
 * and bounds the archive, copies the checkout folder and its private Git
 * directory into `<common>/simple-changes/archives/<id>/` with a verified
 * manifest, pins the reviewed head and every object the checkout named under
 * `refs/simple-changes/archives/<id>/`, records the intent, compares the
 * live files with the manifest as the last step before plain `git worktree
 * remove` (no Git command runs in the source in between), deletes the
 * branch only while it still points at the pinned head and no other
 * checkout uses it, and records the outcome. A failure at any step stops
 * the later ones and is reported; a failure before the archive is complete
 * leaves no archive, and one after it keeps the archive. Callers run it
 * before every other removal and stop the run when the checkout was not
 * removed.
 */
export const removeReviewedReplacement = (
  options: ReplacementLineageRemovalOptions
): ReplacementLineageOutcome => {
  const { errors, source, verified } = options;
  const outcome = plannedReplacementLineage(verified);
  const { path, branch } = verified.worktree;
  const primary = verified.primaryCheckout;
  const overrides = callbackFreeOverrides(primary, path);
  assertPlainGitEnvironment();
  const removalId = `lineage-${randomUUID()}`;
  commitBeforeArchiveForTests(path);
  growBeforeArchiveForTests();
  let archived: ArchivedSource;
  try {
    archived = archiveSource(verified, source, removalId, overrides);
  } catch (error) {
    if (error instanceof SimpleChangesError) {
      errors.push(
        `${path} was preserved; no archive was made. ${error.message}`
      );
      return outcome;
    }
    throw error;
  }
  const { manifest } = archived;
  outcome.archive = {
    ...outcome.archive,
    archiveId: manifest.archiveId,
    path: archived.directory,
  };
  outcome.pinRefs = manifest.pinRefs.map((pin) => pin.ref);
  if (archived.failure) {
    errors.push(
      `${path} was preserved. ${archived.failure} Archive ${manifest.archiveId} at ${archived.directory} is complete and expires at ${manifest.expiresAt}.`
    );
    return outcome;
  }
  const base = {
    approvedBy: options.approvedBy,
    archive: {
      archiveId: manifest.archiveId,
      bytes: outcome.archive.bytes,
      expiresAt: manifest.expiresAt,
      path: archived.directory,
      retention: manifest.retention,
    },
    byteProof: verified.byteProof,
    cleanupId: options.cleanupId,
    command: options.command,
    controllerAgentId: options.controllerAgentId,
    kind: "replacement-lineage-removal" as const,
    pinRefs: manifest.pinRefs,
    reason: options.reason,
    receipt: verified.receipt,
    receiptDigest: verified.receiptDigest,
    removalId,
    schemaVersion: 1 as const,
    targetRevision: verified.targetRevision,
    uniqueCommits: verified.uniqueCommits,
  };
  outcome.removalId = removalId;
  outcome.recordPaths.push(
    writeInstancesRecord(
      options.commonGitDirectory,
      verified,
      options.controllerAgentId,
      removalId
    )
  );
  outcome.recordPaths.push(
    writeRecord(options.commonGitDirectory, {
      ...base,
      outcome: null,
      phase: "intent",
      recordedAt: new Date().toISOString(),
    })
  );
  changeAfterArchiveForTests();
  const stepErrors: string[] = [];
  const drift = liveDrift(verified, manifest, overrides);
  if (drift) {
    stepErrors.push(keepAfterDrift(verified, archived, drift));
  } else {
    const removal = runGit(
      primary,
      [...overrides, "worktree", "remove", path],
      true
    );
    if (removal.exitCode === 0) {
      outcome.worktreeRemoved = true;
    } else {
      stepErrors.push(
        `Reviewed replacement checkout ${path} was not removed by this run (${removal.stderr.trim() || removal.stdout.trim()}); Git may have deleted some of its files or unregistered it, so inspect the folder and \`git worktree list\`. Archive ${manifest.archiveId} restores it: \`simple-changes worktree restore-archive --archive ${manifest.archiveId}\`.`
      );
    }
  }
  if (outcome.worktreeRemoved && branch) {
    outcome.branchDeleted = deleteReviewedBranch(
      verified,
      branch,
      overrides,
      stepErrors
    );
  }
  errors.push(...stepErrors);
  outcome.recordPaths.push(
    writeRecord(options.commonGitDirectory, {
      ...base,
      outcome: {
        branchDeleted: outcome.branchDeleted,
        errors: stepErrors,
        worktreeRemoved: outcome.worktreeRemoved,
      },
      phase: "completed",
      recordedAt: new Date().toISOString(),
    })
  );
  return outcome;
};
