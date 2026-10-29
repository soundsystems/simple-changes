import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import {
  ASK_CAP_DECISION,
  type AuthoringSidecar,
  canonicalModelId,
  FAST_CAPABLE,
  MOST_CAPABLE,
  parseAuthoringRequest,
  REPOSITORY_AUTHORING_FILENAME,
  REVIEW_LOOP_DEFAULTS,
  type RepositoryAuthoring,
  type ResolvedCapDecision,
  readAuthoringFile,
  recommendedCapDecider,
  resolveCapDecision,
  resolveRepositoryAuthoring,
  validateAuthoringSidecar,
  writeAuthoringSidecar,
} from "../../../skills/simple-changes/scripts/lib/authoring.ts";
import { locateRepository } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  prepareAgentWorktree,
  startLoop,
  withLoopStateLock,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { readRefusalLog } from "../../../skills/simple-changes/scripts/lib/refusal-log.ts";
import {
  inspectInstructionRule,
  locateInstructionTarget,
  renderInstructionRule,
  writeInstructionRule,
} from "../../../skills/simple-changes/scripts/lib/repository-instructions.ts";
import {
  attestCommits,
  heldLoopLock,
  type RuntimeIdentity,
  readCapDecisions,
  readReviewLedger,
  recordCapDecision,
  recordProposalAuthors,
  recordReviewAttempt,
  resolveReviewer,
  reviewLedgerPath,
  reviewLoopStatus,
  validateReviewLedger,
  writeReviewLedger,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import { validateSchemaDocument } from "../../../skills/simple-changes/scripts/lib/schema.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

// The round-cap decision (issue #29): who decides when a proposal's review
// loop reaches its round cap, how a request combines with the saved setting,
// and the ledger's decision record with its independence and rubric checks.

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
const ledgerSchema = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        "../../../skills/simple-changes/evals/schemas/review-ledger.schema.json",
        import.meta.url
      )
    ),
    "utf8"
  )
) as Record<string, unknown>;
const decoder = new TextDecoder();

const PROPOSAL = "group/project!29";
const ENV_A = { CLAUDE_CODE_SESSION_ID: "session-a" };
const CONTROLLER_ENV = { CODEX_THREAD_ID: "controller-thread" };
const REVIEWER_B: RuntimeIdentity = {
  agent: "model-beta",
  harness: "codex",
  instance: "reviewer-b",
  session: "thread-b",
};
const DECIDER_C: RuntimeIdentity = {
  agent: "model-gamma",
  harness: "codex",
  instance: "decider-c",
  session: "thread-c",
};
const SHOULD_FIX = { blocking: 0, nit: 0, shouldFix: 1 };
const BLOCKING = { blocking: 1, nit: 0, shouldFix: 0 };

const sidecar = (
  review: Record<string, unknown> | null,
  harnesses: AuthoringSidecar["harnesses"] = {}
): AuthoringSidecar =>
  ({
    harnesses,
    roles: review ? { review } : {},
    schemaVersion: 1,
  }) as AuthoringSidecar;

const layer = (
  name: "personal" | "repository",
  value: AuthoringSidecar
): {
  layer: "personal" | "repository";
  path: string;
  value: AuthoringSidecar;
} => ({
  layer: name,
  path: `/${name}/authoring.json`,
  value,
});

const decides = (decider?: Record<string, unknown>) => ({
  harness: "running",
  ...{
    extensions: {
      ...(decider ? { capDecider: decider } : {}),
      capDecision: "decide",
    },
  },
});

const DECIDE: ResolvedCapDecision = {
  decider: {
    effort: "medium",
    harness: "codex",
    model: FAST_CAPABLE,
    origin: "configured",
    status: "fast-capable",
  },
  problems: [],
  setting: "decide",
  source: { capDecider: "repository", capDecision: "repository" },
};

const stubAuthoring = (
  capDecision: ResolvedCapDecision = DECIDE
): RepositoryAuthoring =>
  ({
    capDecision,
    effective: {
      proposals: {
        effort: "xhigh",
        harness: "claude-code",
        model: "model-alpha",
        status: "resolved",
      },
      review: {
        adversarial: false,
        effort: "xhigh",
        escalateOnFindings: null,
        harness: "codex",
        model: "model-beta",
        reviewLoop: REVIEW_LOOP_DEFAULTS,
        status: "resolved",
      },
    },
    repairRequired: false,
  }) as unknown as RepositoryAuthoring;

const repository = (): TestRepository => {
  const fixture = createTestRepository();
  repositories.push(fixture);
  return fixture;
};

const commitFile = (root: string, file: string, contents: string): string => {
  writeFixture(root, file, contents);
  git(root, ["add", file]);
  git(root, ["commit", "-m", `Update ${file}`]);
  return git(root, ["rev-parse", "HEAD"]);
};

const commonDirectory = (root: string): string =>
  locateRepository(root).repository.commonGitDirectory;

const findingsReceipt = (severities: typeof SHOULD_FIX) => ({
  effort: "xhigh",
  effortSource: "configured",
  findingsCount: 1,
  requested: { effort: "xhigh", harness: "codex", model: "model-beta" },
  severities,
  verdict: "findings",
  verified: REVIEWER_B,
});

interface CapRun {
  // Commits, attests, and records the authors of a newer head, unreviewed.
  advance: () => string;
  author: string;
  commit: string;
  root: string;
  round: (severities?: typeof SHOULD_FIX, head?: string) => string;
}

