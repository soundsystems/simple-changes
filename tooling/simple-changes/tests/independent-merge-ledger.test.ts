import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  consumeIndependentMergeTicket as consumeTicket,
  issueIndependentMergeTicket as issueTicket,
} from "../../../skills/simple-changes/scripts/lib/independent-merge-ledger.ts";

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

const fixture = () =>
  ({
    binding: {
      checkout: "registered-path",
      ciEvidence: "ci-digest",
      controllerSession: "controller-1",
      executorSession: "executor-1",
      head: "head",
      holdEvidence: "hold-digest",
      proposal: "proposal-1",
      reviewEvidence: "review-digest",
      run: "run-1",
      shipmentUnit: "unit-1",
      target: "target",
      targetRef: "refs/heads/main",
    },
    coverage: {
      head: "head",
      ledger: {
        attestations: {},
        proposals: {
          "proposal-1": {
            attempts: [],
            heads: {
              head: {
                authorsDigest: "",
                base: "target",
                commits: [],
                copyAuthors: [],
                gaps: {},
                unattributed: [],
                waivers: [],
              },
            },
          },
        },
        replays: {},
        schemaVersion: 1 as const,
      },
      proposal: "proposal-1",
      repository: "",
      target: "target",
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
  }) satisfies ReturnType<Parameters<typeof issueIndependentMergeTicket>[1]>;

const ledger = () => {
  const directory = mkdtempSync(join(tmpdir(), "sc54-ticket-"));
  execFileSync("git", ["init", "--quiet", directory]);
  return join(directory, ".git");
};

const LOCK_MESSAGE = /lock/i;
test("binds fresh evidence and excludes another contender while spending", () => {
  const directory = ledger();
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
  const directory = ledger();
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
  const directory = ledger();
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
    const directory = ledger();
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
  const directory = ledger();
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
  const directory = ledger();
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
  const directory = ledger();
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
  const directory = ledger();
  const id = issueIndependentMergeTicket(directory, fixture);
  const unavailable = () => {
    throw new Error("directory sync unavailable");
  };
  expect(() =>
    consumeTicket(
      directory,
      id,
      fixture,
      () => 1000,
      unavailable
    )
  ).toThrow("directory sync unavailable");
  expect(() => consumeIndependentMergeTicket(directory, id, fixture)).toThrow(
    "handoff-used"
  );
});

test("refuses degraded provider capability before issuance or consumption", () => {
  const directory = ledger();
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
