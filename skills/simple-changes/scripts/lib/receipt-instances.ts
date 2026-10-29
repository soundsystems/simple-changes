import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { sha256Json } from "./hash.ts";
import {
  type Attestation,
  executorIndependence,
  headCoverage,
  type RuntimeIdentity,
  readReviewLedger,
} from "./review-ledger.ts";
import { validateSchema, validateSchemaDocument } from "./schema.ts";
import type {
  PreservedSourceHandoffReceipt,
  PreservedSourceOverrideReceipt,
} from "./types.ts";
import {
  type ClaimSessionMark,
  sessionMatchesMark,
} from "./worktree-coordination.ts";

// ---------------------------------------------------------------------------
// Agent-instance independence for the reviewed receipts
//
// The replacement-lineage receipt, the preserved-source override, and the
// preserved-source handoff each name a reviewer, a controller, and authors by
// agent ID. Their agent-ID rules run first and are unchanged. These checks
// then judge the reviewer by agent instance, exactly as the review ledger
// does (`executorIndependence`): the reviewer's reported identity must show
// an instance or a session, so must the controller's executing identity, and
// the reviewer must be another instance than the controller and every author
// record the run can see. A definite match refuses before missing evidence
// does. The approver is the user, who has no agent instance, so only the
// agent-ID rules apply to it.

export type InstanceRuleCode =
  | "independence-unproven"
  | "reviewer-not-independent";

export interface InstanceFailure {
  code: InstanceRuleCode;
  /** Starts with the code, then names the parties and the next step. */
  message: string;
}

/** A controller identity the reviewer is compared with. */
export interface ControllerParty {
  agentId: string;
  identity: RuntimeIdentity;
  /**
   * `executing`: the command's own identity. `bound-session`: the session the
   * run's controller binding records, when it differs, as a session only.
   */
  source: "executing" | "bound-session";
}

/** One attestation of one commit, as the review ledger resolves it. */
export interface AuthorAttestation {
  attestation: Attestation;
  commit: string;
}

/**
 * Every recorded attestation (completed ones included), which a definite
 * match reads, and the effective ones, which missing evidence reads.
 */
export interface CommitAttestations {
  effective: AuthorAttestation[];
  recorded: AuthorAttestation[];
}

export interface InstanceParties {
  attestations: CommitAttestations;
  /** Every session mark on every claim the receipt's authors held. */
  claimMarks: readonly ClaimSessionMark[];
  /** The executing controller first, then a bound session that differs. */
  controllers: readonly ControllerParty[];
  reviewer: { agentId: string; identity: RuntimeIdentity | null };
  /** Where the reviewer's identity is given: an option or a receipt field. */
  reviewerInput: string;
  /** What to do about an attested author that shows no instance or session. */
  unshownAuthorStep: string;
}

/** What the instance comparison read, reported beside a verdict. */
export interface InstanceSummary {
  attestationsCompared: number;
  claimSessionsCompared: number;
  controller: RuntimeIdentity;
  reviewer: RuntimeIdentity;
  verdict: "independent";
}

const IDENTITY_SCHEMA = { $ref: "review-ledger.schema.json#/$defs/identity" };

/**
 * A reported identity in the review ledger's shape: exactly `agent`,
 * `harness`, `instance`, and `session`, each a string or null, with the
 * ledger's patterns.
 */
export const parseReportedIdentity = (
  value: unknown,
  label: string,
  exitCode: number = EXIT_CODES.validation
): RuntimeIdentity => {
  let identity: RuntimeIdentity;
  try {
    identity = validateSchemaDocument<RuntimeIdentity>(
      label,
      IDENTITY_SCHEMA,
      value
    );
  } catch (error) {
    throw SimpleChangesError.withCause(
      `${label} must be a reported identity: an object with exactly agent, harness, instance, and session, each a string or null (${error instanceof Error ? error.message : String(error)}).`,
      exitCode,
      error,
      { guard: "reported-identity-invalid" }
    );
  }
  return {
    agent: identity.agent,
    harness: identity.harness,
    instance: identity.instance,
    session: identity.session,
  };
};

export const REVIEWER_INSTANCE_OPTION = "--reviewer-instance";

