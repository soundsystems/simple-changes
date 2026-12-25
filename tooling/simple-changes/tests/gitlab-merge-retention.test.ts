import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { guardedGitLabRetention } from "../../../skills/simple-changes/scripts/lib/gitlab-merge-retention.ts";
import { captureInventory } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import { guardProposalPublish } from "../../../skills/simple-changes/scripts/lib/proposal-publish-guard.ts";
import type { LoopLease } from "../../../skills/simple-changes/scripts/lib/types.ts";
import { evaluateCommand } from "../../merge-gate/exec-guard.ts";
import { receiptPath } from "../../merge-gate/merge-gate.ts";
import { createTestRepository, git } from "./helpers.ts";

const head = "1".repeat(40);
const base = "2".repeat(40);
const project = "fixture/project";
const origin = () => ({ hostname: "gitlab.com", project });
const approved = [
  "glab",
  "mr",
  "merge",
  "10",
  "--repo",
  "https://gitlab.com/fixture/project",
  "--sha",
  head,
  "--yes",
  "--auto-merge=false",
  "--remove-source-branch=false",
];
const coverage = {
  branches: { ledgerDigest: "digest", pages: [] },
  proposalStates: ["closed", "merged", "open"] as const,
  proposals: { ledgerDigest: "digest", pages: [] },
};
const lease: Pick<
  LoopLease,
  | "mode"
  | "openingRemoteInventory"
  | "ownerAgentId"
  | "primaryCheckout"
  | "targetRef"
  | "targetRevision"
> = {
  mode: "integrate",
  openingRemoteInventory: {
    branches: [
      {
        classification: "open-proposal",
        disposition: "preserved-open-proposal",
        evidence: [],
        finalHeadRevision: head,
        initialHeadRevision: head,
        name: "feature/x",
        obsoleteProof: null,
        proposals: [{ headRevision: head, objectId: "10", state: "open" }],
        protected: false,
      },
    ],
    finalBranchCount: 2,
    finalCoverage: coverage,
    finalInventoryComplete: true,
    initialBranchCount: 2,
    initialCoverage: coverage,
    initialInventoryComplete: true,
    observedAt: "2026-01-01T00:00:00Z",
    project,
    provider: "gitlab",
    schemaVersion: 1,
    targetBranch: "main",
    targetRevision: base,
  },
  ownerAgentId: "controller",
  primaryCheckout: "/fixture",
  targetRef: "origin/main",
  targetRevision: base,
};

test("retention gate requires an explicit immediate command and an exact canonical project", () => {
  const never = () => {
    throw new Error("provider must not have been called");
  };
  for (const flag of [
    "--auto-merge=false",
    "--remove-source-branch=false",
    "--yes",
  ]) {
    expect(() =>
      guardedGitLabRetention(
        approved.filter((s) => s !== flag),
        lease,
        "controller",
        {},
        origin,
        never
      )
    ).toThrow("No merge was started");
  }
  expect(() =>
    guardedGitLabRetention(
      approved,
      lease,
      "controller",
      { GITLAB_HOST: "foreign" },
      origin,
      never
    )
  ).toThrow("No merge was started");
  expect(() =>
    guardedGitLabRetention(
      approved,
      lease,
      "controller",
      {},
      () => ({ hostname: "gitlab.com", project: "another/project" }),
      never
    )
  ).toThrow("No merge was started");
});

test("policy and observation failure both refuse before a child may start", () => {
  expect(() =>
    guardedGitLabRetention(
      approved,
      lease,
      "controller",
      {},
      origin,
      () => "deletion-configured"
    )
  ).toThrow("removal policy is on");
  expect(() =>
    guardedGitLabRetention(
      approved,
      lease,
      "controller",
      {},
      origin,
      () => "unverified"
    )
  ).toThrow("did not prove retention");
});

test("the post-check is independent and never requests rerunning an uncertain merge", () => {
  const phases: Array<string | undefined> = [];
  const environment = { PATH: "/fixture/bin" };
  const checkout = "/fixture/linked";
  const post = guardedGitLabRetention(
    approved,
    lease,
    "controller",
    environment,
    origin,
    (request, _transport, _clock, phase) => {
      expect(request.environment).toBe(environment);
      expect(request).toMatchObject({
        base,
        branch: "main",
        head,
        iid: 10,
        sourceBranch: "feature/x",
        workingDirectory: checkout,
      });
      phases.push(phase);
      return phase === "after-merge" ? "unverified" : "retention-observed";
    },
    checkout
  );
  expect(post).not.toBeNull();
  expect(() => post?.()).toThrow("before any retry");
  expect(phases).toEqual([undefined, "after-merge"]);
});

