#!/usr/bin/env bun

import { createHash } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  realpathSync,
  type Stats,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { sleep, stdin } from "bun";
import {
  fetchGitLabRemoteInventory,
  RemoteInventoryFetchError,
} from "./adapters/gitlab-remote-inventory.ts";
import {
  type AuthorCoverage,
  authorCoverage,
  COVERAGE_NEXT_STEP,
  describeOutstanding,
  publicationCoverage,
} from "./lib/author-coverage.ts";
import {
  type AuthoringSidecar,
  authoringPaths,
  changelogsHarnessPrefill,
  detectHarnesses,
  type HarnessDefinition,
  loadHarnessDefinitions,
  parseAuthoringAnswer,
  parseAuthoringRequest,
  type RepositoryAuthoring,
  recordAuthoringAnswer,
  resolveRepositoryAuthoring,
  writeAuthoringSidecar,
} from "./lib/authoring.ts";
import {
  type AuthoringOnboardingContext,
  authoringCapDecisionNoticeQuestion,
  authoringReviewNoticeQuestion,
} from "./lib/authoring-onboarding.ts";
import { auditBranchReplacements } from "./lib/branch-audit.ts";
import { inspectChangelogCoordination } from "./lib/changelog-coordination.ts";
import { installClaimCommitHook } from "./lib/claimed-commit-hook.ts";
import {
  committedPreview,
  validateCommittedPreviewArguments,
} from "./lib/committed-preview.ts";
import {
  COMMUNICATION_STYLES,
  type CommunicationStyle,
  communicationPaths,
  isCommunicationStyle,
  resolveCommunication,
  writeCommunication,
} from "./lib/communication.ts";
import {
  buildCoordinationRequest,
  type CoordinationCapabilityProbe,
  probeCoordinationAdapter,
} from "./lib/coordination-adapter.ts";
import { EXIT_CODES, SimpleChangesError } from "./lib/errors.ts";
import { classifyFailure, NO_SPACE } from "./lib/failure-kind.ts";
import {
  blockerKindsByPriority,
  FINALIZE_INCOMPLETE_GUARD,
} from "./lib/finalization-next-step.ts";
import { createFork } from "./lib/fork.ts";
import { inspectPreset } from "./lib/full-self-drive.ts";
import {
  acknowledgedGuidance,
  CURRENT_GUIDANCE_VERSION,
  type GuidanceUpdateAction,
  type GuidanceUpdateContext,
} from "./lib/guidance-updates.ts";
import {
  currentHarnessSession,
  requireHarnessSession,
  resolveHarnessSession,
  selectInvocationHarness,
} from "./lib/harness-session.ts";
import {
  type IdentityReceipt,
  parseIdentityReceipt,
  receiptSession,
} from "./lib/identity-receipt.ts";
import { inspectIndependentMergeProvider } from "./lib/independent-merge-provider.ts";
import {
  type InitializationStatus,
  inspectInitialization,
} from "./lib/initialization.ts";
import {
  captureInventory,
  compareSnapshots,
  locateRepository,
} from "./lib/inventory.ts";
import { localDoctor, renderDoctor } from "./lib/local-doctor.ts";
import {
  acceptPausedWorktreeChange,
  adoptPausedWorktree,
  authorizeWorktreeRemoval,
  closeLoopTargetEquivalent,
  emergencyShippingStatus,
  endLoop,
  executeLoopMutation,
  finalizeLoop,
  grantLoopOverride,
  guardLoopMutation,
  holdScopedUnit,
  LOOP_LOCK_WAIT_DEFAULT_MS,
  LOOP_LOCK_WAIT_MAX_MS,
  type LoopEquivalenceEvidence,
  type LoopFinalizationHeldUnit,
  type LoopLockWait,
  LoopLockWaitError,
  loopLeasePath,
  loopManifestDigest,
  loopReplanStatus,
  loopStatus,
  markWorktreeResumeReady,
  OUTCOME_DRAFT_MARKER,
  prepareAgentWorktree,
  readControllerBinding,
  readLeaseFromCommonDirectory,
  readLoopLease,
  rebaselineLoopWorktrees,
  recordEmergencyShipping,
  recordRemoteBranchReconciliation,
  recordShipmentOutcome,
  recordShipmentScope,
  recoverLoopLock,
  recoverPostCleanupLoop,
  recoverStaleLoopLease,
  replanLoop,
  retainExcludedWorktree,
  retireAbsentWorktree,
  staleClaimRecoveryCommands,
  startLoop,
  takeoverLoop,
  turnEndReminder,
  verifyLoop,
  withLoopMutationLease,
  withLoopStateLock,
  withLoopStateLockWaiting,
} from "./lib/loop-lease.ts";
import {
  controllerLifecycle,
  currentTargetRevision,
  gitLabRemoteForTargetRef,
  REMOTE_RECONCILIATION_MODES,
  targetBranchForRef,
  targetUsesGitLab,
} from "./lib/loop-lease-core.ts";
import type {
  FinalizationRemoteReconciliation,
  LoopFinalizationQueued,
  LoopFinalizationResult,
} from "./lib/loop-lease-finalize.ts";
import {
  archiveLegacyResume,
  inspectLegacyResumeArchive,
} from "./lib/loop-lease-recovery.ts";
import {
  type FinalRemoteInventory,
  reconcileRemoteBranchesFromPages,
  reconciliationFailure,
} from "./lib/loop-lease-remote.ts";
import { worktreePreflight } from "./lib/loop-lease-status.ts";
import { isUnmutatedScopelessRun } from "./lib/loop-lease-verify.ts";
import { auditMarkdown } from "./lib/markdown.ts";
import {
  applyMigrationAuthorization,
  decideMigrationAutomation,
  type MigrationApplyPlan,
  type MigrationAutomationDecision,
  type MigrationOperationSet,
  type MigrationReview,
  migrationAuthorizationConsumed,
} from "./lib/migration-automation.ts";
import {
  changelogInstallOfferApplies,
  collectOnboardingSelection,
  type OnboardingChoice,
  type OnboardingInputs,
  type OnboardingPrompter,
  parseMigrationTargets,
  pendingChangelogInstallOffer,
  type SetupScope,
} from "./lib/onboarding.ts";
import { inspectOrderedQueue } from "./lib/ordered-merge-status.ts";
import { pairedMobileDecision } from "./lib/paired-mobile.ts";
import { assertSafeRelativePath } from "./lib/path-safety.ts";
import {
  buildPermissionBundle,
  renderPermissionBundle,
} from "./lib/permission-bundle.ts";
import { buildPreviewPlan } from "./lib/planner.ts";
import {
  applyPolicyRequest,
  loadPolicy as basePolicy,
  loadPersonalPolicy,
  type PolicyRequestReport,
  parsePolicyRequest,
  resolvePersonalPolicyPath,
  withSavedUnaskedSettings,
  writeGuidanceAcknowledgement,
  writePolicyFile,
  writeRepositoryPolicyTrustReceipt,
} from "./lib/policy.ts";
import { runGit } from "./lib/process.ts";
import { auditProposalBody, type ProposalAudit } from "./lib/proposal-audit.ts";
import { draftStatus } from "./lib/proposal-draft-status.ts";
import {
  buildProposalSignatureBlock,
  type ProposalSignatureRole,
} from "./lib/proposal-signatures.ts";
import { withReadOnlyGit } from "./lib/read-only-git.ts";
import {
  parseReadyWorkInput,
  type ReadyWorkCoverage,
  type ReadyWorkRecordResult,
  type ReadyWorkStatus,
  readyWorkStatus,
  recordReadyWork,
} from "./lib/ready-work.ts";
import { parseReviewerInstanceOption } from "./lib/receipt-instances.ts";
import { redactSecrets } from "./lib/redact.ts";
import {
  REFUSAL_COMMANDS,
  refusalCommandLine,
} from "./lib/refusal-commands.ts";
import {
  isFinalizationGuard,
  type RefusalGuardId,
} from "./lib/refusal-guards.ts";
import {
  locateRefusalLog,
  type RefusalMetadata,
  readRefusalLog,
  recordRefusal,
  renderRefusalReport,
  summarizeRefusals,
} from "./lib/refusal-log.ts";
import {
  checkReleaseConsistency,
  type ReleaseConsistencyReport,
  renderReleaseConsistency,
} from "./lib/release-consistency.ts";
import { buildReleaseDeliveryReceipt } from "./lib/release-delivery.ts";
import {
  decideReleaseGate,
  inspectChangelogTransaction,
  negotiateChangelogProtocol,
  validateChangelogReleaseSet,
} from "./lib/release-gate.ts";
import type { ReleaseNotesPointer } from "./lib/release-history.ts";
import {
  releaseNotesPointer,
  renderReleaseNotesPointer,
} from "./lib/release-history.ts";
import {
  type ReleaseInstallDelivery,
  type ReleaseInstallResult,
  recordReleaseInstall,
} from "./lib/release-install.ts";
import type { ReleaseNotes } from "./lib/release-notes.ts";
import { extractReleaseNotes } from "./lib/release-notes.ts";
import { runReleaseTag } from "./lib/release-tag.ts";
import {
  type RemoteBranchCleanupItem,
  type RemoteBranchCleanupReport,
  remoteBranchHolds,
} from "./lib/remote-branch-prune.ts";
import {
  buildRemoteInventory,
  type RemoteInventoryBuild,
  type RemoteInventoryPages,
} from "./lib/remote-inventory.ts";
import type { ReplacementLineageOutcome } from "./lib/replacement-lineage.ts";
import { renderInventory, renderPlan } from "./lib/report.ts";
import {
  discoverGlobalInstructionTargets,
  discoverInstructionTargets,
  discoverRepositoryInstructionTargets,
  type InstructionRule,
  type InstructionTarget,
  inspectInstructionRule,
  writeInstructionPointer,
  writeInstructionRule,
  writeScratchFileRule,
} from "./lib/repository-instructions.ts";
import {
  type AuthorAttestResult,
  attestCommits,
  type CommitGaps,
  commitAndAttest,
  identityReasonHint,
  primaryCheckoutOf,
  type RecordAuthorsResult,
  type RecordCapDecisionResult,
  type RecordReviewResult,
  type ReviewLedgerResumeState,
  type RuntimeIdentity,
  recordCapDecision,
  recordProposalAuthors,
  recordReviewAttempt,
  resolveReviewer,
  type WaiveCoverageResult,
  waiveProposalCoverage,
} from "./lib/review-ledger.ts";
import {
  parseVerifiedRoute,
  parseWouldAuthor,
  renderReviewerRoom,
  reviewerRoom,
} from "./lib/reviewer-room.ts";
import {
  type RuntimeFreshness,
  runtimeFreshness,
} from "./lib/runtime-freshness.ts";
import { SCHEMA_NAMES, validateSchema } from "./lib/schema.ts";
import { refreshInstructionRule } from "./lib/scratch-file-rule.ts";
import { runPresetSetup } from "./lib/setup-preset.ts";
import { recoverSetup, withPersonalSetupLock } from "./lib/setup-recovery.ts";
import {
  setupHasRepository,
  withSetupTransaction,
} from "./lib/setup-transaction.ts";
import {
  addShipHold,
  assertShipHoldsClear,
  checkShipHolds,
  publishShipHold,
  type RecordedShipHolds,
  recordedShipHolds,
  releaseShipHold,
  SHIP_HOLD_ACTIONS,
  SHIP_HOLD_SCOPES,
  SHIP_HOLD_SEVERITIES,
  type ShipHoldReadOptions,
  type ShipHoldReport,
  waiveShipHold,
} from "./lib/ship-holds.ts";
import {
  draftShipmentOutcome,
  releasePathsFromChangelogReceipt,
} from "./lib/shipment-outcome-draft.ts";
import { checkSkill, type SkillCheckReport } from "./lib/skill-check.ts";
import { isForkRuntime, skillRootOf } from "./lib/skill-roots.ts";
import {
  isUnknown,
  repositoryStatusFor,
  type StatusReport,
  type StatusRepository,
  statusAll,
} from "./lib/status-all.ts";
import {
  hookInstallScript,
  parseTurnCheckHookInput,
  type StopHookStatus,
  stopHookStatus,
  type TurnGuardHarness,
  turnCheck,
  turnCheckHookOutput,
} from "./lib/turn-guard.ts";
import type {
  ChangelogCoordination,
  ChangelogInstallDecision,
  ChangelogReceipt,
  ChangelogRequest,
  InitializationMode,
  LoopLease,
  ReleaseTagReceipt,
  RepoPolicy,
  RepositoryInventory,
  RequestMode,
  SchemaName,
  ShipHoldAction,
  ShipHoldScope,
  ShipHoldSeverity,
} from "./lib/types.ts";
import {
  bindRunWorkDirectory,
  createWorkDirectory,
  locateWorkDirectoryRepository,
  preflightBindingDirectories,
  type RunWorkDirectoryRemoval,
  removeFinishedRunWorkDirectories,
  removeRunWorkDirectories,
  removeWorkDirectory,
  repositoryWorkDirectory,
  runWorkDirectoryBinding,
  sameSession,
  type WorkDirectoryRepository,
  workDirectoryContaining,
} from "./lib/work-directory.ts";
import type { ArchivePruneResult } from "./lib/worktree-archive.ts";
import {
  attachClaimedWorktree,
  claimWorktree,
  detachClaimedWorktree,
  observeWorktreeClaims,
  pauseClaimedWorktree,
  pendingPreparations,
  readCoordinationDocumentFromCommonDirectory,
  readWorktreeCoordination,
  releaseHandoffWorktreeClaim,
  releaseWorktreeClaim,
  takeoverWorktreeClaim,
} from "./lib/worktree-coordination.ts";
import { auditWorktreeEquivalence } from "./lib/worktree-equivalence.ts";
import {
  listArchivedWorktrees,
  type PruneReport,
  pruneArchivedWorktrees,
  pruneRepository,
  refreshWorktreeIndex,
  restoreArchivedWorktree,
  standaloneWorktreeCleanup,
} from "./lib/worktree-maintenance.ts";

const VERSION = "0.55.0";
const SCRIPT_FILE = fileURLToPath(import.meta.url);
const PLAIN_SHELL_WORD_PATTERN = /^[\w./-]+$/u;
const PACKAGE_ROOT = resolve(dirname(SCRIPT_FILE), "..");
const SCHEMA_KIND_LINE_LIMIT = 78;
const schemaKindLines = SCHEMA_NAMES.reduce<string[]>((lines, name) => {
  const current = lines.at(-1);
  if (current && `${current}, ${name}`.length <= SCHEMA_KIND_LINE_LIMIT) {
    lines[lines.length - 1] = `${current}, ${name}`;
    return lines;
  }
  lines.push(`  ${name}`);
  return lines;
}, []).join(",\n");
const HELP = `Simple Changes ${VERSION}

Usage:
  simple-changes fork create --name NAME --deltas TEXT
    [--destination PATH] [--upstream PATH] [--json] [--repo PATH]
  simple-changes initialize --mode MODE
    [--ready]
    [--changelog-required]
    [--changelog delegate-if-available|preserve-and-report|ask]
    [--changelog-install now|after-shipment|later|decline]
    [--concurrent-work allow-claimed|strict]
    [--proposal-scheduling balanced|consecutive|parallel]
    [--proposal-signatures agent-and-version|none]
    [--handoff ask|automatic|user-signaled]
    [--instruction-pointer add|leave] [--instruction-file PATH]
    [--scratch-file-rule add|leave] [--review-loop-rule add|leave]
    [--ui-artifacts]
    [--ui-versioning repository|number-and-date|date-only|number-only]
    [--production ask|allow|deny]
    [--shipping-mode standard|expedited|break-glass]
    [--git-push-authorization configure-harness|ask|never]
    [--migration-handling ask-after-review|auto-apply-reviewed-routine|auto-apply-reviewed|never]
    [--migration-target provider:project:environment]
    [--questions blocking-only|always|never]
    [--scope user|repository|run] [--acknowledge-push-scope]
    [--proposal ID --head SHA] [--authoring-request JSON|@FILE]
    [--policy-request JSON|@FILE]
    [--agent-id ID] [--yes] [--json] [--repo PATH]
  simple-changes setup-recovery [--attempt-id UUID --confirm] [--json]
  simple-changes setup --quick-start [--scope repository|personal] [--confirm]
  simple-changes setup --full-self-drive [--disable] [--confirm]
  simple-changes setup [--finish review|integrate|ship]
    [--changelog delegate-if-available|preserve-and-report|ask]
    [--changelog-install now|after-shipment|later|decline]
    [--concurrent-work allow-claimed|strict]
    [--proposal-scheduling balanced|consecutive|parallel]
    [--proposal-signatures agent-and-version|none]
    [--handoff ask|automatic|user-signaled]
    [--instruction-pointer add|leave] [--instruction-file PATH]
    [--scratch-file-rule add|leave] [--review-loop-rule add|leave]
    [--ui-artifacts]
    [--ui-versioning repository|number-and-date|date-only|number-only]
    [--production ask|allow|deny]
    [--shipping-mode standard|expedited|break-glass]
    [--git-push-authorization configure-harness|ask|never]
    [--migration-handling ask-after-review|auto-apply-reviewed-routine|auto-apply-reviewed|never]
    [--migration-target provider:project:environment]
    [--questions blocking-only|always|never]
    [--scope user|repository|run] [--acknowledge-push-scope]
    [--agent-id ID] [--yes] [--json] [--repo PATH]
  simple-changes setup --authoring JSON|@FILE --scope repository|personal
    --confirm [--agent-id ID] [--json] [--repo PATH]
  simple-changes setup --communication ultra-simple|standard
    --scope repository|personal --confirm [--agent-id ID] [--json] [--repo PATH]
  simple-changes acknowledge-update --guidance-decision accepted|reviewed|deferred
    [--agent-id ID] [--json] [--repo PATH]
  simple-changes migration decision --state REVIEW_FILE --pending PENDING_FILE --apply-plan APPLY_PLAN_FILE [--json] [--repo PATH]
  simple-changes migration apply --state REVIEW_FILE --pending PENDING_FILE --apply-plan APPLY_PLAN_FILE [--json] [--repo PATH]
  simple-changes permissions bundle REQUESTS_FILE [--json]
  simple-changes inventory [--json] [--repo PATH]
  simple-changes doctor [--json] [--repo PATH]
  simple-changes status [--all [--root DIR ...]] [--json] [--repo PATH]
  simple-changes preview [--json] [--repo PATH] [--settle-ms N]
  simple-changes preview committed --worktree PATH --claim-id ID --head SHA
    --target FULL_REF --base SHA [--json] [--repo PATH] [--settle-ms N]
  simple-changes report refusals [--json] [--repo PATH]
  simple-changes report friction [issue CAUSE|fix CAUSE|decline]
    [--run-id ID|--receipt PATH] [--json] [--repo PATH]
  simple-changes remote-inventory build --pages PAGES_FILE
    [--opening-remote-inventory FILE [--decisions FILE]] [--output FILE]
    [--json]
  simple-changes loop start --mode MODE --agent-id ID [--changelog-required]
    [--opening-remote-inventory FILE] [--authoring-request JSON|@FILE]
    [--policy-request JSON|@FILE] [--json] [--repo PATH]
  simple-changes loop status [--worktree-preflight] [--json] [--repo PATH]
    --worktree-preflight lists unclaimed additions, branch switches and missing paths without scanning contents.
  simple-changes loop queue-status --run-id ID --agent-id ID [--authoring-request JSON|@FILE] [--json] [--repo PATH]
  simple-changes loop replan-status [--json] [--repo PATH]
  simple-changes loop legacy-archive-status --agent-id ID [--json] [--repo PATH]
  simple-changes loop archive-legacy-resume --run-id ID --agent-id ID
    --status-digest SHA256 --approved-by ID --approval-reference REFERENCE
    --reason TEXT [--json] [--repo PATH]
  simple-changes loop independent-merge-status --run-id ID [--json] [--repo PATH]
  simple-changes loop archive-recorded --run-id ID --agent-id ID
    --manifest-digest SHA256 --status-digest SHA256
    --approved-by ID --reason TEXT [--json] [--repo PATH]
  simple-changes loop replan --run-id ID --agent-id ID
    --manifest-digest SHA256 --status-digest SHA256
    --approved-by ID --reason TEXT [--json] [--repo PATH]
  simple-changes loop verify --run-id ID [--for merge|deploy|migrations]
    [--remote NAME | --local-only] [--json] [--repo PATH]
  simple-changes loop guard --run-id ID --agent-id ID [--json] [--repo PATH]
  simple-changes loop record-scope --run-id ID --agent-id ID
    --receipt CHANGE_PLAN_FILE [--wait-lock [--timeout-ms N]]
    [--json] [--repo PATH]
  simple-changes loop refresh-scope --run-id ID --agent-id ID
    --receipt CHANGE_PLAN_FILE [--wait-lock [--timeout-ms N]]
    [--json] [--repo PATH]
  simple-changes loop draft-outcome --run-id ID [--changelog-receipt FILE]
    [--output FILE] [--json] [--repo PATH]
  simple-changes loop record-outcome --run-id ID --agent-id ID
    --receipt SHIPMENT_OUTCOME_FILE
    [--approved-by USER --approval-reference REFERENCE
     [--instance ID] [--agent MODEL_ID]
     [--harness ID | --identity-receipt JSON|@FILE]]
    [--wait-lock [--timeout-ms N]] [--json] [--repo PATH]
  simple-changes loop hold-unit --run-id ID --agent-id ID --unit UNIT_ID
    --reason TEXT --readiness-evidence "UNIT_ID: TEXT" [...]
    [--approved-by USER --approval-reference REFERENCE
     --observation-digest SHA256] [--json] [--repo PATH]
  simple-changes loop exec --run-id ID --agent-id ID [--authoring-request JSON|@FILE] [--json] [--repo PATH]
    -- COMMAND [ARG ...]
  simple-changes loop recover --agent-id ID [--json] [--repo PATH]
  simple-changes loop recover --stale-lease --run-id ID --agent-id ID
    --approved-by ID --reason TEXT [--json] [--repo PATH]
  simple-changes loop takeover --run-id ID --agent-id ID
    --manifest-digest SHA256 --approved-by ID --reason TEXT [--json] [--repo PATH]
  simple-changes loop rebaseline --run-id ID --agent-id ID
    --approved-by ID --reason TEXT [--json] [--repo PATH]
  simple-changes loop allow --run-id ID --agent-id ID --worktree PATH
    --status-digest SHA256 --approved-by ID --reason TEXT [--json] [--repo PATH]
  simple-changes loop dispose-worktree --run-id ID --agent-id ID --worktree PATH
    --status-digest SHA256 --approved-by ID --reason TEXT [--json] [--repo PATH]
  simple-changes loop retain-worktree --run-id ID --agent-id ID --worktree PATH
    --status-digest SHA256 --approved-by ID --reason TEXT [--json] [--repo PATH]
  simple-changes loop retire-absent-worktree --run-id ID --agent-id ID
    (--worktree PATH | --file PATHS_FILE) --approved-by ID --reason TEXT [--json] [--repo PATH]
  simple-changes loop adopt-worktree --run-id ID --agent-id ID
    --pause-receipt ID [--json] [--repo PATH]
  simple-changes loop accept-paused-change --run-id ID --agent-id ID
    --pause-receipt ID [--json] [--repo PATH]
  simple-changes loop reconcile-remote-branches --run-id ID --agent-id ID
    (--receipt FILE | --fetch [--decisions FILE]) [--json] [--repo PATH]
  simple-changes loop recover-post-cleanup --run-id ID --agent-id ID
    --receipt FILE [--json] [--repo PATH]
  simple-changes loop close-equivalent --run-id ID --agent-id ID
    --approved-by ID --reason TEXT [--evidence FILE ...] [--json] [--repo PATH]
  simple-changes loop emergency status --run-id ID [--json] [--repo PATH]
  simple-changes loop emergency record --run-id ID --agent-id ID --state FILE
    [--json] [--repo PATH]
  simple-changes loop end --run-id ID --agent-id ID [--reason TEXT]
    [--json] [--repo PATH]
  simple-changes loop finalize --run-id ID --agent-id ID --reason TEXT [--preserve-claims]
    [--awaiting-user TEXT ...] [--queued-proposal BRANCH=ID ...]
    [--no-proposal TEXT] [--authoring-request JSON|@FILE]
    [--decisions FILE] [--final-remote-pages FILE | --no-remote-fetch]
    [--json] [--repo PATH]
  simple-changes loop turn-check [--hook] [--harness ID] [--json]
  simple-changes harness stop-hook [--harness claude-code|codex] [--write]
    [--json]
  simple-changes worktree status [--json] [--repo PATH]
  simple-changes worktree observe [--json] [--repo PATH]
  simple-changes worktree request --claim-id ID --run-id ID
    --request-action request-pause|request-detach|notify-resume
    [--json] [--repo PATH]
  simple-changes worktree prepare --agent-id ID --worktree PATH --adapter ID --branch NAME --head SHA [--confirm] [--owner-ref REF] [--json] [--repo PATH]
  simple-changes worktree claim --agent-id ID --worktree PATH --adapter ID
    [--owner-ref REF] [--json] [--repo PATH]
  simple-changes worktree pause --agent-id ID --worktree PATH --run-id ID
    --disposition preserve-in-place|detach-clean-checkout --reason TEXT
    [--json] [--repo PATH]
  simple-changes worktree detach --agent-id ID --worktree PATH
    --pause-receipt ID [--json] [--repo PATH]
  simple-changes worktree attach --agent-id ID --claim-id ID [--json] [--repo PATH]
  simple-changes worktree resume-ready --run-id ID --agent-id ID --claim-id ID
    [--json] [--repo PATH]
  simple-changes worktree release --agent-id ID --claim-id ID
    [--ready-receipt FILE [--leave-uncovered SHA[,SHA ...]]
      [--wait-lock [--timeout-ms N]]]
    [--json] [--repo PATH]
  simple-changes worktree takeover --claim-id ID --agent-id NEW_OWNER
    --head SHA|none (--branch NAME | --detached) --status-digest SHA256
    --approved-by ID --reason TEXT [--release] [--json] [--repo PATH]
  simple-changes branch audit --head REF --target REF [--json] [--repo PATH]
  simple-changes worktree equivalence --worktree PATH [--target REF]
    [--json] [--repo PATH]
  simple-changes worktree refresh-index [--json] [--repo PATH]
  simple-changes worktree cleanup --agent-id ID --approved-by ID --reason TEXT
    [--target REF] [--lineage-receipt FILE --reviewer-instance JSON|@FILE
     [--max-archive-bytes N] [--instance ID] [--agent MODEL_ID]
     [--harness ID | --identity-receipt JSON|@FILE]]
    [--json] [--repo PATH]
  simple-changes worktree archives [--json] [--repo PATH]
  simple-changes worktree restore-archive --archive ID [--extract-to DIR]
    [--json] [--repo PATH]
  simple-changes worktree prune-archives (--archive ID | --older-than DAYS)
    --approved-by ID --reason TEXT [--dry-run] [--json] [--repo PATH]
  simple-changes hold add --agent-id ID --adapter ID
    --hold-scope ship|deploy|migrations --severity delay|halt --reason TEXT
    [--until-merged BRANCH] [--owner-ref REF] [--json] [--repo PATH]
  simple-changes hold status [--remote NAME | --local-only] [--json] [--repo PATH]
  simple-changes hold check --for merge|deploy|migrations [--run-id ID]
    [--remote NAME | --local-only] [--json] [--repo PATH]
  simple-changes hold release --agent-id ID --hold-id ID
    [--approved-by ID --reason TEXT [--override-halt]] [--remote NAME]
    [--json] [--repo PATH]
  simple-changes hold waive --run-id ID --agent-id ID --hold-id ID
    --approved-by ID --reason TEXT [--override-halt]
    [--remote NAME | --local-only] [--json] [--repo PATH]
  simple-changes hold publish --agent-id ID --hold-id ID [--remote NAME]
    [--json] [--repo PATH]
  simple-changes prune --approved-by ID --reason TEXT [--target REF]
    [--agent-id ID --lineage-receipt FILE --reviewer-instance JSON|@FILE
     [--max-archive-bytes N] [--instance ID] [--agent MODEL_ID]
     [--harness ID | --identity-receipt JSON|@FILE]]
    [--dry-run] [--json] [--repo PATH]
  simple-changes prepare-agent --run-id ID --agent-id ID --purpose SLUG
    [--unit ID] [--json] [--repo PATH]
  simple-changes workdir --agent-id ID [--json] [--repo PATH]
  simple-changes workdir remove PATH [--json] [--repo PATH]
  simple-changes scratch-file-rule refresh --instruction-file PATH
    [--json] [--repo PATH]
  simple-changes review-loop-rule refresh --instruction-file PATH
    [--json] [--repo PATH]
  simple-changes release-notes [--check] [--json] [--repo PATH] [--version VERSION]
  simple-changes negotiate-changelog CAPABILITIES_FILE [--json]
  simple-changes validate-changelog-transaction REQUEST_FILE RECEIPT_FILE [--prior-receipt FILE] [--json]
  simple-changes validate-changelog-release-set RECEIPT_FILE RECEIPT_FILE... [--json]
  simple-changes release-gate --request FILE --receipt FILE [--prior-receipt FILE]
    --production ask|allow|deny [--already-live] [--production-authorized]
    [--version-authorized] [--json]
  simple-changes paired-mobile --changelog-receipt FILE [--provider-receipt FILE] [--repo PATH] [--json]
  simple-changes release-delivery --changelog-receipt FILE --provider-receipt FILE
    [--request FILE] [--json]
  simple-changes release-tag --run-id ID --agent-id ID --request FILE
    --receipt FILE [--prior-receipt FILE] --production ask|allow|deny
    [--production-authorized] [--already-live] [--tag-automation-authorized]
    [--dry-run] [--json] [--repo PATH]
  simple-changes release-install --run-id ID --agent-id ID --tag NAME
    --skill-path PATH --install DIR --approved-by WHO --smoke JSON_ARGV
    [--fork-discovery FILE] [--json] [--repo PATH]
  simple-changes proposal-signatures --agent NAME --role authored|reviewed|merged
    [--base REF --head REF] [--changelog-receipt FILE] [--json] [--repo PATH]
  simple-changes proposal draft-status --source-branch NAME --head SHA --target REMOTE/BRANCH
    --pages FILE [--json] [--repo PATH]
  simple-changes proposal preflight-publish --base REF --head SHA [--json] [--repo PATH]
  simple-changes proposal audit --file FILE [--template FILE] [--json]
  simple-changes proposal record-authors --proposal ID [--base SHA] [--target REF] --head SHA
    [--source-branch BRANCH]
    [--receipt COPY_AUTHORS_FILE] [--instance ID] [--agent MODEL_ID]
    [--harness ID | --identity-receipt JSON|@FILE]
    [--wait-lock [--timeout-ms N]] [--json] [--repo PATH]
  simple-changes proposal record-review --proposal ID --head SHA [--target REF] [--base SHA]
    --attempt-id UUID --receipt ATTEMPT_FILE [--authoring-request JSON|@FILE]
    [--wait-lock [--timeout-ms N]] [--json] [--repo PATH]
  simple-changes proposal record-decision --proposal ID --head SHA
    --decision-id UUID --receipt DECISION_FILE [--instance ID] [--agent MODEL_ID]
    [--harness ID | --identity-receipt JSON|@FILE]
    [--authoring-request JSON|@FILE] [--wait-lock [--timeout-ms N]]
    [--json] [--repo PATH]
  simple-changes proposal waive-coverage --proposal ID --head SHA
    --authors-digest SHA256 --receipt WAIVER_FILE
    [--wait-lock [--timeout-ms N]] [--json] [--repo PATH]
  Grok declarations (grok, grok-bot, grok-build) require the authenticated native adapter.
  simple-changes author attest --commit SHA [--commit SHA ...] [--agent-id ID]
    [--contribution implementation] [--replays SHA[,SHA ...]]
    [--worktree PATH] [--instance ID] [--agent MODEL_ID] [--complete-identity]
    [--harness ID | --identity-receipt JSON|@FILE]
    [--wait-lock [--timeout-ms N]] [--json] [--repo PATH]
  simple-changes author commit [--agent-id ID] [--instance ID] [--agent MODEL_ID]
    [--harness ID | --identity-receipt JSON|@FILE]
    [--wait-lock [--timeout-ms N]] [--json] [--repo PATH] -- MESSAGE
  simple-changes author coverage --base REF --head REF [--json] [--repo PATH]
  simple-changes reviewer room --would-author HARNESS/MODEL_ID
    [--would-author HARNESS/MODEL_ID ...] [--base REF --head REF]
    [--proposal ID] [--verified-route HARNESS/MODEL_ID@EFFORT ...]
    [--authoring-request JSON|@FILE] [--json] [--repo PATH]
  simple-changes skill check [--skill-dir PATH] [--json]
  simple-changes validate KIND FILE [--json]
  simple-changes verify-markdown FILE [--json]
  simple-changes help

Schema kinds:
${schemaKindLines}

Exit codes:
  0 success, 2 usage, 3 invalid contract, 4 inventory failure, 5 unsafe state,
  6 release notes older than the packaged window (printed a link instead)

--wait-lock waits up to --timeout-ms (default ${LOOP_LOCK_WAIT_DEFAULT_MS}, at most ${LOOP_LOCK_WAIT_MAX_MS}) for a
loop lock a live holder owns, then runs once; it never recovers a lock.

--harness ID or --identity-receipt JSON|@FILE names the harness this command
runs in. When the environment names sessions of two harnesses, as when one
harness starts another, a command that records or checks the executing
session (author attest, proposal record-authors, worktree claim commands,
every loop start, resume and takeover, workdir inside a run, a direct loop
turn-check, prune and worktree cleanup with --lineage-receipt, loop
record-outcome with a preserved-source override or handoff) refuses without
one. A receipt must agree with the session the environment reports and with
--harness, --session, --agent and --instance.

--reviewer-instance JSON|@FILE relays the identity a lineage receipt's
reviewer reported, in the review ledger's shape ({"agent", "harness",
"instance", "session"}, null where not reported); an override or handoff unit
carries it as reviewerInstance. The reviewer must be another agent instance
than the controller and every author, or the command refuses.
`;

const WHOLE_NUMBER_PATTERN = /^[0-9]+$/u;

// A whole number at or above `minimum`, as --max-archive-bytes and
// --older-than take.
const wholeNumberOption = (
  option: string,
  value: string,
  minimum: number
): number => {
  const parsed = WHOLE_NUMBER_PATTERN.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new SimpleChangesError(
      `${option} must be a whole number${minimum > 0 ? ` of at least ${minimum}` : ""}.`,
      EXIT_CODES.usage
    );
  }
  return parsed;
};

// The worktree archive options: an archive ID, an extraction folder, and
// the two whole-number limits.
const archiveOption = (
  option: string,
  value: string,
  options: CliOptions
): boolean => {
  if (option === "--archive") {
    options.archiveId = value;
    return true;
  }
  if (option === "--extract-to") {
    options.extractTo = resolve(value);
    return true;
  }
  if (option === "--max-archive-bytes") {
    options.maxArchiveBytes = wholeNumberOption(option, value, 1);
    return true;
  }
  if (option === "--older-than") {
    options.olderThanDays = wholeNumberOption(option, value, 0);
    return true;
  }
  return false;
};

