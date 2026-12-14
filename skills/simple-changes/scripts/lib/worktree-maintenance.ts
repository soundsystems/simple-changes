import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  type ContainedBranchPreservation,
  type ContainedBranchRemoval,
  deleteTargetContainedBranches,
  type LocalRemovalMethod,
  localBranchForTargetRef,
  REVIEWED_REPLACEMENT_METHOD,
  type TargetContainmentMethod,
  targetContainmentAudit,
} from "./cleanup-core.ts";
import { probeCoordinationAdapter } from "./coordination-adapter.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { completeObjectId, outsideIndexHold } from "./git-complete.ts";
import { ensureStateDirectory } from "./git-location.ts";
import { recordedHeldSourcePaths } from "./held-units.ts";
import { captureInventory, locateRepository } from "./inventory.ts";
import {
  type LeaseLiveness,
  leaseLiveness,
  readLoopLease,
  withLoopStateLock,
} from "./loop-lease.ts";
import { emptyManagedWorktreeFolderNotes } from "./managed-worktrees.ts";
import { archiveRetentionPolicy } from "./policy.ts";
import { runGit } from "./process.ts";
import {
  assertPlainGitEnvironment,
  assertReviewedReplacementUnchanged,
  parseReplacementLineageReceipt,
  plannedReplacementLineage,
  type ReplacementLineageOutcome,
  type ReplacementLineageReceipt,
  removeReviewedReplacement,
  type VerifiedReplacementLineage,
  verifyReplacementLineage,
} from "./replacement-lineage.ts";
import {
  type ExecutingIdentityInput,
  executingIdentity,
  type RuntimeIdentity,
} from "./review-ledger.ts";
import { validateSchema } from "./schema.ts";
import type {
  RepositoryInventory,
  WorktreeClaim,
  WorktreeCoordinationState,
  WorktreeInventory,
} from "./types.ts";
import {
  type ArchiveListing,
  type ArchivePruneInput,
  type ArchivePruneResult,
  extractWorktreeArchive,
  listWorktreeArchives,
  pruneWorktreeArchives,
  type RestoreWorktreeArchiveResult,
  restoreWorktreeArchive,
} from "./worktree-archive.ts";
import {
  readCoordinationDocumentFromCommonDirectory,
  releaseAbsentWorktreeClaimsUnderLock,
  takeoverCommand,
  withWorktreeCoordinationLock,
} from "./worktree-coordination.ts";

const CLEANUP_LIVE_CLAIM_STATES = new Set<WorktreeCoordinationState>([
  "active",
  "paused",
  "adopted-preserved",
  "detached",
  "attached",
  "resume-ready",
]);

const withCleanupLocks = <T>(
  commonGitDirectory: string,
  operationName: string,
  operation: () => T
): T =>
  withLoopStateLock(commonGitDirectory, operationName, () =>
    withWorktreeCoordinationLock(commonGitDirectory, operationName, operation)
  );

const cleanupsPath = (commonGitDirectory: string): string =>
  resolve(
    commonGitDirectory,
    "simple-changes",
    "worktree-coordination",
    "cleanups.json"
  );

export interface WorktreeCleanupRemoval {
  branch: string | null;
  branchDeleted: boolean;
  changeDigest: string;
  containment: TargetContainmentMethod;
  headSha: string;
  path: string;
}

export interface WorktreeCleanupPreserved {
  nextCommand: string | null;
  path: string;
  reason: string;
}

export interface WorktreeCleanupReleasedClaim {
  claimId: string;
  path: string;
  releaseReason: "worktree-absent";
}

export interface WorktreeCleanupReceipt {
  agentId: string;
  approvedBy: string;
  cleanupId: string;
  errors: string[];
  phase?: "intent" | "completed";
  plannedPrunePaths?: string[];
  plannedRemovals?: Omit<WorktreeCleanupRemoval, "branchDeleted">[];
  preserved: WorktreeCleanupPreserved[];
  prunedPaths: string[];
  reason: string;
  recordedAt: string;
  releasedClaims?: WorktreeCleanupReleasedClaim[];
  removed: WorktreeCleanupRemoval[];
  schemaVersion: 1 | 2;
  targetRef: string;
  targetRevision: string;
}

/**
 * A standalone cleanup's result: its receipt plus non-fatal notes, such as an
 * empty managed worktree folder it kept. The notes are reported but not
 * written to the receipt history, which older runtimes validate strictly.
 */
export interface WorktreeCleanupResult extends WorktreeCleanupReceipt {
  /**
   * Expired worktree archives pruned at this natural cleanup point, or null
   * when pruning could not run (the reason is in `notes`). Not part of the
   * receipt history.
   */
  archivePruning: ArchivePruneResult | null;
  notes: string[];
  /**
   * The checkout a `--lineage-receipt` removed, or null without one. It is
   * kept out of the receipt history, whose containment values older runtimes
   * validate strictly, and recorded in its own lineage files instead.
   */
  reviewedReplacement: ReplacementLineageOutcome | null;
}

/**
 * What a reviewed removal compares by agent instance: the controller's
 * executing identity, resolved from this process before any lock, and the
 * reviewer's identity as the controller relays it.
 */
export interface LineageIdentityOptions {
  /**
   * `--harness`, `--identity-receipt`, `--instance`, `--agent`, and
   * `--session` for the controller; read only with a lineage receipt.
   */
  controllerIdentity?: Omit<ExecutingIdentityInput, "logicalId"> | undefined;
  /** `--reviewer-instance`; only with a lineage receipt. */
  reviewerInstance?: RuntimeIdentity | undefined;
}

export interface WorktreeCleanupOptions extends LineageIdentityOptions {
  agentId: string;
  approvedBy: string;
  /** A reviewed replacement lineage receipt document, unvalidated. */
  lineageReceipt?: unknown;
  /** The per-archive size cap for a reviewed removal; the module default when absent. */
  maxArchiveBytes?: number | undefined;
  /** The clock the receipt's approval freshness is judged by. */
  now?: Date | undefined;
  reason: string;
  repositoryPath: string;
  targetRef?: string | undefined;
}

const requiredText = (value: string, name: string): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new SimpleChangesError(`${name} is required.`, EXIT_CODES.usage);
  }
  return trimmed;
};

