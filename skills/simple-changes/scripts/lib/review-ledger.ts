import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "bun";
import {
  type AuthoringEffort,
  type AuthoringSidecar,
  type CapDecisionSetting,
  canonicalModelId,
  EFFORT_LEVELS,
  FAST_CAPABLE,
  higherEffort,
  isHarnessId,
  isModelName,
  MODEL_ID_REQUIRED,
  MOST_CAPABLE,
  type RepositoryAuthoring,
  type ResolvedCapDecider,
  type ResolvedCapDecision,
  type ResolvedReviewLoop,
  type ReviewEscalationTrigger,
  resolveRepositoryAuthoring,
} from "./authoring.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import {
  type DecodedText,
  decodeUtf8,
  EXTENSIONS_KEY,
  keptExactly,
  RESPELLED,
  type RecordExtensions,
  unknownKeyMessage,
} from "./extensions.ts";
import { completeRevisionList } from "./git-complete.ts";
import {
  assertStateDestination,
  ensureStateDirectory,
} from "./git-location.ts";
import {
  ambiguousSessionMessage,
  harnessSessionsIn,
  isSessionHarness,
  mismatchedSessionMessage,
  resolveHarnessSession,
} from "./harness-session.ts";
import { sha256, sha256Json } from "./hash.ts";
import {
  evaluateIndependentCoverage,
  type HistoricalCoverageAudit,
  type HistoricalCoverageRefusal,
  type HistoricalOwnerApproval,
  hasHistoricalSignatureShape,
  readHistoricalImportPolicy,
  verifiesHistoricalOwner,
} from "./historical-import-coverage.ts";
import {
  type GitLabPublication,
  observeHistoricalProtectedTarget,
} from "./historical-target-provider.ts";
import { type IdentityReceipt, receiptSession } from "./identity-receipt.ts";
import { captureInventory, locateRepository } from "./inventory.ts";
import {
  assertControllerActive,
  assertShipmentScopeRecorded,
  type LoopLockWait,
  loopLockPath,
  readControllerBinding,
  readLeaseFromCommonDirectory,
  withLoopStateLockBounded,
} from "./loop-lease-core.ts";
import {
  type AuthorBinding,
  type NativeChannel,
  type RunScope,
  supportsNativeAuthor,
  withBoundAuthor,
} from "./native-evidence.ts";
import {
  gitExecutable,
  runGit,
  runGitWithInput,
  withGitDeadline,
} from "./process.ts";
import { proposalSourceAt, recordProposalSource } from "./proposal-sources.ts";
import { redactSecrets } from "./redact.ts";
import type { RefusalGuardId } from "./refusal-guards.ts";
import type {
  LoopControllerSession,
  LoopLease,
  RepositoryInventory,
  WorktreeClaim,
  WorktreeCoordinationDocument,
} from "./types.ts";
import {
  claimBelongsToSession,
  claimHeldByAnotherSession,
  claimSessionRefusal,
  claimTakeoverState,
  readCoordinationDocumentFromCommonDirectory,
  withWorktreeCoordinationLock,
} from "./worktree-coordination.ts";

// The review ledger: durable, proposal-scoped evidence of who wrote each
// commit and who reviewed each proposal head, kept in its own versioned file
// beside the loop lease so the existing closed state objects never change and
// older copies never open it. Every identity in it is a runtime identity the
// executing session reported (trusted self-attestation); Git checks here are
// membership and baseline checks, never proof of where a commit was made.
// This module names no harness: the session and harness come only from the
// session adapter, and preferences come from the authoring sidecar resolver.
//
// The ledger root, each attestation, completion and review attempt may carry
// an `extensions` object (see extensions.ts): this runtime accepts any members
// in it, never reads them, and keeps them byte for byte on every write. A
// ledger holding extensions in JSON this runtime would respell reads as
// malformed; one that differs only in spacing reads, but is never replaced;
// and no write drops or changes an extensions object already in the file.
// The one exception is the root's `capDecisions`, the round-cap decisions:
// this runtime reads it and appends to it, keeping every recorded decision
// exactly, under its proposal at its position, and every other root member
// exactly.

type Environment = Record<string, string | undefined>;

const STATE_DIRECTORY = "simple-changes";
const LEDGER_FILENAME = "review-ledger.json";
const LOCK_OWNER_FILENAME = "owner.json";
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const REVISION_INPUT_PATTERN = /^[0-9a-f]{7,64}$/u;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,127}$/u;
const PROPOSAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/#!@+-]{0,199}$/u;
const REASON_CODE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;
const LINE_SEPARATOR = /\r?\n/u;
const BLANK_LINE = /\r?\n\r?\n/u;
const LOGICAL_ID_LIMIT = 128;
const APPROVER_LIMIT = 128;
const REASON_LIMIT = 1000;
const MAX_RANGE_COMMITS = 1000;
const ENDED_CLAIM_STATES = new Set(["released", "stale"]);
const HANDED_BACK_RELEASES = new Set(["owner-release", "handoff"]);
const ESCALATION_EFFORTS = new Set<AuthoringEffort>(["high", "xhigh"]);

/** A runtime identity as the executing harness reported it. */
export interface RuntimeIdentity {
  agent: string | null;
  harness: string | null;
  instance: string | null;
  session: string | null;
}

/** One agent's attested contribution to a commit's implementation. */
export interface Attestation extends RuntimeIdentity {
  /** Members a newer runtime recorded; kept on every write and never read. */
  extensions?: RecordExtensions;
  logicalId: string | null;
  recordedAt: string;
}

/** One attestation's identity, exactly as it was recorded. */
export interface AttestedIdentity extends RuntimeIdentity {
  logicalId: string | null;
}

/**
 * The executing author's own statement that earlier attestations on this
 * commit, recorded in the same session and harness under the same agent id,
 * were its own and lacked an instance or model it now reports. The completer
 * is itself an attestation on the commit; nothing is edited or removed.
 */
export interface IdentityCompletion extends RuntimeIdentity {
  completes: AttestedIdentity[];
  /** Members a newer runtime recorded; kept on every write and never read. */
  extensions?: RecordExtensions;
  logicalId: string;
  recordedAt: string;
}

export interface CommitGaps {
  uncoveredEdits: string[];
  unresolvedSources: string[];
}

export interface ReplayRecord {
  inheritedGaps: CommitGaps;
  ownGaps: { uncoveredEdit: boolean; unresolvedSources: string[] };
  recordedAt: string;
  sources: string[];
  verification: "verified" | "inconclusive";
}

export interface CopyAuthor extends RuntimeIdentity {
  recordedAt: string;
  source: "direct" | "delegated";
}

export interface CoverageWaiver {
  approvedBy: string;
  authorsDigest: string;
  gaps: Record<string, CommitGaps>;
  ownerApproval?: HistoricalOwnerApproval;
  reason: string;
  recordedAt: string;
  unattributed: string[];
  waiverId: string;
}

export interface ProposalHead {
  authorsDigest: string;
  base: string;
  commits: string[];
  copyAuthors: CopyAuthor[];
  gaps: Record<string, CommitGaps>;
  unattributed: string[];
  waivers: CoverageWaiver[];
}

export type ReviewEffortSource = "configured" | "escalation" | "request";
export type ReviewVerdict = "findings" | "clean" | "failed";

/**
 * How many of a review's findings are blocking, should-fix, or nits; the
 * three always add up to the attempt's `findingsCount`.
 */
export interface FindingSeverities {
  blocking: number;
  nit: number;
  shouldFix: number;
}

const SEVERITY_KEYS = ["blocking", "nit", "shouldFix"] as const;

export interface ReviewAttempt {
  acceptanceReason: string | null;
  accepted: boolean;
  attemptId: string;
  authorsDigest: string;
  coverageWaiverId: string | null;
  effort: AuthoringEffort;
  effortSource: ReviewEffortSource;
  /** Members a newer runtime recorded; kept on every write and never read. */
  extensions?: RecordExtensions;
  findingsCount: number;
  headRevision: string;
  recordedAt: string;
  requested: { effort: AuthoringEffort; harness: string; model: string };
  /**
   * Present only when the reviewer graded its findings, so a ledger without
   * one keeps the shape runtimes before 0.31.0 read.
   */
  severities?: FindingSeverities;
  verdict: ReviewVerdict;
  verified: RuntimeIdentity;
}

export interface ProposalRecord {
  attempts: ReviewAttempt[];
  heads: Record<string, ProposalHead>;
}

export interface ReviewLedger {
  attestations: Record<string, Attestation[]>;
  /** Present only once a completion is recorded, so older readers still read other ledgers. */
  completions?: Record<string, IdentityCompletion[]>;
  /**
   * Members a newer runtime recorded; kept on every write and never read. A
   * new ledger has none, so older readers still read it.
   */
  extensions?: RecordExtensions;
  proposals: Record<string, ProposalRecord>;
  replays: Record<string, ReplayRecord>;
  schemaVersion: 1;
}

export type LedgerProblem = "ledger-malformed" | "ledger-cycle";

export interface ReviewLedgerState {
  errors: string[];
  ledger: ReviewLedger;
  path: string;
  reason: LedgerProblem | null;
  state: "absent" | "valid" | "malformed";
}

export type ReviewerReason =
  | HistoricalCoverageRefusal
  | "authoring-repair"
  | "author-identity-missing"
  | "authors-not-recorded"
  | "coverage-incomplete"
  | "ledger-cycle"
  | "ledger-malformed"
  | "most-capable-unresolved"
  | "no-delegation"
  | "no-effective-authors"
  | "reviewer-model-id-missing"
  | "reviewer-not-distinct"
  | "running-harness-unknown";

export type AcceptanceReason =
  | HistoricalCoverageRefusal
  | "authoring-repair"
  | "author-identity-missing"
  | "authors-not-recorded"
  | "coverage-incomplete"
  | "independence-unproven"
  | "no-effective-authors"
  | "review-failed"
  | "reviewer-identity-missing"
  | "reviewer-not-distinct"
  | "reviewer-not-independent"
  | "stale-head";

/** Coverage evidence for one proposal head, as verified resolution saw it. */
export interface ReviewerProposalEvidence {
  authorsDigest: string | null;
  coverageWaiverId: string | null;
  fullyCovered: boolean;
  gaps: Record<string, CommitGaps>;
  head: string;
  historicalCoverage?: HistoricalCoverageAudit;
  proposalId: string;
  reviewedAttemptId: string | null;
  unattributed: string[];
}

export interface ReviewerResolution {
  adversarial: boolean;
  // Who decides at the round cap (`review.extensions.capDecider`); null
  // under `ask`.
  capDecider: ResolvedCapDecider | null;
  capDecision: CapDecisionSetting;
  // The proposal's recorded round-cap decisions, oldest first; empty before
  // a proposal is named. They are history: only currentCapDecision, when
  // valid, is carried out.
  capDecisions: CapDecisionRecord[];
  // The shared gate's verdict now on the decision recorded for the
  // proposal's latest round, as a record-decision retry reports it; null
  // when that round has none or the setting is ask.
  currentCapDecision: {
    decisionId: string;
    reason: string | null;
    valid: boolean;
  } | null;
  effort: AuthoringEffort | null;
  effortSource: "configured" | "escalation" | null;
  harness: string | null;
  // The proposal's review rounds so far; null before a proposal is named.
  loop: ReviewLoopStatus | null;
  mode: "provisional" | "verified";
  model: string | null;
  proposal: ReviewerProposalEvidence | null;
  reason: ReviewerReason | null;
  status: "resolved" | "unresolved" | "blocked";
}

/**
 * Where a proposal's review loop stands since its last clean review. The
 * runtime counts rounds; deciding whether findings sit in the same area is
 * the controller's, so these only tell it when to stop and ask.
 */
export interface ReviewLoopStatus {
  consecutiveEscalatingRounds: number;
  // Due when that many rounds in a row found blocking or should-fix
  // problems: question the approach before the next fix.
  convergenceCheck: "due" | "not-due" | "off";
  message: string | null;
  // Reached when that many rounds ran after the first blocking or
  // should-fix finding without a clean result: ask the user how to proceed.
  roundCap: "reached" | "not-reached" | "off";
  roundsSinceEscalation: number;
}

/**
 * The rubric clause a round-cap decision rests on (references/review-and-
 * merge.md, "Review rounds"). Findings inside the change's goal are part of
 * the work; only findings outside it may ship with issues filed; the ask
 * clauses send the question to the user.
 */
export type CapDecisionClause =
  | "inside-goal"
  | "root-cause"
  | "outside-goal"
  | "blocking-open"
  | "wider-scope"
  | "redesign-failed"
  | "not-confident";

/** What the decider chose; `redesign` happens at most once per proposal. */
export type CapDecisionOutcome =
  | "fix"
  | "redesign"
  | "ship-with-issues"
  | "ask-user";

/** The outcomes each clause allows. */
export const CAP_DECISION_CLAUSES: Readonly<
  Record<CapDecisionClause, readonly CapDecisionOutcome[]>
> = {
  "blocking-open": ["ask-user"],
  "inside-goal": ["fix", "redesign"],
  "not-confident": ["ask-user"],
  "outside-goal": ["ship-with-issues"],
  "redesign-failed": ["ask-user"],
  "root-cause": ["fix", "redesign"],
  "wider-scope": ["ask-user"],
};

/**
 * One round-cap decision, kept under the ledger root's
 * `extensions.capDecisions` by proposal id: a runtime that ignores it asks
 * the user at the cap, which is stricter, so 0.32.0 and 0.33.0 keep reading
 * and writing the ledger. Records are only ever appended.
 */
export interface CapDecisionRecord {
  clause: CapDecisionClause;
  // The deciding instance as it reported itself; `agent` is the model ID
  // that actually ran.
  decider: RuntimeIdentity;
  decisionId: string;
  effort: AuthoringEffort;
  /** Members a newer runtime recorded; kept on every write and never read. */
  extensions?: RecordExtensions;
  headRevision: string;
  outcome: CapDecisionOutcome;
  // One line the user reads, with the override.
  reason: string;
  recordedAt: string;
  // The executing identity that recorded it: the run's controller.
  recordedBy: RuntimeIdentity;
  // The configured decider (the model may be a sentinel).
  requested: { effort: AuthoringEffort; harness: string; model: string };
  // The review round the decision answers: the proposal's latest round.
  roundAttemptId: string;
}

/** Proof that the caller holds the loop lock; writers refuse without it. */
export interface HeldLoopLock {
  readonly commonGitDirectory: string;
  readonly operation: string;
}

// ---------------------------------------------------------------------------
// Validation

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A map entry only when the map itself holds the key. Proposal ids such as
 * `constructor` or `toString` are valid, so an inherited property must
 * never be read as a ledger record.
 */
const ownValue = <T>(
  map: Readonly<Record<string, T>>,
  key: string
): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);

// C0 controls (newlines included), DEL, and C1 controls.
const hasControlCharacter = (value: string): boolean =>
  [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  });

export const isCommitSha = (value: unknown): value is string =>
  typeof value === "string" && SHA_PATTERN.test(value);

export const isProposalId = (value: unknown): value is string =>
  typeof value === "string" && PROPOSAL_ID_PATTERN.test(value);

const isTimestamp = (value: unknown): value is string =>
  typeof value === "string" &&
  value.includes("T") &&
  !Number.isNaN(Date.parse(value));

const isToken = (value: unknown): value is string =>
  typeof value === "string" && TOKEN_PATTERN.test(value);

// Lengths count Unicode characters (code points), as the schema engine does.
const characterCount = (value: string): number => [...value].length;

const isLogicalId = (value: unknown): value is string =>
  typeof value === "string" &&
  characterCount(value) > 0 &&
  characterCount(value) <= LOGICAL_ID_LIMIT &&
  value.trim() === value &&
  !hasControlCharacter(value);

const isText = (value: unknown, limit: number): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  characterCount(value) <= limit &&
  !hasControlCharacter(value);

const isEffort = (value: unknown): value is AuthoringEffort =>
  typeof value === "string" &&
  (EFFORT_LEVELS as readonly string[]).includes(value);

const isUuid = (value: unknown): value is string =>
  typeof value === "string" && UUID_PATTERN.test(value);

class Checker {
  readonly errors: string[] = [];

  check(ok: boolean, path: string, message: string): void {
    if (!ok) {
      this.errors.push(`${path} ${message}`);
    }
  }

  object(value: unknown, path: string): value is Record<string, unknown> {
    this.check(isRecord(value), path, "must be an object");
    return isRecord(value);
  }

  /**
   * Exactly `keys`. An extensible record may also carry `extensions`, an
   * object whose members are accepted and never read; an unknown key beside
   * it may be one a newer runtime wrote, and its error says so.
   */
  keys(
    value: Record<string, unknown>,
    keys: readonly string[],
    path: string,
    extensible = false
  ): void {
    for (const key of Object.keys(value)) {
      if (extensible && key === EXTENSIONS_KEY) {
        this.check(isRecord(value[key]), `${path}.${key}`, "must be an object");
        continue;
      }
      this.check(
        keys.includes(key),
        `${path}.${key}`,
        unknownKeyMessage(extensible)
      );
    }
    for (const key of keys) {
      this.check(Object.hasOwn(value, key), `${path}.${key}`, "is required");
    }
  }

  shaList(value: unknown, path: string, nonEmpty = false): value is string[] {
    if (!Array.isArray(value)) {
      this.check(false, path, "must be an array of commit SHAs");
      return false;
    }
    this.check(value.every(isCommitSha), path, "must hold full commit SHAs");
    this.check(new Set(value).size === value.length, path, "repeats a SHA");
    if (nonEmpty) {
      this.check(value.length > 0, path, "must not be empty");
    }
    return true;
  }

  gaps(value: unknown, path: string): void {
    if (this.object(value, path)) {
      this.keys(value, ["uncoveredEdits", "unresolvedSources"], path);
      this.shaList(value.unresolvedSources, `${path}.unresolvedSources`);
      this.shaList(value.uncoveredEdits, `${path}.uncoveredEdits`);
    }
  }

  gapMap(value: unknown, path: string, commits?: ReadonlySet<string>): void {
    if (!this.object(value, path)) {
      return;
    }
    for (const [commit, gaps] of Object.entries(value)) {
      this.check(isCommitSha(commit), `${path}.${commit}`, "is not a SHA");
      if (commits) {
        this.check(
          commits.has(commit),
          `${path}.${commit}`,
          "names a commit outside the range"
        );
      }
      this.gaps(gaps, `${path}.${commit}`);
    }
  }

  identity(value: Record<string, unknown>, path: string): void {
    this.check(
      value.instance === null || isToken(value.instance),
      `${path}.instance`,
      "must be an instance id or null"
    );
    this.check(
      value.session === null || isToken(value.session),
      `${path}.session`,
      "must be a session id or null"
    );
    this.check(
      value.harness === null || isHarnessId(value.harness),
      `${path}.harness`,
      "must be a harness id or null"
    );
    this.check(
      value.agent === null || isModelName(value.agent),
      `${path}.agent`,
      "must be a model name or null"
    );
  }
}

const IDENTITY_KEYS = ["agent", "harness", "instance", "session"] as const;

const checkAttestations = (checker: Checker, value: unknown): void => {
  if (!checker.object(value, "attestations")) {
    return;
  }
  for (const [commit, list] of Object.entries(value)) {
    const path = `attestations.${commit}`;
    checker.check(isCommitSha(commit), path, "is not keyed by a full SHA");
    if (!Array.isArray(list) || list.length === 0) {
      checker.check(false, path, "must be a non-empty array");
      continue;
    }
    const seen = new Set<string>();
    for (const [index, entry] of list.entries()) {
      const entryPath = `${path}[${index}]`;
      if (!checker.object(entry, entryPath)) {
        continue;
      }
      checker.keys(
        entry,
        [...IDENTITY_KEYS, "logicalId", "recordedAt"],
        entryPath,
        true
      );
      checker.identity(entry, entryPath);
      checker.check(
        entry.logicalId === null || isLogicalId(entry.logicalId),
        `${entryPath}.logicalId`,
        "must be an agent id or null"
      );
      checker.check(
        isTimestamp(entry.recordedAt),
        `${entryPath}.recordedAt`,
        "must be a date-time"
      );
      const key = identityKey(entry as unknown as Attestation);
      checker.check(!seen.has(key), entryPath, "repeats an identity");
      seen.add(key);
    }
  }
};

// A completion is checked against the attestations it names: its completer
// and every completed identity are attestations on the same commit, and the
// completer refines each one. Shape errors stop the comparison for that
// entry, so the comparison only ever reads valid identities.
const checkCompletedIdentity = (
  checker: Checker,
  value: unknown,
  path: string
): value is AttestedIdentity => {
  if (!checker.object(value, path)) {
    return false;
  }
  const before = checker.errors.length;
  checker.keys(value, [...IDENTITY_KEYS, "logicalId"], path);
  checker.identity(value, path);
  checker.check(
    value.logicalId === null || isLogicalId(value.logicalId),
    `${path}.logicalId`,
    "must be an agent id or null"
  );
  return checker.errors.length === before;
};

const checkCompletion = (
  checker: Checker,
  entry: unknown,
  path: string,
  attested: ReadonlySet<string>
): string | null => {
  if (!checker.object(entry, path)) {
    return null;
  }
  const before = checker.errors.length;
  checker.keys(
    entry,
    [...IDENTITY_KEYS, "completes", "logicalId", "recordedAt"],
    path,
    true
  );
  checker.identity(entry, path);
  checker.check(
    isLogicalId(entry.logicalId),
    `${path}.logicalId`,
    "must be an agent id"
  );
  checker.check(
    isTimestamp(entry.recordedAt),
    `${path}.recordedAt`,
    "must be a date-time"
  );
  if (!Array.isArray(entry.completes) || entry.completes.length === 0) {
    checker.check(false, `${path}.completes`, "must be a non-empty array");
    return null;
  }
  if (checker.errors.length !== before) {
    return null;
  }
  const completer = entry as unknown as IdentityCompletion;
  checker.check(
    attested.has(identityKey(completer)),
    path,
    "names a completer with no attestation on this commit"
  );
  const completed = new Set<string>();
  for (const [index, item] of entry.completes.entries()) {
    const itemPath = `${path}.completes[${index}]`;
    if (!checkCompletedIdentity(checker, item, itemPath)) {
      continue;
    }
    const key = identityKey(item);
    checker.check(!completed.has(key), itemPath, "repeats an identity");
    completed.add(key);
    checker.check(
      attested.has(key),
      itemPath,
      "names no attestation on this commit"
    );
    checker.check(
      refinesIdentity(completer, item),
      itemPath,
      "is not completed by this identity: a completion keeps the same session, harness and agent id, keeps every instance and model already reported, and adds one"
    );
  }
  return checker.errors.length === before ? completionKey(completer) : null;
};

const checkCompletions = (
  checker: Checker,
  value: unknown,
  attestations: unknown
): void => {
  if (!checker.object(value, "completions")) {
    return;
  }
  for (const [commit, list] of Object.entries(value)) {
    const path = `completions.${commit}`;
    checker.check(isCommitSha(commit), path, "is not keyed by a full SHA");
    if (!Array.isArray(list) || list.length === 0) {
      checker.check(false, path, "must be a non-empty array");
      continue;
    }
    const own = isRecord(attestations) ? ownValue(attestations, commit) : [];
    const attested = new Set(
      (Array.isArray(own) ? own : [])
        .filter(isRecord)
        .map((item) => identityKey(item as unknown as Attestation))
    );
    const seen = new Set<string>();
    for (const [index, entry] of list.entries()) {
      const entryPath = `${path}[${index}]`;
      const key = checkCompletion(checker, entry, entryPath, attested);
      if (key !== null) {
        checker.check(!seen.has(key), entryPath, "repeats a completion");
        seen.add(key);
      }
    }
  }
};

const checkReplay = (
  checker: Checker,
  destination: string,
  record: unknown
): void => {
  const path = `replays.${destination}`;
  checker.check(isCommitSha(destination), path, "is not keyed by a full SHA");
  if (!checker.object(record, path)) {
    return;
  }
  checker.keys(
    record,
    ["inheritedGaps", "ownGaps", "recordedAt", "sources", "verification"],
    path
  );
  if (checker.shaList(record.sources, `${path}.sources`, true)) {
    checker.check(
      !record.sources.includes(destination),
      `${path}.sources`,
      "must not name the destination itself"
    );
  }
  checker.check(
    record.verification === "verified" ||
      record.verification === "inconclusive",
    `${path}.verification`,
    "must be verified or inconclusive"
  );
  checker.check(
    isTimestamp(record.recordedAt),
    `${path}.recordedAt`,
    "must be a date-time"
  );
  checker.gaps(record.inheritedGaps, `${path}.inheritedGaps`);
  const own = record.ownGaps;
  if (checker.object(own, `${path}.ownGaps`)) {
    checker.keys(
      own,
      ["uncoveredEdit", "unresolvedSources"],
      `${path}.ownGaps`
    );
    checker.check(
      typeof own.uncoveredEdit === "boolean" &&
        !(own.uncoveredEdit && record.verification === "verified"),
      `${path}.ownGaps.uncoveredEdit`,
      "must be a boolean, and false for a verified replay"
    );
    if (
      checker.shaList(
        own.unresolvedSources,
        `${path}.ownGaps.unresolvedSources`
      ) &&
      Array.isArray(record.sources)
    ) {
      const sources = record.sources as unknown[];
      checker.check(
        own.unresolvedSources.every((source) => sources.includes(source)),
        `${path}.ownGaps.unresolvedSources`,
        "must name only the record's sources"
      );
    }
  }
};

const checkReplays = (checker: Checker, value: unknown): void => {
  if (!checker.object(value, "replays")) {
    return;
  }
  for (const [destination, record] of Object.entries(value)) {
    checkReplay(checker, destination, record);
  }
};

const checkCopyAuthor = (
  checker: Checker,
  value: unknown,
  path: string
): void => {
  if (!checker.object(value, path)) {
    return;
  }
  checker.keys(value, [...IDENTITY_KEYS, "recordedAt", "source"], path);
  checker.identity(value, path);
  checker.check(
    value.source === "direct" || value.source === "delegated",
    `${path}.source`,
    "must be direct or delegated"
  );
  checker.check(
    isTimestamp(value.recordedAt),
    `${path}.recordedAt`,
    "must be a date-time"
  );
};

const checkWaiver = (checker: Checker, value: unknown, path: string): void => {
  if (!checker.object(value, path)) {
    return;
  }
  checker.keys(
    value,
    [
      "approvedBy",
      "authorsDigest",
      "gaps",
      "reason",
      "recordedAt",
      "unattributed",
      ...(Object.hasOwn(value, "ownerApproval") ? ["ownerApproval"] : []),
      "waiverId",
    ],
    path
  );
  if (Object.hasOwn(value, "ownerApproval")) {
    checker.check(
      hasHistoricalSignatureShape(value.ownerApproval),
      `${path}.ownerApproval`,
      "must contain a valid approval reference and detached signature"
    );
  }
  checker.check(isUuid(value.waiverId), `${path}.waiverId`, "must be a UUID");
  checker.check(
    typeof value.authorsDigest === "string" &&
      DIGEST_PATTERN.test(value.authorsDigest),
    `${path}.authorsDigest`,
    "must be a SHA-256 digest"
  );
  checker.shaList(value.unattributed, `${path}.unattributed`);
  checker.gapMap(value.gaps, `${path}.gaps`);
  checker.check(
    isText(value.approvedBy, APPROVER_LIMIT),
    `${path}.approvedBy`,
    "must name the approver"
  );
  checker.check(
    isText(value.reason, REASON_LIMIT),
    `${path}.reason`,
    "must give a reason"
  );
  checker.check(
    isTimestamp(value.recordedAt),
    `${path}.recordedAt`,
    "must be a date-time"
  );
};

