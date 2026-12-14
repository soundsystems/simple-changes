import { lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  PATCH_EQUIVALENCE_MAX_COMMITS,
  targetContainmentAudit,
  targetContainsRevision,
} from "./cleanup-core.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { remoteAttemptBlockerKind } from "./finalization-next-step.ts";
import { locateRepository } from "./inventory.ts";
import {
  assertControllerActive,
  currentTargetRevision,
  gitLabProjectForTargetRef,
  gitLabRemoteForTargetRef,
  MISSING_OPENING_REMOTE_INVENTORY_BLOCKER,
  MISSING_REMOTE_RECONCILIATION_BLOCKER,
  ownerProcessEvidence,
  REMOTE_BRANCH_ANCESTRY_DIRECTORY,
  REMOTE_BRANCH_EXTERNAL_DELETIONS_DIRECTORY,
  REMOTE_BRANCH_OPEN_TARGETS_DIRECTORY,
  REMOTE_BRANCH_ORPHANED_PROPOSALS_DIRECTORY,
  REMOTE_BRANCH_SUPERSESSION_DIRECTORY,
  REMOTE_RECONCILIATION_MODES,
  readLeaseFromCommonDirectory,
  readReceiptSidecar,
  requiredRunId,
  requiredText,
  requireOwnedLease,
  STATE_DIRECTORY,
  targetBranchForRef,
  targetUsesGitLab,
  withMutationEvidence,
  withStateLock,
  writeLease,
  writeReceiptSidecar,
} from "./loop-lease-core.ts";
import {
  isUnmutatedScopelessRun,
  verificationAgainst,
} from "./loop-lease-verify.ts";
import { runGit } from "./process.ts";
import { redactSecrets } from "./redact.ts";
import {
  type ExternalDeletionPin,
  externalDeletionPinRef,
  listExternalDeletionPins,
  liveExternalDeletionPin,
  remoteBranchHolds,
  retentionMs,
  runPinsRemain,
} from "./remote-branch-prune.ts";
import {
  externalDeletionsForReceipt,
  isBranchlessShape,
  isExternalDeletionShape,
  openProposalTargetsForReceipt,
  orphanedProposalsForReceipt,
  remoteBranchReconciliationDigest,
  remoteInventoryDigest,
  splitRemoteBranchReconciliationInput,
  validateRemoteBranchAncestryRecord,
  validateRemoteBranchReconciliation,
  validateRemoteBranchSupersessionRecord,
} from "./remote-branch-reconciliation.ts";
import {
  buildRemoteInventory,
  carriedRemoteInventoryDecisions,
  type RemoteInventoryBuild,
  RemoteInventoryListingError,
} from "./remote-inventory.ts";
import { RUN_ID_PATTERN } from "./run-id.ts";
import { validateSchema } from "./schema.ts";
import type {
  LoopLease,
  LoopVerification,
  RemoteBranchAncestryProof,
  RemoteBranchAncestryRecord,
  RemoteBranchExternalDeletion,
  RemoteBranchExternalDeletionRecord,
  RemoteBranchOpenProposalTarget,
  RemoteBranchOpenTargetsRecord,
  RemoteBranchOrphanedProposalEntry,
  RemoteBranchOrphanedProposalsRecord,
  RemoteBranchReconciliationEntry,
  RemoteBranchReconciliationReceipt,
  RemoteBranchSupersession,
  RemoteBranchSupersessionRecord,
  RepositoryInventory,
} from "./types.ts";
import {
  readCoordinationDocumentFromCommonDirectory,
  withWorktreeCoordinationLock,
} from "./worktree-coordination.ts";

/**
 * Merged-head ancestry proofs live beside the lease, never inside it: older
 * clients strictly validate the lease, so the embedded receipt keeps the
 * original schema. The sidecar is replaced or removed under the state lock
 * whenever a receipt is recorded, and is kept afterward as audit evidence.
 */
const writeRemoteBranchAncestry = (
  lease: LoopLease,
  receipt: RemoteBranchReconciliationReceipt,
  proofs: RemoteBranchAncestryProof[]
): void =>
  writeReceiptSidecar(
    lease,
    REMOTE_BRANCH_ANCESTRY_DIRECTORY,
    proofs.length === 0
      ? null
      : validateSchema<RemoteBranchAncestryRecord>("remote-branch-ancestry", {
          proofs,
          receiptDigest: remoteBranchReconciliationDigest(receipt),
          runId: lease.runId,
          schemaVersion: 1,
        })
  );

/**
 * Supersession approvals follow the ancestry sidecar's rules: beside the
 * lease, bound to the exact receipt digest, replaced or removed whenever a
 * receipt is recorded, and kept afterward as audit evidence.
 */
const writeRemoteBranchSupersession = (
  lease: LoopLease,
  receipt: RemoteBranchReconciliationReceipt,
  supersessions: RemoteBranchSupersession[]
): void =>
  writeReceiptSidecar(
    lease,
    REMOTE_BRANCH_SUPERSESSION_DIRECTORY,
    supersessions.length === 0
      ? null
      : validateSchema<RemoteBranchSupersessionRecord>(
          "remote-branch-supersession",
          {
            receiptDigest: remoteBranchReconciliationDigest(receipt),
            runId: lease.runId,
            schemaVersion: 1,
            supersessions,
          }
        )
  );

/**
 * Open proposal targets follow the same sidecar rules. They only narrow the
 * cleanup report `loop finalize` writes, so a missing or mismatched record
 * reads as unknown targets, which reports more branches as pending, not fewer.
 */
const writeRemoteBranchOpenTargets = (
  lease: LoopLease,
  receipt: RemoteBranchReconciliationReceipt,
  targets: RemoteBranchOpenProposalTarget[] | null
): void =>
  writeReceiptSidecar(
    lease,
    REMOTE_BRANCH_OPEN_TARGETS_DIRECTORY,
    targets === null
      ? null
      : validateSchema<RemoteBranchOpenTargetsRecord>(
          "remote-branch-open-targets",
          {
            openProposalTargets: targets,
            receiptDigest: remoteBranchReconciliationDigest(receipt),
            runId: lease.runId,
            schemaVersion: 1,
          }
        )
  );

/**
 * Pins the last head of each branch deleted outside the run, when Git has it
 * and no pin of this run already keeps it, at
 * `refs/simple-changes/external/<runId>/<head>/<ms>`, so gc cannot remove
 * the work while the user decides. The pin's time is in its name, so a pin
 * that exists always has a known age and a failed one leaves nothing. A head
 * that is not present locally is reported later, unpinned; it never stops
 * the record.
 */
const pinExternallyDeletedHeads = (
  repositoryPath: string,
  runId: string,
  deletions: readonly RemoteBranchExternalDeletion[]
): void => {
  for (const { branch, lastHeadRevision } of deletions) {
    if (
      liveExternalDeletionPin(repositoryPath, runId, lastHeadRevision) ||
      runGit(
        repositoryPath,
        ["cat-file", "-e", `${lastHeadRevision}^{commit}`],
        true
      ).exitCode !== 0
    ) {
      continue;
    }
    const pinned = runGit(
      repositoryPath,
      [
        "update-ref",
        "-m",
        `simple-changes: pin ${branch}, deleted outside ${runId}`,
        externalDeletionPinRef(runId, lastHeadRevision, Date.now()),
        lastHeadRevision,
      ],
      true
    );
    if (pinned.exitCode !== 0) {
      throw new SimpleChangesError(
        `Could not pin last head ${lastHeadRevision} of ${branch}, which was deleted outside this run: ${pinned.stderr.trim()}. The reconciliation was not recorded; fix the Git error and record the final reconciliation again.`,
        EXIT_CODES.unsafe,
        { guard: "remote-deleted-head-unpinned" }
      );
    }
  }
};

