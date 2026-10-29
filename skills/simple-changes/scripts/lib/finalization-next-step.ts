import type {
  FinalizationLocalTarget,
  LocalTargetLeft,
} from "./local-target-sync.ts";
import { commandWord, controllerRepo } from "./loop-lease-verify.ts";
import { UNSUPPORTED_GITLAB_REMOTE } from "./remote-inventory.ts";
import type { LoopLease, LoopVerification } from "./types.ts";
import { violationGuidanceCommands } from "./violation-guidance.ts";

/**
 * What blocks a finalization, by kind, and the one step that comes next.
 * The kinds come from the blocker lines finalization writes, so the same
 * table also classifies receipts older runtimes wrote; the read-only usage
 * scan (`tooling/simple-changes/run-scan.ts`) counts them with it.
 */

export type FinalizationBlockerKind =
  | "awaiting-user"
  | "cleanup-error"
  | "contained-branches"
  | "contained-worktrees"
  | "delivery-unverified"
  | "emergency-shipping"
  | "held-target-moved"
  | "independence-unproven"
  | "legacy-remote-inventory"
  | "manifest-violations"
  | "other"
  | "outcome-missing"
  | "outcome-stale"
  | "preserved-source-changed"
  | "primary-dirty"
  | "primary-off-target"
  | "remote-reconciliation-decisions"
  | "remote-reconciliation-invalid"
  | "remote-reconciliation-missing"
  | "remote-reconciliation-refused"
  | "remote-reconciliation-stale"
  | "remote-reconciliation-target-moved"
  | "remote-reconciliation-unreadable"
  | "run-created-worktrees"
  | "scope-missing"
  | "target-behind"
  | "target-missing"
  | "target-unresolved";

/**
 * What finalize appends to the remote reconciliation gate's line when it
 * tried to refresh the reconciliation and could not, by why.
 */
export const REMOTE_ATTEMPT_MARKERS = {
  decisions: "Finalize could not carry a recorded decision forward",
  refused: "Finalize could not record the reconciliation",
  targetMoved: "Finalize did not use GitLab's listing because its",
  unreadable: "Finalize could not read a complete listing from GitLab",
} as const;

/**
 * What finalize appends to the local target branch's line when it left the
 * branch behind or missing, followed by why.
 */
export const LOCAL_TARGET_LEFT_MARKERS = {
  behind: "Finalize did not fast-forward it",
  missing: "Finalize did not create it",
} as const;

// Either whole gate line: no receipt, or a stale or mismatched one. Finalize
// appends its sentence right after the line, so the marker that follows it
// names the kind, never a marker in the sentence's own detail.
const REMOTE_GATE_LINES =
  "Cannot end (?:a GitLab integration loop before recording a complete remote-branch reconciliation receipt\\.|the loop with a stale or mismatched remote-branch reconciliation receipt; refresh every GitLab branch and record the final accounted inventory again\\.)";

/**
 * Each kind with the start of the blocker line finalization writes for it.
 * Order matters only where two could match; the first match wins. A line
 * can name a path or branch that holds a line terminator, U+2028 or U+2029
 * among them, so every pattern is dotAll (`s`): its `.` matches those too.
 */
export const FINALIZATION_BLOCKER_PATTERNS: ReadonlyArray<
  readonly [FinalizationBlockerKind, RegExp]
