import { sha256Json } from "./hash.ts";

const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const maxCandidates = 24;
const maxParallel = 4;
const kindVersion = 1;

export interface OrderedMergeTarget {
  project: string;
  provider: string;
  target: string;
}

export interface OrderedMergeChange {
  id: string;
  independentReviewDigest: string;
  requiredChecksDigest: string;
  sourceSha: string;
}

export interface LiveQueueChange extends OrderedMergeChange {
  eligibility: "eligible" | "failed" | "held" | "withdrawn";
}

interface QueueInput {
  openingSha: string;
  orderedChanges: readonly OrderedMergeChange[];
  parallelism: number;
  queueId: string;
  target: OrderedMergeTarget;
}

interface Candidate {
  binding: string;
  integrationSha: string | null;
  mode: "preflight" | "exact";
  predecessorSha: string | null;
  source: OrderedMergeChange;
}

interface RunReceipt {
  candidate: Candidate;
  ownedCheckId: string | null;
  result: OwnedCheckResult | "never-created" | "cancelled";
}

type OwnedCheckResult = "waiting" | "passed" | "failed";

interface QueueState {
  activeQueue: string;
  confirmed: Record<string, string>;
  mergeIntent: string | null;
  orderedInput: string;
  priorQueues: string[];
  receipts: Record<string, RunReceipt>;
  target: OrderedMergeTarget;
  version: 1;
}

export interface OrderedQueueStore {
  // Must serialize every queue for this provider/project/target, including
  // concurrently running controllers. The backing writer must commit atomically.
  exclusive: <T>(
    target: OrderedMergeTarget,
    operation: (record: {
      read: () => QueueState | null;
      save: (state: QueueState) => void;
    }) => Promise<T>
  ) => Promise<T>;
}

type Capabilities =
  | { mode: "preflight-only"; reason: string }
  | {
      mode: "provider-exact";
      atomicTargetAndSource: true;
      ownedChecksIdempotent: true;
    };

type OwnedCheckEvidence =
  | {
      candidateBinding: string;
      id: string;
      result: OwnedCheckResult | "cancelled";
    }
  | { candidateBinding: string; id: null; result: "never-created" };

export interface OrderedQueueProvider {
  // Called only while holding target serialization, just before the CAS merge.
  // The consumer must run the real existing review/CI/hold/non-author gate.
  authorizeMerge: (
    target: OrderedMergeTarget,
    candidate: Candidate,
    receipt: RunReceipt
  ) => Promise<boolean>;
  capabilities: Capabilities;
  // Read-only lookup for exact records even if the source is held, stale or
  // withdrawn. Never dispatch. "never-created" needs authoritative evidence
  // that this key was not accepted and cannot still be accepted later; a
  // missing/404/uncertain response must be null. "cancelled" is terminal
  // provider evidence for the exact owned run, never a local cancel request.
  inspectOwnedCheck?: (
    target: OrderedMergeTarget,
    candidate: Candidate
  ) => Promise<OwnedCheckEvidence | null>;
  mergeExactly: (
    target: OrderedMergeTarget,
    candidate: Candidate
  ) => Promise<string>;
  // The backend must find or start only this project/target's owned exact
  // check. It must not start a duplicate after interruption for the same key.
  ownCheck: (
    target: OrderedMergeTarget,
    candidate: Candidate
  ) => Promise<{
    id: string;
    candidateBinding: string;
    result: OwnedCheckResult;
  }>;
  // This method must return an actual prepared provider object, not a locally
  // predicted hash or tree. A provider without this guarantee is preflight-only.
  prepareExact: (
    target: OrderedMergeTarget,
    source: OrderedMergeChange,
    predecessorSha: string
  ) => Promise<{
    commitSha: string;
    sourceSha: string;
    predecessorSha: string;
  }>;
  readChange: (
    target: OrderedMergeTarget,
    id: string
  ) => Promise<LiveQueueChange | null>;
  readTarget: (target: OrderedMergeTarget) => Promise<string>;
}

const validRevision = (sha: string) =>
  typeof sha === "string" && commit.test(sha);