const resolveCleanupTarget = (
  inventory: RepositoryInventory,
  requestedTargetRef: string | undefined
): { targetRef: string; targetRevision: string } => {
  const targetRef = (requestedTargetRef ?? inventory.targetRef).trim();
  if (!targetRef || targetRef.startsWith("-")) {
    throw new SimpleChangesError(
      "Standalone cleanup requires a plain target reference.",
      EXIT_CODES.usage
    );
  }
  // Every containment proof and the cleanup record use this ID, so it is
  // read whole.
  const targetRevision = completeObjectId(
    inventory.repository.primaryCheckout,
    `${targetRef}^{commit}`
  );
  if (!targetRevision) {
    throw new SimpleChangesError(
      `Cannot resolve cleanup target ${targetRef}.`,
      EXIT_CODES.unsafe,
      { guard: "target-unresolved" }
    );
  }
  return { targetRef, targetRevision };
};

export const readWorktreeCleanups = (
  commonGitDirectory: string
): WorktreeCleanupReceipt[] => {
  const path = cleanupsPath(commonGitDirectory);
  if (!existsSync(path)) {
    return [];
  }
  const records = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(records)) {
    throw new SimpleChangesError(
      "Worktree cleanup history is not an append-only record list.",
      EXIT_CODES.unsafe,
      { guard: "history-not-append-only" }
    );
  }
  return records.map((record) =>
    validateSchema<WorktreeCleanupReceipt>("worktree-cleanup", record)
  );
};

const appendWorktreeCleanup = (
  commonGitDirectory: string,
  receipt: WorktreeCleanupReceipt
): void => {
  const path = cleanupsPath(commonGitDirectory);
  const history = readWorktreeCleanups(commonGitDirectory);
  ensureStateDirectory(commonGitDirectory, dirname(path));
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(
    temporaryPath,
    `${JSON.stringify([...history, receipt], null, 2)}\n`,
    { encoding: "utf8", flag: "wx", mode: 0o600 }
  );
  renameSync(temporaryPath, path);
};

const assertNoLoopLease = (repositoryPath: string): void => {
  const lease = readLoopLease(repositoryPath);
  if (lease) {
    throw new SimpleChangesError(
      `A Simple Changes loop record exists for ${lease.runId}; standalone cleanup is refused while any loop record exists, because cleanup then belongs to that loop's audited lifecycle. Next: run \`simple-changes loop status --json\` and follow its guidance (finalize, close-equivalent, takeover, or \`loop recover --stale-lease\` when it reports a stale lease), or run \`simple-changes prune --approved-by <user> --reason <why>\` to clean only what that loop does not register.`,
      EXIT_CODES.unsafe,
      { guard: "cleanup-loop-record-exists" }
    );
  }
};

const containmentFor = (
  primaryCheckout: string,
  targetRevision: string,
  headSha: string,
  targetPatchIdCache: Map<string, Map<string, string>>
): TargetContainmentMethod | null =>
  targetContainmentAudit(
    primaryCheckout,
    targetRevision,
    headSha,
    targetPatchIdCache
  ).method;

// Each live claim's path, mapped to its claim ID.
const liveClaimPaths = (commonGitDirectory: string): Map<string, string> => {
  const document =
    readCoordinationDocumentFromCommonDirectory(commonGitDirectory);
  return new Map(
    document.claims
      .filter((claim) => CLEANUP_LIVE_CLAIM_STATES.has(claim.state))
      .map((claim) => [claim.path, claim.claimId] as const)
  );
};

interface CleanupClassification {
  preserved: WorktreeCleanupPreserved[];
  prunable: WorktreeInventory[];
  removable: Array<{
    containment: TargetContainmentMethod;
    worktree: WorktreeInventory & { headSha: string };
  }>;
}

const classifyContainedCheckout = (
  classification: CleanupClassification,
  worktree: WorktreeInventory,
  containment: TargetContainmentMethod
): void => {
  const hold = outsideIndexHold(worktree.path);
  if (hold) {
    classification.preserved.push({
      nextCommand: null,
      path: worktree.path,
      reason: hold,
    });
  } else {
    classification.removable.push({
      containment,
      worktree: worktree as WorktreeInventory & { headSha: string },
    });
  }
};

const classifyCleanupCandidates = (
  inventory: RepositoryInventory,
  targetRevision: string,
  targetRef: string,
  protectedPaths: ReadonlyMap<string, string> = new Map(),
  lineagePath: string | null = null
): CleanupClassification => {
  const classification: CleanupClassification = {
    preserved: [],
    prunable: [],
    removable: [],
  };
  const claimed = liveClaimPaths(inventory.repository.commonGitDirectory);
  const targetBranch = localBranchForTargetRef(
    inventory.repository.primaryCheckout,
    targetRef
  );
  const targetPatchIdCache = new Map<string, Map<string, string>>();
  const protectedMetadata = inventory.worktrees.find(
    (worktree) => worktree.prunable && protectedPaths.has(worktree.path)
  );
  for (const worktree of inventory.worktrees) {
    // A verified lineage receipt's checkout is removed by its own path.
    if (worktree.isPrimary || worktree.path === lineagePath) {
      continue;
    }
    const protection = protectedPaths.get(worktree.path);
    if (protection) {
      classification.preserved.push({
        nextCommand: "simple-changes loop status --json",
        path: worktree.path,
        reason: protection,
      });
      continue;
    }
    if (worktree.prunable) {
      classification.prunable.push(worktree);
      continue;
    }
    if (worktree.branch && worktree.branch === targetBranch) {
      classification.preserved.push({
        nextCommand: null,
        path: worktree.path,
        reason: `The checkout is attached to cleanup target branch ${targetBranch}; target checkouts are preserved.`,
      });
      continue;
    }
    const claimId = claimed.get(worktree.path);
    if (claimId) {
      classification.preserved.push({
        nextCommand: takeoverCommand({
          agentId: null,
          claimId,
          current: worktree,
          release: true,
        }),
        path: worktree.path,
        reason:
          "A live worktree claim protects this checkout; only its owner or an approved takeover may release it.",
      });
      continue;
    }
    if (worktree.changes.length > 0) {
      classification.preserved.push({
        nextCommand: `simple-changes worktree equivalence --worktree ${worktree.path} --json`,
        path: worktree.path,
        reason:
          "The worktree has uncommitted changes; standalone cleanup never deletes unproven work.",
      });
      continue;
    }
    if (!worktree.headSha) {
      classification.preserved.push({
        nextCommand: null,
        path: worktree.path,
        reason: "The worktree HEAD could not be resolved.",
      });
      continue;
    }
    const containment = containmentFor(
      inventory.repository.primaryCheckout,
      targetRevision,
      worktree.headSha,
      targetPatchIdCache
    );
    if (!containment) {
      classification.preserved.push({
        nextCommand: `simple-changes worktree equivalence --worktree ${worktree.path} --json`,
        path: worktree.path,
        reason:
          "HEAD has commits that are neither contained in nor patch-equivalent to the refreshed target.",
      });
      continue;
    }
    classifyContainedCheckout(classification, worktree, containment);
  }
  if (protectedMetadata) {
    classification.preserved.push(
      ...classification.prunable.map((worktree) => ({
        nextCommand: "simple-changes loop status --json",
        path: worktree.path,
        reason: `Metadata cleanup is deferred: Git prunes registrations together, and the open loop still protects ${protectedMetadata.path}.`,
      }))
    );
    classification.prunable = [];
  }
  return classification;
};

