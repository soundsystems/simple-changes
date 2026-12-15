import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync, which } from "bun";
import { sha256Json } from "../../../skills/simple-changes/scripts/lib/hash.ts";
import { inspectIndependentMergeProvider } from "../../../skills/simple-changes/scripts/lib/independent-merge-provider.ts";
import { captureInventory } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  type LoopReplanRequest,
  loopLeasePath,
  loopReplanStatus,
  replanLoop,
  startLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import {
  archiveLegacyResume,
  inspectLegacyResumeArchive,
} from "../../../skills/simple-changes/scripts/lib/loop-lease-recovery.ts";
import {
  describeReplanDelta,
  type ReplanObservation,
  replanApprovalDelta,
  replanDeltaAccepted,
} from "../../../skills/simple-changes/scripts/lib/replan-approval-delta.ts";
import type {
  LoopLease,
  WorktreeClaim,
  WorktreeCoordinationDocument,
  WorktreeCoordinationEvent,
} from "../../../skills/simple-changes/scripts/lib/types.ts";
import {
  claimWorktree,
  releaseHandoffWorktreeClaim,
  releaseWorktreeClaim,
} from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

const FRESH_INVENTORY_MESSAGE = /fresh exact inventory/u;
const PENDING_OPERATIONS_MESSAGE = /no pending operations/u;
setDefaultTimeout(120_000);
const fixtures: TestRepository[] = [];
afterEach(() => {
  for (const fixture of fixtures) {
    fixture.cleanup();
  }
  fixtures.length = 0;
});

const OWNER = "author-agent";

// A frozen run plus a concurrent author's claimed checkout, approved for
// replan before the author releases its claim.
const racedFixture = () => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  const lease = startLoop(fixture.root, "controller", "ship");
  const common = captureInventory(fixture.root).repository.commonGitDirectory;
  const activePath = loopLeasePath(common);
  const stored = JSON.parse(readFileSync(activePath, "utf8")) as LoopLease;
  stored.shipmentScopeFrozenAt = new Date().toISOString();
  writeFileSync(activePath, `${JSON.stringify(stored, null, 2)}\n`);
  const author = join(fixture.base, "author");
  git(fixture.root, ["worktree", "add", "-b", "author-work", author]);
  writeFixture(author, "feature.txt", "reviewed work\n");
  git(author, ["add", "."]);
  git(author, ["commit", "-m", "Reviewed feature"]);
  const claim = claimWorktree(author, OWNER, author, "fixture");
  const statePath = join(
    common,
    "simple-changes",
    "worktree-coordination",
    "state.json"
  );
  const status = loopReplanStatus(fixture.root);
  const request: LoopReplanRequest = {
    agentId: status.agentId,
    approvedBy: "fixture-user",
    manifestDigest: status.manifestDigest,
    reason: "Replan while a concurrent author finishes",
    runId: status.runId,
    statusDigest: status.statusDigest,
  };
  const attempt = join(
    common,
    "simple-changes",
    "history",
    lease.runId,
    `replan-${sha256Json(request)}`
  );
  const observationPath = join(
    common,
    "simple-changes",
    "history",
    lease.runId,
    "status-observations",
    `${status.statusDigest}.json`
  );
  const readState = () =>
    JSON.parse(readFileSync(statePath, "utf8")) as WorktreeCoordinationDocument;
  const writeState = (document: WorktreeCoordinationDocument) =>
    writeFileSync(statePath, `${JSON.stringify(document, null, 2)}\n`);
  return {
    ...fixture,
    activePath,
    attempt,
    author,
    claim,
    common,
    observationPath,
    readState,
    request,
    statePath,
    writeState,
  };
};

type Raced = ReturnType<typeof racedFixture>;

const ownerRelease = (fixture: Raced) =>
  releaseWorktreeClaim(fixture.author, OWNER, fixture.claim.claimId);

