import { staleClaimRecoveryCommands } from "./loop-lease-verify.ts";
import type { LoopLease, LoopViolation } from "./types.ts";

/**
 * The steps that resolve each manifest violation, in the order `loop status`
 * prints them. Shared by `loop status` and the finalization receipt's next
 * step, so both name the same command.
 */
export const violationGuidanceCommands = (
  lease: LoopLease,
  violations: readonly LoopViolation[]
): string[] => {
  const commands: string[] = [];
  const add = (command: string): void => {
    if (!commands.includes(command)) {
      commands.push(command);
    }
  };
  const codes = new Set(violations.map((violation) => violation.code));
  if (codes.has("unregistered-worktree")) {
    add(
      `simple-changes loop rebaseline --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --approved-by <user> --reason <why>`
    );
  }
  // An override cannot resolve a path whose coordination link is stale; its
  // printed claim, pause, and accept steps below do.
  const stalePaths = new Set(
    violations
      .filter((violation) => violation.code === "coordination-claim-stale")
      .map((violation) => violation.path)
  );
  for (const violation of violations) {
    if (
      violation.code === "preserved-worktree-changed" &&
      !stalePaths.has(violation.path)
    ) {
      add(
        `simple-changes loop allow --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --worktree ${violation.path} --status-digest ${violation.changeDigest ?? "<digest>"} --approved-by <user> --reason <why>`
      );
    }
  }
  if (codes.has("missing-preserved-worktree")) {
    add(
      `simple-changes loop retire-absent-worktree --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --worktree <path> --approved-by <user> --reason <why>`
    );
  }
  if (
    codes.has("missing-preserved-worktree") ||
    codes.has("missing-retained-worktree")
  ) {
    add(
      `simple-changes loop dispose-worktree --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --worktree <path> --status-digest <digest> --approved-by <user> --reason <why>`
    );
  }
  if (codes.has("incomplete-worktree-preparation")) {
    add(
      `simple-changes prepare-agent --run-id ${lease.runId} --agent-id <agent> --purpose <purpose>`
    );
  }
  // Keep every step: two checkouts each need their own accepted receipt.
  commands.push(...staleClaimRecoveryCommands(violations));
  if (
    codes.has("remote-destination-changed") ||
    codes.has("remote-destination-rebind-required")
  ) {
    add(
      "Restore the exact recorded Git remote destinations, or relinquish this controller and start a current one."
    );
  }
  if (codes.has("common-git-directory-mismatch")) {
    add(
      "Re-run this command from a checkout of the repository that owns the active loop."
    );
  }
  return commands;
};
