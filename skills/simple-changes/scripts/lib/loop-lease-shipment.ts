import { createHash } from "node:crypto";
import { lstatSync, readlinkSync } from "node:fs";
import { resolve } from "node:path";
import { targetContainsRevision } from "./cleanup-core.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import {
  completeChangedPaths,
  completeLine,
  LostGitAnswerError,
} from "./git-complete.ts";
import { sha256Json } from "./hash.ts";
import { readHeldUnits } from "./held-units.ts";
import { captureInventory, locateRepository } from "./inventory.ts";
import {
  assertControllerActive,
  controllerLifecycle,
  createReceiptSidecar,
  currentTargetRevision,
  effectiveShipmentScopeFrozenAt,
  type LoopLockWait,
  matchingOverride,
  ownerProcessEvidence,
  PRESERVED_SOURCE_HANDOFF_DIRECTORY,
  PRESERVED_SOURCE_INSTANCES_DIRECTORY,
  PRESERVED_SOURCE_OVERRIDE_DIRECTORY,
  readControllerBinding,
  readStoredReceiptSidecar,
  requiredRunId,
  requiredText,
  requireLease,
  resolvedCurrentTargetRevision,
  type StoredReceiptSidecar,
  scopeInvariantDigest,
  withLoopStateLockBounded,
  withMutationEvidence,
  writeLease,
  writeReceiptSidecar,
} from "./loop-lease-core.ts";
import {
  registeredController,
  unmutatedCloseReady,
  verificationAgainst,
} from "./loop-lease-verify.ts";
import { assertSafeRelativePath } from "./path-safety.ts";
import { validatePlanConservation } from "./planner.ts";
import {
  type PreservedSourceHandoffCopy,
  preservedSourceHandoffFailure,
} from "./preserved-source-handoff.ts";
import {
  boundOutcomeDigest,
  preservedSourceOverrideFailure,
  splitShipmentOutcomeInput,
} from "./preserved-source-override.ts";
import { runGit, runGitWithInput } from "./process.ts";
import {
  boundInstancesRecord,
  type ControllerParty,
  commitAttestations,
  controllerParties,
  instanceIndependence,
  type PreservedSourceEntry,
  preservedSourceEntries,
  preservedSourceInstancesRecord,
  sameInstanceEvidence,
} from "./receipt-instances.ts";
import type { RefusalGuardId } from "./refusal-guards.ts";
import {
  type ExecutingIdentityInput,
  executingIdentity,
  type RuntimeIdentity,
} from "./review-ledger.ts";
import { validateSchema } from "./schema.ts";
import { sourceWorktreeDelta } from "./source-worktree-delta.ts";
import type {
  ChangePlan,
  HeldUnitHold,
  LoopLease,
  LoopVerification,
  PreservedSourceHandoffReceipt,
  PreservedSourceOverrideReceipt,
  RepositoryInventory,
  ShipmentOutcomeReceipt,
} from "./types.ts";
import {
  claimSessionMarks,
  readCoordinationDocumentFromCommonDirectory,
  withWorktreeCoordinationLock,
} from "./worktree-coordination.ts";

const TRAILING_STOP = /\.$/u;

export const LS_TREE_ENTRY_PATTERN = /^(\d+)\s+(blob|commit)\s+([0-9a-f]+)\t/u;

export interface ShipmentScopeReceipt {
  includedPaths: number;
  planDigest: string;
  preservedPaths: number;
  recordedAt: string;
  runId: string;
  summary: string;
}

const shipmentScopeSummary = (
  plan: ChangePlan,
  inventory: RepositoryInventory
): string => {
  const includedPaths = plan.units.reduce(
    (count, unit) => count + unit.paths.length,
    0
  );
  const preservedPaths = plan.preserved.reduce(
    (count, item) => count + item.paths.length,
    0
  );
  const branchFor = (worktreePath: string): string => {
    const worktree = inventory.worktrees.find(
      (candidate) => candidate.path === worktreePath
    );
    return (
      worktree?.branch ??
      (worktree?.headSha
        ? `detached@${worktree.headSha.slice(0, 8)}`
        : "detached")
    );
  };
  const lines = [
    `Pre-ship scope: ${plan.units.length} work item(s), ${includedPaths} changed path(s).`,
    "Included:",
    ...plan.units.map(
      (unit) =>
        `- ${unit.title}: ${unit.outcome} Branch ${branchFor(unit.sourceWorktree)}; worktree ${unit.sourceWorktree}.`
    ),
  ];
  if (plan.preserved.length > 0) {
    lines.push(
      "Preserved:",
      ...plan.preserved.map(
        (item) =>
          `- ${item.reason} Branch ${branchFor(item.worktreePath)}; worktree ${item.worktreePath}.`
      )
    );
  }
  if (plan.exclusions.length > 0) {
    lines.push(
      "Excluded:",
      ...plan.exclusions.map(
        (item) =>
          `- ${item.path}: ${item.reason}${item.worktreePath ? ` Worktree ${item.worktreePath}.` : ""}`
      )
    );
  }
  lines.push(
    `${preservedPaths} path(s) preserved; ${plan.exclusions.length} path(s) explicitly excluded. No changed path is unaccounted for.`
  );
  return lines.join("\n");
};

const worktreeSourceEntry = (
  worktreePath: string,
  path: string
): string | null => {
  assertSafeRelativePath(worktreePath, path);
  const absolutePath = resolve(worktreePath, path);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  if (stat.isDirectory()) {
    const revision = runGit(absolutePath, ["rev-parse", "HEAD"], true);
    return revision.exitCode === 0
      ? `160000:commit:${revision.stdout.trim()}`
      : null;
  }
  let objectId: string;
  if (stat.isSymbolicLink()) {
    const target = readlinkSync(absolutePath, { encoding: "buffer" });
    const objectFormat = runGit(worktreePath, [
      "rev-parse",
      "--show-object-format",
    ]).stdout.trim();
    objectId = createHash(objectFormat)
      .update(`blob ${target.byteLength}\0`)
      .update(target)
      .digest("hex");
  } else {
    objectId = runGit(worktreePath, [
      "hash-object",
      `--path=${path}`,
      "--",
      path,
    ]).stdout.trim();
  }
  const executable = stat.mode
    .toString(8)
    .slice(-3)
    .split("")
    .some((digit) => Number(digit) % 2 === 1);
  let mode = "100644";
  if (stat.isSymbolicLink()) {
    mode = "120000";
  } else if (executable) {
    mode = "100755";
  }
  return `${mode}:blob:${objectId}`;
};

const shortRevision = (revision: string | null): string =>
  revision ? revision.slice(0, 12) : "(unresolved)";

// A lease records these at `loop start`. Without them it predates scoped
// record-scope checks, and its first scope keeps the whole-inventory rule.
const hasScopedOpeningInvariants = (
  lease: LoopLease
): lease is LoopLease & {
  openingInvariantDigest: string;
  openingWorktrees: NonNullable<LoopLease["openingWorktrees"]>;
} => Boolean(lease.openingInvariantDigest && lease.openingWorktrees);

// A first scope can still be recorded only by an active controller of a run
// that owes one and has not frozen it by relinquishing.
const owesFirstScope = (lease: LoopLease): boolean =>
  lease.shipmentScopeRequired === true &&
  !lease.shipmentScope &&
  !effectiveShipmentScopeFrozenAt(lease) &&
  controllerLifecycle(lease).status === "active";

/**
 * Describes how a worktree differs from the exact state `loop start` saw, or
 * returns null when its branch, head, and content digest are all unchanged.
 * A first shipment scope may only package bytes that were present then.
 */
const openingWorktreeDrift = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  path: string
): string | null => {
  const opening = lease.openingWorktrees?.find(
    (worktree) => worktree.path === path
  );
  if (!opening) {
    return "it was not in the loop-start inventory";
  }
  const current = inventory.worktrees.find(
    (worktree) => worktree.path === path
  );
  if (!current) {
    return "it is missing";
  }
  if (current.branch !== opening.branch) {
    return `its branch moved from ${opening.branch ?? "(detached)"} to ${current.branch ?? "(detached)"}`;
  }
  if (current.headSha !== opening.headSha) {
    return `its head moved from ${shortRevision(opening.headSha)} to ${shortRevision(current.headSha)}`;
  }
  if (current.changeDigest !== opening.changeDigest) {
    return "its staged, unstaged, or untracked content changed";
  }
  return null;
};

/**
 * The first plan-independent reason a first shipment scope can no longer be
 * recorded, or null. Unrelated changes (claimed authors' edits and commits,
 * other branches, stashes, late claimed worktrees) do not count: the plan
 * accounts for them from the current inventory. What still counts is a moved
 * target, changed policy, capabilities, remote bindings or target binding, and
 * a changed controller checkout. A lease that predates these invariants keeps
 * the old rule: the whole-repository inventory must equal its opening digest.
 */
