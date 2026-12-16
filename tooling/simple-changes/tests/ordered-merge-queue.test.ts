import { afterEach, expect, test } from "bun:test";
import { captureInventory } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  type LiveQueueChange,
  mergeNextOrderedCandidate,
  type OrderedQueueProvider,
  prepareOrderedQueue,
} from "../../../skills/simple-changes/scripts/lib/ordered-merge-queue.ts";
import { orderedMergeQueueFileStore } from "../../../skills/simple-changes/scripts/lib/ordered-merge-queue-store.ts";
import { createTestRepository, type TestRepository } from "./helpers.ts";

const fixtures: TestRepository[] = [];
const lockMessage = /lock/iu;
afterEach(() => {
  for (const fixture of fixtures) {
    fixture.cleanup();
  }
  fixtures.length = 0;
});

const sha = (char: string) => char.repeat(40);
const setup = () => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  const common = captureInventory(fixture.root).repository.commonGitDirectory;
  const input = {
    openingSha: sha("0"),
    orderedChanges: [
      {
        id: "MR-A",
        independentReviewDigest: sha("1"),
        requiredChecksDigest: sha("2"),
        sourceSha: sha("a"),
      },
      {
        id: "MR-B",
        independentReviewDigest: sha("3"),
        requiredChecksDigest: sha("2"),
        sourceSha: sha("b"),
      },
    ],
    parallelism: 2,
    queueId: "controller-1",
    target: { project: "project", provider: "mock-exact", target: "main" },
  };
  const sources = new Map<string, LiveQueueChange>(
    input.orderedChanges.map((item) => [
      item.id,
      { ...item, eligibility: "eligible" },
    ])
  );
  const state = {
    ack: true,
    current: 0,
    dispatched: [] as string[],
    live: input.openingSha,
    peak: 0,
    started: [] as string[],
    targetOverride: null as string | null,
  };
  const owned = new Map<string, string>();
  const provider: OrderedQueueProvider = {
    authorizeMerge: async () => state.ack,
    capabilities: {
      atomicTargetAndSource: true,
      mode: "provider-exact",
      ownedChecksIdempotent: true,
    },
    mergeExactly: (_, candidate) => {
      expect(candidate.predecessorSha).toBe(state.live);
      state.dispatched.push(candidate.source.id);
      state.live = state.targetOverride ?? candidate.integrationSha ?? sha("f");
      return Promise.resolve(state.live);
    },
    ownCheck: async (_, candidate) => {
      state.current += 1;
      state.peak = Math.max(state.peak, state.current);
      state.started.push(candidate.source.id);
      await Promise.resolve();
      const id = owned.get(candidate.binding) ?? `check-${owned.size + 1}`;
      owned.set(candidate.binding, id);
      state.current -= 1;
      return { candidateBinding: candidate.binding, id, result: "passed" };
    },
    prepareExact: async (_, source, predecessorSha) => ({
      commitSha: source.id === "MR-A" ? sha("c") : sha("d"),
      predecessorSha,
      sourceSha: source.sourceSha,
    }),
    readChange: async (_, id) => sources.get(id) ?? null,
    readTarget: async () => state.live,
  };
  return { common, input, provider, sources, state };
};

test("two checks start before the first merge; exact B survives restart without duplicate dispatch", async () => {
  const { common, input, provider, state } = setup();
  const first = await prepareOrderedQueue(
    input,
    orderedMergeQueueFileStore(common),
    provider
  );
  expect(state.peak).toBe(2);
  expect(state.started).toEqual(["MR-A", "MR-B"]);
  expect(state.dispatched).toHaveLength(0);
  expect(first.checks.map(({ result }) => result)).toEqual([
    "passed",
    "passed",
  ]);
  expect(
    (
      await mergeNextOrderedCandidate(
        input,
        orderedMergeQueueFileStore(common),
        provider
      )
    ).outcome
  ).toBe("merged");
  expect(state.dispatched).toEqual(["MR-A"]);
  await prepareOrderedQueue(
    input,
    orderedMergeQueueFileStore(common),
    provider
  );
  expect(state.started).toEqual(["MR-A", "MR-B"]);
  expect(
    (
      await mergeNextOrderedCandidate(
        input,
        orderedMergeQueueFileStore(common),
        provider
      )
    ).outcome
  ).toBe("merged");
  expect(state.dispatched).toEqual(["MR-A", "MR-B"]);
});