interface LineageIdentities {
  controller: RuntimeIdentity;
  reviewer: RuntimeIdentity | null;
}

interface LineageVerificationInput {
  agentId: string;
  approvedBy: string;
  identities: LineageIdentities | null;
  inventory: RepositoryInventory;
  leaseBranches: ReadonlySet<string>;
  leasePaths: ReadonlyMap<string, string>;
  maxArchiveBytes: number | undefined;
  now: Date | undefined;
  receipt: ReplacementLineageReceipt | null;
  targetRef: string;
  targetRevision: string;
}

// Verifies a lineage receipt under the cleanup locks, before anything is
// written; a refusal throws. Without a receipt cleanup is unchanged.
const verifiedLineage = (
  input: LineageVerificationInput
): VerifiedReplacementLineage | null => {
  if (!(input.receipt && input.identities)) {
    return null;
  }
  const document = readCoordinationDocumentFromCommonDirectory(
    input.inventory.repository.commonGitDirectory
  );
  return verifyReplacementLineage({
    approvedBy: input.approvedBy,
    claimEvents: document.events,
    claims: document.claims,
    controllerAgentId: input.agentId,
    controllerIdentity: input.identities.controller,
    inventory: input.inventory,
    leaseBranches: input.leaseBranches,
    leasePaths: input.leasePaths,
    maxArchiveBytes: input.maxArchiveBytes,
    now: input.now ?? new Date(),
    receipt: input.receipt,
    reviewerInstance: input.identities.reviewer,
    targetRef: input.targetRef,
    targetRevision: input.targetRevision,
  });
};

// The identities a reviewed removal compares, resolved at command entry,
// before any lock: an environment naming two harness sessions without
// `--harness` refuses here. Without a lineage receipt nothing is resolved,
// and a reviewer identity has nothing to apply to.
const lineageIdentities = (
  receipt: ReplacementLineageReceipt | null,
  agentId: string | null,
  options: LineageIdentityOptions,
  command: string
): LineageIdentities | null => {
  if (receipt === null) {
    if (options.reviewerInstance !== undefined) {
      throw new SimpleChangesError(
        "--reviewer-instance applies only with --lineage-receipt.",
        EXIT_CODES.usage
      );
    }
    return null;
  }
  return {
    controller: executingIdentity(
      {
        ...options.controllerIdentity,
        ...(agentId ? { logicalId: agentId } : {}),
      },
      command
    ).identity,
    reviewer: options.reviewerInstance ?? null,
  };
};

// Removes the verified checkout before any other removal or cleanup history
// write. When it was not removed, the run stops there, so a lineage failure
// never leaves other checkouts removed or the strict history written.
const removeLineageFirst = (
  lineage: VerifiedReplacementLineage | null,
  options: Omit<
    Parameters<typeof removeReviewedReplacement>[0],
    "errors" | "source" | "verified"
  >,
  errors: string[]
): ReplacementLineageOutcome | null => {
  if (!lineage) {
    return null;
  }
  const source = assertReviewedReplacementUnchanged(lineage);
  const lineageErrors: string[] = [];
  const outcome = removeReviewedReplacement({
    ...options,
    errors: lineageErrors,
    source,
    verified: lineage,
  });
  if (!outcome.worktreeRemoved) {
    throw new SimpleChangesError(
      `Stopped before any other removal: the reviewed replacement checkout ${lineage.worktree.path} was not removed. ${lineageErrors.join(" ")} Its lineage records are in ${outcome.recordPaths.join(", ") || "no file"}.`,
      EXIT_CODES.unsafe,
      { guard: "lineage-removal-stopped" }
    );
  }
  errors.push(...lineageErrors);
  return outcome;
};

const parsedLineageReceipt = (
  value: unknown
): ReplacementLineageReceipt | null =>
  value === undefined ? null : parseReplacementLineageReceipt(value);

/**
 * Runs `operation` the way a reviewed removal needs: the environment must
 * not redirect what Git reads, and `GIT_OPTIONAL_LOCKS=0` keeps every
 * `git status` from refreshing an index, so the reads before the archive
 * write nothing and a refusal that says so is exact. Without a receipt the
 * run is unchanged.
 */
const withReviewedRemovalEnvironment = <T>(
  receipt: ReplacementLineageReceipt | null,
  operation: () => T
): T => {
  if (receipt === null) {
    return operation();
  }
  assertPlainGitEnvironment();
  return withOptionalLocksOff(operation);
};

export const withOptionalLocksOff = <T>(operation: () => T): T => {
  const previous = process.env.GIT_OPTIONAL_LOCKS;
  process.env.GIT_OPTIONAL_LOCKS = "0";
  try {
    return operation();
  } finally {
    if (previous === undefined) {
      Reflect.deleteProperty(process.env, "GIT_OPTIONAL_LOCKS");
    } else {
      process.env.GIT_OPTIONAL_LOCKS = previous;
    }
  }
};

