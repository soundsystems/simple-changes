import type { ObjectStoreHealth } from "./object-store.ts";
export type RequestMode =
  | "preview"
  | "sync"
  | "queue"
  | "sweep"
  | "integrate"
  | "ship"
  | "reconcile"
  | "resume"
  | "pause";

export type EmergencyShippingMode = "standard" | "expedited" | "break-glass";

export type EmergencyShippingEvidence =
  | "urgency-language"
  | "active-user-impact"
  | "tested-ready-for-production"
  | "deploy-before-review";

export interface EmergencyShippingIntent {
  breakGlassAuthorized: boolean;
  evidence: EmergencyShippingEvidence[];
  mode: EmergencyShippingMode;
  recommendedMode: EmergencyShippingMode;
  requiresBreakGlassConfirmation: boolean;
}

export type InitializationMode = RequestMode | "handoff";

export type HandoffTiming = "confirm-ready" | "automatic" | "user-signaled";

export type UiArtifactVersioning =
  | "repository-convention"
  | "number-and-date"
  | "date-only"
  | "number-only";

export type CapabilityStatus =
  | "supported"
  | "unsupported"
  | "configuration"
  | "unavailable"
  | "partial";

export type ChangelogHandling =
  | "delegate-if-available"
  | "preserve-and-report"
  | "ask";

export type ChangelogInstallDecision =
  | "install-now"
  | "install-after-shipment"
  | "install-later"
  | "declined";

// Outcome of the Simple Changelogs install offer. It is a per-run consent
// record, never a saved preference: installation grants no version, release,
// publication, deployment, or data-write authority.
export interface ChangelogInstallOffer {
  command: string | null;
  decision: ChangelogInstallDecision | null;
  distribution: string | null;
  offered: boolean;
}

export type MigrationHandling =
  | "ask-after-review"
  | "auto-apply-reviewed-routine"
  | "auto-apply-reviewed"
  | "never";

export type GitPushAuthorization = "configure-harness" | "ask" | "never";

export interface MigrationTarget {
  environment: string;
  project: string;
  provider: string;
}

export interface ChangelogCoordination {
  capabilityAvailable: boolean;
  capabilityHelpers: string[];
  // `not-applicable`: a provider was discovered, but every discovered
  // installation declares a discovery-only marker (empty request or receipt
  // versions) and implements no release handoff, so delegation cannot run.
  capabilityStatus: "absent" | "not-applicable" | "unverified";
  guidanceUpdate: {
    actions: Array<"walkthrough" | "continue" | "view-release-notes">;
    detailsPath: string | null;
    headline: "**Simple Changelogs has recently been updated.**";
    installedVersion: number | null;
    owner: "simple-changelogs" | null;
    policyPath: string | null;
    provider: string | null;
    status:
      | "absent"
      | "unconfigured"
      | "current"
      | "update-available"
      | "unknown";
    storedVersion: number | null;
    summaryBullets: string[];
    walkthroughQuestion: "Would you like me to walk you through the recent Simple Changelogs updates before I continue?";
  };
  // Distribution of the selected provider (`full`, `web`, `cms`, ...) from
  // its marker or installation name; null when unselected or prose-only.
  providerDistribution: string | null;
  providerEvidence: "marker" | "inferred" | "none";
  providers: string[];
  releaseSurfaces: string[];
  relevant: boolean;
}

/**
 * How long worktree archives are kept, as written in the policy file. Both
 * values are optional and read with fallback (`archiveRetentionPolicy`): a
 * value that is not a whole number in range falls back to the default.
 */
export interface ArchiveRetentionSetting {
  days?: number;
  maxTotalBytes?: number;
}

/**
 * What delivery means for a repository: `application` is today's behavior,
 * `skill` verifies a release only through its install receipt, and `library`
 * is reserved and behaves like `application`.
 */
export type RepositoryKind = "application" | "skill" | "library";

export interface RepoPolicy {
  archiveRetention?: ArchiveRetentionSetting;
  changelogHandling: ChangelogHandling;
  concurrentWork: "allow-claimed" | "strict" | "preserve";
  defaultFinish: "open-change-request" | "integrate" | "ship" | "preview";
  /**
   * Repository-only argv run before every `loop exec` child as
   * `[...execGuard, ...command]`; a nonzero exit refuses the command.
   */
  execGuard?: string[];
  gitPushAuthorization: GitPushAuthorization;
  guidance: {
    disposition: "accepted" | "reviewed" | "deferred";
    version: number;
  };
  handoffTiming: HandoffTiming;
  migrationHandling: MigrationHandling;
  migrationTargets: MigrationTarget[];
  productionDeploy: "ask" | "allow" | "deny";
  proposalScheduling: "balanced" | "consecutive" | "parallel";
  proposalSignatures: "agent-and-version" | "none";
  questions: "blocking-only" | "always" | "never";
  /**
   * Repository-only; `off` stops the local refusal log, and absence, like
   * `on`, keeps it.
   */
  refusalLog?: "on" | "off";
  /** Repository-only; absent keeps today's inferred behavior. */
  repositoryKind?: RepositoryKind;
  review: "repository-policy" | "independent" | "provider-policy";
  schemaVersion: 1;
  shippingMode: EmergencyShippingMode;
  uiArtifactVersioning: UiArtifactVersioning;
}

// `request`: a run-only setup's policy passed back as `--policy-request`,
// applied for one invocation when nothing is saved, and never written.
export type PolicySource = "default" | "user" | "repository" | "request";

export interface GitChange {
  conflicted: boolean;
  indexStatus: string;
  originalPath: string | null;
  path: string;
  symlink: boolean;
  untracked: boolean;
  worktreePath: string;
  worktreeStatus: string;
}

export interface WorktreeInventory {
  bare: boolean;
  branch: string | null;
  changeDigest: string;
  changes: GitChange[];
  detached: boolean;
  headSha: string | null;
  isCurrent: boolean;
  isPrimary: boolean;
  locked: boolean;
  path: string;
  prunable: boolean;
}

export interface BranchInventory {
  ahead: number;
  behind: number;
  current: boolean;
  /**
   * The branch's name in `refs/heads/<name>`, as the worktree listing and
   * claims give it. `name` is Git's display name, which differs when a tag
   * or another ref shares the name (`heads/<name>`); leases record `name`.
   */
  exactName: string;
  name: string;
  sha: string;
  upstream: string | null;
  worktreePath: string | null;
}

