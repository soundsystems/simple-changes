import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureInventory,
  compareSnapshots,
} from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  finalizeLoop,
  readLoopLease,
  recordShipmentOutcome,
  recordShipmentScope,
  startLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { buildPreviewPlan } from "../../../skills/simple-changes/scripts/lib/planner.ts";
import { DEFAULT_POLICY } from "../../../skills/simple-changes/scripts/lib/policy.ts";
import { recordReleaseInstall } from "../../../skills/simple-changes/scripts/lib/release-install.ts";
import type {
  ChangePlan,
  ShipmentOutcomeReceipt,
} from "../../../skills/simple-changes/scripts/lib/types.ts";
import {
  claimWorktree,
  readWorktreeCoordination,
} from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";
import { runWithFakeGit } from "./fake-git.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

setDefaultTimeout(60_000);
const fixtures: TestRepository[] = [];
let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fixture of fixtures) {
    fixture.cleanup();
  }
  fixtures.length = 0;
  for (const cleanup of cleanups.reverse()) {
    cleanup();
  }
  cleanups = [];
});

const loopLeaseModule = fileURLToPath(
  new URL(
    "../../../skills/simple-changes/scripts/lib/loop-lease.ts",
    import.meta.url
  )
);

const SKILL = "---\nname: simple-changes\ndescription: Demo skill.\n---\n";
const GUIDE = "skills/demo/references/guide.md";

const installSkill = (directory: string, guide: string): void => {
  writeFixture(directory, "SKILL.md", SKILL);
  writeFixture(directory, "references/guide.md", guide);
};

/**
 * A repository with the given policy kind (or none) whose Ship run delivers
 * one change to the packaged skill, merged into `main` and tagged `v1.0.0`.
 * `v0.9.0` tags the release before the run. Nothing is installed yet. With
 * `removeKind`, the run also ships a policy without `repositoryKind`.
 */
const deliveredSkillRelease = (
  repositoryKind: string | null,
  { removeKind = false } = {}
) => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  writeFixture(
    fixture.root,
    ".simple-changes.json",
    `${JSON.stringify(
      repositoryKind ? { ...DEFAULT_POLICY, repositoryKind } : DEFAULT_POLICY,
      null,
      2
    )}\n`
  );
  writeFixture(fixture.root, "skills/demo/SKILL.md", SKILL);
  writeFixture(fixture.root, GUIDE, "# Guide 0.9\n");
  git(fixture.root, ["add", "."]);
  git(fixture.root, ["commit", "-m", "Release 0.9.0"]);
  git(fixture.root, ["tag", "-a", "v0.9.0", "-m", "Release 0.9.0"]);
  const author = join(fixture.base, "shipping");
  git(fixture.root, ["worktree", "add", "-b", "shipping", author]);
  writeFixture(author, GUIDE, "# Guide 1.0\n");
  if (removeKind) {
    writeFixture(
      author,
      ".simple-changes.json",
      `${JSON.stringify(DEFAULT_POLICY, null, 2)}\n`
    );
  }
  const lease = startLoop(author, "controller", "ship");
  const opening = captureInventory(author);
  const preview = buildPreviewPlan(
    opening,
    opening,
    compareSnapshots(opening, opening)
  );
  const plan: ChangePlan = {
    ...preview,
    units: preview.units
      .filter((unit) => unit.sourceWorktree === author)
      .map((unit) => ({
        ...unit,
        operations: ["commit"],
        requiredAuthority: ["local-write"],
      })),
  };
  recordShipmentScope(author, lease.runId, "controller", plan);
  git(author, ["add", "."]);
  git(author, ["commit", "-m", "Update the guide"]);
  git(fixture.root, ["merge", "--ff-only", "shipping"]);
  const target = git(fixture.root, ["rev-parse", "HEAD"]);
  git(fixture.root, ["tag", "-a", "v1.0.0", "-m", "Release 1.0.0"]);
  const outcome: ShipmentOutcomeReceipt = {
    additionalPaths: [],
    runId: lease.runId,
    schemaVersion: 1,
    targetRevision: target,
    units: plan.units.map((unit) => ({
      disposition: "delivered",
      evidence: ["Target contains the reviewed guide."],
      finalPaths: unit.paths.map((path) => ({
        entry: `100644:blob:${git(fixture.root, ["rev-parse", `${target}:${path}`])}`,
        path,
      })),
      originalPaths: [],
      summary: "Guide updated",
      unitId: unit.id,
    })),
  };
  recordShipmentOutcome(author, lease.runId, "controller", outcome);
  const install = join(fixture.base, "global-skills", "simple-changes");
  mkdirSync(install, { recursive: true });
  const recordInstall = (tag: string, forkDiscovery?: unknown) =>
    recordReleaseInstall({
      agentId: "controller",
      approvedBy: "user",
      ...(forkDiscovery === undefined ? {} : { forkDiscovery }),
      installPath: install,
      repositoryPath: author,
      runId: lease.runId,
      skillPath: "skills/demo",
      smoke: [process.execPath, "-e", "process.exit(0)"],
      tag,
    });
  const finalize = () =>
    finalizeLoop(author, lease.runId, "controller", "Close the release.");
  // Loses the kind `loop start` recorded, as a run opened before 0.34.0.
  const loseOpeningRecord = () =>
    rmSync(
      join(
        fixture.root,
        ".git",
        "simple-changes",
        "opening-repository-kind",
        `${lease.runId}.json`
      )
    );
  // Finalizes in a child whose Git fails every call naming `failFlag`.
  const finalizeWithFailingGit = (failFlag: string) =>
    runWithFakeGit(
      {
        body: `import { finalizeLoop } from ${JSON.stringify(loopLeaseModule)};
const result = finalizeLoop(${JSON.stringify(author)}, ${JSON.stringify(lease.runId)}, "controller", "Close the release.");
console.log(JSON.stringify({ deliveryStatus: result.receipt.deliveryStatus, outcome: result.outcome, releaseInstall: result.receipt.releaseInstall ?? null }));
`,
        failFlag,
        flag: "no-such-flag",
        lost: 0,
      },
      (cleanup) => cleanups.push(cleanup)
    ).reply as {
      deliveryStatus: string;
      outcome: string;
      releaseInstall: Record<string, unknown> | null;
    };
  return {
    ...fixture,
    author,
    finalize,
    finalizeWithFailingGit,
    install,
    lease,
    loseOpeningRecord,
    recordInstall,
    target,
  };
};

