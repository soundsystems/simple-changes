import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Json } from "../../../skills/simple-changes/scripts/lib/hash.ts";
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
import {
  recoveryHistoryDirectory,
  writeImmutableRecoveryEvent,
} from "../../../skills/simple-changes/scripts/lib/loop-lease-core.ts";
import { buildPreviewPlan } from "../../../skills/simple-changes/scripts/lib/planner.ts";
import { DEFAULT_POLICY } from "../../../skills/simple-changes/scripts/lib/policy.ts";
import {
  forkSyncFollowUps,
  inspectInstalledCopy,
  type ReleaseInstallReceipt,
  recordReleaseInstall,
} from "../../../skills/simple-changes/scripts/lib/release-install.ts";
import { validateSchema } from "../../../skills/simple-changes/scripts/lib/schema.ts";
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
  commitWithFile,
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

describe("skill release finalization reads real history", () => {
  const REPLACED_GUIDE = "# Guide replaced\n";
  type Delivered = ReturnType<typeof deliveredSkillRelease>;

  // The delivered release's stand-in: its parent, with other skill bytes.
  const standInFor = (fixture: Delivered): string =>
    commitWithFile(
      fixture.root,
      fixture.base,
      fixture.target,
      GUIDE,
      REPLACED_GUIDE,
      [`${fixture.target}^`]
    );

  /**
   * Writes the receipt `release-install` recorded before it read real
   * history: `tag` with `commit`, installed as the skill tree of `source`.
   */
  const writeReceipt = (
    fixture: Delivered,
    tag: string,
    commit: string,
    source: string
  ): void => {
    const tree = git(fixture.root, ["rev-parse", `${source}:skills/demo`]);
    const copy = inspectInstalledCopy(fixture.root, tree, fixture.install);
    if ("reason" in copy) {
      throw new Error(copy.reason);
    }
    const receipt = validateSchema<ReleaseInstallReceipt>(
      "release-install-receipt",
      {
        agentId: "controller",
        approvedBy: "user",
        forkSyncs: forkSyncFollowUps(undefined, "simple-changes", commit),
        install: { ...copy, path: fixture.install },
        kind: "release-install",
        recordedAt: new Date().toISOString(),
        repositoryKind: "skill",
        runId: fixture.lease.runId,
        schemaVersion: 1,
        skill: { name: "simple-changes", path: "skills/demo", tree },
        smoke: { command: [process.execPath, "--version"], exitCode: 0 },
        tag: { commit, name: tag },
      }
    );
    writeImmutableRecoveryEvent(
      join(
        recoveryHistoryDirectory(
          fixture.lease.commonGitDirectory,
          fixture.lease.runId
        ),
        `release-install-${sha256Json(receipt)}.json`
      ),
      receipt
    );
  };

  const installStatus = (fixture: Delivered) => {
    const { receipt } = fixture.finalize();
    return {
      deliveryStatus: receipt.deliveryStatus,
      reason: receipt.releaseInstall?.reason ?? "",
      status: receipt.releaseInstall?.status,
    };
  };

  test.each([false, true])(
    "an install of a replaced tag's tree is never recorded or verified, the replace ref removed: %p",
    async (removed) => {
      const fixture = deliveredSkillRelease("skill");
      git(fixture.root, ["replace", fixture.target, standInFor(fixture)]);
      installSkill(fixture.install, REPLACED_GUIDE);
      const recorded = await fixture.recordInstall("v1.0.0").then(
        () => "recorded",
        (error: Error) => error.message
      );
      expect(recorded).toContain("changed references/guide.md");
      if (removed) {
        git(fixture.root, ["replace", "-d", fixture.target]);
      }
      expect(installStatus(fixture)).toMatchObject({
        deliveryStatus: "unverified",
        status: "missing",
      });
    }
  );

  test.each([false, true])(
    "a receipt whose skill tree is not the tag's never verifies, the replace ref removed: %p",
    (removed) => {
      const fixture = deliveredSkillRelease("skill");
      const taggedTree = git(fixture.root, [
        "rev-parse",
        `${fixture.target}:skills/demo`,
      ]);
      const standIn = standInFor(fixture);
      installSkill(fixture.install, REPLACED_GUIDE);
      writeReceipt(fixture, "v1.0.0", fixture.target, standIn);
      git(fixture.root, ["replace", fixture.target, standIn]);
      if (removed) {
        git(fixture.root, ["replace", "-d", fixture.target]);
      }
      expect(installStatus(fixture)).toMatchObject({
        deliveryStatus: "unverified",
        reason: expect.stringContaining(
          `Tag v1.0.0 holds skills/demo as ${taggedTree}, not the recorded skill tree`
        ),
        status: "not-matching",
      });
    }
  );

  test.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    "a graft never verifies a release that does not contain the delivery, the graft removed: %p, the receipt written: %p",
    async (removed, written) => {
      const fixture = deliveredSkillRelease("skill");
      // `main` moves on; a release beside it, from before the delivery, is
      // grafted between the delivery and the new head.
      git(fixture.root, ["commit", "--allow-empty", "-m", "After delivery"]);
      const head = git(fixture.root, ["rev-parse", "HEAD"]);
      const before = git(fixture.root, ["rev-parse", `${fixture.target}^`]);
      const beside = commitWithFile(
        fixture.root,
        fixture.base,
        fixture.target,
        GUIDE,
        REPLACED_GUIDE,
        [before]
      );
      git(fixture.root, ["tag", "v1.1.0", beside]);
      writeFixture(
        fixture.lease.commonGitDirectory,
        "info/grafts",
        `${beside} ${fixture.target}\n${head} ${beside}\n`
      );
      installSkill(fixture.install, REPLACED_GUIDE);
      if (written) {
        writeReceipt(fixture, "v1.1.0", beside, beside);
      } else {
        const recorded = await fixture.recordInstall("v1.1.0").then(
          () => "recorded",
          (error: Error) => error.message
        );
        expect(recorded).toContain(`Tag v1.1.0 (${beside}) is not on`);
      }
      if (removed) {
        rmSync(join(fixture.lease.commonGitDirectory, "info", "grafts"));
      }
      expect(installStatus(fixture)).toMatchObject({
        deliveryStatus: "unverified",
        reason: written
          ? expect.stringContaining("does not contain this run's delivery")
          : expect.any(String),
        status: written ? "not-matching" : "missing",
      });
    }
  );
});