export interface StashInventory {
  ref: string;
  sha: string;
  subject: string;
}

export interface ProposalInventory {
  baseRevision: string | null;
  headRevision: string;
  objectId: string;
  provider: string;
  state: "open" | "closed" | "merged" | "draft";
  url: string | null;
}

export interface Capability {
  category: "git" | "forge" | "deployment" | "changelog";
  detail: string;
  provider: string;
  status: CapabilityStatus;
}

export interface RemoteBinding {
  fetchUrls: string[];
  name: string;
  provider: string;
  pushUrls: string[];
}

export interface RepositoryInventory {
  baselineDigest: string;
  branches: BranchInventory[];
  capabilities: Capability[];
  generatedAt: string;
  localChanges: GitChange[];
  objectStore?: ObjectStoreHealth | null;
  policy: {
    source: PolicySource;
    path: string | null;
    trust: "not-required" | "trusted" | "untrusted";
    value: RepoPolicy;
  };
  proposals: ProposalInventory[];
  repository: {
    root: string;
    gitDirectory: string;
    commonGitDirectory: string;
    primaryCheckout: string;
    currentCheckout: string;
    headSha: string | null;
    branch: string | null;
    bare: boolean;
    remoteBindings: RemoteBinding[];
    targetRemote: string | null;
  };
  schemaVersion: 1;
  stashes: StashInventory[];
  targetRef: string;
  worktrees: WorktreeInventory[];
}

export type Authority =
  | "local-write"
  | "local-sync"
  | "proposal-write"
  | "merge"
  | "remote-branch-delete"
  | "preview-deploy"
  | "production-deploy"
  | "remote-data-write"
  | "secret-env-write"
  | "dns-write"
  | "store-release"
  | "history-rewrite";

export type PlannedOperation =
  | "fetch-target"
  | "fast-forward-target"
  | "merge-target"
  | "branch"
  | "commit"
  | "push"
  | "open-proposal"
  | "update-proposal"
  | "merge"
  | "deploy-preview"
  | "deploy-production"
  | "promote-deployment"
  | "reconcile-managed-targets"
  | "reconcile-remote-branches"
  | "audit-migration"
  | "apply-migration"
  | "cleanup";

export interface ChangeUnit {
  checks: string[];
  dependencies: string[];
  id: string;
  operations: PlannedOperation[];
  outcome: string;
  paths: string[];
  releaseImpact: "none" | "patch" | "minor" | "major" | "unknown";
  requiredAuthority: Authority[];
  sourceWorktree: string;
  status: "ready" | "blocked" | "paused";
  title: string;
}

export interface PreservedWork {
  classification:
    | "concurrent-arrival"
    | "actively-changing"
    | "paused"
    | "unsafe";
  paths: string[];
  reason: string;
  worktreePath: string;
}

export interface ChangePlan {
  baselineDigest: string;
  exclusions: Array<{ path: string; reason: string; worktreePath?: string }>;
  generatedAt: string;
  mode: RequestMode;
  mutationCount: number;
  mutationsAllowed: boolean;
  preserved: PreservedWork[];
  questions: string[];
  repositoryRoot: string;
  request: string;
  schemaVersion: 1;
  units: ChangeUnit[];
  warnings: string[];
}

export interface ShipmentOutcomePath {
  entry: string | null;
  path: string;
}

/**
 * A user-approved escape hatch on a `target-equivalent` unit: the target holds
 * an independently reviewed, semantically equivalent (not byte-identical)
 * form of a claimed author's dirty work, and that checkout stays preserved.
 * Historical finalization records from forks carry this exact shape.
 */
export interface PreservedSourceOverrideReceipt {
  approvalReason: string;
  approvalReference: string;
  approvedAt: string;
  approvedBy: string;
  claimId: string;
  decision: "semantically-equivalent";
  paths: Array<{
    path: string;
    sourceEntry: string | null;
    targetEntry: string | null;
  }>;
  reviewedAt: string;
  reviewerAgentId: string;
  reviewReference: string;
  runId: string;
  sourceBranch: string;
  sourceChangeDigest: string;
  sourceHeadRevision: string;
  sourceWorktree: string;
  targetRevision: string;
  unitId: string;
}

/**
 * A user-approved handoff on a `delivered` unit whose source is a dirty
 * checkout, detached or on a branch, that its original owner paused in place
 * and the controller accepted. A committed copy of the source's exact bytes
 * reached the target, independently reviewed changes may follow it, and the
 * source stays preserved under its owner's claim.
 */
export interface PreservedSourceHandoffReceipt {
  approvalReason: string;
  approvalReference: string;
  approvedAt: string;
  approvedBy: string;
  claimId: string;
  /** The commit that copied the source's exact bytes into the target line. */
  copyRevision: string;
  decision: "reviewed-handoff";
  ownerAgentId: string;
  paths: Array<{
    copyEntry: string | null;
    path: string;
    sourceEntry: string | null;
    targetEntry: string | null;
  }>;
  pauseReceiptId: string;
  preservation: "keep-source-in-place";
  reviewedAt: string;
  reviewerAgentId: string;
  reviewReference: string;
  runId: string;
  sourceBranch: string | null;
  sourceChangeDigest: string;
  sourceHeadRevision: string;
  sourceWorktree: string;
  targetRevision: string;
  unitId: string;
}

export interface ShipmentOutcomeReceipt {
  additionalPaths: Array<
    ShipmentOutcomePath & {
      classification: "external-target-change" | "release-generated";
      reason: string;
    }
  >;
  runId: string;
  schemaVersion: 1;
  targetRevision: string;
  units: Array<{
    disposition: "delivered" | "target-equivalent";
    evidence: string[];
    finalPaths: ShipmentOutcomePath[];
    originalPaths: ShipmentOutcomePath[];
    summary: string;
    unitId: string;
  }>;
}

/**
 * A `loop record-outcome` receipt as written: any unit may carry its
 * `preservedSourceOverride`. The runtime stores overrides in a sidecar and
 * keeps the lease's receipt in the original `ShipmentOutcomeReceipt` shape.
 */
