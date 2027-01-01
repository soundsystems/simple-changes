import {
  afterEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
// biome-ignore lint/performance/noNamespaceImport: spyOn must patch the namespace the loop lock's named imports read.
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import {
  ASK_CAP_DECISION,
  type AuthoringSidecar,
  MOST_CAPABLE,
  REVIEW_LOOP_DEFAULTS,
  type RepositoryAuthoring,
  type ResolvedAuthoringRole,
  type ResolvedCapDecision,
  type ResolvedReviewRole,
  resolveRepositoryAuthoring,
} from "../../../skills/simple-changes/scripts/lib/authoring.ts";
import {
  captureInventory,
  locateRepository,
} from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  executeLoopMutation,
  finalizeLoop,
  loopLeasePath,
  loopLockPath,
  prepareAgentWorktree,
  startLoop,
  withLoopStateLock,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import {
  DEFAULT_POLICY,
  writePolicyFile,
} from "../../../skills/simple-changes/scripts/lib/policy.ts";
import {
  type AcceptanceDecision,
  type Attestation,
  applyReplayRecord,
  attestCommits,
  type CoverageWaiver,
  commitAndAttest,
  emptyReviewLedger,
  escalatedEffort,
  escalatingAttempt,
  evaluateReviewAcceptance,
  headCoverage,
  heldLoopLock,
  type IdentityCompletion,
  identityReasonHint,
  loadReviewLedgerForResume,
  type ReplayCheck,
  type ReviewLedger,
  type ReviewLedgerResumeState,
  type RuntimeIdentity,
  readReviewLedger,
  recordProposalAuthors,
  recordReviewAttempt,
  resolveEffectiveAuthors,
  resolveReviewer,
  reviewApproval,
  reviewDisclosure,
  reviewLedgerPath,
  reviewLoopStatus,
  reviewSignatureAgent,
  validateReviewLedger,
  verifyReplay,
  waiveProposalCoverage,
  writeReviewLedger,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import {
  validateSchema,
  validateSchemaDocument,
} from "../../../skills/simple-changes/scripts/lib/schema.ts";
import {
  claimWorktree,
  releaseWorktreeClaim,
  withWorktreeCoordinationLock,
  worktreeCoordinationPath,
} from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";
import { renderResumedReviews } from "../../../skills/simple-changes/scripts/simple-changes.ts";
import {
  createTestRepository,
  fixtureWord,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

setDefaultTimeout(120_000);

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
const schemaPath = fileURLToPath(
  new URL(
    "../../../skills/simple-changes/evals/schemas/review-ledger.schema.json",
    import.meta.url
  )
);
const initializationSchemaPath = fileURLToPath(
  new URL(
    "../../../skills/simple-changes/evals/schemas/initialization.schema.json",
    import.meta.url
  )
);
const decoder = new TextDecoder();

// The reviewer block initialization reports must fit its closed schema.
const reviewerShape = <T>(value: T): T => {
  const schema = JSON.parse(readFileSync(initializationSchemaPath, "utf8")) as {
    properties: { reviewer: Record<string, unknown> };
  };
  return validateSchemaDocument<T>(
    "initialization reviewer",
    schema.properties.reviewer,
    value
  );
};
const STAMP = "2026-10-08T12:00:00.000Z";
const PROPOSAL = "group/project!42";
// A one-member extensions object at the end of a record, as a ledger holds it.
const ONE_MEMBER = /,\n *"extensions": \{\n *"n": 1\n *\}/u;

// Harness sessions the adapter recognizes; the test harness strips the real
// ones in its preload, so each test names the session it runs as.
const ENV_A = { CLAUDE_CODE_SESSION_ID: "session-a" };
const ENV_B = { CODEX_THREAD_ID: "thread-b" };

const fakeSha = (value: number): string => value.toString(16).padStart(40, "0");

const author = (
  name: string,
  overrides: Partial<Attestation> = {}
): Attestation => ({
  agent: `model-${name}`,
  harness: "claude-code",
  instance: `instance-${name}`,
  logicalId: `agent-${name}`,
  recordedAt: STAMP,
  session: `session-${name}`,
  ...overrides,
});

const asReviewer = (attestation: Attestation): RuntimeIdentity => ({
  agent: attestation.agent,
  harness: attestation.harness,
  instance: attestation.instance,
  session: attestation.session,
});

const attestInMemory = (
  ledger: ReviewLedger,
  commit: string,
  attestation: Attestation
): void => {
  ledger.attestations[commit] = [
    ...(ledger.attestations[commit] ?? []),
    attestation,
  ];
};

const replayInMemory = (
  ledger: ReviewLedger,
  destination: string,
  sources: string[],
  verification: ReplayCheck["verification"]
) =>
  applyReplayRecord(
    ledger,
    destination,
    { detail: "test", orderedSources: sources, verification },
    STAMP
  );

const addHead = (
  ledger: ReviewLedger,
  head: string,
  commits: string[],
  proposalId = PROPOSAL
): void => {
  const coverage = headCoverage(ledger, commits);
  const proposal = (Object.hasOwn(ledger.proposals, proposalId)
    ? ledger.proposals[proposalId]
    : undefined) ?? { attempts: [], heads: {} };
  ledger.proposals[proposalId] = proposal;
  Reflect.deleteProperty(proposal.heads, head);
  proposal.heads[head] = {
    authorsDigest: coverage.authorsDigest,
    base: fakeSha(999),
    commits,
    copyAuthors: [],
    gaps: coverage.gaps,
    unattributed: coverage.unattributed,
    waivers: [],
  };
};

const decide = (
  ledger: ReviewLedger,
  head: string,
  reviewer: RuntimeIdentity,
  options: {
    adversarial?: boolean;
    proposalId?: string;
    verdict?: "clean" | "findings" | "failed";
    waiverId?: string | null;
  } = {}
): AcceptanceDecision =>
  evaluateReviewAcceptance({
    adversarial: options.adversarial ?? false,
    attempt: {
      headRevision: head,
      verdict: options.verdict ?? "clean",
      verified: reviewer,
    },
    currentHead: head,
    ledger,
    proposalId: options.proposalId ?? PROPOSAL,
    repairRequired: false,
    ...(options.waiverId === undefined ? {} : { waiverId: options.waiverId }),
  });

const waiverFor = (
  ledger: ReviewLedger,
  head: string,
  named: Pick<CoverageWaiver, "gaps" | "unattributed">,
  proposalId = PROPOSAL
): CoverageWaiver => {
  const record = ledger.proposals[proposalId]?.heads[head];
  if (!record) {
    throw new Error("head not recorded");
  }
  const waiver: CoverageWaiver = {
    ...named,
    approvedBy: "owner",
    authorsDigest: headCoverage(ledger, record.commits).authorsDigest,
    reason: "Imported vendor commit reviewed by the owner.",
    recordedAt: STAMP,
    waiverId: randomUUID(),
  };
  record.waivers.push(waiver);
  return waiver;
};

const stubAuthoring = (
  review: Partial<ResolvedReviewRole> = {},
  proposals: Partial<ResolvedAuthoringRole> = {},
  repairRequired = false,
  capDecision: ResolvedCapDecision = ASK_CAP_DECISION
): RepositoryAuthoring =>
  ({
    capDecision,
    effective: {
      proposals: {
        effort: "xhigh",
        harness: "claude-code",
        model: "model-alpha",
        status: "resolved",
        ...proposals,
      },
      review: {
        adversarial: false,
        effort: "xhigh",
        escalateOnFindings: null,
        harness: "codex",
        model: "model-beta",
        reviewLoop: REVIEW_LOOP_DEFAULTS,
        status: "resolved",
        ...review,
      },
    },
    repairRequired,
  }) as unknown as RepositoryAuthoring;

const repository = (): TestRepository => {
  const fixture = createTestRepository();
  repositories.push(fixture);
  return fixture;
};

const commitFile = (
  root: string,
  file: string,
  contents: string,
  extra: string[] = []
): string => {
  writeFixture(root, file, contents);
  git(root, ["add", file]);
  git(root, ["commit", "-m", `Update ${file}`, ...extra]);
  return git(root, ["rev-parse", "HEAD"]);
};

const commonDirectory = (root: string): string =>
  locateRepository(root).repository.commonGitDirectory;

interface PreparedRun {
  author: string;
  base: string;
  fixture: TestRepository;
  root: string;
  runId: string;
}

const preparedRun = (seed?: (root: string) => void): PreparedRun => {
  const fixture = repository();
  seed?.(fixture.root);
  const base = git(fixture.root, ["rev-parse", "HEAD"]);
  const lease = startLoop(fixture.root, "controller", "integrate");
  const prepared = prepareAgentWorktree(
    fixture.root,
    lease.runId,
    "author-a",
    "unit"
  );
  return {
    author: prepared.path,
    base,
    fixture,
    root: fixture.root,
    runId: lease.runId,
  };
};

const attestAsA = (cwd: string, commits: string[]) =>
  attestCommits({
    agent: "model-alpha",
    commits,
    environment: ENV_A,
    instance: "instance-a",
    logicalId: "author-a",
    repositoryPath: cwd,
  });

const reviewReceipt = (
  verified: RuntimeIdentity,
  overrides: Record<string, unknown> = {}
) => ({
  effort: "xhigh",
  effortSource: "configured",
  findingsCount: 0,
  requested: { effort: "xhigh", harness: "codex", model: "model-beta" },
  verdict: "clean",
  verified,
  ...overrides,
});

const REVIEWER_B: RuntimeIdentity = {
  agent: "model-beta",
  harness: "codex",
  instance: "reviewer-b",
  session: "thread-b",
};

const lines = (count: number, changed?: number): string =>
  Array.from({ length: count }, (_, index) =>
    index === changed ? `line ${index} changed` : `line ${index}`
  ).join("\n");

describe("author commit", () => {
  const identityFor = (run: PreparedRun) => ({
    agent: "model-alpha",
    environment: ENV_A,
    instance: "instance-a",
    logicalId: "author-a",
    message: "Record my staged work",
    repositoryPath: run.author,
  });

  const stageAuthorChange = (run: PreparedRun): void => {
    writeFixture(run.author, "authored.txt", "staged change\n");
    git(run.author, ["add", "authored.txt"]);
  };

  const claimAsAuthor = (run: PreparedRun): string => {
    const result = spawnSync(
      [
        process.execPath,
        cliPath,
        "worktree",
        "claim",
        "--agent-id",
        "author-a",
        "--worktree",
        run.author,
        "--adapter",
        "test",
        "--harness",
        "claude-code",
        "--repo",
        run.root,
        "--json",
      ],
      { env: { ...process.env, ...ENV_A }, stderr: "pipe", stdout: "pipe" }
    );
    expect(decoder.decode(result.stderr)).toBe("");
    expect(result.exitCode).toBe(0);
    return (
      JSON.parse(decoder.decode(result.stdout)) as {
        claim: { claimId: string };
      }
    ).claim.claimId;
  };

  test("does not accept a registration, unbound legacy claim, or wrong session", () => {
    const run = preparedRun();
    stageAuthorChange(run);
    const input = identityFor(run);
    expect(() => commitAndAttest(input)).toThrow("active claim bound");
    claimWorktree(run.root, "author-a", run.author, "test");
    expect(() => commitAndAttest(input)).toThrow("active claim bound");
    claimAsAuthor(run);
    expect(() => commitAndAttest({ ...input, environment: ENV_B })).toThrow(
      "active claim bound"
    );
    expect(git(run.author, ["rev-parse", "HEAD"])).toBe(run.base);
    expect(
      readReviewLedger(commonDirectory(run.root)).ledger.attestations
    ).toEqual({});
  });

  test("a session-bound claim cannot override a checkout's denied loop mutation authority", () => {
    const run = preparedRun();
    claimAsAuthor(run);
    stageAuthorChange(run);
    const before = git(run.author, ["status", "--porcelain"]);
    const path = loopLeasePath(commonDirectory(run.root));
    const lease = JSON.parse(readFileSync(path, "utf8")) as {
      worktrees: Array<{ path: string; mutationAllowed: boolean }>;
    };
    const registration = lease.worktrees.find(
      (entry) => entry.path === run.author
    );
    if (!registration?.mutationAllowed) {
      throw new Error("fixture requires a normally mutable prepared author");
    }
    registration.mutationAllowed = false;
    writeFileSync(
      path,
      `${JSON.stringify(lease)}
`
    );
    expect(() => commitAndAttest(identityFor(run))).toThrow(
      "active loop has not authorized this checkout"
    );
    expect(git(run.author, ["rev-parse", "HEAD"])).toBe(run.base);
    expect(git(run.author, ["status", "--porcelain"])).toBe(before);
    expect(
      readReviewLedger(commonDirectory(run.root)).ledger.attestations
    ).toEqual({});
  });

  test("rechecks the exact claim and tip in the attestation transaction", () => {
    const run = preparedRun();
    const claimId = claimAsAuthor(run);
    const commit = commitFile(run.author, "authored.txt", "a\n");
    expect(() =>
      attestCommits({
        ...identityFor(run),
        authorCommitClaimId: "changed-claim",
        commits: [commit],
      })
    ).toThrow("claim or exact checkout head changed");
    commitFile(run.author, "later.txt", "another checkpoint\n");
    expect(() =>
      attestCommits({
        ...identityFor(run),
        authorCommitClaimId: claimId,
        commits: [commit],
      })
    ).toThrow("claim or exact checkout head changed");
    expect(
      headCoverage(readReviewLedger(commonDirectory(run.root)).ledger, [commit])
        .fullyCovered
    ).toBe(false);
  });

  test("serializes the Git write and strict ledger write with worktree transitions", () => {
    const run = preparedRun();
    const claimId = claimAsAuthor(run);
    const common = commonDirectory(run.root);
    stageAuthorChange(run);
    const input = identityFor(run);
    const expectedBusy = "Worktree coordination state is busy";
    withWorktreeCoordinationLock(common, "test transition", () => {
      expect(() => commitAndAttest(input)).toThrow(expectedBusy);
    });
    expect(git(run.author, ["rev-parse", "HEAD"])).toBe(run.base);

    // Test the boundary between commit and evidence recording independently.
    const commit = commitFile(run.author, "separate.txt", "b\n");
    const record = () =>
      attestCommits({
        ...input,
        authorCommitClaimId: claimId,
        commits: [commit],
      });
    withWorktreeCoordinationLock(common, "test transition", () => {
      expect(record).toThrow(expectedBusy);
    });
    expect(
      headCoverage(readReviewLedger(common).ledger, [commit]).fullyCovered
    ).toBe(false);
    expect(record().attestations[0]?.status).toBe("recorded");
  });

  test("commits only the index and records real same-session coverage", () => {
    const run = preparedRun();
    claimAsAuthor(run);
    stageAuthorChange(run);
    writeFixture(run.author, "authored.txt", "uncommitted later edit\n");
    const result = commitAndAttest(identityFor(run));
    expect(git(run.author, ["rev-parse", "HEAD"])).toBe(result.commit);
    expect(git(run.author, ["show", "HEAD:authored.txt"])).toBe(
      "staged change"
    );
    expect(git(run.author, ["status", "--porcelain"])).toBe("M authored.txt");
    expect(result.attestation.identity).toEqual({
      agent: "model-alpha",
      harness: "claude-code",
      instance: "instance-a",
      logicalId: "author-a",
      session: "session-a",
    });
    const { ledger } = readReviewLedger(commonDirectory(run.root));
    expect(headCoverage(ledger, [result.commit]).fullyCovered).toBe(true);
  });

  test("refuses unknown identities, a foreign worktree, and a replay before writing", () => {
    const run = preparedRun();
    claimAsAuthor(run);
    stageAuthorChange(run);
    const input = identityFor(run);
    expect(() => commitAndAttest({ ...input, environment: {} })).toThrow(
      "actual executing harness session"
    );
    expect(() =>
      commitAndAttest({ ...input, environment: { ...ENV_A, ...ENV_B } })
    ).toThrow("session");
    expect(() => commitAndAttest({ ...input, agent: "Codex" })).toThrow(
      "reported model ID"
    );
    expect(() =>
      commitAndAttest({ ...input, repositoryPath: run.root })
    ).toThrow("active claim bound");
    const dir = git(run.author, ["rev-parse", "--absolute-git-dir"]);
    writeFileSync(join(dir, "CHERRY_PICK_HEAD"), `${run.base}\n`);
    expect(() => commitAndAttest(input)).toThrow(
      "no Git operation in progress"
    );
    expect(git(run.author, ["rev-parse", "HEAD"])).toBe(run.base);
    expect(
      readReviewLedger(commonDirectory(run.root)).ledger.attestations
    ).toEqual({});
  });

  test("a failed Git commit creates no record", () => {
    const run = preparedRun();
    claimAsAuthor(run);
    expect(() => commitAndAttest(identityFor(run))).toThrow(
      "nothing to commit"
    );
    expect(git(run.author, ["rev-parse", "HEAD"])).toBe(run.base);
    expect(
      readReviewLedger(commonDirectory(run.root)).ledger.attestations
    ).toEqual({});
  });

  test("refuses the Git result if a hook changed the staged tree", () => {
    const run = preparedRun();
    claimAsAuthor(run);
    stageAuthorChange(run);
    const common = commonDirectory(run.root);
    const hook = join(common, "hooks", "pre-commit");
    writeFileSync(
      hook,
      '#!/bin/sh\nprintf "unexpected hook content\\n" > hook.txt\ngit add hook.txt\n'
    );
    chmodSync(hook, 0o755);
    expect(() => commitAndAttest(identityFor(run))).toThrow(
      "did not match the staged tree, branch and parent"
    );
    const sha = git(run.author, ["rev-parse", "HEAD"]);
    expect(sha).not.toBe(run.base);
    expect(
      headCoverage(readReviewLedger(common).ledger, [sha]).fullyCovered
    ).toBe(false);
  });

  test("reports an unverified commit when the first post-commit HEAD read fails", () => {
    const run = preparedRun();
    claimAsAuthor(run);
    stageAuthorChange(run);
    const common = commonDirectory(run.root);
    const checkoutGit = git(run.author, ["rev-parse", "--absolute-git-dir"]);
    const headPath = join(checkoutGit, "HEAD");
    const hook = join(common, "hooks", "post-commit");
    const headBefore = readFileSync(headPath, "utf8");
    writeFileSync(
      hook,
      '#!/bin/sh\nprintf "unavailable fixture HEAD\\n" > "$(git rev-parse --git-path HEAD)"\n'
    );
    chmodSync(hook, 0o755);
    try {
      expect(() => commitAndAttest(identityFor(run))).toThrow(
        "do not commit again"
      );
    } finally {
      writeFileSync(headPath, headBefore);
    }
    const commit = git(run.author, ["rev-parse", "HEAD"]);
    expect(commit).not.toBe(run.base);
    expect(
      headCoverage(readReviewLedger(common).ledger, [commit]).fullyCovered
    ).toBe(false);
  });

  test("keeps the exact commit on ledger failure; only attest to recover", () => {
    const run = preparedRun();
    claimAsAuthor(run);
    stageAuthorChange(run);
    const common = commonDirectory(run.root);
    const ledgerFile = reviewLedgerPath(common);
    const hooks = join(common, "hooks");
    const hook = join(hooks, "post-commit");
    writeFileSync(
      hook,
      '#!/bin/sh\ndir=$(git rev-parse --git-common-dir)\nprintf "{" > "$dir/simple-changes/review-ledger.json"\n'
    );
    chmodSync(hook, 0o755);
    const input = identityFor(run);
    let failure: unknown;
    try {
      commitAndAttest(input);
    } catch (error) {
      failure = error;
    }
    const sha = git(run.author, ["rev-parse", "HEAD"]);
    expect(sha).not.toBe(run.base);
    expect(String(failure)).toContain(`Commit ${sha} was kept`);
    expect(String(failure)).toContain(`author attest --commit ${sha}`);
    fs.rmSync(ledgerFile); // Deliberately malformed test fixture only.
    expect(
      headCoverage(readReviewLedger(common).ledger, [sha]).fullyCovered
    ).toBe(false);
    const once = attestCommits({ ...input, commits: [sha] });
    expect(once.attestations[0]?.status).toBe("recorded");
    expect(
      attestCommits({ ...input, commits: [sha] }).attestations[0]?.status
    ).toBe("unchanged");
    expect(git(run.author, ["rev-parse", "HEAD"])).toBe(sha);
  });
});

describe("author attest", () => {
  test("fills session and harness from the executing session, refuses disagreeing arguments, and appends only new identities", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    const base = {
      commits: [commit],
      environment: ENV_A,
      logicalId: "author-a",
      repositoryPath: run.author,
    };
    expect(() => attestCommits({ ...base, session: "session-z" })).toThrow(
      "disagrees with the executing session"
    );
    expect(() => attestCommits({ ...base, harness: "codex" })).toThrow(
      "disagrees with the executing harness"
    );
    const first = attestCommits({
      ...base,
      harness: "claude-code",
      session: "session-a",
    });
    expect(first.identity).toEqual({
      agent: null,
      harness: "claude-code",
      instance: null,
      logicalId: "author-a",
      session: "session-a",
    });
    expect(first.attestations).toEqual([{ commit, status: "recorded" }]);
    expect(first.eligibility).toEqual({
      basis: "registration",
      worktree: run.author,
    });
    expect(attestCommits(base).attestations).toEqual([
      { commit, status: "unchanged" },
    ]);
    // A co-author in another harness and a replacement agent reusing the
    // same logical id each keep their own identity.
    expect(
      attestCommits({
        ...base,
        agent: "model-beta",
        environment: ENV_B,
      }).attestations
    ).toEqual([{ commit, status: "recorded" }]);
    expect(
      attestCommits({ ...base, instance: "replacement-1" }).attestations
    ).toEqual([{ commit, status: "recorded" }]);
    const { ledger } = readReviewLedger(commonDirectory(run.root));
    expect(
      ledger.attestations[commit]?.map((entry) => [
        entry.harness,
        entry.session,
        entry.instance,
        entry.logicalId,
      ])
    ).toEqual([
      ["claude-code", "session-a", null, "author-a"],
      ["codex", "thread-b", null, "author-a"],
      ["claude-code", "session-a", "replacement-1", "author-a"],
    ]);
  });

  test("requires a live claim or a prepared registration, a reachable commit, and one outside the pinned baseline", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    expect(() =>
      attestCommits({
        commits: [commit],
        environment: ENV_A,
        repositoryPath: run.author,
      })
    ).toThrow("pass --agent-id or set AGENT_ID");
    expect(() =>
      attestCommits({
        commits: [commit],
        environment: ENV_A,
        logicalId: "stranger",
        repositoryPath: run.author,
      })
    ).toThrow("holds no live worktree claim");
    expect(() =>
      attestCommits({
        commits: [run.base],
        environment: { ...ENV_A, AGENT_ID: "author-a" },
        repositoryPath: run.author,
      })
    ).toThrow("pinned baseline");
    const dropped = commitFile(run.author, "dropped.txt", "gone\n");
    git(run.author, ["reset", "--hard", "HEAD~1"]);
    expect(() => attestAsA(run.author, [dropped])).toThrow("not reachable");
    expect(
      attestCommits({
        commits: [commit],
        environment: { ...ENV_A, AGENT_ID: "author-a" },
        repositoryPath: run.author,
      }).attestations
    ).toEqual([{ commit, status: "recorded" }]);

    // A claimed checkout qualifies its owner; an old author date is ignored.
    const claimedPath = join(run.fixture.base, "claimed");
    git(run.root, ["worktree", "add", "-b", "claimed-branch", claimedPath]);
    claimWorktree(run.root, "claimer", claimedPath, "test-adapter");
    const old = commitFile(claimedPath, "claimed.txt", "claimed\n", [
      "--date=2001-01-01T00:00:00",
    ]);
    const claimed = attestCommits({
      commits: [old],
      environment: ENV_B,
      logicalId: "claimer",
      repositoryPath: claimedPath,
    });
    expect(claimed.eligibility.basis).toBe("claim");
    expect(claimed.attestations).toEqual([{ commit: old, status: "recorded" }]);
  });

  test("links a replay without copying, verifies exact trees, and adds the replayer only by its own contribution", () => {
    const run = preparedRun((root) => {
      commitFile(root, "lib.txt", `${lines(20)}\n`);
    });
    const original = commitFile(run.author, "lib.txt", `${lines(20, 15)}\n`);
    attestAsA(run.author, [original]);
    // The target moves around the change; an unchanged rebase is verified.
    commitFile(run.root, "lib.txt", `top 1\ntop 2\ntop 3\n${lines(20)}\n`);
    git(run.author, ["rebase", "main"]);
    const rebased = git(run.author, ["rev-parse", "HEAD"]);
    const controllerReplay = {
      agent: "model-beta",
      environment: ENV_B,
      logicalId: "controller",
      repositoryPath: run.root,
      worktreePath: run.author,
    };
    const replayed = attestCommits({
      ...controllerReplay,
      commits: [rebased],
      replays: [original],
    });
    expect(replayed.attestations).toEqual([
      { commit: rebased, status: "not-attested" },
    ]);
    expect(replayed.replay).toMatchObject({
      destination: rebased,
      ownGaps: { uncoveredEdit: false, unresolvedSources: [] },
      sources: [original],
      status: "recorded",
      verification: "verified",
    });
    let { ledger } = readReviewLedger(commonDirectory(run.root));
    expect(Object.keys(ledger.proposals)).toEqual([]);
    expect(ledger.attestations[original]).toHaveLength(1);
    expect(ledger.attestations[rebased]).toBeUndefined();
    expect(
      resolveEffectiveAuthors(ledger, rebased).authors.map(
        (entry) => entry.logicalId
      )
    ).toEqual(["author-a"]);

    // A whitespace-only edit during a replay is inconclusive and leaves an
    // uncovered edit until the replayer attests its own contribution.
    const spaced = commitFile(run.author, "w.txt", "x = 1\n");
    attestAsA(run.author, [spaced]);
    writeFixture(run.author, "w.txt", "x = 1 \n");
    git(run.author, ["commit", "-a", "--amend", "--no-edit"]);
    const edited = git(run.author, ["rev-parse", "HEAD"]);
    const inconclusive = attestCommits({
      ...controllerReplay,
      commits: [edited],
      replays: [spaced],
    });
    expect(inconclusive.replay).toMatchObject({
      ownGaps: { uncoveredEdit: true },
      verification: "inconclusive",
    });
    ({ ledger } = readReviewLedger(commonDirectory(run.root)));
    expect(headCoverage(ledger, [edited]).gaps[edited]).toEqual({
      uncoveredEdits: [edited],
      unresolvedSources: [],
    });
    const contributed = attestCommits({
      ...controllerReplay,
      commits: [edited],
      contribution: "implementation",
      replays: [spaced],
    });
    expect(contributed.attestations).toEqual([
      { commit: edited, status: "recorded" },
    ]);
    expect(contributed.replay).toMatchObject({
      ownGaps: { uncoveredEdit: false },
      status: "unchanged",
    });
    ({ ledger } = readReviewLedger(commonDirectory(run.root)));
    expect(headCoverage(ledger, [edited]).fullyCovered).toBe(true);
    expect(
      resolveEffectiveAuthors(ledger, edited)
        .authors.map((entry) => entry.logicalId ?? "")
        .sort((left, right) => left.localeCompare(right))
    ).toEqual(["author-a", "controller"]);
  });

  test("refuses self-links, duplicate or missing sources, and any mapping that would create a cycle", () => {
    const run = preparedRun();
    const first = commitFile(run.author, "x.txt", "same\n");
    attestAsA(run.author, [first]);
    git(run.author, ["revert", "--no-edit", "HEAD"]);
    const revert = git(run.author, ["rev-parse", "HEAD"]);
    const second = commitFile(run.author, "x.txt", "same\n");
    const replay = (commit: string, sources: string[]) =>
      attestCommits({
        commits: [commit],
        environment: ENV_A,
        logicalId: "author-a",
        replays: sources,
        repositoryPath: run.author,
      });
    expect(() => replay(second, [second])).toThrow("replay-cycle");
    expect(() => replay(second, [first, first])).toThrow("more than once");
    expect(() => replay(second, ["deadbeef"])).toThrow("not a commit object");
    // Two distinct commits adding the identical change link one way only.
    expect(replay(second, [first]).replay?.verification).toBe("verified");
    expect(() => replay(first, [second])).toThrow("replay-cycle");
    // A corrected mapping may add a source but never drop one.
    expect(() => replay(second, [revert])).toThrow(
      "replay-correction-drops-source"
    );
    expect(replay(second, [first, revert]).replay).toMatchObject({
      sources: [first, revert],
      status: "superseded",
    });
  });

  test("rejects merges, non-contiguous sets, root commits and empty diffs as unsupported", () => {
    const fixture = repository();
    const { root } = fixture;
    const initial = git(root, ["rev-parse", "HEAD"]);
    const one = commitFile(root, "one.txt", "1\n");
    const two = commitFile(root, "two.txt", "2\n");
    const three = commitFile(root, "three.txt", "3\n");
    git(root, ["commit", "--allow-empty", "-m", "Empty"]);
    const empty = git(root, ["rev-parse", "HEAD"]);
    git(root, ["checkout", "-b", "side", initial]);
    commitFile(root, "side.txt", "side\n");
    git(root, ["checkout", "main"]);
    git(root, ["merge", "--no-ff", "-m", "Merge side", "side"]);
    const merge = git(root, ["rev-parse", "HEAD"]);
    git(root, ["checkout", "-b", "squash", initial]);
    writeFixture(root, "one.txt", "1\n");
    git(root, ["add", "one.txt"]);
    const squashed = commitFile(root, "two.txt", "2\n");
    const destination = squashed;
    expect(verifyReplay(root, destination, [two, one])).toMatchObject({
      orderedSources: [one, two],
      verification: "verified",
    });
    for (const [sources, detail] of [
      [[merge], "merge commit"],
      [[one, three], "contiguous"],
      [[initial], "root commit"],
      [[empty], "empty diff"],
    ] as const) {
      const check = verifyReplay(root, destination, sources);
      expect(check.verification).toBe("inconclusive");
      expect(check.detail).toContain(detail);
    }
  });

  test("accepts a controller replay only for a released or handed-off delegated worktree and only outside loop exec", async () => {
    const run = preparedRun();
    const original = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [original]);
    const claim = claimWorktree(run.root, "author-a", run.author, "test");
    commitFile(run.root, "target.txt", "moved\n");
    git(run.author, ["rebase", "main"]);
    const rebased = git(run.author, ["rev-parse", "HEAD"]);
    const controllerReplay = {
      commits: [rebased],
      environment: ENV_B,
      logicalId: "controller",
      replays: [original],
      repositoryPath: run.root,
    };
    // Without --worktree the controller qualifies only for its own checkout.
    expect(() => attestCommits(controllerReplay)).toThrow("not reachable");
    expect(() =>
      attestCommits({ ...controllerReplay, worktreePath: run.author })
    ).toThrow("still claimed by author-a");
    expect(() =>
      attestCommits({
        ...controllerReplay,
        logicalId: "author-b",
        worktreePath: run.author,
      })
    ).toThrow("only from the active loop's own controller");
    releaseWorktreeClaim(run.root, "author-a", claim.claimId);
    const inside = await executeLoopMutation(
      run.root,
      run.runId,
      "controller",
      [
        process.execPath,
        cliPath,
        "author",
        "attest",
        "--commit",
        rebased,
        "--replays",
        original,
        "--worktree",
        run.author,
        "--agent-id",
        "controller",
        "--repo",
        run.root,
      ]
    ).catch((error: unknown) => error as Error);
    expect(inside).toBeInstanceOf(Error);
    expect(String((inside as Error).message)).toContain(
      "after loop exec returns"
    );
    expect(
      attestCommits({ ...controllerReplay, worktreePath: run.author }).replay
    ).toMatchObject({ status: "recorded", verification: "verified" });
  });
});

