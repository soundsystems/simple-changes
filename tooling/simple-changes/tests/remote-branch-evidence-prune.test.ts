import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchGitLabRemoteInventory } from "../../../skills/simple-changes/scripts/adapters/gitlab-remote-inventory.ts";
import { captureInventory } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  closeLoopTargetEquivalent,
  endLoop,
  finalizeLoop,
  loopLeasePath,
  recoverPostCleanupLoop,
  startLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { pruneExpiredRemoteBranchEvidence } from "../../../skills/simple-changes/scripts/lib/loop-lease-remote.ts";
import {
  archiveRetentionPolicy,
  DEFAULT_POLICY,
} from "../../../skills/simple-changes/scripts/lib/policy.ts";
import { externalDeletionPinRef } from "../../../skills/simple-changes/scripts/lib/remote-branch-prune.ts";
import { buildRemoteInventory } from "../../../skills/simple-changes/scripts/lib/remote-inventory.ts";
import { observeWorktreeClaims } from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";
import { type FakeGitLoss, runWithFakeGit } from "./fake-git.ts";
import { branchRow, fakeGet } from "./fake-glab.ts";
import { runCli } from "./gitlab-run-fixture.ts";
import {
  createTestRepository,
  expectedWorkDirectoryWarning,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

setDefaultTimeout(120_000);

let repositories: TestRepository[] = [];
let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fixture of repositories) {
    fixture.cleanup();
  }
  repositories = [];
  for (const cleanup of cleanups.reverse()) {
    cleanup();
  }
  cleanups = [];
});

const DAY = 24 * 60 * 60 * 1000;
const RECORD = `${"a".repeat(64)}.json`;

const repository = (days?: unknown): TestRepository & { common: string } => {
  const fixture = createTestRepository();
  repositories.push(fixture);
  if (days !== undefined) {
    writeFixture(
      fixture.root,
      ".simple-changes.json",
      `${JSON.stringify({ ...DEFAULT_POLICY, archiveRetention: { days } }, null, 2)}\n`
    );
    git(fixture.root, ["add", ".simple-changes.json"]);
    git(fixture.root, ["commit", "-q", "-m", "Set the retention"]);
  }
  return {
    ...fixture,
    common: captureInventory(fixture.root, { skipWorktreeStatus: true })
      .repository.commonGitDirectory,
  };
};

/** A pin of another run, made `ageDays` ago by the time in its name. */
const pin = (root: string, runId: string, ageDays: number): string => {
  const head = git(root, ["rev-parse", "HEAD"]);
  const ref = externalDeletionPinRef(runId, head, Date.now() - ageDays * DAY);
  git(root, ["update-ref", ref, head]);
  return ref;
};

/** One record file of a run, modified `ageDays` ago. */
const record = (
  common: string,
  runId: string,
  ageDays: number,
  folder = "remote-branch-external-deletions",
  name = RECORD
): string => {
  const directory = join(common, "simple-changes", folder, runId);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, name);
  writeFileSync(path, "{}\n");
  const time = new Date(Date.now() - ageDays * DAY);
  utimesSync(path, time, time);
  return path;
};

/** A library module's path, quoted for a child script's import. */
const library = (name: string) =>
  JSON.stringify(
    fileURLToPath(
      new URL(
        `../../../skills/simple-changes/scripts/lib/${name}`,
        import.meta.url
      )
    )
  );

const retention = (days: unknown) =>
  archiveRetentionPolicy({ archiveRetention: { days } } as Parameters<
    typeof archiveRetentionPolicy
  >[0]);

