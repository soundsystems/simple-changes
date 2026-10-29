import { createHash } from "node:crypto";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { sha256Json } from "./hash.ts";
import { validateSchema, validateSchemaDocument } from "./schema.ts";
import type {
  PostCleanupRecoveryReceipt,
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
  RemoteInventoryCoverage,
} from "./types.ts";

const ANCESTRY_PROOF_SCHEMA = {
  $ref: "remote-branch-ancestry.schema.json#/$defs/proof",
};

const SUPERSESSION_SCHEMA = {
  $ref: "remote-branch-supersession.schema.json#/$defs/supersession",
};

const EXTERNAL_DELETION_SCHEMA = {
  $ref: "remote-branch-external-deletions.schema.json#/$defs/deletion",
};

const OPEN_TARGETS_SCHEMA = {
  $ref: "remote-branch-open-targets.schema.json#/$defs/targets",
};

const ORPHANED_SPLIT_SCHEMA = {
  $ref: "remote-branch-orphaned-proposals.schema.json#/$defs/split",
};

const ORPHANED_ENTRY_SCHEMA = {
  $ref: "remote-branch-orphaned-proposals.schema.json#/$defs/entry",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const inventoryEntries = (
  receipt: RemoteBranchReconciliationReceipt,
  phase: "initial" | "final"
) => ({
  branches: receipt.branches
    .filter((branch) =>
      phase === "initial"
        ? branch.initialHeadRevision !== null
        : branch.finalHeadRevision !== null
    )
    .map((branch) => ({
      headRevision:
        phase === "initial"
          ? branch.initialHeadRevision
          : branch.finalHeadRevision,
      name: branch.name,
      proposals: branch.proposals
        .filter((proposal) =>
          phase === "initial"
            ? proposal.observedInitially !== false
            : proposal.observedFinally !== false
        )
        .map((proposal) => ({
          headRevision: proposal.headRevision,
          objectId: proposal.objectId,
          state: proposal.state,
        })),
      protected: branch.protected,
    })),
  coverage:
    phase === "initial" ? receipt.initialCoverage : receipt.finalCoverage,
});

export const remoteInventoryDigest = (
  receipt: RemoteBranchReconciliationReceipt,
  phase: "initial" | "final" = "final"
): string =>
  createHash("sha256")
    .update(JSON.stringify(inventoryEntries(receipt, phase)))
    .digest("hex");

export const validateOpeningRemoteInventory = (
  value: unknown
): RemoteBranchReconciliationReceipt => {
  const receipt = validateRemoteBranchReconciliation(value);
  if (
    remoteInventoryDigest(receipt, "initial") !==
    remoteInventoryDigest(receipt, "final")
  ) {
    throw new SimpleChangesError(
      "Opening remote inventory must describe one unchanged complete provider snapshot.",
      EXIT_CODES.validation,
      { guard: "opening-inventory-mismatch" }
    );
  }
  if (
    receipt.branches.some(
      (branch) =>
        branch.initialHeadRevision !== branch.finalHeadRevision ||
        !branch.disposition.startsWith("preserved-")
    )
  ) {
    throw new SimpleChangesError(
      "Opening remote inventory cannot claim a deletion or branch movement.",
      EXIT_CODES.validation,
      { guard: "opening-inventory-mismatch" }
    );
  }
  return receipt;
};

export const validatePostCleanupRecovery = (
  value: unknown
): PostCleanupRecoveryReceipt => {
  const receipt = validateSchema<PostCleanupRecoveryReceipt>(
    "post-cleanup-recovery",
    value
  );
  const approvedBy = receipt.approvedBy.trim();
  const reason = receipt.reason.trim();
  const openingEvidenceUnavailableReason =
    receipt.openingEvidenceUnavailableReason.trim();
  if (!(approvedBy && reason && openingEvidenceUnavailableReason)) {
    throw new SimpleChangesError(
      "Post-cleanup recovery requires a nonblank approver and audit reasons.",
      EXIT_CODES.validation,
      { guard: "post-cleanup-evidence-invalid" }
    );
  }
  const first = validateOpeningRemoteInventory(receipt.firstFinalInventory);
  const second = validateOpeningRemoteInventory(receipt.secondFinalInventory);
  if (
    Date.parse(second.observedAt) <= Date.parse(first.observedAt) ||
    remoteInventoryDigest(first) !== remoteInventoryDigest(second)
  ) {
    throw new SimpleChangesError(
      "Post-cleanup recovery requires two matching complete inventories observed at distinct increasing times.",
      EXIT_CODES.validation,
      { guard: "post-cleanup-evidence-invalid" }
    );
  }
  if (
    receipt.firstClaimObservation.activeClaimCount !==
      receipt.secondClaimObservation.activeClaimCount ||
    receipt.firstClaimObservation.digest !==
      receipt.secondClaimObservation.digest ||
    Date.parse(receipt.secondClaimObservation.observedAt) <=
      Date.parse(receipt.firstClaimObservation.observedAt)
  ) {
    throw new SimpleChangesError(
      "Post-cleanup recovery requires two matching ordered worktree-claim observations.",
      EXIT_CODES.validation,
      { guard: "post-cleanup-evidence-invalid" }
    );
  }
  for (const snapshot of [first, second]) {
    if (
      snapshot.provider !== receipt.provider ||
      snapshot.project !== receipt.project ||
      snapshot.targetBranch !== receipt.targetBranch ||
      snapshot.targetRevision !== receipt.targetRevision
    ) {
      throw new SimpleChangesError(
        "Post-cleanup recovery inventories must bind the exact provider project and target.",
        EXIT_CODES.validation,
        { guard: "post-cleanup-evidence-invalid" }
      );
    }
    if (
      snapshot.branches.some((branch) =>
        branch.proposals.some((proposal) => proposal.state === "open")
      )
    ) {
      throw new SimpleChangesError(
        "Post-cleanup recovery cannot close while an open proposal remains.",
        EXIT_CODES.unsafe,
        { guard: "post-cleanup-open-proposal" }
      );
    }
  }
  return {
    ...receipt,
    approvedBy,
    openingEvidenceUnavailableReason,
    reason,
  };
};

const validatePagination = (
  coverage: RemoteInventoryCoverage,
  branchCount: number,
  proposalCount: number,
  label: string
): void => {
  for (const [kind, proof, expected] of [
    ["branch", coverage.branches, branchCount],
    ["proposal", coverage.proposals, proposalCount],
  ] as const) {
    const { pages } = proof;
    if (pages[0]?.cursorIn !== null || pages.at(-1)?.cursorOut !== null) {
      throw new SimpleChangesError(
        `Invalid remote branch reconciliation: ${label} ${kind} pagination must start at the first page and terminate`,
        EXIT_CODES.validation,
        { guard: "remote-reconciliation-invalid" }
      );
    }
    // A null cursor marks only the first page's start and the last page's
    // end, so two terminal pages can never chain into a "complete" listing.
    for (let index = 1; index < pages.length; index += 1) {
      const cursor = pages[index]?.cursorIn;
      if (cursor === null || cursor !== pages[index - 1]?.cursorOut) {
        throw new SimpleChangesError(
          `Invalid remote branch reconciliation: ${label} ${kind} pagination cursor chain is incomplete`,
          EXIT_CODES.validation,
          { guard: "remote-reconciliation-invalid" }
        );
      }
    }
    if (pages.reduce((total, page) => total + page.itemCount, 0) !== expected) {
      throw new SimpleChangesError(
        `Invalid remote branch reconciliation: ${label} ${kind} pagination count does not match the accounted ledger`,
        EXIT_CODES.validation,
        { guard: "remote-reconciliation-invalid" }
      );
    }
  }
};

/**
 * The `ledgerDigest` a coverage proof must carry: SHA-256 of the compact JSON
 * `{ entryDigest, pageDigests }`, where `entryDigest` hashes the phase's
 * accounted branch (`{ headRevision, name }`) or proposal
 * (`{ branch, headRevision, objectId, state }`) entries in receipt order.
 */
export const coverageDigest = (
  receipt: RemoteBranchReconciliationReceipt,
  phase: "initial" | "final",
  kind: "branches" | "proposals",
  pageDigests: string[]
): string => {
  const entries =
    kind === "branches"
      ? receipt.branches
          .filter((branch) =>
            phase === "initial"
              ? branch.initialHeadRevision !== null
              : branch.finalHeadRevision !== null
          )
          .map((branch) => ({
            headRevision:
              phase === "initial"
                ? branch.initialHeadRevision
                : branch.finalHeadRevision,
            name: branch.name,
          }))
      : receipt.branches.flatMap((branch) =>
          branch.proposals
            .filter((proposal) =>
              phase === "initial"
                ? proposal.observedInitially !== false
                : proposal.observedFinally !== false
            )
            .map((proposal) => ({
              branch: branch.name,
              headRevision: proposal.headRevision,
              objectId: proposal.objectId,
              state: proposal.state,
            }))
        );
  return createHash("sha256")
    .update(
      JSON.stringify({
        entryDigest: createHash("sha256")
          .update(JSON.stringify(entries))
          .digest("hex"),
        pageDigests,
      })
    )
    .digest("hex");
};

const validateCoverageDigests = (
  receipt: RemoteBranchReconciliationReceipt
): void => {
  for (const phase of ["initial", "final"] as const) {
    const coverage =
      phase === "initial" ? receipt.initialCoverage : receipt.finalCoverage;
    for (const kind of ["branches", "proposals"] as const) {
      const proof = coverage[kind];
      if (
        proof.ledgerDigest !==
        coverageDigest(
          receipt,
          phase,
          kind,
          proof.pages.map((page) => page.responseDigest)
        )
      ) {
        throw new SimpleChangesError(
          `Invalid remote branch reconciliation: ${phase} ${kind} coverage digest does not bind the accounted ledger`,
          EXIT_CODES.validation,
          { guard: "remote-reconciliation-invalid" }
        );
      }
    }
  }
};

const fail = (branch: string, message: string): never => {
  throw new SimpleChangesError(
    `Invalid remote branch reconciliation for ${branch}: ${message}`,
    EXIT_CODES.validation,
    { guard: "remote-reconciliation-invalid" }
  );
};

const assertPreserved = (
  branch: RemoteBranchReconciliationEntry,
  disposition: RemoteBranchReconciliationEntry["disposition"]
): void => {
  if (branch.disposition !== disposition) {
    fail(branch.name, `expected disposition ${disposition}`);
  }
  if (!branch.finalHeadRevision) {
    fail(branch.name, "a preserved branch must remain in the final inventory");
  }
  if (branch.obsoleteProof !== null) {
    fail(branch.name, "a preserved branch cannot carry deletion proof");
  }
};

// A proposal open at the opening inventory and merged or closed during the
// run leaves two records: the opening one (observedFinally false) and the
// final one. Open-branch protection, merged deletion, and audited
// classification judge the final snapshot; the opening record stays for the
// opening digest and the merged-head ancestry proof.
const finalProposals = (branch: RemoteBranchReconciliationEntry) =>
  branch.proposals.filter((proposal) => proposal.observedFinally !== false);

type ProposalState =
  RemoteBranchReconciliationEntry["proposals"][number]["state"];

const proposalStates = (
  proposals: RemoteBranchReconciliationEntry["proposals"]
): Set<ProposalState> => new Set(proposals.map((proposal) => proposal.state));

const assertObserved = (branch: RemoteBranchReconciliationEntry): void => {
  if (!(branch.initialHeadRevision || branch.finalHeadRevision)) {
    fail(
      branch.name,
      "the branch must appear in the initial or final inventory"
    );
  }
};

const validateDeletedMergedShape = (
  branch: RemoteBranchReconciliationEntry
): void => {
  if (
    branch.disposition !== "deleted-merged" ||
    branch.finalHeadRevision !== null ||
    branch.obsoleteProof !== "merged-proposal-head"
  ) {
    fail(
      branch.name,
      "merged-obsolete branches require deleted-merged, no final ref, and merged-proposal-head proof"
    );
  }
  if (!branch.initialHeadRevision) {
    fail(branch.name, "a deleted branch must exist in the initial inventory");
  }
};

const validateDeletedMerged = (
  branch: RemoteBranchReconciliationEntry
): void => {
  validateDeletedMergedShape(branch);
  const exactMergedProposal = finalProposals(branch).some(
    (proposal) =>
      proposal.state === "merged" &&
      proposal.headRevision === branch.initialHeadRevision
  );
  if (!exactMergedProposal) {
    fail(
      branch.name,
      "merged deletion proof must bind a merged proposal to the exact initial branch head"
    );
  }
  if (finalProposals(branch).some((proposal) => proposal.state === "open")) {
    fail(branch.name, "an open proposal branch cannot be deleted");
  }
};

/**
 * A source branch with an open proposal at its initial head may be merged at
 * that head or after a fast-forward, then deleted by the provider. The ledger
 * must show the same proposal open at the initial head and merged at the proof
 * head; ancestry and target containment are verified with git where the
 * receipt is recorded and again where it is accepted.
 */
const validateAncestryMerged = (
  branch: RemoteBranchReconciliationEntry,
  proof: RemoteBranchAncestryProof
): void => {
  if (branch.classification !== "merged-obsolete") {
    fail(
      branch.name,
      "merged-head ancestry proof requires a merged-obsolete classification"
    );
  }
  validateDeletedMergedShape(branch);
  if (proof.initialHeadRevision !== branch.initialHeadRevision) {
    fail(
      branch.name,
      "merged-head ancestry proof must start at the exact initial branch head"
    );
  }
  const initiallyOpen = branch.proposals.filter(
    (proposal) =>
      proposal.objectId === proof.proposalObjectId &&
      proposal.state === "open" &&
      proposal.headRevision === proof.initialHeadRevision &&
      proposal.observedInitially !== false &&
      proposal.observedFinally === false
  );
  const finallyMerged = branch.proposals.filter(
    (proposal) =>
      proposal.objectId === proof.proposalObjectId &&
      proposal.state === "merged" &&
      proposal.headRevision === proof.mergedHeadRevision &&
      proposal.observedInitially === false &&
      proposal.observedFinally !== false
  );
  if (!(initiallyOpen.length === 1 && finallyMerged.length === 1)) {
    fail(
      branch.name,
      "merged-head ancestry proof must bind the same proposal open at the initial head and merged at the proof head"
    );
  }
  // The proof's own opening record is not final; any proposal still open in
  // the final snapshot blocks deletion.
  if (finalProposals(branch).some((proposal) => proposal.state === "open")) {
    fail(branch.name, "an open proposal branch cannot be deleted");
  }
};

const assertAuditedClassification = (
  branch: RemoteBranchReconciliationEntry,
  states: ReadonlySet<ProposalState> = proposalStates(finalProposals(branch))
): void => {
  if (branch.classification === "closed-unmerged") {
    if (
      !(states.has("closed") && !states.has("open") && !states.has("merged"))
    ) {
      fail(
        branch.name,
        "closed-unmerged requires closed proposal evidence and no open or merged proposal"
      );
    }
  } else if (branch.classification === "no-proposal") {
    if (states.size > 0) {
      fail(
        branch.name,
        "no-proposal branches cannot include proposal evidence"
      );
    }
  } else {
    fail(
      branch.name,
      "superseded deletion requires a closed-unmerged or no-proposal classification"
    );
  }
};

const validateAuditedBranch = (
  branch: RemoteBranchReconciliationEntry
): void => {
  assertAuditedClassification(branch);

  if (branch.disposition === "preserved-audited") {
    assertPreserved(branch, "preserved-audited");
    return;
  }
  if (
    branch.disposition !== "deleted-proven-obsolete" ||
    branch.finalHeadRevision !== null ||
    !["target-contains-head", "provider-diff-empty"].includes(
      branch.obsoleteProof ?? ""
    )
  ) {
    fail(
      branch.name,
      "audited deletion requires deleted-proven-obsolete, no final ref, and target containment or an empty provider diff"
    );
  }
};

const validateBranch = (
  branch: RemoteBranchReconciliationEntry,
  receipt: RemoteBranchReconciliationReceipt
): void => {
  assertObserved(branch);
  if (branch.name === receipt.targetBranch) {
    if (
      branch.classification !== "canonical-target" ||
      branch.finalHeadRevision !== receipt.targetRevision
    ) {
      fail(
        branch.name,
        "the canonical target must be classified and preserved at the receipt target revision"
      );
    }
    assertPreserved(branch, "preserved-target");
    return;
  }
  if (branch.protected) {
    if (branch.classification !== "protected") {
      fail(branch.name, "a protected branch must be classified as protected");
    }
    assertPreserved(branch, "preserved-protected");
    return;
  }
  if (
    !branch.initialHeadRevision ||
    (branch.finalHeadRevision &&
      branch.initialHeadRevision !== branch.finalHeadRevision)
  ) {
    if (branch.classification !== "ambiguous") {
      fail(
        branch.name,
        "a concurrent arrival or moved branch must be classified as ambiguous"
      );
    }
    assertPreserved(branch, "preserved-ambiguous");
    return;
  }
  if (finalProposals(branch).some((proposal) => proposal.state === "open")) {
    if (branch.classification !== "open-proposal") {
      fail(branch.name, "an open proposal branch must be classified as open");
    }
    assertPreserved(branch, "preserved-open-proposal");
    return;
  }
  if (branch.classification === "merged-obsolete") {
    validateDeletedMerged(branch);
    return;
  }
  if (
    branch.classification === "closed-unmerged" ||
    branch.classification === "no-proposal"
  ) {
    validateAuditedBranch(branch);
    return;
  }
  if (branch.classification !== "ambiguous") {
    fail(branch.name, "classification does not match its provider evidence");
  }
  assertPreserved(branch, "preserved-ambiguous");
};

/**
 * A closed-unmerged or no-proposal branch deleted while its head is outside
 * the target has no mechanical obsolescence proof. It may still be recorded
 * as deleted when a named user judged its work superseded by named target
 * commits; `obsoleteProof` stays null because the approval, not Git, is the
 * proof. Git verifies the deleted head and replacements where the receipt is
 * recorded and again where it is accepted.
 */
const validateSuperseded = (
  branch: RemoteBranchReconciliationEntry,
  supersession: RemoteBranchSupersession
): void => {
  // A user-approved deletion keeps the stricter rule: every observed proposal
  // counts, so one open at the opening inventory still blocks.
  if (branch.proposals.some((proposal) => proposal.state === "open")) {
    fail(branch.name, "an open proposal branch cannot be deleted");
  }
  assertAuditedClassification(branch, proposalStates(branch.proposals));
  if (
    branch.disposition !== "deleted-proven-obsolete" ||
    branch.finalHeadRevision !== null ||
    branch.obsoleteProof !== null
  ) {
    fail(
      branch.name,
      "superseded deletion requires deleted-proven-obsolete, no final ref, and a null obsoleteProof"
    );
  }
  if (
    !branch.initialHeadRevision ||
    supersession.initialHeadRevision !== branch.initialHeadRevision
  ) {
    fail(
      branch.name,
      "supersession approval must name the exact initial branch head"
    );
  }
  if (
    new Set(supersession.replacementRevisions).size !==
      supersession.replacementRevisions.length ||
    supersession.replacementRevisions.includes(supersession.initialHeadRevision)
  ) {
    fail(
      branch.name,
      "supersession replacements must be distinct target commits other than the deleted head"
    );
  }
  if (!(supersession.approvedBy.trim() && supersession.reason.trim())) {
    fail(branch.name, "supersession requires a nonblank approver and reason");
  }
};

/**
 * The receipt shape of a branch deleted outside the run: deleted, with no
 * final ref, an ambiguous classification, and no obsolescence proof. No
 * runtime accepts this shape without its external-deletion record, so an older
 * runtime that cannot read the record refuses the receipt.
 */
export const isExternalDeletionShape = (
  branch: RemoteBranchReconciliationEntry
): boolean =>
  branch.classification === "ambiguous" &&
  branch.disposition === "deleted-proven-obsolete" &&
  branch.obsoleteProof === null;

/**
 * An opening branch absent from the final inventory with no merged proposal
 * or decision that proves it obsolete. The record claims no delivery, merge,
 * or obsolescence: the classification stays ambiguous and the proof null, and
 * it must name the exact opening head as the last known head.
 */
const validateExternalDeletion = (
  branch: RemoteBranchReconciliationEntry,
  deletion: RemoteBranchExternalDeletion,
  orphaned: RemoteBranchOrphanedProposalEntry | undefined
): void => {
  if (
    !isExternalDeletionShape(branch) ||
    branch.finalHeadRevision !== null ||
    !branch.initialHeadRevision
  ) {
    fail(
      branch.name,
      "a branch deleted outside the run requires an opening head, no final ref, an ambiguous classification, deleted-proven-obsolete, and a null obsoleteProof"
    );
  }
  if (deletion.lastHeadRevision !== branch.initialHeadRevision) {
    fail(
      branch.name,
      "a branch deleted outside the run must name its exact opening head as its last head"
    );
  }
  // An open merge request from the branch is recorded only with its
  // orphaned-proposal record (rule 2); older runtimes refuse it here.
  const open = finalProposals(branch).filter(
    (proposal) => proposal.state === "open"
  );
  if (orphaned) {
    assertSourceRelations(branch, open, orphaned);
  } else if (open.length > 0) {
    fail(
      branch.name,
      "a branch deleted while a merge request from it is open needs its orphaned-proposal record"
    );
  }
};

/** A record's `source` relations equal exactly these open proposals. */
const assertSourceRelations = (
  branch: RemoteBranchReconciliationEntry,
  open: RemoteBranchReconciliationEntry["proposals"],
  orphaned: RemoteBranchOrphanedProposalEntry
): void => {
  const key = (objectId: string, head: string | null | undefined) =>
    JSON.stringify([objectId, head ?? null]);
  const byKey = (left: string, right: string) =>
    left < right ? -1 : Number(left > right);
  const expected = open
    .map((proposal) => key(proposal.objectId, proposal.headRevision))
    .sort(byKey);
  const recorded = orphaned.openProposals
    .filter((proposal) => proposal.relation === "source")
    .map((proposal) => key(proposal.objectId, proposal.headRevision))
    .sort(byKey);
  if (JSON.stringify(expected) !== JSON.stringify(recorded)) {
    fail(
      branch.name,
      "the orphaned-proposal record's source relations must name exactly the open merge requests from the branch, each at its head"
    );
  }
};

/**
 * A receipt entry with neither an opening nor a final head: the source
 * branch of an open merge request that neither inventory lists. Older
 * runtimes refuse it at `assertObserved`.
 */
export const isBranchlessShape = (
  branch: RemoteBranchReconciliationEntry
): boolean =>
  branch.initialHeadRevision === null && branch.finalHeadRevision === null;

/**
 * Rule 1: a branchless entry is valid only with its `branchless` record,
 * never as the target or a protected branch, preserved for its open
 * proposals with no proof, every proposal seen only finally, and the
 * record's relations naming exactly its open proposals.
 */
const validateBranchless = (
  branch: RemoteBranchReconciliationEntry,
  receipt: RemoteBranchReconciliationReceipt,
  orphaned: RemoteBranchOrphanedProposalEntry | undefined
): void => {
  if (orphaned?.kind !== "branchless") {
    fail(
      branch.name,
      "a branch in neither inventory needs its orphaned-proposal record"
    );
  }
  if (branch.name === receipt.targetBranch || branch.protected) {
    fail(
      branch.name,
      "a branch in neither inventory cannot be the canonical target or protected"
    );
  }
  if (
    branch.classification !== "open-proposal" ||
    branch.disposition !== "preserved-open-proposal" ||
    branch.obsoleteProof !== null
  ) {
    fail(
      branch.name,
      "a branch in neither inventory must be preserved as an open proposal with no proof"
    );
  }
  if (
    branch.proposals.some(
      (proposal) =>
        proposal.observedInitially !== false ||
        proposal.observedFinally === false
    )
  ) {
    fail(
      branch.name,
      "every proposal of a branch in neither inventory is observed only finally"
    );
  }
  const open = branch.proposals.filter((proposal) => proposal.state === "open");
  const record = orphaned as RemoteBranchOrphanedProposalEntry;
  if (
    open.length === 0 ||
    record.openProposals.some((proposal) => proposal.relation !== "source")
  ) {
    fail(
      branch.name,
      "a branch in neither inventory is recorded only for the open merge requests from it"
    );
  }
  assertSourceRelations(branch, open, record);
};

const validateLedgerBranch = (
  branch: RemoteBranchReconciliationEntry,
  receipt: RemoteBranchReconciliationReceipt,
  proof: RemoteBranchAncestryProof | undefined,
  supersession: RemoteBranchSupersession | undefined,
  externalDeletion?: RemoteBranchExternalDeletion,
  orphaned?: RemoteBranchOrphanedProposalEntry
): void => {
  if (!(proof || supersession || externalDeletion)) {
    validateBranch(branch, receipt);
    return;
  }
  assertObserved(branch);
  if (proof && supersession) {
    fail(
      branch.name,
      "a branch cannot carry both merged-head ancestry proof and a supersession approval"
    );
  }
  if (externalDeletion && (proof || supersession)) {
    fail(
      branch.name,
      "a branch deleted outside the run cannot also carry merged-head ancestry proof or a supersession approval"
    );
  }
  if (branch.name === receipt.targetBranch || branch.protected) {
    let kind = "an external deletion record";
    if (proof) {
      kind = "merged-head ancestry proof";
    } else if (supersession) {
      kind = "supersession approval";
    }
    fail(
      branch.name,
      `${kind} cannot apply to the canonical target or a protected branch`
    );
  }
  if (externalDeletion) {
    validateExternalDeletion(branch, externalDeletion, orphaned);
    return;
  }
  if (proof) {
    validateAncestryMerged(branch, proof);
    return;
  }
  if (supersession) {
    validateSuperseded(branch, supersession);
  }
};

const ancestryProofsByBranch = (
  receipt: RemoteBranchReconciliationReceipt,
  proofs: readonly RemoteBranchAncestryProof[]
): Map<string, RemoteBranchAncestryProof> => {
  const byBranch = new Map<string, RemoteBranchAncestryProof>();
  const names = new Set(receipt.branches.map((branch) => branch.name));
  for (const proof of proofs) {
    validateSchemaDocument<RemoteBranchAncestryProof>(
      "remote-branch-ancestry proof",
      ANCESTRY_PROOF_SCHEMA,
      proof
    );
    if (!names.has(proof.branch) || byBranch.has(proof.branch)) {
      throw new SimpleChangesError(
        `Invalid remote branch reconciliation: merged-head ancestry proof for ${proof.branch} must name exactly one ledger branch`,
        EXIT_CODES.validation,
        { guard: "remote-reconciliation-invalid" }
      );
    }
    byBranch.set(proof.branch, proof);
  }
  return byBranch;
};

const externalDeletionsByBranch = (
  receipt: RemoteBranchReconciliationReceipt,
  deletions: readonly RemoteBranchExternalDeletion[]
): Map<string, RemoteBranchExternalDeletion> => {
  const byBranch = new Map<string, RemoteBranchExternalDeletion>();
  const names = new Set(receipt.branches.map((branch) => branch.name));
  for (const deletion of deletions) {
    validateSchemaDocument<RemoteBranchExternalDeletion>(
      "remote-branch external deletion",
      EXTERNAL_DELETION_SCHEMA,
      deletion
    );
    if (!names.has(deletion.branch) || byBranch.has(deletion.branch)) {
      throw new SimpleChangesError(
        `Invalid remote branch reconciliation: external deletion record for ${deletion.branch} must name exactly one ledger branch`,
        EXIT_CODES.validation,
        { guard: "remote-reconciliation-invalid" }
      );
    }
    byBranch.set(deletion.branch, deletion);
  }
  return byBranch;
};

const supersessionsByBranch = (
  receipt: RemoteBranchReconciliationReceipt,
  supersessions: readonly RemoteBranchSupersession[]
): Map<string, RemoteBranchSupersession> => {
  const byBranch = new Map<string, RemoteBranchSupersession>();
  const names = new Set(receipt.branches.map((branch) => branch.name));
  for (const supersession of supersessions) {
    validateSchemaDocument<RemoteBranchSupersession>(
      "remote-branch-supersession approval",
      SUPERSESSION_SCHEMA,
      supersession
    );
    if (!names.has(supersession.branch) || byBranch.has(supersession.branch)) {
      throw new SimpleChangesError(
        `Invalid remote branch reconciliation: supersession approval for ${supersession.branch} must name exactly one ledger branch`,
        EXIT_CODES.validation,
        { guard: "remote-reconciliation-invalid" }
      );
    }
    byBranch.set(supersession.branch, supersession);
  }
  return byBranch;
};

/**
 * Judges one ledger branch exactly as a full receipt would, for a caller that
 * must know before acting whether an entry it has not recorded yet will be
 * accepted. Only the target branch and revision of the receipt matter here.
 */
export const validateLedgerBranchEntry = (
  branch: RemoteBranchReconciliationEntry,
  context: Pick<
    RemoteBranchReconciliationReceipt,
    "targetBranch" | "targetRevision"
  >,
  supersession?: RemoteBranchSupersession
): void => {
  const approval = supersession
    ? supersessionsByBranch(
        { branches: [branch] } as RemoteBranchReconciliationReceipt,
        [supersession]
      ).get(branch.name)
    : undefined;
  validateLedgerBranch(
    branch,
    context as RemoteBranchReconciliationReceipt,
    undefined,
    approval
  );
};

const SPLIT_BRANCH_KEYS = [
  "externalDeletion",
  "mergedHeadAncestry",
  "orphanedProposals",
  "supersession",
] as const;

const splitSupersession = (
  name: string,
  value: unknown
): RemoteBranchSupersession => {
  if (!isRecord(value) || "branch" in value) {
    throw new SimpleChangesError(
      `Invalid remote branch reconciliation: supersession for ${name} must be an object naming initialHeadRevision, replacementRevisions, approvedBy, and reason`,
      EXIT_CODES.validation,
      { guard: "remote-reconciliation-invalid" }
    );
  }
  const approval = validateSchemaDocument<RemoteBranchSupersession>(
    "remote-branch-supersession approval",
    SUPERSESSION_SCHEMA,
    { ...value, branch: name }
  );
  if (!(approval.approvedBy.trim() && approval.reason.trim())) {
    fail(
      approval.branch,
      "supersession requires a nonblank approver and reason"
    );
  }
  return {
    ...approval,
    approvedBy: approval.approvedBy.trim(),
    reason: approval.reason.trim(),
  };
};

const splitExternalDeletion = (
  name: string,
  value: unknown
): RemoteBranchExternalDeletion => {
  if (!isRecord(value) || "branch" in value) {
    throw new SimpleChangesError(
      `Invalid remote branch reconciliation: externalDeletion for ${name} must be an object naming lastHeadRevision`,
      EXIT_CODES.validation,
      { guard: "remote-reconciliation-invalid" }
    );
  }
  return validateSchemaDocument<RemoteBranchExternalDeletion>(
    "remote-branch external deletion",
    EXTERNAL_DELETION_SCHEMA,
    { ...value, branch: name }
  );
};

/**
 * The receipt input may carry `mergedHeadAncestry`, `supersession`, or
 * `externalDeletion` on a branch entry, and `openProposalTargets` at its top
 * level. All are split out
 * before the receipt is validated and embedded in the lease, so the lease
 * keeps the original receipt schema that older clients read. Absent
 * `openProposalTargets` means the targets are unknown, never that none exist.
 */
const splitOrphanedProposals = (
  entry: Record<string, unknown>,
  value: unknown
): RemoteBranchOrphanedProposalEntry => {
  const name = String(entry.name);
  const split = validateSchemaDocument<
    Omit<RemoteBranchOrphanedProposalEntry, "branch" | "lastHeadRevision">
  >("remote-branch orphaned proposals", ORPHANED_SPLIT_SCHEMA, value);
  const head = entry.initialHeadRevision;
  return {
    absence: split.absence,
    branch: name,
    kind: split.kind,
    lastHeadRevision: typeof head === "string" ? head : null,
    openProposals: split.openProposals,
  };
};

export const splitRemoteBranchReconciliationInput = (
  value: unknown
): {
  ancestryProofs: RemoteBranchAncestryProof[];
  externalDeletions: RemoteBranchExternalDeletion[];
  openProposalTargets: RemoteBranchOpenProposalTarget[] | null;
  orphanedProposals: RemoteBranchOrphanedProposalEntry[];
  receipt: unknown;
  supersessions: RemoteBranchSupersession[];
} => {
  if (!(isRecord(value) && Array.isArray(value.branches))) {
    return {
      ancestryProofs: [],
      externalDeletions: [],
      openProposalTargets: null,
      orphanedProposals: [],
      receipt: value,
      supersessions: [],
    };
  }
  const { openProposalTargets: targetsInput, ...receiptValue } = value;
  const openProposalTargets =
    "openProposalTargets" in value
      ? validateSchemaDocument<RemoteBranchOpenProposalTarget[]>(
          "remote-branch-open-targets list",
          OPEN_TARGETS_SCHEMA,
          targetsInput
        )
      : null;
  const ancestryProofs: RemoteBranchAncestryProof[] = [];
  const externalDeletions: RemoteBranchExternalDeletion[] = [];
  const orphanedProposals: RemoteBranchOrphanedProposalEntry[] = [];
  const supersessions: RemoteBranchSupersession[] = [];
  const branches = value.branches.map((branch: unknown) => {
    if (!(isRecord(branch) && SPLIT_BRANCH_KEYS.some((key) => key in branch))) {
      return branch;
    }
    const {
      externalDeletion,
      mergedHeadAncestry,
      orphanedProposals: orphaned,
      supersession,
      ...entry
    } = branch;
    if ("orphanedProposals" in branch) {
      orphanedProposals.push(splitOrphanedProposals(entry, orphaned));
    }
    if ("externalDeletion" in branch) {
      externalDeletions.push(
        splitExternalDeletion(String(entry.name), externalDeletion)
      );
    }
    if ("mergedHeadAncestry" in branch) {
      if (!isRecord(mergedHeadAncestry) || "branch" in mergedHeadAncestry) {
        throw new SimpleChangesError(
          `Invalid remote branch reconciliation: mergedHeadAncestry for ${String(entry.name)} must be an object naming proposalObjectId, initialHeadRevision, and mergedHeadRevision`,
          EXIT_CODES.validation,
          { guard: "remote-reconciliation-invalid" }
        );
      }
      ancestryProofs.push(
        validateSchemaDocument<RemoteBranchAncestryProof>(
          "remote-branch-ancestry proof",
          ANCESTRY_PROOF_SCHEMA,
          { ...mergedHeadAncestry, branch: entry.name }
        )
      );
    }
    if ("supersession" in branch) {
      supersessions.push(splitSupersession(String(entry.name), supersession));
    }
    return entry;
  });
  return {
    ancestryProofs,
    externalDeletions,
    openProposalTargets,
    orphanedProposals: orphanedProposals.sort((left, right) =>
      left.branch < right.branch ? -1 : Number(left.branch > right.branch)
    ),
    receipt: { ...receiptValue, branches },
    supersessions,
  };
};

/**
 * Re-joins an open-targets sidecar with the exact receipt it was recorded
 * for. Unlike the proof sidecars it only ever narrows a report, so a record
 * for another run or receipt reads as unknown targets rather than failing.
 */
export const openProposalTargetsForReceipt = (
  value: unknown,
  runId: string,
  receipt: RemoteBranchReconciliationReceipt
): RemoteBranchOpenProposalTarget[] | null => {
  if (value === null) {
    return null;
  }
  try {
    const record = validateSchema<RemoteBranchOpenTargetsRecord>(
      "remote-branch-open-targets",
      value
    );
    return record.runId === runId &&
      record.receiptDigest === remoteBranchReconciliationDigest(receipt)
      ? record.openProposalTargets
      : null;
  } catch {
    return null;
  }
};

export const remoteBranchReconciliationDigest = (
  receipt: RemoteBranchReconciliationReceipt
): string => sha256Json(receipt);

/**
 * Re-joins a sidecar with the exact receipt it was recorded for. A sidecar for
 * another run or another receipt fails closed instead of being ignored.
 */
export const validateRemoteBranchAncestryRecord = (
  value: unknown,
  runId: string,
  receipt: RemoteBranchReconciliationReceipt
): RemoteBranchAncestryProof[] => {
  const record = validateSchema<RemoteBranchAncestryRecord>(
    "remote-branch-ancestry",
    value
  );
  if (
    record.runId !== runId ||
    record.receiptDigest !== remoteBranchReconciliationDigest(receipt)
  ) {
    throw new SimpleChangesError(
      "Remote-branch ancestry proofs do not match this run's recorded reconciliation receipt; record the final reconciliation again.",
      EXIT_CODES.unsafe,
      { guard: "remote-reconciliation-stale" }
    );
  }
  return record.proofs;
};

/**
 * Re-joins a supersession sidecar with the exact receipt it was recorded for.
 * A sidecar for another run or another receipt fails closed instead of being
 * ignored.
 */
export const validateRemoteBranchSupersessionRecord = (
  value: unknown,
  runId: string,
  receipt: RemoteBranchReconciliationReceipt
): RemoteBranchSupersession[] => {
  const record = validateSchema<RemoteBranchSupersessionRecord>(
    "remote-branch-supersession",
    value
  );
  if (
    record.runId !== runId ||
    record.receiptDigest !== remoteBranchReconciliationDigest(receipt)
  ) {
    throw new SimpleChangesError(
      "Remote-branch supersession approvals do not match this run's recorded reconciliation receipt; record the final reconciliation again.",
      EXIT_CODES.unsafe,
      { guard: "remote-reconciliation-stale" }
    );
  }
  return record.supersessions;
};

/**
 * The branches an external-deletion record names for this exact receipt. The
 * record is read from the file named by the receipt's digest, so it must name
 * the same run and digest; anything else fails closed.
 */
export const externalDeletionsForReceipt = (
  value: unknown,
  runId: string,
  receipt: RemoteBranchReconciliationReceipt
): RemoteBranchExternalDeletion[] => {
  const record = validateSchema<RemoteBranchExternalDeletionRecord>(
    "remote-branch-external-deletions",
    value
  );
  if (
    record.runId !== runId ||
    record.receiptDigest !== remoteBranchReconciliationDigest(receipt)
  ) {
    throw new SimpleChangesError(
      "The remote-branch external deletion record does not match this run's recorded reconciliation receipt; record the final reconciliation again.",
      EXIT_CODES.unsafe,
      { guard: "remote-reconciliation-stale" }
    );
  }
  return record.deletions;
};

/**
 * The orphaned-proposal entries the record names for this exact receipt,
 * read from the file named by the receipt's digest. Like the external
 * deletion record, another run or digest fails closed.
 */
export const orphanedProposalsForReceipt = (
  value: unknown,
  runId: string,
  receipt: RemoteBranchReconciliationReceipt
): RemoteBranchOrphanedProposalEntry[] => {
  const record = validateSchema<RemoteBranchOrphanedProposalsRecord>(
    "remote-branch-orphaned-proposals",
    value
  );
  if (
    record.runId !== runId ||
    record.receiptDigest !== remoteBranchReconciliationDigest(receipt)
  ) {
    throw new SimpleChangesError(
      "The remote-branch orphaned-proposal record does not match this run's recorded reconciliation receipt; record the final reconciliation again.",
      EXIT_CODES.unsafe,
      { guard: "remote-reconciliation-stale" }
    );
  }
  return record.entries;
};

/**
 * What the validator reads beside the receipt: the orphaned-proposal
 * entries (strict) and the open proposal targets, null when unknown.
 */
export interface RemoteBranchValidationContext {
  openProposalTargets?: readonly RemoteBranchOpenProposalTarget[] | null;
  orphanedProposals?: readonly RemoteBranchOrphanedProposalEntry[];
}

const orphanedByBranch = (
  receipt: RemoteBranchReconciliationReceipt,
  entries: readonly RemoteBranchOrphanedProposalEntry[]
): Map<string, RemoteBranchOrphanedProposalEntry> => {
  const byBranch = new Map<string, RemoteBranchOrphanedProposalEntry>();
  for (const entry of entries) {
    validateSchemaDocument<RemoteBranchOrphanedProposalEntry>(
      "remote-branch orphaned proposals",
      ORPHANED_ENTRY_SCHEMA,
      entry
    );
    const branch = receipt.branches.find((item) => item.name === entry.branch);
    // Rule 5: a record entry names one ledger branch of its own shape.
    const shaped =
      entry.kind === "branchless"
        ? branch && isBranchlessShape(branch) && entry.lastHeadRevision === null
        : branch &&
          isExternalDeletionShape(branch) &&
          branch.finalHeadRevision === null &&
          branch.initialHeadRevision !== null &&
          entry.lastHeadRevision === branch.initialHeadRevision;
    if (!shaped || byBranch.has(entry.branch)) {
      throw new SimpleChangesError(
        `Invalid remote branch reconciliation: orphaned-proposal record for ${entry.branch} must name exactly one ledger branch of its own shape`,
        EXIT_CODES.validation,
        { guard: "remote-reconciliation-invalid" }
      );
    }
    byBranch.set(entry.branch, entry);
  }
  return byBranch;
};

/**
 * Rules 3 and 4. A `target` relation must be among the open targets when
 * they are known, and a deletion recorded as proven must not be named by
 * one: a branch an open merge request targets was never shown obsolete.
 */
const validateOpenTargetRelations = (
  receipt: RemoteBranchReconciliationReceipt,
  orphaned: ReadonlyMap<string, RemoteBranchOrphanedProposalEntry>,
  openTargets: readonly RemoteBranchOpenProposalTarget[],
  approvals: ReadonlyMap<string, RemoteBranchSupersession>
): void => {
  for (const entry of orphaned.values()) {
    for (const relation of entry.openProposals) {
      if (
        relation.relation === "target" &&
        !openTargets.some(
          (target) =>
            target.objectId === relation.objectId &&
            target.targetBranch === entry.branch
        )
      ) {
        fail(
          entry.branch,
          `the orphaned-proposal record names open merge request ${relation.objectId} into it, which the recorded open targets do not`
        );
      }
    }
  }
  for (const branch of receipt.branches) {
    const proven =
      branch.finalHeadRevision === null &&
      (branch.disposition === "deleted-merged" ||
        (branch.disposition === "deleted-proven-obsolete" &&
          (branch.obsoleteProof !== null || approvals.has(branch.name))));
    if (
      proven &&
      openTargets.some((target) => target.targetBranch === branch.name)
    ) {
      fail(
        branch.name,
        "an open merge request targets this deleted branch, so its deletion cannot be recorded as proven"
      );
    }
  }
};

export const validateRemoteBranchReconciliation = (
  value: unknown,
  ancestryProofs: readonly RemoteBranchAncestryProof[] = [],
  supersessions: readonly RemoteBranchSupersession[] = [],
  externalDeletions: readonly RemoteBranchExternalDeletion[] = [],
  context: RemoteBranchValidationContext = {}
): RemoteBranchReconciliationReceipt => {
  const receipt = validateSchema<RemoteBranchReconciliationReceipt>(
    "remote-branch-reconciliation",
    value
  );
  const names = receipt.branches.map((branch) => branch.name);
  if (new Set(names).size !== names.length) {
    throw new SimpleChangesError(
      "Invalid remote branch reconciliation: branch names must be unique",
      EXIT_CODES.validation,
      { guard: "remote-reconciliation-invalid" }
    );
  }
  const initialBranchCount = receipt.branches.filter(
    (branch) => branch.initialHeadRevision !== null
  ).length;
  const finalBranchCount = receipt.branches.filter(
    (branch) => branch.finalHeadRevision !== null
  ).length;
  if (
    receipt.initialBranchCount !== initialBranchCount ||
    receipt.finalBranchCount !== finalBranchCount
  ) {
    throw new SimpleChangesError(
      "Invalid remote branch reconciliation: inventory counts must match the accounted branch ledger",
      EXIT_CODES.validation,
      { guard: "remote-reconciliation-invalid" }
    );
  }
  const initialProposalCount = receipt.branches.reduce(
    (total, branch) =>
      total +
      branch.proposals.filter(
        (proposal) => proposal.observedInitially !== false
      ).length,
    0
  );
  const finalProposalCount = receipt.branches.reduce(
    (total, branch) =>
      total +
      branch.proposals.filter((proposal) => proposal.observedFinally !== false)
        .length,
    0
  );
  validatePagination(
    receipt.initialCoverage,
    receipt.initialBranchCount,
    initialProposalCount,
    "initial"
  );
  validateCoverageDigests(receipt);
  validatePagination(
    receipt.finalCoverage,
    receipt.finalBranchCount,
    finalProposalCount,
    "final"
  );
  const proofs = ancestryProofsByBranch(receipt, ancestryProofs);
  const approvals = supersessionsByBranch(receipt, supersessions);
  const external = externalDeletionsByBranch(receipt, externalDeletions);
  const orphaned = orphanedByBranch(receipt, context.orphanedProposals ?? []);
  for (const branch of receipt.branches) {
    // A branch in neither inventory carries no proof or deletion record;
    // with one, the ordinary rules refuse it as unobserved, as before.
    if (
      isBranchlessShape(branch) &&
      !(
        proofs.has(branch.name) ||
        approvals.has(branch.name) ||
        external.has(branch.name)
      )
    ) {
      validateBranchless(branch, receipt, orphaned.get(branch.name));
      continue;
    }
    validateLedgerBranch(
      branch,
      receipt,
      proofs.get(branch.name),
      approvals.get(branch.name),
      external.get(branch.name),
      orphaned.get(branch.name)
    );
  }
  if (context.openProposalTargets) {
    validateOpenTargetRelations(
      receipt,
      orphaned,
      context.openProposalTargets,
      approvals
    );
  }
  if (
    !receipt.branches.some((branch) => branch.name === receipt.targetBranch)
  ) {
    throw new SimpleChangesError(
      "Invalid remote branch reconciliation: canonical target is missing",
      EXIT_CODES.validation,
      { guard: "remote-reconciliation-invalid" }
    );
  }
  return receipt;
};