interface CliOptions {
  acknowledgePushScope: boolean;
  adapter?: string;
  agentId?: string;
  agentName?: string;
  all: boolean;
  alreadyLive: boolean;
  applyPlanPath?: string;
  approvalReference?: string;
  approvedBy?: string;
  archiveId?: string;
  attemptId?: string;
  // setup --authoring: the authoring answer as JSON or @path.
  authoring?: string;
  // initialize and proposal record-review --authoring-request: the current
  // request's sidecar object as JSON or @path, applied and never written.
  authoringRequest?: string;
  authorsDigest?: string;
  awaitingUser: string[];
  baseRef?: string;
  // worktree takeover --branch: the branch the approval names.
  branchName?: string;
  changelogHandling?: RepoPolicy["changelogHandling"];
  changelogInstall?: ChangelogInstallDecision;
  changelogReceiptPath?: string;
  changelogRequired: boolean;
  check: boolean;
  claimId?: string;
  commits: string[];
  communication?: CommunicationStyle;
  completeIdentity: boolean;
  concurrentWork?: RepoPolicy["concurrentWork"];
  contribution?: "implementation";
  // proposal record-decision --decision-id: the round-cap decision's UUID.
  decisionId?: string;
  decisionsPath?: string;
  declaredGrok?: string;
  defaultFinish?: "open-change-request" | "integrate" | "ship";
  detached: boolean;
  disablePreset?: boolean;
  disposition?: "preserve-in-place" | "detach-clean-checkout";
  dryRun: boolean;
  evidencePaths: string[];
  extractTo?: string;
  // reconcile-remote-branches --fetch: read GitLab in-process.
  fetch: boolean;
  filePath?: string;
  // loop finalize --final-remote-pages: use these pages, no provider call.
  finalRemotePagesPath?: string;
  forkDeltas?: string;
  forkDestination?: string;
  forkName?: string;
  forkUpstream?: string;
  fullSelfDrive?: boolean;
  gitPushAuthorization?: RepoPolicy["gitPushAuthorization"];
  guidanceDecision?: RepoPolicy["guidance"]["disposition"];
  handoffTiming?: RepoPolicy["handoffTiming"];
  harness?: TurnGuardHarness;
  headRef?: string;
  help: boolean;
  holdAction?: ShipHoldAction;
  holdId?: string;
  holdScope?: ShipHoldScope;
  holdSeverity?: ShipHoldSeverity;
  hook: boolean;
  // --identity-receipt: what the harness running this command reports about
  // itself, checked against the environment before the command runs.
  identityReceipt?: IdentityReceipt;
  instanceId?: string;
  instructionFile?: string;
  instructionPointer?: "add" | "leave";
  json: boolean;
  leaveUncovered: string[];
  lineageReceiptPath?: string;
  localOnly: boolean;
  manifestDigest?: string;
  maxArchiveBytes?: number;
  migrationHandling?: RepoPolicy["migrationHandling"];
  migrationTargets: RepoPolicy["migrationTargets"];
  mode?: InitializationMode;
  // loop finalize --no-proposal: why a Queue or Sweep run's pushed branches
  // have no proposal, for a remote with nowhere to open one.
  noProposal?: string;
  // loop finalize --no-remote-fetch: no automatic reconciliation.
  noRemoteFetch: boolean;
  // loop hold-unit --observation-digest: the observation the user approved.
  observationDigest?: string;
  olderThanDays?: number;
  openingRemoteInventoryPath?: string;
  outputPath?: string;
  overrideHalt: boolean;
  ownerRef?: string;
  pagesPath?: string;
  pauseReceiptId?: string;
  pendingPath?: string;
  // initialize and loop start --policy-request: the `policy` object a
  // run-only setup printed, as JSON or @path, applied and never written.
  policyRequest?: string;
  positional: string[];
  preserveClaims?: boolean;
  priorReceiptPath?: string;
  productionAuthorized: boolean;
  productionDeploy?: RepoPolicy["productionDeploy"];
  proposalId?: string;
  proposalScheduling?: RepoPolicy["proposalScheduling"];
  proposalSignatures?: RepoPolicy["proposalSignatures"];
  providerReceiptPath?: string;
  purpose?: string;
  questions?: RepoPolicy["questions"];
  // loop finalize --queued-proposal BRANCH=ID: the proposal that carries a
  // Queue or Sweep run's pushed branch, once per branch.
  queuedProposals: string[];
  quickStart?: boolean;
  // loop hold-unit --readiness-evidence: each failed-readiness citation.
  readinessEvidence: string[];
  ready: boolean;
  readyReceiptPath?: string;
  reason?: string;
  receiptPath?: string;
  releaseClaim: boolean;
  // release-install: the tag, packaged skill path, install, smoke argv, and
  // the `update-local-forks discover --json` output.
  releaseForkDiscoveryPath?: string;
  releaseInstallPath?: string;
  releaseSkillPath?: string;
  releaseSmoke?: string;
  releaseTag?: string;
  releaseVersion?: string;
  remoteName?: string;
  replays?: string[];
  repo: string;
  repoProvided: boolean;
  requestAction?: "request-pause" | "request-detach" | "notify-resume";
  requestPath?: string;
  // --reviewer-instance: the identity a lineage reviewer reported.
  reviewerInstance?: RuntimeIdentity;
  reviewLoopRule?: "add" | "leave";
  roots: string[];
  runId?: string;
  scope?: SetupScope;
  scratchFileRule?: "add" | "leave";
  sessionId?: string;
  settleMs: number;
  shippingMode?: RepoPolicy["shippingMode"];
  signatureRole?: ProposalSignatureRole;
  skillDirectory?: string;
  // proposal record-authors --source-branch: the branch the proposal was
  // opened from, when the head alone does not identify it.
  sourceBranch?: string;
  staleLease: boolean;
  statePath?: string;
  statusDigest?: string;
  tagAutomationAuthorized: boolean;
  targetRef?: string;
  templatePath?: string;
  uiArtifacts: boolean;
  uiArtifactVersioning?: RepoPolicy["uiArtifactVersioning"];
  // prepare-agent --unit: the registered unit a changelog author joins.
  unitId?: string;
  untilMerged?: string;
  // reviewer room --verified-route: routes the controller really ran.
  verifiedRoutes: string[];
  versionAuthorized: boolean;
  // --wait-lock and --timeout-ms: a metadata writer's bounded wait for a
  // busy loop lock.
  waitLock: boolean;
  waitLockTimeoutMs?: number;
  worktreePath?: string;
  worktreePreflight?: boolean;
  // reviewer room --would-author: the authors about to be dispatched.
  wouldAuthors: string[];
  write: boolean;
  yes: boolean;
}

const VALUED_OPTIONS = new Set([
  "--name",
  "--authoring",
  "--authoring-request",
  "--communication",
  "--deltas",
  "--destination",
  "--upstream",
  "--adapter",
  "--apply-plan",
  "--agent-id",
  "--approval-reference",
  "--approved-by",
  "--awaiting-user",
  "--changelog",
  "--changelog-install",
  "--concurrent-work",
  "--decisions",
  "--agent",
  "--base",
  "--branch",
  "--changelog-receipt",
  "--claim-id",
  "--head",
  "--role",
  "--disposition",
  "--evidence",
  "--file",
  "--final-remote-pages",
  "--finish",
  "--for",
  "--fork-discovery",
  "--handoff",
  "--harness",
  "--guidance-decision",
  "--git-push-authorization",
  "--hold-id",
  "--hold-scope",
  "--install",
  "--instruction-file",
  "--instruction-pointer",
  "--scratch-file-rule",
  "--review-loop-rule",
  "--manifest-digest",
  "--migration-handling",
  "--migration-target",
  "--mode",
  "--no-proposal",
  "--queued-proposal",
  "--source-branch",
  "--observation-digest",
  "--owner-ref",
  "--opening-remote-inventory",
  "--output",
  "--pages",
  "--pending",
  "--policy-request",
  "--pause-receipt",
  "--prior-receipt",
  "--production",
  "--provider-receipt",
  "--proposal-scheduling",
  "--proposal-signatures",
  "--purpose",
  "--questions",
  "--readiness-evidence",
  "--ready-receipt",
  "--reason",
  "--receipt",
  "--remote",
  "--request",
  "--request-action",
  "--repo",
  "--root",
  "--run-id",
  "--scope",
  "--shipping-mode",
  "--settle-ms",
  "--severity",
  "--skill-dir",
  "--skill-path",
  "--smoke",
  "--status-digest",
  "--state",
  "--tag",
  "--target",
  "--template",
  "--ui-versioning",
  "--unit",
  "--until-merged",
  "--version",
  "--worktree",
  // Review ledger: author attest and the proposal ledger subcommands.
  "--attempt-id",
  "--decision-id",
  "--authors-digest",
  "--commit",
  "--contribution",
  "--identity-receipt",
  "--instance",
  "--leave-uncovered",
  "--lineage-receipt",
  "--reviewer-instance",
  "--max-archive-bytes",
  "--older-than",
  "--archive",
  "--extract-to",
  "--proposal",
  "--replays",
  "--session",
  // Metadata writers: the bound of --wait-lock.
  "--timeout-ms",
  // reviewer room.
  "--verified-route",
  "--would-author",
]);

const BOOLEAN_OPTIONS = new Set([
  "--quick-start",
  "--full-self-drive",
  "--disable",
  "--all",
  "--already-live",
  "--production-authorized",
  "--version-authorized",
  "--acknowledge-push-scope",
  "--changelog-required",
  "--check",
  "--complete-identity",
  "--detached",
  "--dry-run",
  "--fetch",
  "--hook",
  "--json",
  "--local-only",
  "--no-remote-fetch",
  "--override-halt",
  "--ready",
  "--release",
  "--stale-lease",
  "--tag-automation-authorized",
  "--ui-artifacts",
  "--wait-lock",
  "--preserve-claims",
  "--worktree-preflight",
  "--write",
  "--yes",
  // setup --authoring confirms with --confirm (the same as --yes).
  "--confirm",
]);

const requiredOptionValue = (
  args: readonly string[],
  index: number,
  option: string
): string => {
  const value = args[index + 1];
  if (!value) {
    throw new SimpleChangesError(
      `${option} requires a value`,
      EXIT_CODES.usage
    );
  }
  return value;
};

const changelogHandlingValue = (
  value: string
): RepoPolicy["changelogHandling"] => {
  if (
    !["delegate-if-available", "preserve-and-report", "ask"].includes(value)
  ) {
    throw new SimpleChangesError(
      "--changelog must be delegate-if-available, preserve-and-report, or ask",
      EXIT_CODES.usage
    );
  }
  return value as RepoPolicy["changelogHandling"];
};

const CHANGELOG_INSTALL_FLAG_VALUES: Record<string, ChangelogInstallDecision> =
  {
    "after-shipment": "install-after-shipment",
    decline: "declined",
    later: "install-later",
    now: "install-now",
  };

const changelogInstallValue = (value: string): ChangelogInstallDecision => {
  const decision = CHANGELOG_INSTALL_FLAG_VALUES[value];
  if (!decision) {
    throw new SimpleChangesError(
      "--changelog-install must be now, after-shipment, later, or decline",
      EXIT_CODES.usage
    );
  }
  return decision;
};

const applyShippingModeOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  if (option !== "--shipping-mode") {
    return false;
  }
  if (
    !(value === "standard" || value === "expedited" || value === "break-glass")
  ) {
    throw new SimpleChangesError(
      "--shipping-mode must be standard, expedited, or break-glass",
      EXIT_CODES.usage
    );
  }
  options.shippingMode = value;
  return true;
};

const applyFinishOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  if (option !== "--finish") {
    return false;
  }
  const finishAliases = {
    integrate: "integrate",
    merge: "integrate",
    "open-change-request": "open-change-request",
    review: "open-change-request",
    ship: "ship",
  } as const;
  const finish = finishAliases[value as keyof typeof finishAliases];
  if (!finish) {
    throw new SimpleChangesError(
      "--finish must be review, integrate, or ship",
      EXIT_CODES.usage
    );
  }
  options.defaultFinish = finish;
  return true;
};

const applyHandoffOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  if (option !== "--handoff") {
    return false;
  }
  const timingAliases = {
    ask: "confirm-ready",
    automatic: "automatic",
    "confirm-ready": "confirm-ready",
    "user-signaled": "user-signaled",
  } as const;
  const timing = timingAliases[value as keyof typeof timingAliases];
  if (!timing) {
    throw new SimpleChangesError(
      "--handoff must be ask, automatic, or user-signaled",
      EXIT_CODES.usage
    );
  }
  options.handoffTiming = timing;
  return true;
};

// Each managed instruction block is added or left alone.
const INSTRUCTION_BLOCK_OPTIONS = {
  "--instruction-pointer": "instructionPointer",
  "--review-loop-rule": "reviewLoopRule",
  "--scratch-file-rule": "scratchFileRule",
} as const;

const applyInstructionBlockOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  const key =
    INSTRUCTION_BLOCK_OPTIONS[option as keyof typeof INSTRUCTION_BLOCK_OPTIONS];
  if (!key) {
    return false;
  }
  if (value !== "add" && value !== "leave") {
    throw new SimpleChangesError(
      `${option} must be add or leave`,
      EXIT_CODES.usage
    );
  }
  options[key] = value;
  return true;
};

const applyMigrationOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  if (option === "--migration-handling") {
    const values: RepoPolicy["migrationHandling"][] = [
      "ask-after-review",
      "auto-apply-reviewed-routine",
      "auto-apply-reviewed",
      "never",
    ];
    if (!values.includes(value as RepoPolicy["migrationHandling"])) {
      throw new SimpleChangesError(
        `--migration-handling must be one of ${values.join(", ")}`,
        EXIT_CODES.usage
      );
    }
    options.migrationHandling = value as RepoPolicy["migrationHandling"];
    return true;
  }
  if (option !== "--migration-target") {
    return false;
  }
  try {
    options.migrationTargets = [
      ...options.migrationTargets,
      ...parseMigrationTargets(value),
    ];
  } catch (error) {
    throw SimpleChangesError.withCause(
      error instanceof Error ? error.message : "Invalid migration target.",
      EXIT_CODES.usage,
      error
    );
  }
  return true;
};

const applySignatureRoleOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  if (option !== "--role") {
    return false;
  }
  const roles: ProposalSignatureRole[] = ["authored", "reviewed", "merged"];
  if (!roles.includes(value as ProposalSignatureRole)) {
    throw new SimpleChangesError(
      `--role must be one of ${roles.join(", ")}`,
      EXIT_CODES.usage
    );
  }
  options.signatureRole = value as ProposalSignatureRole;
  return true;
};

const applyProposalSignaturesOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  if (option !== "--proposal-signatures") {
    return false;
  }
  const values: RepoPolicy["proposalSignatures"][] = [
    "agent-and-version",
    "none",
  ];
  if (!values.includes(value as RepoPolicy["proposalSignatures"])) {
    throw new SimpleChangesError(
      `--proposal-signatures must be one of ${values.join(", ")}`,
      EXIT_CODES.usage
    );
  }
  options.proposalSignatures = value as RepoPolicy["proposalSignatures"];
  return true;
};

const applyProposalSchedulingOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  if (option !== "--proposal-scheduling") {
    return false;
  }
  const values: RepoPolicy["proposalScheduling"][] = [
    "balanced",
    "consecutive",
    "parallel",
  ];
  if (!values.includes(value as RepoPolicy["proposalScheduling"])) {
    throw new SimpleChangesError(
      `--proposal-scheduling must be one of ${values.join(", ")}`,
      EXIT_CODES.usage
    );
  }
  options.proposalScheduling = value as RepoPolicy["proposalScheduling"];
  return true;
};

const applyAuthoringValuedOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  if (option !== "--authoring") {
    return false;
  }
  options.authoring = value;
  return true;
};

const applyCommunicationValuedOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  if (option !== "--communication") {
    return false;
  }
  if (!isCommunicationStyle(value)) {
    throw new SimpleChangesError(
      `--communication must be ${COMMUNICATION_STYLES.join(" or ")}`,
      EXIT_CODES.usage
    );
  }
  options.communication = value;
  return true;
};

const applySetupValuedOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  if (option === "--git-push-authorization") {
    const values: RepoPolicy["gitPushAuthorization"][] = [
      "configure-harness",
      "ask",
      "never",
    ];
    if (!values.includes(value as RepoPolicy["gitPushAuthorization"])) {
      throw new SimpleChangesError(
        `--git-push-authorization must be one of ${values.join(", ")}`,
        EXIT_CODES.usage
      );
    }
    options.gitPushAuthorization = value as RepoPolicy["gitPushAuthorization"];
    return true;
  }
  if (option === "--changelog") {
    options.changelogHandling = changelogHandlingValue(value);
    return true;
  }
  if (option === "--changelog-install") {
    options.changelogInstall = changelogInstallValue(value);
    return true;
  }
  if (option === "--concurrent-work") {
    if (!["allow-claimed", "strict"].includes(value)) {
      throw new SimpleChangesError(
        "--concurrent-work must be allow-claimed or strict",
        EXIT_CODES.usage
      );
    }
    options.concurrentWork = value as "allow-claimed" | "strict";
    return true;
  }
  if (
    applyProposalSchedulingOption(options, option, value) ||
    applyProposalSignaturesOption(options, option, value) ||
    applySignatureRoleOption(options, option, value) ||
    applyFinishOption(options, option, value) ||
    applyHandoffOption(options, option, value) ||
    applyInstructionBlockOption(options, option, value) ||
    applyMigrationOption(options, option, value)
  ) {
    return true;
  }
  if (option === "--guidance-decision") {
    if (
      !(["accepted", "reviewed", "deferred"] as const).includes(
        value as RepoPolicy["guidance"]["disposition"]
      )
    ) {
      throw new SimpleChangesError(
        "--guidance-decision must be accepted, reviewed, or deferred",
        EXIT_CODES.usage
      );
    }
    options.guidanceDecision = value as RepoPolicy["guidance"]["disposition"];
    return true;
  }
  if (option === "--instruction-file") {
    options.instructionFile = value;
    return true;
  }
  if (option === "--ui-versioning") {
    const versioningAliases = {
      "date-only": "date-only",
      "number-and-date": "number-and-date",
      "number-only": "number-only",
      repository: "repository-convention",
      "repository-convention": "repository-convention",
    } as const;
    const versioning =
      versioningAliases[value as keyof typeof versioningAliases];
    if (!versioning) {
      throw new SimpleChangesError(
        "--ui-versioning must be repository, number-and-date, date-only, or number-only",
        EXIT_CODES.usage
      );
    }
    options.uiArtifacts = true;
    options.uiArtifactVersioning = versioning;
    return true;
  }
  return false;
};

// Options that may be given more than once, each adding one text value.
const REPEATED_TEXT_OPTIONS: Record<
  string,
  "awaitingUser" | "queuedProposals" | "readinessEvidence" | undefined
> = {
  "--awaiting-user": "awaitingUser",
  "--queued-proposal": "queuedProposals",
  "--readiness-evidence": "readinessEvidence",
};

const parseHarnessOption = (options: CliOptions, value: string): void => {
  if (["grok", "grok-bot", "grok-build"].includes(value)) {
    options.declaredGrok = value;
    return;
  }
  if (value !== "claude-code" && value !== "codex") {
    throw new SimpleChangesError(
      "--harness must be claude-code or codex",
      EXIT_CODES.usage
    );
  }
  options.harness = value;
};

const applyLoopValuedOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  const textOptions: Record<string, keyof CliOptions> = {
    "--adapter": "adapter",
    "--agent": "agentName",
    "--agent-id": "agentId",
    "--apply-plan": "applyPlanPath",
    "--approval-reference": "approvalReference",
    "--approved-by": "approvedBy",
    "--authoring-request": "authoringRequest",
    "--base": "baseRef",
    "--branch": "branchName",
    "--changelog-receipt": "changelogReceiptPath",
    "--claim-id": "claimId",
    "--decisions": "decisionsPath",
    "--deltas": "forkDeltas",
    "--destination": "forkDestination",
    "--file": "filePath",
    "--final-remote-pages": "finalRemotePagesPath",
    "--fork-discovery": "releaseForkDiscoveryPath",
    "--head": "headRef",
    "--hold-id": "holdId",
    "--install": "releaseInstallPath",
    "--manifest-digest": "manifestDigest",
    "--name": "forkName",
    "--no-proposal": "noProposal",
    "--observation-digest": "observationDigest",
    "--opening-remote-inventory": "openingRemoteInventoryPath",
    "--output": "outputPath",
    "--owner-ref": "ownerRef",
    "--pages": "pagesPath",
    "--pause-receipt": "pauseReceiptId",
    "--pending": "pendingPath",
    "--policy-request": "policyRequest",
    "--prior-receipt": "priorReceiptPath",
    "--provider-receipt": "providerReceiptPath",
    "--purpose": "purpose",
    "--reason": "reason",
    "--receipt": "receiptPath",
    "--remote": "remoteName",
    "--request": "requestPath",
    "--run-id": "runId",
    "--skill-dir": "skillDirectory",
    "--skill-path": "releaseSkillPath",
    "--smoke": "releaseSmoke",
    "--source-branch": "sourceBranch",
    "--state": "statePath",
    "--status-digest": "statusDigest",
    "--tag": "releaseTag",
    "--template": "templatePath",
    "--unit": "unitId",
    "--until-merged": "untilMerged",
    "--upstream": "forkUpstream",
  };
  const key = textOptions[option];
  if (key) {
    Object.assign(options, { [key]: value });
    return true;
  }
  if (option === "--worktree") {
    options.worktreePath = resolve(value);
    return true;
  }
  if (option === "--target") {
    options.targetRef = value;
    return true;
  }
  if (option === "--evidence") {
    options.evidencePaths.push(resolve(value));
    return true;
  }
  const repeated = REPEATED_TEXT_OPTIONS[option];
  if (repeated) {
    options[repeated].push(value);
    return true;
  }
  if (option === "--root") {
    options.roots.push(resolve(value));
    return true;
  }
  if (option === "--harness") {
    parseHarnessOption(options, value);
    return true;
  }
  if (option === "--ready-receipt") {
    options.readyReceiptPath = resolve(value);
    return true;
  }
  if (option === "--lineage-receipt") {
    options.lineageReceiptPath = resolve(value);
    return true;
  }
  if (archiveOption(option, value, options)) {
    return true;
  }
  if (option === "--disposition") {
    if (!["preserve-in-place", "detach-clean-checkout"].includes(value)) {
      throw new SimpleChangesError(
        "--disposition must be preserve-in-place or detach-clean-checkout",
        EXIT_CODES.usage
      );
    }
    options.disposition = value as
      | "preserve-in-place"
      | "detach-clean-checkout";
    return true;
  }
  if (option === "--request-action") {
    if (!["request-pause", "request-detach", "notify-resume"].includes(value)) {
      throw new SimpleChangesError(
        "--request-action must be request-pause, request-detach, or notify-resume",
        EXIT_CODES.usage
      );
    }
    options.requestAction = value as NonNullable<CliOptions["requestAction"]>;
    return true;
  }
  return false;
};

const enumOption = <T extends string>(
  option: string,
  value: string,
  allowed: readonly T[]
): T => {
  if (!allowed.includes(value as T)) {
    throw new SimpleChangesError(
      `${option} must be ${allowed.slice(0, -1).join(", ")}${allowed.length > 2 ? "," : ""} or ${allowed.at(-1)}`,
      EXIT_CODES.usage
    );
  }
  return value as T;
};

const applyHoldValuedOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  if (option === "--for") {
    options.holdAction = enumOption(option, value, SHIP_HOLD_ACTIONS);
    return true;
  }
  if (option === "--hold-scope") {
    options.holdScope = enumOption(option, value, SHIP_HOLD_SCOPES);
    return true;
  }
  if (option === "--severity") {
    options.holdSeverity = enumOption(option, value, SHIP_HOLD_SEVERITIES);
    return true;
  }
  return false;
};

const LEDGER_TEXT_OPTIONS: Record<string, keyof CliOptions> = {
  "--attempt-id": "attemptId",
  "--authors-digest": "authorsDigest",
  "--decision-id": "decisionId",
  "--instance": "instanceId",
  "--proposal": "proposalId",
  "--session": "sessionId",
};

const applyLedgerValuedOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  const key = LEDGER_TEXT_OPTIONS[option];
  if (key) {
    Object.assign(options, { [key]: value });
    return true;
  }
  if (option === "--commit") {
    options.commits.push(value);
    return true;
  }
  if (option === "--would-author") {
    options.wouldAuthors.push(value);
    return true;
  }
  if (option === "--verified-route") {
    options.verifiedRoutes.push(value);
    return true;
  }
  if (option === "--identity-receipt") {
    options.identityReceipt = parseIdentityReceipt(value);
    return true;
  }
  if (option === "--reviewer-instance") {
    options.reviewerInstance = parseReviewerInstanceOption(value);
    return true;
  }
  if (option === "--replays") {
    options.replays = [
      ...(options.replays ?? []),
      ...value.split(",").map((source) => source.trim()),
    ];
    return true;
  }
  if (option === "--leave-uncovered") {
    options.leaveUncovered.push(
      ...value
        .split(",")
        .map((sha) => sha.trim())
        .filter(Boolean)
    );
    return true;
  }
  if (option === "--contribution") {
    if (value !== "implementation") {
      throw new SimpleChangesError(
        "--contribution must be implementation",
        EXIT_CODES.usage
      );
    }
    options.contribution = value;
    return true;
  }
  return false;
};

const applyLockWaitValuedOption = (
  options: CliOptions,
  option: string,
  value: string
): boolean => {
  if (option !== "--timeout-ms") {
    return false;
  }
  const timeoutMs = Number(value);
  if (
    !(
      Number.isInteger(timeoutMs) &&
      timeoutMs >= 0 &&
      timeoutMs <= LOOP_LOCK_WAIT_MAX_MS
    )
  ) {
    throw new SimpleChangesError(
      `--timeout-ms must be an integer from 0 to ${LOOP_LOCK_WAIT_MAX_MS}`,
      EXIT_CODES.usage
    );
  }
  options.waitLockTimeoutMs = timeoutMs;
  return true;
};

const applyValuedOption = (
  options: CliOptions,
  option: string,
  value: string
): void => {
  if (
    applyShippingModeOption(options, option, value) ||
    applySetupValuedOption(options, option, value) ||
    applyAuthoringValuedOption(options, option, value) ||
    applyCommunicationValuedOption(options, option, value) ||
    applyLoopValuedOption(options, option, value) ||
    applyHoldValuedOption(options, option, value) ||
    applyLedgerValuedOption(options, option, value) ||
    applyLockWaitValuedOption(options, option, value)
  ) {
    return;
  }
  if (option === "--mode") {
    const modes: InitializationMode[] = [
      "handoff",
      "preview",
      "sync",
      "queue",
      "sweep",
      "integrate",
      "ship",
      "reconcile",
      "resume",
      "pause",
    ];
    if (!modes.includes(value as InitializationMode)) {
      throw new SimpleChangesError(
        `--mode must be one of ${modes.join(", ")}`,
        EXIT_CODES.usage
      );
    }
    options.mode = value as InitializationMode;
    return;
  }
  if (option === "--production") {
    if (!["ask", "allow", "deny"].includes(value)) {
      throw new SimpleChangesError(
        "--production must be ask, allow, or deny",
        EXIT_CODES.usage
      );
    }
    options.productionDeploy = value as RepoPolicy["productionDeploy"];
    return;
  }
  if (option === "--questions") {
    if (!["blocking-only", "always", "never"].includes(value)) {
      throw new SimpleChangesError(
        "--questions must be blocking-only, always, or never",
        EXIT_CODES.usage
      );
    }
    options.questions = value as RepoPolicy["questions"];
    return;
  }
  if (option === "--repo") {
    options.repo = resolve(value);
    options.repoProvided = true;
    return;
  }
  if (option === "--scope") {
    // `personal` names the same private scope as `user`.
    if (!["user", "personal", "repository", "run"].includes(value)) {
      throw new SimpleChangesError(
        "--scope must be user (or personal), repository, or run",
        EXIT_CODES.usage
      );
    }
    options.scope = (value === "personal" ? "user" : value) as SetupScope;
    return;
  }
  if (option === "--version") {
    options.releaseVersion = value;
    return;
  }
  const settleMs = Number(value);
  if (!(Number.isInteger(settleMs) && settleMs >= 0 && settleMs <= 60_000)) {
    throw new SimpleChangesError(
      "--settle-ms must be an integer from 0 to 60000",
      EXIT_CODES.usage
    );
  }
  options.settleMs = settleMs;
};

const applyCommandBooleanOption = (
  options: CliOptions,
  option: string
): boolean => {
  if (option === "--preserve-claims") {
    options.preserveClaims = true;
    return true;
  }
  if (option === "--worktree-preflight") {
    options.worktreePreflight = true;
    return true;
  }
  if (option === "--quick-start") {
    options.quickStart = true;
    return true;
  }
  if (option === "--full-self-drive") {
    options.fullSelfDrive = true;
    return true;
  }
  if (option === "--disable") {
    options.disablePreset = true;
    return true;
  }
  if (option === "--hook") {
    options.hook = true;
    return true;
  }
  if (option === "--write") {
    options.write = true;
    return true;
  }
  return false;
};

// The remote reconciliation flags of `loop finalize` and `loop
// reconcile-remote-branches`.
const applyRemoteBooleanOption = (
  options: CliOptions,
  option: string
): boolean => {
  if (option === "--fetch") {
    options.fetch = true;
    return true;
  }
  if (option === "--no-remote-fetch") {
    options.noRemoteFetch = true;
    return true;
  }
  return false;
};

const applyBooleanOption = (options: CliOptions, option: string): void => {
  if (option === "--acknowledge-push-scope") {
    options.acknowledgePushScope = true;
  } else if (option === "--all") {
    options.all = true;
  } else if (option === "--already-live") {
    options.alreadyLive = true;
  } else if (option === "--production-authorized") {
    options.productionAuthorized = true;
  } else if (option === "--version-authorized") {
    options.versionAuthorized = true;
  } else if (option === "--json") {
    options.json = true;
  } else if (option === "--local-only") {
    options.localOnly = true;
  } else if (option === "--override-halt") {
    options.overrideHalt = true;
  } else if (option === "--changelog-required") {
    options.changelogRequired = true;
  } else if (option === "--check") {
    options.check = true;
  } else if (option === "--complete-identity") {
    options.completeIdentity = true;
  } else if (option === "--dry-run") {
    options.dryRun = true;
  } else if (option === "--detached") {
    options.detached = true;
  } else if (option === "--stale-lease") {
    options.staleLease = true;
  } else if (option === "--tag-automation-authorized") {
    options.tagAutomationAuthorized = true;
  } else if (option === "--ready") {
    options.ready = true;
  } else if (option === "--release") {
    options.releaseClaim = true;
  } else if (option === "--ui-artifacts") {
    options.uiArtifacts = true;
  } else if (option === "--wait-lock") {
    options.waitLock = true;
  } else {
    options.yes = true;
  }
};

/**
 * A command line as the parser reads it. The refusal log names the command
 * from these same options (`logRefusal`), so the two never read it apart.
 */
export interface ParsedCommandLine {
  options: CliOptions;
  /** The first argument the parser refused, or null when it refused none. */
  refusal: Error | null;
}

// Once an argument is refused, the rest are still read the same way, so the
// options name the command the whole line names, but of their options only
// these, which the refusal log reads, are applied; no other value is read.
const OPTIONS_READ_AFTER_A_REFUSAL: ReadonlySet<string> = new Set([
  "--dry-run",
  "--mode",
  "--repo",
  "--run-id",
]);

/**
 * Parses the arguments after the command. The first argument it refuses is
 * returned rather than thrown, with the same message and exit code, beside
 * the options of the whole line.
 */
export const parseCommandLine = (
  args: readonly string[]
): ParsedCommandLine => {
  const options: CliOptions = {
    acknowledgePushScope: false,
    all: false,
    alreadyLive: false,
    awaitingUser: [],
    changelogRequired: false,
    check: false,
    commits: [],
    completeIdentity: false,
    detached: false,
    dryRun: false,
    evidencePaths: [],
    fetch: false,
    help: false,
    hook: false,
    json: false,
    leaveUncovered: [],
    localOnly: false,
    migrationTargets: [],
    noRemoteFetch: false,
    overrideHalt: false,
    positional: [],
    productionAuthorized: false,
    queuedProposals: [],
    readinessEvidence: [],
    ready: false,
    releaseClaim: false,
    repo: process.cwd(),
    repoProvided: false,
    roots: [],
    settleMs: 0,
    staleLease: false,
    tagAutomationAuthorized: false,
    uiArtifacts: false,
    verifiedRoutes: [],
    versionAuthorized: false,
    waitLock: false,
    wouldAuthors: [],
    write: false,
    yes: false,
  };
  let refusal: Error | null = null;
  const read = (option: string, apply: () => void): void => {
    if (refusal !== null && !OPTIONS_READ_AFTER_A_REFUSAL.has(option)) {
      return;
    }
    try {
      apply();
    } catch (error) {
      refusal ??= error instanceof Error ? error : new Error(String(error));
    }
  };
  let index = 0;
  while (index < args.length) {
    const argument = args[index] ?? "";
    if (argument === "--") {
      options.positional.push(...args.slice(index + 1));
      break;
    }
    if (argument === "--help" || argument === "-h") {
      read(argument, () => {
        options.help = true;
      });
      index += 1;
      continue;
    }
    if (BOOLEAN_OPTIONS.has(argument)) {
      read(argument, () => {
        if (
          !(
            applyCommandBooleanOption(options, argument) ||
            applyRemoteBooleanOption(options, argument)
          )
        ) {
          applyBooleanOption(options, argument);
        }
      });
      index += 1;
      continue;
    }
    if (VALUED_OPTIONS.has(argument)) {
      const valueIndex = index;
      read(argument, () =>
        applyValuedOption(
          options,
          argument,
          requiredOptionValue(args, valueIndex, argument)
        )
      );
      index += 2;
      continue;
    }
    if (argument.startsWith("--")) {
      read(argument, () => {
        throw new SimpleChangesError(
          `Unknown option: ${argument}. Run 'simple-changes help' for usage.`,
          EXIT_CODES.usage
        );
      });
    } else if (argument) {
      options.positional.push(argument);
    }
    index += 1;
  }
  return { options, refusal };
};

const writeOutput = (value: unknown, json: boolean, text: string): void => {
  process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : text);
};

const STATUS_READ_ONLY_NOTE =
  "Read-only: nothing was fetched, locked, or written, and local checkouts may be behind their remotes; state that could not be read shows as unknown.";

const READY_CHECKOUT_NOTES: Record<string, string> = {
  false: " (checkout absent)",
  null: " (checkout unknown)",
};

const short = (sha: string | null): string => sha?.slice(0, 8) ?? "(none)";

const renderStatusLease = (lease: StatusRepository["lease"]): string[] => {
  if (isUnknown(lease)) {
    return [`  Lease: unknown (${lease.error})`];
  }
  if (!lease) {
    return [];
  }
  const { awaitingUser } = lease;
  return [
    `  Lease: ${lease.runId} (${lease.mode}) by ${lease.ownerAgentId}, controller ${lease.controllerStatus}, liveness ${lease.liveness.state} (last activity ${lease.liveness.lastUpdatedAt})`,
    ...(isUnknown(awaitingUser)
      ? [`    Awaiting the user: unknown (${awaitingUser.error})`]
      : (awaitingUser ?? []).map(
          (question) => `    Awaiting the user: ${question}`
        )),
  ];
};

const renderStatusSection = <T>(
  label: string,
  items: T[] | { error: string; state: "unknown" },
  render: (item: T) => string
): string[] =>
  isUnknown(items)
    ? [`  ${label}: unknown (${items.error})`]
    : items.map((item) => `  ${render(item)}`);

const renderStatusGuidance = (
  guidance: StatusRepository["guidance"]
): string[] => {
  if (isUnknown(guidance)) {
    return [`  Guidance: unknown (${guidance.error})`];
  }
  return guidance.state === "current"
    ? []
    : [
        `  Guidance: ${guidance.state} (stored ${guidance.storedVersion ?? "none"}, this runtime ${guidance.currentVersion})`,
      ];
};

const renderStatusRepository = (status: StatusRepository): string[] => {
  const lines = [
    ...renderStatusLease(status.lease),
    ...renderStatusSection(
      "Claims",
      status.claims,
      (claim) =>
        `Claim ${claim.state}: ${claim.path} by ${claim.agentId} (${claim.adapter}); checkout ${claim.checkout}`
    ),
    ...renderStatusSection(
      "Holds",
      status.holds,
      (hold) =>
        `Hold ${hold.status} (${hold.severity} ${hold.scope}) by ${hold.owner}: ${hold.reason}`
    ),
    ...renderStatusSection(
      "Ready work",
      status.readyWork,
      (item) =>
        `Ready work ${item.freshness}${READY_CHECKOUT_NOTES[String(item.checkoutPresent)] ?? ""}: ${item.branch} at ${short(item.headSha)} by ${item.owner}; ${item.detail}`
    ),
    ...renderStatusGuidance(status.guidance),
  ];
  const objectStore = (status.objectStore?.warnings ?? []).map(
    (warning) => `  Warning: ${warning}`
  );
  return [
    status.repository,
    ...(lines.length > 0 ? lines : ["  Nothing in flight."]),
    ...objectStore,
  ];
};

const renderStatusReport = (report: StatusReport): string => {
  const lines = [
    `Simple Changes status across ${report.repositories.length} repositor${report.repositories.length === 1 ? "y" : "ies"} under ${report.roots.length} root(s).`,
    ...report.repositories.flatMap(renderStatusRepository),
  ];
  if (report.forks.length > 0) {
    lines.push(
      report.upstream
        ? `Forks, compared with ${report.upstream.path} at ${report.upstream.version} (guidance ${report.upstream.guidanceVersion}):`
        : "Forks (no installed Simple Changes source to compare with):"
    );
    for (const fork of report.forks.filter((item) => !item.linkedWorktree)) {
      lines.push(
        `  ${fork.state}: ${fork.name} at ${fork.path}, runtime ${fork.runtimeVersion ?? "unknown"} (guidance ${fork.guidanceVersion ?? "unknown"}), pinned ${fork.pin}`
      );
    }
    const linked = report.forks.filter((item) => item.linkedWorktree).length;
    if (linked > 0) {
      lines.push(
        `  ${linked} more fork cop${linked === 1 ? "y" : "ies"} in linked worktrees; --json lists them.`
      );
    }
  }
  lines.push(STATUS_READ_ONLY_NOTE);
  return `${lines.join("\n")}\n`;
};

