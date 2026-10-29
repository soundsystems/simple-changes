import { remoteIsConfigured } from "./git-complete.ts";
import { runGit } from "./process.ts";
import { commitEquivalenceAgainstTarget } from "./worktree-equivalence.ts";

export const PATCH_EQUIVALENCE_MAX_COMMITS = 200;

export type TargetContainmentMethod = "target-contained" | "patch-equivalent";

/**
 * The third way a local checkout may be removed, after the two Git proofs:
 * a reviewed replacement lineage receipt that maps every unique source commit
 * to replacement commits already in the target, verified against live Git
 * (see `replacement-lineage.ts`). It is never inferred; only an explicit
 * `--lineage-receipt` input to `prune` or `worktree cleanup` selects it.
 */
export const REVIEWED_REPLACEMENT_METHOD = "reviewed-replacement" as const;

export type LocalRemovalMethod =
  | TargetContainmentMethod
  | typeof REVIEWED_REPLACEMENT_METHOD;

export interface TargetContainmentAudit {
  exceededMaxCommits: boolean;
  method: TargetContainmentMethod | null;
}

export const targetContainsRevision = (
  repositoryPath: string,
  targetRevision: string,
  revision: string | null,
  environment: Record<string, string> = {}
): boolean =>
  Boolean(
    revision &&
      runGit(
        repositoryPath,
        [
          "merge-base",
          "--is-ancestor",
          `${revision}^{commit}`,
          `${targetRevision}^{commit}`,
        ],
        true,
        environment
      ).exitCode === 0
  );

/**
 * One-pass containment for advisory evidence such as shipment-hold release and
 * ready-receipt freshness: exact ancestry, or no commit of `revision` left
 * unmatched by patch ID in the target. Merge commits never match a patch ID,
 * so a branch carrying one stays uncontained unless ancestry proves it. Unlike
 * the cleanup audit below, it costs at most two Git calls on any history.
 */
export const revisionContainmentMethod = (
  repositoryPath: string,
  targetRevision: string,
  revision: string
): TargetContainmentMethod | null => {
  if (targetContainsRevision(repositoryPath, targetRevision, revision)) {
    return "target-contained";
  }
  const unmatched = runGit(
    repositoryPath,
    [
      "rev-list",
      "--cherry-pick",
      "--right-only",
      "--count",
      `${targetRevision}...${revision}`,
    ],
    true
  );
  return unmatched.exitCode === 0 && unmatched.stdout.trim() === "0"
    ? "patch-equivalent"
    : null;
};

/**
 * The single containment proof every cleanup path shares: a revision counts as
 * contained only when the refreshed target reaches it by exact ancestry, or
 * when every one of its unique commits has a patch-equivalent commit in the
 * target. Anything beyond the commit bound is reported, never assumed.
 */
export const targetContainmentAudit = (
  repositoryPath: string,
  targetRevision: string,
  revision: string | null,
  targetPatchIdCache?: Map<string, Map<string, string>>
): TargetContainmentAudit => {
  if (!revision) {
    return { exceededMaxCommits: false, method: null };
  }
  if (targetContainsRevision(repositoryPath, targetRevision, revision)) {
    return { exceededMaxCommits: false, method: "target-contained" };
  }
  const equivalence = commitEquivalenceAgainstTarget(
    repositoryPath,
    revision,
    targetRevision,
    { maxCommits: PATCH_EQUIVALENCE_MAX_COMMITS, targetPatchIdCache }
  );
  if (equivalence.exceededMaxCommits) {
    return { exceededMaxCommits: true, method: null };
  }
  if (
    equivalence.mergeBase !== null &&
    equivalence.commitCount > 0 &&
    equivalence.fullyMatched
  ) {
    return { exceededMaxCommits: false, method: "patch-equivalent" };
  }
  return { exceededMaxCommits: false, method: null };
};

/**
 * The local branch a target such as `origin/main` stands for, which cleanup
 * never removes. Whether the part before a slash is a remote is answered by
 * Git's exit code for each such part, shortest first, never by a listing of
 * remotes: a listing lost or cut short would read `origin/main` as a local
 * branch name and leave the real target branch unprotected.
 */