// A proposal whose author is A and whose reviewer B has reported findings in
// `rounds` rounds: five reach the default cap of four rounds after the first.
const capRun = (rounds: number, last = SHOULD_FIX): CapRun => {
  const fixture = repository();
  const base = git(fixture.root, ["rev-parse", "HEAD"]);
  const lease = startLoop(fixture.root, "controller", "integrate");
  const prepared = prepareAgentWorktree(
    fixture.root,
    lease.runId,
    "author-a",
    "unit"
  );
  const commit = commitFile(prepared.path, "a.txt", "a\n");
  attestCommits({
    agent: "model-alpha",
    commits: [commit],
    environment: ENV_A,
    instance: "instance-a",
    logicalId: "author-a",
    repositoryPath: prepared.path,
  });
  recordProposalAuthors({
    base,
    environment: ENV_A,
    head: commit,
    proposalId: PROPOSAL,
    repositoryPath: prepared.path,
  });
  const round = (severities = SHOULD_FIX, head = commit): string => {
    const attemptId = randomUUID();
    recordReviewAttempt({
      attemptId,
      authoring: stubAuthoring(),
      head,
      proposalId: PROPOSAL,
      receipt: findingsReceipt(severities),
      repositoryPath: prepared.path,
    });
    return attemptId;
  };
  for (let index = 0; index < rounds; index += 1) {
    round(index === rounds - 1 ? last : SHOULD_FIX);
  }
  let heads = 0;
  const advance = (): string => {
    heads += 1;
    const next = commitFile(prepared.path, "a.txt", `a${heads}\n`);
    attestCommits({
      agent: "model-alpha",
      commits: [next],
      environment: ENV_A,
      instance: "instance-a",
      logicalId: "author-a",
      repositoryPath: prepared.path,
    });
    recordProposalAuthors({
      base,
      environment: ENV_A,
      head: next,
      proposalId: PROPOSAL,
      repositoryPath: prepared.path,
    });
    return next;
  };
  return {
    advance,
    author: prepared.path,
    commit,
    root: fixture.root,
    round,
  };
};

const decisionReceipt = (overrides: Record<string, unknown> = {}) => ({
  clause: "inside-goal",
  decider: DECIDER_C,
  effort: "medium",
  outcome: "fix",
  reason:
    "Fixing the finding because it is a parser bug inside this repair; say 'ship as-is' to stop.",
  ...overrides,
});

const decideAt = (
  run: CapRun,
  overrides: Record<string, unknown> = {},
  options: {
    authoring?: RepositoryAuthoring;
    decisionId?: string;
    environment?: Record<string, string>;
    head?: string;
    instance?: string;
  } = {}
) =>
  recordCapDecision({
    authoring: options.authoring ?? stubAuthoring(),
    decisionId: options.decisionId ?? randomUUID(),
    environment: options.environment ?? CONTROLLER_ENV,
    ...(options.instance === undefined ? {} : { instance: options.instance }),
    head: options.head ?? run.commit,
    proposalId: PROPOSAL,
    receipt: decisionReceipt(overrides),
    repositoryPath: run.author,
  });