const checkHead = (
  checker: Checker,
  head: string,
  value: unknown,
  path: string
): void => {
  checker.check(isCommitSha(head), path, "is not keyed by a full SHA");
  if (!checker.object(value, path)) {
    return;
  }
  checker.keys(
    value,
    [
      "authorsDigest",
      "base",
      "commits",
      "copyAuthors",
      "gaps",
      "unattributed",
      "waivers",
    ],
    path
  );
  checker.check(isCommitSha(value.base), `${path}.base`, "must be a full SHA");
  const commits = checker.shaList(value.commits, `${path}.commits`, true)
    ? new Set(value.commits)
    : new Set<string>();
  if (checker.shaList(value.unattributed, `${path}.unattributed`)) {
    checker.check(
      value.unattributed.every((commit) => commits.has(commit)),
      `${path}.unattributed`,
      "must name only commits in the range"
    );
  }
  checker.gapMap(value.gaps, `${path}.gaps`, commits);
  checker.check(
    typeof value.authorsDigest === "string" &&
      DIGEST_PATTERN.test(value.authorsDigest),
    `${path}.authorsDigest`,
    "must be a SHA-256 digest"
  );
  if (Array.isArray(value.copyAuthors)) {
    for (const [index, author] of value.copyAuthors.entries()) {
      checkCopyAuthor(checker, author, `${path}.copyAuthors[${index}]`);
    }
  } else {
    checker.check(false, `${path}.copyAuthors`, "must be an array");
  }
  if (Array.isArray(value.waivers)) {
    for (const [index, waiver] of value.waivers.entries()) {
      checkWaiver(checker, waiver, `${path}.waivers[${index}]`);
    }
  } else {
    checker.check(false, `${path}.waivers`, "must be an array");
  }
};

const checkRequested = (
  checker: Checker,
  value: unknown,
  path: string
): void => {
  if (!checker.object(value, path)) {
    return;
  }
  checker.keys(value, ["effort", "harness", "model"], path);
  checker.check(isHarnessId(value.harness), `${path}.harness`, "is invalid");
  checker.check(isModelName(value.model), `${path}.model`, "is invalid");
  checker.check(isEffort(value.effort), `${path}.effort`, "is invalid");
};

const checkAttemptOutcome = (
  checker: Checker,
  value: Record<string, unknown>,
  path: string
): void => {
  checker.check(
    value.verdict === "findings" ||
      value.verdict === "clean" ||
      value.verdict === "failed",
    `${path}.verdict`,
    "must be findings, clean, or failed"
  );
  const count = value.findingsCount;
  checker.check(
    typeof count === "number" &&
      Number.isInteger(count) &&
      count >= 0 &&
      (value.verdict !== "findings" || count > 0) &&
      (value.verdict !== "clean" || count === 0),
    `${path}.findingsCount`,
    "must be a count consistent with the verdict"
  );
  checker.check(
    typeof value.accepted === "boolean",
    `${path}.accepted`,
    "must be a boolean"
  );
  checker.check(
    value.accepted === true
      ? value.acceptanceReason === null
      : typeof value.acceptanceReason === "string" &&
          REASON_CODE_PATTERN.test(value.acceptanceReason),
    `${path}.acceptanceReason`,
    "must be null when accepted and a reason code otherwise"
  );
  checker.check(
    value.coverageWaiverId === null || isUuid(value.coverageWaiverId),
    `${path}.coverageWaiverId`,
    "must be a waiver id or null"
  );
};

// Severities are graded only for findings, and they account for every one.
const checkSeverities = (
  checker: Checker,
  value: Record<string, unknown>,
  path: string
): void => {
  if (!Object.hasOwn(value, "severities")) {
    return;
  }
  const { severities } = value;
  if (!checker.object(severities, `${path}.severities`)) {
    return;
  }
  checker.keys(severities, SEVERITY_KEYS, `${path}.severities`);
  const counts = SEVERITY_KEYS.map((key) => severities[key]);
  checker.check(
    counts.every(
      (count) =>
        typeof count === "number" && Number.isInteger(count) && count >= 0
    ) &&
      value.verdict === "findings" &&
      (counts as number[]).reduce((sum, count) => sum + count, 0) ===
        value.findingsCount,
    `${path}.severities`,
    "must count blocking, shouldFix, and nit findings that add up to findingsCount, for a findings verdict only"
  );
};

const ATTEMPT_KEYS = [
  "acceptanceReason",
  "accepted",
  "attemptId",
  "authorsDigest",
  "coverageWaiverId",
  "effort",
  "effortSource",
  "findingsCount",
  "headRevision",
  "recordedAt",
  "requested",
  "verdict",
  "verified",
];

// The keys an attempt or receipt carries, with `severities` only when it is
// there, since it is optional and every other key is required.
const withOptionalSeverities = (
  value: Record<string, unknown>,
  keys: readonly string[]
): string[] =>
  Object.hasOwn(value, "severities") ? [...keys, "severities"] : [...keys];

const checkAttempt = (checker: Checker, value: unknown, path: string): void => {
  if (!checker.object(value, path)) {
    return;
  }
  checker.keys(value, withOptionalSeverities(value, ATTEMPT_KEYS), path, true);
  checker.check(isUuid(value.attemptId), `${path}.attemptId`, "must be a UUID");
  checker.check(
    isCommitSha(value.headRevision),
    `${path}.headRevision`,
    "must be a full SHA"
  );
  checker.check(
    typeof value.authorsDigest === "string" &&
      DIGEST_PATTERN.test(value.authorsDigest),
    `${path}.authorsDigest`,
    "must be a SHA-256 digest"
  );
  checkRequested(checker, value.requested, `${path}.requested`);
  if (checker.object(value.verified, `${path}.verified`)) {
    checker.keys(value.verified, IDENTITY_KEYS, `${path}.verified`);
    checker.identity(value.verified, `${path}.verified`);
  }
  checker.check(isEffort(value.effort), `${path}.effort`, "is invalid");
  checker.check(
    value.effortSource === "configured" ||
      value.effortSource === "request" ||
      (value.effortSource === "escalation" &&
        ESCALATION_EFFORTS.has(value.effort as AuthoringEffort)),
    `${path}.effortSource`,
    "must be configured, request, or escalation (high or xhigh only)"
  );
  checkAttemptOutcome(checker, value, path);
  checkSeverities(checker, value, path);
  checker.check(
    isTimestamp(value.recordedAt),
    `${path}.recordedAt`,
    "must be a date-time"
  );
};

const checkProposals = (checker: Checker, value: unknown): void => {
  if (!checker.object(value, "proposals")) {
    return;
  }
  const attemptIds = new Set<string>();
  for (const [proposalId, record] of Object.entries(value)) {
    const path = `proposals.${proposalId}`;
    checker.check(isProposalId(proposalId), path, "is not a proposal id");
    if (!checker.object(record, path)) {
      continue;
    }
    checker.keys(record, ["attempts", "heads"], path);
    if (checker.object(record.heads, `${path}.heads`)) {
      for (const [head, entry] of Object.entries(record.heads)) {
        checkHead(checker, head, entry, `${path}.heads.${head}`);
      }
    }
    if (!Array.isArray(record.attempts)) {
      checker.check(false, `${path}.attempts`, "must be an array");
      continue;
    }
    for (const [index, attempt] of record.attempts.entries()) {
      const attemptPath = `${path}.attempts[${index}]`;
      checkAttempt(checker, attempt, attemptPath);
      const id = isRecord(attempt) ? attempt.attemptId : undefined;
      if (typeof id === "string") {
        checker.check(!attemptIds.has(id), attemptPath, "repeats an attemptId");
        attemptIds.add(id);
      }
    }
  }
};

// Every commit resolution follows from a replay record: its sources, and the
// stored inherited unresolved sources it re-resolves to see whether they
// closed. Inherited gaps are always transitive sources, so a ledger built by
// these commands never gains a cycle from them.
const replayDependencies = (record: ReplayRecord | undefined): string[] =>
  record ? [...record.sources, ...record.inheritedGaps.unresolvedSources] : [];

interface CycleFrame {
  dependencies: string[];
  next: number;
  node: string;
}

/**
 * A commit reachable from itself through replay links, or null. Replay links
 * form a directed acyclic graph by construction, so a cycle can only come
 * from external editing; it makes the whole ledger malformed. The walk
 * follows every dependency resolution follows, so a ledger that validates
 * always resolves.
 */
const replayCycle = (replays: Record<string, ReplayRecord>): string | null => {
  const state = new Map<string, "visiting" | "done">();
  const frameFor = (node: string): CycleFrame => ({
    dependencies: replayDependencies(ownValue(replays, node)),
    next: 0,
    node,
  });
  for (const start of Object.keys(replays)) {
    if (state.has(start)) {
      continue;
    }
    state.set(start, "visiting");
    const stack: CycleFrame[] = [frameFor(start)];
    while (stack.length > 0) {
      const frame = stack.at(-1) as CycleFrame;
      const source = frame.dependencies[frame.next];
      if (source === undefined) {
        state.set(frame.node, "done");
        stack.pop();
        continue;
      }
      frame.next += 1;
      const seen = state.get(source);
      if (seen === "visiting") {
        return source;
      }
      if (!seen) {
        state.set(source, "visiting");
        stack.push(frameFor(source));
      }
    }
  }
  return null;
};

export interface ReviewLedgerValidation {
  errors: string[];
  reason: LedgerProblem | null;
}

/**
 * Validates a whole ledger: exact keys at every level, then acyclicity. The
 * root, attestations, completions and attempts may also carry `extensions`,
 * whose members are never checked.
 */
export const validateReviewLedger = (
  value: unknown
): ReviewLedgerValidation => {
  if (!isRecord(value)) {
    return {
      errors: ["the ledger must be a JSON object"],
      reason: "ledger-malformed",
    };
  }
  const checker = new Checker();
  // `completions` is optional: a ledger without one keeps the shape older
  // copies read, and only a recorded completion needs a reader that knows it.
  const hasCompletions = Object.hasOwn(value, "completions");
  checker.keys(
    value,
    [
      "attestations",
      ...(hasCompletions ? ["completions"] : []),
      "proposals",
      "replays",
      "schemaVersion",
    ],
    "ledger",
    true
  );
  checker.check(value.schemaVersion === 1, "ledger.schemaVersion", "must be 1");
  checkAttestations(checker, value.attestations);
  if (hasCompletions) {
    checkCompletions(checker, value.completions, value.attestations);
  }
  checkReplays(checker, value.replays);
  checkProposals(checker, value.proposals);
  if (checker.errors.length > 0) {
    return { errors: checker.errors, reason: "ledger-malformed" };
  }
  const cycle = replayCycle(value.replays as Record<string, ReplayRecord>);
  return cycle
    ? {
        errors: [`replays contain a cycle through ${cycle}`],
        reason: "ledger-cycle",
      }
    : { errors: [], reason: null };
};

// ---------------------------------------------------------------------------
// Round-cap decisions under the ledger root's extensions

const CAP_DECISIONS_KEY = "capDecisions";
const CAP_DECISION_KEYS = [
  "clause",
  "decider",
  "decisionId",
  "effort",
  "headRevision",
  "outcome",
  "reason",
  "recordedAt",
  "recordedBy",
  "requested",
  "roundAttemptId",
];

const isCapDecisionClause = (value: unknown): value is CapDecisionClause =>
  typeof value === "string" && Object.hasOwn(CAP_DECISION_CLAUSES, value);

const checkIdentityRecord = (
  checker: Checker,
  value: unknown,
  path: string
): void => {
  if (checker.object(value, path)) {
    checker.keys(value, IDENTITY_KEYS, path);
    checker.identity(value, path);
  }
};

const checkCapDecision = (
  checker: Checker,
  value: unknown,
  path: string
): void => {
  if (!checker.object(value, path)) {
    return;
  }
  checker.keys(value, CAP_DECISION_KEYS, path, true);
  checker.check(
    isUuid(value.decisionId),
    `${path}.decisionId`,
    "must be a UUID"
  );
  checker.check(
    isUuid(value.roundAttemptId),
    `${path}.roundAttemptId`,
    "must be a UUID"
  );
  checker.check(
    isCommitSha(value.headRevision),
    `${path}.headRevision`,
    "must be a full SHA"
  );
  checkIdentityRecord(checker, value.decider, `${path}.decider`);
  checkIdentityRecord(checker, value.recordedBy, `${path}.recordedBy`);
  checkRequested(checker, value.requested, `${path}.requested`);
  checker.check(isEffort(value.effort), `${path}.effort`, "is invalid");
  const { clause } = value;
  checker.check(
    isCapDecisionClause(clause),
    `${path}.clause`,
    `must be one of ${Object.keys(CAP_DECISION_CLAUSES).join(", ")}`
  );
  checker.check(
    isCapDecisionClause(clause) &&
      (CAP_DECISION_CLAUSES[clause] as readonly unknown[]).includes(
        value.outcome
      ),
    `${path}.outcome`,
    "must be an outcome its clause allows"
  );
  checker.check(
    isText(value.reason, REASON_LIMIT),
    `${path}.reason`,
    `must be one line of at most ${REASON_LIMIT} characters`
  );
  checker.check(
    isTimestamp(value.recordedAt),
    `${path}.recordedAt`,
    "must be a date-time"
  );
};

export interface CapDecisionsState {
  decisions: Record<string, CapDecisionRecord[]>;
  // Non-empty when the member exists but this runtime cannot read it; then
  // no decision counts and none can be recorded until the owner repairs it.
  errors: string[];
}

/**
 * The round-cap decisions a ledger holds. The rest of the ledger never
 * depends on them, so an unreadable member is reported here and leaves the
 * ledger readable: no decision counts, which asks the user, as a runtime
 * that ignores the member does.
 */
export const readCapDecisions = (ledger: ReviewLedger): CapDecisionsState => {
  const root = ledger.extensions;
  if (!(isRecord(root) && Object.hasOwn(root, CAP_DECISIONS_KEY))) {
    return { decisions: {}, errors: [] };
  }
  const value = root[CAP_DECISIONS_KEY];
  const path = `ledger.${EXTENSIONS_KEY}.${CAP_DECISIONS_KEY}`;
  const checker = new Checker();
  if (checker.object(value, path)) {
    const decisionIds = new Set<string>();
    for (const [proposalId, list] of Object.entries(value)) {
      const listPath = `${path}.${proposalId}`;
      checker.check(isProposalId(proposalId), listPath, "is not a proposal id");
      if (!Array.isArray(list) || list.length === 0) {
        checker.check(false, listPath, "must be a non-empty array");
        continue;
      }
      const rounds = new Set<unknown>();
      for (const [index, entry] of list.entries()) {
        const entryPath = `${listPath}[${index}]`;
        checkCapDecision(checker, entry, entryPath);
        const record = entry as Partial<CapDecisionRecord> | null;
        checker.check(
          !decisionIds.has(String(record?.decisionId)),
          `${entryPath}.decisionId`,
          "repeats a decision id"
        );
        checker.check(
          !rounds.has(record?.roundAttemptId),
          `${entryPath}.roundAttemptId`,
          "repeats a round already decided"
        );
        decisionIds.add(String(record?.decisionId));
        rounds.add(record?.roundAttemptId);
      }
    }
  }
  return checker.errors.length > 0
    ? { decisions: {}, errors: checker.errors }
    : {
        decisions: value as Record<string, CapDecisionRecord[]>,
        errors: [],
      };
};

// The decisions under the ledger root's extensions by proposal and position,
// when the member is a map of lists whose records each carry a distinct
// UUID; null otherwise, and then the root extensions object is kept whole.
// Keying by position keeps them append-only: a later write may add lists and
// add entries at the end of one, never move, reorder, or insert before one.
const appendedDecisions = (
  root: RecordExtensions
): Map<string, { path: string; text: string }> | null => {
  const value = root[CAP_DECISIONS_KEY];
  if (!isRecord(value)) {
    return null;
  }
  const found = new Map<string, { path: string; text: string }>();
  const ids = new Set<string>();
  for (const [proposalId, list] of Object.entries(value)) {
    if (!Array.isArray(list)) {
      return null;
    }
    for (const [index, entry] of list.entries()) {
      const id = isRecord(entry) ? entry.decisionId : undefined;
      if (!isUuid(id) || ids.has(id)) {
        return null;
      }
      ids.add(id);
      found.set(JSON.stringify([proposalId, index]), {
        path: `ledger.${EXTENSIONS_KEY}.${CAP_DECISIONS_KEY}.${proposalId}[${index}]`,
        text: JSON.stringify(entry),
      });
    }
  }
  return found;
};

// ---------------------------------------------------------------------------
// Reading, locking, and atomic writes

export const reviewLedgerPath = (commonGitDirectory: string): string =>
  resolve(commonGitDirectory, STATE_DIRECTORY, LEDGER_FILENAME);

// A new ledger carries no `extensions` key, so a runtime before 0.32.0 reads it.
export const emptyReviewLedger = (): ReviewLedger => ({
  attestations: {},
  proposals: {},
  replays: {},
  schemaVersion: 1,
});

export interface ReadReviewLedgerOptions {
  /** Inspects the ledger path; tests inject failures here. */
  inspect?: (path: string) => { isFile: () => boolean };
}

const errorCode = (error: unknown): string =>
  (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";

/** The exact text every ledger write stores. */
const serializeLedger = (ledger: ReviewLedger): string =>
  `${JSON.stringify(ledger, null, 2)}\n`;

interface LedgerFile {
  state: ReviewLedgerState;
  // The file's text when it was read and validated; null otherwise.
  text: string | null;
}

// Whether any record in a valid ledger carries `extensions`.
const holdsExtensions = (ledger: ReviewLedger): boolean =>
  [
    ledger,
    ...Object.values(ledger.attestations).flat(),
    ...Object.values(ledger.completions ?? {}).flat(),
    ...Object.values(ledger.proposals).flatMap((record) => record.attempts),
  ].some((record) => Object.hasOwn(record, EXTENSIONS_KEY));

const readLedgerFile = (
  commonGitDirectory: string,
  options: ReadReviewLedgerOptions
): LedgerFile => {
  const path = reviewLedgerPath(commonGitDirectory);
  const malformed = (
    errors: string[],
    reason: LedgerProblem = "ledger-malformed"
  ): LedgerFile => ({
    state: {
      errors,
      ledger: emptyReviewLedger(),
      path,
      reason,
      state: "malformed",
    },
    text: null,
  });
  const inspect = options.inspect ?? lstatSync;
  let isFile: boolean;
  try {
    isFile = inspect(path).isFile();
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return {
        state: {
          errors: [],
          ledger: emptyReviewLedger(),
          path,
          reason: null,
          state: "absent",
        },
        text: null,
      };
    }
    return malformed([
      `${path} could not be inspected (${errorCode(error)}); fix access to it before any ledger write`,
    ]);
  }
  if (!isFile) {
    return malformed([`${path} must be a regular file`]);
  }
  let decoded: DecodedText;
  try {
    decoded = decodeUtf8(readFileSync(path));
  } catch (error) {
    return malformed([
      `${path} could not be read (${errorCode(error)}); fix access to it before any ledger write`,
    ]);
  }
  const { text } = decoded;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return malformed([`${path} is not valid JSON`]);
  }
  const validation = validateReviewLedger(parsed);
  if (validation.reason) {
    return malformed(validation.errors, validation.reason);
  }
  // A value parsed from text JSON.stringify would spell differently, or from
  // bytes that were not valid UTF-8, would be respelled by the next write, so
  // it never leaves the reader.
  if (
    holdsExtensions(parsed as ReviewLedger) &&
    !keptExactly(decoded, parsed)
  ) {
    return malformed([
      `${path} holds extensions ${RESPELLED}, so they could not be kept exactly; restore the file as a Simple Changes runtime wrote it`,
    ]);
  }
  return {
    state: {
      errors: [],
      ledger: parsed as ReviewLedger,
      path,
      reason: null,
      state: "valid",
    },
    text,
  };
};

/**
 * Reads and validates the ledger without a lock. Only a missing file is
 * absence. A malformed ledger, or one that cannot be inspected or read, is
 * reported with its errors and an empty ledger in its place; it is never
 * repaired here, it blocks acceptance, and every write transaction refuses
 * it, so an inspection failure can never replace recorded history.
 */
export const readReviewLedger = (
  commonGitDirectory: string,
  options: ReadReviewLedgerOptions = {}
): ReviewLedgerState => readLedgerFile(commonGitDirectory, options).state;

// Every extensions object a ledger holds, keyed by the record that holds it
// (records are never edited or removed), with its path and its JSON text.
const extensionsByRecord = (
  ledger: ReviewLedger
): Map<string, { path: string; text: string }> => {
  const found = new Map<string, { path: string; text: string }>();
  const note = (key: string, path: string, record: object): void => {
    if (Object.hasOwn(record, EXTENSIONS_KEY)) {
      found.set(key, {
        path: `${path}.${EXTENSIONS_KEY}`,
        text: JSON.stringify((record as Record<string, unknown>).extensions),
      });
    }
  };
  // The root keeps every member exactly, except that this runtime appends
  // round-cap decisions to its own: each recorded decision is kept exactly,
  // and the rest of the root object is compared without that member.
  const root = ledger.extensions;
  const decisions = root ? appendedDecisions(root) : null;
  if (root && decisions) {
    const rest = Object.fromEntries(
      Object.entries(root).filter(([key]) => key !== CAP_DECISIONS_KEY)
    );
    found.set("ledger", {
      path: `ledger.${EXTENSIONS_KEY}`,
      text: JSON.stringify(rest),
    });
    for (const [position, decision] of decisions) {
      found.set(JSON.stringify(["capDecision", position]), decision);
    }
  } else {
    note("ledger", "ledger", ledger);
  }
  for (const [commit, list] of Object.entries(ledger.attestations)) {
    for (const [index, entry] of list.entries()) {
      note(
        JSON.stringify(["attestation", commit, identityKey(entry)]),
        `attestations.${commit}[${index}]`,
        entry
      );
    }
  }
  for (const [commit, list] of Object.entries(ledger.completions ?? {})) {
    for (const [index, entry] of list.entries()) {
      note(
        JSON.stringify(["completion", commit, completionKey(entry)]),
        `completions.${commit}[${index}]`,
        entry
      );
    }
  }
  for (const [proposalId, record] of Object.entries(ledger.proposals)) {
    for (const [index, attempt] of record.attempts.entries()) {
      note(
        JSON.stringify(["attempt", attempt.attemptId]),
        `proposals.${proposalId}.attempts[${index}]`,
        attempt
      );
    }
  }
  return found;
};

/**
 * The writer's own boundary: a write replaces the file only when that keeps
 * every `extensions` object in it byte for byte, the root's apart from the
 * round-cap decisions appended to it, each of which is kept exactly under
 * its proposal at its position. It refuses to replace a malformed ledger,
 * which it could not read back, a ledger holding extensions whose text is
 * not exactly what `serializeLedger` writes (other spacing; a reader already
 * refuses other spellings), and a new ledger that drops or changes an
 * extensions object the file holds.
 */
const assertReplaceable = (previous: LedgerFile, next: ReviewLedger): void => {
  const { state } = previous;
  if (state.state === "absent") {
    return;
  }
  if (state.state === "malformed") {
    throw new SimpleChangesError(
      `Refusing to replace the malformed review ledger at ${state.path} (${state.reason}): ${state.errors.join("; ")}. Repair or remove it; it is never repaired silently.`,
      EXIT_CODES.validation,
      { guard: "ledger-malformed" }
    );
  }
  if (!holdsExtensions(state.ledger)) {
    return;
  }
  if (previous.text !== serializeLedger(state.ledger)) {
    throw new SimpleChangesError(
      `The review ledger at ${state.path} holds extensions but is not exactly the text Simple Changes writes (its spacing differs), so rewriting it could change them. Nothing was written. Restore the file exactly as a Simple Changes runtime wrote it.`,
      EXIT_CODES.validation,
      { guard: "ledger-extensions-unsafe" }
    );
  }
  const kept = extensionsByRecord(next);
  const lost = [...extensionsByRecord(state.ledger)]
    .filter(([key, recorded]) => kept.get(key)?.text !== recorded.text)
    .map(([, recorded]) => recorded.path);
  if (lost.length > 0) {
    throw new SimpleChangesError(
      `Refusing to write a review ledger that drops or changes ${lost.join(", ")}; a write keeps every extensions object exactly as it was read. Nothing was written.`,
      EXIT_CODES.validation,
      { guard: "ledger-extensions-unsafe" }
    );
  }
};

const lockOwner = (
  commonGitDirectory: string
): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(
        join(loopLockPath(commonGitDirectory), LOCK_OWNER_FILENAME),
        "utf8"
      )
    );
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

/**
 * Confirms this process holds the loop lock and returns the proof internal
 * callers pass in. The lock is not reentrant, so a caller that already holds
 * it (resume, finalize) uses this instead of acquiring it again.
 */
export const heldLoopLock = (
  commonGitDirectory: string,
  operation: string
): HeldLoopLock => {
  const owner = lockOwner(commonGitDirectory);
  if (!(owner?.pid === process.pid && owner.hostname === hostname())) {
    throw new SimpleChangesError(
      `The review ledger is written only while this process holds the loop lock at ${loopLockPath(commonGitDirectory)}.`,
      EXIT_CODES.unsafe,
      { guard: "ledger-lock-not-held" }
    );
  }
  return { commonGitDirectory, operation };
};

/**
 * Validates the whole ledger, writes a temporary file in the same directory,
 * and renames it over the ledger. A failed write leaves the previous ledger
 * unchanged and removes the temporary file. `previous` is the file as read
 * under the same lock hold.
 */
const writeLedger = (
  lock: HeldLoopLock,
  ledger: ReviewLedger,
  previous: LedgerFile
): void => {
  heldLoopLock(lock.commonGitDirectory, lock.operation);
  const validation = validateReviewLedger(ledger);
  if (validation.reason) {
    throw new SimpleChangesError(
      `Refusing to write an invalid review ledger (${validation.reason}): ${validation.errors.join("; ")}`,
      EXIT_CODES.validation,
      { guard: "ledger-invalid-write" }
    );
  }
  assertReplaceable(previous, ledger);
  const path = reviewLedgerPath(lock.commonGitDirectory);
  ensureStateDirectory(lock.commonGitDirectory, dirname(path));
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, serializeLedger(ledger), {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw SimpleChangesError.withCause(
      `Could not write the review ledger at ${path}; the previous ledger is unchanged.`,
      EXIT_CODES.unsafe,
      error,
      { guard: "ledger-write-failed" }
    );
  }
};

/**
 * Writes the whole ledger while the caller holds the loop lock, after
 * reading the file it replaces: a write never replaces a malformed ledger or
 * loses an extensions object the file holds.
 */
export const writeReviewLedger = (
  lock: HeldLoopLock,
  ledger: ReviewLedger
): void => {
  heldLoopLock(lock.commonGitDirectory, lock.operation);
  writeLedger(lock, ledger, readLedgerFile(lock.commonGitDirectory, {}));
};