// Refuses with the exact delta, and changes nothing.
const expectRefusedDelta = (fixture: Raced, ...expected: string[]) => {
  const lease = readFileSync(fixture.activePath);
  const state = readFileSync(fixture.statePath);
  let message = "";
  try {
    replanLoop(fixture.root, fixture.request);
  } catch (error) {
    ({ message } = error as Error);
  }
  expect(message).toContain("digest changed");
  expect(message).toContain("exact delta from the approved observation");
  expect(message).toContain("Approved coordination digest");
  expect(message).toContain("loop replan-status --json");
  for (const text of expected) {
    expect(message).toContain(text);
  }
  expect(readFileSync(fixture.activePath)).toEqual(lease);
  expect(readFileSync(fixture.statePath)).toEqual(state);
  expect(existsSync(fixture.attempt)).toBe(false);
  return message;
};

test("replan-status records the observation it showed under its digest", () => {
  const fixture = racedFixture();
  const stored = JSON.parse(readFileSync(fixture.observationPath, "utf8"));
  expect(sha256Json(stored)).toBe(fixture.request.statusDigest);
  // Observing again is idempotent and repairs a file that no longer hashes
  // to its name.
  writeFileSync(fixture.observationPath, "{}\n");
  expect(loopReplanStatus(fixture.root).statusDigest).toBe(
    fixture.request.statusDigest
  );
  expect(
    sha256Json(JSON.parse(readFileSync(fixture.observationPath, "utf8")))
  ).toBe(fixture.request.statusDigest);
});

test.each(["owner-release", "handoff"] as const)(
  "an owner's %s with exactly the approved state keeps the approval and records both digests",
  (reason) => {
    const fixture = racedFixture();
    if (reason === "owner-release") {
      ownerRelease(fixture);
    } else {
      expect(releaseHandoffWorktreeClaim(fixture.author, OWNER)?.claimId).toBe(
        fixture.claim.claimId
      );
    }
    const state = readFileSync(fixture.statePath);
    const result = replanLoop(fixture.root, fixture.request);
    expect(result.outcome).toBe("replanned");
    expect(existsSync(fixture.activePath)).toBe(false);
    // Replan itself never touches claims.
    expect(readFileSync(fixture.statePath)).toEqual(state);
    const delta = result.approvalDelta;
    expect(delta?.approvedStatusDigest).toBe(fixture.request.statusDigest);
    expect(delta?.approvedCoordinationDigest).not.toBe(
      delta?.currentCoordinationDigest
    );
    expect(delta?.currentCoordinationDigest).toBe(
      sha256Json(JSON.parse(state.toString()))
    );
    expect(delta?.acceptedReleases).toEqual([
      expect.objectContaining({
        branch: "author-work",
        claimId: fixture.claim.claimId,
        ownerAgentId: OWNER,
        path: fixture.author,
        releaseReason: reason,
      }),
    ]);
    const recorded = JSON.parse(
      readFileSync(join(fixture.attempt, "replan-approval-delta.json"), "utf8")
    );
    expect(recorded).toEqual(delta);
    // The intent keeps its strict format and the approved observation, so
    // older runtimes still validate it.
    const intent = JSON.parse(
      readFileSync(join(fixture.attempt, "replan.json"), "utf8")
    );
    expect(Object.keys(intent).sort()).toEqual([
      "archivedAt",
      "fullLeaseDigest",
      "kind",
      "lease",
      "observation",
      "outcome",
      "request",
      "schemaVersion",
    ]);
    expect(sha256Json(intent.observation)).toBe(fixture.request.statusDigest);
    expect(sha256Json(intent.observation.coordination)).toBe(
      delta?.approvedCoordinationDigest ?? ""
    );
    // A completed retry returns the same receipt and never removes a successor.
    expect(replanLoop(fixture.root, fixture.request)).toEqual(result);
    startLoop(fixture.root, "next-controller", "ship");
    const successor = readFileSync(fixture.activePath);
    expect(replanLoop(fixture.root, fixture.request)).toEqual(result);
    expect(readFileSync(fixture.activePath)).toEqual(successor);
  }
);