const sameTarget = (a: OrderedMergeTarget, b: OrderedMergeTarget) =>
  a.provider === b.provider && a.project === b.project && a.target === b.target;

const sameSource = (a: OrderedMergeChange, b: OrderedMergeChange) =>
  a.id === b.id &&
  a.sourceSha === b.sourceSha &&
  a.independentReviewDigest === b.independentReviewDigest &&
  a.requiredChecksDigest === b.requiredChecksDigest;

const validated = (input: QueueInput) => {
  if (
    !(
      input.queueId.trim() &&
      input.target.provider.trim() &&
      input.target.project.trim() &&
      input.target.target.trim() &&
      validRevision(input.openingSha) &&
      Number.isInteger(input.parallelism)
    ) ||
    input.parallelism < 1 ||
    input.parallelism > maxParallel ||
    input.orderedChanges.length > maxCandidates ||
    new Set(input.orderedChanges.map(({ id }) => id)).size !==
      input.orderedChanges.length ||
    input.orderedChanges.some(
      (source) =>
        !(
          source.id.trim() &&
          validRevision(source.sourceSha) &&
          validRevision(source.independentReviewDigest) &&
          validRevision(source.requiredChecksDigest)
        )
    )
  ) {
    throw new Error("Invalid bounded ordered merge queue");
  }
};

const exactCapable = (provider: OrderedQueueProvider) =>
  provider.capabilities.mode === "provider-exact" &&
  provider.capabilities.atomicTargetAndSource === true &&
  provider.capabilities.ownedChecksIdempotent === true;

const getState = (input: QueueInput, state: QueueState | null): QueueState => {
  if (!state) {
    return {
      activeQueue: input.queueId,
      confirmed: {},
      mergeIntent: null,
      orderedInput: sha256Json(input),
      priorQueues: [],
      receipts: {},
      target: input.target,
      version: kindVersion,
    };
  }
  if (
    state.version !== kindVersion ||
    !sameTarget(state.target, input.target)
  ) {
    throw new Error("Target or ledger schema mismatch");
  }
  const orderedInput = sha256Json(input);
  if (state.orderedInput !== orderedInput) {
    if (state.activeQueue === input.queueId) {
      throw new Error("Queue changed; start a new explicit queue to replan");
    }
    if (state.mergeIntent) {
      throw new Error(
        "An unresolved merge attempt needs provider reconciliation"
      );
    }
    // Keep older receipts for audit. They cannot merge under a new queue ID.
    if (
      Object.values(state.receipts).some(({ result }) => result === "waiting")
    ) {
      throw new Error(
        "Ordered queue still owns waiting checks; reconcile before reordering"
      );
    }
    if (state.priorQueues.includes(input.queueId)) {
      throw new Error("Ordered queue ID was retired by a replan");
    }
    return {
      ...state,
      activeQueue: input.queueId,
      confirmed: {},
      orderedInput,
      priorQueues: [...state.priorQueues, state.activeQueue],
    };
  }
  return state;
};

function bindingFor(
  input: QueueInput,
  index: number,
  candidate: Omit<Candidate, "binding">
) {
  return sha256Json({
    openingSha: input.openingSha,
    prefix: input.orderedChanges.slice(0, index + 1),
    queueId: input.queueId,
    target: input.target,
    ...candidate,
  });
}

interface CandidatePlan {
  blocker?: string;
  candidates: Candidate[];
  exact: boolean;
}

const changedCapabilityPlan = (): CandidatePlan => ({
  blocker: "provider-capability-changed",
  candidates: [],
  exact: false,
});