> = [
  ["awaiting-user", /^Paused for the user's answer/su],
  ["scope-missing", /^Record the comprehensive shipment scope/su],
  ["manifest-violations", /^manifest violations:/su],
  ["outcome-missing", /^Record the exact reviewed shipment outcome/su],
  [
    "outcome-stale",
    /^Shipment outcome (?:targets|entry changed after review|reports held unit|omits scoped unit)/su,
  ],
  ["held-target-moved", /^Every scoped unit of \S+ is held/su],
  // Before a changed preserved source, whose line starts the same way. Both
  // lines quote the source path as JSON, so the text after it, never the
  // path's own text, tells them apart.
  [
    "independence-unproven",
    /^(?:independence-unproven: |Manually approved preserved source "(?:[^"\\]|\\.)*" is not shown to be independently reviewed: )/su,
  ],
  ["preserved-source-changed", /^Manually approved preserved source/su],
  ["delivery-unverified", /^Reconcile delivered source worktrees/su],
  ["emergency-shipping", /^Emergency Shipping remains incomplete/su],
  ["target-unresolved", /^Refresh unresolved target ref/su],
  ["legacy-remote-inventory", /^Cannot end a legacy GitLab loop/su],
  ["run-created-worktrees", /^Remove run-created worktrees/su],
  ["primary-off-target", /^Restore primary checkout/su],
  ["primary-dirty", /^Clean primary checkout/su],
  ["target-missing", /^Create local target branch/su],
  ["target-behind", /^Update local target branch/su],
  [
    "contained-worktrees",
    /^Remove clean worktrees whose branches are contained/su,
  ],
  ["contained-branches", /^Delete local branches contained in/su],
  // Before the two generic remote entries: finalize appends why it could
  // not refresh the reconciliation to either gate line.
  [
    "remote-reconciliation-unreadable",
    new RegExp(
      `^${REMOTE_GATE_LINES} ${REMOTE_ATTEMPT_MARKERS.unreadable}`,
      "su"
    ),
  ],
  [
    "remote-reconciliation-target-moved",
    new RegExp(
      `^${REMOTE_GATE_LINES} ${REMOTE_ATTEMPT_MARKERS.targetMoved}`,
      "su"
    ),
  ],
  [
    "remote-reconciliation-refused",
    new RegExp(`^${REMOTE_GATE_LINES} ${REMOTE_ATTEMPT_MARKERS.refused}`, "su"),
  ],
  [
    "remote-reconciliation-decisions",
    new RegExp(
      `^${REMOTE_GATE_LINES} ${REMOTE_ATTEMPT_MARKERS.decisions}`,
      "su"
    ),
  ],
  [
    "remote-reconciliation-invalid",
    /^Cannot end the loop with a remote-branch reconciliation receipt that no longer validates:/su,
  ],
  [
    "remote-reconciliation-missing",
    /^Cannot end a GitLab integration loop before recording a complete remote-branch reconciliation receipt/su,
  ],
  [
    "remote-reconciliation-stale",
    /^Cannot end the loop with a stale or mismatched remote-branch reconciliation receipt/su,
  ],
];

/**
 * The blocker line for a delivered outcome finalization cannot verify; a
 * reason may follow it.
 */
export const DELIVERY_UNVERIFIED_BLOCKER =
  "Reconcile delivered source worktrees and the exact current target before finalization; unaccounted source changes must remain open.";

/** The kind of one blocker line; `other` when no pattern matches. */
export const finalizationBlockerKind = (
  blocker: string
): FinalizationBlockerKind =>
  FINALIZATION_BLOCKER_PATTERNS.find(([, pattern]) =>
    pattern.test(blocker)
  )?.[0] ?? "other";

/**
 * Which blocker the next step addresses when several remain: a person's
 * answer first, then what makes the run's own records whole, then local
 * cleanup, then the provider's branches, which are reconciled last because
 * that inventory is taken after every other change. The outcome comes before
 * manifest violations: recording it needs no clean verification, and a
 * verified delivery is what lets finalization accept a primary checkout the
 * shipment moved.
 */
const PRIORITY: readonly FinalizationBlockerKind[] = [
  "awaiting-user",
  "scope-missing",
  "outcome-missing",
  "outcome-stale",
  "manifest-violations",
  "cleanup-error",
  "held-target-moved",
  "independence-unproven",
  "preserved-source-changed",
  "delivery-unverified",
  "emergency-shipping",
  "target-unresolved",
  "legacy-remote-inventory",
  "run-created-worktrees",
  "primary-off-target",
  "primary-dirty",
  "target-missing",
  "target-behind",
  "contained-worktrees",
  "contained-branches",
  "remote-reconciliation-unreadable",
  "remote-reconciliation-target-moved",
  "remote-reconciliation-refused",
  "remote-reconciliation-decisions",
  "remote-reconciliation-invalid",
  "remote-reconciliation-missing",
  "remote-reconciliation-stale",
  "other",
];