const runStatus = (options: CliOptions): void => {
  if (options.positional.length > 0) {
    throw new SimpleChangesError(
      `Unexpected argument: ${options.positional[0]}`,
      EXIT_CODES.usage
    );
  }
  if (!options.all) {
    if (options.roots.length > 0) {
      throw new SimpleChangesError(
        "--root applies only with --all.",
        EXIT_CODES.usage
      );
    }
    const status = repositoryStatusFor(options.repo);
    writeOutput(
      status,
      options.json,
      `${[...renderStatusRepository(status), STATUS_READ_ONLY_NOTE].join("\n")}\n`
    );
    return;
  }
  const report = statusAll({
    roots: options.roots,
    runtime: { skillDirectory: PACKAGE_ROOT, version: VERSION },
  });
  writeOutput(report, options.json, renderStatusReport(report));
};

const runInventory = (options: CliOptions): void => {
  const inventory = captureInventory(options.repo, {
    includeObjectStore: true,
  });
  writeOutput(inventory, options.json, renderInventory(inventory));
};

const runPreview = async (options: CliOptions): Promise<number> => {
  if (
    options.positional[0] === "committed" &&
    options.positional.length === 1
  ) {
    const report = await committedPreview(
      {
        base: requireCliOption(options.baseRef, "--base"),
        claimId: requireCliOption(options.claimId, "--claim-id"),
        head: requireCliOption(options.headRef, "--head"),
        repo: options.repo,
        target: requireCliOption(options.targetRef, "--target"),
        worktree: requireCliOption(options.worktreePath, "--worktree"),
      },
      options.settleMs
    );
    const text = [
      report.warning,
      `Review ${report.review.head} against ${report.review.target} at ${report.review.base}`,
      `Source: ${report.review.sourceWorktree}`,
      ...report.review.paths.map((path) => `  ${path}`),
      ...report.preserved.map(
        (item) => `Preserve in ${item.worktree}: ${item.paths.join(", ")}`
      ),
      ...report.blockers.map((reason) => `Stop: ${reason}`),
    ];
    writeOutput(report, options.json, `${text.join("\n")}\n`);
    return report.blockers.length ? EXIT_CODES.unsafe : EXIT_CODES.success;
  }
  if (
    options.positional.length ||
    options.headRef ||
    options.targetRef ||
    options.worktreePath ||
    options.claimId ||
    options.baseRef
  ) {
    throw new SimpleChangesError(
      "Use preview committed with --worktree, --claim-id, --head, --target and --base.",
      EXIT_CODES.usage
    );
  }
  const opening = captureInventory(options.repo);
  if (options.settleMs > 0) {
    await sleep(options.settleMs);
  }
  const current = captureInventory(options.repo);
  const comparison = compareSnapshots(opening, current);
  const plan = buildPreviewPlan(opening, current, comparison);
  writeOutput(plan, options.json, renderPlan(plan));
  return EXIT_CODES.success;
};

/**
 * A refusal a command made by returning its exit code, such as an incomplete
 * `author coverage`: its output is written and its exit code kept, and the
 * CLI records it in the refusal log as it records a thrown refusal.
 */
interface ReturnedRefusal extends RefusalMetadata {
  guard: RefusalGuardId;
}

type CommandResult = number | ReturnedRefusal;

const returnedRefusal = (
  exitCode: number,
  guard: RefusalGuardId
): ReturnedRefusal => ({ blockers: [], exitCode, guard });

// What the refusal log records for a relinquished finalization: the blocker
// its next step addresses, and every blocker kind that stood, cleanup errors
// classified as the next step classifies them.
const relinquishedGuard = (
  result: LoopFinalizationResult
): { blockers: string[]; guard: RefusalGuardId } => {
  const kind = result.receipt.nextStep?.kind;
  return {
    blockers: blockerKindsByPriority(result.blockers, result.cleanup.errors),
    guard:
      kind !== undefined && isFinalizationGuard(kind)
        ? kind
        : FINALIZE_INCOMPLETE_GUARD,
  };
};

// Read-only: it reads where refusals are logged and writes nothing, not even
// the state directory.
const runReport = async (options: CliOptions): Promise<void> => {
  if (options.positional[0] === "friction") {
    const { frictionReport } = await import("./lib/friction.ts");
    const report = frictionReport(options);
    writeOutput(report, options.json, `${report.text}\n`);
    return;
  }
  if (options.positional.length !== 1 || options.positional[0] !== "refusals") {
    throw new SimpleChangesError(
      "report requires refusals or friction",
      EXIT_CODES.usage
    );
  }
  const location = locateRefusalLog(options.repo);
  if (location === null) {
    throw new SimpleChangesError(
      `Cannot find the repository of ${options.repo} from its .git entries; run report refusals inside a checkout, with GIT_DIR and GIT_COMMON_DIR unset.`,
      EXIT_CODES.inventory,
      { guard: "refusal-log-unlocated" }
    );
  }
  const report = summarizeRefusals(
    readRefusalLog(location.commonGitDirectory),
    location
  );
  writeOutput(report, options.json, renderRefusalReport(report));
};

const defaultChoiceIndex = (
  choices: readonly OnboardingChoice[],
  defaultValue: string
): number => {
  const index = choices.findIndex((choice) => choice.value === defaultValue);
  return index >= 0 ? index : 0;
};

const createCliPrompter = (
  options: CliOptions
): {
  close: () => void;
  prompter: OnboardingPrompter;
} => {
  const output = options.json ? process.stderr : process.stdout;
  const reader = createInterface({
    input: process.stdin,
    output,
    terminal: true,
  });
  const choose = (
    question: string,
    choices: readonly OnboardingChoice[],
    defaultValue: string
  ): Promise<string> => {
    const selectedDefault = defaultChoiceIndex(choices, defaultValue);
    output.write(`\n${question}\n\n`);
    for (const [index, choice] of choices.entries()) {
      const recommendation = index === selectedDefault ? " (Recommended)" : "";
      output.write(`  ${index + 1}. ${choice.label}${recommendation}\n`);
      for (const line of choice.description.split("\n")) {
        output.write(`     ${line}\n`);
      }
    }
    const askForChoice = async (): Promise<string> => {
      const answer = (
        await reader.question(
          `\nChoose 1-${choices.length} [${selectedDefault + 1}]: `
        )
      ).trim();
      if (!answer) {
        return choices[selectedDefault]?.value ?? choices[0]?.value ?? "";
      }
      const selectedIndex = Number(answer) - 1;
      const selected = choices[selectedIndex];
      if (selected && Number.isInteger(selectedIndex)) {
        return selected.value;
      }
      output.write(`Please choose a number from 1 to ${choices.length}.\n`);
      return askForChoice();
    };
    return askForChoice();
  };
  return {
    close: () => reader.close(),
    prompter: {
      choose,
      confirm: async (summary: string): Promise<boolean> => {
        if (options.yes) {
          return true;
        }
        output.write(`\n${summary}\n`);
        const answer = (
          await reader.question("\nConfirm these preferences? [Y/n]: ")
        )
          .trim()
          .toLowerCase();
        return answer === "" || answer === "y" || answer === "yes";
      },
      input: (question: string): Promise<string> =>
        reader.question(`\n${question}\n> `).then((answer) => answer.trim()),
      present: (message: string): void => {
        output.write(`\n${message}\n`);
      },
    },
  };
};

const setupNeedsPrompt = (
  options: CliOptions,
  changelogRelevant: boolean,
  instructionTargetCount: number,
  changelogInstallOffered = false
): boolean =>
  !(
    options.defaultFinish &&
    (!changelogRelevant || options.changelogHandling) &&
    (!changelogInstallOffered || options.changelogInstall) &&
    options.questions &&
    options.scope &&
    options.gitPushAuthorization &&
    (options.defaultFinish !== "ship" ||
      (options.productionDeploy && options.shippingMode)) &&
    (!(
      options.migrationHandling &&
      ["auto-apply-reviewed-routine", "auto-apply-reviewed"].includes(
        options.migrationHandling
      )
    ) ||
      options.migrationTargets.length > 0) &&
    (!options.uiArtifacts || options.uiArtifactVersioning) &&
    (instructionTargetCount === 0 ||
      options.instructionPointer === "leave" ||
      (instructionTargetCount === 1 &&
        options.instructionPointer === "add" &&
        options.handoffTiming)) &&
    (instructionTargetCount <= 1 ||
      (options.scratchFileRule !== "add" &&
        options.reviewLoopRule !== "add")) &&
    options.yes
  );

const setupPolicyPath = (
  scope: SetupScope,
  primaryCheckout: string | null
): string | null => {
  if (scope === "repository") {
    if (!primaryCheckout) {
      throw new SimpleChangesError(
        "Repository-scoped setup requires a Git repository.",
        EXIT_CODES.usage
      );
    }
    return resolve(primaryCheckout, ".simple-changes.json");
  }
  if (scope === "user") {
    return resolvePersonalPolicyPath();
  }
  return null;
};

const setupOutcome = (
  confirmed: boolean,
  written: boolean,
  path: string | null
): string => {
  if (!confirmed) {
    return "Preferences were not saved.";
  }
  if (written) {
    return `Saved preferences to ${path}.`;
  }
  return "Selected these preferences for this run; no file was written.";
};

const describeChangelogCapability = (
  coordination: ChangelogCoordination
): string => {
  if (coordination.capabilityAvailable) {
    return "available";
  }
  return coordination.capabilityStatus === "not-applicable"
    ? `not applicable (${coordination.providerDistribution ?? "discovery-only"} distribution owns no public release files)`
    : "not available";
};

const setupContext = (
  repositoryPath: string
): {
  changelog: ReturnType<typeof inspectChangelogCoordination>;
  existingPersonalDefaults: RepoPolicy | null;
  forgeProvider: string | null;
  policy: RepoPolicy;
  primaryCheckout: string | null;
} => {
  const personalPolicy = loadPersonalPolicy();
  if (!setupHasRepository(repositoryPath)) {
    return {
      changelog: inspectChangelogCoordination(null),
      existingPersonalDefaults:
        personalPolicy.source === "user" ? personalPolicy.value : null,
      forgeProvider: null,
      policy: personalPolicy.value,
      primaryCheckout: null,
    };
  }
  const inventory = captureInventory(repositoryPath);
  const targetBinding = inventory.repository.remoteBindings.find(
    (binding) => binding.name === inventory.repository.targetRemote
  );
  return {
    changelog: inspectChangelogCoordination(
      inventory.repository.primaryCheckout
    ),
    existingPersonalDefaults:
      personalPolicy.source === "user" ? personalPolicy.value : null,
    forgeProvider: targetBinding?.provider ?? null,
    policy: basePolicy(inventory.repository.primaryCheckout, {
      commonGitDirectory: inventory.repository.commonGitDirectory,
    }).value,
    primaryCheckout: inventory.repository.primaryCheckout,
  };
};

const SETUP_INPUT_KEYS = [
  "changelogHandling",
  "changelogInstall",
  "concurrentWork",
  "defaultFinish",
  "gitPushAuthorization",
  "handoffTiming",
  "instructionFile",
  "instructionPointer",
  "migrationHandling",
  "proposalScheduling",
  "proposalSignatures",
  "productionDeploy",
  "questions",
  "reviewLoopRule",
  "scope",
  "scratchFileRule",
  "shippingMode",
  "uiArtifactVersioning",
] as const satisfies readonly (keyof OnboardingInputs & keyof CliOptions)[];

const buildOnboardingInputs = (
  options: CliOptions,
  needsPrompt: boolean
): OnboardingInputs => {
  const inputs: OnboardingInputs = {};
  for (const key of SETUP_INPUT_KEYS) {
    const value = options[key];
    if (value !== undefined) {
      Object.assign(inputs, { [key]: value });
    }
  }
  if (options.migrationTargets.length > 0) {
    inputs.migrationTargets = options.migrationTargets;
  }
  if (
    !(inputs.migrationHandling || needsPrompt) &&
    options.defaultFinish === "ship"
  ) {
    inputs.migrationHandling = "ask-after-review";
  }
  // Optional: automation that never names it keeps its instructions as-is.
  if (!(inputs.scratchFileRule || needsPrompt)) {
    inputs.scratchFileRule = "leave";
  }
  if (!(inputs.reviewLoopRule || needsPrompt)) {
    inputs.reviewLoopRule = "leave";
  }
  return inputs;
};

// Writes under the lock setup already uses: the active loop's mutation lease
// when a loop runs, otherwise the loop state lock of the repository.
const withSetupWriteLock = async <T>(
  repositoryPath: string,
  commonGitDirectory: string,
  agentId: string | undefined,
  operation: string,
  write: () => T
): Promise<T> => {
  const activeLoop = readLoopLease(repositoryPath);
  if (activeLoop) {
    return (
      await withLoopMutationLease(
        repositoryPath,
        activeLoop.runId,
        requireCliOption(
          agentId,
          "--agent-id while an integration loop is active"
        ),
        operation,
        write
      )
    ).result;
  }
  return withLoopStateLock(commonGitDirectory, operation, write);
};

const AUTHORING_EXCLUSIVE_INPUTS = SETUP_INPUT_KEYS.filter(
  (key) => key !== "scope"
);

/**
 * `setup --authoring <json-or-@path> --scope <repository|personal> --confirm`
 * records the authoring answer as its own transaction: only the sidecar is
 * written, independent of the guidance acknowledgement.
 */
const runAuthoringSetup = async (
  options: CliOptions,
  answerText: string
): Promise<void> => {
  const mixed = AUTHORING_EXCLUSIVE_INPUTS.filter(
    (key) => options[key] !== undefined
  );
  if (mixed.length > 0) {
    throw new SimpleChangesError(
      `setup --authoring is a standalone transaction; record ${mixed.join(", ")} in a separate setup.`,
      EXIT_CODES.usage
    );
  }
  if (options.scope !== "repository" && options.scope !== "user") {
    throw new SimpleChangesError(
      "setup --authoring requires --scope repository or --scope personal; a run-only answer writes nothing.",
      EXIT_CODES.usage
    );
  }
  if (!options.yes) {
    throw new SimpleChangesError(
      "setup --authoring requires --confirm before writing.",
      EXIT_CODES.usage
    );
  }
  const answer = parseAuthoringAnswer(answerText);
  const { repository } = captureInventory(options.repo);
  const scope = options.scope === "user" ? "personal" : "repository";
  const writeAuthor = () =>
    recordAuthoringAnswer({
      answer,
      primaryCheckout: repository.primaryCheckout,
      scope,
    });
  const recorded = await withSetupWriteLock(
    options.repo,
    repository.commonGitDirectory,
    options.agentId,
    "authoring setup write",
    () =>
      scope === "personal"
        ? withPersonalSetupLock(resolvePersonalPolicyPath(), writeAuthor)
        : writeAuthor()
  );
  const after = resolveRepositoryAuthoring(repository.primaryCheckout);
  writeOutput(
    {
      authoring: { path: recorded.path, scope, written: recorded.written },
      authoringQuestion: after.authoringQuestion,
      summary: recorded.summary,
    },
    options.json,
    `${recorded.summary}\n`
  );
};

const COMMUNICATION_EXCLUSIVE_INPUTS = SETUP_INPUT_KEYS.filter(
  (key) => key !== "scope"
);

// What a write records, by scope: a project's setting is its default, and a
// person's own setting can still outrank it.
const COMMUNICATION_SAVED: Record<
  "personal" | "repository",
  Record<CommunicationStyle, string>
> = {
  personal: {
    standard:
      "Ultra-Simple Mode is off for you in every project: Simple Changes uses its standard voice.",
    "ultra-simple":
      "Ultra-Simple Mode is on for you in every project: Simple Changes keeps messages short, skips tool terms, and asks only when the answer changes what happens.",
  },
  repository: {
    standard:
      "Ultra-Simple Mode is off for this project by default: Simple Changes uses its standard voice.",
    "ultra-simple":
      "Ultra-Simple Mode is on for this project by default: Simple Changes keeps messages short, skips tool terms, and asks only when the answer changes what happens.",
  },
};

interface SavedCommunication {
  report: {
    effective: ReturnType<typeof resolveCommunication>;
    path: string;
    scope: "personal" | "repository";
    style: CommunicationStyle;
    written: boolean;
  };
  summary: string;
}

// What was saved is this scope's setting. What applies to this person may
// differ, because their own setting outranks the project's; the summary names
// the file that does, and only when there is one.
const savedCommunication = (
  scope: "personal" | "repository",
  style: CommunicationStyle,
  recorded: { changed: boolean; path: string },
  primaryCheckout: string | null
): SavedCommunication => {
  const effective = resolveCommunication(primaryCheckout);
  const outranked =
    effective.style !== style &&
    effective.path !== null &&
    effective.path !== recorded.path;
  const summary = [
    `${COMMUNICATION_SAVED[scope][style]} ${recorded.changed ? "Saved in" : "Already saved in"} ${recorded.path}.`,
    outranked
      ? `For you it stays ${effective.style === "ultra-simple" ? "on" : "off"}: ${effective.path} outranks it.`
      : null,
  ]
    .filter((line): line is string => line !== null)
    .join(" ");
  return {
    report: {
      effective,
      path: recorded.path,
      scope,
      style,
      written: recorded.changed,
    },
    summary,
  };
};

/**
 * `setup --communication <style> --scope <repository|personal> --confirm`
 * records how Simple Changes talks as its own transaction. It writes only the
 * communication sidecar, so switching the display mode can never change the
 * policy, its trust receipt, or any other authority.
 */
const runCommunicationSetup = async (
  options: CliOptions,
  style: CommunicationStyle
): Promise<void> => {
  const mixed = [
    ...COMMUNICATION_EXCLUSIVE_INPUTS.filter(
      (key) => options[key] !== undefined
    ),
    ...(options.migrationTargets.length > 0 ? ["migrationTargets"] : []),
    ...(options.authoring === undefined ? [] : ["authoring"]),
    ...(options.uiArtifacts ? ["uiArtifacts"] : []),
    ...(options.acknowledgePushScope ? ["acknowledgePushScope"] : []),
  ];
  if (mixed.length > 0) {
    throw new SimpleChangesError(
      `setup --communication is a standalone transaction that changes no other setting; record ${mixed.join(", ")} in a separate setup.`,
      EXIT_CODES.usage
    );
  }
  if (options.dryRun) {
    throw new SimpleChangesError(
      "setup --communication has no --dry-run: it writes one file, and only with --confirm.",
      EXIT_CODES.usage
    );
  }
  if (options.scope !== "repository" && options.scope !== "user") {
    throw new SimpleChangesError(
      "setup --communication requires --scope repository or --scope personal; for one conversation, just use the style and save nothing.",
      EXIT_CODES.usage
    );
  }
  if (!options.yes) {
    throw new SimpleChangesError(
      "setup --communication requires --confirm before writing.",
      EXIT_CODES.usage
    );
  }
  const scope = options.scope === "user" ? "personal" : "repository";
  const { repository } =
    scope === "repository"
      ? captureInventory(options.repo)
      : { repository: null };
  const paths = communicationPaths(repository?.primaryCheckout ?? null);
  const path = scope === "repository" ? paths.repository : paths.personal;
  if (!path) {
    throw new SimpleChangesError(
      "setup --communication --scope repository requires a Git repository; use --scope personal outside one.",
      EXIT_CODES.usage
    );
  }
  const write = () =>
    scope === "personal"
      ? withPersonalSetupLock(resolvePersonalPolicyPath(), () =>
          writeCommunication(path, style, true)
        )
      : writeCommunication(path, style, false);
  const recorded =
    repository === null
      ? write()
      : await withSetupWriteLock(
          options.repo,
          repository.commonGitDirectory,
          options.agentId,
          "communication setup write",
          write
        );
  const saved = savedCommunication(
    scope,
    style,
    recorded,
    repository?.primaryCheckout ?? null
  );
  writeOutput(
    { communication: saved.report, summary: saved.summary },
    options.json,
    `${saved.summary}\n`
  );
};

// Detection and pre-fill for the interactive authoring questions; none when
// the harness data file is unreadable (the questions are then skipped).
const interactiveAuthoringContext = (
  primaryCheckout: string | null
): Omit<AuthoringOnboardingContext, "setupStyle"> | null => {
  try {
    const definitions = loadHarnessDefinitions();
    const { detected, running } = detectHarnesses(definitions);
    return {
      definitions,
      detected,
      prefill: changelogsHarnessPrefill(primaryCheckout),
      runningHarness: running,
    };
  } catch (error) {
    // Failed detection is not an empty result: say so instead of skipping.
    process.stderr.write(
      `Skipping the authoring questions, and recording none: ${(error as Error).message}\n`
    );
    return null;
  }
};

// What a run-only setup hands to the rest of its run: the exact values to pass
// as `--policy-request` and `--authoring-request` to every later `initialize`
// and `loop start`. Null unless a run-only setup was confirmed.
interface RunOnlyRequest {
  authoringRequest: string | null;
  policyRequest: string;
}

const runOnlyRequestFor = (
  confirmed: boolean,
  scope: string,
  policy: RepoPolicy,
  authoringAnswer: unknown
): RunOnlyRequest | null =>
  confirmed && scope === "run"
    ? {
        authoringRequest:
          authoringAnswer === null || authoringAnswer === undefined
            ? null
            : JSON.stringify(authoringAnswer),
        policyRequest: JSON.stringify(policy),
      }
    : null;

const shellQuoted = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;

const renderRunOnlyRequest = (request: RunOnlyRequest | null): string =>
  request
    ? `\nNothing was saved. Pass this to every later initialize and loop start in this run:\n--policy-request ${shellQuoted(request.policyRequest)}\n${request.authoringRequest ? `Pass this to every later initialize, proposal record-review, loop start --mode resume, loop exec, and loop finalize in this run:\n--authoring-request ${shellQuoted(request.authoringRequest)}\n` : ""}`
    : "";

interface SetupRun {
  result: Record<string, unknown> & {
    confirmed: boolean;
    policy: RepoPolicy;
    runRequest: RunOnlyRequest | null;
    scope: string;
  };
  text: string;
}

const runSetup = async (options: CliOptions): Promise<void> => {
  if (options.quickStart || options.fullSelfDrive) {
    const receipt = await runPresetSetup(options, withSetupWriteLock, {
      communicationPaths,
      writeCommunication,
    });
    writeOutput(receipt, options.json, `${receipt.summary}\n`);
    return;
  }
  if (options.communication !== undefined) {
    await runCommunicationSetup(options, options.communication);
    return;
  }
  if (options.authoring !== undefined) {
    await runAuthoringSetup(options, options.authoring);
    return;
  }
  const setup = await performSetup(options);
  writeOutput(setup.result, options.json, setup.text);
};

const performSetup = async (options: CliOptions): Promise<SetupRun> => {
  const context = setupContext(options.repo);
  const instructionTargets = options.scope
    ? discoverInstructionTargets(
        options.scope,
        context.primaryCheckout,
        options.instructionFile
      )
    : [];
  const needsPrompt = setupNeedsPrompt(
    options,
    context.changelog.relevant,
    instructionTargets.length,
    changelogInstallOfferApplies(context.changelog)
  );
  if (needsPrompt && !process.stdin.isTTY) {
    throw new SimpleChangesError(
      "Interactive setup requires a terminal. Supply --finish, --questions, --scope, --git-push-authorization for every pushing finish, --production and --shipping-mode when shipping, --migration-handling and --migration-target for automatic migration apply, --changelog when relevant, --changelog-install after offering the Simple Changelogs install when changelog work is relevant but no compatible provider is installed, --ui-versioning with --ui-artifacts, --instruction-pointer when an instruction file exists, --handoff when adding the pointer, --instruction-file when selecting among targets, and --yes.",
      EXIT_CODES.usage
    );
  }
  if (
    !process.stdin.isTTY &&
    options.gitPushAuthorization === "configure-harness" &&
    !options.acknowledgePushScope
  ) {
    throw new SimpleChangesError(
      "Non-interactive automatic Git push setup requires --acknowledge-push-scope after reviewing that it covers only ordinary git push to one verified repository and remote and grants no credentials, network, force-push, protection-bypass, proposal, merge, deploy, or other-destination authority.",
      EXIT_CODES.usage
    );
  }
  const inputs = buildOnboardingInputs(options, needsPrompt);
  const interactive = createCliPrompter(options);
  try {
    const selection = await collectOnboardingSelection(
      context.policy,
      inputs,
      interactive.prompter,
      context.changelog,
      context.primaryCheckout,
      options.uiArtifacts,
      {
        authoring: process.stdin.isTTY
          ? interactiveAuthoringContext(context.primaryCheckout)
          : null,
        existingPersonalDefaults: context.existingPersonalDefaults,
        forgeProvider: context.forgeProvider,
        showFirstScreen: process.stdin.isTTY,
      }
    );
    const path = setupPolicyPath(selection.scope, context.primaryCheckout);
    const written = selection.confirmed && path !== null;
    // Setup never asks about `execGuard` or `repositoryKind`; rewriting a
    // policy keeps them.
    const policy =
      written && path
        ? withSavedUnaskedSettings(path, selection.policy)
        : selection.policy;
    // The authoring answer is saved beside the policy for the same scope;
    // run-only setup asked but writes nothing.
    let authoringWrite: { path: string; written: boolean } | null = null;
    const authoringTarget =
      selection.confirmed && selection.authoring && selection.scope !== "run"
        ? (() => {
            const paths = authoringPaths(
              context.primaryCheckout ?? options.repo
            );
            return selection.scope === "repository"
              ? paths.repository
              : paths.personal;
          })()
        : null;
    const saveChoices = (): {
      instructionPointerChanged: boolean;
      instructionPointerWritten: boolean;
      reviewLoopRuleChanged: boolean;
      reviewLoopRuleWritten: boolean;
      scratchFileRuleChanged: boolean;
      scratchFileRuleWritten: boolean;
    } => {
      if (authoringTarget && selection.authoring) {
        authoringWrite = writeAuthoringSidecar(
          authoringTarget,
          selection.authoring,
          selection.scope === "user"
        );
      }
      let instructionPointerWritten = false;
      let instructionPointerChanged = false;
      if (
        selection.confirmed &&
        selection.instructionPointer.action === "add" &&
        selection.instructionPointer.target
      ) {
        const pointerResult = writeInstructionPointer(
          selection.instructionPointer.target,
          selection.policy.handoffTiming
        );
        instructionPointerWritten = pointerResult.written;
        instructionPointerChanged = pointerResult.changed;
      }
      let scratchFileRuleWritten = false;
      let scratchFileRuleChanged = false;
      if (
        selection.confirmed &&
        selection.scratchFileRule.action === "add" &&
        selection.scratchFileRule.target
      ) {
        const ruleResult = writeScratchFileRule(
          selection.scratchFileRule.target
        );
        scratchFileRuleWritten = ruleResult.written;
        scratchFileRuleChanged = ruleResult.changed;
      }
      let reviewLoopRuleWritten = false;
      let reviewLoopRuleChanged = false;
      if (
        selection.confirmed &&
        selection.reviewLoopRule.action === "add" &&
        selection.reviewLoopRule.target
      ) {
        const ruleResult = writeInstructionRule(
          selection.reviewLoopRule.target,
          "review-loop"
        );
        reviewLoopRuleWritten = ruleResult.written;
        reviewLoopRuleChanged = ruleResult.changed;
      }
      if (written && path) {
        writePolicyFile(path, policy, selection.scope === "user");
        if (selection.scope === "repository" && context.primaryCheckout) {
          writeRepositoryPolicyTrustReceipt(
            context.primaryCheckout,
            locateRepository(context.primaryCheckout).repository
              .commonGitDirectory,
            "confirmed-setup-user",
            "User confirmed these exact consequential repository settings in Simple Changes setup."
          );
        }
      }
      return {
        instructionPointerChanged,
        instructionPointerWritten,
        reviewLoopRuleChanged,
        reviewLoopRuleWritten,
        scratchFileRuleChanged,
        scratchFileRuleWritten,
      };
    };
    const applyWrites = () => {
      if (!(written && path)) {
        return saveChoices();
      }
      const paths = [path];
      if (authoringTarget) {
        paths.push(authoringTarget);
      }
      for (const item of [
        selection.instructionPointer,
        selection.scratchFileRule,
        selection.reviewLoopRule,
      ]) {
        if (item.action === "add" && item.target) {
          paths.push(item.target.path);
        }
      }
      if (selection.scope === "repository" && context.primaryCheckout) {
        paths.push(
          resolve(
            locateRepository(context.primaryCheckout).repository
              .commonGitDirectory,
            "simple-changes/policy-trust.json"
          )
        );
      }
      const save = () => withSetupTransaction(paths, saveChoices);
      return withPersonalSetupLock(resolvePersonalPolicyPath(), save);
    };
    const activeLoop = context.primaryCheckout
      ? readLoopLease(options.repo)
      : null;
    let writeResult: ReturnType<typeof applyWrites>;
    if (activeLoop) {
      writeResult = (
        await withLoopMutationLease(
          options.repo,
          activeLoop.runId,
          requireCliOption(
            options.agentId,
            "--agent-id while an integration loop is active"
          ),
          "setup write",
          applyWrites
        )
      ).result;
    } else if (context.primaryCheckout) {
      // The loop's state lock, which the mutation lease also holds: a policy
      // and its trust receipt never land inside an acknowledgement's checks.
      writeResult = withLoopStateLock(
        locateRepository(context.primaryCheckout).repository.commonGitDirectory,
        "setup write",
        applyWrites
      );
    } else {
      writeResult = applyWrites();
    }
    const result = {
      // `authoring` is the persistence receipt (null for run-only, which
      // writes nothing); `authoringAnswer` is the confirmed answer itself,
      // which a run-only setup applies to the current request only.
      authoring: authoringWrite,
      authoringAnswer: selection.confirmed ? selection.authoring : null,
      changelogCoordination: context.changelog,
      changelogInstall: selection.changelogInstall,
      confirmed: selection.confirmed,
      instructionPointer: {
        ...selection.instructionPointer,
        changed: writeResult.instructionPointerChanged,
        written: writeResult.instructionPointerWritten,
      },
      path,
      policy,
      reviewLoopRule: {
        ...selection.reviewLoopRule,
        changed: writeResult.reviewLoopRuleChanged,
        written: writeResult.reviewLoopRuleWritten,
      },
      scope: selection.scope,
      scratchFileRule: {
        ...selection.scratchFileRule,
        changed: writeResult.scratchFileRuleChanged,
        written: writeResult.scratchFileRuleWritten,
      },
      setupStyle: selection.setupStyle,
      summary: selection.summary,
      uiArtifactsRelevant: options.uiArtifacts,
      written,
    };
    const runRequest = runOnlyRequestFor(
      selection.confirmed,
      selection.scope,
      policy,
      result.authoringAnswer
    );
    const outcome = setupOutcome(selection.confirmed, written, path);
    return {
      result: { ...result, runRequest },
      text: `${selection.summary}\n\n${outcome}\n${renderRunOnlyRequest(runRequest)}`,
    };
  } finally {
    interactive.close();
  }
};

const appendSimpleChangesUpdate = (
  lines: string[],
  status: InitializationStatus,
  combinedUpdate: boolean
): void => {
  if (status.guidanceUpdate.status !== "update-available") {
    return;
  }
  const update = status.guidanceUpdate;
  const appendQuestion = (
    heading: string,
    question: (typeof update.requiredAnswers)[number]
  ): void => {
    lines.push("", heading, question.question, question.reason, "Choose one:");
    for (const choice of question.choices) {
      lines.push(`- ${choice.label}: ${choice.description}`);
    }
  };
  lines.push(
    "",
    update.headline,
    "Your existing settings, repository files, and current work have not been changed."
  );
  for (const question of update.requiredAnswers) {
    appendQuestion("Answer required before continuing:", question);
  }
  for (const question of update.recommendedChanges) {
    appendQuestion("Recommended change:", question);
  }
  if (update.requiredAnswers.length === 0) {
    lines.push(
      "",
      update.recommendedChanges.length === 0
        ? "No new settings answers are required."
        : "No answer is mandatory; the recommendation above is optional."
    );
  }
  lines.push("", "What matters:");
  for (const summary of update.summaryBullets) {
    lines.push(`- ${summary}`);
  }
  if (!combinedUpdate) {
    if (update.requiredAnswers.length > 0) {
      lines.push(
        "",
        "Resolve the required answers above first. Afterward, Simple Changes will offer the short summary, expanded walkthrough, or full release notes."
      );
    } else {
      const recommended = (action: GuidanceUpdateAction): string =>
        update.recommendedAction === action ? " (Recommended)" : "";
      lines.push(
        "",
        update.walkthroughQuestion,
        "Choose one:",
        `- Continue with current settings${recommended("keep-current-settings")}: ${update.actionDescriptions["keep-current-settings"]}`,
        `- Short walkthrough${recommended("review-settings")}: ${update.actionDescriptions["review-settings"]}`,
        `- Expanded walkthrough: ${update.actionDescriptions["expanded-walkthrough"]}`,
        `- View full release notes: ${update.actionDescriptions["view-release-notes"]}`,
        `- Decide later: ${update.actionDescriptions.defer}`
      );
    }
  }
  lines.push(`Release notes: ${update.releaseNotes.command}`);
};

const appendSimpleChangelogsUpdate = (
  lines: string[],
  status: InitializationStatus,
  combinedUpdate: boolean
): void => {
  const update = status.changelogCoordination.guidanceUpdate;
  if (update.status !== "update-available") {
    return;
  }
  lines.push("", update.headline);
  for (const summary of update.summaryBullets) {
    lines.push(`- ${summary}`);
  }
  lines.push(
    "Simple Changelogs owns the practical update summary, settings review, and any history decision.",
    "Its saved settings and released history have not been changed."
  );
  if (!combinedUpdate) {
    lines.push(
      update.walkthroughQuestion,
      "Choose one:",
      "- Walk me through it: Explain the recent Simple Changelogs updates.",
      "- Continue for now: Leave its settings and released history unchanged.",
      "- View full release notes: Show its owner-controlled update details."
    );
  }
  if (update.detailsPath) {
    lines.push(`Release notes: ${update.detailsPath}`);
  }
  if (status.changelogRequired) {
    lines.push(
      "Resolve this owner-controlled update before starting the Simple Changes shipment loop."
    );
  }
};

const appendCombinedUpdateChoice = (
  lines: string[],
  status: InitializationStatus
): void => {
  if (
    status.guidanceUpdate.status !== "update-available" ||
    status.changelogCoordination.guidanceUpdate.status !== "update-available"
  ) {
    return;
  }
  const actionRequired =
    status.guidanceUpdate.requiredAnswers.length > 0 ||
    status.changelogRequired;
  lines.push(
    "",
    actionRequired
      ? "Resolve the required update choice before continuing."
      : "No new Simple Changes setting answer is required.",
    "How would you like to continue?",
    "Choose one:",
    actionRequired
      ? "- Resolve required choices (Recommended): Ask only the unanswered multiple-choice questions, starting with the recommended answer."
      : "- Continue with current settings (Recommended): Save each acknowledgement with its own skill without changing confirmed choices.",
    "- Short walkthrough: Show only required answers, recommended changes, and the main practical improvements.",
    "- Expanded walkthrough: Explain every intervening behavior, example, consequence, setting, and safety boundary.",
    "- View full release notes: Show the detailed owner-controlled notes for both skills.",
    `- Decide later: ${status.guidanceUpdate.actionDescriptions.defer}`
  );
};

const appendFirstUseWalkthroughOffer = (
  lines: string[],
  status: InitializationStatus
): void => {
  const nonblockingFirstUseMode = ["preview", "pause", "sync"].includes(
    status.mode
  );
  if (
    status.firstUseWalkthroughAvailable &&
    !status.onboardingRequired &&
    nonblockingFirstUseMode
  ) {
    lines.push(
      "",
      "New to Simple Changes? I can give you a quick walkthrough of everything it can do."
    );
  }
};

const renderTurnEndGuard = (
  guard: NonNullable<InitializationStatus["turnEndGuard"]>
): string => {
  if (guard.current) {
    return `Turn-end guard: installed for ${guard.harness}`;
  }
  const state = guard.installed ? "outdated" : "not installed";
  return guard.installCommand
    ? `Turn-end guard: ${state} for ${guard.harness}; with the user's agreement, run \`${guard.installCommand}\``
    : `Turn-end guard: ${state} for ${guard.harness}; this copy cannot be installed from here, so install it from the globally installed Simple Changes`;
};