/**
 * Branches deleted outside the run live beside the lease, one immutable file
 * per receipt, named by its digest. A record writes only its own receipt's
 * file and never reads, rewrites, or removes another, so a record that fails
 * or is interrupted before the lease write cannot take evidence away from the
 * receipt the lease already holds.
 */
const writeRemoteBranchExternalDeletions = (
  lease: LoopLease,
  receipt: RemoteBranchReconciliationReceipt,
  deletions: RemoteBranchExternalDeletion[]
): void => {
  if (deletions.length === 0) {
    return;
  }
  const receiptDigest = remoteBranchReconciliationDigest(receipt);
  writeReceiptSidecar(
    lease,
    REMOTE_BRANCH_EXTERNAL_DELETIONS_DIRECTORY,
    validateSchema<RemoteBranchExternalDeletionRecord>(
      "remote-branch-external-deletions",
      { deletions, receiptDigest, runId: lease.runId, schemaVersion: 1 }
    ),
    receiptDigest
  );
};

/**
 * Open merge requests that lost a branch follow the external-deletion
 * record's rules: one immutable file per receipt, named by its digest,
 * written before the lease, never rewritten, and never read for another
 * receipt.
 */
const writeRemoteBranchOrphanedProposals = (
  lease: LoopLease,
  receipt: RemoteBranchReconciliationReceipt,
  entries: RemoteBranchOrphanedProposalEntry[]
): void => {
  if (entries.length === 0) {
    return;
  }
  const receiptDigest = remoteBranchReconciliationDigest(receipt);
  writeReceiptSidecar(
    lease,
    REMOTE_BRANCH_ORPHANED_PROPOSALS_DIRECTORY,
    validateSchema<RemoteBranchOrphanedProposalsRecord>(
      "remote-branch-orphaned-proposals",
      { entries, receiptDigest, runId: lease.runId, schemaVersion: 1 }
    ),
    receiptDigest
  );
};

export interface ExpiredExternalDeletionPins {
  errors: string[];
  removed: string[];
}

/**
 * Removes pins of branches deleted outside earlier runs once their retention
 * has passed. It reads only refs: a ref of exactly the shape this module makes
 * whose value is its own head, from a run other than `currentRunId`, made
 * more than the retention ago by the time in its name. Each removal names the
 * exact old value, so a ref that changed meanwhile is kept.
 */
export const pruneExpiredExternalDeletionPins = (
  repositoryPath: string,
  currentRunId: string,
  now: number = Date.now(),
  retentionDays?: number
): ExpiredExternalDeletionPins => {
  const retention = retentionMs(retentionDays);
  const result: ExpiredExternalDeletionPins = { errors: [], removed: [] };
  let pins: ExternalDeletionPin[];
  try {
    pins = listExternalDeletionPins(repositoryPath);
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error));
    return result;
  }
  for (const pin of pins) {
    if (pin.runId === currentRunId || now - pin.pinnedAtMs < retention) {
      continue;
    }
    const removal = runGit(
      repositoryPath,
      ["update-ref", "-d", pin.ref, pin.head],
      true
    );
    if (removal.exitCode === 0) {
      result.removed.push(pin.ref);
    } else {
      result.errors.push(
        `Could not remove expired pin ${pin.ref}: ${removal.stderr.trim() || `exit ${removal.exitCode}`}`
      );
    }
  }
  return result;
};

/** The open proposal targets recorded with a receipt, or null. */
const openTargetsFor = (
  lease: LoopLease,
  receipt: RemoteBranchReconciliationReceipt
): RemoteBranchOpenProposalTarget[] | null => {
  let stored: unknown = null;
  try {
    stored = readReceiptSidecar(
      lease.commonGitDirectory,
      REMOTE_BRANCH_OPEN_TARGETS_DIRECTORY,
      lease.runId
    );
  } catch {
    return null;
  }
  return openProposalTargetsForReceipt(stored, lease.runId, receipt);
};

/** The open proposal targets recorded with the lease's receipt, or null. */
export const recordedOpenProposalTargets = (
  lease: LoopLease
): RemoteBranchOpenProposalTarget[] | null =>
  lease.remoteBranchReconciliation
    ? openTargetsFor(lease, lease.remoteBranchReconciliation)
    : null;

/**
 * The orphaned-proposal record of the lease's receipt, for the cleanup
 * report: the entries re-joined for this receipt, `"missing"` when no file
 * exists at its digest, or the failure when one exists but does not re-join.
 */
export const recordedOrphanedProposals = (
  lease: LoopLease
): RemoteBranchOrphanedProposalEntry[] | "missing" | { failure: string } => {
  const receipt = lease.remoteBranchReconciliation;
  if (!receipt) {
    return "missing";
  }
  try {
    const stored = readReceiptSidecar(
      lease.commonGitDirectory,
      REMOTE_BRANCH_ORPHANED_PROPOSALS_DIRECTORY,
      lease.runId,
      remoteBranchReconciliationDigest(receipt)
    );
    return stored === null
      ? "missing"
      : orphanedProposalsForReceipt(stored, lease.runId, receipt);
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error) };
  }
};

/**
 * The receipt validator is pure, so an ancestry proof is only a claim until
 * git confirms the initial head is the merged head or its ancestor and the
 * target contains the merged head. A branch whose proposal was open at the
 * opening inventory and merged at that unchanged head needs no sidecar, but
 * git must still find the head in the target, so a squash merge or a merge
 * into another branch fails closed exactly as with a sidecar. Missing objects
 * fail closed.
 */
const assertRemoteBranchAncestry = (
  repositoryPath: string,
  receipt: RemoteBranchReconciliationReceipt,
  proofs: readonly RemoteBranchAncestryProof[]
): void => {
  const proven = new Set(proofs.map((proof) => proof.branch));
  for (const branch of receipt.branches) {
    const openedBeforeMerge =
      branch.disposition === "deleted-merged" &&
      branch.obsoleteProof === "merged-proposal-head" &&
      !proven.has(branch.name) &&
      branch.proposals.some(
        (proposal) =>
          proposal.state === "open" && proposal.observedFinally === false
      );
    if (
      openedBeforeMerge &&
      branch.initialHeadRevision &&
      !targetContainsRevision(
        repositoryPath,
        receipt.targetRevision,
        branch.initialHeadRevision
      )
    ) {
      throw new SimpleChangesError(
        `Merged deletion of ${branch.name} is not verified: its proposal was open at the opening inventory, and merged head ${branch.initialHeadRevision} is not contained in target ${receipt.targetRevision} (for example after a squash merge or a merge into another branch). Report the branch, head, and proposal to the user; this receipt cannot be recorded.`,
        EXIT_CODES.unsafe,
        { guard: "merged-deletion-unverified" }
      );
    }
  }
  for (const proof of proofs) {
    const reportable = `Report branch ${proof.branch}, initial head ${proof.initialHeadRevision}, and proposal ${proof.proposalObjectId} to the user; this receipt cannot be recorded.`;
    if (
      !targetContainsRevision(
        repositoryPath,
        proof.mergedHeadRevision,
        proof.initialHeadRevision
      )
    ) {
      throw new SimpleChangesError(
        `Merged-head ancestry proof for ${proof.branch} is not verified: initial head ${proof.initialHeadRevision} is not the merged head ${proof.mergedHeadRevision} or a local ancestor of it (rewritten, force-pushed, or GitLab-rebased history, or missing objects). ${reportable}`,
        EXIT_CODES.unsafe,
        { guard: "merged-ancestry-unverified" }
      );
    }
    if (
      !targetContainsRevision(
        repositoryPath,
        receipt.targetRevision,
        proof.mergedHeadRevision
      )
    ) {
      throw new SimpleChangesError(
        `Merged-head ancestry proof for ${proof.branch} is not verified: merged head ${proof.mergedHeadRevision} is not contained in target ${receipt.targetRevision} (for example after a squash merge). ${reportable}`,
        EXIT_CODES.unsafe,
        { guard: "merged-ancestry-unverified" }
      );
    }
  }
};

