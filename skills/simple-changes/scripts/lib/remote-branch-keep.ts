import { sha256Json } from "./hash.ts";
import type {
  RemoteBranchOpenProposalTarget,
  RemoteBranchReconciliationEntry,
  RemoteBranchReconciliationReceipt,
} from "./types.ts";

/** An explicit keep is instruction to leave an exact branch alone, not proof of obsolescence. */
export interface RemoteBranchKeepScope {
  headRevision: string;
  name: string;
  protected: boolean;
  scopeDigest: string;
}

export interface RemoteBranchKeepDecision extends RemoteBranchKeepScope {
  approvedBy: string;
  reason: string;
}

type RepositoryScope = Pick<
  RemoteBranchReconciliationReceipt,
  "project" | "provider" | "targetBranch"
>;

const byId = (a: { objectId: string }, b: { objectId: string }): number =>
  a.objectId < b.objectId ? -1 : Number(a.objectId > b.objectId);

/**
 * Bind only the relevant branch state, not observations of other branches or
 * the target commit. Incomplete incoming MR scope cannot prove a keep current.
 */
export const remoteBranchKeepScope = (
  entry: RemoteBranchReconciliationEntry,
  repository: RepositoryScope,
  openTargets: readonly RemoteBranchOpenProposalTarget[] | null
): RemoteBranchKeepScope | null => {
  if (!entry.finalHeadRevision || openTargets === null) {
    return null;
  }
  const scope = {
    headRevision: entry.finalHeadRevision,
    name: entry.name,
    protected: entry.protected,
  };
  const outgoing = entry.proposals
    .filter((proposal) => proposal.observedFinally !== false)
    .map(({ headRevision, objectId, state }) => ({
      headRevision,
      objectId,
      state,
    }))
    .sort(byId);
  const incoming = openTargets
    .filter(({ targetBranch }) => targetBranch === entry.name)
    .map(({ objectId }) => ({ objectId }))
    .sort(byId);
  return {
    ...scope,
    scopeDigest: sha256Json({
      incoming,
      outgoing,
      project: repository.project,
      provider: repository.provider,
      targetBranch: repository.targetBranch,
      ...scope,
    }),
  };
};

export const matchesRemoteKeepScope = (
  scope: RemoteBranchKeepScope | null,
  keep: RemoteBranchKeepDecision
): boolean =>
  scope !== null &&
  scope.headRevision === keep.headRevision &&
  scope.name === keep.name &&
  scope.protected === keep.protected &&
  scope.scopeDigest === keep.scopeDigest;