test("a release with different evidence than the approved checkout refuses", () => {
  const fixture = racedFixture();
  ownerRelease(fixture);
  const document = fixture.readState();
  const claim = document.claims.find(
    (item) => item.claimId === fixture.claim.claimId
  );
  if (!claim) {
    throw new Error("missing claim");
  }
  claim.headSha = git(fixture.root, ["rev-parse", "HEAD"]).trim();
  fixture.writeState(document);
  expectRefusedDelta(fixture, "release recorded branch author-work, head");
});

test("a release that did not record the checkout's state refuses", () => {
  const fixture = racedFixture();
  ownerRelease(fixture);
  const document = fixture.readState();
  const event = document.events.at(-1);
  if (!event) {
    throw new Error("missing event");
  }
  event.eventId = "event-plain-release";
  fixture.writeState(document);
  expectRefusedDelta(fixture, "without recording the checkout's state");
});

test("a release by another agent refuses", () => {
  const fixture = racedFixture();
  ownerRelease(fixture);
  const document = fixture.readState();
  const event = document.events.at(-1);
  if (!event) {
    throw new Error("missing event");
  }
  event.actorAgentId = "other-agent";
  fixture.writeState(document);
  expectRefusedDelta(fixture, "was released by other-agent, not by its owner");
});

test("a new claim refuses", () => {
  const fixture = racedFixture();
  const other = join(fixture.base, "other");
  git(fixture.root, ["worktree", "add", "-b", "other-work", other]);
  // A new checkout changes the inventory; approve that, then claim it.
  const status = loopReplanStatus(fixture.root);
  const request = { ...fixture.request, statusDigest: status.statusDigest };
  claimWorktree(other, "other-agent", other, "fixture");
  const lease = readFileSync(fixture.activePath);
  expect(() => replanLoop(fixture.root, request)).toThrow("New claim claim-");
  expect(readFileSync(fixture.activePath)).toEqual(lease);
});

test("an owner release beside a new claim still refuses", () => {
  const fixture = racedFixture();
  ownerRelease(fixture);
  claimWorktree(fixture.root, "controller", fixture.root, "fixture");
  const message = expectRefusedDelta(
    fixture,
    "New claim",
    `on ${fixture.root}`,
    "Verified owner release:"
  );
  expect(message).toContain(fixture.claim.claimId);
});

test("a takeover refuses", () => {
  const fixture = racedFixture();
  const document = fixture.readState();
  const claim = document.claims.find(
    (item) => item.claimId === fixture.claim.claimId
  );
  if (!claim) {
    throw new Error("missing claim");
  }
  const now = new Date().toISOString();
  document.claims = [
    { ...claim, releaseReason: "takeover", state: "released", updatedAt: now },
    {
      ...claim,
      claimId: "claim-taken-over",
      createdAt: now,
      owner: { ...claim.owner, agentId: "taker" },
      updatedAt: now,
    },
  ];
  document.events.push(
    {
      actorAgentId: "taker",
      claimId: claim.claimId,
      createdAt: now,
      eventId: "event-takeover-release",
      state: "released",
    },
    {
      actorAgentId: "taker",
      claimId: "claim-taken-over",
      createdAt: now,
      eventId: "event-takeover-claim",
      state: "active",
    }
  );
  fixture.writeState(document);
  expectRefusedDelta(
    fixture,
    "(reason takeover)",
    "New claim claim-taken-over"
  );
});

test("a reassigned claim refuses", () => {
  const fixture = racedFixture();
  ownerRelease(fixture);
  const document = fixture.readState();
  const claim = document.claims.find(
    (item) => item.claimId === fixture.claim.claimId
  );
  if (!claim) {
    throw new Error("missing claim");
  }
  claim.owner = { ...claim.owner, agentId: "other-agent" };
  fixture.writeState(document);
  expectRefusedDelta(fixture, "changed owner, so it was reassigned");
});