// Lets a test fail a record after its sidecars are written and before the
// lease is, as an interrupted or failed lease write would.
const failBeforeReconciliationLeaseWriteForTest = (): void => {
  if (
    process.env.NODE_ENV === "test" &&
    process.env.SIMPLE_CHANGES_TEST_FAIL_BEFORE_RECONCILIATION_LEASE_WRITE ===
      "1"
  ) {
    throw new SimpleChangesError(
      "Test failure before the reconciliation lease write.",
      EXIT_CODES.unsafe,
      { guard: "test-injected-failure" }
    );
  }
};

const SUPERSEDED_HEAD_REF_PREFIX = "refs/simple-changes/superseded/";

const supersededHeadRef = (runId: string, head: string): string =>
  `${SUPERSEDED_HEAD_REF_PREFIX}${requiredRunId(runId)}/${head}`;

/**
 * A supersession approval is a user's judgment, but its facts are Git's: the
 * deleted head must still exist locally (so the work stays auditable and
 * restorable) and lie outside the target (otherwise target-contains-head is
 * the proof to record), and every replacement must be in the target without
 * being an ancestor of the deleted head, so the shared fork point can never be
 * named as the replacement. That last check is negative, so a shallow clone,
 * whose boundary commits hide their parents, or a head with no history shared
 * with the target would pass it falsely; both fail closed. Missing objects fail
 * closed.
 *
 * Whether the approval is unnecessary is a tidiness check, not a safety one.
 * Where the receipt is recorded it uses the same containment audit as
 * target-contains-head, so the two can never disagree; at loop end it stays the
 * cheap exact-ancestry check older clients recorded against, so a run recorded
 * by 0.22.3 still ends.
 */
const assertRemoteBranchSupersession = (
  repositoryPath: string,
  receipt: RemoteBranchReconciliationReceipt,
  supersessions: readonly RemoteBranchSupersession[],
  check:
    | { phase: "record"; targetPatchIdCache: Map<string, Map<string, string>> }
    | { phase: "loop-end" }
): void => {
  if (
    supersessions.length > 0 &&
    runGit(
      repositoryPath,
      ["rev-parse", "--is-shallow-repository"],
      true
    ).stdout.trim() !== "false"
  ) {
    throw new SimpleChangesError(
      "Supersession cannot be verified in a shallow clone: Git cannot prove a replacement came after the branch forked when commit parents are missing. Run `git fetch --unshallow` (and fetch the deleted head at full depth), then record the final reconciliation again.",
      EXIT_CODES.unsafe,
      { guard: "shallow-clone-unverifiable" }
    );
  }
  for (const supersession of supersessions) {
    const head = supersession.initialHeadRevision;
    const reportable = `Report branch ${supersession.branch} and deleted head ${head} to the user; this receipt cannot be recorded.`;
    if (
      runGit(repositoryPath, ["cat-file", "-e", `${head}^{commit}`], true)
        .exitCode !== 0
    ) {
      throw new SimpleChangesError(
        `Supersession of ${supersession.branch} is not verified: deleted head ${head} is not present locally. Fetch it first at full depth; a merge request's refs/merge-requests/<iid>/head is only a route, so use it only when the fetched commit is exactly that head. ${reportable}`,
        EXIT_CODES.unsafe,
        { guard: "supersession-unverified" }
      );
    }
    if (
      runGit(
        repositoryPath,
        [
          "merge-base",
          `${head}^{commit}`,
          `${receipt.targetRevision}^{commit}`,
        ],
        true
      ).exitCode !== 0
    ) {
      throw new SimpleChangesError(
        `Supersession of ${supersession.branch} is not verified: deleted head ${head} shares no history with target ${receipt.targetRevision}. ${reportable}`,
        EXIT_CODES.unsafe,
        { guard: "supersession-unverified" }
      );
    }
    const containment =
      check.phase === "record"
        ? targetContainmentAudit(
            repositoryPath,
            receipt.targetRevision,
            head,
            check.targetPatchIdCache
          ).method
        : targetContainsRevision(
            repositoryPath,
            receipt.targetRevision,
            head
          ) && "target-contained";
    if (containment) {
      throw new SimpleChangesError(
        `Supersession of ${supersession.branch} is unnecessary: target ${receipt.targetRevision} already contains deleted head ${head} (${containment}), so record target-contains-head proof instead.`,
        EXIT_CODES.validation,
        { guard: "supersession-unnecessary" }
      );
    }
    for (const replacement of supersession.replacementRevisions) {
      if (
        !targetContainsRevision(
          repositoryPath,
          receipt.targetRevision,
          replacement
        )
      ) {
        throw new SimpleChangesError(
          `Supersession of ${supersession.branch} is not verified: replacement ${replacement} is not contained in target ${receipt.targetRevision} (or is missing locally). ${reportable}`,
          EXIT_CODES.unsafe,
          { guard: "supersession-unverified" }
        );
      }
      if (targetContainsRevision(repositoryPath, head, replacement)) {
        throw new SimpleChangesError(
          `Supersession of ${supersession.branch} is not verified: replacement ${replacement} is already an ancestor of deleted head ${head}, so it cannot be the work that replaced it. ${reportable}`,
          EXIT_CODES.unsafe,
          { guard: "supersession-unverified" }
        );
      }
    }
  }
};

/**
 * `target-contains-head` is the one audited deletion proof Git can check
 * locally: the deleted head must be present and the target must contain it by
 * exact ancestry or by full per-commit patch equivalence (`git patch-id
 * --stable`, which ignores whitespace, as `git cherry` does), the containment
 * proof every local cleanup path shares. Both are positive checks, so a shallow
 * clone fails closed; the refusal then names the shallow clone rather than
 * suggesting lost work. It is checked where the receipt is recorded and not
 * again at loop end: loop end already binds the receipt to the current target
 * revision, so re-running the audit there would only repeat this answer for
 * receipts recorded by this client, while receipts recorded by older clients
 * never had this check and could strand a run that already deleted the branch.
 * `provider-diff-empty` is provider evidence that Git cannot reproduce locally.
 */
const assertTargetContainsDeletedHeads = (
  repositoryPath: string,
  receipt: RemoteBranchReconciliationReceipt,
  targetPatchIdCache: Map<string, Map<string, string>>
): void => {
  const nextStep =
    "If the branch is already gone and the user judges its work shipped another way, record their supersession approval instead; otherwise report the branch and head to the user.";
  for (const branch of receipt.branches) {
    if (
      branch.disposition !== "deleted-proven-obsolete" ||
      branch.obsoleteProof !== "target-contains-head"
    ) {
      continue;
    }
    const head = branch.initialHeadRevision;
    const reportable = `Report branch ${branch.name} and deleted head ${head} to the user; this receipt cannot be recorded.`;
    if (
      !head ||
      runGit(repositoryPath, ["cat-file", "-e", `${head}^{commit}`], true)
        .exitCode !== 0
    ) {
      throw new SimpleChangesError(
        `target-contains-head proof for ${branch.name} is not verified: deleted head ${head} is not present locally. Fetch it first at full depth; a merge request's refs/merge-requests/<iid>/head is only a route, so use it only when the fetched commit is exactly that head, and if no clone or merge request still has it, stop and report the branch to the user. ${reportable}`,
        EXIT_CODES.unsafe,
        { guard: "target-contains-head-unverified" }
      );
    }
    const audit = targetContainmentAudit(
      repositoryPath,
      receipt.targetRevision,
      head,
      targetPatchIdCache
    );
    if (audit.method !== null) {
      continue;
    }
    if (
      runGit(
        repositoryPath,
        ["rev-parse", "--is-shallow-repository"],
        true
      ).stdout.trim() !== "false"
    ) {
      throw new SimpleChangesError(
        `target-contains-head proof for ${branch.name} cannot be verified in a shallow clone: missing history hides whether target ${receipt.targetRevision} contains deleted head ${head}. Run \`git fetch --unshallow\`, then record the final reconciliation again.`,
        EXIT_CODES.unsafe,
        { guard: "shallow-clone-unverifiable" }
      );
    }
    throw new SimpleChangesError(
      audit.exceededMaxCommits
        ? `target-contains-head proof for ${branch.name} is not verified: deleted head ${head} is not in target ${receipt.targetRevision} and has more than ${PATCH_EQUIVALENCE_MAX_COMMITS} unique commits, too many to prove by patch equivalence. ${nextStep} ${reportable}`
        : `target-contains-head proof for ${branch.name} is not verified: target ${receipt.targetRevision} neither contains deleted head ${head} nor has a patch-equivalent commit for each of its unique commits (merge and empty commits never match). ${nextStep} ${reportable}`,
      EXIT_CODES.unsafe,
      { guard: "target-contains-head-unverified" }
    );
  }
};