describe("17. pins and records expire together", () => {
  test("records go only for runs that are over, with no pin left, once old enough; anything unexpected stays and is reported", () => {
    const { common, root } = repository();
    const live = startLoop(root, "controller", "integrate");
    const removed = [
      record(common, "run-over-0001", 4),
      record(common, "run-over-0001", 4, "remote-branch-orphaned-proposals"),
    ];
    const pinned = record(common, "run-pinned-0002", 4);
    pin(root, "run-pinned-0002", 1);
    const young = record(common, "run-young-0003", 1);
    const liveRecord = record(common, live.runId, 4);
    const current = record(common, "run-current-0004", 4);
    const odd = record(common, "run-odd-0005", 4, undefined, "notes.txt");
    const linked = join(
      common,
      "simple-changes",
      "remote-branch-external-deletions",
      "run-link-0006"
    );
    mkdirSync(linked, { recursive: true });
    symlinkSync(odd, join(linked, RECORD));
    const result = pruneExpiredRemoteBranchEvidence(
      root,
      common,
      "run-current-0004",
      retention(3)
    );
    const byPath = (left: string, right: string) => left.localeCompare(right);
    expect(result.records.removed.sort(byPath)).toEqual(removed.sort(byPath));
    for (const path of removed) {
      expect(existsSync(path)).toBe(false);
      // The run folder went once it was empty.
      expect(existsSync(join(path, ".."))).toBe(false);
    }
    for (const path of [
      pinned,
      young,
      liveRecord,
      current,
      odd,
      join(linked, RECORD),
    ]) {
      expect(existsSync(path)).toBe(true);
    }
    expect(result.records.errors).toEqual(
      expect.arrayContaining([
        `Kept ${odd}: not a record this runtime writes.`,
        `Kept ${join(linked, RECORD)}: not a record this runtime writes.`,
      ])
    );
  });

  test("pins of other runs go after the policy's days, younger ones and this run's stay", () => {
    const { common, root } = repository();
    const old = pin(root, "run-old-0001", 4);
    const young = pin(root, "run-young-0002", 2);
    const own = pin(root, "run-own-0003", 30);
    const result = pruneExpiredRemoteBranchEvidence(
      root,
      common,
      "run-own-0003",
      retention(3)
    );
    expect(result.pins).toEqual({ errors: [], removed: [old] });
    expect(
      git(root, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/simple-changes/external/",
      ])
        .split("\n")
        .sort()
    ).toEqual([own, young].sort());
  });

  test("17a. a pin listing lost or cut short never removes a record while its run's pin remains", () => {
    for (const mode of ["empty", "bytes:20"] as const) {
      for (const lost of [2, 4]) {
        const { common, root } = repository();
        const kept = record(common, "run-pinned-0001", 30);
        const young = pin(root, "run-pinned-0001", 1);
        const { reply } = runWithFakeGit(
          {
            body: `import { pruneExpiredRemoteBranchEvidence } from ${library("loop-lease-remote.ts")};
import { archiveRetentionPolicy } from ${library("policy.ts")};
const retention = archiveRetentionPolicy({ archiveRetention: { days: 3 } });
console.log(JSON.stringify(pruneExpiredRemoteBranchEvidence(${JSON.stringify(root)}, ${JSON.stringify(common)}, "run-current-0002", retention)));
`,
            flag: "for-each-ref",
            lost,
            mode,
          },
          (cleanup) => cleanups.push(cleanup)
        );
        const result = reply as ReturnType<
          typeof pruneExpiredRemoteBranchEvidence
        >;
        expect(existsSync(kept)).toBe(true);
        expect(result.records.removed).toEqual([]);
        expect(result.pins.removed).toEqual([]);
        expect(
          git(root, [
            "for-each-ref",
            "--format=%(refname)",
            "refs/simple-changes/external/",
          ])
        ).toBe(young);
        // An answer lost twice is refused and reported, never read as none.
        expect(result.pins.errors.join("\n")).toContain(
          "Refusing to act on a partial answer"
        );
        if (lost === 4) {
          expect(result.records.errors.join("\n")).toContain(
            "Kept the records of run-pinned-0001"
          );
        }
      }
    }
  });

  test("17c. a lost pin listing never removes a record while a ref that names no commit remains under its run", () => {
    for (const kind of ["blob", "tree"] as const) {
      for (const lost of [2, 4]) {
        const { common, root } = repository();
        const kept = record(common, "run-odd-0001", 30);
        const object =
          kind === "blob"
            ? git(root, ["hash-object", "-w", "--", "README.md"])
            : git(root, ["rev-parse", "HEAD^{tree}"]);
        const odd = "refs/simple-changes/external/run-odd-0001/odd";
        git(root, ["update-ref", odd, object]);
        const { reply } = runWithFakeGit(
          {
            body: `import { pruneExpiredRemoteBranchEvidence } from ${library("loop-lease-remote.ts")};
import { archiveRetentionPolicy } from ${library("policy.ts")};
const retention = archiveRetentionPolicy({ archiveRetention: { days: 3 } });
console.log(JSON.stringify(pruneExpiredRemoteBranchEvidence(${JSON.stringify(root)}, ${JSON.stringify(common)}, "run-current-0002", retention)));
`,
            flag: "for-each-ref",
            lost,
          },
          (cleanup) => cleanups.push(cleanup)
        );
        const result = reply as ReturnType<
          typeof pruneExpiredRemoteBranchEvidence
        >;
        expect(existsSync(kept)).toBe(true);
        expect(result.records.removed).toEqual([]);
        expect(git(root, ["rev-parse", "--verify", "--quiet", odd])).toBe(
          object
        );
        expect(result.pins.errors.join("\n")).toContain(
          "twice listed nothing while Git finds a ref there"
        );
        if (lost === 4) {
          expect(result.records.errors.join("\n")).toContain(
            "Kept the records of run-odd-0001"
          );
        }
      }
    }
  });

  test("17d. the question that confirms an empty pin listing finds a ref of any object type, and is refused when its own answer is lost or cut short", () => {
    const { root } = repository();
    const prefix = "refs/simple-changes/external/run-any-0001/";
    const head = git(root, ["rev-parse", "HEAD"]);
    git(root, ["tag", "-a", "-m", "Tag", "v-any"]);
    const objects = {
      blob: git(root, ["hash-object", "-w", "--", "README.md"]),
      commit: head,
      missing: "1".repeat(head.length),
      tag: git(root, ["rev-parse", "refs/tags/v-any"]),
      tree: git(root, ["rev-parse", "HEAD^{tree}"]),
    };
    const ask = (lost: number, mode: FakeGitLoss = "empty") =>
      runWithFakeGit(
        {
          body: `import { refUnderPrefixExists } from ${library("git-complete.ts")};
try {
  console.log(JSON.stringify(refUnderPrefixExists(${JSON.stringify(root)}, ${JSON.stringify(prefix)})));
} catch (error) {
  console.log(JSON.stringify(String(error)));
}
`,
          flag: "rev-parse",
          lost,
          mode,
        },
        (cleanup) => cleanups.push(cleanup)
      ).reply;
    expect(ask(0)).toBe(false);
    for (const [kind, object] of Object.entries(objects)) {
      const ref = `${prefix}${kind}/1`;
      if (kind === "missing") {
        // A ref whose object this clone lacks, written as Git stores one.
        const path = join(root, ".git", ref);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, `${object}\n`);
      } else {
        git(root, ["update-ref", ref, object]);
      }
      expect(ask(0)).toBe(true);
      git(root, ["update-ref", "-d", ref]);
      expect(ask(0)).toBe(false);
    }
    git(root, ["update-ref", `${prefix}blob/1`, objects.blob]);
    for (const mode of ["empty", "first-line", "bytes:20"] as const) {
      // Lost once, asked again; lost twice, refused.
      expect(ask(1, mode)).toBe(true);
      expect(ask(2, mode)).toContain(
        "twice gave an answer without the flag that ends it"
      );
    }
  });

  test("18. an invalid archiveRetention.days falls back to 14 days, with a note", () => {
    const { common, root } = repository();
    const fortnight = pin(root, "run-old-0001", 4);
    const result = pruneExpiredRemoteBranchEvidence(
      root,
      common,
      "run-x-0002",
      retention("three")
    );
    expect(result.pins.removed).toEqual([]);
    expect(result.notes.join("\n")).toContain("archiveRetention.days");
    expect(result.notes.join("\n")).toContain("using 14");
    expect(
      git(root, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/simple-changes/external/",
      ])
    ).toBe(fortnight);
  });

  test("finalize, close-equivalent, and loop end prune with the policy's retention, untouched Ship closes included; a close-equivalent replay prunes nothing again", () => {
    for (const close of [
      "finalize",
      "finalize-untouched",
      "close-equivalent",
      "end",
      "end-untouched",
    ] as const) {
      const { common, root } = repository(3);
      const untouched = close.endsWith("-untouched");
      if (untouched) {
        // A Ship run that starts dirty and changes nothing closes early.
        writeFixture(root, "contact.ts", "export const email = 1;\n");
      }
      const lease = startLoop(
        root,
        "controller",
        untouched ? "ship" : "integrate"
      );
      const old = pin(root, "run-old-0001", 4);
      const young = pin(root, "run-young-0002", 2);
      const oldRecord = record(common, "run-old-0001", 4);
      let result: {
        closedWithoutMutation?: unknown;
        expiredExternalDeletionPins?: { removed: string[] };
        expiredExternalDeletionRecords?: { removed: string[] };
      };
      if (close.startsWith("finalize")) {
        result = finalizeLoop(root, lease.runId, "controller", "Done.");
      } else if (close === "close-equivalent") {
        result = closeLoopTargetEquivalent(
          root,
          lease.runId,
          "controller",
          "user",
          "Already delivered."
        );
      } else {
        result = endLoop(root, lease.runId, "controller");
      }
      expect(Boolean(result.closedWithoutMutation)).toBe(untouched);
      expect(result.expiredExternalDeletionPins?.removed).toEqual([old]);
      expect(result.expiredExternalDeletionRecords?.removed).toEqual([
        oldRecord,
      ]);
      expect(
        git(root, [
          "for-each-ref",
          "--format=%(refname)",
          "refs/simple-changes/external/",
        ])
      ).toBe(young);
      if (close === "close-equivalent") {
        const later = pin(root, "run-later-0003", 4);
        const replay = closeLoopTargetEquivalent(
          root,
          lease.runId,
          "controller",
          "user",
          "Already delivered."
        );
        expect(replay.expiredExternalDeletionPins).toBeUndefined();
        expect(
          git(root, [
            "for-each-ref",
            "--format=%(refname)",
            "refs/simple-changes/external/",
          ])
            .split("\n")
            .sort()
        ).toEqual([later, young].sort());
      }
    }
  });

  test("17b. loop end and finalize report what an untouched close pruned", () => {
    for (const action of ["end", "finalize"] as const) {
      const { common, root } = repository(3);
      writeFixture(root, "contact.ts", "export const email = 1;\n");
      const lease = startLoop(root, "controller", "ship");
      const old = pin(root, "run-old-0001", 4);
      const oldRecord = record(common, "run-old-0001", 4);
      const closed = runCli(root, [
        "loop",
        action,
        "--run-id",
        lease.runId,
        "--agent-id",
        "controller",
        "--reason",
        "Nothing was changed.",
      ]);
      expect(closed.stderr).toBe(
        expectedWorkDirectoryWarning({ root, runId: lease.runId })
      );
      expect(closed.exitCode).toBe(0);
      expect(closed.stdout).toContain(`Closed ${lease.runId} without changing`);
      expect(closed.stdout).toContain(`Removed expired pin ${old}`);
      expect(closed.stdout).toContain(
        `Removed expired remote-branch record ${oldRecord}.`
      );
    }
  });

  test("recover-post-cleanup prunes after it closes", () => {
    const { common, root } = repository(3);
    git(root, ["remote", "add", "origin", "git@gitlab.com:group/project.git"]);
    const target = git(root, ["rev-parse", "HEAD"]);
    const snapshot = (observedAt: string) => ({
      ...buildRemoteInventory(
        fetchGitLabRemoteInventory(
          {
            hostname: "gitlab.com",
            output: "unused.json",
            project: "group/project",
            targetBranch: "main",
          },
          fakeGet({
            branches: [branchRow("main", target, true)],
            mergeRequests: [],
          })
        )
      ).receipt,
      observedAt,
    });
    const first = snapshot(new Date().toISOString());
    const lease = startLoop(root, "controller", "ship", first);
    finalizeLoop(
      root,
      lease.runId,
      "controller",
      "Remote reconciliation remains pending."
    );
    // A legacy run: its opening evidence is gone.
    const leasePath = loopLeasePath(common);
    const stored = JSON.parse(readFileSync(leasePath, "utf8")) as Record<
      string,
      unknown
    >;
    stored.openingRemoteInventory = undefined;
    stored.shipmentScopeRequired = false;
    stored.shipmentScope = undefined;
    writeFileSync(leasePath, `${JSON.stringify(stored, null, 2)}\n`);
    startLoop(root, "recovery-controller", "resume");
    const old = pin(root, "run-old-0001", 4);
    const observation = observeWorktreeClaims(root);
    const result = recoverPostCleanupLoop(
      root,
      lease.runId,
      "recovery-controller",
      {
        approvedBy: "user",
        authority: "close-only",
        firstClaimObservation: observation,
        firstFinalInventory: first,
        openingEvidenceUnavailableReason:
          "The legacy runtime did not persist the opening provider inventory.",
        project: "group/project",
        provider: "gitlab",
        reason: "Cleanup was already complete; close old bookkeeping only.",
        schemaVersion: 1,
        secondClaimObservation: {
          ...observation,
          observedAt: new Date(
            Date.parse(observation.observedAt) + 1
          ).toISOString(),
        },
        secondFinalInventory: snapshot(
          new Date(Date.parse(first.observedAt) + 1000).toISOString()
        ),
        targetBranch: "main",
        targetRevision: target,
      }
    );
    expect(result.expiredExternalDeletionPins?.removed).toEqual([old]);
  });
});
