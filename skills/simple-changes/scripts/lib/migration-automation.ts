import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { ensureStateDirectory } from "./git-location.ts";
import { assertNoSymlinkAncestors } from "./path-safety.ts";
import type { MigrationTarget, RepoPolicy } from "./types.ts";

export interface MigrationOperation {
  contentDigest: string;
  revision: string;
}

export interface MigrationOperationSet {
  digest: string;
  operations: MigrationOperation[];
}

export interface MigrationApplyPlan extends MigrationOperationSet {
  adapter: string;
  command: string[];
  executableDigest: string;
  expiresAt: string;
  issuedAt: string;
  nonce: string;
  remoteLedger: MigrationOperationSet & {
    observedAt: string;
    target: MigrationTarget;
  };
  scope: "exact-listed-operations";
  target: MigrationTarget;
}

export interface MigrationReview {
  backupOrRollbackVerified: boolean;
  destructive: boolean;
  irreversible: boolean;
  lockHeavy: boolean;
  operations: MigrationOperationSet;
  postApplyVerificationPlanned: boolean;
  reviewed: boolean;
  routine: boolean;
  target: MigrationTarget;
  unboundedDataChange: boolean;
}

export type MigrationAutomationAction =
  | "review-required"
  | "request-target-authorization"
  | "request-apply-authorization"
  | "auto-apply"
  | "preserve";

export interface MigrationAutomationDecision {
  action: MigrationAutomationAction;
  authorizationDigest?: string;
  authorizedByPolicy: boolean;
  authorizedCommand?: string[];
  authorizedExecutableDigest?: string;
  authorizedOperations: MigrationOperation[];
  reason: string;
}

const sameTarget = (left: MigrationTarget, right: MigrationTarget): boolean =>
  left.provider === right.provider &&
  left.project === right.project &&
  left.environment === right.environment;

const targetLabel = (target: MigrationTarget): string =>
  `${target.provider}/${target.project}/${target.environment}`;

const exactCommandArguments = (
  operations: MigrationOperation[],
  target: MigrationTarget
): string[] => [
  "apply-exact",
  "--target",
  targetLabel(target),
  ...canonicalOperations(operations).flatMap((operation) => [
    "--revision",
    operation.revision,
    "--digest",
    operation.contentDigest,
  ]),
];

const commandIsExact = (applyPlan: MigrationApplyPlan): boolean => {
  if (applyPlan.adapter !== "exact-operation-argv-v1") {
    return false;
  }
  const [executable, ...arguments_] = applyPlan.command;
  return (
    Boolean(executable && isAbsolute(executable)) &&
    JSON.stringify(arguments_) ===
      JSON.stringify(
        exactCommandArguments(applyPlan.operations, applyPlan.target)
      )
  );
};

const executableDigestMatches = (applyPlan: MigrationApplyPlan): boolean => {
  const [executable] = applyPlan.command;
  if (!(executable && isAbsolute(executable))) {
    return false;
  }
  let descriptor: number | null = null;
  try {
    const resolvedExecutable = realpathSync(executable);
    // biome-ignore-start lint/suspicious/noBitwiseOperators: POSIX open flags are a bitmask.
    const openFlags =
      constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);
    // biome-ignore-end lint/suspicious/noBitwiseOperators: POSIX open flags are a bitmask.
    descriptor = openSync(resolvedExecutable, openFlags);
    const status = fstatSync(descriptor);
    return (
      status.isFile() &&
      createHash("sha256").update(readFileSync(descriptor)).digest("hex") ===
        applyPlan.executableDigest
    );
  } catch {
    return false;
  } finally {
    if (descriptor !== null) {
      closeSync(descriptor);
    }
  }
};

const canonicalOperations = (
  operations: MigrationOperation[]
): MigrationOperation[] =>
  [...operations].sort((left, right) =>
    left.revision.localeCompare(right.revision)
  );

export const migrationOperationDigest = (
  operations: MigrationOperation[]
): string =>
  createHash("sha256")
    .update(JSON.stringify(canonicalOperations(operations)))
    .digest("hex");