test("a source change refuses even with a verified release", () => {
  const fixture = racedFixture();
  ownerRelease(fixture);
  writeFixture(fixture.root, "later.txt", "new work\n");
  expectRefusedDelta(
    fixture,
    "The source inventory digest changed",
    "Verified owner release:"
  );
});

test("a target move refuses even with a verified release", () => {
  const fixture = racedFixture();
  ownerRelease(fixture);
  git(fixture.root, ["commit", "--allow-empty", "-m", "Target advanced"]);
  expectRefusedDelta(fixture, "The target moved from");
});

test("an approved observation that is missing or altered gives no delta", () => {
  const fixture = racedFixture();
  ownerRelease(fixture);
  const lease = readFileSync(fixture.activePath);
  const bytes = readFileSync(fixture.observationPath);
  rmSync(fixture.observationPath);
  expect(() => replanLoop(fixture.root, fixture.request)).toThrow(
    "approved observation is not on record"
  );
  const altered = JSON.parse(bytes.toString());
  altered.coordination.claims = [];
  writeFileSync(fixture.observationPath, JSON.stringify(altered));
  expect(() => replanLoop(fixture.root, fixture.request)).toThrow(
    "approved observation is not on record"
  );
  expect(readFileSync(fixture.activePath)).toEqual(lease);
  expect(existsSync(fixture.attempt)).toBe(false);
});

test("a crash before the move retries the recorded delta, and a later change refuses", () => {
  const fixture = racedFixture();
  ownerRelease(fixture);
  const result = replanLoop(fixture.root, fixture.request);
  const archive = join(fixture.attempt, "replan-lease.json");
  writeFileSync(fixture.activePath, readFileSync(archive));
  rmSync(archive);
  expect(replanLoop(fixture.root, fixture.request)).toEqual(result);
  writeFileSync(fixture.activePath, readFileSync(archive));
  rmSync(archive);
  // Work that changed after the recorded delta refuses the retry.
  writeFixture(fixture.root, "later.txt", "new work\n");
  expect(() => replanLoop(fixture.root, fixture.request)).toThrow(
    "The source inventory digest changed"
  );
  expect(existsSync(fixture.activePath)).toBe(true);
  expect(existsSync(archive)).toBe(false);
});

test("a completed retry refuses a delta record whose releases were altered", () => {
  const fixture = racedFixture();
  ownerRelease(fixture);
  const result = replanLoop(fixture.root, fixture.request);
  const path = join(fixture.attempt, "replan-approval-delta.json");
  const bytes = readFileSync(path);
  for (const alter of [
    (release: Record<string, unknown>) => {
      release.ownerAgentId = "invented-owner";
    },
    (release: Record<string, unknown>) => {
      release.headSha = "f".repeat(40);
    },
    (release: Record<string, unknown>) => {
      release.eventId = "event-released-state-invented";
    },
  ]) {
    const record = JSON.parse(bytes.toString());
    alter(record.acceptedReleases[0]);
    writeFileSync(path, JSON.stringify(record));
    expect(() => replanLoop(fixture.root, fixture.request)).toThrow(
      "does not match its exact intent"
    );
  }
  // Consistently rewriting the release evidence and the current observation,
  // with recomputed digests, still cannot leave the approved inventory.
  const forged = JSON.parse(bytes.toString());
  const forgedSha = "f".repeat(40);
  forged.acceptedReleases[0].headSha = forgedSha;
  for (const claim of forged.currentObservation.coordination.claims) {
    if (claim.claimId === fixture.claim.claimId) {
      claim.headSha = forgedSha;
    }
  }
  forged.currentStatusDigest = sha256Json(forged.currentObservation);
  forged.currentCoordinationDigest = sha256Json(
    forged.currentObservation.coordination
  );
  writeFileSync(path, JSON.stringify(forged));
  expect(() => replanLoop(fixture.root, fixture.request)).toThrow(
    "does not match its exact intent"
  );
  const inventory = JSON.parse(bytes.toString());
  inventory.inventoryDigestInput = inventory.inventoryDigestInput.replace(
    fixture.claim.headSha ?? "",
    forgedSha
  );
  writeFileSync(path, JSON.stringify(inventory));
  expect(() => replanLoop(fixture.root, fixture.request)).toThrow(
    "does not match its exact intent"
  );
  writeFileSync(path, bytes);
  expect(replanLoop(fixture.root, fixture.request)).toEqual(result);
});