async function prepareCandidate(
  provider: OrderedQueueProvider,
  target: OrderedMergeTarget,
  source: OrderedMergeChange,
  exactBase: string | null
): Promise<Omit<Candidate, "binding"> | "provider-capability-changed" | null> {
  if (exactBase === null) {
    return {
      integrationSha: null,
      mode: "preflight",
      predecessorSha: null,
      source,
    };
  }
  if (!exactCapable(provider)) {
    return "provider-capability-changed";
  }
  const evidence = await provider.prepareExact(target, source, exactBase);
  if (!exactCapable(provider)) {
    return "provider-capability-changed";
  }
  if (
    !validRevision(evidence.commitSha) ||
    evidence.predecessorSha !== exactBase ||
    evidence.sourceSha !== source.sourceSha
  ) {
    return null;
  }
  return {
    integrationSha: evidence.commitSha,
    mode: "exact",
    predecessorSha: exactBase,
    source,
  };
}
const terminalCheckFailure = (result: RunReceipt["result"] | undefined) =>
  result === "failed" || result === "cancelled";

async function candidatesFor(
  input: QueueInput,
  provider: OrderedQueueProvider,
  state: QueueState
): Promise<CandidatePlan> {
  const liveTarget = await provider.readTarget(input.target);
  const exact = exactCapable(provider);
  const candidates: Candidate[] = [];
  let base: string | null = input.openingSha;
  let confirmedTarget: string = input.openingSha;
  for (const [index, source] of input.orderedChanges.entries()) {
    // Confirmed prefixes are not eligible again. Tying the confirmed record to
    // a numeric queue position avoids special property names in proposal IDs.
    const known = state.confirmed[String(index)];
    if (known) {
      if (!validRevision(known)) {
        return {
          blocker: "invalid-confirmed-predecessor",
          candidates: [],
          exact,
        };
      }
      base = known;
      confirmedTarget = known;
      continue;
    }
    if (confirmedTarget !== liveTarget) {
      return { blocker: "live-target-drift", candidates: [], exact };
    }
    // biome-ignore lint/performance/noAwaitInLoops: stop at the first stale or ineligible member without reading later units
    const current = await provider.readChange(input.target, source.id);
    if (current?.eligibility !== "eligible" || !sameSource(current, source)) {
      return { blocker: `rebuild-after-${source.id}`, candidates, exact };
    }
    // Exact candidates are intentionally constructed in predecessor order.
    const spec = await prepareCandidate(
      provider,
      input.target,
      source,
      exact ? base : null
    );
    if (spec === "provider-capability-changed") {
      return changedCapabilityPlan();
    }
    if (!spec) {
      return {
        blocker: "provider-exact-candidate-unverified",
        candidates,
        exact,
      };
    }
    base = spec.integrationSha ?? base;
    const candidate = { ...spec, binding: bindingFor(input, index, spec) };
    const result = state.receipts[candidate.binding]?.result;
    if (terminalCheckFailure(result)) {
      return { blocker: `failed-check-${source.id}`, candidates, exact };
    }
    candidates.push(candidate);
  }
  return { candidates, exact };
}

function reconcileWaitingReceipt(
  receipt: RunReceipt,
  observed: OwnedCheckEvidence | null
): RunReceipt | null {
  if (observed?.candidateBinding !== receipt.candidate.binding) {
    return null;
  }
  if (observed.result === "never-created") {
    return receipt.ownedCheckId === null && observed.id === null
      ? { ...receipt, result: "never-created" }
      : null;
  }
  if (
    !observed.id ||
    (receipt.ownedCheckId !== null && receipt.ownedCheckId !== observed.id) ||
    !["waiting", "passed", "failed", "cancelled"].includes(observed.result)
  ) {
    return null;
  }
  return { ...receipt, ownedCheckId: observed.id, result: observed.result };
}

async function refreshWaitingChecks(
  input: QueueInput,
  provider: OrderedQueueProvider,
  state: QueueState
): Promise<void> {
  if (!provider.inspectOwnedCheck) {
    return;
  }
  const waiting = Object.values(state.receipts).filter(
    ({ result }) => result === "waiting"
  );
  await Promise.all(
    waiting.map(async (receipt) => {
      const observed = await provider.inspectOwnedCheck?.(
        input.target,
        receipt.candidate
      );
      const reconciled = reconcileWaitingReceipt(receipt, observed ?? null);
      if (reconciled) {
        state.receipts[receipt.candidate.binding] = reconciled;
      }
    })
  );
}

