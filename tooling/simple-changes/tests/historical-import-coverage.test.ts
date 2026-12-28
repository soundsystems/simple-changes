import { expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { which } from "bun";
import {
  sha256,
  sha256Json,
} from "../../../skills/simple-changes/scripts/lib/hash.ts";
import {
  evaluateIndependentCoverage,
  historicalOwnerApprovalDigest,
  type IndependentCoverageInput,
  knownContributorBlocker,
} from "../../../skills/simple-changes/scripts/lib/historical-import-coverage.ts";
import {
  consumeIndependentMergeTicket as consumeTicket,
  issueIndependentMergeTicket as issueTicket,
} from "../../../skills/simple-changes/scripts/lib/independent-merge-ledger.ts";
import {
  captureInventory,
  locateRepository,
} from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import { withLoopStateLock } from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { prepareProposalPublish } from "../../../skills/simple-changes/scripts/lib/proposal-publish-guard.ts";
import {
  type Attestation,
  evaluateReviewAcceptance,
  headCoverage,
  heldLoopLock,
  type ProposalHead,
  proposalWaiverCoversPublication,
  type ReviewAttempt,
  type ReviewLedger,
  recordReviewAttempt,
  reviewedProposalHeads,
  waiveProposalCoverage,
  writeReviewLedger,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import { runWithFakeGit } from "./fake-git.ts";
import { configDefaults } from "./fake-glab.ts";
import { createTestRepository, git, writeFixture } from "./helpers.ts";

const fixtureClock = () => 1000;
const issueIndependentMergeTicket = (
  directory: string,
  inspect: Parameters<typeof issueTicket>[1],
  clock = fixtureClock
) => issueTicket(directory, inspect, clock);
const consumeIndependentMergeTicket = (
  directory: string,
  id: string,
  inspect: Parameters<typeof consumeTicket>[2],
  clock = fixtureClock
) => consumeTicket(directory, id, inspect, clock);

const proposal = "gitlab:fixtures/imports!99";
const contributor: Attestation = {
  agent: "recorded-model",
  harness: "codex",
  instance: "contributor",
  logicalId: "maintainer",
  recordedAt: "2026-12-15T00:00:00Z",
  session: "contributor-session",
};

const stubProtectedProvider = (
  repo: string,
  directory: string,
  head: string,
  base: string
) => {
  git(repo, [
    "remote",
    "add",
    "origin",
    "https://gitlab.com/fixtures/imports.git",
  ]);
  git(repo, ["update-ref", "refs/remotes/origin/main", base]);
  git(repo, [
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  ]);
  const bin = join(directory, "protected-provider-fixture");
  mkdirSync(bin);
  const fake = join(bin, "glab");
  const reads = join(bin, "calls.txt");
  const exact = JSON.stringify({
    diff_refs: { base_sha: base, head_sha: head, start_sha: base },
    iid: 99,
    sha: head,
    source_branch: "feature",
    source_project_id: 17,
    state: "opened",
    target_branch: "main",
    target_project_id: 17,
  });
  const protectedRow = (protectedValue: boolean) =>
    JSON.stringify({
      commit: { id: base },
      name: "main",
      protected: protectedValue,
    });
  const setProtection = (protectedValue: boolean) => {
    writeFixture(
      bin,
      "glab",
      [
        "#!/bin/sh",
        '[ -z "$FIXTURE_CHECKOUT" ] || [ "$PWD" = "$FIXTURE_CHECKOUT" ] || exit 2',
        ': > "$GLAB_CONFIG_DIR/config-started"',
        configDefaults,
        'if [ "$1 $2 $3 $4" = "api --hostname gitlab.com --include" ]; then endpoint=$5',
        'elif [ "$1 $3 $4 $5 $6" = "api --hostname gitlab.com --method GET" ]; then endpoint=$2',
        "else exit 2; fi",
        `printf '%s\\n' "$endpoint" >> ${JSON.stringify(reads)}`,
        'case "$endpoint" in',
        `  user) body='{"id":22}';;`,
        `  projects/fixtures%2Fimports) body='{"id":17,"path_with_namespace":"fixtures/imports"}';;`,
        `  projects/17/merge_requests/99) body='${exact}';;`,
        `  projects/17/repository/branches/main) body='${protectedRow(protectedValue)}';;`,
        "  *) exit 2;;",
        "esac",
        'if [ "$6" = GET ]; then echo "$body"; exit 0; fi',
        String.raw`printf 'HTTP/1.1 200 OK\r\n\r\n%s' "$body"`,
        "",
      ].join("\n")
    );
    chmodSync(fake, 0o755);
  };
  setProtection(true);
  const previous = process.env.PATH;
  const priorConfig = process.env.GLAB_CONFIG_DIR;
  process.env.GLAB_CONFIG_DIR = bin;
  process.env.PATH = `${bin}${delimiter}${previous ?? ""}`;
  return {
    fake,
    providerReads: () => readFileSync(reads, "utf8"),
    restore: () => {
      if (priorConfig === undefined) {
        delete process.env.GLAB_CONFIG_DIR;
      } else {
        process.env.GLAB_CONFIG_DIR = priorConfig;
      }
      if (previous === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previous;
      }
    },
    setProtection,
  };
};

test("exact historical waiver is custody only, bound and recomputed under both handoff gates", async () => {
  const fixture = createTestRepository();
  try {
    const repo = fixture.root;
    const absent = git(repo, ["rev-parse", "HEAD"]);
    const imported: string[] = [];
    let tip = absent;
    for (const name of ["first", "second", "third"]) {
      tip = git(repo, ["commit-tree", "HEAD^{tree}", "-p", tip, "-m", name]);
      imported.push(tip);
    }
    const imports = [...imported].sort();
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
    const head = git(repo, [
      "commit-tree",
      git(repo, ["write-tree"]),
      "-p",
      target,
      "-p",
      tip,
      "-m",
      "Fixture attributed follow-up",
    ]);

    const ledger: ReviewLedger = {
      attestations: { [head]: [contributor] },
      proposals: {},
      replays: {},
      schemaVersion: 1,
    };
    const commits = [...imported, head];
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
    expect(() => waive(receipt)).toThrow(
      "protected-target proof is unavailable"
    );
    expect(record.waivers).toEqual([]);
    // A quarantined fixture for testing signature scope and refusal of
    // already-recorded historical evidence, not a controller-issued waiver.
    const waiverId = "4d3c144c-fe14-4ee1-b0be-e3f64022bd38";
    const waiver = {
      ...receipt,
      authorsDigest: current.authorsDigest,
      recordedAt: "2026-01-01T00:00:00.000Z",
      waiverId,
    };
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
    expect(knownContributorBlocker(allowed, contributor)).toBe(
      "known-contributor"
    );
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
    const { repositoryRoot: _, ...withoutRepository } = reviewInput;
    for (const input of [reviewInput, withoutRepository]) {
      expect(evaluateReviewAcceptance(input)).toMatchObject({
        acceptanceReason: "historical-target-proof-unavailable",
        accepted: false,
        coverageWaiverId: waiverId,
      });
    }
    const fullyCoveredLedger = {
      ...ledger,
      attestations: {
        ...ledger.attestations,
        ...Object.fromEntries(imports.map((sha) => [sha, [contributor]])),
      },
    };
    expect(
      evaluateReviewAcceptance({ ...reviewInput, ledger: fullyCoveredLedger })
    ).toMatchObject({ accepted: true, coverageWaiverId: null });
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
    expect(() => issueIndependentMergeTicket(common, snapshot)).toThrow(
      "historical-target-proof-unavailable"
    );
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
    expect(() => issueIndependentMergeTicket(common, snapshot)).toThrow(
      "historical-owner-approval-unverified"
    );
    waiver.reason = reason;

    const fourth = "5".repeat(40);
    commits.push(fourth);
    expect(() => issueIndependentMergeTicket(common, snapshot)).toThrow(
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
    expect(() => issueIndependentMergeTicket(common, snapshot)).toThrow(
      "historical-target-proof-unavailable"
    );
    // The file-backed POSIX stub exercises the production transport and
    // canonical remote without contacting a real provider.
    if (process.platform !== "win32") {
      const provider = stubProtectedProvider(repo, fixture.base, head, target);
      try {
        expect(which("glab", { PATH: process.env.PATH ?? "" })).toBe(
          provider.fake
        );
        // Model twelve seconds spent starting glab before any evidence.
        const marker = join(
          fixture.base,
          "protected-provider-fixture",
          "config-started"
        );
        const monotonic = spyOn(performance, "now").mockImplementation(() =>
          existsSync(marker) ? 12_000 : 0
        );
        try {
          expect(existsSync(marker)).toBe(false);
          expect(waive(receipt).status).toBe("recorded");
          expect(existsSync(marker)).toBe(true);
        } finally {
          monotonic.mockRestore();
        }
        const linked = join(fixture.base, "publication");
        git(repo, ["worktree", "add", "--detach", linked, head]);
        const range = {
          authorsDigest: current.authorsDigest,
          base: target,
          commits,
          head,
        };
        const publication = {
          environment: {
            FIXTURE_CHECKOUT: linked,
            GLAB_CONFIG_DIR: fixture.base,
            PATH: join(fixture.base, "protected-provider-fixture"),
          },
          glab: provider.fake,
          projectId: 17,
          targetRef: "refs/remotes/origin/main",
        };
        const publish = (binding: typeof publication) =>
          proposalWaiverCoversPublication(linked, proposal, range, binding);
        expect(publish(publication)).toBe(true);
        expect(publish({ ...publication, projectId: 18 })).toBe(false);
        const commands = await import(
          "../../../skills/simple-changes/scripts/lib/process.ts"
        );
        const remote = spyOn(commands, "runGitRemote").mockReturnValue({
          exitCode: 0,
          stderr: "",
          stdout: `${target}\trefs/heads/main\n${head}\trefs/heads/feature\n`,
        });
        try {
          const ready = prepareProposalPublish(
            [
              "glab",
              "mr",
              "update",
              "99",
              "--ready",
              "--repo",
              "fixtures/imports",
            ],
            captureInventory(linked),
            publication.environment
          );
          expect(ready.verify?.()).toBe(provider.fake);
          expect(remote).toHaveBeenCalledTimes(1);
        } finally {
          remote.mockRestore();
        }
        const readsBeforeRefusal = provider.providerReads();
        expect(proposalWaiverCoversPublication(linked, proposal, range)).toBe(
          false
        );
        expect(publish({ ...publication, glab: "different" })).toBe(false);
        expect(
          publish({ ...publication, targetRef: "refs/remotes/origin/other" })
        ).toBe(false);
        writeFixture(fixture.base, "config.yml", "subfolder: /other\n");
        expect(publish(publication)).toBe(false);
        expect(provider.providerReads()).toBe(readsBeforeRefusal);
        unlinkSync(join(fixture.base, "config.yml"));
        const verifyReview = (attemptId: string) =>
          recordReviewAttempt({
            attemptId,
            head,
            proposalId: proposal,
            receipt: {
              effort: "xhigh",
              effortSource: "configured",
              findingsCount: 0,
              requested: {
                effort: "xhigh",
                harness: "codex",
                model: "fixture",
              },
              verdict: "clean",
              verified: reviewer,
            },
            repositoryPath: repo,
          });
        expect(
          verifyReview("4d3c144c-fe14-4ee1-b0be-e3f64022bd39").attempt
        ).toMatchObject({
          accepted: true,
        });
        expect(evaluateReviewAcceptance(reviewInput)).toMatchObject({
          accepted: true,
          historicalCoverage: allowed.audit,
        });
        expect(() =>
          issueIndependentMergeTicket(common, () => ({
            ...snapshot(),
            binding: {
              ...snapshot().binding,
              targetRef: "refs/heads/elsewhere",
            },
          }))
        ).toThrow("historical-target-proof-unavailable");
        // The read-only provider fixture runs between the two clock samples.
        // Advance a deterministic clock instead of sleeping or making HTTP calls.
        const reads = provider.providerReads();
        expect(
          withLoopStateLock(common, "fixture offline heads", () =>
            reviewedProposalHeads(
              heldLoopLock(common, "fixture offline heads"),
              repo,
              {
                historicalProviderReads: "disabled",
                request: { harnesses: {}, roles: {}, schemaVersion: 1 },
              }
            )
          )
        ).toEqual({ heads: [], needRequest: [] });
        expect(provider.providerReads()).toBe(reads);
        const issueTimes = [1000, 2000];
        expect(() =>
          issueIndependentMergeTicket(
            common,
            snapshot,
            () => issueTimes.shift() ?? 2000
          )
        ).toThrow("handoff-expired");
        expect(issueTimes).toEqual([]);
        const directory = join(common, "simple-changes", "independent-merge");
        expect(readdirSync(directory)).toEqual([]);
        const carryReviewWaiver = () => ({
          ...snapshot(),
          coverage: { ...snapshot().coverage, waiverId: null },
        });
        expect(() =>
          issueIndependentMergeTicket(common, () => ({
            ...snapshot(),
            coverage: {
              ...snapshot().coverage,
              waiverId: "4d3c144c-fe14-4ee1-b0be-e3f64022bd41",
            },
          }))
        ).toThrow("historical-coverage-waiver-mismatch");
        expect(() =>
          issueIndependentMergeTicket(common, () => ({
            ...carryReviewWaiver(),
            binding: {
              ...snapshot().binding,
              reviewEvidence: "another-review",
            },
          }))
        ).toThrow("historical-approval-missing-or-stale");
        const id = issueIndependentMergeTicket(common, carryReviewWaiver);
        const refuseIncomplete = () => {
          expect(() =>
            issueIndependentMergeTicket(common, carryReviewWaiver)
          ).toThrow("historical-authors-not-current");
          expect(() =>
            consumeIndependentMergeTicket(common, id, carryReviewWaiver)
          ).toThrow("historical-authors-not-current");
        };
        record.commits = [...imported].reverse().concat(head);
        refuseIncomplete();
        record.commits = commits;
        record.authorsDigest = "f".repeat(64);
        refuseIncomplete();
        record.authorsDigest = current.authorsDigest;
        writeFixture(repo, ".git/shallow", `${tip}\n`);
        refuseIncomplete();
        unlinkSync(join(repo, ".git/shallow"));
        for (const invalid of [
          { ciCurrent: false, diagnostic: "ci-stale" },
          { diagnostic: "hold-active", holdClear: false },
        ]) {
          const { diagnostic, ...changed } = invalid;
          expect(() =>
            consumeIndependentMergeTicket(common, id, () => ({
              ...carryReviewWaiver(),
              evidence: { ...snapshot().evidence, ...changed },
            }))
          ).toThrow(diagnostic);
        }
        const consumeTimes = [1000, 1500];
        const shorterFreshWindow = () => {
          const observed = snapshot();
          return {
            ...observed,
            evidence: { ...observed.evidence, expiresAtMs: 1500 },
          };
        };
        expect(() =>
          consumeIndependentMergeTicket(
            common,
            id,
            shorterFreshWindow,
            () => consumeTimes.shift() ?? 1500
          )
        ).toThrow("handoff-expired");
        expect(consumeTimes).toEqual([]);
        expect(
          existsSync(join(directory, `ticket-v2-${sha256(id)}.spent`))
        ).toBe(false);
        provider.setProtection(false);
        expect(publish(publication)).toBe(false);
        expect(
          verifyReview("4d3c144c-fe14-4ee1-b0be-e3f64022bd40").attempt
        ).toMatchObject({
          acceptanceReason: "historical-target-proof-unavailable",
          accepted: false,
        });
        expect(evaluateReviewAcceptance(reviewInput)).toMatchObject({
          acceptanceReason: "historical-target-proof-unavailable",
          accepted: false,
        });
        expect(() =>
          consumeIndependentMergeTicket(common, id, snapshot)
        ).toThrow("historical-target-proof-unavailable");
        provider.setProtection(true);
        expect(
          consumeIndependentMergeTicket(common, id, carryReviewWaiver)
        ).toEqual(snapshot().binding);
      } finally {
        provider.restore();
      }
    }
  } finally {
    fixture.cleanup();
  }
}, 60_000);

test("ordinary unsigned gaps require confirmed policy absence or an unrelated policy", () => {
  const fixture = createTestRepository();
  try {
    const repo = fixture.root;
    const absent = git(repo, ["rev-parse", "HEAD"]);
    const imports = ["1".repeat(40), "2".repeat(40), "3".repeat(40)];
    const { publicKey } = generateKeyPairSync("ed25519");
    writeFixture(
      repo,
      ".simple-changes-historical-imports.json",
      JSON.stringify({
        imports,
        owner: "fixture-owner",
        ownerPublicKey: publicKey
          .export({ format: "der", type: "spki" })
          .toString("base64url"),
        schemaVersion: 1,
      })
    );
    git(repo, ["add", ".simple-changes-historical-imports.json"]);
    git(repo, ["commit", "-qm", "Fixture policy"]);
    const base = git(repo, ["rev-parse", "HEAD"]);
    writeFixture(repo, "ordinary.ts", "export const ordinary = true;\n");
    git(repo, ["add", "ordinary.ts"]);
    git(repo, ["commit", "-qm", "Fixture unrelated change"]);
    const head = git(repo, ["rev-parse", "HEAD"]);
    const source = "7".repeat(40);
    const replay = "8".repeat(40);
    const commits = [head, replay];
    const ledger: ReviewLedger = {
      attestations: { [head]: [contributor] },
      proposals: {},
      replays: {
        [replay]: {
          inheritedGaps: {
            uncoveredEdits: [replay],
            unresolvedSources: [source],
          },
          ownGaps: { uncoveredEdit: true, unresolvedSources: [source] },
          recordedAt: contributor.recordedAt,
          sources: [source],
          verification: "inconclusive",
        },
      },
      schemaVersion: 1,
    };
    const coverage = headCoverage(ledger, commits);
    expect(Object.keys(coverage.gaps)).not.toEqual([]);
    const branchReceipt: ProposalHead = {
      authorsDigest: coverage.authorsDigest,
      base,
      commits,
      copyAuthors: [],
      gaps: coverage.gaps,
      unattributed: coverage.unattributed,
      waivers: [],
    };
    ledger.proposals[proposal] = {
      attempts: [],
      heads: { [head]: branchReceipt },
    };
    const { commonGitDirectory: common } = locateRepository(repo).repository;
    withLoopStateLock(common, "fixture ordinary ledger", () =>
      writeReviewLedger(heldLoopLock(common, "fixture ordinary ledger"), ledger)
    );
    const recorded = waiveProposalCoverage({
      authorsDigest: coverage.authorsDigest,
      head,
      proposalId: proposal,
      receipt: {
        approvedBy: "fixture-owner",
        gaps: coverage.gaps,
        reason: "Unrelated ordinary coverage",
        unattributed: coverage.unattributed,
      },
      repositoryPath: repo,
    });
    expect(recorded.covers).toBe(true);
    branchReceipt.waivers = [recorded.waiver];
    const reviewInput = {
      adversarial: false,
      attempt: {
        headRevision: head,
        verdict: "clean" as const,
        verified: {
          agent: null,
          harness: "codex",
          instance: "another",
          session: "another",
        },
      },
      currentHead: head,
      ledger,
      proposalId: proposal,
      repairRequired: false,
      repositoryRoot: repo,
    };
    expect(evaluateReviewAcceptance(reviewInput)).toMatchObject({
      accepted: true,
      coverageWaiverId: recorded.waiver.waiverId,
    });
    branchReceipt.base = absent;
    expect(evaluateReviewAcceptance(reviewInput).accepted).toBe(true);
    if (process.platform === "win32") {
      return;
    }
    const modulePath = join(
      import.meta.dir,
      "../../../skills/simple-changes/scripts/lib/review-ledger.ts"
    );
    const cleanup: (() => void)[] = [];
    try {
      // Losing a present entry and losing confirmation of a genuine miss
      // must both hold the unsigned waiver.
      for (const [target, flag] of [
        [base, "ls-tree"],
        [absent, "cat-file --batch-check=%(objectname)"],
      ] as const) {
        branchReceipt.base = target;
        const { remaining, reply } = runWithFakeGit(
          {
            body: `import { evaluateReviewAcceptance } from ${JSON.stringify(modulePath)};
              console.log(JSON.stringify(evaluateReviewAcceptance(${JSON.stringify(reviewInput)})));`,
            flag,
            lost: 1,
          },
          (fn) => cleanup.push(fn)
        );
        expect(reply).toMatchObject({
          acceptanceReason: "historical-imports-not-opted-in",
          accepted: false,
        });
        expect(remaining).toBe(0);
      }
    } finally {
      for (const fn of cleanup) {
        fn();
      }
    }
  } finally {
    fixture.cleanup();
  }
});
