import { publicationCoverage } from "./author-coverage.ts";
import { targetContainmentAudit } from "./cleanup-core.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import {
  checkoutIsClean,
  completeLine,
  completeMergeBase,
  completeObjectId,
  completeRevisionCount,
} from "./git-complete.ts";
import { gitLabRemoteForTargetRef } from "./loop-lease-core.ts";
import { runGit } from "./process.ts";
import { withReadOnlyGit } from "./read-only-git.ts";
import {
  buildRemoteInventory,
  type RemoteInventoryPages,
  type RemoteInventoryProposalItem,
} from "./remote-inventory.ts";
import { validateSchema } from "./schema.ts";

interface Unit {
  head: string;
  sourceBranch: string;
  target: string;
}

const REMOTE = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u;
const invalid = (message: string): never => {
  throw new SimpleChangesError(message, EXIT_CODES.validation, {
    guard: "remote-reconciliation-mismatch",
  });
};

const verifyUnit = (cwd: string, unit: Unit, pages: RemoteInventoryPages) => {
  const [remote] = unit.target.split("/");
  if (
    !(remote && REMOTE.test(remote)) ||
    runGit(cwd, ["check-ref-format", `refs/remotes/${unit.target}`], true)
      .exitCode !== 0
  ) {
    return invalid("Use an exact remote/target branch name.");
  }
  const fetchUrl = completeLine(cwd, [
    "remote",
    "get-url",
    "--all",
    remote,
  ]).line;
  const identity = gitLabRemoteForTargetRef(cwd, unit.target);
  if (
    !fetchUrl ||
    unit.target !== `${remote}/${pages.targetBranch}` ||
    pages.provider !== "gitlab" ||
    !pages.listing ||
    "failure" in identity ||
    identity.hostname !== pages.hostname ||
    identity.project !== pages.project ||
    fetchUrl !==
      completeLine(cwd, ["remote", "get-url", "--push", "--all", remote]).line
  ) {
    invalid(
      "Use complete GitLab pages for this exact fetch and push project and remote/target."
    );
  }
  if (
    unit.sourceBranch === pages.targetBranch ||
    completeLine(cwd, ["rev-parse", "--is-shallow-repository"]).line !==
      "false" ||
    completeLine(cwd, ["symbolic-ref", "--quiet", "HEAD"]).line !==
      `refs/heads/${unit.sourceBranch}` ||
    completeObjectId(cwd, "HEAD^{commit}") !== unit.head
  ) {
    invalid(
      "Use the current source branch and full HEAD in a non-shallow checkout."
    );
  }
  const branches = new Map(
    pages.branchPages.flatMap((page) =>
      page.branches.map((row) => [row.name, row.headRevision] as const)
    )
  );
  const base = branches.get(pages.targetBranch);
  if (
    !base ||
    completeObjectId(cwd, `refs/remotes/${unit.target}^{commit}`) !== base
  ) {
    return invalid(
      "Refresh the exact target and GitLab pages before recovering a draft."
    );
  }
  return { base, branches };
};

// Missing objects and lost answers never count as evidence that a draft is absent.
const relation = (cwd: string, local: string, tip: string) => {
  if (local === tip) {
    return "exact";
  }
  if (
    tip.length !== local.length ||
    completeObjectId(cwd, `${tip}^{commit}`) !== tip
  ) {
    return "unknown";
  }
  const result = completeMergeBase(cwd, local, tip);
  if ("failure" in result) {
    return "unknown";
  }
  if (result.mergeBase === local) {
    return "contains";
  }
  return result.mergeBase === tip ? "behind" : "diverged";
};

const matchProposal = (
  cwd: string,
  unit: Unit,
  row: RemoteInventoryProposalItem,
  branches: Map<string, string>,
  target: string | undefined
) => {
  const tip = branches.get(row.sourceBranch);
  const match =
    tip && tip === row.headRevision ? relation(cwd, unit.head, tip) : "unknown";
  if (match === "diverged" && row.sourceBranch !== unit.sourceBranch) {
    return [];
  }
  return [{ ...row, match, target, tip: tip ?? null }];
};

const disposition = (
  merged: boolean,
  equivalent: boolean,
  dirty: boolean,
  published: string,
  matches: ReturnType<typeof matchProposal>,
  target: string
) => {
  if (dirty) {
    return "local-edits";
  }
  if (merged) {
    return "target-contained";
  }
  if (equivalent) {
    return "possible-equivalent";
  }
  const [mr] = matches;
  if (matches.length > 1 || mr?.match === "unknown") {
    return "unresolved";
  }
  if (mr) {
    if (mr.target !== target) {
      return "other-target";
    }
    if (mr.match === "exact" || mr.match === "contains") {
      return "covered";
    }
    return mr.match === "behind" ? "ahead-of-proposal" : "unresolved";
  }
  if (published === "exact") {
    return "pushed-without-proposal";
  }
  return published === "absent" ? "local-only" : "remote-moved";
};

/** Advisory only. No provider calls, approval, release receipt or draft-state inference. */
export const draftStatus = (directory: string, unit: Unit, input: unknown) =>
  withReadOnlyGit(() => {
    const pages = validateSchema<RemoteInventoryPages>(
      "remote-inventory-pages",
      input
    );
    buildRemoteInventory(pages);
    const cwd = completeLine(directory, ["rev-parse", "--show-toplevel"]).line;
    if (!cwd) {
      return invalid("Use the implementation unit's own checkout.");
    }
    const { base, branches } = verifyUnit(cwd, unit, pages);
    const publishedHead = branches.get(unit.sourceBranch) ?? null;
    const published = publishedHead
      ? relation(cwd, unit.head, publishedHead)
      : "absent";
    const matches = pages.proposalPages.flatMap((page) => {
      const targets = new Map(
        page.openProposalTargets?.map((row) => [row.objectId, row.targetBranch])
      );
      return page.proposals
        .filter((row) => row.state === "open")
        .flatMap((row) =>
          matchProposal(cwd, unit, row, branches, targets.get(row.objectId))
        );
    });
    const audit = targetContainmentAudit(cwd, base, unit.head);
    const dirty = !checkoutIsClean(cwd);
    const authorCoverage =
      relation(cwd, base, unit.head) === "contains"
        ? publicationCoverage(cwd, base, unit.head).status
        : "not-assessed";
    const history = pages.proposalPages.flatMap((page) =>
      page.proposals.filter(
        (row) => row.state !== "open" && row.headRevision === unit.head
      )
    );
    const status = disposition(
      audit.method === "target-contained",
      audit.method === "patch-equivalent",
      dirty,
      published,
      matches,
      pages.targetBranch
    );
    let localCommitsBeyondPublished = published === "exact" ? 0 : null;
    if (published === "behind" && publishedHead) {
      localCommitsBeyondPublished = completeRevisionCount(
        cwd,
        `${publishedHead}..${unit.head}`
      );
    }
    const [mr] = matches;
    const inspectReadyState =
      status === "covered" &&
      mr?.match === "exact" &&
      mr.sourceBranch === unit.sourceBranch &&
      authorCoverage === "covered";
    return {
      ...unit,
      advisoryOnly: true,
      authorCoverage,
      base,
      checkout: cwd,
      dirty,
      history,
      hostname: pages.hostname,
      inspectReadyState,
      localCommitsBeyondPublished,
      matches,
      observedAt: pages.observedAt,
      project: pages.project,
      published,
      publishedHead,
      schemaVersion: 1,
      status:
        history.length &&
        (status === "pushed-without-proposal" || status === "local-only")
          ? "prior-proposal"
          : status,
      targetEvidence: audit,
    };
  }, true);