const assertOutsideLoopExec = (commonGitDirectory: string): void => {
  if (lockOwner(commonGitDirectory)?.operation === "loop exec") {
    throw new SimpleChangesError(
      "The review ledger cannot be written while loop exec holds the loop lock. Run this command after loop exec returns; it takes the loop lock itself and is never nested inside an exec.",
      EXIT_CODES.unsafe,
      { guard: "ledger-inside-loop-exec" }
    );
  }
};

/**
 * One public ledger write: take the loop lock, read and validate the whole
 * ledger (refusing a malformed one), apply the change to a copy, recompute
 * the derived coverage fields, and write atomically only when something
 * changed. The copy is the whole parsed ledger and changes edit it in place,
 * so every `extensions` member is written back as it was read; the writer
 * refuses a write that could not keep them byte for byte. Lock order stays
 * loop lock, then coordination lock. Ordinary writes take only the loop lock;
 * the commit helper also holds the coordination lock through claim-protected
 * Git and through its later durable author write.
 *
 * Without `wait`, any `loop exec` holder refuses the write at once, as it
 * always has. A bounded wait (`--wait-lock`) refuses at once only a holder
 * this command runs inside, and waits out another process's `loop exec`
 * like any other live holder; the transaction itself still runs once.
 */
const withLedgerTransaction = <T>(
  commonGitDirectory: string,
  operation: string,
  mutate: (ledger: ReviewLedger, lock: HeldLoopLock) => T,
  wait?: LoopLockWait,
  holdClaim = false
): T => {
  assertStateDestination(commonGitDirectory, {
    repository: commonGitDirectory,
  });
  if (!wait) {
    assertOutsideLoopExec(commonGitDirectory);
  }
  const update = (): T => {
    const lock = heldLoopLock(commonGitDirectory, operation);
    const file = readLedgerFile(commonGitDirectory, {});
    const current = file.state;
    if (current.state === "malformed") {
      throw new SimpleChangesError(
        `The review ledger at ${current.path} is malformed (${current.reason}): ${current.errors.join("; ")}. Repair or remove it; it is never repaired silently.`,
        EXIT_CODES.validation,
        { guard: "ledger-malformed" }
      );
    }
    const before = JSON.stringify(current.ledger);
    const ledger = structuredClone(current.ledger);
    const result = mutate(ledger, lock);
    refreshDerivedRecords(ledger);
    if (JSON.stringify(ledger) !== before) {
      writeLedger(lock, ledger, file);
    }
    return result;
  };
  return withLoopStateLockBounded(
    commonGitDirectory,
    operation,
    () =>
      holdClaim
        ? withWorktreeCoordinationLock(commonGitDirectory, operation, update)
        : update(),
    wait
  );
};

// ---------------------------------------------------------------------------
// Effective authors, gaps, coverage, and the authors digest

const identityKey = (
  identity: RuntimeIdentity & { logicalId?: string | null }
): string =>
  JSON.stringify([
    identity.instance,
    identity.session,
    identity.harness,
    identity.agent,
    identity.logicalId ?? null,
  ]);

// ---------------------------------------------------------------------------
// Identity completion
//
// An attestation that omitted an instance or model stays in the ledger
// forever. Its executor may later state, with `author attest
// --complete-identity`, that the record was its own; the completion names the
// exact records it completes. A completed record then stops counting as a
// separate author of that commit, and the completer counts in its place.
// Nothing infers a completion: a replacement agent that reuses an agent id in
// the same session attests normally and stays a separate author.

/** The executor a completion may speak for: one session, harness and agent id, all known. */
const completionAnchor = (identity: AttestedIdentity): string | null => {
  const harness = reportedHarness(identity.harness);
  return identity.session === null ||
    harness === null ||
    identity.logicalId === null
    ? null
    : JSON.stringify([identity.session, harness, identity.logicalId]);
};

/**
 * Whether two reported models could be one: equal model IDs when both carry
 * one, and otherwise equal names when neither carries an ID. A display name
 * beside an ID cannot be compared, so it never disagrees.
 */
const compatibleModels = (
  left: string | null,
  right: string | null
): boolean => {
  const leftId = reportedModelId(left);
  const rightId = reportedModelId(right);
  if (leftId !== null && rightId !== null) {
    return leftId === rightId;
  }
  const leftName = reportedModel(left);
  const rightName = reportedModel(right);
  return (
    leftId !== null ||
    rightId !== null ||
    leftName === null ||
    rightName === null ||
    leftName === rightName
  );
};

/** Whether two identities could be one executor: no known instance or reported model disagrees. */
const compatibleIdentities = (
  left: AttestedIdentity,
  right: AttestedIdentity
): boolean =>
  (left.instance === null ||
    right.instance === null ||
    left.instance === right.instance) &&
  compatibleModels(left.agent, right.agent);

/**
 * The records under the completer's anchor that disagree with the completer
 * or with another record under it. Any disagreement means more than one
 * executor used the anchor, so no record under it can be shown to be the
 * completer's. Comparing each record only with the completer would miss two
 * records that disagree with each other while the completer reports too
 * little to disagree with either.
 */
const anchorConflicts = (
  own: readonly Attestation[],
  completer: AttestedIdentity
): Attestation[] => {
  const anchor = completionAnchor(completer);
  const group = own.filter((entry) => completionAnchor(entry) === anchor);
  return group.filter(
    (entry) =>
      !compatibleIdentities(entry, completer) ||
      group.some((other) => !compatibleIdentities(entry, other))
  );
};

/**
 * Whether `completer` keeps every instance and model `earlier` carried, as
 * `model` reads them, and adds a missing one.
 */
const keepsAndAdds = (
  completer: AttestedIdentity,
  earlier: AttestedIdentity,
  model: (agent: string | null) => string | null
): boolean => {
  const earlierModel = model(earlier.agent);
  const completerModel = model(completer.agent);
  const keeps =
    (earlier.instance === null || earlier.instance === completer.instance) &&
    (earlierModel === null || earlierModel === completerModel);
  const adds =
    (earlier.instance === null && completer.instance !== null) ||
    (earlierModel === null && completerModel !== null);
  return keeps && adds;
};

/**
 * Whether `completer` completes `earlier`: the same known session, harness
 * and agent id, every instance and model `earlier` carried kept exactly, and
 * a missing instance or model added. Two readings qualify. By model ID, a
 * display name, the planning sentinel, and a blank name are not IDs, so a
 * completion may supply the ID such a record lacked. By reported name, the
 * rule earlier runtimes wrote completions under still holds, so a ledger
 * they wrote stays readable. The sentinel and a blank name never count as
 * the addition under either reading.
 */
const refinesIdentity = (
  completer: AttestedIdentity,
  earlier: AttestedIdentity
): boolean => {
  const anchor = completionAnchor(completer);
  if (anchor === null || anchor !== completionAnchor(earlier)) {
    return false;
  }
  return (
    keepsAndAdds(completer, earlier, reportedModelId) ||
    keepsAndAdds(completer, earlier, reportedModel)
  );
};

/**
 * The attestations that count as a commit's own authors: every recorded one
 * except those a standing completion on the same commit names. A completion
 * stands only while no two records from its anchor, the completer included,
 * disagree: a second known instance or model under one session and agent id
 * means the anchor is shared, so the completed records count again. A
 * completion on one commit never touches another commit or a replay source.
 */
const effectiveOwnAttestations = (
  ledger: ReviewLedger,
  commit: string
): Attestation[] => {
  const own = ownValue(ledger.attestations, commit) ?? [];
  const completions = ledger.completions
    ? (ownValue(ledger.completions, commit) ?? [])
    : [];
  if (completions.length === 0) {
    return own;
  }
  const completed = new Set<string>();
  for (const completion of completions) {
    const anchor = completionAnchor(completion);
    const stands =
      anchor !== null &&
      own.some((entry) => identityKey(entry) === identityKey(completion)) &&
      anchorConflicts(own, completion).length === 0;
    if (stands) {
      for (const identity of completion.completes) {
        if (refinesIdentity(completion, identity)) {
          completed.add(identityKey(identity));
        }
      }
    }
  }
  return own.filter((entry) => !completed.has(identityKey(entry)));
};

interface LedgerResolver {
  authors: (commit: string) => Attestation[];
  gaps: (commit: string) => CommitGaps;
  ownGaps: (commit: string) => ReplayRecord["ownGaps"] | null;
  /** Every attested author, records a completion names included. */
  recordedAuthors: (commit: string) => Attestation[];
  /** Commits evaluated so far, each exactly once, in evaluation order. */
  visited: readonly string[];
}

const sortedGaps = (
  unresolved: Iterable<string>,
  uncovered: Iterable<string>
): CommitGaps => ({
  uncoveredEdits: [...new Set(uncovered)].sort(),
  unresolvedSources: [...new Set(unresolved)].sort(),
});

// One evaluated commit. Sets and maps are never mutated once stored, so a
// commit that adds nothing to its single source shares that source's values
// and a long linear chain stays linear in time and memory.
interface ResolvedNode {
  authors: ReadonlyMap<string, Attestation>;
  own: ReplayRecord["ownGaps"] | null;
  recorded: ReadonlyMap<string, Attestation>;
  uncovered: ReadonlySet<string>;
  unresolved: ReadonlySet<string>;
}

const EMPTY_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_AUTHORS: ReadonlyMap<string, Attestation> = new Map();

const unionSets = (
  bases: readonly ReadonlySet<string>[],
  extras: readonly string[]
): ReadonlySet<string> => {
  const nonEmpty = bases.filter((base) => base.size > 0);
  const [first] = nonEmpty;
  if (!first) {
    return extras.length === 0 ? EMPTY_SET : new Set(extras);
  }
  if (nonEmpty.length === 1 && extras.every((extra) => first.has(extra))) {
    return first;
  }
  const union = new Set(first);
  for (const base of nonEmpty.slice(1)) {
    for (const value of base) {
      union.add(value);
    }
  }
  for (const extra of extras) {
    union.add(extra);
  }
  return union;
};

const unionAuthors = (
  bases: readonly ReadonlyMap<string, Attestation>[],
  own: readonly Attestation[]
): ReadonlyMap<string, Attestation> => {
  const nonEmpty = bases.filter((base) => base.size > 0);
  const [first] = nonEmpty;
  const ownKeys = own.map((attestation) => identityKey(attestation));
  if (
    first &&
    nonEmpty.length === 1 &&
    ownKeys.every((key) => first.has(key))
  ) {
    return first;
  }
  if (!first && own.length === 0) {
    return EMPTY_AUTHORS;
  }
  const union = new Map<string, Attestation>();
  for (const base of nonEmpty) {
    for (const [key, attestation] of base) {
      if (!union.has(key)) {
        union.set(key, attestation);
      }
    }
  }
  for (const [index, attestation] of own.entries()) {
    const key = ownKeys[index] as string;
    if (!union.has(key)) {
      union.set(key, attestation);
    }
  }
  return union;
};

/**
 * Effective authors and gaps for the whole ledger, resolved at read time
 * through the replay links in one iterative post-order traversal shared by
 * every query. Each commit is evaluated at most once per resolver, after its
 * sources and stored inherited sources, so coverage over many commits never
 * re-walks a shared ancestry.
 * A commit reached again while still on the traversal stack is a cycle,
 * reported as `ledger-cycle`.
 */
const createResolver = (ledger: ReviewLedger): LedgerResolver => {
  const memo = new Map<string, ResolvedNode>();
  const onStack = new Set<string>();
  const visited: string[] = [];
  // An inconclusive replay's edit stays uncovered until someone attests an
  // implementation contribution on that destination. A gap naming a commit
  // with no replay record cannot be shown closed, so it stays open.
  const editOpen = (destination: string): boolean => {
    const record = ownValue(ledger.replays, destination);
    return record
      ? record.verification === "inconclusive" &&
          (ownValue(ledger.attestations, destination)?.length ?? 0) === 0
      : true;
  };
  const cycle = (commit: string): SimpleChangesError =>
    new SimpleChangesError(
      `ledger-cycle: replay records loop through ${commit}.`,
      EXIT_CODES.validation,
      { guard: "ledger-cycle" }
    );
  const resolveNode = (start: string): ResolvedNode => {
    const known = memo.get(start);
    if (known) {
      return known;
    }
    if (onStack.has(start)) {
      throw cycle(start);
    }
    onStack.add(start);
    // Every dependency evaluation reads, stored inherited sources included,
    // is resolved here before its dependent, so evaluation never recurses
    // and depth is bounded by memory, not the call stack.
    const frameFor = (node: string): CycleFrame => ({
      dependencies: replayDependencies(ownValue(ledger.replays, node)),
      next: 0,
      node,
    });
    const stack: CycleFrame[] = [frameFor(start)];
    while (stack.length > 0) {
      const frame = stack.at(-1) as CycleFrame;
      const source = frame.dependencies[frame.next];
      if (source !== undefined) {
        frame.next += 1;
        if (memo.has(source)) {
          continue;
        }
        if (onStack.has(source)) {
          throw cycle(source);
        }
        onStack.add(source);
        stack.push(frameFor(source));
        continue;
      }
      stack.pop();
      memo.set(frame.node, evaluate(frame.node));
      onStack.delete(frame.node);
      visited.push(frame.node);
    }
    return memo.get(start) as ResolvedNode;
  };
  const evaluate = (commit: string): ResolvedNode => {
    const record = ownValue(ledger.replays, commit);
    // A completion never empties the list: its completer is kept.
    const own = effectiveOwnAttestations(ledger, commit);
    const recordedOwn = ownValue(ledger.attestations, commit) ?? [];
    const sources = (record?.sources ?? []).map(
      (source) => memo.get(source) as ResolvedNode
    );
    const authors = unionAuthors(
      sources.map((source) => source.authors),
      own
    );
    // Without a completion anywhere in the ancestry both maps are one.
    const recorded =
      own === recordedOwn &&
      sources.every((source) => source.recorded === source.authors)
        ? authors
        : unionAuthors(
            sources.map((source) => source.recorded),
            recordedOwn
          );
    if (!record) {
      return {
        authors,
        own: null,
        recorded,
        uncovered: EMPTY_SET,
        unresolved: EMPTY_SET,
      };
    }
    const ownGaps = {
      uncoveredEdit: record.verification === "inconclusive" && own.length === 0,
      unresolvedSources: record.sources.filter(
        (_, index) => sources[index]?.authors.size === 0
      ),
    };
    // Stored inherited gaps stay until closed: a source attested since, or an
    // edit attested since. They are resolved through the same memo.
    const inheritedUnresolved = record.inheritedGaps.unresolvedSources.filter(
      (sha) => (memo.get(sha) as ResolvedNode).authors.size === 0
    );
    const inheritedUncovered =
      record.inheritedGaps.uncoveredEdits.filter(editOpen);
    return {
      authors,
      own: ownGaps,
      recorded,
      uncovered: unionSets(
        sources.map((source) => source.uncovered),
        [...(ownGaps.uncoveredEdit ? [commit] : []), ...inheritedUncovered]
      ),
      unresolved: unionSets(
        sources.map((source) => source.unresolved),
        [...ownGaps.unresolvedSources, ...inheritedUnresolved]
      ),
    };
  };
  const sortedAuthors = new Map<string, Attestation[]>();
  const sortedRecorded = new Map<string, Attestation[]>();
  const sorted = (
    cache: Map<string, Attestation[]>,
    commit: string,
    map: ReadonlyMap<string, Attestation>
  ): Attestation[] => {
    const known = cache.get(commit);
    if (known) {
      return known;
    }
    const list = [...map.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, attestation]) => attestation);
    cache.set(commit, list);
    return list;
  };
  return {
    authors: (commit) =>
      sorted(sortedAuthors, commit, resolveNode(commit).authors),
    gaps: (commit) => {
      const node = resolveNode(commit);
      return sortedGaps(node.unresolved, node.uncovered);
    },
    ownGaps: (commit) => resolveNode(commit).own,
    recordedAuthors: (commit) =>
      sorted(sortedRecorded, commit, resolveNode(commit).recorded),
    visited,
  };
};

/**
 * A commit's effective authors: its own attestations plus the effective
 * authors of every source its replay record names, recursively, resolved at
 * read time and never copied. Each commit is visited at most once.
 */
export const resolveEffectiveAuthors = (
  ledger: ReviewLedger,
  commit: string
): { authors: Attestation[]; visited: string[] } => {
  const resolver = createResolver(ledger);
  const authors = resolver.authors(commit);
  return { authors, visited: [...resolver.visited] };
};

const hasGaps = (gaps: CommitGaps): boolean =>
  gaps.unresolvedSources.length > 0 || gaps.uncoveredEdits.length > 0;

export interface HeadCoverage {
  authors: Record<string, Attestation[]>;
  authorsDigest: string;
  fullyCovered: boolean;
  gaps: Record<string, CommitGaps>;
  /**
   * Every attested author per commit, records a completion names included.
   * Same-executor vetoes read these; nothing else does, so the digest is
   * unchanged by them.
   */
  recordedAuthors: Record<string, Attestation[]>;
  unattributed: string[];
}

const authorIdentity = (attestation: Attestation) => ({
  agent: attestation.agent,
  harness: attestation.harness,
  instance: attestation.instance,
  logicalId: attestation.logicalId,
  session: attestation.session,
});

/**
 * Coverage of a commit range: each commit's effective authors, the commits
 * with none, and every open own or inherited gap. The digest covers the
 * (commit, effective author) pairs, the unattributed list and the gaps map,
 * so an attestation anywhere in a commit's ancestry, a new commit, or a gap
 * opening or closing changes it.
 */
const computeCoverage = (
  resolver: LedgerResolver,
  commits: readonly string[]
): HeadCoverage => {
  const authors: Record<string, Attestation[]> = {};
  const recordedAuthors: Record<string, Attestation[]> = {};
  const gaps: Record<string, CommitGaps> = {};
  const unattributed: string[] = [];
  for (const commit of commits) {
    const resolved = resolver.authors(commit);
    authors[commit] = resolved;
    recordedAuthors[commit] = resolver.recordedAuthors(commit);
    if (resolved.length === 0) {
      unattributed.push(commit);
    }
    const open = resolver.gaps(commit);
    if (hasGaps(open)) {
      gaps[commit] = open;
    }
  }
  const pairs = commits
    .flatMap((commit) =>
      (ownValue(authors, commit) ?? []).map((author) =>
        JSON.stringify({ author: authorIdentity(author), commit })
      )
    )
    .sort();
  const sortedUnattributed = [...unattributed].sort();
  const authorsDigest = sha256({
    authors: pairs,
    gaps: Object.fromEntries(
      Object.entries(gaps).map(([commit, value]) => [
        commit,
        {
          uncoveredEdits: value.uncoveredEdits,
          unresolvedSources: value.unresolvedSources,
        },
      ])
    ),
    unattributed: sortedUnattributed,
  });
  return {
    authors,
    authorsDigest,
    fullyCovered: unattributed.length === 0 && Object.keys(gaps).length === 0,
    gaps,
    recordedAuthors,
    unattributed: sortedUnattributed,
  };
};

/** Coverage of a commit range against the ledger as it stands now. */
export const headCoverage = (
  ledger: ReviewLedger,
  commits: readonly string[]
): HeadCoverage => computeCoverage(createResolver(ledger), commits);

// Derived fields are recomputed on every write, so a stored digest or own-gap
// snapshot never outlives the attestations it summarizes. Inherited gaps are
// not pruned: a remapped replay keeps them (only an attestation closes one).
const refreshDerivedRecords = (ledger: ReviewLedger): void => {
  const resolver = createResolver(ledger);
  for (const destination of Object.keys(ledger.replays)) {
    const record = ownValue(ledger.replays, destination) as ReplayRecord;
    record.ownGaps = resolver.ownGaps(destination) ?? record.ownGaps;
  }
  for (const proposal of Object.values(ledger.proposals)) {
    for (const head of Object.values(proposal.heads)) {
      const coverage = computeCoverage(resolver, head.commits);
      head.authorsDigest = coverage.authorsDigest;
      head.gaps = coverage.gaps;
      head.unattributed = coverage.unattributed;
    }
  }
};

const waiverCovers = (
  waiver: CoverageWaiver,
  coverage: HeadCoverage
): boolean =>
  coverage.unattributed.every((commit) =>
    waiver.unattributed.includes(commit)
  ) &&
  Object.entries(coverage.gaps).every(([commit, gaps]) => {
    const named = ownValue(waiver.gaps, commit);
    return (
      named !== undefined &&
      gaps.unresolvedSources.every((sha) =>
        named.unresolvedSources.includes(sha)
      ) &&
      gaps.uncoveredEdits.every((sha) => named.uncoveredEdits.includes(sha))
    );
  });

interface CoverageDecision {
  covered: boolean;
  waiver: CoverageWaiver | null;
}

/**
 * Condition (0): the head is fully covered, or a waiver bound to its current
 * digest names every unattributed commit and every open gap. Without a
 * waiver id the newest current waiver is consulted; an attempt passes the id
 * it recorded, and `null` means it referenced none.
 */
const coverageDecision = (
  head: ProposalHead,
  coverage: HeadCoverage,
  waiverId?: string | null
): CoverageDecision => {
  if (coverage.fullyCovered) {
    return { covered: true, waiver: null };
  }
  const current = head.waivers.filter(
    (item) => item.authorsDigest === coverage.authorsDigest
  );
  const waiver =
    waiverId === undefined
      ? (current.at(-1) ?? null)
      : (current.find((item) => item.waiverId === waiverId) ?? null);
  return {
    covered: waiver !== null && waiverCovers(waiver, coverage),
    waiver,
  };
};

/** The head `record-authors` recorded most recently for a proposal. */
export const latestRecordedHead = (proposal: ProposalRecord): string | null =>
  Object.keys(proposal.heads).at(-1) ?? null;

// ---------------------------------------------------------------------------
// Identity comparison

/**
 * Executor independence, per agent instance: a reviewer is independent of
 * an author only when their records show different agent instances. The
 * same model, and the same harness, are no objection. The same instance
 * never is independent, whatever harness or model either record names: an
 * equal instance id is the same agent even under different sessions, and
 * one session is the same agent unless both records name different
 * instances in it, as a background agent beside its parent does. Different
 * instance ids, or else different sessions, are different agents. Anything
 * else cannot tell the instance, and the gate refuses it. Logical ids,
 * models and harnesses are never consulted here.
 */
export const executorIndependence = (
  reviewer: RuntimeIdentity,
  author: RuntimeIdentity
): "independent" | "same" | "unknown" => {
  if (reviewer.instance !== null && author.instance !== null) {
    return reviewer.instance === author.instance ? "same" : "independent";
  }
  if (reviewer.session !== null && author.session !== null) {
    return reviewer.session === author.session ? "same" : "independent";
  }
  return "unknown";
};

/**
 * The model a runtime identity actually reported, or null. The
 * `most-capable` sentinel is a planning target, never a runtime model, so on
 * a reported identity it counts as missing evidence, like a blank name.
 */
const reportedModel = (agent: string | null): string | null =>
  agent === null || agent.trim() === "" || agent.trim() === MOST_CAPABLE
    ? null
    : agent;

const reportedHarness = (harness: string | null): string | null =>
  harness === null || harness.trim() === "" ? null : harness;

/**
 * The canonical model ID a reported identity carries, or null. Identity
 * checks compare IDs only; a display name or effort label is missing
 * evidence, never a different model.
 */
const reportedModelId = (agent: string | null): string | null =>
  canonicalModelId(reportedModel(agent));

/**
 * Adversarial diversity between two reported identities: a different
 * harness id, or the same harness with a different model ID, is distinct.
 * Within one harness only model IDs can tell models apart, so a display
 * name or the sentinel on either side is missing evidence there, never a
 * different model; across harnesses the model is not what differs.
 */
const diversity = (
  reviewer: { agent: string | null; harness: string | null },
  author: { agent: string | null; harness: string | null }
): "distinct" | "same" | "unknown-author" | "unknown-reviewer" => {
  const reviewerHarness = reportedHarness(reviewer.harness);
  const authorHarness = reportedHarness(author.harness);
  if (!(reviewerHarness && reportedModel(reviewer.agent))) {
    return "unknown-reviewer";
  }
  if (!(authorHarness && reportedModel(author.agent))) {
    return "unknown-author";
  }
  if (reviewerHarness !== authorHarness) {
    return "distinct";
  }
  const reviewerModel = reportedModelId(reviewer.agent);
  if (reviewerModel === null) {
    return "unknown-reviewer";
  }
  const authorModel = reportedModelId(author.agent);
  if (authorModel === null) {
    return "unknown-author";
  }
  return reviewerModel === authorModel ? "same" : "distinct";
};

const uniqueAuthors = (
  coverage: HeadCoverage,
  lists: Record<string, Attestation[]> = coverage.authors
): Attestation[] => {
  const unique = new Map<string, Attestation>();
  for (const list of Object.values(lists)) {
    for (const author of list) {
      unique.set(identityKey(author), author);
    }
  }
  return [...unique.values()];
};

// ---------------------------------------------------------------------------
// Post-return gate and approval

export interface AcceptanceInput {
  adversarial: boolean;
  attempt: Pick<ReviewAttempt, "headRevision" | "verdict" | "verified">;
  currentHead: string;
  /** Local-only status cannot treat cached signed coverage as live proof. */
  historicalProviderReads?: "disabled";
  ledger: ReviewLedger;
  proposalId: string;
  repairRequired: boolean;
  repositoryRoot?: string;
  /** The waiver an earlier attempt referenced; omit to use the newest. */
  waiverId?: string | null;
}

export interface AcceptanceDecision {
  acceptanceReason: AcceptanceReason | null;
  accepted: boolean;
  authorsDigest: string | null;
  coverage: HeadCoverage | null;
  coverageWaiverId: string | null;
  historicalCoverage?: HistoricalCoverageAudit;
}

// A same-executor veto reads every recorded author, so a completion never
// removes one: any reviewer a completed record ruled out as the same
// executor stays ruled out. Unknown evidence and diversity read the effective authors,
// where a completion supplies the instance and model its record lacked.
const identityFailure = (
  input: AcceptanceInput,
  authors: Attestation[],
  recorded: Attestation[]
): AcceptanceReason | null => {
  const reviewer = input.attempt.verified;
  if (
    recorded.some((author) => executorIndependence(reviewer, author) === "same")
  ) {
    return "reviewer-not-independent";
  }
  if (input.adversarial && authors.length === 0) {
    return "no-effective-authors";
  }
  if (
    !(isToken(reviewer.instance) || isToken(reviewer.session)) ||
    authors.some(
      (author) => executorIndependence(reviewer, author) === "unknown"
    )
  ) {
    return "independence-unproven";
  }
  if (!input.adversarial) {
    return null;
  }
  const verdicts = authors.map((author) => diversity(reviewer, author));
  if (verdicts.includes("unknown-reviewer")) {
    return "reviewer-identity-missing";
  }
  if (verdicts.includes("unknown-author")) {
    return "author-identity-missing";
  }
  return verdicts.every((verdict) => verdict === "distinct")
    ? null
    : "reviewer-not-distinct";
};

const touchesHistoricalImports = (
  imports: readonly string[],
  waiver: Pick<CoverageWaiver, "gaps" | "unattributed">
): boolean => {
  const listed = new Set(imports);
  return (
    waiver.unattributed.some((sha) => listed.has(sha)) ||
    Object.entries(waiver.gaps).some(
      ([commit, gap]) =>
        listed.has(commit) ||
        gap.uncoveredEdits.some((sha) => listed.has(sha)) ||
        gap.unresolvedSources.some((sha) => listed.has(sha))
    )
  );
};