/**
 * The guard the refusal log records for an unfinished finalization or
 * `loop end` when no blocker kind names the rule that stopped it.
 */
export const FINALIZE_INCOMPLETE_GUARD = "finalize-incomplete";

// Each blocker with its kind; a line automatic cleanup reported as one of
// its errors is a cleanup error, whatever its text.
const classifiedBlockers = (
  blockers: readonly string[],
  cleanupErrors: readonly string[]
): Array<{ blocker: string; kind: FinalizationBlockerKind }> => {
  const errors = new Set(cleanupErrors);
  return blockers.map((blocker) => ({
    blocker,
    kind: errors.has(blocker)
      ? ("cleanup-error" as const)
      : finalizationBlockerKind(blocker),
  }));
};

/**
 * The kinds of `blockers`, each once, in the order the next step takes them,
 * classified as `finalizationNextStep` classifies them; the refusal log
 * records them for an unfinished finalization or `loop end`.
 */
export const blockerKindsByPriority = (
  blockers: readonly string[],
  cleanupErrors: readonly string[] = []
): FinalizationBlockerKind[] => {
  const kinds = new Set(
    classifiedBlockers(blockers, cleanupErrors).map(({ kind }) => kind)
  );
  return PRIORITY.filter((kind) => kinds.has(kind));
};

/**
 * The one step that comes next for a run finalization left open: the
 * blocker it addresses, what to do in plain words, and the command that does
 * it, filled in except for the files you write and the approvals you name.
 */
export interface FinalizationNextStep {
  /** Filled in except for `<...>` files and approvals; null when only a person can act. */
  command: string | null;
  kind: FinalizationBlockerKind;
  summary: string;
}

export interface NextStepContext {
  /** Lines from automatic cleanup that stopped it, apart from the blockers. */
  cleanupErrors: readonly string[];
  /** What finalize did about the local target branch, when it tried. */
  localTarget?: FinalizationLocalTarget | null;
  /**
   * Run author checkouts finalization kept for a retry with the run's
   * `--authoring-request`, when that retry can record the outcome.
   */
  outcomeKeptForRetry: readonly string[];
  /**
   * Why finalization did not record the outcome itself, when it tried, a
   * reason naming a step the agent can take now first.
   */
  outcomeReasons: readonly string[];
  /** The primary checkout's branch, when known. */
  primaryBranch: string | null;
  targetBranch: string | null;
  targetRevision: string | null;
  verification: LoopVerification;
}

const SHOWN_LIMIT = 300;

// How an instance-evidence blocker starts when the record itself is missing,
// unreadable or another outcome's.
const INDEPENDENCE_PREFIX = "independence-unproven: ";

const shortened = (text: string): string =>
  text.length > SHOWN_LIMIT ? `${text.slice(0, SHOWN_LIMIT - 3)}...` : text;

/** What every step's text may use: the run's words, quoted for a shell. */
interface StepInput {
  agent: string;
  blocker: string;
  context: NextStepContext;
  draft: string;
  inventory: string;
  lease: LoopLease;
  primary: string;
  reconcile: string;
  repo: string;
  resume: string;
  run: string;
}

/** A step's summary and its command. */
type Step = readonly [summary: string, command: string | null];

// The step leads with the first reason, which names an action when one can
// be taken now. When finalize kept author checkouts for a retry with the
// run's request, that retry is the command; drafting by hand stays the
// fallback, and the only path once those checkouts are gone.
const outcomeMissingStep = ({
  agent,
  context,
  draft,
  repo,
}: StepInput): Step => {
  const [reason] = context.outcomeReasons;
  const why = `Finalize could not prove the shipment outcome itself${reason ? `: ${shortened(reason)}.` : "."}`;
  const manual = (verb: string) =>
    `${verb} it, review and complete every entry, then resume the run and record it with \`loop record-outcome\`.`;
  if (context.outcomeKeptForRetry.length > 0) {
    return [
      `${why} It kept ${context.outcomeKeptForRetry.join(", ")} so a retry can read their heads: resume the run with its --authoring-request, then run \`loop finalize\` with it again. If the outcome stays open, ${manual("draft")}`,
      `simple-changes loop start --mode resume --agent-id ${agent} --authoring-request @<request.json> --repo ${repo}`,
    ];
  }
  return [`${why} ${manual("Draft")}`, draft];
};