function reserveCheckWave(
  state: QueueState,
  candidates: Candidate[],
  parallelism: number
): Candidate[] {
  // Replacement bindings must not spend capacity already reserved by
  // waiting receipts, including a dispatch with uncertain acknowledgement.
  const outstanding = Object.values(state.receipts).filter(
    ({ result }) => result === "waiting"
  ).length;
  const recovery = candidates.filter(
    ({ binding }) => state.receipts[binding]?.result === "waiting"
  );
  const availableSlots = Math.max(0, parallelism - outstanding);
  const newChecks = candidates
    .filter(({ binding }) => {
      const receipt = state.receipts[binding];
      return !receipt || receipt.result === "never-created";
    })
    .slice(0, availableSlots);
  // Reattaching to an existing binding must be idempotent. It uses
  // its original reservation and never starts work on a replacement.
  const wave = [...recovery, ...newChecks].slice(0, parallelism);
  for (const candidate of wave) {
    const receipt = state.receipts[candidate.binding];
    if (!receipt || receipt.result === "never-created") {
      state.receipts[candidate.binding] = {
        candidate,
        ownedCheckId: null,
        result: "waiting",
      };
    }
  }
  return wave;
}

const submitOwnedCheck = async (
  provider: OrderedQueueProvider,
  target: OrderedMergeTarget,
  candidate: Candidate,
  previous: RunReceipt | undefined
): Promise<RunReceipt | null> => {
  // Revalidate immediately before this provider call, not when the wave
  // was generated or reserved. Previous reservations were never released.
  if (candidate.mode === "exact" && !exactCapable(provider)) {
    return null;
  }
  const owned = await provider.ownCheck(target, candidate);
  if (
    !owned.id ||
    owned.candidateBinding !== candidate.binding ||
    !["waiting", "passed", "failed"].includes(owned.result) ||
    (previous?.ownedCheckId && previous.ownedCheckId !== owned.id)
  ) {
    throw new Error("Owned check did not match exact candidate");
  }
  return { candidate, ownedCheckId: owned.id, result: owned.result };
};

const settleCheckWave = (
  state: QueueState,
  prior: QueueState["receipts"],
  wave: readonly Candidate[],
  evidence: readonly PromiseSettledResult<RunReceipt | null>[]
): boolean => {
  let withheld = false;
  for (const [index, result] of evidence.entries()) {
    const reserved = wave[index];
    if (result.status !== "fulfilled" || !reserved) {
      continue;
    }
    if (result.value) {
      state.receipts[result.value.candidate.binding] = result.value;
    } else {
      // This invocation knows it didn't call the provider for this
      // candidate. Preserve older reservations, not our own new one.
      withheld = true;
      const old = prior[reserved.binding];
      if (old) {
        state.receipts[reserved.binding] = old;
      } else {
        delete state.receipts[reserved.binding];
      }
    }
  }
  return withheld;
};

export const prepareOrderedQueue = (
  input: QueueInput,
  store: OrderedQueueStore,
  provider: OrderedQueueProvider
) => {
  validated(input);
  return store.exclusive(input.target, async (record) => {
    const stored = record.read();
    if (stored && sameTarget(stored.target, input.target)) {
      await refreshWaitingChecks(input, provider, stored);
      record.save(stored);
    }
    const state = getState(input, stored);
    record.save(state);
    const observed = await candidatesFor(input, provider, state);
    const plan =
      observed.exact && !exactCapable(provider)
        ? changedCapabilityPlan()
        : observed;
    const prior = { ...state.receipts };
    const wave = reserveCheckWave(state, plan.candidates, input.parallelism);
    if (wave.length) {
      record.save(state);
    }
    const evidence = await Promise.allSettled(
      wave.map((candidate) =>
        submitOwnedCheck(
          provider,
          input.target,
          candidate,
          prior[candidate.binding]
        )
      )
    );
    const withheld = settleCheckWave(state, prior, wave, evidence);
    const blocker = withheld ? "provider-capability-changed" : plan.blocker;
    record.save(state);
    return {
      blocker: evidence.some((item) => item.status === "rejected")
        ? "owned-check-unverified"
        : blocker,
      checks: plan.candidates.map(
        (item) =>
          state.receipts[item.binding] ?? {
            candidate: item,
            result: "not-started" as const,
          }
      ),
      mode:
        plan.exact && exactCapable(provider) && !withheld
          ? "exact"
          : "preflight-only",
      reason:
        provider.capabilities.mode === "preflight-only"
          ? provider.capabilities.reason
          : null,
    };
  });
};