test("different actual predecessor forces exact verification before B", async () => {
  const { common, input, provider, state } = setup();
  const store = orderedMergeQueueFileStore(common);
  await prepareOrderedQueue(input, store, provider);
  state.targetOverride = sha("e");
  expect(
    (await mergeNextOrderedCandidate(input, store, provider)).outcome
  ).toBe("target-mismatch");
  expect((await prepareOrderedQueue(input, store, provider)).blocker).toBe(
    "live-target-drift"
  );
  expect(
    (await mergeNextOrderedCandidate(input, store, provider)).outcome
  ).toBe("blocked");
  expect(state.dispatched).toEqual(["MR-A"]);
});

test.each(["held", "failed", "withdrawn", "source", "target", "gate"] as const)(
  "does not merge or reuse stale evidence after %s moves",
  async (change) => {
    const { common, input, provider, sources, state } = setup();
    const store = orderedMergeQueueFileStore(common);
    await prepareOrderedQueue(input, store, provider);
    const a = sources.get("MR-A");
    if (!a) {
      throw new Error("Missing fixture");
    }
    if (change === "target") {
      state.live = sha("e");
    } else if (change === "gate") {
      state.ack = false;
    } else if (change === "source") {
      sources.set("MR-A", { ...a, sourceSha: sha("f") });
    } else {
      sources.set("MR-A", { ...a, eligibility: change });
    }
    expect(
      (await mergeNextOrderedCandidate(input, store, provider)).outcome
    ).toBe("blocked");
    expect(state.dispatched).toEqual([]);
  }
);

test("unsupported provider offers only bounded preflight and serial fallback", async () => {
  const { common, input, provider, state } = setup();
  const store = orderedMergeQueueFileStore(common);
  provider.capabilities = {
    mode: "preflight-only",
    reason: "Provider does not pin exact target",
  };
  provider.prepareExact = () => Promise.reject(new Error("must not speculate"));
  provider.mergeExactly = () => Promise.reject(new Error("must not merge"));
  const limited = { ...input, parallelism: 1 };
  const first = await prepareOrderedQueue(limited, store, provider);
  expect(first.mode).toBe("preflight-only");
  expect(first.checks.map(({ candidate }) => candidate.integrationSha)).toEqual(
    [null, null]
  );
  expect(first.checks.map(({ result }) => result)).toEqual([
    "passed",
    "not-started",
  ]);
  await prepareOrderedQueue(limited, store, provider);
  expect(state.peak).toBe(1);
  expect(
    (await mergeNextOrderedCandidate(limited, store, provider)).outcome
  ).toBe("serial-fallback");
});

test("restart reattaches to an owned waiting run only when its binding matches", async () => {
  const { common, input, provider, state } = setup();
  const store = orderedMergeQueueFileStore(common);
  const original = provider.ownCheck;
  provider.ownCheck = async (...args) => ({
    ...(await original(...args)),
    result: "waiting",
  });
  await prepareOrderedQueue(input, store, provider);
  provider.ownCheck = original;
  expect(
    (
      await prepareOrderedQueue(
        input,
        orderedMergeQueueFileStore(common),
        provider
      )
    ).checks.map((x) => ("ownedCheckId" in x ? x.ownedCheckId : null))
  ).toEqual(["check-1", "check-2"]);
  expect(state.dispatched).toEqual([]);
});