const openingScopeFailure = (
  lease: LoopLease,
  inventory: RepositoryInventory
): string | null => {
  if (!hasScopedOpeningInvariants(lease)) {
    return inventory.baselineDigest === lease.baselineDigest
      ? null
      : `Shipment scope must match the exact unchanged opening repository inventory: loop ${lease.runId} predates scoped record-scope checks, and the repository changed after it started.`;
  }
  const targetRevision = resolvedCurrentTargetRevision(lease);
  if (targetRevision !== lease.targetRevision) {
    return `Target ${lease.targetRef} moved from ${shortRevision(lease.targetRevision)} to ${shortRevision(targetRevision)} after loop ${lease.runId} started, so a first shipment scope can no longer be recorded against the pinned target revision.`;
  }
  if (scopeInvariantDigest(inventory) !== lease.openingInvariantDigest) {
    return `Repository policy, discovered capabilities, remote bindings, or the target binding changed after loop ${lease.runId} started, so a first shipment scope can no longer be recorded.`;
  }
  const controller = registeredController(lease);
  const controllerDrift = controller
    ? openingWorktreeDrift(lease, inventory, controller.path)
    : "no controller checkout is registered";
  if (controllerDrift) {
    return `Controller checkout ${controller?.path ?? "(none)"} changed after loop ${lease.runId} started: ${controllerDrift}. Scoped source bytes must be the ones registered at loop start.`;
  }
  return null;
};

// The next step after a first scope is refused for a reason the plan cannot
// fix. Only a run with no mutation evidence may close through `loop end`; any
// other run must relinquish through finalization and be replanned.
const firstScopeRecoveryStep = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  verification: LoopVerification
): string => {
  if (unmutatedCloseReady(lease, inventory, verification)) {
    return ` This run has not changed anything yet, so if the scope can no longer be recorded, close it with \`simple-changes loop end --run-id ${lease.runId} --agent-id ${lease.ownerAgentId}\`, then run \`simple-changes loop start --mode ${lease.mode} --agent-id ${lease.ownerAgentId}\` to take a new baseline.`;
  }
  if (lease.firstMutationAt === null) {
    return " This run has not changed anything yet, but `loop end` cannot close it yet; run `simple-changes loop status` for the exact next commands.";
  }
  const evidence =
    lease.firstMutationAt === undefined
      ? "This lease predates mutation tracking and cannot prove it changed nothing"
      : "This run has already recorded mutation evidence";
  return ` ${evidence}, so \`loop end\` cannot close it. If the scope can no longer be recorded, finalize it with \`simple-changes loop finalize --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --reason <why>\`, which relinquishes its controller, then replan it with \`simple-changes loop replan-status\` and an approved \`simple-changes loop replan\`.`;
};

const refuseFirstScope = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  verification: LoopVerification,
  reason: string,
  guard: RefusalGuardId
): never => {
  throw new SimpleChangesError(
    `${reason}${firstScopeRecoveryStep(lease, inventory, verification)}`,
    EXIT_CODES.unsafe,
    { guard }
  );
};

/**
 * A first scope must describe the repository as it is now and package only
 * source bytes the run registered at loop start. Beyond the plan matching the
 * current inventory, that requires: the controller runs it from its own
 * checkout; the pinned target has not moved; policy, capabilities, remote
 * bindings, and the target binding are unchanged; manifest verification
 * passes (so a changed unclaimed opening worktree needs an explicit `loop
 * allow`, while claimed concurrent authors keep editing); and the controller
 * checkout and every unit source worktree still match their loop-start state.
 */
const assertFirstScopeInvariants = (
  lease: LoopLease,
  plan: ChangePlan,
  inventory: RepositoryInventory
): void => {
  const verification = verificationAgainst(lease, inventory);
  const controller = registeredController(lease);
  if (
    hasScopedOpeningInvariants(lease) &&
    controller &&
    inventory.repository.currentCheckout !== controller.path
  ) {
    throw new SimpleChangesError(
      `Record shipment scope from the controller checkout ${controller.path}; this command ran from ${inventory.repository.currentCheckout}. Generate the preview there too.`,
      EXIT_CODES.unsafe,
      { guard: "scope-wrong-checkout" }
    );
  }
  const failure = openingScopeFailure(lease, inventory);
  if (failure) {
    refuseFirstScope(
      lease,
      inventory,
      verification,
      failure,
      "scope-baseline-changed"
    );
  }
  if (!hasScopedOpeningInvariants(lease)) {
    return;
  }
  if (!verification.ok) {
    const alternative = unmutatedCloseReady(lease, inventory, verification)
      ? ` Because this run has not changed anything yet, \`simple-changes loop end --run-id ${lease.runId} --agent-id ${lease.ownerAgentId}\` can instead close it for a fresh \`loop start\`.`
      : "";
    throw new SimpleChangesError(
      `Shipment scope cannot be recorded while loop ${lease.runId} verification fails: ${verification.violations
        .map((violation) => `${violation.code}:${violation.path}`)
        .join(
          ", "
        )}. Run \`simple-changes loop status\` for the exact next commands; a changed unclaimed opening worktree needs a user-approved \`loop allow\` before scope is recorded.${alternative}`,
      EXIT_CODES.unsafe,
      { guard: "manifest-violations" }
    );
  }
  const sources = [
    ...new Set(plan.units.map((unit) => unit.sourceWorktree)),
  ].sort((left, right) => left.localeCompare(right));
  for (const source of sources) {
    const drift = openingWorktreeDrift(lease, inventory, source);
    if (drift) {
      refuseFirstScope(
        lease,
        inventory,
        verification,
        `Scoped source worktree ${source} changed after loop ${lease.runId} started: ${drift}. Scoped source bytes must be the ones registered at loop start; keep its paths preserved or excluded in the plan instead.`,
        "scope-source-drifted"
      );
    }
  }
};

const assertShipmentScopeRecordable = (
  lease: LoopLease,
  plan: ChangePlan,
  inventory: RepositoryInventory,
  refresh: boolean
): void => {
  if (plan.mode !== "preview" || plan.mutationsAllowed) {
    throw new SimpleChangesError(
      "Shipment scope must come from a non-mutating Simple Changes preview plan.",
      EXIT_CODES.validation,
      { guard: "scope-not-preview" }
    );
  }
  if (refresh && !lease.shipmentScope) {
    throw new SimpleChangesError(
      "Shipment scope refresh requires an existing recorded scope.",
      EXIT_CODES.validation,
      { guard: "scope-missing" }
    );
  }
  if (!refresh && lease.shipmentScope) {
    throw new SimpleChangesError(
      "Shipment scope is already recorded. Use loop refresh-scope after review-driven source changes.",
      EXIT_CODES.unsafe,
      { guard: "scope-already-recorded" }
    );
  }
  if (refresh && lease.shipmentOutcome) {
    throw new SimpleChangesError(
      "Shipment scope cannot be refreshed after an outcome is recorded.",
      EXIT_CODES.unsafe,
      { guard: "scope-after-outcome" }
    );
  }
  // The plan must describe the repository exactly as it is now, so the
  // returned pre-ship brief is current. This holds for first and refreshed
  // scopes alike; only the comparison with loop start differs.
  if (
    !(
      plan.repositoryRoot === inventory.repository.root &&
      plan.baselineDigest === inventory.baselineDigest
    )
  ) {
    throw new SimpleChangesError(
      refresh
        ? "Refreshed shipment scope must match the exact current repository inventory."
        : "Shipment scope must come from a preview of the exact current repository inventory. Re-run preview and record the new plan.",
      EXIT_CODES.unsafe,
      { guard: "scope-not-preview" }
    );
  }
  if (!refresh) {
    assertFirstScopeInvariants(lease, plan, inventory);
  }
  if (plan.questions.length > 0) {
    throw new SimpleChangesError(
      "Resolve every shipment-scope question before guarded mutation.",
      EXIT_CODES.unsafe,
      { guard: "scope-questions-open" }
    );
  }
  validatePlanConservation(plan, inventory);
  const existingScope = lease.shipmentScope;
  if (refresh && existingScope) {
    const scoped = new Set(
      existingScope.openingChanges.map(
        (change) => `${change.worktreePath}\0${change.path}`
      )
    );
    const preservedElsewhere = refreshPreservedPaths(existingScope.plan, plan);
    const added = inventory.localChanges.find((change) => {
      if (
        scoped.has(`${change.worktreePath}\0${change.path}`) ||
        preservedElsewhere.has(`${change.worktreePath}\0${change.path}`)
      ) {
        return false;
      }
      const entry = worktreeSourceEntry(change.worktreePath, change.path);
      return !existingScope.openingChanges.some(
        (scopedChange) =>
          scopedChange.path === change.path &&
          worktreeSourceEntry(scopedChange.worktreePath, scopedChange.path) ===
            entry
      );
    });
    if (added) {
      throw new SimpleChangesError(
        `Shipment scope refresh cannot add a new path: ${added.path}. Start a new shipment run for expanded scope.`,
        EXIT_CODES.unsafe,
        { guard: "scope-refresh-adds-path" }
      );
    }
  }
};

/**
 * Paths the refreshed plan preserves outside every worktree the scope ships
 * from. Another agent's actively changing worktree keeps adding paths while a
 * run waits on review, and those paths are never shipped, so a refresh accepts
 * them as preserved instead of refusing them as expanded scope. A new path in a
 * scoped source worktree still needs a new shipment run.
 */