const describeReviewer = (
  reviewer: NonNullable<InitializationStatus["reviewer"]>
): string => {
  const target = reviewer.harness
    ? `${reviewer.model ?? "unknown model"} in ${reviewer.harness} at ${reviewer.effort ?? "unknown effort"}${reviewer.effortSource === "escalation" ? " (escalated after findings)" : ""}`
    : "no target";
  const reason = reviewer.reason ? `, ${reviewer.reason}` : "";
  const hint = identityReasonHint(reviewer.reason, reviewer.mode);
  return `Reviewer (${reviewer.mode}${reviewer.adversarial ? ", different author model or agent required" : ""}): ${reviewer.status}, ${target}${reason}${hint ? `\n${hint}` : ""}`;
};

// Who decides at the round cap, and the decisions recorded for the proposal.
const describeCapDecision = (status: InitializationStatus): string => {
  const reviewer = status.reviewer as NonNullable<
    InitializationStatus["reviewer"]
  >;
  const decider = reviewer.capDecider;
  const setting = decider
    ? `decide, by ${decider.model} in ${decider.harness} at ${decider.effort} (${decider.origin}${decider.status === "unresolved" ? ", unresolved" : ""})`
    : "ask the user";
  // Only the latest round's decision, while the gate passes it, applies;
  // every other recorded one is history.
  const current = reviewer.currentCapDecision;
  const decisions = reviewer.capDecisions.map((decision) => {
    let verdict = "";
    if (current?.decisionId === decision.decisionId) {
      verdict = current.valid
        ? " (applies now)"
        : ` (history, not carried out: ${current.reason})`;
    }
    return `\nRound-cap decision ${decision.decisionId}: ${decision.outcome} (${decision.clause}) by ${decision.decider.agent} in ${decision.decider.harness}, at ${decision.headRevision}: ${decision.reason}${verdict}`;
  });
  return `Round cap: ${setting}.${decisions.join("")}`;
};

// The authoring preference state: pending questions, a sidecar to repair, and
// the resolved reviewer the pre-ship brief names.
const appendAuthoring = (
  lines: string[],
  status: InitializationStatus
): void => {
  for (const error of status.authoringErrors ?? []) {
    lines.push(
      `Authoring data error: ${error} Detection reports nothing and no authoring answer can be recorded until the package is reinstalled.`
    );
  }
  const question = status.authoringQuestion;
  if (question) {
    const pending = Object.entries(question)
      .filter(([, state]) => state === "pending" || state === "repair")
      .map(([id, state]) => `${id} ${state}`);
    if (pending.length > 0) {
      lines.push(
        `Authoring questions: ${pending.join(", ")}; see references/onboarding.md ("Agents, models, and reviews").`
      );
    }
  }
  for (const review of [
    status.authoringReviewQuestion,
    status.authoringCapDecisionQuestion,
  ]) {
    if (review) {
      lines.push(
        "",
        review.question,
        ...review.choices.map(
          (choice) =>
            `- ${choice.label}${choice.recommended && !choice.label.includes("Recommended") ? " (Recommended)" : ""}: ${choice.description}`
        ),
        "Record the answer with `simple-changes setup --authoring` (references/onboarding.md)."
      );
    }
  }
  if (status.reviewer) {
    lines.push(describeReviewer(status.reviewer), describeCapDecision(status));
    if (status.reviewer.loop?.message) {
      lines.push(`Review loop: ${status.reviewer.loop.message}`);
    }
  }
  const requested = requestedAuthoringFields(status);
  if (requested.length > 0) {
    lines.push(
      `Authoring request applied to this invocation only (nothing saved): ${requested.join(", ")}.`
    );
  }
};

// The fields the current request supplied (`--authoring-request`), so a
// run-only answer that changed the reviewer or tightened the gate is visible.
const requestedAuthoringFields = (status: InitializationStatus): string[] => {
  const source = status.authoring?.source;
  if (!source) {
    return [];
  }
  const fields: string[] = [];
  for (const [role, layers] of Object.entries(source)) {
    for (const [field, layer] of Object.entries(layers)) {
      if (layer === "request") {
        fields.push(`${role}.${field}`);
      }
    }
  }
  return fields;
};

// Names only the rule blocks that need the user: a stale one with its
// refresh command, a malformed one to repair by hand.
const renderInstructionRuleTargets = (
  label: string,
  report: InitializationStatus["scratchFileRule"]
): string[] =>
  (report?.targets ?? []).flatMap((target) => {
    if (target.status === "stale") {
      return [
        `${label}: stale in ${target.path}; with the user's agreement, run \`${target.refreshCommand}\``,
      ];
    }
    if (target.status === "invalid") {
      return [
        `${label}: malformed managed block in ${target.path}; repair it by hand`,
      ];
    }
    return [];
  });

const renderScratchFileRuleTargets = (
  status: InitializationStatus
): string[] => [
  ...renderInstructionRuleTargets("Scratch-file rule", status.scratchFileRule),
  ...renderInstructionRuleTargets("Review-loop rule", status.reviewLoopRule),
];

const renderInitialization = (status: InitializationStatus): string => {
  const lines = [
    "Simple Changes initialization",
    `Mode: ${status.mode}`,
    `Write-capable: ${status.writeCapable ? "yes" : "no"}`,
    `Mutation allowed: ${status.mutationAllowed ? "yes" : "no"}`,
    `Policy: ${status.policySource}`,
    `Policy trust: ${status.policyTrust}`,
    `Production deploy: ${status.productionDeploy}`,
    `Repository kind: ${status.repositoryKind ?? "not set (inferred)"}`,
    `Changelog coordination: ${
      status.changelogCoordination.relevant ? "relevant" : "not detected"
    }`,
    `Changelog capability: ${describeChangelogCapability(
      status.changelogCoordination
    )}`,
    `Simple Changes update: ${status.guidanceUpdate.status}`,
    `Simple Changelogs update: ${status.changelogCoordination.guidanceUpdate.status}`,
    `Changelog required for this request: ${status.changelogRequired ? "yes" : "no"}`,
    `Action required before loop start: ${status.preLoopActionRequired ? "yes" : "no"}`,
    `Onboarding required: ${status.onboardingRequired ? "yes" : "no"}`,
    `First-use walkthrough available: ${status.firstUseWalkthroughAvailable ? "yes" : "no"}`,
    `Migration handling: ${status.migrationHandling}`,
    `Automatic migration targets: ${status.migrationTargets.length > 0 ? status.migrationTargets.map((target) => `${target.provider}:${target.project}:${target.environment}`).join(", ") : "none"}`,
    `Handoff action: ${status.handoffAction}`,
    `Reason: ${status.reason}`,
  ];
  if (status.fullSelfDrive) {
    lines.push(status.fullSelfDrive.message);
  }
  if (status.turnEndGuard) {
    lines.push(renderTurnEndGuard(status.turnEndGuard));
  }
  lines.push(...renderScratchFileRuleTargets(status));
  if (status.runtimeFreshness?.message) {
    lines.push(`Warning: ${status.runtimeFreshness.message}`);
  }
  if (status.handoffClaimRelease) {
    lines.push(
      `Released worktree claim ${status.handoffClaimRelease.claimId} on ${status.handoffClaimRelease.path}; this finished work is now shippable by any controller.`
    );
  }
  if (status.policyRequest) {
    lines.push(
      `Run-only policy request: ${status.policyRequest.status}. ${status.policyRequest.reason}`
    );
  }
  if (status.policyTrust === "untrusted" && status.policySource !== "request") {
    lines.push(
      "Repository policy requests consequential authority but has not been confirmed on this clone; running with reduced authority until setup confirms it."
    );
  }
  if (status.inferredDefaultFinish) {
    lines.push(`Inferred finish: ${status.inferredDefaultFinish}`);
  }
  if (status.resolvedMode) {
    lines.push(`Resolved mode: ${status.resolvedMode}`);
  }
  const combinedUpdate =
    status.guidanceUpdate.status === "update-available" &&
    status.changelogCoordination.guidanceUpdate.status === "update-available";
  appendSimpleChangesUpdate(lines, status, combinedUpdate);
  appendSimpleChangelogsUpdate(lines, status, combinedUpdate);
  appendCombinedUpdateChoice(lines, status);
  appendFirstUseWalkthroughOffer(lines, status);
  appendAuthoring(lines, status);
  return `${lines.join("\n")}\n`;
};

// Reported, never installed, by initialize: a Stop hook is persistent harness
// configuration the user agrees to first. Unreadable settings report nothing.
const initializationTurnEndGuard = (): InitializationStatus["turnEndGuard"] => {
  const harness = currentHarnessSession()?.harness;
  if (!harness) {
    return null;
  }
  try {
    const script = hookInstallScript(SCRIPT_FILE, VERSION);
    const status = stopHookStatus(
      harness,
      script ?? SCRIPT_FILE,
      VERSION,
      false
    );
    return {
      current: status.current,
      harness,
      installCommand: script
        ? `${shellWord(process.execPath)} ${shellWord(script)} harness stop-hook --harness ${harness} --write`
        : null,
      installed: status.installed,
      path: status.path,
    };
  } catch {
    return null;
  }
};

type ScratchFileRuleTarget = NonNullable<
  InitializationStatus["scratchFileRule"]
>["targets"][number];

const RULE_REFRESH_COMMANDS: Record<InstructionRule, string> = {
  "review-loop": "review-loop-rule",
  "scratch-files": "scratch-file-rule",
};

const instructionRuleRefreshCommand = (
  rule: InstructionRule,
  target: InstructionTarget,
  repositoryPath: string
): string =>
  `${shellWord(process.execPath)} ${shellWord(SCRIPT_FILE)} ${RULE_REFRESH_COMMANDS[rule]} refresh --instruction-file ${shellWord(target.path)} --repo ${shellWord(repositoryPath)}`;

// Reported, never rewritten, by initialize: a block an older release wrote
// keeps its text until the user agrees to the refresh. Each file is
// discovered and inspected on its own, so one that cannot be inspected is
// left out without hiding its siblings or failing initialization.
const initializationInstructionRule = (
  rule: InstructionRule,
  primaryCheckout: string | null,
  repositoryPath: string
): InitializationStatus["scratchFileRule"] => {
  const targets: InstructionTarget[] = [
    ...discoverRepositoryInstructionTargets(primaryCheckout),
    ...discoverGlobalInstructionTargets(),
  ];
  const inspected: ScratchFileRuleTarget[] = [];
  for (const target of targets) {
    let status: ReturnType<typeof inspectInstructionRule>;
    try {
      status = inspectInstructionRule(target, rule);
    } catch {
      continue;
    }
    inspected.push({
      path: target.path,
      refreshCommand:
        status === "stale"
          ? instructionRuleRefreshCommand(rule, target, repositoryPath)
          : null,
      scope: target.scope,
      status,
    });
  }
  return inspected.length > 0 ? { targets: inspected } : null;
};

const AUTHORING_MODES = new Set<InitializationMode>([
  "handoff",
  "queue",
  "sweep",
  "integrate",
  "ship",
  "reconcile",
  "resume",
]);

// Authoring preferences for initialization: Preview, Pause, guarded Sync and
// read-only modes are not applicable (onboarding runs only for write-capable
// requests other than Sync), and no setup style is in progress, so the review
// question follows the recommended column of the truth table.
const initializationAuthoring = (
  primaryCheckout: string,
  mode: InitializationMode,
  request: AuthoringSidecar | null
): {
  fields: Pick<
    InitializationStatus,
    | "authoring"
    | "authoringCapDecisionQuestion"
    | "authoringErrors"
    | "authoringFiles"
    | "authoringQuestion"
    | "authoringReviewQuestion"
    | "detectedHarnesses"
  >;
  guidanceContext: GuidanceUpdateContext;
  resolution: RepositoryAuthoring;
} => {
  const resolution = resolveRepositoryAuthoring(primaryCheckout, {
    request,
    writeCapable: AUTHORING_MODES.has(mode),
  });
  const questions: GuidanceUpdateContext["questions"] = {};
  if (resolution.authoringQuestion.review === "pending") {
    try {
      const question = authoringReviewNoticeQuestion({
        definitions: loadHarnessDefinitions(),
        detected: resolution.detectedHarnesses,
        modelsPending: resolution.authoringQuestion.models === "pending",
        recordedHarnesses: [
          resolution.authoringFiles.repository,
          resolution.authoringFiles.personal,
        ].flatMap((file) => Object.keys(file.value?.harnesses ?? {})),
        runningHarness: resolution.runningHarness,
      });
      if (question) {
        questions["authoring-review"] = question;
      }
    } catch {
      // A broken harness data file leaves the notice without the question.
    }
  }
  if (resolution.capDecisionQuestionPending) {
    let definitions: HarnessDefinition[] = [];
    try {
      definitions = loadHarnessDefinitions();
    } catch {
      // A broken harness data file shows ids instead of display names.
    }
    questions["authoring-cap-decision"] = authoringCapDecisionNoticeQuestion({
      authorHarness: resolution.runningHarness,
      definitions,
      recordedHarnesses: [
        ...[
          resolution.authoringFiles.repository,
          resolution.authoringFiles.personal,
        ].flatMap((file) => Object.keys(file.value?.harnesses ?? {})),
        ...(resolution.runningHarness ? [resolution.runningHarness] : []),
      ],
    });
  }
  return {
    fields: {
      authoring: { effective: resolution.effective, source: resolution.source },
      // Asked once in each write-capable run while a sidecar keeps a round
      // cap and records no capDecision; until then the setting is `ask`.
      authoringCapDecisionQuestion: questions["authoring-cap-decision"] ?? null,
      authoringErrors: resolution.harnessDataError
        ? [resolution.harnessDataError]
        : [],
      authoringFiles: resolution.authoringFiles,
      authoringQuestion: resolution.authoringQuestion,
      // Asked at every write-capable initialization while it is pending,
      // whatever the guidance version: acknowledgement never answers it.
      authoringReviewQuestion: questions["authoring-review"] ?? null,
      detectedHarnesses: resolution.detectedHarnesses,
    },
    guidanceContext: {
      authoringQuestion: resolution.authoringQuestion,
      detectedHarnesses: resolution.detectedHarnesses,
      questions,
    },
    resolution,
  };
};

// Everything `initialize` reports for one policy layer and authoring request.
// A proceeding handoff releases the author's own claim here, unless an
// earlier status in the same invocation already did.
const initializationStatusFor = (
  options: CliOptions,
  mode: InitializationMode,
  inventory: RepositoryInventory,
  changelogCoordination: ChangelogCoordination,
  policyLayer: ReturnType<typeof applyPolicyRequest>,
  authoringRequest: AuthoringSidecar | null,
  earlierRelease: { claimId: string; path: string } | null
): InitializationStatus => {
  const authoring = initializationAuthoring(
    inventory.repository.primaryCheckout,
    mode,
    authoringRequest
  );
  const inspected = inspectInitialization(
    mode,
    policyLayer.policy,
    changelogCoordination,
    {
      changelogRequired: options.changelogRequired,
      guidanceContext: authoring.guidanceContext,
      readinessConfirmed: options.ready,
    }
  );
  // Resolved before anything changes: an invalid --proposal or --head is a
  // usage error that must leave the handoff claim where it was.
  const reviewer = resolveReviewer({
    authoring: authoring.resolution,
    repositoryRoot: inventory.repository.primaryCheckout,
    ...(options.proposalId === undefined
      ? {}
      : { proposalId: options.proposalId }),
    ...(options.headRef === undefined ? {} : { head: options.headRef }),
  });
  // A proceeding handoff declares the current checkout finished: release the
  // author's own claim there so the work becomes an ordinary stable unit that
  // any controller may ship, instead of a concurrent-author exclusion.
  const released =
    earlierRelease === null &&
    inspected.handoffAction === "proceed" &&
    options.agentId
      ? releaseHandoffWorktreeClaim(options.repo, options.agentId)
      : null;
  const handoffClaimRelease =
    earlierRelease ??
    (released ? { claimId: released.claimId, path: released.path } : null);
  const preset = inspectPreset(
    inventory.repository.primaryCheckout,
    inventory.repository.commonGitDirectory
  );
  const communication = resolveCommunication(
    inventory.repository.primaryCheckout
  );
  return validateSchema<InitializationStatus>("initialization", {
    ...(preset ? { fullSelfDrive: preset } : {}),
    ...inspected,
    ...authoring.fields,
    changelogInstall: pendingChangelogInstallOffer(changelogCoordination),
    communication:
      preset?.status === "enabled"
        ? {
            ...communication,
            path: preset.path,
            source: "full-self-drive",
            style: "ultra-simple",
          }
        : communication,
    handoffClaimRelease,
    policyRequest: policyLayer.report,
    reviewer,
    reviewLoopRule: initializationInstructionRule(
      "review-loop",
      inventory.repository.primaryCheckout,
      options.repo
    ),
    runtimeFreshness: runtimeFreshness(
      {
        targetRef: inventory.targetRef,
        worktreePaths: inventory.worktrees.map((worktree) => worktree.path),
      },
      VERSION,
      SCRIPT_FILE
    ),
    scratchFileRule: initializationInstructionRule(
      "scratch-files",
      inventory.repository.primaryCheckout,
      options.repo
    ),
    turnEndGuard: initializationTurnEndGuard(),
  });
};

const initializationController = (
  lease: LoopLease,
  agentId: string | undefined
): string => {
  if (agentId) {
    return agentId;
  }
  if (controllerLifecycle(lease).status === "relinquished") {
    throw new SimpleChangesError(
      `Run ${lease.runId} is awaiting a controller. ${lease.ownerAgentId} relinquished ownership. To continue this shipment, run simple-changes loop start --mode resume --agent-id <your-agent-id>.`,
      EXIT_CODES.usage
    );
  }
  throw new SimpleChangesError(
    `Run ${lease.runId} is active under ${lease.ownerAgentId}. Provide --agent-id while an integration loop is active only when authorized for that run.`,
    EXIT_CODES.usage
  );
};

const runInitialize = async (options: CliOptions): Promise<void> => {
  const { mode } = options;
  if (!mode) {
    throw new SimpleChangesError(
      "initialize requires --mode",
      EXIT_CODES.usage
    );
  }
  if (options.ready && mode !== "handoff") {
    throw new SimpleChangesError(
      "--ready is valid only with --mode handoff",
      EXIT_CODES.usage
    );
  }
  // The request layers are validated before anything is read or changed: an
  // invalid or stale --policy-request or an invalid --authoring-request is a
  // usage error that leaves every claim where it was.
  const policyRequest =
    options.policyRequest === undefined
      ? null
      : parsePolicyRequest(options.policyRequest);
  const authoringRequest =
    options.authoringRequest === undefined
      ? null
      : parseAuthoringRequest(options.authoringRequest);
  const inventory = captureInventory(options.repo);
  const activeLoop = readLoopLease(options.repo);
  if (activeLoop && !["preview", "pause", "handoff"].includes(mode)) {
    guardLoopMutation(
      options.repo,
      activeLoop.runId,
      initializationController(activeLoop, options.agentId)
    );
  }
  const changelogCoordination = inspectChangelogCoordination(
    inventory.repository.primaryCheckout
  );
  const status = initializationStatusFor(
    options,
    mode,
    inventory,
    changelogCoordination,
    applyPolicyRequest(inventory.policy, policyRequest),
    authoringRequest,
    null
  );
  if (!status.onboardingRequired) {
    writeOutput(status, options.json, renderInitialization(status));
    return;
  }
  const setupOptions: CliOptions = {
    ...options,
    ...(status.inferredDefaultFinish
      ? { defaultFinish: status.inferredDefaultFinish }
      : {}),
  };
  if (
    process.stdin.isTTY ||
    !setupNeedsPrompt(
      setupOptions,
      changelogCoordination.relevant,
      setupOptions.scope
        ? discoverInstructionTargets(
            setupOptions.scope,
            inventory.repository.primaryCheckout,
            setupOptions.instructionFile
          ).length
        : 0,
      changelogInstallOfferApplies(changelogCoordination)
    )
  ) {
    const setup = await performSetup(setupOptions);
    const { runRequest } = setup.result;
    if (!runRequest) {
      writeOutput(setup.result, options.json, setup.text);
      return;
    }
    // Run-only setup saved nothing, so a plain initialize still reports
    // onboarding. Report the status the rest of this run gets by passing the
    // request back, exactly as `initialize --policy-request` computes it.
    const initialization = initializationStatusFor(
      options,
      mode,
      inventory,
      changelogCoordination,
      applyPolicyRequest(
        inventory.policy,
        parsePolicyRequest(runRequest.policyRequest)
      ),
      runRequest.authoringRequest === null
        ? authoringRequest
        : parseAuthoringRequest(runRequest.authoringRequest),
      status.handoffClaimRelease
    );
    writeOutput(
      { ...setup.result, initialization },
      options.json,
      `${setup.text}\n${renderInitialization(initialization)}`
    );
    return;
  }
  writeOutput(status, options.json, renderInitialization(status));
};

const runAcknowledgeUpdate = async (options: CliOptions): Promise<void> => {
  const disposition = requireCliOption(
    options.guidanceDecision,
    "--guidance-decision"
  ) as RepoPolicy["guidance"]["disposition"];
  const inventory = captureInventory(options.repo);
  if (!(inventory.policy.path && inventory.policy.source !== "default")) {
    throw new SimpleChangesError(
      "No saved Simple Changes policy exists; finish first-use setup instead of acknowledging an update.",
      EXIT_CODES.usage
    );
  }
  const previousVersion = inventory.policy.value.guidance.version;
  // Edit only the saved guidance values. The loaded policy is default-filled
  // and, when unconfirmed, trust-reduced; writing it back changes settings.
  const guidance = acknowledgedGuidance(disposition);
  let written = false;
  const applyWrite = (): void => {
    written = writeGuidanceAcknowledgement(
      inventory.policy.path as string,
      guidance,
      inventory.policy.source === "repository"
        ? {
            commonGitDirectory: inventory.repository.commonGitDirectory,
            primaryCheckout: inventory.repository.primaryCheckout,
            source: "repository",
          }
        : { source: "user" }
    );
  };
  const activeLoop = readLoopLease(options.repo);
  if (activeLoop) {
    await withLoopMutationLease(
      options.repo,
      activeLoop.runId,
      requireCliOption(
        options.agentId,
        "--agent-id while an integration loop is active"
      ),
      "guidance update acknowledgement",
      applyWrite
    );
  } else {
    // Setup saves a policy and its receipt under this same lock, so neither
    // can land between this acknowledgement's checks and its write.
    withLoopStateLock(
      inventory.repository.commonGitDirectory,
      "guidance update acknowledgement",
      applyWrite
    );
  }
  const result = {
    currentVersion: CURRENT_GUIDANCE_VERSION,
    disposition,
    path: inventory.policy.path,
    previousVersion,
    source: inventory.policy.source,
    written,
  };
  writeOutput(
    result,
    options.json,
    written
      ? `Recorded Simple Changes guidance ${CURRENT_GUIDANCE_VERSION} as ${disposition} in ${inventory.policy.path}.\n`
      : `Simple Changes guidance ${CURRENT_GUIDANCE_VERSION} is already recorded as ${disposition} in ${inventory.policy.path}; nothing was written.\n`
  );
};

const runValidation = (options: CliOptions): void => {
  const [schemaName, filename] = options.positional;
  if (!(schemaName && filename)) {
    throw new SimpleChangesError(
      "validate requires KIND and FILE",
      EXIT_CODES.usage
    );
  }
  const value = JSON.parse(readFileSync(resolve(filename), "utf8")) as unknown;
  const validated = validateSchema(schemaName as SchemaName, value);
  writeOutput(
    { schema: schemaName, valid: true, value: validated },
    options.json,
    `${filename} is valid ${schemaName} data.\n`
  );
};

const migrationDecisionForOptions = (
  options: CliOptions
): {
  commonGitDirectory: string;
  decision: MigrationAutomationDecision;
} => {
  const reviewPath = requireCliOption(options.statePath, "--state");
  const pendingPath = requireCliOption(options.pendingPath, "--pending");
  const applyPlanPath = requireCliOption(options.applyPlanPath, "--apply-plan");
  const review = validateSchema<MigrationReview>(
    "migration-review",
    readJsonFile(reviewPath)
  );
  const pending = validateSchema<MigrationOperationSet>(
    "migration-pending",
    readJsonFile(pendingPath)
  );
  const applyPlan = validateSchema<MigrationApplyPlan>(
    "migration-apply-plan",
    readJsonFile(applyPlanPath)
  );
  for (const operation of pending.operations) {
    const safePath = assertSafeRelativePath(options.repo, operation.revision);
    if (safePath.symlink) {
      throw new SimpleChangesError(
        `Pending migration revision contains a symlink: ${operation.revision}`,
        EXIT_CODES.validation,
        { guard: "migration-pending-changed" }
      );
    }
    const actualDigest = createHash("sha256")
      .update(readFileSync(safePath.absolutePath))
      .digest("hex");
    if (actualDigest !== operation.contentDigest) {
      throw new SimpleChangesError(
        `Pending migration content changed after evidence capture: ${operation.revision}`,
        EXIT_CODES.validation,
        { guard: "migration-pending-changed" }
      );
    }
  }
  const inventory = captureInventory(options.repo);
  const policy = inventory.policy.value;
  const decision = decideMigrationAutomation(
    policy,
    review,
    pending,
    applyPlan
  );
  if (
    decision.action === "auto-apply" &&
    decision.authorizationDigest &&
    migrationAuthorizationConsumed(
      inventory.repository.commonGitDirectory,
      decision.authorizationDigest
    )
  ) {
    throw new SimpleChangesError(
      "This migration authorization has already been consumed; regenerate fresh pending, review, ledger, nonce, and command evidence.",
      EXIT_CODES.unsafe,
      { guard: "migration-authorization-consumed" }
    );
  }
  return {
    commonGitDirectory: inventory.repository.commonGitDirectory,
    decision,
  };
};

const runMigrationCommand = (options: CliOptions): void => {
  const [action] = options.positional;
  if (action !== "decision") {
    throw new SimpleChangesError(
      `Unknown migration action: ${action ?? "(missing)"}`,
      EXIT_CODES.usage
    );
  }
  const { decision } = migrationDecisionForOptions(options);
  writeOutput(
    decision,
    options.json,
    `${decision.action}: ${decision.reason}\n`
  );
};

const runMigrationApplyCommand = (options: CliOptions): void => {
  const { commonGitDirectory, decision } = migrationDecisionForOptions(options);
  assertShipHoldsClear(
    checkShipHolds(options.repo, {
      ...holdReadOptions(options),
      action: "migrations",
    })
  );
  if (
    decision.authorizationDigest &&
    migrationAuthorizationConsumed(
      commonGitDirectory,
      decision.authorizationDigest
    )
  ) {
    throw new SimpleChangesError(
      "This migration authorization has already been consumed.",
      EXIT_CODES.unsafe,
      { guard: "migration-authorization-consumed" }
    );
  }
  const result = applyMigrationAuthorization(
    commonGitDirectory,
    options.repo,
    decision
  );
  writeOutput(
    result,
    options.json,
    `Applied migration authorization ${decision.authorizationDigest}.\n`
  );
};

const runPermissionCommand = (options: CliOptions): void => {
  const [action, filename] = options.positional;
  if (action !== "bundle" || !filename) {
    throw new SimpleChangesError(
      "permissions requires bundle REQUESTS_FILE",
      EXIT_CODES.usage
    );
  }
  const input = readJsonFile(filename);
  if (!Array.isArray(input)) {
    throw new SimpleChangesError(
      "Permission bundle input must be an array of exact request objects.",
      EXIT_CODES.validation,
      { guard: "permission-request-invalid" }
    );
  }
  const bundle = buildPermissionBundle(input);
  writeOutput(bundle, options.json, `${renderPermissionBundle(bundle)}\n`);
};

const readJsonFile = (filename: string): unknown =>
  JSON.parse(readFileSync(resolve(filename), "utf8")) as unknown;

const runChangelogNegotiation = (options: CliOptions): void => {
  const [filename] = options.positional;
  if (!filename) {
    throw new SimpleChangesError(
      "negotiate-changelog requires CAPABILITIES_FILE",
      EXIT_CODES.usage
    );
  }
  const result = negotiateChangelogProtocol(readJsonFile(filename));
  writeOutput(
    result,
    options.json,
    result.compatible
      ? `Negotiated changelog request v${result.requestVersion} and receipt v${result.receiptVersion} (schema digests: ${result.schemaDigestStatus}).\n`
      : `Changelog negotiation failed: ${result.reasonCode} (${result.requiredAction}).\n`
  );
  if (!result.compatible) {
    throw new SimpleChangesError(
      "Changelog protocol negotiation failed",
      EXIT_CODES.validation,
      { guard: "changelog-negotiation-failed" }
    );
  }
};

const runReleaseGate = (options: CliOptions): void => {
  const requestPath = requireCliOption(options.requestPath, "--request");
  const receiptPath = requireCliOption(options.receiptPath, "--receipt");
  const productionDeploy = requireCliOption(
    options.productionDeploy,
    "--production"
  ) as RepoPolicy["productionDeploy"];
  const decision = decideReleaseGate({
    alreadyLive: options.alreadyLive,
    ...(options.priorReceiptPath === undefined
      ? {}
      : {
          priorReceipt: readJsonFile(
            options.priorReceiptPath
          ) as ChangelogReceipt,
        }),
    productionAuthorized: options.productionAuthorized,
    productionDeploy,
    receipt: readJsonFile(receiptPath) as ChangelogReceipt,
    request: readJsonFile(requestPath) as ChangelogRequest,
    versionAuthorized: options.versionAuthorized,
  });
  writeOutput(
    decision,
    options.json,
    `Release gate: ${decision.action}${decision.selectedVersion ? ` (version ${decision.selectedVersion})` : ""}. ${decision.reason}\n`
  );
};

const RELEASE_TAG_SUMMARIES: Record<ReleaseTagReceipt["status"], string> = {
  "already-present": "is already published",
  blocked: "is blocked",
  created: "was created and pushed",
  "not-applicable": "does not apply",
  ready: "is ready",
};

const renderReleaseTag = (receipt: ReleaseTagReceipt): string => {
  const lines = [
    `Release tag ${receipt.name ?? `for ${receipt.releaseTrain}`} ${RELEASE_TAG_SUMMARIES[receipt.status]}${receipt.reasonCode ? ` (${receipt.reasonCode}; ${receipt.requiredAction})` : ""}.`,
  ];
  if (receipt.reason) {
    lines.push(receipt.reason);
  }
  if (receipt.manualCommands.length > 0) {
    lines.push("To publish it yourself:", ...receipt.manualCommands);
  }
  if (receipt.ciConfigurationFiles.length > 0) {
    lines.push(
      `CI configuration at the target (a reminder; review what a tag push starts): ${receipt.ciConfigurationFiles.join(", ")}`
    );
  }
  return `${lines.join("\n")}\n`;
};

// Exit 0 for ready, created, already-present, and not-applicable; a blocked
// tag exits 5 so the deployment it gates cannot proceed by accident.
const runReleaseTagCommand = async (
  options: CliOptions
): Promise<CommandResult> => {
  const receipt = await runReleaseTag({
    agentId: requireCliOption(options.agentId, "--agent-id"),
    alreadyLive: options.alreadyLive,
    dryRun: options.dryRun,
    ...(options.priorReceiptPath === undefined
      ? {}
      : { priorReceipt: readJsonFile(options.priorReceiptPath) }),
    productionAuthorized: options.productionAuthorized,
    productionDeploy: requireCliOption(
      options.productionDeploy,
      "--production"
    ) as RepoPolicy["productionDeploy"],
    receipt: readJsonFile(requireCliOption(options.receiptPath, "--receipt")),
    repositoryPath: options.repo,
    request: readJsonFile(requireCliOption(options.requestPath, "--request")),
    runId: requireCliOption(options.runId, "--run-id"),
    tagAutomationAuthorized: options.tagAutomationAuthorized,
  });
  writeOutput(receipt, options.json, renderReleaseTag(receipt));
  return receipt.status === "blocked"
    ? returnedRefusal(EXIT_CODES.unsafe, "release-tag-blocked")
    : EXIT_CODES.success;
};

const parseSmokeArgv = (text: string): string[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    parsed = null;
  }
  if (
    !(Array.isArray(parsed) && parsed.every((part) => typeof part === "string"))
  ) {
    throw new SimpleChangesError(
      '--smoke must be a JSON array of strings, never a shell string, such as \'["bun","scripts/simple-changes.ts","skill","check"]\'.',
      EXIT_CODES.usage
    );
  }
  return parsed;
};

const renderReleaseInstall = (result: ReleaseInstallResult): string => {
  const { receipt } = result;
  const forks = receipt.forkSyncs;
  return [
    `Release install recorded: ${receipt.tag.name} (${receipt.tag.commit})`,
    `Installed copy: ${receipt.install.path} (${receipt.install.files} files, byte for byte ${receipt.skill.path})`,
    `Smoke command passed: ${JSON.stringify(receipt.smoke.command)}`,
    `Approved by: ${receipt.approvedBy}`,
    `Fork syncs: ${forks.status}${forks.pending.length > 0 ? `, ${forks.pending.length} pending` : ""}`,
    ...forks.pending.map((fork) => `  ${fork.path} pinned ${fork.pin}`),
    `Receipt: ${result.receiptPath}`,
    "",
  ].join("\n");
};

const runReleaseInstallCommand = async (
  options: CliOptions
): Promise<number> => {
  const result = await recordReleaseInstall({
    agentId: requireCliOption(options.agentId, "--agent-id"),
    approvedBy: requireCliOption(options.approvedBy, "--approved-by"),
    ...(options.releaseForkDiscoveryPath === undefined
      ? {}
      : { forkDiscovery: readJsonFile(options.releaseForkDiscoveryPath) }),
    installPath: resolve(
      requireCliOption(options.releaseInstallPath, "--install")
    ),
    repositoryPath: options.repo,
    runId: requireCliOption(options.runId, "--run-id"),
    skillPath: requireCliOption(options.releaseSkillPath, "--skill-path"),
    smoke: parseSmokeArgv(requireCliOption(options.releaseSmoke, "--smoke")),
    tag: requireCliOption(options.releaseTag, "--tag"),
  });
  writeOutput(result, options.json, renderReleaseInstall(result));
  return EXIT_CODES.success;
};

const runProposalSignatures = (options: CliOptions): void => {
  const agent = requireCliOption(options.agentName, "--agent");
  const role = requireCliOption(
    options.signatureRole,
    "--role"
  ) as ProposalSignatureRole;
  if ((options.baseRef === undefined) !== (options.headRef === undefined)) {
    throw new SimpleChangesError(
      "--base and --head must be given together",
      EXIT_CODES.usage
    );
  }
  const changelogPaths =
    options.changelogReceiptPath === undefined
      ? []
      : (
          validateSchema<ChangelogReceipt>(
            "changelog-receipt",
            readJsonFile(options.changelogReceiptPath)
          ).paths ?? []
        ).map((entry) => entry.path);
  const result = buildProposalSignatureBlock({
    changelogPaths,
    repositoryPath: options.repo,
    self: { agent, role },
    ...(options.baseRef !== undefined && options.headRef !== undefined
      ? { baseRef: options.baseRef, headRef: options.headRef }
      : {}),
  });
  writeOutput(result, options.json, `${result.block}\n`);
};

const runReleaseDelivery = (options: CliOptions): void => {
  const changelogReceiptPath = requireCliOption(
    options.changelogReceiptPath,
    "--changelog-receipt"
  );
  const providerReceiptPath = requireCliOption(
    options.providerReceiptPath,
    "--provider-receipt"
  );
  const receipt = buildReleaseDeliveryReceipt({
    changelogReceipt: readJsonFile(changelogReceiptPath),
    providerReceipt: readJsonFile(providerReceiptPath),
    ...(options.requestPath === undefined
      ? {}
      : { request: readJsonFile(options.requestPath) }),
  });
  writeOutput(
    receipt,
    options.json,
    `Release delivery ${receipt.status}: ${receipt.releaseTrain} ${receipt.version} finalized at ${receipt.finalizedTargetRevision}, deployed revision ${receipt.deployedRevision ?? "unobserved"}${receipt.reasonCode ? ` (${receipt.reasonCode}; ${receipt.requiredAction})` : ""}.\n`
  );
  if (receipt.status !== "complete") {
    throw new SimpleChangesError(
      `Release delivery is ${receipt.status}: ${receipt.requiredAction}`,
      EXIT_CODES.validation,
      { guard: "release-delivery-incomplete" }
    );
  }
};

