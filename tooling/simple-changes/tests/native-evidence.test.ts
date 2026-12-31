import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  exportCandidate,
  type TransferWitness,
  verifyCandidate,
} from "../../../skills/simple-changes/scripts/lib/candidate-transfer.ts";
import { classifyFailure } from "../../../skills/simple-changes/scripts/lib/failure-kind.ts";
import {
  type HumanPlanHost,
  type NativeChannel,
  type RunScope,
  runApprovalPlan,
  runHumanApprovalPlan,
  withBoundAuthor,
} from "../../../skills/simple-changes/scripts/lib/native-evidence.ts";
import { createTestRepository, git, type TestRepository } from "./helpers.ts";

const fixtures: TestRepository[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.cleanup();
  }
});
const setup = () => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  const { root } = fixture;
  const head = git(root, ["rev-parse", "HEAD"]);
  const scope = {
    head,
    repository: "example/project",
    run: "run-01",
    target: head,
  };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const owner: NativeChannel = {
    actor: "owner",
    answer: (challenge) => sign(null, Buffer.from(challenge), privateKey),
    key: publicKey,
    observe: () => ({ ...scope }),
    repositoryAt: () => scope.repository,
    role: "owner",
    session: "native",
  };
  return { fixture, owner, root, scope };
};
const withApprovedRequests = (
  owner: NativeChannel,
  scope: RunScope,
  inputs: Parameters<typeof runApprovalPlan>[2],
  perform: (items: unknown[]) => number | boolean
) => {
  const results = runApprovalPlan(
    {
      ...owner,
      appendOnce: () => true,
      currentLine: () => inputs[0] ?? null,
      enabledForRun: () => true,
    },
    scope,
    inputs,
    () => true
  );
  return perform(results);
};
const requests = [
  {
    artifactDigest: "a".repeat(64),
    authority: "proposal-write",
    consequence: "export branch",
    operation: "open-proposal",
    reason: "publish",
    target: "origin feature",
  },
] as const;
test("an exact authenticated response is single use, role and scope bound", () => {
  const { scope, owner } = setup();
  let cached: Uint8Array | undefined;
  const channel = {
    ...owner,
    answer: (challenge: string) => {
      cached ??= owner.answer(challenge);
      return cached;
    },
  };
  const run = (host: NativeChannel, current: RunScope = scope) =>
    withApprovedRequests(host, current, [...requests], (items) => items.length);
  expect(run(channel)).toBe(1);
  expect(() => run(channel)).toThrow();
  expect(() => run({ ...owner, role: "custodian" })).toThrow();
  expect(() => run(owner, { ...scope, run: "another" })).toThrow();
  expect(() => run({ ...owner, answer: () => Buffer.alloc(64) })).toThrow();
  expect(() =>
    run({
      ...owner,
      answer: (challenge) => owner.answer(challenge.replace("feature", "main")),
    })
  ).toThrow();
});
test("missing actor or session never reaches the signing channel", () => {
  const { owner, scope } = setup();
  let signed = false;
  for (const field of ["actor", "session"]) {
    for (const bad of [undefined, null, 42, {}, []]) {
      const channel = {
        ...owner,
        [field]: bad,
        answer: (challenge: string) => {
          signed = true;
          return owner.answer(challenge);
        },
      };
      expect(() =>
        withApprovedRequests(channel, scope, [...requests], () => true)
      ).toThrow();
    }
  }
  expect(signed).toBe(false);
});
test("author is bound to a witnessed harness, session, commit and tree", () => {
  const { root, scope, owner } = setup();
  const host: NativeChannel = {
    ...owner,
    harness: "grok-build",
    role: "harness",
  };
  const binding = {
    agent: "owner",
    harness: "grok-build" as const,
    session: "native",
    tree: git(root, ["rev-parse", "HEAD^{tree}"]),
  };
  expect(withBoundAuthor(host, scope, root, binding, () => true)).toBe(true);
  for (const change of [
    { session: "foreign" },
    { agent: "observer" },
    { tree: scope.head },
    { harness: "grok" as const },
  ]) {
    expect(() =>
      withBoundAuthor(host, scope, root, { ...binding, ...change }, () => true)
    ).toThrow();
  }
});
test("transfer reconstructs only pinned paths without adopting a session", () => {
  const { root, scope, owner, fixture } = setup();
  const dest = join(fixture.base, "dest");
  git(root, ["clone", "--quiet", "--no-local", root, dest]);
  writeFileSync(join(root, "a.txt"), "candidate\n");
  git(root, ["add", "a.txt"]);
  const staged = git(root, ["write-tree"]);
  const witness: TransferWitness = {
    ...owner,
    allowContent: () => true,
    idleAndCompatible: () => true,
    role: "custodian",
    verifyEvidence: () => true,
  };
  const evidence = {
    checksDigest: "b".repeat(64),
    environmentDigest: "c".repeat(64),
    reviewDigest: "a".repeat(64),
  };
  const send = () => exportCandidate(root, scope, witness, ["a.txt"], evidence);
  const { candidate, pin } = send();
  const receive = () =>
    verifyCandidate(dest, scope, witness, candidate, pin, evidence);
  expect(receive()).toMatchObject({ adopted: false, tree: staged });
  const swapped = { ...candidate };
  expect(() =>
    verifyCandidate(
      dest,
      scope,
      {
        ...witness,
        answer: (challenge) => {
          swapped.patch += "x";
          return witness.answer(challenge);
        },
      },
      swapped,
      pin,
      evidence
    )
  ).toThrow("changed during decision");
  expect(existsSync(join(dest, "a.txt"))).toBe(false);
  expect(git(root, ["write-tree"])).toBe(staged);
  expect(() =>
    exportCandidate(root, scope, witness, ["other"], evidence)
  ).toThrow();
  expect(() =>
    verifyCandidate(dest, scope, witness, candidate, pin, {
      ...evidence,
      reviewDigest: "d".repeat(64),
    })
  ).toThrow();
  expect(() =>
    verifyCandidate(
      dest,
      scope,
      { ...witness, idleAndCompatible: () => false },
      candidate,
      pin,
      evidence
    )
  ).toThrow();
  expect(() =>
    verifyCandidate(
      dest,
      scope,
      witness,
      { ...candidate, patch: `${candidate.patch}x` },
      pin,
      evidence
    )
  ).toThrow();
  expect(() =>
    verifyCandidate(
      dest,
      scope,
      { ...witness, verifyEvidence: () => false },
      candidate,
      pin,
      evidence
    )
  ).toThrow();
  const state = join(dest, ".git", "simple-changes");
  mkdirSync(state, { recursive: true });
  const pending = join(state, "prepare-interrupted.json");
  writeFileSync(pending, "{}");
  expect(receive).toThrow("idle custody");
  unlinkSync(pending);
  const linked = join(fixture.base, "linked");
  git(dest, ["worktree", "add", "-b", "linked", linked]);
  writeFileSync(
    join(git(linked, ["rev-parse", "--absolute-git-dir"]), "index.lock"),
    "busy"
  );
  expect(() =>
    verifyCandidate(linked, scope, witness, candidate, pin, evidence)
  ).toThrow("idle custody");
  git(dest, ["update-index", "--assume-unchanged", "README.md"]);
  writeFileSync(join(dest, "README.md"), "hidden edit");
  expect(receive).toThrow("clean");
  writeFileSync(join(dest, "dirty.txt"), "new");
  expect(receive).toThrow();
  writeFileSync(join(root, "a.txt"), "password=private-fixture\n");
  git(root, ["add", "a.txt"]);
  expect(send).toThrow();
});
test("external rate limits, storage and permissions remain distinct", () => {
  expect(classifyFailure("HTTP 429")?.kind).toBe("provider-rate-limit");
  expect(classifyFailure("ENOSPC")?.kind).toBe("host-storage");
  expect(classifyFailure("EPERM")?.kind).toBe("platform-permission");
  expect(classifyFailure("claim held")).toBeNull();
});