const refreshPreservedPaths = (
  scopedPlan: ChangePlan,
  refreshedPlan: ChangePlan
): Set<string> => {
  const sources = new Set(scopedPlan.units.map((unit) => unit.sourceWorktree));
  return new Set(
    refreshedPlan.preserved
      .filter((item) => !sources.has(item.worktreePath))
      .flatMap((item) =>
        item.paths.map((path) => `${item.worktreePath}\0${path}`)
      )
  );
};

/**
 * The preserved list a refresh records. Entries in scoped source worktrees
 * stay as first scoped. Elsewhere, every previously preserved path that is
 * still changed stays preserved, and the refreshed plan's preserved paths are
 * added, keyed by worktree; a path the first scope excluded stays excluded
 * rather than being counted twice.
 */
const refreshedPreserved = (
  { openingChanges, plan: scopedPlan }: NonNullable<LoopLease["shipmentScope"]>,
  refreshedPlan: ChangePlan,
  inventory: RepositoryInventory
): ChangePlan["preserved"] => {
  const sources = new Set(scopedPlan.units.map((unit) => unit.sourceWorktree));
  const changed = new Set(
    inventory.localChanges.map(
      (change) => `${change.worktreePath}\0${change.path}`
    )
  );
  // A pathless exclusion covered the one opening change with that path, so it
  // keeps excluding only that worktree's path.
  const excluded = new Set(
    scopedPlan.exclusions.flatMap((exclusion) => {
      const worktrees = exclusion.worktreePath
        ? [exclusion.worktreePath]
        : openingChanges
            .filter((change) => change.path === exclusion.path)
            .map((change) => change.worktreePath);
      return worktrees.map((worktree) => `${worktree}\0${exclusion.path}`);
    })
  );
  const merged = new Map<string, ChangePlan["preserved"][number]>();
  for (const item of [...scopedPlan.preserved, ...refreshedPlan.preserved]) {
    if (sources.has(item.worktreePath)) {
      continue;
    }
    const prior = merged.get(item.worktreePath);
    const paths = [...(prior?.paths ?? []), ...item.paths].filter(
      (path, index, all) =>
        all.indexOf(path) === index &&
        changed.has(`${item.worktreePath}\0${path}`) &&
        !excluded.has(`${item.worktreePath}\0${path}`)
    );
    merged.set(item.worktreePath, { ...item, paths });
  }
  return [
    ...scopedPlan.preserved.filter((item) => sources.has(item.worktreePath)),
    ...[...merged.values()].filter((item) => item.paths.length > 0),
  ];
};

// The inventory a scope's opening changes came from. A refresh keeps the
// first scope's value, because it keeps that scope's opening changes. A scope
// recorded before this field existed was recorded at the unchanged opening
// inventory, so the lease's opening digest stands in for it.
const scopeOpeningInventoryDigest = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  refresh: boolean
): string => {
  if (refresh && lease.shipmentScope) {
    return lease.shipmentScope.openingInventoryDigest ?? lease.baselineDigest;
  }
  return inventory.baselineDigest;
};

export const recordShipmentScope = (
  repositoryPath: string,
  runIdInput: string,
  agentIdInput: string,
  planInput: unknown,
  refresh = false,
  lockWait?: LoopLockWait
): ShipmentScopeReceipt => {
  const runId = requiredRunId(runIdInput);
  const agentId = requiredText(agentIdInput, "agent ID");
  const plan = validateSchema<ChangePlan>("change-plan", planInput);
  const opening = locateRepository(repositoryPath);
  return withLoopStateLockBounded(
    opening.repository.commonGitDirectory,
    "record shipment scope",
    () => {
      const inventory = captureInventory(repositoryPath);
      const lease = requireLease(inventory);
      assertControllerActive(lease);
      if (lease.runId !== runId || lease.ownerAgentId !== agentId) {
        throw new SimpleChangesError(
          `Only ${lease.ownerAgentId} may record shipment scope for ${lease.runId}.`,
          EXIT_CODES.unsafe,
          { guard: "not-loop-owner" }
        );
      }
      const frozenAt = effectiveShipmentScopeFrozenAt(lease);
      if (frozenAt && !lease.shipmentScope) {
        throw new SimpleChangesError(
          `Shipment scope for ${lease.runId} froze when its controller relinquished at ${frozenAt}. A resumed controller cannot record a first scope from later repository state. Next: if this work is already contained in the target, run \`simple-changes loop close-equivalent --run-id ${lease.runId} --approved-by <you> --reason <why>\`; otherwise close this loop and start a fresh shipment.`,
          EXIT_CODES.unsafe,
          { guard: "scope-frozen" }
        );
      }
      assertShipmentScopeRecordable(lease, plan, inventory, refresh);
      const recordedAt = new Date().toISOString();
      const priorScope = lease.shipmentScope;
      // A refresh keeps the scoped units and exclusions. Outside scoped
      // source worktrees, a path stays preserved while it is still changed,
      // whatever the refreshed preview proposes for it, and the refreshed
      // plan may preserve new paths there.
      const activePlan =
        refresh && priorScope
          ? {
              ...priorScope.plan,
              baselineDigest: plan.baselineDigest,
              generatedAt: plan.generatedAt,
              preserved: refreshedPreserved(priorScope, plan, inventory),
            }
          : plan;
      const openingChanges =
        refresh && priorScope
          ? priorScope.openingChanges.map(
              ({ originalPath, path, worktreePath }) => ({
                originalPath,
                path,
                sourceEntry: worktreeSourceEntry(worktreePath, path),
                worktreePath,
              })
            )
          : inventory.localChanges.map(
              ({ originalPath, path, worktreePath }) => ({
                originalPath,
                path,
                sourceEntry: worktreeSourceEntry(worktreePath, path),
                worktreePath,
              })
            );
      const planDigest = refresh
        ? sha256Json({ openingChanges, plan: activePlan })
        : sha256Json(activePlan);
      const openingInventoryDigest = scopeOpeningInventoryDigest(
        lease,
        inventory,
        refresh
      );
      const shipmentScopeHistory = lease.shipmentScope
        ? [
            ...(lease.shipmentScopeHistory ?? []),
            {
              planDigest: lease.shipmentScope.planDigest,
              recordedAt: lease.shipmentScope.recordedAt,
              supersededAt: recordedAt,
            },
          ]
        : lease.shipmentScopeHistory;
      writeLease({
        ...withMutationEvidence(lease, recordedAt),
        ...(shipmentScopeHistory ? { shipmentScopeHistory } : {}),
        ownerProcess: ownerProcessEvidence(recordedAt),
        shipmentScope: {
          openingChanges,
          openingInventoryDigest,
          plan: activePlan,
          planDigest,
          recordedAt,
        },
        updatedAt: recordedAt,
      });
      const includedPaths = activePlan.units.reduce(
        (count, unit) => count + unit.paths.length,
        0
      );
      const preservedPaths = activePlan.preserved.reduce(
        (count, item) => count + item.paths.length,
        0
      );
      return {
        includedPaths,
        planDigest,
        preservedPaths,
        recordedAt,
        runId,
        summary: shipmentScopeSummary(activePlan, inventory),
      };
    },
    lockWait
  );
};

export interface ShipmentOutcomeRecord {
  receiptDigest: string;
  recordedAt: string;
  summary: string;
}

// How the target delta is read: every path whose entry changed, a changed
// gitlink included even where configuration or .gitmodules says to ignore
// submodules.
const TARGET_DIFF_OPTIONS = [
  "--no-renames",
  "--no-ext-diff",
  "--ignore-submodules=none",
] as const;

/**
 * Every path that changed between the opening and final target, checked
 * whole (`completeChangedPaths`): a listing lost or cut short is asked once
 * more and then refused, so it never hides a path from an outcome.
 */
export const targetDiffPaths = (
  repositoryPath: string,
  openingRevision: string,
  finalRevision: string
): string[] =>
  completeChangedPaths(repositoryPath, "diff", TARGET_DIFF_OPTIONS, [
    openingRevision,
    finalRevision,
    "--",
  ]).sort((left, right) => left.localeCompare(right));

// One `--name-status -z` status: a letter, with a score for a rename or copy.
const NAME_STATUS = /^[ACDMRTUX][0-9]{0,3}$/u;

// The whole entries of a NUL-terminated `--name-status -z` listing, or null
// when one is cut: a status, its path, and for a rename or copy the new path.
const nameStatusEntries = (
  output: string
): { path: string; source: string; status: string }[] | null => {
  if (output === "") {
    return [];
  }
  if (!output.endsWith("\0")) {
    return null;
  }
  const fields = output.slice(0, -1).split("\0");
  const entries: { path: string; source: string; status: string }[] = [];
  for (let index = 0; index < fields.length; ) {
    const status = fields[index] ?? "";
    const paired = status.startsWith("R") || status.startsWith("C");
    const source = fields[index + 1] ?? "";
    const path = paired ? (fields[index + 2] ?? "") : source;
    index += paired ? 3 : 2;
    if (!(NAME_STATUS.test(status) && source && path)) {
      return null;
    }
    entries.push({ path, source, status });
  }
  return entries;
};