/**
 * Parses `--reviewer-instance`: JSON text, or `@path` to a JSON file, holding
 * the identity the reviewer reported. Anything invalid is a usage error.
 */
export const parseReviewerInstanceOption = (text: string): RuntimeIdentity => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      text.startsWith("@") ? readFileSync(resolve(text.slice(1)), "utf8") : text
    ) as unknown;
  } catch (error) {
    throw SimpleChangesError.withCause(
      `${REVIEWER_INSTANCE_OPTION} must be JSON or @path to a JSON file: ${error instanceof Error ? error.message : String(error)}`,
      EXIT_CODES.usage,
      error
    );
  }
  return parseReportedIdentity(
    parsed,
    REVIEWER_INSTANCE_OPTION,
    EXIT_CODES.usage
  );
};

/** Whether an identity shows an agent instance or a harness session. */
export const identityShown = (identity: RuntimeIdentity): boolean =>
  identity.instance !== null || identity.session !== null;

/**
 * The recorded and effective attestations of `commits`, or null when the
 * review ledger is malformed and cannot say.
 */
export const commitAttestations = (
  commonGitDirectory: string,
  commits: readonly string[]
): CommitAttestations | null => {
  const ledger = readReviewLedger(commonGitDirectory);
  if (ledger.state === "malformed") {
    return null;
  }
  const coverage = headCoverage(ledger.ledger, commits);
  const listed = (lists: Record<string, Attestation[]>): AuthorAttestation[] =>
    commits.flatMap((commit) =>
      (lists[commit] ?? []).map((attestation) => ({ attestation, commit }))
    );
  return {
    effective: listed(coverage.authors),
    recorded: listed(coverage.recordedAuthors),
  };
};

// A claim mark records a session and nothing else, so it compares as a
// session-only record would: the same session is the same agent, and a
// reviewer that names no session cannot be told apart.
const markIndependence = (
  reviewer: RuntimeIdentity,
  mark: ClaimSessionMark
): "independent" | "same" | "unknown" => {
  if (reviewer.session === null) {
    return "unknown";
  }
  return sessionMatchesMark(reviewer.session, mark.mark)
    ? "same"
    : "independent";
};

const shown = (identity: RuntimeIdentity): string => {
  const parts = [
    identity.instance === null ? null : `instance ${identity.instance}`,
    identity.session === null ? null : `session ${identity.session}`,
  ].filter((part) => part !== null);
  return parts.length > 0 ? parts.join(", ") : "neither instance nor session";
};

// Which evidence two records share; called only for a `same` pair.
const sharedEvidence = (
  reviewer: RuntimeIdentity,
  other: RuntimeIdentity
): string =>
  reviewer.instance !== null && other.instance !== null
    ? `equal instance ${reviewer.instance}`
    : `equal session ${reviewer.session}`;

const controllerName = (controller: ControllerParty): string =>
  controller.source === "executing"
    ? `controller ${controller.agentId}`
    : `controller ${controller.agentId}'s bound session`;

const authorName = (author: AuthorAttestation): string =>
  author.attestation.logicalId
    ? `the attested author ${author.attestation.logicalId} of commit ${author.commit}`
    : `an attested author of commit ${author.commit}`;

const failure = (code: InstanceRuleCode, message: string): InstanceFailure => ({
  code,
  message: `${code}: ${message}`,
});

const notIndependent = (
  reviewer: InstanceParties["reviewer"],
  party: string,
  evidence: string
): InstanceFailure =>
  failure(
    "reviewer-not-independent",
    `reviewer ${reviewer.agentId} is the same agent instance as ${party} (${evidence}), even though it is recorded under another agent ID. The review must come from another agent instance; get a new review.`
  );