/**
 * Prunes expired worktree archives at a natural cleanup point, under the
 * caller's cleanup locks, at the end of a run whose removals succeeded, so
 * that a refusal earlier in the run has written nothing; an archive the run
 * itself made is named in `keep` and never pruned by that run. A policy
 * value that fell back to its default, or a pruning failure, is reported in
 * `notes`; a failure never stops the cleanup itself.
 */
export const pruneArchivesAtCleanup = (
  inventory: RepositoryInventory,
  command: ArchivePruneInput["command"],
  dryRun: boolean,
  now: Date | undefined,
  notes: string[],
  keep: readonly string[] = []
): ArchivePruneResult | null => {
  const retention = archiveRetentionPolicy(inventory.policy.value);
  notes.push(
    ...retention.fallbacks.map((fallback) => `Archive retention: ${fallback}.`)
  );
  try {
    return pruneWorktreeArchives({
      command,
      commonGitDirectory: inventory.repository.commonGitDirectory,
      dryRun,
      keep,
      now: now ?? new Date(),
      primaryCheckout: inventory.repository.primaryCheckout,
      retention: {
        days: retention.days,
        maxTotalBytes: retention.maxTotalBytes,
      },
    });
  } catch (error) {
    if (error instanceof SimpleChangesError) {
      notes.push(`Expired worktree archives were not pruned: ${error.message}`);
      return null;
    }
    throw error;
  }
};

