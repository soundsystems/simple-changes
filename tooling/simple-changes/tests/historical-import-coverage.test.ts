import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Json } from "../../../skills/simple-changes/scripts/lib/hash.ts";
import {
  evaluateIndependentCoverage,
  type IndependentCoverageInput,
  knownContributorBlocker,
} from "../../../skills/simple-changes/scripts/lib/historical-import-coverage.ts";
import {
  consumeIndependentMergeTicket,
  issueIndependentMergeTicket,
} from "../../../skills/simple-changes/scripts/lib/independent-merge-ledger.ts";
import { locateRepository } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  type Attestation,
  evaluateReviewAcceptance,
  headCoverage,
  type ReviewAttempt,
  type ReviewLedger,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import { createTestRepository, git, writeFixture } from "./helpers.ts";

const proposal = "gitlab:fixtures/imports!99";
const waiverId = "6ae1dbba-66d0-4a49-9c95-eb4029d0facc";
const imports = ["1".repeat(40), "2".repeat(40), "3".repeat(40)];
const head = "4".repeat(40);
const contributor: Attestation = {
  agent: "recorded-model",
  harness: "codex",
  instance: "contributor",
  logicalId: "maintainer",
  recordedAt: "2026-12-15T00:00:00Z",
  session: "contributor-session",
};