describe("effective authors and gaps", () => {
  const [A, U, S, T, V, X] = [1, 2, 3, 4, 5, 6].map(fakeSha) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const alpha = author("alpha");
  const beta = author("beta", { harness: "codex" });
  const gamma = author("gamma", { harness: "codex" });

  test("records as own gaps only sources whose effective authors are empty", () => {
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, A, alpha);
    replayInMemory(ledger, S, [A], "verified");
    replayInMemory(ledger, T, [S], "verified");
    expect(ledger.replays[S]?.ownGaps).toEqual({
      uncoveredEdit: false,
      unresolvedSources: [],
    });
    expect(ledger.replays[T]?.ownGaps.unresolvedSources).toEqual([]);
    expect(headCoverage(ledger, [T])).toMatchObject({
      fullyCovered: true,
      gaps: {},
      unattributed: [],
    });
  });

  test("inherits gaps transitively and closes them only by attestation or waiver", () => {
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, A, alpha);
    replayInMemory(ledger, S, [A, U], "verified");
    replayInMemory(ledger, T, [S], "verified");
    expect(ledger.replays[S]?.ownGaps.unresolvedSources).toEqual([U]);
    expect(ledger.replays[T]?.inheritedGaps.unresolvedSources).toEqual([U]);
    addHead(ledger, T, [T]);
    expect(headCoverage(ledger, [T])).toMatchObject({
      fullyCovered: false,
      gaps: { [T]: { uncoveredEdits: [], unresolvedSources: [U] } },
      unattributed: [],
    });
    // An independent reviewer still cannot be accepted on the mixed squash.
    for (const adversarial of [false, true]) {
      expect(
        decide(ledger, T, asReviewer(gamma), { adversarial }).acceptanceReason
      ).toBe("coverage-incomplete");
    }
    const waiver = waiverFor(ledger, T, {
      gaps: { [T]: { uncoveredEdits: [], unresolvedSources: [U] } },
      unattributed: [],
    });
    expect(decide(ledger, T, asReviewer(gamma))).toMatchObject({
      accepted: true,
      coverageWaiverId: waiver.waiverId,
    });
    // Approval re-checks coverage with the waiver an attempt referenced: one
    // that referenced none fails on the unnamed gap.
    ledger.proposals[PROPOSAL]?.attempts.push({
      acceptanceReason: null,
      accepted: true,
      attemptId: randomUUID(),
      authorsDigest: waiver.authorsDigest,
      coverageWaiverId: null,
      effort: "xhigh",
      effortSource: "configured",
      findingsCount: 0,
      headRevision: T,
      recordedAt: STAMP,
      requested: { effort: "xhigh", harness: "codex", model: "model-gamma" },
      verdict: "clean",
      verified: asReviewer(gamma),
    });
    expect(
      reviewApproval({
        adversarial: false,
        currentHead: T,
        freshEvidence: {
          checks: true,
          discussions: true,
          providerApproval: true,
        },
        ledger,
        proposalId: PROPOSAL,
        repairRequired: false,
      }).reasons
    ).toEqual(["coverage-incomplete"]);
    // A later attestation of U reaches T through the links: U's author is
    // now an effective author of T and cannot review it.
    const upsilon = author("upsilon");
    attestInMemory(ledger, U, upsilon);
    addHead(ledger, T, [T]);
    expect(
      resolveEffectiveAuthors(ledger, T)
        .authors.map((entry) => entry.logicalId ?? "")
        .sort((left, right) => left.localeCompare(right))
    ).toEqual(["agent-alpha", "agent-upsilon"]);
    expect(headCoverage(ledger, [T]).fullyCovered).toBe(true);
    expect(decide(ledger, T, asReviewer(upsilon)).acceptanceReason).toBe(
      "reviewer-not-independent"
    );
  });

  test("a contribution attestation on an inconclusive replay makes the replayer an effective author of every later replay", () => {
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, A, alpha);
    replayInMemory(ledger, S, [A], "inconclusive");
    replayInMemory(ledger, T, [S], "verified");
    expect(headCoverage(ledger, [T]).gaps[T]).toEqual({
      uncoveredEdits: [S],
      unresolvedSources: [],
    });
    attestInMemory(ledger, S, beta);
    addHead(ledger, T, [T]);
    expect(headCoverage(ledger, [T]).fullyCovered).toBe(true);
    expect(
      resolveEffectiveAuthors(ledger, T)
        .authors.map((entry) => entry.logicalId ?? "")
        .sort((left, right) => left.localeCompare(right))
    ).toEqual(["agent-alpha", "agent-beta"]);
    expect(decide(ledger, T, asReviewer(beta)).acceptanceReason).toBe(
      "reviewer-not-independent"
    );
  });

  test("a corrected mapping may add sources and supersede the destination's own verification, but never drops a source or an inherited gap", () => {
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, A, alpha);
    replayInMemory(ledger, X, [V], "verified");
    expect(replayInMemory(ledger, S, [X], "inconclusive").status).toBe(
      "recorded"
    );
    expect(ledger.replays[S]).toMatchObject({
      inheritedGaps: { unresolvedSources: [V] },
      ownGaps: { uncoveredEdit: true },
    });
    expect(() => replayInMemory(ledger, S, [A], "verified")).toThrow(
      "replay-correction-drops-source"
    );
    const corrected = replayInMemory(ledger, S, [X, A], "verified");
    expect(corrected).toMatchObject({
      ownGaps: { uncoveredEdit: false, unresolvedSources: [X] },
      sources: [X, A],
      status: "superseded",
      verification: "verified",
    });
    expect(ledger.replays[S]?.inheritedGaps.unresolvedSources).toEqual([V]);
    expect(headCoverage(ledger, [S]).gaps[S]?.unresolvedSources).toEqual([
      V,
      X,
    ]);
    expect(replayInMemory(ledger, S, [X, A], "verified").status).toBe(
      "unchanged"
    );
  });

  test("a remap cannot drop an implementer: a late attestation of a dropped source still reaches the destination", () => {
    // S replays attested A plus unattested U; T replays S. Remapping T to A
    // alone is refused, so attesting U later makes U's author an effective
    // author of T, and that author cannot review T.
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, A, alpha);
    replayInMemory(ledger, S, [A, U], "verified");
    replayInMemory(ledger, T, [S], "verified");
    expect(() => replayInMemory(ledger, T, [A], "verified")).toThrow(
      "replay-correction-drops-source"
    );
    expect(ledger.replays[T]?.sources).toEqual([S]);
    const upsilon = author("upsilon");
    attestInMemory(ledger, U, upsilon);
    addHead(ledger, T, [T]);
    expect(headCoverage(ledger, [T]).fullyCovered).toBe(true);
    expect(
      resolveEffectiveAuthors(ledger, T)
        .authors.map((entry) => entry.logicalId ?? "")
        .sort((left, right) => left.localeCompare(right))
    ).toEqual(["agent-alpha", "agent-upsilon"]);
    expect(decide(ledger, T, asReviewer(upsilon)).acceptanceReason).toBe(
      "reviewer-not-independent"
    );
  });

  test("a replayed commit without --replays stays unattributed, and a replayer's edit stays uncovered", () => {
    // A implements, B rebases without --replays, A reviews: rejected.
    const rebasedLedger = emptyReviewLedger();
    attestInMemory(rebasedLedger, A, alpha);
    addHead(rebasedLedger, S, [S]);
    expect(headCoverage(rebasedLedger, [S]).unattributed).toEqual([S]);
    expect(decide(rebasedLedger, S, asReviewer(alpha)).acceptanceReason).toBe(
      "coverage-incomplete"
    );
    // A implements, B edits whitespace during replay, B reviews: rejected
    // until B attests, and then B is an author.
    const editedLedger = emptyReviewLedger();
    attestInMemory(editedLedger, A, alpha);
    replayInMemory(editedLedger, S, [A], "inconclusive");
    addHead(editedLedger, S, [S]);
    expect(decide(editedLedger, S, asReviewer(beta)).acceptanceReason).toBe(
      "coverage-incomplete"
    );
    attestInMemory(editedLedger, S, beta);
    addHead(editedLedger, S, [S]);
    expect(decide(editedLedger, S, asReviewer(beta)).acceptanceReason).toBe(
      "reviewer-not-independent"
    );
  });

  test("resolves a deep shared ancestry with each commit visited once", () => {
    const ledger = emptyReviewLedger();
    let level = [fakeSha(1000), fakeSha(1001)];
    for (const commit of level) {
      attestInMemory(ledger, commit, alpha);
    }
    let next = 2000;
    for (let depth = 0; depth < 40; depth += 1) {
      const upper = [fakeSha(next), fakeSha(next + 1)];
      next += 2;
      for (const commit of upper) {
        replayInMemory(ledger, commit, level, "verified");
      }
      level = upper;
    }
    const top = level[0] as string;
    const { authors, visited } = resolveEffectiveAuthors(ledger, top);
    expect(new Set(visited).size).toBe(visited.length);
    expect(visited.length).toBe(1 + 40 * 2);
    expect(authors.map((entry) => entry.logicalId)).toEqual(["agent-alpha"]);
    expect(headCoverage(ledger, [top]).fullyCovered).toBe(true);
  });

  test("resolves coverage of a 3,000-link chain once per commit within a generous bound", () => {
    const links = 3000;
    const chain = Array.from({ length: links + 1 }, (_, index) =>
      fakeSha(10_000 + index)
    );
    const unattested = fakeSha(9999);
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, chain[0] as string, alpha);
    for (let index = 1; index <= links; index += 1) {
      // The first replay squashes in an unattested source, so every later
      // commit carries that gap forward, as a real write would record it.
      ledger.replays[chain[index] as string] = {
        inheritedGaps: {
          uncoveredEdits: [],
          unresolvedSources: index === 1 ? [] : [unattested],
        },
        ownGaps: {
          uncoveredEdit: false,
          unresolvedSources: index === 1 ? [unattested] : [],
        },
        recordedAt: STAMP,
        sources:
          index === 1
            ? [chain[0] as string, unattested]
            : [chain[index - 1] as string],
        verification: "verified",
      };
    }
    const started = performance.now();
    const coverage = headCoverage(ledger, chain);
    const elapsed = performance.now() - started;
    expect(coverage.unattributed).toEqual([]);
    expect(Object.keys(coverage.gaps)).toHaveLength(links);
    expect(coverage.gaps[chain.at(-1) as string]).toEqual({
      uncoveredEdits: [],
      unresolvedSources: [unattested],
    });
    expect(elapsed).toBeLessThan(5000);
    const top = resolveEffectiveAuthors(ledger, chain.at(-1) as string);
    expect(top.visited).toHaveLength(links + 2);
    expect(new Set(top.visited).size).toBe(top.visited.length);
    expect(top.authors.map((entry) => entry.logicalId)).toEqual([
      "agent-alpha",
    ]);
  });

  test("a deep acyclic chain of stored inherited sources validates and resolves without recursion", () => {
    const depth = 20_000;
    const base = fakeSha(500_000);
    const chain = Array.from({ length: depth }, (_, index) =>
      fakeSha(500_001 + index)
    );
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, base, alpha);
    for (const [index, commit] of chain.entries()) {
      // Each record's only source is attested, but its stored inherited gap
      // names the previous record, which resolution re-checks.
      ledger.replays[commit] = {
        inheritedGaps: {
          uncoveredEdits: [],
          unresolvedSources: index === 0 ? [] : [chain[index - 1] as string],
        },
        ownGaps: { uncoveredEdit: false, unresolvedSources: [] },
        recordedAt: STAMP,
        sources: [base],
        verification: "verified",
      };
    }
    expect(validateReviewLedger(ledger).reason).toBeNull();
    const top = chain.at(-1) as string;
    expect(
      resolveEffectiveAuthors(ledger, top).authors.map(
        (entry) => entry.logicalId
      )
    ).toEqual(["agent-alpha"]);
    expect(headCoverage(ledger, [top])).toMatchObject({
      fullyCovered: true,
      gaps: {},
    });
  });

  test("reports a cycle in a loaded ledger as ledger-cycle", () => {
    const ledger = emptyReviewLedger();
    const record = (sources: string[]) => ({
      inheritedGaps: { uncoveredEdits: [], unresolvedSources: [] },
      ownGaps: { uncoveredEdit: false, unresolvedSources: [] },
      recordedAt: STAMP,
      sources,
      verification: "verified" as const,
    });
    ledger.replays[S] = record([T]);
    ledger.replays[T] = record([S]);
    expect(validateReviewLedger(ledger).reason).toBe("ledger-cycle");
    // Resolution also re-resolves stored inherited sources, so a loop through
    // them is a cycle too, reported at validation instead of thrown later.
    const inherited = (sources: string[], unresolvedSources: string[]) => ({
      ...record(sources),
      inheritedGaps: { uncoveredEdits: [], unresolvedSources },
    });
    const looped = emptyReviewLedger();
    looped.replays[S] = inherited([T], [S]);
    expect(validateReviewLedger(looped)).toMatchObject({
      errors: [`replays contain a cycle through ${S}`],
      reason: "ledger-cycle",
    });
    looped.replays[S] = inherited([T], []);
    looped.replays[T] = inherited([fakeSha(76)], [S]);
    expect(validateReviewLedger(looped).reason).toBe("ledger-cycle");
    const open = emptyReviewLedger();
    const missing = fakeSha(77);
    open.replays[S] = inherited([T], [missing]);
    expect(validateReviewLedger(open).reason).toBeNull();
    expect(headCoverage(open, [S]).gaps[S]).toEqual({
      uncoveredEdits: [],
      unresolvedSources: [T, missing].sort(),
    });
  });
});