/**
 * A deleted head is otherwise an unreachable object that gc may remove, which
 * would leave the run unable to end and the work unrecoverable. Pin each
 * approved head under `refs/simple-changes/superseded/<runId>/<head>`; the pin
 * is kept afterward so the user can restore the branch from it.
 */
const pinSupersededHeads = (
  repositoryPath: string,
  runId: string,
  supersessions: readonly RemoteBranchSupersession[]
): void => {
  for (const { branch, initialHeadRevision } of supersessions) {
    const pinned = runGit(
      repositoryPath,
      [
        "update-ref",
        "-m",
        `simple-changes: pin superseded ${branch}`,
        supersededHeadRef(runId, initialHeadRevision),
        initialHeadRevision,
      ],
      true
    );
    if (pinned.exitCode !== 0) {
      throw new SimpleChangesError(
        `Could not pin superseded head ${initialHeadRevision} of ${branch}: ${pinned.stderr.trim()}`,
        EXIT_CODES.unsafe,
        { guard: "remote-deleted-head-unpinned" }
      );
    }
  }
};

const isSupersededShape = (
  branch: RemoteBranchReconciliationReceipt["branches"][number]
): boolean =>
  branch.disposition === "deleted-proven-obsolete" &&
  branch.obsoleteProof === null;

/** A deleted-merged branch the exact merged-proposal-head rule cannot prove. */
const needsAncestryShape = (
  branch: RemoteBranchReconciliationReceipt["branches"][number]
): boolean =>
  branch.disposition === "deleted-merged" &&
  // Judged from the final snapshot, as merged deletion itself is.
  (branch.proposals.some(
    (proposal) =>
      proposal.state === "open" && proposal.observedFinally !== false
  ) ||
    !branch.proposals.some(
      (proposal) =>
        proposal.state === "merged" &&
        proposal.observedFinally !== false &&
        proposal.headRevision === branch.initialHeadRevision
    ));

/** A recorded receipt's evidence, re-joined from its sidecars. */
interface RecordedEvidence {
  ancestryProofs: RemoteBranchAncestryProof[];
  externalDeletions: RemoteBranchExternalDeletion[];
  openProposalTargets: RemoteBranchOpenProposalTarget[] | null;
  orphanedProposals: RemoteBranchOrphanedProposalEntry[];
  supersessions: RemoteBranchSupersession[];
}

/**
 * Re-joins the recorded receipt with its sidecars and validates it. When it
 * fails and a sidecar its entries need is missing, the error says so. The
 * orphaned-proposal record is read strictly, by digest; the open targets
 * leniently, as before.
 */
const validateRecordedRemoteBranchReconciliation = (
  lease: LoopLease,
  receipt: RemoteBranchReconciliationReceipt
): RecordedEvidence => {
  const read = (directory: Parameters<typeof readReceiptSidecar>[1]) =>
    readReceiptSidecar(lease.commonGitDirectory, directory, lease.runId);
  const digest = remoteBranchReconciliationDigest(receipt);
  const storedAncestry = read(REMOTE_BRANCH_ANCESTRY_DIRECTORY);
  const storedSupersession = read(REMOTE_BRANCH_SUPERSESSION_DIRECTORY);
  const storedExternal = readReceiptSidecar(
    lease.commonGitDirectory,
    REMOTE_BRANCH_EXTERNAL_DELETIONS_DIRECTORY,
    lease.runId,
    digest
  );
  const storedOrphaned = readReceiptSidecar(
    lease.commonGitDirectory,
    REMOTE_BRANCH_ORPHANED_PROPOSALS_DIRECTORY,
    lease.runId,
    digest
  );
  const evidence: RecordedEvidence = {
    ancestryProofs:
      storedAncestry === null
        ? []
        : validateRemoteBranchAncestryRecord(
            storedAncestry,
            lease.runId,
            receipt
          ),
    externalDeletions:
      storedExternal === null
        ? []
        : externalDeletionsForReceipt(storedExternal, lease.runId, receipt),
    openProposalTargets: openTargetsFor(lease, receipt),
    orphanedProposals:
      storedOrphaned === null
        ? []
        : orphanedProposalsForReceipt(storedOrphaned, lease.runId, receipt),
    supersessions:
      storedSupersession === null
        ? []
        : validateRemoteBranchSupersessionRecord(
            storedSupersession,
            lease.runId,
            receipt
          ),
  };
  try {
    validateRemoteBranchReconciliation(
      receipt,
      evidence.ancestryProofs,
      evidence.supersessions,
      evidence.externalDeletions,
      {
        openProposalTargets: evidence.openProposalTargets,
        orphanedProposals: evidence.orphanedProposals,
      }
    );
  } catch (error) {
    const needs = (
      stored: unknown,
      shape: (branch: RemoteBranchReconciliationEntry) => boolean,
      kind: string
    ) => (stored === null && receipt.branches.some(shape) ? [kind] : []);
    const missing = [
      ...needs(
        storedAncestry,
        needsAncestryShape,
        "merged-head ancestry proof"
      ),
      ...needs(
        storedSupersession,
        (branch) =>
          isSupersededShape(branch) && !isExternalDeletionShape(branch),
        "supersession approval"
      ),
      ...needs(
        evidence.externalDeletions.length === 0 ? null : storedExternal,
        isExternalDeletionShape,
        "external deletion record"
      ),
      ...needs(
        storedOrphaned,
        (branch) =>
          isBranchlessShape(branch) ||
          (isExternalDeletionShape(branch) &&
            branch.proposals.some(
              (proposal) =>
                proposal.state === "open" && proposal.observedFinally !== false
            )),
        "orphaned proposal record"
      ),
    ];
    if (missing.length > 0 && error instanceof SimpleChangesError) {
      throw SimpleChangesError.wrapping(
        `${error.message} No ${missing.join(" or ")} sidecar exists for ${lease.runId}; if one was recorded it is missing, so record the final reconciliation again.`,
        error,
        "remote-reconciliation-stale"
      );
    }
    throw error;
  }
  return evidence;
};

/**
 * The stable start of the blocker line for a recorded receipt that no
 * longer validates with its records.
 */
export const INVALID_REMOTE_RECONCILIATION_BLOCKER =
  "Cannot end the loop with a remote-branch reconciliation receipt that no longer validates:";

const STALE_REMOTE_RECONCILIATION_BLOCKER =
  "Cannot end the loop with a stale or mismatched remote-branch reconciliation receipt; refresh every GitLab branch and record the final accounted inventory again.";

