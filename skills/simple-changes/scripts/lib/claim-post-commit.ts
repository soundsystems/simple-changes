import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { currentHarnessSession } from "./harness-session.ts";
import { attestCommits } from "./review-ledger.ts";
import {
  claimBelongsToSession,
  readCoordinationDocumentFromCommonDirectory,
} from "./worktree-coordination.ts";

// After a squash or completed cherry-pick --no-commit Git can leave no
// replay marker at all. Even legacy post-commit scripts must do nothing.
const MERGE_ACTION = /^merge /;
const NONLOCAL_CONFIG =
  "^(merge\\..*\\.driver|remote\\..*\\.promisor|extensions\\.partialclone)$";
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

try {
  if (process.env.SIMPLE_CHANGES_CLAIM_COMMIT_HOOK === "0") {
    process.exit(0);
  }
  const [repo, claimId, logicalId, kind, squash] = process.argv.slice(2);
  const session = currentHarnessSession();
  if (
    !(
      repo &&
      claimId &&
      logicalId &&
      session?.sessionId &&
      kind === "merge" &&
      squash === "0"
    )
  ) {
    process.exit(0);
  }
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 2000 });
  // Mergetree may use configured external merge drivers or fetch promised
  // objects. Refuse those hosts rather than triggering either from a hook.
  if (git("config", "--get-regexp", NONLOCAL_CONFIG).status !== 1) {
    process.exit(0);
  }
  const head = git("rev-parse", "HEAD");
  const action = git("reflog", "-1", "--format=%gs", "HEAD");
  if (
    head.status !== 0 ||
    action.status !== 0 ||
    !MERGE_ACTION.test(action.stdout)
  ) {
    process.exit(0);
  }
  for (const marker of [
    "rebase-merge",
    "rebase-apply",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "SQUASH_MSG",
    "sequencer",
  ]) {
    const path = git(
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      marker
    );
    if (
      path.status !== 0 ||
      !path.stdout.trim() ||
      existsSync(path.stdout.trim())
    ) {
      process.exit(0);
    }
  }
  const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  if (common.status !== 0) {
    process.exit(0);
  }
  const coordination = readCoordinationDocumentFromCommonDirectory(
    realpathSync(common.stdout.trim())
  );
  const claim = coordination.claims.find((item) => item.claimId === claimId);
  if (
    !(
      claim?.state === "active" &&
      claim.owner.agentId === logicalId &&
      claim.path === realpathSync(repo) &&
      claimBelongsToSession(
        coordination,
        claim,
        `${session.harness}:${session.sessionId}`
      )
    )
  ) {
    process.exit(0);
  }
  const commit = head.stdout.trim();
  const type = git("--no-replace-objects", "cat-file", "-t", commit);
  if (
    !SHA.test(commit) ||
    head.stdout !== `${commit}\n` ||
    type.status !== 0 ||
    type.stdout !== "commit\n"
  ) {
    process.exit(0);
  }
  const object = git("--no-replace-objects", "cat-file", "commit", commit);
  const [headers] = object.stdout.split("\n\n", 1);
  const [first, second, ...additional] = (headers ?? "")
    .split("\n")
    .filter((line) => line.startsWith("parent "))
    .map((line) => line.slice(7));
  const mergeHead = git(
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "MERGE_HEAD"
  );
  const prior = git("rev-parse", "HEAD@{1}");
  if (
    !(
      object.status === 0 &&
      object.stdout.includes("\n\n") &&
      mergeHead.status === 0 &&
      first &&
      SHA.test(first) &&
      second &&
      SHA.test(second) &&
      !additional.length &&
      prior.status === 0 &&
      prior.stdout === `${first}\n` &&
      readFileSync(mergeHead.stdout.trim(), "utf8").trim() === second &&
      first !== second
    )
  ) {
    process.exit(0);
  }
  const tree = git("--no-replace-objects", "rev-parse", `${commit}^{tree}`);
  const proof = git(
    "--no-replace-objects",
    "merge-tree",
    "--write-tree",
    first,
    second
  );
  if (
    !(
      tree.status === 0 &&
      proof.status === 0 &&
      SHA.test(tree.stdout.trim()) &&
      tree.stdout === `${tree.stdout.trim()}\n` &&
      tree.stdout === proof.stdout
    )
  ) {
    process.exit(0);
  }
  // The ledger rechecks live session ownership, active claim ID and exact
  // checkout HEAD under lock. No identity is reconstructed from Git metadata.
  attestCommits({
    authorCommitClaimId: claimId,
    commits: [head.stdout.trim()],
    logicalId,
    repositoryPath: repo,
  });
} catch {
  // A missing session, held ledger lock, or unsafe checkout remains a gap.
}