describe("post-return gate and approval", () => {
  const C1 = fakeSha(11);
  const C2 = fakeSha(12);

  test("executor independence compares instances and sessions, never logical ids", () => {
    const parent = author("parent", { logicalId: "shared" });
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, C1, parent);
    addHead(ledger, C1, [C1]);
    const accepted = (reviewer: RuntimeIdentity) =>
      decide(ledger, C1, reviewer).acceptanceReason;
    // A background subagent: own instance, the parent's session.
    expect(
      accepted({ ...asReviewer(parent), instance: "subagent-instance" })
    ).toBeNull();
    // A separate session reusing the same logical id.
    expect(
      accepted({
        ...asReviewer(parent),
        instance: null,
        session: "other-session",
      })
    ).toBeNull();
    expect(accepted(asReviewer(parent))).toBe("reviewer-not-independent");
    expect(
      accepted({
        agent: "model-x",
        harness: "codex",
        instance: null,
        session: null,
      })
    ).toBe("independence-unproven");
    // Different logical ids in one session with no instance are not
    // independent: logical ids are never compared.
    const sameSession = emptyReviewLedger();
    attestInMemory(
      sameSession,
      C1,
      author("one", { instance: null, logicalId: "one", session: "s" })
    );
    addHead(sameSession, C1, [C1]);
    expect(
      decide(sameSession, C1, {
        agent: "model-two",
        harness: "claude-code",
        instance: null,
        session: "s",
      }).acceptanceReason
    ).toBe("reviewer-not-independent");
  });

  test("a fully waived range still needs a verified reviewer on acceptance and revalidation", () => {
    const ledger = emptyReviewLedger();
    addHead(ledger, C1, [C1]);
    const missing = { ...REVIEWER_B, instance: null, session: null };
    expect(decide(ledger, C1, missing).acceptanceReason).toBe(
      "coverage-incomplete"
    );
    const waiver = waiverFor(ledger, C1, { gaps: {}, unattributed: [C1] });
    expect(
      decide(ledger, C1, missing, { adversarial: true }).acceptanceReason
    ).toBe("no-effective-authors");
    for (const verified of [
      missing,
      { ...REVIEWER_B, instance: null },
      { ...REVIEWER_B, session: null },
    ]) {
      const reason = verified === missing ? "independence-unproven" : null;
      expect(decide(ledger, C1, verified).acceptanceReason).toBe(reason);
      const proposal = ledger.proposals[PROPOSAL];
      if (!proposal) {
        throw new Error("missing fixture proposal");
      }
      proposal.attempts = [
        {
          acceptanceReason: null,
          accepted: true,
          attemptId: randomUUID(),
          authorsDigest: waiver.authorsDigest,
          coverageWaiverId: waiver.waiverId,
          effort: "xhigh",
          effortSource: "configured",
          findingsCount: 0,
          headRevision: C1,
          recordedAt: STAMP,
          requested: { effort: "xhigh", harness: "codex", model: "model-beta" },
          verdict: "clean",
          verified,
        },
      ];
      expect(
        reviewApproval({
          adversarial: false,
          currentHead: C1,
          freshEvidence: {
            checks: true,
            discussions: true,
            providerApproval: true,
          },
          ledger,
          proposalId: PROPOSAL,
          repairRequired: false,
        })
      ).toMatchObject({ approved: !reason, reasons: reason ? [reason] : [] });
    }
  });

  test("an unattributed commit fails without a waiver and passes with a waiver naming exactly that commit", () => {
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, C1, author("alpha"));
    addHead(ledger, C2, [C1, C2]);
    const reviewer = asReviewer(author("gamma"));
    expect(decide(ledger, C2, reviewer).acceptanceReason).toBe(
      "coverage-incomplete"
    );
    waiverFor(ledger, C2, { gaps: {}, unattributed: [C1] });
    expect(decide(ledger, C2, reviewer).acceptanceReason).toBe(
      "coverage-incomplete"
    );
    const waiver = waiverFor(ledger, C2, { gaps: {}, unattributed: [C2] });
    expect(decide(ledger, C2, reviewer)).toMatchObject({
      accepted: true,
      coverageWaiverId: waiver.waiverId,
    });
  });

  test("the most-capable sentinel or a blank name on a reported identity is missing model evidence, never a distinct model", () => {
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, C1, author("alpha", { agent: "model-a" }));
    addHead(ledger, C1, [C1]);
    const sentinelReviewer = {
      agent: "most-capable",
      harness: "claude-code",
      instance: null,
      session: "session-reviewer",
    };
    // Reviewer side: same harness or not, the sentinel proves nothing.
    expect(
      decide(ledger, C1, sentinelReviewer, { adversarial: true })
        .acceptanceReason
    ).toBe("reviewer-identity-missing");
    expect(
      decide(
        ledger,
        C1,
        { ...sentinelReviewer, harness: "codex" },
        { adversarial: true }
      ).acceptanceReason
    ).toBe("reviewer-identity-missing");
    expect(
      decide(
        ledger,
        C1,
        { ...sentinelReviewer, agent: "   " },
        { adversarial: true }
      ).acceptanceReason
    ).toBe("reviewer-identity-missing");
    // Without adversarial review, model identity is not consulted.
    expect(decide(ledger, C1, sentinelReviewer).accepted).toBe(true);
    // Author side: an author that reported the sentinel has no model.
    const sentinelAuthor = emptyReviewLedger();
    attestInMemory(
      sentinelAuthor,
      C1,
      author("alpha", { agent: "most-capable" })
    );
    addHead(sentinelAuthor, C1, [C1]);
    const concreteReviewer = {
      agent: "model-b",
      harness: "claude-code",
      instance: null,
      session: "session-reviewer",
    };
    expect(
      decide(sentinelAuthor, C1, concreteReviewer, { adversarial: true })
        .acceptanceReason
    ).toBe("author-identity-missing");
    expect(
      decide(
        sentinelAuthor,
        C1,
        { ...concreteReviewer, harness: "codex" },
        { adversarial: true }
      ).acceptanceReason
    ).toBe("author-identity-missing");
    expect(reviewSignatureAgent({ verified: sentinelReviewer })).toBeNull();
    expect(
      reviewDisclosure({
        requested: {
          effort: "xhigh",
          harness: "claude-code",
          model: "model-b",
        },
        verified: sentinelReviewer,
      }).fields
    ).toEqual(["model"]);
    // A name that is not a model ID on either side cannot show the reviewer
    // ran the requested model, so it is disclosed with the next step.
    for (const [requested, reported] of [
      ["model-b", "Model B"],
      ["Model B", "model-b"],
      ["model-b", "model-b high"],
    ] as const) {
      expect(
        reviewDisclosure({
          requested: {
            effort: "xhigh",
            harness: "claude-code",
            model: requested,
          },
          verified: { ...concreteReviewer, agent: reported },
        })
      ).toMatchObject({
        fields: ["model"],
        message: expect.stringContaining(
          "Record the model ID the agent reports, in lowercase with no spaces"
        ),
        mismatch: true,
      });
    }
  });

  test("diversity applies only under adversarial review, and missing model identity rejects only there", () => {
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, C1, author("alpha", { agent: null }));
    addHead(ledger, C1, [C1]);
    const sameModelOtherSession = {
      agent: null,
      harness: "claude-code",
      instance: null,
      session: "session-other",
    };
    expect(decide(ledger, C1, sameModelOtherSession).accepted).toBe(true);
    expect(
      decide(ledger, C1, sameModelOtherSession, { adversarial: true })
        .acceptanceReason
    ).toBe("reviewer-identity-missing");
    expect(
      decide(
        ledger,
        C1,
        { ...sameModelOtherSession, agent: "model-beta" },
        { adversarial: true }
      ).acceptanceReason
    ).toBe("author-identity-missing");
    // In one harness only model IDs tell models apart: a display name on the
    // author is missing evidence, an equal ID is the same model, and another
    // harness is distinct whatever the names.
    const reviewer = {
      agent: "example-model-5-5",
      harness: "claude-code",
      instance: null,
      session: "session-other",
    };
    const authoredBy = (agent: string) => {
      const authored = emptyReviewLedger();
      attestInMemory(authored, C1, author("alpha", { agent }));
      addHead(authored, C1, [C1]);
      return authored;
    };
    expect(
      decide(authoredBy("Example Model 5.5"), C1, reviewer, {
        adversarial: true,
      }).acceptanceReason
    ).toBe("author-identity-missing");
    expect(
      decide(authoredBy("Example-Model-5-5"), C1, reviewer, {
        adversarial: true,
      }).acceptanceReason
    ).toBe("reviewer-not-distinct");
    expect(
      decide(
        authoredBy("example-model-5-5"),
        C1,
        { ...reviewer, agent: "Example Model 5.5" },
        { adversarial: true }
      ).acceptanceReason
    ).toBe("reviewer-identity-missing");
    expect(
      decide(authoredBy("example-model-5"), C1, reviewer, {
        adversarial: true,
      }).accepted
    ).toBe(true);
    expect(
      decide(
        authoredBy("Example Model 5.5"),
        C1,
        { ...reviewer, harness: "codex" },
        { adversarial: true }
      ).accepted
    ).toBe(true);
  });

  test("a clean verdict with missing evidence is not accepted, and a failed review never is", () => {
    const ledger = emptyReviewLedger();
    attestInMemory(
      ledger,
      C1,
      author("alpha", { instance: null, session: null })
    );
    addHead(ledger, C1, [C1]);
    expect(decide(ledger, C1, REVIEWER_B).acceptanceReason).toBe(
      "independence-unproven"
    );
    const known = emptyReviewLedger();
    attestInMemory(known, C1, author("alpha"));
    addHead(known, C1, [C1]);
    expect(
      decide(known, C1, REVIEWER_B, { verdict: "failed" }).acceptanceReason
    ).toBe("review-failed");
  });

  test("the approval predicate needs a current accepted clean attempt and still requires the fresh-evidence checks", () => {
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, C1, author("alpha"));
    addHead(ledger, C1, [C1]);
    const decision = decide(ledger, C1, REVIEWER_B);
    const attemptId = randomUUID();
    ledger.proposals[PROPOSAL]?.attempts.push({
      acceptanceReason: null,
      accepted: true,
      attemptId,
      authorsDigest: decision.authorsDigest as string,
      coverageWaiverId: null,
      effort: "xhigh",
      effortSource: "configured",
      findingsCount: 0,
      headRevision: C1,
      recordedAt: STAMP,
      requested: { effort: "xhigh", harness: "codex", model: "model-beta" },
      verdict: "clean",
      verified: REVIEWER_B,
    });
    const approval = (
      fresh: Partial<{
        checks: boolean;
        discussions: boolean;
        providerApproval: boolean;
      }> = {},
      currentHead = C1
    ) =>
      reviewApproval({
        adversarial: true,
        currentHead,
        freshEvidence: {
          checks: true,
          discussions: true,
          providerApproval: true,
          ...fresh,
        },
        ledger,
        proposalId: PROPOSAL,
        repairRequired: false,
      });
    expect(approval()).toEqual({ approved: true, attemptId, reasons: [] });
    expect(approval({ checks: false })).toMatchObject({
      approved: false,
      reasons: ["checks-not-fresh"],
    });
    expect(
      approval({ discussions: false, providerApproval: false })
    ).toMatchObject({
      approved: false,
      reasons: ["discussions-unresolved", "provider-approval-missing"],
    });
    // A late co-author changes the digest: the attempt no longer counts.
    attestInMemory(ledger, C1, author("late"));
    addHead(ledger, C1, [C1]);
    expect(approval()).toMatchObject({
      approved: false,
      reasons: ["authors-digest-changed"],
    });
    // A new head makes the old one stale.
    addHead(ledger, C2, [C1, C2]);
    expect(approval({}, C1).approved).toBe(false);
  });

  test("proposal ids that name inherited object properties are ordinary ids", () => {
    const ledger = emptyReviewLedger();
    for (const proposalId of ["constructor", "toString"]) {
      expect(
        decide(ledger, C1, REVIEWER_B, { proposalId }).acceptanceReason
      ).toBe("authors-not-recorded");
      expect(
        reviewApproval({
          adversarial: false,
          currentHead: C1,
          freshEvidence: {
            checks: true,
            discussions: true,
            providerApproval: true,
          },
          ledger,
          proposalId,
          repairRequired: false,
        }).approved
      ).toBe(false);
    }
    attestInMemory(ledger, C1, author("alpha"));
    addHead(ledger, C1, [C1], "constructor");
    expect(Object.hasOwn(ledger.proposals, "constructor")).toBe(true);
    expect(
      decide(ledger, C1, REVIEWER_B, { proposalId: "constructor" })
    ).toMatchObject({
      accepted: true,
    });
    expect(validateReviewLedger(ledger).reason).toBeNull();
  });

  test("only blocking or should-fix findings escalate, and ungraded findings still do", () => {
    const graded = (blocking: number, shouldFix: number, nit: number) => ({
      severities: { blocking, nit, shouldFix },
      verdict: "findings" as const,
    });
    expect(escalatingAttempt(graded(0, 0, 2), "blocking-or-should-fix")).toBe(
      false
    );
    expect(escalatingAttempt(graded(0, 1, 2), "blocking-or-should-fix")).toBe(
      true
    );
    expect(escalatingAttempt(graded(1, 0, 0), "blocking-or-should-fix")).toBe(
      true
    );
    expect(escalatingAttempt(graded(0, 0, 2), "any")).toBe(true);
    // A reviewer that did not grade its findings escalates as before.
    expect(
      escalatingAttempt({ verdict: "findings" }, "blocking-or-should-fix")
    ).toBe(true);
    expect(
      escalatingAttempt({ verdict: "clean" }, "blocking-or-should-fix")
    ).toBe(false);
    expect(escalatedEffort("high", "xhigh", [graded(0, 0, 3)])).toEqual({
      effort: "high",
      effortSource: "configured",
    });
    expect(escalatedEffort("high", "xhigh", [graded(0, 0, 3)], "any")).toEqual({
      effort: "xhigh",
      effortSource: "escalation",
    });
    expect(
      escalatedEffort("high", "xhigh", [graded(0, 0, 3), graded(0, 1, 0)])
    ).toEqual({ effort: "xhigh", effortSource: "escalation" });
  });

  test("the loop status counts rounds since the last clean review and only says when to ask", () => {
    let minute = 0;
    const round = (
      verdict: "clean" | "findings" | "failed",
      severities?: { blocking: number; nit: number; shouldFix: number },
      accepted = true
    ) => {
      minute += 1;
      return {
        accepted,
        recordedAt: `2026-10-17T10:${String(minute).padStart(2, "0")}:00.000Z`,
        verdict,
        ...(severities ? { severities } : {}),
      };
    };
    const blocking = { blocking: 1, nit: 0, shouldFix: 0 };
    const nits = { blocking: 0, nit: 2, shouldFix: 0 };
    const loop = REVIEW_LOOP_DEFAULTS;
    expect(reviewLoopStatus([], loop)).toEqual({
      consecutiveEscalatingRounds: 0,
      convergenceCheck: "not-due",
      message: null,
      roundCap: "not-reached",
      roundsSinceEscalation: 0,
    });
    // Two escalating rounds in a row: question the approach.
    const twice = [round("findings", blocking), round("findings")];
    expect(reviewLoopStatus(twice, loop)).toMatchObject({
      consecutiveEscalatingRounds: 2,
      convergenceCheck: "due",
      roundCap: "not-reached",
      roundsSinceEscalation: 1,
    });
    expect(reviewLoopStatus(twice, loop).message).toContain(
      "stop patching, say whether the approach itself is the problem"
    );
    // A nit-only round ends the run; a failed review is no round.
    const broken = [...twice, round("failed"), round("findings", nits)];
    expect(reviewLoopStatus(broken, loop)).toMatchObject({
      consecutiveEscalatingRounds: 0,
      convergenceCheck: "not-due",
      roundsSinceEscalation: 2,
    });
    // Four rounds after the first escalating finding reach the cap.
    const capped = [...broken, round("findings", blocking), round("findings")];
    expect(reviewLoopStatus(capped, loop)).toMatchObject({
      convergenceCheck: "due",
      roundCap: "reached",
      roundsSinceEscalation: 4,
    });
    expect(reviewLoopStatus(capped, loop).message).toContain(
      "ask the user whether to ship with the open findings filed as issues, change the design, or keep reviewing"
    );
    // The ledger's append order decides, never the timestamps: rounds
    // recorded after a clean review count even when their recordedAt, in
    // another valid format, sorts before it.
    const appended = [
      { ...round("clean"), recordedAt: "2026-10-17T10:00:00Z" },
      {
        ...round("findings", blocking),
        recordedAt: "2026-10-17T10:00:00.100Z",
      },
      {
        ...round("findings", blocking),
        recordedAt: "2026-10-17T10:00:00.200Z",
      },
    ];
    expect(reviewLoopStatus(appended, loop)).toMatchObject({
      consecutiveEscalatingRounds: 2,
      convergenceCheck: "due",
      roundsSinceEscalation: 1,
    });
    // A clean review the gate rejected (a self-review, a stale head) carries
    // no evidence: it is no round, so every count and check stays as it was.
    expect(
      reviewLoopStatus([...capped, round("clean", undefined, false)], loop)
    ).toEqual(reviewLoopStatus(capped, loop));
    expect(
      reviewLoopStatus([...twice, round("clean", undefined, false)], loop)
    ).toEqual(reviewLoopStatus(twice, loop));
    // A rejected review with findings still counts: the findings are real.
    expect(
      reviewLoopStatus([...twice, round("findings", blocking, false)], loop)
    ).toMatchObject({ consecutiveEscalatingRounds: 3 });
    // An accepted clean review starts over, and either check can be off.
    expect(reviewLoopStatus([...capped, round("clean")], loop)).toMatchObject({
      consecutiveEscalatingRounds: 0,
      roundCap: "not-reached",
      roundsSinceEscalation: 0,
    });
    expect(
      reviewLoopStatus(capped, {
        ...loop,
        convergenceRounds: null,
        roundCap: null,
      })
    ).toMatchObject({
      convergenceCheck: "off",
      message: null,
      roundCap: "off",
    });
    // Under escalateOn "any", nits escalate and keep the run going, and the
    // message says findings, not blocking or should-fix ones.
    const anyFinding = reviewLoopStatus(broken, { ...loop, escalateOn: "any" });
    expect(anyFinding).toMatchObject({
      consecutiveEscalatingRounds: 3,
      convergenceCheck: "due",
    });
    expect(anyFinding.message).toStartWith(
      "3 review rounds in a row reported findings:"
    );
  });

  test("escalation is a floor driven by verdict, never above xhigh by itself", () => {
    const findings = [{ verdict: "findings" as const }];
    expect(escalatedEffort("xhigh", "high", findings)).toEqual({
      effort: "xhigh",
      effortSource: "configured",
    });
    expect(escalatedEffort("high", "xhigh", findings)).toEqual({
      effort: "xhigh",
      effortSource: "escalation",
    });
    expect(escalatedEffort("high", "xhigh", [{ verdict: "clean" }])).toEqual({
      effort: "high",
      effortSource: "configured",
    });
    expect(escalatedEffort("medium", null, findings)).toEqual({
      effort: "medium",
      effortSource: "configured",
    });
    expect(escalatedEffort("max", "xhigh", findings).effort).toBe("max");
  });
});