const assertCurrentRemoteBranchReconciliation = (
  lease: LoopLease,
  inventory: RepositoryInventory
): void => {
  if (targetUsesGitLab(inventory) && !lease.openingRemoteInventory) {
    throw new SimpleChangesError(
      MISSING_OPENING_REMOTE_INVENTORY_BLOCKER,
      EXIT_CODES.unsafe,
      { guard: "legacy-remote-inventory" }
    );
  }
  if (
    !(
      REMOTE_RECONCILIATION_MODES.has(lease.mode) && targetUsesGitLab(inventory)
    )
  ) {
    return;
  }
  const receipt = lease.remoteBranchReconciliation;
  if (!receipt) {
    throw new SimpleChangesError(
      MISSING_REMOTE_RECONCILIATION_BLOCKER,
      EXIT_CODES.unsafe,
      { guard: "remote-reconciliation-missing" }
    );
  }
  let evidence: RecordedEvidence;
  try {
    evidence = validateRecordedRemoteBranchReconciliation(lease, receipt);
  } catch (error) {
    if (!(error instanceof SimpleChangesError)) {
      throw error;
    }
    throw SimpleChangesError.wrapping(
      `${INVALID_REMOTE_RECONCILIATION_BLOCKER} ${error.message}`,
      error,
      "remote-reconciliation-invalid"
    );
  }
  const targetBranch = targetBranchForRef(
    inventory.repository.primaryCheckout,
    lease.targetRef
  );
  const targetRevision = currentTargetRevision(lease);
  const project = gitLabProjectForTargetRef(
    inventory.repository.primaryCheckout,
    lease.targetRef
  );
  if (
    receipt.provider !== "gitlab" ||
    receipt.project !== project ||
    receipt.targetBranch !== targetBranch ||
    receipt.targetRevision !== targetRevision
  ) {
    throw new SimpleChangesError(
      STALE_REMOTE_RECONCILIATION_BLOCKER,
      EXIT_CODES.unsafe,
      { guard: "remote-reconciliation-stale" }
    );
  }
  assertRemoteBranchAncestry(
    lease.primaryCheckout,
    receipt,
    evidence.ancestryProofs
  );
  assertRemoteBranchSupersession(
    lease.primaryCheckout,
    receipt,
    evidence.supersessions,
    {
      phase: "loop-end",
    }
  );
};

/**
 * Why the gate refuses the lease's receipt, or null when it accepts it:
 * `assertCurrentRemoteBranchReconciliation` without the throw, covering the
 * full sidecar re-join and validation, the binding, and the ancestry and
 * supersession checks.
 */
export const remoteReconciliationCurrent = (
  lease: LoopLease,
  inventory: RepositoryInventory
): string | null => {
  try {
    assertCurrentRemoteBranchReconciliation(lease, inventory);
    return null;
  } catch (error) {
    if (!(error instanceof SimpleChangesError)) {
      throw error;
    }
    return error.message;
  }
};

/** A receipt input split from its evidence and validated with it. */
interface ValidatedReconciliation {
  receipt: RemoteBranchReconciliationReceipt;
  split: ReturnType<typeof splitRemoteBranchReconciliationInput>;
}

const validatedReconciliation = (
  receiptInput: unknown
): ValidatedReconciliation => {
  const split = splitRemoteBranchReconciliationInput(receiptInput);
  const receipt = validateRemoteBranchReconciliation(
    split.receipt,
    split.ancestryProofs,
    split.supersessions,
    split.externalDeletions,
    {
      openProposalTargets: split.openProposalTargets,
      orphanedProposals: split.orphanedProposals,
    }
  );
  return { receipt, split };
};

// Nothing is recorded, or reused, over a manifest that fails verification.
const assertRecordableManifest = (verification: LoopVerification): void => {
  if (!verification.ok) {
    throw new SimpleChangesError(
      `Cannot record remote branch reconciliation with manifest violations: ${verification.violations
        .map((violation) => `${violation.code}:${violation.path}`)
        .join(", ")}`,
      EXIT_CODES.unsafe,
      { guard: "manifest-violations" }
    );
  }
};

/**
 * The body both recorders share, under the state lock. Ownership stays with
 * each caller. Every check here is the same code for `loop
 * reconcile-remote-branches` and for finalize except `verification`, which
 * is the command's strict manifest check or finalize's closure verification
 * (decision 8): an active controller, opening evidence, provider GitLab,
 * the project, branch, and target revision binding, the opening digest,
 * ancestry, supersession, and target-contains-head with Git, then pins,
 * sidecars, and the lease write with mutation evidence.
 */
const recordReconciliationUnderLock = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  { receipt, split }: ValidatedReconciliation,
  verification: LoopVerification
): LoopLease & {
  remoteBranchReconciliation: RemoteBranchReconciliationReceipt;
} => {
  const { ancestryProofs, externalDeletions, supersessions } = split;
  assertControllerActive(lease);
  if (!lease.openingRemoteInventory) {
    throw new SimpleChangesError(
      "A legacy GitLab run without opening evidence cannot record an ordinary reconciliation receipt; use approved close-only post-cleanup recovery.",
      EXIT_CODES.unsafe,
      { guard: "legacy-remote-inventory" }
    );
  }
  assertRecordableManifest(verification);
  if (!(targetUsesGitLab(inventory) && receipt.provider === "gitlab")) {
    throw new SimpleChangesError(
      "Remote branch reconciliation provider must match the target GitLab remote.",
      EXIT_CODES.validation,
      { guard: "remote-reconciliation-mismatch" }
    );
  }
  const targetBranch = targetBranchForRef(
    inventory.repository.primaryCheckout,
    lease.targetRef
  );
  const targetRevision = currentTargetRevision(lease);
  const project = gitLabProjectForTargetRef(
    inventory.repository.primaryCheckout,
    lease.targetRef
  );
  if (
    receipt.project !== project ||
    receipt.targetBranch !== targetBranch ||
    receipt.targetRevision !== targetRevision
  ) {
    throw new SimpleChangesError(
      `Remote branch reconciliation must bind GitLab project ${project ?? "(unresolved)"} and refreshed target ${targetBranch ?? "(unresolved)"} at ${targetRevision}.`,
      EXIT_CODES.validation,
      { guard: "remote-reconciliation-mismatch" }
    );
  }
  if (
    remoteInventoryDigest(lease.openingRemoteInventory, "final") !==
    remoteInventoryDigest(receipt, "initial")
  ) {
    throw new SimpleChangesError(
      "Final remote reconciliation does not begin from the exact opening inventory persisted at loop start.",
      EXIT_CODES.validation,
      { guard: "remote-reconciliation-mismatch" }
    );
  }
  assertRemoteBranchAncestry(lease.primaryCheckout, receipt, ancestryProofs);
  const targetPatchIdCache = new Map<string, Map<string, string>>();
  assertRemoteBranchSupersession(
    lease.primaryCheckout,
    receipt,
    supersessions,
    { phase: "record", targetPatchIdCache }
  );
  assertTargetContainsDeletedHeads(
    lease.primaryCheckout,
    receipt,
    targetPatchIdCache
  );
  pinSupersededHeads(lease.primaryCheckout, lease.runId, supersessions);
  pinExternallyDeletedHeads(
    lease.primaryCheckout,
    lease.runId,
    externalDeletions
  );
  writeRemoteBranchAncestry(lease, receipt, ancestryProofs);
  writeRemoteBranchSupersession(lease, receipt, supersessions);
  writeRemoteBranchExternalDeletions(lease, receipt, externalDeletions);
  writeRemoteBranchOrphanedProposals(lease, receipt, split.orphanedProposals);
  failBeforeReconciliationLeaseWriteForTest();
  writeRemoteBranchOpenTargets(lease, receipt, split.openProposalTargets);
  const reconciledAt = new Date().toISOString();
  return writeLease({
    ...withMutationEvidence(lease, reconciledAt),
    ownerProcess: ownerProcessEvidence(reconciledAt),
    remoteBranchReconciliation: receipt,
    updatedAt: reconciledAt,
  }) as LoopLease & {
    remoteBranchReconciliation: RemoteBranchReconciliationReceipt;
  };
};