test("a stray delta file refuses an exact or unmatched replan", () => {
  const fixture = racedFixture();
  const lease = readFileSync(fixture.activePath);
  mkdirSync(fixture.attempt, { recursive: true });
  writeFileSync(join(fixture.attempt, "replan-approval-delta.json"), "{}\n");
  expect(() => replanLoop(fixture.root, fixture.request)).toThrow(
    "no matching intent"
  );
  expect(readFileSync(fixture.activePath)).toEqual(lease);
  expect(readdirSync(fixture.attempt)).toEqual(["replan-approval-delta.json"]);
});

const claimFixture = (
  overrides: Partial<WorktreeClaim> = {}
): WorktreeClaim => ({
  branch: "work",
  changeDigest: "c".repeat(64),
  claimId: "claim-one",
  commonGitDirectory: "/repo/.git",
  createdAt: "2026-10-21T00:00:00.000Z",
  headSha: "a".repeat(40),
  owner: { adapter: "fixture", agentId: OWNER, ownerRef: null },
  path: "/repo-work",
  repositoryId: "repository",
  schemaVersion: 1,
  state: "active",
  updatedAt: "2026-10-21T00:00:00.000Z",
  ...overrides,
});

const observationFixture = (
  claims: WorktreeClaim[],
  events: WorktreeCoordinationEvent[] = []
): ReplanObservation => ({
  coordination: {
    claims,
    events,
    receipts: [],
    repositoryId: "repository",
    schemaVersion: 1,
  },
  inventoryDigest: "d".repeat(64),
  targetRevision: "b".repeat(40),
});

const checkout = {
  bare: false,
  branch: "work",
  changeDigest: "c".repeat(64),
  changes: [],
  detached: false,
  headSha: "a".repeat(40),
  isCurrent: false,
  isPrimary: false,
  locked: false,
  path: "/repo-work",
  prunable: false,
};

const releasedAt = "2026-10-21T01:00:00.000Z";
const releaseEvent = (
  overrides: Partial<WorktreeCoordinationEvent> = {}
): WorktreeCoordinationEvent => ({
  actorAgentId: OWNER,
  claimId: "claim-one",
  createdAt: releasedAt,
  eventId: "event-released-state-1",
  state: "released",
  ...overrides,
});
const released = claimFixture({
  releaseReason: "owner-release",
  state: "released",
  updatedAt: releasedAt,
});

test("replan files are created only through plain state directories", () => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  const lease = startLoop(fixture.root, "controller", "ship");
  const common = captureInventory(fixture.root).repository.commonGitDirectory;
  const history = join(common, "simple-changes", "history", lease.runId);
  mkdirSync(history, { recursive: true });
  // A non-directory where the observation directory belongs is refused by
  // the contained state-directory helper, not met by a recursive mkdir.
  const blocker = join(history, "status-observations");
  writeFileSync(blocker, "not a directory\n");
  expect(() => loopReplanStatus(fixture.root)).toThrow(
    "is not a plain directory"
  );
  expect(readFileSync(blocker, "utf8")).toBe("not a directory\n");
  rmSync(blocker);
  const { statusDigest } = loopReplanStatus(fixture.root);
  expect(readdirSync(join(history, "status-observations"))).toEqual([
    `${statusDigest}.json`,
  ]);
});