// Finalization relinquishes the controller whenever a step remains, and a
// manifest repair is a controller command, so the step resumes the run first
// and its summary names the repair that follows.
const manifestStep = ({
  context,
  lease,
  repo,
  resume,
  run,
}: StepInput): Step => {
  const [fix] = violationGuidanceCommands(
    lease,
    context.verification.violations
  );
  const codes =
    [...new Set(context.verification.violations.map((item) => item.code))].join(
      ", "
    ) || "manifest violations";
  return fix?.startsWith("simple-changes ")
    ? [
        `The run's worktrees no longer match its records (${codes}). Finalize has released the controller, so resume the run first, then run the first fix \`loop status\` suggests, \`${fix}\`, and check the others there.`,
        resume,
      ]
    : [
        `The run's worktrees no longer match its records (${codes}).${fix ? ` ${fix}` : ""} Verify again to see each violation.`,
        `simple-changes loop verify --run-id ${run} --json --repo ${repo}`,
      ];
};

// What finalize recorded when it left the local target branch: only a
// record of this branch and target revision whose result is `left`, so one
// for another branch or target, or a receipt from before the record
// existed, says nothing about this target.
const localTargetRefusal = (
  context: NextStepContext
): LocalTargetLeft | null => {
  const sync = context.localTarget;
  return sync?.result === "left" &&
    sync.left &&
    sync.branch === context.targetBranch &&
    sync.to === context.targetRevision
    ? sync.left
    : null;
};

// Why finalize left the local target branch, as a sentence, when it
// recorded why for this target; empty otherwise.
const localTargetLeft = (context: NextStepContext): string => {
  const refusal = localTargetRefusal(context);
  return refusal ? ` Finalize left it: ${shortened(refusal.reason)}.` : "";
};

// Finalize never changes a checkout other than the run's primary, nor moves
// a branch Git counts as in use, so a branch a checkout holds or reserves
// is that checkout's owner's to release.
const RELEASE_STEP =
  "Ask that checkout's owner to finish or abort the rebase or bisect that reserves it, or to switch off it, then finalize again. The inventory shows who holds it.";

// A Git command run through a symbolic ref moves the ref it names, so the
// step names no command for a target reached through one.
const SYMBOLIC_STEP =
  "Git commands follow a symbolic ref to the ref it names, so make the branch, and the primary checkout's HEAD, name the branch itself, then finalize again. The inventory shows each branch.";

// The held-unit rules keep the branch where it is, so the step names no
// command that would move it.
const HELD_STEP =
  "The held-unit rules keep it where it is, so only the user can decide it moves: replan the run with their approval; replan status gives the digests `loop replan` needs.";

// Finalize could not settle whether the move is safe: a Git answer was lost
// or failed, or a record could not be read whole, which a retry may settle.
const RETRY_STEP =
  "Resume the run and finalize again to retry; if it is left again, settle what the reason names first.";

// The step for a local target branch finalize left for a reason no Git
// command here may override, shared by every blocker that would otherwise
// switch the primary to it, fast-forward it, or create it: a branch a
// checkout holds or reserves is released by that checkout's owner; one
// reached through a symbolic ref is corrected first; one the held-unit
// rules keep is the user's to replan; and one finalize could not settle is
// retried. `lead` says what blocks, and `name` names the branch in the
// sentence that follows it. Null for any other reason, or none recorded
// for this branch and target revision.
const refusedTargetStep = (
  lead: string,
  name: string,
  { context, inventory, repo, resume }: StepInput
): Step | null => {
  const refusal = localTargetRefusal(context);
  if (refusal === null) {
    return null;
  }
  const why = `${lead} Finalize left ${name}: ${shortened(refusal.reason)}.`;
  switch (refusal.kind) {
    case "checked-out":
      return [`${why} ${RELEASE_STEP}`, inventory];
    case "held":
      return [
        `${why} ${HELD_STEP}`,
        `simple-changes loop replan-status --json --repo ${repo}`,
      ];
    case "symbolic":
      return [`${why} ${SYMBOLIC_STEP}`, inventory];
    case "unknown":
      return [`${why} ${RETRY_STEP}`, resume];
    default:
      return null;
  }
};