test("replacement bindings wait for existing checks to release capacity", async () => {
  const { common, input, provider, state } = setup();
  const store = orderedMergeQueueFileStore(common);
  const initialCheck = provider.ownCheck;
  const prepare = provider.prepareExact;
  provider.ownCheck = async (...args) => ({
    ...(await initialCheck(...args)),
    result: "waiting",
  });
  await prepareOrderedQueue(input, store, provider);
  provider.prepareExact = async (...args) => ({
    ...(await prepare(...args)),
    commitSha: args[1].id === "MR-A" ? sha("e") : sha("f"),
  });
  await prepareOrderedQueue(input, store, provider);
  expect(state.started).toEqual(["MR-A", "MR-B"]);
  provider.inspectOwnedCheck = async (_, candidate) => ({
    candidateBinding: candidate.binding,
    id: candidate.source.id === "MR-A" ? "check-1" : "check-2",
    result: "passed",
  });
  await prepareOrderedQueue(input, store, provider);
  expect(state.started).toEqual(["MR-A", "MR-B", "MR-A", "MR-B"]);
});

test("keeps an uncertain superseded reservation until the provider confirms it never started", async () => {
  const { common, input, provider, state } = setup();
  const store = orderedMergeQueueFileStore(common);
  const prepare = provider.prepareExact;
  const own = provider.ownCheck;
  provider.ownCheck = () =>
    Promise.reject(new Error("Fixture acknowledgement unavailable"));
  expect((await prepareOrderedQueue(input, store, provider)).blocker).toBe(
    "owned-check-unverified"
  );
  provider.ownCheck = own;
  provider.prepareExact = async (...args) => ({
    ...(await prepare(...args)),
    commitSha: args[1].id === "MR-A" ? sha("e") : sha("f"),
  });
  provider.inspectOwnedCheck = async () => null;
  await prepareOrderedQueue(input, store, provider);
  expect(state.started).toEqual([]);
  provider.inspectOwnedCheck = function (_, candidate) {
    expect(this).toBe(provider);
    return Promise.resolve({
      candidateBinding: candidate.binding,
      id: null,
      result: "never-created",
    });
  };
  await prepareOrderedQueue(input, store, provider);
  expect(state.started).toEqual(["MR-A", "MR-B"]);
});

test("does not discard a known waiting check on absence, but accepts its exact cancellation", async () => {
  const { common, input, provider, state } = setup();
  const store = orderedMergeQueueFileStore(common);
  const prepare = provider.prepareExact;
  const own = provider.ownCheck;
  provider.ownCheck = async (...args) => ({
    ...(await own(...args)),
    result: "waiting",
  });
  await prepareOrderedQueue(input, store, provider);
  provider.ownCheck = own;
  provider.prepareExact = async (...args) => ({
    ...(await prepare(...args)),
    commitSha: args[1].id === "MR-A" ? sha("e") : sha("f"),
  });
  provider.inspectOwnedCheck = async (_, candidate) => ({
    candidateBinding: candidate.binding,
    id: null,
    result: "never-created",
  });
  await prepareOrderedQueue(input, store, provider);
  expect(state.started).toEqual(["MR-A", "MR-B"]);
  provider.inspectOwnedCheck = async (_, candidate) => ({
    candidateBinding: candidate.binding,
    id: candidate.source.id === "MR-A" ? "foreign-check" : "check-2",
    result: "cancelled",
  });
  expect(
    (await prepareOrderedQueue(input, store, provider)).checks
  ).toHaveLength(2);
  expect(state.started).toHaveLength(3);
});

