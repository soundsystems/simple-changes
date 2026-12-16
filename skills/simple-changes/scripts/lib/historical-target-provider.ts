import { observeGitLabProtectedTarget } from "../adapters/gitlab-remote-inventory.ts";
import { captureInventory } from "./inventory.ts";
import { gitLabRemoteForTargetRef } from "./loop-lease-core.ts";
import { runGit } from "./process.ts";
import { withReadOnlyGit } from "./read-only-git.ts";

const GITLAB_PROPOSAL =
  /^gitlab:([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)!([1-9][0-9]*)$/u;

/** Select only the canonical target configured in this repository. Never
 * interpret fields from the waiver or proposal record as provider evidence. */
export const observeHistoricalProtectedTarget = (
  repository: string,
  proposal: string,
  head: string,
  base: string,
  expectedTargetRef?: string
): string | null => {
  try {
    return withReadOnlyGit(() => {
      const match = GITLAB_PROPOSAL.exec(proposal);
      if (!match) {
        return null;
      }
      const primary = captureInventory(repository).repository.primaryCheckout;
      const inventory = captureInventory(primary);
      const {
        repository: { targetRemote: remote },
        targetRef,
      } = inventory;
      if (!(remote && targetRef.startsWith(`${remote}/`))) {
        return null;
      }
      const prefix = `refs/remotes/${remote}/`;
      const branch = targetRef.slice(remote.length + 1);
      const ref = `${prefix}${branch}`;
      if (
        !branch ||
        (expectedTargetRef !== undefined &&
          expectedTargetRef !== ref &&
          expectedTargetRef !== `refs/heads/${branch}`) ||
        runGit(primary, ["check-ref-format", ref], true).exitCode !== 0
      ) {
        return null;
      }
      const origin = gitLabRemoteForTargetRef(primary, ref);
      if (
        "failure" in origin ||
        origin.hostname !== "gitlab.com" ||
        origin.project !== match[1]
      ) {
        return null;
      }
      // A known local remote-tracking revision must agree before making any
      // provider call, but is never itself evidence that the branch is protected.
      const before = runGit(
        primary,
        ["show-ref", "--verify", "--hash", ref],
        true
      );
      if (before.exitCode || before.stdout.trim() !== base) {
        return null;
      }
      const providerStartedAt = performance.now();
      const target = observeGitLabProtectedTarget({
        base,
        branch,
        head,
        hostname: origin.hostname,
        iid: Number(match[2]),
        project: origin.project,
        workingDirectory: primary,
      });
      const after = runGit(
        primary,
        ["show-ref", "--verify", "--hash", ref],
        true
      );
      const remoteAfter = gitLabRemoteForTargetRef(primary, ref);
      return after.exitCode === 0 &&
        after.stdout.trim() === base &&
        !("failure" in remoteAfter) &&
        remoteAfter.hostname === origin.hostname &&
        remoteAfter.project === origin.project &&
        captureInventory(primary).targetRef === targetRef &&
        performance.now() - providerStartedAt < 10_000
        ? target
        : null;
    });
  } catch {
    return null;
  }
};