export type ShipmentOutcomeInput = Omit<ShipmentOutcomeReceipt, "units"> & {
  units: Array<
    ShipmentOutcomeReceipt["units"][number] & {
      preservedSourceHandoff?: PreservedSourceHandoffReceipt;
      preservedSourceOverride?: PreservedSourceOverrideReceipt;
      /**
       * The reviewer's identity as it reported it, beside an override or
       * handoff. It is never stored with the outcome and is not part of its
       * digest; the instance record keeps it.
       */
      reviewerInstance?: ReportedIdentity;
    }
  >;
};

/**
 * A runtime identity in the review ledger's shape, as an agent reported it:
 * `null` where it reported nothing.
 */
export interface ReportedIdentity {
  agent: string | null;
  harness: string | null;
  instance: string | null;
  session: string | null;
}

/** The sidecar beside the lease that holds one outcome's overrides. */
export interface PreservedSourceOverrideRecord {
  overrides: PreservedSourceOverrideReceipt[];
  receiptDigest: string;
  runId: string;
  schemaVersion: 1;
}

/** The sidecar beside the lease that holds one outcome's source handoffs. */
export interface PreservedSourceHandoffRecord {
  handoffs: PreservedSourceHandoffReceipt[];
  receiptDigest: string;
  runId: string;
  schemaVersion: 1;
}

export interface PermissionRequestInput {
  authority: Authority;
  consequence: string;
  operation: PlannedOperation | "select-release-version";
  reason: string;
  target: string;
}

export interface PermissionRequest extends PermissionRequestInput {
  id: string;
}

export interface PermissionBundle {
  generatedAt: string;
  mode: "ship";
  requests: PermissionRequest[];
  responseInstruction: string;
  schemaVersion: 1;
}

export type ProviderStatus =
  | "succeeded"
  | "failed"
  | "unsupported"
  | "configuration"
  | "unavailable"
  | "partial";

export type DeliveryModel =
  | "git-connected"
  | "atomic-artifact"
  | "container-rollout"
  | "edge-publish"
  | "self-hosted-control-plane";

export interface ProviderReceipt {
  action: string;
  approvalRevision: string | null;
  baseRevision: string | null;
  canonicalTargets: Array<{
    url: string;
    resolvedResultId: string;
    matches: boolean;
  }>;
  deliveryModel: DeliveryModel | null;
  environment: "preview" | "staging" | "production" | null;
  evidence: string[];
  expectedCanonicalTargets?: string[];
  headRevision: string | null;
  immutableResultId: string | null;
  intendedRevision: string | null;
  kind: "forge" | "deployment";
  objectId: string;
  observedAt: string;
  observedRevision: string | null;
  project: string | null;
  provider: string;
  providerReady?: boolean | null;
  schemaVersion: 1;
  smoke: { journey: string; passed: boolean } | null;
  status: ProviderStatus;
  url: string | null;
}

export type ReleaseBoundary =
  | "release-bearing-merge"
  | "web-production"
  | "package-publication"
  | "store-release"
  | "other-public-release"
  | "none";

export type ReleasePhase = "classify" | "prepare" | "verify";

export type ReleaseReasonCode =
  | "version-direction-required"
  | "target-moved"
  | "policy-changed"
  | "release-train-ambiguous"
  | "version-owner-ambiguous"
  | "unsupported-protocol"
  | "unsupported-consumer"
  | "schema-digest-mismatch"
  | "malformed-request"
  | "malformed-policy"
  | "invalid-version-direction"
  | "final-verification-failed";

export type ReleaseRequiredAction =
  | "choose-version"
  | "refresh-and-reclassify"
  | "resolve-release-train"
  | "resolve-version-owner"
  | "upgrade-producer"
  | "upgrade-consumer"
  | "repair-integration"
  | "repair-request"
  | "repair-policy"
  | "review-finalization";

/** Changelog features this consumer understands. */
export type ChangelogFeature =
  | "public-version-policy"
  | "classify-prepare-verify"
  | "multi-train-receipts"
  | "guidance-update-notices"
  | "shared-version-lines";

/**
 * A provider's advertised capabilities. Versions and features are open: a
 * provider may advertise ones this consumer does not know, and negotiation
 * ignores them.
 */
export interface ChangelogCapabilities {
  distribution: string;
  features: string[];
  guidanceVersion: number;
  provider: "simple-changelogs";
  receiptVersions: number[];
  requestVersions: number[];
  schemaDigests?: {
    changelogReceipt: string;
    changelogRequest: string;
  };
  schemaVersion: 1;
}

export interface ChangelogRequest {
  approvedDecisionDigest: string | null;
  approvedVersion: string | null;
  // Informational only: the provider validates these when present but never
  // stores, echoes, or keys retries on them. Transaction identity is the
  // transaction ID, phase, revisions, and prior receipt digest.
  attempt?: number;
  boundary: ReleaseBoundary;
  environment?: string;
  finalizedTargetRevision: string | null;
  inputTargetRevision: string;
  mutationScope: "read-only" | "prepare-release-files";
  phase: ReleasePhase;
  priorReceiptDigest: string | null;
  releaseSetId: string | null;
  /**
   * Request v2: every release train released together from one input target
   * revision under `releaseSetId`, or null. Absent from request v1.
   */
  releaseSetTrains?: string[] | null;
  releaseTrain: string;
  schemaVersion: 1 | 2 | 3;
  /**
   * Request v1 advertises receipts 1 and 2; request v2 may add 3; request v3
   * may add 4.
   */
  supportedReceiptVersions: Array<1 | 2 | 3 | 4>;
  transactionId: string;
}

export interface VersionDecision {
  boundary: ReleaseBoundary;
  bumpLevel: "none" | "patch" | "minor" | "major" | "unknown";
  currentVersion: string | null;
  policyAction: "ask" | "automatic" | "not-applicable";
  releaseTrain: string;
  resolution:
    | "not-required"
    | "automatic"
    | "explicit-direction"
    | "repository-automation"
    | "approval-required"
    | "blocked";
  selectedVersion: string | null;
  source:
    | "current-request"
    | "repository-policy"
    | "run-only"
    | "repository-convention";
  suggestedVersion: string | null;
}

/**
 * Receipt v3: how a release relates to the shared public version line its
 * train belongs to. `members` is the line's trains, sorted; `memberVersions`
 * is each member's latest stable public version at the input target revision
 * (null before its first stable release); `sharedVersion` (H) is their
 * highest, held by `sharedVersionTrains`.
 */