const targetBehindStep = (input: StepInput): Step => {
  const { context, inventory, primary } = input;
  const { primaryBranch, targetBranch, targetRevision } = context;
  if (!(targetBranch && targetRevision)) {
    return [
      "The local target branch is behind the target. Fast-forward it.",
      inventory,
    ];
  }
  const lead = `The local target branch ${targetBranch} is behind the target.`;
  return (
    refusedTargetStep(lead, "it", input) ?? [
      `${lead}${localTargetLeft(context)} Fast-forward it to ${targetRevision}; Git refuses if it is not a fast-forward.`,
      primaryBranch === targetBranch
        ? `git -C ${primary} merge --ff-only ${targetRevision}`
        : `git -C ${primary} fetch . ${targetRevision}:refs/heads/${commandWord(targetBranch)}`,
    ]
  );
};

const TRAILING_STOP = /[.\s]+$/u;
const FINAL_STOP = /\.$/u;
const LEADING_COLON = /^:\s*/u;

const REMOTE_REFRESH_STEP =
  "Resume the run and finalize again; finalize reads GitLab and records the reconciliation itself (unless `--no-remote-fetch`).";

/** Why finalize could not refresh the remote-branch reconciliation. */
export type RemoteAttemptFailureKind =
  | "build-refused"
  | "carry-forward-incomplete"
  | "incomplete-listing"
  | "provider-unavailable"
  | "record-refused"
  | "stale-snapshot"
  | "target-mismatch";

/** The blocker kinds of a failed refresh, each its own refusal guard. */
export type RemoteAttemptBlockerKind =
  | "remote-reconciliation-decisions"
  | "remote-reconciliation-refused"
  | "remote-reconciliation-target-moved"
  | "remote-reconciliation-unreadable";

/**
 * The blocker kind a failed refresh gives the gate's line, by why it
 * failed; `loop reconcile-remote-branches --fetch` refuses under the same
 * guard.
 */
export const remoteAttemptBlockerKind = (
  kind: RemoteAttemptFailureKind
): RemoteAttemptBlockerKind => {
  switch (kind) {
    case "provider-unavailable":
    case "incomplete-listing":
      return "remote-reconciliation-unreadable";
    case "target-mismatch":
      return "remote-reconciliation-target-moved";
    case "carry-forward-incomplete":
      return "remote-reconciliation-decisions";
    default:
      return "remote-reconciliation-refused";
  }
};

/** The sentence finalize appends to the gate's line for a failed refresh. */
export const remoteAttemptSentence = (
  kind: RemoteAttemptFailureKind,
  detail: string
): string => {
  const words = detail.replace(TRAILING_STOP, "");
  switch (remoteAttemptBlockerKind(kind)) {
    case "remote-reconciliation-unreadable":
      return `${REMOTE_ATTEMPT_MARKERS.unreadable}: ${words}.`;
    case "remote-reconciliation-target-moved":
      return `${REMOTE_ATTEMPT_MARKERS.targetMoved} ${words}.`;
    case "remote-reconciliation-decisions":
      return `${REMOTE_ATTEMPT_MARKERS.decisions}: ${words}.`;
    default:
      return `${REMOTE_ATTEMPT_MARKERS.refused}: ${words}.`;
  }
};

// The detail after a marker in a blocker line, or the blocker itself.
const afterMarker = (blocker: string, marker: string): string => {
  const at = blocker.indexOf(marker);
  return at === -1
    ? blocker
    : blocker
        .slice(at + marker.length)
        .replace(LEADING_COLON, "")
        .trim();
};