describe("round-cap settings", () => {
  test("ask is the default; decide uses the configured decider or the recommendation; an unreadable value reads as the stricter one", () => {
    const resolve = (
      ...layers: ReturnType<typeof layer>[]
    ): ResolvedCapDecision =>
      resolveCapDecision({
        agents: ["claude-code", "codex"],
        authorHarness: "claude-code",
        fileLayers: layers,
        request: null,
      });
    expect(resolve()).toEqual(ASK_CAP_DECISION);
    expect(resolve(layer("personal", sidecar({ harness: "running" })))).toEqual(
      ASK_CAP_DECISION
    );
    // A configured decider, with its effort defaulting to medium.
    expect(
      resolve(
        layer(
          "repository",
          sidecar(decides({ harness: "codex", model: "model-gamma" }))
        )
      )
    ).toEqual({
      decider: {
        effort: "medium",
        harness: "codex",
        model: "model-gamma",
        origin: "configured",
        status: "resolved",
      },
      problems: [],
      setting: "decide",
      source: { capDecider: "repository", capDecision: "repository" },
    });
    // No decider: another agent than the author's, at fast-capable, medium.
    expect(resolve(layer("personal", sidecar(decides())))).toMatchObject({
      decider: {
        effort: "medium",
        harness: "codex",
        model: FAST_CAPABLE,
        origin: "recommended",
        status: "fast-capable",
      },
      setting: "decide",
      source: { capDecider: "default", capDecision: "personal" },
    });
    // One agent is recommended as a separate instance; none leaves the
    // decider unresolved, which asks the user.
    expect(recommendedCapDecider(["claude-code"], "claude-code")).toMatchObject(
      { harness: "claude-code", status: "fast-capable" }
    );
    expect(recommendedCapDecider([], null)).toMatchObject({
      harness: "unknown",
      status: "unresolved",
    });
    // Roles replace whole: the repository's review role without the members
    // hides a personal decide.
    expect(
      resolve(
        layer("repository", sidecar({ harness: "running" })),
        layer("personal", sidecar(decides()))
      ).setting
    ).toBe("ask");
    // A value this runtime cannot read: capDecision reads as ask, and a
    // capDecider is unresolved, never replaced by the recommendation.
    const unreadable = resolve(
      layer(
        "personal",
        sidecar({
          extensions: { capDecision: "sometimes" },
          harness: "running",
        })
      )
    );
    expect(unreadable.setting).toBe("ask");
    expect(unreadable.problems).toEqual([
      "roles.review.extensions.capDecision must be ask or decide",
    ]);
    const badDecider = resolve(
      layer("personal", sidecar(decides({ harness: "running", model: "m" })))
    );
    expect(badDecider).toMatchObject({
      decider: { origin: "configured", status: "unresolved" },
      setting: "decide",
    });
    expect(badDecider.problems).toEqual([
      'roles.review.extensions.capDecider.harness must be a harness id, never "running"',
    ]);
  });

  test("a request turns decide into ask, never the reverse, and its decider replaces the saved one", () => {
    const saved = (value: AuthoringSidecar) => [layer("repository", value)];
    const resolve = (
      fileLayers: ReturnType<typeof layer>[],
      request: AuthoringSidecar
    ) =>
      resolveCapDecision({
        agents: ["claude-code", "codex"],
        authorHarness: "claude-code",
        fileLayers,
        request,
      });
    const askRequest = sidecar({
      extensions: { capDecision: "ask" },
      harness: "running",
    });
    expect(resolve(saved(sidecar(decides())), askRequest)).toEqual({
      ...ASK_CAP_DECISION,
      source: { capDecider: "default", capDecision: "request" },
    });
    // A request's decide cannot loosen a saved ask, or nothing saved.
    expect(
      resolve(saved(sidecar({ harness: "running" })), sidecar(decides()))
    ).toEqual(ASK_CAP_DECISION);
    expect(resolve([], sidecar(decides())).setting).toBe("ask");
    // A request that names no member leaves the saved decide and decider.
    const kept = resolve(
      saved(sidecar(decides({ harness: "codex", model: "model-gamma" }))),
      sidecar({ harness: "running" })
    );
    expect(kept).toMatchObject({
      decider: { model: "model-gamma", origin: "configured" },
      setting: "decide",
      source: { capDecider: "repository", capDecision: "repository" },
    });
    // A request's capDecider replaces the saved one.
    expect(
      resolve(
        saved(sidecar(decides({ harness: "codex", model: "model-gamma" }))),
        sidecar(
          decides({
            effort: "low",
            harness: "claude-code",
            model: "model-delta",
          })
        )
      )
    ).toMatchObject({
      decider: { effort: "low", harness: "claude-code", model: "model-delta" },
      source: { capDecider: "request", capDecision: "repository" },
    });
  });

  test("setup and requests refuse a value this runtime cannot read; a sidecar holding one stays readable and asks", () => {
    const fixture = repository();
    const path = join(fixture.root, REPOSITORY_AUTHORING_FILENAME);
    const unreadable = sidecar({
      extensions: { capDecision: "sometimes" },
      harness: "running",
    });
    expect(() => writeAuthoringSidecar(path, unreadable, false)).toThrow(
      "roles.review.extensions.capDecision must be ask or decide"
    );
    expect(() => parseAuthoringRequest(JSON.stringify(unreadable))).toThrow(
      "--authoring-request is invalid: roles.review.extensions.capDecision must be ask or decide"
    );
    // A hand-written or newer file is never malformed for it: it reads, and
    // the setting in force is ask, with the reason reported.
    writeFileSync(path, `${JSON.stringify(unreadable, null, 2)}\n`);
    expect(readAuthoringFile(path).state).toBe("valid");
    const authoring = resolveRepositoryAuthoring(fixture.root);
    expect(authoring.repairRequired).toBe(false);
    expect(authoring.capDecision).toMatchObject({
      problems: ["roles.review.extensions.capDecision must be ask or decide"],
      setting: "ask",
    });
    // Setup writes the two members as JSON.stringify spells them, so the
    // file reads back exactly.
    const answer = sidecar(
      decides({ effort: "medium", harness: "codex", model: FAST_CAPABLE }),
      { codex: { model: "most-capable" } }
    );
    expect(writeAuthoringSidecar(path, answer, false).written).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(
      `${JSON.stringify(answer, null, 2)}\n`
    );
    expect(resolveRepositoryAuthoring(fixture.root).capDecision).toMatchObject({
      decider: { harness: "codex", model: FAST_CAPABLE },
      setting: "decide",
    });
  });

  test("a decider model must be a model ID or a sentinel: setup and requests refuse another, and a sidecar holding one leaves the decider unresolved", () => {
    const fixture = repository();
    const path = join(fixture.root, REPOSITORY_AUTHORING_FILENAME);
    for (const model of ["medium", "Model 5.5", "model-5-5 high"]) {
      const value = sidecar(decides({ harness: "codex", model }));
      const message = `roles.review.extensions.capDecider.model must be a model ID, such as \`model-5-5\`, or ${MOST_CAPABLE} or ${FAST_CAPABLE}`;
      expect(() => parseAuthoringRequest(JSON.stringify(value))).toThrow(
        message
      );
      expect(() => writeAuthoringSidecar(path, value, false)).toThrow(message);
      writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
      expect(readAuthoringFile(path).state).toBe("valid");
      const { capDecision } = resolveRepositoryAuthoring(fixture.root);
      expect(capDecision).toMatchObject({
        decider: { origin: "configured", status: "unresolved" },
        setting: "decide",
      });
      expect(capDecision.problems).toEqual([expect.stringContaining(message)]);
    }
    // An ID, also with a provider prefix, and a sentinel are accepted.
    for (const model of ["model-gamma", "openai/model-gamma", MOST_CAPABLE]) {
      expect(
        parseAuthoringRequest(
          JSON.stringify(sidecar(decides({ harness: "codex", model })))
        )
      ).toBeDefined();
    }
  });

  test("a sidecar holding both members stays valid under the rules 0.32.0 and 0.33.0 apply", () => {
    // The sidecar validator and schema are unchanged for extensions: their
    // members are accepted without interpretation, so an older runtime reads
    // the file and, ignoring decide, asks the user at the round cap.
    const value = sidecar(
      decides({ effort: "medium", harness: "codex", model: FAST_CAPABLE })
    );
    expect(validateAuthoringSidecar(value).errors).toEqual([]);
    const schema = JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL(
            "../../../skills/simple-changes/evals/schemas/authoring.schema.json",
            import.meta.url
          )
        ),
        "utf8"
      )
    ) as { $defs: { extensions: { type: string } } };
    expect(schema.$defs.extensions.type).toBe("object");
    expect(Object.keys(schema.$defs.extensions)).toEqual([
      "description",
      "type",
    ]);
  });

  test("the fast-capable sentinel is never a model ID", () => {
    expect(canonicalModelId(FAST_CAPABLE)).toBeNull();
    expect(canonicalModelId("openai/fast-capable")).toBeNull();
    expect(canonicalModelId("model-gamma")).toBe("model-gamma");
  });

  test("the existing-user question waits only while a kept round cap records no capDecision", () => {
    const fixture = repository();
    const path = join(fixture.root, REPOSITORY_AUTHORING_FILENAME);
    const pending = (value: unknown): boolean => {
      writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
      return resolveRepositoryAuthoring(fixture.root)
        .capDecisionQuestionPending;
    };
    expect(
      resolveRepositoryAuthoring(fixture.root).capDecisionQuestionPending
    ).toBe(false);
    expect(pending(sidecar(null))).toBe(false);
    expect(pending(sidecar({ harness: "running" }))).toBe(true);
    expect(
      pending(sidecar({ harness: "running", reviewLoop: { roundCap: null } }))
    ).toBe(false);
    expect(
      pending(
        sidecar({ extensions: { capDecision: "ask" }, harness: "running" })
      )
    ).toBe(false);
    // Until it is answered the setting stays ask.
    pending(sidecar({ harness: "running" }));
    expect(resolveRepositoryAuthoring(fixture.root).capDecision.setting).toBe(
      "ask"
    );
    // Read-only requests never ask it.
    expect(
      resolveRepositoryAuthoring(fixture.root, { writeCapable: false })
        .capDecisionQuestionPending
    ).toBe(false);
  });
});