const exactOperationSet = (
  reviewed: MigrationOperationSet,
  pending: MigrationOperationSet
): boolean => {
  const reviewedOperations = canonicalOperations(reviewed.operations);
  const pendingOperations = canonicalOperations(pending.operations);
  return (
    reviewed.digest === migrationOperationDigest(reviewedOperations) &&
    pending.digest === migrationOperationDigest(pendingOperations) &&
    reviewed.digest === pending.digest &&
    JSON.stringify(reviewedOperations) === JSON.stringify(pendingOperations)
  );
};

const REMOTE_LEDGER_MAX_AGE_MS = 5 * 60 * 1000;
const APPLY_PLAN_MAX_VALIDITY_MS = 15 * 60 * 1000;

const applyPlanBindingFailure = (
  applyPlan: MigrationApplyPlan,
  nowMs: number
): string | null => {
  const issuedAt = Date.parse(applyPlan.issuedAt);
  const expiresAt = Date.parse(applyPlan.expiresAt);
  const observedAt = Date.parse(applyPlan.remoteLedger.observedAt);
  if (
    !(
      Number.isFinite(issuedAt) &&
      Number.isFinite(expiresAt) &&
      Number.isFinite(observedAt)
    )
  ) {
    return "The apply plan carries an unreadable issuedAt, expiresAt, or remote-ledger observedAt timestamp; regenerate the plan with valid ISO date-times.";
  }
  if (issuedAt > nowMs) {
    return "The apply plan is timestamped in the future; fix the clock skew and regenerate the plan.";
  }
  if (observedAt > nowMs) {
    return "The remote-ledger observation is timestamped in the future; fix the clock skew and capture a fresh ledger.";
  }
  if (nowMs - observedAt > REMOTE_LEDGER_MAX_AGE_MS) {
    return "The remote-ledger observation is older than 5 minutes; capture a fresh ledger and regenerate the plan.";
  }
  if (expiresAt <= nowMs) {
    return "The apply plan has expired; regenerate a fresh plan from current evidence.";
  }
  if (expiresAt - issuedAt > APPLY_PLAN_MAX_VALIDITY_MS) {
    return "The apply plan validity window is longer than 15 minutes; issue a shorter-lived plan.";
  }
  if (!applyPlan.nonce.trim()) {
    return "The apply plan nonce is empty; regenerate the plan with a unique nonce.";
  }
  if (!applyPlan.adapter.trim()) {
    return "The apply plan adapter is empty; regenerate the plan with its exact adapter identity.";
  }
  if (
    applyPlan.command.length === 0 ||
    applyPlan.command.some((argument) => !argument.trim())
  ) {
    return "The apply plan command is empty or contains a blank argument; regenerate the exact command.";
  }
  if (!commandIsExact(applyPlan)) {
    return "The apply plan command is not the exact per-operation argv for the reviewed operations; regenerate exact execution evidence.";
  }
  if (!executableDigestMatches(applyPlan)) {
    return "The apply plan executable is missing or no longer matches the recorded digest; regenerate exact execution evidence.";
  }
  return null;
};

const hardExclusions = (review: MigrationReview): string[] => {
  const exclusions: string[] = [];
  if (review.destructive) {
    exclusions.push("destructive or data-deleting operations");
  }
  if (review.irreversible) {
    exclusions.push("an irreversible migration");
  }
  if (review.lockHeavy) {
    exclusions.push("lock-heavy operations");
  }
  if (review.unboundedDataChange) {
    exclusions.push("an unbounded data change or backfill");
  }
  if (!review.backupOrRollbackVerified) {
    exclusions.push("missing verified backup or rollback evidence");
  }
  if (!review.postApplyVerificationPlanned) {
    exclusions.push("missing post-apply verification");
  }
  return exclusions;
};

