import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Json } from "../../../skills/simple-changes/scripts/lib/hash.ts";
import {
  evaluateIndependentCoverage,
  historicalOwnerApprovalDigest,
  type IndependentCoverageInput,
  knownContributorBlocker,
} from "../../../skills/simple-changes/scripts/lib/historical-import-coverage.ts";
import {
  consumeIndependentMergeTicket,
  issueIndependentMergeTicket,
} from "../../../skills/simple-changes/scripts/lib/independent-merge-ledger.ts";
import { locateRepository } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import { withLoopStateLock } from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import {
  type Attestation,
  evaluateReviewAcceptance,
  headCoverage,
  heldLoopLock,
  type ProposalHead,
  type ReviewAttempt,
  type ReviewLedger,
  waiveProposalCoverage,
  writeReviewLedger,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import { createTestRepository, git, writeFixture } from "./helpers.ts";

const proposal = "gitlab:fixtures/imports!99";
const imports = ["1".repeat(40), "2".repeat(40), "3".repeat(40)];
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
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const ownerPublicKey = publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64url");

    writeFixture(
      repo,
      ".simple-changes-historical-imports.json",
      JSON.stringify({
        imports,
        owner: "fixture-owner",
        ownerPublicKey,
        schemaVersion: 1,
      })
    );
    git(repo, ["add", ".simple-changes-historical-imports.json"]);
    git(repo, ["commit", "-qm", "Fixture policy on trusted target"]);
    const target = git(repo, ["rev-parse", "HEAD"]);
    writeFixture(repo, "followup.ts", "export const followup = true;");
    git(repo, ["add", "followup.ts"]);
    git(repo, ["commit", "-qm", "Fixture attributed follow-up"]);
    const head = git(repo, ["rev-parse", "HEAD"]);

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
    const approvalScope = {
      approvedBy: "fixture-owner",
      authorsDigest: current.authorsDigest,
      head,
      proposal,
      reason: "Verified historical source import only",
      target,
      unknownImports: [...imports],
    };
    const reference = "fixture:approval-1";
    const signature = sign(
      null,
      Buffer.from(
        historicalOwnerApprovalDigest(approvalScope, reference),
        "ascii"
      ),
      privateKey
    ).toString("base64url");
    const record: ProposalHead = {
      authorsDigest: current.authorsDigest,
      base: target,
      commits,
      copyAuthors: [],
      gaps: current.gaps,
      unattributed: [...current.unattributed],
      waivers: [],
    };
    ledger.proposals[proposal] = { attempts: [], heads: { [head]: record } };
    const { commonGitDirectory: common } = locateRepository(repo).repository;
    withLoopStateLock(common, "fixture-ledger", () =>
      writeReviewLedger(heldLoopLock(common, "fixture-ledger"), ledger)
    );
    const receipt = {
      approvedBy: "fixture-owner",
      gaps: {},
      ownerApproval: { reference, signature },
      reason: approvalScope.reason,
      unattributed: [...imports],
    };
    const waive = (candidate: unknown) =>
      waiveProposalCoverage({
        authorsDigest: current.authorsDigest,
        head,
        proposalId: proposal,
        receipt: candidate,
        repositoryPath: repo,
      });
    expect(() => waive({ ...receipt, approvedBy: "forged" })).toThrow(
      "exact detached approval"
    );
    expect(() =>
      waive({
        ...receipt,
        ownerApproval: { reference, signature: "A".repeat(86) },
      })
    ).toThrow("exact detached approval");
    const recorded = waive(receipt);
    expect(recorded.status).toBe("recorded");
    expect(waive(receipt).status).toBe("unchanged");
    const { waiver } = recorded;
    const { waiverId } = waiver;
    record.waivers = [waiver];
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
    const { approvedBy, reason } = waiver;
    waiver.approvedBy = "unverified-owner";
    expect(evaluateIndependentCoverage(raw)).toMatchObject({
      reason: "historical-owner-approval-unverified",
    });
    waiver.approvedBy = approvedBy;
    const signed = waiver.ownerApproval;
    if (!signed) {
      throw new Error("missing exact signed approval");
    }
    signed.reference = "fixture:forged-approval";
    expect(evaluateIndependentCoverage(raw)).toMatchObject({
      reason: "historical-owner-approval-unverified",
    });
    signed.reference = reference;
    waiver.reason = "Changed approval";
    expect(() => consumeIndependentMergeTicket(common, id, snapshot)).toThrow(
      "historical-owner-approval-unverified"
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
    writeFixture(repo, ".simple-changes-historical-imports.json", "not-json");
    git(repo, ["add", ".simple-changes-historical-imports.json"]);
    git(repo, [
      "commit",
      "-qm",
      "Malformed policy must not downgrade to ordinary waiver",
    ]);
    record.base = git(repo, ["rev-parse", "HEAD"]);
    expect(evaluateReviewAcceptance(reviewInput)).toMatchObject({
      acceptanceReason: "historical-imports-not-opted-in",
      accepted: false,
    });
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
}, 60_000);