// A definite match with any controller, any recorded attestation, or any
// session that held an author's claim.
const firstSame = (
  parties: InstanceParties,
  reviewer: RuntimeIdentity
): InstanceFailure | null => {
  for (const controller of parties.controllers) {
    if (executorIndependence(reviewer, controller.identity) === "same") {
      return notIndependent(
        parties.reviewer,
        controllerName(controller),
        sharedEvidence(reviewer, controller.identity)
      );
    }
  }
  for (const author of parties.attestations.recorded) {
    if (executorIndependence(reviewer, author.attestation) === "same") {
      return notIndependent(
        parties.reviewer,
        authorName(author),
        `${sharedEvidence(reviewer, author.attestation)}; recorded ${shown(author.attestation)}`
      );
    }
  }
  for (const mark of parties.claimMarks) {
    if (markIndependence(reviewer, mark) === "same") {
      return notIndependent(
        parties.reviewer,
        `${mark.actorAgentId}, which held claim ${mark.claimId}`,
        `equal session ${reviewer.session}`
      );
    }
  }
  return null;
};

// A pair that cannot be compared: the two records name no evidence of the
// same kind.
const firstUnknown = (
  parties: InstanceParties,
  reviewer: RuntimeIdentity
): InstanceFailure | null => {
  const { agentId } = parties.reviewer;
  for (const controller of parties.controllers) {
    if (executorIndependence(reviewer, controller.identity) === "unknown") {
      return failure(
        "independence-unproven",
        `reviewer ${agentId} reports ${shown(reviewer)} and ${controllerName(controller)} reports ${shown(controller.identity)}, so neither an instance nor a session can be compared and the reviewer cannot be shown to be another agent instance. Relay the reviewer's ${reviewer.session === null ? "session or thread ID" : "instance ID"} in ${parties.reviewerInput}, or run this command with --instance.`
      );
    }
  }
  for (const author of parties.attestations.effective) {
    if (executorIndependence(reviewer, author.attestation) !== "unknown") {
      continue;
    }
    if (!identityShown(author.attestation)) {
      return failure(
        "independence-unproven",
        `commit ${author.commit}'s attested author ${author.attestation.logicalId ?? "(no agent ID)"} recorded neither an instance nor a session, so the reviewer cannot be shown to be another instance. ${parties.unshownAuthorStep}`
      );
    }
    return failure(
      "independence-unproven",
      `reviewer ${agentId} reports ${shown(reviewer)} and ${authorName(author)} recorded ${shown(author.attestation)}, so neither an instance nor a session can be compared. Relay the reviewer's ${reviewer.session === null ? "session or thread ID" : "instance ID"} in ${parties.reviewerInput}.`
    );
  }
  for (const mark of parties.claimMarks) {
    if (markIndependence(reviewer, mark) === "unknown") {
      return failure(
        "independence-unproven",
        `claim ${mark.claimId} of ${mark.actorAgentId} records only the session that held it, and reviewer ${agentId} reports no session, so the two cannot be compared. Relay the reviewer's harness session or thread ID in ${parties.reviewerInput}.`
      );
    }
  }
  return null;
};

/**
 * The first reason the reviewer is not shown to be another agent instance,
 * or null: no reviewer identity given; a reviewer or executing controller
 * that shows neither instance nor session; then a definite match with any
 * controller, any recorded attestation or any claim session; then a pair
 * that cannot be compared with any controller, any effective attestation or
 * any claim session. Pairs are judged by `executorIndependence`.
 */
export const instanceIndependence = (
  parties: InstanceParties
): InstanceFailure | null => {
  const { agentId, identity } = parties.reviewer;
  if (identity === null) {
    return failure(
      "independence-unproven",
      `the receipt names reviewer ${agentId}, but no reviewer instance was given, so it cannot be shown to be another agent instance than the controller and every author. Pass ${parties.reviewerInput} with the instance and session the reviewer reported. The receipt and its approval stay valid.`
    );
  }
  if (!identityShown(identity)) {
    return failure(
      "independence-unproven",
      `reviewer ${agentId}'s reported identity names neither an agent instance nor a session. Relay what its harness reports: its instance ID, or its session or thread ID, in ${parties.reviewerInput}.`
    );
  }
  const [executing] = parties.controllers;
  if (!(executing && identityShown(executing.identity))) {
    return failure(
      "independence-unproven",
      `this command reports no harness session and no --instance for controller ${executing?.agentId ?? "(unknown)"}. Run it from the controller's harness session, or pass --instance or --identity-receipt.`
    );
  }
  return firstSame(parties, identity) ?? firstUnknown(parties, identity);
};