describe("reviewer resolution before dispatch", () => {
  test("provisional resolution compares only under adversarial review", () => {
    const { root } = repository();
    const resolve = (
      review: Partial<ResolvedReviewRole>,
      proposals: Partial<ResolvedAuthoringRole> = {},
      repairRequired = false
    ) =>
      reviewerShape(
        resolveReviewer({
          authoring: stubAuthoring(review, proposals, repairRequired),
          repositoryRoot: root,
        })
      );
    const same = { harness: "claude-code", model: "model-alpha" };
    expect(resolve(same)).toMatchObject({
      effort: "xhigh",
      effortSource: "configured",
      harness: "claude-code",
      mode: "provisional",
      model: "model-alpha",
      reason: null,
      status: "resolved",
    });
    expect(resolve({ ...same, adversarial: true })).toMatchObject({
      reason: "reviewer-not-distinct",
      status: "blocked",
    });
    expect(
      resolve({
        adversarial: true,
        harness: "claude-code",
        model: "model-beta",
      }).status
    ).toBe("resolved");
    expect(resolve({ adversarial: true }).status).toBe("resolved");
    expect(
      resolve({
        adversarial: true,
        harness: "claude-code",
        model: "most-capable",
        status: "most-capable",
      }).reason
    ).toBe("most-capable-unresolved");
    expect(resolve({ harness: "unknown", status: "unresolved" }).reason).toBe(
      "running-harness-unknown"
    );
    expect(
      resolve({ adversarial: true, status: "no-delegation" })
    ).toMatchObject({ reason: "reviewer-not-distinct", status: "blocked" });
    expect(resolve({ status: "no-delegation" }).reason).toBe("no-delegation");
    // A concrete harness id may be spelled "unknown"; only the status says
    // that detection failed.
    // Before dispatch, too, only model IDs are compared (#10): an equal ID is
    // the same model, a different ID is distinct, and a configured name
    // that is not an ID fails closed with its own reason.
    const solAuthor = { harness: "codex", model: "gpt-6.1-sol" };
    expect(
      resolve(
        { adversarial: true, harness: "codex", model: "GPT-6.1-Sol" },
        solAuthor
      )
    ).toMatchObject({ reason: "reviewer-not-distinct", status: "blocked" });
    expect(
      resolve(
        { adversarial: true, harness: "codex", model: "gpt-6-sol" },
        solAuthor
      ).status
    ).toBe("resolved");
    expect(
      resolve(
        { adversarial: true, harness: "codex", model: "gpt-6.1-sol xhigh" },
        solAuthor
      )
    ).toMatchObject({
      reason: "reviewer-model-id-missing",
      status: "unresolved",
    });
    expect(
      resolve(
        { adversarial: true, harness: "codex", model: "gpt-6-sol" },
        { harness: "codex", model: "GPT-6.1 Sol high" }
      )
    ).toMatchObject({
      reason: "author-identity-missing",
      status: "unresolved",
    });
    // Before a proposal the author is the configured model, so the hint
    // names setup, never a completion that cannot change it.
    const provisionalHint = identityReasonHint(
      "author-identity-missing",
      "provisional"
    );
    expect(provisionalHint).toContain("setup --authoring");
    expect(provisionalHint).not.toContain("--complete-identity");
    // After it, the hint says when completion applies and when it cannot,
    // since one reason covers an unknown harness or session too.
    const verifiedHint = identityReasonHint("author-identity-missing");
    expect(verifiedHint).toContain("--complete-identity");
    expect(verifiedHint).toContain(
      "A record without a session, harness or agent id cannot be completed"
    );
    // Resume names the same repair before asking for a fresh review.
    const resumed = renderResumedReviews({
      proposals: [
        {
          attempts: [
            {
              accepted: true,
              attemptId: "attempt-1",
              headRevision: fakeSha(1),
              revalidated: false,
              revalidationReason: "author-identity-missing",
              verdict: "clean",
            },
          ],
        },
      ],
      state: "valid",
    } as unknown as Parameters<typeof renderResumedReviews>[0]);
    expect(resumed).toContain("--complete-identity");
    expect(resumed).toContain("Then request a fresh review.");
    const concrete = { harness: "unknown", model: "model-gamma" };
    expect(resolve(concrete)).toMatchObject({
      harness: "unknown",
      model: "model-gamma",
      reason: null,
      status: "resolved",
    });
    expect(resolve({ ...concrete, adversarial: true }).status).toBe("resolved");
    expect(
      resolve(
        { ...concrete, adversarial: true },
        { harness: "unknown", model: "model-delta" }
      ).status
    ).toBe("resolved");
    expect(
      resolve(
        { ...concrete, adversarial: true },
        { harness: "unknown", model: "model-gamma" }
      )
    ).toMatchObject({ reason: "reviewer-not-distinct", status: "blocked" });
    expect(
      resolve(
        { adversarial: true },
        { harness: "unknown", model: "most-capable", status: "unresolved" }
      ).reason
    ).toBe("running-harness-unknown");
    expect(resolve({}, {}, true)).toMatchObject({
      reason: "authoring-repair",
      status: "unresolved",
    });
    expect(() =>
      resolveReviewer({
        authoring: stubAuthoring(),
        proposalId: PROPOSAL,
        repositoryRoot: root,
      })
    ).toThrow("given together");
    // Inputs are validated before any status, a repair included.
    const repairing = stubAuthoring({}, {}, true);
    expect(() =>
      resolveReviewer({
        authoring: repairing,
        head: "not-a-sha",
        proposalId: PROPOSAL,
        repositoryRoot: root,
      })
    ).toThrow("--head must be a commit SHA");
    expect(() =>
      resolveReviewer({
        authoring: repairing,
        head: git(root, ["rev-parse", "HEAD"]),
        proposalId: "has space",
        repositoryRoot: root,
      })
    ).toThrow("--proposal must be");
  });
});

