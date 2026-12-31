import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { linkSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import { fetchGitLabRemoteInventory } from "../../../skills/simple-changes/scripts/adapters/gitlab-remote-inventory.ts";
import {
  remoteInventoryDigest,
  splitRemoteBranchReconciliationInput,
  validateOpeningRemoteInventory,
  validateRemoteBranchReconciliation,
} from "../../../skills/simple-changes/scripts/lib/remote-branch-reconciliation.ts";
import {
  buildRemoteInventory,
  type RemoteInventoryPages,
} from "../../../skills/simple-changes/scripts/lib/remote-inventory.ts";
import {
  branchRow,
  fakeGet,
  installFakeGlab,
  mergeRequestRow,
} from "./fake-glab.ts";
import { fixtureEnvironment } from "./gitlab-run-fixture.ts";
import {
  createTestRepository,
  expectedWorkDirectoryWarning,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

setDefaultTimeout(30_000);

const SHA = {
  closed: "c".repeat(40),
  feature: "f".repeat(40),
  gone: "9".repeat(40),
  merged: "d".repeat(40),
  moved: "e".repeat(40),
  newcomer: "1".repeat(40),
  release: "2".repeat(40),
  target: "a".repeat(40),
  targetNext: "b".repeat(40),
};

const sha256 = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const openingPages = (): RemoteInventoryPages => ({
  branchPages: [
    {
      branches: [
        { headRevision: SHA.target, name: "main", protected: true },
        { headRevision: SHA.feature, name: "feat/open", protected: false },
      ],
      cursorIn: null,
      cursorOut: "2",
    },
    {
      branches: [
        { headRevision: SHA.closed, name: "old/closed", protected: false },
        { headRevision: SHA.release, name: "release/1", protected: true },
        { headRevision: SHA.merged, name: "fix/merged", protected: false },
      ],
      cursorIn: "2",
      cursorOut: null,
    },
  ],
  observedAt: "2026-10-08T10:00:00.000Z",
  project: "group/project",
  proposalPages: [
    {
      cursorIn: null,
      cursorOut: "2",
      proposals: [
        {
          headRevision: SHA.feature,
          objectId: "1",
          sourceBranch: "feat/open",
          state: "open",
        },
        {
          headRevision: SHA.gone,
          objectId: "2",
          sourceBranch: "deleted/long-ago",
          state: "merged",
        },
      ],
    },
    {
      cursorIn: "2",
      cursorOut: null,
      proposals: [
        {
          headRevision: SHA.closed,
          objectId: "3",
          sourceBranch: "old/closed",
          state: "closed",
        },
        {
          headRevision: SHA.merged,
          objectId: "4",
          sourceBranch: "fix/merged",
          state: "open",
        },
      ],
    },
  ],
  provider: "gitlab",
  schemaVersion: 1,
  targetBranch: "main",
});

// The provider merged MR !4 at its opening head and deleted fix/merged; main
// moved, feat/open moved, and a new branch arrived.
const finalPages = (): RemoteInventoryPages => ({
  branchPages: [
    {
      branches: [
        { headRevision: SHA.targetNext, name: "main", protected: true },
        { headRevision: SHA.moved, name: "feat/open", protected: false },
        { headRevision: SHA.closed, name: "old/closed", protected: false },
        { headRevision: SHA.release, name: "release/1", protected: true },
        { headRevision: SHA.newcomer, name: "feat/new", protected: false },
      ],
      cursorIn: null,
      cursorOut: null,
    },
  ],
  observedAt: "2026-10-08T11:00:00.000Z",
  project: "group/project",
  proposalPages: [
    {
      cursorIn: null,
      cursorOut: null,
      proposals: [
        {
          headRevision: SHA.moved,
          objectId: "1",
          sourceBranch: "feat/open",
          state: "open",
        },
        {
          headRevision: SHA.gone,
          objectId: "2",
          sourceBranch: "deleted/long-ago",
          state: "merged",
        },
        {
          headRevision: SHA.closed,
          objectId: "3",
          sourceBranch: "old/closed",
          state: "closed",
        },
        {
          headRevision: SHA.merged,
          objectId: "4",
          sourceBranch: "fix/merged",
          state: "merged",
        },
      ],
    },
  ],
  provider: "gitlab",
  schemaVersion: 1,
  targetBranch: "main",
});

describe("remote-inventory build", () => {
  test("keeps a named exact branch and preserves an unrelated approved deletion", () => {
    const opening = buildRemoteInventory(openingPages()).receipt;
    const resolveHolds = () => ({ byName: new Map(), byRevision: new Map() });
    const final = finalPages();
    final.branchPages[0]?.branches.push({
      headRevision: SHA.merged,
      name: "fix/merged",
      protected: false,
    });
    if (final.proposalPages[0]) {
      final.proposalPages[0].openProposalTargets = [
        { objectId: "1", targetBranch: "main" },
      ];
    }
    const scope = buildRemoteInventory(final, {
      opening,
      resolveHolds,
    }).summary.keepScopes?.find(({ name }) => name === "fix/merged");
    if (!scope) {
      throw new Error("expected keep scope for merged proposal");
    }
    const keep = {
      ...scope,
      approvedBy: "Owner",
      reason: "Keep this branch for handoff.",
    };
    const deletedBranches = [
      {
        evidence: ["Explicit separately approved containment."],
        name: "old/closed",
        obsoleteProof: "target-contains-head",
      },
    ];
    const decisions = {
      deletedBranches,
      keepBranches: [keep],
      schemaVersion: 1,
    };
    const kept = buildRemoteInventory(final, {
      decisions,
      opening,
      resolveHolds,
    });
    expect(kept.summary.intentionalKeeps).toEqual([keep]);
    expect(kept.summary.deletionProposals.map(({ name }) => name)).toEqual([
      "old/closed",
    ]);
    expect(
      kept.receipt.branches.find(({ name }) => name === keep.name)?.disposition
    ).toBe("preserved-ambiguous");

    // The ordinary unchanged-head target/MR checks, not mere presence, bind the keep.
    const moved = structuredClone(final);
    const branch = moved.branchPages[0]?.branches.find(
      ({ name }) => name === keep.name
    );
    const merged = moved.proposalPages[0]?.proposals.find(
      ({ objectId }) => objectId === "4"
    );
    if (!(branch && merged)) {
      throw new Error("complete fixture");
    }
    branch.headRevision = SHA.newcomer;
    merged.headRevision = SHA.newcomer;
    const movedResult = buildRemoteInventory(moved, {
      decisions,
      opening,
      resolveHolds,
    });
    expect(movedResult.summary.intentionalKeeps).toBeUndefined();
    expect(movedResult.summary.staleKeeps).toEqual([keep.name]);

    const newMr = structuredClone(final);
    newMr.proposalPages[0]?.proposals.push({
      headRevision: SHA.merged,
      objectId: "6",
      sourceBranch: keep.name,
      state: "closed",
    });
    const newMrResult = buildRemoteInventory(newMr, {
      decisions,
      opening,
      resolveHolds,
    });
    expect(newMrResult.summary.intentionalKeeps).toBeUndefined();
    expect(newMrResult.summary.staleKeeps).toEqual([keep.name]);
    expect(
      newMrResult.summary.deletionProposals.some(
        ({ name }) => name === keep.name
      )
    ).toBe(true);
    const retargeted = structuredClone(final);
    const currentTarget = retargeted.proposalPages[0]?.openProposalTargets?.[0];
    if (!currentTarget) {
      throw new Error("complete fixture");
    }
    currentTarget.targetBranch = keep.name;
    const retargetedResult = buildRemoteInventory(retargeted, {
      decisions,
      opening,
      resolveHolds,
    });
    expect(retargetedResult.summary.staleKeeps).toEqual([keep.name]);
    expect(
      retargetedResult.summary.heldBranches.some(
        ({ name }) => name === keep.name
      )
    ).toBe(true);

    const nowProtected = structuredClone(final);
    const protectedOpening = openingPages();
    for (const inventory of [nowProtected, protectedOpening]) {
      const match = inventory.branchPages
        .flatMap((page) => page.branches)
        .find(({ name }) => name === keep.name);
      if (match) {
        match.protected = true;
      }
    }
    expect(
      buildRemoteInventory(nowProtected, {
        decisions,
        opening: buildRemoteInventory(protectedOpening).receipt,
        resolveHolds,
      }).summary.staleKeeps
    ).toEqual([keep.name]);

    const incomplete = {
      ...final,
      proposalPages: final.proposalPages.map(
        ({ openProposalTargets: _, ...page }) => page
      ),
    };
    expect(
      buildRemoteInventory(incomplete, {
        decisions: { keepBranches: [keep], schemaVersion: 1 },
        opening,
        resolveHolds,
      }).summary.staleKeeps
    ).toEqual([keep.name]);

    expect(() =>
      buildRemoteInventory(final, {
        decisions: {
          ...decisions,
          deletedBranches: [{ ...deletedBranches[0], name: keep.name }],
        },
        opening,
        resolveHolds,
      })
    ).toThrow("conflicting or incomplete remote keep decision");
  });

  test("computes the opening cursors, accounted counts, and ledger digests the validator checks", () => {
    const { receipt, phase, summary } = buildRemoteInventory(openingPages());

    expect(phase).toBe("opening");
    expect(validateOpeningRemoteInventory(receipt)).toEqual(receipt);
    expect(receipt.targetRevision).toBe(SHA.target);
    expect(receipt.initialCoverage).toEqual(receipt.finalCoverage);
    expect(receipt.initialCoverage.branches.pages).toEqual([
      {
        cursorIn: null,
        cursorOut: "2",
        itemCount: 2,
        responseDigest: sha256(openingPages().branchPages[0]?.branches),
      },
      {
        cursorIn: "2",
        cursorOut: null,
        itemCount: 3,
        responseDigest: sha256(openingPages().branchPages[1]?.branches),
      },
    ]);
    // MR !2's branch is gone, so its page accounts one proposal, not two.
    expect(
      receipt.initialCoverage.proposals.pages.map((page) => page.itemCount)
    ).toEqual([1, 2]);
    const branchEntries = receipt.branches.map((branch) => ({
      headRevision: branch.initialHeadRevision,
      name: branch.name,
    }));
    expect(receipt.initialCoverage.branches.ledgerDigest).toBe(
      sha256({
        entryDigest: sha256(branchEntries),
        pageDigests: receipt.initialCoverage.branches.pages.map(
          (page) => page.responseDigest
        ),
      })
    );
    expect(
      Object.fromEntries(
        receipt.branches.map((branch) => [
          branch.name,
          `${branch.classification}/${branch.disposition}`,
        ])
      )
    ).toEqual({
      "feat/open": "open-proposal/preserved-open-proposal",
      "fix/merged": "open-proposal/preserved-open-proposal",
      main: "canonical-target/preserved-target",
      "old/closed": "ambiguous/preserved-ambiguous",
      "release/1": "protected/preserved-protected",
    });
    expect(summary).toMatchObject({ branches: 5, proposals: 3 });
  });

  test("builds the final ledger over both inventories from the exact opening", () => {
    const opening = buildRemoteInventory(openingPages()).receipt;
    const { receipt, summary } = buildRemoteInventory(finalPages(), {
      opening,
    });
    const split = splitRemoteBranchReconciliationInput(receipt);
    const validated = validateRemoteBranchReconciliation(
      split.receipt,
      split.ancestryProofs,
      split.supersessions
    );

    expect(remoteInventoryDigest(validated, "initial")).toBe(
      remoteInventoryDigest(opening, "final")
    );
    expect(receipt.initialCoverage).toEqual(opening.initialCoverage);
    expect(receipt.targetRevision).toBe(SHA.targetNext);
    expect(summary).toMatchObject({
      arrivedBranches: ["feat/new"],
      deletedBranches: ["fix/merged"],
      movedBranches: ["feat/open"],
    });
    const byName = new Map(
      receipt.branches.map((branch) => [branch.name, branch])
    );
    expect(byName.get("fix/merged")).toMatchObject({
      classification: "merged-obsolete",
      disposition: "deleted-merged",
      finalHeadRevision: null,
      obsoleteProof: "merged-proposal-head",
      proposals: [
        {
          headRevision: SHA.merged,
          objectId: "4",
          observedFinally: false,
          state: "open",
        },
        {
          headRevision: SHA.merged,
          objectId: "4",
          observedInitially: false,
          state: "merged",
        },
      ],
    });
    expect(byName.get("feat/open")).toMatchObject({
      classification: "ambiguous",
      disposition: "preserved-ambiguous",
      initialHeadRevision: SHA.feature,
    });
    expect(byName.get("feat/new")).toMatchObject({
      classification: "ambiguous",
      initialHeadRevision: null,
    });
    // Opening branches keep their opening order; the arrival comes last.
    expect(receipt.branches.map((branch) => branch.name)).toEqual([
      ...opening.branches.map((branch) => branch.name),
      "feat/new",
    ]);
  });

  test("adds merged-head ancestry for a proposal merged after a fast-forward", () => {
    const opening = buildRemoteInventory(openingPages()).receipt;
    const final = finalPages();
    const merged = final.proposalPages[0]?.proposals.find(
      (proposal) => proposal.objectId === "4"
    );
    if (!merged) {
      throw new Error("missing fixture proposal");
    }
    merged.headRevision = SHA.targetNext;

    const entry = buildRemoteInventory(final, {
      opening,
    }).receipt.branches.find((branch) => branch.name === "fix/merged");

    expect(entry?.mergedHeadAncestry).toEqual({
      initialHeadRevision: SHA.merged,
      mergedHeadRevision: SHA.targetNext,
      proposalObjectId: "4",
    });
  });

  test("records an unproven deletion as deleted outside the run until a decision names its proof", () => {
    const opening = buildRemoteInventory(openingPages()).receipt;
    const final = finalPages();
    const [page] = final.branchPages;
    if (!page) {
      throw new Error("missing fixture page");
    }
    page.branches = page.branches.filter(
      (branch) => branch.name !== "old/closed"
    );

    // Nothing proves it obsolete and the run never approved deleting it, so
    // the build records it as deleted outside the run, claiming nothing.
    const external = buildRemoteInventory(final, { opening });
    expect(
      external.receipt.branches.find((branch) => branch.name === "old/closed")
    ).toMatchObject({
      classification: "ambiguous",
      disposition: "deleted-proven-obsolete",
      externalDeletion: { lastHeadRevision: SHA.closed },
      finalHeadRevision: null,
      initialHeadRevision: SHA.closed,
      obsoleteProof: null,
    });
    expect(external.summary.deletedBranches).toEqual([
      "fix/merged",
      "old/closed",
    ]);
    expect(external.summary.externallyDeletedBranches).toEqual([
      { lastHeadRevision: SHA.closed, name: "old/closed" },
    ]);
    const externalSplit = splitRemoteBranchReconciliationInput(
      external.receipt
    );
    expect(externalSplit.externalDeletions).toEqual([
      { branch: "old/closed", lastHeadRevision: SHA.closed },
    ]);
    // Without its record, the same entry is refused, as an older runtime
    // that cannot read the record refuses it.
    expect(() =>
      validateRemoteBranchReconciliation(
        externalSplit.receipt,
        externalSplit.ancestryProofs,
        externalSplit.supersessions
      )
    ).toThrow("expected disposition preserved-ambiguous");
    expect(
      validateRemoteBranchReconciliation(
        externalSplit.receipt,
        externalSplit.ancestryProofs,
        externalSplit.supersessions,
        externalSplit.externalDeletions
      ).targetBranch
    ).toBe("main");
    const decided = buildRemoteInventory(final, {
      decisions: {
        deletedBranches: [
          {
            evidence: ["git merge-base --is-ancestor proves containment."],
            name: "old/closed",
            obsoleteProof: "target-contains-head",
          },
        ],
        schemaVersion: 1,
      },
      opening,
    });
    expect(
      decided.receipt.branches.find((branch) => branch.name === "old/closed")
    ).toMatchObject({
      classification: "closed-unmerged",
      disposition: "deleted-proven-obsolete",
      obsoleteProof: "target-contains-head",
    });
    const superseded = buildRemoteInventory(final, {
      decisions: {
        deletedBranches: [
          {
            evidence: ["The user approved the supersession."],
            name: "old/closed",
            supersession: {
              approvedBy: "user",
              initialHeadRevision: SHA.closed,
              reason: "Repackaged into main.",
              replacementRevisions: [SHA.targetNext],
            },
          },
        ],
        schemaVersion: 1,
      },
      opening,
    });
    const split = splitRemoteBranchReconciliationInput(superseded.receipt);
    expect(split.supersessions).toEqual([
      {
        approvedBy: "user",
        branch: "old/closed",
        initialHeadRevision: SHA.closed,
        reason: "Repackaged into main.",
        replacementRevisions: [SHA.targetNext],
      },
    ]);
    expect(() =>
      buildRemoteInventory(final, {
        decisions: {
          deletedBranches: [
            {
              evidence: ["Not deleted."],
              name: "feat/open",
              obsoleteProof: "target-contains-head",
            },
            {
              evidence: ["Contained."],
              name: "old/closed",
              obsoleteProof: "target-contains-head",
            },
          ],
          schemaVersion: 1,
        },
        opening,
      })
    ).toThrow("the decision for feat/open cannot approve deleting it");
    expect(() =>
      buildRemoteInventory(final, {
        decisions: {
          deletedBranches: [
            {
              evidence: ["Never existed."],
              name: "never/listed",
              obsoleteProof: "target-contains-head",
            },
            {
              evidence: ["Contained."],
              name: "old/closed",
              obsoleteProof: "target-contains-head",
            },
          ],
          schemaVersion: 1,
        },
        opening,
      })
    ).toThrow(
      "neither deleted during the run nor present in both inventories: never/listed"
    );
    const twice = {
      evidence: ["Contained."],
      name: "old/closed",
      obsoleteProof: "target-contains-head" as const,
    };
    expect(() =>
      buildRemoteInventory(final, {
        decisions: { deletedBranches: [twice, twice], schemaVersion: 1 },
        opening,
      })
    ).toThrow("each deleted branch may have only one decision");
  });

  test("the receipt validator also refuses a restarted page chain", () => {
    const { receipt } = buildRemoteInventory(openingPages());
    const restarted = structuredClone(receipt);
    for (const coverage of [
      restarted.initialCoverage,
      restarted.finalCoverage,
    ]) {
      coverage.branches.pages = coverage.branches.pages.map((page) => ({
        ...page,
        cursorIn: null,
        cursorOut: null,
      }));
    }
    expect(() => validateOpeningRemoteInventory(restarted)).toThrow(
      "pagination cursor chain is incomplete"
    );
  });

  test("refuses inconsistent pages instead of guessing", () => {
    const shifted = openingPages();
    shifted.branchPages[1]?.branches.push({
      headRevision: SHA.feature,
      name: "feat/open",
      protected: false,
    });
    expect(() => buildRemoteInventory(shifted)).toThrow("appears on two pages");

    const repeated = openingPages();
    repeated.proposalPages[1]?.proposals.push({
      headRevision: SHA.feature,
      objectId: "1",
      sourceBranch: "feat/open",
      state: "open",
    });
    expect(() => buildRemoteInventory(repeated)).toThrow(
      "proposal 1 appears twice"
    );

    const broken = openingPages();
    const [, second] = broken.branchPages;
    if (second) {
      second.cursorIn = "3";
    }
    expect(() => buildRemoteInventory(broken)).toThrow("does not continue");

    const noTarget = openingPages();
    noTarget.targetBranch = "trunk";
    expect(() => buildRemoteInventory(noTarget)).toThrow(
      "target branch trunk is not in the branch pages"
    );

    const opening = buildRemoteInventory(openingPages()).receipt;
    const openDeletion = finalPages();
    const [page] = openDeletion.branchPages;
    if (page) {
      page.branches = page.branches.filter(
        (branch) => branch.name !== "feat/open"
      );
    }
    expect(() => buildRemoteInventory(openDeletion, { opening })).toThrow(
      "still open"
    );

    const restarted = openingPages();
    const [ending, restarting] = restarted.branchPages;
    if (ending && restarting) {
      ending.cursorOut = null;
      restarting.cursorIn = null;
    }
    expect(() => buildRemoteInventory(restarted)).toThrow(
      "only the first page starts and only the last page ends"
    );

    for (const change of [
      { project: "group/other" },
      { provider: "github" },
      { targetBranch: "release/1" },
    ]) {
      expect(() =>
        buildRemoteInventory({ ...finalPages(), ...change }, { opening })
      ).toThrow("the opening inventory describes gitlab group/project main");
    }

    const orphanedOpen = openingPages();
    orphanedOpen.proposalPages[0]?.proposals.push({
      headRevision: SHA.gone,
      objectId: "9",
      sourceBranch: "vanished",
      state: "open",
    });
    expect(() => buildRemoteInventory(orphanedOpen)).toThrow(
      "proposal 9 is open on vanished, which no inventory lists"
    );
    const orphanedFinal = finalPages();
    orphanedFinal.proposalPages[0]?.proposals.push({
      headRevision: SHA.gone,
      objectId: "9",
      sourceBranch: "vanished",
      state: "open",
    });
    expect(() => buildRemoteInventory(orphanedFinal, { opening })).toThrow(
      "proposal 9 is open on vanished, which no inventory lists"
    );

    const reprotected = finalPages();
    const closed = reprotected.branchPages[0]?.branches.find(
      (branch) => branch.name === "old/closed"
    );
    if (closed) {
      closed.protected = true;
    }
    expect(() => buildRemoteInventory(reprotected, { opening })).toThrow(
      "changed protection"
    );
  });
});

describe("GitLab fetcher listing stability", () => {
  const main = branchRow("main", SHA.target, true);
  const options = {
    hostname: "gitlab.com",
    output: "unused.json",
    project: "group/project",
    targetBranch: "main",
  };

  test("reads again until two reads agree", () => {
    const calls: string[] = [];
    const pages = fetchGitLabRemoteInventory(
      options,
      fakeGet(
        {
          branches: [main],
          mergeRequests: [],
          // The first read sees a branch that is gone by the second.
          reads: [{ branches: [main, branchRow("gone", SHA.feature)] }],
        },
        calls
      )
    );
    expect(pages.branchPages[0]?.branches.map((branch) => branch.name)).toEqual(
      ["main"]
    );
    // Three reads of a project, a branch page, a merge request page, and
    // two counts each.
    expect(calls).toHaveLength(15);
  });

  test("refuses a listing that never settles", () => {
    const reads = [1, 2, 3, 4].map((iid) => ({
      mergeRequests: [
        mergeRequestRow(iid, "main", "opened", SHA.feature, "next"),
      ],
    }));
    expect(() =>
      fetchGitLabRemoteInventory(
        options,
        fakeGet({ branches: [main], mergeRequests: [], reads })
      )
    ).toThrow("changed between every one of 4 reads");
  });
});

describe("remote inventory through the CLI and a loop", () => {
  let repositories: TestRepository[] = [];
  afterEach(() => {
    for (const fixture of repositories) {
      fixture.cleanup();
    }
    repositories = [];
  });

  const cliPath = fileURLToPath(
    new URL(
      "../../../skills/simple-changes/scripts/simple-changes.ts",
      import.meta.url
    )
  );
  const decoder = new TextDecoder();
  const runCli = (cwd: string, args: string[]) => {
    const result = spawnSync([process.execPath, cliPath, ...args], {
      cwd,
      env: { ...process.env, SIMPLE_CHANGES_SKILL_ROOTS: "" },
      stderr: "pipe",
      stdout: "pipe",
    });
    return {
      exitCode: result.exitCode,
      stderr: decoder.decode(result.stderr),
      stdout: decoder.decode(result.stdout),
    };
  };

  test("loop start and reconcile-remote-branches accept built receipts unchanged", () => {
    const fixture = createTestRepository();
    repositories.push(fixture);
    const { root } = fixture;
    git(root, ["remote", "add", "origin", "git@gitlab.com:group/project.git"]);
    const base = git(root, ["rev-parse", "HEAD"]);
    git(root, ["switch", "-c", "fix/shipped"]);
    writeFixture(root, "shipped.txt", "opening head\n");
    git(root, ["add", "shipped.txt"]);
    git(root, ["commit", "-m", "Opening head"]);
    const initialHead = git(root, ["rev-parse", "HEAD"]);
    git(root, ["switch", "main"]);
    git(root, ["merge", "--ff-only", "fix/shipped"]);
    writeFixture(root, "shipped.txt", "fast-forwarded head\n");
    git(root, ["commit", "-am", "Fast-forward"]);
    const target = git(root, ["rev-parse", "HEAD"]);
    git(root, ["branch", "-f", "fix/shipped", initialHead]);

    const pages = (
      observedAt: string,
      branches: RemoteInventoryPages["branchPages"][number]["branches"],
      proposals: RemoteInventoryPages["proposalPages"][number]["proposals"]
    ): RemoteInventoryPages => ({
      branchPages: [{ branches, cursorIn: null, cursorOut: null }],
      observedAt,
      project: "group/project",
      proposalPages: [{ cursorIn: null, cursorOut: null, proposals }],
      provider: "gitlab",
      schemaVersion: 1,
      targetBranch: "main",
    });
    const openingPath = join(fixture.base, "opening-pages.json");
    writeFileSync(
      openingPath,
      JSON.stringify(
        pages(
          new Date().toISOString(),
          [
            { headRevision: target, name: "main", protected: true },
            {
              headRevision: initialHead,
              name: "fix/shipped",
              protected: false,
            },
            { headRevision: base, name: "kept", protected: false },
          ],
          [
            {
              headRevision: initialHead,
              objectId: "70",
              sourceBranch: "fix/shipped",
              state: "open",
            },
          ]
        )
      )
    );
    const openingReceipt = join(fixture.base, "opening.json");
    const built = runCli(root, [
      "remote-inventory",
      "build",
      "--pages",
      openingPath,
      "--output",
      openingReceipt,
      "--json",
    ]);
    expect(built.stderr).toBe("");
    expect(built.exitCode).toBe(0);
    expect(JSON.parse(built.stdout)).toMatchObject({
      output: openingReceipt,
      phase: "opening",
    });
    const started = runCli(root, [
      "loop",
      "start",
      "--mode",
      "integrate",
      "--agent-id",
      "controller",
      "--opening-remote-inventory",
      openingReceipt,
      "--json",
    ]);
    expect(started.stderr).toBe(expectedWorkDirectoryWarning({ root }));
    expect(started.exitCode).toBe(0);
    const { lease } = JSON.parse(started.stdout) as {
      lease: { openingRemoteInventory: unknown; runId: string };
    };
    expect(lease.openingRemoteInventory).toEqual(
      JSON.parse(readFileSync(openingReceipt, "utf8"))
    );

    const finalPath = join(fixture.base, "final-pages.json");
    writeFileSync(
      finalPath,
      JSON.stringify(
        pages(
          new Date(Date.now() + 1000).toISOString(),
          [
            { headRevision: target, name: "main", protected: true },
            { headRevision: base, name: "kept", protected: false },
          ],
          [
            {
              headRevision: target,
              objectId: "70",
              sourceBranch: "fix/shipped",
              state: "merged",
            },
          ]
        )
      )
    );
    const finalReceipt = join(fixture.base, "final.json");
    const finalBuild = runCli(root, [
      "remote-inventory",
      "build",
      "--pages",
      finalPath,
      "--opening-remote-inventory",
      openingReceipt,
      "--output",
      finalReceipt,
    ]);
    expect(finalBuild.stderr).toBe("");
    expect(finalBuild.exitCode).toBe(0);
    expect(finalBuild.stdout).toContain("Deleted during the run: fix/shipped");
    const reconciled = runCli(root, [
      "loop",
      "reconcile-remote-branches",
      "--run-id",
      lease.runId,
      "--agent-id",
      "controller",
      "--receipt",
      finalReceipt,
      "--json",
    ]);
    expect(reconciled.stderr).toBe("");
    expect(reconciled.exitCode).toBe(0);
  }, 60_000);

  test("--output never overwrites an input under another name", () => {
    const fixture = createTestRepository();
    repositories.push(fixture);
    const pages = join(fixture.base, "pages.json");
    writeFileSync(pages, JSON.stringify(openingPages()));
    const original = readFileSync(pages, "utf8");
    const hardLink = join(fixture.base, "hard.json");
    linkSync(pages, hardLink);
    const softLink = join(fixture.base, "soft.json");
    symlinkSync(pages, softLink);
    for (const output of [pages, hardLink, softLink]) {
      const result = runCli(fixture.root, [
        "remote-inventory",
        "build",
        "--pages",
        pages,
        "--output",
        output,
      ]);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("--output");
    }
    expect(readFileSync(pages, "utf8")).toBe(original);
  });

  test("glab's exit status must agree with GitLab's answer; only a 404 passes at exit 1", () => {
    const fixture = createTestRepository();
    repositories.push(fixture);
    // A glab that prints valid 200 answers while exiting 1 on every call.
    const fake = installFakeGlab(fixture.base, {
      branches: [branchRow("main", SHA.target, true)],
      exitCode: 1,
      mergeRequests: [],
    });
    expect(() =>
      fetchGitLabRemoteInventory({
        glab: fake.glab,
        hostname: "gitlab.com",
        output: join(fixture.base, "pages.json"),
        project: "group/project",
        targetBranch: "main",
      })
    ).toThrow("GitLab answered 200, and glab exited 1");
    expect(fake.calls()).toHaveLength(1);
    // A branch-absence 404 that glab reports as a success is not trusted.
    fake.update({
      branches: [branchRow("main", SHA.target, true)],
      exitCode: 0,
      mergeRequests: [],
    });
    expect(() =>
      fetchGitLabRemoteInventory({
        confirmAbsent: ["gone"],
        glab: fake.glab,
        hostname: "gitlab.com",
        output: join(fixture.base, "pages.json"),
        project: "group/project",
        targetBranch: "main",
      })
    ).toThrow("GitLab answered 404, and glab exited 0");
  });

  test("23d. the standalone fetcher names its host: --hostname is required, and every call passes it", () => {
    const fixture = createTestRepository();
    repositories.push(fixture);
    // Run from a self-managed GitLab's checkout, whose host glab would
    // otherwise pick for itself.
    git(fixture.root, [
      "remote",
      "add",
      "origin",
      "git@gitlab.example.com:group/project.git",
    ]);
    const fake = installFakeGlab(fixture.base, {
      branches: [branchRow("main", SHA.target, true)],
      mergeRequests: [],
    });
    const adapter = fileURLToPath(
      new URL(
        "../../../skills/simple-changes/scripts/adapters/gitlab-remote-inventory.ts",
        import.meta.url
      )
    );
    const output = join(fixture.base, "pages.json");
    const fetchFrom = (extra: string[]) =>
      spawnSync(
        [
          process.execPath,
          adapter,
          "--project",
          "group/project",
          "--target-branch",
          "main",
          "--output",
          output,
          ...extra,
        ],
        {
          cwd: fixture.root,
          env: fixtureEnvironment(fixture.root, {
            PATH: `${fake.bin}${delimiter}${process.env.PATH}`,
          }),
          stderr: "pipe",
          stdout: "pipe",
        }
      );
    const missing = fetchFrom([]);
    expect(missing.exitCode).toBe(2);
    expect(new TextDecoder().decode(missing.stderr)).toContain(
      "--hostname is required"
    );
    expect(fake.calls()).toEqual([]);
    const named = fetchFrom(["--hostname", "gitlab.com"]);
    expect(new TextDecoder().decode(named.stderr)).toBe("");
    expect(named.exitCode).toBe(0);
    expect(fake.calls().length).toBeGreaterThan(0);
    for (const call of fake.calls()) {
      expect(call.host).toBe("gitlab.com");
      expect(call.args.slice(0, 3)).toEqual([
        "api",
        "--hostname",
        "gitlab.com",
      ]);
    }
    // The pages record the host, which finalize checks against the
    // target remote's own before it uses them.
    expect(JSON.parse(readFileSync(output, "utf8")).hostname).toBe(
      "gitlab.com"
    );
    const invalid = fetchFrom(["--hostname", "-x"]);
    expect(invalid.exitCode).toBe(2);
    expect(new TextDecoder().decode(invalid.stderr)).toContain(
      "is not a GitLab host name"
    );
  });

  test("the GitLab fetcher pages read-only API calls into valid pages", () => {
    const fixture = createTestRepository();
    repositories.push(fixture);
    const branches = [
      ...Array.from({ length: 100 }, (_, index) =>
        branchRow(
          `branch-${String(index).padStart(3, "0")}`,
          index.toString(16).padStart(40, "0")
        )
      ),
      branchRow("main", SHA.target, true),
    ];
    const fake = installFakeGlab(fixture.base, {
      branches,
      mergeRequests: [
        mergeRequestRow(5, "branch-001", "locked", SHA.feature),
        {
          ...mergeRequestRow(8, "branch-002", "closed", null),
          target_branch: undefined,
        },
        mergeRequestRow(9, "branch-003", "merged", null),
        // A fork's open merge request into branch-004.
        mergeRequestRow(6, "main", "opened", SHA.merged, "branch-004", 99),
      ],
    });
    const pages = fetchGitLabRemoteInventory({
      glab: fake.glab,
      hostname: "gitlab.com",
      output: join(fixture.base, "pages.json"),
      project: "group/project",
      rawDirectory: join(fixture.base, "raw"),
      targetBranch: "main",
    });
    expect(pages.branchPages.map((page) => page.cursorOut)).toEqual([
      "2",
      null,
    ]);
    expect(pages.branchPages.map((page) => page.rawItemCount)).toEqual([
      100, 1,
    ]);
    expect(pages.branchPages[0]?.responseDigest).toBe(
      createHash("sha256")
        .update(readFileSync(join(fixture.base, "raw", "branches-1.json")))
        .digest("hex")
    );
    // A locked MR counts as open; a fork's MR names the fork's branch.
    expect(pages.proposalPages[0]?.proposals).toEqual([
      {
        headRevision: SHA.feature,
        objectId: "5",
        sourceBranch: "branch-001",
        state: "open",
      },
      // A null sha stays null rather than becoming a guess.
      {
        headRevision: null,
        objectId: "8",
        sourceBranch: "branch-002",
        state: "closed",
      },
      {
        headRevision: null,
        objectId: "9",
        sourceBranch: "branch-003",
        state: "merged",
      },
    ]);
    // Every open merge request names its target, a fork's included, and
    // the fork's row is named among the set-aside rows.
    expect(pages.proposalPages[0]?.openProposalTargets).toEqual([
      { objectId: "5", targetBranch: "main" },
      { objectId: "6", targetBranch: "branch-004" },
    ]);
    expect(pages.proposalPages[0]?.setAside).toEqual([
      { objectId: "6", reason: "fork", state: "open" },
    ]);
    expect(pages.listing).toEqual({
      branches: { advertisedTotal: 101 },
      perPage: 100,
      projectId: 7,
      proposals: { advertisedTotal: 4, openCount: 2 },
    });
    expect(buildRemoteInventory(pages).summary).toMatchObject({
      branches: 101,
      proposals: 3,
    });
    const log = fake.calls().map((call) => call.args);
    // Two full reads: the project, two branch pages, one merge request page,
    // and the two open counts.
    expect(log).toHaveLength(12);
    for (const args of log) {
      expect(args.slice(0, 4)).toEqual([
        "api",
        "--hostname",
        "gitlab.com",
        "--include",
      ]);
      expect(args.at(-1)?.startsWith("projects/group%2Fproject")).toBe(true);
      for (const forbidden of [
        "-X",
        "--method",
        "-f",
        "-F",
        "--input",
        "--paginate",
      ]) {
        expect(args).not.toContain(forbidden);
      }
    }
  });
});