export interface VersionLine {
  members: string[];
  memberVersions: Record<string, string | null>;
  mode: "catch-up" | "bump-shared";
  outcome: "catch-up" | "advance";
  sharedVersion: string | null;
  sharedVersionTrains: string[];
}

export interface VersionDecisionV3 extends VersionDecision {
  versionLine: VersionLine | null;
}

export interface ChangelogReceiptV1 {
  checks: string[];
  evidence: string[];
  observedAt: string;
  paths: Array<{
    digest: string;
    path: string;
  }>;
  provider: string;
  reason: string | null;
  release?: {
    date: string;
    targetContainedUnreleased: "integrated";
    version: string;
  } | null;
  releaseImpact: "none" | "patch" | "minor" | "major" | "unknown";
  schemaVersion: 1;
  sourceRevision: string | null;
  status: "prepared" | "not-applicable" | "blocked";
}

export interface ChangelogReceiptV2 {
  checks: string[];
  decisionDigest: string;
  effectivePolicyDigest: string;
  evidence: string[];
  observedAt: string;
  paths: Array<{
    digest: string;
    path: string;
  }>;
  phase: ReleasePhase;
  provider: "simple-changelogs";
  reason: string | null;
  reasonCode: ReleaseReasonCode | null;
  release: {
    date: string;
    targetContainedUnreleased: "prepared" | "integrated";
    version: string;
  } | null;
  releaseImpact: "none" | "patch" | "minor" | "major" | "unknown";
  releaseSetId: string | null;
  requiredAction: ReleaseRequiredAction | null;
  revisionLineage: {
    finalizedTargetRevision: string | null;
    inputTargetRevision: string;
    reconciliationHeadRevision: string | null;
  };
  schemaVersion: 2;
  sourceRevision: string;
  status:
    | "decision-required"
    | "classified"
    | "prepared"
    | "verified"
    | "not-applicable"
    | "blocked";
  transactionId: string;
  versionDecision: VersionDecision | null;
}

export interface ChangelogReceiptV3
  extends Omit<ChangelogReceiptV2, "schemaVersion" | "versionDecision"> {
  /** Echoes the request's release set; null outside a multi-train set. */
  releaseSetTrains: string[] | null;
  schemaVersion: 3;
  versionDecision: VersionDecisionV3 | null;
}

/**
 * Receipt v4's release tag: the annotated Git tag Simple Changes publishes
 * for this release, named by the changelog workflow.
 */
export interface ReleaseTag {
  message: string;
  name: string;
}

/** Receipt v4 is receipt v3 whose release record also names its tag. */
export interface ChangelogReceiptV4
  extends Omit<ChangelogReceiptV3, "release" | "schemaVersion"> {
  release:
    | (NonNullable<ChangelogReceiptV3["release"]> & {
        tag: ReleaseTag | null;
      })
    | null;
  schemaVersion: 4;
}

/** Receipts that echo the release set and carry the version line. */
export type LineCarryingChangelogReceipt =
  | ChangelogReceiptV3
  | ChangelogReceiptV4;

/** Receipts that carry revision lineage and a decision digest. */
export type ModernChangelogReceipt =
  | ChangelogReceiptV2
  | LineCarryingChangelogReceipt;

export type ChangelogReceipt = ChangelogReceiptV1 | ModernChangelogReceipt;

export interface ReleaseDeliveryReceipt {
  decisionDigest: string;
  deployedRevision: string | null;
  deploymentReceiptId: string | null;
  finalizedTargetRevision: string;
  inputTargetRevision: string;
  reasonCode:
    | "deployment-revision-mismatch"
    | "provider-observation-incomplete"
    | null;
  reconciliationHeadRevision: string;
  releaseSetId: string | null;
  releaseTrain: string;
  requiredAction: "inspect-deployment" | "retry-observation" | null;
  schemaVersion: 1;
  status: "complete" | "partial" | "blocked";
  transactionId: string;
  version: string;
}

/** Why `release-tag` stopped; each code has exactly one required action. */
export type ReleaseTagReasonCode =
  | "release-not-crossed"
  | "tag-automation-unreviewed"
  | "shipment-hold"
  | "remote-not-single-url"
  | "tag-exists-elsewhere"
  | "local-tag-conflict"
  | "target-not-contained"
  | "target-moved"
  | "push-not-authorized"
  | "tag-create-failed"
  | "push-rejected"
  | "readback-failed";

export type ReleaseTagRequiredAction =
  | "await-release-authority"
  | "review-tag-automation"
  | "resolve-hold"
  | "push-manually"
  | "resolve-tag-conflict"
  | "refresh-and-reverify"
  | "refresh-and-reclassify"
  | "retry-after-fix";

/** One `release-tag` run's result, dry run or apply. */
export interface ReleaseTagReceipt {
  /** CI configuration files present at the target, as a reminder only. */
  ciConfigurationFiles: string[];
  /** Exact commands for the user when the tag must be pushed by hand. */
  manualCommands: string[];
  mode: "dry-run" | "apply";
  name: string | null;
  reason: string | null;
  reasonCode: ReleaseTagReasonCode | null;
  releaseTrain: string;
  remote: string | null;
  requiredAction: ReleaseTagRequiredAction | null;
  schemaVersion: 1;
  status:
    | "ready"
    | "created"
    | "already-present"
    | "not-applicable"
    | "blocked";
  /** The tag object this run published, or the one already on the remote. */
  tagObject: string | null;
  target: string | null;
  transactionId: string;
  version: string | null;
}

export interface ReleaseDecisionLedgerEntry {
  approval: {
    productionAuthorized: boolean;
    versionAuthorized: boolean;
  };
  attempt: number;
  boundary: ReleaseBoundary;
  compositeReceipt: ReleaseDeliveryReceipt | null;
  currentVersion: string | null;
  decisionDigest: string;
  deployedRevision: string | null;
  effectivePolicyDigest: string;
  finalizedTargetRevision: string | null;
  inputTargetRevision: string;
  lastCompletedBoundary: string;
  phase: ReleasePhase;
  priorReceiptDigest: string | null;
  reasonCode: ReleaseReasonCode | null;
  receiptSchemaDigest: string;
  receiptVersion: 1 | 2;
  reconciliationHeadRevision: string | null;
  releaseSetId: string | null;
  releaseTrain: string;
  requestSchemaDigest: string;
  requestVersion: 1;
  requiredAction: ReleaseRequiredAction | null;
  selectedVersion: string | null;
  status: ChangelogReceiptV2["status"];
  suggestedVersion: string | null;
  transactionId: string;
}