// The originals a whole `--name-status -z -M` listing pairs with each added
// path, or null when the listing is not whole: it must end with a NUL, hold
// only whole entries, and name exactly the paths the target delta changed
// (a rename both its paths, a copy its new path), so a listing cut at an
// entry's end leaves a changed path unnamed and is not whole either.
const wholeRenameOriginals = (
  output: string,
  changed: ReadonlySet<string>
): Map<string, string> | null => {
  const entries = nameStatusEntries(output);
  if (!entries) {
    return null;
  }
  const named = new Set(
    entries.flatMap(({ path, source, status }) =>
      status.startsWith("R") ? [source, path] : [path]
    )
  );
  if (
    !(
      named.size === changed.size &&
      [...named].every((path) => changed.has(path))
    )
  ) {
    return null;
  }
  return new Map(
    entries
      .filter(({ path, source }) => path !== source)
      .map(({ path, source }) => [path, source])
  );
};

/**
 * The original Git pairs with each added path between the opening and final
 * target, as a rename or a copy. The listing is checked against the whole
 * target delta (`delta`, read when not given), asked once more when it does
 * not name exactly those paths, and then refused, so a lost or cut answer
 * never drops an original.
 */
export const targetRenameOriginals = (
  repositoryPath: string,
  openingRevision: string,
  finalRevision: string,
  delta: readonly string[] = targetDiffPaths(
    repositoryPath,
    openingRevision,
    finalRevision
  )
): Map<string, string> => {
  const changed = new Set(delta);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const originals = wholeRenameOriginals(
      runGit(repositoryPath, [
        "diff",
        "--name-status",
        "-z",
        "-M",
        "--ignore-submodules=none",
        openingRevision,
        finalRevision,
        "--",
      ]).stdout,
      changed
    );
    if (originals) {
      return originals;
    }
  }
  throw new LostGitAnswerError(
    `git diff -M ${openingRevision} ${finalRevision} twice listed renames that did not name exactly the changed paths, so its answer was lost or cut short on its way to this process (seen under heavy load).`
  );
};

const assertShipmentOutcomeEntry = (
  lease: LoopLease,
  receipt: ShipmentOutcomeReceipt,
  path: string,
  entry: string | null,
  label: string
): void => {
  assertSafeRelativePath(lease.primaryCheckout, path);
  if (
    targetTreeEntry(lease.primaryCheckout, receipt.targetRevision, path) !==
    entry
  ) {
    throw new SimpleChangesError(
      `${label} does not match final target: ${path}`,
      EXIT_CODES.validation,
      { guard: "outcome-invalid" }
    );
  }
};

type OutcomeUnit = ShipmentOutcomeReceipt["units"][number];

type PlannedUnit = ChangePlan["units"][number];

type OpeningShipmentChange = NonNullable<
  LoopLease["shipmentScope"]
>["openingChanges"][number];

const validateOutcomeUnitFinalPaths = (
  lease: LoopLease,
  receipt: ShipmentOutcomeReceipt,
  unit: OutcomeUnit,
  expected: PlannedUnit
): Set<string> => {
  const names = unit.finalPaths.map((item) => item.path);
  if (new Set(names).size !== names.length) {
    throw new SimpleChangesError(
      `Shipment outcome unit ${unit.unitId} repeats a final path.`,
      EXIT_CODES.validation,
      { guard: "outcome-invalid" }
    );
  }
  const missing = expected.paths.filter((path) => !names.includes(path));
  const unexpected = names.filter((path) => !expected.paths.includes(path));
  if (missing.length > 0 || unexpected.length > 0) {
    const detail =
      missing.length > 0
        ? `omits scoped path ${missing[0]}`
        : `includes unscoped final path ${unexpected[0]}`;
    throw new SimpleChangesError(
      `Shipment outcome unit ${unit.unitId} ${detail}.`,
      EXIT_CODES.validation,
      { guard: "outcome-invalid" }
    );
  }
  for (const item of unit.finalPaths) {
    assertShipmentOutcomeEntry(
      lease,
      receipt,
      item.path,
      item.entry,
      "Shipment outcome entry"
    );
  }
  return new Set(names);
};

const validateOutcomeUnitOriginalPaths = (
  lease: LoopLease,
  receipt: ShipmentOutcomeReceipt,
  unit: OutcomeUnit,
  expected: PlannedUnit,
  targetDeltaPaths: Set<string>,
  renameOriginals: Map<string, string>
): Set<string> => {
  const names = unit.originalPaths.map((item) => item.path);
  const allowed = new Set(
    expected.paths
      .map((path) => renameOriginals.get(path))
      .filter((path): path is string => Boolean(path))
  );
  if (new Set(names).size !== names.length) {
    throw new SimpleChangesError(
      `Shipment outcome unit ${unit.unitId} repeats an original path.`,
      EXIT_CODES.validation,
      { guard: "outcome-invalid" }
    );
  }
  const missing = [...allowed].filter(
    (path) => targetDeltaPaths.has(path) && !names.includes(path)
  );
  if (missing.length > 0) {
    throw new SimpleChangesError(
      `Shipment outcome unit ${unit.unitId} omits rename original path ${missing[0]}.`,
      EXIT_CODES.validation,
      { guard: "outcome-invalid" }
    );
  }
  for (const item of unit.originalPaths) {
    if (!(allowed.has(item.path) && targetDeltaPaths.has(item.path))) {
      throw new SimpleChangesError(
        `Shipment outcome unit ${unit.unitId} includes an unrelated original path ${item.path}.`,
        EXIT_CODES.validation,
        { guard: "outcome-invalid" }
      );
    }
    assertShipmentOutcomeEntry(
      lease,
      receipt,
      item.path,
      item.entry,
      "Shipment rename original entry"
    );
  }
  return new Set(names);
};

/**
 * A unit packaged from the dirty primary checkout may ship a reviewed result
 * whose bytes differ from the frozen opening copy. That is accepted only while
 * the primary is provably untouched since the run's baseline and its HEAD is
 * contained in the bound target, so the outcome cannot launder controller
 * edits made in the primary itself.
 */
const primaryReviewedResultAllowed = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  receipt: ShipmentOutcomeReceipt,
  unit: OutcomeUnit,
  expected: PlannedUnit
): boolean => {
  if (
    unit.disposition !== "delivered" ||
    expected.sourceWorktree !== lease.primaryCheckout
  ) {
    return false;
  }
  const primary = inventory.worktrees.find(
    (worktree) => worktree.path === lease.primaryCheckout
  );
  const registered = lease.worktrees.find(
    (worktree) => worktree.path === lease.primaryCheckout
  );
  if (!(primary?.isPrimary && primary.headSha && registered)) {
    return false;
  }
  const baselineDigest =
    matchingOverride(lease, primary)?.changeDigest ??
    registered.baselineChangeDigest;
  return (
    primary.branch === registered.branch &&
    primary.changeDigest === baselineDigest &&
    (primary.headSha === registered.baselineHeadSha ||
      primary.headSha === receipt.targetRevision) &&
    targetContainsRevision(
      lease.primaryCheckout,
      receipt.targetRevision,
      primary.headSha
    )
  );
};

/**
 * Rechecks a user-approved preserved-source override against the live claim,
 * the frozen source checkout, and the exact target tree. Reads the claim
 * document, so callers hold the worktree-coordination lock.
 */
const preservedSourceOverrideIssue = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  receipt: ShipmentOutcomeReceipt,
  unit: OutcomeUnit,
  override: PreservedSourceOverrideReceipt | undefined,
  expected: PlannedUnit,
  recordedAt: string
): string | null => {
  const { sourceWorktree } = expected;
  const registered = lease.worktrees.find(
    (worktree) => worktree.path === sourceWorktree
  );
  const { claims } = readCoordinationDocumentFromCommonDirectory(
    lease.commonGitDirectory
  );
  const openingEntries = new Map(
    (lease.shipmentScope?.openingChanges ?? [])
      .filter((change) => change.worktreePath === sourceWorktree)
      .map((change) => [change.path, change.sourceEntry])
  );
  return preservedSourceOverrideFailure(
    {
      claim: claims.find((item) => item.claimId === registered?.claimId),
      controllerAgentId: lease.ownerAgentId,
      current: inventory.worktrees.find((item) => item.path === sourceWorktree),
      disposition: unit.disposition,
      finalPaths: unit.finalPaths,
      opening: lease.openingWorktrees?.find(
        (worktree) => worktree.path === sourceWorktree
      ),
      openingEntries,
      originalPaths: unit.originalPaths,
      override,
      registered,
      runId: lease.runId,
      scopePaths: expected.paths,
      sourceEntry: (path) => worktreeSourceEntry(sourceWorktree, path),
      sourceWorktree,
      targetEntry: (path) =>
        targetTreeEntry(lease.primaryCheckout, receipt.targetRevision, path),
      targetRevision: receipt.targetRevision,
      unitId: unit.unitId,
    },
    recordedAt
  );
};