async function stillMergeable(
  provider: OrderedQueueProvider,
  target: OrderedMergeTarget,
  candidate: Candidate,
  receipt: RunReceipt
): Promise<boolean> {
  if (!(await provider.authorizeMerge(target, candidate, receipt))) {
    return false;
  }
  // Re-read after authorization. Provider dispatch must also enforce exact
  // target and source: this read cannot stand in for an atomic condition.
  const current = await provider.readChange(target, candidate.source.id);
  return (
    current?.eligibility === "eligible" &&
    sameSource(current, candidate.source) &&
    (await provider.readTarget(target)) === candidate.predecessorSha
  );
}

const reserveMergeDispatch = (
  provider: OrderedQueueProvider,
  candidate: Candidate,
  state: QueueState,
  save: (next: QueueState) => void
): boolean => {
  if (candidate.mode !== "exact" || !exactCapable(provider)) {
    return false;
  }
  state.mergeIntent = candidate.binding;
  save(state);
  if (exactCapable(provider)) {
    return true;
  }
  // We know the provider was never called, so there is no ambiguous
  // dispatch intent to retain when capability changes during this write.
  state.mergeIntent = null;
  save(state);
  return false;
};

const dispatchExactCandidate = async (
  provider: OrderedQueueProvider,
  target: OrderedMergeTarget,
  candidate: Candidate,
  receipt: RunReceipt,
  state: QueueState,
  save: (next: QueueState) => void
): Promise<{ refused: "blocked" | "serial-fallback" } | { merged: string }> => {
  if (!(await stillMergeable(provider, target, candidate, receipt))) {
    return { refused: "blocked" };
  }
  if (!reserveMergeDispatch(provider, candidate, state, save)) {
    return { refused: "serial-fallback" };
  }
  // No asynchronous step between the final capability check and dispatch.
  return { merged: await provider.mergeExactly(target, candidate) };
};

export const mergeNextOrderedCandidate = (
  input: QueueInput,
  store: OrderedQueueStore,
  provider: OrderedQueueProvider
) => {
  validated(input);
  if (!exactCapable(provider)) {
    return Promise.resolve({ outcome: "serial-fallback" as const });
  }
  return store.exclusive(input.target, async (record) => {
    const stored = record.read();
    const state = getState(input, stored);
    if (!stored || stored.orderedInput !== state.orderedInput) {
      return { outcome: "needs-preflight" as const };
    }
    if (state.mergeIntent) {
      return { outcome: "blocked" as const };
    }
    const [candidate] = (await candidatesFor(input, provider, state))
      .candidates;
    if (!candidate) {
      return { outcome: "blocked" as const };
    }
    const receipt = state.receipts[candidate.binding];
    if (!receipt?.ownedCheckId || receipt.result !== "passed") {
      return { outcome: "needs-verification" as const };
    }
    const dispatched = await dispatchExactCandidate(
      provider,
      input.target,
      candidate,
      receipt,
      state,
      (next) => record.save(next)
    );
    if ("refused" in dispatched) {
      return { outcome: dispatched.refused };
    }
    const { merged } = dispatched;
    const observed = await provider.readTarget(input.target);
    if (
      merged !== candidate.integrationSha ||
      observed !== candidate.integrationSha
    ) {
      if (validRevision(merged) && observed === merged) {
        state.mergeIntent = null;
        record.save(state);
      }
      return { outcome: "target-mismatch" as const };
    }
    const position = input.orderedChanges.findIndex(
      ({ id }) => id === candidate.source.id
    );
    state.confirmed[String(position)] = merged;
    state.mergeIntent = null;
    record.save(state);
    return { id: candidate.source.id, outcome: "merged" as const, sha: merged };
  });
};