export const decideMigrationAutomation = (
  policy: RepoPolicy,
  review: MigrationReview,
  pending: MigrationOperationSet,
  applyPlan: MigrationApplyPlan,
  now = new Date()
): MigrationAutomationDecision => {
  if (!review.reviewed) {
    return {
      action: "review-required",
      authorizedByPolicy: false,
      authorizedOperations: [],
      reason:
        "Review the exact pending migration operations before deciding whether they may be applied.",
    };
  }
  if (!exactOperationSet(review.operations, pending)) {
    return {
      action: "review-required",
      authorizedByPolicy: false,
      authorizedOperations: [],
      reason:
        "The reviewed migration identity does not match the exact fresh pending revision set; review the current operations again.",
    };
  }
  if (!exactOperationSet(pending, applyPlan)) {
    return {
      action: "review-required",
      authorizedByPolicy: false,
      authorizedOperations: [],
      reason:
        "The current apply plan is not scoped to exactly the reviewed pending operations; broad or changed apply commands require review and explicit authority.",
    };
  }
  if (
    !(
      sameTarget(review.target, applyPlan.target) &&
      sameTarget(review.target, applyPlan.remoteLedger.target) &&
      exactOperationSet(pending, applyPlan.remoteLedger)
    )
  ) {
    return {
      action: "review-required",
      authorizedByPolicy: false,
      authorizedOperations: [],
      reason:
        "The apply plan is not bound to a fresh remote ledger for the exact reviewed target.",
    };
  }
  const bindingFailure = applyPlanBindingFailure(applyPlan, now.getTime());
  if (bindingFailure) {
    return {
      action: "review-required",
      authorizedByPolicy: false,
      authorizedOperations: [],
      reason: bindingFailure,
    };
  }
  if (policy.migrationHandling === "never") {
    return {
      action: "preserve",
      authorizedByPolicy: false,
      authorizedOperations: [],
      reason:
        "Migration application is disabled by policy; preserve the reviewed migration and report it.",
    };
  }
  if (policy.migrationHandling === "ask-after-review") {
    return {
      action: "request-apply-authorization",
      authorizedByPolicy: false,
      authorizedOperations: [],
      reason:
        "The migration review passed, but policy requires approval before applying it to the exact reviewed target.",
    };
  }
  const targetAuthorized = policy.migrationTargets.some((target) =>
    sameTarget(target, review.target)
  );
  if (!targetAuthorized) {
    return {
      action: "request-target-authorization",
      authorizedByPolicy: false,
      authorizedOperations: [],
      reason: `The reviewed target ${targetLabel(review.target)} is not bound to the saved migration policy.`,
    };
  }
  const exclusions = hardExclusions(review);
  if (exclusions.length > 0) {
    return {
      action: "request-apply-authorization",
      authorizedByPolicy: false,
      authorizedOperations: [],
      reason: `Automatic apply is excluded because the review found ${exclusions.join(", ")}.`,
    };
  }
  if (
    policy.migrationHandling === "auto-apply-reviewed-routine" &&
    !review.routine
  ) {
    return {
      action: "request-apply-authorization",
      authorizedByPolicy: false,
      authorizedOperations: [],
      reason:
        "The migration passed review but is not routine, so this policy tier requires approval before apply.",
    };
  }
  return {
    action: "auto-apply",
    authorizationDigest: createHash("sha256")
      .update(
        JSON.stringify({
          adapter: applyPlan.adapter,
          command: applyPlan.command,
          executableDigest: applyPlan.executableDigest,
          expiresAt: applyPlan.expiresAt,
          nonce: applyPlan.nonce,
          operations: canonicalOperations(applyPlan.operations),
          remoteLedger: applyPlan.remoteLedger,
          target: applyPlan.target,
        })
      )
      .digest("hex"),
    authorizedByPolicy: true,
    authorizedCommand: [...applyPlan.command],
    authorizedExecutableDigest: applyPlan.executableDigest,
    authorizedOperations: canonicalOperations(applyPlan.operations),
    reason: review.routine
      ? "The exact target is bound and the reviewed migration meets every routine automatic-apply requirement."
      : "The exact target is bound and the migration passed the broader reviewed-eligible automatic-apply requirements.",
  };
};

