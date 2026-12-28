import { isAbsolute, join, resolve } from "node:path";
import { completeListing } from "./git-complete.ts";
import { checkoutMarkerTarget } from "./git-location.ts";
import {
  assertExactBranch,
  captureInventory,
  isLossyName,
  locateRepository,
  parseWorktreeList,
} from "./inventory.ts";
import { validRefName } from "./local-target-sync.ts";
import {
  controllerLifecycle,
  effectiveShipmentScopeFrozenAt,
  type LeaseLiveness,
  leaseLiveness,
  loopLeasePath,
  loopManifestDigest,
  readControllerBinding,
  readLeaseFromCommonDirectory,
  staleLeaseRecoveryCommand,
  withConcurrentAuthorAdmissions,
} from "./loop-lease-core.ts";
import { archiveRecordedCommand } from "./loop-lease-recovery.ts";
import { openingScopeFailure, owesFirstScope } from "./loop-lease-shipment.ts";
import {
  commandWord,
  controllerRepo,
  emptyVerification,
  registeredController,
  unmutatedCloseReady,
  verificationAgainst,
} from "./loop-lease-verify.ts";
import {
  checkoutEntry,
  linkedCheckoutDirectories,
} from "./managed-worktrees.ts";
import { withGitDeadline } from "./process.ts";
import { closesAsQueued } from "./queued-completion.ts";
import { withReadOnlyGit } from "./read-only-git.ts";
import type { LoopLease, LoopVerification } from "./types.ts";
import { violationGuidanceCommands } from "./violation-guidance.ts";
import {
  readCoordinationDocumentFromCommonDirectory,
  worktreeCoordinationPath,
} from "./worktree-coordination.ts";

// Only an explicit detachment is null. Inexact names refuse the report.
type Branch = string | null;
interface RecordedPath {
  path: string;
  recordedBranch: Branch;
  source: "manifest" | "claim";
}
type Finding =
  | { kind: "late-claim"; path: string; branch: Branch }
  | { kind: "unclaimed-addition"; path: string; branch: Branch }
  | {
      kind: "stale-claim";
      path: string;
      recordedBranch: Branch;
      claimId: string;
    }
  | (RecordedPath & { kind: "branch-switched"; branch: Branch })
  | (RecordedPath & { kind: "absent" | "unlisted" });

const byPath = <T extends { branch: Branch; path: string }>(rows: T[]) => {
  const indexed = new Map<string, T>();
  for (const row of rows) {
    const { branch, path } = row;
    assertExactBranch(branch, "the worktree preflight");
    if (
      !isAbsolute(path) ||
      resolve(path) !== path ||
      isLossyName(path) ||
      indexed.has(path) ||
      (branch !== null && !validRefName(`refs/heads/${branch}`))
    ) {
      throw new Error("Worktree preflight found an ambiguous path or branch.");
    }
    indexed.set(path, row);
  }
  return indexed;
};

// Require an explicit local branch or detached marker before using the
// inventory parser. In particular, a missing branch line is not detachment.
const CHECKOUT_RECORD =
  /^worktree [^\n]+\nHEAD (?:[0-9a-f]{40}|[0-9a-f]{64})\n(?:branch refs\/heads\/[^\n]+|detached)(?:\nlocked(?: [^\n]*)?)?(?:\nprunable(?: [^\n]*)?)?$/u;

const listedCheckouts = (directory: string, common: string) => {
  const { stdout, stderr } = completeListing(
    directory,
    ["worktree", "list", "--porcelain"],
    "\n\n",
    false
  );
  if (
    stderr ||
    !stdout
      .slice(0, -2)
      .split("\n\n")
      .every(
        (block) =>
          CHECKOUT_RECORD.test(block) &&
          isAbsolute(block.slice("worktree ".length, block.indexOf("\n")))
      )
  ) {
    throw new Error("Git did not give an exact worktree listing.");
  }
  const rows = parseWorktreeList(stdout);
  const branches = new Set<string>();
  for (const { branch } of rows) {
    if (!branch) {
      continue;
    }
    if (branches.has(branch)) {
      throw new Error("Duplicate branch registration in preflight.");
    }
    branches.add(branch);
  }
  const listed = byPath(rows);
  const primary = rows[0]?.path;
  if (
    !primary ||
    checkoutMarkerTarget(primary, { repository: directory }) !== common
  ) {
    throw new Error(
      "Cannot confirm the primary checkout in Git's worktree list."
    );
  }
  // Consume each non-primary path exactly once. A cut at a record boundary
  // still ends with a blank line, and two records can name the same path.
  const unmatched = new Set(listed.keys());
  unmatched.delete(primary);
  const links = new Map<string, string>();
  for (const { checkout, gitDirectory } of linkedCheckoutDirectories(common)) {
    if (!unmatched.delete(checkout)) {
      throw new Error("Duplicate or unlisted linked checkout record.");
    }
    links.set(checkout, gitDirectory);
  }
  if (unmatched.size) {
    throw new Error(
      "Git's worktree list disagrees with its linked checkout records."
    );
  }
  return { links, listed };
};