test("the pure delta accepts exactly one owner release and refuses each other difference", () => {
  const approved = observationFixture([claimFixture()]);
  const accepted = replanApprovalDelta(
    approved,
    observationFixture([released], [releaseEvent()]),
    [checkout]
  );
  expect(accepted.refusals).toEqual([]);
  expect(replanDeltaAccepted(accepted)).toBe(true);
  expect(describeReplanDelta(accepted)).toContain("Verified owner release:");
  // No difference at all is not a delta to accept.
  expect(replanDeltaAccepted(replanApprovalDelta(approved, approved, []))).toBe(
    false
  );
  const refused = (
    current: ReplanObservation,
    worktrees = [checkout],
    from = approved
  ) => {
    const delta = replanApprovalDelta(from, current, worktrees);
    expect(replanDeltaAccepted(delta)).toBe(false);
    return delta.refusals.join("\n");
  };
  expect(refused(observationFixture([], [releaseEvent()]))).toContain(
    "was removed"
  );
  expect(
    refused(
      observationFixture(
        [released],
        [releaseEvent(), releaseEvent({ eventId: "event-released-state-2" })]
      )
    )
  ).toContain("has 2 new coordination events");
  expect(
    refused(observationFixture([released], [releaseEvent()]), [], approved)
  ).toContain("the checkout the approval observed is absent");
  expect(
    refused(
      observationFixture([released], [releaseEvent()]),
      [checkout],
      observationFixture(
        [claimFixture()],
        [releaseEvent({ eventId: "event-earlier", state: "active" })]
      )
    )
  ).toContain("removed or rewritten");
  expect(
    refused(
      observationFixture(
        [released, claimFixture({ claimId: "claim-two" })],
        [releaseEvent()]
      )
    )
  ).toContain("now holds that checkout");
  expect(
    refused(
      observationFixture(
        [claimFixture({ releaseReason: "shipped", state: "released" })],
        [releaseEvent({ actorAgentId: "controller" })]
      )
    )
  ).toContain("(reason shipped)");
  expect(
    refused(
      observationFixture([claimFixture()], [releaseEvent({ state: "paused" })])
    )
  ).toContain(
    "set claim claim-one to paused, which no verified release explains"
  );
  // An unrelated event cannot share the release's event ID.
  expect(
    refused(
      observationFixture(
        [released, claimFixture({ claimId: "claim-two", path: "/other" })],
        [
          releaseEvent(),
          releaseEvent({ claimId: "claim-two", state: "paused" }),
        ]
      ),
      [checkout],
      observationFixture([
        claimFixture(),
        claimFixture({ claimId: "claim-two", path: "/other" }),
      ])
    )
  ).toContain("repeats event event-released-state-1");
  // Untouched claims keep their observed order; only the release moves.
  const three = ["claim-two", "claim-three"].map((claimId) =>
    claimFixture({ claimId, path: `/${claimId}` })
  );
  const [two, threeClaim] = three;
  if (!(two && threeClaim)) {
    throw new Error("missing claims");
  }
  const ordered = observationFixture([claimFixture(), two, threeClaim]);
  expect(
    replanDeltaAccepted(
      replanApprovalDelta(
        ordered,
        observationFixture([two, threeClaim, released], [releaseEvent()]),
        [checkout]
      )
    )
  ).toBe(true);
  expect(
    refused(
      observationFixture([threeClaim, two, released], [releaseEvent()]),
      [checkout],
      ordered
    )
  ).toContain("Claims were reordered");
  const withReceipt = observationFixture([released], [releaseEvent()]);
  withReceipt.coordination.receipts = [
    {
      acknowledgedAt: releasedAt,
      branch: "work",
      changeDigest: "c".repeat(64),
      claimId: "claim-one",
      disposition: "preserve-in-place",
      headSha: "a".repeat(40),
      ownerAgentId: OWNER,
      path: "/repo-work",
      reason: "fixture",
      receiptId: "receipt-one",
      requestingRunId: "run",
      schemaVersion: 1,
    },
  ];
  expect(refused(withReceipt)).toContain("Pause receipts changed.");
});