const branchTipSha = (
  primaryCheckout: string,
  branch: string
): string | null => {
  const result = runGit(
    primaryCheckout,
    ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`],
    true
  );
  const sha = result.stdout.trim();
  return result.exitCode === 0 && sha ? sha : null;
};

const deleteContainedBranch = (
  primaryCheckout: string,
  branch: string | null,
  headSha: string,
  targetRef: string,
  errors: string[]
): boolean => {
  const targetBranch = localBranchForTargetRef(primaryCheckout, targetRef);
  if (!branch || branch === targetRef || branch === targetBranch) {
    return false;
  }
  if (branchTipSha(primaryCheckout, branch) !== headSha) {
    return false;
  }
  const removal = runGit(primaryCheckout, ["branch", "-D", branch], true);
  if (removal.exitCode !== 0) {
    errors.push(
      `Could not delete target-contained branch ${branch}: ${removal.stderr.trim() || removal.stdout.trim()}`
    );
    return false;
  }
  return true;
};

const removeProvenWorktrees = (
  repositoryPath: string,
  targetRef: string,
  removable: CleanupClassification["removable"],
  errors: string[]
): WorktreeCleanupRemoval[] => {
  const removed: WorktreeCleanupRemoval[] = [];
  for (const candidate of removable) {
    const fresh = captureInventory(repositoryPath).worktrees.find(
      (worktree) =>
        worktree.path === candidate.worktree.path &&
        worktree.headSha === candidate.worktree.headSha &&
        worktree.changeDigest === candidate.worktree.changeDigest &&
        worktree.changes.length === 0
    );
    if (!fresh) {
      errors.push(
        `Cleanup candidate changed during final audit and was preserved: ${candidate.worktree.path}`
      );
      continue;
    }
    const hold = outsideIndexHold(fresh.path);
    if (hold) {
      errors.push(`Kept ${fresh.path}: ${hold}`);
      continue;
    }
    const removal = runGit(
      repositoryPath,
      ["worktree", "remove", candidate.worktree.path],
      true
    );
    if (removal.exitCode !== 0) {
      errors.push(
        `Could not remove proven cleanup worktree ${candidate.worktree.path}: ${removal.stderr.trim() || removal.stdout.trim()}`
      );
      continue;
    }
    const {
      repository: { primaryCheckout },
    } = captureInventory(repositoryPath);
    const branchDeleted = deleteContainedBranch(
      primaryCheckout,
      candidate.worktree.branch,
      candidate.worktree.headSha,
      targetRef,
      errors
    );
    removed.push({
      branch: candidate.worktree.branch,
      branchDeleted,
      changeDigest: candidate.worktree.changeDigest,
      containment: candidate.containment,
      headSha: candidate.worktree.headSha,
      path: candidate.worktree.path,
    });
  }
  return removed;
};

const pruneStaleWorktreeMetadata = (
  repositoryPath: string,
  prunable: WorktreeInventory[],
  errors: string[]
): string[] => {
  if (prunable.length === 0) {
    return [];
  }
  const plannedPaths = prunable
    .map((worktree) => worktree.path)
    .sort((left, right) => left.localeCompare(right));
  const freshPaths = captureInventory(repositoryPath)
    .worktrees.filter((worktree) => worktree.prunable)
    .map((worktree) => worktree.path)
    .sort((left, right) => left.localeCompare(right));
  if (
    plannedPaths.length !== freshPaths.length ||
    plannedPaths.some((path, index) => path !== freshPaths[index])
  ) {
    errors.push(
      "Prunable worktree metadata changed after cleanup intent was recorded; no metadata was pruned. Re-run cleanup to record a fresh exact plan."
    );
    return [];
  }
  const result = runGit(
    repositoryPath,
    ["worktree", "prune", "--expire", "now"],
    true
  );
  if (result.exitCode !== 0) {
    errors.push(
      `Could not prune stale worktree metadata: ${result.stderr.trim() || result.stdout.trim()}`
    );
    return [];
  }
  const remaining = new Set(
    captureInventory(repositoryPath).worktrees.map((worktree) => worktree.path)
  );
  const pruned: string[] = [];
  for (const worktree of prunable) {
    if (remaining.has(worktree.path)) {
      errors.push(
        `Stale worktree metadata remained after pruning: ${worktree.path}`
      );
      continue;
    }
    pruned.push(worktree.path);
  }
  return pruned.sort((left, right) => left.localeCompare(right));
};

// Releases absent claims except on held checkouts. An unreadable held-unit
// record releases nothing and reports why.
const releaseAbsentHeldAwareClaims = (
  commonGitDirectory: string,
  inventory: RepositoryInventory,
  agentId: string,
  errors: string[]
): WorktreeClaim[] => {
  let heldPaths: Set<string>;
  try {
    heldPaths = recordedHeldSourcePaths(commonGitDirectory);
  } catch (error) {
    errors.push(
      `No absent worktree claim was released: the held-unit records could not be read (${error instanceof Error ? error.message : String(error)}).`
    );
    return [];
  }
  return releaseAbsentWorktreeClaimsUnderLock(
    commonGitDirectory,
    inventory,
    agentId,
    new Set(),
    heldPaths
  );
};

/**
 * Audited standalone cleanup for repositories with no loop record at all.
 * Removes only worktrees that are proven safe right now: unclaimed, clean,
 * and fully contained in the refreshed target by exact ancestry or complete
 * per-commit patch equivalence, plus stale metadata whose directory no longer
 * exists. Everything else is preserved and named with the exact next command.
 * The whole pass is recorded as an append-only receipt.
 */
export const standaloneWorktreeCleanup = (
  options: WorktreeCleanupOptions
): WorktreeCleanupResult => {
  const agentId = requiredText(options.agentId, "agent ID");
  const approvedBy = requiredText(options.approvedBy, "approver");
  const reason = requiredText(options.reason, "cleanup reason");
  const lineageReceipt = parsedLineageReceipt(options.lineageReceipt);
  const identities = lineageIdentities(
    lineageReceipt,
    agentId,
    options,
    "worktree cleanup with --lineage-receipt"
  );
  return withReviewedRemovalEnvironment(lineageReceipt, () => {
    assertNoLoopLease(options.repositoryPath);
    const opening = locateRepository(options.repositoryPath);
    const { commonGitDirectory } = opening.repository;
    return withCleanupLocks(
      commonGitDirectory,
      "standalone worktree cleanup",
      () => {
        assertNoLoopLease(options.repositoryPath);
        const inventory = captureInventory(options.repositoryPath);
        const { targetRef, targetRevision } = resolveCleanupTarget(
          inventory,
          options.targetRef
        );
        const errors: string[] = [];
        const notes: string[] = [];
        const lineage = verifiedLineage({
          agentId,
          approvedBy,
          identities,
          inventory,
          leaseBranches: new Set(),
          leasePaths: new Map(),
          maxArchiveBytes: options.maxArchiveBytes,
          now: options.now,
          receipt: lineageReceipt,
          targetRef,
          targetRevision,
        });
        const classification = classifyCleanupCandidates(
          inventory,
          targetRevision,
          targetRef,
          new Map(),
          lineage?.worktree.path ?? null
        );
        const cleanupId = `cleanup-${randomUUID()}`;
        const plannedRemovals = classification.removable
          .map((candidate) => ({
            branch: candidate.worktree.branch,
            changeDigest: candidate.worktree.changeDigest,
            containment: candidate.containment,
            headSha: candidate.worktree.headSha,
            path: candidate.worktree.path,
          }))
          .sort((left, right) => left.path.localeCompare(right.path));
        const plannedPrunePaths = classification.prunable
          .map((worktree) => worktree.path)
          .sort((left, right) => left.localeCompare(right));
        const preserved = classification.preserved.sort((left, right) =>
          left.path.localeCompare(right.path)
        );
        const intent = validateSchema<WorktreeCleanupReceipt>(
          "worktree-cleanup",
          {
            agentId,
            approvedBy,
            cleanupId,
            errors: [],
            phase: "intent",
            plannedPrunePaths,
            plannedRemovals,
            preserved,
            prunedPaths: [],
            reason,
            recordedAt: new Date().toISOString(),
            removed: [],
            schemaVersion: 2,
            targetRef,
            targetRevision,
          } satisfies WorktreeCleanupReceipt
        );
        const reviewedReplacement = removeLineageFirst(
          lineage,
          {
            approvedBy,
            cleanupId,
            command: "worktree-cleanup",
            commonGitDirectory,
            controllerAgentId: agentId,
            reason,
          },
          errors
        );
        appendWorktreeCleanup(commonGitDirectory, intent);
        const removed = removeProvenWorktrees(
          options.repositoryPath,
          targetRef,
          classification.removable,
          errors
        );
        const prunedPaths = pruneStaleWorktreeMetadata(
          options.repositoryPath,
          classification.prunable,
          errors
        );
        // Parent folders stay; the removals above may have emptied managed ones.
        notes.push(
          ...emptyManagedWorktreeFolderNotes(
            inventory.repository.primaryCheckout
          )
        );
        // A claim whose checkout is gone (removed above, pruned above, or already
        // absent) protects nothing; release it so it stops demanding a takeover.
        // A held unit's checkout is the exception: its claim keeps protecting
        // the held work after the run closed, as finalization keeps it.
        const releasedClaims = releaseAbsentHeldAwareClaims(
          commonGitDirectory,
          captureInventory(options.repositoryPath),
          agentId,
          errors
        )
          .map((claim) => ({
            claimId: claim.claimId,
            path: claim.path,
            releaseReason: "worktree-absent" as const,
          }))
          .sort((left, right) => left.path.localeCompare(right.path));
        const archivePruning = pruneArchivesAtCleanup(
          inventory,
          "worktree-cleanup",
          false,
          options.now,
          notes,
          reviewedReplacement?.archive.archiveId
            ? [reviewedReplacement.archive.archiveId]
            : []
        );
        const receipt = validateSchema<WorktreeCleanupReceipt>(
          "worktree-cleanup",
          {
            agentId,
            approvedBy,
            cleanupId,
            errors,
            phase: "completed",
            plannedPrunePaths,
            plannedRemovals,
            preserved,
            prunedPaths,
            reason,
            recordedAt: new Date().toISOString(),
            releasedClaims,
            removed: removed.sort((left, right) =>
              left.path.localeCompare(right.path)
            ),
            schemaVersion: 2,
            targetRef,
            targetRevision,
          } satisfies WorktreeCleanupReceipt
        );
        appendWorktreeCleanup(commonGitDirectory, receipt);
        return { ...receipt, archivePruning, notes, reviewedReplacement };
      }
    );
  });
};

export interface PruneOptions extends LineageIdentityOptions {
  /** The controller's agent ID; required with a lineage receipt. */
  agentId?: string | undefined;
  approvedBy?: string | undefined;
  dryRun: boolean;
  /** A reviewed replacement lineage receipt document, unvalidated. */
  lineageReceipt?: unknown;
  /** The per-archive size cap for a reviewed removal; the module default when absent. */
  maxArchiveBytes?: number | undefined;
  /** The clock the receipt's approval freshness is judged by. */
  now?: Date | undefined;
  reason?: string | undefined;
  repositoryPath: string;
  targetRef?: string | undefined;
}

export interface PruneLeaseProtection {
  liveness: LeaseLiveness;
  ownerAgentId: string;
  protectedBranches: string[];
  protectedPaths: string[];
  runId: string;
  scope: "everything-registered" | "preserved-and-retained";
}

export interface PrunePlannedRemoval {
  branch: string | null;
  containment: LocalRemovalMethod;
  headSha: string;
  path: string;
}

export type PruneRemoval = Omit<WorktreeCleanupRemoval, "containment"> & {
  containment: LocalRemovalMethod;
};

export interface PruneReport {
  approvedBy: string | null;
  /**
   * Expired worktree archives pruned (or, in a dry run, planned), or null
   * when pruning could not run (the reason is in `notes`).
   */
  archivePruning: ArchivePruneResult | null;
  dryRun: boolean;
  errors: string[];
  lease: PruneLeaseProtection | null;
  notes: string[];
  plannedBranchRemovals: ContainedBranchRemoval[];
  plannedPrunePaths: string[];
  plannedRemovals: PrunePlannedRemoval[];
  preserved: WorktreeCleanupPreserved[];
  preservedBranches: ContainedBranchPreservation[];
  prunedPaths: string[];
  reason: string | null;
  removed: PruneRemoval[];
  removedBranches: ContainedBranchRemoval[];
  /** The checkout a `--lineage-receipt` plans or removed, else null. */
  reviewedReplacement: ReplacementLineageOutcome | null;
  targetRef: string;
  targetRevision: string;
}

const leaseProtectionFor = (
  inventory: RepositoryInventory
): {
  branches: Set<string>;
  paths: Map<string, string>;
  protection: PruneLeaseProtection | null;
} => {
  const lease = readLoopLease(inventory.repository.root);
  if (!lease) {
    return { branches: new Set(), paths: new Map(), protection: null };
  }
  const liveness = leaseLiveness(lease);
  const branches = new Set(
    (lease.openingBranches ?? []).map((branch) => branch.name)
  );
  const paths = new Map<string, string>();
  for (const worktree of lease.worktrees) {
    paths.set(
      worktree.path,
      `Loop ${lease.runId} registers this checkout; defer cleanup to its controller or wait until the run closes. A stale heartbeat does not authorize removal.`
    );
    if (worktree.branch) {
      branches.add(worktree.branch);
    }
  }
  for (const preparation of lease.preparations) {
    branches.add(preparation.branch);
    paths.set(
      preparation.path,
      `Loop ${lease.runId} prepared this checkout; cleanup waits until its controller finishes or the run is explicitly recovered.`
    );
  }
  for (const worktree of inventory.worktrees) {
    if (
      worktree.branch &&
      branches.has(worktree.branch) &&
      !paths.has(worktree.path)
    ) {
      paths.set(
        worktree.path,
        `Loop ${lease.runId} protects branch ${worktree.branch}; its attached checkout and metadata remain protected until the run closes or is explicitly recovered.`
      );
    }
  }
  return {
    branches,
    paths,
    protection: {
      liveness,
      ownerAgentId: lease.ownerAgentId,
      protectedBranches: [...branches].sort((left, right) =>
        left.localeCompare(right)
      ),
      protectedPaths: [...paths.keys()].sort((left, right) =>
        left.localeCompare(right)
      ),
      runId: lease.runId,
      scope: "everything-registered",
    },
  };
};

const prunableBranchCandidates = (
  inventory: RepositoryInventory,
  targetRef: string,
  protectedBranches: ReadonlySet<string>
): {
  candidates: Array<{ name: string; sha: string }>;
  protectedByLease: ContainedBranchPreservation[];
} => {
  const targetBranch = localBranchForTargetRef(
    inventory.repository.primaryCheckout,
    targetRef
  );
  const candidates: Array<{ name: string; sha: string }> = [];
  const protectedByLease: ContainedBranchPreservation[] = [];
  for (const branch of inventory.branches) {
    if (branch.name === targetBranch || branch.name === targetRef) {
      continue;
    }
    if (branch.worktreePath !== null) {
      continue;
    }
    if (protectedBranches.has(branch.name)) {
      protectedByLease.push({
        branch: branch.name,
        reason:
          "An active loop lease registers this branch; prune leaves the lease manifest alone.",
      });
      continue;
    }
    candidates.push({ name: branch.name, sha: branch.sha });
  }
  return { candidates, protectedByLease };
};

const sortedByPath = <T extends { path: string }>(items: T[]): T[] =>
  [...items].sort((left, right) => left.path.localeCompare(right.path));

const sortedByBranch = <T extends { branch: string }>(items: T[]): T[] =>
  [...items].sort((left, right) => left.branch.localeCompare(right.branch));

/**
 * Prune proven-obsolete local state without a lease of its own.
 *
 * This runs the same proven-safe audit finalization runs, so an agent that
 * merged its work and stopped without finalizing can still clean up: unchanged
 * clean checkouts the refreshed target already contains, stale worktree
 * metadata whose directory is gone, and local branches whose unique commits
 * the target contains by ancestry or complete per-commit patch equivalence.
 *
 * Nothing else is touched. The primary checkout, the target branch, any dirty
 * or claimed checkout, and everything registered by any open lease are all
 * preserved and named with the reason. Lease state, claims, and durable
 * receipts are never modified.
 */
interface PruneRun {
  approvedBy: string | null;
  identities: LineageIdentities | null;
  lineageAgentId: string | null;
  lineageReceipt: ReplacementLineageReceipt | null;
  options: PruneOptions;
  reason: string | null;
}

// The prune pass itself, under the cleanup locks.
const pruneUnderLocks = (
  run: PruneRun,
  commonGitDirectory: string
): PruneReport => {
  const {
    approvedBy,
    identities,
    lineageAgentId,
    lineageReceipt,
    options,
    reason,
  } = run;
  const inventory = captureInventory(options.repositoryPath);
  const { targetRef, targetRevision } = resolveCleanupTarget(
    inventory,
    options.targetRef
  );
  const lease = leaseProtectionFor(inventory);
  const errors: string[] = [];
  const notes: string[] = [];
  if (lease.protection) {
    notes.push(
      `Loop ${lease.protection.runId} is ${lease.protection.liveness.state}; cleanup of its registered work is deferred to its controller. Only unrelated state is eligible. A stale or relinquished run keeps its protections until it closes or is explicitly recovered.`
    );
  }
  notes.push(
    "Prune never edits lease state, worktree claims, or recorded receipts."
  );
  const lineage = verifiedLineage({
    agentId: lineageAgentId ?? "",
    approvedBy: approvedBy ?? "",
    identities,
    inventory,
    leaseBranches: lease.branches,
    leasePaths: lease.paths,
    maxArchiveBytes: options.maxArchiveBytes,
    now: options.now,
    receipt: lineageReceipt,
    targetRef,
    targetRevision,
  });
  const classification = classifyCleanupCandidates(
    inventory,
    targetRevision,
    targetRef,
    lease.paths,
    lineage?.worktree.path ?? null
  );
  const branchPlan = prunableBranchCandidates(
    inventory,
    targetRef,
    lease.branches
  );
  const plannedBranches = deleteTargetContainedBranches({
    branches: branchPlan.candidates,
    dryRun: true,
    repositoryPath: inventory.repository.primaryCheckout,
    targetRevision,
  });
  const plannedRemovals: PrunePlannedRemoval[] = sortedByPath([
    ...classification.removable.map((candidate) => ({
      branch: candidate.worktree.branch,
      containment: candidate.containment,
      headSha: candidate.worktree.headSha,
      path: candidate.worktree.path,
    })),
    ...(lineage
      ? [
          {
            branch: lineage.worktree.branch,
            containment: REVIEWED_REPLACEMENT_METHOD,
            headSha: lineage.worktree.headSha,
            path: lineage.worktree.path,
          },
        ]
      : []),
  ]);
  const plannedPrunePaths = classification.prunable
    .map((worktree) => worktree.path)
    .sort((left, right) => left.localeCompare(right));
  const plannedBranchRemovals = sortedByBranch(plannedBranches.removed);
  const report: PruneReport = {
    approvedBy,
    archivePruning: null,
    dryRun: options.dryRun,
    errors,
    lease: lease.protection,
    notes,
    plannedBranchRemovals,
    plannedPrunePaths,
    plannedRemovals,
    preserved: sortedByPath(classification.preserved),
    preservedBranches: sortedByBranch([
      ...branchPlan.protectedByLease,
      ...plannedBranches.preserved,
    ]),
    prunedPaths: [],
    reason,
    removed: [],
    removedBranches: [],
    reviewedReplacement: lineage ? plannedReplacementLineage(lineage) : null,
    targetRef,
    targetRevision,
  };
  if (options.dryRun) {
    report.archivePruning = pruneArchivesAtCleanup(
      inventory,
      "prune",
      true,
      options.now,
      notes
    );
    return report;
  }
  const outcome = removeLineageFirst(
    lineage,
    {
      approvedBy: approvedBy ?? "",
      cleanupId: null,
      command: "prune",
      commonGitDirectory,
      controllerAgentId: lineageAgentId ?? "",
      reason: reason ?? "",
    },
    errors
  );
  const removed: PruneRemoval[] = removeProvenWorktrees(
    options.repositoryPath,
    targetRef,
    classification.removable,
    errors
  );
  if (lineage && outcome) {
    report.reviewedReplacement = outcome;
    removed.push({
      branch: outcome.branch,
      branchDeleted: outcome.branchDeleted,
      changeDigest: lineage.worktree.changeDigest,
      containment: REVIEWED_REPLACEMENT_METHOD,
      headSha: outcome.headSha,
      path: outcome.path,
    });
  }
  report.removed = sortedByPath(removed);
  report.prunedPaths = pruneStaleWorktreeMetadata(
    options.repositoryPath,
    classification.prunable,
    errors
  );
  notes.push(
    ...emptyManagedWorktreeFolderNotes(inventory.repository.primaryCheckout)
  );
  const refreshed = captureInventory(options.repositoryPath);
  const finalBranches = prunableBranchCandidates(
    refreshed,
    targetRef,
    lease.branches
  );
  const deletion = deleteTargetContainedBranches({
    branches: finalBranches.candidates,
    repositoryPath: refreshed.repository.primaryCheckout,
    targetRevision,
  });
  errors.push(...deletion.errors);
  report.removedBranches = sortedByBranch(deletion.removed);
  report.preservedBranches = sortedByBranch([
    ...finalBranches.protectedByLease,
    ...deletion.preserved,
  ]);
  report.archivePruning = pruneArchivesAtCleanup(
    inventory,
    "prune",
    false,
    options.now,
    notes,
    outcome?.archive.archiveId ? [outcome.archive.archiveId] : []
  );
  return report;
};

export const pruneRepository = (options: PruneOptions): PruneReport => {
  if (!options.dryRun) {
    requiredText(options.approvedBy ?? "", "approver");
    requiredText(options.reason ?? "", "prune reason");
  }
  const approvedBy = options.approvedBy?.trim() || null;
  const reason = options.reason?.trim() || null;
  const lineageReceipt = parsedLineageReceipt(options.lineageReceipt);
  const lineageAgentId = lineageReceipt
    ? requiredText(options.agentId ?? "", "agent ID (with a lineage receipt)")
    : null;
  if (lineageReceipt) {
    requiredText(options.approvedBy ?? "", "approver");
  }
  const identities = lineageIdentities(
    lineageReceipt,
    lineageAgentId,
    options,
    "prune with --lineage-receipt"
  );
  const run: PruneRun = {
    approvedBy,
    identities,
    lineageAgentId,
    lineageReceipt,
    options,
    reason,
  };
  return withReviewedRemovalEnvironment(lineageReceipt, () => {
    const { commonGitDirectory } = locateRepository(
      options.repositoryPath
    ).repository;
    return withCleanupLocks(commonGitDirectory, "prune", () =>
      pruneUnderLocks(run, commonGitDirectory)
    );
  });
};

export interface RestoreArchivedWorktreeOptions {
  archiveId: string;
  /** Copy the archive into this folder instead of restoring the checkout. */
  extractTo?: string | undefined;
  repositoryPath: string;
}

/**
 * Restores an archived checkout at its recorded path, or copies the archive
 * into a folder, under the cleanup locks so no prune or removal runs
 * meanwhile. A restore refuses an environment that redirects Git and keeps
 * its own status check from refreshing the restored index.
 */
export const restoreArchivedWorktree = (
  options: RestoreArchivedWorktreeOptions
):
  | { bytes: number; destination: string; extracted: true }
  | (RestoreWorktreeArchiveResult & { extracted: false }) => {
  const opening = locateRepository(options.repositoryPath);
  const { commonGitDirectory } = opening.repository;
  return withCleanupLocks(
    commonGitDirectory,
    "worktree restore-archive",
    () => {
      if (options.extractTo !== undefined) {
        return {
          ...extractWorktreeArchive({
            archiveId: options.archiveId,
            commonGitDirectory,
            destination: options.extractTo,
          }),
          extracted: true as const,
        };
      }
      assertPlainGitEnvironment();
      // The inventory's status runs with optional locks off too, so a
      // refusal below has refreshed no live index.
      return withOptionalLocksOff(() => ({
        ...restoreWorktreeArchive({
          archiveId: options.archiveId,
          commonGitDirectory,
          primaryCheckout: captureInventory(options.repositoryPath).repository
            .primaryCheckout,
        }),
        extracted: false as const,
      }));
    }
  );
};

export interface ManualArchivePruneOptions {
  approvedBy: string;
  archiveId?: string | undefined;
  dryRun: boolean;
  now?: Date | undefined;
  olderThanDays?: number | undefined;
  reason: string;
  repositoryPath: string;
}

/** The optional manual prune, by archive ID or by age, under the coordination lock. */
export const pruneArchivedWorktrees = (
  options: ManualArchivePruneOptions
): ArchivePruneResult => {
  const approvedBy = requiredText(options.approvedBy, "approver");
  const reason = requiredText(options.reason, "prune reason");
  const opening = locateRepository(options.repositoryPath);
  const { commonGitDirectory } = opening.repository;
  return withWorktreeCoordinationLock(
    commonGitDirectory,
    "worktree prune-archives",
    () => {
      const inventory = captureInventory(options.repositoryPath);
      const retention = archiveRetentionPolicy(inventory.policy.value);
      return pruneWorktreeArchives({
        command: "prune-archives",
        commonGitDirectory,
        dryRun: options.dryRun,
        manual: {
          approvedBy,
          reason,
          ...(options.archiveId === undefined
            ? {}
            : { archiveId: options.archiveId }),
          ...(options.olderThanDays === undefined
            ? {}
            : { olderThanDays: options.olderThanDays }),
        },
        now: options.now ?? new Date(),
        primaryCheckout: inventory.repository.primaryCheckout,
        retention: {
          days: retention.days,
          maxTotalBytes: retention.maxTotalBytes,
        },
      });
    }
  );
};

/** Every worktree archive of the repository, with its state. */
export const listArchivedWorktrees = (
  repositoryPath: string
): ArchiveListing[] =>
  listWorktreeArchives(
    locateRepository(repositoryPath).repository.commonGitDirectory
  );

export interface WorktreeIndexAdapterNote {
  adapter: string;
  note: string;
  worktreeIdentity: string;
}

export interface WorktreeIndexRefreshResult {
  adapterNotes: WorktreeIndexAdapterNote[];
  notes: string[];
  prunedPaths: string[];
  remainingWorktreePaths: string[];
}

/**
 * Refresh the authoritative Git worktree inventory so editor and desktop
 * surfaces that cache their own worktree view can re-sync. Prunes only
 * metadata for worktree directories that no longer exist; working files,
 * branches, claims, and session or task history are never touched.
 */
export const refreshWorktreeIndex = (
  repositoryPath: string
): WorktreeIndexRefreshResult => {
  const opening = locateRepository(repositoryPath);
  const { commonGitDirectory } = opening.repository;
  return withCleanupLocks(commonGitDirectory, "worktree index refresh", () => {
    const before = captureInventory(repositoryPath);
    const stale = before.worktrees
      .filter((worktree) => worktree.prunable)
      .map((worktree) => worktree.path);
    const lease = leaseProtectionFor(before);
    const deferred = stale.some((path) => lease.paths.has(path));
    if (!deferred) {
      const result = runGit(
        before.repository.primaryCheckout,
        ["worktree", "prune", "--expire", "now"],
        true
      );
      if (result.exitCode !== 0) {
        throw new SimpleChangesError(
          `Could not prune stale worktree metadata: ${result.stderr.trim() || result.stdout.trim()}`,
          EXIT_CODES.inventory,
          { guard: "git-command-failed" }
        );
      }
    }
    const remainingWorktreePaths = captureInventory(repositoryPath)
      .worktrees.map((worktree) => worktree.path)
      .sort((left, right) => left.localeCompare(right));
    const remaining = new Set(remainingWorktreePaths);
    const document =
      readCoordinationDocumentFromCommonDirectory(commonGitDirectory);
    const adapters = [
      ...new Set(
        document.claims
          .filter((claim) => CLEANUP_LIVE_CLAIM_STATES.has(claim.state))
          .map((claim) => claim.owner.adapter)
      ),
    ].sort((left, right) => left.localeCompare(right));
    const adapterNotes = adapters.map((adapter) => {
      const { capabilities } = probeCoordinationAdapter(adapter, null);
      return {
        adapter,
        note:
          capabilities.worktreeIdentity === "native"
            ? "This surface derives worktree identity natively; its live inventory re-reads the pruned Git state on its next sync. Session and task history are audit records and are not touched."
            : "This adapter tracks worktrees by claim only; there is no cached surface index to refresh.",
        worktreeIdentity: capabilities.worktreeIdentity,
      };
    });
    return {
      adapterNotes,
      notes: [
        deferred
          ? `Metadata cleanup is deferred while loop ${lease.protection?.runId} protects a missing checkout. Git prunes registrations together; the controller must reconcile its exact removal before metadata cleanup. The current inventory is still reported.`
          : "Pruning removed metadata only for worktree directories that no longer exist; no working files, branches, or claims were touched.",
      ],
      prunedPaths: stale
        .filter((path) => !remaining.has(path))
        .sort((left, right) => left.localeCompare(right)),
      remainingWorktreePaths,
    };
  });
};