test("deletes and protected actions never enter a batched decision", () => {
  const { owner, scope } = setup();
  let called = false;
  const gate = {
    ...owner,
    answer: () => {
      called = true;
      return Buffer.alloc(64);
    },
  };
  expect(() =>
    withApprovedRequests(
      gate,
      scope,
      [
        {
          artifactDigest: "b".repeat(64),
          authority: "local-write",
          consequence: "delete",
          operation: "cleanup",
          reason: "test",
          target: "worktree",
        },
      ],
      () => true
    )
  ).toThrow();
  expect(called).toBe(false);
});

import { resolveRepositoryAuthoring } from "../../../skills/simple-changes/scripts/lib/authoring.ts";
import {
  attestNativeCommit,
  evaluateReviewAcceptance,
  readReviewLedger,
  recordProposalAuthors,
  resolveReviewer,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import {
  claimWorktree,
  nativeAuthorClaim,
} from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";

for (const known of [true, false]) {
  test(`native signed Grok event requires a claim and records only a witnessed model (known: ${known})`, () => {
    const { root, fixture, scope, owner } = setup();
    const path = join(fixture.base, "feature");
    git(root, ["worktree", "add", "-b", "feature", path]);
    const host: NativeChannel = {
      ...owner,
      harness: "grok-build",
      role: "harness",
    };
    for (const bad of [undefined, null, 123, "a".repeat(129)]) {
      expect(() =>
        nativeAuthorClaim(path, scope, { ...host, session: bad as string })
      ).toThrow();
    }
    // A communication address can reserve work, never attest authorship.
    const manual = join(fixture.base, "manual");
    git(root, ["worktree", "add", "-b", "manual", manual]);
    const reportedClaim = claimWorktree(
      manual,
      host.actor,
      manual,
      "grok-build",
      host.session
    );
    expect(() => nativeAuthorClaim(manual, scope, host)).toThrow(
      "free, exact linked branch"
    );
    expect(() =>
      nativeAuthorClaim(manual, scope, host, reportedClaim.claimId)
    ).toThrow();
    const claim = nativeAuthorClaim(path, scope, host);
    writeFileSync(join(path, "change.txt"), "change\n");
    git(path, ["add", "change.txt"]);
    git(path, ["commit", "-m", "fixture"]);
    scope.head = git(path, ["rev-parse", "HEAD"]);
    const binding = {
      agent: host.actor,
      harness: "grok-build" as const,
      session: host.session,
      tree: git(path, ["rev-parse", "HEAD^{tree}"]),
    };
    expect(() =>
      attestNativeCommit(path, scope, host, binding, "wrong")
    ).toThrow();
    const model = "grok-4";
    const reported = { ...host, model };
    const event = { ...binding, model };
    expect(() =>
      attestNativeCommit(path, scope, host, event, claim.claimId)
    ).toThrow();
    expect(() =>
      attestNativeCommit(path, scope, reported, binding, claim.claimId)
    ).toThrow();
    const actual = attestNativeCommit(
      path,
      scope,
      known ? reported : host,
      known ? event : binding,
      claim.claimId
    );
    expect(actual.identity).toMatchObject({
      agent: known ? model : null,
      harness: "grok-build",
    });
    const proposalId = "gitlab:example/project!1";
    const { head } = scope;
    recordProposalAuthors({
      base: scope.target,
      head,
      proposalId,
      repositoryPath: path,
      sourceBranch: "feature",
    });
    const authoring = resolveRepositoryAuthoring(path, {
      environment: { CODEX_THREAD_ID: "review-session" },
      request: {
        harnesses: {},
        roles: { review: { adversarial: true, harness: "running" } },
        schemaVersion: 1,
      },
    });
    const eligibility = resolveReviewer({
      authoring,
      head,
      proposalId,
      repositoryRoot: path,
    });
    expect(eligibility.adversarial).toBe(true);
    if (known) {
      expect(eligibility.status).toBe("resolved");
    } else {
      expect(eligibility.reason).toBe("author-identity-missing");
    }
    const { ledger } = readReviewLedger(join(root, ".git"));
    expect(
      evaluateReviewAcceptance({
        adversarial: true,
        attempt: {
          headRevision: head,
          verdict: "clean",
          verified: {
            agent: "gpt-6",
            harness: "codex",
            instance: null,
            session: "review-session",
          },
        },
        currentHead: head,
        ledger,
        proposalId,
        repairRequired: false,
      }).accepted
    ).toBe(known);
    expect(nativeAuthorClaim(path, scope, host, claim.claimId).state).toBe(
      "released"
    );
  }, 30_000);
}
test("approval plan journals each line and invalidates a changed target", () => {
  const { owner, scope } = setup();
  const lines: string[] = [];
  const executed: string[] = [];
  const host = {
    ...owner,
    appendOnce: (entry: { decision: string }) => {
      lines.push(entry.decision);
      return true;
    },
    currentLine: () => requests[0],
    enabledForRun: () => true,
  };
  runApprovalPlan(
    host,
    scope,
    [requests[0], { ...requests[0], target: "other" }],
    (item) => {
      executed.push(item.target);
      return true;
    }
  );
  expect(lines.sort((a, b) => a.localeCompare(b))).toEqual([
    "invalidated",
    "spent",
  ]);
  expect(executed).toEqual([requests[0].target]);
  expect(() =>
    runApprovalPlan(
      { ...host, appendOnce: () => false },
      scope,
      [requests[0]],
      () => {
        executed.push("bad");
        return true;
      }
    )
  ).toThrow();
  expect(executed).toHaveLength(1);
});

test("approval refuses sensitive lines, post-spend changes and missing success", () => {
  const { owner, scope } = setup();
  let changed = false;
  const host = {
    ...owner,
    appendOnce: () => {
      changed = true;
      return true;
    },
    currentLine: () => ({
      ...requests[0],
      artifactDigest: changed ? "c".repeat(64) : requests[0].artifactDigest,
    }),
    enabledForRun: () => true,
  };
  for (const target of [
    "origin  feature",
    ["xoxb", "abcdefgh"].join("-"),
    ["sk", "test", "abcdefgh"].join("_"),
    "https://user:pass@example.org/repo",
  ]) {
    expect(() =>
      runApprovalPlan(host, scope, [{ ...requests[0], target }], () => true)
    ).toThrow();
    expect(changed).toBe(false);
  }
  let count = 0;
  expect(() =>
    runApprovalPlan(host, scope, [...requests], () => {
      count += 1;
      return true;
    })
  ).toThrow("during spend");
  expect(count).toBe(0);
  changed = false;
  expect(() =>
    runApprovalPlan(
      { ...host, appendOnce: () => true },
      scope,
      [...requests],
      () => false as never
    )
  ).toThrow("Synchronous");
});

// Contract fixture only. Keys come from setup(), never real conversations.
test("strict human plan binds the executor and journals the verified decision only once", () => {
  const { owner, scope } = setup();
  const journal: string[] = [];
  const executed: string[] = [];
  let response: Uint8Array | undefined;
  let calls = 0;
  const host: HumanPlanHost = {
    ...owner,
    appendOnce: (entry) => {
      journal.push(entry.challenge);
      return journal.length === 1;
    },
    consumeHumanDecision: (challenge) => {
      calls += 1;
      response ??= owner.answer(challenge);
      return response;
    },
    currentLine: () => requests[0],
    decisionCurrent: (challenge) =>
      JSON.parse(challenge).details.executor === "executor-A",
    enabledForRun: () => true,
    executingSession: () => "executor-A",
  };
  const run = (h: HumanPlanHost) =>
    runHumanApprovalPlan(h, scope, [requests[0]], (item) => {
      executed.push(item.target);
      return true;
    });
  run(host);
  expect(calls).toBe(1);
  expect(JSON.parse(journal[0] ?? "")).toMatchObject({
    actor: owner.actor,
    details: {
      confirmation: "human",
      executor: "executor-A",
      requests: [requests[0]],
    },
    scope,
    session: owner.session,
  });
  expect(() => run(host)).toThrow("mismatched");
  expect(() =>
    run({ ...host, executingSession: () => "executor-B" })
  ).toThrow();
  expect(journal).toHaveLength(1);
  expect(executed).toHaveLength(1);
});

test("strict human approval refuses missing evidence and never falls back to the interactive channel", () => {
  const { owner, scope } = setup();
  let executed = 0;
  let fallback = 0;
  let writes = 0;
  const host = {
    ...owner,
    answer: () => {
      fallback += 1;
      return new Uint8Array(64);
    },
    appendOnce: () => {
      writes += 1;
      return true;
    },
    consumeHumanDecision: owner.answer,
    currentLine: () => requests[0],
    decisionCurrent: () => true,
    enabledForRun: () => true,
    executingSession: () => "executor-A",
  };
  const run = (h: HumanPlanHost | null) =>
    runHumanApprovalPlan(h, scope, [requests[0]], () => {
      executed += 1;
      return true;
    });
  expect(() => run(null)).toThrow("verification unavailable");
  const link = "codex://threads/00000000-0000-4000-8000-000000000001";
  const unavailable: HumanPlanHost = {
    ...host,
    consumeHumanDecision: () => "unavailable",
    controllerLink: link,
  };
  expect(() => run(unavailable)).toThrow(link);
  expect(() =>
    run({ ...unavailable, controllerLink: `${link}?secret=bad` })
  ).toThrow("existing native controller for this action.");

  for (const state of [
    "unavailable",
    "missing",
    "expired",
    "revoked",
  ] as const) {
    let calls = 0;
    expect(() =>
      run({
        ...host,
        consumeHumanDecision: () => {
          calls += 1;
          return state;
        },
      })
    ).toThrow(state);
    expect(calls).toBe(1);
  }
  expect(() => run({ ...host, role: "harness" })).toThrow();
  expect(() => run({ ...host, decisionCurrent: () => false })).toThrow();
  expect(() =>
    run({ ...host, consumeHumanDecision: () => new Uint8Array(64) })
  ).toThrow();
  expect(() =>
    run({ ...host, observe: () => ({ ...scope, run: "other" }) })
  ).toThrow();
  expect(() => run({ ...host, enabledForRun: () => false })).toThrow();
  let session = "A";
  expect(() =>
    run({
      ...host,
      consumeHumanDecision: (text) => {
        session = "B";
        return owner.answer(text);
      },
      executingSession: () => session,
    })
  ).toThrow();
  expect(() =>
    runHumanApprovalPlan(
      host,
      scope,
      [{ ...requests[0], authority: "merge", operation: "merge" }],
      () => true
    )
  ).toThrow("separate");
  expect([writes, executed, fallback]).toEqual([0, 0, 0]);
});

test("strict human approval rechecks the live decision after durable spend", () => {
  const { owner, scope } = setup();
  let valid = true;
  let executed = false;
  expect(() =>
    runHumanApprovalPlan(
      {
        ...owner,
        appendOnce: () => {
          valid = false;
          return true;
        },
        consumeHumanDecision: owner.answer,
        currentLine: () => requests[0],
        decisionCurrent: () => valid,
        enabledForRun: () => true,
        executingSession: () => "executor",
      },
      scope,
      [requests[0]],
      () => {
        executed = true;
        return true;
      }
    )
  ).toThrow("revoked");
  expect(executed).toBe(false);
});

test("strict human approval rechecks executor and expiry at dispatch", () => {
  const { owner, scope } = setup();
  const { now } = Date;
  for (const mode of ["session", "expired", "rollback", "revoked", "actor"]) {
    let reads = 0;
    let spent = false;
    let changed = false;
    let executed = false;
    const host: HumanPlanHost = {
      ...owner,
      get actor() {
        return changed && mode === "actor" ? "different" : owner.actor;
      },
      appendOnce: () => {
        spent = true;
        if (mode === "expired" || mode === "rollback") {
          Date.now = () => now() + (mode === "expired" ? 120_000 : -120_000);
        }
        return true;
      },
      consumeHumanDecision: owner.answer,
      currentLine: () => {
        reads += 1;
        return requests[0];
      },
      decisionCurrent: () => !(changed && mode === "revoked"),
      enabledForRun: () => true,
      executingSession: () =>
        changed && mode === "session" ? "other" : "original",
      observe: () => {
        changed = reads === 2;
        return scope;
      },
    };
    try {
      expect(() =>
        runHumanApprovalPlan(host, scope, [requests[0]], () => {
          executed = true;
          return true;
        })
      ).toThrow("revoked");
    } finally {
      Date.now = now;
    }
    expect([spent, executed]).toEqual([true, false]);
  }
});

test("strict human adapter failures give one sanitized handoff", () => {
  const { owner, scope } = setup();
  const fail = () => {
    throw new Error("private-adapter-error");
  };
  for (const field of [
    "consumeHumanDecision",
    "executingSession",
    "decisionCurrent",
    "appendOnce",
  ]) {
    let executed = false;
    const host: HumanPlanHost = {
      ...owner,
      appendOnce: () => true,
      consumeHumanDecision: owner.answer,
      currentLine: () => requests[0],
      decisionCurrent: () => true,
      enabledForRun: () => true,
      executingSession: () => "executor",
      [field]: fail,
    };
    expect(() =>
      runHumanApprovalPlan(host, scope, [requests[0]], () => {
        executed = true;
        return true;
      })
    ).toThrow(
      field === "appendOnce"
        ? "reconcile before retrying"
        : "verification unavailable. Return to the existing native controller"
    );
    expect(executed).toBe(false);
  }
});
