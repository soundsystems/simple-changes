import { createPublicKey, verify } from "node:crypto";
import { publicationRange } from "./author-coverage.ts";
import { confirmedAbsent } from "./git-complete.ts";
import { sha256Json } from "./hash.ts";
import { runGit } from "./process.ts";
import { withReadOnlyGit } from "./read-only-git.ts";
import {
  type CoverageWaiver,
  executorIndependence,
  type HeadCoverage,
  headCoverage,
  latestRecordedHead,
  type ReviewLedger,
  type RuntimeIdentity,
} from "./review-ledger.ts";

const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const OWNER = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,99}$/u;
const APPROVAL_REF = /^[A-Za-z0-9][A-Za-z0-9_.:@/+#-]{0,199}$/u;
const PUBLIC_KEY = /^[A-Za-z0-9_-]{59}$/u;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/u;
const POLICY_PATH = ".simple-changes-historical-imports.json";
const POLICY_BLOB = /^100(?:644|755) blob [0-9a-f]+\t/u;

interface TrustedPolicy {
  imports: string[];
  owner: string;
  ownerPublicKey: string;
  target: string;
}

const validImports = (imports: unknown): imports is string[] =>
  Array.isArray(imports) &&
  imports.length > 0 &&
  imports.length <= 200 &&
  imports.every((sha) => typeof sha === "string" && COMMIT.test(sha)) &&
  new Set(imports).size === imports.length;

const parseTrustedPolicy = (
  raw: string,
  target: string
): TrustedPolicy | null => {
  try {
    const record: unknown = JSON.parse(raw);
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      return null;
    }
    const { schemaVersion, imports, owner, ownerPublicKey } = record as Record<
      string,
      unknown
    >;
    if (
      Object.keys(record).length !== 4 ||
      schemaVersion !== 1 ||
      !validImports(imports)
    ) {
      return null;
    }
    if (
      typeof owner !== "string" ||
      !OWNER.test(owner) ||
      typeof ownerPublicKey !== "string" ||
      !PUBLIC_KEY.test(ownerPublicKey)
    ) {
      return null;
    }
    return { imports: [...imports].sort(), owner, ownerPublicKey, target };
  } catch {
    return null;
  }
};

// Only a confirmed miss (undefined) permits ordinary waivers. A successful
// but empty listing can also be the lost answer for an existing policy.
const checkPolicyAbsence = (
  repository: string,
  target: string
): null | undefined => {
  try {
    return confirmedAbsent(repository, target, POLICY_PATH) ? undefined : null;
  } catch {
    return null;
  }
};

/** Reads an opt-in only from the exact independently verified target, never source or working files. */
export const readHistoricalImportPolicy = (
  repository: string,
  target: string
): TrustedPolicy | null | undefined =>
  withReadOnlyGit(() => {
    if (!COMMIT.test(target)) {
      return null;
    }
    const type = runGit(
      repository,
      ["--no-replace-objects", "cat-file", "-t", target],
      true
    );
    if (type.exitCode || type.stdout.trim() !== "commit") {
      return null;
    }
    const entry = runGit(
      repository,
      [
        "--no-replace-objects",
        "ls-tree",
        "--full-tree",
        target,
        "--",
        POLICY_PATH,
      ],
      true
    );
    if (entry.exitCode || entry.stderr) {
      return null;
    }
    if (!entry.stdout) {
      return checkPolicyAbsence(repository, target);
    }
    if (!POLICY_BLOB.test(entry.stdout)) {
      return null;
    }
    const path = `${target}:${POLICY_PATH}`;
    const size = runGit(
      repository,
      ["--no-replace-objects", "cat-file", "-s", path],
      true
    );
    if (
      size.exitCode ||
      Number(size.stdout) <= 0 ||
      Number(size.stdout) > 16_384
    ) {
      return null;
    }
    const result = runGit(
      repository,
      ["--no-replace-objects", "cat-file", "blob", path],
      true
    );
    if (result.exitCode || Buffer.byteLength(result.stdout) > 16_384) {
      return null;
    }
    return parseTrustedPolicy(result.stdout, target);
  }, true);

