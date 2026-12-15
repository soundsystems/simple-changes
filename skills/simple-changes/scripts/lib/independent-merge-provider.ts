import { captureInventory, locateRepository } from "./inventory.ts";
import {
  assertMatchingRun,
  requireLease,
  targetUsesGitLab,
  withLoopStateLock,
} from "./loop-lease-core.ts";

// Capabilities here describe implemented conditional merge dispatchers, not
// provider API availability. No current adapter implements both conditions.
export const inspectIndependentMergeProvider = (
  repositoryPath: string,
  runId: string
) => {
  const { commonGitDirectory } = locateRepository(repositoryPath).repository;
  return withLoopStateLock(
    commonGitDirectory,
    "inspect independent merge",
    () => {
      const inventory = captureInventory(repositoryPath);
      const lease = requireLease(inventory);
      assertMatchingRun(lease, runId);
      const gitlab = targetUsesGitLab(inventory);
      return {
        allowed: false as const,
        reason: "atomic-target-unavailable" as const,
        runId: lease.runId,
        targetGuard: gitlab ? ("source-only" as const) : ("unknown" as const),
        targetRef: inventory.targetRef,
      };
    }
  );
};
