import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  FINALIZATION_BLOCKER_PATTERNS,
  type FinalizationBlockerKind,
  finalizationBlockerKind,
  finalizationNextStep,
  type NextStepContext,
  REMOTE_ATTEMPT_MARKERS,
  type RemoteAttemptBlockerKind,
  type RemoteAttemptFailureKind,
  remoteAttemptBlockerKind,
  remoteAttemptSentence,
} from "../../../skills/simple-changes/scripts/lib/finalization-next-step.ts";
import {
  captureInventory,
  compareSnapshots,
} from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import type { FinalizationLocalTarget } from "../../../skills/simple-changes/scripts/lib/local-target-sync.ts";
import {
  finalizeLoop,
  grantLoopOverride,
  loopLeasePath,
  loopReplanStatus,
  recordShipmentScope,
  startLoop,
  verifyLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { buildPreviewPlan } from "../../../skills/simple-changes/scripts/lib/planner.ts";
import type {
  LoopLease,
  LoopVerification,
} from "../../../skills/simple-changes/scripts/lib/types.ts";
import {
  createTestRepository,
  fixtureWord,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

// The finalized-run tests spawn Git; the runner's `--timeout` bounds each.
setDefaultTimeout(60_000);

let fixtures: TestRepository[] = [];
afterEach(() => {
  for (const fixture of fixtures) {
    fixture.cleanup();
  }
  fixtures = [];
});

const repository = (): TestRepository => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  return fixture;
};

// Marks the run as having mutated, so finalization relinquishes it instead
// of closing it as untouched.
const stampFirstMutation = (root: string): void => {
  const path = loopLeasePath(
    captureInventory(root).repository.commonGitDirectory
  );
  const stored = JSON.parse(readFileSync(path, "utf8")) as LoopLease;
  stored.firstMutationAt = new Date().toISOString();
  writeFileSync(path, `${JSON.stringify(stored, null, 2)}\n`, "utf8");
};

const RUN = "run-mvsabcde-12345678";
const PRIMARY = "/work/repo";
const REVISION = "a".repeat(40);

const lease = {
  ownerAgentId: "controller",
  primaryCheckout: PRIMARY,
  runId: RUN,
  targetRef: "origin/main",
  worktrees: [{ path: PRIMARY, role: "controller" }],
} as unknown as LoopLease;

const verification = (
  violations: LoopVerification["violations"] = []
): LoopVerification =>
  ({ ok: violations.length === 0, violations }) as unknown as LoopVerification;

const context = (
  overrides: Partial<NextStepContext> = {}
): NextStepContext => ({
  cleanupErrors: [],
  outcomeKeptForRetry: [],
  outcomeReasons: [],
  primaryBranch: "main",
  targetBranch: "main",
  targetRevision: REVISION,
  verification: verification(),
  ...overrides,
});

// The blocker lines finalization writes, one per kind, as the runtime and
// earlier runtimes word them.
const BLOCKERS: Record<
  Exclude<FinalizationBlockerKind, "cleanup-error" | "other">,
  string
> = {
  "awaiting-user":
    "Paused for the user's answer before this run can continue: Ship now?",
  "contained-branches": "Delete local branches contained in main: topic",
  "contained-worktrees":
    "Remove clean worktrees whose branches are contained in main: /work/topic",
  "delivery-unverified":
    "Reconcile delivered source worktrees and the exact current target before finalization; unaccounted source changes must remain open.",
  "emergency-shipping":
    "Emergency Shipping remains incomplete: record the deployment.",
  "held-target-moved": `Every scoped unit of ${RUN} is held, so it delivered nothing, but the target moved from a to b.`,
  "independence-unproven":
    'Manually approved preserved source "/work/author" is not shown to be independently reviewed: reviewer independent-reviewer is the controller\'s own instance',
  "legacy-remote-inventory":
    "Cannot end a legacy GitLab loop without its opening remote inventory; only approved post-cleanup recovery may close it.",
  "manifest-violations":
    "manifest violations: preserved-worktree-changed:/work/repo",
  "outcome-missing":
    "Record the exact reviewed shipment outcome before completion; every scoped unit and final target delta must be accounted for.",
  "outcome-stale": `Shipment outcome targets ${REVISION}, but the current target is b. Reconcile the exact final target again.`,
  "preserved-source-changed":
    'Manually approved preserved source "/work/author" changed after recording: the claim changed',
  "primary-dirty":
    "Clean primary checkout /work/repo before ending the loop; preserve uncertain changes instead of discarding them.",
  "primary-off-target":
    "Restore primary checkout /work/repo to local target branch main before ending the loop.",
  "remote-reconciliation-decisions":
    "Cannot end a GitLab integration loop before recording a complete remote-branch reconciliation receipt. Finalize could not carry a recorded decision forward: the recorded supersession approval could not be re-joined.",
  "remote-reconciliation-invalid":
    "Cannot end the loop with a remote-branch reconciliation receipt that no longer validates: Invalid remote branch reconciliation for topic: a branch in neither inventory needs its orphaned-proposal record",
  "remote-reconciliation-missing":
    "Cannot end a GitLab integration loop before recording a complete remote-branch reconciliation receipt.",
  "remote-reconciliation-refused":
    "Cannot end the loop with a stale or mismatched remote-branch reconciliation receipt; refresh every GitLab branch and record the final accounted inventory again. Finalize could not record the reconciliation: Cannot build the remote inventory: the decision for topic cannot record its deletion.",
  "remote-reconciliation-stale":
    "Cannot end the loop with a stale or mismatched remote-branch reconciliation receipt; refresh every GitLab branch and record the final accounted inventory again.",
  "remote-reconciliation-target-moved":
    "Cannot end a GitLab integration loop before recording a complete remote-branch reconciliation receipt. Finalize did not use GitLab's listing because its main is at b, but the run's target ref is at a.",
  "remote-reconciliation-unreadable":
    "Cannot end a GitLab integration loop before recording a complete remote-branch reconciliation receipt. Finalize could not read a complete listing from GitLab: glab api projects/group%2Fproject failed: 401 Unauthorized.",
  "run-created-worktrees":
    "Remove run-created worktrees before ending the loop: /work/author",
  "scope-missing":
    "Record the comprehensive shipment scope and pre-ship brief before ending this Ship run.",
  "target-behind": `Update local target branch main from b to ${REVISION} before ending the loop.`,
  "target-missing": `Create local target branch main at ${REVISION} before ending the loop.`,
  "target-unresolved":
    "Refresh unresolved target ref origin/main before ending the loop.",
};

describe("finalization blocker kinds", () => {
  test("classifies every blocker line finalization writes", () => {
    for (const [kind, line] of Object.entries(BLOCKERS)) {
      expect(finalizationBlockerKind(line)).toBe(
        kind as FinalizationBlockerKind
      );
    }
    // Every patterned kind has a line above.
    const byName = (left: string, right: string) => left.localeCompare(right);
    expect(
      FINALIZATION_BLOCKER_PATTERNS.map(([kind]): string => kind).sort(byName)
    ).toEqual(Object.keys(BLOCKERS).sort(byName));
    expect(finalizationBlockerKind("Something new went wrong.")).toBe("other");
  });

  test("other outcome-stale lines are still stale outcomes", () => {
    for (const line of [
      "Shipment outcome entry changed after review: feature.txt",
      "Shipment outcome omits scoped unit role, which is not held. Record the outcome again.",
      "Shipment outcome reports held unit role; a held unit is preserved and never delivered or target-equivalent.",
    ]) {
      expect(finalizationBlockerKind(line)).toBe("outcome-stale");
    }
  });

  test("a preserved source's unproven reviewer independence is not a changed source", () => {
    expect(
      finalizationBlockerKind(
        `independence-unproven: the shipment outcome of ${RUN} was recorded without agent-instance evidence, as a runtime before 0.34.0 records it, so the reviewers of its preserved-source overrides and handoffs cannot be shown to be other agent instances than the controller that recorded it and the authors.`
      )
    ).toBe("independence-unproven");
    // Runtimes before 0.34.0 name the path unquoted.
    expect(
      finalizationBlockerKind(
        "Manually approved preserved source /work/author tree changed after recording: the claim changed"
      )
    ).toBe("preserved-source-changed");
  });

  // A source path is printed as Git and the filesystem give it, so it may
  // hold a line terminator, which a plain `.` does not match.
  test.each([
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
    ["a line feed", "\n"],
    ["a carriage return", "\r"],
  ])("a source path holding %s keeps its kind", (_case, separator) => {
    const source = JSON.stringify(`/work/author${separator}checkout`);
    expect(
      finalizationBlockerKind(
        `Manually approved preserved source ${source} is not shown to be independently reviewed: reviewer independent-reviewer is the controller's own instance`
      )
    ).toBe("independence-unproven");
    expect(
      finalizationBlockerKind(
        `Manually approved preserved source ${source} changed after recording: the claim changed`
      )
    ).toBe("preserved-source-changed");
  });

  // A source path may itself hold the text that tells the two kinds apart,
  // and quotes and backslashes; finalization quotes it, so only the text
  // after the quoted path decides the kind.
  test.each([
    [
      "the independence text",
      "/work/author is not shown to be independently reviewed: checkout",
    ],
    [
      "the independence text after U+2028",
      "/work/author\u2028 is not shown to be independently reviewed: checkout",
    ],
    [
      "quotes and backslashes",
      '/work/au"thor\\" is not shown to be independently reviewed: \\',
    ],
  ])("a source path holding %s keeps its kind", (_case, path) => {
    const source = JSON.stringify(path);
    expect(
      finalizationBlockerKind(
        `Manually approved preserved source ${source} changed after recording: the claim changed`
      )
    ).toBe("preserved-source-changed");
    expect(
      finalizationBlockerKind(
        `Manually approved preserved source ${source} is not shown to be independently reviewed: reviewer independent-reviewer is the controller's own instance`
      )
    ).toBe("independence-unproven");
  });

  test("every pattern's `.` matches a line terminator", () => {
    for (const [, pattern] of FINALIZATION_BLOCKER_PATTERNS) {
      expect(pattern.dotAll).toBe(true);
    }
  });

  // Finalize appends why it could not refresh right after the whole gate
  // line, and the detail can hold any text GitLab, Git, or a path gives:
  // every marker, a gate line, quotes, and line terminators. Only the marker
  // right after the gate line decides the kind, which is also the guard
  // `loop reconcile-remote-branches --fetch` refuses under.
  const detail = `branch "topic\u2028x\ny" ${Object.values(
    REMOTE_ATTEMPT_MARKERS
  ).join(":\r\n ")}: ${BLOCKERS["remote-reconciliation-missing"]}`;
  test.each([
    ["provider-unavailable", "remote-reconciliation-unreadable"],
    ["incomplete-listing", "remote-reconciliation-unreadable"],
    ["target-mismatch", "remote-reconciliation-target-moved"],
    ["carry-forward-incomplete", "remote-reconciliation-decisions"],
    ["build-refused", "remote-reconciliation-refused"],
    ["record-refused", "remote-reconciliation-refused"],
    ["stale-snapshot", "remote-reconciliation-refused"],
  ] satisfies [RemoteAttemptFailureKind, RemoteAttemptBlockerKind][])(
    "a refresh that failed as %s keeps its kind whatever its detail holds",
    (failure, kind) => {
      expect(remoteAttemptBlockerKind(failure)).toBe(kind);
      for (const gate of [
        BLOCKERS["remote-reconciliation-missing"],
        BLOCKERS["remote-reconciliation-stale"],
      ]) {
        const line = `${gate} ${remoteAttemptSentence(failure, detail)}`;
        expect(finalizationBlockerKind(line)).toBe(kind);
        expect(finalizationNextStep(lease, [line], context())?.kind).toBe(kind);
      }
    }
  );

  test("a quoted checkout containing the exact independence delimiter still points to source inventory", () => {
    const path = JSON.stringify(
      "author\u2028 is not shown to be independently reviewed: checkout"
    );
    const line = `Manually approved preserved source ${path} changed after recording: the claim changed`;
    expect(finalizationBlockerKind(line)).toBe("preserved-source-changed");
    expect(finalizationNextStep(lease, [line], context())).toMatchObject({
      command: expect.stringContaining("simple-changes inventory --json"),
      kind: "preserved-source-changed",
    });
  });

  test("a marker that does not follow a whole gate line names no failed refresh", () => {
    expect(
      finalizationBlockerKind(
        `Cannot end the loop with a stale or mismatched remote-branch reconciliation receipt ${REMOTE_ATTEMPT_MARKERS.unreadable}: 401.`
      )
    ).toBe("remote-reconciliation-stale");
  });
});

describe("the next step", () => {
  test("is null when nothing blocks", () => {
    expect(finalizationNextStep(lease, [], context())).toBeNull();
  });

  test("addresses the outcome before local cleanup and the provider's branches", () => {
    const step = finalizationNextStep(
      lease,
      [
        BLOCKERS["remote-reconciliation-missing"],
        BLOCKERS["primary-dirty"],
        BLOCKERS["outcome-missing"],
      ],
      context({
        outcomeReasons: [
          "1 path(s) changed on the target outside every scoped unit (CHANGELOG.md)",
        ],
      })
    );
    expect(step).toEqual({
      command: `simple-changes loop draft-outcome --run-id ${RUN} --output <outcome.json> --repo ${PRIMARY}`,
      kind: "outcome-missing",
      summary: expect.stringContaining("CHANGELOG.md"),
    });
  });

  test("names a retry with the run's request while finalize kept the author checkouts it reads", () => {
    const blockers = [BLOCKERS["outcome-missing"]];
    const reasons = [
      "pass the run's --authoring-request to loop finalize, as to loop start --mode resume",
      "1 path(s) changed on the target outside every scoped unit (feature.txt)",
    ];
    const kept = finalizationNextStep(
      lease,
      blockers,
      context({
        outcomeKeptForRetry: ["/work/author"],
        outcomeReasons: reasons,
      })
    );
    expect(kept?.command).toBe(
      `simple-changes loop start --mode resume --agent-id controller --authoring-request @<request.json> --repo ${PRIMARY}`
    );
    expect(kept?.summary).toStartWith(
      "Finalize could not prove the shipment outcome itself: pass the run's --authoring-request"
    );
    expect(kept?.summary).toContain("/work/author");
    expect(kept?.summary).toContain("loop record-outcome");
    // Without a kept checkout no retry can attribute its head, so the step
    // names drafting by hand.
    const gone = finalizationNextStep(
      lease,
      blockers,
      context({ outcomeReasons: reasons })
    );
    expect(gone?.command).toBe(
      `simple-changes loop draft-outcome --run-id ${RUN} --output <outcome.json> --repo ${PRIMARY}`
    );
  });

  test("puts a pause for the user's answer first", () => {
    const step = finalizationNextStep(
      lease,
      [BLOCKERS["outcome-missing"], BLOCKERS["awaiting-user"]],
      context()
    );
    expect(step?.kind).toBe("awaiting-user");
    expect(step?.command).toBe(
      `simple-changes loop start --mode resume --agent-id controller --repo ${PRIMARY}`
    );
  });

  test("resumes the run before the first violation fix loop status suggests", () => {
    const step = finalizationNextStep(
      lease,
      [BLOCKERS["manifest-violations"], BLOCKERS["primary-dirty"]],
      context({
        verification: verification([
          {
            changeDigest: "d".repeat(64),
            code: "preserved-worktree-changed",
            message: "changed",
            path: PRIMARY,
          },
        ] as unknown as LoopVerification["violations"]),
      })
    );
    expect(step?.kind).toBe("manifest-violations");
    expect(step?.command).toBe(
      `simple-changes loop start --mode resume --agent-id controller --repo ${PRIMARY}`
    );
    expect(step?.summary).toContain(
      `simple-changes loop allow --run-id ${RUN} --agent-id controller --worktree ${PRIMARY} --status-digest ${"d".repeat(64)} --approved-by <user> --reason <why>`
    );
  });

  test("leads an unverified delivery's step with the reason the blocker gives", () => {
    const reason = `The primary checkout ${PRIMARY} is not proven to hold only what its status listed.`;
    const step = finalizationNextStep(
      lease,
      [`${BLOCKERS["delivery-unverified"]} ${reason}`],
      context()
    );
    expect(step).toEqual({
      command: `simple-changes inventory --json --repo ${PRIMARY}`,
      kind: "delivery-unverified",
      summary: `Delivery is not verified. ${reason} The inventory shows each change: ship, preserve, or exclude it.`,
    });
    expect(
      finalizationNextStep(lease, [BLOCKERS["delivery-unverified"]], context())
        ?.summary
    ).toStartWith("A delivered unit's source checkout is not proven shipped");
  });

  test("resumes the run for a preserved-source review not shown independent, the remedy first", () => {
    const reason = `the shipment outcome of ${RUN} was recorded without agent-instance evidence, ${"as a runtime before 0.34.0 records it, ".repeat(10)}so get a new review and approval.`;
    const step = finalizationNextStep(
      lease,
      [
        BLOCKERS["delivery-unverified"],
        BLOCKERS["preserved-source-changed"],
        `independence-unproven: ${reason}`,
      ],
      context()
    );
    expect(step).toEqual({
      command: `simple-changes loop start --mode resume --agent-id controller --repo ${PRIMARY}`,
      kind: "independence-unproven",
      summary: expect.stringContaining(
        "get a new review from another agent instance and the user's approval and record the outcome again with `loop record-outcome`"
      ),
    });
    expect(step?.summary).toContain(`Why: the shipment outcome of ${RUN}`);
    expect(step?.summary).not.toContain("Why: independence-unproven:");
  });

  test("treats cleanup errors as their own kind", () => {
    const error = "git ls-tree twice gave no whole entry for a.txt";
    const step = finalizationNextStep(
      lease,
      [error, BLOCKERS["primary-dirty"]],
      context({ cleanupErrors: [error] })
    );
    expect(step?.kind).toBe("cleanup-error");
    expect(step?.summary).toContain(error);
  });

  test("fast-forwards a behind target in place or by ref, never by force", () => {
    const onTarget = finalizationNextStep(
      lease,
      [BLOCKERS["target-behind"]],
      context()
    );
    expect(onTarget?.command).toBe(
      `git -C ${PRIMARY} merge --ff-only ${REVISION}`
    );
    const elsewhere = finalizationNextStep(
      lease,
      [BLOCKERS["target-behind"]],
      context({ primaryBranch: "topic" })
    );
    expect(elsewhere?.command).toBe(
      `git -C ${PRIMARY} fetch . ${REVISION}:refs/heads/main`
    );
  });

  test("says why finalize left a behind or missing target, and never runs Git in another checkout", () => {
    const left = (
      kind: "checked-out" | "primary-unproven" | "symbolic",
      reason: string,
      from: string | null = "b"
    ) =>
      context({
        localTarget: {
          branch: "main",
          from,
          left: { kind, reason },
          result: "left",
          to: REVISION,
        },
      });
    const dirty = finalizationNextStep(
      lease,
      [BLOCKERS["target-behind"]],
      left("primary-unproven", "it is checked out in the primary checkout")
    );
    expect(dirty?.summary).toContain(
      "Finalize left it: it is checked out in the primary checkout."
    );
    expect(dirty?.command).toBe(
      `git -C ${PRIMARY} merge --ff-only ${REVISION}`
    );
    const other = finalizationNextStep(
      lease,
      [BLOCKERS["target-behind"]],
      left("checked-out", "it is checked out in /work/other")
    );
    expect(other?.summary).toContain(
      "Finalize left it: it is checked out in /work/other. Ask that checkout's owner"
    );
    expect(other?.command).toBe(
      `simple-changes inventory --json --repo ${PRIMARY}`
    );
    const unborn = finalizationNextStep(
      lease,
      [BLOCKERS["target-missing"]],
      left("checked-out", "it is checked out in /work/orphan", null)
    );
    expect(unborn?.summary).toContain(
      "does not exist. Finalize left it: it is checked out in /work/orphan."
    );
    expect(unborn?.command).toBe(
      `simple-changes inventory --json --repo ${PRIMARY}`
    );
    // A Git command run through a symbolic ref would move the ref it names.
    for (const [blocker, from] of [
      ["target-behind", "b"],
      ["target-missing", null],
    ] as const) {
      const symbolic = finalizationNextStep(
        lease,
        [BLOCKERS[blocker]],
        left(
          "symbolic",
          "refs/heads/main is a symbolic ref to refs/heads/side",
          from
        )
      );
      expect(symbolic?.summary).toContain(
        "Finalize left it: refs/heads/main is a symbolic ref to refs/heads/side. Git commands follow a symbolic ref"
      );
      expect(symbolic?.command).toBe(
        `simple-changes inventory --json --repo ${PRIMARY}`
      );
    }
    // A record for another target says nothing about this one.
    const stale = finalizationNextStep(lease, [BLOCKERS["target-behind"]], {
      ...left("checked-out", "it is checked out in /work/other"),
      targetRevision: "f".repeat(40),
    });
    expect(stale?.summary).not.toContain("Finalize left it");
  });

  test("a target finalize could not settle, from a lost or failed Git answer: retry by resuming and finalizing again", () => {
    for (const [blocker, from] of [
      ["target-behind", "b"],
      ["target-missing", null],
    ] as const) {
      const step = finalizationNextStep(
        lease,
        [BLOCKERS[blocker]],
        context({
          localTarget: {
            branch: "main",
            from,
            left: {
              kind: "unknown",
              reason:
                "a Git answer or record it rests on was lost, failed, or could not be read whole (retry the command)",
            },
            result: "left",
            to: REVISION,
          },
        })
      );
      expect(step?.summary).toContain(
        "Finalize left it: a Git answer or record it rests on was lost, failed, or could not be read whole (retry the command). Resume the run and finalize again to retry; if it is left again, settle what the reason names first."
      );
      expect(step?.command).toBe(
        `simple-changes loop start --mode resume --agent-id controller --repo ${PRIMARY}`
      );
    }
  });

  describe("the step for a local target branch finalize left, shared by the switch, the fast-forward, and the creation", () => {
    const INVENTORY = `simple-changes inventory --json --repo ${PRIMARY}`;
    const RESUME = `simple-changes loop start --mode resume --agent-id controller --repo ${PRIMARY}`;
    const REPLAN = `simple-changes loop replan-status --json --repo ${PRIMARY}`;
    const RESERVED =
      "it is reserved by a rebase --update-refs that will move refs/heads/main (rebase-merge/update-refs) in /work/other, which is not the run's primary checkout, and finalize never changes another checkout";

    // Each blocker, the context finalize writes it in, how its step leads,
    // and the command it names without a refusal.
    const SITUATIONS = [
      {
        blocker: "primary-off-target",
        command: `git -C ${PRIMARY} switch main`,
        from: "b",
        lead: "The primary checkout is not on main. Finalize left main:",
        primaryBranch: "side",
      },
      {
        blocker: "target-behind",
        command: `git -C ${PRIMARY} merge --ff-only ${REVISION}`,
        from: "b",
        lead: "The local target branch main is behind the target. Finalize left it:",
        primaryBranch: "main",
      },
      {
        blocker: "target-missing",
        command: `git -C ${PRIMARY} branch main ${REVISION}`,
        from: null,
        lead: "The local target branch main does not exist. Finalize left it:",
        primaryBranch: "side",
      },
    ] as const;

    // Each refusal no Git command here may override, and what its step
    // says next and names instead.
    const REFUSALS = [
      {
        command: INVENTORY,
        kind: "checked-out",
        next: "Ask that checkout's owner to finish or abort the rebase or bisect that reserves it, or to switch off it, then finalize again. The inventory shows who holds it.",
        reason: RESERVED,
      },
      {
        command: INVENTORY,
        kind: "symbolic",
        next: "Git commands follow a symbolic ref to the ref it names",
        reason: "refs/heads/main is a symbolic ref to refs/heads/side",
      },
      {
        command: REPLAN,
        kind: "held",
        next: "The held-unit rules keep it where it is, so only the user can decide it moves",
        reason:
          "main is a held unit's source branch, which keeps its commit as held",
      },
      {
        command: RESUME,
        kind: "unknown",
        next: "Resume the run and finalize again to retry",
        reason:
          "a Git answer or record it rests on was lost, failed, or could not be read whole (retry the command)",
      },
    ] as const;

    const stepWith = (
      situation: (typeof SITUATIONS)[number],
      localTarget?: Partial<FinalizationLocalTarget>
    ) =>
      finalizationNextStep(
        lease,
        [BLOCKERS[situation.blocker]],
        context({
          primaryBranch: situation.primaryBranch,
          ...(localTarget
            ? {
                localTarget: {
                  branch: "main",
                  from: situation.from,
                  result: "left",
                  to: REVISION,
                  ...localTarget,
                } as FinalizationLocalTarget,
              }
            : {}),
        })
      );

    for (const situation of SITUATIONS) {
      for (const refusal of REFUSALS) {
        test(`${situation.blocker}, left as ${refusal.kind}: the refusal's step, never a Git command`, () => {
          const step = stepWith(situation, {
            left: { kind: refusal.kind, reason: refusal.reason },
          });
          expect(step?.kind).toBe(situation.blocker);
          expect(step?.summary).toContain(
            `${situation.lead} ${refusal.reason}. ${refusal.next}`
          );
          expect(step?.command).toBe(refusal.command);
          expect(step?.command?.startsWith("git ")).toBe(false);
        });
      }

      test(`${situation.blocker}: a record of another target revision, another branch, or a move says nothing, and the step is as before`, () => {
        for (const stale of [
          {
            left: { kind: "checked-out", reason: RESERVED },
            to: "f".repeat(40),
          },
          { branch: "trunk", left: { kind: "held", reason: "held" } },
          {
            left: { kind: "unknown", reason: "lost" },
            method: "update-ref",
            result: "fast-forwarded",
          },
        ] as const) {
          const step = stepWith(
            situation,
            stale as Partial<FinalizationLocalTarget>
          );
          expect(step?.summary).not.toContain("Finalize left");
          expect(step?.command).toBe(situation.command);
        }
      });

      test(`${situation.blocker}: a 0.33.0 receipt without the record keeps its step`, () => {
        const step = stepWith(situation);
        expect(step?.summary).not.toContain("Finalize left");
        expect(step?.command).toBe(situation.command);
      });
    }

    test("a reason no command overrides, such as a branch ahead of the target, keeps the switch", () => {
      const [offTarget] = SITUATIONS;
      const step = stepWith(offTarget, {
        left: {
          kind: "not-behind",
          reason: "its commit b is not an ancestor of the target",
        },
      });
      expect(step?.command).toBe(offTarget.command);
    });
  });

  test("a line finalize appended its reason to keeps its kind", () => {
    expect(
      finalizationBlockerKind(
        `${BLOCKERS["target-behind"]} Finalize did not fast-forward it: it is checked out in /work/other.`
      )
    ).toBe("target-behind");
    expect(
      finalizationBlockerKind(
        `${BLOCKERS["target-missing"]} Finalize did not create it: it is checked out in /work/orphan.`
      )
    ).toBe("target-missing");
  });

  test("a GitLab run without a current reconciliation resumes, since finalize records it itself", () => {
    const resume = `simple-changes loop start --mode resume --agent-id controller --repo ${PRIMARY}`;
    for (const kind of [
      "remote-reconciliation-missing",
      "remote-reconciliation-stale",
    ] as const) {
      const step = finalizationNextStep(lease, [BLOCKERS[kind]], context());
      expect(step?.command).toBe(resume);
      expect(step?.summary).toContain(
        "finalize reads GitLab and records the reconciliation itself (unless `--no-remote-fetch`)"
      );
    }
  });

  test("a failed refresh names why, and leads back to finalize", () => {
    const resume = `simple-changes loop start --mode resume --agent-id controller --repo ${PRIMARY}`;
    const step = (kind: FinalizationBlockerKind) =>
      finalizationNextStep(
        lease,
        [BLOCKERS[kind as keyof typeof BLOCKERS]],
        context()
      );
    expect(step("remote-reconciliation-unreadable")).toEqual({
      command: resume,
      kind: "remote-reconciliation-unreadable",
      summary:
        "Finalize could not read a complete listing from GitLab: glab api projects/group%2Fproject failed: 401 Unauthorized. Resume the run and finalize again once GitLab answers; finalize reads it itself.",
    });
    expect(step("remote-reconciliation-target-moved")).toEqual({
      command: `git -C ${PRIMARY} fetch origin`,
      kind: "remote-reconciliation-target-moved",
      summary:
        "GitLab's main is at b, but the run's target ref is at a. Fetch the target, then resume the run and finalize again; finalize checks the shipment outcome against the new target.",
    });
    expect(step("remote-reconciliation-refused")).toMatchObject({
      command: resume,
      summary:
        "Cannot build the remote inventory: the decision for topic cannot record its deletion. Fix what it names, then resume the run and finalize again.",
    });
    expect(step("remote-reconciliation-decisions")).toMatchObject({
      command: resume,
      summary:
        "A recorded decision could not be carried forward. Resume the run and finalize again with `--decisions <file>`.",
    });
    expect(step("remote-reconciliation-invalid")?.summary).toBe(
      "The recorded receipt or one of its records no longer matches (Invalid remote branch reconciliation for topic: a branch in neither inventory needs its orphaned-proposal record). Resume the run and finalize again; finalize reads GitLab and records the receipt and its records again."
    );
    // A failed refresh is addressed before the generic gate kinds and after
    // every delivery and outcome kind.
    expect(
      finalizationNextStep(
        lease,
        [
          BLOCKERS["remote-reconciliation-unreadable"],
          BLOCKERS["primary-dirty"],
        ],
        context()
      )?.kind
    ).toBe("primary-dirty");
  });

  test("quotes paths a shell would split", () => {
    const spaced = {
      ...lease,
      primaryCheckout: "/work/my repo",
      worktrees: [{ path: "/work/my repo", role: "controller" }],
    } as unknown as LoopLease;
    const step = finalizationNextStep(
      spaced,
      [BLOCKERS["primary-dirty"]],
      context()
    );
    expect(step?.command).toBe(
      "simple-changes inventory --json --repo '/work/my repo'"
    );
  });

  test("falls back to loop status for a blocker it does not know", () => {
    const step = finalizationNextStep(
      lease,
      ["Something new went wrong."],
      context()
    );
    expect(step).toEqual({
      command: `simple-changes loop status --json --repo ${PRIMARY}`,
      kind: "other",
      summary: expect.stringContaining("Something new went wrong."),
    });
  });

  test("gives every kind a summary and a command", () => {
    for (const line of Object.values(BLOCKERS)) {
      const step = finalizationNextStep(lease, [line], context());
      expect(step?.summary.length).toBeGreaterThan(0);
      expect(step?.command).toBeTruthy();
    }
  });
});

describe("the next step from the state finalization leaves", () => {
  test("names an approved recovery, never record-scope, for a run finalize froze without a scope", () => {
    const { root } = repository();
    writeFixture(root, "opening.txt", "opening shipment work\n");
    const opening = captureInventory(root);
    const started = startLoop(root, "controller", "ship");
    stampFirstMutation(root);

    const result = finalizeLoop(
      root,
      started.runId,
      "controller",
      "Ended before recording the scope."
    );

    expect(result.outcome).toBe("relinquished");
    expect(result.lease?.shipmentScopeFrozenAt).toEqual(expect.any(String));
    const step = result.receipt.nextStep;
    expect(step?.kind).toBe("scope-missing");
    expect(step?.command).toBe(
      `simple-changes loop replan-status --json --repo ${fixtureWord(root)}`
    );
    expect(step?.summary).toContain(
      `simple-changes loop close-equivalent --run-id ${started.runId} --agent-id controller --approved-by <user> --reason <why> --repo ${fixtureWord(root)}`
    );
    expect(JSON.stringify(step)).not.toContain("record-scope");
    // The named command works on the frozen lease and leads to the replan.
    expect(loopReplanStatus(root).nextCommand).toStartWith(
      `simple-changes loop replan --run-id ${started.runId} --agent-id controller`
    );
    // What it replaces stays impossible, even after a resume.
    startLoop(root, "controller", "resume");
    const current = captureInventory(root);
    expect(() =>
      recordShipmentScope(
        root,
        started.runId,
        "controller",
        buildPreviewPlan(opening, current, compareSnapshots(opening, current))
      )
    ).toThrow("cannot record a first scope");
  });

  test("resumes the released controller before the manifest repair it names", () => {
    const fixture = repository();
    const { root } = fixture;
    const preserved = join(fixture.base, "preserved");
    git(root, ["worktree", "add", "-q", "-b", "preserved-work", preserved]);
    const started = startLoop(root, "controller", "integrate");
    stampFirstMutation(root);
    writeFixture(preserved, "outside.ts", "export const outside = true;\n");

    const result = finalizeLoop(
      root,
      started.runId,
      "controller",
      "A preserved checkout changed."
    );

    expect(result.outcome).toBe("relinquished");
    const digest = result.verification.violations.find(
      (violation) =>
        violation.code === "preserved-worktree-changed" &&
        violation.path === preserved
    )?.changeDigest;
    expect(digest).toEqual(expect.any(String));
    const step = result.receipt.nextStep;
    expect(step?.kind).toBe("manifest-violations");
    expect(step?.command).toBe(
      `simple-changes loop start --mode resume --agent-id controller --repo ${fixtureWord(root)}`
    );
    expect(step?.summary).toContain(
      `simple-changes loop allow --run-id ${started.runId} --agent-id controller --worktree ${preserved} --status-digest ${digest}`
    );
    const allow = () =>
      grantLoopOverride(
        root,
        started.runId,
        "controller",
        preserved,
        digest as string,
        "user",
        "Keep the exact change."
      );
    // The repair alone is refused while finalization has the controller
    // released, and runs once the named command resumed it.
    expect(allow).toThrow();
    startLoop(root, "controller", "resume");
    allow();
    expect(
      verifyLoop(root).violations.filter(
        (violation) => violation.path === preserved
      )
    ).toEqual([]);
  });
});
