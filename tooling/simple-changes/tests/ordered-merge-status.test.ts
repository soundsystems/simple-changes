import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  captureInventory,
  compareSnapshots,
} from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  holdScopedUnit,
  loopLeasePath,
  recordShipmentScope,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { buildPreviewPlan } from "../../../skills/simple-changes/scripts/lib/planner.ts";
import { recordProposalSource } from "../../../skills/simple-changes/scripts/lib/proposal-sources.ts";
import {
  attestCommits,
  recordProposalAuthors,
  recordReviewAttempt,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import { runCli, shipRun } from "./gitlab-run-fixture.ts";
import { git, type TestRepository } from "./helpers.ts";

const fixtures: TestRepository[] = [];
afterEach(() => {
  for (const fixture of fixtures) {
    fixture.cleanup();
  }
  fixtures.length = 0;
});

const owner = "controller";

const scoped = async () => {
  const fixture = await shipRun((f) => fixtures.push(f), {
    configure(root) {
      git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      git(root, [
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/main",
      ]);
    },
    untouched: true,
  });
  const opening = captureInventory(fixture.root);
  const plan = buildPreviewPlan(
    opening,
    opening,
    compareSnapshots(opening, opening)
  );
  const [unit] = plan.units;
  if (!unit) {
    throw new Error("Expected one scoped fixture unit");
  }
  recordShipmentScope(fixture.root, fixture.runId, owner, plan);
  const status = (agent = owner) =>
    runCli(fixture.root, [
      "loop",
      "queue-status",
      "--run-id",
      fixture.runId,
      "--agent-id",
      agent,
      "--json",
    ]);
  return {
    ...fixture,
    common: opening.repository.commonGitDirectory,
    status,
    unit,
  };
};

test("real queue-status CLI reports GitLab serial fallback without dispatch or state change", async () => {
  const { common, status, unit } = await scoped();
  const active = loopLeasePath(common);
  const before = readFileSync(active, "utf8");
  const result = status();
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    hostedCI: "not-checked",
    liveTargetVerified: false,
    mergeAuthorized: false,
    mode: "preflight-only",
    providerReason: expect.stringContaining("source"),
    units: [{ status: "source-not-ready", unit: unit.id }],
  });
  expect(status("some-other-agent").exitCode).not.toBe(0);
  expect(readFileSync(active, "utf8")).toBe(before);
});

test("real queue-status CLI keeps held units out of the preflight cohort", async () => {
  const { root, runId, status, unit } = await scoped();
  const input = {
    agentId: owner,
    readinessEvidence: [`${unit.id}: failed review.`],
    reason: "Review needs changes",
    runId,
    unitId: unit.id,
  };
  const preview = holdScopedUnit(root, input);
  expect(preview.status).toBe("approval-required");
  const applied = holdScopedUnit(root, {
    ...input,
    approval: {
      approvalReference: "fixture:approved",
      approvedBy: "owner",
      observationDigest: preview.observationDigest,
    },
  });
  expect(applied.hold).not.toBeNull();
  const result = status();
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).units).toEqual([
    { status: "held", unit: unit.id },
  ]);
});

test.each(["unknown-provider", "held-unit"] as const)(
  "queue-status retains each scoped unit without a resolvable provider: %s",
  async (condition) => {
    const { common, root, runId, status, unit } = await scoped();
    if (condition === "held-unit") {
      const request = {
        agentId: owner,
        readinessEvidence: [`${unit.id}: fixture review observation`],
        reason: "Review needs changes",
        runId,
        unitId: unit.id,
      };
      const pending = holdScopedUnit(root, request);
      holdScopedUnit(root, {
        ...request,
        approval: {
          approvalReference: "fixture:approved",
          approvedBy: "owner",
          observationDigest: pending.observationDigest,
        },
      });
    }
    // Change only a synthetic checkout's local binding. This status does
    // not use the fixture provider or access this reserved invalid domain.
    git(root, [
      "remote",
      "set-url",
      "origin",
      "https://example.invalid/project",
    ]);
    const leasePath = loopLeasePath(common);
    const before = readFileSync(leasePath, "utf8");
    const result = status();
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      hostedCI: "not-checked",
      liveTargetVerified: false,
      mergeAuthorized: false,
      mode: "preflight-only",
      units: [
        {
          status: condition === "held-unit" ? "held" : "provider-unverified",
          unit: unit.id,
        },
      ],
    });
    expect(readFileSync(leasePath, "utf8")).toBe(before);
  }
);

test("real queue-status CLI requires exact accepted independent review, never treats it as current CI", async () => {
  const { common, openingHead, root, status, unit } = await scoped();
  git(root, ["add", "contact.ts"]);
  git(root, ["commit", "-m", "Local exact scoped head"]);
  const head = git(root, ["rev-parse", "HEAD"]);
  const environment = { CLAUDE_CODE_SESSION_ID: "sc55-author" };
  const proposalId = "group/project!7";
  attestCommits({
    agent: "model-alpha",
    commits: [head],
    environment,
    instance: "author-55",
    logicalId: owner,
    repositoryPath: root,
  });
  recordProposalAuthors({
    base: openingHead,
    environment,
    head,
    proposalId,
    repositoryPath: root,
  });
  recordProposalSource(common, {
    headSha: head,
    proposalId,
    recordedAt: new Date().toISOString(),
    remote: "origin",
    remoteBranch: "feature/55",
    sourceBranch: "main",
  });
  const before = status();
  expect(before.exitCode).toBe(0);
  expect(JSON.parse(before.stdout).units).toEqual([
    { proposal: proposalId, status: "review-not-current", unit: unit.id },
  ]);
  recordReviewAttempt({
    attemptId: randomUUID(),
    head,
    proposalId,
    receipt: {
      effort: "xhigh",
      effortSource: "configured",
      findingsCount: 0,
      requested: { effort: "xhigh", harness: "codex", model: "model-beta" },
      verdict: "clean",
      verified: {
        agent: "model-beta",
        harness: "codex",
        instance: "sc55-independent",
        session: "reviewer-55",
      },
    },
    repositoryPath: root,
  });
  const result = status();
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    hostedCI: "not-checked",
    liveTargetVerified: false,
    mergeAuthorized: false,
    units: [
      {
        proposal: proposalId,
        source: head,
        status: "preflight-only",
        unit: unit.id,
      },
    ],
  });
});