const runChangelogTransactionValidation = (options: CliOptions): void => {
  const [requestFilename, receiptFilename] = options.positional;
  if (!(requestFilename && receiptFilename)) {
    throw new SimpleChangesError(
      "validate-changelog-transaction requires REQUEST_FILE and RECEIPT_FILE",
      EXIT_CODES.usage
    );
  }
  const { priorReceiptDigestStatus, receipt } = inspectChangelogTransaction(
    readJsonFile(requestFilename),
    readJsonFile(receiptFilename),
    options.priorReceiptPath === undefined
      ? undefined
      : readJsonFile(options.priorReceiptPath)
  );
  writeOutput(
    { priorReceiptDigestStatus, receipt, valid: true },
    options.json,
    `${receiptFilename} matches ${requestFilename} (prior receipt digest: ${priorReceiptDigestStatus}).\n`
  );
};

// Receipts v3 from one multi-train release set, each already validated against
// its own request, checked together for one number per version line.
const runChangelogReleaseSetValidation = (options: CliOptions): void => {
  if (options.positional.length < 2) {
    throw new SimpleChangesError(
      "validate-changelog-release-set requires at least two RECEIPT_FILE arguments",
      EXIT_CODES.usage
    );
  }
  const result = validateChangelogReleaseSet(
    options.positional.map((filename) => readJsonFile(filename))
  );
  writeOutput(
    { ...result, valid: true },
    options.json,
    `${result.receipts} receipts agree for release set ${result.releaseSetId}${result.lines
      .map(
        (line) =>
          `; ${line.members.join(", ")} at ${line.selectedVersion ?? "no selected version yet"}`
      )
      .join("")}${
      result.missingTrains.length > 0
        ? `; no receipt yet for ${result.missingTrains.join(", ")}`
        : ""
    }.\n`
  );
};

const runMarkdownAudit = (options: CliOptions): void => {
  const [filename] = options.positional;
  if (!filename) {
    throw new SimpleChangesError(
      "verify-markdown requires FILE",
      EXIT_CODES.usage
    );
  }
  const audit = auditMarkdown(readFileSync(resolve(filename), "utf8"));
  writeOutput(
    audit,
    options.json,
    audit.valid
      ? `${filename} contains valid multiline Markdown.\n`
      : `${filename}: ${audit.issues.join(" ")}\n`
  );
  if (!audit.valid) {
    throw new SimpleChangesError(
      "Markdown audit failed",
      EXIT_CODES.validation,
      { guard: "markdown-audit-failed" }
    );
  }
};

type ProposalAuditReport = ProposalAudit & {
  file: string;
  template: string | null;
};

const renderProposalAudit = (report: ProposalAuditReport): string =>
  report.valid
    ? `${report.file} matches the proposal body shape (door: ${report.door ?? "no Merge danger section"}; signature block: ${report.signatureBlock}).\n`
    : `${report.file} does not match the proposal body shape:\n${report.issues
        .map((issue) => `- ${issue}`)
        .join("\n")}\n`;

const renderGaps = (gaps: Record<string, CommitGaps>): string =>
  Object.entries(gaps)
    .map(
      ([commit, gap]) =>
        `Gap on ${commit}: unresolved sources [${gap.unresolvedSources.join(", ")}], uncovered edits [${gap.uncoveredEdits.join(", ")}]\n`
    )
    .join("");

const renderRecordedAuthors = (result: RecordAuthorsResult): string =>
  `${result.status === "unchanged" ? "Already recorded" : "Recorded"} authors for ${result.proposalId} at ${result.head} (base ${result.base}${result.targetRef ? `, target ${result.targetRef}` : ""}, ${result.commits.length} commits, ${result.fullyCovered ? "fully covered" : "partial coverage"}).\nAuthors digest: ${result.authorsDigest}\n${result.sourceBranch ? `Source branch: ${result.sourceBranch}\n` : "Source branch: not recorded; no single local branch points at this head, so pass --source-branch to name it.\n"}${
    result.unattributed.length > 0
      ? `Unattributed: ${result.unattributed.join(", ")}\n`
      : ""
  }${renderGaps(result.gaps)}`;

// Acceptance when the attempt was recorded is history; whether it counts now
// is decided again against the current head, digest, coverage and settings.
const renderRecordedReview = (result: RecordReviewResult): string => {
  const { attempt, currentValidity } = result;
  const recorded = `${result.status === "unchanged" ? "Already recorded" : "Recorded"} review attempt ${attempt.attemptId} at ${attempt.headRevision}: verdict ${attempt.verdict}, ${
    attempt.accepted
      ? "accepted when recorded"
      : `not accepted when recorded (${attempt.acceptanceReason})`
  }.`;
  let now = "Now: does not count toward approval (its verdict is not clean).";
  if (!currentValidity.valid) {
    now = `Now: does not count (${currentValidity.reason}); ask the owner before reviewing again.`;
  } else if (result.approvalCandidate) {
    now = "Now: counts toward approval of this head.";
  }
  const hint = identityReasonHint(
    currentValidity.valid ? null : currentValidity.reason
  );
  return `${recorded}\n${now}\n${hint ? `${hint}\n` : ""}${result.disclosure.message ? `Disclosure: ${result.disclosure.message}\n` : ""}`;
};

const renderCapDecision = (result: RecordCapDecisionResult): string => {
  const { decision } = result;
  return `${result.status === "unchanged" ? "Already recorded" : "Recorded"} round-cap decision ${decision.decisionId} for round ${decision.roundAttemptId} at ${decision.headRevision}: ${decision.outcome} (${decision.clause}), by ${decision.decider.agent} in ${decision.decider.harness} at ${decision.effort}.\nReason: ${decision.reason}\nNext: ${result.next}\n${result.disclosure ? `Disclosure: ${result.disclosure}\n` : ""}`;
};

const renderWaiver = (result: WaiveCoverageResult): string =>
  `${result.status === "unchanged" ? "Already recorded" : "Recorded"} coverage waiver ${result.waiver.waiverId} by ${result.waiver.approvedBy}, bound to ${result.waiver.authorsDigest}.\n${
    result.covers
      ? "It covers every outstanding item on this head.\n"
      : `Still outstanding: ${result.outstanding.unattributed.join(", ") || "no unattributed commits"}\n${renderGaps(result.outstanding.gaps)}`
  }`;

const reviewRangeOptions = (options: CliOptions) => ({
  ...(options.targetRef === undefined ? {} : { targetRef: options.targetRef }),
  ...(options.baseRef === undefined ? {} : { base: options.baseRef }),
});

const runProposalLedgerCommand = (
  action: string,
  options: CliOptions
): void => {
  const proposalId = requireCliOption(options.proposalId, "--proposal");
  const head = requireCliOption(options.headRef, "--head");
  // Validated before the receipt is read: an invalid request is a usage
  // error before anything else happens.
  const request =
    options.authoringRequest === undefined
      ? undefined
      : parseAuthoringRequest(options.authoringRequest);
  if (action === "record-authors") {
    const result = recordProposalAuthors({
      ...reviewRangeOptions(options),
      head,
      proposalId,
      repositoryPath: options.repo,
      ...(options.sourceBranch === undefined
        ? {}
        : { sourceBranch: options.sourceBranch }),
      ...(options.receiptPath === undefined
        ? {}
        : { copyAuthorsReceipt: readJsonFile(options.receiptPath) }),
      ...(options.agentName === undefined ? {} : { agent: options.agentName }),
      ...(options.instanceId === undefined
        ? {}
        : { instance: options.instanceId }),
      ...executingIdentityOptions(options),
      ...lockWaitInput(options),
    });
    writeOutput(result, options.json, renderRecordedAuthors(result));
    return;
  }
  const receipt = readJsonFile(
    requireCliOption(options.receiptPath, "--receipt")
  );
  if (action === "record-review") {
    const result = recordReviewAttempt({
      ...reviewRangeOptions(options),
      attemptId: requireCliOption(options.attemptId, "--attempt-id"),
      head,
      proposalId,
      receipt,
      repositoryPath: options.repo,
      ...(request === undefined ? {} : { request }),
      ...lockWaitInput(options),
    });
    writeOutput(result, options.json, renderRecordedReview(result));
    return;
  }
  if (action === "record-decision") {
    const result = recordCapDecision({
      decisionId: requireCliOption(options.decisionId, "--decision-id"),
      head,
      proposalId,
      receipt,
      repositoryPath: options.repo,
      ...(options.agentName === undefined ? {} : { agent: options.agentName }),
      ...(options.instanceId === undefined
        ? {}
        : { instance: options.instanceId }),
      ...executingIdentityOptions(options),
      ...(request === undefined ? {} : { request }),
      ...lockWaitInput(options),
    });
    writeOutput(result, options.json, renderCapDecision(result));
    return;
  }
  const result = waiveProposalCoverage({
    authorsDigest: requireCliOption(options.authorsDigest, "--authors-digest"),
    head,
    proposalId,
    receipt,
    repositoryPath: options.repo,
    ...lockWaitInput(options),
  });
  writeOutput(result, options.json, renderWaiver(result));
};

const renderAttestation = (result: AuthorAttestResult): string => {
  const who = `${result.identity.logicalId} (${result.identity.agent ?? "model not reported"}, harness ${result.identity.harness ?? "not reported"}, session ${result.identity.session ?? "not reported"})`;
  const lines = result.attestations.map(
    ({ commit, status }) =>
      `${status === "not-attested" ? "Not attested (replay only)" : `Attested (${status})`}: ${commit} for ${who}`
  );
  for (const { commit, completes, status } of result.completion ?? []) {
    lines.push(
      `Identity completion (${status}): ${commit}: ${completes.length} earlier attestation${completes.length === 1 ? "" : "s"} from this session and agent id now count as this identity.${status === "recorded" ? " A head whose authors this changes gets a new authors digest, and reviews recorded before no longer count for it." : ""}`
    );
  }
  const { replay } = result;
  if (replay) {
    lines.push(
      `Replay ${replay.status}: ${replay.destination} from ${replay.sources.join(", ")} is ${replay.verification} (${replay.detail}).`
    );
    if (replay.ownGaps.uncoveredEdit) {
      lines.push(
        "The replay is inconclusive and nobody attested an edit on it: if you changed the implementation, attest it with --contribution implementation."
      );
    }
    if (replay.ownGaps.unresolvedSources.length > 0) {
      lines.push(
        `Sources with no attested author: ${replay.ownGaps.unresolvedSources.join(", ")}`
      );
    }
  }
  return `${lines.join("\n")}\n`;
};

const renderCoverageReport = (report: AuthorCoverage): string => {
  const range = `Author coverage of ${report.base}..${report.head} (${report.commits.length} commit${report.commits.length === 1 ? "" : "s"})`;
  if (report.status === "ledger-unreadable") {
    return `${range}: unknown; the review ledger at ${report.ledger.path} is malformed (${report.ledger.errors.join("; ")}). Ask the owner to repair it.\n`;
  }
  const missingModel = [
    ...new Set(
      report.incompleteIdentities
        .filter((entry) => entry.completable)
        .map((entry) => entry.commit)
    ),
  ];
  const identities =
    missingModel.length > 0
      ? `Attestations reporting no model ID: ${missingModel.join(", ")}. Their author can complete them from the same session with \`author attest --agent <model ID> --complete-identity\` while it still holds the checkout's claim.\n`
      : "";
  if (report.status === "covered") {
    return `${range}: complete.\nAuthors digest: ${report.authorsDigest}\n${identities}`;
  }
  return `${range}: incomplete; not ready for review.\n${describeOutstanding(report.outstanding).join("\n")}\n${COVERAGE_NEXT_STEP}\n${identities}`;
};

// A check, like `proposal audit`: the report goes to stdout either way, and
// incomplete or unreadable coverage exits with the validation code.
const runAuthorCoverage = (
  options: CliOptions,
  publish = false
): CommandResult => {
  const report = withReadOnlyGit(
    () =>
      (publish ? publicationCoverage : authorCoverage)(
        options.repo,
        requireCliOption(options.baseRef, "--base"),
        requireCliOption(options.headRef, "--head")
      ),
    publish
  );
  writeOutput(report, options.json, renderCoverageReport(report));
  return report.status === "covered"
    ? EXIT_CODES.success
    : returnedRefusal(EXIT_CODES.validation, "author-coverage-incomplete");
};

// The executing identity a ledger write is told about: the session and
// harness it must agree with, and the identity receipt its harness gave.
const executingIdentityOptions = (
  options: CliOptions
): {
  harness?: string;
  identityReceipt?: IdentityReceipt;
  session?: string;
} => ({
  ...(options.sessionId === undefined ? {} : { session: options.sessionId }),
  ...(options.harness === undefined ? {} : { harness: options.harness }),
  ...(options.identityReceipt === undefined
    ? {}
    : { identityReceipt: options.identityReceipt }),
});

// The executing identity a controller command compares reviewers with:
// `executingIdentityOptions` plus the instance and model the harness reported.
const controllerIdentityOptions = (
  options: CliOptions
): {
  agent?: string;
  harness?: string;
  identityReceipt?: IdentityReceipt;
  instance?: string;
  session?: string;
} => ({
  ...(options.agentName === undefined ? {} : { agent: options.agentName }),
  ...(options.instanceId === undefined ? {} : { instance: options.instanceId }),
  ...executingIdentityOptions(options),
});

// `author attest` is a public command that takes the loop lock itself, so it
// runs after `loop exec` returns and never inside it.
const runAuthorCommit = (options: CliOptions): CommandResult => {
  const [, message] = options.positional;
  if (
    options.positional.length !== 2 ||
    !message ||
    options.commits.length > 0 ||
    options.replays !== undefined ||
    options.worktreePath !== undefined ||
    options.contribution !== undefined ||
    options.completeIdentity
  ) {
    throw new SimpleChangesError(
      "Use author commit [identity options] -- MESSAGE for a new staged-only commit; use author attest for existing commits or replays.",
      EXIT_CODES.usage
    );
  }
  const result = commitAndAttest({
    ...controllerIdentityOptions(options),
    ...lockWaitInput(options),
    ...(options.agentId === undefined ? {} : { logicalId: options.agentId }),
    message,
    repositoryPath: options.repo,
  });
  writeOutput(
    result,
    options.json,
    `Committed and attested ${result.commit}.\n`
  );
  return EXIT_CODES.success;
};

const runAuthorCommand = (options: CliOptions): CommandResult => {
  if (options.positional[0] === "commit") {
    return runAuthorCommit(options);
  }
  if (options.positional.length === 1 && options.positional[0] === "coverage") {
    return runAuthorCoverage(options);
  }
  if (options.positional.length !== 1 || options.positional[0] !== "attest") {
    throw new SimpleChangesError(
      "author requires commit, attest, or coverage",
      EXIT_CODES.usage
    );
  }
  const result = attestCommits({
    commits: options.commits,
    repositoryPath: options.repo,
    ...(options.agentId === undefined ? {} : { logicalId: options.agentId }),
    ...(options.agentName === undefined ? {} : { agent: options.agentName }),
    ...(options.instanceId === undefined
      ? {}
      : { instance: options.instanceId }),
    ...executingIdentityOptions(options),
    ...(options.contribution === undefined
      ? {}
      : { contribution: options.contribution }),
    ...(options.replays === undefined ? {} : { replays: options.replays }),
    ...(options.completeIdentity ? { completeIdentity: true } : {}),
    ...(options.worktreePath === undefined
      ? {}
      : { worktreePath: options.worktreePath }),
    ...lockWaitInput(options),
  });
  writeOutput(result, options.json, renderAttestation(result));
  return EXIT_CODES.success;
};

// `reviewer room` reads Git, the review ledger and the authoring sidecars
// and writes nothing, so a controller may run it before every dispatch.
const runReviewerCommand = (options: CliOptions): number => {
  if (options.positional.length !== 1 || options.positional[0] !== "room") {
    throw new SimpleChangesError("reviewer requires room", EXIT_CODES.usage);
  }
  // Every input is parsed before anything is read.
  const wouldAuthors = options.wouldAuthors.map(parseWouldAuthor);
  const verifiedRoutes = options.verifiedRoutes.map(parseVerifiedRoute);
  const request =
    options.authoringRequest === undefined
      ? null
      : parseAuthoringRequest(options.authoringRequest);
  const room = withReadOnlyGit(() =>
    reviewerRoom({
      authoring: resolveRepositoryAuthoring(primaryCheckoutOf(options.repo), {
        request,
        writeCapable: false,
      }),
      repositoryRoot: options.repo,
      request,
      verifiedRoutes,
      wouldAuthors,
      ...(options.baseRef === undefined ? {} : { base: options.baseRef }),
      ...(options.headRef === undefined ? {} : { head: options.headRef }),
      ...(options.proposalId === undefined
        ? {}
        : { proposalId: options.proposalId }),
    })
  );
  writeOutput(room, options.json, renderReviewerRoom(room));
  return room.status === "open" ? EXIT_CODES.success : EXIT_CODES.validation;
};

const PROPOSAL_LEDGER_ACTIONS = new Set([
  "record-authors",
  "record-decision",
  "record-review",
  "waive-coverage",
]);

// The proposal subcommands that combine the current request with the saved
// review settings.
const AUTHORING_REQUEST_ACTIONS = new Set(["record-decision", "record-review"]);

// The audit is a check: its report goes to stdout either way, and a failing
// body exits with the validation code instead of an error message.
const runProposalCommand = (options: CliOptions): CommandResult => {
  const [action] = options.positional;
  // Checked before any subcommand runs, the audit included.
  if (
    options.authoringRequest !== undefined &&
    !AUTHORING_REQUEST_ACTIONS.has(action ?? "")
  ) {
    throw new SimpleChangesError(
      "--authoring-request applies to proposal record-review and record-decision only.",
      EXIT_CODES.usage
    );
  }
  if (
    options.positional.length === 1 &&
    action !== undefined &&
    PROPOSAL_LEDGER_ACTIONS.has(action)
  ) {
    runProposalLedgerCommand(action, options);
    return EXIT_CODES.success;
  }
  if (options.positional.length === 1 && action === "draft-status") {
    const report = draftStatus(
      options.repo,
      {
        head: requireCliOption(options.headRef, "--head"),
        sourceBranch: requireCliOption(options.sourceBranch, "--source-branch"),
        target: requireCliOption(options.targetRef, "--target"),
      },
      readJsonFile(requireCliOption(options.pagesPath, "--pages"))
    );
    writeOutput(
      report,
      options.json,
      `${report.status}: ${report.sourceBranch} at ${report.head} (authors: ${report.authorCoverage}). Snapshot only; refresh before acting. No publication or ready transition authorized. Use --json for proposal matches.\n`
    );
    return EXIT_CODES.success;
  }
  if (options.positional.length === 1 && action === "preflight-publish") {
    return runAuthorCoverage(options, true);
  }
  if (options.positional.length !== 1 || action !== "audit") {
    throw new SimpleChangesError(
      "proposal requires audit, draft-status, preflight-publish, record-authors, record-decision, record-review, or waive-coverage",
      EXIT_CODES.usage
    );
  }
  const file = requireCliOption(options.filePath, "--file");
  const template = options.templatePath;
  const report = validateSchema<ProposalAuditReport>("proposal-audit", {
    file,
    template: template ?? null,
    ...auditProposalBody({
      body: readFileSync(resolve(file), "utf8"),
      template:
        template === undefined
          ? undefined
          : readFileSync(resolve(template), "utf8"),
    }),
  });
  writeOutput(report, options.json, renderProposalAudit(report));
  return report.valid ? EXIT_CODES.success : EXIT_CODES.validation;
};

const renderSkillCheck = (report: SkillCheckReport): string =>
  report.valid
    ? `${report.name} at ${report.skillDirectory} passes the skill check: frontmatter, invocation parity, and ${report.linksChecked} relative links.\n`
    : `${report.skillDirectory} fails the skill check:\n${report.issues
        .map((issue) => `- ${issue.path}: ${issue.message}`)
        .join("\n")}\n`;

// Without --skill-dir, check the skill that ships this runtime, which is how a
// fork checks itself.
const runSkillCommand = (options: CliOptions): number => {
  if (options.positional.length !== 1 || options.positional[0] !== "check") {
    throw new SimpleChangesError("skill requires check", EXIT_CODES.usage);
  }
  const report = checkSkill(
    options.skillDirectory === undefined
      ? (skillRootOf(SCRIPT_FILE) ?? PACKAGE_ROOT)
      : resolve(options.skillDirectory)
  );
  writeOutput(report, options.json, renderSkillCheck(report));
  return report.valid ? EXIT_CODES.success : EXIT_CODES.validation;
};

const requireCliOption = (
  value: string | undefined,
  option: string
): string => {
  if (!value?.trim()) {
    throw new SimpleChangesError(
      `${option} is required for this command`,
      EXIT_CODES.usage
    );
  }
  return value;
};

const renderLoopVerification = (
  result: ReturnType<typeof verifyLoop>
): string => {
  const lines = [
    `Active loop: ${result.active ? "yes" : "no"}`,
    `Run: ${result.runId ?? "none"}`,
    `Manifest: ${result.ok ? "clean" : "blocked"}`,
  ];
  for (const path of result.nonBlockingReviewCheckouts ?? []) {
    lines.push(`- Preserved, nonblocking detached review: ${path}`);
  }
  for (const path of result.reachableAbsentPreserved ?? []) {
    lines.push(
      `- Absent preserved checkout; recorded HEAD reachable: ${path} (not retired)`
    );
  }
  for (const violation of result.violations) {
    lines.push(
      `- ${violation.code}: ${violation.path} (${violation.changeDigest ?? "no digest"})\n  ${redactSecrets(violation.message)}`
    );
  }
  return `${lines.join("\n")}\n`;
};

// `loop status` lists the same commands in its guidance.
const renderViolationNextCommands = (
  result: ReturnType<typeof verifyLoop>
): string =>
  staleClaimRecoveryCommands(result.violations)
    .map((command) => `  Next: ${command}\n`)
    .join("");

const runLoopRecovery = (options: CliOptions): void => {
  if (options.staleLease) {
    const receipt = recoverStaleLoopLease(
      options.repo,
      requireCliOption(options.runId, "--run-id"),
      requireCliOption(options.agentId, "--agent-id"),
      requireCliOption(options.approvedBy, "--approved-by"),
      requireCliOption(options.reason, "--reason")
    );
    writeOutput(
      receipt,
      options.json,
      `Cleared stale lease ${receipt.runId} (last heartbeat ${receipt.liveness.lastUpdatedAt}) and archived it in the run history.\nEvery worktree, branch, claim, and receipt was preserved: ${receipt.preservedWorktreePaths.length} registered checkout(s) are untouched.\n`
    );
    return;
  }
  const recovery = recoverLoopLock(
    options.repo,
    requireCliOption(options.agentId, "--agent-id")
  );
  writeOutput(
    recovery,
    options.json,
    `Recovered dead active-loop lock owned by PID ${recovery.staleOwner.pid}.\n`
  );
};

const runLoopExec = async (
  options: CliOptions,
  runId: string,
  agentId: string,
  turnEnd: string
): Promise<void> => {
  const result = await executeLoopMutation(
    options.repo,
    runId,
    agentId,
    options.positional.slice(1),
    loopAuthoringRequest(options)
  );
  if (options.json) {
    writeOutput({ ...result, turnEnd }, true, "");
    return;
  }
  if (result.result.stdout) {
    process.stdout.write(result.result.stdout);
  }
  if (result.result.stderr) {
    process.stderr.write(result.result.stderr);
  }
  process.stdout.write(
    `Loop mutation completed under ${runId}; manifest is clean.\n${turnEnd}\n`
  );
};

// A run that closed cleanly no longer needs the files its agents passed to the
// CLI: what the CLI kept is in its own state. A run that stops keeps them, and
// a directory that fails validation is reported, never removed.
const removeClosedRunWorkDirectories = (
  removal: () => RunWorkDirectoryRemoval
): string[] => {
  try {
    const { kept, removed } = removal();
    for (const { path, reason } of kept) {
      process.stderr.write(`Warning: kept work directory ${path}: ${reason}\n`);
    }
    return removed;
  } catch (error) {
    process.stderr.write(
      `Warning: kept this run's work directories: ${(error as Error).message}\n`
    );
    return [];
  }
};

const workSessionOf = (
  session: ReturnType<typeof currentHarnessSession>
): string | null =>
  session ? `${session.harness}:${session.sessionId}` : null;

// The harness session a work directory binding follows, when known. A
// binding without a session matches any session, so with sessions of two
// harnesses in the environment the command must say which is its own rather
// than share another session's directory.
const workDirectorySession = (command = "workdir"): string | null =>
  workSessionOf(requireHarnessSession(command));

const renderRemovedWorkDirectories = (removed: readonly string[]): string =>
  removed.length > 0
    ? `Removed ${removed.length} agent work director${removed.length === 1 ? "y" : "ies"}.\n`
    : "";

// Held units, reported apart from delivered work.
const renderHeldUnits = (
  held: readonly LoopFinalizationHeldUnit[] | undefined
): string =>
  (held ?? [])
    .map(
      (unit) =>
        `Held, not delivered: unit ${unit.unitId} (${unit.title}) stays preserved in ${unit.sourceWorktree}${unit.sourceBranch ? ` on ${unit.sourceBranch}` : ""}; its checkout, branch, and claim were left untouched${unit.sourceMatchesHold ? "" : ", and its source changed after the hold"}.\n`
    )
    .join("");

// A closed Queue or Sweep run, in its own terms: never "completed" work.
const renderQueuedClose = (
  runId: string,
  queued: LoopFinalizationQueued
): string =>
  [
    `Closed ${runId}. ${queued.summary}\n`,
    ...queued.units.map(
      (unit) =>
        `Queued, not merged: ${unit.branch} at ${unit.headSha} on ${unit.remote}, ${
          unit.proposalId === null
            ? `pushed without a proposal (${unit.withoutProposal})`
            : `proposal ${unit.proposalId}`
        }.\n`
    ),
    ...queued.keptWorktrees.map((path) => `Kept worktree ${path}.\n`),
  ].join("");

// The release install a skill repository's delivery depends on, and the
// forks still pinned to an older release, which never count against it.
const renderReleaseInstallDelivery = (
  install: ReleaseInstallDelivery | undefined
): string => {
  if (!install) {
    return "";
  }
  const pending = install.forkSyncs?.pending ?? [];
  return [
    `Release install: ${install.status}${install.required ? "" : " (not required)"}. ${install.reason}\n`,
    ...pending.map(
      (fork) =>
        `Follow-up, not counted against delivery: sync fork ${fork.path} (pinned ${fork.pin}) with update-local-forks.\n`
    ),
  ].join("");
};

// A cleanup's non-fatal notes, one per line.
const renderCleanupNotes = (notes: readonly string[]): string =>
  notes.map((note) => `Note: ${note}\n`).join("");

const remoteBranchProofText = (item: RemoteBranchCleanupItem): string =>
  `${item.proof === "merged-proposal-head" ? `merged proposal ${item.proposalObjectId} at this exact head` : `target contains it (${item.proof})`}${item.movedDuringRun ? ", moved during this run" : ""}`;

export const renderRemoteBranchCleanup = (
  report: RemoteBranchCleanupReport | undefined
): string => {
  if (!report) {
    return "";
  }
  const lines = [
    // A branch deleted outside the run needs the user's attention before its
    // pin expires, so its note is always printed.
    ...(report.deletedExternally ?? []).map(
      (item) =>
        `Remote branch deleted outside this run: ${item.name}. ${item.note}\n`
    ),
    ...(report.deletedWithOpenProposal ?? []).map(
      (item) =>
        `Remote branch deleted while an open merge request needs it: ${item.name}. ${item.note}\n`
    ),
    ...(report.branchlessProposals ?? []).map(
      (item) =>
        `Open merge request without its branch: !${item.objectId}. ${item.note}\n`
    ),
    ...(report.intentionalKeeps ?? []).map(
      (item) =>
        `Remote branch intentionally kept: ${item.name} at ${item.headRevision}; approved by ${item.approvedBy}: ${item.reason}.\n`
    ),
    ...report.pending.map(
      (item) =>
        `Remote branch pending cleanup: ${item.name} at ${item.headRevision}, ${remoteBranchProofText(item)}.\n`
    ),
    ...(report.keepScopes ?? []).map(
      (scope) =>
        `Exact keep scope: ${scope.name} at ${scope.headRevision}, ${scope.scopeDigest} (protected: ${scope.protected}).\n`
    ),
    ...report.held.map(
      (item) =>
        `Remote branch kept while in use: ${item.name} at ${item.headRevision}, ${remoteBranchProofText(item)}; ${item.reasons.join("; ")}.\n`
    ),
    ...report.errors.map((error) => `Remote branch cleanup: ${error}\n`),
  ];
  return lines.join("");
};

// What finalization did about a missing shipment outcome, as one sentence
// followed by a space, or nothing when no outcome was owed.
export const renderOutcomeRecording = (
  recording: LoopFinalizationResult["receipt"]["outcomeRecording"]
): string => {
  if (!recording) {
    return "";
  }
  return recording.status === "recorded"
    ? `Recorded the shipment outcome Git proves for ${recording.units.length} unit(s) (${recording.units.join(", ")}). `
    : `Left the shipment outcome for you: ${recording.reasons.join("; ")}. `;
};

// The one step that comes next, after the remaining blockers.
export const renderNextStep = (
  step: LoopFinalizationResult["receipt"]["nextStep"]
): string =>
  step
    ? ` Next: ${step.summary}${step.command ? ` Run: ${step.command}` : ""}`
    : "";

// Records of earlier runs that expired with their pins.
export const renderExpiredExternalDeletionRecords = (
  expired: LoopFinalizationResult["expiredExternalDeletionRecords"]
): string =>
  [
    ...(expired?.removed ?? []).map(
      (path) => `Removed expired remote-branch record ${path}.\n`
    ),
    ...(expired?.errors ?? []).map((error) => `Record expiry: ${error}\n`),
  ].join("");

// A relinquished run's message keeps the reconciliation's own step when it
// differs from the run's next step.
const remoteReconciliationSuffix = (
  field: FinalizationRemoteReconciliation | undefined
): string =>
  field?.failure && field.result === "kept-after-failure" && field.next
    ? ` Remote-branch reconciliation was not refreshed (${field.failure.kind}); ${field.next.summary}`
    : "";

// Pins of branches deleted outside earlier runs that this close removed.
export const renderExpiredExternalDeletionPins = (
  expired: LoopFinalizationResult["expiredExternalDeletionPins"]
): string =>
  [
    ...(expired?.removed ?? []).map(
      (ref) =>
        `Removed expired pin ${ref} of a branch deleted outside an earlier run.\n`
    ),
    ...(expired?.errors ?? []).map((error) => `Pin expiry: ${error}\n`),
  ].join("");

// What a close removed when pins and records of earlier runs expired.
const renderExpiredRemoteBranchEvidence = (
  result: Pick<
    LoopFinalizationResult,
    "expiredExternalDeletionPins" | "expiredExternalDeletionRecords"
  >
): string =>
  `${renderExpiredExternalDeletionPins(result.expiredExternalDeletionPins)}${renderExpiredExternalDeletionRecords(result.expiredExternalDeletionRecords)}`;

type GatheredPages = Exclude<FinalRemoteInventory, { kind: "skipped" }>;

const DECISIONS_REMINDER =
  "Pass the same `--decisions` file to `loop finalize` after deleting these branches; the receipt does not keep a decision for a branch that is still present.";

/**
 * Reads the final pages for a run: the supplied file, or one stable
 * snapshot from GitLab with read-only `glab api` GET calls, made here in the
 * CLI layer before any loop lock. Pages whose target head is not the run's
 * local target are not used, because finalize never moves local refs and
 * such a receipt could never bind. Any failure, an unreadable decisions file
 * or malformed pages included, becomes a redacted failure, so finalize can
 * always finish.
 */
const gatherFinalRemotePages = (
  options: CliOptions,
  lease: LoopLease
): GatheredPages => {
  const source = options.finalRemotePagesPath ? "supplied" : "fetched";
  const refused = (error: unknown): GatheredPages => ({
    failure: reconciliationFailure(
      "build-refused",
      error instanceof Error ? error.message : String(error)
    ),
    kind: "failed",
    source,
  });
  let decisions: { decisions?: unknown };
  try {
    decisions = options.decisionsPath
      ? { decisions: readJsonFile(options.decisionsPath) }
      : {};
  } catch (error) {
    return refused(error);
  }
  let pages: unknown;
  try {
    if (options.finalRemotePagesPath) {
      pages = readJsonFile(options.finalRemotePagesPath);
    } else {
      // Host and project come from the one URL Git fetches the target
      // remote from, in a shape automatic reconciliation reads, and glab
      // runs in the target's own checkout, so no other checkout, endpoint,
      // or environment can choose them. Anything else makes no call.
      const target = gitLabRemoteForTargetRef(
        lease.primaryCheckout,
        lease.targetRef
      );
      const targetBranch = targetBranchForRef(
        lease.primaryCheckout,
        lease.targetRef
      );
      if ("failure" in target || !targetBranch) {
        return {
          failure: reconciliationFailure(
            "provider-unavailable",
            `${"failure" in target ? target.failure : `the target ${lease.targetRef} names no GitLab branch`}; no GitLab call was made`
          ),
          kind: "failed",
          source,
        };
      }
      pages = fetchGitLabRemoteInventory({
        confirmAbsent:
          lease.openingRemoteInventory?.branches.map((branch) => branch.name) ??
          [],
        hostname: target.hostname,
        output: "-",
        project: target.project,
        targetBranch,
        workingDirectory: lease.primaryCheckout,
      });
    }
  } catch (error) {
    return {
      failure: reconciliationFailure(
        error instanceof RemoteInventoryFetchError
          ? error.kind
          : "incomplete-listing",
        error instanceof Error ? error.message : String(error)
      ),
      kind: "failed",
      source,
    };
  }
  try {
    // The builder checks the pages again; this read only needs their shape.
    validateSchema("remote-inventory-pages", pages);
  } catch (error) {
    return refused(error);
  }
  const mismatch = targetMismatch(lease, pages as RemoteInventoryPages);
  return mismatch
    ? {
        failure: reconciliationFailure("target-mismatch", mismatch),
        kind: "failed",
        source,
      }
    : { ...decisions, kind: "pages", pages, source };
};

// Why GitLab's target head and the run's local target differ, if they do.
const targetMismatch = (
  lease: LoopLease,
  pages: RemoteInventoryPages
): string | null => {
  const branch = pages.targetBranch;
  const provider = pages.branchPages
    .flatMap((page) => page.branches)
    .find((item) => item.name === branch)?.headRevision;
  let local: string;
  try {
    local = currentTargetRevision(lease);
  } catch {
    // The locked record refuses an unresolved target.
    return null;
  }
  return provider && provider !== local
    ? `${branch} is at ${provider}, but the run's target ref is at ${local}`
    : null;
};

/**
 * Phase A of `loop finalize`: read the lease without a lock, decide whether
 * the run gets automatic reconciliation, and gather its pages. The locked
 * core checks eligibility again.
 */
const finalRemoteInventoryForFinalize = (
  options: CliOptions,
  runId: string,
  agentId: string
): FinalRemoteInventory | undefined => {
  if (options.finalRemotePagesPath && options.noRemoteFetch) {
    throw new SimpleChangesError(
      "Pass --final-remote-pages or --no-remote-fetch, not both.",
      EXIT_CODES.usage
    );
  }
  const lease = readLoopLease(options.repo);
  if (
    !lease ||
    lease.runId !== runId ||
    lease.ownerAgentId !== agentId ||
    controllerLifecycle(lease).status !== "active"
  ) {
    // finalizeLoop refuses the run itself; nothing is read from GitLab.
    return undefined;
  }
  const inventory = captureInventory(options.repo, {
    skipWorktreeStatus: true,
  });
  const skip = finalizeSkip(options, lease, inventory);
  if (skip) {
    if (options.finalRemotePagesPath) {
      process.stderr.write(
        `Note: --final-remote-pages was ignored; this run gets no automatic reconciliation (${skip}).\n`
      );
    }
    return { because: skip, kind: "skipped" };
  }
  return gatherFinalRemotePages(options, lease);
};

const remoteInventoryOption = (
  remoteInventory: FinalRemoteInventory | undefined
): { remoteInventory?: FinalRemoteInventory } =>
  remoteInventory ? { remoteInventory } : {};

const finalizeSkip = (
  options: CliOptions,
  lease: LoopLease,
  inventory: ReturnType<typeof captureInventory>
): Extract<FinalRemoteInventory, { kind: "skipped" }>["because"] | null => {
  if (!targetUsesGitLab(inventory)) {
    return "not-gitlab";
  }
  if (!REMOTE_RECONCILIATION_MODES.has(lease.mode)) {
    return "mode";
  }
  if (!lease.openingRemoteInventory) {
    return "legacy";
  }
  if (isUnmutatedScopelessRun(lease)) {
    return "untouched";
  }
  if (options.awaitingUser.length > 0) {
    return "paused";
  }
  return options.noRemoteFetch ? "opted-out" : null;
};