// Never interpret a historical signature as an ordinary waiver when fresh
// independent provider evidence is unavailable.
const strictReviewCoverage = (
  input: {
    currentHead: string;
    ledger: ReviewLedger;
    proposalId: string;
    repositoryRoot?: string;
    historicalProviderReads?: "disabled";
  },
  head: ProposalHead,
  decision: CoverageDecision,
  publication?: GitLabPublication
): ReturnType<typeof evaluateIndependentCoverage> | null => {
  if (!decision.waiver) {
    return null;
  }
  const { repositoryRoot } = input;
  const signed = decision.waiver?.ownerApproval !== undefined;
  if (!repositoryRoot) {
    return signed
      ? { ok: false, reason: "historical-target-proof-unavailable" }
      : null;
  }
  const policy = readHistoricalImportPolicy(repositoryRoot, head.base);
  if (policy === undefined && !signed) {
    return null;
  }
  if (!policy) {
    return { ok: false, reason: "historical-imports-not-opted-in" };
  }
  if (!(signed || touchesHistoricalImports(policy.imports, decision.waiver))) {
    return null;
  }
  if (input.historicalProviderReads === "disabled") {
    return { ok: false, reason: "historical-target-proof-unavailable" };
  }
  const evidence = evaluateIndependentCoverage({
    head: input.currentHead,
    ledger: input.ledger,
    proposal: input.proposalId,
    repository: repositoryRoot,
    target: head.base,
    waiverId: decision.waiver?.waiverId ?? null,
  });
  if (
    evidence.ok &&
    observeHistoricalProtectedTarget(
      repositoryRoot,
      input.proposalId,
      input.currentHead,
      head.base,
      undefined,
      publication
    ) !== head.base
  ) {
    return { ok: false, reason: "historical-target-proof-unavailable" };
  }
  return evidence;
};

/** Revalidate the owner's waiver for the exact range being made review-ready. */
export const proposalWaiverCoversPublication = (
  repository: string,
  proposalId: string,
  range: {
    authorsDigest: string | null;
    base: string;
    head: string;
    commits: string[];
  },
  publication?: GitLabPublication
): boolean => {
  const { commonGitDirectory } = locateRepository(repository).repository;
  const state = readReviewLedger(commonGitDirectory);
  if (state.reason) {
    return false;
  }
  const { ledger } = state;
  const proposal = ownValue(ledger.proposals, proposalId);
  const record = proposal && ownValue(proposal.heads, range.head);
  if (
    !(proposal && record) ||
    latestRecordedHead(proposal) !== range.head ||
    record.base !== range.base ||
    JSON.stringify(record.commits) !== JSON.stringify(range.commits)
  ) {
    return false;
  }
  const coverage = headCoverage(ledger, record.commits);
  // The publication preflight checked native identities on the first read.
  // Do not apply a waiver to a different set of authors on this second read.
  if (
    coverage.authorsDigest !== range.authorsDigest ||
    record.authorsDigest !== coverage.authorsDigest
  ) {
    return false;
  }
  const decision = coverageDecision(record, coverage);
  if (decision.waiver?.ownerApproval && !publication) {
    return false;
  }
  const historical = strictReviewCoverage(
    { currentHead: range.head, ledger, proposalId, repositoryRoot: repository },
    record,
    decision,
    publication
  );
  return decision.covered && !!decision.waiver && (historical?.ok ?? true);
};

/**
 * The post-return gate. Acceptance is decided against the current head and
 * its current attestations: (0) coverage under either adversarial setting,
 * (a) executor independence from every effective author, always, and (b)
 * model or harness diversity from every effective author when adversarial.
 * Missing evidence for a test that applies rejects; a clean verdict is never
 * proof of independence.
 */
export const evaluateReviewAcceptance = (
  input: AcceptanceInput
): AcceptanceDecision => {
  const proposal = ownValue(input.ledger.proposals, input.proposalId);
  const head = proposal
    ? ownValue(proposal.heads, input.currentHead)
    : undefined;
  if (!(proposal && head)) {
    return {
      acceptanceReason: "authors-not-recorded",
      accepted: false,
      authorsDigest: null,
      coverage: null,
      coverageWaiverId: null,
    };
  }
  const coverage = headCoverage(input.ledger, head.commits);
  const decision = coverageDecision(head, coverage, input.waiverId);
  const historical = strictReviewCoverage(input, head, decision);
  let reason: AcceptanceReason | null = null;
  if (input.repairRequired) {
    reason = "authoring-repair";
  } else if (
    latestRecordedHead(proposal) !== input.currentHead ||
    input.attempt.headRevision !== input.currentHead
  ) {
    reason = "stale-head";
  } else if (input.attempt.verdict === "failed") {
    reason = "review-failed";
  } else if (historical && !historical.ok) {
    ({ reason } = historical);
  } else if (historical?.audit && uniqueAuthors(coverage).length === 0) {
    reason = "independence-unproven";
  } else if (decision.covered) {
    reason = identityFailure(
      input,
      uniqueAuthors(coverage),
      uniqueAuthors(coverage, coverage.recordedAuthors)
    );
  } else {
    reason = "coverage-incomplete";
  }
  return {
    acceptanceReason: reason,
    accepted: reason === null,
    authorsDigest: coverage.authorsDigest,
    coverage,
    coverageWaiverId: decision.waiver?.waiverId ?? null,
    ...(historical?.ok && historical.audit
      ? { historicalCoverage: historical.audit }
      : {}),
  };
};

export interface FreshReviewEvidence {
  /** Required checks re-fetched and passing for this exact revision. */
  checks: boolean;
  /** Blocking discussions re-fetched and resolved. */
  discussions: boolean;
  /** Provider-side approval bound to this exact revision, when required. */
  providerApproval: boolean;
}

export interface ApprovalDecision {
  approved: boolean;
  attemptId: string | null;
  reasons: string[];
}

/** The newest attempt that still satisfies the ledger's half of approval. */
const reviewedAttempt = (
  input: Omit<AcceptanceInput, "attempt" | "waiverId">
): { attemptId: string | null; reason: string | null } => {
  const attempts =
    ownValue(input.ledger.proposals, input.proposalId)?.attempts ?? [];
  let reason = "no-accepted-clean-review";
  for (const attempt of [...attempts].reverse()) {
    if (
      !(
        attempt.accepted &&
        attempt.verdict === "clean" &&
        attempt.headRevision === input.currentHead
      )
    ) {
      continue;
    }
    const decision = evaluateReviewAcceptance({
      ...input,
      attempt,
      waiverId: attempt.coverageWaiverId,
    });
    if (decision.authorsDigest !== attempt.authorsDigest) {
      reason = "authors-digest-changed";
    } else if (
      sha256Json(attempt.extensions?.historicalImportCoverage ?? null) !==
      sha256Json(decision.historicalCoverage ?? null)
    ) {
      reason = "historical-approval-missing-or-stale";
    } else if (decision.accepted) {
      return { attemptId: attempt.attemptId, reason: null };
    } else {
      reason = decision.acceptanceReason ?? reason;
    }
  }
  return { attemptId: null, reason };
};

/**
 * The approval predicate: one accepted clean attempt on the current head
 * whose digest equals the head's current digest, whose coverage still holds
 * with the waiver it referenced, and which passes the gate again now, plus
 * the existing fresh-evidence rules, which the ledger never replaces.
 */
export const reviewApproval = (
  input: Omit<AcceptanceInput, "attempt" | "waiverId"> & {
    freshEvidence: FreshReviewEvidence;
  }
): ApprovalDecision => {
  const reviewed = reviewedAttempt(input);
  const reasons = reviewed.reason ? [reviewed.reason] : [];
  if (!input.freshEvidence.checks) {
    reasons.push("checks-not-fresh");
  }
  if (!input.freshEvidence.discussions) {
    reasons.push("discussions-unresolved");
  }
  if (!input.freshEvidence.providerApproval) {
    reasons.push("provider-approval-missing");
  }
  return {
    approved: reasons.length === 0,
    attemptId: reviewed.attemptId,
    reasons,
  };
};

// ---------------------------------------------------------------------------
// Escalation and reviewer resolution before dispatch

type GradedAttempt = Pick<ReviewAttempt, "severities" | "verdict">;

/**
 * Whether an attempt's findings escalate later reviews: any finding under
 * `escalateOn: "any"`; otherwise a blocking or should-fix one, or findings
 * the reviewer did not grade, which keeps ungraded ledgers escalating as
 * they did before severities existed.
 */
export const escalatingAttempt = (
  attempt: GradedAttempt,
  escalateOn: ReviewEscalationTrigger
): boolean =>
  attempt.verdict === "findings" &&
  (escalateOn === "any" ||
    attempt.severities === undefined ||
    attempt.severities.blocking + attempt.severities.shouldFix > 0);

/**
 * Escalation as a floor: after any attempt on the proposal reported
 * escalating findings (accepted or not), later attempts run at the higher of
 * the role's effort and `escalateOnFindings`. It never lowers an effort and
 * never reaches `max` by itself; a request `max` is the agent's own choice.
 */
export const escalatedEffort = (
  roleEffort: AuthoringEffort,
  escalateOnFindings: "high" | "xhigh" | null,
  attempts: readonly GradedAttempt[],
  escalateOn: ReviewEscalationTrigger = "blocking-or-should-fix"
): { effort: AuthoringEffort; effortSource: "configured" | "escalation" } => {
  if (
    !(
      escalateOnFindings &&
      attempts.some((attempt) => escalatingAttempt(attempt, escalateOn))
    )
  ) {
    return { effort: roleEffort, effortSource: "configured" };
  }
  const effort = higherEffort(roleEffort, escalateOnFindings);
  return {
    effort,
    effortSource: effort === roleEffort ? "configured" : "escalation",
  };
};

/**
 * A review that carries evidence, and so is a round: findings, accepted or
 * not, or an accepted clean result. A failed review and a clean review the
 * gate rejected carry none.
 */
const isReviewRound = (
  attempt: Pick<ReviewAttempt, "accepted" | "verdict">
): boolean =>
  attempt.verdict === "findings" ||
  (attempt.verdict === "clean" && attempt.accepted);

/** The proposal's latest round, which a round-cap decision answers. */
export const latestReviewRound = <
  T extends Pick<ReviewAttempt, "accepted" | "verdict">,
>(
  attempts: readonly T[]
): T | null => attempts.filter(isReviewRound).at(-1) ?? null;

/** What a reached round cap asks for under the round-cap setting. */
export interface CapStep {
  decider: ResolvedCapDecider | null;
  // The decision recorded for the proposal's latest round, when it passes
  // the gate record-decision applies; only this one is carried out.
  decision: CapDecisionRecord | null;
  // Why no decision can be made or trusted here; then the user is asked.
  problem: string | null;
  // The decision recorded for the latest round that the gate rejects now,
  // kept as history, with the step that replaces it.
  rejected: { decisionId: string; next: string; reason: string } | null;
  setting: CapDecisionSetting;
  // Why the latest round, which has no decision, cannot be decided yet,
  // with the step that comes first.
  waiting: string | null;
}

const ASK_AT_CAP =
  "ask the user whether to ship with the open findings filed as issues, change the design, or keep reviewing";

const OUTCOME_STEPS: Record<Exclude<CapDecisionOutcome, "ask-user">, string> = {
  fix: "fix the open findings and review again",
  redesign: "change the design as decided and review again",
  "ship-with-issues":
    "file the open findings as issues, under the authority the run already has to open proposals on this provider (otherwise list them in the report), tell the reviewer they are deferred, and review again, since approval still needs a clean review",
};

const deciderModel = (decider: ResolvedCapDecider): string => {
  if (decider.model === FAST_CAPABLE) {
    return "its fastest model that is still strong at reasoning";
  }
  return decider.model === MOST_CAPABLE
    ? "its most capable model"
    : decider.model;
};

/**
 * The round-cap step: ask the user under `ask`, or when a `decide` cannot
 * be carried out; otherwise carry out the recorded decision, or start the
 * decider that makes it. A decision never grants authority or skips a
 * review.
 */
const capMessage = (counted: string, cap: CapStep | undefined): string => {
  if (!cap || cap.setting === "ask") {
    return `${counted}: stop and ${ASK_AT_CAP}.`;
  }
  if (cap.problem) {
    return `${counted}. The round-cap decision is decide, but ${cap.problem}: stop and ${ASK_AT_CAP}.`;
  }
  if (cap.rejected) {
    return `${counted}. ${cap.rejected.next}`;
  }
  if (cap.waiting) {
    return `${counted}. The round-cap decision is decide, but the latest round cannot be decided yet: ${cap.waiting}`;
  }
  const { decision } = cap;
  if (decision) {
    const by = `by ${decision.decider.agent ?? "an unreported model"} in ${decision.decider.harness ?? "an unreported harness"}`;
    return decision.outcome === "ask-user"
      ? `${counted}. Decision ${decision.decisionId} for this round (${decision.clause}, ${by}) is to ${ASK_AT_CAP}.`
      : `${counted}. Decision ${decision.decisionId} for this round (${decision.clause}, ${by}): ${OUTCOME_STEPS[decision.outcome]}. Carry it out in this turn and tell the user why, with a one-line override; the next round past the cap needs a fresh decision.`;
  }
  const decider = cap.decider as ResolvedCapDecider;
  return `${counted}. The round-cap decision is decide: start a fresh agent instance in ${decider.harness} running ${deciderModel(decider)} at ${decider.effort} effort, one that wrote none of this proposal's commits and is not this run's controller. Brief it with the change's goal (the user's request and the proposal's purpose), the open findings with their severities, a summary of the diff, the repository's threat model when it has one, and the rubric in references/review-and-merge.md ("Review rounds"). Record its answer with \`proposal record-decision\`, naming the model ID it ran, carry it out in this turn, and tell the user why, with a one-line override. It grants no push, merge, deploy, migration, or install authority and never skips a review.`;
};

/**
 * The loop since the proposal's last accepted clean review, over its rounds
 * in the order the ledger recorded them, which appends each attempt; a
 * timestamp is never used to reorder them. A round is a review that carries
 * evidence: findings, whether or not the gate accepted the attempt, or an
 * accepted clean result, which ends the loop. A failed review and a clean
 * review the gate rejected (a self-review, a stale head) carry none, so they
 * are no round at all and change no count. A round whose findings do not
 * escalate (nits only) ends a run of escalating rounds.
 */
export const reviewLoopStatus = (
  attempts: readonly (GradedAttempt & Pick<ReviewAttempt, "accepted">)[],
  loop: ResolvedReviewLoop,
  cap?: CapStep
): ReviewLoopStatus => {
  const rounds = attempts.filter(isReviewRound);
  let lastClean = -1;
  for (const [index, attempt] of rounds.entries()) {
    if (attempt.verdict === "clean") {
      lastClean = index;
    }
  }
  const open = rounds.slice(lastClean + 1);
  let consecutive = 0;
  for (const attempt of [...open].reverse()) {
    if (!escalatingAttempt(attempt, loop.escalateOn)) {
      break;
    }
    consecutive += 1;
  }
  const firstEscalation = open.findIndex((attempt) =>
    escalatingAttempt(attempt, loop.escalateOn)
  );
  const sinceEscalation =
    firstEscalation === -1 ? 0 : open.length - firstEscalation - 1;
  let convergenceCheck: ReviewLoopStatus["convergenceCheck"] = "off";
  if (loop.convergenceRounds !== null) {
    convergenceCheck =
      consecutive >= loop.convergenceRounds ? "due" : "not-due";
  }
  let roundCap: ReviewLoopStatus["roundCap"] = "off";
  if (loop.roundCap !== null) {
    roundCap = sinceEscalation >= loop.roundCap ? "reached" : "not-reached";
  }
  const kind =
    loop.escalateOn === "any" ? "findings" : "blocking or should-fix findings";
  const messages: string[] = [];
  if (roundCap === "reached") {
    messages.push(
      capMessage(
        `${sinceEscalation} review round(s) ran after the first ${kind} without a clean result`,
        cap
      )
    );
  }
  if (convergenceCheck === "due") {
    messages.push(
      `${consecutive} review rounds in a row reported ${kind}: if they sit in the same area, stop patching, say whether the approach itself is the problem, and propose an alternative before the next fix.`
    );
  }
  return {
    consecutiveEscalatingRounds: consecutive,
    convergenceCheck,
    message: messages.length > 0 ? messages.join(" ") : null,
    roundCap,
    roundsSinceEscalation: sinceEscalation,
  };
};

/**
 * The next step for a reason that means identity evidence is missing, so a
 * refusal never only names a code. One reason has several causes (an
 * unknown harness or session, no reported model, a name that is not a model
 * ID), so each hint states what is needed and when each recovery applies
 * rather than guessing the cause. Before a proposal is named, the
 * provisional author is the configured `proposals` target, which only
 * `setup --authoring` changes; a verified author is a recorded attestation.
 * Null for every other reason.
 */
export const identityReasonHint = (
  reason: string | null,
  mode: ReviewerResolution["mode"] = "verified"
): string | null => {
  switch (reason) {
    case "author-identity-missing":
      return mode === "provisional"
        ? `The configured \`proposals\` target lacks a harness or model, or, in the reviewer's harness, a model ID. ${MODEL_ID_REQUIRED} Record it with \`simple-changes setup --authoring\`.`
        : "An author of this head lacks identity evidence adversarial review needs: a reported harness and model, and, in the reviewer's harness, a model ID such as `model-5-5`. An author whose attestation recorded its session, harness and agent id completes it from that session with `simple-changes author attest --commit <sha> --agent-id <id> --agent <model ID> [--instance <instance>] --complete-identity`, passing `--instance` whenever the earlier record has one. A record without a session, harness or agent id cannot be completed; ask the owner how to proceed.";
    case "reviewer-identity-missing":
      return "The reviewer's receipt lacks identity evidence adversarial review needs: a harness and a reported model, and, in an author's harness, a model ID such as `model-5-5`, not a display name or an effort label. Review again with a receipt that records them.";
    case "reviewer-model-id-missing":
      return `The configured reviewer model is not a model ID. ${MODEL_ID_REQUIRED} Record it with \`simple-changes setup --authoring\`.`;
    default:
      return null;
  }
};

export interface ReviewerTarget {
  agent: string | null;
  harness: string | null;
}

/**
 * Diversity between a reviewer target and one author, before dispatch. A
 * provisional author is a configured plan; any other author is a reported
 * identity, where the sentinel or a blank name is missing evidence.
 */
export const targetDistinctness = (
  target: { harness: string; model: string },
  author: ReviewerTarget,
  provisional: boolean
):
  | "distinct"
  | "same"
  | "unknown-author"
  | "unknown-model"
  | "unknown-target" => {
  // A provisional author is the configured `proposals` target, a plan that
  // may name the sentinel; a verified author is a reported runtime identity,
  // where the sentinel or a blank name is missing evidence.
  const authorModel = provisional ? author.agent : reportedModel(author.agent);
  const authorHarness = reportedHarness(author.harness);
  if (!(authorHarness && authorModel)) {
    return "unknown-author";
  }
  if (target.harness !== authorHarness) {
    return "distinct";
  }
  const targetSentinel = target.model === MOST_CAPABLE;
  const authorSentinel = authorModel === MOST_CAPABLE;
  if (targetSentinel || authorSentinel) {
    // Two `most-capable` targets in one harness resolve to the same model.
    return provisional && targetSentinel && authorSentinel
      ? "same"
      : "unknown-model";
  }
  // In one harness only model IDs can tell the two apart.
  const targetId = canonicalModelId(target.model);
  if (targetId === null) {
    return "unknown-target";
  }
  const authorId = canonicalModelId(authorModel);
  if (authorId === null) {
    return "unknown-author";
  }
  return targetId === authorId ? "same" : "distinct";
};

const adversarialOutcome = (
  target: { harness: string; model: string },
  authors: ReviewerTarget[],
  provisional: boolean
): Pick<ReviewerResolution, "reason" | "status"> => {
  const verdicts = authors.map((author) =>
    targetDistinctness(target, author, provisional)
  );
  if (verdicts.includes("same")) {
    return { reason: "reviewer-not-distinct", status: "blocked" };
  }
  if (verdicts.includes("unknown-author")) {
    return { reason: "author-identity-missing", status: "unresolved" };
  }
  if (verdicts.includes("unknown-target")) {
    return { reason: "reviewer-model-id-missing", status: "unresolved" };
  }
  if (verdicts.includes("unknown-model")) {
    return { reason: "most-capable-unresolved", status: "unresolved" };
  }
  return { reason: null, status: "resolved" };
};

const resolveCommit = (cwd: string, value: string, option: string): string => {
  const candidate = value.trim().toLowerCase();
  if (!REVISION_INPUT_PATTERN.test(candidate)) {
    throw new SimpleChangesError(
      `${option} must be a commit SHA (7 to 64 hexadecimal characters).`,
      EXIT_CODES.usage
    );
  }
  const result = runGit(
    cwd,
    ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
    true
  );
  const sha = result.stdout.trim();
  if (result.exitCode !== 0 || !isCommitSha(sha)) {
    throw new SimpleChangesError(
      `${option} ${value} is not a commit object in this repository.`,
      EXIT_CODES.validation,
      { guard: "commit-not-found" }
    );
  }
  return sha;
};