/**
 * The step for a run left open after finalize could not refresh its
 * remote-branch reconciliation. The run stays open, so the step leads back
 * to finalize.
 */
const remoteAttemptStep = (
  kind: RemoteAttemptFailureKind,
  {
    blocker,
    primary,
    lease,
    resume,
  }: Pick<StepInput, "blocker" | "lease" | "primary" | "resume">,
  given?: string
): Step => {
  switch (kind) {
    case "provider-unavailable":
    case "incomplete-listing": {
      const detail =
        given ?? afterMarker(blocker, REMOTE_ATTEMPT_MARKERS.unreadable);
      // A remote automatic reconciliation does not read refuses the same
      // way every time, so the step is the manual path, not a retry.
      return [
        detail.includes(UNSUPPORTED_GITLAB_REMOTE)
          ? `${REMOTE_ATTEMPT_MARKERS.unreadable}: ${shortened(detail.replace(FINAL_STOP, ""))}. Resume the run, then give the target remote one supported URL and finalize again, or record the reconciliation yourself with \`loop reconcile-remote-branches --receipt\` and finalize with \`--no-remote-fetch\`.`
          : `${REMOTE_ATTEMPT_MARKERS.unreadable}: ${shortened(detail.replace(FINAL_STOP, ""))}. Resume the run and finalize again once GitLab answers; finalize reads it itself.`,
        resume,
      ];
    }
    case "target-mismatch": {
      const separator = lease.targetRef.indexOf("/");
      const remote =
        separator > 0
          ? ` ${commandWord(lease.targetRef.slice(0, separator))}`
          : "";
      return [
        `GitLab's ${shortened((given ?? afterMarker(blocker, REMOTE_ATTEMPT_MARKERS.targetMoved)).replace(FINAL_STOP, ""))}. Fetch the target, then resume the run and finalize again; finalize checks the shipment outcome against the new target.`,
        `git -C ${primary} fetch${remote}`,
      ];
    }
    case "carry-forward-incomplete":
      return [
        "A recorded decision could not be carried forward. Resume the run and finalize again with `--decisions <file>`.",
        resume,
      ];
    default:
      return [
        `${shortened((given ?? afterMarker(blocker, REMOTE_ATTEMPT_MARKERS.refused)).replace(FINAL_STOP, ""))}. Fix what it names, then resume the run and finalize again.`,
        resume,
      ];
  }
};

/**
 * `remoteReconciliation.next` for a relinquished run, by failure kind, with
 * the same words its blocker kind's step uses.
 */
export const remoteReconciliationNextStep = (
  lease: LoopLease,
  failure: { detail: string; kind: RemoteAttemptFailureKind }
): { command: string | null; summary: string } => {
  const agent = commandWord(lease.ownerAgentId);
  const repo = controllerRepo(lease);
  const [summary, command] = remoteAttemptStep(
    failure.kind,
    {
      blocker: "",
      lease,
      primary: commandWord(lease.primaryCheckout),
      resume: `simple-changes loop start --mode resume --agent-id ${agent} --repo ${repo}`,
    },
    failure.detail
  );
  return { command, summary };
};