// A commit's ID followed by its parents' IDs, as `rev-list --parents` lists it.
const COMMIT_AND_PARENTS = /^[0-9a-f]{40,64}(?: [0-9a-f]{40,64})*$/u;

/**
 * The paths a single-parent commit changed against its parent, or null when
 * `revision` is not such a commit or Git cannot read it. Both answers are
 * read whole, a listing checked against Git's own count (see
 * `completeChangedPaths`), so a listing cut short never reads as a copy that
 * changed only some paths; one lost twice is refused.
 */
export const singleParentCommitPaths = (
  repositoryPath: string,
  revision: string
): string[] | null => {
  const parents = completeLine(
    repositoryPath,
    ["rev-list", "--parents", "--max-count=1", `${revision}^{commit}`],
    COMMIT_AND_PARENTS
  );
  const [commit, parent, ...others] = parents.line?.split(" ") ?? [];
  if (commit !== revision || !parent || others.length > 0) {
    return null;
  }
  try {
    return completeChangedPaths(
      repositoryPath,
      "diff-tree",
      ["-r", "--no-renames", "--ignore-submodules=none"],
      [parent, revision, "--"]
    );
  } catch (error) {
    if (error instanceof LostGitAnswerError) {
      throw error;
    }
    return null;
  }
};

// The copy commit a handoff names, read lazily from the primary's Git.
const handoffCopy = (
  lease: LoopLease,
  receipt: ShipmentOutcomeReceipt,
  copyRevision: string
): PreservedSourceHandoffCopy => ({
  attestedAuthors: () => {
    const attestations = commitAttestations(lease.commonGitDirectory, [
      copyRevision,
    ]);
    return attestations === null
      ? null
      : [...attestations.effective, ...attestations.recorded].flatMap(
          ({ attestation }) =>
            attestation.logicalId ? [attestation.logicalId] : []
        );
  },
  changedPaths: () =>
    singleParentCommitPaths(lease.primaryCheckout, copyRevision),
  containedInOpeningTarget: () =>
    targetContainsRevision(
      lease.primaryCheckout,
      lease.targetRevision,
      copyRevision
    ),
  containedInTarget: () =>
    targetContainsRevision(
      lease.primaryCheckout,
      receipt.targetRevision,
      copyRevision
    ),
  entry: (path) => targetTreeEntry(lease.primaryCheckout, copyRevision, path),
});

/**
 * Rechecks a user-approved preserved-source handoff against the original
 * owner's claim and accepted pause, the source checkout, the committed copy,
 * and the exact target tree. Reads the coordination document, so callers
 * hold the worktree-coordination lock.
 */
const preservedSourceHandoffIssue = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  receipt: ShipmentOutcomeReceipt,
  unit: OutcomeUnit,
  handoff: PreservedSourceHandoffReceipt | undefined,
  expected: PlannedUnit,
  recordedAt: string
): string | null => {
  const { sourceWorktree } = expected;
  const registered = lease.worktrees.find(
    (worktree) => worktree.path === sourceWorktree
  );
  const document = readCoordinationDocumentFromCommonDirectory(
    lease.commonGitDirectory
  );
  const openingEntries = new Map(
    (lease.shipmentScope?.openingChanges ?? [])
      .filter((change) => change.worktreePath === sourceWorktree)
      .map((change) => [change.path, change.sourceEntry])
  );
  return preservedSourceHandoffFailure(
    {
      claim: document.claims.find(
        (item) => item.claimId === registered?.claimId
      ),
      commonGitDirectory: lease.commonGitDirectory,
      controllerAgentId: lease.ownerAgentId,
      copy: handoffCopy(lease, receipt, handoff?.copyRevision ?? ""),
      current: inventory.worktrees.find((item) => item.path === sourceWorktree),
      disposition: unit.disposition,
      finalPaths: unit.finalPaths,
      handoff,
      opening: lease.openingWorktrees?.find(
        (worktree) => worktree.path === sourceWorktree
      ),
      openingEntries,
      originalPaths: unit.originalPaths,
      pauseReceipt: document.receipts.find(
        (item) => item.receiptId === registered?.pauseReceiptId
      ),
      registered,
      runId: lease.runId,
      runStartedAt: lease.createdAt,
      scopePaths: expected.paths,
      sourceDelta: () => {
        const head = inventory.worktrees.find(
          (item) => item.path === sourceWorktree
        )?.headSha;
        return head
          ? sourceWorktreeDelta(sourceWorktree, head, (path) =>
              worktreeSourceEntry(sourceWorktree, path)
            )
          : { failure: "its HEAD cannot be resolved" };
      },
      sourceEntry: (path) => worktreeSourceEntry(sourceWorktree, path),
      sourceWorktree,
      targetEntry: (path) =>
        targetTreeEntry(lease.primaryCheckout, receipt.targetRevision, path),
      targetRevision: receipt.targetRevision,
      unitId: unit.unitId,
    },
    recordedAt
  );
};

/**
 * Why an override's or handoff's reviewer is not shown to be another agent
 * instance than the controllers and the authors, or null. The authors are
 * read live: every session that held the source's claim, and, for a handoff,
 * the copy commit's attested authors. Reads the coordination document, so
 * callers hold the worktree-coordination lock.
 */
const preservedSourceInstanceIssue = (
  lease: LoopLease,
  source: PreservedSourceEntry,
  reviewer: RuntimeIdentity | null,
  controllers: readonly ControllerParty[],
  reviewerInput: string
): string | null => {
  const { entry } = source;
  const copyRevision =
    source.evidence === "handoff" ? source.entry.copyRevision : null;
  const attestations =
    copyRevision === null
      ? { effective: [], recorded: [] }
      : commitAttestations(lease.commonGitDirectory, [copyRevision]);
  if (attestations === null) {
    return `the review ledger is malformed, so committed copy ${copyRevision}'s attested authors cannot be read`;
  }
  const document = readCoordinationDocumentFromCommonDirectory(
    lease.commonGitDirectory
  );
  // The callers end the reason with their own full stop.
  return (
    instanceIndependence({
      attestations,
      claimMarks: claimSessionMarks(document, new Set([entry.claimId])),
      controllers,
      reviewer: { agentId: entry.reviewerAgentId, identity: reviewer },
      reviewerInput,
      unshownAuthorStep:
        "Ask that author to run `simple-changes author attest --commit <sha> --complete-identity` from its own session, then record the outcome again.",
    })?.message.replace(TRAILING_STOP, "") ?? null
  );
};

/** The identities `loop record-outcome` compares each reviewer with. */
interface RecordingInstances {
  controllers: readonly ControllerParty[];
  reviewers: ReadonlyMap<string, RuntimeIdentity>;
}

const UNIT_REVIEWER_INPUT = "reviewerInstance on the unit";

interface PreservedSourceEvidenceForUnit {
  handoff: PreservedSourceHandoffReceipt | undefined;
  instances: RecordingInstances | null;
  override: PreservedSourceOverrideReceipt | undefined;
}

// The instance check for one recorded override or handoff, after its own
// checks passed.
const recordingInstanceIssue = (
  lease: LoopLease,
  entry: PreservedSourceEntry,
  instances: RecordingInstances | null
): string | null =>
  instances
    ? preservedSourceInstanceIssue(
        lease,
        entry,
        instances.reviewers.get(entry.entry.unitId) ?? null,
        instances.controllers,
        UNIT_REVIEWER_INPUT
      )
    : "the controller's identity was not resolved";

const assertDirectOutcomeMatchesSource = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  receipt: ShipmentOutcomeReceipt,
  unit: OutcomeUnit,
  { handoff, instances, override }: PreservedSourceEvidenceForUnit,
  expected: PlannedUnit,
  openingChanges: OpeningShipmentChange[],
  recordedAt: string
): void => {
  let reviewedPrimaryResultAllowed: boolean | null = null;
  let preservedSourceOverrideAllowed = false;
  if (handoff) {
    const issue =
      preservedSourceHandoffIssue(
        lease,
        inventory,
        receipt,
        unit,
        handoff,
        expected,
        recordedAt
      ) ??
      recordingInstanceIssue(
        lease,
        { entry: handoff, evidence: "handoff" },
        instances
      );
    if (issue) {
      throw new SimpleChangesError(
        `Shipment outcome unit ${unit.unitId} has invalid preserved-source handoff: ${issue}.`,
        EXIT_CODES.validation,
        { guard: "outcome-override-invalid" }
      );
    }
    // The handoff proved every scoped path's source, copy, and final entry.
    return;
  }
  if (override) {
    const issue =
      preservedSourceOverrideIssue(
        lease,
        inventory,
        receipt,
        unit,
        override,
        expected,
        recordedAt
      ) ??
      recordingInstanceIssue(
        lease,
        { entry: override, evidence: "override" },
        instances
      );
    if (issue) {
      throw new SimpleChangesError(
        `Shipment outcome unit ${unit.unitId} has invalid manual preserved-source override: ${issue}.`,
        EXIT_CODES.validation,
        { guard: "outcome-override-invalid" }
      );
    }
    preservedSourceOverrideAllowed = true;
  }
  for (const item of unit.finalPaths) {
    const sources = openingChanges.filter(
      (change) =>
        change.worktreePath === expected.sourceWorktree &&
        change.path === item.path
    );
    if (sources.length === 1 && sources[0]?.sourceEntry === item.entry) {
      continue;
    }
    reviewedPrimaryResultAllowed ??= primaryReviewedResultAllowed(
      lease,
      inventory,
      receipt,
      unit,
      expected
    );
    if (sources.length === 1 && reviewedPrimaryResultAllowed) {
      continue;
    }
    if (sources.length === 1 && preservedSourceOverrideAllowed) {
      continue;
    }
    throw new SimpleChangesError(
      `Shipment outcome unit ${unit.unitId} does not match its exact opening source result for ${item.path}.${
        expected.sourceWorktree === lease.primaryCheckout
          ? " A reviewed result for work packaged from the primary checkout is accepted only while that checkout is unchanged from its baseline and its HEAD is contained in the bound target."
          : ""
      }`,
      EXIT_CODES.validation,
      { guard: "outcome-source-mismatch" }
    );
  }
};

