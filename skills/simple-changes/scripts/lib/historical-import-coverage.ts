import { sha256Json } from "./hash.ts";
import { runGit } from "./process.ts";
import { withReadOnlyGit } from "./read-only-git.ts";
import {
  type CoverageWaiver,
  executorIndependence,
  headCoverage,
  latestRecordedHead,
  type ReviewLedger,
  type RuntimeIdentity,
} from "./review-ledger.ts";

const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const POLICY_PATH = ".simple-changes-historical-imports.json";

interface TrustedPolicy {
  imports: string[];
  target: string;
}

const validImports = (imports: unknown): imports is string[] =>
  Array.isArray(imports) &&
  imports.length > 0 &&
  imports.length <= 200 &&
  imports.every((sha) => typeof sha === "string" && COMMIT.test(sha)) &&
  new Set(imports).size === imports.length;

/** Reads an opt-in only from the exact independently verified target, never source or working files. */
export const readHistoricalImportPolicy = (
  repository: string,
  target: string
): TrustedPolicy | null =>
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
    try {
      const record: unknown = JSON.parse(result.stdout);
      if (!record || typeof record !== "object" || Array.isArray(record)) {
        return null;
      }
      const { schemaVersion, imports } = record as Record<string, unknown>;
      if (
        Object.keys(record).length !== 2 ||
        schemaVersion !== 1 ||
        !validImports(imports)
      ) {
        return null;
      }
      return { imports: [...imports].sort(), target };
    } catch {
      return null;
    }
  });

export interface HistoricalCoverageAudit {
  approvalDigest: string;
  approvedBy: string;
  authorsDigest: string;
  head: string;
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
  input: IndependentCoverageInput,
  actor: RuntimeIdentity
): "known-contributor" | "known-independence-unproven" | null => {
  const proposal = input.ledger.proposals[input.proposal];
  const head = proposal?.heads[input.head];
  if (!(head && (actor.instance || actor.session))) {
    return "known-independence-unproven";
  }
  const known = Object.values(
    headCoverage(input.ledger, head.commits).recordedAuthors
  ).flat();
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
  | "historical-non-import-gap"
  | "historical-unapproved-import"
  | "historical-waiver-scope-mismatch"
  | "historical-waiver-unneeded";

type Decision =
  | { audit: HistoricalCoverageAudit | null; authorsDigest: string; ok: true }
  | { ok: false; reason: HistoricalCoverageRefusal };

const refuse = (reason: HistoricalCoverageRefusal): Decision => ({
  ok: false,
  reason,
});

const namedExactly = (waiver: CoverageWaiver, unknown: string[]): boolean =>
  validImports(waiver.unattributed) &&
  waiver.unattributed.length === unknown.length &&
  unknown.every((sha) => waiver.unattributed.includes(sha));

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
      : { audit: null, authorsDigest: coverage.authorsDigest, ok: true };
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
    waiverId: waiver.waiverId,
  };
  return {
    audit: { ...approved, approvalDigest: sha256Json(approved) },
    authorsDigest: coverage.authorsDigest,
    ok: true,
  };
};
