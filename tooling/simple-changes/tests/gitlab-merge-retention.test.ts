import { expect, test } from "bun:test";
import { guardedGitLabRetention } from "../../../skills/simple-changes/scripts/lib/gitlab-merge-retention.ts";
import type { LoopLease } from "../../../skills/simple-changes/scripts/lib/types.ts";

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
  const post = guardedGitLabRetention(
    approved,
    lease,
    "controller",
    {},
    origin,
    (request, _transport, _clock, phase) => {
      expect(request).toMatchObject({
        base,
        branch: "main",
        head,
        iid: 10,
        sourceBranch: "feature/x",
      });
      phases.push(phase);
      return phase === "after-merge" ? "unverified" : "retention-observed";
    }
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
