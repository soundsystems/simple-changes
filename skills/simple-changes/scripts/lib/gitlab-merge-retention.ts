import { basename } from "node:path";
import {
  type GitLabSourceRetentionRequest,
  GLAB_SELECTION_VARIABLES,
  observeGitLabSourceRetention,
} from "../adapters/gitlab-remote-inventory.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { gitLabRemoteForTargetRef } from "./loop-lease-core.ts";
import type { LoopLease } from "./types.ts";

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const GLAB = /^glab(?:\.exe)?$/iu;
const IID = /^[1-9][0-9]*$/u;

const unsafe = (message: string, after = false): never => {
  throw new SimpleChangesError(message, EXIT_CODES.unsafe, {
    guard: after
      ? "merge-retention-unverified-after"
      : "merge-retention-unverified",
  });
};

const parse = (options: readonly string[], repo: string) => {
  const [id, ...args] = options;
  if (!(id && IID.test(id) && Number.isSafeInteger(Number(id)))) {
    return null;
  }
  let head = "";
  const required = new Set([
    "--auto-merge=false",
    "--remove-source-branch=false",
    "--yes",
  ]);
  let project = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token === "--repo" && !project && args[i + 1] === repo) {
      project = true;
      i += 1;
    } else if (token === "--sha" && !head && SHA.test(args[i + 1] ?? "")) {
      head = args[i + 1] ?? "";
      i += 1;
    } else if (!required.delete(token)) {
      return null;
    }
  }
  return project && head && required.size === 0 ? { head, id } : null;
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
  | "primaryCheckout"
>;

type GitLabOrigin = ReturnType<typeof gitLabRemoteForTargetRef>;

export const guardedGitLabRetention = (
  argv: readonly string[],
  lease: RetentionLease,
  agentId: string,
  env: NodeJS.ProcessEnv,
  getOrigin = gitLabRemoteForTargetRef,
  observe = observeGitLabSourceRetention
): (() => void) | null => {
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
  const opening = lease.openingRemoteInventory;
  if (
    command !== "glab" ||
    "failure" in origin ||
    origin.hostname !== "gitlab.com" ||
    !opening ||
    opening.provider !== "gitlab" ||
    opening.project !== origin.project ||
    GLAB_SELECTION_VARIABLES.some((key) => env[key] !== undefined)
  ) {
    return unsafe(
      "GitLab source retention not verified for the exact canonical project. No merge was started."
    );
  }
  const repo = `https://${origin.hostname}/${origin.project}`;
  const candidate = parse(args.slice(2), repo);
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
    head: candidate.head,
    hostname: origin.hostname,
    iid: Number(candidate.id),
    project: origin.project,
    sourceBranch: source.name,
    workingDirectory: lease.primaryCheckout,
  };
  const state = observe(request);
  if (state !== "retention-observed") {
    return unsafe(
      state === "deletion-configured"
        ? "GitLab reports the effective source-branch removal policy is on. No merge or settings change was started."
        : "GitLab did not prove retention for this exact live MR and branch pair. No merge was started."
    );
  }
  return () => {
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
};
