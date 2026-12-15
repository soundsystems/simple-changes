import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  consumeIndependentMergeTicket,
  issueIndependentMergeTicket,
} from "../../../skills/simple-changes/scripts/lib/independent-merge-ledger.ts";

const fixture = () =>
  ({
    binding: {
      run: "run-1",
      controllerSession: "controller-1",
      executorSession: "executor-1",
      checkout: "registered-path",
      shipmentUnit: "unit-1",
      proposal: "proposal-1",
      head: "head",
      targetRef: "refs/heads/main",
      target: "target",
      reviewEvidence: "review-digest",
      ciEvidence: "ci-digest",
      holdEvidence: "hold-digest",
    },
    evidence: {
      action: "provider-merge",
      targetGuard: "atomic-expected-target",
      effectiveMode: "ship",
      independent: true,
      checkoutMatches: true,
      scopeMatches: true,
      proposalMatches: true,
      headMatches: true,
      targetMatches: true,
      controllerMatches: true,
      reviewCurrent: true,
      ciCurrent: true,
      holdClear: true,
      legacyContinuationAudited: false,
      expiresAtMs: 2000,
      nowMs: 1000,
    },
  }) as const;

const ledger = () => {
  const directory = mkdtempSync(join(tmpdir(), "sc54-ticket-"));
  execFileSync("git", ["init", "--quiet", directory]);
  return join(directory, ".git");
};

test("binds fresh evidence and excludes another contender while spending", () => {
  const directory = ledger();
  const id = issueIndependentMergeTicket(directory, fixture);
  expect(
    consumeIndependentMergeTicket(directory, id, () => {
      expect(() =>
        consumeIndependentMergeTicket(directory, id, fixture)
      ).toThrow(/lock/i);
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
      return { ...observed, binding: { ...observed.binding, [key]: "changed" } };
    })
  ).toThrow("handoff-binding-changed");
  expect(consumeIndependentMergeTicket(directory, id, fixture)).toEqual(
    fixture().binding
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
  expect(() => consumeIndependentMergeTicket(directory, id, sourceOnly)).toThrow(
    "atomic-target-unavailable"
  );
});
