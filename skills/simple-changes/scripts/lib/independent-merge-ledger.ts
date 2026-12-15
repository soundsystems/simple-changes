import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureStateDirectory } from "./git-location.ts";
import {
  type IndependentMergePreconditions,
  independentMergeBlocker,
} from "./independent-merge-guard.ts";
import { withLoopStateLock } from "./loop-lease-core.ts";

export interface IndependentMergeBinding {
  checkout: string;
  ciEvidence: string;
  controllerSession: string;
  executorSession: string;
  head: string;
  holdEvidence: string;
  proposal: string;
  reviewEvidence: string;
  run: string;
  shipmentUnit: string;
  target: string;
  targetRef: string;
}

interface Snapshot {
  binding: IndependentMergeBinding;
  evidence: Omit<IndependentMergePreconditions, "replayed">;
}

const bindingKeys = [
  "run",
  "controllerSession",
  "executorSession",
  "checkout",
  "shipmentUnit",
  "proposal",
  "head",
  "targetRef",
  "target",
  "reviewEvidence",
  "ciEvidence",
  "holdEvidence",
] as const;

const sameBinding = (
  expected: IndependentMergeBinding,
  actual: IndependentMergeBinding
) =>
  bindingKeys.every(
    (key) =>
      typeof expected[key] === "string" &&
      expected[key].trim().length > 0 &&
      expected[key] === actual[key]
  );

const TICKET_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const validId = (id: string) => TICKET_ID.test(id);

const ledgerDirectory = (commonGitDirectory: string) =>
  ensureStateDirectory(
    commonGitDirectory,
    join(commonGitDirectory, "simple-changes", "independent-merge")
  );

interface Ticket {
  binding: IndependentMergeBinding;
  expiresAtMs: number;
}

const demandEligible = (
  evidence: Snapshot["evidence"],
  expiresAtMs: number
) => {
  const blocker = independentMergeBlocker({
    ...evidence,
    expiresAtMs,
    replayed: false,
  });
  if (blocker) {
    throw new Error(blocker);
  }
};

// Internal only. inspect must derive the requested binding and all evidence
// from the active lease and authoritative receipts, not command arguments.
export const issueIndependentMergeTicket = (
  commonGitDirectory: string,
  inspect: () => Snapshot
): string =>
  withLoopStateLock(commonGitDirectory, "issue independent merge", () => {
    const { binding, evidence } = inspect();
    demandEligible(evidence, evidence.expiresAtMs);
    if (!sameBinding(binding, binding)) {
      throw new Error("handoff-binding-missing");
    }
    const directory = ledgerDirectory(commonGitDirectory);
    const id = randomUUID();
    const ticket: Ticket = { binding, expiresAtMs: evidence.expiresAtMs };
    writeFileSync(join(directory, id), JSON.stringify(ticket), {
      flag: "wx",
      mode: 0o600,
    });
    return id;
  });

export const consumeIndependentMergeTicket = (
  commonGitDirectory: string,
  id: string,
  inspect: () => Snapshot
): IndependentMergeBinding => {
  if (!validId(id)) {
    throw new Error("handoff-id-invalid");
  }
  return withLoopStateLock(
    commonGitDirectory,
    "consume independent merge",
    () => {
      const directory = ledgerDirectory(commonGitDirectory);
      const path = join(directory, id);
      if (!lstatSync(path).isFile()) {
        throw new Error("handoff-record-invalid");
      }
      const ticket = JSON.parse(readFileSync(path, "utf8")) as Ticket;
      const { binding, evidence } = inspect();
      demandEligible(evidence, ticket.expiresAtMs);
      if (!sameBinding(ticket.binding, binding)) {
        throw new Error("handoff-binding-changed");
      }
      try {
        // Spend before permitting dispatch. Failure/crash never restores a ticket.
        writeFileSync(join(directory, `${id}.spent`), "spent\n", {
          flag: "wx",
          flush: true,
          mode: 0o600,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new Error("handoff-used", { cause: error });
        }
        throw error;
      }
      return binding;
    }
  );
};