const SHORT_PROPOSAL = /^([!#]?)([0-9]+)$/u;

// A numeric iid cannot identify a provider/project. Never silently rebind
// historical records or guess a remote in a fork with multiple upstreams.
export const requireProposalId = (value: string, cwd: string): string => {
  const short = SHORT_PROPOSAL.exec(value);
  if (short && (short[1] || runGit(cwd, ["remote"]).stdout.trim())) {
    throw new SimpleChangesError(
      `--proposal must be the provider's stable proposal id, not ${value}. Use the full id, for example gitlab:group/repo!${short[2]} or github:owner/repo#${short[2]}, for every ledger command.`,
      EXIT_CODES.usage
    );
  }
  if (!isProposalId(value)) {
    throw new SimpleChangesError(
      "--proposal must be the provider's stable proposal id (letters, digits, and . _ : / # ! @ + -, at most 200 characters).",
      EXIT_CODES.usage
    );
  }
  return value;
};

const verifiedEvidence = (
  repositoryRoot: string,
  proposalId: string,
  headInput: string,
  adversarial: boolean,
  repairRequired: boolean
): {
  attempts: ReviewAttempt[];
  authors: Attestation[];
  commonGitDirectory: string;
  decisions: CapDecisionsState;
  evidence: ReviewerProposalEvidence;
  failure: ReviewerReason | null;
  ledger: ReviewLedger | null;
} => {
  const head = resolveCommit(repositoryRoot, headInput, "--head");
  const { commonGitDirectory } = locateRepository(repositoryRoot).repository;
  const state = readReviewLedger(commonGitDirectory);
  const evidence: ReviewerProposalEvidence = {
    authorsDigest: null,
    coverageWaiverId: null,
    fullyCovered: false,
    gaps: {},
    head,
    proposalId,
    reviewedAttemptId: null,
    unattributed: [],
  };
  if (state.reason) {
    return {
      attempts: [],
      authors: [],
      commonGitDirectory,
      decisions: { decisions: {}, errors: [] },
      evidence,
      failure: state.reason,
      ledger: null,
    };
  }
  const proposal = ownValue(state.ledger.proposals, proposalId);
  const record = proposal ? ownValue(proposal.heads, head) : undefined;
  const attempts = proposal?.attempts ?? [];
  const decisions = readCapDecisions(state.ledger);
  if (!record) {
    return {
      attempts,
      authors: [],
      commonGitDirectory,
      decisions,
      evidence,
      failure: "authors-not-recorded",
      ledger: state.ledger,
    };
  }
  const coverage = headCoverage(state.ledger, record.commits);
  const decision = coverageDecision(record, coverage);
  const historical = strictReviewCoverage(
    { currentHead: head, ledger: state.ledger, proposalId, repositoryRoot },
    record,
    decision
  );
  if (historical?.ok && historical.audit) {
    evidence.historicalCoverage = historical.audit;
  }
  evidence.authorsDigest = coverage.authorsDigest;
  evidence.coverageWaiverId = decision.waiver?.waiverId ?? null;
  evidence.fullyCovered = coverage.fullyCovered;
  evidence.gaps = coverage.gaps;
  evidence.unattributed = coverage.unattributed;
  evidence.reviewedAttemptId = reviewedAttempt({
    adversarial,
    currentHead: head,
    ledger: state.ledger,
    proposalId,
    repairRequired,
    repositoryRoot,
  }).attemptId;
  const standardFailure = decision.covered ? null : "coverage-incomplete";
  return {
    attempts,
    authors: uniqueAuthors(coverage),
    commonGitDirectory,
    decisions,
    evidence,
    failure: historical && !historical.ok ? historical.reason : standardFailure,
    ledger: state.ledger,
  };
};

// The cap step for a proposal at `head`: the decision recorded for its
// latest round when the shared gate passes it, else why it is rejected and
// what replaces it, why the round cannot be decided yet, or why a `decide`
// cannot be carried out.
// Why a `decide` setting cannot be carried out at all, or null.
const capSettingProblem = (
  cap: ResolvedCapDecision,
  decisions: CapDecisionsState
): string | null => {
  if (cap.problems.length > 0) {
    return `its settings cannot be read (${cap.problems.join("; ")})`;
  }
  if (decisions.errors.length > 0) {
    return `the recorded decisions cannot be read (${decisions.errors.join("; ")}); ask the owner to repair the ledger`;
  }
  return cap.decider?.status === "unresolved"
    ? "no decider agent can be resolved; record capDecider with setup --authoring"
    : null;
};

const capStepFor = (
  authoring: RepositoryAuthoring,
  target: { head: string; proposalId: string },
  verified: ReturnType<typeof verifiedEvidence>
): {
  current: ReviewerResolution["currentCapDecision"];
  decisions: CapDecisionRecord[];
  step: CapStep;
} => {
  const cap = authoring.capDecision;
  const decisions =
    ownValue(verified.decisions.decisions, target.proposalId) ?? ([] as const);
  const step: CapStep = {
    decider: cap.decider,
    decision: null,
    problem:
      cap.setting === "decide"
        ? capSettingProblem(cap, verified.decisions)
        : null,
    rejected: null,
    setting: cap.setting,
    waiting: null,
  };
  let current: ReviewerResolution["currentCapDecision"] = null;
  if (cap.setting === "decide" && step.problem === null && verified.ledger) {
    const round = latestReviewRound(verified.attempts);
    const recorded =
      decisions.find(
        (entry) => round !== null && entry.roundAttemptId === round.attemptId
      ) ?? null;
    const failure = capDecisionValidity(verified.ledger, {
      authoring,
      candidate: recorded ? { decision: recorded, kind: "recorded" } : null,
      commonGitDirectory: verified.commonGitDirectory,
      decisions,
      head: target.head,
      proposalId: target.proposalId,
    });
    if (recorded) {
      current = {
        decisionId: recorded.decisionId,
        reason: failure?.reason ?? null,
        valid: failure === null,
      };
    }
    if (recorded && failure === null) {
      step.decision = recorded;
    } else if (recorded && failure) {
      step.rejected = {
        decisionId: recorded.decisionId,
        next: rejectedDecisionNext(recorded.decisionId, failure),
        reason: failure.reason,
      };
    } else if (failure) {
      step.waiting = failure.reason;
    }
  }
  return { current, decisions: [...decisions], step };
};

/**
 * Resolves the `review` role before dispatch. Without a proposal it is a
 * provisional plan against the configured `proposals` target, never an
 * acceptance input. With `proposalId` and `head` it is verified against that
 * head's effective authors, resolved recursively at this moment, and
 * applies the coverage condition. Under `adversarial: false` no identity is
 * compared; independence is then enforced only after return.
 */
export const resolveReviewer = (input: {
  authoring: RepositoryAuthoring;
  head?: string;
  proposalId?: string;
  repositoryRoot: string;
}): ReviewerResolution => {
  if ((input.proposalId === undefined) !== (input.head === undefined)) {
    throw new SimpleChangesError(
      "--proposal and --head must be given together.",
      EXIT_CODES.usage
    );
  }
  // Every input is validated before any status is returned, so a caller
  // that changes state after resolving (a handoff releasing its claim)
  // never does so on a usage error.
  const target =
    input.proposalId === undefined || input.head === undefined
      ? null
      : {
          head: resolveCommit(input.repositoryRoot, input.head, "--head"),
          proposalId: requireProposalId(input.proposalId, input.repositoryRoot),
        };
  const { review } = input.authoring.effective;
  const mode = target === null ? "provisional" : "verified";
  const resolution: ReviewerResolution = {
    adversarial: review.adversarial,
    capDecider: input.authoring.capDecision.decider,
    capDecision: input.authoring.capDecision.setting,
    capDecisions: [],
    currentCapDecision: null,
    effort: null,
    effortSource: null,
    harness: null,
    loop: null,
    mode,
    model: null,
    proposal: null,
    reason: null,
    status: "resolved",
  };
  if (input.authoring.repairRequired) {
    return { ...resolution, reason: "authoring-repair", status: "unresolved" };
  }
  let verified: ReturnType<typeof verifiedEvidence> | null = null;
  if (target) {
    verified = verifiedEvidence(
      input.repositoryRoot,
      target.proposalId,
      target.head,
      review.adversarial,
      input.authoring.repairRequired
    );
    resolution.proposal = verified.evidence;
  }
  const effort = escalatedEffort(
    review.effort,
    review.escalateOnFindings,
    verified?.attempts ?? [],
    review.reviewLoop.escalateOn
  );
  if (verified && target) {
    const cap = capStepFor(input.authoring, target, verified);
    resolution.capDecisions = cap.decisions;
    resolution.currentCapDecision = cap.current;
    resolution.loop = reviewLoopStatus(
      verified.attempts,
      review.reviewLoop,
      cap.step
    );
  }
  resolution.effort = effort.effort;
  resolution.effortSource = effort.effortSource;
  resolution.model = review.model;
  // Failed detection is a status, never a harness string: a concrete harness
  // id may itself be spelled "unknown".
  if (review.status === "unresolved") {
    return {
      ...resolution,
      reason: "running-harness-unknown",
      status: "unresolved",
    };
  }
  resolution.harness = review.harness;
  if (review.status === "no-delegation") {
    return review.adversarial
      ? { ...resolution, reason: "reviewer-not-distinct", status: "blocked" }
      : { ...resolution, reason: "no-delegation", status: "unresolved" };
  }
  if (verified?.failure) {
    return { ...resolution, reason: verified.failure, status: "unresolved" };
  }
  if (!review.adversarial) {
    return resolution;
  }
  let authors: ReviewerTarget[];
  if (verified) {
    ({ authors } = verified);
  } else {
    const { proposals } = input.authoring.effective;
    if (proposals.status === "unresolved") {
      return {
        ...resolution,
        reason: "running-harness-unknown",
        status: "unresolved",
      };
    }
    authors = [{ agent: proposals.model, harness: proposals.harness }];
  }
  if (authors.length === 0) {
    return {
      ...resolution,
      reason: "no-effective-authors",
      status: "unresolved",
    };
  }
  return {
    ...resolution,
    ...adversarialOutcome(
      { harness: review.harness, model: review.model },
      authors,
      verified === null
    ),
  };
};

// ---------------------------------------------------------------------------
// Identity of the executing session

export interface ExecutingIdentityInput {
  /** The model name and version the executing harness reports. */
  agent?: string;
  environment?: Environment;
  /**
   * The harness this agent runs in. With one harness session in the
   * environment it must name that harness; with more than one, as when one
   * harness starts another and the child inherits the parent's variable, it
   * says which one is this agent's, and the command refuses without it.
   */
  harness?: string;
  /**
   * `--identity-receipt`: what the executing harness reports about itself.
   * Its session must be the one the environment reports for its harness,
   * and `--harness`, `--agent`, and `--instance` must agree with it.
   */
  identityReceipt?: IdentityReceipt;
  /** The runtime agent instance id the executing harness reports. */
  instance?: string;
  /** `--agent-id`; falls back to `AGENT_ID`. Never compared. */
  logicalId?: string;
  /** Refused unless it equals the executing session id. */
  session?: string;
}

interface ExecutingIdentity {
  identity: RuntimeIdentity;
  logicalId: string | null;
}

const optionalValue = (
  value: string | undefined,
  valid: (candidate: unknown) => boolean,
  option: string
): string | null => {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  if (!valid(trimmed)) {
    throw new SimpleChangesError(`${option} is not valid.`, EXIT_CODES.usage);
  }
  return trimmed;
};

// The session this agent runs in. An identity receipt names it, checked
// against the environment; otherwise the environment's one session decides,
// or, when it names more than one, the `--harness` the agent passed.
const executingSession = (
  input: ExecutingIdentityInput,
  environment: Environment,
  command: string
): LoopControllerSession | null => {
  const requested = input.harness === undefined ? null : input.harness.trim();
  if (input.identityReceipt) {
    return receiptSession(input.identityReceipt, environment, {
      agent: input.agent ?? null,
      harness: requested,
      instance: input.instance ?? null,
      session: input.session ?? null,
    });
  }
  const resolution = resolveHarnessSession(environment, requested);
  if (resolution.status === "ambiguous") {
    throw new SimpleChangesError(
      ambiguousSessionMessage(resolution.present, command),
      EXIT_CODES.usage
    );
  }
  if (resolution.status === "mismatch") {
    throw new SimpleChangesError(
      mismatchedSessionMessage(requested ?? "", resolution.present),
      EXIT_CODES.unsafe,
      { guard: "session-mismatch" }
    );
  }
  return resolution.session;
};

// The reported model and instance: an identity receipt's, which the session
// check already found `--agent` and `--instance` agree with, or else the
// arguments alone.
const executingAgent = (input: ExecutingIdentityInput): string | null => {
  const named = optionalValue(input.agent, isModelName, "--agent");
  return input.identityReceipt ? input.identityReceipt.model : named;
};

const executingInstance = (input: ExecutingIdentityInput): string | null => {
  const named = optionalValue(input.instance, isToken, "--instance");
  return input.identityReceipt?.instance ?? named;
};

/**
 * Session and harness come only from the executing process's environment
 * through the session adapter; an argument that disagrees is refused, so an
 * agent can attest only as the session it runs in. When the environment
 * names sessions of more than one harness, `--harness` or an identity
 * receipt picks this agent's own, and without one the command refuses
 * rather than recording a parent harness's session. Instance and agent are
 * what the harness reported to the agent, recorded `null` when absent.
 */
export const executingIdentity = (
  input: ExecutingIdentityInput,
  command: string
): ExecutingIdentity => {
  const environment = input.environment ?? process.env;
  const session = executingSession(input, environment, command);
  const sessionId = session?.sessionId ?? null;
  const harness = session?.harness ?? null;
  if (input.session !== undefined && input.session.trim() !== sessionId) {
    throw new SimpleChangesError(
      `--session ${input.session} disagrees with the executing session (${sessionId ?? "none reported"}); the session is read from the executing process only.`,
      EXIT_CODES.unsafe,
      { guard: "session-mismatch" }
    );
  }
  const logical = (input.logicalId ?? environment.AGENT_ID)?.trim() || null;
  if (logical !== null && !isLogicalId(logical)) {
    throw new SimpleChangesError(
      "The agent id must be at most 128 characters without control characters.",
      EXIT_CODES.usage
    );
  }
  return {
    identity: {
      agent: executingAgent(input),
      harness,
      instance: executingInstance(input),
      session: sessionId,
    },
    logicalId: logical,
  };
};

// ---------------------------------------------------------------------------
// author attest

export interface AuthorAttestInput extends ExecutingIdentityInput {
  /** Internal: recheck the live bound claim used to create this commit. */
  authorCommitClaimId?: string;
  commits: readonly string[];
  /**
   * `--complete-identity`: the executing agent states that earlier
   * attestations on each commit from its own session, harness and agent id
   * were its own, and completes them with what it reports now.
   */
  completeIdentity?: boolean;
  contribution?: "implementation";
  /** `--wait-lock`: wait this long for a busy loop lock instead of failing. */
  lockWait?: LoopLockWait;
  replays?: readonly string[];
  repositoryPath: string;
  /** A controller replay: the released or handed-off delegated worktree. */
  worktreePath?: string;
}

export interface AuthorCommitInput extends ExecutingIdentityInput {
  lockWait?: LoopLockWait;
  message: string;
  repositoryPath: string;
}

export interface AuthorCommitResult {
  attestation: AuthorAttestResult;
  commit: string;
}

const AUTHOR_COMMIT_GIT_TIMEOUT_MS = 120_000;

const REPLAY_IN_PROGRESS = [
  "BISECT_LOG",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "SQUASH_MSG",
  "rebase-apply",
  "rebase-merge",
  "sequencer",
] as const;

const hasOperationState = (gitDirectory: string): boolean =>
  REPLAY_IN_PROGRESS.some((name) => {
    try {
      lstatSync(join(gitDirectory, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw error;
    }
  });

const commitRefusal = (message: string): SimpleChangesError =>
  new SimpleChangesError(message, EXIT_CODES.unsafe, {
    guard: "author-commit-unsafe",
  });

const requireAuthorCommitClaim = (
  inventory: RepositoryInventory,
  coordination: WorktreeCoordinationDocument,
  logicalId: string,
  session: string | null
): WorktreeClaim => {
  const { currentCheckout, branch } = inventory.repository;
  const live = coordination.claims.find(
    (claim) => claim.path === currentCheckout && claim.state === "active"
  );
  // A registration and an unbound legacy claim provide no positive evidence
  // about the executing session. Leave ordinary attest and recovery unchanged.
  if (
    !(live && session) ||
    live.owner.agentId !== logicalId ||
    live.branch !== branch ||
    !claimBelongsToSession(coordination, live, session)
  ) {
    throw commitRefusal(
      "author commit requires this feature worktree's active claim bound to the executing session; claim it in your own session before committing."
    );
  }
  return live;
};

// Attribution eligibility is not authority to change a checkout. A local
// author commit is distinct from integration dispatch, but it must respect
// an existing loop's registered checkout and concurrent-author policy.
const assertAuthorCommitLease = (
  inventory: RepositoryInventory,
  lease: LoopLease | null,
  claim: WorktreeClaim
): void => {
  if (!lease) {
    return;
  }
  assertControllerActive(lease);
  const registration = lease.worktrees.find(
    (worktree) => worktree.path === inventory.repository.currentCheckout
  );
  if (
    !registration ||
    registration.agentId !== claim.owner.agentId ||
    registration.branch !== claim.branch
  ) {
    throw commitRefusal(
      "The active loop has not authorized this checkout and author to commit."
    );
  }
  if (
    registration.role === "concurrent-author" &&
    lease.concurrentWork === "allow-claimed" &&
    registration.claimId === claim.claimId
  ) {
    return;
  }
  if (
    !registration.mutationAllowed ||
    (registration.role !== "author" && registration.role !== "controller")
  ) {
    throw commitRefusal(
      "The active loop has not authorized this checkout and author to commit."
    );
  }
  assertShipmentScopeRecorded(lease);
};

const createAuthorCommit = (
  cwd: string,
  logicalId: string,
  session: string,
  message: string
): { claimId: string; commit: string; verified: boolean } => {
  const inventory = captureInventory(cwd);
  const { branch, gitDirectory, headSha } = inventory.repository;
  const coordination = readCoordinationDocumentFromCommonDirectory(
    inventory.repository.commonGitDirectory
  );
  const claim = requireAuthorCommitClaim(
    inventory,
    coordination,
    logicalId,
    session
  );
  assertAuthorCommitLease(
    inventory,
    readLeaseFromCommonDirectory(inventory.repository.commonGitDirectory),
    claim
  );
  const { claimId } = claim;
  const target = inventory.targetRef;
  if (
    !(branch && headSha) ||
    target === branch ||
    target === `refs/heads/${branch}` ||
    target === `${inventory.repository.targetRemote}/${branch}` ||
    target === `refs/remotes/${inventory.repository.targetRemote}/${branch}` ||
    hasOperationState(gitDirectory)
  ) {
    throw commitRefusal(
      "Use author commit on an attached feature branch with no Git operation in progress; record rewrites separately with author attest --replays."
    );
  }
  const stagedTree = runGit(cwd, ["write-tree"]).stdout.trim();
  // Deliberately allow no git arguments beyond the message. This commits
  // the index only, leaves hooks/signing enabled, and cannot amend or stage.
  const result = withGitDeadline(AUTHOR_COMMIT_GIT_TIMEOUT_MS, () =>
    runGit(cwd, ["commit", "-m", message], true)
  );
  let commit: string;
  try {
    commit = runGit(cwd, [
      "rev-parse",
      "--verify",
      "HEAD^{commit}",
    ]).stdout.trim();
    if (!isCommitSha(commit)) {
      throw new Error("Git did not report an exact commit");
    }
  } catch (error) {
    throw SimpleChangesError.withCause(
      "The commit was dispatched, but its resulting HEAD could not be verified. No attestation was written. Inspect your worktree and do not commit again until you know whether Git already created the commit.",
      EXIT_CODES.unsafe,
      error,
      { guard: "author-commit-unattested" }
    );
  }
  if (result.exitCode !== 0) {
    const detail = redactSecrets(result.stderr.trim() || result.stdout.trim());
    throw new SimpleChangesError(
      commit === headSha
        ? `git commit failed or stopped before updating HEAD${detail ? `: ${detail}` : ""}.`
        : `Git did not report success but HEAD moved to ${commit}. No attestation was written; inspect the preserved work before retrying.`,
      EXIT_CODES.inventory,
      {
        guard:
          commit === headSha
            ? "git-command-failed"
            : "author-commit-unattested",
      }
    );
  }
  try {
    const ref = runGit(cwd, ["symbolic-ref", "--quiet", "HEAD"], true);
    const committedTree = runGit(cwd, [
      "rev-parse",
      `${commit}^{tree}`,
    ]).stdout.trim();
    const parents = commitParents(cwd, commit);
    return {
      claimId,
      commit,
      verified:
        isCommitSha(commit) &&
        commit !== headSha &&
        ref.stdout.trim() === `refs/heads/${branch}` &&
        parents.length === 1 &&
        parents[0] === headSha &&
        committedTree === stagedTree,
    };
  } catch (error) {
    throw SimpleChangesError.withCause(
      `HEAD was ${commit} after the commit, but verification could not finish. No attestation was written. Inspect the preserved commit and retry attestation only after verifying its ownership and contents.`,
      EXIT_CODES.unsafe,
      error,
      { guard: "author-commit-unattested" }
    );
  }
};

/**
 * Keep the commit if recording fails. The command is deliberately not
 * replay/amend automation and never guesses a different author's identity.
 */
export const commitAndAttest = (
  input: AuthorCommitInput
): AuthorCommitResult => {
  if (!input.message.trim()) {
    throw new SimpleChangesError(
      "author commit needs a commit message.",
      EXIT_CODES.usage
    );
  }
  const { identity, logicalId } = executingIdentity(input, "author commit");
  const modelId = canonicalModelId(identity.agent);
  if (
    !(logicalId && identity.harness && identity.session && modelId) ||
    isSessionHarness(modelId)
  ) {
    throw commitRefusal(
      "author commit needs the actual executing harness session, author id and reported model ID. Use --identity-receipt or the harness-reported --agent."
    );
  }
  const cwd = input.repositoryPath;
  const { commonGitDirectory } = locateRepository(cwd).repository;
  const { claimId, commit, verified } = withLedgerTransaction(
    commonGitDirectory,
    "author commit",
    () =>
      createAuthorCommit(
        cwd,
        logicalId,
        `${identity.harness}:${identity.session}`,
        input.message
      ),
    input.lockWait,
    true
  );
  // Do not enter author attest while the commit-step lock is held.
  if (!verified) {
    throw new SimpleChangesError(
      `HEAD is now ${commit}, but it did not match the staged tree, branch and parent. No attestation was recorded. Inspect the preserved commit before attributing it or handing it off.`,
      EXIT_CODES.unsafe,
      { guard: "author-commit-unattested" }
    );
  }
  try {
    return {
      attestation: attestCommits({
        ...input,
        authorCommitClaimId: claimId,
        commits: [commit],
      }),
      commit,
    };
  } catch (error) {
    throw SimpleChangesError.withCause(
      `Commit ${commit} was kept, but attribution was not confirmed. Do not commit again. In this same author session, restore ledger access and retry author attest --commit ${commit} with the same author id and identity options before handing off. ${(error as Error).message}`,
      EXIT_CODES.unsafe,
      error,
      { guard: "author-commit-unattested" }
    );
  }
};

export interface ReplayCheck {
  detail: string;
  orderedSources: string[];
  verification: "verified" | "inconclusive";
}

export interface AuthorAttestResult {
  attestations: Array<{
    commit: string;
    status: "recorded" | "unchanged" | "not-attested";
  }>;
  /** Per commit, with `--complete-identity` only: the records completed. */
  completion: Array<{
    commit: string;
    completes: AttestedIdentity[];
    status: "recorded" | "unchanged";
  }> | null;
  eligibility: {
    basis: "claim" | "registration" | "controller-replay";
    worktree: string;
  };
  identity: RuntimeIdentity & { logicalId: string };
  ledgerPath: string;
  replay: {
    destination: string;
    detail: string;
    inheritedGaps: CommitGaps;
    ownGaps: ReplayRecord["ownGaps"];
    sources: string[];
    status: "recorded" | "unchanged" | "superseded";
    verification: "verified" | "inconclusive";
  } | null;
}

interface EligibleWorktree {
  basis: AuthorAttestResult["eligibility"]["basis"];
  path: string;
  tip: string;
}

const canonicalPath = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

const worktreeTip = (
  inventory: RepositoryInventory,
  path: string,
  recordedBranch: string | null
): string | null => {
  const worktree = inventory.worktrees.find((item) => item.path === path);
  const branch = worktree ? worktree.branch : recordedBranch;
  if (branch) {
    return `refs/heads/${branch}`;
  }
  return worktree?.headSha ?? null;
};

const controllerReplayWorktree = (
  inventory: RepositoryInventory,
  lease: LoopLease | null,
  coordination: WorktreeCoordinationDocument,
  logicalId: string,
  worktreePath: string
): EligibleWorktree => {
  if (
    !(
      lease &&
      lease.ownerAgentId === logicalId &&
      (lease.controller?.status ?? "active") === "active"
    )
  ) {
    throw new SimpleChangesError(
      "--worktree is accepted only from the active loop's own controller, refreshing delegated work it holds the loop for.",
      EXIT_CODES.unsafe,
      { guard: "attest-worktree-not-controller" }
    );
  }
  const path = canonicalPath(worktreePath);
  const registration = lease.worktrees.find((item) => item.path === path);
  if (!registration || registration.role === "controller") {
    throw new SimpleChangesError(
      `${path} is not a delegated worktree registered in run ${lease.runId}.`,
      EXIT_CODES.unsafe,
      { guard: "attest-worktree-unregistered" }
    );
  }
  const claims = coordination.claims.filter((claim) => claim.path === path);
  const live = claims.find((claim) => !ENDED_CLAIM_STATES.has(claim.state));
  if (live) {
    throw new SimpleChangesError(
      `${path} is still claimed by ${live.owner.agentId}; refresh and attest it only after that claim is released or handed off.`,
      EXIT_CODES.unsafe,
      { guard: "attest-worktree-still-claimed" }
    );
  }
  const handedBack = claims.some(
    (claim) =>
      claim.state === "released" &&
      HANDED_BACK_RELEASES.has(claim.releaseReason ?? "")
  );
  // A run-prepared author worktree carries no claim: its agent's return is
  // reported to the controller, not recorded here. That return is the
  // enforcement boundary for a prepared worktree; a claimed one must show a
  // release or handoff.
  if (!(handedBack || registration.role === "author")) {
    throw new SimpleChangesError(
      `${path} has no released or handed-off claim; a controller replay needs one.`,
      EXIT_CODES.unsafe,
      { guard: "attest-worktree-unregistered" }
    );
  }
  const tip = worktreeTip(inventory, path, registration.branch);
  if (!tip) {
    throw new SimpleChangesError(
      `${path} has no branch or commit to check the replay against.`,
      EXIT_CODES.unsafe,
      { guard: "attest-worktree-unregistered" }
    );
  }
  return { basis: "controller-replay", path, tip };
};

// The agent's live claims, split into those this session holds and those
// another session holds: a claim counts only from its own session, so
// another session cannot attest under the claim owner's agent ID.
const claimWorktreesFor = (
  inventory: RepositoryInventory,
  coordination: WorktreeCoordinationDocument,
  logicalId: string,
  session: string | null
): { eligible: EligibleWorktree[]; heldElsewhere: WorktreeClaim[] } => {
  const eligible: EligibleWorktree[] = [];
  const heldElsewhere: WorktreeClaim[] = [];
  for (const claim of coordination.claims) {
    if (
      claim.owner.agentId !== logicalId ||
      ENDED_CLAIM_STATES.has(claim.state)
    ) {
      continue;
    }
    if (claimHeldByAnotherSession(coordination, claim, session)) {
      heldElsewhere.push(claim);
      continue;
    }
    const tip = worktreeTip(inventory, claim.path, claim.branch);
    if (tip) {
      eligible.push({ basis: "claim", path: claim.path, tip });
    }
  }
  return { eligible, heldElsewhere };
};

const authorWorktrees = (
  inventory: RepositoryInventory,
  lease: LoopLease | null,
  coordination: WorktreeCoordinationDocument,
  logicalId: string,
  session: string | null
): EligibleWorktree[] => {
  const { eligible, heldElsewhere } = claimWorktreesFor(
    inventory,
    coordination,
    logicalId,
    session
  );
  for (const registration of lease?.worktrees ?? []) {
    if (
      registration.agentId === logicalId &&
      (registration.role === "author" || registration.role === "controller")
    ) {
      const tip = worktreeTip(
        inventory,
        registration.path,
        registration.branch
      );
      if (tip) {
        eligible.push({ basis: "registration", path: registration.path, tip });
      }
    }
  }
  const [held] = heldElsewhere;
  if (eligible.length === 0 && held) {
    throw new SimpleChangesError(
      `Attest from the session that made the commits. ${claimSessionRefusal(
        held,
        claimTakeoverState(inventory, held),
        session
      )}`,
      EXIT_CODES.unsafe,
      { guard: "attest-session-mismatch" }
    );
  }
  if (eligible.length === 0) {
    throw new SimpleChangesError(
      `Agent ${logicalId} holds no live worktree claim and is not the registered agent of a prepared worktree, so it cannot attest commits. Claim the worktree it works in, or use the agent id prepare-agent registered.`,
      EXIT_CODES.unsafe,
      { guard: "attest-agent-unclaimed" }
    );
  }
  return eligible;
};

const isAncestor = (
  cwd: string,
  ancestor: string,
  descendant: string
): boolean => {
  const result = runGit(
    cwd,
    ["merge-base", "--is-ancestor", ancestor, descendant],
    true
  );
  if (result.exitCode === 0 || result.exitCode === 1) {
    return result.exitCode === 0;
  }
  throw new SimpleChangesError(
    `Could not compare ${ancestor} with ${descendant}: ${result.stderr.trim()}`,
    EXIT_CODES.inventory,
    { guard: "git-command-failed" }
  );
};

/**
 * The commits an attestation may never cover: the run's pinned baseline
 * target and the target as it stands now. No timestamp is consulted.
 */
const baselineRevisions = (
  cwd: string,
  inventory: RepositoryInventory,
  lease: LoopLease | null
): string[] => {
  const revisions = new Set<string>();
  if (lease) {
    revisions.add(lease.targetRevision);
  }
  if (!inventory.targetRef.startsWith("-")) {
    const target = runGit(
      cwd,
      ["rev-parse", "--verify", "--quiet", `${inventory.targetRef}^{commit}`],
      true
    );
    const sha = target.stdout.trim();
    if (target.exitCode === 0 && isCommitSha(sha)) {
      revisions.add(sha);
    }
  }
  return [...revisions];
};

const eligibleWorktreeFor = (
  cwd: string,
  commit: string,
  candidates: readonly EligibleWorktree[],
  baselines: readonly string[]
): EligibleWorktree => {
  const contained = baselines.find((baseline) =>
    isAncestor(cwd, commit, baseline)
  );
  if (contained) {
    throw new SimpleChangesError(
      `${commit} is already contained in the pinned baseline target ${contained}; only new commits can be attested.`,
      EXIT_CODES.unsafe,
      { guard: "attest-commit-in-baseline" }
    );
  }
  const owner = candidates.find((candidate) =>
    isAncestor(cwd, commit, candidate.tip)
  );
  if (!owner) {
    throw new SimpleChangesError(
      `${commit} is not reachable from any worktree this agent may attest for (${candidates.map((candidate) => candidate.path).join(", ")}).`,
      EXIT_CODES.unsafe,
      { guard: "attest-commit-unreachable" }
    );
  }
  return owner;
};

const commitParents = (cwd: string, commit: string): string[] =>
  runGit(cwd, ["rev-list", "--parents", "--max-count=1", commit])
    .stdout.trim()
    .split(" ")
    .slice(1)
    .filter(Boolean);

const firstParentChain = (
  sources: readonly string[],
  parents: ReadonlyMap<string, string[]>
): string[] | null => {
  const members = new Set(sources);
  const roots = sources.filter(
    (source) => !members.has(parents.get(source)?.[0] ?? "")
  );
  const [root] = roots;
  if (roots.length !== 1 || root === undefined) {
    return null;
  }
  const childOf = new Map<string, string>();
  for (const source of sources) {
    const parent = parents.get(source)?.[0];
    if (parent && members.has(parent)) {
      if (childOf.has(parent)) {
        return null;
      }
      childOf.set(parent, source);
    }
  }
  const ordered = [root];
  let next = childOf.get(root);
  while (next !== undefined) {
    ordered.push(next);
    next = childOf.get(next);
  }
  return ordered.length === sources.length ? ordered : null;
};

// The exact diff of a commit against its first parent: full blob ids, binary
// patches, no rename detection, no external or text-conversion drivers, and
// fixed prefixes, captured as bytes so no encoding step can alter it.
const exactPatch = (
  cwd: string,
  parent: string,
  commit: string
): Uint8Array | null => {
  const result = spawnSync(
    [
      gitExecutable(),
      "-C",
      cwd,
      "diff-tree",
      "-p",
      "--full-index",
      "--binary",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      parent,
      commit,
    ],
    { env: { ...process.env, LC_ALL: "C" }, stderr: "pipe", stdout: "pipe" }
  );
  return result.exitCode === 0 ? result.stdout : null;
};

const firstParentTree = (cwd: string, commit: string): string => {
  const [parent] = commitParents(cwd, commit);
  return parent
    ? `${parent}^{tree}`
    : runGitWithInput(
        cwd,
        ["hash-object", "-t", "tree", "--stdin"],
        ""
      ).stdout.trim();
};

const applyPatches = (
  cwd: string,
  directory: string,
  destination: string,
  patches: readonly string[],
  ordered: readonly string[]
): { detail: string; verified: boolean } => {
  const environment = { GIT_INDEX_FILE: join(directory, "index") };
  runGit(
    cwd,
    ["read-tree", firstParentTree(cwd, destination)],
    false,
    environment
  );
  for (const [index, patch] of patches.entries()) {
    const applied = runGit(
      cwd,
      [
        "-c",
        "apply.ignoreWhitespace=no",
        "apply",
        "--cached",
        "--whitespace=nowarn",
        patch,
      ],
      true,
      environment
    );
    if (applied.exitCode !== 0) {
      return {
        detail: `the exact diff of ${ordered[index]} does not apply cleanly to ${destination}'s first parent`,
        verified: false,
      };
    }
  }
  const tree = runGit(cwd, ["write-tree"], false, environment).stdout.trim();
  const expected = runGit(cwd, [
    "rev-parse",
    "--verify",
    `${destination}^{tree}`,
  ]).stdout.trim();
  return tree === expected
    ? {
        detail: `the sources' exact diffs rebuild ${destination}'s tree`,
        verified: true,
      }
    : {
        detail: `the rebuilt tree ${tree} differs from ${destination}'s tree ${expected}`,
        verified: false,
      };
};

/**
 * Exact, whitespace-preserving replay verification. Starting from the
 * destination's first-parent tree in a temporary index, each source's exact
 * diff against its own first parent is applied in first-parent order; the
 * replay is verified only when every patch applies and the rebuilt tree
 * equals the destination's tree. A merge, a root commit, a non-contiguous
 * set, an empty diff, or any apply failure is inconclusive.
 */
export const verifyReplay = (
  cwd: string,
  destination: string,
  sources: readonly string[]
): ReplayCheck => {
  const inconclusive = (
    detail: string,
    sequence: readonly string[] = [...sources].sort()
  ): ReplayCheck => ({
    detail,
    orderedSources: [...sequence],
    verification: "inconclusive",
  });
  const parents = new Map(
    sources.map((source) => [source, commitParents(cwd, source)])
  );
  for (const [source, list] of parents) {
    if (list.length !== 1) {
      return inconclusive(
        `unsupported: ${source} is ${list.length > 1 ? "a merge commit" : "a root commit"}`
      );
    }
  }
  const ordered = firstParentChain(sources, parents);
  if (!ordered) {
    return inconclusive(
      "unsupported: the sources are not one contiguous first-parent sequence"
    );
  }
  const directory = mkdtempSync(join(tmpdir(), "simple-changes-replay-"));
  try {
    const patches: string[] = [];
    for (const [index, source] of ordered.entries()) {
      const patch = exactPatch(cwd, parents.get(source)?.[0] ?? "", source);
      if (!patch || patch.length === 0) {
        return inconclusive(
          `unsupported: ${source} has ${patch ? "an empty diff" : "no readable diff"}`,
          ordered
        );
      }
      const path = join(directory, `${index}.patch`);
      writeFileSync(path, patch);
      patches.push(path);
    }
    const outcome = applyPatches(cwd, directory, destination, patches, ordered);
    return outcome.verified
      ? {
          detail: outcome.detail,
          orderedSources: ordered,
          verification: "verified",
        }
      : inconclusive(outcome.detail, ordered);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

/** Whether `target` is reachable from `start` through recorded replays. */
const replayReaches = (
  ledger: ReviewLedger,
  start: string,
  target: string
): boolean => {
  const seen = new Set<string>([start]);
  const stack = [start];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    if (current === target) {
      return true;
    }
    for (const source of ownValue(ledger.replays, current)?.sources ?? []) {
      if (!seen.has(source)) {
        seen.add(source);
        stack.push(source);
      }
    }
  }
  return false;
};

const replaySources = (
  cwd: string,
  ledger: ReviewLedger,
  destination: string,
  inputs: readonly string[]
): string[] => {
  const sources = inputs.map((source) =>
    resolveCommit(cwd, source, "--replays")
  );
  if (sources.length === 0) {
    throw new SimpleChangesError(
      "--replays needs at least one source.",
      EXIT_CODES.usage
    );
  }
  if (new Set(sources).size !== sources.length) {
    throw new SimpleChangesError(
      "--replays names a source more than once.",
      EXIT_CODES.usage
    );
  }
  assertKeepsSources(ledger, destination, sources);
  for (const source of sources) {
    if (source === destination || replayReaches(ledger, source, destination)) {
      throw new SimpleChangesError(
        `replay-cycle: ${destination} is already reachable from ${source} through recorded replays (a commit cannot replay itself); link two commits in one direction only.`,
        EXIT_CODES.validation,
        { guard: "replay-cycle" }
      );
    }
  }
  return sources;
};

const appendAttestation = (
  ledger: ReviewLedger,
  commit: string,
  attestation: Attestation
): "recorded" | "unchanged" => {
  const list = ownValue(ledger.attestations, commit) ?? [];
  const key = identityKey(attestation);
  if (list.some((existing) => identityKey(existing) === key)) {
    return "unchanged";
  }
  ledger.attestations[commit] = [...list, attestation];
  return "recorded";
};

const recordedIdentity = (identity: AttestedIdentity): AttestedIdentity => ({
  agent: identity.agent,
  harness: identity.harness,
  instance: identity.instance,
  logicalId: identity.logicalId,
  session: identity.session,
});

/**
 * The records `--complete-identity` completes on one commit. It refuses when
 * the executing session, harness or agent id is unknown, when any two records
 * under that anchor, the completer included, report a different instance or
 * model (the anchor is then shared, so whose the incomplete record was cannot
 * be shown), and when
 * no record from the anchor lacks what the executing agent now reports.
 */
const completionTargets = (
  ledger: ReviewLedger,
  commit: string,
  completer: AttestedIdentity
): AttestedIdentity[] => {
  const anchor = completionAnchor(completer);
  if (anchor === null) {
    throw new SimpleChangesError(
      "identity-completion-unanchored: --complete-identity needs the executing session and harness, read from the executing process, and an agent id; this session reports none to bind the completion to.",
      EXIT_CODES.unsafe,
      { guard: "identity-completion-unanchored" }
    );
  }
  const own = ownValue(ledger.attestations, commit) ?? [];
  const conflicting = anchorConflicts(own, completer);
  if (conflicting.length > 0) {
    throw new SimpleChangesError(
      `identity-completion-conflict: ${commit} has attestations from this session and agent id that disagree on instance or model (${conflicting.map((entry) => `${entry.instance ?? "no instance"}, ${entry.agent ?? "no model"}`).join("; ")}), so more than one executor used them and the incomplete record cannot be shown to be yours. Ask the owner; nothing was recorded.`,
      EXIT_CODES.unsafe,
      { guard: "identity-completion-conflict" }
    );
  }
  const targets = own
    .filter((entry) => refinesIdentity(completer, entry))
    .map(recordedIdentity);
  if (targets.length === 0) {
    throw new SimpleChangesError(
      `identity-completion-unmatched: ${commit} has no attestation from this session, harness and agent id that lacks the instance or model reported now. Attest normally; nothing was recorded.`,
      EXIT_CODES.validation,
      { guard: "identity-completion-unmatched" }
    );
  }
  return targets;
};

const completionKey = (completion: IdentityCompletion): string =>
  JSON.stringify([
    identityKey(completion),
    completion.completes
      .map((identity) => identityKey(identity))
      .sort((left, right) => left.localeCompare(right)),
  ]);

const appendCompletion = (
  ledger: ReviewLedger,
  commit: string,
  completion: IdentityCompletion
): "recorded" | "unchanged" => {
  ledger.completions ??= {};
  const list = ownValue(ledger.completions, commit) ?? [];
  const key = completionKey(completion);
  if (list.some((existing) => completionKey(existing) === key)) {
    return "unchanged";
  }
  ledger.completions[commit] = [...list, completion];
  return "recorded";
};

const unionGaps = (...lists: CommitGaps[]): CommitGaps =>
  sortedGaps(
    lists.flatMap((gaps) => gaps.unresolvedSources),
    lists.flatMap((gaps) => gaps.uncoveredEdits)
  );

/**
 * A corrected mapping may add sources but never drop one an earlier record
 * for the destination named: effective authors follow the current links, so
 * dropping a source would remove its implementers from every descendant's
 * gate. The record keeps one source list, so the safe default is to refuse.
 */
const assertKeepsSources = (
  ledger: ReviewLedger,
  destination: string,
  sources: readonly string[]
): void => {
  const dropped = (ownValue(ledger.replays, destination)?.sources ?? []).filter(
    (source) => !sources.includes(source)
  );
  if (dropped.length > 0) {
    throw new SimpleChangesError(
      `replay-correction-drops-source: ${destination} already replays ${dropped.join(", ")}; a corrected mapping may add sources but never drop one, because dropping it would remove its authors from every later replay. Name every earlier source again.`,
      EXIT_CODES.validation,
      { guard: "replay-correction-drops-source" }
    );
  }
};

/**
 * Writes the destination's replay record. An identical mapping (sources and
 * verification) is a no-op; a corrected one may only add sources, and it
 * supersedes the destination's own verification and own gaps but keeps
 * every inherited gap it had.
 */
export const applyReplayRecord = (
  ledger: ReviewLedger,
  destination: string,
  check: ReplayCheck,
  recordedAt: string
): NonNullable<AuthorAttestResult["replay"]> => {
  const existing = ownValue(ledger.replays, destination);
  const sources = check.orderedSources;
  assertKeepsSources(ledger, destination, sources);
  const resolver = createResolver(ledger);
  const unchanged =
    existing !== undefined &&
    existing.verification === check.verification &&
    JSON.stringify(existing.sources) === JSON.stringify(sources);
  if (!unchanged) {
    const inheritedGaps = unionGaps(
      ...sources.map((source) => resolver.gaps(source)),
      existing?.inheritedGaps ?? sortedGaps([], [])
    );
    ledger.replays[destination] = {
      inheritedGaps,
      ownGaps: { uncoveredEdit: false, unresolvedSources: [] },
      recordedAt,
      sources,
      verification: check.verification,
    };
  }
  const record = ownValue(ledger.replays, destination) as ReplayRecord;
  record.ownGaps =
    createResolver(ledger).ownGaps(destination) ?? record.ownGaps;
  let status: "recorded" | "unchanged" | "superseded" = "recorded";
  if (unchanged) {
    status = "unchanged";
  } else if (existing) {
    status = "superseded";
  }
  return {
    destination,
    detail: check.detail,
    inheritedGaps: record.inheritedGaps,
    ownGaps: record.ownGaps,
    sources,
    status,
    verification: record.verification,
  };
};

const assertAttestInput = (input: AuthorAttestInput): void => {
  if (input.commits.length === 0) {
    throw new SimpleChangesError(
      "author attest needs at least one --commit.",
      EXIT_CODES.usage
    );
  }
  if (input.replays !== undefined && input.commits.length !== 1) {
    throw new SimpleChangesError(
      "--replays maps one destination commit: pass exactly one --commit with it.",
      EXIT_CODES.usage
    );
  }
  if (input.completeIdentity && input.replays !== undefined) {
    throw new SimpleChangesError(
      "--complete-identity completes your own attestation on the same commit; it never applies to a replay. Attest the replay separately.",
      EXIT_CODES.usage
    );
  }
  if (input.worktreePath !== undefined && input.replays === undefined) {
    throw new SimpleChangesError(
      "--worktree is only for a controller replay: pass --replays with it.",
      EXIT_CODES.usage
    );
  }
};

const assertAuthorCommitAttestation = (
  inventory: RepositoryInventory,
  lease: LoopLease | null,
  coordination: WorktreeCoordinationDocument,
  logicalId: string,
  session: string | null,
  expectedClaimId: string | undefined,
  commits: readonly string[]
): void => {
  if (expectedClaimId === undefined) {
    return;
  }
  const claim = requireAuthorCommitClaim(
    inventory,
    coordination,
    logicalId,
    session
  );
  assertAuthorCommitLease(inventory, lease, claim);
  if (
    claim.claimId !== expectedClaimId ||
    commits.length !== 1 ||
    inventory.repository.headSha !== commits[0]
  ) {
    throw commitRefusal(
      "The recorded claim or exact checkout head changed since author commit. Attribution was not written."
    );
  }
};

/**
 * `author attest`: the agent that made a commit records, immediately and in
 * its own session, that it wrote that commit's implementation. With
 * `--replays` the command instead links a rewritten commit to its sources
 * and verifies the replay; the replayer is added only when it also attests
 * `--contribution implementation`. Nothing is copied between commits.
 */
export const attestCommits = (input: AuthorAttestInput): AuthorAttestResult => {
  assertAttestInput(input);
  const { identity, logicalId } = executingIdentity(input, "author attest");
  if (!logicalId) {
    throw new SimpleChangesError(
      "author attest needs the executing agent's id: pass --agent-id or set AGENT_ID.",
      EXIT_CODES.usage
    );
  }
  return recordAttestedCommits(input, identity, logicalId);
};

// A verified native commit event can attest exactly one commit, through the
// same ledger transaction and ownership gates as a local attestation.
export const attestNativeCommit = (
  directory: string,
  scope: RunScope,
  host: NativeChannel,
  binding: AuthorBinding,
  claimId: string
) => {
  if (
    process.env.SIMPLE_CHANGES_HOST_RESTRICTION !== undefined ||
    !supportsNativeAuthor(binding.harness) ||
    harnessSessionsIn(process.env).length ||
    !isLogicalId(host.actor) ||
    !isToken(host.session) ||
    (host.model !== undefined &&
      (!(isModelName(host.model) && canonicalModelId(host.model)) ||
        host.model === host.actor)) ||
    !claimId
  ) {
    throw new Error("Unverified or conflicting native author");
  }
  const logicalId = host.actor;
  return withBoundAuthor(host, scope, directory, binding, () =>
    recordAttestedCommits(
      {
        authorCommitClaimId: claimId,
        commits: [scope.head],
        repositoryPath: directory,
      },
      {
        agent: binding.model ?? null,
        harness: binding.harness,
        instance: null,
        session: binding.session,
      },
      logicalId
    )
  );
};

const recordAttestedCommits = (
  input: AuthorAttestInput,
  identity: RuntimeIdentity,
  logicalId: string
): AuthorAttestResult => {
  const cwd = input.repositoryPath;
  const { commonGitDirectory } = locateRepository(cwd).repository;
  return withLedgerTransaction(
    commonGitDirectory,
    "author attest",
    (ledger) => {
      const inventory = captureInventory(cwd);
      const lease = readLeaseFromCommonDirectory(commonGitDirectory);
      const coordination =
        readCoordinationDocumentFromCommonDirectory(commonGitDirectory);
      const commits = [
        ...new Set(
          input.commits.map((commit) => resolveCommit(cwd, commit, "--commit"))
        ),
      ];
      const session =
        identity.harness && identity.session
          ? `${identity.harness}:${identity.session}`
          : null;
      assertAuthorCommitAttestation(
        inventory,
        lease,
        coordination,
        logicalId,
        session,
        input.authorCommitClaimId,
        commits
      );
      const candidates =
        input.worktreePath === undefined
          ? authorWorktrees(inventory, lease, coordination, logicalId, session)
          : [
              controllerReplayWorktree(
                inventory,
                lease,
                coordination,
                logicalId,
                input.worktreePath
              ),
            ];
      const baselines = baselineRevisions(cwd, inventory, lease);
      const owners = commits.map((commit) =>
        eligibleWorktreeFor(cwd, commit, candidates, baselines)
      );
      const [destination] = commits;
      const sources =
        input.replays && destination
          ? replaySources(cwd, ledger, destination, input.replays)
          : null;
      const recordedAt = new Date().toISOString();
      const attestation: Attestation = { ...identity, logicalId, recordedAt };
      // Every commit is checked before anything is appended, so a refused
      // completion records nothing.
      const targets = input.completeIdentity
        ? commits.map((commit) =>
            completionTargets(ledger, commit, { ...identity, logicalId })
          )
        : null;
      const attestations = commits.map((commit) => ({
        commit,
        status:
          sources && !input.contribution
            ? ("not-attested" as const)
            : appendAttestation(ledger, commit, attestation),
      }));
      const replay =
        sources && destination
          ? applyReplayRecord(
              ledger,
              destination,
              verifyReplay(cwd, destination, sources),
              recordedAt
            )
          : null;
      const completion = targets
        ? commits.map((commit, index) => {
            const completes = targets[index] as AttestedIdentity[];
            return {
              commit,
              completes,
              status: appendCompletion(ledger, commit, {
                agent: identity.agent,
                completes,
                harness: identity.harness,
                instance: identity.instance,
                logicalId,
                recordedAt,
                session: identity.session,
              }),
            };
          })
        : null;
      const owner = owners[0] as EligibleWorktree;
      return {
        attestations,
        completion,
        eligibility: { basis: owner.basis, worktree: owner.path },
        identity: { ...identity, logicalId },
        ledgerPath: reviewLedgerPath(commonGitDirectory),
        replay,
      };
    },
    input.lockWait,
    input.authorCommitClaimId !== undefined
  );
};

// ---------------------------------------------------------------------------
// proposal record-authors

export interface RecordAuthorsInput extends ExecutingIdentityInput {
  base?: string;
  /** The parsed `--receipt` JSON: `{ "copyAuthors": [...] }`. */
  copyAuthorsReceipt?: unknown;
  head: string;
  /** `--wait-lock`: wait this long for a busy loop lock instead of failing. */
  lockWait?: LoopLockWait;
  proposalId: string;
  repositoryPath: string;
  /**
   * `--source-branch`: the local branch the proposal was opened from. It
   * must point at exactly `head`. Without it the branch is taken from the
   * head only when exactly one local branch points there.
   */
  sourceBranch?: string;
  targetRef?: string;
}

export interface RecordAuthorsResult {
  authorsDigest: string;
  base: string;
  commits: string[];
  copyAuthors: CopyAuthor[];
  fullyCovered: boolean;
  gaps: Record<string, CommitGaps>;
  head: string;
  ledgerPath: string;
  proposalId: string;
  /**
   * The branch recorded as this proposal's source at this head, in the
   * proposal-sources file beside the ledger; null when none was named and
   * the head did not identify exactly one.
   */
  sourceBranch: string | null;
  status: "recorded" | "updated" | "unchanged";
  targetRef?: string;
  unattributed: string[];
}

const receiptIdentityValue = (
  entry: Record<string, unknown>,
  key: (typeof IDENTITY_KEYS)[number],
  path: string
): string | null => {
  const value = entry[key];
  if (value === undefined || value === null) {
    return null;
  }
  const valid = {
    agent: isModelName,
    harness: isHarnessId,
    instance: isToken,
    session: isToken,
  }[key](value);
  if (!valid) {
    throw new SimpleChangesError(
      `${path}.${key} is not valid.`,
      EXIT_CODES.validation,
      { guard: "copy-authors-invalid" }
    );
  }
  return value as string;
};

const parseCopyAuthor = (
  entry: unknown,
  path: string,
  executing: RuntimeIdentity,
  recordedAt: string
): CopyAuthor => {
  if (!isRecord(entry)) {
    throw new SimpleChangesError(
      `${path} must be an object.`,
      EXIT_CODES.validation,
      { guard: "copy-authors-invalid" }
    );
  }
  const unknown = Object.keys(entry).filter(
    (key) => !["source", ...IDENTITY_KEYS].includes(key)
  );
  if (
    unknown.length > 0 ||
    !(entry.source === "direct" || entry.source === "delegated")
  ) {
    throw new SimpleChangesError(
      `${path} must hold source (direct or delegated) and only instance, session, harness and agent.`,
      EXIT_CODES.validation,
      { guard: "copy-authors-invalid" }
    );
  }
  const reported = Object.fromEntries(
    IDENTITY_KEYS.map((key) => [key, receiptIdentityValue(entry, key, path)])
  ) as unknown as RuntimeIdentity;
  if (entry.source === "delegated") {
    // Every field as the delegate reported it; never the executing session's.
    return { ...reported, recordedAt, source: "delegated" };
  }
  for (const key of IDENTITY_KEYS) {
    if (Object.hasOwn(entry, key) && reported[key] !== executing[key]) {
      throw new SimpleChangesError(
        `${path}.${key} disagrees with the executing session; a direct copy author is the executing session itself.`,
        EXIT_CODES.unsafe,
        { guard: "session-mismatch" }
      );
    }
  }
  return { ...executing, recordedAt, source: "direct" };
};

const parseCopyAuthors = (
  receipt: unknown,
  executing: RuntimeIdentity,
  recordedAt: string
): CopyAuthor[] => {
  if (receipt === undefined) {
    return [];
  }
  if (
    !(
      isRecord(receipt) &&
      Object.keys(receipt).every((key) => key === "copyAuthors") &&
      Array.isArray(receipt.copyAuthors)
    )
  ) {
    throw new SimpleChangesError(
      'The record-authors receipt must be { "copyAuthors": [...] }; it may add copy authors only.',
      EXIT_CODES.validation,
      { guard: "copy-authors-invalid" }
    );
  }
  return receipt.copyAuthors.map((entry, index) =>
    parseCopyAuthor(entry, `copyAuthors[${index}]`, executing, recordedAt)
  );
};

const mergeCopyAuthors = (
  existing: readonly CopyAuthor[],
  added: readonly CopyAuthor[]
): CopyAuthor[] => {
  const merged = [...existing];
  const keys = new Set(
    existing.map((author) => `${author.source}${identityKey(author)}`)
  );
  for (const author of added) {
    const key = `${author.source}${identityKey(author)}`;
    if (!keys.has(key)) {
      keys.add(key);
      merged.push(author);
    }
  }
  return merged;
};

const rangeCommits = (cwd: string, base: string, head: string): string[] => {
  if (base === head) {
    throw new SimpleChangesError(
      "--base and --head are the same commit; the proposal range is empty.",
      EXIT_CODES.usage
    );
  }
  if (!isAncestor(cwd, base, head)) {
    throw new SimpleChangesError(
      `--base ${base} is not an ancestor of --head ${head}.`,
      EXIT_CODES.validation,
      { guard: "range-base-not-ancestor" }
    );
  }
  const commits = completeRevisionList(cwd, [
    "--reverse",
    "--topo-order",
    `${base}..${head}`,
  ]);
  if (commits.length > MAX_RANGE_COMMITS) {
    throw new SimpleChangesError(
      `The range holds ${commits.length} commits, more than ${MAX_RANGE_COMMITS}; check --base.`,
      EXIT_CODES.validation,
      { guard: "range-too-long" }
    );
  }
  return commits;
};

const isTargetRef = (value: unknown): value is string =>
  typeof value === "string" &&
  isText(value, 512) &&
  (value.startsWith("refs/remotes/") || value.startsWith("refs/heads/"));

// The adapter supplies the proposal's actual target, never an assumed main.
// Use only an unambiguous local branch or fetched tracking ref and insist
// that the range has exactly one merge base.
const reviewBase = (
  cwd: string,
  head: string,
  targetRef?: string,
  explicit?: string
): string => {
  const base =
    explicit === undefined ? null : resolveCommit(cwd, explicit, "--base");
  if (targetRef === undefined) {
    if (!base) {
      throw new SimpleChangesError(
        "--base is required without --target.",
        EXIT_CODES.usage
      );
    }
    return base;
  }
  if (
    !isTargetRef(targetRef) ||
    runGit(cwd, ["check-ref-format", targetRef], true).exitCode !== 0
  ) {
    throw new SimpleChangesError(
      "--target must be the proposal's fully qualified refs/remotes/... or refs/heads/... branch.",
      EXIT_CODES.usage
    );
  }
  const target = runGit(
    cwd,
    ["show-ref", "--verify", "--hash", targetRef],
    true
  );
  const revision = target.stdout.trim();
  const roots =
    target.exitCode === 0 && isCommitSha(revision)
      ? runGit(cwd, ["merge-base", "--all", revision, head], true)
      : null;
  const expected = roots?.stdout.trim();
  // A successful --all listing can be cut after its first full line. Ask
  // Git to expand A...B independently: B, A, every excluded merge base,
  // then a literal -- sentinel. A partial prefix cannot prove uniqueness.
  const expansion =
    roots?.exitCode === 0 && isCommitSha(expected)
      ? runGit(cwd, ["rev-parse", `${revision}...${head}`, "--"], true)
      : null;
  if (
    !isCommitSha(expected) ||
    roots?.stdout !== `${expected}\n` ||
    expansion?.exitCode !== 0 ||
    expansion.stdout !== `${head}\n${revision}\n^${expected}\n--\n`
  ) {
    throw new SimpleChangesError(
      `Cannot prove one merge base for ${targetRef} and ${head}; fetch the proposal target and check its history.`,
      EXIT_CODES.validation,
      { guard: "range-base-not-ancestor" }
    );
  }
  if (base && expected !== base) {
    throw new SimpleChangesError(
      `--base ${base} does not match the proposal target ${targetRef}; expected ${expected}..${head}. Nothing was written.`,
      EXIT_CODES.validation,
      { guard: "range-base-not-ancestor" }
    );
  }
  return expected;
};

/**
 * `proposal record-authors`: binds a proposal head to the effective authors
 * of every commit in its pinned range, lists unattributed commits and gaps,
 * and computes the authors digest. Idempotent per (proposal, head); the most
 * recently recorded head is the proposal's current head for the ledger.
 */
export const recordProposalAuthors = (
  input: RecordAuthorsInput
): RecordAuthorsResult => {
  const proposalId = requireProposalId(input.proposalId, input.repositoryPath);
  const { identity } = executingIdentity(input, "proposal record-authors");
  const cwd = input.repositoryPath;
  const { commonGitDirectory } = locateRepository(cwd).repository;
  const recordedAt = new Date().toISOString();
  const added = parseCopyAuthors(
    input.copyAuthorsReceipt,
    identity,
    recordedAt
  );
  return withLedgerTransaction(
    commonGitDirectory,
    "proposal record-authors",
    (ledger) => {
      const head = resolveCommit(cwd, input.head, "--head");
      const proposal = ownValue(ledger.proposals, proposalId) ?? {
        attempts: [],
        heads: {},
      };
      ledger.proposals[proposalId] = proposal;
      const existing = ownValue(proposal.heads, head);
      const { targetRef } = input;
      const base = reviewBase(cwd, head, targetRef, input.base);
      const commits = rangeCommits(cwd, base, head);
      // Read before anything is recorded, so a branch that is not at this
      // head refuses the whole command.
      const source = proposalSourceAt(cwd, head, input.sourceBranch);
      if (source) {
        recordProposalSource(commonGitDirectory, {
          ...source,
          headSha: head,
          proposalId,
          recordedAt,
        });
      }
      const copyAuthors = mergeCopyAuthors(existing?.copyAuthors ?? [], added);
      const coverage = headCoverage(ledger, commits);
      const entry: ProposalHead = {
        authorsDigest: coverage.authorsDigest,
        base,
        commits,
        copyAuthors,
        gaps: coverage.gaps,
        unattributed: coverage.unattributed,
        waivers: existing?.waivers ?? [],
      };
      let status: RecordAuthorsResult["status"] = "recorded";
      if (existing) {
        status =
          JSON.stringify(existing) === JSON.stringify(entry) &&
          latestRecordedHead(proposal) === head
            ? "unchanged"
            : "updated";
      }
      // Re-inserting moves the head to the end: the latest recorded head.
      Reflect.deleteProperty(proposal.heads, head);
      proposal.heads[head] = entry;
      return {
        authorsDigest: coverage.authorsDigest,
        base,
        commits,
        copyAuthors,
        fullyCovered: coverage.fullyCovered,
        gaps: coverage.gaps,
        head,
        ledgerPath: reviewLedgerPath(commonGitDirectory),
        proposalId,
        sourceBranch: source?.sourceBranch ?? null,
        ...(targetRef ? { targetRef } : {}),
        status,
        unattributed: coverage.unattributed,
      };
    },
    input.lockWait
  );
};

// ---------------------------------------------------------------------------
// proposal record-review

export interface RecordReviewInput {
  attemptId: string;
  /** Resolved from the primary checkout's sidecars when omitted. */
  authoring?: Pick<RepositoryAuthoring, "effective" | "repairRequired">;
  base?: string;
  head: string;
  /** `--wait-lock`: wait this long for a busy loop lock instead of failing. */
  lockWait?: LoopLockWait;
  proposalId: string;
  /** The parsed `--receipt` JSON describing the returned review. */
  receipt: unknown;
  repositoryPath: string;
  /**
   * The validated `--authoring-request` object: the request layer for this
   * acceptance only (design 2.3 rule 6). It can make the gate adversarial
   * for a run-only answer and never loosens the saved settings.
   */
  request?: AuthoringSidecar;
  targetRef?: string;
}

export interface ReviewDisclosure {
  fields: Array<"harness" | "model">;
  message: string | null;
  mismatch: boolean;
}

export interface RecordReviewResult {
  /** The attempt still counts now and its verdict is clean. */
  approvalCandidate: boolean;
  /** The attempt as recorded: `accepted` is its acceptance at that time. */
  attempt: ReviewAttempt;
  /**
   * Whether the attempt counts now, against the proposal's current head,
   * digest, coverage and settings. A retry of a stale attempt reports why it
   * no longer counts; the stored attempt never changes.
   */
  currentValidity: { reason: string | null; valid: boolean };
  disclosure: ReviewDisclosure;
  ledgerPath: string;
  status: "recorded" | "unchanged";
}

type AttemptPayload = Pick<
  ReviewAttempt,
  | "effort"
  | "effortSource"
  | "findingsCount"
  | "requested"
  | "severities"
  | "verdict"
  | "verified"
>;

const ATTEMPT_RECEIPT_KEYS = [
  "effort",
  "effortSource",
  "findingsCount",
  "requested",
  "verdict",
  "verified",
] as const;

const parseAttemptReceipt = (receipt: unknown): AttemptPayload => {
  const checker = new Checker();
  if (!checker.object(receipt, "receipt")) {
    throw new SimpleChangesError(
      "The record-review receipt must be a JSON object.",
      EXIT_CODES.validation,
      { guard: "review-receipt-invalid" }
    );
  }
  checker.keys(
    receipt,
    withOptionalSeverities(receipt, ATTEMPT_RECEIPT_KEYS),
    "receipt"
  );
  checkRequested(checker, receipt.requested, "receipt.requested");
  if (checker.object(receipt.verified, "receipt.verified")) {
    checker.keys(receipt.verified, IDENTITY_KEYS, "receipt.verified");
    checker.identity(receipt.verified, "receipt.verified");
  }
  checker.check(isEffort(receipt.effort), "receipt.effort", "is invalid");
  checker.check(
    receipt.effortSource === "configured" ||
      receipt.effortSource === "request" ||
      (receipt.effortSource === "escalation" &&
        ESCALATION_EFFORTS.has(receipt.effort as AuthoringEffort)),
    "receipt.effortSource",
    "must be configured, request, or escalation (high or xhigh only)"
  );
  checkAttemptOutcome(
    checker,
    {
      ...receipt,
      acceptanceReason: null,
      accepted: true,
      coverageWaiverId: null,
    },
    "receipt"
  );
  checkSeverities(checker, receipt, "receipt");
  if (checker.errors.length > 0) {
    throw new SimpleChangesError(
      `Invalid record-review receipt: ${checker.errors.join("; ")}`,
      EXIT_CODES.validation,
      { guard: "review-receipt-invalid" }
    );
  }
  const verified = receipt.verified as Record<string, unknown>;
  return {
    effort: receipt.effort as AuthoringEffort,
    effortSource: receipt.effortSource as ReviewEffortSource,
    findingsCount: receipt.findingsCount as number,
    requested: receipt.requested as ReviewAttempt["requested"],
    ...(Object.hasOwn(receipt, "severities")
      ? { severities: receipt.severities as FindingSeverities }
      : {}),
    verdict: receipt.verdict as ReviewVerdict,
    verified: {
      agent: verified.agent as string | null,
      harness: verified.harness as string | null,
      instance: verified.instance as string | null,
      session: verified.session as string | null,
    },
  };
};

const attemptPayloadKey = (
  proposalId: string,
  head: string,
  payload: AttemptPayload
): string =>
  JSON.stringify([
    proposalId,
    head,
    payload.requested.harness,
    payload.requested.model,
    payload.requested.effort,
    payload.verified.instance,
    payload.verified.session,
    payload.verified.harness,
    payload.verified.agent,
    payload.effort,
    payload.effortSource,
    payload.verdict,
    payload.findingsCount,
    // Absent and graded findings are different payloads.
    payload.severities
      ? SEVERITY_KEYS.map((key) => payload.severities?.[key])
      : null,
  ]);

/**
 * The requested target and the verified result are separate records; a
 * mismatch is disclosed and the gate, not the request, decides acceptance.
 */
export const reviewDisclosure = (
  attempt: Pick<ReviewAttempt, "requested" | "verified">
): ReviewDisclosure => {
  const fields: ReviewDisclosure["fields"] = [];
  const reported = reportedModel(attempt.verified.agent);
  if (attempt.verified.harness !== attempt.requested.harness) {
    fields.push("harness");
  }
  // Only matching model IDs show that the reviewer ran the requested model;
  // a name that is not an ID on either side is disclosed as a mismatch.
  const requestedId = canonicalModelId(attempt.requested.model);
  const reportedId = canonicalModelId(reported);
  const notAnId =
    attempt.requested.model !== MOST_CAPABLE &&
    (requestedId === null || (reported !== null && reportedId === null));
  if (
    reported === null ||
    attempt.requested.model === MOST_CAPABLE ||
    requestedId === null ||
    reportedId === null ||
    requestedId !== reportedId
  ) {
    fields.push("model");
  }
  return {
    fields,
    message:
      fields.length === 0
        ? null
        : `Requested ${attempt.requested.model} in ${attempt.requested.harness}; the reviewer reported ${attempt.verified.agent ?? "no model"} in ${attempt.verified.harness ?? "no harness"}.${notAnId ? ` ${MODEL_ID_REQUIRED}` : ""}`,
    mismatch: fields.length > 0,
  };
};

/**
 * The name a review signature uses: the model the reviewer reported, never
 * the setting. Null when it reported none, or only the sentinel.
 */
export const reviewSignatureAgent = (
  attempt: Pick<ReviewAttempt, "verified">
): string | null => reportedModel(attempt.verified.agent);

const findAttempt = (
  ledger: ReviewLedger,
  attemptId: string
): { attempt: ReviewAttempt; proposalId: string } | null => {
  for (const [proposalId, proposal] of Object.entries(ledger.proposals)) {
    const attempt = proposal.attempts.find(
      (item) => item.attemptId === attemptId
    );
    if (attempt) {
      return { attempt, proposalId };
    }
  }
  return null;
};

const checkReviewRange = (
  ledger: ReviewLedger,
  input: RecordReviewInput,
  head: string
): void => {
  const { proposalId, repositoryPath: cwd } = input;
  const record = ownValue(ledger.proposals, proposalId);
  const pinned = record && ownValue(record.heads, head);
  const { targetRef } = input;
  if (targetRef !== undefined || input.base !== undefined) {
    const expected = reviewBase(cwd, head, targetRef, input.base);
    if (pinned && pinned.base !== expected) {
      throw new SimpleChangesError(
        `authors-not-recorded: expected ${proposalId} ${expected}..${head} (${targetRef ?? "explicit base"}); recorded ${pinned.base}..${head} (${pinned.commits.length} commits). Re-run proposal record-authors against the proposal target.`,
        EXIT_CODES.validation,
        { guard: "authors-not-recorded" }
      );
    }
  }
};

/**
 * `proposal record-review`: records a returned review as an attempt with its
 * requested target, verified identity, verdict and findings count, then runs
 * the post-return gate and records acceptance separately. Idempotent on
 * `attemptId`: an identical payload is a no-op and a different payload under
 * the same id is refused as a conflict.
 */
export const recordReviewAttempt = (
  input: RecordReviewInput
): RecordReviewResult => {
  const proposalId = requireProposalId(input.proposalId, input.repositoryPath);
  const attemptId = input.attemptId.trim().toLowerCase();
  if (!isUuid(attemptId)) {
    throw new SimpleChangesError(
      "--attempt-id must be a UUID.",
      EXIT_CODES.usage
    );
  }
  const payload = parseAttemptReceipt(input.receipt);
  const cwd = input.repositoryPath;
  const { commonGitDirectory } = locateRepository(cwd).repository;
  const ledgerPath = reviewLedgerPath(commonGitDirectory);
  return withLedgerTransaction(
    commonGitDirectory,
    "proposal record-review",
    (ledger) => {
      // Read under the loop lock that setup's preference writes also hold,
      // so a setup that finished first is always seen. A personal sidecar
      // written from another repository is replaced by an atomic rename, so
      // this read is where acceptance is ordered against it; a retry and a
      // resume revalidate against the settings current then.
      const settings = authoringSettings(
        input.authoring ? cwd : primaryCheckoutOf(cwd),
        input.authoring,
        input.request
      );
      const head = resolveCommit(cwd, input.head, "--head");
      checkReviewRange(ledger, input, head);
      const prior = findAttempt(ledger, attemptId);
      if (prior) {
        if (
          attemptPayloadKey(
            prior.proposalId,
            prior.attempt.headRevision,
            prior.attempt
          ) !== attemptPayloadKey(proposalId, head, payload)
        ) {
          throw new SimpleChangesError(
            `Attempt ${attemptId} is already recorded with a different payload; use a new attempt id for a new review.`,
            EXIT_CODES.validation,
            { guard: "attempt-conflict" }
          );
        }
        const proposalRecord = ownValue(ledger.proposals, prior.proposalId);
        const now = revalidateAttempt(
          ledger,
          prior.proposalId,
          proposalRecord ? latestRecordedHead(proposalRecord) : null,
          prior.attempt,
          { ...settings, repositoryRoot: cwd }
        );
        return {
          approvalCandidate:
            now.revalidated && prior.attempt.verdict === "clean",
          attempt: prior.attempt,
          currentValidity: {
            reason: now.revalidationReason,
            valid: now.revalidated,
          },
          disclosure: reviewDisclosure(prior.attempt),
          ledgerPath,
          status: "unchanged" as const,
        };
      }
      const proposal = ownValue(ledger.proposals, proposalId);
      if (!(proposal && ownValue(proposal.heads, head))) {
        const latest = proposal && latestRecordedHead(proposal);
        const range = latest && proposal && ownValue(proposal.heads, latest);
        const hint = range
          ? ` Last recorded: ${proposalId} ${range.base}..${latest} (${range.commits.length} commits).`
          : " No authors recorded for this proposal id.";
        throw new SimpleChangesError(
          `authors-not-recorded: run proposal record-authors for ${proposalId} at ${head} before recording a review of it.${hint}`,
          EXIT_CODES.validation,
          { guard: "authors-not-recorded" }
        );
      }
      const decision = evaluateReviewAcceptance({
        adversarial: settings.adversarial,
        attempt: {
          headRevision: head,
          verdict: payload.verdict,
          verified: payload.verified,
        },
        currentHead: head,
        ledger,
        proposalId,
        repairRequired: settings.repairRequired,
        repositoryRoot: cwd,
      });
      const attempt: ReviewAttempt = {
        ...payload,
        acceptanceReason: decision.acceptanceReason,
        accepted: decision.accepted,
        attemptId,
        authorsDigest: decision.authorsDigest as string,
        coverageWaiverId: decision.coverageWaiverId,
        ...historicalAttemptExtension(decision.historicalCoverage),
        headRevision: head,
        recordedAt: new Date().toISOString(),
      };
      proposal.attempts.push(attempt);
      return {
        approvalCandidate: attempt.accepted && attempt.verdict === "clean",
        attempt,
        currentValidity: {
          reason: attempt.acceptanceReason,
          valid: attempt.accepted,
        },
        disclosure: reviewDisclosure(attempt),
        ledgerPath,
        status: "recorded" as const,
      };
    },
    input.lockWait
  );
};

// ---------------------------------------------------------------------------
// proposal record-decision

export interface RecordCapDecisionInput extends ExecutingIdentityInput {
  /** Resolved from the primary checkout's sidecars when omitted. */
  authoring?: Pick<
    RepositoryAuthoring,
    "capDecision" | "effective" | "repairRequired"
  >;
  decisionId: string;
  head: string;
  lockWait?: LoopLockWait;
  proposalId: string;
  /** The parsed `--receipt` JSON with the decider's answer. */
  receipt: unknown;
  repositoryPath: string;
  /** The validated `--authoring-request`; it can only turn decide into ask. */
  request?: AuthoringSidecar;
}

export interface RecordCapDecisionResult {
  /**
   * Whether the decision applies now, against the setting in force and the
   * proposal's latest head, round, coverage and rubric. A retry of one that
   * no longer applies reports why; the stored decision never changes.
   */
  currentValidity: { reason: string | null; valid: boolean };
  decision: CapDecisionRecord;
  // Set when the decider ran somewhere other than the configured target.
  disclosure: string | null;
  ledgerPath: string;
  // What the controller does next.
  next: string;
  status: "recorded" | "unchanged";
}

type CapDecisionPayload = Pick<
  CapDecisionRecord,
  "clause" | "decider" | "effort" | "outcome" | "reason"
>;

const CAP_DECISION_RECEIPT_KEYS = [
  "clause",
  "decider",
  "effort",
  "outcome",
  "reason",
];

const parseCapDecisionReceipt = (receipt: unknown): CapDecisionPayload => {
  const checker = new Checker();
  if (!checker.object(receipt, "receipt")) {
    throw new SimpleChangesError(
      "The record-decision receipt must be a JSON object.",
      EXIT_CODES.validation,
      { guard: "decision-receipt-invalid" }
    );
  }
  checker.keys(receipt, CAP_DECISION_RECEIPT_KEYS, "receipt");
  const sample: Record<string, unknown> = {
    ...receipt,
    decisionId: randomUUID(),
    headRevision: "0".repeat(40),
    recordedAt: new Date().toISOString(),
    recordedBy: { agent: null, harness: null, instance: null, session: null },
    requested: { effort: "medium", harness: "unknown", model: FAST_CAPABLE },
    roundAttemptId: randomUUID(),
  };
  checkCapDecision(checker, sample, "receipt");
  if (checker.errors.length > 0) {
    throw new SimpleChangesError(
      `Invalid record-decision receipt: ${checker.errors.join("; ")}`,
      EXIT_CODES.validation,
      { guard: "decision-receipt-invalid" }
    );
  }
  const decider = receipt.decider as Record<string, unknown>;
  return {
    clause: receipt.clause as CapDecisionClause,
    decider: {
      agent: decider.agent as string | null,
      harness: decider.harness as string | null,
      instance: decider.instance as string | null,
      session: decider.session as string | null,
    },
    effort: receipt.effort as AuthoringEffort,
    outcome: receipt.outcome as CapDecisionOutcome,
    reason: (receipt.reason as string).trim(),
  };
};

const capDecisionKey = (
  record: Pick<CapDecisionRecord, "headRevision" | keyof CapDecisionPayload>,
  proposalId: string
): string =>
  JSON.stringify([
    proposalId,
    record.headRevision,
    record.clause,
    record.outcome,
    record.reason,
    record.effort,
    IDENTITY_KEYS.map((key) => record.decider[key]),
  ]);

const refuseDecision = (code: RefusalGuardId, message: string): never => {
  throw new SimpleChangesError(`${code}: ${message}`, EXIT_CODES.validation, {
    guard: code,
  });
};

/**
 * The independence a decision needs: the decider is a different agent
 * instance from every recorded author of the head (the effective authors
 * must show an instance or session to compare), from the executing instance
 * that records it, and from the run's controller. The rule is executor
 * independence, the reviewer's, so a fresh child in the controller's session
 * is independent when both name different instances. Where one session
 * matched and only one side names an instance, the two cannot be told
 * apart, which is refused as unproven rather than as the controller.
 */
const assertDeciderIndependent = (
  decider: RuntimeIdentity,
  coverage: HeadCoverage,
  controllers: readonly RuntimeIdentity[]
): void => {
  if (
    uniqueAuthors(coverage, coverage.recordedAuthors).some(
      (author) => executorIndependence(decider, author) === "same"
    )
  ) {
    refuseDecision(
      "decider-is-author",
      "the decider is an author of this head; start a fresh instance that wrote none of it."
    );
  }
  for (const controller of controllers) {
    if (executorIndependence(decider, controller) !== "same") {
      continue;
    }
    if ((decider.instance === null) !== (controller.instance === null)) {
      refuseDecision(
        "independence-unproven",
        "the decider shares the controller's session, and only one of them names an instance; record the decider's instance, and record its answer from the controller's own session with --instance."
      );
    }
    refuseDecision(
      "decider-is-controller",
      "the decider is the instance recording the decision or the run's controller; start a fresh instance, and record its answer from the controller."
    );
  }
  if (
    [...uniqueAuthors(coverage), ...controllers].some(
      (other) => executorIndependence(decider, other) === "unknown"
    )
  ) {
    refuseDecision(
      "independence-unproven",
      "the decider, an author, or the recording controller reports neither an instance nor a session to compare; record the decider's instance, and pass --instance when the controller and decider share a session."
    );
  }
};

// The controller identities a decider must differ from: the executing one,
// and the session the run's lease binds, when there is one. The binding names
// no instance, so when the recorder runs in the bound session its own
// identity, with any --instance, is the controller's evidence; a
// session-only copy beside it would compare sessions and override it. From
// any other session the bound controller's instance is unknown.
const controllerIdentities = (
  commonGitDirectory: string,
  recorder: RuntimeIdentity
): RuntimeIdentity[] => {
  const lease = readLeaseFromCommonDirectory(commonGitDirectory);
  const session = lease ? readControllerBinding(lease)?.session : null;
  if (
    !session ||
    (recorder.session === session.sessionId &&
      recorder.harness === session.harness)
  ) {
    return [recorder];
  }
  return [
    recorder,
    {
      agent: null,
      harness: session.harness,
      instance: null,
      session: session.sessionId,
    },
  ];
};

const FIRST_LETTER = /^./u;

const decisionNext = (decision: CapDecisionRecord): string =>
  decision.outcome === "ask-user"
    ? `The decider says to ask: ${ASK_AT_CAP}.`
    : `${OUTCOME_STEPS[decision.outcome].replace(FIRST_LETTER, (first) => first.toUpperCase())} in this turn, and tell the user in one line why, with the override (for example: "${decision.reason}"). The decision grants no push, merge, deploy, migration, or install authority and skips no review.`;

// A retry of a recorded decision id: unchanged when the payload is the same,
// refused when it differs. Null for a new id.
const priorDecision = (
  state: CapDecisionsState,
  decisionId: string,
  key: string
): CapDecisionRecord | null => {
  for (const [proposalId, list] of Object.entries(state.decisions)) {
    const entry = list.find((item) => item.decisionId === decisionId);
    if (entry) {
      if (capDecisionKey(entry, proposalId) !== key) {
        refuseDecision(
          "decision-conflict",
          `decision ${decisionId} is already recorded with a different payload; use a new decision id.`
        );
      }
      return entry;
    }
  }
  return null;
};

// The setting in force must be `decide` with a decider this runtime can
// resolve; anything else asks the user.
const requireDecider = (
  authoring: Pick<RepositoryAuthoring, "capDecision" | "repairRequired">
): ResolvedCapDecider => {
  const { capDecision } = authoring;
  if (authoring.repairRequired) {
    refuseDecision(
      "authoring-repair",
      "an authoring sidecar is malformed; ask the owner to repair it, and ask the user meanwhile."
    );
  }
  if (capDecision.setting !== "decide" || capDecision.decider === null) {
    return refuseDecision(
      "cap-decision-ask",
      `the round-cap decision is ask (${capDecision.source.capDecision}); ${ASK_AT_CAP}.`
    );
  }
  if (
    capDecision.problems.length > 0 ||
    capDecision.decider.status === "unresolved"
  ) {
    refuseDecision(
      "decider-unresolved",
      `no decider can be resolved${capDecision.problems.length > 0 ? ` (${capDecision.problems.join("; ")})` : ""}; ${ASK_AT_CAP}.`
    );
  }
  return capDecision.decider;
};

// The rubric's limits the ledger can check: never ship past a blocking or
// ungraded finding (a reached cap means the latest round reported
// findings), and one automatic redesign per proposal.
const assertWithinRubric = (
  payload: CapDecisionPayload,
  round: ReviewAttempt,
  decisions: readonly CapDecisionRecord[]
): void => {
  if (
    payload.outcome === "ship-with-issues" &&
    (round.severities === undefined || round.severities.blocking > 0)
  ) {
    refuseDecision(
      "blocking-open",
      "shipping would leave a blocking or ungraded finding open; the rubric sends that to the user."
    );
  }
  if (
    payload.outcome === "redesign" &&
    decisions.some((entry) => entry.outcome === "redesign")
  ) {
    refuseDecision(
      "redesign-already-chosen",
      "this proposal already had its one automatic redesign; ask the user."
    );
  }
};

// What the gate judges: a decision already recorded, a decider's new answer
// with the identity recording it, or, before any decider has answered,
// whether the latest round can be decided at all.
type CapCandidate =
  | { kind: "new"; payload: CapDecisionPayload; recordedBy: RuntimeIdentity }
  | { decision: CapDecisionRecord; kind: "recorded" }
  | null;

interface CapGateInput {
  authoring: Pick<
    RepositoryAuthoring,
    "capDecision" | "effective" | "repairRequired"
  >;
  candidate: CapCandidate;
  commonGitDirectory: string;
  // The proposal's recorded decisions, oldest first.
  decisions: readonly CapDecisionRecord[];
  // The head the caller names: `--head` of record-decision or initialize.
  head: string;
  proposalId: string;
}

// The gate's head and round checks: the named head, and a recorded
// decision's, is the latest recorded one, and its latest round is at a
// reached cap, read that head, and is the round a recorded decision answers
// or one no other decision answers.
const gateRound = (
  ledger: ReviewLedger,
  input: CapGateInput
): {
  head: ProposalHead;
  others: readonly CapDecisionRecord[];
  round: ReviewAttempt;
} => {
  const { candidate, proposalId } = input;
  const proposal = ownValue(ledger.proposals, proposalId);
  const head = proposal ? ownValue(proposal.heads, input.head) : undefined;
  if (!(proposal && head)) {
    return refuseDecision(
      "authors-not-recorded",
      `run proposal record-authors for ${proposalId} at ${input.head} first.`
    );
  }
  const recorded = candidate?.kind === "recorded" ? candidate.decision : null;
  const latest = latestRecordedHead(proposal);
  for (const named of [input.head, recorded?.headRevision ?? input.head]) {
    if (named !== latest) {
      refuseDecision(
        "stale-head",
        `${named} is not the latest head recorded for ${proposalId}; review the latest head, whose rounds get their own decisions.`
      );
    }
  }
  const round = latestReviewRound(proposal.attempts);
  if (
    round === null ||
    reviewLoopStatus(
      proposal.attempts,
      input.authoring.effective.review.reviewLoop
    ).roundCap !== "reached"
  ) {
    return refuseDecision(
      "round-cap-not-reached",
      "the round cap is not reached; findings inside the change's goal are fixed without a decision."
    );
  }
  if (round.headRevision !== input.head) {
    refuseDecision(
      "stale-round",
      `the latest review round, ${round.attemptId}, read ${round.headRevision}, not ${input.head}, so its findings are not this head's; review ${input.head} again, and decide its round by its own findings.`
    );
  }
  if (recorded && recorded.roundAttemptId !== round.attemptId) {
    refuseDecision(
      "round-superseded",
      `round ${round.attemptId} came after the round it answers and needs its own decision; start a fresh decider as initialize's reviewer.loop says, and record its answer under a new decision id.`
    );
  }
  const others = recorded
    ? input.decisions.filter(
        (entry) => entry.decisionId !== recorded.decisionId
      )
    : input.decisions;
  const decided = others.find(
    (entry) => entry.roundAttemptId === round.attemptId
  );
  if (decided) {
    refuseDecision(
      "decision-conflict",
      `round ${round.attemptId} already has decision ${decided.decisionId}; the next round past the cap gets its own.`
    );
  }
  return { head, others, round };
};

/**
 * The one gate every round-cap decision passes, before it is recorded and
 * each time it would be acted on: `proposal record-decision`, a retry of
 * one, and initialize's `reviewer.loop`. The setting in force is `decide`
 * with a decider that resolves; the named head, and the decision's own, is
 * the proposal's latest recorded head; its latest round is at a reached cap
 * and read that head, so a delayed review of an older head never supplies
 * the grades; a recorded decision answers that round, and a new one finds it
 * undecided; the head's coverage is complete; the decider reported its
 * harness and model ID and is independent of every author and the
 * controller; and the rubric allows the outcome against that round's
 * grades. It refuses with a reason code, and changes nothing.
 */
const assertCapGate = (
  ledger: ReviewLedger,
  input: CapGateInput
): { decider: ResolvedCapDecider; round: ReviewAttempt } => {
  const decider = requireDecider(input.authoring);
  const { head, others, round } = gateRound(ledger, input);
  const coverage = headCoverage(ledger, head.commits);
  if (!coverageDecision(head, coverage).covered) {
    refuseDecision(
      "coverage-incomplete",
      "the head's authors are not fully recorded or waived, so the decider's independence cannot be checked; record or waive them first."
    );
  }
  const { candidate } = input;
  if (candidate === null) {
    return { decider, round };
  }
  const answer =
    candidate.kind === "recorded" ? candidate.decision : candidate.payload;
  const recordedBy =
    candidate.kind === "recorded"
      ? candidate.decision.recordedBy
      : candidate.recordedBy;
  if (
    reportedHarness(answer.decider.harness) === null ||
    reportedModelId(answer.decider.agent) === null
  ) {
    refuseDecision(
      "decider-identity-missing",
      `the decider must report its harness and the model ID it ran. ${MODEL_ID_REQUIRED}`
    );
  }
  assertDeciderIndependent(
    answer.decider,
    coverage,
    controllerIdentities(input.commonGitDirectory, recordedBy)
  );
  assertWithinRubric(answer, round, others);
  return { decider, round };
};

interface CapGateFailure {
  code: string;
  // The code and its explanation, as a refusal prints them.
  reason: string;
}

const REASON_CODE = /^([a-z-]+): /u;

/** The gate's verdict without throwing: null when it passes. */
const capDecisionValidity = (
  ledger: ReviewLedger,
  input: CapGateInput
): CapGateFailure | null => {
  try {
    assertCapGate(ledger, input);
    return null;
  } catch (error) {
    if (!(error instanceof SimpleChangesError)) {
      throw error;
    }
    return {
      code: REASON_CODE.exec(error.message)?.[1] ?? "refused",
      reason: error.message,
    };
  }
};

// Reasons whose own text names the step that comes first: review or record
// the latest head, or follow the latest round, after which the gate runs
// again. Under any other a recorded decision keeps its round, which gets no
// second decision, so the user is asked unless the reason already says so.
const CAP_WAIT_CODES = new Set([
  "authors-not-recorded",
  "coverage-incomplete",
  "round-superseded",
  "stale-head",
  "stale-round",
]);
const CAP_ASK_CODES = new Set([
  "authoring-repair",
  "cap-decision-ask",
  "decider-unresolved",
]);

/**
 * The step after a recorded decision the gate rejects: never its outcome.
 * The decision stays in the ledger as history.
 */
const rejectedDecisionNext = (
  decisionId: string,
  failure: CapGateFailure
): string => {
  const lead = `Decision ${decisionId} is recorded but no longer applies, so do not carry it out`;
  return CAP_WAIT_CODES.has(failure.code) || CAP_ASK_CODES.has(failure.code)
    ? `${lead}: ${failure.reason}`
    : `${lead} (${failure.code}); its round keeps that decision and gets no other, so ${ASK_AT_CAP}.`;
};

// Set when the decider ran other than the configured target: another
// harness, or in the same one a model ID that differs canonically from a
// configured model ID. A sentinel is the decider's to resolve, so any model
// ID it reports satisfies it.
const deciderDisclosure = (
  decision: Pick<CapDecisionRecord, "decider" | "requested">
): string | null => {
  const { decider, requested } = decision;
  const sameModel =
    requested.model === FAST_CAPABLE ||
    requested.model === MOST_CAPABLE ||
    (canonicalModelId(requested.model) !== null &&
      canonicalModelId(requested.model) === canonicalModelId(decider.agent));
  return decider.harness === requested.harness && sameModel
    ? null
    : `Configured ${requested.model} in ${requested.harness}; the decider reported ${decider.agent} in ${decider.harness}.`;
};

const appendDecision = (
  ledger: ReviewLedger,
  proposalId: string,
  decision: CapDecisionRecord
): void => {
  ledger.extensions ??= {};
  const root = ledger.extensions;
  const lists = (root[CAP_DECISIONS_KEY] ?? {}) as Record<
    string,
    CapDecisionRecord[]
  >;
  lists[proposalId] = [...(ownValue(lists, proposalId) ?? []), decision];
  root[CAP_DECISIONS_KEY] = lists;
};

/**
 * `proposal record-decision`: records the round-cap decision a fresh agent
 * instance made, in the ledger root's `extensions.capDecisions`, once the
 * shared gate (`assertCapGate`) passes it: `decide` in force (a request may
 * turn that into `ask`), the named head the latest recorded one, its latest
 * round at a reached cap and of that head, coverage complete or waived, an
 * independent decider that reported the model ID it ran, and an outcome the
 * rubric allows. One decision per round; idempotent on `decisionId`, where a
 * retry runs the same gate before repeating the step.
 */
export const recordCapDecision = (
  input: RecordCapDecisionInput
): RecordCapDecisionResult => {
  const proposalId = requireProposalId(input.proposalId, input.repositoryPath);
  const decisionId = input.decisionId.trim().toLowerCase();
  if (!isUuid(decisionId)) {
    throw new SimpleChangesError(
      "--decision-id must be a UUID.",
      EXIT_CODES.usage
    );
  }
  const payload = parseCapDecisionReceipt(input.receipt);
  const recorder = executingIdentity(input, "proposal record-decision");
  const cwd = input.repositoryPath;
  const { commonGitDirectory } = locateRepository(cwd).repository;
  const ledgerPath = reviewLedgerPath(commonGitDirectory);
  return withLedgerTransaction(
    commonGitDirectory,
    "proposal record-decision",
    (ledger) => {
      // Read under the loop lock, like record-review's settings.
      const authoring =
        input.authoring ??
        resolveRepositoryAuthoring(primaryCheckoutOf(cwd), {
          ...(input.request === undefined ? {} : { request: input.request }),
        });
      const head = resolveCommit(cwd, input.head, "--head");
      const state = readCapDecisions(ledger);
      if (state.errors.length > 0) {
        refuseDecision(
          "cap-decisions-unreadable",
          `the recorded decisions cannot be read (${state.errors.join("; ")}); ask the owner to repair the ledger.`
        );
      }
      const prior = priorDecision(
        state,
        decisionId,
        capDecisionKey({ ...payload, headRevision: head }, proposalId)
      );
      const gate = {
        authoring,
        commonGitDirectory,
        decisions: ownValue(state.decisions, proposalId) ?? [],
        head,
        proposalId,
      };
      if (prior) {
        // Like a review retry, storage stays as recorded, but the step is
        // given only when the decision passes the gate now.
        const failure = capDecisionValidity(ledger, {
          ...gate,
          candidate: { decision: prior, kind: "recorded" },
        });
        return {
          currentValidity: {
            reason: failure?.reason ?? null,
            valid: failure === null,
          },
          decision: prior,
          disclosure: deciderDisclosure(prior),
          ledgerPath,
          next:
            failure === null
              ? decisionNext(prior)
              : rejectedDecisionNext(prior.decisionId, failure),
          status: "unchanged" as const,
        };
      }
      const { decider, round } = assertCapGate(ledger, {
        ...gate,
        candidate: { kind: "new", payload, recordedBy: recorder.identity },
      });
      const decision: CapDecisionRecord = {
        ...payload,
        decisionId,
        headRevision: head,
        recordedAt: new Date().toISOString(),
        recordedBy: recorder.identity,
        requested: {
          effort: decider.effort,
          harness: decider.harness,
          model: decider.model,
        },
        roundAttemptId: round.attemptId,
      };
      appendDecision(ledger, proposalId, decision);
      return {
        currentValidity: { reason: null, valid: true },
        decision,
        disclosure: deciderDisclosure(decision),
        ledgerPath,
        next: decisionNext(decision),
        status: "recorded" as const,
      };
    },
    input.lockWait
  );
};

// ---------------------------------------------------------------------------
// proposal waive-coverage

export interface WaiveCoverageInput {
  authorsDigest: string;
  head: string;
  /** `--wait-lock`: wait this long for a busy loop lock instead of failing. */
  lockWait?: LoopLockWait;
  proposalId: string;
  /** `{ approvedBy, reason, unattributed, gaps }`. */
  receipt: unknown;
  repositoryPath: string;
}

export interface WaiveCoverageResult {
  covers: boolean;
  ledgerPath: string;
  outstanding: { gaps: Record<string, CommitGaps>; unattributed: string[] };
  status: "recorded" | "unchanged";
  waiver: CoverageWaiver;
}

const parseWaiverReceipt = (
  receipt: unknown
): Pick<
  CoverageWaiver,
  "approvedBy" | "gaps" | "ownerApproval" | "reason" | "unattributed"
> => {
  const checker = new Checker();
  if (checker.object(receipt, "receipt")) {
    checker.keys(
      receipt,
      [
        "approvedBy",
        "gaps",
        "reason",
        "unattributed",
        ...(Object.hasOwn(receipt, "ownerApproval") ? ["ownerApproval"] : []),
      ],
      "receipt"
    );
    checker.check(
      isText(receipt.approvedBy, APPROVER_LIMIT),
      "receipt.approvedBy",
      "must name the owner who approved the waiver"
    );
    checker.check(
      isText(receipt.reason, REASON_LIMIT),
      "receipt.reason",
      "must give the reason"
    );
    if (Object.hasOwn(receipt, "ownerApproval")) {
      checker.check(
        hasHistoricalSignatureShape(receipt.ownerApproval),
        "receipt.ownerApproval",
        "must contain a valid approval reference and detached signature"
      );
    }
    checker.shaList(receipt.unattributed, "receipt.unattributed");
    checker.gapMap(receipt.gaps, "receipt.gaps");
  }
  if (checker.errors.length > 0 || !isRecord(receipt)) {
    throw new SimpleChangesError(
      `Invalid waive-coverage receipt: ${checker.errors.join("; ")}`,
      EXIT_CODES.validation,
      { guard: "waiver-receipt-invalid" }
    );
  }
  const gaps = receipt.gaps as Record<string, CommitGaps>;
  return {
    ...(hasHistoricalSignatureShape(receipt.ownerApproval)
      ? { ownerApproval: { ...receipt.ownerApproval } }
      : {}),
    approvedBy: (receipt.approvedBy as string).trim(),
    gaps: Object.fromEntries(
      Object.entries(gaps)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([commit, value]) => [
          commit,
          sortedGaps(value.unresolvedSources, value.uncoveredEdits),
        ])
    ),
    reason: (receipt.reason as string).trim(),
    unattributed: [...(receipt.unattributed as string[])].sort(),
  };
};

const assertWaiverNamesOutstanding = (
  named: Pick<CoverageWaiver, "gaps" | "unattributed">,
  coverage: HeadCoverage
): void => {
  const stray = [
    ...named.unattributed.filter(
      (commit) => !coverage.unattributed.includes(commit)
    ),
    ...Object.entries(named.gaps).flatMap(([commit, gaps]) => {
      const open = ownValue(coverage.gaps, commit) ?? sortedGaps([], []);
      return [
        ...gaps.unresolvedSources.filter(
          (sha) => !open.unresolvedSources.includes(sha)
        ),
        ...gaps.uncoveredEdits.filter(
          (sha) => !open.uncoveredEdits.includes(sha)
        ),
      ].map((sha) => `${commit}:${sha}`);
    }),
  ];
  const namesSomething =
    named.unattributed.length > 0 ||
    Object.values(named.gaps).some((gaps) => hasGaps(gaps));
  if (stray.length > 0 || !namesSomething) {
    throw new SimpleChangesError(
      stray.length > 0
        ? `The waiver names items that are not outstanding on this head: ${stray.join(", ")}. Name exactly the outstanding unattributed commits and gaps.`
        : "The waiver names nothing; list the outstanding unattributed commits and gaps it covers.",
      EXIT_CODES.validation,
      { guard: "waiver-receipt-invalid" }
    );
  }
};

const assertHistoricalOwnerApproval = (
  named: ReturnType<typeof parseWaiverReceipt>,
  cwd: string,
  proposal: string,
  head: string,
  record: ProposalHead,
  coverage: HeadCoverage
): void => {
  const policy = readHistoricalImportPolicy(cwd, record.base);
  if (
    !named.ownerApproval &&
    (policy === undefined ||
      (policy && !touchesHistoricalImports(policy.imports, named)))
  ) {
    return;
  }
  if (
    policy &&
    verifiesHistoricalOwner(
      policy,
      {
        approvedBy: named.approvedBy,
        authorsDigest: coverage.authorsDigest,
        head,
        proposal,
        reason: named.reason,
        target: record.base,
        unknownImports: [...named.unattributed].sort(),
      },
      named.ownerApproval
    ) &&
    Object.keys(named.gaps).length === 0 &&
    Object.keys(coverage.gaps).length === 0 &&
    named.unattributed.length === coverage.unattributed.length &&
    new Set(named.unattributed).size === named.unattributed.length &&
    coverage.unattributed.every(
      (sha) => named.unattributed.includes(sha) && policy.imports.includes(sha)
    )
  ) {
    if (
      observeHistoricalProtectedTarget(cwd, proposal, head, record.base) ===
      record.base
    ) {
      return;
    }
    throw new SimpleChangesError(
      "Historical owner signature is valid, but independent protected-target proof is unavailable. Ordinary waivers cannot replace it.",
      EXIT_CODES.unsafe,
      { guard: "waiver-receipt-invalid" }
    );
  }
  throw new SimpleChangesError(
    "Historical coverage requires the protected target owner's exact detached approval for all and only these imported SHAs, with no replay gaps.",
    EXIT_CODES.validation,
    { guard: "waiver-receipt-invalid" }
  );
};

/**
 * `proposal waive-coverage`: records an owner's named, reasoned decision
 * before dispatch, bound to the proposal, the head, and the digest passed on
 * the command line, which must be the head's current digest. A waiver covers
 * only what it names and is stale the moment the digest changes.
 */
export const waiveProposalCoverage = (
  input: WaiveCoverageInput
): WaiveCoverageResult => {
  const proposalId = requireProposalId(input.proposalId, input.repositoryPath);
  if (!DIGEST_PATTERN.test(input.authorsDigest)) {
    throw new SimpleChangesError(
      "--authors-digest must be the head's 64-character authors digest.",
      EXIT_CODES.usage
    );
  }
  const named = parseWaiverReceipt(input.receipt);
  const cwd = input.repositoryPath;
  const { commonGitDirectory } = locateRepository(cwd).repository;
  return withLedgerTransaction(
    commonGitDirectory,
    "proposal waive-coverage",
    (ledger) => {
      const head = resolveCommit(cwd, input.head, "--head");
      const record = ownValue(
        ownValue(ledger.proposals, proposalId)?.heads ?? {},
        head
      );
      if (!record) {
        throw new SimpleChangesError(
          `authors-not-recorded: run proposal record-authors for ${proposalId} at ${head} first.`,
          EXIT_CODES.validation,
          { guard: "authors-not-recorded" }
        );
      }
      const coverage = headCoverage(ledger, record.commits);
      if (input.authorsDigest !== coverage.authorsDigest) {
        throw new SimpleChangesError(
          `--authors-digest is not the head's current digest (${coverage.authorsDigest}); the coverage changed, so review the outstanding items again.`,
          EXIT_CODES.validation,
          { guard: "authors-digest-stale" }
        );
      }
      assertWaiverNamesOutstanding(named, coverage);
      assertHistoricalOwnerApproval(
        named,
        cwd,
        proposalId,
        head,
        record,
        coverage
      );
      const existing = record.waivers.find(
        (item) =>
          item.authorsDigest === coverage.authorsDigest &&
          item.approvedBy === named.approvedBy &&
          item.reason === named.reason &&
          sha256Json(item.ownerApproval ?? null) ===
            sha256Json(named.ownerApproval ?? null) &&
          JSON.stringify(item.unattributed) ===
            JSON.stringify(named.unattributed) &&
          JSON.stringify(item.gaps) === JSON.stringify(named.gaps)
      );
      const waiver: CoverageWaiver = existing ?? {
        ...named,
        authorsDigest: coverage.authorsDigest,
        recordedAt: new Date().toISOString(),
        waiverId: randomUUID(),
      };
      if (!existing) {
        record.waivers.push(waiver);
      }
      const remaining = coverage.unattributed.filter(
        (commit) => !waiver.unattributed.includes(commit)
      );
      const outstandingGaps = Object.fromEntries(
        Object.entries(coverage.gaps)
          .map(([commit, gaps]): [string, CommitGaps] => {
            const covered = ownValue(waiver.gaps, commit) ?? sortedGaps([], []);
            return [
              commit,
              sortedGaps(
                gaps.unresolvedSources.filter(
                  (sha) => !covered.unresolvedSources.includes(sha)
                ),
                gaps.uncoveredEdits.filter(
                  (sha) => !covered.uncoveredEdits.includes(sha)
                )
              ),
            ];
          })
          .filter(([, gaps]) => hasGaps(gaps))
      );
      return {
        covers: waiverCovers(waiver, coverage),
        ledgerPath: reviewLedgerPath(commonGitDirectory),
        outstanding: { gaps: outstandingGaps, unattributed: remaining },
        status: existing ? ("unchanged" as const) : ("recorded" as const),
        waiver,
      };
    },
    input.lockWait
  );
};

// ---------------------------------------------------------------------------
// Resume and finalization

export interface ResumedReviewAttempt {
  accepted: boolean;
  attemptId: string;
  headRevision: string;
  /** True only for an accepted attempt that still passes the gate now. */
  revalidated: boolean;
  revalidationReason: string | null;
  verdict: ReviewVerdict;
}

export interface ResumedReviewProposal {
  attempts: ResumedReviewAttempt[];
  authorsDigest: string | null;
  covered: boolean;
  /** Any attempt reported findings, so an escalation floor applies. */
  findingsRecorded: boolean;
  latestHead: string | null;
  proposalId: string;
  reviewedAttemptId: string | null;
}

export interface ReviewLedgerResumeState {
  errors: string[];
  path: string;
  proposals: ResumedReviewProposal[];
  reason: LedgerProblem | null;
  state: ReviewLedgerState["state"];
}

const historicalAttemptExtension = (
  historical: HistoricalCoverageAudit | undefined
) =>
  historical ? { extensions: { historicalImportCoverage: historical } } : {};

const revalidateAttempt = (
  ledger: ReviewLedger,
  proposalId: string,
  latestHead: string | null,
  attempt: ReviewAttempt,
  settings: {
    adversarial: boolean;
    historicalProviderReads?: "disabled";
    repairRequired: boolean;
    repositoryRoot: string;
  }
): ResumedReviewAttempt => {
  const summary = {
    accepted: attempt.accepted,
    attemptId: attempt.attemptId,
    headRevision: attempt.headRevision,
    verdict: attempt.verdict,
  };
  if (!attempt.accepted) {
    return {
      ...summary,
      revalidated: false,
      revalidationReason: attempt.acceptanceReason,
    };
  }
  const decision = evaluateReviewAcceptance({
    ...settings,
    attempt,
    currentHead: latestHead ?? attempt.headRevision,
    ledger,
    proposalId,
    waiverId: attempt.coverageWaiverId,
  });
  let reason: string | null = decision.acceptanceReason;
  if (reason === null && decision.authorsDigest !== attempt.authorsDigest) {
    reason = "authors-digest-changed";
  } else if (
    reason === null &&
    sha256Json(attempt.extensions?.historicalImportCoverage ?? null) !==
      sha256Json(decision.historicalCoverage ?? null)
  ) {
    reason = "historical-approval-missing-or-stale";
  }
  return {
    ...summary,
    revalidated: reason === null,
    revalidationReason: reason,
  };
};

// The primary checkout holds the repository sidecar: the first non-bare
// entry Git lists, exactly as inventory resolves it.
export const primaryCheckoutOf = (cwd: string): string => {
  const blocks = runGit(cwd, ["worktree", "list", "--porcelain"]).stdout.split(
    BLANK_LINE
  );
  for (const block of blocks) {
    const lines = block.split(LINE_SEPARATOR);
    const path = lines
      .find((line) => line.startsWith("worktree "))
      ?.slice("worktree ".length);
    if (path && !lines.includes("bare")) {
      return path;
    }
  }
  return cwd;
};

const authoringSettings = (
  primaryCheckout: string,
  authoring:
    | Pick<RepositoryAuthoring, "effective" | "repairRequired">
    | undefined,
  request?: AuthoringSidecar
): { adversarial: boolean; repairRequired: boolean } => {
  try {
    const resolved =
      authoring ??
      resolveRepositoryAuthoring(primaryCheckout, {
        ...(request === undefined ? {} : { request }),
      });
    return {
      // A request only tightens (design 2.3 rule 6): the resolver already
      // combined it with the saved settings by the stricter value.
      adversarial: resolved.effective.review.adversarial,
      repairRequired: resolved.repairRequired,
    };
  } catch {
    // An unreadable preference fails closed: nothing is revalidated.
    return { adversarial: true, repairRequired: true };
  }
};

/**
 * `loop start --mode resume` loads the ledger under the loop lock it already
 * holds and revalidates every accepted attempt against each proposal's latest
 * recorded head and its recomputed digest; anything that fails needs a fresh
 * review. A malformed ledger is reported, never repaired, and never blocks
 * the resume itself.
 */
export const loadReviewLedgerForResume = (
  lock: HeldLoopLock,
  primaryCheckout: string,
  options: {
    authoring?: Pick<RepositoryAuthoring, "effective" | "repairRequired">;
    /**
     * The run's `--authoring-request`: revalidation then uses the request
     * combined with the saved settings, so a request-tightened run has one
     * gate (design 5.5, "One gate per run"). Nothing about it is persisted.
     */
    request?: AuthoringSidecar;
  } = {}
): ReviewLedgerResumeState => {
  heldLoopLock(lock.commonGitDirectory, lock.operation);
  const current = readReviewLedger(lock.commonGitDirectory);
  const base = {
    errors: current.errors,
    path: current.path,
    reason: current.reason,
    state: current.state,
  };
  if (current.state !== "valid") {
    return { ...base, proposals: [] };
  }
  const settings = authoringSettings(
    primaryCheckout,
    options.authoring,
    options.request
  );
  const proposals = Object.entries(current.ledger.proposals).map(
    ([proposalId, proposal]): ResumedReviewProposal => {
      const latestHead = latestRecordedHead(proposal);
      const record = latestHead
        ? ownValue(proposal.heads, latestHead)
        : undefined;
      const coverage = record
        ? headCoverage(current.ledger, record.commits)
        : null;
      const attempts = proposal.attempts.map((attempt) =>
        revalidateAttempt(current.ledger, proposalId, latestHead, attempt, {
          ...settings,
          repositoryRoot: primaryCheckout,
        })
      );
      const reviewed = [...attempts]
        .reverse()
        .find(
          (attempt) =>
            attempt.revalidated &&
            attempt.verdict === "clean" &&
            attempt.headRevision === latestHead
        );
      return {
        attempts,
        authorsDigest: coverage?.authorsDigest ?? null,
        covered: Boolean(
          record && coverage && coverageDecision(record, coverage).covered
        ),
        findingsRecorded: proposal.attempts.some(
          (attempt) => attempt.verdict === "findings"
        ),
        latestHead,
        proposalId,
        reviewedAttemptId: reviewed?.attemptId ?? null,
      };
    }
  );
  return { ...base, proposals };
};

/** A proposal's latest recorded head and the clean review that covers it. */
export interface ReviewedProposalHead {
  attemptId: string;
  authorsDigest: string;
  /** The base `record-authors` recorded: the review covered `base..head`. */
  base: string;
  /** Recorded inventory, to be checked against Git before advancing a target. */
  commits: readonly string[];
  head: string;
  proposalId: string;
}

export interface ReviewedProposalHeads {
  /** Heads an accepted clean attempt still covers under the run's gate. */
  heads: ReviewedProposalHead[];
  /**
   * Heads covered only under the saved settings, set aside because no
   * request was given and the saved gate is not adversarial, so the run's
   * request may have made it adversarial at resume.
   */
  needRequest: ReviewedProposalHead[];
}

/**
 * Each proposal whose latest recorded head an accepted clean attempt still
 * covers, revalidated exactly as `loop start --mode resume` revalidates it:
 * the saved settings combined with the run's `--authoring-request` by the
 * stricter value, with nothing persisted. Without a request, finalize cannot
 * tell what resume enforced; a request only ever makes the gate
 * adversarial, so a non-adversarial saved gate is judged adversarially and
 * an attempt that passes only the saved gate is set aside in `needRequest`.
 * `loop finalize` reads it under the loop lock it holds. An absent or
 * malformed ledger, or unreadable preferences, cover nothing.
 */
export const reviewedProposalHeads = (
  lock: HeldLoopLock,
  primaryCheckout: string,
  options: {
    request?: AuthoringSidecar;
    historicalProviderReads?: "disabled";
  } = {}
): ReviewedProposalHeads => {
  heldLoopLock(lock.commonGitDirectory, lock.operation);
  const current = readReviewLedger(lock.commonGitDirectory);
  if (current.state !== "valid") {
    return { heads: [], needRequest: [] };
  }
  // The gate resume applies: the saved settings, combined with the request
  // when one is given, exactly as `loadReviewLedgerForResume` resolves them.
  const resumeGate = authoringSettings(
    primaryCheckout,
    undefined,
    options.request
  );
  const requestUnknown =
    options.request === undefined && !resumeGate.adversarial;
  const gate = requestUnknown
    ? { ...resumeGate, adversarial: true }
    : resumeGate;
  const heads: ReviewedProposalHead[] = [];
  const needRequest: ReviewedProposalHead[] = [];
  for (const [proposalId, proposal] of Object.entries(
    current.ledger.proposals
  )) {
    const head = latestRecordedHead(proposal);
    const record = head ? ownValue(proposal.heads, head) : undefined;
    if (!(head && record)) {
      continue;
    }
    const reviewedUnder = (settings: typeof gate) =>
      [...proposal.attempts].reverse().find(
        (attempt) =>
          attempt.verdict === "clean" &&
          attempt.headRevision === head &&
          attempt.authorsDigest === record.authorsDigest &&
          revalidateAttempt(current.ledger, proposalId, head, attempt, {
            ...settings,
            ...(options.historicalProviderReads === undefined
              ? {}
              : { historicalProviderReads: options.historicalProviderReads }),
            repositoryRoot: primaryCheckout,
          }).revalidated
      );
    const covered = (attempt: ReviewAttempt): ReviewedProposalHead => ({
      attemptId: attempt.attemptId,
      authorsDigest: attempt.authorsDigest,
      base: record.base,
      commits: record.commits,
      head,
      proposalId,
    });
    const reviewed = reviewedUnder(gate);
    if (reviewed) {
      heads.push(covered(reviewed));
      continue;
    }
    const savedOnly = requestUnknown ? reviewedUnder(resumeGate) : undefined;
    if (savedOnly) {
      needRequest.push(covered(savedOnly));
    }
  }
  return { heads, needRequest };
};

export type ReviewAttemptSummary = Pick<
  ReviewAttempt,
  | "acceptanceReason"
  | "accepted"
  | "attemptId"
  | "effort"
  | "effortSource"
  | "findingsCount"
  | "headRevision"
  | "recordedAt"
  | "verdict"
>;

export interface ReviewAttemptsReport {
  errors: string[];
  path: string;
  proposals: { attempts: ReviewAttemptSummary[]; proposalId: string }[];
  /** Attempts recorded at or after this time (the run's start) are listed. */
  since: string;
  state: "valid" | "malformed";
}

/**
 * The review attempts a finalization receipt lists: every attempt recorded
 * since the run started, per proposal. Null when no ledger exists, so a run
 * that never touched the ledger keeps its receipt shape.
 */
export const reviewAttemptsForFinalization = (
  commonGitDirectory: string,
  since: string
): ReviewAttemptsReport | null => {
  const current = readReviewLedger(commonGitDirectory);
  if (current.state === "absent") {
    return null;
  }
  const start = Date.parse(since);
  const proposals = Object.entries(current.ledger.proposals)
    .map(([proposalId, proposal]) => ({
      attempts: proposal.attempts
        .filter((attempt) => !(Date.parse(attempt.recordedAt) < start))
        .map((attempt) => ({
          acceptanceReason: attempt.acceptanceReason,
          accepted: attempt.accepted,
          attemptId: attempt.attemptId,
          effort: attempt.effort,
          effortSource: attempt.effortSource,
          findingsCount: attempt.findingsCount,
          headRevision: attempt.headRevision,
          recordedAt: attempt.recordedAt,
          verdict: attempt.verdict,
        })),
      proposalId,
    }))
    .filter((proposal) => proposal.attempts.length > 0);
  return {
    errors: current.errors,
    path: current.path,
    proposals,
    since,
    state: current.state,
  };
};