export type EmergencyShippingStatus =
  | "ready"
  | "live-unreconciled"
  | "live-unreviewed"
  | "reviewed"
  | "canonicalized"
  | "rollback-required"
  | "complete"
  | "blocked";

export interface EmergencyShippingLedgerEntry {
  artifactEquivalenceProven: boolean;
  authoritySource:
    | "advanced-policy"
    | "explicit-current-request"
    | "confirmed-run-only"
    | null;
  breakGlassAuthorized: boolean;
  candidateArtifactId: string | null;
  candidateRevision: string;
  candidateVerifiedHealthy: boolean;
  canonicalArtifactId: string | null;
  canonicalRevision: string | null;
  changelogReconciled: boolean;
  cleanupCompleted: boolean;
  deployedArtifactId: string | null;
  deployedRevision: string | null;
  evidence: EmergencyShippingEvidence[];
  finalVerificationPassed: boolean;
  focusedChecksPassed: boolean;
  independentReview: "pending" | "approved" | "changes-requested";
  mergeCompleted: boolean;
  mode: Exclude<EmergencyShippingMode, "standard">;
  previousProductionRevision: string | null;
  productionAuthorized: boolean;
  redeployDecision:
    | "pending"
    | "not-required"
    | "verify-equivalent-artifact"
    | "deploy-canonical";
  rollbackAnchorRecorded: boolean;
  rollbackSupported: boolean;
  status: EmergencyShippingStatus;
}

export interface SnapshotComparison {
  activelyChangingWorktrees: WorktreeInventory[];
  concurrentWorktrees: WorktreeInventory[];
  stableWorktrees: WorktreeInventory[];
}

export type LoopWorktreeRole =
  | "controller"
  | "author"
  | "concurrent-author"
  | "preserved"
  | "retained";

export interface LoopWorktreeRetention {
  approvedBy: string;
  createdAt: string;
  reason: string;
}

export interface LoopWorktreeLease {
  agentId: string | null;
  baselineChangeDigest: string;
  baselineHeadSha: string | null;
  branch: string | null;
  claimId?: string;
  coordinationState?: "adopted-preserved" | "resume-ready";
  createdByRun: boolean;
  mutationAllowed: boolean;
  path: string;
  pauseReceiptId?: string;
  retention?: LoopWorktreeRetention;
  role: LoopWorktreeRole;
}

export interface LoopOpeningWorktree {
  branch: string | null;
  changeDigest: string;
  headSha: string | null;
  path: string;
}

export interface LoopControllerHandoff {
  approvedBy: string | null;
  at: string;
  fromAgentId: string;
  kind: "resume" | "takeover";
  reason: string;
  toAgentId: string;
}

/** The harness session that started or adopted a controller. */
export interface LoopControllerSession {
  harness: "claude-code" | "codex";
  hostname: string;
  /** The session's own process when the harness reports it, else null. */
  hostPid: number | null;
  sessionId: string;
}

/** Decisions a paused controller needs from the user before it can continue. */
export interface LoopAwaitingUser {
  questions: string[];
  recordedAt: string;
}

/**
 * Advisory controller facts kept beside the lease rather than in it, so older
 * runtimes that validate the lease strictly can still read it: the harness
 * session that controls the run, and the questions a paused controller left.
 * It counts only while its run and owner match the lease.
 */
export interface LoopControllerBinding {
  awaitingUser: LoopAwaitingUser | null;
  /** The controller tenure this binding belongs to. */
  controllerAcquiredAt: string;
  /** Questions the previous controller paused on, kept for its successor. */
  inheritedAwaitingUser: string[] | null;
  ownerAgentId: string;
  runId: string;
  schemaVersion: 1;
  session: LoopControllerSession | null;
  updatedAt: string;
}

export interface LoopRebaselineRegistration {
  changeDigest: string;
  headSha: string | null;
  path: string;
}

/**
 * Records that a preserved registration's checkout is gone from disk and from
 * Git's worktree list, with named approval. It accounts for the absence only;
 * it proves neither delivery nor cleanup and never authorizes deletion.
 */
export interface LoopWorktreeRetirement {
  absenceCheckedAt: string;
  actorAgentId: string;
  approvedBy: string;
  baselineChangeDigest: string;
  baselineHeadSha: string | null;
  branch: string | null;
  createdAt: string;
  path: string;
  reason: string;
  registration: "opening" | "rebaseline" | "adopted";
  targetRef: string;
  targetRevision: string;
}

export interface LoopRebaselineRecord {
  approvedBy: string;
  reason: string;
  recordedAt: string;
  registered: LoopRebaselineRegistration[];
}

export interface LoopControllerLifecycle {
  acquiredAt: string;
  handoffs: LoopControllerHandoff[];
  reason: string | null;
  relinquishedAt: string | null;
  status: "active" | "relinquished";
}

export type WorktreeCoordinationState =
  | "active"
  | "pause-requested"
  | "paused"
  | "detach-requested"
  | "adopted-preserved"
  | "detached"
  | "attached"
  | "resume-ready"
  | "blocked"
  | "released"
  | "stale";

export type WorktreeClaimReleaseReason =
  | "owner-release"
  | "handoff"
  | "shipped"
  | "worktree-absent"
  | "takeover"
  | "post-cleanup-recovery";

export interface WorktreeClaimOwner {
  adapter: string;
  agentId: string;
  ownerRef: string | null;
}

export interface WorktreeResumeTarget {
  createdAt: string;
  runId: string;
  targetRef: string;
  targetSha: string;
}

export interface WorktreeClaim {
  branch: string | null;
  changeDigest: string;
  claimId: string;
  commonGitDirectory: string;
  createdAt: string;
  headSha: string | null;
  owner: WorktreeClaimOwner;
  path: string;
  releaseReason?: WorktreeClaimReleaseReason;
  repositoryId: string;
  resumeTarget?: WorktreeResumeTarget;
  schemaVersion: 1;
  state: WorktreeCoordinationState;
  updatedAt: string;
}

export interface WorktreePauseReceipt {
  acknowledgedAt: string;
  branch: string | null;
  changeDigest: string;
  claimId: string;
  disposition: "preserve-in-place" | "detach-clean-checkout";
  headSha: string | null;
  ownerAgentId: string;
  path: string;
  reason: string;
  receiptId: string;
  requestingRunId: string;
  schemaVersion: 1;
}