test("unfrozen legacy resume does not advertise an unavailable replan", () => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  startLoop(fixture.root, "controller", "ship");
  const { commonGitDirectory } = captureInventory(fixture.root).repository;
  const activePath = loopLeasePath(commonGitDirectory);
  const stored = JSON.parse(readFileSync(activePath, "utf8")) as LoopLease;
  stored.mode = "resume";
  stored.shipmentScopeFrozenAt = null;
  stored.firstMutationAt = new Date().toISOString();
  writeFileSync(activePath, JSON.stringify(stored));
  const status = loopReplanStatus(fixture.root);
  expect(status.nextCommand).toBeNull();
  expect(status.blocker).toContain("unfrozen Resume");
  expect(JSON.parse(readFileSync(activePath, "utf8"))).toEqual(stored);
});

test("the actual lease cannot turn a GitLab source SHA into a target guard", () => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  const lease = startLoop(fixture.root, "controller", "ship");
  git(fixture.root, [
    "remote",
    "add",
    "origin",
    "https://gitlab.com/fixture/simple-changes-test.git",
  ]);
  const guard = inspectIndependentMergeProvider(fixture.root, lease.runId);
  expect(guard.allowed).toBe(false);
  expect(guard.reason).toBe("atomic-target-unavailable");
  expect(guard.targetGuard).toBe("source-only");
  const cli = fileURLToPath(
    new URL(
      "../../../skills/simple-changes/scripts/simple-changes.ts",
      import.meta.url
    )
  );
  const common = captureInventory(fixture.root).repository.commonGitDirectory;
  const before = readFileSync(loopLeasePath(common), "utf8");
  const invocation = (runId: string) =>
    spawnSync([
      process.execPath,
      cli,
      "loop",
      "independent-merge-status",
      "--repo",
      fixture.root,
      "--run-id",
      runId,
      "--json",
    ]);
  const status = invocation(lease.runId);
  expect(status.exitCode).toBe(0);
  expect(JSON.parse(status.stdout.toString())).toEqual(guard);
  expect(invocation("wrong-run").exitCode).not.toBe(0);
  expect(readFileSync(loopLeasePath(common), "utf8")).toBe(before);
  expect(existsSync(join(common, "simple-changes", "independent-merge"))).toBe(
    false
  );
  expect(() =>
    inspectIndependentMergeProvider(fixture.root, "wrong-run")
  ).toThrow();
});

const mutatedLegacyFixture = () => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  startLoop(fixture.root, "controller", "ship");
  const { commonGitDirectory } = captureInventory(fixture.root).repository;
  const activePath = loopLeasePath(commonGitDirectory);
  const stored = JSON.parse(readFileSync(activePath, "utf8")) as LoopLease;
  stored.mode = "resume";
  stored.shipmentScopeFrozenAt = null;
  stored.firstMutationAt = new Date().toISOString();
  writeFileSync(activePath, JSON.stringify(stored));
  return { activePath, commonGitDirectory, fixture };
};