/** What a passing comparison read. */
export const instanceSummary = (
  parties: InstanceParties & { reviewer: { identity: RuntimeIdentity } }
): InstanceSummary => ({
  attestationsCompared: parties.attestations.recorded.length,
  claimSessionsCompared: parties.claimMarks.length,
  controller: parties.controllers[0]?.identity ?? {
    agent: null,
    harness: null,
    instance: null,
    session: null,
  },
  reviewer: parties.reviewer.identity,
  verdict: "independent",
});

/**
 * The approver of an override or handoff may not be its reviewer, as a
 * lineage approver may not be.
 */
export const approverIsReviewerFailure = (
  approvedBy: string,
  reviewerAgentId: string
): string | null =>
  approvedBy.trim() === reviewerAgentId.trim()
    ? `approver-is-reviewer: the approver ${approvedBy} is the reviewer; the approval must come from the user`
    : null;

// ---------------------------------------------------------------------------
// Replacement-lineage instance record

export interface ReplacementLineageInstancesRecord {
  approver: { kind: "user" };
  controller: {
    agentId: string;
    identity: RuntimeIdentity;
    source: "executing";
  };
  kind: "replacement-lineage-instances";
  receiptDigest: string;
  recordedAt: string;
  removalId: string;
  reviewer: { agentId: string; identity: RuntimeIdentity; source: "reported" };
  schemaVersion: 1;
}

export const replacementLineageInstancesRecord = (input: {
  controllerAgentId: string;
  controllerIdentity: RuntimeIdentity;
  receiptDigest: string;
  recordedAt: string;
  removalId: string;
  reviewerAgentId: string;
  reviewerIdentity: RuntimeIdentity;
}): ReplacementLineageInstancesRecord =>
  validateSchema<ReplacementLineageInstancesRecord>(
    "replacement-lineage-instances",
    {
      approver: { kind: "user" },
      controller: {
        agentId: input.controllerAgentId,
        identity: input.controllerIdentity,
        source: "executing",
      },
      kind: "replacement-lineage-instances",
      receiptDigest: input.receiptDigest,
      recordedAt: input.recordedAt,
      removalId: input.removalId,
      reviewer: {
        agentId: input.reviewerAgentId,
        identity: input.reviewerIdentity,
        source: "reported",
      },
      schemaVersion: 1,
    } satisfies ReplacementLineageInstancesRecord
  );

// ---------------------------------------------------------------------------
// Preserved-source instance record

/** One override or handoff of an outcome, with its kind. */
export type PreservedSourceEntry =
  | { entry: PreservedSourceHandoffReceipt; evidence: "handoff" }
  | { entry: PreservedSourceOverrideReceipt; evidence: "override" };

export interface PreservedSourceInstanceUnit {
  approver: { kind: "user" };
  evidence: "handoff" | "override";
  evidenceDigest: string;
  reviewer: { agentId: string; identity: RuntimeIdentity; source: "reported" };
  unitId: string;
}

export interface BoundControllerSession {
  harness: string;
  sessionId: string;
}

export interface PreservedSourceInstancesRecord {
  controller: {
    agentId: string;
    boundSession: BoundControllerSession | null;
    identity: RuntimeIdentity;
    source: "executing";
  };
  kind: "preserved-source-instances";
  outcomeDigest: string;
  recordedAt: string;
  /**
   * Always `with-outcome`: written with the outcome it binds, by the
   * controller that recorded it. Evidence is never attached afterwards.
   */
  recording: "with-outcome";
  runId: string;
  schemaVersion: 1;
  units: PreservedSourceInstanceUnit[];
}

/** Every override and handoff of an outcome, sorted by unit. */
export const preservedSourceEntries = (evidence: {
  handoffs: readonly PreservedSourceHandoffReceipt[];
  overrides: readonly PreservedSourceOverrideReceipt[];
}): PreservedSourceEntry[] =>
  [
    ...evidence.overrides.map(
      (entry): PreservedSourceEntry => ({ entry, evidence: "override" })
    ),
    ...evidence.handoffs.map(
      (entry): PreservedSourceEntry => ({ entry, evidence: "handoff" })
    ),
  ].sort((left, right) => left.entry.unitId.localeCompare(right.entry.unitId));