// A closed run can no longer guard, verify, or record a deletion, so its
// proposals lead to a fresh Reconcile run, whose own proposals decide.
const CLOSED_RUN_DELETIONS =
  "The run closed, so it deletes nothing more. To delete these branches, start a fresh Reconcile run: fetch and build an opening inventory, `loop start --mode reconcile --opening-remote-inventory <file>`, then `loop reconcile-remote-branches --fetch` for refreshed proposals. Delete only a branch that run proposes, at the head it names, with `loop guard`, that exact deletion, and `loop verify`, then finalize that run.";

const CLOSED_RUN_DECISIONS =
  "A branch a decision approved needs that decision again in the new run (`--decisions`).";

// What finalize did about the final remote-branch reconciliation of a run
// it closed.
const renderStaleKeeps = (names: readonly string[]): string[] =>
  names.map(
    (name) =>
      `Keep decision no longer matches the complete current scope: ${name}.`
  );

export const renderRemoteReconciliation = (
  field: FinalizationRemoteReconciliation | undefined
): string => {
  if (!field || field.result === "skipped") {
    return "";
  }
  const from =
    field.source === "fetched" ? "from GitLab" : "from the supplied pages";
  const lines: string[] = [];
  if (field.failure) {
    lines.push(
      `Remote-branch reconciliation ${field.result === "failed" ? "failed" : "was not refreshed; the recorded receipt still validates"} (${field.failure.kind}): ${field.failure.detail}`
    );
    if (field.next) {
      lines.push(
        `Next for the reconciliation: ${field.next.summary}${field.next.command ? ` Run: ${field.next.command}` : ""}`
      );
    }
  } else {
    lines.push(
      `Remote-branch reconciliation ${field.result} ${from}${field.observedAt ? ` observed at ${field.observedAt}` : ""}.`
    );
  }
  lines.push(...renderStaleKeeps(field.summary?.staleKeeps ?? []));
  const proposals = field.summary?.deletionProposals ?? [];
  for (const proposal of proposals) {
    lines.push(
      `Proposed deletion: ${proposal.name} at ${proposal.headRevision} (${proposal.proof}).`
    );
  }
  if (proposals.length > 0) {
    lines.push(
      `${CLOSED_RUN_DELETIONS}${proposals.some((proposal) => proposal.basis === "decision") ? ` ${CLOSED_RUN_DECISIONS}` : ""}`
    );
  }
  return lines.map((line) => `${line}\n`).join("");
};

// Exec and finalize revalidate reviews with the same request as resume.
const loopAuthoringRequest = (
  options: CliOptions
): { authoringRequest?: AuthoringSidecar } =>
  options.authoringRequest === undefined
    ? {}
    : { authoringRequest: parseAuthoringRequest(options.authoringRequest) };

/**
 * `loop reconcile-remote-branches --fetch`: Phase A and Phase B without
 * finalizing, under the command's strict manifest check. It prints the
 * build summary with the decisions-file reminder beside every
 * decision-basis proposal.
 */
const runReconcileWithFetch = (
  options: CliOptions,
  runId: string,
  agentId: string
): void => {
  if (options.receiptPath || options.finalRemotePagesPath) {
    throw new SimpleChangesError(
      "--fetch reads GitLab itself; pass it without --receipt or --final-remote-pages.",
      EXIT_CODES.usage
    );
  }
  const lease = readLoopLease(options.repo);
  if (!lease || lease.runId !== runId) {
    throw new SimpleChangesError(
      `No active loop ${runId} to reconcile.`,
      EXIT_CODES.unsafe,
      { guard: "run-mismatch" }
    );
  }
  const gathered = gatherFinalRemotePages(options, lease);
  const result = reconcileRemoteBranchesFromPages(
    options.repo,
    runId,
    agentId,
    gathered
  );
  const { attempt, build } = result;
  const newer =
    attempt.result === "kept-newer"
      ? `The recorded reconciliation, observed at ${result.lease.remoteBranchReconciliation?.observedAt}, is newer than this snapshot (${attempt.observedAt}), so this snapshot proposes nothing; fetch again for current proposals.\n`
      : "";
  writeOutput(
    {
      lease: result.lease,
      manifestDigest: loopManifestDigest(result.lease),
      result: attempt.result,
      summary: build?.summary ?? null,
    },
    options.json,
    `${attempt.result === "recorded" ? "Recorded" : `Kept (${attempt.result})`} the GitLab remote-branch reconciliation for ${runId}.\n${newer}${
      build ? renderRemoteInventoryBuild(build) : ""
    }${
      build?.summary.deletionProposals.some(
        (proposal) => proposal.basis === "decision"
      )
        ? `${DECISIONS_REMINDER}\n`
        : ""
    }Manifest: ${loopManifestDigest(result.lease)}\n`
  );
};

// `loop reconcile-remote-branches`: a built --receipt, or --fetch.
const runReconcileRemoteBranches = (
  options: CliOptions,
  runId: string,
  agentId: string
): void => {
  if (options.fetch) {
    runReconcileWithFetch(options, runId, agentId);
    return;
  }
  if (options.decisionsPath) {
    throw new SimpleChangesError(
      "--decisions applies to `remote-inventory build` or `reconcile-remote-branches --fetch`, not to a built --receipt.",
      EXIT_CODES.usage
    );
  }
  const receiptPath = requireCliOption(options.receiptPath, "--receipt");
  const receipt = JSON.parse(
    readFileSync(resolve(receiptPath), "utf8")
  ) as unknown;
  const updated = recordRemoteBranchReconciliation(
    options.repo,
    runId,
    agentId,
    receipt
  );
  writeOutput(
    { lease: updated, manifestDigest: loopManifestDigest(updated) },
    options.json,
    `Recorded a complete GitLab remote-branch reconciliation for ${updated.remoteBranchReconciliation.project}.\nManifest: ${loopManifestDigest(updated)}\n`
  );
};

const runLoopFinalize = (
  options: CliOptions,
  runId: string,
  agentId: string
): boolean => {
  // The run's request layer, validated before anything else is read: an
  // invalid request is a usage error that changes nothing.
  const request = loopAuthoringRequest(options);
  const reason = requireCliOption(options.reason, "--reason");
  const workRepository = locateWorkDirectoryRepository(options.repo);
  let removedWorkDirectories: string[] = [];
  const result = finalizeLoop(options.repo, runId, agentId, reason, {
    ...request,
    ...(options.noProposal === undefined
      ? {}
      : { noProposal: options.noProposal }),
    awaitingUser: options.awaitingUser,
    preserveClaims: options.preserveClaims === true,
    queuedProposals: options.queuedProposals,
    // Phase A: provider reads happen here, before finalize's locks.
    ...remoteInventoryOption(
      finalRemoteInventoryForFinalize(options, runId, agentId)
    ),
    onClosed: () => {
      removedWorkDirectories = removeClosedRunWorkDirectories(() =>
        removeRunWorkDirectories(workRepository, runId)
      );
    },
  });
  if (result.outcome === "relinquished" && options.awaitingUser.length > 0) {
    writeOutput(
      {
        ...result,
        manifestDigest: result.lease ? loopManifestDigest(result.lease) : null,
      },
      options.json,
      `Paused ${runId} until the user answers: ${options.awaitingUser.join(" | ")}\nWhen they answer, resume it with \`simple-changes loop start --mode resume --agent-id <you>\`; its scope and safety checks stay in force.\n`
    );
    return true;
  }
  if (result.outcome === "relinquished") {
    throw new SimpleChangesError(
      `Relinquished ${runId} with durable state; the shipment is incomplete. ${renderOutcomeRecording(result.receipt.outcomeRecording)}Finalization normalized ${result.cleanup.cleanedPrimaryPaths.length} target-equivalent primary path(s), removed ${result.cleanup.removedWorktrees.length} worktree(s) and ${result.cleanup.removedBranches.length} branch(es), pruned ${result.cleanup.prunedWorktreeMetadata} stale worktree record(s), and released ${result.cleanup.releasedClaims.length} finished or orphaned worktree claim(s). Remaining: ${result.blockers.join(" ")}${renderNextStep(result.receipt.nextStep)}${remoteReconciliationSuffix(result.receipt.remoteReconciliation)}`,
      EXIT_CODES.unsafe,
      relinquishedGuard(result)
    );
  }
  if (result.closedWithoutMutation) {
    writeOutput(
      { ...result, manifestDigest: null, removedWorkDirectories },
      options.json,
      `Closed ${runId} without changing the repository's work: it changed after the loop started, so the loop's shipment scope could not be recorded. Start a fresh loop for a new baseline.\nReceipt: ${result.closedWithoutMutation.receiptPath}\n${renderFinalizeArchivePruning(result.archivePruning)}${renderExpiredRemoteBranchEvidence(result)}${renderRemovedWorkDirectories(removedWorkDirectories)}`
    );
    return true;
  }
  writeOutput(
    {
      ...result,
      manifestDigest: result.lease ? loopManifestDigest(result.lease) : null,
      removedWorkDirectories,
    },
    options.json,
    result.receipt.queued
      ? renderQueuedClose(runId, result.receipt.queued)
      : `Completed and released ${runId}. ${renderOutcomeRecording(result.receipt.outcomeRecording)}Normalized ${result.cleanup.cleanedPrimaryPaths.length} target-equivalent primary path(s), removed ${result.cleanup.removedWorktrees.length} worktree(s) and ${result.cleanup.removedBranches.length} branch(es); pruned ${result.cleanup.prunedWorktreeMetadata} stale worktree record(s); released ${result.cleanup.releasedClaims.length} finished or orphaned worktree claim(s).\n${renderHeldUnits(result.receipt.heldUnits)}${renderReleaseInstallDelivery(result.receipt.releaseInstall)}${renderFinalizeArchivePruning(result.archivePruning)}${renderExpiredExternalDeletionPins(result.expiredExternalDeletionPins)}${renderCleanupNotes(result.cleanup.notes)}${renderRemoteReconciliation(result.receipt.remoteReconciliation)}${renderRemoteBranchCleanup(result.receipt.remoteBranches)}${renderExpiredExternalDeletionRecords(result.expiredExternalDeletionRecords)}${renderRemovedWorkDirectories(removedWorkDirectories)}`
  );
  return true;
};

const runLoopFinalizationAction = (
  action: string,
  options: CliOptions,
  runId: string,
  agentId: string
): boolean => {
  if (action === "accept-paused-change") {
    const updated = acceptPausedWorktreeChange(
      options.repo,
      runId,
      agentId,
      requireCliOption(options.pauseReceiptId, "--pause-receipt")
    );
    writeOutput(
      { lease: updated, manifestDigest: loopManifestDigest(updated) },
      options.json,
      `Accepted the exact owner-paused state into ${runId}.\n`
    );
    return true;
  }
  if (action === "reconcile-remote-branches") {
    runReconcileRemoteBranches(options, runId, agentId);
    return true;
  }
  if (action === "end") {
    const workRepository = locateWorkDirectoryRepository(options.repo);
    let removedWorkDirectories: string[] = [];
    const ended = endLoop(
      options.repo,
      runId,
      agentId,
      options.reason ?? null,
      () => {
        removedWorkDirectories = removeClosedRunWorkDirectories(() =>
          removeRunWorkDirectories(workRepository, runId)
        );
      }
    );
    writeOutput(
      { ...ended, removedWorkDirectories },
      options.json,
      `${
        ended.closedWithoutMutation
          ? `Closed ${runId} without changing anything; it owed no shipment scope, reconciliation, or cleanup. Start a fresh loop for a new baseline.\nReceipt: ${ended.closedWithoutMutation.receiptPath}\n`
          : `Ended ${runId} after a clean manifest verification.\n`
      }${renderExpiredRemoteBranchEvidence(ended)}${renderRemovedWorkDirectories(removedWorkDirectories)}`
    );
    return true;
  }
  if (action === "finalize") {
    return runLoopFinalize(options, runId, agentId);
  }
  return false;
};

const runLoopEmergencyAction = async (
  options: CliOptions,
  runId: string
): Promise<boolean> => {
  if (options.positional[0] !== "emergency") {
    return false;
  }
  if (options.positional[1] === "status") {
    const status = emergencyShippingStatus(options.repo, runId);
    writeOutput(
      status,
      options.json,
      `${status.decision.action}: ${status.decision.reason}\n`
    );
    return true;
  }
  if (options.positional[1] === "record") {
    const agentId = requireCliOption(options.agentId, "--agent-id");
    const statePath = requireCliOption(options.statePath, "--state");
    const result = await recordEmergencyShipping(
      options.repo,
      runId,
      agentId,
      readJsonFile(statePath)
    );
    const { decision } = emergencyShippingStatus(options.repo, runId);
    writeOutput(
      { decision, state: result.result, verification: result.verification },
      options.json,
      `${decision.action}: ${decision.reason}\n`
    );
    return true;
  }
  throw new SimpleChangesError(
    "loop emergency requires status or record",
    EXIT_CODES.usage
  );
};

const runLoopTakeover = (
  action: string,
  options: CliOptions,
  runId: string,
  agentId: string
): boolean => {
  if (action !== "takeover") {
    return false;
  }
  const updated = takeoverLoop(
    options.repo,
    runId,
    agentId,
    requireCliOption(options.manifestDigest, "--manifest-digest"),
    requireCliOption(options.approvedBy, "--approved-by"),
    requireCliOption(options.reason, "--reason")
  );
  writeOutput(
    { lease: updated, manifestDigest: loopManifestDigest(updated) },
    options.json,
    `Transferred ${runId} to ${agentId} under explicit takeover authority.\n`
  );
  return true;
};

const runLoopRebaseline = (
  action: string,
  options: CliOptions,
  runId: string,
  agentId: string
): boolean => {
  if (action !== "rebaseline") {
    return false;
  }
  const result = rebaselineLoopWorktrees(
    options.repo,
    runId,
    agentId,
    requireCliOption(options.approvedBy, "--approved-by"),
    requireCliOption(options.reason, "--reason")
  );
  writeOutput(
    { ...result, manifestDigest: loopManifestDigest(result.lease) },
    options.json,
    `Re-baselined ${runId}: registered ${result.rebaseline.registered.length} late worktree(s) as preserved at their exact current state.\nManifest: ${loopManifestDigest(result.lease)}\n${renderLoopVerification(result.verification)}`
  );
  return true;
};

const runLoopStart = (options: CliOptions): void => {
  const agentId = requireCliOption(options.agentId, "--agent-id");
  if (!options.mode) {
    throw new SimpleChangesError(
      "loop start requires --mode",
      EXIT_CODES.usage
    );
  }
  // The request layer is checked and validated before any other input is
  // read: an invalid request is a usage error that changes nothing.
  if (options.authoringRequest !== undefined && options.mode !== "resume") {
    throw new SimpleChangesError(
      "--authoring-request applies to loop start --mode resume only.",
      EXIT_CODES.usage
    );
  }
  const request =
    options.authoringRequest === undefined
      ? undefined
      : parseAuthoringRequest(options.authoringRequest);
  // A run-only setup's policy, validated like the authoring request; it only
  // stands in for a missing saved policy in the initialization check below.
  const policyRequest =
    options.policyRequest === undefined
      ? null
      : parsePolicyRequest(options.policyRequest);
  // Without --changelog-required loop start checks no initialization, so a
  // valid request is reported as unused rather than silently dropped.
  let policyRequestReport: PolicyRequestReport | null =
    policyRequest === null
      ? null
      : {
          reason:
            "loop start checks initialization only with --changelog-required; the request was validated and not otherwise used.",
          status: "ignored",
        };
  if (options.changelogRequired) {
    const inventory = captureInventory(options.repo);
    const changelogCoordination = inspectChangelogCoordination(
      inventory.repository.primaryCheckout
    );
    const policyLayer = applyPolicyRequest(inventory.policy, policyRequest);
    policyRequestReport = policyLayer.report;
    const initialization = inspectInitialization(
      options.mode,
      policyLayer.policy,
      changelogCoordination,
      { changelogRequired: true }
    );
    if (initialization.preLoopActionRequired) {
      throw new SimpleChangesError(
        `${initialization.reason} Complete Simple Changes initialization and every required update choice before loop start.`,
        EXIT_CODES.unsafe,
        { guard: "initialization-incomplete" }
      );
    }
  }
  const openingRemoteInventory = options.openingRemoteInventoryPath
    ? (JSON.parse(
        readFileSync(resolve(options.openingRemoteInventoryPath), "utf8")
      ) as unknown)
    : undefined;
  // An unsafe work root is refused before the loop, so it leaves no run.
  const workRepository = locateWorkDirectoryRepository(options.repo);
  preflightBindingDirectories(workRepository);
  repositoryWorkDirectory(workRepository);
  // The opening inventory's work directory becomes the run's own.
  const openingWorkDirectory = options.openingRemoteInventoryPath
    ? workDirectoryContaining(
        workRepository,
        resolve(options.openingRemoteInventoryPath)
      )
    : null;
  let reviewLedger: ReviewLedgerResumeState | null = null;
  let workDir: string | null = null;
  let removedWorkDirectories: string[] = [];
  const lease = startLoop(
    options.repo,
    agentId,
    options.mode as RequestMode,
    openingRemoteInventory,
    {
      onReviewLedger: (state) => {
        reviewLedger = state.state === "absent" ? null : state;
      },
      // Under the loop locks: only this run is live, so every other run's
      // directories are finished and no close can race the sweep.
      onStarted: (started) => {
        try {
          workDir = bindRunWorkDirectory(
            workRepository,
            started.runId,
            agentId,
            workDirectorySession("loop start"),
            openingWorkDirectory
          );
        } catch (error) {
          process.stderr.write(
            `Warning: no work directory was bound: ${(error as Error).message}\n`
          );
        }
        removedWorkDirectories = removeClosedRunWorkDirectories(() =>
          removeFinishedRunWorkDirectories(workRepository, started.runId)
        );
      },
      ...(request === undefined ? {} : { request }),
    }
  );
  const holds = informationalHolds(options.repo);
  const freshness = leaseRuntimeFreshness(lease);
  const resumedQuestions = resumedAwaitingUser(lease);
  writeOutput(
    {
      holds,
      inheritedAwaitingUser: resumedQuestions,
      lease,
      manifestDigest: loopManifestDigest(lease),
      ...(policyRequestReport ? { policyRequest: policyRequestReport } : {}),
      ...(reviewLedger ? { reviewLedger } : {}),
      removedWorkDirectories,
      runtimeFreshness: freshness,
      workDir,
    },
    options.json,
    `Started ${lease.runId} for ${lease.ownerAgentId}.\nManifest: ${loopManifestDigest(lease)}\n${workDir ? `Work directory: ${workDir}\n` : ""}${policyRequestReport ? `Run-only policy request: ${policyRequestReport.status}. ${policyRequestReport.reason}\n` : ""}${
      resumedQuestions
        ? `The previous controller paused for the user's answer to: ${resumedQuestions.join(" | ")}. Confirm their answer before continuing.\n`
        : ""
    }${renderResumedReviews(reviewLedger)}${renderFreshnessWarning(freshness)}${renderRecordedHolds(holds)}`
  );
};

// Accepted reviews that no longer pass the gate on resume need a fresh review,
// after any identity repair the reason calls for.
export const renderResumedReviews = (
  state: ReviewLedgerResumeState | null
): string => {
  if (!state) {
    return "";
  }
  if (state.state === "malformed") {
    return `Warning: the review ledger at ${state.path} is malformed (${state.reason}); no review counts until it is repaired.\n`;
  }
  return state.proposals
    .flatMap((proposal) =>
      proposal.attempts
        .filter((attempt) => attempt.accepted && !attempt.revalidated)
        .map((attempt) => {
          const hint = identityReasonHint(attempt.revalidationReason);
          return `Review ${attempt.attemptId} of ${proposal.proposalId} no longer counts (${attempt.revalidationReason}); ${hint ? `${hint} Then request` : "request"} a fresh review.\n`;
        })
    )
    .join("");
};

// A freshly resumed controller sees what its predecessor was waiting on.
const resumedAwaitingUser = (lease: LoopLease): string[] | null => {
  const { controller } = lease;
  const latest = controller?.handoffs.at(-1);
  return latest && latest.at === controller?.acquiredAt
    ? (readControllerBinding(lease)?.inheritedAwaitingUser ?? null)
    : null;
};

const leaseRuntimeFreshness = (lease: LoopLease): RuntimeFreshness =>
  runtimeFreshness(
    {
      targetRef: lease.targetRef,
      worktreePaths: lease.worktrees.map((worktree) => worktree.path),
    },
    VERSION,
    SCRIPT_FILE
  );

const renderFreshnessWarning = (freshness: RuntimeFreshness | null): string =>
  freshness?.message ? `Warning: ${freshness.message}\n` : "";

const renderWorktreePreflight = (
  report: ReturnType<typeof worktreePreflight>
): string => {
  const name = (branch: string | null) =>
    branch === null ? "(detached)" : JSON.stringify(branch);
  const lines = report.findings.map((item) => {
    const path = JSON.stringify(item.path);
    if (item.kind === "late-claim") {
      return `Late claim ${path} on ${name(item.branch)}. Recheck scope before integration.`;
    }
    if (item.kind === "unclaimed-addition") {
      return `Unclaimed addition ${path} on ${name(item.branch)}`;
    }
    if (item.kind === "stale-claim") {
      return `Stale claim ${item.claimId} still holds ${path} (recorded ${name(item.recordedBranch)})`;
    }
    const recorded = `${item.source} recorded ${name(item.recordedBranch)}`;
    if (item.kind === "branch-switched") {
      return `Branch switched at ${path} to ${name(item.branch)} (${recorded})`;
    }
    return `${item.kind === "absent" ? "Absent from disk" : "Missing from Git's list"} at ${path} (${recorded})`;
  });
  return [
    `Worktree preflight for ${report.runId} (${lines.length} findings)`,
    ...lines,
    report.note,
    "",
  ].join("\n");
};

const runLoopStatus = (options: CliOptions): void => {
  if (options.worktreePreflight) {
    const report = worktreePreflight(options.repo);
    writeOutput(report, options.json, renderWorktreePreflight(report));
    return;
  }
  const status = loopStatus(options.repo);
  const guidanceLines = [
    ...(status.liveness
      ? [
          `Liveness: ${status.liveness.state} (last activity ${status.liveness.lastUpdatedAt}; owner process ${status.liveness.ownerProcessProvable ? "running" : "unprovable"}${status.liveness.ownerSessionEnded ? "; owner session has exited" : ""})`,
        ]
      : []),
    status.guidance.headline,
    ...status.guidance.nextCommands.map((command) => `  Next: ${command}`),
  ];
  const holds = informationalHolds(options.repo);
  const freshness = status.lease ? leaseRuntimeFreshness(status.lease) : null;
  writeOutput(
    {
      ...status,
      holds,
      manifestDigest: status.lease ? loopManifestDigest(status.lease) : null,
      runtimeFreshness: freshness,
    },
    options.json,
    `${renderLoopVerification(status.verification)}${guidanceLines.join("\n")}\n${renderFreshnessWarning(freshness)}${renderRecordedHolds(holds)}`
  );
};

const runLoopOpeningAction = (action: string, options: CliOptions): boolean => {
  if (action === "queue-status") {
    const report = withReadOnlyGit(() =>
      inspectOrderedQueue(
        options.repo,
        requireCliOption(options.runId, "--run-id"),
        requireCliOption(options.agentId, "--agent-id"),
        options.authoringRequest === undefined
          ? undefined
          : parseAuthoringRequest(options.authoringRequest)
      )
    );
    writeOutput(report, options.json, `${JSON.stringify(report, null, 2)}\n`);
    return true;
  }
  if (action === "draft-outcome") {
    // Read-only from its first Git call, including the lease lookup.
    withReadOnlyGit(() =>
      runLoopDraftOutcome(options, requireCliOption(options.runId, "--run-id"))
    );
    return true;
  }
  if (action === "start") {
    runLoopStart(options);
    return true;
  }
  if (action === "status") {
    runLoopStatus(options);
    return true;
  }
  if (action === "recover") {
    runLoopRecovery(options);
    return true;
  }
  return false;
};

const runLoopCloseEquivalent = (options: CliOptions): void => {
  const evidence: LoopEquivalenceEvidence[] = options.evidencePaths.map(
    (path) => {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as {
        receipt?: unknown;
        worktreePath?: unknown;
      };
      if (typeof parsed.worktreePath !== "string" || !parsed.receipt) {
        throw new SimpleChangesError(
          `--evidence file ${path} must contain { "worktreePath": "...", "receipt": <worktree-equivalence result> }`,
          EXIT_CODES.usage
        );
      }
      return { receipt: parsed.receipt, worktreePath: parsed.worktreePath };
    }
  );
  const result = closeLoopTargetEquivalent(
    options.repo,
    requireCliOption(options.runId, "--run-id"),
    requireCliOption(options.agentId, "--agent-id"),
    requireCliOption(options.approvedBy, "--approved-by"),
    requireCliOption(options.reason, "--reason"),
    evidence
  );
  writeOutput(
    result,
    options.json,
    `Closed ${result.runId} as target-equivalent: the registered work is already contained in the target, so nothing shipped and all worktrees and branches were kept.\n${renderExpiredRemoteBranchEvidence(result)}`
  );
};

const runLoopRecoveryAction = (
  action: string,
  options: CliOptions
): boolean => {
  if (action === "legacy-archive-status") {
    const status = withReadOnlyGit(() =>
      inspectLegacyResumeArchive(
        options.repo,
        requireCliOption(options.agentId, "--agent-id")
      )
    );
    writeOutput(status, options.json, `${JSON.stringify(status, null, 2)}\n`);
    return true;
  }
  if (action === "archive-legacy-resume") {
    const result = archiveLegacyResume(options.repo, {
      agentId: requireCliOption(options.agentId, "--agent-id"),
      approvalDigest: requireCliOption(options.statusDigest, "--status-digest"),
      approvalReference: requireCliOption(
        options.approvalReference,
        "--approval-reference"
      ),
      approvedBy: requireCliOption(options.approvedBy, "--approved-by"),
      reason: requireCliOption(options.reason, "--reason"),
      runId: requireCliOption(options.runId, "--run-id"),
    });
    writeOutput(
      result,
      options.json,
      `Archived ${result.runId} unfinished. No checkout, branch or work was cleaned; no delivery was credited.\n`
    );
    return true;
  }
  if (action === "independent-merge-status") {
    const status = withReadOnlyGit(() =>
      inspectIndependentMergeProvider(
        options.repo,
        requireCliOption(options.runId, "--run-id")
      )
    );
    writeOutput(
      status,
      options.json,
      `Independent merge unavailable: ${status.reason} (${status.targetGuard}). No handoff issued; no merge attempted.\n`
    );
    return true;
  }
  if (action === "replan-status") {
    const status = loopReplanStatus(options.repo);
    writeOutput(status, options.json, `${JSON.stringify(status, null, 2)}\n`);
    return true;
  }
  if (action === "replan" || action === "archive-recorded") {
    const result = replanLoop(options.repo, {
      ...(action === "archive-recorded"
        ? { archiveRecordedOutcome: true as const }
        : {}),
      agentId: requireCliOption(options.agentId, "--agent-id"),
      approvedBy: requireCliOption(options.approvedBy, "--approved-by"),
      manifestDigest: requireCliOption(
        options.manifestDigest,
        "--manifest-digest"
      ),
      reason: requireCliOption(options.reason, "--reason"),
      runId: requireCliOption(options.runId, "--run-id"),
      statusDigest: requireCliOption(options.statusDigest, "--status-digest"),
    });
    writeOutput(
      result,
      options.json,
      result.outcome === "archived-unfinished"
        ? `Archived ${result.request.runId} (${result.outcome}); this transition did not ship or clean work. All historical receipts are preserved. Start a fresh loop through the normal workflow and reconcile current provider state.\n`
        : `Replanned ${result.request.runId}; the original lease is archived, this transition did not ship or clean work. Start a fresh loop through the normal workflow.\n`
    );
    if (result.approvalDelta && !options.json) {
      process.stdout.write(
        `The approved coordination digest ${result.approvalDelta.approvedCoordinationDigest} changed to ${result.approvalDelta.currentCoordinationDigest} only through verified owner releases, recorded in replan-approval-delta.json: ${result.approvalDelta.acceptedReleases
          .map(
            (release) =>
              `${release.ownerAgentId} released ${release.claimId} on ${release.path} (${release.releaseReason})`
          )
          .join("; ")}.\n`
      );
    }
    return true;
  }
  if (action === "close-equivalent") {
    runLoopCloseEquivalent(options);
    return true;
  }
  if (action === "recover-post-cleanup") {
    const result = recoverPostCleanupLoop(
      options.repo,
      requireCliOption(options.runId, "--run-id"),
      requireCliOption(options.agentId, "--agent-id"),
      JSON.parse(
        readFileSync(
          resolve(requireCliOption(options.receiptPath, "--receipt")),
          "utf8"
        )
      ) as unknown
    );
    writeOutput(
      result,
      options.json,
      `Cleanup was already complete; Simple Changes repaired and closed its old bookkeeping record.\n${renderExpiredRemoteBranchEvidence(result)}`
    );
    return true;
  }
  return false;
};

const runLoopVerifyAction = (
  action: string,
  options: CliOptions,
  turnEnd: string
): boolean => {
  if (action !== "verify") {
    return false;
  }
  // `--for` names the shipping step about to run, so holds covering it gate
  // the same verification every controller already runs before that step.
  // Before a merge, released and preserved units' branches must also still
  // point at their recorded heads.
  const verification = verifyLoop(options.repo, {
    forMerge: options.holdAction === "merge",
  });
  const holds = options.holdAction
    ? checkShipHolds(options.repo, {
        action: options.holdAction,
        localOnly: options.localOnly,
        remote: options.remoteName,
      })
    : null;
  writeOutput(
    { ...verification, ...(holds ? { holds } : {}), turnEnd },
    options.json,
    `${renderLoopVerification(verification)}${renderViolationNextCommands(verification)}${holds ? renderHoldReport(holds) : ""}${turnEnd}\n`
  );
  if (!verification.ok) {
    throw new SimpleChangesError(
      "Active-loop manifest verification failed.",
      EXIT_CODES.unsafe,
      { guard: "manifest-violations" }
    );
  }
  if (holds) {
    assertShipHoldsClear(holds);
  }
  return true;
};

const HOOK_INPUT_TIMEOUT_MS = 2000;

const readHookInput = async (): Promise<string> => {
  if (process.stdin.isTTY) {
    return "";
  }
  return await Promise.race([
    stdin.text(),
    sleep(HOOK_INPUT_TIMEOUT_MS).then(() => ""),
  ]);
};

/**
 * Run as a harness Stop hook, this never fails the harness: any error allows
 * the turn to end, and the process exits explicitly so an unread stdin cannot
 * keep it alive. Run directly, it reports what this session still controls.
 */
const runLoopTurnCheck = async (options: CliOptions): Promise<void> => {
  if (!options.hook) {
    // Run directly, it reports on this session, which the identity
    // preflight made sure is clear; the hook reads the ending session from
    // the harness instead.
    const result = turnCheck({ sessionId: null, stopHookActive: false });
    writeOutput(
      result,
      options.json,
      result.decision === "allow"
        ? "No Simple Changes run is waiting on this session to finalize.\n"
        : `${result.reason}\n`
    );
    return;
  }
  let output = "";
  try {
    output = turnCheckHookOutput(
      turnCheck(parseTurnCheckHookInput(await readHookInput()))
    );
  } catch {
    output = "";
  }
  if (output) {
    writeSync(1, output);
  }
  process.exit(0);
};

// The shipment records a controller keeps: scope, outcome, and held units.
const runLoopShipmentAction = (
  action: string,
  options: CliOptions,
  runId: string,
  agentId: string
): boolean => {
  if (action === "record-scope" || action === "refresh-scope") {
    const receipt = recordShipmentScope(
      options.repo,
      runId,
      agentId,
      readJsonFile(requireCliOption(options.receiptPath, "--receipt")),
      action === "refresh-scope",
      lockWaitOption(options)
    );
    writeOutput(receipt, options.json, `${receipt.summary}\n`);
    return true;
  }
  if (action === "record-outcome") {
    const outcome = recordShipmentOutcome(
      options.repo,
      runId,
      agentId,
      readJsonFile(requireCliOption(options.receiptPath, "--receipt")),
      {
        approvalReference: options.approvalReference,
        approvedBy: options.approvedBy,
        controller: controllerIdentityOptions(options),
      },
      lockWaitOption(options)
    );
    writeOutput(outcome, options.json, `${outcome.summary}\n`);
    return true;
  }
  if (action === "hold-unit") {
    runLoopHoldUnit(options, runId, agentId);
    return true;
  }
  return false;
};

const runLoopHoldUnit = (
  options: CliOptions,
  runId: string,
  agentId: string
): void => {
  const result = holdScopedUnit(options.repo, {
    agentId,
    approval: {
      approvalReference: options.approvalReference,
      approvedBy: options.approvedBy,
      observationDigest: options.observationDigest,
    },
    readinessEvidence: options.readinessEvidence,
    reason: requireCliOption(options.reason, "--reason"),
    runId,
    unitId: requireCliOption(options.unitId, "--unit"),
  });
  writeOutput(
    result,
    options.json,
    result.status === "held"
      ? `Held unit ${result.observation.unitId} in ${runId}: its exact source, branch, and claim stay preserved, and finalization reports it as held, never as delivered or target-equivalent.\n${result.summary}\n`
      : `Nothing is held yet. Show the user this exact observation and ask for their approval now; an earlier or conditional instruction is not enough.\n${result.summary}\nAfter the user approves, run:\n${result.approvalCommand}\n`
  );
};

const runLoopDraftOutcome = (options: CliOptions, runId: string): void => {
  const outcome = draftShipmentOutcome(options.repo, runId, {
    ...(options.changelogReceiptPath
      ? {
          releasePaths: releasePathsFromChangelogReceipt(
            readJsonFile(options.changelogReceiptPath)
          ),
        }
      : {}),
  });
  const { summary } = outcome;
  const text = [
    `Drafted the shipment outcome for ${runId} at ${summary.targetRevision}: ${summary.units} scoped unit(s) and ${summary.additionalPaths} additional path(s) (${summary.externalTargetChanges} external-target-change, ${summary.releaseGenerated} release-generated)${summary.deletedPaths.length > 0 ? `, including ${summary.deletedPaths.length} deleted path(s) recorded with a null entry` : ""}.`,
    ...outcome.warnings.map((warning) => `Warning: ${warning}`),
    `Before recording, replace all ${outcome.placeholders} ${OUTCOME_DRAFT_MARKER} placeholder(s) and check each classification and unit disposition; record-outcome refuses the draft until then.`,
    `Then run: ${outcome.recordCommand}`,
  ].join("\n");
  emitDocument(
    options,
    outcome.draft,
    {
      placeholders: outcome.placeholders,
      recordCommand: outcome.recordCommand,
      summary,
      warnings: outcome.warnings,
    },
    `${text}\n`,
    [
      options.changelogReceiptPath,
      loopLeasePath(
        locateRepository(options.repo).repository.commonGitDirectory
      ),
    ]
  );
};

const retireCommand = (
  options: CliOptions,
  runId: string,
  agentId: string
): void => {
  const updated = retireAbsentWorktree(
    options.repo,
    runId,
    agentId,
    options.filePath
      ? (options.worktreePath ?? "")
      : requireCliOption(options.worktreePath, "--worktree"),
    requireCliOption(options.approvedBy, "--approved-by"),
    requireCliOption(options.reason, "--reason"),
    options.filePath
  );
  writeOutput(
    { lease: updated, manifestDigest: loopManifestDigest(updated) },
    options.json,
    `Retired absent worktree(s) ${options.worktreePath ?? options.filePath}; nothing was deleted and no delivery was proven.\nManifest: ${loopManifestDigest(updated)}\n`
  );
};
const runLoopCommand = async (options: CliOptions): Promise<void> => {
  const [action] = options.positional;
  if (!action) {
    throw new SimpleChangesError(
      "loop requires start, status, queue-status, verify, record-scope, refresh-scope, draft-outcome, record-outcome, hold-unit, guard, exec, recover, recover-post-cleanup, close-equivalent, replan-status, replan, archive-recorded, legacy-archive-status, archive-legacy-resume, independent-merge-status, takeover, rebaseline, allow, dispose-worktree, retain-worktree, retire-absent-worktree, adopt-worktree, accept-paused-change, reconcile-remote-branches, emergency, end, finalize, or turn-check",
      EXIT_CODES.usage
    );
  }
  if (runLoopOpeningAction(action, options)) {
    return;
  }
  if (runLoopRecoveryAction(action, options)) {
    return;
  }
  const runId = requireCliOption(options.runId, "--run-id");
  const lease = readLoopLease(options.repo);
  if (!lease || lease.runId !== runId) {
    throw new SimpleChangesError(
      `Active loop does not match ${runId}.`,
      EXIT_CODES.unsafe,
      { guard: "run-mismatch" }
    );
  }
  if (runLoopVerifyAction(action, options, turnEndReminder(lease))) {
    return;
  }
  if (await runLoopEmergencyAction(options, runId)) {
    return;
  }
  const agentId = requireCliOption(options.agentId, "--agent-id");
  if (runLoopShipmentAction(action, options, runId, agentId)) {
    return;
  }
  if (runLoopTakeover(action, options, runId, agentId)) {
    return;
  }
  if (runLoopRebaseline(action, options, runId, agentId)) {
    return;
  }
  if (action === "guard") {
    const verification = guardLoopMutation(options.repo, runId, agentId);
    const turnEnd = turnEndReminder(lease);
    writeOutput(
      { ...verification, turnEnd },
      options.json,
      `Mutation guard passed for ${agentId} in ${lease.runId}.\n${turnEnd}\n`
    );
    return;
  }
  if (action === "exec") {
    await runLoopExec(options, runId, agentId, turnEndReminder(lease));
    return;
  }
  if (action === "allow") {
    const updated = grantLoopOverride(
      options.repo,
      runId,
      agentId,
      requireCliOption(options.worktreePath, "--worktree"),
      requireCliOption(options.statusDigest, "--status-digest"),
      requireCliOption(options.approvedBy, "--approved-by"),
      requireCliOption(options.reason, "--reason")
    );
    writeOutput(
      { lease: updated, manifestDigest: loopManifestDigest(updated) },
      options.json,
      `Recorded an exact override for ${options.worktreePath}.\nManifest: ${loopManifestDigest(updated)}\n`
    );
    return;
  }
  if (action === "dispose-worktree") {
    const updated = authorizeWorktreeRemoval(
      options.repo,
      runId,
      agentId,
      requireCliOption(options.worktreePath, "--worktree"),
      requireCliOption(options.statusDigest, "--status-digest"),
      requireCliOption(options.approvedBy, "--approved-by"),
      requireCliOption(options.reason, "--reason")
    );
    writeOutput(
      { lease: updated, manifestDigest: loopManifestDigest(updated) },
      options.json,
      `Recorded an audited removal disposition for ${options.worktreePath}.\nManifest: ${loopManifestDigest(updated)}\n`
    );
    return;
  }
  if (action === "retire-absent-worktree") {
    retireCommand(options, runId, agentId);
    return;
  }
  if (action === "retain-worktree") {
    const updated = retainExcludedWorktree(
      options.repo,
      runId,
      agentId,
      requireCliOption(options.worktreePath, "--worktree"),
      requireCliOption(options.statusDigest, "--status-digest"),
      requireCliOption(options.approvedBy, "--approved-by"),
      requireCliOption(options.reason, "--reason")
    );
    writeOutput(
      { lease: updated, manifestDigest: loopManifestDigest(updated) },
      options.json,
      `Retained ${options.worktreePath} as an exact unchanged exclusion from this shipment.\nManifest: ${loopManifestDigest(updated)}\n`
    );
    return;
  }
  if (action === "adopt-worktree") {
    const updated = adoptPausedWorktree(
      options.repo,
      runId,
      agentId,
      requireCliOption(options.pauseReceiptId, "--pause-receipt")
    );
    writeOutput(
      { lease: updated, manifestDigest: loopManifestDigest(updated) },
      options.json,
      `Adopted the exact paused worktree into ${runId} as preserved state.\n`
    );
    return;
  }
  if (runLoopFinalizationAction(action, options, runId, agentId)) {
    return;
  }
  throw new SimpleChangesError(
    `Unknown loop action: ${action}`,
    EXIT_CODES.usage
  );
};

// The runtime never delivers: an automatable profile only means a controller
// may use a delivery tool its own host verifiably has for this owner.
const automationSummary = (probe: CoordinationCapabilityProbe): string =>
  probe.adapterSupportsAutomation
    ? "never by this runtime; a controller may deliver requests only through a delivery tool its own host verifiably has for this owner, after checking every probe condition"
    : "manual fallback required";

// The request is constructed here and never sent; the output says so in
// both forms, with the next step for the host or the user.
const runWorktreeRequest = (options: CliOptions): void => {
  const state = readWorktreeCoordination(options.repo);
  const claimId = requireCliOption(options.claimId, "--claim-id");
  const claim = state.claims.find((item) => item.claimId === claimId);
  if (!claim) {
    throw new SimpleChangesError(
      `Unknown worktree claim: ${claimId}`,
      EXIT_CODES.unsafe,
      { guard: "claim-unknown" }
    );
  }
  const { requestAction } = options;
  if (!requestAction) {
    throw new SimpleChangesError(
      "--request-action is required for this command",
      EXIT_CODES.usage
    );
  }
  const capabilityProbe = probeCoordinationAdapter(
    claim.owner.adapter,
    claim.owner.ownerRef
  );
  const request = buildCoordinationRequest(
    requestAction,
    claim,
    requireCliOption(options.runId, "--run-id"),
    readLeaseFromCommonDirectory(
      locateRepository(options.repo).repository.commonGitDirectory
    )
  );
  writeOutput(
    { capabilityProbe, request },
    options.json,
    `Constructed, not sent: ${request.safeMessage}\nNext: ${capabilityProbe.blocker.manualNextAction}\n`
  );
};

const runWorktreeClaim = (options: CliOptions, agentId: string): void => {
  const adapter = requireCliOption(options.adapter, "--adapter");
  // Install under the same coordination lock as release and takeover.
  let commitHookInstalled = false;
  const claim = claimWorktree(
    options.repo,
    agentId,
    requireCliOption(options.worktreePath, "--worktree"),
    adapter,
    options.ownerRef,
    (current) => {
      commitHookInstalled = installClaimCommitHook(current);
    },
    options.positional[0] === "prepare"
      ? {
          branch: requireCliOption(options.branchName, "--branch"),
          head: requireCliOption(options.headRef, "--head"),
          reconcile: options.yes,
        }
      : undefined
  );
  const capabilityProbe = probeCoordinationAdapter(
    claim.owner.adapter,
    claim.owner.ownerRef
  );
  writeOutput(
    { capabilityProbe, claim, commitHookInstalled },
    options.json,
    `Claimed ${claim.path} as ${claim.claimId}.\nAdapter automation: ${automationSummary(capabilityProbe)}.\n`
  );
};

const renderReviewedReplacement = (
  outcome: ReplacementLineageOutcome | null,
  dryRun: boolean
): string => {
  if (!outcome) {
    return "";
  }
  const proof =
    outcome.byteProof.status === "proven"
      ? "its touched files equal the reviewed target byte for byte"
      : "the replacement changed bytes, so the reviewed mapping is the evidence";
  const { archive } = outcome;
  const retention = `${archive.bytes} bytes; it expires ${archive.expiresAt} (${archive.retention.days} day(s) by repository policy), or sooner once the archives together exceed ${archive.retention.maxTotalBytes} bytes`;
  const fallbacks = archive.retentionFallbacks
    .map((fallback) => `\n  note: ${fallback}`)
    .join("");
  if (dryRun) {
    return `Reviewed replacement: would archive ${outcome.path} (${retention}), pin ${outcome.headSha} and every object the checkout names, and remove it (${outcome.uniqueCommits.length} mapped commit(s); ${proof}).${fallbacks}\n`;
  }
  const archived = archive.archiveId
    ? `archived as ${archive.archiveId} at ${archive.path} (${retention}); ${outcome.pinRefs.length} pin(s) under refs/simple-changes/archives/${archive.archiveId}/`
    : "not archived";
  const restore =
    archive.archiveId && outcome.worktreeRemoved
      ? ` Restore it with \`simple-changes worktree restore-archive --archive ${archive.archiveId}\`.`
      : "";
  return `Reviewed replacement: ${outcome.worktreeRemoved ? "removed" : "kept"} ${outcome.path}${outcome.branch ? `, branch ${outcome.branch} ${outcome.branchDeleted ? "deleted" : "kept"}` : ""}; ${archived} (${proof}).${restore}${fallbacks}\n`;
};