export const recordRemoteBranchReconciliation = (
  repositoryPath: string,
  runId: string,
  ownerAgentIdInput: string,
  receiptInput: unknown
): LoopLease & {
  remoteBranchReconciliation: RemoteBranchReconciliationReceipt;
} => {
  const ownerAgentId = requiredText(ownerAgentIdInput, "agent ID");
  const validated = validatedReconciliation(receiptInput);
  const opening = locateRepository(repositoryPath);
  return withStateLock(
    opening.repository.commonGitDirectory,
    "record remote branch reconciliation",
    () => {
      const { inventory, lease } = requireOwnedLease(
        repositoryPath,
        runId,
        ownerAgentId,
        "record remote branch reconciliation"
      );
      assertControllerActive(lease);
      return recordReconciliationUnderLock(
        lease,
        inventory,
        validated,
        verificationAgainst(lease, inventory)
      );
    }
  );
};

export type RemoteReconciliationFailureKind =
  | "provider-unavailable"
  | "incomplete-listing"
  | "target-mismatch"
  | "build-refused"
  | "record-refused"
  | "stale-snapshot"
  | "carry-forward-incomplete";

export type RemoteReconciliationSkip =
  | "not-gitlab"
  | "mode"
  | "legacy"
  | "untouched"
  | "paused"
  | "opted-out"
  | "manifest";

export interface RemoteReconciliationFailure {
  /** Redacted, at most 500 characters. */
  detail: string;
  kind: RemoteReconciliationFailureKind;
}

/** At most 500 redacted characters of a failure's words. */
export const reconciliationFailure = (
  kind: RemoteReconciliationFailureKind,
  detail: string
): RemoteReconciliationFailure => {
  const text = redactSecrets(detail).trim();
  return {
    detail: text.length > 500 ? `${text.slice(0, 497)}...` : text,
    kind,
  };
};

/**
 * What the CLI layer gathered before any lock: the pages and where they
 * came from, or why it has none. The core never calls a provider.
 */
export type FinalRemoteInventory =
  | { because: RemoteReconciliationSkip; kind: "skipped" }
  | {
      decisions?: unknown;
      kind: "pages";
      pages: unknown;
      source: "fetched" | "supplied";
    }
  | {
      failure: RemoteReconciliationFailure;
      kind: "failed";
      source: "fetched" | "supplied";
    };

/** What the build reports, as the receipt's `remoteReconciliation.summary`. */
export type RemoteReconciliationSummary = Pick<
  RemoteInventoryBuild["summary"],
  | "arrivedBranches"
  | "branchlessProposals"
  | "deletedWithOpenProposal"
  | "deletionProposals"
  | "externallyDeletedBranches"
  | "heldBranches"
  | "intentionalKeeps"
  | "staleKeeps"
  | "movedBranches"
>;

/** One finalize-time reconciliation attempt, before the lifecycle is known. */
export interface RemoteReconciliationAttempt {
  failure?: RemoteReconciliationFailure;
  observedAt?: string;
  result: "recorded" | "unchanged" | "kept-newer" | "skipped" | "attempted";
  skippedBecause?: RemoteReconciliationSkip;
  source: "fetched" | "supplied" | "none";
  /** Only when the lease keeps this snapshot: `recorded` or `unchanged`. */
  summary?: RemoteReconciliationSummary;
}

const summaryOf = (
  build: RemoteInventoryBuild
): RemoteReconciliationSummary => ({
  arrivedBranches: build.summary.arrivedBranches,
  branchlessProposals: build.summary.branchlessProposals,
  deletedWithOpenProposal: build.summary.deletedWithOpenProposal,
  deletionProposals: build.summary.deletionProposals,
  externallyDeletedBranches: build.summary.externallyDeletedBranches,
  heldBranches: build.summary.heldBranches,
  ...(build.summary.intentionalKeeps
    ? { intentionalKeeps: build.summary.intentionalKeeps }
    : {}),
  ...(build.summary.staleKeeps ? { staleKeeps: build.summary.staleKeeps } : {}),
  movedBranches: build.summary.movedBranches,
});

const byText = (left: string, right: string): number =>
  left < right ? -1 : Number(left > right);

/**
 * What two receipts and their evidence must share to be the same
 * reconciliation. Evidence text, observation times, coverage pages and
 * digests, and absence response digests and times are left out: they
 * change whenever a comment lands, and re-recording identical content would
 * add an immutable record each time.
 */
const reconciliationProjection = (
  receipt: RemoteBranchReconciliationReceipt,
  evidence: Omit<RecordedEvidence, "openProposalTargets"> & {
    openProposalTargets: readonly RemoteBranchOpenProposalTarget[] | null;
  }
): string =>
  JSON.stringify({
    ancestry: evidence.ancestryProofs
      .map((proof) => JSON.stringify(proof))
      .sort(byText),
    branches: receipt.branches.map((branch) => ({
      classification: branch.classification,
      disposition: branch.disposition,
      finalHeadRevision: branch.finalHeadRevision,
      initialHeadRevision: branch.initialHeadRevision,
      name: branch.name,
      obsoleteProof: branch.obsoleteProof,
      proposals: branch.proposals.map((proposal) => ({
        headRevision: proposal.headRevision,
        objectId: proposal.objectId,
        observedFinally: proposal.observedFinally ?? true,
        observedInitially: proposal.observedInitially ?? true,
        state: proposal.state,
      })),
      protected: branch.protected,
    })),
    external: evidence.externalDeletions
      .map((deletion) => JSON.stringify(deletion))
      .sort(byText),
    openTargets:
      evidence.openProposalTargets === null
        ? null
        : evidence.openProposalTargets
            .map((target) => JSON.stringify(target))
            .sort(byText),
    orphaned: evidence.orphanedProposals.map((entry) => ({
      absence: entry.absence.status,
      branch: entry.branch,
      kind: entry.kind,
      lastHeadRevision: entry.lastHeadRevision,
      openProposals: entry.openProposals.map((proposal) => ({
        headRevision: proposal.headRevision ?? null,
        objectId: proposal.objectId,
        relation: proposal.relation,
      })),
    })),
    project: receipt.project,
    provider: receipt.provider,
    supersessions: evidence.supersessions
      .map((supersession) => JSON.stringify(supersession))
      .sort(byText),
    targetBranch: receipt.targetBranch,
    targetRevision: receipt.targetRevision,
  });

/** Whether the recorded receipt and a fresh build are the same ledger. */
export const sameReconciliation = (
  recorded: {
    evidence: RecordedEvidence;
    receipt: RemoteBranchReconciliationReceipt;
  },
  built: ValidatedReconciliation
): boolean =>
  reconciliationProjection(recorded.receipt, recorded.evidence) ===
  reconciliationProjection(built.receipt, built.split);

/** Why a run gets no automatic reconciliation, judged on the locked lease. */
const reconciliationSkip = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  awaitingUser: boolean
): RemoteReconciliationSkip | null => {
  if (!targetUsesGitLab(inventory)) {
    return "not-gitlab";
  }
  if (!REMOTE_RECONCILIATION_MODES.has(lease.mode)) {
    return "mode";
  }
  if (!lease.openingRemoteInventory) {
    return "legacy";
  }
  if (isUnmutatedScopelessRun(lease)) {
    return "untouched";
  }
  return awaitingUser ? "paused" : null;
};

/**
 * The decisions the recorded receipt already proves, for a refresh without
 * the decisions file. A supersession comes from its sidecar, re-joined; one
 * that cannot be re-joined stops the refresh rather than drop the approval.
 */
