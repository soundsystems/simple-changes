import { observeGitLabProtectedTarget } from "../adapters/gitlab-remote-inventory.ts";
import { captureInventory } from "./inventory.ts";
import { gitLabRemoteForTargetRef } from "./loop-lease-core.ts";
import { runGit } from "./process.ts";
import { withReadOnlyGit } from "./read-only-git.ts";

const GITLAB_PROPOSAL =
  /^gitlab:([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)!([1-9][0-9]*)$/u;

export interface GitLabPublication {
  environment: NodeJS.ProcessEnv;
  glab: string;
  projectId: number;
  targetRef: string;
}

/** Select only the canonical target configured in this repository. Never
 * interpret fields from the waiver or proposal record as provider evidence. */
export const observeHistoricalProtectedTarget = (
  repository: string,
  proposal: string,
  head: string,
  base: string,
  expectedTargetRef?: string,
  publication?: GitLabPublication
): string | null => {
  try {
    // Capture before the read-only Git scope installs its own Git settings.
    const environment = publication?.environment ?? { ...process.env };
    return withReadOnlyGit(() => {
      const match = GITLAB_PROPOSAL.exec(proposal);
      if (!match) {
        return null;
      }
      const { primaryCheckout: primary, currentCheckout: checkout } =
        captureInventory(repository).repository;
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
        (publication && publication.targetRef !== ref) ||
        (expectedTargetRef !== undefined &&
          expectedTargetRef !== ref &&
          expectedTargetRef !== `refs/heads/${branch}`) ||
        runGit(primary, ["check-ref-format", ref], true).exitCode !== 0
      ) {
        return null;
      }
      const [, project, iid] = match;
      const matchesRemote = () =>
        [...new Set([primary, checkout])].every((cwd) => {
          const origin = gitLabRemoteForTargetRef(cwd, ref);
          return (
            !("failure" in origin) &&
            origin.hostname === "gitlab.com" &&
            origin.project === project
          );
        });
      if (!(project && matchesRemote())) {
        return null;
      }
      // A known local remote-tracking revision must agree before making any
      // provider call, but is never itself evidence that the branch is protected.
      const before = runGit(
        primary,
        ["show-ref", "--verify", "--hash", ref],
        true
      );
      if (before.exitCode || before.stdout !== `${base}\n`) {
        return null;
      }
      // The adapter first samples its clock after configuration, immediately
      // before reading evidence. Include the local recheck in that same window.
      let providerStartedAt = Number.NaN;
      const evidenceClock = () => {
        if (Number.isNaN(providerStartedAt)) {
          providerStartedAt = performance.now();
        }
        return Date.now();
      };
      const target = observeGitLabProtectedTarget(
        {
          base,
          branch,
          environment,
          ...(publication && {
            glab: publication.glab,
            projectId: publication.projectId,
          }),
          head,
          hostname: "gitlab.com",
          iid: Number(iid),
          project,
          workingDirectory: checkout,
        },
        undefined,
        evidenceClock
      );
      const after = runGit(
        primary,
        ["show-ref", "--verify", "--hash", ref],
        true
      );
      return after.exitCode === 0 &&
        after.stdout === `${base}\n` &&
        matchesRemote() &&
        captureInventory(primary).targetRef === targetRef &&
        performance.now() - providerStartedAt < 10_000
        ? target
        : null;
    });
  } catch {
    return null;
  }
};