const hasStateFile = (path: string) => {
  const entry = checkoutEntry(path);
  if (entry && (!entry.isFile() || entry.size > 16 * 1024 * 1024)) {
    throw new Error(
      "Worktree preflight requires regular state files of at most 16 MiB each."
    );
  }
  return entry !== null;
};

const preflightClaims = (common: string) => {
  if (!hasStateFile(worktreeCoordinationPath(common))) {
    return [];
  }
  const document = readCoordinationDocumentFromCommonDirectory(common, {
    requirePresent: true,
  });
  const ids = new Set<string>();
  for (const claim of document.claims) {
    if (ids.has(claim.claimId)) {
      throw new Error("Duplicate worktree claim ID in coordination state.");
    }
    ids.add(claim.claimId);
    if (
      claim.commonGitDirectory !== common ||
      claim.repositoryId !== document.repositoryId
    ) {
      throw new Error("Worktree claim belongs to a different repository.");
    }
  }
  // The ownership check keeps stale claims until release.
  return document.claims.filter(({ state }) => state !== "released");
};

const preflightRecords = (common: string) => {
  const lease = hasStateFile(loopLeasePath(common))
    ? readLeaseFromCommonDirectory(common)
    : null;
  if (!lease) {
    throw new Error(
      "No active loop manifest to compare with Git's worktree list."
    );
  }
  if (lease.commonGitDirectory !== common) {
    throw new Error(
      "Worktree preflight state belongs to a different repository."
    );
  }
  return {
    claims: byPath(preflightClaims(common)),
    manifest: byPath(lease.worktrees),
    runId: lease.runId,
  };
};

const checkoutPresent = (
  path: string,
  gitDirectory: string | undefined,
  prunable = false
) => {
  const entry = checkoutEntry(path);
  if (!entry) {
    return false;
  }
  if (!entry.isDirectory() || prunable) {
    throw new Error(`Uncertain checkout at ${JSON.stringify(path)}.`);
  }
  if (
    gitDirectory &&
    (!checkoutEntry(join(path, ".git"))?.isFile() ||
      checkoutMarkerTarget(path, { repository: path }) !== gitDirectory)
  ) {
    throw new Error(
      `Cannot confirm the linked checkout marker at ${JSON.stringify(path)}.`
    );
  }
  return true;
};

const inspectWorktrees = (directory: string) => {
  const { commonGitDirectory: common } = locateRepository(directory).repository;
  const { claims, manifest, runId } = preflightRecords(common);
  const { links, listed } = listedCheckouts(directory, common);
  const findings: Finding[] = [];
  const paths = new Set([
    ...listed.keys(),
    ...manifest.keys(),
    ...claims.keys(),
  ]);
  for (const path of [...paths].sort()) {
    const current = listed.get(path);
    const present = checkoutPresent(path, links.get(path), current?.prunable);
    const registered = manifest.get(path);
    const claim = claims.get(path);
    if (
      current &&
      present &&
      !registered &&
      claim &&
      claim.state !== "stale" &&
      claim.branch === current.branch
    ) {
      findings.push({ branch: current.branch, kind: "late-claim", path });
    }
    if (current && !registered && !claim) {
      if (!present) {
        throw new Error(
          `Git lists an absent addition at ${JSON.stringify(path)}.`
        );
      }
      findings.push({
        branch: current.branch,
        kind: "unclaimed-addition",
        path,
      });
      continue;
    }
    const compare = (
      source: RecordedPath["source"],
      recordedBranch: Branch
    ) => {
      const evidence = { path, recordedBranch, source };
      if (!present) {
        findings.push({ ...evidence, kind: "absent" });
      } else if (!current) {
        findings.push({ ...evidence, kind: "unlisted" });
      } else if (current.branch !== recordedBranch) {
        findings.push({
          ...evidence,
          branch: current.branch,
          kind: "branch-switched",
        });
      }
    };
    if (registered) {
      compare("manifest", registered.branch);
    }
    if (claim?.state === "stale") {
      findings.push({
        claimId: claim.claimId,
        kind: "stale-claim",
        path,
        recordedBranch: claim.branch,
      });
    }
    if (claim && claim.branch !== registered?.branch) {
      compare("claim", claim.branch);
    }
  }
  return {
    findings,
    note: `Local paths and branches only. Contents, claim freshness and collisions were not checked. Full merge verification uses simple-changes loop verify --run-id ${runId} --for merge --repo ${commandWord(directory)}`,
    runId,
  };
};