/**
 * The controllers a reviewer is compared with: the executing identity, and
 * the run's bound session as a session-only record when it is another one.
 */
export const controllerParties = (
  agentId: string,
  identity: RuntimeIdentity,
  boundSession: BoundControllerSession | null
): ControllerParty[] => [
  { agentId, identity, source: "executing" },
  ...(boundSession && boundSession.sessionId !== identity.session
    ? [
        {
          agentId,
          identity: {
            agent: null,
            harness: boundSession.harness,
            instance: null,
            session: boundSession.sessionId,
          },
          source: "bound-session" as const,
        },
      ]
    : []),
];

export const preservedSourceInstancesRecord = (input: {
  boundSession: BoundControllerSession | null;
  controllerAgentId: string;
  controllerIdentity: RuntimeIdentity;
  entries: readonly PreservedSourceEntry[];
  outcomeDigest: string;
  recordedAt: string;
  reviewers: ReadonlyMap<string, RuntimeIdentity>;
  runId: string;
}): PreservedSourceInstancesRecord =>
  validateSchema<PreservedSourceInstancesRecord>("preserved-source-instances", {
    controller: {
      agentId: input.controllerAgentId,
      boundSession:
        input.boundSession &&
        input.boundSession.sessionId !== input.controllerIdentity.session
          ? {
              harness: input.boundSession.harness,
              sessionId: input.boundSession.sessionId,
            }
          : null,
      identity: input.controllerIdentity,
      source: "executing",
    },
    kind: "preserved-source-instances",
    outcomeDigest: input.outcomeDigest,
    recordedAt: input.recordedAt,
    recording: "with-outcome",
    runId: input.runId,
    schemaVersion: 1,
    units: input.entries.map(({ entry, evidence }) => ({
      approver: { kind: "user" as const },
      evidence,
      evidenceDigest: sha256Json(entry),
      reviewer: {
        agentId: entry.reviewerAgentId,
        identity: input.reviewers.get(entry.unitId) as RuntimeIdentity,
        source: "reported" as const,
      },
      unitId: entry.unitId,
    })),
  } satisfies PreservedSourceInstancesRecord);

/**
 * Whether two instance records say the same thing about one outcome: every
 * field but when and how each was written.
 */
export const sameInstanceEvidence = (
  left: PreservedSourceInstancesRecord,
  right: PreservedSourceInstancesRecord
): boolean => {
  const comparable = ({
    recordedAt: _recordedAt,
    recording: _recording,
    ...rest
  }: PreservedSourceInstancesRecord) => rest;
  return sha256Json(comparable(left)) === sha256Json(comparable(right));
};

/**
 * Reads a stored instance record for an outcome: valid against its closed
 * schema, bound to the run and the outcome digest, and holding exactly one
 * unit for each override and handoff, each bound by its entry's digest and
 * reviewer. Returns the record, or why it does not hold.
 */
export const boundInstancesRecord = (
  value: unknown,
  runId: string,
  outcomeDigest: string,
  entries: readonly PreservedSourceEntry[]
): { record: PreservedSourceInstancesRecord } | { mismatch: string } => {
  let record: PreservedSourceInstancesRecord;
  try {
    record = validateSchema<PreservedSourceInstancesRecord>(
      "preserved-source-instances",
      value
    );
  } catch (error) {
    return { mismatch: error instanceof Error ? error.message : String(error) };
  }
  if (record.runId !== runId || record.outcomeDigest !== outcomeDigest) {
    return { mismatch: "it names another run or outcome" };
  }
  if (record.units.length !== entries.length) {
    return {
      mismatch: `it holds ${record.units.length} unit(s), and the outcome has ${entries.length} override(s) and handoff(s)`,
    };
  }
  for (const [index, { entry, evidence }] of entries.entries()) {
    const unit = record.units[index];
    if (
      !unit ||
      unit.unitId !== entry.unitId ||
      unit.evidence !== evidence ||
      unit.evidenceDigest !== sha256Json(entry) ||
      unit.reviewer.agentId !== entry.reviewerAgentId
    ) {
      return {
        mismatch: `its unit ${unit?.unitId ?? entry.unitId} does not match the recorded ${evidence}`,
      };
    }
  }
  return { record };
};