const carryForward = (
  lease: LoopLease
):
  | { decisions: ReturnType<typeof carriedRemoteInventoryDecisions> }
  | { failure: RemoteReconciliationFailure } => {
  const receipt = lease.remoteBranchReconciliation;
  if (!receipt) {
    return { decisions: null };
  }
  let supersessions: RemoteBranchSupersession[] = [];
  if (
    receipt.branches.some(
      (branch) => isSupersededShape(branch) && !isExternalDeletionShape(branch)
    )
  ) {
    try {
      const stored = readReceiptSidecar(
        lease.commonGitDirectory,
        REMOTE_BRANCH_SUPERSESSION_DIRECTORY,
        lease.runId
      );
      if (stored === null) {
        throw new SimpleChangesError(
          `no supersession approval sidecar exists for ${lease.runId}`,
          EXIT_CODES.unsafe,
          { guard: "remote-reconciliation-stale" }
        );
      }
      supersessions = validateRemoteBranchSupersessionRecord(
        stored,
        lease.runId,
        receipt
      );
    } catch (error) {
      return {
        failure: reconciliationFailure(
          "carry-forward-incomplete",
          `the recorded supersession approval could not be re-joined (${error instanceof Error ? error.message : String(error)})`
        ),
      };
    }
  }
  return { decisions: carriedRemoteInventoryDecisions(receipt, supersessions) };
};

const buildFinalReceipt = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  pages: unknown,
  decisions: unknown
):
  | { build: RemoteInventoryBuild; validated: ValidatedReconciliation }
  | { failure: RemoteReconciliationFailure } => {
  const carried = decisions === undefined ? carryForward(lease) : null;
  if (carried && "failure" in carried) {
    return carried;
  }
  try {
    const build = buildRemoteInventory(pages, {
      ...(decisions === undefined
        ? { carriedDecisions: carried?.decisions ?? null }
        : { decisions }),
      opening: lease.openingRemoteInventory,
      requireAbsenceChecks: true,
      requireListingChecks: true,
      requireOpenProposalTargets: true,
      // The claims and the final inventory are both read under the
      // coordination lock the caller holds.
      resolveHolds: (targetBranch, targetRevision) =>
        remoteBranchHolds({
          claims: readCoordinationDocumentFromCommonDirectory(
            lease.commonGitDirectory
          ).claims,
          inventory,
          targetBranch,
          targetRevision,
        }),
    });
    return { build, validated: validatedReconciliation(build.receipt) };
  } catch (error) {
    if (error instanceof RemoteInventoryListingError) {
      return {
        failure: reconciliationFailure("incomplete-listing", error.message),
      };
    }
    if (error instanceof SimpleChangesError) {
      return { failure: reconciliationFailure("build-refused", error.message) };
    }
    throw error;
  }
};

/**
 * Pages count only from the target remote's own GitLab endpoint. The
 * identity is resolved again here, under the locks, from the target
 * remote's one URL, and the pages must name exactly its host and project:
 * fetched pages name them because the fetch used them, and supplied pages
 * name the `--hostname` the standalone fetcher was given. So pages read
 * from another host, a remote changed since the fetch, or a remote
 * automatic reconciliation does not read never build a receipt.
 */
const pagesIdentityFailure = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  pages: unknown
): RemoteReconciliationFailure | null => {
  const identity = gitLabRemoteForTargetRef(
    inventory.repository.primaryCheckout,
    lease.targetRef
  );
  if ("failure" in identity) {
    return reconciliationFailure(
      "provider-unavailable",
      `${identity.failure}; no pages are used`
    );
  }
  const named =
    pages !== null && typeof pages === "object"
      ? (pages as { hostname?: unknown; project?: unknown })
      : {};
  if (named.hostname !== identity.hostname) {
    return reconciliationFailure(
      "build-refused",
      typeof named.hostname === "string"
        ? `the pages were read from GitLab host ${named.hostname}, but the target remote names ${identity.hostname}; use pages fetched with --hostname ${identity.hostname}`
        : `the pages name no GitLab host; use pages this runtime's fetcher read with --hostname ${identity.hostname}`
    );
  }
  return named.project === identity.project
    ? null
    : reconciliationFailure(
        "build-refused",
        `the pages are for GitLab project ${String(named.project)}, but the target remote names ${identity.project}`
      );
};

/**
 * Phase B: build the final receipt from pages read before the locks, over
 * the lease's exact opening, and record it unless the recorded receipt
 * already says the same or is newer. Evidence problems never throw; they
 * become the attempt's failure, and nothing more is written. An error that
 * is not a `SimpleChangesError` is a bug and propagates.
 */
const reconcileWithPages = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  remoteInventory: Exclude<FinalRemoteInventory, { kind: "skipped" }>,
  verification: LoopVerification
): {
  attempt: RemoteReconciliationAttempt;
  build?: RemoteInventoryBuild;
  lease: LoopLease;
} => {
  const { source } = remoteInventory;
  if (remoteInventory.kind === "failed") {
    return {
      attempt: {
        failure: remoteInventory.failure,
        result: "attempted",
        source,
      },
      lease,
    };
  }
  const mismatch = pagesIdentityFailure(
    lease,
    inventory,
    remoteInventory.pages
  );
  if (mismatch) {
    return {
      attempt: { failure: mismatch, result: "attempted", source },
      lease,
    };
  }
  const built = buildFinalReceipt(
    lease,
    inventory,
    remoteInventory.pages,
    remoteInventory.decisions
  );
  if ("failure" in built) {
    return {
      attempt: { failure: built.failure, result: "attempted", source },
      lease,
    };
  }
  const { build, validated } = built;
  // Only a snapshot the lease keeps reports its summary and returns its
  // build: its proposals rest on the retained evidence and the holds just
  // resolved. A rejected snapshot's proposals are never instructions.
  const base = { observedAt: validated.receipt.observedAt, source };
  const kept = { ...base, summary: summaryOf(build) };
  const recorded = lease.remoteBranchReconciliation;
  if (recorded) {
    const current = remoteReconciliationCurrent(lease, inventory) === null;
    if (
      current &&
      sameReconciliation(
        {
          evidence: validateRecordedRemoteBranchReconciliation(lease, recorded),
          receipt: recorded,
        },
        validated
      )
    ) {
      return { attempt: { ...kept, result: "unchanged" }, build, lease };
    }
    // A newer observation is never replaced by an older one.
    if (
      Date.parse(recorded.observedAt) > Date.parse(validated.receipt.observedAt)
    ) {
      return current
        ? { attempt: { ...base, result: "kept-newer" }, lease }
        : {
            attempt: {
              ...base,
              failure: reconciliationFailure(
                "stale-snapshot",
                `the recorded reconciliation was observed at ${recorded.observedAt}, after this snapshot (${validated.receipt.observedAt}), but no longer validates`
              ),
              result: "attempted",
            },
            lease,
          };
    }
  }
  try {
    return {
      attempt: { ...kept, result: "recorded" },
      build,
      lease: recordReconciliationUnderLock(
        lease,
        inventory,
        validated,
        verification
      ),
    };
  } catch (error) {
    if (!(error instanceof SimpleChangesError)) {
      throw error;
    }
    return {
      attempt: {
        ...base,
        failure: reconciliationFailure("record-refused", error.message),
        result: "attempted",
      },
      lease,
    };
  }
};

/**
 * Finalize's own reconciliation, under the state and coordination locks,
 * after automatic cleanup and the final inventory and before the decision.
 * It records with finalize's closure verification (decision 8), and skips
 * when that verification fails: the run cannot close anyway, and nothing
 * is recorded over a broken manifest. It never deletes, creates, restores,
 * or moves a provider branch, never fetches, and never writes a decision.
 */