export const worktreePreflight = (directory: string) =>
  withReadOnlyGit(() =>
    withGitDeadline(5000, () => inspectWorktrees(directory))
  );

export interface LoopGuidance {
  headline: string;
  nextCommands: string[];
}

interface LoopGuidanceContext {
  // Why this run's first shipment scope can no longer be recorded, whatever
  // plan is offered; null when it still can, or when no first scope is owed.
  firstScopeFailure: string | null;
  liveness: LeaseLiveness | null;
  unmutatedCloseAvailable: boolean;
}

// A recorded outcome disables `loop replan`; name the approved archival that
// remains for a released run, paused or not, that can no longer finish.
const withArchiveRecordedGuidance = (
  lease: LoopLease,
  guidance: LoopGuidance
): LoopGuidance =>
  lease.shipmentOutcome && effectiveShipmentScopeFrozenAt(lease)
    ? {
        headline: `${guidance.headline} It already recorded a shipment outcome, so \`loop replan\` cannot archive it; if it can no longer finish, its owner may archive it with explicit user approval through \`loop replan-status\` and \`loop archive-recorded\`, which never counts as delivery.`,
        nextCommands: [
          ...guidance.nextCommands,
          "simple-changes loop replan-status --json",
          archiveRecordedCommand(lease, "<digest>", "<digest>"),
        ],
      }
    : guidance;

const resumeCommands = (lease: LoopLease): string[] => [
  `simple-changes loop start --mode resume --agent-id <you> --repo ${controllerRepo(lease)}`,
  `simple-changes loop close-equivalent --run-id ${lease.runId} --agent-id <you> --approved-by <user> --reason <why> --repo ${controllerRepo(lease)}`,
];

const relinquishedGuidance = (lease: LoopLease): LoopGuidance =>
  withArchiveRecordedGuidance(lease, {
    headline: `Loop ${lease.runId} has released its controller. Resume it to finish its recorded work; takeover approval is unnecessary. Its existing scope and safety checks still apply.`,
    nextCommands: resumeCommands(lease),
  });

// A Queue or Sweep run never merges or records a shipment outcome: it ends
// with its own branches pushed and their proposals recorded.
const queuedRunGuidance = (lease: LoopLease): LoopGuidance | null =>
  closesAsQueued(lease) && !lease.shipmentOutcome
    ? {
        headline: `Loop ${lease.runId} is healthy. It is a ${lease.mode} run, so it ends queued for review, not merged: push each unit's own branch, open its proposal, record it with \`proposal record-authors\`, then finalize. Finalize finds each branch's proposal from that record and closes the run when every run-created branch is committed and on the remote at its exact head. It merges nothing, deletes nothing, and leaves uncommitted work in the primary checkout exactly as it is.`,
        nextCommands: [
          "simple-changes proposal record-authors --proposal <id> --base <sha> --head <sha>",
          `simple-changes loop finalize --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --reason <why>`,
        ],
      }
    : null;