test.skipIf(process.platform === "win32")(
  "both status commands dispatch only no-lock/no-lazy-fetch Git with fsmonitor disabled",
  () => {
    const { activePath, commonGitDirectory, fixture } = mutatedLegacyFixture();
    const { runId } = JSON.parse(readFileSync(activePath, "utf8")) as LoopLease;
    const index = join(commonGitDirectory, "index");
    const before = readFileSync(index);
    const shimDir = join(fixture.base, "inspection-git");
    mkdirSync(shimDir);
    const marker = join(shimDir, "git-invoked");
    const trace = join(shimDir, "ambient-trace");
    // A fixture-local shim verifies the environment for every real Git child.
    writeFileSync(
      join(shimDir, "git"),
      [
        "#!/bin/sh",
        '[ "$GIT_OPTIONAL_LOCKS" = 0 ] && [ "$GIT_NO_LAZY_FETCH" = 1 ] &&',
        '  [ "$GIT_CONFIG_KEY_0" = core.fsmonitor ] && [ "$GIT_CONFIG_VALUE_0" = false ] || exit 101',
        'printf invoked >> "$SC_TEST_GIT_MARKER"',
        'exec "$SC_TEST_REAL_GIT" "$@"',
        "",
      ].join("\n"),
      { mode: 0o700 }
    );
    const cli = fileURLToPath(
      new URL(
        "../../../skills/simple-changes/scripts/simple-changes.ts",
        import.meta.url
      )
    );
    const realGit = which("git");
    if (!realGit) {
      throw new Error("Git fixture requires Git on PATH");
    }
    for (const [command, flag, value] of [
      ["legacy-archive-status", "--agent-id", "controller"],
      ["independent-merge-status", "--run-id", runId],
    ] as const) {
      const invocation = spawnSync(
        [
          process.execPath,
          cli,
          "loop",
          command,
          "--repo",
          fixture.root,
          flag,
          value,
          "--json",
        ],
        {
          env: {
            ...process.env,
            GIT_NO_LAZY_FETCH: "0",
            GIT_OPTIONAL_LOCKS: "1",
            GIT_TRACE2_EVENT: trace,
            PATH: `${shimDir}:${process.env.PATH}`,
            SC_TEST_GIT_MARKER: marker,
            SC_TEST_REAL_GIT: realGit,
          },
        }
      );
      expect(invocation.stderr.toString()).toBe("");
      expect(invocation.exitCode).toBe(0);
      expect(readFileSync(marker, "utf8")).not.toBe("");
      rmSync(marker);
      expect(existsSync(trace)).toBe(false);
      expect(readFileSync(index)).toEqual(before);
      expect(existsSync(`${index}.lock`)).toBe(false);
    }
  }
);

test("legacy archive rejects changed inventory and pending Git operations", () => {
  const { activePath, commonGitDirectory, fixture } = mutatedLegacyFixture();
  const observation = inspectLegacyResumeArchive(fixture.root, "controller");
  writeFixture(fixture.root, "local-edits.txt", "preserve these");
  expect(() =>
    archiveLegacyResume(fixture.root, {
      ...observation,
      agentId: "controller",
      approvalReference: "synthetic-owner-approval",
      approvedBy: "fixture-owner",
      reason: "No cleanup",
    })
  ).toThrow(FRESH_INVENTORY_MESSAGE);
  expect(existsSync(activePath)).toBe(true);
  writeFileSync(join(commonGitDirectory, "MERGE_HEAD"), "pending");
  expect(() => inspectLegacyResumeArchive(fixture.root, "controller")).toThrow(
    PENDING_OPERATIONS_MESSAGE
  );
});

test.skipIf(process.platform === "win32")(
  "legacy archive moves only the approved original lease and grants no delivery credit",
  () => {
    const { activePath, fixture } = mutatedLegacyFixture();
    writeFixture(fixture.root, "local-edits.txt", "keep all files");
    const observation = inspectLegacyResumeArchive(fixture.root, "controller");
    const original = readFileSync(activePath, "utf8");
    const before = captureInventory(fixture.root).baselineDigest;
    const cli = fileURLToPath(
      new URL(
        "../../../skills/simple-changes/scripts/simple-changes.ts",
        import.meta.url
      )
    );
    const args = [
      process.execPath,
      cli,
      "loop",
      "archive-legacy-resume",
      "--repo",
      fixture.root,
      "--agent-id",
      "controller",
      "--run-id",
      observation.runId,
      "--status-digest",
      observation.approvalDigest,
      "--approved-by",
      "fixture-owner",
      "--reason",
      "No cleanup",
      "--json",
    ];
    expect(spawnSync(args).exitCode).not.toBe(0);
    expect(existsSync(activePath)).toBe(true);
    const archived = spawnSync([
      ...args,
      "--approval-reference",
      "synthetic-owner-approval",
    ]);
    expect(archived.exitCode).toBe(0);
    const result = JSON.parse(archived.stdout.toString());
    expect(result.outcome).toBe("archived-unfinished");
    expect(existsSync(activePath)).toBe(false);
    expect(readFileSync(result.archive, "utf8")).toBe(original);
    expect(captureInventory(fixture.root).baselineDigest).toBe(before);
    expect(readFileSync(join(fixture.root, "local-edits.txt"), "utf8")).toBe(
      "keep all files"
    );
  }
);