const renderArchivePruning = (
  pruning: ArchivePruneResult | null,
  dryRun: boolean
): string => {
  if (!pruning) {
    return "";
  }
  const lines = [
    ...pruning.pruned.map(
      (entry) =>
        `${dryRun ? "Would prune" : "Pruned"} archive ${entry.archiveId} (${entry.cause}, ${entry.bytes} bytes, ${entry.pinRefsDeleted.length} pin(s)).${entry.notes.map((note) => `\n  note: ${note}`).join("")}`
    ),
    ...pruning.keptForAttention.map(
      (entry) =>
        `! Archive ${entry.archiveId} needs attention: ${entry.reason} Restore it with \`${entry.restoreCommand}\`, or prune it by ID.`
    ),
    ...pruning.skipped.map(
      (entry) => `- skipped archive ${entry.archiveId}: ${entry.reason}`
    ),
  ];
  // The cap and window are named whenever an archive exists, so the user
  // sees what the pruning applied.
  if (lines.length > 0 || pruning.totalBytesBefore > 0) {
    lines.push(
      `Archives hold ${pruning.totalBytesAfter} bytes of the ${pruning.appliedRetention.maxTotalBytes}-byte cap; by the current repository policy a new archive expires after ${pruning.appliedRetention.days} day(s), and an existing one keeps the expiry its manifest records.`
    );
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
};

const renderNoteLines = (notes: readonly string[]): string =>
  notes.map((note) => `  note: ${note}\n`).join("");

const renderFinalizeArchivePruning = (
  pruning: LoopFinalizationResult["archivePruning"]
): string =>
  `${renderArchivePruning(pruning?.result ?? null, false)}${renderNoteLines(pruning?.notes ?? [])}`;

const renderArchiveListing = (
  archives: ReturnType<typeof listArchivedWorktrees>
): string => {
  if (archives.length === 0) {
    return "No worktree archives.\n";
  }
  return `${archives
    .map((entry) => {
      if (!entry.manifest) {
        return `${entry.archiveId}: unreadable (${entry.error ?? "no manifest"})`;
      }
      const { manifest } = entry;
      const state = `${
        entry.restoring
          ? `; a restore started ${entry.restoring.startedAt} has not finished`
          : ""
      }${entry.error ? `; ${entry.error}` : ""}`;
      return `${entry.archiveId}: ${manifest.source.path} (${manifest.source.branch ?? "detached"} at ${manifest.source.headSha}), ${manifest.checkout.bytes + manifest.gitDirectory.bytes} bytes, created ${manifest.createdAt}, expires ${manifest.expiresAt}, ${manifest.pinRefs.length} pin(s)${state}`;
    })
    .join("\n")}\n`;
};

// The worktree archive commands: list, restore or extract, and the manual
// prune.
const runWorktreeArchives = (action: string, options: CliOptions): boolean => {
  if (action === "archives") {
    const archives = listArchivedWorktrees(options.repo);
    writeOutput(archives, options.json, renderArchiveListing(archives));
    return true;
  }
  if (action === "restore-archive") {
    const result = restoreArchivedWorktree({
      archiveId: requireCliOption(options.archiveId, "--archive"),
      extractTo: options.extractTo,
      repositoryPath: options.repo,
    });
    writeOutput(
      result,
      options.json,
      result.extracted
        ? `Copied archive ${options.archiveId} into ${result.destination} (${result.bytes} bytes); the archive itself is unchanged.\n`
        : `Restored ${result.path} from archive ${result.archiveId} at ${result.headSha}${result.branch ? ` on branch ${result.branch}${result.branchCreated ? " (recreated)" : ""}` : " (detached)"}. The archive stays until it expires.\n`
    );
    return true;
  }
  if (action === "prune-archives") {
    const result = pruneArchivedWorktrees({
      approvedBy: requireCliOption(options.approvedBy, "--approved-by"),
      archiveId: options.archiveId,
      dryRun: options.dryRun,
      olderThanDays: options.olderThanDays,
      reason: requireCliOption(options.reason, "--reason"),
      repositoryPath: options.repo,
    });
    writeOutput(
      result,
      options.json,
      `${renderArchivePruning(result, options.dryRun) || `${options.dryRun ? "Would prune" : "Pruned"} no archives.\n`}Archives hold ${result.totalBytesAfter} bytes${options.dryRun ? " after this plan" : ""}.\n`
    );
    return true;
  }
  return false;
};

const runWorktreeMaintenance = (
  action: string,
  options: CliOptions
): boolean => {
  if (runWorktreeArchives(action, options)) {
    return true;
  }
  if (action === "refresh-index") {
    const result = refreshWorktreeIndex(options.repo);
    writeOutput(
      result,
      options.json,
      `Refreshed the Git worktree inventory: pruned ${result.prunedPaths.length} stale record(s); ${result.remainingWorktreePaths.length} worktree(s) remain.\n${result.notes.join("\n")}\n`
    );
    return true;
  }
  if (action === "cleanup") {
    const receipt = standaloneWorktreeCleanup({
      agentId: requireCliOption(options.agentId, "--agent-id"),
      approvedBy: requireCliOption(options.approvedBy, "--approved-by"),
      controllerIdentity: controllerIdentityOptions(options),
      lineageReceipt: options.lineageReceiptPath
        ? readJsonFile(options.lineageReceiptPath)
        : undefined,
      maxArchiveBytes: options.maxArchiveBytes,
      reason: requireCliOption(options.reason, "--reason"),
      repositoryPath: options.repo,
      reviewerInstance: options.reviewerInstance,
      targetRef: options.targetRef,
    });
    writeOutput(
      receipt,
      options.json,
      `Standalone cleanup ${receipt.cleanupId} vs ${receipt.targetRef}: removed ${receipt.removed.length} proven worktree(s), pruned ${receipt.prunedPaths.length} stale record(s), released ${(receipt.releasedClaims ?? []).length} orphaned claim(s), preserved ${receipt.preserved.length}.\n${receipt.preserved.map((entry) => `- preserved ${entry.path}: ${entry.reason}`).join("\n")}${receipt.preserved.length > 0 ? "\n" : ""}${renderReviewedReplacement(receipt.reviewedReplacement, false)}${renderArchivePruning(receipt.archivePruning, false)}${receipt.errors.map((error) => `! ${error}\n`).join("")}${renderCleanupNotes(receipt.notes)}`
    );
    return true;
  }
  return false;
};

const runWorktreeStatus = (options: CliOptions): void => {
  const inventory = captureInventory(options.repo);
  const state = readCoordinationDocumentFromCommonDirectory(
    inventory.repository.commonGitDirectory
  );
  const reservations = pendingPreparations(
    inventory.repository.commonGitDirectory
  );
  let readyWork: ReadyWorkStatus[] | { error: string };
  try {
    readyWork = readyWorkStatus(inventory);
  } catch (error) {
    readyWork = { error: (error as Error).message };
  }
  writeOutput(
    { ...state, readyWork, reservations },
    options.json,
    `Worktree claims: ${state.claims.length}\nPause receipts: ${state.receipts.length}\n${renderReadyWork(readyWork)}${reservations.map((r) => `Pending preparation: ${JSON.stringify(r.path)} on ${JSON.stringify(r.branch)} at ${r.head}. Preserve files. Inspect PID ${r.pid} and children before the original session retries a complete checkout with --confirm.\n`).join("")}`
  );
};

const runWorktreeReadyRelease = (
  options: CliOptions,
  agentId: string
): void => {
  const readyReceiptPath = requireCliOption(
    options.readyReceiptPath,
    "--ready-receipt"
  );
  const result = recordReadyWork(
    options.repo,
    agentId,
    requireCliOption(options.claimId, "--claim-id"),
    parseReadyWorkInput(readJsonFile(readyReceiptPath)),
    { leaveUncovered: options.leaveUncovered, ...lockWaitInput(options) }
  );
  writeOutput(
    result,
    options.json,
    `Released ${result.claim.claimId} as ready work ${result.receipt.receiptId} on ${result.receipt.branch} at ${result.receipt.headSha}.\n${renderReadyCoverage(result)}`
  );
};

const renderReadyCoverage = (result: ReadyWorkRecordResult): string => {
  const count = result.coverage.commits.length;
  const commits = `${count} commit${count === 1 ? "" : "s"}`;
  if (result.leftUncovered.length === 0) {
    return `Author coverage: complete (${commits} the target lacks).\n`;
  }
  return `Author coverage: ${result.leftUncovered.length} outstanding of ${commits} left uncovered for their author or the owner; review stays blocked until they are attested or waived:\n${describeOutstanding(result.leftUncovered).join("\n")}\n`;
};

const runWorktreeRelease = (options: CliOptions, agentId: string): void => {
  if (options.readyReceiptPath) {
    runWorktreeReadyRelease(options, agentId);
    return;
  }
  if (options.leaveUncovered.length > 0) {
    throw new SimpleChangesError(
      "--leave-uncovered applies only with --ready-receipt.",
      EXIT_CODES.usage
    );
  }
  const claim = releaseWorktreeClaim(
    options.repo,
    agentId,
    requireCliOption(options.claimId, "--claim-id")
  );
  writeOutput(
    claim,
    options.json,
    `Released ${claim.claimId} without deleting work.\n`
  );
};

// A takeover approval names the checkout's branch, or that it is detached:
// exactly one of `--branch` and `--detached`.
const takeoverBranch = (options: CliOptions): string | null => {
  if (options.detached === (options.branchName !== undefined)) {
    throw new SimpleChangesError(
      "worktree takeover needs exactly one of --branch NAME or --detached, naming the checkout's state the approval covers.",
      EXIT_CODES.usage
    );
  }
  return options.branchName ?? null;
};

// `--head none` names a checkout that has no commit yet.
const takeoverHead = (options: CliOptions): string | null => {
  const head = requireCliOption(options.headRef, "--head");
  return head === "none" ? null : head;
};

const runWorktreeCommand = (options: CliOptions): void => {
  const [action] = options.positional;
  if (!action) {
    throw new SimpleChangesError(
      "worktree requires prepare, status, observe, equivalence, refresh-index, cleanup, archives, restore-archive, prune-archives, request, claim, pause, detach, attach, resume-ready, release, or takeover",
      EXIT_CODES.usage
    );
  }
  if (action === "status") {
    runWorktreeStatus(options);
    return;
  }
  if (action === "observe") {
    const observation = observeWorktreeClaims(options.repo);
    writeOutput(
      observation,
      options.json,
      `Worktree claim observation: ${observation.digest}\nActive claims: ${observation.activeClaimCount}\n`
    );
    return;
  }
  if (action === "request") {
    runWorktreeRequest(options);
    return;
  }
  if (action === "equivalence") {
    const report = auditWorktreeEquivalence({
      targetRef: options.targetRef ?? captureInventory(options.repo).targetRef,
      worktreePath: requireCliOption(options.worktreePath, "--worktree"),
    });
    writeOutput(
      report,
      options.json,
      `Equivalence vs ${report.targetRef}: ${report.equivalence} (${report.commits.length} commits, ${report.paths.length} dirty paths audited).\n${report.disclaimer}\n`
    );
    return;
  }
  if (runWorktreeMaintenance(action, options)) {
    return;
  }
  const agentId = requireCliOption(options.agentId, "--agent-id");
  if (action === "claim" || action === "prepare") {
    runWorktreeClaim(options, agentId);
    return;
  }
  if (action === "pause") {
    const receipt = pauseClaimedWorktree(
      options.repo,
      agentId,
      requireCliOption(options.worktreePath, "--worktree"),
      requireCliOption(options.runId, "--run-id"),
      options.disposition ??
        (() => {
          throw new SimpleChangesError(
            "--disposition is required for this command",
            EXIT_CODES.usage
          );
        })(),
      requireCliOption(options.reason, "--reason")
    );
    writeOutput(
      receipt,
      options.json,
      `Paused exact worktree state as ${receipt.receiptId}.\n`
    );
    return;
  }
  if (action === "detach") {
    const claim = detachClaimedWorktree(
      options.repo,
      agentId,
      requireCliOption(options.worktreePath, "--worktree"),
      requireCliOption(options.pauseReceiptId, "--pause-receipt")
    );
    writeOutput(
      claim,
      options.json,
      `Detached ${claim.path}; branch ${claim.branch} remains at ${claim.headSha}.\n`
    );
    return;
  }
  if (action === "attach") {
    const claim = attachClaimedWorktree(
      options.repo,
      agentId,
      requireCliOption(options.claimId, "--claim-id")
    );
    writeOutput(
      claim,
      options.json,
      `Attached ${claim.path} on ${claim.branch}.\n`
    );
    return;
  }
  if (action === "resume-ready") {
    const result = markWorktreeResumeReady(
      options.repo,
      requireCliOption(options.runId, "--run-id"),
      agentId,
      requireCliOption(options.claimId, "--claim-id")
    );
    writeOutput(
      result,
      options.json,
      `Marked ${result.claimId} resume-ready at ${result.targetRef} ${result.targetSha}.\n`
    );
    return;
  }
  if (action === "release") {
    runWorktreeRelease(options, agentId);
    return;
  }
  if (action === "takeover") {
    const result = takeoverWorktreeClaim({
      action: options.releaseClaim ? "release" : "reassign",
      approvedBy: requireCliOption(options.approvedBy, "--approved-by"),
      claimId: requireCliOption(options.claimId, "--claim-id"),
      expectedBranch: takeoverBranch(options),
      expectedHeadSha: takeoverHead(options),
      expectedStatusDigest: requireCliOption(
        options.statusDigest,
        "--status-digest"
      ),
      newAgentId: agentId,
      reason: requireCliOption(options.reason, "--reason"),
      repositoryPath: options.repo,
    });
    writeOutput(
      result,
      options.json,
      options.releaseClaim
        ? `Released stale claim ${result.receipt.claimId} with audit receipt ${result.receipt.takeoverId}; the worktree itself is untouched.\n`
        : `Reassigned claim ${result.receipt.claimId} to ${agentId} with audit receipt ${result.receipt.takeoverId}; the worktree itself is untouched.\n`
    );
    return;
  }
  throw new SimpleChangesError(
    `Unknown worktree action: ${action}`,
    EXIT_CODES.usage
  );
};

// Controller-facing: it names the outstanding commits and who decides, never
// a command to attest them.
const renderReadyWorkCoverage = (
  coverage: ReadyWorkCoverage | null
): string => {
  if (coverage === null) {
    return "";
  }
  if (coverage.status === "unknown") {
    return `\n  author coverage: unknown (${coverage.detail})`;
  }
  if (coverage.status === "ledger-unreadable") {
    return `\n  author coverage: unknown (the review ledger at ${coverage.ledger.path} is malformed)`;
  }
  if (coverage.status === "covered") {
    return "\n  author coverage: complete";
  }
  return `\n  author coverage: incomplete; ask each commit's author to attest it, or the owner to decide:\n${describeOutstanding(
    coverage.outstanding
  )
    .map((line) => `  ${line}`)
    .join("\n")}`;
};

const renderReadyWork = (
  readyWork: readonly ReadyWorkStatus[] | { error: string }
): string =>
  "error" in readyWork
    ? `Ready-work receipts: unreadable (${readyWork.error})\n`
    : [
        `Ready-work receipts: ${readyWork.length}`,
        ...readyWork.map(
          (item) =>
            `- ${item.receipt.branch} (${item.receipt.owner.agentId}) ${item.freshness}: ${item.receipt.scope}${renderReadyWorkCoverage(item.coverage)}`
        ),
        "",
      ].join("\n");

// Loop start and status only list recorded holds: they must keep working when
// the holds file is unreadable, and the `--for` gates do the full evaluation.
const informationalHolds = (
  repositoryPath: string
): RecordedShipHolds | { error: string } => {
  try {
    return recordedShipHolds(repositoryPath);
  } catch (error) {
    return { error: (error as Error).message };
  }
};

const renderRecordedHolds = (
  holds: RecordedShipHolds | { error: string }
): string => {
  if ("error" in holds) {
    return `Shipment holds: unreadable (${holds.error}); gates fail closed until this is fixed.\n`;
  }
  if (holds.active.length === 0) {
    return "";
  }
  return `${[
    `Shipment holds: ${holds.active.length} recorded here; run loop verify --for <step> before each covered step.`,
    ...holds.active.map(
      (hold) =>
        `- ${hold.holdId}: ${hold.severity} ${hold.scope} by ${hold.owner.agentId}: ${hold.reason}`
    ),
  ].join("\n")}\n`;
};

const REMOTE_HOLD_SUMMARIES: Record<
  ShipHoldReport["remote"]["status"],
  (report: ShipHoldReport) => string
> = {
  "no-remote": () => "no target remote",
  read: (report) =>
    `${report.remote.refCount} published on ${report.remote.name}`,
  skipped: () => "remote not read",
  unavailable: (report) =>
    `unreadable on ${report.remote.name}: ${report.remote.error}`,
};

const renderHoldReport = (report: ShipHoldReport): string => {
  const remote = REMOTE_HOLD_SUMMARIES[report.remote.status](report);
  const lines = [
    report.action
      ? `Shipment holds for ${report.action}: ${report.clear ? "clear" : "blocked"} (${remote})`
      : `Shipment holds: ${report.active.length} active (${remote})`,
    ...report.holds.map(
      (item) =>
        `- ${item.hold.holdId} ${item.status}: ${item.hold.severity} ${item.hold.scope} by ${item.hold.owner.agentId}: ${item.hold.reason}`
    ),
    ...report.nextSteps.map((step) => `  Next: ${step}`),
  ];
  return `${lines.join("\n")}\n`;
};

const holdReadOptions = (options: CliOptions): ShipHoldReadOptions => ({
  localOnly: options.localOnly,
  remote: options.remoteName,
  runId: options.runId,
});

const requiredHoldValue = <T>(value: T | undefined, option: string): T => {
  if (value === undefined) {
    throw new SimpleChangesError(
      `${option} is required for this command`,
      EXIT_CODES.usage
    );
  }
  return value;
};

const runHoldMutation = (
  action: string,
  options: CliOptions,
  agentId: string
): boolean => {
  if (action === "add") {
    const hold = addShipHold(options.repo, {
      adapter: requireCliOption(options.adapter, "--adapter"),
      agentId,
      ownerRef: options.ownerRef,
      reason: requireCliOption(options.reason, "--reason"),
      scope: requiredHoldValue(options.holdScope, "--hold-scope"),
      severity: requiredHoldValue(options.holdSeverity, "--severity"),
      untilMerged: options.untilMerged,
    });
    writeOutput(
      hold,
      options.json,
      `Added ${hold.severity} ${hold.scope} hold ${hold.holdId}. Agents in any harness on this machine see it now; run hold publish to share it through the remote.\n`
    );
    return true;
  }
  if (action === "waive") {
    const waiver = waiveShipHold(options.repo, {
      ...holdReadOptions(options),
      agentId,
      approvedBy: requireCliOption(options.approvedBy, "--approved-by"),
      holdId: requireCliOption(options.holdId, "--hold-id"),
      overrideHalt: options.overrideHalt,
      reason: requireCliOption(options.reason, "--reason"),
      runId: requireCliOption(options.runId, "--run-id"),
    });
    writeOutput(
      waiver,
      options.json,
      `Waived ${waiver.holdId} for ${waiver.runId} with approval from ${waiver.approvedBy}.\n`
    );
    return true;
  }
  if (action === "publish") {
    const hold = publishShipHold(options.repo, {
      agentId,
      holdId: requireCliOption(options.holdId, "--hold-id"),
      remote: options.remoteName,
    });
    const remote = hold.publication?.remote ?? "";
    // Other clones judge --until-merged from their remote-tracking branch, so
    // an unpushed branch can only be cleared there by its owner's release.
    const unpushedBranch =
      hold.untilMerged &&
      runGit(
        options.repo,
        [
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/remotes/${remote}/${hold.untilMerged}`,
        ],
        true
      ).exitCode !== 0
        ? `Note: ${hold.untilMerged} is not on ${remote}, so other clones cannot see it merge; release this hold yourself once it lands.\n`
        : "";
    writeOutput(
      hold,
      options.json,
      `Published ${hold.holdId} as ${hold.publication?.ref} on ${remote}.\n${unpushedBranch}`
    );
    return true;
  }
  return false;
};

const runHoldRelease = (options: CliOptions, agentId: string): void => {
  const result = releaseShipHold(options.repo, {
    agentId,
    approvedBy: options.approvedBy,
    holdId: requireCliOption(options.holdId, "--hold-id"),
    overrideHalt: options.overrideHalt,
    reason: options.reason,
    remote: options.remoteName,
  });
  const { publication } = result.hold;
  const withdrawal =
    result.withdrawal.attempted && publication
      ? `${result.withdrawal.ok ? "Withdrew" : "Could not withdraw"} ${publication.ref} from ${publication.remote}.\n`
      : "";
  writeOutput(
    result,
    options.json,
    `Released ${result.hold.holdId}.\n${withdrawal}`
  );
  if (!result.withdrawal.ok) {
    throw new SimpleChangesError(
      `The hold is released locally, but its published ref is still on the remote: ${result.withdrawal.error} Rerun hold release to retry the withdrawal.`,
      EXIT_CODES.inventory,
      { guard: "hold-withdrawal-failed" }
    );
  }
};

const runHoldCommand = (options: CliOptions): void => {
  const [action] = options.positional;
  if (action === "status" || action === "check") {
    const holdAction =
      action === "check"
        ? requiredHoldValue(options.holdAction, "--for")
        : undefined;
    const report = checkShipHolds(options.repo, {
      ...holdReadOptions(options),
      action: holdAction,
    });
    writeOutput(report, options.json, renderHoldReport(report));
    if (holdAction) {
      assertShipHoldsClear(report);
    }
    return;
  }
  if (!action) {
    throw new SimpleChangesError(
      "hold requires add, status, check, release, waive, or publish",
      EXIT_CODES.usage
    );
  }
  const agentId = requireCliOption(options.agentId, "--agent-id");
  if (action === "release") {
    runHoldRelease(options, agentId);
    return;
  }
  if (!runHoldMutation(action, options, agentId)) {
    throw new SimpleChangesError(
      `Unknown hold action: ${action}`,
      EXIT_CODES.usage
    );
  }
};

const renderPrune = (report: PruneReport): string => {
  const verb = report.dryRun ? "Would remove" : "Removed";
  const lines = [
    `Prune vs ${report.targetRef} at ${report.targetRevision}${report.dryRun ? " (dry run; nothing was changed)" : ""}.`,
    `Plan: ${report.plannedRemovals.length} worktree(s), ${report.plannedPrunePaths.length} stale record(s), ${report.plannedBranchRemovals.length} branch(es).`,
  ];
  for (const candidate of report.plannedRemovals) {
    lines.push(
      `- ${verb} worktree ${candidate.path} (${candidate.containment})`
    );
  }
  for (const path of report.plannedPrunePaths) {
    lines.push(`- ${verb} stale worktree record ${path}`);
  }
  for (const branch of report.plannedBranchRemovals) {
    lines.push(`- ${verb} branch ${branch.branch} (${branch.method})`);
  }
  if (!report.dryRun) {
    lines.push(
      `Applied: removed ${report.removed.length} worktree(s), pruned ${report.prunedPaths.length} stale record(s), deleted ${report.removedBranches.length} branch(es).`
    );
  }
  for (const entry of report.preserved) {
    lines.push(`- preserved ${entry.path}: ${entry.reason}`);
  }
  for (const entry of report.preservedBranches) {
    lines.push(`- preserved branch ${entry.branch}: ${entry.reason}`);
  }
  const lineage = renderReviewedReplacement(
    report.reviewedReplacement,
    report.dryRun
  );
  if (lineage) {
    lines.push(lineage.trimEnd());
  }
  const pruning = renderArchivePruning(report.archivePruning, report.dryRun);
  if (pruning) {
    lines.push(pruning.trimEnd());
  }
  lines.push(...report.notes, ...report.errors.map((error) => `! ${error}`));
  return `${lines.join("\n")}\n`;
};

const runPrune = (options: CliOptions): void => {
  const report = pruneRepository({
    agentId: options.agentId,
    approvedBy: options.approvedBy,
    controllerIdentity: controllerIdentityOptions(options),
    dryRun: options.dryRun,
    lineageReceipt: options.lineageReceiptPath
      ? readJsonFile(options.lineageReceiptPath)
      : undefined,
    maxArchiveBytes: options.maxArchiveBytes,
    reason: options.reason,
    repositoryPath: options.repo,
    reviewerInstance: options.reviewerInstance,
    targetRef: options.targetRef,
  });
  writeOutput(report, options.json, renderPrune(report));
};

/**
 * Writes a built receipt or draft to `--output` and reports `summary`, or,
 * without `--output`, prints the document itself on stdout so it can be
 * redirected, with the summary on stderr in text mode.
 */
/**
 * An existing `--output` must be a regular file that is not one of the
 * inputs under any name: not a symbolic link, and not the same file (device
 * and inode) as an input reached through a hard link or an aliased directory.
 */
/**
 * The Git common directory of the repository the command runs in, where
 * Simple Changes keeps its state, or null outside a repository.
 */
const stateDirectoryFor = (repository: string): string | null => {
  try {
    return realpathSync(
      locateRepository(repository).repository.commonGitDirectory
    );
  } catch {
    return null;
  }
};

const assertOutputIsNotInput = (
  output: string,
  inputs: readonly (string | undefined)[],
  stateDirectory: string | null
): void => {
  const refuseOutput = (why: string): never => {
    throw new SimpleChangesError(
      `--output ${output} ${why}; name a new file.`,
      EXIT_CODES.usage
    );
  };
  if (stateDirectory) {
    let parent: string | null = null;
    try {
      parent = realpathSync(dirname(output));
    } catch {
      parent = null;
    }
    const inside = parent === null ? null : relative(stateDirectory, parent);
    // `..drafts` is a child named with two dots, not a parent.
    if (
      inside !== null &&
      !(inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    ) {
      refuseOutput(
        "is inside the Git common directory, where Simple Changes keeps its state"
      );
    }
  }
  let existing: Stats;
  try {
    existing = lstatSync(output);
  } catch {
    return;
  }
  if (!existing.isFile()) {
    refuseOutput("is not a regular file");
  }
  for (const input of inputs) {
    let source: Stats | null = null;
    try {
      source = input ? statSync(resolve(input)) : null;
    } catch {
      source = null;
    }
    if (source && source.dev === existing.dev && source.ino === existing.ino) {
      refuseOutput("is one of this command's input files");
    }
  }
};

const emitDocument = (
  options: CliOptions,
  document: unknown,
  summary: Record<string, unknown>,
  text: string,
  inputs: readonly (string | undefined)[]
): void => {
  const body = `${JSON.stringify(document, null, 2)}\n`;
  if (!options.outputPath) {
    process.stdout.write(body);
    if (!options.json) {
      process.stderr.write(text);
    }
    return;
  }
  const output = resolve(options.outputPath);
  assertOutputIsNotInput(output, inputs, stateDirectoryFor(options.repo));
  writeFileSync(output, body, "utf8");
  writeOutput(
    { ...summary, output },
    options.json,
    `${text}Wrote ${output}.\n`
  );
};

const renderKeepDecisionSummary = (
  summary: Pick<
    RemoteInventoryBuild["summary"],
    "intentionalKeeps" | "keepScopes" | "staleKeeps"
  >
): string[] => [
  ...(summary.intentionalKeeps ?? []).map(
    (keep) =>
      `Intentionally kept: ${keep.name} at ${keep.headRevision}; approved by ${keep.approvedBy}: ${keep.reason}.`
  ),
  ...renderStaleKeeps(summary.staleKeeps ?? []),
  ...(summary.keepScopes ?? []).map(
    (scope) =>
      `Exact keep scope: ${scope.name} at ${scope.headRevision}, ${scope.scopeDigest} (protected: ${scope.protected}).`
  ),
];

const renderRemoteInventoryBuild = (build: RemoteInventoryBuild): string => {
  const { receipt, summary } = build;
  const lines = [
    `Built the ${build.phase} remote inventory for ${receipt.provider} ${receipt.project} ${receipt.targetBranch} at ${summary.targetRevision}: ${summary.branches} branch(es), ${summary.proposals} accounted proposal(s).`,
    ...(summary.branchlessProposals.length > 0
      ? [
          "Open merge requests whose source branch no inventory lists (GitLab confirmed each branch gone; reported as pending):",
          ...summary.branchlessProposals.map(
            (item) =>
              `  !${item.objectId} from ${item.sourceBranch}, head ${item.headRevision ?? "none recorded"}`
          ),
        ]
      : []),
  ];
  if (build.phase === "final") {
    for (const [label, names] of [
      ["Deleted during the run", summary.deletedBranches],
      ["Moved and preserved", summary.movedBranches],
      ["Arrived and preserved", summary.arrivedBranches],
    ] as const) {
      if (names.length > 0) {
        lines.push(`${label}: ${names.join(", ")}`);
      }
    }
    lines.push(...renderKeepDecisionSummary(summary));
    if (summary.deletionProposals.length > 0) {
      lines.push(
        "Proposed deletions (for each: run `loop guard`, delete exactly that branch at that head, run `loop verify`; then fetch and build the final inventory again):",
        ...summary.deletionProposals.map(
          (proposal) =>
            `  ${proposal.name} at ${proposal.headRevision}: ${
              proposal.basis === "decision"
                ? `approved by the decisions file (${proposal.proof})`
                : `merged proposal ${proposal.proposalObjectId} at this exact head`
            }`
        )
      );
    }
    if (summary.externallyDeletedBranches.length > 0) {
      lines.push(
        "Deleted outside this run (recorded without claiming delivery or obsolescence; `loop reconcile-remote-branches` pins each last head that is present locally, and `loop finalize` reports each one as needing attention):",
        ...summary.externallyDeletedBranches.map(
          (branch) => `  ${branch.name}, last head ${branch.lastHeadRevision}`
        )
      );
    }
    if (summary.deletedWithOpenProposal.length > 0) {
      lines.push(
        "Deleted while an open merge request needs it (recorded without claiming delivery or obsolescence, pinned where this clone has the head, and reported as pending):",
        ...summary.deletedWithOpenProposal.map(
          (branch) =>
            `  ${branch.name}, last head ${branch.lastHeadRevision}: ${branch.openProposals.map((item) => `!${item.objectId} ${item.relation === "source" ? "from" : "into"} it`).join(", ")}`
        )
      );
    }
    if (summary.heldBranches.length > 0) {
      lines.push(
        "Merged-proposal heads kept and not proposed:",
        ...summary.heldBranches.map(
          (held) =>
            `  ${held.name} at ${held.headRevision}: ${held.reasons.join("; ")}`
        )
      );
    }
  }
  return `${lines.join("\n")}\n`;
};

const runRemoteInventoryCommand = (options: CliOptions): void => {
  if (options.positional[0] !== "build" || options.positional.length !== 1) {
    throw new SimpleChangesError(
      "remote-inventory requires build",
      EXIT_CODES.usage
    );
  }
  const pagesPath = requireCliOption(options.pagesPath, "--pages");
  if (options.decisionsPath && !options.openingRemoteInventoryPath) {
    throw new SimpleChangesError(
      "--decisions applies only with --opening-remote-inventory, to a final inventory.",
      EXIT_CODES.usage
    );
  }
  const build = buildRemoteInventory(readJsonFile(pagesPath), {
    ...(options.openingRemoteInventoryPath
      ? {
          opening: readJsonFile(options.openingRemoteInventoryPath),
          // Live worktrees and claims keep a branch; read only locally.
          resolveHolds: (targetBranch: string, targetRevision: string) => {
            const inventory = captureInventory(options.repo, {
              skipWorktreeStatus: true,
            });
            return remoteBranchHolds({
              claims: readCoordinationDocumentFromCommonDirectory(
                inventory.repository.commonGitDirectory
              ).claims,
              inventory,
              targetBranch,
              targetRevision,
            });
          },
        }
      : {}),
    ...(options.decisionsPath
      ? { decisions: readJsonFile(options.decisionsPath) }
      : {}),
  });
  emitDocument(
    options,
    build.receipt,
    { phase: build.phase, summary: build.summary },
    renderRemoteInventoryBuild(build),
    [pagesPath, options.openingRemoteInventoryPath, options.decisionsPath]
  );
};

const runPrepareAgent = (options: CliOptions): void => {
  // An unsafe work root is refused before any worktree is prepared.
  const workRepository = locateWorkDirectoryRepository(options.repo);
  repositoryWorkDirectory(workRepository);
  // Bound under preparation's own state lock, for a new or a reused
  // preparation, so a concurrent `workdir` request for the same agent ID
  // cannot bind a second directory, and a run that closes meanwhile is
  // never bound to. The author may run in another session; its first use
  // claims the binding.
  let workDir: string | null = null;
  const prepared = prepareAgentWorktree(
    options.repo,
    requireCliOption(options.runId, "--run-id"),
    requireCliOption(options.agentId, "--agent-id"),
    requireCliOption(options.purpose, "--purpose"),
    (agent) => {
      workDir = bindRunWorkDirectory(
        workRepository,
        agent.runId,
        agent.agentId,
        null,
        null
      );
    },
    options.unitId
  );
  // Commit attestation is a required step of every author's workflow: the
  // review ledger cannot reconstruct who wrote a commit after the fact.
  const shellWord = (value: string): string =>
    PLAIN_SHELL_WORD_PATTERN.test(value)
      ? value
      : `'${value.replaceAll("'", "'\\''")}'`;
  const afterEveryCommit = `simple-changes author attest --commit <sha> --agent-id ${shellWord(prepared.agentId)} --repo ${shellWord(prepared.path)} --json`;
  const commitAndAttestCommand = `simple-changes author commit --agent-id ${shellWord(prepared.agentId)} --repo ${shellWord(prepared.path)} --agent <reported-model-id> -- <message>`;
  writeOutput(
    {
      ...prepared,
      afterEveryCommit,
      commitAndAttest: commitAndAttestCommand,
      workDir,
    },
    options.json,
    `${prepared.created ? "Created" : "Reused"} ${prepared.path}\nBranch: ${prepared.branch}\nRun: ${prepared.runId}\n${
      prepared.changelogAuthor
        ? `Changelog author for unit ${prepared.changelogAuthor.unitId}: change only ${prepared.changelogAuthor.releaseSurfaces.join(", ")}.\n`
        : ""
    }Work directory: ${workDir}\nPreferred for new staged commits: ${commitAndAttestCommand}\nRequired after a raw commit: ${afterEveryCommit}\n`
  );
};

type RunWorkDirectoryUse =
  | { action: "bind" }
  | { action: "unbound" }
  | { action: "use"; path: string };

// What the run's `workdir` does for this agent in this session: use the
// directory bound to it, bind one (claiming an unclaimed binding, rebinding
// the controller's, or creating one for the controller, an author, or any
// other agent of the run, such as a reviewer or check runner, so a clean
// close removes it), or hand out an unbound directory, so another session
// that reuses an agent ID never shares, or has removed, the run's files.
const runWorkDirectoryUse = (
  repository: WorkDirectoryRepository,
  lease: LoopLease,
  agentId: string,
  session: string | null
): RunWorkDirectoryUse => {
  // The Windows preservation-only path cannot publish an unidentified
  // session binding. Report its new private scratch as unbound, including
  // an unidentified non-controller during an active run.
  if (process.platform === "win32" && session === null) {
    return { action: "unbound" };
  }
  // Another known session reusing the controller's agent ID never binds,
  // claims, or uses the run's directory, even one the controller has not
  // bound or claimed yet: the controller would later rebind that same path,
  // and finalize would delete the other session's files with the run's.
  if (
    lease.ownerAgentId === agentId &&
    !sameSession(
      workSessionOf(readControllerBinding(lease)?.session ?? null),
      session
    )
  ) {
    return { action: "unbound" };
  }
  const controller = lease.ownerAgentId === agentId;
  const binding = runWorkDirectoryBinding(repository, lease.runId, agentId);
  if (binding && sameSession(binding.session, session)) {
    // The first known session to use an unclaimed binding claims it, so a
    // later session gets its own directory instead of sharing this one.
    return binding.session === null && session !== null
      ? { action: "bind" }
      : { action: "use", path: binding.path };
  }
  return controller || !binding ? { action: "bind" } : { action: "unbound" };
};

// How long `workdir` waits for another holder of the loop state lock, such
// as a controller's `loop exec`, before reporting it busy, and how often it
// checks. Tests shorten the wait.
const WORK_DIRECTORY_LOCK_WAIT_MS = 30_000;
const WORK_DIRECTORY_LOCK_POLL_MS = 250;

const workDirectoryLockWaitMs = (): number => {
  const override =
    process.env.NODE_ENV === "test"
      ? Number(process.env.SIMPLE_CHANGES_TEST_WORKDIR_LOCK_WAIT_MS)
      : Number.NaN;
  return Number.isInteger(override) && override >= 0
    ? override
    : WORK_DIRECTORY_LOCK_WAIT_MS;
};

// The directory an agent should use, per `runWorkDirectoryUse` inside a run
// and a new one of its own otherwise. A directory the session already holds
// is returned without a lock. Binding and claiming are decided again under
// the loop state lock, where loop start, prepare-agent, and finalize change
// bindings too: two first requests for one agent ID never each bind a
// directory and lose one, and none binds to a run that closed in the
// meantime. A busy lock is waited out for a bounded time, so an author's
// first claim outlasts a controller's short `loop exec`.
const workDirectoryFor = async (
  repository: WorkDirectoryRepository,
  lease: LoopLease | null,
  agentId: string
): Promise<{ bound: boolean; path: string }> => {
  if (lease) {
    // Only a run's bindings follow a session.
    const session = workDirectorySession();
    const use = runWorkDirectoryUse(repository, lease, agentId, session);
    if (use.action === "use") {
      return { bound: true, path: use.path };
    }
    if (use.action === "bind") {
      const waitMs = workDirectoryLockWaitMs();
      const path = await withLoopStateLockWaiting(
        repository.commonGitDirectory,
        "workdir",
        () => {
          const current = readLeaseFromCommonDirectory(
            repository.commonGitDirectory
          );
          if (current?.runId !== lease.runId) {
            return null;
          }
          const locked = runWorkDirectoryUse(
            repository,
            current,
            agentId,
            session
          );
          if (locked.action === "use") {
            return locked.path;
          }
          return locked.action === "bind"
            ? bindRunWorkDirectory(
                repository,
                current.runId,
                agentId,
                session,
                null
              )
            : null;
        },
        {
          intervalMs: WORK_DIRECTORY_LOCK_POLL_MS,
          onWait: () => {
            process.stderr.write(
              `Active-loop state is busy; waiting up to ${waitMs / 1000}s to bind this work directory.\n`
            );
          },
          waitMs,
        }
      );
      if (path !== null) {
        return { bound: true, path };
      }
    }
  }
  return { bound: false, path: createWorkDirectory(repository, agentId) };
};

// Plain output is the bare path, so `WORK_DIR=$(simple-changes workdir ...)`
// works before a loop exists, as a GitLab opening inventory needs.
const runWorkDirectory = async (options: CliOptions): Promise<void> => {
  const [action, target] = options.positional;
  const repository = locateWorkDirectoryRepository(options.repo);
  if (action === "remove") {
    const path = requireCliOption(target, "the work directory path");
    // Under the state lock, so no run can bind it between check and removal.
    const removed = withLoopStateLock(
      repository.commonGitDirectory,
      "workdir remove",
      () =>
        removeWorkDirectory(
          repository,
          path,
          readLoopLease(options.repo)?.runId ?? null
        )
    );
    writeOutput(
      { removed: true, workDir: removed },
      options.json,
      `Removed ${removed}\n`
    );
    return;
  }
  if (action !== undefined) {
    throw new SimpleChangesError(
      "workdir takes no action, or remove PATH",
      EXIT_CODES.usage
    );
  }
  const agentId = requireCliOption(options.agentId, "--agent-id");
  const { bound, path } = await workDirectoryFor(
    repository,
    readLoopLease(options.repo),
    agentId
  );
  writeOutput({ agentId, bound, workDir: path }, options.json, `${path}\n`);
};

// Rewrites one stale rule block in place; `refreshInstructionRule` locates
// and classifies the target under the loop state lock.
const runInstructionRule = (
  options: CliOptions,
  rule: InstructionRule
): void => {
  const command = RULE_REFRESH_COMMANDS[rule];
  const name =
    rule === "review-loop" ? "review-loop rule" : "scratch-file rule";
  if (options.positional[0] !== "refresh") {
    throw new SimpleChangesError(
      `${command} takes the action refresh`,
      EXIT_CODES.usage
    );
  }
  const result = refreshInstructionRule(
    locateWorkDirectoryRepository(options.repo),
    requireCliOption(options.instructionFile, "--instruction-file"),
    rule
  );
  writeOutput(
    result,
    options.json,
    result.written
      ? `Rewrote the ${name} in ${result.path}\n`
      : `The ${name} in ${result.path} is current\n`
  );
};

const runReleaseNotes = (options: CliOptions): number => {
  if (options.check) {
    if (options.releaseVersion) {
      throw new SimpleChangesError(
        "--check and --version cannot be combined",
        EXIT_CODES.usage
      );
    }
    if (!options.repoProvided) {
      throw new SimpleChangesError(
        "--check requires an explicit --repo PATH",
        EXIT_CODES.usage
      );
    }
    const report = validateSchema<ReleaseConsistencyReport>(
      "release-consistency",
      checkReleaseConsistency(options.repo)
    );
    writeOutput(report, options.json, renderReleaseConsistency(report));
    return report.valid ? EXIT_CODES.success : EXIT_CODES.validation;
  }
  const releaseRoot = options.repoProvided ? options.repo : PACKAGE_ROOT;
  const changelogPath = resolve(releaseRoot, "CHANGELOG.md");
  const changelog = readFileSync(changelogPath, "utf8");
  // The packaged notes cover recent guidance versions only; an older
  // published release gets a pointer to the canonical changelog instead.
  const pointer =
    !options.repoProvided && options.releaseVersion
      ? releaseNotesPointer(changelog, options.releaseVersion)
      : null;
  if (pointer) {
    writeOutput(
      validateSchema<ReleaseNotesPointer>("release-notes-pointer", pointer),
      options.json,
      renderReleaseNotesPointer(pointer)
    );
    return EXIT_CODES.outsideWindow;
  }
  const notes = validateSchema<ReleaseNotes>(
    "release-notes",
    extractReleaseNotes(changelog, changelogPath, options.releaseVersion)
  );
  writeOutput(notes, options.json, notes.markdown);
  return EXIT_CODES.success;
};

const renderStopHookStatus = (status: StopHookStatus): string => {
  if (status.written) {
    return `Installed the Simple Changes turn-end guard for ${status.harness} in ${status.path}. New sessions pick it up${status.harness === "codex" ? "; Codex may ask you to trust the hook the first time it runs" : ""}.\n`;
  }
  if (status.current) {
    return `The Simple Changes turn-end guard is installed for ${status.harness} in ${status.path}.\n`;
  }
  if (status.installed) {
    return `An older Simple Changes turn-end guard is installed for ${status.harness} in ${status.path}. With the user's agreement, rerun with --write to update it to:\n  ${status.command}\n`;
  }
  return `The Simple Changes turn-end guard is not installed for ${status.harness}. With the user's agreement, run \`simple-changes harness stop-hook --harness ${status.harness} --write\` to add this Stop hook to ${status.path}:\n  ${status.command}\n`;
};

const NOT_INSTALLABLE_HERE =
  "This Simple Changes copy lives in a linked worktree with no matching primary-checkout copy that supports the turn check, so a user-level hook pointing here would break when the worktree is removed. Install the turn-end guard from the globally installed Simple Changes instead.";

const NOT_INSTALLABLE_FROM_FORK =
  "This Simple Changes copy is a repository fork, and no globally installed Simple Changes at least as new supports the turn check, so a user-level hook here would run this one repository's runtime in every session. Install or update the global Simple Changes, then install the turn-end guard from it.";

const notInstallableHere = (): string =>
  isForkRuntime(SCRIPT_FILE) ? NOT_INSTALLABLE_FROM_FORK : NOT_INSTALLABLE_HERE;

const resolveHarness = (options: CliOptions): TurnGuardHarness => {
  if (options.harness) {
    return options.harness;
  }
  const resolution = resolveHarnessSession(process.env, null);
  if (!resolution.session) {
    throw new SimpleChangesError(
      resolution.status === "ambiguous"
        ? `Sessions of ${resolution.present.join(" and ")} are both visible, so the running harness is unclear; pass --harness claude-code or --harness codex.`
        : "No harness session detected; pass --harness claude-code or --harness codex.",
      EXIT_CODES.usage
    );
  }
  return resolution.session.harness;
};

const shellWord = (value: string): string =>
  PLAIN_SHELL_WORD_PATTERN.test(value)
    ? value
    : `'${value.replaceAll("'", "'\\''")}'`;

const runHarnessCommand = (options: CliOptions): void => {
  if (options.positional[0] !== "stop-hook") {
    throw new SimpleChangesError(
      "harness requires stop-hook",
      EXIT_CODES.usage
    );
  }
  const script = hookInstallScript(SCRIPT_FILE, VERSION);
  if (!script && options.write) {
    throw new SimpleChangesError(notInstallableHere(), EXIT_CODES.unsafe, {
      guard: "hook-target-unsafe",
    });
  }
  const status = stopHookStatus(
    resolveHarness(options),
    script ?? SCRIPT_FILE,
    VERSION,
    options.write
  );
  writeOutput(
    { ...status, installable: script !== null },
    options.json,
    script || status.current
      ? renderStopHookStatus(status)
      : `${notInstallableHere()}\n`
  );
};

// The metadata writers that take the loop lock and accept --wait-lock.
// `worktree release` takes it only with --ready-receipt.
const LOCK_WAIT_COMMANDS = new Set([
  "author attest",
  "author commit",
  "loop record-outcome",
  "loop record-scope",
  "loop refresh-scope",
  "proposal record-authors",
  "proposal record-decision",
  "proposal record-review",
  "proposal waive-coverage",
  "worktree release",
]);

// Refused before anything runs, so a flag never silently does nothing.
const assertLockWaitApplies = (command: string, options: CliOptions): void => {
  if (options.waitLockTimeoutMs !== undefined && !options.waitLock) {
    throw new SimpleChangesError(
      "--timeout-ms applies only with --wait-lock.",
      EXIT_CODES.usage
    );
  }
  if (!options.waitLock) {
    return;
  }
  const name = `${command} ${options.positional[0] ?? ""}`;
  if (
    !LOCK_WAIT_COMMANDS.has(name) ||
    (name === "worktree release" && !options.readyReceiptPath)
  ) {
    throw new SimpleChangesError(
      `--wait-lock applies only to ${[...LOCK_WAIT_COMMANDS].sort().join(", ")} (with --ready-receipt).`,
      EXIT_CODES.usage
    );
  }
};

// `--communication` saves a style through `setup` and nothing else reads it,
// so any other command given it would silently do nothing with it.
const assertCommunicationApplies = (
  command: string,
  options: CliOptions
): void => {
  if (options.communication !== undefined && command !== "setup") {
    throw new SimpleChangesError(
      "--communication applies only to setup: setup --communication <style> --scope repository|personal --confirm.",
      EXIT_CODES.usage
    );
  }
};

// --wait-lock: wait for a busy loop lock for the bound instead of failing.
const lockWaitOption = (options: CliOptions): LoopLockWait | undefined =>
  options.waitLock
    ? { timeoutMs: options.waitLockTimeoutMs ?? LOOP_LOCK_WAIT_DEFAULT_MS }
    : undefined;

const lockWaitInput = (options: CliOptions): { lockWait?: LoopLockWait } => {
  const lockWait = lockWaitOption(options);
  return lockWait ? { lockWait } : {};
};

// Commands that record, bind, or check the executing session. With sessions
// of two harnesses in the environment, they ask which is theirs before they
// take a lock or touch a directory or file, even an owner command on a claim
// that turns out to be unbound. The library checks again for direct callers.
// `workdir` asks only inside a run, before any lock or write, since outside
// one it needs no session.
const SESSION_COMMANDS = new Set([
  "author attest",
  "author commit",
  "loop start",
  "loop takeover",
  "loop turn-check",
  "proposal record-authors",
  "worktree attach",
  "worktree claim",
  "worktree prepare",
  "worktree detach",
  "worktree pause",
  "worktree release",
  "worktree takeover",
]);

const checksSession = (command: string, options: CliOptions): boolean => {
  const name = `${command} ${options.positional[0] ?? ""}`.trim();
  if (name === "loop turn-check") {
    // The Stop hook names its ending session itself and must never fail.
    return !options.hook;
  }
  // A proceeding handoff releases the author's own claim.
  if (command === "initialize") {
    return options.mode === "handoff" && options.agentId !== undefined;
  }
  return SESSION_COMMANDS.has(name);
};

// The identity preflight every command runs before dispatch. A receipt is
// checked against the environment and against every argument that states an
// identity, whether or not the command uses it, so a disputed receipt stops
// any command before it acts. The harness it returns is the one this
// command runs in: the receipt's, or else `--harness`. `harness stop-hook
// --harness <id>` names the harness to install for instead, so that command
// names none and its `--harness` is not compared.
const invocationHarnessFor = (
  command: string,
  options: CliOptions
): string | null => {
  const named = command === "harness" ? null : (options.harness ?? null);
  const receipt = options.identityReceipt;
  if (receipt) {
    receiptSession(receipt, process.env, {
      agent: options.agentName ?? null,
      harness: named,
      instance: options.instanceId ?? null,
      session: options.sessionId ?? null,
    });
  }
  if (command === "harness") {
    return null;
  }
  const harness = receipt?.harness ?? named;
  if (checksSession(command, options)) {
    requireHarnessSession(
      `${command} ${options.positional[0] ?? ""}`.trim(),
      process.env,
      harness
    );
  }
  return harness;
};

/**
 * Records a refusal the handler has already reported in the repository's
 * local refusal log (`lib/refusal-log.ts`), when the command may write or is
 * a guard check (`lib/refusal-commands.ts`) and the policy leaves the log
 * on. The command is named from the parser's own options, which it gives
 * even for a line whose arguments it refused, so the log and the parser
 * never read a line apart. An optional human hint follows a logged refusal.
 * Neither logging nor diagnostics can change the exit code or JSON.
 */
const logRefusal = async (
  command: string,
  line: ParsedCommandLine,
  refusal: RefusalMetadata
): Promise<void> => {
  try {
    const { options } = line;
    const named = refusalCommandLine(command, options);
    if (!named.logged) {
      return;
    }
    const now = new Date();
    const outcome = recordRefusal({
      command: named.name,
      now,
      // A line whose arguments were refused records no paths.
      paths:
        line.refusal === null
          ? [
              options.worktreePath,
              options.filePath,
              options.skillDirectory,
              ...options.evidencePaths,
            ].filter((path) => path !== undefined)
          : [],
      refusal,
      repository: options.repo,
      runId: options.runId ?? null,
      version: VERSION,
    });
    if (
      outcome === "recorded" &&
      !options.json &&
      process.env.SIMPLE_CHANGES_FRICTION === "1" &&
      (refusal.guard === "state-lock-wait-ended" ||
        refusal.guard === "policy-verify-failed")
    ) {
      const { frictionHint } = await import("./lib/friction.ts");
      const hint = frictionHint(options.repo, refusal.guard, now);
      if (hint) {
        process.stderr.write(hint);
      }
    }
  } catch {
    // The refusal is already reported; a log it could not reach changes nothing.
  }
};

const dispatchCommand = async (
  command: string,
  options: CliOptions
): Promise<CommandResult> => {
  switch (command) {
    case "setup-recovery": {
      const recovery = recoverSetup(
        resolvePersonalPolicyPath(),
        options.attemptId
      );
      writeOutput(
        recovery,
        options.json,
        `${recovery.summary}\n${recovery.path}\n`
      );
      return EXIT_CODES.success;
    }
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      return EXIT_CODES.success;
    case "version":
    case "--version":
    case "-v":
      process.stdout.write(`${VERSION}\n`);
      return EXIT_CODES.success;
    case "fork": {
      if (
        options.positional.length !== 1 ||
        options.positional[0] !== "create"
      ) {
        throw new SimpleChangesError("fork requires create", EXIT_CODES.usage);
      }
      const result = createFork({
        deltas: requireCliOption(options.forkDeltas, "--deltas"),
        destination: options.forkDestination,
        name: requireCliOption(options.forkName, "--name"),
        repositoryPath: options.repo,
        sourcePath: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
        upstreamPath: options.forkUpstream,
      });
      writeOutput(
        result,
        options.json,
        `Created ${result.name} at ${result.destination}\nUpstream: ${result.upstreamCommit}\nDescription: ${result.description}\nCustomize SKILL.md, keeping a description that names this fork in place of the global simple-changes skill, run the fork's own skill check, then verify and commit the fork in its repository.\n`
      );
      return EXIT_CODES.success;
    }
    case "doctor": {
      const report = withReadOnlyGit(() => localDoctor(options.repo));
      writeOutput(report, options.json, renderDoctor(report));
      return EXIT_CODES.success;
    }
    case "inventory":
      runInventory(options);
      return EXIT_CODES.success;
    case "status":
      withReadOnlyGit(() => runStatus(options));
      return EXIT_CODES.success;
    case "initialize":
      await runInitialize(options);
      return EXIT_CODES.success;
    case "setup":
      await runSetup(options);
      return EXIT_CODES.success;
    case "acknowledge-update":
      await runAcknowledgeUpdate(options);
      return EXIT_CODES.success;
    case "migration":
      if (options.positional[0] === "apply") {
        runMigrationApplyCommand(options);
      } else {
        runMigrationCommand(options);
      }
      return EXIT_CODES.success;
    case "permissions":
      runPermissionCommand(options);
      return EXIT_CODES.success;
    case "preview":
      return runPreview(options);
    case "report":
      await runReport(options);
      return EXIT_CODES.success;
    case "loop":
      await (options.positional[0] === "turn-check"
        ? runLoopTurnCheck(options)
        : runLoopCommand(options));
      return EXIT_CODES.success;
    case "branch": {
      if (options.positional[0] !== "audit") {
        throw new SimpleChangesError("branch requires audit", EXIT_CODES.usage);
      }
      const report = auditBranchReplacements({
        headRef: requireCliOption(options.headRef, "--head"),
        repositoryRoot: options.repo,
        targetRef: requireCliOption(options.targetRef, "--target"),
      });
      writeOutput(report, options.json, `${JSON.stringify(report, null, 2)}\n`);
      return EXIT_CODES.success;
    }
    case "worktree":
      runWorktreeCommand(options);
      return EXIT_CODES.success;
    case "hold":
      runHoldCommand(options);
      return EXIT_CODES.success;
    case "harness":
      runHarnessCommand(options);
      return EXIT_CODES.success;
    case "prune":
      runPrune(options);
      return EXIT_CODES.success;
    case "remote-inventory":
      runRemoteInventoryCommand(options);
      return EXIT_CODES.success;
    case "prepare-agent":
      runPrepareAgent(options);
      return EXIT_CODES.success;
    case "workdir":
      await runWorkDirectory(options);
      return EXIT_CODES.success;
    case "scratch-file-rule":
      runInstructionRule(options, "scratch-files");
      return EXIT_CODES.success;
    case "review-loop-rule":
      runInstructionRule(options, "review-loop");
      return EXIT_CODES.success;
    case "author":
      return runAuthorCommand(options);
    case "reviewer":
      return runReviewerCommand(options);
    case "release-notes":
      return runReleaseNotes(options);
    case "negotiate-changelog":
      runChangelogNegotiation(options);
      return EXIT_CODES.success;
    case "validate-changelog-transaction":
      runChangelogTransactionValidation(options);
      return EXIT_CODES.success;
    case "validate-changelog-release-set":
      runChangelogReleaseSetValidation(options);
      return EXIT_CODES.success;
    case "release-gate":
      runReleaseGate(options);
      return EXIT_CODES.success;
    case "paired-mobile":
      withReadOnlyGit(() => {
        const plan = pairedMobileDecision(
          options.repo,
          readJsonFile(
            requireCliOption(
              options.changelogReceiptPath,
              "--changelog-receipt"
            )
          ),
          options.providerReceiptPath
            ? readJsonFile(options.providerReceiptPath)
            : undefined
        );
        writeOutput(
          plan,
          options.json,
          `Mobile ${plan.release.version}: ${plan.action} (pair ${plan.release.releaseId}). Web independent; no store action taken.\n`
        );
      });
      return EXIT_CODES.success;
    case "release-delivery":
      runReleaseDelivery(options);
      return EXIT_CODES.success;
    case "release-tag":
      return runReleaseTagCommand(options);
    case "release-install":
      return runReleaseInstallCommand(options);
    case "proposal-signatures":
      runProposalSignatures(options);
      return EXIT_CODES.success;
    case "proposal":
      return runProposalCommand(options);
    case "skill":
      return runSkillCommand(options);
    case "validate":
      runValidation(options);
      return EXIT_CODES.success;
    case "verify-markdown":
      runMarkdownAudit(options);
      return EXIT_CODES.success;
    default:
      throw new SimpleChangesError(
        `Unknown command: ${command}. Run 'simple-changes help' for usage.`,
        EXIT_CODES.usage
      );
  }
};

const executeCommand = async (
  command: string,
  options: CliOptions
): Promise<CommandResult> => {
  if (options.help) {
    process.stdout.write(HELP);
    return EXIT_CODES.success;
  }
  if (options.declaredGrok) {
    const conflict =
      options.harness ||
      options.identityReceipt ||
      resolveHarnessSession(process.env, null).status !== "none";
    if (command === "harness") {
      throw new SimpleChangesError(
        "--harness must be claude-code or codex",
        EXIT_CODES.usage
      );
    }
    throw new SimpleChangesError(
      conflict
        ? "The declared Grok harness disagrees with the executing harness."
        : "Unverified Grok author. Use the authenticated native commit adapter. No claim, commit or attestation was made.",
      EXIT_CODES.usage
    );
  }
  assertLockWaitApplies(command, options);
  assertCommunicationApplies(command, options);
  const restore = selectInvocationHarness(
    invocationHarnessFor(command, options)
  );
  try {
    return await dispatchCommand(command, options);
  } finally {
    restore();
  }
};

// Reject an invalid diagnostic before reading other option inputs or giving
// the refusal log a command to record. Values and words after -- are data.
const validateWorktreePreflight = (command: string, args: string[]): void => {
  const flag = "--worktree-preflight";
  if (!args.includes(flag)) {
    return;
  }
  const allowed = new Set([flag, "status", "--json", "--repo", "--help", "-h"]);
  let requested = false;
  let valid = command === "loop";
  const words = args.values();
  for (const word of words) {
    if (word === "--") {
      valid = false;
      break;
    }
    requested ||= word === flag;
    if (!allowed.delete(word)) {
      valid = false;
    }
    if (VALUED_OPTIONS.has(word)) {
      const { value } = words.next();
      if (!value || value.startsWith("--")) {
        valid = false;
      }
    }
  }
  if (requested && (!valid || allowed.has("status"))) {
    throw new SimpleChangesError(
      "--worktree-preflight applies only to loop status [--json] [--repo PATH].",
      EXIT_CODES.usage
    );
  }
};

const validatePresetOptions = (
  command: string,
  options: CliOptions,
  args: string[]
): void => {
  if (!(options.quickStart || options.fullSelfDrive || options.disablePreset)) {
    return;
  }
  if (
    command !== "setup" ||
    (options.disablePreset && !options.fullSelfDrive) ||
    (options.quickStart && options.fullSelfDrive)
  ) {
    throw new SimpleChangesError(
      "Use setup --quick-start or setup --full-self-drive [--disable] only.",
      EXIT_CODES.usage
    );
  }
  const allowed = new Set([
    "--quick-start",
    "--full-self-drive",
    "--disable",
    "--scope",
    "--repo",
    "--agent-id",
    "--json",
    "--confirm",
    "--yes",
    "--help",
    "-h",
  ]);
  if (
    options.positional.length ||
    args.some((arg) => arg.startsWith("--") && !allowed.has(arg))
  ) {
    throw new SimpleChangesError(
      "Preset setup is a standalone transaction. Use ordinary setup for custom choices.",
      EXIT_CODES.usage
    );
  }
};

export const diskSpaceAdvice = (message: string): string =>
  NO_SPACE.test(message)
    ? `${message} Run simple-changes doctor --repo PATH for the affected repository to inspect its volume capacity and Git objects (or git count-objects -vH). If cloning a new repository failed, inspect the destination's free space and file slots separately. Nothing is automatically deleted.`
    : message;

// An adapter can declare a restriction, never a grant. No TTY, session
// string or environment value is treated as proof that an owner consented.
const hostRestriction = (
  command: string,
  options: CliOptions
): string | null => {
  const mode = process.env.SIMPLE_CHANGES_HOST_RESTRICTION;
  if (mode === undefined || options.help) {
    return null;
  }
  const { name } = refusalCommandLine(command, options);
  const kind = Object.hasOwn(REFUSAL_COMMANDS, name)
    ? REFUSAL_COMMANDS[name as keyof typeof REFUSAL_COMMANDS]
    : undefined;
  if (
    kind === "read-only" &&
    name !== "worktree observe" &&
    name !== "loop turn-check"
  ) {
    return null;
  }
  if (mode === "read-only") {
    return `Read-only host refused ${name} before execution. Open the same repository in a writable native session and recheck ownership before retrying.`;
  }
  if (mode === "noninteractive" || mode === "native-only-relay") {
    return `Approval verification unavailable for ${name} (${mode}). Consent is unknown. Return to the existing native controller for this repository to verify the exact action and current head before retrying. No request was sent.`;
  }
  return "Unknown SIMPLE_CHANGES_HOST_RESTRICTION. Check the host adapter before continuing.";
};

const reportHostRestriction = (error: string, json: boolean): number => {
  const mode = process.env.SIMPLE_CHANGES_HOST_RESTRICTION;
  const verification =
    mode === "native-only-relay" || mode === "noninteractive"
      ? { approvalVerification: "unavailable", requestSent: false }
      : {};
  const exitCode = EXIT_CODES.unsafe;
  const message = json
    ? JSON.stringify({
        error,
        exitCode,
        guard: "host-restriction",
        ok: false,
        ...verification,
      })
    : `simple-changes: ${error}`;
  process.stderr.write(`${message}\n`);
  return exitCode;
};

const failureAdvice = (message: string) => {
  const failure = classifyFailure(message);
  return failure ? { failure } : {};
};

const validateClaimPreservation = (command: string, options: CliOptions) => {
  if (
    options.preserveClaims &&
    (command !== "loop" || options.positional[0] !== "finalize")
  ) {
    throw new SimpleChangesError(
      "--preserve-claims applies only to loop finalize.",
      EXIT_CODES.usage
    );
  }
};

const validateDoctorArguments = (
  command: string,
  options: CliOptions,
  args: string[]
): void => {
  if (command !== "doctor" || options.help) {
    return;
  }
  const allowed = new Set(["--json", "--repo"]);
  if (
    options.positional.length ||
    args.some((arg) => arg.startsWith("-") && !allowed.has(arg))
  ) {
    throw new SimpleChangesError(
      "Use doctor [--json] [--repo PATH] for a read-only report.",
      EXIT_CODES.usage
    );
  }
};

export const runCli = async (args: string[]): Promise<number> => {
  const [command = "help", ...rest] = args;
  let line: ParsedCommandLine | null = null;
  try {
    validateWorktreePreflight(command, rest);
    line = parseCommandLine(rest);
    const restriction = hostRestriction(command, line.options);
    if (restriction) {
      return reportHostRestriction(restriction, args.includes("--json"));
    }
    if (line.refusal !== null) {
      throw line.refusal;
    }
    validateCommittedPreviewArguments(command, line.options, rest);
    validateClaimPreservation(command, line.options);
    validateDoctorArguments(command, line.options, rest);
    validatePresetOptions(command, line.options, rest);
    if (command === "setup-recovery") {
      const { yes, attemptId, positional } = line.options;
      const allowed = new Set([
        "--attempt-id",
        "--confirm",
        "--json",
        "--repo",
      ]);
      if (
        Boolean(yes) !== (attemptId !== undefined) ||
        positional.length ||
        rest.some((arg) => arg.startsWith("-") && !allowed.has(arg))
      ) {
        throw new SimpleChangesError(
          "Use setup-recovery [--attempt-id UUID --confirm] [--json].",
          EXIT_CODES.usage
        );
      }
    }
    const result = await executeCommand(command, line.options);
    if (typeof result === "number") {
      return result;
    }
    await logRefusal(command, line, result);
    return result.exitCode;
  } catch (error) {
    const exitCode =
      error instanceof SimpleChangesError
        ? error.exitCode
        : EXIT_CODES.validation;
    const wantsJson = args.includes("--json");
    const message = diskSpaceAdvice(
      redactSecrets(error instanceof Error ? error.message : String(error))
    );
    // A bounded lock wait that ended without the lock adds its report.
    const lockWait =
      error instanceof LoopLockWaitError ? { lockWait: error.lockWait } : {};
    process.stderr.write(
      wantsJson
        ? `${JSON.stringify({ error: message, exitCode, ok: false, ...lockWait, ...failureAdvice(message) })}\n`
        : `simple-changes: ${message}\n`
    );
    if (
      error instanceof SimpleChangesError &&
      line !== null &&
      process.env.SIMPLE_CHANGES_HOST_RESTRICTION === undefined
    ) {
      await logRefusal(command, line, error);
    }
    return exitCode;
  }
};

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2));
}