const loopGuidanceFor = (
  lease: LoopLease | null,
  verification: LoopVerification,
  {
    firstScopeFailure,
    liveness,
    unmutatedCloseAvailable,
  }: LoopGuidanceContext = {
    firstScopeFailure: null,
    liveness: null,
    unmutatedCloseAvailable: false,
  }
): LoopGuidance => {
  if (!lease) {
    return {
      headline: "No active integration loop.",
      nextCommands: ["simple-changes loop start --mode MODE --agent-id <you>"],
    };
  }
  const lifecycle = controllerLifecycle(lease);
  const awaitingUser =
    lifecycle.status === "relinquished"
      ? readControllerBinding(lease)?.awaitingUser
      : null;
  if (awaitingUser) {
    return withArchiveRecordedGuidance(lease, {
      headline: `Loop ${lease.runId} is paused waiting on the user: ${awaitingUser.questions.join(" | ")}. Once they answer, resume it; takeover approval is unnecessary, and its existing scope and safety checks still apply.`,
      nextCommands: resumeCommands(lease),
    });
  }
  if (lifecycle.status === "relinquished") {
    return relinquishedGuidance(lease);
  }
  if (liveness?.state === "stale") {
    return {
      headline: `Loop ${lease.runId} is stale: ${
        liveness.ownerSessionEnded
          ? `the harness session of its owner ${lease.ownerAgentId} has exited`
          : `its owner ${lease.ownerAgentId} cannot be proven alive`
      } and it last recorded activity at ${liveness.lastUpdatedAt}. Clearing the lease with user approval keeps every worktree and receipt.`,
      nextCommands: [
        staleLeaseRecoveryCommand(lease),
        `simple-changes loop takeover --run-id ${lease.runId} --agent-id <you> --manifest-digest ${loopManifestDigest(lease)} --approved-by <user> --reason <why>`,
      ],
    };
  }
  // Scope guidance follows record-scope's own invariants rather than the
  // whole-repository digest, so an untouched run whose scope can still be
  // recorded is told to record it, not to end.
  const endCommand = `simple-changes loop end --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --reason <why>`;
  const startCommand = `simple-changes loop start --mode ${lease.mode} --agent-id ${lease.ownerAgentId}`;
  if (unmutatedCloseAvailable && firstScopeFailure) {
    return {
      headline: `Loop ${lease.runId} has not changed anything, but its shipment scope can no longer be recorded. ${firstScopeFailure} Close this untouched run with \`loop end\`; a fresh \`loop start\` then takes a new baseline.`,
      nextCommands: [endCommand, startCommand],
    };
  }
  if (firstScopeFailure && lease.firstMutationAt !== null) {
    return {
      headline: `Loop ${lease.runId} can no longer record its first shipment scope. ${firstScopeFailure} It has already recorded mutation evidence, so \`loop end\` cannot close it: finalize it, which relinquishes its controller, then replan it with explicit approval.`,
      nextCommands: [
        `simple-changes loop finalize --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --reason <why>`,
        "simple-changes loop replan-status --json",
        `simple-changes loop replan --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --manifest-digest <digest> --status-digest <digest> --approved-by <user> --reason <why>`,
      ],
    };
  }
  if (!verification.ok) {
    const nextCommands = violationGuidanceCommands(
      lease,
      verification.violations
    );
    if (unmutatedCloseAvailable) {
      return {
        headline: `Verification for ${lease.runId} is failing with ${verification.violations.length} violation(s); resolve each violation before recording scope or guarded mutations. This run has not changed anything yet, so \`loop end\` can instead close it for a fresh \`loop start\`.`,
        nextCommands: [...nextCommands, endCommand],
      };
    }
    return {
      headline: `Verification for ${lease.runId} is failing with ${verification.violations.length} violation(s); resolve each violation before guarded mutations.`,
      nextCommands,
    };
  }
  if (lease.shipmentScopeRequired && !lease.shipmentScope) {
    return {
      headline: `Loop ${lease.runId} is healthy but has no recorded shipment scope; record it before shared integration or worktree mutations. Record-scope accepts unrelated changes made since loop start, such as claimed authors' edits and commits, other branches, and stashes. It still refuses when the target moved; policy, capabilities, or remote bindings changed; verification fails; or the controller checkout or a scoped source worktree changed since loop start.`,
      nextCommands: [
        `simple-changes loop record-scope --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --receipt <file>`,
      ],
    };
  }
  const queuedGuidance = queuedRunGuidance(lease);
  if (queuedGuidance) {
    return queuedGuidance;
  }
  if (!lease.shipmentOutcome) {
    return {
      headline: `Loop ${lease.runId} is healthy; continue the shipment. Finalizing records its outcome when Git proves it; otherwise draft it with \`loop draft-outcome\`, review it, and record it with \`loop record-outcome\`.`,
      nextCommands: [
        `simple-changes loop record-outcome --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --receipt <file>`,
        `simple-changes loop finalize --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --reason <why>`,
      ],
    };
  }
  return {
    headline: `Loop ${lease.runId} has a recorded shipment outcome; finalize to close; cleanup needs separate approval.`,
    nextCommands: [
      `simple-changes loop finalize --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --reason <why>`,
    ],
  };
};

export const loopStatus = (
  repositoryPath: string
): {
  guidance: LoopGuidance;
  lease: LoopLease | null;
  liveness: LeaseLiveness | null;
  verification: LoopVerification;
} => {
  const inventory = captureInventory(repositoryPath);
  const storedLease = readLeaseFromCommonDirectory(
    inventory.repository.commonGitDirectory
  );
  let lease = storedLease;
  if (storedLease && controllerLifecycle(storedLease).status === "active") {
    lease = withConcurrentAuthorAdmissions(storedLease, inventory);
  }
  const verification = lease
    ? verificationAgainst(lease, inventory)
    : emptyVerification(inventory);
  const liveness = storedLease ? leaseLiveness(storedLease) : null;
  return {
    guidance: loopGuidanceFor(lease, verification, {
      // The target binding is resolved from the current checkout's branch,
      // so the scope invariants are judged only from the controller checkout,
      // where record-scope itself must run.
      firstScopeFailure:
        lease &&
        owesFirstScope(lease) &&
        registeredController(lease)?.path ===
          inventory.repository.currentCheckout
          ? openingScopeFailure(lease, inventory)
          : null,
      liveness,
      unmutatedCloseAvailable: lease
        ? unmutatedCloseReady(lease, inventory, verification)
        : false,
    }),
    lease,
    liveness,
    verification,
  };
};
