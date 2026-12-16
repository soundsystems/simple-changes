import type { AuthoringSidecar } from "./authoring.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { completeChangedPaths } from "./git-complete.ts";
import { sha256Json } from "./hash.ts";
import { readHeldUnits } from "./held-units.ts";
import { locateRepository } from "./inventory.ts";
import {
  assertControllerActive,
  currentTargetRevision,
  gitLabRemoteForTargetRef,
  requireOwnedLease,
  targetUsesGitLab,
  withStateLock,
} from "./loop-lease-core.ts";
import { registeredController } from "./loop-lease-verify.ts";
import {
  type ProposalSource,
  readProposalSources,
} from "./proposal-sources.ts";
import {
  heldLoopLock,
  type ReviewedProposalHead,
  reviewedProposalHeads,
} from "./review-ledger.ts";
import type { ChangeUnit, RepositoryInventory } from "./types.ts";

const operation = "loop queue-status";
const proposalNumber = /^[1-9][0-9]*$/u;
const diffOptions = [
  "--no-renames",
  "--no-ext-diff",
  "--ignore-submodules=none",
] as const;

type UnitStatus =
  | "held"
  | "unit-not-authorized"
  | "source-not-ready"
  | "proposal-not-bound"
  | "review-not-current"
  | "review-scope-mismatch"
  | "preflight-only";

interface StatusContext {
  base: string;
  host: string;
  inventory: RepositoryInventory;
  project: string;
  remote: string;
  reviews: ReadonlyMap<string, ReviewedProposalHead>;
  sources: ProposalSource[];
}

const sameProjectProposal = (id: string, host: string, project: string) => {
  const candidate = id.startsWith("gitlab:") ? id.slice("gitlab:".length) : id;
  const prefix = `${project}!`;
  const qualified = `${host}/${prefix}`;
  const acceptable = host === "gitlab.com" ? [qualified, prefix] : [qualified];
  const matched = acceptable.find((value) => candidate.startsWith(value));
  const numeric = matched ? candidate.slice(matched.length) : "";
  return proposalNumber.test(numeric);
};

const unitReport = (
  unit: ChangeUnit,
  context: StatusContext
): { unit: string; status: UnitStatus; proposal?: string; source?: string } => {
  const result = { unit: unit.id };
  if (unit.status !== "ready") {
    return { ...result, status: "unit-not-authorized" };
  }
  const local = context.inventory.worktrees.find(
    ({ path }) => path === unit.sourceWorktree
  );
  if (
    !(local?.headSha && local.branch) ||
    local.changes.length ||
    local.prunable
  ) {
    return { ...result, status: "source-not-ready" };
  }
  const matches = context.sources.filter(
    (entry) =>
      entry.headSha === local.headSha &&
      entry.sourceBranch === local.branch &&
      entry.remote === context.remote &&
      entry.remoteBranch !== null &&
      sameProjectProposal(entry.proposalId, context.host, context.project)
  );
  const [record] = matches;
  if (!record || matches.length !== 1) {
    return { ...result, status: "proposal-not-bound" };
  }
  const review = context.reviews.get(record.proposalId);
  if (
    !review ||
    review.head !== local.headSha ||
    review.base !== context.base
  ) {
    return {
      ...result,
      proposal: record.proposalId,
      status: "review-not-current",
    };
  }
  const range = completeChangedPaths(
    context.inventory.repository.root,
    "diff",
    diffOptions,
    [`${review.base}...${review.head}`]
  );
  if (sha256Json([...range].sort()) !== sha256Json([...unit.paths].sort())) {
    return {
      ...result,
      proposal: record.proposalId,
      status: "review-scope-mismatch",
    };
  }
  return {
    ...result,
    proposal: record.proposalId,
    source: local.headSha,
    status: "preflight-only",
  };
};

/**
 * Deliberately no outbound provider or CI call. A positive row says a local
 * snapshot qualifies for serial preflight, not that any live check passed.
 */
export const inspectOrderedQueue = (
  repositoryPath: string,
  runId: string,
  agentId: string,
  request?: AuthoringSidecar
) => {
  const { commonGitDirectory } = locateRepository(repositoryPath).repository;
  return withStateLock(commonGitDirectory, operation, () => {
    const { inventory, lease } = requireOwnedLease(
      repositoryPath,
      runId,
      agentId,
      operation
    );
    assertControllerActive(lease);
    const controller = registeredController(lease);
    const scope = lease.shipmentScope;
    if (
      lease.mode !== "ship" ||
      !scope ||
      scope.plan.mode !== "preview" ||
      scope.plan.mutationsAllowed ||
      controller?.agentId !== agentId ||
      !controller.mutationAllowed ||
      controller.path !== inventory.repository.currentCheckout ||
      controller.branch !== inventory.repository.branch
    ) {
      throw new SimpleChangesError(
        "Ordered preflight status requires the scoped Ship controller in its registered checkout.",
        EXIT_CODES.unsafe,
        { guard: "scope-missing" }
      );
    }
    const held = readHeldUnits(lease);
    const base = currentTargetRevision(lease);
    const report = {
      hostedCI: "not-checked",
      liveTargetVerified: false as const,
      localTargetSha: base,
      mergeAuthorized: false as const,
      mode: "preflight-only" as const,
      providerReason:
        "No capable atomic source-and-target provider adapter is registered.",
      runId,
      scopeDigest: scope.planDigest,
      targetRef: lease.targetRef,
    };
    const gitlab = targetUsesGitLab(inventory);
    const identity = gitlab
      ? gitLabRemoteForTargetRef(repositoryPath, lease.targetRef)
      : null;
    const remote = inventory.repository.targetRemote;
    const units = held.map(({ unit }) => ({
      status: "held" as const,
      unit: unit.id,
    }));
    if (!identity || "failure" in identity || !remote) {
      return {
        ...report,
        next: "Verify the target provider/project in the existing serial Ship workflow. Nothing was dispatched.",
        units: [
          ...scope.plan.units
            .filter(({ id }) => !held.some(({ unit }) => unit.id === id))
            .map(({ id }) => ({
              status: "provider-unverified" as const,
              unit: id,
            })),
          ...units,
        ],
      };
    }
    const gate = reviewedProposalHeads(
      heldLoopLock(commonGitDirectory, operation),
      lease.primaryCheckout,
      {
        historicalProviderReads: "disabled",
        ...(request === undefined ? {} : { request }),
      }
    );
    const observer: StatusContext = {
      base,
      host: identity.hostname,
      inventory,
      project: identity.project,
      remote,
      reviews: new Map(gate.heads.map((entry) => [entry.proposalId, entry])),
      sources: readProposalSources(commonGitDirectory),
    };
    const reports = scope.plan.units
      .filter(({ id }) => !held.some(({ unit }) => unit.id === id))
      .map((unit) => unitReport(unit, observer));
    return {
      ...report,
      localInputDigest: sha256Json({
        base,
        held: held.map(({ holdDigest }) => holdDigest),
        reports,
        scope: scope.planDigest,
      }),
      next: "Use the existing serial Ship workflow after rechecking the actual source, live target, held units, independent review, and current CI. Do not reuse preflight as merge-ready evidence.",
      providerReason:
        "GitLab merge SHA pins only the source. Exact target speculation is unavailable.",
      units: [...reports, ...units],
    };
  });
};