test("reordering cannot silently reuse the old exact chain", async () => {
  const { common, input, provider } = setup();
  const store = orderedMergeQueueFileStore(common);
  await prepareOrderedQueue(input, store, provider);
  const changed = {
    ...input,
    orderedChanges: [...input.orderedChanges].reverse(),
  };
  await expect(prepareOrderedQueue(changed, store, provider)).rejects.toThrow(
    "Queue changed"
  );
  const replanned = { ...changed, queueId: "controller-approved-reordered" };
  expect(
    (await mergeNextOrderedCandidate(replanned, store, provider)).outcome
  ).toBe("needs-preflight");
  await prepareOrderedQueue(replanned, store, provider);
  await expect(prepareOrderedQueue(input, store, provider)).rejects.toThrow(
    "retired"
  );
});
test("failed predecessor makes the previously requested dependent ineligible", async () => {
  const { common, input, provider, state } = setup();
  const store = orderedMergeQueueFileStore(common);
  const original = provider.ownCheck;
  provider.ownCheck = async (...args) => {
    const checked = await original(...args);
    return {
      ...checked,
      result: args[1].source.id === "MR-A" ? "failed" : "passed",
    };
  };
  await prepareOrderedQueue(input, store, provider);
  expect((await prepareOrderedQueue(input, store, provider)).blocker).toBe(
    "failed-check-MR-A"
  );
  expect(
    (await mergeNextOrderedCandidate(input, store, provider)).outcome
  ).toBe("blocked");
  expect(state.dispatched).toEqual([]);
});

test("the target mutex prevents concurrent actual merge dispatch", async () => {
  const { common, input, provider, state } = setup();
  const store = orderedMergeQueueFileStore(common);
  await prepareOrderedQueue(input, store, provider);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = provider.mergeExactly;
  provider.mergeExactly = async (...args) => {
    started.resolve();
    await release.promise;
    return original(...args);
  };
  const first = mergeNextOrderedCandidate(input, store, provider);
  await started.promise;
  try {
    await expect(
      mergeNextOrderedCandidate(
        input,
        orderedMergeQueueFileStore(common),
        provider
      )
    ).rejects.toThrow(lockMessage);
    expect(state.dispatched).toHaveLength(0);
  } finally {
    release.resolve();
  }
  expect((await first).outcome).toBe("merged");
  expect(state.dispatched).toEqual(["MR-A"]);
});

test("target advance after the existing guards pass still prevents merge", async () => {
  const { common, input, provider, state } = setup();
  const store = orderedMergeQueueFileStore(common);
  await prepareOrderedQueue(input, store, provider);
  provider.authorizeMerge = () => {
    state.live = sha("e");
    return Promise.resolve(true);
  };
  expect(
    (await mergeNextOrderedCandidate(input, store, provider)).outcome
  ).toBe("blocked");
  expect(state.dispatched).toEqual([]);
});

test("provider capability withdrawn during authorization never dispatches a merge", async () => {
  const { common, input, provider, state } = setup();
  const store = orderedMergeQueueFileStore(common);
  await prepareOrderedQueue(input, store, provider);
  const initial = provider.capabilities;
  provider.authorizeMerge = () => {
    provider.capabilities = { mode: "preflight-only", reason: "source-only" };
    return Promise.resolve(true);
  };
  expect(
    (await mergeNextOrderedCandidate(input, store, provider)).outcome
  ).toBe("serial-fallback");
  expect(state.dispatched).toEqual([]);
  provider.capabilities = initial;
  provider.authorizeMerge = async () => true;
  expect(
    (await mergeNextOrderedCandidate(input, store, provider)).outcome
  ).toBe("merged");
});

test.each(["read-change", "prepare-exact"] as const)(
  "withdrawn capability during %s never submits checks",
  (phase) => {
    const { common, input, provider, state } = setup();
    const read = provider.readChange;
    const prepare = provider.prepareExact;
    let prepared = 0;
    const downgrade = () => {
      provider.capabilities = { mode: "preflight-only", reason: "source-only" };
    };
    provider.readChange = async (...args) => {
      const value = await read(...args);
      if (phase === "read-change") {
        downgrade();
      }
      return value;
    };
    provider.prepareExact = async (...args) => {
      prepared += 1;
      const value = await prepare(...args);
      if (phase === "prepare-exact") {
        downgrade();
      }
      return value;
    };
    return prepareOrderedQueue(
      input,
      orderedMergeQueueFileStore(common),
      provider
    ).then((result) => {
      expect(result).toMatchObject({
        blocker: "provider-capability-changed",
        checks: [],
        mode: "preflight-only",
      });
      expect(prepared).toBe(phase === "read-change" ? 0 : 1);
      expect(state.started).toEqual([]);
    });
  }
);