const STEPS: Record<FinalizationBlockerKind, (input: StepInput) => Step> = {
  "awaiting-user": ({ resume }) => [
    "The run is paused for the user's answer. Once they answer, resume it; its scope and safety checks stay in force.",
    resume,
  ],
  "cleanup-error": ({ blocker, resume }) => [
    `Automatic cleanup stopped: ${shortened(blocker)} Fix what it names if it happens again, then resume the run and finalize again.`,
    resume,
  ],
  "contained-branches": ({ inventory }) => [
    "Local branches whose work the target already contains are still there, because finalize could not prove each one safe to delete. The inventory shows them.",
    inventory,
  ],
  "contained-worktrees": ({ inventory }) => [
    "Clean worktrees whose work the target already contains are still there, because finalize could not prove them unchanged and unclaimed. The inventory shows each one's branch, head, and claim.",
    inventory,
  ],
  // A reason after the blocker line names the checkout that keeps it open.
  "delivery-unverified": ({ blocker, inventory }) => {
    const reason = blocker.startsWith(DELIVERY_UNVERIFIED_BLOCKER)
      ? blocker.slice(DELIVERY_UNVERIFIED_BLOCKER.length).trim()
      : "";
    return [
      reason
        ? `Delivery is not verified. ${shortened(reason)} The inventory shows each change: ship, preserve, or exclude it.`
        : "A delivered unit's source checkout is not proven shipped: it has changes the outcome does not cover, or the target does not contain its head. Ship, preserve, or exclude the rest of its work.",
      inventory,
    ];
  },
  "emergency-shipping": ({ repo, run }) => [
    "Emergency Shipping is not complete. Its status names the remaining step.",
    `simple-changes loop emergency status --run-id ${run} --repo ${repo}`,
  ],
  "held-target-moved": ({ repo }) => [
    "Every scoped unit is held, but the target moved, so this run can no longer close. Replan it with the user's approval.",
    `simple-changes loop replan-status --json --repo ${repo}`,
  ],
  // The remedy leads, since a long reason is shortened. Instance evidence is
  // never attached to a recorded outcome afterwards, so a review that is not
  // shown independent is replaced, and an author's identity is attested by
  // that author.
  "independence-unproven": ({ blocker, resume }) => [
    `The recorded outcome's preserved-source review is not shown to come from another agent instance than the controller and the source's authors. Resume the run, since finalize released the controller; then get a new review from another agent instance and the user's approval and record the outcome again with \`loop record-outcome\`, or, when an author's identity is what is missing, have that author attest its commit from its own session. Why: ${shortened(blocker.startsWith(INDEPENDENCE_PREFIX) ? blocker.slice(INDEPENDENCE_PREFIX.length) : blocker)}`,
    resume,
  ],
  "legacy-remote-inventory": ({ agent, repo, run }) => [
    "This GitLab run started without an opening remote inventory, so only approved recovery can close it. Use post-cleanup recovery when cleanup is already complete, or `loop close-equivalent` when the target already contains the work.",
    `simple-changes loop recover-post-cleanup --run-id ${run} --agent-id ${agent} --receipt <file> --repo ${repo}`,
  ],
  "manifest-violations": manifestStep,
  other: ({ blocker, repo }) => [
    `${shortened(blocker)} Status shows the run's state and next commands.`,
    `simple-changes loop status --json --repo ${repo}`,
  ],
  "outcome-missing": outcomeMissingStep,
  "outcome-stale": ({ draft }) => [
    "The recorded shipment outcome no longer matches the target. Draft it again at the current target, review it, then resume the run and record it with `loop record-outcome`.",
    draft,
  ],
  "preserved-source-changed": ({ inventory }) => [
    "A user-approved preserved source changed after the outcome was recorded. Look at what changed, then record the outcome again with a fresh approval or ship the new work.",
    inventory,
  ],
  "primary-dirty": ({ inventory }) => [
    "The primary checkout has changes no proof covers. Classify each one against the target: ship newer work, preserve or exclude what is unrelated, and prune what is proven obsolete.",
    inventory,
  ],
  // A switch to a branch finalize left for a refusal would put the primary
  // on a branch it may not use, so the refusal's step comes first.
  "primary-off-target": (input) => {
    const { context, inventory, primary } = input;
    const lead = `The primary checkout is not on ${context.targetBranch ?? "the target branch"}.`;
    return (
      (context.targetBranch
        ? refusedTargetStep(lead, context.targetBranch, input)
        : null) ?? [
        `${lead} Once its work is shipped, preserved, or excluded, switch it back.`,
        context.targetBranch
          ? `git -C ${primary} switch ${commandWord(context.targetBranch)}`
          : inventory,
      ]
    );
  },
  "remote-reconciliation-decisions": (input) =>
    remoteAttemptStep("carry-forward-incomplete", input),
  "remote-reconciliation-invalid": ({ blocker, resume }) => [
    `The recorded receipt or one of its records no longer matches (${shortened(blocker.slice(blocker.indexOf(":") + 1).trim())}). Resume the run and finalize again; finalize reads GitLab and records the receipt and its records again.`,
    resume,
  ],
  "remote-reconciliation-missing": ({ resume }) => [
    `This GitLab run has no remote-branch reconciliation receipt. ${REMOTE_REFRESH_STEP}`,
    resume,
  ],
  "remote-reconciliation-refused": (input) =>
    remoteAttemptStep("record-refused", input),
  "remote-reconciliation-stale": ({ resume }) => [
    `The recorded remote-branch reconciliation no longer matches the target or the provider. ${REMOTE_REFRESH_STEP}`,
    resume,
  ],
  "remote-reconciliation-target-moved": (input) =>
    remoteAttemptStep("target-mismatch", input),
  "remote-reconciliation-unreadable": (input) =>
    remoteAttemptStep("incomplete-listing", input),
  "run-created-worktrees": ({ inventory }) => [
    "Worktrees this run created are still there. Finalize removes each one once it is clean, the target contains its head, and no one else still claims it; the inventory shows which of those is missing.",
    inventory,
  ],
  // Finalization froze the scope, so no resumed controller can record a
  // first one; only approved recovery closes the run.
  "scope-missing": ({ agent, repo, run }) => [
    `This Ship run never recorded its shipment scope, and finalize froze it, so no resumed run can record one. If the target already contains the work, close the run with \`simple-changes loop close-equivalent --run-id ${run} --agent-id ${agent} --approved-by <user> --reason <why> --repo ${repo}\`; otherwise replan it with the user's approval: replan status gives the digests \`loop replan\` needs.`,
    `simple-changes loop replan-status --json --repo ${repo}`,
  ],
  "target-behind": targetBehindStep,
  "target-missing": (input) => {
    const { context, inventory, primary } = input;
    const lead = `The local target branch${context.targetBranch ? ` ${context.targetBranch}` : ""} does not exist.`;
    return (
      refusedTargetStep(lead, "it", input) ?? [
        `${lead}${localTargetLeft(context)} Create it at the target.`,
        context.targetBranch && context.targetRevision
          ? `git -C ${primary} branch ${commandWord(context.targetBranch)} ${context.targetRevision}`
          : inventory,
      ]
    );
  },
  "target-unresolved": ({ lease, primary }) => [
    `The target ${lease.targetRef} cannot be resolved. Fetch it, then resume and finalize again.`,
    `git -C ${primary} fetch`,
  ],
};