describe("round-cap decisions in the ledger", () => {
  test("at a reached cap, ask still asks the user and decide names the decider's requirements", () => {
    const capped = Array.from({ length: 5 }, () => ({
      accepted: true,
      severities: SHOULD_FIX,
      verdict: "findings" as const,
    }));
    const asked = reviewLoopStatus(capped, REVIEW_LOOP_DEFAULTS);
    expect(asked.roundCap).toBe("reached");
    expect(asked.message).toContain(
      "stop and ask the user whether to ship with the open findings filed as issues, change the design, or keep reviewing"
    );
    const decided = reviewLoopStatus(capped, REVIEW_LOOP_DEFAULTS, {
      decider: DECIDE.decider,
      decision: null,
      problem: null,
      rejected: null,
      setting: "decide",
      waiting: null,
    });
    expect(decided.message).not.toContain("stop and ask the user");
    for (const requirement of [
      "start a fresh agent instance in codex running its fastest model that is still strong at reasoning at medium effort",
      "wrote none of this proposal's commits and is not this run's controller",
      "the change's goal (the user's request and the proposal's purpose), the open findings with their severities, a summary of the diff, the repository's threat model",
      "`proposal record-decision`",
      "one-line override",
      "It grants no push, merge, deploy, migration, or install authority and never skips a review.",
    ]) {
      expect(decided.message).toContain(requirement);
    }
    // A decide that cannot be carried out asks, and says why.
    expect(
      reviewLoopStatus(capped, REVIEW_LOOP_DEFAULTS, {
        decider: {
          ...DECIDE.decider,
          harness: "unknown",
          status: "unresolved",
        } as never,
        decision: null,
        problem: "no decider agent can be resolved",
        rejected: null,
        setting: "decide",
        waiting: null,
      }).message
    ).toContain(
      "The round-cap decision is decide, but no decider agent can be resolved: stop and ask the user"
    );
  });

  test("records a decision only from an independent decider at a reached cap, and reports it next to the loop", () => {
    const early = capRun(4);
    expect(() => decideAt(early)).toThrow("round-cap-not-reached");
    const run = capRun(5, BLOCKING);
    expect(() =>
      decideAt(run, {}, { authoring: stubAuthoring(ASK_CAP_DECISION) })
    ).toThrow("cap-decision-ask");
    // An author, the recording instance, or a decider without a model ID.
    expect(() =>
      decideAt(run, {
        decider: { ...DECIDER_C, instance: "instance-a", session: "other" },
      })
    ).toThrow("decider-is-author");
    expect(() =>
      decideAt(run, {
        decider: { ...DECIDER_C, instance: null, session: "controller-thread" },
      })
    ).toThrow("decider-is-controller");
    expect(() =>
      decideAt(run, { decider: { ...DECIDER_C, agent: FAST_CAPABLE } })
    ).toThrow("decider-identity-missing");
    expect(() =>
      decideAt(run, {
        decider: { ...DECIDER_C, instance: null, session: null },
      })
    ).toThrow("independence-unproven");
    // The receipt's outcome must be one its clause allows.
    expect(() => decideAt(run, { outcome: "ship-with-issues" })).toThrow(
      "receipt.outcome must be an outcome its clause allows"
    );
    // Shipping past a blocking finding goes to the user.
    expect(() =>
      decideAt(run, { clause: "outside-goal", outcome: "ship-with-issues" })
    ).toThrow("blocking-open");
    expect(
      readCapDecisions(readReviewLedger(commonDirectory(run.root)).ledger)
    ).toEqual({ decisions: {}, errors: [] });
    const decisionId = randomUUID();
    const recorded = decideAt(run, {}, { decisionId });
    expect(recorded).toMatchObject({
      decision: {
        clause: "inside-goal",
        decider: DECIDER_C,
        decisionId,
        effort: "medium",
        headRevision: run.commit,
        outcome: "fix",
        recordedBy: {
          harness: "codex",
          instance: null,
          session: "controller-thread",
        },
        requested: { effort: "medium", harness: "codex", model: FAST_CAPABLE },
      },
      disclosure: null,
      status: "recorded",
    });
    expect(recorded.next).toStartWith(
      "Fix the open findings and review again in this turn"
    );
    // Idempotent on its id; a different payload or a second decision for the
    // same round is refused.
    expect(decideAt(run, {}, { decisionId }).status).toBe("unchanged");
    expect(() =>
      decideAt(run, { reason: "Something else." }, { decisionId })
    ).toThrow("decision-conflict");
    expect(() => decideAt(run)).toThrow("decision-conflict");
    // initialize reports it next to the loop, with the step to carry out.
    const reviewer = resolveReviewer({
      authoring: stubAuthoring(),
      head: run.commit,
      proposalId: PROPOSAL,
      repositoryRoot: run.author,
    });
    expect(reviewer.capDecision).toBe("decide");
    expect(reviewer.capDecider).toEqual(DECIDE.decider);
    expect(reviewer.capDecisions.map((entry) => entry.decisionId)).toEqual([
      decisionId,
    ]);
    expect(reviewer.loop?.message).toContain(
      `Decision ${decisionId} for this round (inside-goal, by model-gamma in codex): fix the open findings and review again.`
    );
    // The ledger stays valid by the rules every runtime since 0.32.0 applies,
    // and by its packaged schema.
    const ledger = readReviewLedger(commonDirectory(run.root));
    expect(ledger.state).toBe("valid");
    expect(validateReviewLedger(ledger.ledger).reason).toBeNull();
    expect(() =>
      validateSchemaDocument("review-ledger", ledgerSchema, ledger.ledger)
    ).not.toThrow();
  });

  test("a retry stays unchanged in storage, but its next step follows a fresh check of the setting and the latest round", () => {
    const run = capRun(5);
    const decisionId = randomUUID();
    decideAt(run, {}, { decisionId });
    const path = reviewLedgerPath(commonDirectory(run.root));
    const stored = readFileSync(path, "utf8");
    expect(decideAt(run, {}, { decisionId })).toMatchObject({
      currentValidity: { reason: null, valid: true },
      status: "unchanged",
    });
    // The setting turned to ask since: the old decision is not carried out.
    const asked = decideAt(
      run,
      {},
      { authoring: stubAuthoring(ASK_CAP_DECISION), decisionId }
    );
    expect(asked.status).toBe("unchanged");
    expect(asked.currentValidity.valid).toBe(false);
    expect(asked.currentValidity.reason).toStartWith("cap-decision-ask");
    expect(asked.next).toStartWith(
      `Decision ${decisionId} is recorded but no longer applies, so do not carry it out: cap-decision-ask:`
    );
    expect(asked.next).toContain("ask the user whether to ship");
    expect(asked.next.toLowerCase()).not.toContain("fix the open findings");
    expect(readFileSync(path, "utf8")).toBe(stored);
    // A later round reports a blocking finding: shipping with issues is not
    // carried out, and the new round gets its own decision.
    const shipped = randomUUID();
    const later = capRun(5);
    const ship = { clause: "outside-goal", outcome: "ship-with-issues" };
    decideAt(later, ship, { decisionId: shipped });
    const blocking = later.round(BLOCKING);
    const laterPath = reviewLedgerPath(commonDirectory(later.root));
    const laterStored = readFileSync(laterPath, "utf8");
    const retried = decideAt(later, ship, { decisionId: shipped });
    expect(retried.status).toBe("unchanged");
    expect(retried.currentValidity).toEqual({
      reason: `round-superseded: round ${blocking} came after the round it answers and needs its own decision; start a fresh decider as initialize's reviewer.loop says, and record its answer under a new decision id.`,
      valid: false,
    });
    expect(retried.next).toStartWith(
      `Decision ${shipped} is recorded but no longer applies, so do not carry it out: round-superseded:`
    );
    expect(retried.next.toLowerCase()).not.toContain(
      "file the open findings as issues"
    );
    expect(readFileSync(laterPath, "utf8")).toBe(laterStored);
  });

  test("initialize gives a decision's step only when the gate passes it: a newer head or a decider later attested as an author leave it history", () => {
    const reviewerAt = (capped: CapRun, head: string) =>
      resolveReviewer({
        authoring: stubAuthoring(),
        head,
        proposalId: PROPOSAL,
        repositoryRoot: capped.author,
      });
    const ship = { clause: "outside-goal", outcome: "ship-with-issues" };
    const run = capRun(5);
    const shipped = randomUUID();
    decideAt(run, ship, { decisionId: shipped });
    const applies = reviewerAt(run, run.commit);
    expect(applies.currentCapDecision).toEqual({
      decisionId: shipped,
      reason: null,
      valid: true,
    });
    expect(applies.loop?.message).toContain("Carry it out in this turn");
    // A newer head, recorded but not reviewed: the decision answers the old
    // head's round, so it is not carried out at either head.
    const newer = run.advance();
    for (const head of [newer, run.commit]) {
      const stale = reviewerAt(run, head);
      expect(stale.capDecisions.map((entry) => entry.decisionId)).toEqual([
        shipped,
      ]);
      expect(stale.currentCapDecision).toMatchObject({
        decisionId: shipped,
        valid: false,
      });
      expect(stale.currentCapDecision?.reason).toStartWith("stale-head:");
      expect(stale.loop?.roundCap).toBe("reached");
      expect(stale.loop?.message).toContain(
        `Decision ${shipped} is recorded but no longer applies, so do not carry it out: stale-head:`
      );
      expect(stale.loop?.message).not.toContain("Carry it out");
      expect(stale.loop?.message).not.toContain("file the open findings");
    }
    // The retry reports the same verdict initialize does.
    expect(
      decideAt(run, ship, { decisionId: shipped }).currentValidity.reason
    ).toStartWith("stale-head:");
    // An attestation names the decider an author after it decided.
    const later = capRun(5);
    const fixed = randomUUID();
    decideAt(later, {}, { decisionId: fixed });
    attestCommits({
      agent: DECIDER_C.agent as string,
      commits: [later.commit],
      environment: { CODEX_THREAD_ID: DECIDER_C.session as string },
      instance: DECIDER_C.instance as string,
      // The worktree's registered agent id, which is never compared.
      logicalId: "author-a",
      repositoryPath: later.author,
    });
    const retried = decideAt(later, {}, { decisionId: fixed });
    expect(retried.currentValidity.valid).toBe(false);
    expect(retried.currentValidity.reason).toStartWith("decider-is-author:");
    const asked = `Decision ${fixed} is recorded but no longer applies, so do not carry it out (decider-is-author); its round keeps that decision and gets no other, so ask the user whether to ship`;
    expect(retried.next).toStartWith(asked);
    const reviewer = reviewerAt(later, later.commit);
    expect(reviewer.currentCapDecision).toMatchObject({
      decisionId: fixed,
      valid: false,
    });
    expect(reviewer.loop?.message).toContain(asked);
    expect(reviewer.loop?.message).not.toContain("Carry it out");
    expect(reviewer.loop?.message).not.toContain("fix the open findings");
  });

  test("a delayed review of an older head never supplies the grades: record-decision refuses it, and initialize gives no step from it", () => {
    const run = capRun(5);
    // A newer head whose review reports a blocking finding.
    const newer = run.advance();
    run.round(BLOCKING, newer);
    // A delayed review of the older head arrives with a should-fix finding:
    // it is recorded, not accepted, and still counts as a round.
    const delayed = run.round(SHOULD_FIX, run.commit);
    const { ledger } = readReviewLedger(commonDirectory(run.root));
    expect(
      ledger.proposals[PROPOSAL]?.attempts.find(
        (attempt) => attempt.attemptId === delayed
      )
    ).toMatchObject({ acceptanceReason: "stale-head", accepted: false });
    const ship = { clause: "outside-goal", outcome: "ship-with-issues" };
    for (const overrides of [ship, {}]) {
      expect(() => decideAt(run, overrides, { head: newer })).toThrow(
        `stale-round: the latest review round, ${delayed}, read ${run.commit}, not ${newer}`
      );
    }
    expect(
      readCapDecisions(readReviewLedger(commonDirectory(run.root)).ledger)
    ).toEqual({ decisions: {}, errors: [] });
    const reviewerAt = () =>
      resolveReviewer({
        authoring: stubAuthoring(),
        head: newer,
        proposalId: PROPOSAL,
        repositoryRoot: run.author,
      });
    const waiting = reviewerAt();
    expect(waiting.currentCapDecision).toBeNull();
    expect(waiting.loop?.message).toContain(
      `The round-cap decision is decide, but the latest round cannot be decided yet: stale-round: the latest review round, ${delayed}`
    );
    expect(waiting.loop?.message).not.toContain("start a fresh agent instance");
    // A decision an earlier runtime recorded for that round is history: its
    // retry and initialize both refuse to carry it out.
    const shipped = randomUUID();
    const common = commonDirectory(run.root);
    withLoopStateLock(common, "test", () => {
      const current = readReviewLedger(common).ledger;
      current.extensions = {
        ...current.extensions,
        capDecisions: {
          [PROPOSAL]: [
            {
              ...decisionReceipt(ship),
              decisionId: shipped,
              headRevision: newer,
              recordedAt: new Date().toISOString(),
              recordedBy: {
                agent: null,
                harness: "codex",
                instance: null,
                session: "controller-thread",
              },
              requested: {
                effort: "medium",
                harness: "codex",
                model: FAST_CAPABLE,
              },
              roundAttemptId: delayed,
            },
          ],
        },
      };
      writeReviewLedger(heldLoopLock(common, "test"), current);
    });
    const retried = decideAt(run, ship, { decisionId: shipped, head: newer });
    expect(retried.status).toBe("unchanged");
    expect(retried.currentValidity.valid).toBe(false);
    expect(retried.currentValidity.reason).toStartWith("stale-round:");
    expect(retried.next).toStartWith(
      `Decision ${shipped} is recorded but no longer applies, so do not carry it out: stale-round:`
    );
    const history = reviewerAt();
    expect(history.capDecisions.map((entry) => entry.decisionId)).toEqual([
      shipped,
    ]);
    expect(history.currentCapDecision).toMatchObject({
      decisionId: shipped,
      valid: false,
    });
    expect(history.loop?.message).not.toContain("Carry it out");
    expect(history.loop?.message).not.toContain("file the open findings");
    // Reviewing the newer head again gives a round its grades can decide:
    // the blocking finding sends shipping to the user.
    run.round(BLOCKING, newer);
    expect(() => decideAt(run, ship, { head: newer })).toThrow("blocking-open");
    expect(decideAt(run, {}, { head: newer }).status).toBe("recorded");
  });

  test("a decider that ran another model in the configured harness is disclosed; a sentinel or the same model ID is not", () => {
    const run = capRun(5);
    const configured = (harness: string, model: string) =>
      stubAuthoring({
        ...DECIDE,
        decider: { ...DECIDE.decider, harness, model, status: "resolved" },
      } as ResolvedCapDecision);
    const decisionId = randomUUID();
    const substituted = decideAt(
      run,
      {},
      { authoring: configured("codex", "model-delta"), decisionId }
    );
    expect(substituted.disclosure).toBe(
      "Configured model-delta in codex; the decider reported model-gamma in codex."
    );
    // A retry repeats the disclosure from the stored decision.
    expect(
      decideAt(
        run,
        {},
        { authoring: configured("codex", "model-delta"), decisionId }
      ).disclosure
    ).toBe(substituted.disclosure);
    // The same model ID, spelled with a provider prefix and other case.
    run.round();
    expect(
      decideAt(
        run,
        {},
        { authoring: configured("codex", "provider/Model-Gamma") }
      ).disclosure
    ).toBeNull();
    // Another harness is disclosed whatever the model.
    run.round();
    expect(
      decideAt(run, {}, { authoring: configured("claude-code", FAST_CAPABLE) })
        .disclosure
    ).toBe(
      `Configured ${FAST_CAPABLE} in claude-code; the decider reported model-gamma in codex.`
    );
    // A sentinel is the decider's to resolve.
    run.round();
    expect(decideAt(run).disclosure).toBeNull();
  });

  test("allows one automatic redesign per proposal, and each round past the cap gets its own decision", () => {
    const run = capRun(5);
    decideAt(run, { clause: "root-cause", outcome: "redesign" });
    run.round();
    expect(() =>
      decideAt(run, { clause: "root-cause", outcome: "redesign" })
    ).toThrow("redesign-already-chosen");
    // Narrower findings after a redesign mean the work converges: fix them.
    expect(decideAt(run).status).toBe("recorded");
    // A graded round without a blocking finding may ship with issues filed.
    run.round();
    expect(
      decideAt(run, { clause: "outside-goal", outcome: "ship-with-issues" })
        .status
    ).toBe("recorded");
    const { decisions } = readCapDecisions(
      readReviewLedger(commonDirectory(run.root)).ledger
    );
    expect(decisions[PROPOSAL]?.map((entry) => entry.outcome)).toEqual([
      "redesign",
      "fix",
      "ship-with-issues",
    ]);
  });

  test("judges a decider in the controller's bound session per instance, failing closed when either instance is unknown", () => {
    const previous = process.env.CLAUDE_CODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID = "controller-session";
    let run: CapRun;
    try {
      run = capRun(5);
    } finally {
      if (previous === undefined) {
        delete process.env.CLAUDE_CODE_SESSION_ID;
      } else {
        process.env.CLAUDE_CODE_SESSION_ID = previous;
      }
    }
    const inSession = (instance: string | null) => ({
      decider: {
        ...DECIDER_C,
        harness: "claude-code",
        instance,
        session: "controller-session",
      },
    });
    const fromController = {
      environment: { CLAUDE_CODE_SESSION_ID: "controller-session" },
      instance: "controller-instance",
    };
    // Recorded from another session, the bound session's controller
    // instance is unknown, so a decider in it cannot be told apart.
    expect(() => decideAt(run, inSession("decider-c"))).toThrow(
      "independence-unproven"
    );
    // Recorded from the bound session without --instance: the same.
    expect(() =>
      decideAt(run, inSession("decider-c"), {
        environment: fromController.environment,
      })
    ).toThrow("independence-unproven");
    // From the controller's own instance: a decider naming no instance, or
    // that same instance, is refused.
    expect(() => decideAt(run, inSession(null), fromController)).toThrow(
      "independence-unproven"
    );
    expect(() =>
      decideAt(run, inSession("controller-instance"), fromController)
    ).toThrow("decider-is-controller");
    // Neither naming an instance in one session is the same agent.
    expect(() =>
      decideAt(run, inSession(null), {
        environment: fromController.environment,
      })
    ).toThrow("decider-is-controller");
    // A fresh child in the controller's session, with a different instance
    // from the controller's own, is independent.
    expect(
      decideAt(run, inSession("decider-c"), fromController).decision.recordedBy
    ).toMatchObject({
      instance: "controller-instance",
      session: "controller-session",
    });
  });

  test("an author instance stays refused as a decider in any session", () => {
    const run = capRun(5);
    expect(() =>
      decideAt(
        run,
        {
          decider: {
            ...DECIDER_C,
            harness: "claude-code",
            instance: "instance-a",
            session: "session-a",
          },
        },
        { environment: ENV_A, instance: "controller-instance" }
      )
    ).toThrow("decider-is-author");
  });

  test("every write keeps each decision and the other root members exactly; an unreadable member counts no decision and records none", () => {
    const run = capRun(5);
    const first = decideAt(run).decision;
    const common = commonDirectory(run.root);
    const path = reviewLedgerPath(common);
    // Another runtime's root member beside the decisions, written as Simple
    // Changes writes JSON.
    const withMember = readReviewLedger(common).ledger;
    withMember.extensions = { ...withMember.extensions, n: 1 };
    writeFileSync(path, `${JSON.stringify(withMember, null, 2)}\n`);
    // A later write elsewhere in the ledger keeps both exactly.
    run.round();
    const after = readReviewLedger(common).ledger;
    expect(after.extensions?.n).toBe(1);
    expect(readCapDecisions(after).decisions[PROPOSAL]).toEqual([first]);
    // A write that drops or changes a recorded decision is refused.
    withLoopStateLock(common, "test", () => {
      const lock = heldLoopLock(common, "test");
      const dropped = structuredClone(after);
      dropped.extensions = { capDecisions: {}, n: 1 };
      expect(() => writeReviewLedger(lock, dropped)).toThrow(
        "drops or changes ledger.extensions.capDecisions"
      );
      const changed = structuredClone(after);
      changed.extensions = { ...changed.extensions, n: 2 };
      expect(() => writeReviewLedger(lock, changed)).toThrow(
        "drops or changes ledger.extensions"
      );
    });
    // An unreadable member: the ledger still reads, no decision counts, the
    // loop asks the user, and nothing more is recorded.
    const broken = structuredClone(after);
    broken.extensions = { capDecisions: { [PROPOSAL]: [{ outcome: "fix" }] } };
    writeFileSync(path, `${JSON.stringify(broken, null, 2)}\n`);
    const state = readReviewLedger(common);
    expect(state.state).toBe("valid");
    expect(readCapDecisions(state.ledger).errors.length).toBeGreaterThan(0);
    const reviewer = resolveReviewer({
      authoring: stubAuthoring(),
      head: run.commit,
      proposalId: PROPOSAL,
      repositoryRoot: run.author,
    });
    expect(reviewer.capDecisions).toEqual([]);
    expect(reviewer.loop?.message).toContain(
      "the recorded decisions cannot be read"
    );
    expect(reviewer.loop?.message).toContain("stop and ask the user");
    expect(() => decideAt(run)).toThrow("cap-decisions-unreadable");
  });

  test("the writer only appends decisions: each keeps its proposal and position", () => {
    const run = capRun(5);
    decideAt(run, { clause: "root-cause", outcome: "redesign" });
    run.round();
    decideAt(run);
    const common = commonDirectory(run.root);
    const recorded = readReviewLedger(common).ledger;
    const lists = () => {
      const ledger = structuredClone(recorded);
      const decisions = (ledger.extensions as Record<string, unknown>)
        .capDecisions as Record<string, Record<string, unknown>[]>;
      return { decisions, ledger };
    };
    const OTHER = "group/project!30";
    withLoopStateLock(common, "test", () => {
      const lock = heldLoopLock(common, "test");
      // Moved, unchanged, to another proposal.
      const moved = lists();
      const [first, second] = moved.decisions[PROPOSAL] as [
        Record<string, unknown>,
        Record<string, unknown>,
      ];
      moved.decisions[PROPOSAL] = [second];
      moved.decisions[OTHER] = [first];
      expect(() => writeReviewLedger(lock, moved.ledger)).toThrow(
        `drops or changes ledger.extensions.capDecisions.${PROPOSAL}[0]`
      );
      // Reordered within its proposal.
      const reordered = lists();
      reordered.decisions[PROPOSAL] = [second, first];
      expect(() => writeReviewLedger(lock, reordered.ledger)).toThrow(
        "drops or changes ledger.extensions.capDecisions"
      );
      // A new decision placed before the recorded ones.
      const fresh = {
        ...second,
        decisionId: randomUUID(),
        roundAttemptId: randomUUID(),
      };
      const inserted = lists();
      inserted.decisions[PROPOSAL] = [fresh, first, second];
      expect(() => writeReviewLedger(lock, inserted.ledger)).toThrow(
        "drops or changes ledger.extensions.capDecisions"
      );
      // Appended at the end of a list, or as a new proposal's list: kept.
      const appended = lists();
      appended.decisions[PROPOSAL] = [first, second, fresh];
      appended.decisions[OTHER] = [
        { ...first, decisionId: randomUUID(), roundAttemptId: randomUUID() },
      ];
      writeReviewLedger(lock, appended.ledger);
    });
    expect(
      Object.keys(readCapDecisions(readReviewLedger(common).ledger).decisions)
    ).toEqual([PROPOSAL, OTHER]);
  });

  test("proposal record-decision records from the command line, and initialize reports the setting and the decision", () => {
    const run = capRun(5);
    const config = mkdtempSync(join(tmpdir(), "simple-changes-cap-config-"));
    writeFileSync(
      join(run.root, REPOSITORY_AUTHORING_FILENAME),
      `${JSON.stringify(
        sidecar(
          {
            extensions: {
              capDecider: {
                effort: "medium",
                harness: "codex",
                model: FAST_CAPABLE,
              },
              capDecision: "decide",
            },
            harness: "codex",
          },
          { codex: { model: "model-beta" } }
        ),
        null,
        2
      )}\n`
    );
    const environment = {
      ...process.env,
      ...CONTROLLER_ENV,
      SIMPLE_CHANGES_CONFIG_DIR: config,
      SIMPLE_CHANGES_HARNESS_ROOTS: config,
      SIMPLE_CHANGES_SKILL_ROOTS: "",
    };
    const cli = (args: string[]) => {
      const result = spawnSync([process.execPath, cliPath, ...args], {
        cwd: run.root,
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
    const receiptPath = join(config, "decision.json");
    writeFileSync(receiptPath, JSON.stringify(decisionReceipt()));
    const decisionId = randomUUID();
    const decide = (extra: string[] = []) =>
      cli([
        "proposal",
        "record-decision",
        "--proposal",
        PROPOSAL,
        "--head",
        run.commit,
        "--decision-id",
        decisionId,
        "--receipt",
        receiptPath,
        ...extra,
        "--repo",
        run.author,
      ]);
    // A request can turn the saved decide into ask, so nothing is recorded.
    const askPath = join(config, "ask.json");
    writeFileSync(
      askPath,
      JSON.stringify(
        sidecar({ extensions: { capDecision: "ask" }, harness: "codex" })
      )
    );
    const refused = decide(["--authoring-request", `@${askPath}`]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("cap-decision-ask");
    // The refusal log counts it under the gate's own reason code.
    expect(
      readRefusalLog(locateRepository(run.root).repository.commonGitDirectory)
        .entries
    ).toEqual([
      expect.objectContaining({
        command: "proposal record-decision",
        exitCode: refused.exitCode,
        guard: "cap-decision-ask",
      }),
    ]);
    const recorded = decide();
    expect(recorded.stderr).toBe("");
    expect(recorded.exitCode).toBe(0);
    expect(recorded.stdout).toContain(
      `Recorded round-cap decision ${decisionId}`
    );
    expect(recorded.stdout).toContain(
      "fix (inside-goal), by model-gamma in codex"
    );
    const status = cli([
      "initialize",
      "--mode",
      "integrate",
      "--proposal",
      PROPOSAL,
      "--head",
      run.commit,
      "--agent-id",
      "controller",
      "--json",
      "--repo",
      run.root,
    ]);
    expect(status.stderr).toBe("");
    expect(status.exitCode).toBe(0);
    const parsed = JSON.parse(status.stdout) as {
      authoringCapDecisionQuestion: unknown;
      reviewer: {
        capDecider: unknown;
        capDecision: string;
        capDecisions: { decisionId: string }[];
        currentCapDecision: unknown;
        loop: { message: string; roundCap: string };
      };
    };
    expect(parsed.authoringCapDecisionQuestion).toBeNull();
    expect(parsed.reviewer.capDecision).toBe("decide");
    expect(parsed.reviewer.capDecider).toMatchObject({
      harness: "codex",
      model: FAST_CAPABLE,
      origin: "configured",
    });
    expect(
      parsed.reviewer.capDecisions.map((entry) => entry.decisionId)
    ).toEqual([decisionId]);
    expect(parsed.reviewer.currentCapDecision).toEqual({
      decisionId,
      reason: null,
      valid: true,
    });
    expect(parsed.reviewer.loop.roundCap).toBe("reached");
    expect(parsed.reviewer.loop.message).toContain(`Decision ${decisionId}`);
    // An existing sidecar that keeps a round cap and records no capDecision
    // gets the question once per run; the decision then asks again.
    writeFileSync(
      join(run.root, REPOSITORY_AUTHORING_FILENAME),
      `${JSON.stringify(
        sidecar({ harness: "codex" }, { codex: { model: "model-beta" } }),
        null,
        2
      )}\n`
    );
    const pending = JSON.parse(
      cli([
        "initialize",
        "--mode",
        "integrate",
        "--proposal",
        PROPOSAL,
        "--head",
        run.commit,
        "--agent-id",
        "controller",
        "--json",
        "--repo",
        run.root,
      ]).stdout
    ) as {
      authoringCapDecisionQuestion: {
        choices: { recommended: boolean; value: string }[];
        id: string;
      };
      reviewer: { capDecision: string; loop: { message: string } };
    };
    expect(pending.authoringCapDecisionQuestion.id).toBe(
      "authoring-cap-decision"
    );
    expect(
      pending.authoringCapDecisionQuestion.choices.map((choice) => choice.value)
    ).toEqual(["decide:codex", "ask", "specific"]);
    expect(pending.reviewer.capDecision).toBe("ask");
    expect(pending.reviewer.loop.message).toContain("stop and ask the user");
  });
});

describe("the review-loop rule block", () => {
  // The block 0.31.0 to 0.33.0 wrote, which always asks the user at the cap.
  const OLDER_RULE = [
    "<!-- simple-changes:review-loop:start -->",
    "In Simple Changes runs, review in rounds at the exact head, with the reviewer, efforts, and limits from the authoring preferences that `simple-changes initialize` reports. Have the reviewer grade each finding blocking, should-fix, or nit, and record the grades; which findings escalate later reviews follows the preferences (by default only blocking and should-fix ones). After the first round, review the fixes, the boundary they protect, and what they touched, then run one full review at the final head before merge. Tell the reviewer which findings the user deferred or accepted. When `initialize` says the convergence check is due and the findings sit in one area, stop patching and question the approach; when it says the round cap is reached, ask the user whether to ship with the open findings filed as issues, change the design, or keep reviewing.",
    "<!-- simple-changes:review-loop:end -->",
  ].join("\n");

  test("asks the user at the cap only under the default setting, and an older copy reads as stale", () => {
    const block = renderInstructionRule("review-loop");
    expect(block).toContain(
      "Findings inside the change's goal are part of the work: fix them without asking, at any round."
    );
    expect(block).toContain(
      'under the default round-cap setting, ask the user whether to ship with the open findings filed as issues, change the design, or keep reviewing; under `capDecision: "decide"`, have the fresh agent instance it names decide by the rubric, record the decision, carry it out in the same turn, and tell the user why with a one-line override.'
    );
    expect(block).toContain(
      "A decision never grants push, merge, deploy, migration, or install authority and never skips a review."
    );
    expect(block).not.toContain(
      "when it says the round cap is reached, ask the user"
    );
    const fixture = repository();
    const file = join(fixture.root, "AGENTS.md");
    writeFileSync(file, `# Agents\n\n${OLDER_RULE}\n`);
    const target = locateInstructionTarget(file, fixture.root);
    expect(inspectInstructionRule(target, "review-loop")).toBe("stale");
    writeInstructionRule(target, "review-loop");
    expect(inspectInstructionRule(target, "review-loop")).toBe("current");
    expect(readFileSync(file, "utf8")).toBe(`# Agents\n\n${block}\n`);
  });
});