test("Queue, Sweep and delegated authors cannot use retention proof to gain merge authority", () => {
  const never = () => {
    throw new Error("provider must not have been called");
  };
  for (const mode of ["queue", "sweep"] as const) {
    expect(() =>
      guardedGitLabRetention(
        approved,
        { ...lease, mode },
        "controller",
        {},
        origin,
        never
      )
    ).toThrow("No merge was started");
  }
  expect(() =>
    guardedGitLabRetention(approved, lease, "author", {}, origin, never)
  ).toThrow("No merge was started");
});

test.each([
  { args: ["mr", "accept", "10"] },
  { args: ["mr", "--repo", "fixture/project", "merge", "10"] },
  { args: ["--repo=fixture/project", "mr", "merge", "10"] },
  { args: ["-R", "fixture/project", "mr", "merge", "10"] },
])(
  "recognizes a documented but noncanonical merge route %# before permitting any dispatch",
  ({ args }) => {
    const never = () => {
      throw new Error("provider must not have been called");
    };
    expect(() =>
      guardedGitLabRetention(
        ["glab", ...args],
        lease,
        "controller",
        {},
        origin,
        never
      )
    ).toThrow("No merge was started");
  }
);

test("one exact URL, receipt, pinned head and both retention checks compose without a provider child", () => {
  const fixture = createTestRepository();
  const { root } = fixture;
  try {
    const target = git(root, ["rev-parse", "main"]);
    git(root, [
      "remote",
      "add",
      "origin",
      "https://gitlab.com/fixture/project.git",
    ]);
    git(root, ["update-ref", "refs/remotes/origin/main", target]);
    git(root, ["switch", "-c", "feature/x"]);
    git(root, ["commit", "--allow-empty", "-m", "feature"]);
    const revision = git(root, ["rev-parse", "HEAD"]);
    const inventory = captureInventory(root);
    const active = structuredClone(lease);
    const opening = active.openingRemoteInventory;
    const source = opening?.branches[0];
    if (!(opening && source)) {
      throw new Error("missing opening fixture");
    }
    active.primaryCheckout = root;
    active.targetRevision = target;
    opening.targetRevision = target;
    source.finalHeadRevision = revision;
    source.initialHeadRevision = revision;
    source.proposals = [
      { headRevision: revision, objectId: "10", state: "open" },
    ];
    const command = approved.map((word) => (word === head ? revision : word));
    const gate = (argv: string[]) =>
      evaluateCommand(argv, {
        cwd: root,
        projects: ["123", project],
        targets: ["main"],
      });
    expect(gate(command).reason).toContain("no passing");
    const path = receiptPath(inventory.repository.commonGitDirectory, revision);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        command: "bun run check",
        exitCode: 0,
        finishedAt: "2026-01-01T00:00:00Z",
        head: revision,
        schemaVersion: 1,
      })
    );
    expect(gate(command).allow).toBe(true);
    // The 0.52.0 controller still needs its own explicit retention proof
    // after the tracked gate has validated the route and receipt.
    expect(() =>
      guardedGitLabRetention(
        command,
        active,
        "controller",
        {},
        undefined,
        () => "unverified"
      )
    ).toThrow("did not prove retention");
    const phases: string[] = [];
    const post = guardedGitLabRetention(
      command,
      active,
      "controller",
      {},
      undefined,
      (request, _transport, _clock, phase) => {
        expect(request).toMatchObject({
          base: target,
          branch: "main",
          head: revision,
          iid: 10,
          project,
          sourceBranch: "feature/x",
        });
        phases.push(phase ?? "before-merge");
        return "retention-observed";
      }
    );
    expect(post).not.toBeNull();
    guardProposalPublish(command, inventory, {}, active);
    post?.();
    expect(phases).toEqual(["before-merge", "after-merge"]);
    for (const bad of [
      [...command, "--sha", revision],
      [...command, "--remove-source-branch"],
      command.filter((word) => word !== "--auto-merge=false"),
      command.map((word) => word.replace("gitlab.com", "gitlab.invalid")),
      command.map((word) => word.replace("fixture/project", "other/project")),
      command.map((word) => (word === revision ? revision.slice(0, 12) : word)),
    ]) {
      expect(gate(bad).allow).toBe(false);
    }
    for (const changed of [
      { targetRef: "origin/other" },
      { targetRevision: revision },
    ]) {
      expect(() =>
        guardedGitLabRetention(
          command,
          { ...active, ...changed },
          "controller",
          {},
          undefined,
          () => {
            throw new Error("unexpected provider request");
          }
        )
      ).toThrow("No merge was started");
    }
    const raw = [
      "glab",
      "api",
      "projects/123/merge_requests/10/merge",
      "-X",
      "PUT",
      "-f",
      `sha=${revision}`,
    ];
    expect(gate(raw).allow).toBe(false);
    expect(() => guardProposalPublish(raw, inventory, {}, active)).toThrow(
      "controlled proposal"
    );
  } finally {
    fixture.cleanup();
  }
});
