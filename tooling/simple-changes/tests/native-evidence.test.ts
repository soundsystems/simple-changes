import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  exportCandidate,
  type TransferWitness,
  verifyCandidate,
} from "../../../skills/simple-changes/scripts/lib/candidate-transfer.ts";
import { classifyFailure } from "../../../skills/simple-changes/scripts/lib/failure-kind.ts";
import {
  type NativeChannel,
  type RunScope,
  runApprovalPlan,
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

import { attestNativeCommit } from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import { nativeAuthorClaim } from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";

test("native signed Grok event needs its own exact claim and enters the ordinary ledger", () => {
  const { root, fixture, scope, owner } = setup();
  const path = join(fixture.base, "feature");
  git(root, ["worktree", "add", "-b", "feature", path]);
  const host: NativeChannel = {
    ...owner,
    harness: "grok-build",
    role: "harness",
  };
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
  expect(
    attestNativeCommit(path, scope, host, binding, claim.claimId).identity
      .harness
  ).toBe("grok-build");
  expect(nativeAuthorClaim(path, scope, host, claim.claimId).state).toBe(
    "released"
  );
}, 30_000);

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