export interface WorktreeCoordinationEvent {
  actorAgentId: string;
  claimId: string;
  createdAt: string;
  eventId: string;
  state: WorktreeCoordinationState;
}

export interface WorktreeCoordinationDocument {
  claims: WorktreeClaim[];
  events: WorktreeCoordinationEvent[];
  receipts: WorktreePauseReceipt[];
  repositoryId: string;
  schemaVersion: 1;
}

export interface ReadyWorkCheck {
  command: string;
  note: string | null;
  result: "passed" | "failed" | "skipped";
}

export type ReadyWorkReleaseImpact =
  | "none"
  | "patch"
  | "minor"
  | "major"
  | "unknown";

export interface ReadyWorkReceipt {
  branch: string;
  changeDigest: string;
  checks: ReadyWorkCheck[];
  claimId: string;
  deploymentConstraints: string[];
  headSha: string;
  migrations: string[];
  owner: WorktreeClaimOwner;
  path: string;
  receiptId: string;
  recordedAt: string;
  releaseImpact: ReadyWorkReleaseImpact;
  schemaVersion: 1;
  scope: string;
  unresolvedAuthority: string[];
}

export type ShipHoldScope = "ship" | "deploy" | "migrations";
export type ShipHoldSeverity = "delay" | "halt";
export type ShipHoldAction = "merge" | "deploy" | "migrations";
export type ShipHoldReleaseReason =
  | "owner-release"
  | "merged"
  | "approved-release";

/** The immutable part of a hold: what is published and what a waiver binds. */
export interface ShipHoldIdentity {
  createdAt: string;
  holdId: string;
  owner: WorktreeClaimOwner;
  reason: string;
  schemaVersion: 1;
  scope: ShipHoldScope;
  severity: ShipHoldSeverity;
  untilMerged: string | null;
}

export interface ShipHoldRelease {
  approvedBy: string | null;
  note: string | null;
  reason: ShipHoldReleaseReason;
  releasedAt: string;
  releasedBy: string;
}

export interface ShipHoldPublication {
  commitSha: string;
  /** Null while the push is recorded as intent but not yet confirmed. */
  publishedAt: string | null;
  ref: string;
  remote: string;
  withdrawnAt: string | null;
}

export interface ShipHold extends ShipHoldIdentity {
  publication: ShipHoldPublication | null;
  release: ShipHoldRelease | null;
  source: "local" | "remote";
  state: "active" | "released";
  updatedAt: string;
}

export interface ShipHoldWaiver {
  approvedBy: string;
  holdDigest: string;
  holdId: string;
  overrideHalt: boolean;
  reason: string;
  runId: string;
  waivedAt: string;
  waivedBy: string;
}

export interface ShipHoldDocument {
  holds: ShipHold[];
  repositoryId: string;
  schemaVersion: 1;
  waivers: ShipHoldWaiver[];
}

export type CoordinationDiscoveryCapability =
  | "exact-ref"
  | "enumerate-local"
  | "enumerate-account"
  | "none";
export type CoordinationDeliveryCapability =
  | "live-bidirectional"
  | "follow-up"
  | "interactive-manual"
  | "none";
export type CoordinationWaitCapability = "event" | "poll" | "none";
export type CoordinationScope =
  | "same-process"
  | "same-host"
  | "account-remote"
  | "manual";

export interface CoordinationAdapterCapabilities {
  adapter: string;
  conditions: string[];
  delivery: CoordinationDeliveryCapability;
  discovery: CoordinationDiscoveryCapability;
  scope: CoordinationScope;
  wait: CoordinationWaitCapability;
  worktreeIdentity: "native" | "claim-only";
}

export interface CoordinationRequest {
  action: "request-pause" | "request-detach" | "notify-resume";
  claimId: string;
  owner: WorktreeClaimOwner;
  repository: {
    commonGitDirectory: string;
    worktreePath: string;
  };
  runId: string;
  safeMessage: string;
  /**
   * Always `constructed`: the runtime builds the request and sends nothing.
   * Delivery is the executing host's own act, never recorded here, and only
   * the owner's exact pause receipt acknowledges a pause or detach request.
   */
  state: "constructed";
}

export interface CoordinationBlocker {
  adapter: string;
  capability:
    | "discovery"
    | "delivery"
    | "wait"
    | "scope"
    | "owner-ref"
    | "transport";
  code:
    | "manual-coordination-required"
    | "unsupported-capability"
    | "host-transport-unverified";
  manualNextAction: string;
  scope: CoordinationScope;
}

export interface LoopOverride {
  approvedBy: string;
  changeDigest: string;
  createdAt: string;
  headSha: string | null;
  path: string;
  reason: string;
}

export interface LoopWorktreeDisposition {
  approvedBy: string;
  branch: string | null;
  changeDigest: string;
  completedAt?: string;
  containmentMethod?: "target-contained" | "patch-equivalent";
  createdAt: string;
  headSha: string;
  outcome: "remove-after-audit";
  path: string;
  reason: string;
  status?: "intended" | "completed";
  targetRef: string;
  targetRevision: string;
  uniqueCommitCount: 0;
}

export interface PostCleanupRecoveryReceipt {
  approvedBy: string;
  authority: "close-only";
  firstClaimObservation: WorktreeClaimObservation;
  firstFinalInventory: RemoteBranchReconciliationReceipt;
  openingEvidenceUnavailableReason: string;
  project: string;
  provider: "gitlab";
  reason: string;
  schemaVersion: 1;
  secondClaimObservation: WorktreeClaimObservation;
  secondFinalInventory: RemoteBranchReconciliationReceipt;
  targetBranch: string;
  targetRevision: string;
}

export interface WorktreeClaimObservation {
  activeClaimCount: number;
  digest: string;
  observedAt: string;
}

export interface LoopWorktreePreparation {
  agentId: string;
  baseRevision: string;
  branch: string;
  createdAt: string;
  path: string;
  purpose: string;
}

export interface RemoteBranchProposalEvidence {
  headRevision: string | null;
  objectId: string;
  observedFinally?: boolean;
  observedInitially?: boolean;
  state: "open" | "merged" | "closed";
}