test("a downgrade after durable reservation releases only undispatched local reservations", async () => {
  const { common, input, provider, state } = setup();
  const initial = provider.capabilities;
  let saves = 0;
  // Trigger the change immediately after the second, reservation-bearing,
  // publication. The fixture later restores capability to verify recovery.
  const store = orderedMergeQueueFileStore(common, () => {
    saves += 1;
    if (saves === 2) {
      provider.capabilities = { mode: "preflight-only", reason: "source-only" };
    }
  });
  const halted = await prepareOrderedQueue(input, store, provider);
  expect(halted).toMatchObject({
    blocker: "provider-capability-changed",
    mode: "preflight-only",
  });
  expect(halted.checks.every(({ result }) => result === "not-started")).toBe(
    true
  );
  expect(state.started).toEqual([]);
  provider.capabilities = initial;
  const resumed = await prepareOrderedQueue(input, store, provider);
  expect(resumed.checks[0]?.result).toBe("passed");
  expect(state.started.length).toBeGreaterThan(0);
});

test("an unconfirmed durable queue write never dispatches a merge", async () => {
  const { common, input, provider, state } = setup();
  const store = orderedMergeQueueFileStore(common);
  await prepareOrderedQueue(input, store, provider);
  const refused = orderedMergeQueueFileStore(common, () => {
    throw new Error("directory sync unavailable");
  });
  await expect(
    mergeNextOrderedCandidate(input, refused, provider)
  ).rejects.toThrow("directory sync unavailable");
  expect(state.dispatched).toEqual([]);
  expect(
    (await mergeNextOrderedCandidate(input, store, provider)).outcome
  ).toBe("blocked");
});

test("an interrupted dispatch intent survives, then reordering waits for read-only reconciliation", async () => {
  const { common, input, provider } = setup();
  const store = orderedMergeQueueFileStore(common);
  const original = provider.ownCheck;
  const owned = new Map<
    string,
    Awaited<ReturnType<OrderedQueueProvider["ownCheck"]>>
  >();
  provider.ownCheck = async (...args) => {
    const receipt = await original(...args);
    owned.set(receipt.candidateBinding, receipt);
    throw new Error("connection dropped after provider owned the request");
  };
  expect((await prepareOrderedQueue(input, store, provider)).blocker).toBe(
    "owned-check-unverified"
  );
  const replan = { ...input, queueId: "approved-replan" };
  await expect(
    prepareOrderedQueue(replan, orderedMergeQueueFileStore(common), provider)
  ).rejects.toThrow("waiting checks");
  provider.inspectOwnedCheck = (_, candidate) =>
    Promise.resolve(owned.get(candidate.binding) ?? null);
  provider.ownCheck = original;
  expect(
    (
      await prepareOrderedQueue(
        replan,
        orderedMergeQueueFileStore(common),
        provider
      )
    ).checks.map(({ result }) => result)
  ).toEqual(["passed", "passed"]);
});

test("an ambiguous merge result is not retried across restart", async () => {
  const { common, input, provider, state } = setup();
  const store = orderedMergeQueueFileStore(common);
  await prepareOrderedQueue(input, store, provider);
  provider.mergeExactly = (_, candidate) => {
    state.dispatched.push(candidate.source.id);
    return Promise.reject(new Error("ambiguous transport result"));
  };
  await expect(
    mergeNextOrderedCandidate(input, store, provider)
  ).rejects.toThrow("ambiguous transport");
  expect(
    (
      await mergeNextOrderedCandidate(
        input,
        orderedMergeQueueFileStore(common),
        provider
      )
    ).outcome
  ).toBe("blocked");
  expect(state.dispatched).toEqual(["MR-A"]);
});