const validateShipmentOutcomeUnits = (
  lease: LoopLease,
  inventory: RepositoryInventory,
  receipt: ShipmentOutcomeReceipt,
  targetDeltaPaths: Set<string>,
  renameOriginals: Map<string, string>,
  evidence: {
    handoffs: readonly PreservedSourceHandoffReceipt[];
    instances: RecordingInstances | null;
    overrides: readonly PreservedSourceOverrideReceipt[];
  },
  recordedAt: string,
  holds: readonly HeldUnitHold[]
): { accountedPaths: Set<string>; scopedPaths: Set<string> } => {
  const scope = lease.shipmentScope;
  if (!scope) {
    throw new SimpleChangesError(
      "Record shipment scope before reconciling its exact outcome.",
      EXIT_CODES.unsafe,
      { guard: "scope-missing" }
    );
  }
  // A held unit is preserved, never delivered or target-equivalent, so the
  // outcome reports only the units that are not held, and a held unit's
  // paths the target changed are external target changes.
  const held = new Map(holds.map((hold) => [hold.unit.id, hold]));
  const deliverableUnits = scope.plan.units.filter(
    (unit) => !held.has(unit.id)
  );
  const expectedUnits = new Map(
    deliverableUnits.map((unit) => [unit.id, unit])
  );
  const seenUnits = new Set<string>();
  const accountedPaths = new Set<string>();
  for (const unit of receipt.units) {
    const hold = held.get(unit.unitId);
    if (hold) {
      throw new SimpleChangesError(
        `Shipment outcome unit ${unit.unitId} was held by loop hold-unit at ${hold.recordedAt}. A held unit stays preserved and is never ${unit.disposition}; remove it from units and account for any of its paths the target changed as additionalPaths.`,
        EXIT_CODES.validation,
        { guard: "outcome-held-unit" }
      );
    }
    const expected = expectedUnits.get(unit.unitId);
    if (!expected || seenUnits.has(unit.unitId)) {
      throw new SimpleChangesError(
        `Shipment outcome has an unknown or duplicate unit: ${unit.unitId}`,
        EXIT_CODES.validation,
        { guard: "outcome-invalid" }
      );
    }
    seenUnits.add(unit.unitId);
    requiredText(unit.summary, `summary for ${unit.unitId}`);
    for (const item of unit.evidence) {
      requiredText(item, `evidence for ${unit.unitId}`);
    }
    for (const path of validateOutcomeUnitFinalPaths(
      lease,
      receipt,
      unit,
      expected
    )) {
      accountedPaths.add(path);
    }
    const originalPaths = validateOutcomeUnitOriginalPaths(
      lease,
      receipt,
      unit,
      expected,
      targetDeltaPaths,
      renameOriginals
    );
    for (const path of originalPaths) {
      accountedPaths.add(path);
    }
    assertDirectOutcomeMatchesSource(
      lease,
      inventory,
      receipt,
      unit,
      {
        handoff: evidence.handoffs.find((item) => item.unitId === unit.unitId),
        instances: evidence.instances,
        override: evidence.overrides.find(
          (item) => item.unitId === unit.unitId
        ),
      },
      expected,
      scope.openingChanges,
      recordedAt
    );
  }
  const missing = [...expectedUnits.keys()].filter(
    (unitId) => !seenUnits.has(unitId)
  );
  if (missing.length > 0) {
    throw new SimpleChangesError(
      `Shipment outcome omits scoped units: ${missing.join(", ")}`,
      EXIT_CODES.validation,
      { guard: "outcome-invalid" }
    );
  }
  return {
    accountedPaths,
    scopedPaths: new Set(deliverableUnits.flatMap((unit) => unit.paths)),
  };
};

const validateAdditionalShipmentPaths = (
  lease: LoopLease,
  receipt: ShipmentOutcomeReceipt,
  accountedPaths: Set<string>,
  scopedPaths: Set<string>,
  targetDeltaPaths: Set<string>
): void => {
  for (const item of receipt.additionalPaths) {
    requiredText(item.reason, `reason for ${item.path}`);
    if (scopedPaths.has(item.path)) {
      throw new SimpleChangesError(
        `Scoped path must be reconciled through its unit, not additionalPaths: ${item.path}`,
        EXIT_CODES.validation,
        { guard: "outcome-invalid" }
      );
    }
    if (accountedPaths.has(item.path)) {
      throw new SimpleChangesError(
        `Additional shipment path is already accounted for: ${item.path}`,
        EXIT_CODES.validation,
        { guard: "outcome-invalid" }
      );
    }
    if (!targetDeltaPaths.has(item.path)) {
      throw new SimpleChangesError(
        `Additional shipment path is not part of the final target delta: ${item.path}`,
        EXIT_CODES.validation,
        { guard: "outcome-invalid" }
      );
    }
    assertShipmentOutcomeEntry(
      lease,
      receipt,
      item.path,
      item.entry,
      "Additional shipment path entry"
    );
    accountedPaths.add(item.path);
  }
};

const assertCompleteTargetDelta = (
  lease: LoopLease,
  receipt: ShipmentOutcomeReceipt,
  accountedPaths: Set<string>
): void => {
  const missing = targetDiffPaths(
    lease.primaryCheckout,
    lease.targetRevision,
    receipt.targetRevision
  ).filter((path) => !accountedPaths.has(path));
  if (missing.length > 0) {
    throw new SimpleChangesError(
      `Shipment outcome omits final target delta paths: ${missing.join(", ")}`,
      EXIT_CODES.validation,
      { guard: "outcome-invalid" }
    );
  }
};

export interface PreservedSourceApproval {
  approvalReference?: string | undefined;
  approvedBy?: string | undefined;
  /**
   * `--harness`, `--identity-receipt`, `--instance`, `--agent`, and
   * `--session` for the controller, resolved only when the outcome carries
   * an override or handoff.
   */
  controller?: Omit<ExecutingIdentityInput, "logicalId"> | undefined;
}

/**
 * The approval flags on `loop record-outcome` must restate every
 * preserved-source override and handoff exactly, and are refused when the
 * outcome has neither.
 */
const assertPreservedSourceApproval = (
  approved: readonly (
    | PreservedSourceHandoffReceipt
    | PreservedSourceOverrideReceipt
  )[],
  approval: PreservedSourceApproval | undefined
): void => {
  if (approved.length === 0) {
    if (approval?.approvedBy || approval?.approvalReference) {
      throw new SimpleChangesError(
        "Manual approval flags require a preserved-source override or handoff in the outcome.",
        EXIT_CODES.validation,
        { guard: "outcome-override-invalid" }
      );
    }
    return;
  }
  const approvedBy = requiredText(
    approval?.approvedBy ?? "",
    "manual preserved-source approver"
  );
  const approvalReference = requiredText(
    approval?.approvalReference ?? "",
    "manual preserved-source approval reference"
  );
  if (
    approved.some(
      (item) =>
        item.approvedBy !== approvedBy ||
        item.approvalReference !== approvalReference
    )
  ) {
    throw new SimpleChangesError(
      "Manual preserved-source approval flags must match every exact outcome override and handoff.",
      EXIT_CODES.validation,
      { guard: "outcome-override-invalid" }
    );
  }
};

/**
 * Every placeholder `loop draft-outcome` writes starts with this marker, and
 * `loop record-outcome` refuses any receipt text that still contains it, so
 * a draft cannot be recorded until each placeholder has been replaced.
 */
export const OUTCOME_DRAFT_MARKER = "SIMPLE-CHANGES-DRAFT:";

/**
 * The `draftReview` field every draft carries. No shipment-outcome schema
 * accepts it, so a draft is unrecordable, even by an older runtime, until a
 * reviewer deletes it.
 */
export const OUTCOME_DRAFT_REVIEW = `${OUTCOME_DRAFT_MARKER} review every entry, replace each placeholder, then delete this draftReview field before loop record-outcome.`;

type DraftTextPath = Array<number | string>;