/**
 * Merged-head ancestry proof for a deleted-merged branch: the same proposal
 * was open at the initial head and merged at a head equal to or descending
 * from it. Persisted in a sidecar beside the lease (never inside the lease) so
 * older clients can still read the lease; the recorder verifies ancestry and
 * target containment with git.
 */
export interface RemoteBranchAncestryProof {
  branch: string;
  initialHeadRevision: string;
  mergedHeadRevision: string;
  proposalObjectId: string;
}

export interface RemoteBranchAncestryRecord {
  proofs: RemoteBranchAncestryProof[];
  receiptDigest: string;
  runId: string;
  schemaVersion: 1;
}

/**
 * User-approved supersession for a deleted closed-unmerged or no-proposal
 * branch whose head the target does not contain: the named user judged its
 * work replaced by the named target commits. Persisted in a sidecar beside the
 * lease (never inside the lease) so older clients can still read the lease;
 * the recorder verifies with git that the deleted head is still present
 * locally and that every replacement is in the target after the branch forked.
 */
export interface RemoteBranchSupersession {
  approvedBy: string;
  branch: string;
  initialHeadRevision: string;
  reason: string;
  replacementRevisions: string[];
}

export interface RemoteBranchSupersessionRecord {
  receiptDigest: string;
  runId: string;
  schemaVersion: 1;
  supersessions: RemoteBranchSupersession[];
}

/** An open proposal the final inventory saw, from any source project. */
export interface RemoteBranchOpenProposalTarget {
  objectId: string;
  targetBranch: string;
}

export interface RemoteBranchOpenTargetsRecord {
  openProposalTargets: RemoteBranchOpenProposalTarget[];
  receiptDigest: string;
  runId: string;
  schemaVersion: 1;
}

/**
 * An opening branch absent from the final inventory with no merged proposal
 * or decision that proves it obsolete: this run never proposed or approved
 * deleting it. The receipt records it as deleted with classification
 * `ambiguous` and a null `obsoleteProof`, and this record, in a sidecar beside
 * the lease, is what makes that entry valid. It never counts as delivered or
 * obsolete.
 */
export interface RemoteBranchExternalDeletion {
  branch: string;
  /** The branch head the opening inventory observed, its last known head. */
  lastHeadRevision: string;
}

/**
 * The branches one recorded receipt records as deleted outside the run, kept
 * in its own immutable file named by the receipt's digest.
 */
export interface RemoteBranchExternalDeletionRecord {
  deletions: RemoteBranchExternalDeletion[];
  receiptDigest: string;
  runId: string;
  schemaVersion: 1;
}

/**
 * An open merge request that needs a branch no inventory still has: from it
 * (`source`, with that merge request's own final head) or into it
 * (`target`).
 */
export interface RemoteBranchOrphanedProposal {
  /** A `source` relation's merge request head; never on a `target` one. */
  headRevision?: string | null;
  objectId: string;
  relation: "source" | "target";
}

/** GitLab's direct answer that a branch is gone. */
export interface RemoteBranchAbsence {
  observedAt: string;
  responseDigest: string;
  status: 404;
}

/**
 * One branch an open merge request lost: an opening branch deleted while an
 * open merge request comes from or goes into it (`deleted-branch`, at its
 * opening head), or a source branch in neither inventory (`branchless`).
 */
export interface RemoteBranchOrphanedProposalEntry {
  absence: RemoteBranchAbsence;
  branch: string;
  kind: "deleted-branch" | "branchless";
  lastHeadRevision: string | null;
  openProposals: RemoteBranchOrphanedProposal[];
}

/**
 * The orphaned-proposal entries one recorded receipt carries, kept in its
 * own immutable file named by the receipt's digest.
 */
export interface RemoteBranchOrphanedProposalsRecord {
  entries: RemoteBranchOrphanedProposalEntry[];
  receiptDigest: string;
  runId: string;
  schemaVersion: 1;
}

export interface RemoteBranchReconciliationEntry {
  classification:
    | "canonical-target"
    | "protected"
    | "open-proposal"
    | "merged-obsolete"
    | "closed-unmerged"
    | "no-proposal"
    | "ambiguous";
  disposition:
    | "preserved-target"
    | "preserved-protected"
    | "preserved-open-proposal"
    | "preserved-audited"
    | "preserved-ambiguous"
    | "deleted-merged"
    | "deleted-proven-obsolete";
  evidence: string[];
  finalHeadRevision: string | null;
  initialHeadRevision: string | null;
  name: string;
  obsoleteProof:
    | "merged-proposal-head"
    | "target-contains-head"
    | "provider-diff-empty"
    | null;
  proposals: RemoteBranchProposalEvidence[];
  protected: boolean;
}

export interface RemoteBranchReconciliationReceipt {
  branches: RemoteBranchReconciliationEntry[];
  finalBranchCount: number;
  finalCoverage: RemoteInventoryCoverage;
  finalInventoryComplete: true;
  initialBranchCount: number;
  initialCoverage: RemoteInventoryCoverage;
  initialInventoryComplete: true;
  observedAt: string;
  project: string;
  provider: string;
  schemaVersion: 1;
  targetBranch: string;
  targetRevision: string;
}

export interface RemoteInventoryCoverage {
  branches: RemotePaginationProof;
  proposalStates: readonly ["closed", "merged", "open"];
  proposals: RemotePaginationProof;
}

export interface RemotePaginationProof {
  ledgerDigest: string;
  pages: Array<{
    cursorIn: string | null;
    cursorOut: string | null;
    itemCount: number;
    responseDigest: string;
  }>;
}

export interface LoopCloseEquivalentWorktreeProof {
  headSha: string;
  method: "equivalence-receipt" | "target-ancestry";
  path: string;
  receiptDigest?: string;
}

export interface LoopCloseEquivalentOutcome {
  approvedBy: string;
  outcome: "target-equivalent";
  reason: string;
  recordedAt: string;
  remoteReconciliationSkipped: string;
  targetRevision: string;
  worktrees: LoopCloseEquivalentWorktreeProof[];
}

export interface LoopOwnerProcess {
  hostname: string;
  pid: number;
  recordedAt: string;
}

