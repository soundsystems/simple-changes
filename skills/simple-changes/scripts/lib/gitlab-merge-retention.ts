import { basename } from "node:path";
import {
  type GitLabSourceRetentionRequest,
  gitLabExecutable,
  hasProviderSelector,
  observeGitLabSourceRetention,
} from "../adapters/gitlab-remote-inventory.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { retainedGitLabMerge } from "./gitlab-merge-command.ts";
import { gitLabRemoteForTargetRef } from "./loop-lease-core.ts";
import type { LoopLease } from "./types.ts";

const GLAB = /^glab(?:\.exe)?$/iu;
const REMOTE_REF = /^(?:refs\/remotes\/)?[^/]+\/(.+)$/u;

const unsafe = (message: string, after = false): never => {
  throw new SimpleChangesError(message, EXIT_CODES.unsafe, {
    guard: after
      ? "merge-retention-unverified-after"
      : "merge-retention-unverified",
  });
};

// The repository selector is persistent in glab and can precede either
// token. Recognize documented invocations even when they cannot qualify for
// dispatch under the single canonical grammar below.
const hasGitLabMerge = (args: readonly string[]): boolean => {
  const words: string[] = [];
  let skipValue = false;
  for (const arg of args) {
    if (skipValue) {
      skipValue = false;
      continue;
    }
    if (arg === "-R" || arg === "--repo") {
      skipValue = true;
      continue;
    }
    if (!arg.startsWith("-")) {
      words.push(arg);
      if (words.length === 2) {
        break;
      }
    }
  }
  return words[0] === "mr" && (words[1] === "merge" || words[1] === "accept");
};

type RetentionLease = Pick<
  LoopLease,
  | "mode"
  | "openingRemoteInventory"
  | "ownerAgentId"
  | "targetRef"
  | "targetRevision"
  | "primaryCheckout"
>;

type GitLabOrigin = ReturnType<typeof gitLabRemoteForTargetRef>;

export const guardedGitLabRetention = (
  argv: readonly string[],
  lease: RetentionLease,
  agentId: string,
  env: NodeJS.ProcessEnv,
  getOrigin = gitLabRemoteForTargetRef,
  observe = observeGitLabSourceRetention,
  checkout = lease.primaryCheckout
) => {
  const [command = "", ...args] = argv;
  if (!(GLAB.test(basename(command)) && hasGitLabMerge(args))) {
    return null;
  }
  if (args[0] !== "mr" || args[1] !== "merge") {
    return unsafe(
      "The supported GitLab retention path requires canonical glab mr merge arguments. No merge was started."
    );
  }
  if (
    lease.ownerAgentId !== agentId ||
    (lease.mode !== "integrate" && lease.mode !== "ship")
  ) {
    return unsafe(
      "The active integration or shipping controller must own the GitLab merge. No merge was started."
    );
  }
  // Explicit destination and one CLI route. A shell wrapper or an alternate
  // provider is not made safe or authorized by this guard.
  const origin: GitLabOrigin = getOrigin(
    lease.primaryCheckout,
    lease.targetRef
  );
  const local =
    checkout === lease.primaryCheckout
      ? origin
      : getOrigin(checkout, lease.targetRef);
  const opening = lease.openingRemoteInventory;
  if (
    command !== "glab" ||
    "failure" in origin ||
    "failure" in local ||
    local.hostname !== origin.hostname ||
    local.project !== origin.project ||
    origin.hostname !== "gitlab.com" ||
    !opening ||
    opening.provider !== "gitlab" ||
    opening.project !== origin.project ||
    opening.targetRevision !== lease.targetRevision ||
    REMOTE_REF.exec(lease.targetRef)?.[1] !== opening.targetBranch ||
    !opening.initialInventoryComplete ||
    !opening.finalInventoryComplete ||
    hasProviderSelector(env, "glab")
  ) {
    return unsafe(
      "GitLab source retention not verified for the exact canonical project. No merge was started."
    );
  }
  const repo = `https://${origin.hostname}/${origin.project}`;
  const candidate = retainedGitLabMerge(argv, origin.project);
  if (!candidate) {
    return unsafe(
      `Use one exact immediate GitLab merge: glab mr merge <iid> --repo ${repo} --sha <full-head> --auto-merge=false --remove-source-branch=false --yes. No merge was started.`
    );
  }
  const sources = opening.branches.filter((branch) =>
    branch.proposals.some(
      (row) =>
        row.objectId === candidate.id &&
        row.state === "open" &&
        row.headRevision === candidate.head
    )
  );
  const [source] = sources;
  if (
    !source ||
    sources.length !== 1 ||
    source.finalHeadRevision !== candidate.head ||
    source.name === opening.targetBranch
  ) {
    return unsafe(
      "The verified opening inventory does not bind this GitLab MR, head and source branch. No merge was started."
    );
  }
  const request: GitLabSourceRetentionRequest = {
    base: opening.targetRevision,
    branch: opening.targetBranch,
    environment: env,
    glab: gitLabExecutable(checkout, env) ?? "",
    head: candidate.head,
    hostname: origin.hostname,
    iid: Number(candidate.id),
    project: origin.project,
    sourceBranch: source.name,
    workingDirectory: checkout,
  };
  const state = observe(request);
  if (state !== "retention-observed") {
    return unsafe(
      state === "deletion-configured"
        ? "GitLab reports the effective source-branch removal policy is on. No merge or settings change was started."
        : "GitLab did not prove retention for this exact live MR and branch pair. No merge was started."
    );
  }
  const afterMerge = () => {
    if (
      observe(request, undefined, Date.now, "after-merge") !==
      "retention-observed"
    ) {
      unsafe(
        "GitLab command returned success, but the exact merged MR and its original source ref were not both verified. Check the provider outcome before any retry. No recovery or deletion was attempted.",
        true
      );
    }
  };
  return Object.assign(afterMerge, { executable: request.glab });
};