const stepFor = (
  kind: FinalizationBlockerKind,
  blocker: string,
  lease: LoopLease,
  context: NextStepContext
): FinalizationNextStep => {
  const run = lease.runId;
  const agent = commandWord(lease.ownerAgentId);
  const repo = controllerRepo(lease);
  const primary = commandWord(lease.primaryCheckout);
  const [summary, command] = STEPS[kind]({
    agent,
    blocker,
    context,
    draft: `simple-changes loop draft-outcome --run-id ${run} --output <outcome.json> --repo ${repo}`,
    inventory: `simple-changes inventory --json --repo ${primary}`,
    lease,
    primary,
    reconcile: `simple-changes loop reconcile-remote-branches --run-id ${run} --agent-id ${agent} --receipt <final-inventory.json> --repo ${repo}`,
    repo,
    resume: `simple-changes loop start --mode resume --agent-id ${agent} --repo ${repo}`,
    run,
  });
  return { command, kind, summary };
};

/**
 * The one step that comes next, or null when nothing blocks. Cleanup errors
 * are passed apart from the blocker lines, since their text names no kind.
 */
export const finalizationNextStep = (
  lease: LoopLease,
  blockers: readonly string[],
  context: NextStepContext
): FinalizationNextStep | null => {
  const classified = classifiedBlockers(blockers, context.cleanupErrors);
  const [first] = PRIORITY.flatMap((kind) =>
    classified.filter((item) => item.kind === kind)
  );
  return first ? stepFor(first.kind, first.blocker, lease, context) : null;
};