const consumeMigrationAuthorization = (
  commonGitDirectory: string,
  decision: MigrationAutomationDecision
): string => {
  if (
    decision.action !== "auto-apply" ||
    !decision.authorizationDigest ||
    !decision.authorizedCommand
  ) {
    throw new SimpleChangesError(
      "Only an exact automatic migration authorization can be consumed.",
      EXIT_CODES.validation,
      { guard: "migration-authorization-inexact" }
    );
  }
  const directory = resolve(
    commonGitDirectory,
    "simple-changes",
    "migration-authorizations"
  );
  assertNoSymlinkAncestors(
    commonGitDirectory,
    "simple-changes/migration-authorizations"
  );
  ensureStateDirectory(commonGitDirectory, directory);
  const receiptPath = resolve(
    directory,
    `${decision.authorizationDigest}.json`
  );
  try {
    writeFileSync(
      receiptPath,
      `${JSON.stringify(
        {
          authorizationDigest: decision.authorizationDigest,
          command: decision.authorizedCommand,
          consumedAt: new Date().toISOString(),
          schemaVersion: 1,
        },
        null,
        2
      )}\n`,
      { encoding: "utf8", flag: "wx", mode: 0o600 }
    );
  } catch (error) {
    throw SimpleChangesError.withCause(
      "This migration authorization was already consumed or could not be recorded; regenerate fresh pending, review, ledger, nonce, and command evidence.",
      EXIT_CODES.unsafe,
      error,
      { guard: "migration-authorization-consumed" }
    );
  }
  return receiptPath;
};

export const applyMigrationAuthorization = (
  commonGitDirectory: string,
  repository: string,
  decision: MigrationAutomationDecision
): {
  authorizationDigest: string;
  exitCode: number;
  stderr: string;
  stdout: string;
} => {
  if (
    decision.action !== "auto-apply" ||
    !decision.authorizationDigest ||
    !decision.authorizedCommand ||
    !decision.authorizedExecutableDigest
  ) {
    throw new SimpleChangesError(
      "Only an exact automatic migration authorization can be applied.",
      EXIT_CODES.validation,
      { guard: "migration-authorization-inexact" }
    );
  }
  const [executable, ...arguments_] = decision.authorizedCommand;
  if (!executable) {
    throw new SimpleChangesError(
      "The exact migration executable is missing.",
      EXIT_CODES.validation,
      { guard: "migration-authorization-inexact" }
    );
  }
  const directory = resolve(
    commonGitDirectory,
    "simple-changes",
    "migration-authorizations"
  );
  assertNoSymlinkAncestors(
    commonGitDirectory,
    "simple-changes/migration-authorizations"
  );
  ensureStateDirectory(commonGitDirectory, directory);
  const executableBytes = readFileSync(executable);
  if (
    createHash("sha256").update(executableBytes).digest("hex") !==
    decision.authorizedExecutableDigest
  ) {
    throw new SimpleChangesError(
      "The migration adapter changed before execution; regenerate exact evidence.",
      EXIT_CODES.unsafe,
      { guard: "migration-authorization-inexact" }
    );
  }
  const snapshotPath = resolve(
    directory,
    `${decision.authorizationDigest}.adapter`
  );
  writeFileSync(snapshotPath, executableBytes, { flag: "wx", mode: 0o700 });
  chmodSync(snapshotPath, 0o700);
  try {
    consumeMigrationAuthorization(commonGitDirectory, decision);
    const result = spawnSync(snapshotPath, arguments_, {
      cwd: repository,
      encoding: "utf8",
      env: process.env,
      shell: false,
    });
    if (result.error) {
      throw SimpleChangesError.withCause(
        "The consumed exact migration adapter could not start.",
        EXIT_CODES.unsafe,
        result.error,
        { guard: "migration-adapter-failed" }
      );
    }
    const exitCode = result.status ?? EXIT_CODES.unsafe;
    if (exitCode !== 0) {
      throw new SimpleChangesError(
        `The consumed exact migration adapter failed with exit code ${exitCode}: ${result.stderr.trim()}`,
        EXIT_CODES.unsafe,
        { guard: "migration-adapter-failed" }
      );
    }
    return {
      authorizationDigest: decision.authorizationDigest,
      exitCode,
      stderr: result.stderr,
      stdout: result.stdout,
    };
  } finally {
    if (existsSync(snapshotPath)) {
      unlinkSync(snapshotPath);
    }
  }
};

export const migrationAuthorizationConsumed = (
  commonGitDirectory: string,
  authorizationDigest: string
): boolean =>
  existsSync(
    assertNoSymlinkAncestors(
      commonGitDirectory,
      `simple-changes/migration-authorizations/${authorizationDigest}.json`
    )
  );