export const localBranchForTargetRef = (
  primaryCheckout: string,
  targetRef: string
): string | null => {
  if (targetRef.startsWith("refs/heads/")) {
    return targetRef.slice("refs/heads/".length);
  }
  if (targetRef.startsWith("refs/remotes/")) {
    const remoteRef = targetRef.slice("refs/remotes/".length);
    const separator = remoteRef.indexOf("/");
    return separator === -1 ? null : remoteRef.slice(separator + 1);
  }
  for (
    let separator = targetRef.indexOf("/");
    separator > 0;
    separator = targetRef.indexOf("/", separator + 1)
  ) {
    if (remoteIsConfigured(primaryCheckout, targetRef.slice(0, separator))) {
      return targetRef.slice(separator + 1);
    }
  }
  return targetRef;
};

export interface ContainedBranchCandidate {
  name: string;
  sha: string;
}

export interface ContainedBranchRemoval {
  branch: string;
  method: TargetContainmentMethod;
  sha: string;
}

export interface ContainedBranchPreservation {
  branch: string;
  reason: string;
}

export interface ContainedBranchDeletionResult {
  errors: string[];
  preserved: ContainedBranchPreservation[];
  removed: ContainedBranchRemoval[];
}

export interface ContainedBranchDeletionOptions {
  branches: readonly ContainedBranchCandidate[];
  dryRun?: boolean;
  repositoryPath: string;
  targetPatchIdCache?: Map<string, Map<string, string>>;
  targetRevision: string;
}

/**
 * Delete already-eligible local branches whose unique commits the refreshed
 * target contains. Callers decide eligibility (never the target, never
 * attached to a worktree, never protected by a live lease); this function only
 * proves containment and performs the exact-old-value ref deletion, so every
 * cleanup path deletes branches on identical evidence.
 */
export const deleteTargetContainedBranches = (
  options: ContainedBranchDeletionOptions
): ContainedBranchDeletionResult => {
  const result: ContainedBranchDeletionResult = {
    errors: [],
    preserved: [],
    removed: [],
  };
  const targetPatchIdCache =
    options.targetPatchIdCache ?? new Map<string, Map<string, string>>();
  for (const branch of options.branches) {
    const containment = targetContainmentAudit(
      options.repositoryPath,
      options.targetRevision,
      branch.sha,
      targetPatchIdCache
    );
    if (containment.exceededMaxCommits) {
      result.errors.push(
        `Skipped the patch-equivalence audit for branch ${branch.name}: it is more than ${PATCH_EQUIVALENCE_MAX_COMMITS} commits ahead of the target. The branch was preserved.`
      );
      result.preserved.push({
        branch: branch.name,
        reason: `The branch is more than ${PATCH_EQUIVALENCE_MAX_COMMITS} commits ahead of the target, so its patch-equivalence audit was skipped.`,
      });
      continue;
    }
    if (!containment.method) {
      result.preserved.push({
        branch: branch.name,
        reason:
          "The branch has commits that are neither contained in nor patch-equivalent to the refreshed target. Run branch audit --head <branch> --target <target> before treating it as unshipped; a replacement may have changed patch IDs during review.",
      });
      continue;
    }
    if (options.dryRun) {
      result.removed.push({
        branch: branch.name,
        method: containment.method,
        sha: branch.sha,
      });
      continue;
    }
    const deleted = runGit(
      options.repositoryPath,
      ["update-ref", "-d", `refs/heads/${branch.name}`, branch.sha],
      true
    );
    if (deleted.exitCode !== 0) {
      result.errors.push(
        `Could not delete proven target-contained branch ${branch.name}: ${deleted.stderr.trim() || deleted.stdout.trim()}`
      );
      result.preserved.push({
        branch: branch.name,
        reason: "The branch reference could not be deleted.",
      });
      continue;
    }
    result.removed.push({
      branch: branch.name,
      method: containment.method,
      sha: branch.sha,
    });
    runGit(
      options.repositoryPath,
      ["config", "--remove-section", `branch.${branch.name}`],
      true
    );
  }
  return result;
};
