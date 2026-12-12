import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  readReviewLedger,
  recordProposalAuthors,
  recordReviewAttempt,
  requireProposalId,
  reviewLedgerPath,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import { runWithFakeGit } from "./fake-git.ts";
import { createTestRepository, git, type TestRepository } from "./helpers.ts";

let fixture: TestRepository;
afterEach(() => fixture.cleanup());
const stack = () => {
  fixture = createTestRepository();
  const repositoryPath = fixture.root;
  const commit = (name: string) => {
    git(repositoryPath, ["commit", "--allow-empty", "-m", name]);
    return git(repositoryPath, ["rev-parse", "HEAD"]);
  };
  const initial = git(repositoryPath, ["rev-parse", "HEAD"]);
  git(repositoryPath, [
    "remote",
    "add",
    "origin",
    "git@gitlab.com:group/project.git",
  ]);
  const parent = commit("Parent");
  const targetRef = "refs/remotes/origin/parent";
  git(repositoryPath, ["update-ref", targetRef, parent]);
  const head = commit("Child");
  const common = join(repositoryPath, ".git");
  const input = {
    head,
    proposalId: "gitlab:group/project!1626",
    repositoryPath,
    targetRef,
  };
  const review = {
    ...input,
    attemptId: randomUUID(),
    receipt: {
      effort: "high",
      effortSource: "configured",
      findingsCount: 0,
      requested: { effort: "high", harness: "codex", model: "reviewer" },
      verdict: "clean",
      verified: {
        agent: "reviewer",
        harness: "codex",
        instance: "review-instance",
        session: "review-session",
      },
    },
  };
  return { common, initial, input, parent, review };
};
test("a configured remote refuses shorthand without creating a second ledger key", () => {
  const { input, common } = stack();
  for (const proposalId of ["1626", "!1626", "#1626"]) {
    expect(() => recordProposalAuthors({ ...input, proposalId })).toThrow(
      "gitlab:group/repo!1626"
    );
  }
  expect(existsSync(reviewLedgerPath(common))).toBe(false);
  expect(requireProposalId(input.proposalId, input.repositoryPath)).toBe(
    input.proposalId
  );
});
test("a stack records just the child range and rechecks the target on the review", () => {
  const { common, initial, input, parent, review } = stack();
  expect(() => recordProposalAuthors({ ...input, base: initial })).toThrow(
    "does not match"
  );
  expect(existsSync(reviewLedgerPath(common))).toBe(false);
  expect(recordProposalAuthors(input)).toMatchObject({
    base: parent,
    commits: [input.head],
    targetRef: input.targetRef,
  });
  expect(readReviewLedger(common).state).toBe("valid");
  const path = reviewLedgerPath(common);
  const before = readFileSync(path, "utf8");
  expect(() => recordReviewAttempt({ ...review, base: initial })).toThrow(
    "does not match"
  );
  git(input.repositoryPath, ["update-ref", input.targetRef, initial]);
  expect(before).not.toContain('"targetRef"');
  expect(() => recordReviewAttempt(review)).toThrow(
    `recorded ${parent}..${input.head}`
  );
  expect(readFileSync(path, "utf8")).toBe(before);
  git(input.repositoryPath, ["update-ref", input.targetRef, parent]);
  expect(recordReviewAttempt(review)).toMatchObject({
    approvalCandidate: false,
    status: "recorded",
  });
});
test("a missing or malformed target cannot silently become main", () => {
  const { input, common } = stack();
  for (const targetRef of [
    "main",
    "--help",
    "refs/heads/missing",
    "refs/heads/bad..ref",
  ]) {
    expect(() => recordProposalAuthors({ ...input, targetRef })).toThrow();
  }
  expect(existsSync(reviewLedgerPath(common))).toBe(false);
});

test("a truncated list cannot make a crisscross target look unique", () => {
  const { input, common, parent, initial } = stack();
  const commit = (name: string, ...parents: string[]) =>
    git(input.repositoryPath, [
      "commit-tree",
      "HEAD^{tree}",
      ...parents.flatMap((id) => ["-p", id]),
      "-m",
      name,
    ]);
  const sibling = commit("Sibling", initial);
  const left = commit("Left", parent, sibling);
  const right = commit("Right", sibling, parent);
  git(input.repositoryPath, ["update-ref", input.targetRef, left]);
  const request = { ...input, head: right };
  expect(() => recordProposalAuthors(request)).toThrow(
    "Cannot prove one merge base"
  );
  const ledger = import.meta.resolve(
    "../../../skills/simple-changes/scripts/lib/review-ledger.ts"
  );
  const cleanup: (() => void)[] = [];
  try {
    for (const [mode, flag, record, lost, expected] of [
      [
        "bytes:40",
        "merge-base --all",
        request,
        1,
        "Cannot prove one merge base",
      ],
      [
        "first-line",
        "merge-base --all",
        request,
        1,
        "Cannot prove one merge base",
      ],
      // A verified base still needs a complete list of the commits above it.
      [
        "first-line",
        "rev-list --reverse",
        { ...input, head: right, targetRef: "refs/heads/main" },
        2,
        "did not match its own count",
      ],
    ] as const) {
      const { reply, remaining } = runWithFakeGit(
        {
          body: `import {recordProposalAuthors} from ${JSON.stringify(ledger)};
          try {recordProposalAuthors(${JSON.stringify(record)});console.log("true");}
          catch (error) {console.log(JSON.stringify(error.message));}`,
          flag,
          lost,
          mode,
        },
        (remove) => cleanup.push(remove)
      );
      expect(remaining).toBe(0);
      expect(reply).toContain(expected);
      expect(existsSync(reviewLedgerPath(common))).toBe(false);
    }
  } finally {
    for (const remove of cleanup) {
      remove();
    }
  }
}, 30_000);