export const reconcileRemoteBranchesAtFinalize = (
  lease: LoopLease,
  finalInventory: RepositoryInventory,
  remoteInventory: FinalRemoteInventory,
  closureVerification: LoopVerification,
  awaitingUser: boolean
): { attempt: RemoteReconciliationAttempt; lease: LoopLease } => {
  const skip =
    reconciliationSkip(lease, finalInventory, awaitingUser) ??
    (remoteInventory.kind === "skipped" ? remoteInventory.because : null) ??
    (closureVerification.ok ? null : "manifest");
  if (skip) {
    return {
      attempt: { result: "skipped", skippedBecause: skip, source: "none" },
      lease,
    };
  }
  const { attempt, lease: updated } = reconcileWithPages(
    lease,
    finalInventory,
    remoteInventory as Exclude<FinalRemoteInventory, { kind: "skipped" }>,
    closureVerification
  );
  return { attempt, lease: updated };
};

/**
 * `loop reconcile-remote-branches --fetch`: Phase B without finalizing,
 * with the command's strict manifest check. A failure refuses the command.
 */
export const reconcileRemoteBranchesFromPages = (
  repositoryPath: string,
  runId: string,
  ownerAgentIdInput: string,
  remoteInventory: Exclude<FinalRemoteInventory, { kind: "skipped" }>
): {
  attempt: RemoteReconciliationAttempt;
  build: RemoteInventoryBuild | null;
  lease: LoopLease;
} => {
  const ownerAgentId = requiredText(ownerAgentIdInput, "agent ID");
  const opening = locateRepository(repositoryPath);
  return withStateLock(
    opening.repository.commonGitDirectory,
    "record remote branch reconciliation",
    () =>
      withWorktreeCoordinationLock(
        opening.repository.commonGitDirectory,
        "loop reconcile-remote-branches --fetch",
        () => {
          const { inventory, lease } = requireOwnedLease(
            repositoryPath,
            runId,
            ownerAgentId,
            "record remote branch reconciliation"
          );
          assertControllerActive(lease);
          const skip = reconciliationSkip(lease, inventory, false);
          if (skip && skip !== "untouched") {
            throw new SimpleChangesError(
              skip === "legacy"
                ? "A legacy GitLab run without opening evidence cannot record an ordinary reconciliation receipt; use approved close-only post-cleanup recovery."
                : `This run records no GitLab remote-branch reconciliation (${skip}).`,
              EXIT_CODES.unsafe,
              {
                guard:
                  skip === "legacy"
                    ? "legacy-remote-inventory"
                    : "remote-reconciliation-not-owed",
              }
            );
          }
          // The strict check comes first: `unchanged` and `kept-newer`
          // reuse the recorded receipt without reaching the recorder.
          const verification = verificationAgainst(lease, inventory);
          assertRecordableManifest(verification);
          const result = reconcileWithPages(
            lease,
            inventory,
            remoteInventory,
            verification
          );
          if (result.attempt.failure) {
            throw new SimpleChangesError(
              `Could not record the remote-branch reconciliation (${result.attempt.failure.kind}): ${result.attempt.failure.detail}`,
              result.attempt.failure.kind === "provider-unavailable"
                ? EXIT_CODES.inventory
                : EXIT_CODES.unsafe,
              { guard: remoteAttemptBlockerKind(result.attempt.failure.kind) }
            );
          }
          return { ...result, build: result.build ?? null };
        }
      )
  );
};

export interface ExpiredRemoteBranchRecords {
  errors: string[];
  removed: string[];
}

export interface ExpiredRemoteBranchEvidence {
  notes: string[];
  pins: ExpiredExternalDeletionPins;
  records: ExpiredRemoteBranchRecords;
}

const RECORD_NAME = /^[0-9a-f]{64}\.json$/u;

const RECORD_DIRECTORIES = [
  REMOTE_BRANCH_EXTERNAL_DELETIONS_DIRECTORY,
  REMOTE_BRANCH_ORPHANED_PROPOSALS_DIRECTORY,
] as const;

/**
 * Removes one run folder's expired records: regular files named
 * `<64 hex>.json` older than the retention by modification time. Anything
 * else is kept and reported. The folder goes only once it is empty.
 */
const pruneRunRecords = (
  folder: string,
  cutoff: number,
  result: ExpiredRemoteBranchRecords
): void => {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!(RECORD_NAME.test(name) && stat?.isFile())) {
      result.errors.push(`Kept ${path}: not a record this runtime writes.`);
      continue;
    }
    if (!Number.isFinite(stat.mtimeMs)) {
      result.errors.push(`Kept ${path}: its age could not be read.`);
      continue;
    }
    if (stat.mtimeMs < cutoff) {
      rmSync(path);
      result.removed.push(path);
    }
  }
  if (readdirSync(folder).length === 0) {
    rmdirSync(folder);
  }
};

// One record folder: each run folder of a run that is over, with nothing
// left under its pin prefix by a whole listing.
const pruneRecordDirectory = (
  repositoryPath: string,
  base: string,
  live: ReadonlySet<string>,
  cutoff: number,
  result: ExpiredRemoteBranchRecords
): void => {
  const stat = lstatSync(base, { throwIfNoEntry: false });
  if (!stat) {
    return;
  }
  if (!stat.isDirectory()) {
    result.errors.push(`Kept ${base}: not a folder.`);
    return;
  }
  for (const runId of readdirSync(base)) {
    const folder = join(base, runId);
    if (!(lstatSync(folder).isDirectory() && RUN_ID_PATTERN.test(runId))) {
      result.errors.push(`Kept ${folder}: not a run folder.`);
      continue;
    }
    if (live.has(runId)) {
      continue;
    }
    try {
      if (!runPinsRemain(repositoryPath, runId)) {
        pruneRunRecords(folder, cutoff, result);
      }
    } catch (error) {
      result.errors.push(
        `Kept the records of ${runId}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
};

/**
 * Removes the per-receipt records of runs that are over: not the run being
 * closed, not the run of the lease file present now (a relinquished run
 * keeps its lease, so its records stay), with no ref of that run left under
 * its pin prefix, and older than the retention. A pin listing that cannot be
 * shown whole keeps the run's records and is reported. Callers hold the
 * state lock.
 */
const pruneExpiredRemoteBranchRecords = (
  repositoryPath: string,
  commonGitDirectory: string,
  currentRunId: string,
  retention: number,
  now: number
): ExpiredRemoteBranchRecords => {
  const result: ExpiredRemoteBranchRecords = { errors: [], removed: [] };
  let liveRunId: string | null;
  try {
    liveRunId = readLeaseFromCommonDirectory(commonGitDirectory)?.runId ?? null;
  } catch (error) {
    result.errors.push(
      `Records were kept: the lease could not be read (${error instanceof Error ? error.message : String(error)}).`
    );
    return result;
  }
  for (const directory of RECORD_DIRECTORIES) {
    pruneRecordDirectory(
      repositoryPath,
      join(commonGitDirectory, STATE_DIRECTORY, directory),
      new Set([currentRunId, ...(liveRunId ? [liveRunId] : [])]),
      now - retention,
      result
    );
  }
  return result;
};

/**
 * Pins and records expire together (#25 items 3 to 5): pins of other runs
 * older than the retention by the time in their names, then the records of
 * runs that are over and have no pin left. The retention is
 * `archiveRetention.days` from the policy. Every closing path calls this
 * after it closes; its result is the command's only, and a failure is a
 * note that never undoes a close.
 */
export const pruneExpiredRemoteBranchEvidence = (
  repositoryPath: string,
  commonGitDirectory: string,
  currentRunId: string,
  retention: { days: number; fallbacks: readonly string[] },
  now: number = Date.now()
): ExpiredRemoteBranchEvidence => ({
  notes: retention.fallbacks.map(
    (fallback) => `Remote-branch evidence retention: ${fallback}.`
  ),
  pins: pruneExpiredExternalDeletionPins(
    repositoryPath,
    currentRunId,
    now,
    retention.days
  ),
  records: pruneExpiredRemoteBranchRecords(
    repositoryPath,
    commonGitDirectory,
    currentRunId,
    retentionMs(retention.days),
    now
  ),
});

export { assertCurrentRemoteBranchReconciliation };
