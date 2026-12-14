import { resolve } from "node:path";
import { targetContainsRevision } from "./cleanup-core.ts";
import { sha256Json } from "./hash.ts";
import { isLossyName } from "./inventory.ts";
import {
  currentTargetRevision,
  nothingAtPath,
  readImmutableRecoveryEvent,
  recoveryHistoryDirectory,
  retirementForRegistration,
} from "./loop-lease-core.ts";
import { runGit } from "./process.ts";
import type {
  LoopLease,
  LoopWorktreeLease,
  RepositoryInventory,
} from "./types.ts";
import { readCoordinationDocumentFromCommonDirectory } from "./worktree-coordination.ts";

// Retention is not delivery. Only a vanished, explicitly retained checkout
// with no remaining claim and no unique committed work can be accounted for.
export const retainedProof = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  item: LoopWorktreeLease,
  targetRevision: string
) => {
  const { branch, baselineHeadSha, path, retention } = item;
  if (
    item.role !== "retained" ||
    item.createdByRun ||
    !retention ||
    path === lease.primaryCheckout ||
    !baselineHeadSha ||
    !nothingAtPath(path) ||
    inventory.worktrees.some((w) => w.path === path) ||
    (branch !== null && isLossyName(branch))
  ) {
    return null;
  }
  if (
    readCoordinationDocumentFromCommonDirectory(
      lease.commonGitDirectory
    ).claims.some((c) => c.path === path && c.state !== "released")
  ) {
    return null;
  }
  // A same-named tag changes refname:short to heads/<name>. Only the
  // full local branch name matches what the checkout recorded. A missing
  // inventory entry alone is not evidence that the ref disappeared.
  const branchHeadSha =
    inventory.branches.find((b) => b.exactName === branch)?.sha ?? null;
  if (
    branch !== null &&
    branchHeadSha === null &&
    runGit(
      lease.primaryCheckout,
      ["show-ref", "--exists", `refs/heads/${branch}`],
      true
    ).exitCode !== 2
  ) {
    return null;
  }
  if (
    !targetContainsRevision(
      lease.primaryCheckout,
      targetRevision,
      baselineHeadSha
    ) ||
    (branchHeadSha &&
      !targetContainsRevision(
        lease.primaryCheckout,
        targetRevision,
        branchHeadSha
      ))
  ) {
    return null;
  }
  return {
    baselineHeadSha,
    branchHeadSha,
    method: "target-contained",
    retention,
    targetRevision,
  };
};

export const retiredRetainedCheckout = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  item: LoopWorktreeLease
): boolean => {
  const retirement = retirementForRegistration(lease, item);
  if (
    !retirement ||
    retirement.approvedBy === retirement.actorAgentId ||
    retirement.branch !== item.branch ||
    retirement.targetRef !== lease.targetRef
  ) {
    return false;
  }
  try {
    const proof = retainedProof(
      lease,
      inventory,
      item,
      currentTargetRevision(lease)
    );
    if (!proof) {
      return false;
    }
    const event = readImmutableRecoveryEvent<{
      runId: string;
      retirement: unknown;
      proof: unknown;
    }>(
      resolve(
        recoveryHistoryDirectory(lease.commonGitDirectory, lease.runId),
        `worktree-retirement-${sha256Json(retirement)}.json`
      )
    );
    return (
      event.runId === lease.runId &&
      sha256Json(event.retirement) === sha256Json(retirement) &&
      sha256Json(event.proof) ===
        sha256Json({ ...proof, targetRevision: retirement.targetRevision })
    );
  } catch {
    return false;
  }
};
