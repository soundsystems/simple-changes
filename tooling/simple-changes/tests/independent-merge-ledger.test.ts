import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "../../../skills/simple-changes/scripts/lib/hash.ts";
import {
  consumeIndependentMergeTicket as consumeTicket,
  issueIndependentMergeTicket as issueTicket,
} from "../../../skills/simple-changes/scripts/lib/independent-merge-ledger.ts";
import {
  emptyReviewLedger,
  headCoverage,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import { createTestRepository, git } from "./helpers.ts";

const fixtureClock = () => 1000;
const issueIndependentMergeTicket = (
  directory: string,
  inspect: Parameters<typeof issueTicket>[1],
  clock = fixtureClock
) => issueTicket(directory, inspect, clock);
const consumeIndependentMergeTicket = (
  directory: string,
  id: string,
  inspect: Parameters<typeof consumeTicket>[2],
  clock = fixtureClock
) => consumeTicket(directory, id, inspect, clock);

const snapshot = (
  repository: string,
  target: string,
  head: string,
  commits: string[]
) => {
  const ledger = emptyReviewLedger();
  for (const sha of commits) {
    ledger.attestations[sha] = [
      {
        agent: "model",
        harness: "codex",
        instance: "author",
        logicalId: "author",
        recordedAt: "2026-01-01T00:00:00Z",
        session: "author",
      },
    ];
  }
  const { authorsDigest } = headCoverage(ledger, commits);
  return {
    binding: {
      checkout: repository,
      ciEvidence: "ci-digest",
      controllerSession: "controller-1",
      executorSession: "executor-1",
      head,
      holdEvidence: "hold-digest",
      proposal: "proposal-1",
      reviewEvidence: "review-digest",
      run: "run-1",
      shipmentUnit: "unit-1",
      target,
      targetRef: "refs/heads/main",
    },
    coverage: {
      head,
      ledger: {
        ...ledger,
        proposals: {
          "proposal-1": {
            attempts: [],
            heads: {
              [head]: {
                authorsDigest,
                base: target,
                commits,
                copyAuthors: [],
                gaps: {},
                unattributed: [],
                waivers: [],
              },
            },
          },
        },
      },
      proposal: "proposal-1",
      repository,
      target,
      waiverId: null,
    },
    evidence: {
      action: "provider-merge",
      checkoutMatches: true,
      ciCurrent: true,
      controllerMatches: true,
      effectiveMode: "ship",
      expiresAtMs: 2000,
      headMatches: true,
      holdClear: true,
      independent: true,
      legacyContinuationAudited: false,
      proposalMatches: true,
      reviewCurrent: true,
      scopeMatches: true,
      targetGuard: "atomic-expected-target",
      targetMatches: true,
    },
    executor: {
      agent: null,
      harness: null,
      instance: null,
      session: "executor-1",
    },
    reviewer: {
      agent: null,
      harness: null,
      instance: null,
      session: "reviewer-1",
    },
  } satisfies ReturnType<Parameters<typeof issueIndependentMergeTicket>[1]>;
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

const ledger = () => {
  const { root, cleanup } = createTestRepository();
  cleanups.push(cleanup);
  const target = git(root, ["rev-parse", "HEAD"]);
  const commit = (parent: string) =>
    git(root, ["commit-tree", "HEAD^{tree}", "-p", parent, "-m", "fixture"]);
  const first = commit(target);
  const head = commit(first);
  return {
    directory: join(root, ".git"),
    fixture: () => snapshot(root, target, head, [first, head]),
    partial: () => snapshot(root, target, head, [head]),
  };
};

test("a matching digest of an incomplete inventory cannot qualify either handoff step", () => {
  const { directory, fixture, partial } = ledger();
  const id = issueIndependentMergeTicket(directory, fixture);
  expect(() => issueIndependentMergeTicket(directory, partial)).toThrow(
    "historical-authors-not-current"
  );
  expect(() => consumeIndependentMergeTicket(directory, id, partial)).toThrow(
    "historical-authors-not-current"
  );
});

const LOCK_MESSAGE = /lock/i;
test("binds fresh evidence and excludes another contender while spending", () => {
  const { directory, fixture } = ledger();
  const id = issueIndependentMergeTicket(directory, fixture);
  expect(
    consumeIndependentMergeTicket(directory, id, () => {
      expect(() =>
        consumeIndependentMergeTicket(directory, id, fixture)
      ).toThrow(LOCK_MESSAGE);
      return fixture();
    })
  ).toEqual(fixture().binding);
  expect(() => consumeIndependentMergeTicket(directory, id, fixture)).toThrow(
    "handoff-used"
  );
});

test.each([
  "controllerSession",
  "executorSession",
  "shipmentUnit",
  "proposal",
  "head",
  "target",
  "reviewEvidence",
  "ciEvidence",
  "holdEvidence",
] as const)("does not spend the ticket when %s changes", (key) => {
  const { directory, fixture } = ledger();
  const id = issueIndependentMergeTicket(directory, fixture);
  expect(() =>
    consumeIndependentMergeTicket(directory, id, () => {
      const observed = fixture();
      return {
        ...observed,
        binding: { ...observed.binding, [key]: "changed" },
      };
    })
  ).toThrow("handoff-binding-changed");
  expect(consumeIndependentMergeTicket(directory, id, fixture)).toEqual(
    fixture().binding
  );
});

test("consumption honors a shorter freshly observed expiration", () => {
  const { directory, fixture } = ledger();
  const id = issueIndependentMergeTicket(directory, fixture);
  const freshlyExpired = () => {
    const observed = fixture();
    return {
      ...observed,
      evidence: { ...observed.evidence, expiresAtMs: fixtureClock() },
    };
  };
  expect(() =>
    consumeIndependentMergeTicket(directory, id, freshlyExpired)
  ).toThrow("handoff-expired");
  expect(consumeIndependentMergeTicket(directory, id, fixture)).toEqual(
    fixture().binding
  );
});

test.each([Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN])(
  "never spends when the independently refreshed deadline is nonfinite (%s)",
  (expiresAtMs) => {
    const { directory, fixture } = ledger();
    const id = issueIndependentMergeTicket(directory, fixture);
    expect(() =>
      consumeIndependentMergeTicket(directory, id, () => {
        const observed = fixture();
        return { ...observed, evidence: { ...observed.evidence, expiresAtMs } };
      })
    ).toThrow("handoff-expired");
    expect(consumeIndependentMergeTicket(directory, id, fixture)).toEqual(
      fixture().binding
    );
  }
);

test("does not issue or spend a ticket after a backwards clock sample", () => {
  const { directory, fixture } = ledger();
  const issueTimes = [1000, 999];
  expect(() =>
    issueIndependentMergeTicket(
      directory,
      fixture,
      () => issueTimes.shift() ?? 999
    )
  ).toThrow("handoff-expired");
  const id = issueIndependentMergeTicket(directory, fixture);
  const consumeTimes = [1000, 999];
  expect(() =>
    consumeIndependentMergeTicket(
      directory,
      id,
      fixture,
      () => consumeTimes.shift() ?? 999
    )
  ).toThrow("handoff-expired");
  expect(consumeIndependentMergeTicket(directory, id, fixture)).toEqual(
    fixture().binding
  );
});

test("a durable ticket that outlasts its expiration is spent but returns no authority", () => {
  const { directory, fixture } = ledger();
  const id = issueIndependentMergeTicket(directory, fixture);
  const times = [1000, 1500, 2000];
  expect(() =>
    consumeIndependentMergeTicket(
      directory,
      id,
      fixture,
      () => times.shift() ?? 2000
    )
  ).toThrow("handoff-expired");
  expect(() => consumeIndependentMergeTicket(directory, id, fixture)).toThrow(
    "handoff-used"
  );
});

test("a partial clock rollback after durable spending withholds authority", () => {
  const { directory, fixture } = ledger();
  const id = issueIndependentMergeTicket(directory, fixture);
  const times = [1000, 1700, 1500];
  expect(() =>
    consumeIndependentMergeTicket(
      directory,
      id,
      fixture,
      () => times.shift() ?? 1500
    )
  ).toThrow("handoff-expired");
  expect(() => consumeIndependentMergeTicket(directory, id, fixture)).toThrow(
    "handoff-used"
  );
});

test("directory persistence failure withholds authority and preserves the spend marker", () => {
  const { directory, fixture } = ledger();
  const id = issueIndependentMergeTicket(directory, fixture);
  const unavailable = () => {
    throw new Error("directory sync unavailable");
  };
  expect(() =>
    consumeTicket(directory, id, fixture, () => 1000, unavailable)
  ).toThrow("directory sync unavailable");
  expect(() => consumeIndependentMergeTicket(directory, id, fixture)).toThrow(
    "handoff-used"
  );
});

const HASHED_AUDIT_FILE = /^ticket-v2-[0-9a-f]{64}$/u;

test.each(["directory-sync", "clock-rollback"] as const)(
  "failed issuance (%s) leaves only an unusable digest on disk",
  (failure) => {
    const { directory, fixture } = ledger();
    const audit = join(directory, "simple-changes", "independent-merge");
    const samples = [1000, 1500, 1400];
    if (failure === "directory-sync") {
      expect(() =>
        issueTicket(directory, fixture, fixtureClock, () => {
          throw new Error("directory sync unavailable");
        })
      ).toThrow("directory sync unavailable");
    } else {
      expect(() =>
        issueTicket(directory, fixture, () => samples.shift() ?? 1400)
      ).toThrow("handoff-expired");
    }
    const names = readdirSync(audit);
    expect(names).toHaveLength(1);
    const [stored] = names;
    expect(stored).toMatch(HASHED_AUDIT_FILE);
    expect(() =>
      consumeIndependentMergeTicket(directory, stored ?? "", fixture)
    ).toThrow("handoff-id-invalid");
    const apparentToken = stored?.slice("ticket-v2-".length) ?? "";
    expect(() =>
      consumeIndependentMergeTicket(directory, apparentToken, fixture)
    ).toThrow("handoff-record-invalid");
  }
);

test("only a successfully returned nonce resolves its durable ticket", () => {
  const { directory, fixture } = ledger();
  const audit = join(directory, "simple-changes", "independent-merge");
  const id = issueIndependentMergeTicket(directory, fixture);
  const filename = `ticket-v2-${sha256(id)}`;
  expect(readdirSync(audit)).toEqual([filename]);
  expect(readFileSync(join(audit, filename), "utf8")).not.toContain(id);
  expect(consumeIndependentMergeTicket(directory, id, fixture)).toEqual(
    fixture().binding
  );
  expect(readdirSync(audit).sort()).toEqual([filename, `${filename}.spent`]);
});

test("refuses degraded provider capability before issuance or consumption", () => {
  const { directory, fixture } = ledger();
  const sourceOnly = () => {
    const observed = fixture();
    return {
      ...observed,
      evidence: { ...observed.evidence, targetGuard: "source-only" as const },
    };
  };
  expect(() => issueIndependentMergeTicket(directory, sourceOnly)).toThrow(
    "atomic-target-unavailable"
  );
  const id = issueIndependentMergeTicket(directory, fixture);
  expect(() =>
    consumeIndependentMergeTicket(directory, id, sourceOnly)
  ).toThrow("atomic-target-unavailable");
});