export interface HistoricalOwnerApproval {
  reference: string;
  signature: string;
}

export const hasHistoricalSignatureShape = (
  input: unknown
): input is HistoricalOwnerApproval => {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 2
  ) {
    return false;
  }
  const { reference, signature } = input as Record<string, unknown>;
  return (
    typeof reference === "string" &&
    APPROVAL_REF.test(reference) &&
    typeof signature === "string" &&
    SIGNATURE.test(signature)
  );
};

type SignedApproval = Omit<
  HistoricalCoverageAudit,
  "approvalDigest" | "waiverId" | "ownerApprovalRef"
>;

export const historicalOwnerApprovalDigest = (
  scope: SignedApproval,
  reference: string
): string =>
  sha256Json({
    domain: "simple-changes.historical-import-owner-approval.v1",
    reference,
    ...scope,
  });

export const verifiesHistoricalOwner = (
  policy: TrustedPolicy,
  scope: SignedApproval,
  approval: HistoricalOwnerApproval | undefined
): approval is HistoricalOwnerApproval => {
  if (
    !hasHistoricalSignatureShape(approval) ||
    policy.owner !== scope.approvedBy
  ) {
    return false;
  }
  try {
    const der = Buffer.from(policy.ownerPublicKey, "base64url");
    const signature = Buffer.from(approval.signature, "base64url");
    const key = createPublicKey({ format: "der", key: der, type: "spki" });
    return (
      key.asymmetricKeyType === "ed25519" &&
      der.toString("base64url") === policy.ownerPublicKey &&
      signature.toString("base64url") === approval.signature &&
      verify(
        null,
        Buffer.from(
          historicalOwnerApprovalDigest(scope, approval.reference),
          "ascii"
        ),
        key,
        signature
      )
    );
  } catch {
    return false;
  }
};

export interface HistoricalCoverageAudit {
  approvalDigest: string;
  approvedBy: string;
  authorsDigest: string;
  head: string;
  ownerApprovalRef: string;
  proposal: string;
  reason: string;
  target: string;
  unknownImports: string[];
  waiverId: string;
}

export interface IndependentCoverageInput {
  head: string;
  ledger: ReviewLedger;
  proposal: string;
  repository: string;
  target: string;
  waiverId: string | null;
}

/** A waiver cannot change the independently recorded contributors. */
export const knownContributorBlocker = (
  coverage: Extract<Decision, { ok: true }>,
  actor: RuntimeIdentity
): "known-contributor" | "known-independence-unproven" | null => {
  if (!(actor.instance || actor.session)) {
    return "known-independence-unproven";
  }
  const known = Object.values(coverage.recordedAuthors).flat();
  const results = known.map((author) => executorIndependence(actor, author));
  if (results.includes("same")) {
    return "known-contributor";
  }
  return results.includes("unknown") ? "known-independence-unproven" : null;
};

export type HistoricalCoverageRefusal =
  | "historical-approval-missing-or-stale"
  | "historical-authors-not-current"
  | "historical-imports-not-opted-in"
  | "historical-target-proof-unavailable"
  | "historical-owner-approval-unverified"
  | "historical-non-import-gap"
  | "historical-unapproved-import"
  | "historical-waiver-scope-mismatch"
  | "historical-waiver-unneeded";

type Decision =
  | {
      audit: HistoricalCoverageAudit | null;
      authorsDigest: string;
      ok: true;
      recordedAuthors: HeadCoverage["recordedAuthors"];
    }
  | { ok: false; reason: HistoricalCoverageRefusal };

const refuse = (reason: HistoricalCoverageRefusal): Decision => ({
  ok: false,
  reason,
});