const LEADING_DOT_PATTERN = /^\./u;

/** Every location in the raw receipt whose text carries the draft marker. */
const draftTextPaths = (
  value: unknown,
  path: DraftTextPath = []
): DraftTextPath[] => {
  if (typeof value === "string") {
    return value.includes(OUTCOME_DRAFT_MARKER) ? [path] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, index) =>
      draftTextPaths(item, [...path, index])
    );
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, item]) =>
      draftTextPaths(item, [...path, key])
    );
  }
  return [];
};

const fieldOf = (value: unknown, path: DraftTextPath): unknown =>
  path.reduce<unknown>(
    (current, key) =>
      typeof current === "object" && current !== null
        ? (current as Record<number | string, unknown>)[key]
        : undefined,
    value
  );

/** A reader's name for a draft text location, such as "reason for SPEC.md". */
const draftTextLabel = (receipt: unknown, path: DraftTextPath): string => {
  const [list, index, field] = path;
  if (list === "units" && (field === "summary" || field === "evidence")) {
    return `${field} of unit ${String(fieldOf(receipt, ["units", index ?? 0, "unitId"]))}`;
  }
  if (list === "additionalPaths" && field === "reason") {
    return `reason for ${String(fieldOf(receipt, ["additionalPaths", index ?? 0, "path"]))}`;
  }
  return path
    .map((key) => (typeof key === "number" ? `[${key}]` : `.${key}`))
    .join("")
    .replace(LEADING_DOT_PATTERN, "");
};

/**
 * Reads the raw input, every string anywhere in it including any
 * preserved-source override, so a placeholder is refused even in a receipt
 * the schema would reject for another reason.
 */
const assertNoOutcomeDraftPlaceholders = (receipt: unknown): void => {
  const drafts = draftTextPaths(receipt);
  const [first] = drafts;
  if (first) {
    throw new SimpleChangesError(
      `Shipment outcome still carries ${drafts.length} draft placeholder(s), starting with the ${draftTextLabel(receipt, first)}. Replace every ${OUTCOME_DRAFT_MARKER} placeholder with the reviewed text, check each classification and disposition, then record it again.`,
      EXIT_CODES.validation,
      { guard: "outcome-draft-placeholder" }
    );
  }
};

/**
 * Refuses to give an outcome recorded without agent-instance evidence, as a
 * runtime before 0.34.0 records it, that evidence afterwards. Nothing
 * durable shows which controller session or instance recorded it: a
 * restarted harness session refreshes the controller binding under the same
 * agent ID without a handoff, so neither the logical ID nor the absence of
 * handoffs identifies the recorder, and its reviewers can never be compared
 * with it.
 */
const assertNotLegacyOutcome = (
  lease: LoopLease,
  outcomeDigest: string,
  entries: readonly PreservedSourceEntry[],
  stored: StoredReceiptSidecar
): void => {
  const recorded = lease.shipmentOutcome;
  if (
    entries.length === 0 ||
    stored.present ||
    recorded?.receiptDigest !== outcomeDigest
  ) {
    return;
  }
  throw new SimpleChangesError(
    `independence-unproven: the shipment outcome of ${lease.runId} was recorded without agent-instance evidence, as a runtime before 0.34.0 records it, at ${recorded.recordedAt}. Nothing shows which controller session or instance recorded it, so its reviewers cannot be shown to be other agent instances than that controller, and agent-instance evidence is never attached afterwards. Nothing was written. Get a new review and approval, then record the outcome again.`,
    EXIT_CODES.unsafe,
    { guard: "independence-unproven" }
  );
};

interface InstanceRecording {
  boundSession: { harness: string; sessionId: string } | null;
  input: {
    agentId: string;
    controllerIdentity: RuntimeIdentity | null;
    entries: readonly PreservedSourceEntry[];
    outcomeDigest: string;
    reviewers: ReadonlyMap<string, RuntimeIdentity>;
  };
  /** What each reviewer is compared with, or null without any reviewer. */
  instances: RecordingInstances | null;
  /** The record already stored for this outcome digest. */
  stored: StoredReceiptSidecar;
}

const readStoredInstances = (
  lease: LoopLease,
  outcomeDigest: string
): StoredReceiptSidecar =>
  readStoredReceiptSidecar(
    lease.commonGitDirectory,
    PRESERVED_SOURCE_INSTANCES_DIRECTORY,
    lease.runId,
    outcomeDigest
  );

// What recording this outcome compares, refusing an outcome recorded
// without instance evidence. Callers hold the loop state lock.
const instanceRecording = (
  lease: LoopLease,
  input: InstanceRecording["input"]
): InstanceRecording => {
  const { agentId, controllerIdentity, entries, outcomeDigest } = input;
  const boundSession = readControllerBinding(lease)?.session ?? null;
  const stored: StoredReceiptSidecar =
    entries.length === 0
      ? { present: false }
      : readStoredInstances(lease, outcomeDigest);
  assertNotLegacyOutcome(lease, outcomeDigest, entries, stored);
  return {
    boundSession,
    input,
    instances: controllerIdentity
      ? {
          controllers: controllerParties(
            agentId,
            controllerIdentity,
            boundSession
          ),
          reviewers: input.reviewers,
        }
      : null,
    stored,
  };
};

// The instance record is created once per outcome digest and never
// replaced: it is linked into place, a retry that says the same thing writes
// nothing, and anything else already there refuses before anything is
// written.
const writeInstanceRecord = (
  lease: LoopLease,
  recording: InstanceRecording,
  now: string
): void => {
  const { controllerIdentity, entries, outcomeDigest } = recording.input;
  if (!controllerIdentity) {
    return;
  }
  const record = preservedSourceInstancesRecord({
    boundSession: recording.boundSession,
    controllerAgentId: recording.input.agentId,
    controllerIdentity,
    entries,
    outcomeDigest,
    recordedAt: now,
    reviewers: recording.input.reviewers,
    runId: lease.runId,
  });
  let { stored } = recording;
  if (!stored.present) {
    if (
      createReceiptSidecar(
        lease,
        PRESERVED_SOURCE_INSTANCES_DIRECTORY,
        record,
        outcomeDigest
      )
    ) {
      return;
    }
    stored = readStoredInstances(lease, outcomeDigest);
  }
  const bound = stored.present
    ? boundInstancesRecord(stored.value, lease.runId, outcomeDigest, entries)
    : { mismatch: "it was removed while this record was written" };
  if ("mismatch" in bound) {
    throw new SimpleChangesError(
      `An agent-instance record for this exact outcome of ${lease.runId} already exists and is not a valid record for it (${bound.mismatch}), and a recorded one is never replaced. Nothing was written. Restore it, or record a new outcome after a new review and approval.`,
      EXIT_CODES.unsafe,
      { guard: "outcome-instance-record-conflict" }
    );
  }
  if (!sameInstanceEvidence(bound.record, record)) {
    throw new SimpleChangesError(
      `An agent-instance record for this exact outcome of ${lease.runId} already exists with other reviewers or another controller identity, and a recorded one never changes. Nothing was written. Finish the run with the outcome as recorded, or record a new outcome after a new review and approval.`,
      EXIT_CODES.unsafe,
      { guard: "outcome-instance-record-conflict" }
    );
  }
};

/**
 * A `loop record-outcome` receipt that passed every check that reads only
 * the receipt and the approval flags: no draft field or placeholder, a valid
 * shape, and approval flags that restate every override and handoff. With
 * an override or handoff it also carries the controller's executing
 * identity, which `loop record-outcome` resolves here before any lock, and
 * each unit's reviewer instance, which recording compares with it.
 */
export interface CheckedShipmentOutcomeInput {
  controllerIdentity: RuntimeIdentity | null;
  entries: PreservedSourceEntry[];
  handoffs: PreservedSourceHandoffReceipt[];
  overrides: PreservedSourceOverrideReceipt[];
  receipt: ShipmentOutcomeReceipt;
  receiptDigest: string;
  reviewerInstances: ReadonlyMap<string, RuntimeIdentity>;
}

export const checkShipmentOutcomeInput = (
  agentId: string,
  receiptInput: unknown,
  approval?: PreservedSourceApproval
): CheckedShipmentOutcomeInput => {
  if (
    typeof receiptInput === "object" &&
    receiptInput !== null &&
    "draftReview" in receiptInput
  ) {
    throw new SimpleChangesError(
      "This shipment outcome is still an unreviewed loop draft-outcome draft. Review every entry, replace each placeholder, delete the draftReview field, then record it.",
      EXIT_CODES.validation,
      { guard: "outcome-draft-placeholder" }
    );
  }
  // Placeholders are refused before anything else reads the receipt, with
  // or without preserved-source overrides.
  assertNoOutcomeDraftPlaceholders(receiptInput);
  // Overrides and handoffs ride on the receipt's units but are stored beside
  // the lease; the recorded digest covers the complete receipt, both included.
  const { handoffs, overrides, receipt, receiptDigest, reviewerInstances } =
    splitShipmentOutcomeInput(receiptInput);
  assertPreservedSourceApproval([...overrides, ...handoffs], approval);
  const entries = preservedSourceEntries({ handoffs, overrides });
  // The controller's executing identity, resolved before any lock, only for
  // an outcome whose reviewers are compared with it.
  const controllerIdentity =
    entries.length === 0
      ? null
      : executingIdentity(
          { ...approval?.controller, logicalId: agentId },
          "loop record-outcome with a preserved-source override or handoff"
        ).identity;
  return {
    controllerIdentity,
    entries,
    handoffs,
    overrides,
    receipt,
    receiptDigest,
    reviewerInstances,
  };
};