export interface LoopLease {
  baselineDigest: string;
  closeEquivalentOutcome?: LoopCloseEquivalentOutcome;
  commonGitDirectory: string;
  concurrentWork?: "allow-claimed" | "strict";
  controller?: LoopControllerLifecycle;
  createdAt: string;
  dispositions?: LoopWorktreeDisposition[];
  emergencyShipping?: EmergencyShippingLedgerEntry;
  /**
   * When the run first changed shared state or recorded run evidence. A lease
   * started by this version holds `null` until then; a lease without the field
   * predates it and cannot prove that it never mutated.
   */
  firstMutationAt?: string | null;
  /**
   * Present only on a run that held a unit: the digest of its holds, so a
   * runtime that predates holds refuses to read this lease at all.
   */
  heldUnits?: { holdsDigest: string };
  mode: Exclude<RequestMode, "pause" | "preview" | "sync">;
  openingBranches?: Array<{ name: string; sha: string }>;
  /**
   * Digest of the repository facts a first shipment scope depends on besides
   * worktree bytes: policy, discovered capabilities, remote bindings, and the
   * target binding, as captured at `loop start`. A lease without it predates
   * scoped record-scope checks and still needs the exact opening inventory.
   */
  openingInvariantDigest?: string;
  openingRemoteInventory?: RemoteBranchReconciliationReceipt;
  /**
   * Every worktree exactly as `loop start` saw it. Unlike `worktrees`, whose
   * baselines move when a claim is admitted, a paused change is accepted, or a
   * late worktree is re-baselined, this record never changes, so a first scope
   * can prove that its source bytes are the ones present at loop start.
   */
  openingWorktrees?: LoopOpeningWorktree[];
  overrides: LoopOverride[];
  ownerAgentId: string;
  ownerProcess?: LoopOwnerProcess;
  preparations: LoopWorktreePreparation[];
  primaryCheckout: string;
  rebaselines?: LoopRebaselineRecord[];
  remoteBindings?: RemoteBinding[];
  remoteBranchReconciliation?: RemoteBranchReconciliationReceipt;
  retirements?: LoopWorktreeRetirement[];
  runId: string;
  schemaVersion: 1;
  shipmentOutcome?: {
    receipt: ShipmentOutcomeReceipt;
    receiptDigest: string;
    recordedAt: string;
  };
  shipmentScope?: {
    /**
     * The whole-repository inventory digest when this scope's opening changes
     * were recorded. Absent on scopes recorded before record-scope tolerated
     * unrelated changes; those were recorded at `baselineDigest` exactly.
     */
    openingInventoryDigest?: string;
    openingChanges: Array<{
      originalPath: string | null;
      path: string;
      sourceEntry: string | null;
      worktreePath: string;
    }>;
    plan: ChangePlan;
    planDigest: string;
    recordedAt: string;
  };
  shipmentScopeFrozenAt?: string | null;
  shipmentScopeHistory?: Array<{
    planDigest: string;
    recordedAt: string;
    supersededAt: string;
  }>;
  shipmentScopeRequired?: boolean;
  targetRef: string;
  targetRevision: string;
  updatedAt: string;
  worktrees: LoopWorktreeLease[];
}

/**
 * A changelog-only author added to a registered unit after the run's
 * shipment scope froze. It may change only `releaseSurfaces`.
 */
export interface ChangelogAuthorBinding {
  agentId: string;
  baseRevision: string;
  branch: string;
  path: string;
  recordedAt: string;
  releaseSurfaces: string[];
  unitId: string;
}

/** The sidecar beside the lease that holds a run's changelog authors. */
export interface ChangelogAuthorRecord {
  authors: ChangelogAuthorBinding[];
  runId: string;
  schemaVersion: 1;
}

/**
 * The exact state `loop hold-unit` observed for one frozen scoped unit. The
 * user approves its digest, so any change to it before recording refuses.
 */
export interface HeldUnitObservation {
  claim: {
    branch: string | null;
    claimId: string;
    ownerAgentId: string;
    state: WorktreeCoordinationState;
  } | null;
  controllerAgentId: string;
  /**
   * Each original path of the unit's own renames that is not an opening
   * change of its own, with the source checkout's entry there, which must
   * be absent, as it was when the scope froze.
   */
  originalPaths: Array<{ path: string; sourceEntry: string | null }>;
  paths: Array<{
    openingEntry: string | null;
    path: string;
    sourceEntry: string | null;
  }>;
  readinessEvidence: string[];
  reason: string;
  runId: string;
  scopePlanDigest: string;
  source: {
    branch: string | null;
    changeDigest: string;
    headSha: string | null;
    isPrimary: boolean;
    worktree: string;
  };
  target: { ref: string; revision: string };
  unitDigest: string;
  unitId: string;
}

/** One immutable hold: a scoped unit kept preserved, never delivered. */
export interface HeldUnitHold {
  authorization: {
    approvalReference: string;
    approvedAt: string;
    approvedBy: string;
  };
  /** The held unit's paths, in the shape of the scope's plan exclusions. */
  exclusions: Array<{ path: string; reason: string; worktreePath: string }>;
  holdDigest: string;
  observation: HeldUnitObservation;
  observationDigest: string;
  recordedAt: string;
  /** The original unit exactly as the frozen scope recorded it. */
  unit: ChangeUnit;
}

/** The sidecar beside the lease that holds a run's held units. */
export interface HeldUnitsRecord {
  holds: HeldUnitHold[];
  runId: string;
  schemaVersion: 1;
}

export interface LoopViolation {
  changeDigest: string | null;
  code:
    | "changelog-author-outside-release-surfaces"
    | "common-git-directory-mismatch"
    | "missing-preserved-worktree"
    | "missing-retained-worktree"
    | "incomplete-worktree-preparation"
    | "preserved-worktree-changed"
    | "retained-worktree-authorization-missing"
    | "retained-worktree-changed"
    | "coordination-claim-stale"
    | "registered-branch-moved"
    | "registered-worktree-branch-changed"
    | "remote-destination-changed"
    | "remote-destination-rebind-required"
    | "unregistered-worktree";
  headSha: string | null;
  message: string;
  /**
   * Exact recovery steps, in order, when this violation has them: commands,
   * or the one instruction that must come first while the checkout itself
   * blocks them.
   */
  nextCommands?: string[];
  path: string;
}

export interface LoopVerification {
  nonBlockingReviewCheckouts?: string[];
  reachableAbsentPreserved?: string[];
  active: boolean;
  checkedAt: string;
  currentBaselineDigest: string | null;
  ok: boolean;
  runId: string | null;
  violations: LoopViolation[];
}

export type { SchemaName } from "./schema.ts";