describe("proposal ledger commands", () => {
  test("record-authors enumerates the range, binds attestations, reports partial coverage, and keeps copy authors apart", () => {
    const run = preparedRun();
    const attested = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [attested]);
    const imported = commitFile(run.author, "vendor.txt", "vendor\n");
    const verified = () =>
      resolveReviewer({
        authoring: stubAuthoring({ adversarial: true }),
        head: imported,
        proposalId: PROPOSAL,
        repositoryRoot: run.author,
      });
    expect(verified()).toMatchObject({
      mode: "verified",
      reason: "authors-not-recorded",
      status: "unresolved",
    });
    expect(() =>
      recordReviewAttempt({
        attemptId: randomUUID(),
        authoring: stubAuthoring(),
        head: imported,
        proposalId: PROPOSAL,
        receipt: reviewReceipt(REVIEWER_B),
        repositoryPath: run.author,
      })
    ).toThrow("authors-not-recorded");
    const record = (copyAuthorsReceipt?: unknown) =>
      recordProposalAuthors({
        agent: "model-alpha",
        base: run.base,
        environment: ENV_A,
        head: imported,
        proposalId: PROPOSAL,
        repositoryPath: run.author,
        ...(copyAuthorsReceipt === undefined ? {} : { copyAuthorsReceipt }),
      });
    expect(() =>
      record({ copyAuthors: [{ session: "session-z", source: "direct" }] })
    ).toThrow("disagrees with the executing session");
    expect(() => record({ copyAuthors: [], extra: true })).toThrow(
      "copy authors only"
    );
    const first = record({
      copyAuthors: [
        { source: "direct" },
        { agent: "model-delta", source: "delegated" },
      ],
    });
    expect(first).toMatchObject({
      commits: [attested, imported],
      fullyCovered: false,
      status: "recorded",
      unattributed: [imported],
    });
    expect(
      first.copyAuthors.map(({ recordedAt: _recordedAt, ...rest }) => rest)
    ).toEqual([
      {
        agent: "model-alpha",
        harness: "claude-code",
        instance: null,
        session: "session-a",
        source: "direct",
      },
      {
        agent: "model-delta",
        harness: null,
        instance: null,
        session: null,
        source: "delegated",
      },
    ]);
    expect(record()).toMatchObject({
      authorsDigest: first.authorsDigest,
      status: "unchanged",
    });
    // The description's author never counts as a change author: B wrote
    // the description, A wrote the change, so A cannot review.
    attestAsA(run.author, [imported]);
    const { ledger } = readReviewLedger(commonDirectory(run.root));
    const refreshed = ledger.proposals[PROPOSAL]?.heads[imported];
    expect(refreshed?.authorsDigest).not.toBe(first.authorsDigest);
    expect(refreshed?.unattributed).toEqual([]);
    const second = record();
    expect(second).toMatchObject({ fullyCovered: true, status: "unchanged" });
    expect(second.authorsDigest).toBe(refreshed?.authorsDigest as string);
    const blocked = resolveReviewer({
      authoring: stubAuthoring({
        adversarial: true,
        harness: "claude-code",
        model: "model-alpha",
      }),
      head: imported,
      proposalId: PROPOSAL,
      repositoryRoot: run.author,
    });
    expect(blocked).toMatchObject({
      reason: "reviewer-not-distinct",
      status: "blocked",
    });
    expect(
      resolveReviewer({
        authoring: stubAuthoring({
          harness: "claude-code",
          model: "model-alpha",
        }),
        head: imported,
        proposalId: PROPOSAL,
        repositoryRoot: run.author,
      }).status
    ).toBe("resolved");
    expect(verified()).toMatchObject({
      harness: "codex",
      proposal: { fullyCovered: true, head: imported, proposalId: PROPOSAL },
      reason: null,
      status: "resolved",
    });
    // A new commit is a new head; the newest recorded head is current.
    const next = commitFile(run.author, "b.txt", "b\n");
    attestAsA(run.author, [next]);
    const updated = recordProposalAuthors({
      base: run.base,
      environment: ENV_A,
      head: next,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    expect(updated.commits).toEqual([attested, imported, next]);
    expect(updated.authorsDigest).not.toBe(second.authorsDigest);
  });

  test("record-review reads the review preferences only once it holds the loop lock", () => {
    const run = preparedRun();
    const head = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [head]);
    recordProposalAuthors({
      agent: "model-alpha",
      base: run.base,
      environment: ENV_A,
      head,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    const lockPath = loopLockPath(commonDirectory(run.root));
    const sidecarPath = join(run.root, ".simple-changes-authoring.json");
    // Setup turns adversarial review on and finishes just before this
    // command takes the loop lock.
    const realMkdir = fs.mkdirSync;
    const mkdir = spyOn(fs, "mkdirSync").mockImplementation(((
      path: fs.PathLike,
      options?: fs.MakeDirectoryOptions
    ) => {
      if (String(path) === lockPath && !existsSync(sidecarPath)) {
        writeFileSync(
          sidecarPath,
          `${JSON.stringify({
            harnesses: {},
            roles: { review: { adversarial: true, harness: "running" } },
            schemaVersion: 1,
          })}\n`
        );
      }
      return realMkdir(path, options);
    }) as typeof fs.mkdirSync);
    let result: ReturnType<typeof recordReviewAttempt>;
    try {
      result = recordReviewAttempt({
        attemptId: randomUUID(),
        head,
        proposalId: PROPOSAL,
        receipt: reviewReceipt({
          agent: "model-alpha",
          harness: "claude-code",
          instance: "reviewer-z",
          session: "session-z",
        }),
        repositoryPath: run.author,
      });
    } finally {
      mkdir.mockRestore();
    }
    expect(existsSync(sidecarPath)).toBe(true);
    expect(result.attempt).toMatchObject({
      acceptanceReason: "reviewer-not-distinct",
      accepted: false,
    });
  });

  test("a display name on the author fails closed in one harness until the author completes it with its model ID", () => {
    const run = preparedRun();
    const head = commitFile(run.author, "a.txt", "a\n");
    const owner = {
      commits: [head],
      environment: ENV_A,
      instance: "instance-a",
      logicalId: "author-a",
      repositoryPath: run.author,
    };
    // The author recorded a display label, as 0.30 guidance asked (#10).
    attestCommits({ ...owner, agent: "GPT-6.1 Sol high" });
    const recordAuthors = () =>
      recordProposalAuthors({
        base: run.base,
        environment: ENV_A,
        head,
        proposalId: PROPOSAL,
        repositoryPath: run.author,
      });
    recordAuthors();
    const review = (agent: string, instance: string) =>
      recordReviewAttempt({
        attemptId: randomUUID(),
        authoring: stubAuthoring({ adversarial: true }),
        head,
        proposalId: PROPOSAL,
        receipt: reviewReceipt({
          agent,
          harness: "claude-code",
          instance,
          session: `session-${instance}`,
        }),
        repositoryPath: run.author,
      });
    // In the author's harness a label proves nothing: refused, not accepted.
    expect(review("gpt-6.1-sol", "z").attempt).toMatchObject({
      acceptanceReason: "author-identity-missing",
      accepted: false,
    });
    expect(identityReasonHint("author-identity-missing")).toContain(
      "--complete-identity"
    );
    expect(identityReasonHint("author-identity-missing")).toContain(
      "--instance"
    );
    // Following the hint without the recorded instance completes nothing.
    const { instance: _, ...withoutInstance } = owner;
    expect(() =>
      attestCommits({
        ...withoutInstance,
        agent: "gpt-6.1-sol",
        completeIdentity: true,
      })
    ).toThrow("identity-completion-unmatched");
    // A reviewer label is refused too, with its own reason.
    attestCommits({ ...owner, agent: "gpt-6.1-sol", completeIdentity: true });
    recordAuthors();
    expect(review("GPT-6.1 Sol", "y").attempt).toMatchObject({
      acceptanceReason: "reviewer-identity-missing",
      accepted: false,
    });
    // Completed with its model ID, the author counts as that ID: the same
    // ID is the same model and a different ID is distinct.
    expect(review("GPT-6.1-Sol", "x").attempt).toMatchObject({
      acceptanceReason: "reviewer-not-distinct",
      accepted: false,
    });
    const distinct = review("astra", "w");
    expect(distinct.attempt).toMatchObject({
      acceptanceReason: null,
      accepted: true,
    });
    expect(distinct.currentValidity).toMatchObject({ valid: true });
  });

  test("a display name across harnesses still counts, since the harness differs", () => {
    const run = preparedRun();
    const head = commitFile(run.author, "a.txt", "a\n");
    attestCommits({
      agent: "Claude Opus 5.5",
      commits: [head],
      environment: ENV_A,
      instance: "instance-a",
      logicalId: "author-a",
      repositoryPath: run.author,
    });
    recordProposalAuthors({
      base: run.base,
      environment: ENV_A,
      head,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    expect(
      recordReviewAttempt({
        attemptId: randomUUID(),
        authoring: stubAuthoring({ adversarial: true }),
        head,
        proposalId: PROPOSAL,
        receipt: reviewReceipt(REVIEWER_B),
        repositoryPath: run.author,
      }).attempt
    ).toMatchObject({ acceptanceReason: null, accepted: true });
  });

  test("a request layer tightens the gate for one acceptance and never loosens the saved settings", () => {
    const run = preparedRun();
    const head = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [head]);
    recordProposalAuthors({
      agent: "model-alpha",
      base: run.base,
      environment: ENV_A,
      head,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    const sameModel = reviewReceipt({
      agent: "model-alpha",
      harness: "claude-code",
      instance: "reviewer-z",
      session: "session-z",
    });
    const adversarial = {
      harnesses: {},
      roles: { review: { adversarial: true, harness: "running" } },
      schemaVersion: 1,
    } as const;
    // Nothing is saved, so the gate is not adversarial; a run-only answer
    // passed as the request makes this acceptance adversarial.
    const tightened = recordReviewAttempt({
      attemptId: randomUUID(),
      head,
      proposalId: PROPOSAL,
      receipt: sameModel,
      repositoryPath: run.author,
      request: adversarial,
    });
    expect(tightened.attempt).toMatchObject({
      acceptanceReason: "reviewer-not-distinct",
      accepted: false,
    });
    expect(tightened.approvalCandidate).toBe(false);
    // The same receipt without the request is judged by the saved settings.
    const plain = recordReviewAttempt({
      attemptId: randomUUID(),
      head,
      proposalId: PROPOSAL,
      receipt: sameModel,
      repositoryPath: run.author,
    });
    expect(plain.attempt).toMatchObject({
      acceptanceReason: null,
      accepted: true,
    });
    // A rejection is final for its attempt id: a retry without the request
    // never resurrects it.
    const retried = recordReviewAttempt({
      attemptId: tightened.attempt.attemptId,
      head,
      proposalId: PROPOSAL,
      receipt: sameModel,
      repositoryPath: run.author,
    });
    expect(retried).toMatchObject({
      approvalCandidate: false,
      currentValidity: { reason: "reviewer-not-distinct", valid: false },
      status: "unchanged",
    });
    // Nothing was written by the request, while an attempt keeps its audit
    // fields (a request `max` stays recorded as such), and a resolution
    // without the request is judged by the saved settings alone.
    expect(existsSync(join(run.root, ".simple-changes-authoring.json"))).toBe(
      false
    );
    const audited = recordReviewAttempt({
      attemptId: randomUUID(),
      head,
      proposalId: PROPOSAL,
      receipt: reviewReceipt(REVIEWER_B, {
        effort: "max",
        effortSource: "request",
      }),
      repositoryPath: run.author,
      request: adversarial,
    });
    expect(audited.attempt).toMatchObject({
      accepted: true,
      effort: "max",
      effortSource: "request",
      requested: { effort: "xhigh", harness: "codex", model: "model-beta" },
    });
    expect(
      readReviewLedger(commonDirectory(run.root)).ledger.proposals[
        PROPOSAL
      ]?.attempts.find(
        (attempt) => attempt.attemptId === audited.attempt.attemptId
      )
    ).toMatchObject({ effort: "max", effortSource: "request" });
    expect(
      resolveReviewer({
        authoring: resolveRepositoryAuthoring(run.root, {
          environment: { ...process.env, ...ENV_A },
        }),
        head,
        proposalId: PROPOSAL,
        repositoryRoot: run.author,
      })
    ).toMatchObject({ adversarial: false, mode: "verified" });
    // Before dispatch, the request's own target is checked against the
    // head's authors; a bare adversarial request would leave the saved
    // default (most-capable) unresolved and stop the review step.
    const environment = { ...process.env, ...ENV_A };
    const resolveWith = (request: AuthoringSidecar) =>
      reviewerShape(
        resolveReviewer({
          authoring: resolveRepositoryAuthoring(run.root, {
            environment,
            request,
          }),
          head,
          proposalId: PROPOSAL,
          repositoryRoot: run.author,
        })
      );
    expect(resolveWith(adversarial)).toMatchObject({
      adversarial: true,
      mode: "verified",
      reason: "most-capable-unresolved",
      status: "unresolved",
    });
    expect(
      resolveWith({
        harnesses: {},
        roles: {
          review: {
            adversarial: true,
            harness: "claude-code",
            model: "model-beta",
          },
        },
        schemaVersion: 1,
      })
    ).toMatchObject({
      adversarial: true,
      harness: "claude-code",
      model: "model-beta",
      reason: null,
      status: "resolved",
    });
    // A request floor raises later attempts after findings (2.3 rule 6).
    recordReviewAttempt({
      attemptId: randomUUID(),
      head,
      proposalId: PROPOSAL,
      receipt: reviewReceipt(REVIEWER_B, {
        findingsCount: 1,
        verdict: "findings",
      }),
      repositoryPath: run.author,
    });
    expect(
      resolveWith({
        harnesses: { "claude-code": { effort: "high", model: "model-beta" } },
        roles: {
          review: {
            adversarial: true,
            escalateOnFindings: "xhigh",
            harness: "claude-code",
          },
        },
        schemaVersion: 1,
      })
    ).toMatchObject({ effort: "xhigh", effortSource: "escalation" });
    // Saved adversarial review: a request saying otherwise cannot loosen it.
    writeFileSync(
      join(run.root, ".simple-changes-authoring.json"),
      `${JSON.stringify(adversarial)}\n`
    );
    const kept = recordReviewAttempt({
      attemptId: randomUUID(),
      head,
      proposalId: PROPOSAL,
      receipt: sameModel,
      repositoryPath: run.author,
      request: {
        harnesses: {},
        roles: { review: { adversarial: false, harness: "running" } },
        schemaVersion: 1,
      },
    });
    expect(kept.attempt).toMatchObject({
      acceptanceReason: "reviewer-not-distinct",
      accepted: false,
    });
  });

  test("the ledger commands accept constructor and toString as proposal ids, and verified resolution treats a sentinel author as missing", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    attestCommits({
      agent: "most-capable",
      commits: [commit],
      environment: ENV_A,
      logicalId: "author-a",
      repositoryPath: run.author,
    });
    expect(() =>
      recordReviewAttempt({
        attemptId: randomUUID(),
        authoring: stubAuthoring(),
        head: commit,
        proposalId: "toString",
        receipt: reviewReceipt(REVIEWER_B),
        repositoryPath: run.author,
      })
    ).toThrow("authors-not-recorded");
    for (const proposalId of ["constructor", "toString"]) {
      expect(
        recordProposalAuthors({
          base: run.base,
          environment: ENV_A,
          head: commit,
          proposalId,
          repositoryPath: run.author,
        })
      ).toMatchObject({ proposalId, status: "recorded" });
      expect(
        recordReviewAttempt({
          attemptId: randomUUID(),
          authoring: stubAuthoring(),
          head: commit,
          proposalId,
          receipt: reviewReceipt(REVIEWER_B),
          repositoryPath: run.author,
        }).attempt.accepted
      ).toBe(true);
      // The author reported only the sentinel, so a same-harness reviewer
      // with a named model cannot be shown distinct before dispatch.
      expect(
        resolveReviewer({
          authoring: stubAuthoring({
            adversarial: true,
            harness: "claude-code",
            model: "model-beta",
          }),
          head: commit,
          proposalId,
          repositoryRoot: run.author,
        })
      ).toMatchObject({
        reason: "author-identity-missing",
        status: "unresolved",
      });
    }
    const state = readReviewLedger(commonDirectory(run.root));
    expect(state.state).toBe("valid");
    expect(Object.keys(state.ledger.proposals).sort()).toEqual([
      "constructor",
      "toString",
    ]);
  });

  test("record-authors runs regardless of proposalSignatures: none", () => {
    const fixture = repository();
    writePolicyFile(join(fixture.root, ".simple-changes.json"), {
      ...DEFAULT_POLICY,
      proposalSignatures: "none",
    });
    git(fixture.root, ["add", ".simple-changes.json"]);
    git(fixture.root, ["commit", "-m", "Policy"]);
    const base = git(fixture.root, ["rev-parse", "HEAD"]);
    const head = commitFile(fixture.root, "a.txt", "a\n");
    expect(captureInventory(fixture.root).policy.value.proposalSignatures).toBe(
      "none"
    );
    expect(
      recordProposalAuthors({
        base,
        environment: {},
        head,
        proposalId: "17",
        repositoryPath: fixture.root,
      })
    ).toMatchObject({ status: "recorded", unattributed: [head] });
    expect(() =>
      recordProposalAuthors({
        base,
        environment: {},
        head,
        proposalId: "bad id with spaces",
        repositoryPath: fixture.root,
      })
    ).toThrow("stable proposal id");
  });

  test("an identical record-review retry keeps the stored attempt but reports whether it still counts", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [commit]);
    const recordHead = () =>
      recordProposalAuthors({
        base: run.base,
        environment: ENV_A,
        head: commit,
        proposalId: PROPOSAL,
        repositoryPath: run.author,
      });
    recordHead();
    const attemptId = randomUUID();
    const record = () =>
      recordReviewAttempt({
        attemptId,
        authoring: stubAuthoring(),
        head: commit,
        proposalId: PROPOSAL,
        receipt: reviewReceipt(REVIEWER_B),
        repositoryPath: run.author,
      });
    const first = record();
    expect(first).toMatchObject({
      approvalCandidate: true,
      currentValidity: { reason: null, valid: true },
      status: "recorded",
    });
    expect(record()).toMatchObject({
      approvalCandidate: true,
      currentValidity: { reason: null, valid: true },
      status: "unchanged",
    });
    // The reviewer's own session later attests the commit: it is now an
    // effective author, so the identical retry no longer counts.
    attestCommits({
      agent: "model-beta",
      commits: [commit],
      environment: ENV_B,
      instance: "reviewer-b",
      logicalId: "author-a",
      repositoryPath: run.author,
    });
    recordHead();
    const ledgerBefore = readFileSync(
      reviewLedgerPath(commonDirectory(run.root)),
      "utf8"
    );
    const retry = record();
    expect(retry).toMatchObject({
      approvalCandidate: false,
      attempt: {
        accepted: true,
        attemptId,
        recordedAt: first.attempt.recordedAt,
      },
      currentValidity: { reason: "reviewer-not-independent", valid: false },
      status: "unchanged",
    });
    expect(
      readFileSync(reviewLedgerPath(commonDirectory(run.root)), "utf8")
    ).toBe(ledgerBefore);
  });

  test("record-review stores graded findings, refuses severities that do not add up, and reports the loop", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [commit]);
    recordProposalAuthors({
      base: run.base,
      environment: ENV_A,
      head: commit,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    const graded = reviewReceipt(REVIEWER_B, {
      effort: "high",
      findingsCount: 3,
      requested: { effort: "high", harness: "codex", model: "model-beta" },
      severities: { blocking: 0, nit: 2, shouldFix: 1 },
      verdict: "findings",
    });
    const record = (body: unknown, id = randomUUID()) =>
      recordReviewAttempt({
        attemptId: id,
        authoring: stubAuthoring({ adversarial: true }),
        head: commit,
        proposalId: PROPOSAL,
        receipt: body,
        repositoryPath: run.author,
      });
    for (const [body, error] of [
      [
        { ...graded, severities: { blocking: 0, nit: 1, shouldFix: 1 } },
        "add up to findingsCount",
      ],
      [
        {
          ...reviewReceipt(REVIEWER_B),
          severities: { blocking: 0, nit: 0, shouldFix: 0 },
        },
        "for a findings verdict only",
      ],
      [
        { ...graded, severities: { blocking: 0, nit: 2, shouldFix: 1, x: 0 } },
        "receipt.severities.x",
      ],
      [{ ...graded, severities: { nit: 3 } }, "receipt.severities.blocking"],
    ] as const) {
      expect(() => record(body)).toThrow(error);
    }
    const attemptId = randomUUID();
    const first = record(graded, attemptId);
    expect(first.attempt.severities).toEqual({
      blocking: 0,
      nit: 2,
      shouldFix: 1,
    });
    // The grading is part of the payload: a retry must carry the same one.
    expect(record(graded, attemptId).status).toBe("unchanged");
    const { severities: _graded, ...ungraded } = graded as Record<
      string,
      unknown
    >;
    expect(() => record(ungraded, attemptId)).toThrow("different payload");
    const ledger = readReviewLedger(commonDirectory(run.root));
    expect(ledger.state).toBe("valid");
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(() =>
      validateSchemaDocument("review-ledger", schema, ledger.ledger)
    ).not.toThrow();
    // The schema, like the runtime, grades findings only: a clean attempt
    // carrying severities is refused by both.
    const cleanGraded = structuredClone(ledger.ledger);
    const [stored] = cleanGraded.proposals[PROPOSAL]?.attempts ?? [];
    if (!stored) {
      throw new Error("Expected the graded attempt.");
    }
    Object.assign(stored, {
      findingsCount: 0,
      severities: { blocking: 0, nit: 0, shouldFix: 0 },
      verdict: "clean",
    });
    expect(() =>
      validateSchemaDocument("review-ledger", schema, cleanGraded)
    ).toThrow();
    expect(validateReviewLedger(cleanGraded).reason).toBe("ledger-malformed");
    // A should-fix finding escalates the next review and starts the loop.
    const next = resolveReviewer({
      authoring: stubAuthoring({
        adversarial: true,
        effort: "high",
        escalateOnFindings: "xhigh",
      }),
      head: commit,
      proposalId: PROPOSAL,
      repositoryRoot: run.author,
    });
    expect(next).toMatchObject({
      effort: "xhigh",
      effortSource: "escalation",
      loop: {
        consecutiveEscalatingRounds: 1,
        convergenceCheck: "not-due",
        roundCap: "not-reached",
        roundsSinceEscalation: 0,
      },
    });
  });

  test("a disputed historical finding cannot replace its immutable receipt", () => {
    const run = preparedRun();
    const first = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [first]);
    recordProposalAuthors({
      base: run.base,
      environment: ENV_A,
      head: first,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    const attemptId = randomUUID();
    const original = reviewReceipt(REVIEWER_B, {
      findingsCount: 1,
      severities: { blocking: 0, nit: 0, shouldFix: 1 },
      verdict: "findings",
    });
    const input = {
      attemptId,
      authoring: stubAuthoring({ adversarial: true }),
      head: first,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    };
    recordReviewAttempt({ ...input, receipt: original });
    const second = commitFile(run.author, "b.txt", "b\n");
    attestAsA(run.author, [second]);
    recordProposalAuthors({
      base: run.base,
      environment: ENV_A,
      head: second,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    const path = reviewLedgerPath(commonDirectory(run.root));
    const unchanged = readFileSync(path, "utf8");
    expect(() =>
      recordReviewAttempt({
        ...input,
        receipt: {
          ...original,
          findingsCount: 2,
          severities: { blocking: 0, nit: 0, shouldFix: 2 },
        },
      })
    ).toThrow();
    expect(readFileSync(path, "utf8")).toBe(unchanged);
    expect(
      recordReviewAttempt({ ...input, receipt: original }).currentValidity
    ).toMatchObject({ reason: "stale-head", valid: false });
    expect(readFileSync(path, "utf8")).toBe(unchanged);
  });

  test("a nit-only review does not escalate the next one", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [commit]);
    recordProposalAuthors({
      base: run.base,
      environment: ENV_A,
      head: commit,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    recordReviewAttempt({
      attemptId: randomUUID(),
      authoring: stubAuthoring({ adversarial: true }),
      head: commit,
      proposalId: PROPOSAL,
      receipt: reviewReceipt(REVIEWER_B, {
        effort: "high",
        findingsCount: 1,
        requested: { effort: "high", harness: "codex", model: "model-beta" },
        severities: { blocking: 0, nit: 1, shouldFix: 0 },
        verdict: "findings",
      }),
      repositoryPath: run.author,
    });
    const settings = {
      adversarial: true,
      effort: "high" as const,
      escalateOnFindings: "xhigh" as const,
    };
    expect(
      resolveReviewer({
        authoring: stubAuthoring(settings),
        head: commit,
        proposalId: PROPOSAL,
        repositoryRoot: run.author,
      })
    ).toMatchObject({ effort: "high", effortSource: "configured" });
    // Under escalateOn "any" the same nit escalates.
    expect(
      resolveReviewer({
        authoring: stubAuthoring({
          ...settings,
          reviewLoop: { ...REVIEW_LOOP_DEFAULTS, escalateOn: "any" },
        }),
        head: commit,
        proposalId: PROPOSAL,
        repositoryRoot: run.author,
      })
    ).toMatchObject({ effort: "xhigh", effortSource: "escalation" });
  });

  test("record-review is idempotent on attemptId, refuses a conflicting payload, and keeps requested and verified apart", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [commit]);
    recordProposalAuthors({
      base: run.base,
      environment: ENV_A,
      head: commit,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    const attemptId = randomUUID();
    const receipt = reviewReceipt(REVIEWER_B, {
      effort: "high",
      findingsCount: 2,
      requested: { effort: "high", harness: "codex", model: "model-beta" },
      verdict: "findings",
    });
    const record = (body: unknown, id = attemptId) =>
      recordReviewAttempt({
        attemptId: id,
        authoring: stubAuthoring({ adversarial: true }),
        head: commit,
        proposalId: PROPOSAL,
        receipt: body,
        repositoryPath: run.author,
      });
    const first = record(receipt);
    expect(first).toMatchObject({
      approvalCandidate: false,
      attempt: {
        acceptanceReason: null,
        accepted: true,
        findingsCount: 2,
        requested: { effort: "high", harness: "codex", model: "model-beta" },
        verdict: "findings",
        verified: REVIEWER_B,
      },
      disclosure: { mismatch: false },
      status: "recorded",
    });
    const again = record(receipt);
    expect(again.status).toBe("unchanged");
    expect(again.attempt.recordedAt).toBe(first.attempt.recordedAt);
    expect(() => record({ ...receipt, findingsCount: 3 })).toThrow(
      "different payload"
    );
    // A delegate that reports another identity than the target is disclosed
    // and gated: here it reports the author's own model and harness.
    const mismatch = record(
      reviewReceipt({
        agent: "model-alpha",
        harness: "claude-code",
        instance: "delegate",
        session: "session-delegate",
      }),
      randomUUID()
    );
    expect(mismatch.disclosure).toMatchObject({
      fields: ["harness", "model"],
      mismatch: true,
    });
    expect(mismatch.attempt).toMatchObject({
      acceptanceReason: "reviewer-not-distinct",
      accepted: false,
    });
    const requestMax = record(
      reviewReceipt(REVIEWER_B, { effort: "max", effortSource: "request" }),
      randomUUID()
    );
    expect(requestMax.attempt).toMatchObject({
      effort: "max",
      effortSource: "request",
    });
    expect(() =>
      record(
        reviewReceipt(REVIEWER_B, {
          effort: "max",
          effortSource: "escalation",
        }),
        randomUUID()
      )
    ).toThrow("escalation");
  });

  test("waive-coverage refuses a stale digest, enables dispatch on a partial head, and goes stale when the digest changes", () => {
    const run = preparedRun();
    const one = commitFile(run.author, "one.txt", "1\n");
    const two = commitFile(run.author, "two.txt", "2\n");
    const record = () =>
      recordProposalAuthors({
        base: run.base,
        environment: ENV_A,
        head: two,
        proposalId: PROPOSAL,
        repositoryPath: run.author,
      });
    const recorded = record();
    const resolution = (adversarial: boolean) =>
      reviewerShape(
        resolveReviewer({
          authoring: stubAuthoring({ adversarial }),
          head: two,
          proposalId: PROPOSAL,
          repositoryRoot: run.author,
        })
      );
    for (const adversarial of [false, true]) {
      expect(resolution(adversarial)).toMatchObject({
        proposal: { fullyCovered: false, unattributed: [one, two].sort() },
        reason: "coverage-incomplete",
        status: "unresolved",
      });
    }
    const waive = (authorsDigest: string, unattributed: string[]) =>
      waiveProposalCoverage({
        authorsDigest,
        head: two,
        proposalId: PROPOSAL,
        receipt: {
          approvedBy: "owner",
          gaps: {},
          reason: "Generated files the owner accepts.",
          unattributed,
        },
        repositoryPath: run.author,
      });
    expect(() => waive("0".repeat(64), [one, two])).toThrow(
      "not the head's current digest"
    );
    expect(() => waive(recorded.authorsDigest, [run.base])).toThrow(
      "not outstanding"
    );
    const waived = waive(recorded.authorsDigest, [one, two]);
    expect(waived).toMatchObject({ covers: true, status: "recorded" });
    expect(waive(recorded.authorsDigest, [one, two]).status).toBe("unchanged");
    expect(resolution(false)).toMatchObject({
      proposal: { coverageWaiverId: waived.waiver.waiverId },
      status: "resolved",
    });
    const accepted = recordReviewAttempt({
      attemptId: randomUUID(),
      authoring: stubAuthoring(),
      head: two,
      proposalId: PROPOSAL,
      receipt: reviewReceipt(REVIEWER_B),
      repositoryPath: run.author,
    });
    expect(accepted.attempt).toMatchObject({
      accepted: true,
      coverageWaiverId: waived.waiver.waiverId,
    });
    // An attestation changes the digest: the waiver is stale.
    attestAsA(run.author, [one]);
    const stale = recordReviewAttempt({
      attemptId: randomUUID(),
      authoring: stubAuthoring(),
      head: two,
      proposalId: PROPOSAL,
      receipt: reviewReceipt(REVIEWER_B),
      repositoryPath: run.author,
    });
    expect(stale.attempt).toMatchObject({
      acceptanceReason: "coverage-incomplete",
      accepted: false,
      coverageWaiverId: null,
    });
    const current = record();
    expect(current.unattributed).toEqual([two]);
    const renewed = waive(current.authorsDigest, [two]);
    const after = recordReviewAttempt({
      attemptId: randomUUID(),
      authoring: stubAuthoring(),
      head: two,
      proposalId: PROPOSAL,
      receipt: reviewReceipt(REVIEWER_B),
      repositoryPath: run.author,
    });
    expect(after.attempt).toMatchObject({
      accepted: true,
      coverageWaiverId: renewed.waiver.waiverId,
    });
    const { ledger } = readReviewLedger(commonDirectory(run.root));
    expect(
      Object.keys(ledger.proposals[PROPOSAL]?.attempts[0] ?? {})
    ).not.toContain("waiver");
  });

  test("escalation follows findings across a replacement revision and stays per proposal", () => {
    const run = preparedRun();
    const first = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [first]);
    const recordHead = (head: string, proposalId = PROPOSAL) =>
      recordProposalAuthors({
        base: run.base,
        environment: ENV_A,
        head,
        proposalId,
        repositoryPath: run.author,
      });
    recordHead(first);
    recordHead(first, "other!7");
    const escalating = stubAuthoring({
      effort: "high",
      escalateOnFindings: "xhigh",
    });
    // A rejected attempt with findings still raises the floor.
    const rejected = recordReviewAttempt({
      attemptId: randomUUID(),
      authoring: escalating,
      head: first,
      proposalId: PROPOSAL,
      receipt: reviewReceipt(
        { ...REVIEWER_B, instance: null, session: null },
        {
          effort: "high",
          findingsCount: 1,
          verdict: "findings",
        }
      ),
      repositoryPath: run.author,
    });
    expect(rejected.attempt.accepted).toBe(false);
    const replacement = commitFile(run.author, "fix.txt", "fix\n");
    attestAsA(run.author, [replacement]);
    recordHead(replacement);
    const resolve = (
      authoring: RepositoryAuthoring,
      proposalId: string,
      head: string
    ) =>
      resolveReviewer({
        authoring,
        head,
        proposalId,
        repositoryRoot: run.author,
      });
    expect(resolve(escalating, PROPOSAL, replacement)).toMatchObject({
      effort: "xhigh",
      effortSource: "escalation",
    });
    expect(resolve(escalating, "other!7", first)).toMatchObject({
      effort: "high",
      effortSource: "configured",
    });
    expect(
      resolve(
        stubAuthoring({ effort: "high", escalateOnFindings: null }),
        PROPOSAL,
        replacement
      )
    ).toMatchObject({ effort: "high", effortSource: "configured" });
  });
});

describe("ledger state, locking, resume and finalization", () => {
  test("writes are refused without the loop lock and leave the ledger intact on failure", () => {
    const fixture = repository();
    const common = commonDirectory(fixture.root);
    const lock = { commonGitDirectory: common, operation: "test" };
    expect(() => writeReviewLedger(lock, emptyReviewLedger())).toThrow(
      "holds the loop lock"
    );
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, fakeSha(1), author("alpha"));
    withLoopStateLock(common, "test", () => {
      writeReviewLedger(heldLoopLock(common, "test"), ledger);
    });
    const path = reviewLedgerPath(common);
    const before = readFileSync(path, "utf8");
    withLoopStateLock(common, "test", () => {
      const held = heldLoopLock(common, "test");
      expect(() =>
        writeReviewLedger(held, {
          ...ledger,
          schemaVersion: 2,
        } as unknown as ReviewLedger)
      ).toThrow("invalid review ledger");
      const realRename = fs.renameSync;
      const denied =
        process.platform === "win32" ? spyOn(fs, "renameSync") : null;
      if (denied) {
        denied.mockImplementation((source, target) => {
          if (target === path) {
            throw Object.assign(new Error("injected ledger rename failure"), {
              code: "EACCES",
            });
          }
          realRename(source, target);
        });
      } else {
        chmodSync(dirname(path), 0o500);
      }
      try {
        expect(() => writeReviewLedger(held, emptyReviewLedger())).toThrow(
          "previous ledger is unchanged"
        );
      } finally {
        if (denied) {
          denied.mockRestore();
        } else {
          chmodSync(dirname(path), 0o700);
        }
      }
    });
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(
      readdirSync(dirname(path)).filter((name) => name.endsWith(".tmp"))
    ).toEqual([]);
  });

  test("only a missing ledger is absent; an inspection or read failure is reported and refuses every write", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [commit]);
    const common = commonDirectory(run.root);
    const failing = (code: string) => () => {
      throw Object.assign(new Error(`injected ${code}`), { code });
    };
    expect(readReviewLedger(common, { inspect: failing("ENOENT") }).state).toBe(
      "absent"
    );
    for (const code of ["EACCES", "EIO", "ELOOP"]) {
      const state = readReviewLedger(common, { inspect: failing(code) });
      expect(state).toMatchObject({
        reason: "ledger-malformed",
        state: "malformed",
      });
      expect(state.errors.join(" ")).toContain(
        `could not be inspected (${code})`
      );
    }
    // Windows chmod cannot deny reads. Inject EACCES at this ledger only.
    const path = reviewLedgerPath(common);
    const before = readFileSync(path, "utf8");
    const realRead = fs.readFileSync;
    const denied =
      process.platform === "win32" ? spyOn(fs, "readFileSync") : null;
    if (denied) {
      denied.mockImplementation(((
        file: fs.PathOrFileDescriptor,
        options?: Parameters<typeof fs.readFileSync>[1]
      ) => {
        if (file === path) {
          throw Object.assign(new Error("injected ledger read failure"), {
            code: "EACCES",
          });
        }
        return realRead(file, options);
      }) as typeof fs.readFileSync);
    } else {
      chmodSync(path, 0o000);
    }
    try {
      expect(readReviewLedger(common).errors.join(" ")).toContain(
        "could not be read"
      );
      expect(() =>
        recordProposalAuthors({
          base: run.base,
          environment: ENV_A,
          head: commit,
          proposalId: PROPOSAL,
          repositoryPath: run.author,
        })
      ).toThrow("could not be read");
    } finally {
      if (denied) {
        denied.mockRestore();
      } else {
        chmodSync(path, 0o600);
      }
    }
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(readReviewLedger(common).ledger.attestations[commit]).toHaveLength(
      1
    );
  });

  test("a malformed or cyclic ledger is reported, never repaired, and blocks acceptance", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [commit]);
    recordProposalAuthors({
      base: run.base,
      environment: ENV_A,
      head: commit,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    const common = commonDirectory(run.root);
    const path = reviewLedgerPath(common);
    const valid = readFileSync(path, "utf8");
    const parsed = JSON.parse(valid) as ReviewLedger;
    const record = (sources: string[]) => ({
      inheritedGaps: { uncoveredEdits: [], unresolvedSources: [] },
      ownGaps: { uncoveredEdit: false, unresolvedSources: [] },
      recordedAt: STAMP,
      sources,
      verification: "verified",
    });
    for (const [contents, reason] of [
      ["{ not json", "ledger-malformed"],
      [JSON.stringify({ ...parsed, extra: true }), "ledger-malformed"],
      [
        JSON.stringify({
          ...parsed,
          replays: {
            [fakeSha(1)]: record([fakeSha(2)]),
            [fakeSha(2)]: record([fakeSha(1)]),
          },
        }),
        "ledger-cycle",
      ],
    ] as const) {
      writeFileSync(path, contents);
      expect(readReviewLedger(common)).toMatchObject({
        reason,
        state: "malformed",
      });
      expect(() => attestAsA(run.author, [commit])).toThrow("malformed");
      expect(
        resolveReviewer({
          authoring: stubAuthoring(),
          head: commit,
          proposalId: PROPOSAL,
          repositoryRoot: run.author,
        })
      ).toMatchObject({ reason, status: "unresolved" });
      expect(readFileSync(path, "utf8")).toBe(contents);
    }
    writeFileSync(path, valid);
  });

  test("resume loads the ledger under the held lock and voids attempts on a stale head or a changed digest; finalization lists attempts", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [commit]);
    const recordHead = (head: string, proposalId: string) =>
      recordProposalAuthors({
        base: run.base,
        environment: ENV_A,
        head,
        proposalId,
        repositoryPath: run.author,
      });
    recordHead(commit, "digest!1");
    recordHead(commit, "stale!2");
    const review = (proposalId: string, overrides = {}) =>
      recordReviewAttempt({
        attemptId: randomUUID(),
        authoring: stubAuthoring({ escalateOnFindings: "xhigh" }),
        head: commit,
        proposalId,
        receipt: reviewReceipt(REVIEWER_B, overrides),
        repositoryPath: run.author,
      }).attempt;
    const digestAttempt = review("digest!1");
    const staleAttempt = review("stale!2", {
      findingsCount: 1,
      verdict: "findings",
    });
    expect([digestAttempt.accepted, staleAttempt.accepted]).toEqual([
      true,
      true,
    ]);
    const finalized = finalizeLoop(
      run.root,
      run.runId,
      "controller",
      "Pause for the owner",
      { awaitingUser: ["Merge both proposals?"] }
    );
    expect(finalized.receipt.reviewAttempts?.proposals).toEqual([
      {
        attempts: [
          expect.objectContaining({
            accepted: true,
            attemptId: digestAttempt.attemptId,
            verdict: "clean",
          }),
        ],
        proposalId: "digest!1",
      },
      {
        attempts: [
          expect.objectContaining({
            attemptId: staleAttempt.attemptId,
            findingsCount: 1,
            verdict: "findings",
          }),
        ],
        proposalId: "stale!2",
      },
    ]);
    // A co-author's late attestation changes the digest of both heads; a
    // new head on the second proposal makes its attempt stale.
    attestCommits({
      agent: "model-epsilon",
      commits: [commit],
      environment: { CLAUDE_CODE_SESSION_ID: "session-e" },
      logicalId: "author-a",
      repositoryPath: run.author,
    });
    const next = commitFile(run.author, "b.txt", "b\n");
    attestAsA(run.author, [next]);
    recordHead(next, "stale!2");
    const common = commonDirectory(run.root);
    let loaded: ReviewLedgerResumeState | null = null;
    let lockHeld = false;
    startLoop(run.root, "controller-2", "resume", undefined, {
      onReviewLedger: (resumed) => {
        lockHeld = existsSync(loopLockPath(common));
        loaded = resumed;
      },
    });
    expect(lockHeld).toBe(true);
    const state = loaded as unknown as ReviewLedgerResumeState;
    expect(state.state).toBe("valid");
    const byId = Object.fromEntries(
      state.proposals.map((proposal) => [proposal.proposalId, proposal])
    );
    expect(byId["digest!1"]).toMatchObject({
      attempts: [
        { revalidated: false, revalidationReason: "authors-digest-changed" },
      ],
      findingsRecorded: false,
      reviewedAttemptId: null,
    });
    expect(byId["stale!2"]).toMatchObject({
      attempts: [{ revalidated: false, revalidationReason: "stale-head" }],
      findingsRecorded: true,
      latestHead: next,
    });
    expect(() =>
      loadReviewLedgerForResume(
        { commonGitDirectory: common, operation: "x" },
        run.root
      )
    ).toThrow("holds the loop lock");
  });

  test("resume revalidates under the run's request so a run has one gate, and persists nothing", () => {
    const run = preparedRun();
    const head = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [head]);
    recordProposalAuthors({
      base: run.base,
      environment: ENV_A,
      head,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    // Accepted while nothing was saved: a separate session of the author's
    // own model passes executor independence alone.
    const accepted = recordReviewAttempt({
      attemptId: randomUUID(),
      head,
      proposalId: PROPOSAL,
      receipt: reviewReceipt({
        agent: "model-alpha",
        harness: "claude-code",
        instance: "reviewer-z",
        session: "session-z",
      }),
      repositoryPath: run.author,
    });
    expect(accepted.attempt.accepted).toBe(true);
    // Each resume follows a relinquished controller, as a real resume does.
    const resume = (from: string, to: string, request?: AuthoringSidecar) => {
      finalizeLoop(run.root, run.runId, from, "Pause for the owner", {
        awaitingUser: ["Merge the proposal?"],
      });
      let loaded: ReviewLedgerResumeState | null = null;
      startLoop(run.root, to, "resume", undefined, {
        onReviewLedger: (state) => {
          loaded = state;
        },
        ...(request === undefined ? {} : { request }),
      });
      return (loaded as unknown as ReviewLedgerResumeState).proposals[0];
    };
    // A run whose request requires adversarial review cannot count it.
    expect(
      resume("controller", "controller-2", {
        harnesses: {},
        roles: { review: { adversarial: true, harness: "running" } },
        schemaVersion: 1,
      })
    ).toMatchObject({
      attempts: [
        {
          attemptId: accepted.attempt.attemptId,
          revalidated: false,
          revalidationReason: "reviewer-not-distinct",
        },
      ],
      reviewedAttemptId: null,
    });
    // Without a request the saved settings judge it again; nothing was
    // persisted by the request.
    expect(resume("controller-2", "controller-3")).toMatchObject({
      attempts: [{ revalidated: true, revalidationReason: null }],
      reviewedAttemptId: accepted.attempt.attemptId,
    });
    expect(existsSync(join(run.root, ".simple-changes-authoring.json"))).toBe(
      false
    );
  });

  test("an older copy's state files are untouched by the ledger's presence", () => {
    const run = preparedRun();
    const claimedPath = join(run.fixture.base, "claimed");
    git(run.root, ["worktree", "add", "-b", "claimed-branch", claimedPath]);
    claimWorktree(run.root, "claimer", claimedPath, "test-adapter");
    const common = commonDirectory(run.root);
    const leaseBytes = readFileSync(loopLeasePath(common), "utf8");
    const coordinationBytes = readFileSync(
      worktreeCoordinationPath(common),
      "utf8"
    );
    const stateEntries = readdirSync(join(common, "simple-changes")).sort();
    const commit = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [commit]);
    recordProposalAuthors({
      base: run.base,
      environment: ENV_A,
      head: commit,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    recordReviewAttempt({
      attemptId: randomUUID(),
      authoring: stubAuthoring(),
      head: commit,
      proposalId: PROPOSAL,
      receipt: reviewReceipt(REVIEWER_B),
      repositoryPath: run.author,
    });
    expect(readFileSync(loopLeasePath(common), "utf8")).toBe(leaseBytes);
    expect(readFileSync(worktreeCoordinationPath(common), "utf8")).toBe(
      coordinationBytes
    );
    // The ledger and, since record-authors also records the proposal's
    // source branch, its own new file; nothing an older copy reads.
    expect(readdirSync(join(common, "simple-changes")).sort()).toEqual(
      [...stateEntries, "proposal-sources.json", "review-ledger.json"].sort()
    );
    expect(() =>
      validateSchema("loop-lease", JSON.parse(leaseBytes))
    ).not.toThrow();
    expect(() =>
      validateSchema("worktree-coordination", JSON.parse(coordinationBytes))
    ).not.toThrow();
  });
});

describe("schema parity and the command line", () => {
  test("the packaged schema and the hand-written validator agree", () => {
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as Record<
      string,
      unknown
    >;
    const ledger = emptyReviewLedger();
    const [A, S] = [fakeSha(1), fakeSha(2)];
    attestInMemory(ledger, A, author("alpha"));
    replayInMemory(ledger, S, [A], "inconclusive");
    addHead(ledger, S, [S]);
    const waiver = waiverFor(ledger, S, {
      gaps: { [S]: { uncoveredEdits: [S], unresolvedSources: [] } },
      unattributed: [],
    });
    ledger.proposals[PROPOSAL]?.attempts.push({
      acceptanceReason: null,
      accepted: true,
      attemptId: randomUUID(),
      authorsDigest: waiver.authorsDigest,
      coverageWaiverId: waiver.waiverId,
      effort: "xhigh",
      effortSource: "escalation",
      findingsCount: 2,
      headRevision: S,
      recordedAt: STAMP,
      requested: { effort: "xhigh", harness: "codex", model: "model-beta" },
      verdict: "findings",
      verified: REVIEWER_B,
    });
    const both = (value: unknown) => {
      let schemaValid = true;
      try {
        validateSchemaDocument("review-ledger", schema, value);
      } catch {
        schemaValid = false;
      }
      return [schemaValid, validateReviewLedger(value).reason === null];
    };
    expect(both(ledger)).toEqual([true, true]);
    // Lengths count code points in both validators: astral characters at
    // each limit pass, one more fails.
    const astral = (count: number): string => "\u{1D538}".repeat(count);
    const withLogicalId = (logicalId: string) => ({
      ...ledger,
      attestations: { [A]: [{ ...author("alpha"), logicalId }] },
    });
    const withWaiverText = (approvedBy: string, reason: string) => ({
      ...ledger,
      proposals: {
        [PROPOSAL]: {
          ...ledger.proposals[PROPOSAL],
          heads: {
            [S]: {
              ...ledger.proposals[PROPOSAL]?.heads[S],
              waivers: [{ ...waiver, approvedBy, reason }],
            },
          },
        },
      },
    });
    expect(both(withLogicalId(astral(128)))).toEqual([true, true]);
    expect(both(withLogicalId(astral(129)))).toEqual([false, false]);
    expect(both(withWaiverText(astral(128), astral(1000)))).toEqual([
      true,
      true,
    ]);
    expect(both(withWaiverText(astral(129), "reason"))).toEqual([false, false]);
    expect(both(withWaiverText("owner", astral(1001)))).toEqual([false, false]);
    const attempt = ledger.proposals[PROPOSAL]?.attempts[0];
    const variants: unknown[] = [
      { ...ledger, extra: 1 },
      { ...ledger, schemaVersion: 2 },
      { ...ledger, attestations: { [A]: [] } },
      {
        ...ledger,
        attestations: { [A]: [{ ...author("alpha"), agent: "" }] },
      },
      { ...ledger, attestations: { bad: ledger.attestations[A] } },
      {
        ...ledger,
        attestations: { ["AB".padStart(40, "0")]: ledger.attestations[A] },
      },
      { ...ledger, replays: { bad: ledger.replays[S] } },
      {
        ...ledger,
        proposals: { "bad id": ledger.proposals[PROPOSAL] },
      },
      {
        ...ledger,
        proposals: {
          [PROPOSAL]: {
            ...ledger.proposals[PROPOSAL],
            heads: { bad: ledger.proposals[PROPOSAL]?.heads[S] },
          },
        },
      },
      {
        ...ledger,
        proposals: {
          [PROPOSAL]: {
            ...ledger.proposals[PROPOSAL],
            heads: {
              [S]: {
                ...ledger.proposals[PROPOSAL]?.heads[S],
                gaps: {
                  bad: { uncoveredEdits: [S], unresolvedSources: [] },
                },
              },
            },
          },
        },
      },
      {
        ...ledger,
        replays: {
          [S]: { ...ledger.replays[S], verification: "verified" },
        },
      },
      ...[
        { verdict: "clean" },
        { accepted: false },
        { effort: "max" },
        { acceptanceReason: "Not A Code", accepted: false },
        { findingsCount: -1 },
      ].map((change) => ({
        ...ledger,
        proposals: {
          [PROPOSAL]: {
            ...ledger.proposals[PROPOSAL],
            attempts: [{ ...attempt, ...change }],
          },
        },
      })),
    ];
    for (const [index, variant] of variants.entries()) {
      expect({ index, verdicts: both(variant) }).toEqual({
        index,
        verdicts: [false, false],
      });
    }
  });

  test("the commands write the ledger end to end, and prepare-agent lists author attest after every commit", () => {
    const fixture = repository();
    const config = mkdtempSync(join(tmpdir(), "simple-changes-ledger-config-"));
    const environment = {
      ...process.env,
      AGENT_ID: "unit-author",
      CLAUDE_CODE_SESSION_ID: "session-cli",
      SIMPLE_CHANGES_CONFIG_DIR: config,
      SIMPLE_CHANGES_HARNESS_ROOTS: config,
      SIMPLE_CHANGES_SKILL_ROOTS: "",
    };
    const cli = (args: string[]) => {
      const result = spawnSync([process.execPath, cliPath, ...args], {
        cwd: fixture.root,
        env: environment,
        stderr: "pipe",
        stdout: "pipe",
      });
      return {
        exitCode: result.exitCode,
        stderr: decoder.decode(result.stderr),
        stdout: decoder.decode(result.stdout),
      };
    };
    const base = git(fixture.root, ["rev-parse", "HEAD"]);
    const lease = startLoop(fixture.root, "controller", "integrate");
    const prepared = cli([
      "prepare-agent",
      "--run-id",
      lease.runId,
      "--agent-id",
      "unit-author",
      "--purpose",
      "unit",
      "--json",
      "--repo",
      fixture.root,
    ]);
    expect(prepared.exitCode).toBe(0);
    const preparation = JSON.parse(prepared.stdout) as {
      afterEveryCommit: string;
      commitAndAttest: string;
      path: string;
    };
    expect(preparation.afterEveryCommit).toBe(
      `simple-changes author attest --commit <sha> --agent-id unit-author --repo ${fixtureWord(preparation.path)} --json`
    );
    expect(preparation.commitAndAttest).toBe(
      `simple-changes author commit --agent-id unit-author --repo ${fixtureWord(preparation.path)} --agent <reported-model-id> -- <message>`
    );
    const commit = commitFile(preparation.path, "a.txt", "a\n");
    const refused = cli([
      "author",
      "attest",
      "--commit",
      commit,
      "--session",
      "another-session",
      "--json",
      "--repo",
      preparation.path,
    ]);
    expect(refused.exitCode).toBe(5);
    expect(refused.stderr).toContain("disagrees with the executing session");
    const attested = cli([
      "author",
      "attest",
      "--commit",
      commit,
      "--agent",
      "model-alpha",
      "--instance",
      "instance-cli",
      "--json",
      "--repo",
      preparation.path,
    ]);
    expect(attested.exitCode).toBe(0);
    expect(JSON.parse(attested.stdout)).toMatchObject({
      attestations: [{ commit, status: "recorded" }],
      identity: {
        agent: "model-alpha",
        harness: "claude-code",
        instance: "instance-cli",
        logicalId: "unit-author",
        session: "session-cli",
      },
    });
    const recorded = cli([
      "proposal",
      "record-authors",
      "--proposal",
      PROPOSAL,
      "--base",
      base,
      "--head",
      commit,
      "--json",
      "--repo",
      preparation.path,
    ]);
    expect(recorded.exitCode).toBe(0);
    expect(JSON.parse(recorded.stdout)).toMatchObject({
      fullyCovered: true,
      status: "recorded",
    });
    const receiptPath = join(config, "attempt.json");
    writeFileSync(receiptPath, JSON.stringify(reviewReceipt(REVIEWER_B)));
    const reviewed = cli([
      "proposal",
      "record-review",
      "--proposal",
      PROPOSAL,
      "--head",
      commit,
      "--attempt-id",
      randomUUID(),
      "--receipt",
      receiptPath,
      "--repo",
      preparation.path,
    ]);
    expect(reviewed.exitCode).toBe(0);
    expect(reviewed.stdout).toContain("verdict clean, accepted");
    // The request layer on the command line: a same-model reviewer is
    // rejected under a run-only adversarial answer, nothing is saved, and
    // the flag belongs to record-review alone.
    const sameModelPath = join(config, "same-model.json");
    writeFileSync(
      sameModelPath,
      JSON.stringify(
        reviewReceipt({
          agent: "model-alpha",
          harness: "claude-code",
          instance: "reviewer-z",
          session: "session-z",
        })
      )
    );
    const requestPath = join(config, "request.json");
    writeFileSync(
      requestPath,
      JSON.stringify({
        harnesses: {},
        roles: { review: { adversarial: true, harness: "running" } },
        schemaVersion: 1,
      })
    );
    const tightened = cli([
      "proposal",
      "record-review",
      "--proposal",
      PROPOSAL,
      "--head",
      commit,
      "--attempt-id",
      randomUUID(),
      "--receipt",
      sameModelPath,
      "--authoring-request",
      `@${requestPath}`,
      "--json",
      "--repo",
      preparation.path,
    ]);
    expect(tightened.exitCode).toBe(0);
    expect(JSON.parse(tightened.stdout)).toMatchObject({
      attempt: { acceptanceReason: "reviewer-not-distinct", accepted: false },
    });
    expect(
      existsSync(join(fixture.root, ".simple-changes-authoring.json"))
    ).toBe(false);
    const invalidRequest = cli([
      "proposal",
      "record-review",
      "--proposal",
      PROPOSAL,
      "--head",
      commit,
      "--attempt-id",
      randomUUID(),
      "--receipt",
      sameModelPath,
      "--authoring-request",
      '{"schemaVersion":1}',
      "--repo",
      preparation.path,
    ]);
    expect(invalidRequest.exitCode).toBe(2);
    expect(invalidRequest.stderr).toContain("--authoring-request is invalid");
    const wrongCommand = cli([
      "proposal",
      "record-authors",
      "--proposal",
      PROPOSAL,
      "--base",
      base,
      "--head",
      commit,
      "--authoring-request",
      `@${requestPath}`,
      "--repo",
      preparation.path,
    ]);
    expect(wrongCommand.exitCode).toBe(2);
    expect(wrongCommand.stderr).toContain(
      "--authoring-request applies to proposal record-review and record-decision only"
    );
    const wrongMode = cli([
      "loop",
      "start",
      "--mode",
      "integrate",
      "--agent-id",
      "controller",
      "--authoring-request",
      `@${requestPath}`,
      "--repo",
      fixture.root,
    ]);
    expect(wrongMode.exitCode).toBe(2);
    expect(wrongMode.stderr).toContain(
      "--authoring-request applies to loop start --mode resume only"
    );
    // The audit refuses the flag too, before it looks for its file.
    const audit = cli(["proposal", "audit", "--authoring-request", "{}"]);
    expect(audit.exitCode).toBe(2);
    expect(audit.stderr).toContain(
      "--authoring-request applies to proposal record-review and record-decision only"
    );
    // An invalid request is refused before other inputs are read: the
    // missing inventory file never gets a chance to fail first.
    const competing = cli([
      "loop",
      "start",
      "--mode",
      "resume",
      "--agent-id",
      "controller",
      "--authoring-request",
      '{"schemaVersion":1}',
      "--opening-remote-inventory",
      join(config, "missing-inventory.json"),
      "--repo",
      fixture.root,
    ]);
    expect(competing.exitCode).toBe(2);
    expect(competing.stderr).toContain("--authoring-request is invalid");
    // Before dispatch, the request's own reviewer is resolved against the
    // head's recorded authors and its provenance is reported as `request`.
    const targeted = cli([
      "initialize",
      "--mode",
      "queue",
      "--agent-id",
      "unit-author",
      "--proposal",
      PROPOSAL,
      "--head",
      commit,
      "--authoring-request",
      JSON.stringify({
        harnesses: {},
        roles: {
          review: {
            adversarial: true,
            harness: "claude-code",
            model: "model-beta",
          },
        },
        schemaVersion: 1,
      }),
      "--json",
      "--repo",
      preparation.path,
    ]);
    expect(targeted.stderr).toBe("");
    expect(targeted.exitCode).toBe(0);
    expect(JSON.parse(targeted.stdout)).toMatchObject({
      authoring: {
        source: { review: { adversarial: "request", harness: "request" } },
      },
      reviewer: {
        adversarial: true,
        harness: "claude-code",
        mode: "verified",
        model: "model-beta",
        reason: null,
        status: "resolved",
      },
    });
    const usage = cli(["proposal"]);
    expect(usage.stderr).toContain(
      "proposal requires audit, draft-status, preflight-publish, record-authors, record-decision, record-review, or waive-coverage"
    );
  });
});

describe("identity completion", () => {
  const C = fakeSha(21);
  const S = fakeSha(22);
  // The issue's shapes: an owner's first attestation without model or
  // instance, its truthful repeat, and a codex reviewer whose session id was
  // not exposed.
  const partial = (overrides: Partial<Attestation> = {}): Attestation => ({
    agent: null,
    harness: "codex",
    instance: null,
    logicalId: "owner",
    recordedAt: STAMP,
    session: "thread-owner",
    ...overrides,
  });
  const complete = (overrides: Partial<Attestation> = {}): Attestation =>
    partial({ agent: "GPT-6", instance: "domain_db_preview", ...overrides });
  const identityOf = ({ recordedAt: _, ...identity }: Attestation) => identity;
  const completion = (
    completer: Attestation,
    completes: Attestation[]
  ): IdentityCompletion => ({
    ...identityOf(completer),
    completes: completes.map(identityOf),
    logicalId: completer.logicalId as string,
    recordedAt: STAMP,
  });
  const REVIEWER: RuntimeIdentity = {
    agent: "gpt-6-astra",
    harness: "codex",
    instance: "domain_spec_review",
    session: null,
  };
  const ledgerWith = (
    attestations: Attestation[],
    completions: IdentityCompletion[] = [],
    commit = C
  ): ReviewLedger => {
    const ledger = emptyReviewLedger();
    for (const attestation of attestations) {
      attestInMemory(ledger, commit, attestation);
    }
    if (completions.length > 0) {
      ledger.completions = { [commit]: completions };
    }
    expect(validateReviewLedger(ledger).reason).toBeNull();
    addHead(ledger, C, [C]);
    return ledger;
  };
  const outcome = (
    ledger: ReviewLedger,
    reviewer: RuntimeIdentity = REVIEWER,
    adversarial = true
  ) => decide(ledger, C, reviewer, { adversarial }).acceptanceReason;

  test("without a completion the incomplete record stays an author, and a replacement agent's plain attestation never completes it", () => {
    const ledger = ledgerWith([partial(), complete()]);
    expect(resolveEffectiveAuthors(ledger, C).authors).toHaveLength(2);
    expect(outcome(ledger)).toBe("independence-unproven");
    expect(outcome(ledger, REVIEWER, false)).toBe("independence-unproven");
  });

  test("a standing completion counts the completer in place of the records it names and keeps them in the raw ledger", () => {
    const before = ledgerWith([partial(), complete()]);
    const ledger = ledgerWith(
      [partial(), complete()],
      [completion(complete(), [partial()])]
    );
    expect(resolveEffectiveAuthors(ledger, C).authors).toEqual([complete()]);
    expect(ledger.attestations[C]).toEqual([partial(), complete()]);
    // Post-return: a distinct instance with no exposed session is
    // independent of the completed identity, and its model is distinct.
    expect(outcome(ledger)).toBeNull();
    expect(outcome(ledger, REVIEWER, false)).toBeNull();
    // The digest moves with the effective authors.
    expect(headCoverage(ledger, [C]).authorsDigest).not.toBe(
      headCoverage(before, [C]).authorsDigest
    );
  });

  test("every same-executor veto, an unknown reviewer, the same model, and a second author's model still reject", () => {
    const ledger = ledgerWith(
      [partial(), complete()],
      [completion(complete(), [partial()])]
    );
    expect(
      outcome(ledger, { ...REVIEWER, instance: "domain_db_preview" })
    ).toBe("reviewer-not-independent");
    // The owner's session vetoes a reviewer whose instance is unknown.
    expect(
      outcome(ledger, { ...REVIEWER, instance: null, session: "thread-owner" })
    ).toBe("reviewer-not-independent");
    expect(outcome(ledger, { ...REVIEWER, instance: null })).toBe(
      "independence-unproven"
    );
    // A reviewer sharing the completed record's session keeps that veto even
    // with an instance of its own, under either setting.
    for (const adversarial of [true, false]) {
      expect(
        outcome(
          ledger,
          {
            ...REVIEWER,
            instance: "subagent-instance",
            session: "thread-owner",
          },
          adversarial
        )
      ).toBe("reviewer-not-independent");
    }
    expect(outcome(ledger, { ...REVIEWER, agent: "GPT-6" })).toBe(
      "reviewer-not-distinct"
    );
    const coAuthored = ledgerWith(
      [
        partial(),
        complete(),
        author("second", {
          agent: "gpt-6-astra",
          harness: "codex",
          instance: "second-instance",
          session: "thread-second",
        }),
      ],
      [completion(complete(), [partial()])]
    );
    expect(resolveEffectiveAuthors(coAuthored, C).authors).toHaveLength(2);
    expect(outcome(coAuthored)).toBe("reviewer-not-distinct");
  });

  test("a completion stops standing once another instance or model appears under its session and agent id", () => {
    for (const conflict of [
      complete({ instance: "another-instance" }),
      complete({ agent: "GPT-6.1" }),
    ]) {
      const ledger = ledgerWith(
        [partial(), complete(), conflict],
        [completion(complete(), [partial()])]
      );
      expect(resolveEffectiveAuthors(ledger, C).authors).toHaveLength(3);
      expect(outcome(ledger)).toBe("independence-unproven");
    }
  });

  test("a completion stops standing when two other records under its anchor disagree, even though each agrees with a completer that reports little", () => {
    const named = complete({ agent: "GPT-6.1 Sol", instance: null });
    const cases: [Attestation, Attestation][] = [
      [
        complete({ agent: "gpt-6-sol", instance: "instance-a" }),
        complete({ agent: "gpt-6-astra", instance: "instance-b" }),
      ],
      // Two names without IDs that differ are two reported models too.
      [
        complete({ agent: "Model A", instance: null }),
        complete({ agent: "Model B", instance: null }),
      ],
    ];
    const crossHarness: RuntimeIdentity = {
      agent: "claude-opus-5-5",
      harness: "claude-code",
      instance: "reviewer-i",
      session: "reviewer-s",
    };
    for (const [left, right] of cases) {
      const ledger = ledgerWith(
        [partial(), named, left, right],
        [completion(named, [partial()])]
      );
      expect(resolveEffectiveAuthors(ledger, C).authors).toHaveLength(4);
      expect(outcome(ledger, crossHarness)).toBe("author-identity-missing");
    }
    // A display name beside the ID it is completed with never disagrees.
    const display = partial({ agent: "GPT-6 high" });
    const byId = complete({ agent: "gpt-6" });
    const recovered = ledgerWith(
      [display, byId],
      [completion(byId, [display])]
    );
    expect(resolveEffectiveAuthors(recovered, C).authors).toEqual([byId]);
  });

  test("a completion an earlier runtime wrote with a display name keeps the ledger readable, and the name still fails closed in one harness", () => {
    const named = complete({ agent: "GPT-6.1 Sol" });
    const ledger = ledgerWith(
      [partial(), named],
      [completion(named, [partial()])]
    );
    expect(resolveEffectiveAuthors(ledger, C).authors).toEqual([named]);
    expect(outcome(ledger)).toBe("author-identity-missing");
  });

  test("the validator refuses a completion across sessions, harnesses, agent ids, commits, conflicting or sentinel identities, or one that adds nothing", () => {
    const refused = (
      attestations: Attestation[],
      completer: Attestation,
      completes: Attestation[]
    ) => {
      const ledger = emptyReviewLedger();
      for (const attestation of attestations) {
        attestInMemory(ledger, C, attestation);
      }
      ledger.completions = { [C]: [completion(completer, completes)] };
      return validateReviewLedger(ledger).reason;
    };
    const cases: [Attestation, Attestation][] = [
      [partial({ session: "thread-other" }), complete()],
      [partial({ session: null }), complete({ session: null })],
      [partial({ harness: "claude-code" }), complete()],
      [partial({ harness: null }), complete({ harness: null })],
      [partial({ logicalId: "someone-else" }), complete()],
      [partial({ logicalId: null }), complete({ logicalId: null })],
      [partial({ instance: "instance-x" }), complete()],
      [partial({ agent: "GPT-5" }), complete()],
      // The sentinel is a plan, never the reported model a completion adds.
      [
        partial({ instance: "domain_db_preview" }),
        complete({ agent: MOST_CAPABLE }),
      ],
      [complete(), complete()],
    ];
    for (const [earlier, completer] of cases) {
      expect(refused([earlier, completer], completer, [earlier])).toBe(
        "ledger-malformed"
      );
    }
    // The completer and each completed identity must be attested here.
    expect(refused([partial()], complete(), [partial()])).toBe(
      "ledger-malformed"
    );
    expect(refused([complete()], complete(), [partial()])).toBe(
      "ledger-malformed"
    );
    // Two partial records are never merged into an identity nobody reported.
    const modelOnly = partial({ agent: "GPT-6" });
    const instanceOnly = partial({ instance: "domain_db_preview" });
    expect(refused([modelOnly, instanceOnly], instanceOnly, [modelOnly])).toBe(
      "ledger-malformed"
    );
    const unmerged = ledgerWith([modelOnly, instanceOnly]);
    expect(resolveEffectiveAuthors(unmerged, C).authors).toHaveLength(2);
    expect(outcome(unmerged)).toBe("independence-unproven");
  });

  test("a completion on one commit never reaches its replay source, nor a source's author the destination", () => {
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, S, partial());
    attestInMemory(ledger, C, partial());
    attestInMemory(ledger, C, complete());
    replayInMemory(ledger, C, [S], "verified");
    ledger.completions = {
      [C]: [completion(complete(), [partial()])],
    };
    expect(validateReviewLedger(ledger).reason).toBeNull();
    addHead(ledger, C, [C]);
    // The source's own incomplete record still reaches the destination.
    expect(resolveEffectiveAuthors(ledger, C).authors).toEqual([
      complete(),
      partial(),
    ]);
    expect(outcome(ledger)).toBe("independence-unproven");
    // A completion naming a source's record from the destination is refused.
    const crossed = emptyReviewLedger();
    attestInMemory(crossed, S, partial());
    attestInMemory(crossed, C, complete());
    crossed.completions = { [C]: [completion(complete(), [partial()])] };
    expect(validateReviewLedger(crossed).reason).toBe("ledger-malformed");
  });

  test("a completed record's veto still reaches a head two replay links away", () => {
    const D = fakeSha(23);
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, S, partial());
    attestInMemory(ledger, S, complete());
    ledger.completions = { [S]: [completion(complete(), [partial()])] };
    replayInMemory(ledger, C, [S], "verified");
    replayInMemory(ledger, D, [C], "verified");
    addHead(ledger, D, [D]);
    const reason = (reviewer: RuntimeIdentity, adversarial: boolean) =>
      decide(ledger, D, reviewer, { adversarial }).acceptanceReason;
    for (const adversarial of [true, false]) {
      expect(reason(REVIEWER, adversarial)).toBeNull();
      expect(
        reason(
          { ...REVIEWER, instance: "sub", session: "thread-owner" },
          adversarial
        )
      ).toBe("reviewer-not-independent");
    }
  });

  test("the packaged schema accepts a completion and refuses an unknown key in one", () => {
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as Record<
      string,
      unknown
    >;
    const ledger = ledgerWith(
      [partial(), complete()],
      [completion(complete(), [partial()])]
    );
    expect(() =>
      validateSchemaDocument("review-ledger", schema, ledger)
    ).not.toThrow();
    const extra = structuredClone(ledger);
    Object.assign(extra.completions?.[C]?.[0] ?? {}, { reason: "late" });
    expect(() =>
      validateSchemaDocument("review-ledger", schema, extra)
    ).toThrow();
    expect(validateReviewLedger(extra).reason).toBe("ledger-malformed");
    // A ledger without completions keeps the shape older copies read.
    expect(Object.keys(emptyReviewLedger())).not.toContain("completions");
  });

  test("the owner's completion recovers verified preflight and post-return acceptance, and records nothing when refused", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    const owner = {
      commits: [commit],
      environment: { CODEX_THREAD_ID: "thread-owner" },
      logicalId: "author-a",
      repositoryPath: run.author,
    };
    attestCommits(owner);
    attestCommits({ ...owner, agent: "GPT-6", instance: "domain_db_preview" });
    recordProposalAuthors({
      base: run.base,
      environment: ENV_A,
      head: commit,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    const authoring = stubAuthoring({
      adversarial: true,
      harness: "codex",
      model: "gpt-6-astra",
    });
    const preflight = () =>
      resolveReviewer({
        authoring,
        head: commit,
        proposalId: PROPOSAL,
        repositoryRoot: run.author,
      });
    const review = () =>
      recordReviewAttempt({
        attemptId: randomUUID(),
        authoring,
        head: commit,
        proposalId: PROPOSAL,
        receipt: reviewReceipt(REVIEWER, {
          requested: {
            effort: "xhigh",
            harness: "codex",
            model: "gpt-6-astra",
          },
        }),
        repositoryPath: run.author,
      }).attempt;
    expect(preflight()).toMatchObject({
      reason: "author-identity-missing",
      status: "unresolved",
    });
    expect(review()).toMatchObject({
      acceptanceReason: "independence-unproven",
      accepted: false,
    });
    const path = reviewLedgerPath(commonDirectory(run.root));
    const unchanged = readFileSync(path, "utf8");
    // Refusals record nothing: a replay, another session, no session.
    expect(() =>
      attestCommits({ ...owner, completeIdentity: true, replays: [run.base] })
    ).toThrow("never applies to a replay");
    expect(() =>
      attestCommits({
        ...owner,
        agent: "GPT-6",
        completeIdentity: true,
        environment: { CODEX_THREAD_ID: "thread-other" },
        instance: "domain_db_preview",
      })
    ).toThrow("identity-completion-unmatched");
    expect(() =>
      attestCommits({
        ...owner,
        agent: "GPT-6",
        completeIdentity: true,
        environment: {},
        instance: "domain_db_preview",
      })
    ).toThrow("identity-completion-unanchored");
    expect(readFileSync(path, "utf8")).toBe(unchanged);
    // A second commit with nothing to complete refuses the whole command.
    const second = commitFile(run.author, "b.txt", "b\n");
    attestCommits({
      ...owner,
      agent: "GPT-6",
      commits: [second],
      instance: "domain_db_preview",
    });
    const withSecond = readFileSync(path, "utf8");
    expect(() =>
      attestCommits({
        ...owner,
        agent: "GPT-6",
        commits: [commit, second],
        completeIdentity: true,
        instance: "domain_db_preview",
      })
    ).toThrow(`identity-completion-unmatched: ${second}`);
    expect(readFileSync(path, "utf8")).toBe(withSecond);
    const completed = attestCommits({
      ...owner,
      agent: "GPT-6",
      completeIdentity: true,
      instance: "domain_db_preview",
    });
    expect(completed.attestations).toEqual([{ commit, status: "unchanged" }]);
    expect(completed.completion).toEqual([
      {
        commit,
        completes: [
          {
            agent: null,
            harness: "codex",
            instance: null,
            logicalId: "author-a",
            session: "thread-owner",
          },
        ],
        status: "recorded",
      },
    ]);
    expect(preflight()).toMatchObject({ reason: null, status: "resolved" });
    expect(review()).toMatchObject({ acceptanceReason: null, accepted: true });
    const { ledger } = readReviewLedger(commonDirectory(run.root));
    expect(ledger.attestations[commit]).toHaveLength(2);
    expect(ledger.completions?.[commit]).toHaveLength(1);
    expect(
      attestCommits({
        ...owner,
        agent: "GPT-6",
        completeIdentity: true,
        instance: "domain_db_preview",
      }).completion
    ).toMatchObject([{ status: "unchanged" }]);
    // A replacement agent attesting under the same session and agent id
    // makes the anchor shared: the completion stops standing, and a new
    // one is refused.
    attestCommits({ ...owner, agent: "GPT-6", instance: "replacement-1" });
    expect(preflight()).toMatchObject({
      reason: "author-identity-missing",
      status: "unresolved",
    });
    const before = readFileSync(path, "utf8");
    expect(() =>
      attestCommits({
        ...owner,
        agent: "GPT-6",
        completeIdentity: true,
        instance: "domain_db_preview",
      })
    ).toThrow("identity-completion-conflict");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("a completion is refused when two other records under the anchor disagree, though each agrees with what the completer reports", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    const owner = {
      commits: [commit],
      environment: { CODEX_THREAD_ID: "thread-owner" },
      logicalId: "author-a",
      repositoryPath: run.author,
    };
    attestCommits(owner);
    attestCommits({ ...owner, agent: "gpt-6-sol", instance: "instance-a" });
    attestCommits({ ...owner, agent: "gpt-6-astra", instance: "instance-b" });
    const path = reviewLedgerPath(commonDirectory(run.root));
    const before = readFileSync(path, "utf8");
    expect(() =>
      attestCommits({ ...owner, agent: "GPT-6.1 Sol", completeIdentity: true })
    ).toThrow("identity-completion-conflict");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("a recorded completion invalidates an approval recorded against the earlier digest", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    const owner = {
      commits: [commit],
      environment: { CODEX_THREAD_ID: "thread-owner" },
      logicalId: "author-a",
      repositoryPath: run.author,
    };
    attestCommits(owner);
    recordProposalAuthors({
      base: run.base,
      environment: ENV_A,
      head: commit,
      proposalId: PROPOSAL,
      repositoryPath: run.author,
    });
    // A reviewer in another known session is independent of either record.
    const accepted = recordReviewAttempt({
      attemptId: randomUUID(),
      authoring: stubAuthoring(),
      head: commit,
      proposalId: PROPOSAL,
      receipt: reviewReceipt(REVIEWER_B),
      repositoryPath: run.author,
    }).attempt;
    expect(accepted.accepted).toBe(true);
    const approval = () =>
      reviewApproval({
        adversarial: false,
        currentHead: commit,
        freshEvidence: {
          checks: true,
          discussions: true,
          providerApproval: true,
        },
        ledger: readReviewLedger(commonDirectory(run.root)).ledger,
        proposalId: PROPOSAL,
        repairRequired: false,
      });
    expect(approval()).toMatchObject({ approved: true });
    attestCommits({
      ...owner,
      agent: "GPT-6",
      completeIdentity: true,
      instance: "domain_db_preview",
    });
    expect(approval()).toMatchObject({
      approved: false,
      reasons: ["authors-digest-changed"],
    });
  });

  test("the command line takes --complete-identity and reports the completion", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    const config = mkdtempSync(join(tmpdir(), "simple-changes-ledger-config-"));
    const cli = (args: string[]) => {
      const result = spawnSync(
        [
          process.execPath,
          cliPath,
          "author",
          "attest",
          "--commit",
          commit,
          "--agent-id",
          "author-a",
          "--repo",
          run.author,
          ...args,
        ],
        {
          cwd: run.root,
          env: {
            ...process.env,
            CODEX_THREAD_ID: "thread-owner",
            SIMPLE_CHANGES_CONFIG_DIR: config,
            SIMPLE_CHANGES_HARNESS_ROOTS: config,
            SIMPLE_CHANGES_SKILL_ROOTS: "",
          },
          stderr: "pipe",
          stdout: "pipe",
        }
      );
      return {
        exitCode: result.exitCode,
        stderr: decoder.decode(result.stderr),
        stdout: decoder.decode(result.stdout),
      };
    };
    expect(cli(["--json"]).exitCode).toBe(0);
    const completed = cli([
      "--agent",
      "GPT-6",
      "--instance",
      "domain_db_preview",
      "--complete-identity",
    ]);
    expect(completed.exitCode).toBe(0);
    expect(completed.stdout).toContain(
      `Identity completion (recorded): ${commit}: 1 earlier attestation from this session and agent id now count as this identity.`
    );
    const again = cli([
      "--agent",
      "GPT-6",
      "--instance",
      "domain_db_preview",
      "--complete-identity",
      "--json",
    ]);
    expect(again.exitCode).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({
      completion: [{ commit, status: "unchanged" }],
    });
  });
});

describe("forward-compatible extensions", () => {
  const C = fakeSha(31);
  const HINT =
    "is not allowed (a newer Simple Changes may have written it; update this runtime)";
  // Members of every JSON kind, nested, under names that are also inherited
  // object properties. Nothing reads them.
  const membersFor = (level: string): Record<string, unknown> =>
    JSON.parse(
      `{"__proto__":{"polluted":true},"constructor":"kept","future":1.5,"${level}":{"list":[1,null,"é",{"flag":false}],"note":"kept"}}`
    ) as Record<string, unknown>;
  type Level = "root" | "attestation" | "completion" | "attempt";
  const LEVELS: Level[] = ["root", "attestation", "completion", "attempt"];
  // The message a call throws, or "accepted".
  const refusalOf = (call: () => unknown): string => {
    try {
      call();
    } catch (error) {
      return (error as Error).message;
    }
    return "accepted";
  };
  const PATHS: Record<Level, string> = {
    attempt: `proposals.${PROPOSAL}.attempts[0]`,
    attestation: `attestations.${C}[1]`,
    completion: `completions.${C}[0]`,
    root: "ledger",
  };
  // Fresh records for every ledger, so a change to one never reaches another.
  const partial = () => author("alpha", { agent: null, instance: null });
  const full = () => author("alpha");
  // The record at one level, in the shapes the builders below produce.
  const recordAt = (ledger: ReviewLedger, level: Level) => {
    const records: Record<Level, Record<string, unknown> | undefined> = {
      attempt: ledger.proposals[PROPOSAL]?.attempts[0] as
        | Record<string, unknown>
        | undefined,
      attestation: ledger.attestations[C]?.[1] as
        | Record<string, unknown>
        | undefined,
      completion: ledger.completions?.[C]?.[0] as
        | Record<string, unknown>
        | undefined,
      root: ledger as unknown as Record<string, unknown>,
    };
    const record = records[level];
    if (!record) {
      throw new Error(`no ${level} record`);
    }
    return record;
  };
  // A ledger with a record at every level that has extension points.
  const plain = (): ReviewLedger => {
    const ledger = emptyReviewLedger();
    attestInMemory(ledger, C, partial());
    attestInMemory(ledger, C, full());
    const { recordedAt: _, ...completer } = full();
    const { recordedAt: __, ...completed } = partial();
    ledger.completions = {
      [C]: [
        {
          ...completer,
          completes: [completed],
          logicalId: "agent-alpha",
          recordedAt: STAMP,
        },
      ],
    };
    addHead(ledger, C, [C]);
    ledger.proposals[PROPOSAL]?.attempts.push({
      acceptanceReason: null,
      accepted: true,
      attemptId: randomUUID(),
      authorsDigest: headCoverage(ledger, [C]).authorsDigest,
      coverageWaiverId: null,
      effort: "xhigh",
      effortSource: "configured",
      findingsCount: 1,
      headRevision: C,
      recordedAt: STAMP,
      requested: { effort: "xhigh", harness: "codex", model: "model-beta" },
      severities: { blocking: 0, nit: 1, shouldFix: 0 },
      verdict: "findings",
      verified: REVIEWER_B,
    });
    return ledger;
  };
  const extended = (): ReviewLedger => {
    const ledger = plain();
    for (const level of LEVELS) {
      recordAt(ledger, level).extensions = membersFor(level);
    }
    return ledger;
  };
  const schema = (): Record<string, unknown> =>
    JSON.parse(readFileSync(schemaPath, "utf8")) as Record<string, unknown>;
  const both = (value: unknown): [boolean, boolean] => {
    let schemaValid = true;
    try {
      validateSchemaDocument("review-ledger", schema(), value);
    } catch {
      schemaValid = false;
    }
    return [schemaValid, validateReviewLedger(value).reason === null];
  };

  test("the root, attestations, completions and attempts accept any extensions, which nothing reads, and the schema agrees", () => {
    const ledger = extended();
    expect(both(plain())).toEqual([true, true]);
    expect(both(ledger)).toEqual([true, true]);
    // An empty object is an extension point too.
    for (const level of LEVELS) {
      const empty = plain();
      recordAt(empty, level).extensions = {};
      expect({ level, verdicts: both(empty) }).toEqual({
        level,
        verdicts: [true, true],
      });
    }
    // Nothing interprets them: coverage, the digest, the completion and the
    // acceptance gate read the same with and without them.
    const gate = (value: ReviewLedger) => {
      const { authorsDigest, fullyCovered, gaps, unattributed } = headCoverage(
        value,
        [C]
      );
      return { authorsDigest, fullyCovered, gaps, unattributed };
    };
    expect(gate(ledger)).toEqual(gate(plain()));
    expect(resolveEffectiveAuthors(ledger, C).authors).toHaveLength(1);
    for (const adversarial of [false, true]) {
      const verdict = (value: ReviewLedger) => {
        const { coverage: _, ...decision } = decide(value, C, REVIEWER_B, {
          adversarial,
        });
        return decision;
      };
      expect(verdict(ledger)).toEqual(verdict(plain()));
    }
    expect(
      escalatingAttempt(
        ledger.proposals[PROPOSAL]?.attempts[0] as Parameters<
          typeof escalatingAttempt
        >[0],
        "blocking-or-should-fix"
      )
    ).toBe(false);
  });

  test("an unknown key beside extensions still fails with an update hint, and a non-object extensions fails", () => {
    for (const level of LEVELS) {
      const unknown = extended();
      recordAt(unknown, level).graded = true;
      expect({ level, verdicts: both(unknown) }).toEqual({
        level,
        verdicts: [false, false],
      });
      expect(validateReviewLedger(unknown).errors).toEqual([
        `${PATHS[level]}.graded ${HINT}`,
      ]);
      for (const value of [[], null, "kept", 1, true]) {
        const broken = plain();
        recordAt(broken, level).extensions = value;
        expect({ level, value, verdicts: both(broken) }).toEqual({
          level,
          value,
          verdicts: [false, false],
        });
        expect(validateReviewLedger(broken).errors).toContain(
          `${PATHS[level]}.extensions must be an object`
        );
      }
    }
  });

  test("records without extension points refuse an extensions key and give no update hint", () => {
    const ledger = plain();
    replayInMemory(ledger, fakeSha(32), [C], "verified");
    const head = ledger.proposals[PROPOSAL]?.heads[C] as unknown as Record<
      string,
      unknown
    >;
    const attempt = recordAt(ledger, "attempt");
    const completion = recordAt(ledger, "completion");
    const targets: [string, () => Record<string, unknown>][] = [
      [`proposals.${PROPOSAL}.heads.${C}`, () => head],
      [`proposals.${PROPOSAL}`, () => ledger.proposals[PROPOSAL] as never],
      [`replays.${fakeSha(32)}`, () => ledger.replays[fakeSha(32)] as never],
      [`${PATHS.attempt}.verified`, () => attempt.verified as never],
      [`${PATHS.attempt}.requested`, () => attempt.requested as never],
      [`${PATHS.attempt}.severities`, () => attempt.severities as never],
      [
        `${PATHS.completion}.completes[0]`,
        () => (completion.completes as never[])[0] as never,
      ],
    ];
    for (const [path, target] of targets) {
      const record = target();
      record.extensions = { future: 1 };
      expect({ path, verdicts: both(ledger) }).toEqual({
        path,
        verdicts: [false, false],
      });
      expect(validateReviewLedger(ledger).errors).toContain(
        `${path}.extensions is not allowed`
      );
      Reflect.deleteProperty(record, "extensions");
    }
    expect(both(ledger)).toEqual([true, true]);
  });

  // A repository whose ledger holds an attestation, a completion and a graded
  // review, written end to end by this runtime.
  const recordedRun = () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    const owner = {
      commits: [commit],
      environment: { CODEX_THREAD_ID: "thread-owner" },
      logicalId: "author-a",
      repositoryPath: run.author,
    };
    const recordAuthors = (head: string) =>
      recordProposalAuthors({
        base: run.base,
        environment: ENV_A,
        head,
        proposalId: PROPOSAL,
        repositoryPath: run.author,
      });
    const review = (head: string) =>
      recordReviewAttempt({
        attemptId: randomUUID(),
        authoring: stubAuthoring(),
        head,
        proposalId: PROPOSAL,
        receipt: reviewReceipt(REVIEWER_B, {
          findingsCount: 2,
          severities: { blocking: 0, nit: 1, shouldFix: 1 },
          verdict: "findings",
        }),
        repositoryPath: run.author,
      });
    attestCommits(owner);
    attestCommits({ ...owner, agent: "GPT-6", instance: "domain_db_preview" });
    attestCommits({
      ...owner,
      agent: "GPT-6",
      completeIdentity: true,
      instance: "domain_db_preview",
    });
    recordAuthors(commit);
    review(commit);
    const common = commonDirectory(run.root);
    return {
      commit,
      common,
      owner,
      path: reviewLedgerPath(common),
      recordAuthors,
      review,
      run,
    };
  };
  const PLACEHOLDER = /^( *)"extensions": "@@(\w+)@@"/gmu;
  // The ledger text with the literal `extensions` text `literal(indent)`
  // spliced in at each level, as a newer runtime would write it. The rest of
  // the file is exactly what this runtime wrote.
  const spliced = (
    ledger: ReviewLedger,
    commit: string,
    literal: (indent: string) => string,
    levels: Level[] = LEVELS
  ): { indents: Record<string, string>; text: string } => {
    const marked = structuredClone(ledger) as unknown as Record<
      string,
      unknown
    >;
    const markers: Record<Level, Record<string, unknown> | undefined> = {
      attempt: (marked as unknown as ReviewLedger).proposals[PROPOSAL]
        ?.attempts[0] as Record<string, unknown> | undefined,
      attestation: (marked as unknown as ReviewLedger).attestations[
        commit
      ]?.[1] as Record<string, unknown> | undefined,
      completion: (marked as unknown as ReviewLedger).completions?.[
        commit
      ]?.[0] as Record<string, unknown> | undefined,
      root: marked,
    };
    for (const level of levels) {
      const record = markers[level];
      if (!record) {
        throw new Error(`no ${level} record`);
      }
      record.extensions = `@@${level}@@`;
    }
    const root = Object.hasOwn(marked, "extensions")
      ? { extensions: marked.extensions, ...marked }
      : marked;
    const indents: Record<string, string> = {};
    const text = `${JSON.stringify(root, null, 2)}\n`.replace(
      PLACEHOLDER,
      (_match, indent: string, level: string) => {
        indents[level] = indent;
        return `${indent}"extensions": ${literal(indent)}`;
      }
    );
    return { indents, text };
  };
  // Members of every JSON kind, spelled and indented exactly as Simple
  // Changes writes JSON, as literal text: an exponent, an escaped quote,
  // backslash and control character, a raw non-ASCII character, and names
  // that are inherited object properties.
  const canonicalMembers = (indent: string): string =>
    [
      "{",
      `${indent}  "__proto__": {`,
      `${indent}    "polluted": true`,
      `${indent}  },`,
      `${indent}  "constructor": "kept",`,
      `${indent}  "future": 1e+21,`,
      `${indent}  "nested": {`,
      `${indent}    "list": [`,
      `${indent}      1.5,`,
      `${indent}      null,`,
      `${indent}      "é \\"quoted\\" \\\\ \\u0001",`,
      `${indent}      []`,
      `${indent}    ],`,
      `${indent}    "empty": {}`,
      `${indent}  }`,
      `${indent}}`,
    ].join("\n");

  test("every write keeps literal extensions byte for byte through a read-modify-write, and a new ledger writes none", () => {
    expect(Object.hasOwn(emptyReviewLedger(), "extensions")).toBe(false);
    const { commit, common, owner, path, recordAuthors, review, run } =
      recordedRun();
    // Written end to end by this runtime: no extensions anywhere.
    expect(readFileSync(path, "utf8")).not.toContain('"extensions"');
    // A newer runtime's file: literal extensions at every level.
    const { indents, text: seededText } = spliced(
      readReviewLedger(common).ledger,
      commit,
      canonicalMembers
    );
    expect(Object.keys(indents).sort()).toEqual([...LEVELS].sort());
    writeFileSync(path, seededText);
    const reread = readReviewLedger(common);
    expect(reread.state).toBe("valid");
    expect(reread.ledger.extensions?.future).toBe(1e21);
    expect(Object.hasOwn(reread.ledger.extensions ?? {}, "__proto__")).toBe(
      true
    );
    // Rewriting what was read reproduces the file byte for byte.
    withLoopStateLock(common, "test", () => {
      writeReviewLedger(heldLoopLock(common, "test"), reread.ledger);
    });
    expect(readFileSync(path, "utf8")).toBe(seededText);
    // A transaction that changes nothing writes nothing.
    expect(attestCommits(owner).attestations).toEqual([
      { commit, status: "unchanged" },
    ]);
    expect(recordAuthors(commit).status).toBe("unchanged");
    expect(readFileSync(path, "utf8")).toBe(seededText);
    // Transactions that change the ledger, including the derived records
    // every write refreshes, keep every record holding extensions and the
    // literal text of each.
    const before = reread.ledger;
    const second = commitFile(run.author, "b.txt", "b\n");
    attestCommits({
      ...owner,
      agent: "GPT-6",
      commits: [second],
      instance: "domain_db_preview",
    });
    recordAuthors(second);
    review(second);
    const afterText = readFileSync(path, "utf8");
    expect(afterText).not.toBe(seededText);
    for (const level of LEVELS) {
      const indent = indents[level] as string;
      expect({
        kept: afterText.includes(
          `${indent}"extensions": ${canonicalMembers(indent)}`
        ),
        level,
      }).toEqual({ kept: true, level });
    }
    expect(afterText.split('"extensions"')).toHaveLength(LEVELS.length + 1);
    const kept = readReviewLedger(common).ledger;
    expect(Object.keys(kept)).toEqual(Object.keys(before));
    expect(JSON.stringify(kept.attestations[commit])).toBe(
      JSON.stringify(before.attestations[commit])
    );
    expect(JSON.stringify(kept.completions?.[commit])).toBe(
      JSON.stringify(before.completions?.[commit])
    );
    expect(JSON.stringify(kept.proposals[PROPOSAL]?.attempts[0])).toBe(
      JSON.stringify(before.proposals[PROPOSAL]?.attempts[0])
    );
    // The new records carry none.
    expect(kept.proposals[PROPOSAL]?.attempts).toHaveLength(2);
    expect(
      Object.hasOwn(kept.attestations[second]?.[0] ?? {}, "extensions")
    ).toBe(false);
    expect(
      Object.hasOwn(kept.proposals[PROPOSAL]?.attempts[1] ?? {}, "extensions")
    ).toBe(false);
  });

  // An extensions object of one or more member lines, inside text otherwise
  // exactly as written.
  const member =
    (...memberLines: string[]) =>
    (indent: string): string =>
      [
        "{",
        ...memberLines.map((line) => `${indent}  ${line}`),
        `${indent}}`,
      ].join("\n");
  const RESPELLED_TEXT: [string, (indent: string) => string][] = [
    ["an integer past 2^53", member('"n": 9007199254740993')],
    ["an overflowing number", member('"n": 1e400')],
    ["a trailing zero", member('"n": 1.0')],
    ["negative zero", member('"n": -0')],
    ["an optional escape", member('"n": "\\u0061"')],
    ["integer-like keys out of order", member('"2": "two",', '"1": "one"')],
    ["a repeated key", member('"n": 1,', '"n": 2')],
  ];
  const RESPELLED_ERROR =
    "holds extensions spelled otherwise than Simple Changes writes JSON (a number, string escape, key order, repeated key, or invalid UTF-8), so they could not be kept exactly";
  // The text's bytes with each `@@BYTE@@` replaced by 0xff, which is never
  // valid UTF-8.
  const withInvalidByte = (text: string): Buffer =>
    Buffer.concat(
      text
        .split("@@BYTE@@")
        .flatMap((part, index) =>
          index === 0
            ? [Buffer.from(part)]
            : [Buffer.from([0xff]), Buffer.from(part)]
        )
    );

  test("a ledger holding extensions a rewrite would respell reads as malformed, one that differs only in spacing is never rewritten, and the file is kept", () => {
    const { commit, common, owner, path, run } = recordedRun();
    const base = readReviewLedger(common).ledger;
    const second = commitFile(run.author, "b.txt", "b\n");
    const change = () =>
      attestCommits({
        ...owner,
        agent: "GPT-6",
        commits: [second],
        instance: "domain_db_preview",
      });
    // Every spelling at one level, and one at each other level: the check
    // reads the whole file whichever record holds the extensions.
    const cases: [Level, string, (indent: string) => string][] = [
      ...RESPELLED_TEXT.map(
        ([name, literal]): [Level, string, (indent: string) => string] => [
          "attempt",
          name,
          literal,
        ]
      ),
      ...LEVELS.filter((level) => level !== "attempt").map(
        (level): [Level, string, (indent: string) => string] => [
          level,
          "an integer past 2^53",
          member('"n": 9007199254740993'),
        ]
      ),
    ];
    for (const [level, name, literal] of cases) {
      const { text } = spliced(base, commit, literal, [level]);
      writeFileSync(path, text);
      const read = readReviewLedger(common);
      expect({ errors: read.errors, level, name, state: read.state }).toEqual({
        errors: [
          `${path} ${RESPELLED_ERROR}; restore the file as a Simple Changes runtime wrote it`,
        ],
        level,
        name,
        state: "malformed",
      });
      expect(change).toThrow(RESPELLED_ERROR);
      expect({ level, name, text: readFileSync(path, "utf8") }).toEqual({
        level,
        name,
        text,
      });
    }
    // A byte that is not valid UTF-8 would come back as U+FFFD, so such a
    // ledger is malformed too.
    for (const level of LEVELS) {
      const { text } = spliced(base, commit, member('"n": "a@@BYTE@@b"'), [
        level,
      ]);
      const bytes = withInvalidByte(text);
      writeFileSync(path, bytes);
      expect({ level, state: readReviewLedger(common).state }).toEqual({
        level,
        state: "malformed",
      });
      expect(change).toThrow(RESPELLED_ERROR);
      expect({ kept: readFileSync(path).equals(bytes), level }).toEqual({
        kept: true,
        level,
      });
    }
    // Other spacing loses nothing, so the ledger reads, and a transaction
    // that changes nothing succeeds, but nothing rewrites it.
    for (const level of LEVELS) {
      const { text } = spliced(base, commit, member('"n":  1'), [level]);
      writeFileSync(path, text);
      expect({ level, state: readReviewLedger(common).state }).toEqual({
        level,
        state: "valid",
      });
      expect(attestCommits(owner).attestations).toEqual([
        { commit, status: "unchanged" },
      ]);
      expect(change).toThrow(
        "holds extensions but is not exactly the text Simple Changes writes (its spacing differs)"
      );
      expect({ level, text: readFileSync(path, "utf8") }).toEqual({
        level,
        text,
      });
    }
    // The same member spelled as Simple Changes writes it is written.
    const { text } = spliced(base, commit, member('"n": 1'), ["attempt"]);
    writeFileSync(path, text);
    expect(change().attestations).toEqual([
      { commit: second, status: "recorded" },
    ]);
    expect(
      readReviewLedger(common).ledger.proposals[PROPOSAL]?.attempts[0]
        ?.extensions
    ).toEqual({ n: 1 });
    // Without extensions, a respelled file is read and written as before.
    const plainText = readFileSync(path, "utf8").replace(ONE_MEMBER, "");
    expect(plainText).not.toContain('"extensions"');
    expect(plainText).toContain('"model": "model-beta"');
    writeFileSync(
      path,
      withInvalidByte(
        plainText
          .replace('"schemaVersion": 1', '"schemaVersion":  1.0')
          .replace('"model": "model-beta"', '"model": "model-@@BYTE@@"')
      )
    );
    expect(readReviewLedger(common)).toMatchObject({
      errors: [],
      state: "valid",
    });
    const third = commitFile(run.author, "c.txt", "c\n");
    expect(
      attestCommits({
        ...owner,
        agent: "GPT-6",
        commits: [third],
        instance: "domain_db_preview",
      }).attestations
    ).toEqual([{ commit: third, status: "recorded" }]);
  });

  test("the exported writer refuses to replace a malformed ledger or to drop or change an extensions object the file holds", () => {
    const { commit, common, path } = recordedRun();
    const base = readReviewLedger(common).ledger;
    const { indents, text: seededText } = spliced(
      base,
      commit,
      canonicalMembers
    );
    const write = (ledger: ReviewLedger) =>
      withLoopStateLock(common, "test", () =>
        writeReviewLedger(heldLoopLock(common, "test"), ledger)
      );
    const attempt = `proposals.${PROPOSAL}.attempts[0].extensions`;
    const edits: [string, (ledger: ReviewLedger) => void, string][] = [
      [
        "drops the root's",
        (ledger) => Reflect.deleteProperty(ledger, "extensions"),
        "ledger.extensions",
      ],
      [
        "changes an attestation's",
        (ledger) => {
          const record = ledger.attestations[commit]?.[1] as Attestation;
          record.extensions = { ...record.extensions, future: 1 };
        },
        `attestations.${commit}[1].extensions`,
      ],
      [
        "removes a completion holding them",
        (ledger) => {
          Reflect.deleteProperty(ledger, "completions");
        },
        `completions.${commit}[0].extensions`,
      ],
      [
        "drops an attempt's",
        (ledger) =>
          Reflect.deleteProperty(
            ledger.proposals[PROPOSAL]?.attempts[0] ?? {},
            "extensions"
          ),
        attempt,
      ],
    ];
    for (const [name, edit, lost] of edits) {
      writeFileSync(path, seededText);
      const ledger = structuredClone(readReviewLedger(common).ledger);
      edit(ledger);
      expect({ name, refusal: refusalOf(() => write(ledger)) }).toEqual({
        name,
        refusal: expect.stringContaining(
          `Refusing to write a review ledger that drops or changes ${lost}`
        ),
      });
      expect(readFileSync(path, "utf8")).toBe(seededText);
    }
    // Adding a record keeps every extensions object, so it is written.
    writeFileSync(path, seededText);
    const added = structuredClone(readReviewLedger(common).ledger);
    attestInMemory(added, commit, author("late"));
    write(added);
    const addedText = readFileSync(path, "utf8");
    for (const level of LEVELS) {
      const indent = indents[level] as string;
      expect({
        kept: addedText.includes(
          `${indent}"extensions": ${canonicalMembers(indent)}`
        ),
        level,
      }).toEqual({ kept: true, level });
    }
    // A respelled file is malformed, so neither its parsed value nor an
    // empty ledger replaces it.
    const { text: respelledText } = spliced(
      base,
      commit,
      member('"n": 9007199254740993'),
      ["attempt"]
    );
    writeFileSync(path, respelledText);
    for (const ledger of [
      JSON.parse(respelledText) as ReviewLedger,
      readReviewLedger(common).ledger,
      emptyReviewLedger(),
    ]) {
      expect(refusalOf(() => write(ledger))).toContain(
        `Refusing to replace the malformed review ledger at ${path} (ledger-malformed): ${path} ${RESPELLED_ERROR}`
      );
      expect(readFileSync(path, "utf8")).toBe(respelledText);
    }
    // Nor does a ledger whose bytes are not valid UTF-8.
    const invalid = withInvalidByte(
      spliced(base, commit, member('"n": "a@@BYTE@@b"'), ["attempt"]).text
    );
    writeFileSync(path, invalid);
    expect(
      refusalOf(() => write(JSON.parse(invalid.toString()) as ReviewLedger))
    ).toContain("Refusing to replace the malformed review ledger");
    expect(readFileSync(path).equals(invalid)).toBe(true);
    // Neither does its parsed value over a file that differs only in spacing.
    const { text: spacedText } = spliced(base, commit, member('"n":  1'), [
      "attempt",
    ]);
    writeFileSync(path, spacedText);
    expect(
      refusalOf(() => write(JSON.parse(spacedText) as ReviewLedger))
    ).toContain("(its spacing differs)");
    expect(readFileSync(path, "utf8")).toBe(spacedText);
  });

  test("a refused ledger names the newer runtime as a likely writer, only at a record with extension points", () => {
    const run = preparedRun();
    const commit = commitFile(run.author, "a.txt", "a\n");
    attestAsA(run.author, [commit]);
    const common = commonDirectory(run.root);
    const path = reviewLedgerPath(common);
    const original = readReviewLedger(common).ledger;
    const write = (ledger: unknown) =>
      writeFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`);
    write({ ...original, graded: true });
    expect(readReviewLedger(common)).toMatchObject({
      errors: [`ledger.graded ${HINT}`],
      reason: "ledger-malformed",
      state: "malformed",
    });
    expect(() => attestAsA(run.author, [commit])).toThrow(
      `ledger.graded ${HINT}`
    );
    write({
      ...original,
      replays: {
        [commit]: {
          graded: true,
          inheritedGaps: { uncoveredEdits: [], unresolvedSources: [] },
          ownGaps: { uncoveredEdit: false, unresolvedSources: [] },
          recordedAt: STAMP,
          sources: [run.base],
          verification: "verified",
        },
      },
    });
    expect(readReviewLedger(common).errors).toEqual([
      `replays.${commit}.graded is not allowed`,
    ]);
  });
});