/**
 * Validates a checked outcome against the active loop, its frozen scope, and
 * the exact current target, then writes it into the lease. The caller holds
 * the loop and worktree-coordination locks; `loop record-outcome` and
 * `loop finalize` both record through here, so both apply the same checks.
 */
export const recordCheckedShipmentOutcomeUnderLocks = (
  repositoryPath: string,
  runId: string,
  agentId: string,
  {
    controllerIdentity,
    entries,
    handoffs,
    overrides,
    receipt,
    receiptDigest,
    reviewerInstances,
  }: CheckedShipmentOutcomeInput
): ShipmentOutcomeRecord & { lease: LoopLease } => {
  const inventory = captureInventory(repositoryPath);
  const lease = requireLease(inventory);
  assertControllerActive(lease);
  if (
    lease.runId !== runId ||
    receipt.runId !== runId ||
    lease.ownerAgentId !== agentId
  ) {
    throw new SimpleChangesError(
      `Only ${lease.ownerAgentId} may reconcile the exact outcome for ${lease.runId}.`,
      EXIT_CODES.unsafe,
      { guard: "not-loop-owner" }
    );
  }
  const finalTargetRevision = currentTargetRevision(lease);
  if (receipt.targetRevision !== finalTargetRevision) {
    throw new SimpleChangesError(
      `Shipment outcome must bind current target ${finalTargetRevision}.`,
      EXIT_CODES.unsafe,
      { guard: "outcome-target-mismatch" }
    );
  }
  const targetDelta = targetDiffPaths(
    lease.primaryCheckout,
    lease.targetRevision,
    receipt.targetRevision
  );
  const targetDeltaPaths = new Set(targetDelta);
  const renameOriginals = targetRenameOriginals(
    lease.primaryCheckout,
    lease.targetRevision,
    receipt.targetRevision,
    targetDelta
  );
  const recordedAt = new Date().toISOString();
  const holds = readHeldUnits(lease);
  // The recorded digest also binds every held unit, so a runtime that does
  // not know held units refuses this outcome, and a hold added, removed, or
  // changed later no longer matches it.
  const outcomeDigest = boundOutcomeDigest(
    receiptDigest,
    holds.map((hold) => hold.holdDigest)
  );
  const recording = instanceRecording(lease, {
    agentId,
    controllerIdentity,
    entries,
    outcomeDigest,
    reviewers: reviewerInstances,
  });
  const { accountedPaths, scopedPaths } = validateShipmentOutcomeUnits(
    lease,
    inventory,
    receipt,
    targetDeltaPaths,
    renameOriginals,
    { handoffs, instances: recording.instances, overrides },
    recordedAt,
    holds
  );
  validateAdditionalShipmentPaths(
    lease,
    receipt,
    accountedPaths,
    scopedPaths,
    targetDeltaPaths
  );
  assertCompleteTargetDelta(lease, receipt, accountedPaths);
  writeInstanceRecord(lease, recording, recordedAt);
  // A null record removes a sidecar left by an earlier outcome.
  writeReceiptSidecar(
    lease,
    PRESERVED_SOURCE_OVERRIDE_DIRECTORY,
    overrides.length === 0
      ? null
      : {
          overrides,
          receiptDigest: outcomeDigest,
          runId: lease.runId,
          schemaVersion: 1,
        }
  );
  writeReceiptSidecar(
    lease,
    PRESERVED_SOURCE_HANDOFF_DIRECTORY,
    handoffs.length === 0
      ? null
      : {
          handoffs,
          receiptDigest: outcomeDigest,
          runId: lease.runId,
          schemaVersion: 1,
        }
  );
  const written = writeLease({
    ...withMutationEvidence(lease, recordedAt),
    ownerProcess: ownerProcessEvidence(recordedAt),
    shipmentOutcome: {
      receipt,
      receiptDigest: outcomeDigest,
      recordedAt,
    },
    updatedAt: recordedAt,
  });
  return {
    lease: written,
    receiptDigest: outcomeDigest,
    recordedAt,
    summary: `Reviewed shipment outcome: ${receipt.units.length} scoped work item(s) and ${receipt.additionalPaths.length} additional final-target path(s) accounted at ${receipt.targetRevision}.${
      holds.length > 0
        ? ` ${holds.length} held unit(s) stay preserved and are not reported as delivered: ${holds.map((hold) => hold.unit.id).join(", ")}.`
        : ""
    }`,
  };
};

export const recordShipmentOutcome = (
  repositoryPath: string,
  runIdInput: string,
  agentIdInput: string,
  receiptInput: unknown,
  approval?: PreservedSourceApproval,
  lockWait?: LoopLockWait
): ShipmentOutcomeRecord => {
  const runId = requiredRunId(runIdInput);
  const agentId = requiredText(agentIdInput, "agent ID");
  const checked = checkShipmentOutcomeInput(agentId, receiptInput, approval);
  const opening = locateRepository(repositoryPath);
  // The coordination lock keeps the claim a preserved-source override binds
  // from changing between validation and the lease write.
  return withLoopStateLockBounded(
    opening.repository.commonGitDirectory,
    "record shipment outcome",
    () =>
      withWorktreeCoordinationLock(
        opening.repository.commonGitDirectory,
        "record shipment outcome",
        () => {
          const { lease: _lease, ...record } =
            recordCheckedShipmentOutcomeUnderLocks(
              repositoryPath,
              runId,
              agentId,
              checked
            );
          return record;
        }
      ),
    lockWait
  );
};

const ONE_LINE = /^[^\n]*\n$/u;

const LS_TREE_DIRECTORY_PATTERN = /^040000 tree [0-9a-f]+\t/u;

// A nonzero exit alone never proves absence. The direct lookup must
// specifically report a miss (it resolves gitlinks even without a local
// object), and a separate successful batch must name the missing path and
// echo the exact target afterward. A truncated answer cannot include both.
const confirmedAbsent = (
  root: string,
  revision: string,
  path: string
): boolean => {
  const spec = `${revision}:${path}`;
  const check = runGit(root, ["rev-parse", "--verify", "--quiet", spec], true);
  if (check.exitCode !== 1 || check.stderr || check.stdout) {
    return false;
  }
  // Use line mode on older Git, requiring -Z only for paths that
  // cannot be unambiguously represented on a single line.
  const multiline = path.includes("\n") || path.includes("\r");
  const end = multiline ? "\0" : "\n";
  const batch = runGitWithInput(
    root,
    ["cat-file", "--batch-check=%(objectname)", ...(multiline ? ["-Z"] : [])],
    `${spec}${end}${revision}${end}`,
    { GIT_NO_LAZY_FETCH: "1" }
  );
  return (
    !batch.stderr && batch.stdout === `${spec} missing${end}${revision}${end}`
  );
};

// Drafting, manual recording and automatic finalization share this proof.
// Only a complete listing of a directory or a positively confirmed absent
// path can stand in for a missing file.
export const targetTreeEntry = (
  repositoryPath: string,
  targetRevision: string,
  path: string
): string | null => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = runGit(
      repositoryPath,
      // A literal pathspec, so a file named like pathspec magic (`:README.md`)
      // reads its own entry rather than another file’s.
      ["--literal-pathspecs", "ls-tree", targetRevision, "--", path],
      true
    );
    if (result.exitCode !== 0) {
      // Retry a failed listing once, but never infer a deletion from it.
      continue;
    }
    if (result.stdout === "") {
      if (confirmedAbsent(repositoryPath, targetRevision, path)) {
        return null;
      }
      continue;
    }
    if (ONE_LINE.test(result.stdout)) {
      const match = LS_TREE_ENTRY_PATTERN.exec(result.stdout);
      if (match) {
        return `${match[1]}:${match[2]}:${match[3]}`;
      }
      if (LS_TREE_DIRECTORY_PATTERN.test(result.stdout)) {
        return null;
      }
      throw new SimpleChangesError(
        `Cannot read ${path} at ${targetRevision}: unexpected git ls-tree output.`,
        EXIT_CODES.unsafe,
        { guard: "target-tree-unreadable" }
      );
    }
  }
  throw new SimpleChangesError(
    `Cannot read ${path} at ${targetRevision}: git ls-tree twice failed or its answer was lost; retry the command.`,
    EXIT_CODES.inventory,
    { guard: "git-answer-lost" }
  );
};

export {
  openingScopeFailure,
  owesFirstScope,
  preservedSourceHandoffIssue,
  preservedSourceInstanceIssue,
  preservedSourceOverrideIssue,
  worktreeSourceEntry,
};