describe("skill release finalization", () => {
  test("closes a skill run without an install, reporting delivery unverified", () => {
    const fixture = deliveredSkillRelease("skill");
    const own = claimWorktree(
      fixture.root,
      "controller",
      fixture.author,
      "test"
    );
    const result = fixture.finalize();
    expect(result.outcome).toBe("completed");
    expect(result.blockers).toEqual([]);
    // The source reached the target, so its finished claim is released.
    expect(
      readWorktreeCoordination(fixture.root).claims.find(
        (claim) => claim.claimId === own.claimId
      )
    ).toMatchObject({ releaseReason: "shipped", state: "released" });
    expect(result.receipt.shipmentStatus).toBe("closed");
    expect(result.receipt.deliveryStatus).toBe("unverified");
    expect(result.receipt.targetRevision).toBe(fixture.target);
    expect(result.receipt.releaseInstall).toMatchObject({
      forkSyncs: null,
      receiptPath: null,
      repositoryKind: "skill",
      required: true,
      status: "missing",
      targetDelivery: "verified",
    });
    expect(result.receipt.releaseInstall?.reason).toContain(
      "No release install receipt was recorded in this run."
    );
    expect(readLoopLease(fixture.root)).toBeNull();
  });

  test("reports delivery verified once the release install is recorded", async () => {
    const fixture = deliveredSkillRelease("skill");
    installSkill(fixture.install, "# Guide 1.0\n");
    const recorded = await fixture.recordInstall("v1.0.0", {
      forks: [
        {
          name: "site-simple-changes",
          path: "/work/site/.agents/skills/site-simple-changes",
          pin: "0123abc",
          repository: { linkedWorktree: false, root: "/work/site" },
          runtimeLayout: "in-place",
        },
      ],
      roots: [],
      sources: [],
    });
    const result = fixture.finalize();
    expect(result.outcome).toBe("completed");
    expect(result.receipt.deliveryStatus).toBe("verified");
    expect(result.receipt.releaseInstall).toMatchObject({
      installPath: fixture.install,
      receiptPath: recorded.receiptPath,
      required: true,
      status: "verified",
      tag: "v1.0.0",
      targetDelivery: "verified",
    });
    // A pending fork sync is a named follow-up and never holds delivery.
    expect(result.receipt.releaseInstall?.forkSyncs?.pending).toEqual([
      {
        name: "site-simple-changes",
        path: "/work/site/.agents/skills/site-simple-changes",
        pin: "0123abc",
        repository: "/work/site",
      },
    ]);
  });

  test("an install of an older release, or one changed after its receipt, does not verify", async () => {
    const older = deliveredSkillRelease("skill");
    installSkill(older.install, "# Guide 0.9\n");
    await older.recordInstall("v0.9.0");
    const olderResult = older.finalize();
    expect(olderResult.outcome).toBe("completed");
    expect(olderResult.receipt.deliveryStatus).toBe("unverified");
    expect(olderResult.receipt.releaseInstall?.status).toBe("not-matching");
    expect(olderResult.receipt.releaseInstall?.reason).toContain(
      "does not contain this run's delivery"
    );

    const changed = deliveredSkillRelease("skill");
    installSkill(changed.install, "# Guide 1.0\n");
    await changed.recordInstall("v1.0.0");
    writeFixture(changed.install, "references/guide.md", "# Edited\n");
    const changedResult = changed.finalize();
    expect(changedResult.receipt.deliveryStatus).toBe("unverified");
    expect(changedResult.receipt.releaseInstall?.status).toBe("not-matching");
    expect(changedResult.receipt.releaseInstall?.reason).toContain(
      "changed references/guide.md"
    );
  });

  test("other kinds and a policy without the key keep today's receipt", async () => {
    for (const kind of [null, "application", "library"]) {
      const fixture = deliveredSkillRelease(kind);
      const result = fixture.finalize();
      expect(result.receipt.deliveryStatus).toBe("verified");
      expect("releaseInstall" in result.receipt).toBe(false);
    }
    // A recorded install is reported, but delivery never depends on it.
    const recorded = deliveredSkillRelease(null);
    installSkill(recorded.install, "# Guide 0.9\n");
    await recorded.recordInstall("v0.9.0");
    const result = recorded.finalize();
    expect(result.receipt.deliveryStatus).toBe("verified");
    expect(result.receipt.releaseInstall).toMatchObject({
      repositoryKind: null,
      required: false,
      status: "not-matching",
    });
  });

  test("removing skill during the run keeps the install rule it opened under", () => {
    const fixture = deliveredSkillRelease("skill", { removeKind: true });
    expect(
      readFileSync(`${fixture.root}/.simple-changes.json`, "utf8")
    ).not.toContain("repositoryKind");
    const result = fixture.finalize();
    expect(result.outcome).toBe("completed");
    expect(result.receipt.deliveryStatus).toBe("unverified");
    expect(result.receipt.releaseInstall).toMatchObject({
      openingRepositoryKind: "skill",
      repositoryKind: null,
      required: true,
      status: "missing",
      targetDelivery: "verified",
    });
    expect(result.receipt.releaseInstall?.reason).toContain(
      'The run opened while the policy named repositoryKind "skill"'
    );
  });

  test("without its opening record, the policy committed at the opening target decides", () => {
    const fixture = deliveredSkillRelease("skill", { removeKind: true });
    fixture.loseOpeningRecord();
    const result = fixture.finalize();
    expect(result.receipt.deliveryStatus).toBe("unverified");
    expect(result.receipt.releaseInstall).toMatchObject({
      openingRepositoryKind: "skill",
      repositoryKind: null,
      required: true,
    });
  });
  test("without its opening record, a failed read of the committed policy keeps the install rule", () => {
    const fixture = deliveredSkillRelease("skill", { removeKind: true });
    fixture.loseOpeningRecord();
    const result = fixture.finalizeWithFailingGit(
      `${fixture.lease.targetRevision}:.simple-changes.json`
    );
    expect(result.outcome).toBe("completed");
    expect(result.deliveryStatus).toBe("unverified");
    expect(result.releaseInstall).toMatchObject({
      openingRepositoryKind: "unknown",
      repositoryKind: null,
      required: true,
      status: "missing",
      targetDelivery: "verified",
    });
  });

  test("without its opening record, a committed policy without the key keeps today's receipt", () => {
    const fixture = deliveredSkillRelease(null);
    fixture.loseOpeningRecord();
    const result = fixture.finalize();
    expect(result.receipt.deliveryStatus).toBe("verified");
    expect("releaseInstall" in result.receipt).toBe(false);
  });
});