test("exact historical waiver is custody only, bound and recomputed under both handoff gates", () => {
  const fixture = createTestRepository();
  try {
    const repo = fixture.root;
    const absent = git(repo, ["rev-parse", "HEAD"]);
    writeFixture(
      repo,
      ".simple-changes-historical-imports.json",
      JSON.stringify({ imports, schemaVersion: 1 })
    );
    git(repo, ["add", ".simple-changes-historical-imports.json"]);
    git(repo, ["commit", "-qm", "Fixture policy on trusted target"]);
    const target = git(repo, ["rev-parse", "HEAD"]);
    const ledger: ReviewLedger = {
      attestations: { [head]: [contributor] },
      proposals: {},
      replays: {},
      schemaVersion: 1,
    };
    const commits = [...imports, head];
    const current = headCoverage(ledger, commits);
    expect(current.fullyCovered).toBe(false);
    expect(current.unattributed).toEqual(imports);
    const waiver = {
      approvedBy: "fixture-owner",
      authorsDigest: current.authorsDigest,
      gaps: {},
      reason: "Verified historical source import only",
      recordedAt: "2026-12-15T00:00:00Z",
      unattributed: [...imports],
      waiverId,
    };
    const record = {
      ...current,
      base: target,
      commits,
      copyAuthors: [],
      waivers: [waiver],
    };
    ledger.proposals[proposal] = { attempts: [], heads: { [head]: record } };
    const raw: IndependentCoverageInput = {
      head,
      ledger,
      proposal,
      repository: repo,
      target,
      waiverId,
    };
    const allowed = evaluateIndependentCoverage(raw);
    expect(allowed).toMatchObject({
      audit: {
        approvedBy: "fixture-owner",
        authorsDigest: current.authorsDigest,
        head,
        proposal,
        target,
        unknownImports: imports,
        waiverId,
      },
      ok: true,
    });
    expect(headCoverage(ledger, commits).unattributed).toEqual(imports);
    expect(knownContributorBlocker(raw, contributor)).toBe("known-contributor");
    expect(
      evaluateIndependentCoverage({
        ...raw,
        proposal: "gitlab:fixtures/imports!100",
      })
    ).toMatchObject({ reason: "historical-authors-not-current" });
    expect(
      evaluateIndependentCoverage({ ...raw, head: imports[0] ?? "" })
    ).toMatchObject({ reason: "historical-authors-not-current" });
    expect(
      evaluateIndependentCoverage({ ...raw, waiverId: "unknown" })
    ).toMatchObject({ reason: "historical-approval-missing-or-stale" });

    if (!(allowed.ok && allowed.audit)) {
      throw new Error("invalid fixture waiver");
    }
    const reviewer = {
      agent: null,
      harness: "codex",
      instance: "external-reviewer",
      session: "external-reviewer",
    };
    const reviewInput = {
      adversarial: false,
      attempt: {
        headRevision: head,
        verdict: "clean" as const,
        verified: reviewer,
      },
      currentHead: head,
      ledger,
      proposalId: proposal,
      repairRequired: false,
      repositoryRoot: repo,
    };
    const accepted = evaluateReviewAcceptance(reviewInput);
    expect(accepted).toMatchObject({
      accepted: true,
      coverageWaiverId: waiverId,
      historicalCoverage: allowed.audit,
    });
    expect(
      evaluateReviewAcceptance({
        ...reviewInput,
        attempt: { ...reviewInput.attempt, verified: contributor },
      })
    ).toMatchObject({
      acceptanceReason: "reviewer-not-independent",
      accepted: false,
    });
    const checked: ReviewAttempt = {
      acceptanceReason: null,
      accepted: true,
      attemptId: "4d3c144c-fe14-4ee1-b0be-e3f64022bd37",
      authorsDigest: current.authorsDigest,
      coverageWaiverId: waiverId,
      effort: "medium",
      effortSource: "configured",
      extensions: { historicalImportCoverage: allowed.audit },
      findingsCount: 0,
      headRevision: head,
      recordedAt: waiver.recordedAt,
      requested: { effort: "medium", harness: "codex", model: "fixture" },
      verdict: "clean",
      verified: reviewer,
    };
    ledger.proposals[proposal]?.attempts.push(checked);
    const snapshot = () => ({
      binding: {
        checkout: repo,
        ciEvidence: "ci",
        controllerSession: "controller",
        executorSession: "external-executor",
        head,
        holdEvidence: "hold",
        proposal,
        reviewEvidence: sha256Json(checked),
        run: "run",
        shipmentUnit: "unit",
        target,
        targetRef: "refs/heads/main",
      },
      coverage: raw,
      evidence: {
        action: "provider-merge",
        checkoutMatches: true,
        ciCurrent: true,
        controllerMatches: true,
        effectiveMode: "ship",
        expiresAtMs: 2000,
        headMatches: true,
        holdClear: true,
        independent: true,
        legacyContinuationAudited: false,
        nowMs: 1000,
        proposalMatches: true,
        reviewCurrent: true,
        scopeMatches: true,
        targetGuard: "atomic-expected-target" as const,
        targetMatches: true,
      },
      executor: {
        agent: null,
        harness: "codex",
        instance: "external-executor",
        session: "external-executor",
      },
      reviewer,
    });
    const { commonGitDirectory: common } = locateRepository(repo).repository;
    expect(() =>
      issueIndependentMergeTicket(common, () => ({
        ...snapshot(),
        reviewer: contributor,
      }))
    ).toThrow("reviewer-known-contributor");
    expect(() =>
      issueIndependentMergeTicket(common, () => ({
        ...snapshot(),
        evidence: { ...snapshot().evidence, independent: false },
      }))
    ).toThrow("independence-unproven");
    const id = issueIndependentMergeTicket(common, snapshot);
    const saved = JSON.parse(
      readFileSync(
        join(common, "simple-changes", "independent-merge", id),
        "utf8"
      )
    );
    expect(saved.coverage.audit).toEqual(allowed.audit);
    expect(() =>
      consumeIndependentMergeTicket(common, id, () => ({
        ...snapshot(),
        evidence: { ...snapshot().evidence, holdClear: false },
      }))
    ).toThrow("hold-active");
    expect(() =>
      consumeIndependentMergeTicket(common, id, () => ({
        ...snapshot(),
        evidence: { ...snapshot().evidence, ciCurrent: false },
      }))
    ).toThrow("ci-stale");
    expect(() =>
      consumeIndependentMergeTicket(common, id, () => ({
        ...snapshot(),
        executor: { ...contributor, session: "external-executor" },
      }))
    ).toThrow("executor-known-contributor");
    ledger.replays[head] = {
      inheritedGaps: { uncoveredEdits: [head], unresolvedSources: [] },
      ownGaps: { uncoveredEdit: true, unresolvedSources: [] },
      recordedAt: waiver.recordedAt,
      sources: [...imports],
      verification: "inconclusive",
    };
    expect(evaluateIndependentCoverage(raw)).toMatchObject({
      reason: "historical-non-import-gap",
    });
    delete ledger.replays[head];
    const { reason } = waiver;
    waiver.reason = "Changed approval";
    expect(() => consumeIndependentMergeTicket(common, id, snapshot)).toThrow(
      "historical-coverage-evidence-changed"
    );
    waiver.reason = reason;

    const fourth = "5".repeat(40);
    commits.push(fourth);
    expect(() => consumeIndependentMergeTicket(common, id, snapshot)).toThrow(
      "historical-approval-missing-or-stale"
    );
    waiver.authorsDigest = headCoverage(ledger, commits).authorsDigest;
    expect(evaluateIndependentCoverage(raw)).toMatchObject({
      reason: "historical-waiver-scope-mismatch",
    });
    waiver.unattributed.push(fourth);
    expect(evaluateIndependentCoverage(raw)).toMatchObject({
      reason: "historical-unapproved-import",
    });
    waiver.unattributed.pop();
    commits.pop();
    waiver.authorsDigest = current.authorsDigest;
    record.base = absent;
    expect(
      evaluateIndependentCoverage({ ...raw, target: absent })
    ).toMatchObject({ reason: "historical-imports-not-opted-in" });
    record.base = target;
    expect(consumeIndependentMergeTicket(common, id, snapshot)).toEqual(
      snapshot().binding
    );
    expect(() => consumeIndependentMergeTicket(common, id, snapshot)).toThrow(
      "handoff-used"
    );
  } finally {
    fixture.cleanup();
  }
});