const namedExactly = (waiver: CoverageWaiver, unknown: string[]): boolean =>
  validImports(waiver.unattributed) &&
  waiver.unattributed.length === unknown.length &&
  unknown.every((sha) => waiver.unattributed.includes(sha));

// Only a complete real Git range can establish who must be excluded from
// the handoff. Use the same ledger snapshot for the digest and both actors.
const verifiedCoverage = (
  input: IndependentCoverageInput,
  audit: HistoricalCoverageAudit | null
): Decision => {
  const record = input.ledger.proposals[input.proposal]?.heads[input.head];
  try {
    const { base, commits } = withReadOnlyGit(
      () => publicationRange(input.repository, input.target, input.head),
      true
    );
    if (
      record &&
      base === input.target &&
      JSON.stringify(commits) === JSON.stringify(record.commits)
    ) {
      const { authorsDigest, recordedAuthors } = headCoverage(
        input.ledger,
        commits
      );
      if (
        record.authorsDigest === authorsDigest &&
        (!audit || audit.authorsDigest === authorsDigest)
      ) {
        return { audit, authorsDigest, ok: true, recordedAuthors };
      }
    }
  } catch {
    // Incomplete local history cannot establish independent coverage.
  }
  return refuse("historical-authors-not-current");
};

/**
 * Recompute at review preflight, review recording, issue and execute.
 * This answers coverage only. Neither recorded waiver nor audit provides an
 * identity or any evidence of independent review / non-author execution.
 */
export const evaluateIndependentCoverage = (
  input: IndependentCoverageInput
): Decision => {
  const proposal = Object.hasOwn(input.ledger.proposals, input.proposal)
    ? input.ledger.proposals[input.proposal]
    : undefined;
  const record =
    proposal && Object.hasOwn(proposal.heads, input.head)
      ? proposal.heads[input.head]
      : undefined;
  if (
    !(proposal && record) ||
    latestRecordedHead(proposal) !== input.head ||
    record.base !== input.target
  ) {
    return refuse("historical-authors-not-current");
  }
  const coverage = headCoverage(input.ledger, record.commits);
  if (coverage.fullyCovered) {
    return input.waiverId
      ? refuse("historical-waiver-unneeded")
      : verifiedCoverage(input, null);
  }
  if (Object.keys(coverage.gaps).length) {
    return refuse("historical-non-import-gap");
  }
  const waiver = record.waivers.find(
    (item) => item.waiverId === input.waiverId
  );
  if (
    !waiver ||
    waiver.authorsDigest !== coverage.authorsDigest ||
    !waiver.approvedBy.trim() ||
    !waiver.reason.trim()
  ) {
    return refuse("historical-approval-missing-or-stale");
  }
  if (
    Object.keys(waiver.gaps).length ||
    !namedExactly(waiver, coverage.unattributed)
  ) {
    return refuse("historical-waiver-scope-mismatch");
  }
  const policy = readHistoricalImportPolicy(input.repository, input.target);
  if (!policy) {
    return refuse("historical-imports-not-opted-in");
  }
  if (coverage.unattributed.some((sha) => !policy.imports.includes(sha))) {
    return refuse("historical-unapproved-import");
  }
  const approved = {
    approvedBy: waiver.approvedBy,
    authorsDigest: coverage.authorsDigest,
    head: input.head,
    proposal: input.proposal,
    reason: waiver.reason,
    target: policy.target,
    unknownImports: [...coverage.unattributed].sort(),
  };
  if (!verifiesHistoricalOwner(policy, approved, waiver.ownerApproval)) {
    return refuse("historical-owner-approval-unverified");
  }
  const audit = {
    ...approved,
    ownerApprovalRef: waiver.ownerApproval.reference,
    waiverId: waiver.waiverId,
  };
  return verifiedCoverage(input, {
    ...audit,
    approvalDigest: sha256Json(audit),
  });
};
