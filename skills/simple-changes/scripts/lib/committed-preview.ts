import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { sleep } from "bun";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import {
  checkoutIsCleanOutside,
  completeChangedPaths,
  completeListing,
  completeObjectId,
  completeRevisionList,
} from "./git-complete.ts";
import {
  assertExactBranch,
  captureInventory,
  provenCleanWorktree,
} from "./inventory.ts";
import { assertNoSymlinkAncestors } from "./path-safety.ts";
import { trustBoundPolicyPaths } from "./policy.ts";
import { withReadOnlyGit } from "./read-only-git.ts";
import type { RepositoryInventory, WorktreeInventory } from "./types.ts";
import {
  assertNoGitOperation,
  readCoordinationDocumentFromCommonDirectory,
  worktreeClaimDocumentDigest,
} from "./worktree-coordination.ts";

// A diagnostic only. Not a ChangePlan: plan conservation accounts for dirty
// paths, not a committed delta. Never pass this output to record-scope.
interface Selection {
  base: string;
  claimId: string;
  head: string;
  repo: string;
  target: string;
  worktree: string;
}

const stop = (reason: string): never => {
  throw new SimpleChangesError(reason, EXIT_CODES.unsafe, {
    guard: "scope-source-drifted",
  });
};

// Repeated selectors otherwise silently replace the first approved scope.
export const validateCommittedPreviewArguments = (
  command: string,
  options: { positional: string[]; help: boolean },
  args: readonly string[]
) => {
  if (
    command !== "preview" ||
    options.positional[0] !== "committed" ||
    options.help
  ) {
    return;
  }
  const allowed = new Set([
    "--repo",
    "--worktree",
    "--head",
    "--claim-id",
    "--target",
    "--base",
    "--settle-ms",
    "--json",
    "committed",
  ]);
  let value = false;
  for (const flag of args) {
    if (value) {
      value = false;
      continue;
    }
    if (!allowed.delete(flag)) {
      throw new SimpleChangesError(
        "Use one committed checkout, claim, head and target only. Duplicate or unsupported preview arguments.",
        EXIT_CODES.usage
      );
    }
    value = flag !== "--json" && flag !== "committed";
  }
};

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const ORDINARY_PATH = /^[A-Za-z0-9_.@()+ /-]+$/u;
const TRAILING_DOT_OR_SPACE = /[. ]$/u;
const RAW_CHANGE =
  /^:(000000|100644|100755) (000000|100644|100755) [0-9a-f]+ [0-9a-f]+ [AMD]$/u;

const checkPath = (root: string, path: string) => {
  if (
    !ORDINARY_PATH.test(path) ||
    path
      .split("/")
      .some(
        (part) =>
          !part ||
          TRAILING_DOT_OR_SPACE.test(part) ||
          part.toLowerCase() === ".git"
      )
  ) {
    stop(
      `Cannot compare ambiguous path ${JSON.stringify(path)}. Inspect it before planning.`
    );
  }
  return assertNoSymlinkAncestors(root, path);
};

const overlaps = (a: string, b: string) => {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return (
    left === right ||
    left.startsWith(`${right}/`) ||
    right.startsWith(`${left}/`)
  );
};

// Do not infer a target from an arbitrary revspec or follow a tag of the
// same name. Check both the detected target and the primary's actual base.
const checkBase = (
  inventory: RepositoryInventory,
  { base, target, head }: Selection
) => {
  const { primaryCheckout, remoteBindings } = inventory.repository;
  const remote = remoteBindings.some((binding) =>
    inventory.targetRef.startsWith(`${binding.name}/`)
  );
  const expected = `refs/${remote ? "remotes" : "heads"}/${inventory.targetRef}`;
  if (
    target !== expected ||
    completeObjectId(primaryCheckout, target) !== base ||
    completeObjectId(primaryCheckout, "HEAD") !== base
  ) {
    stop(
      `Target drift: expected ${expected} and the primary checkout at ${base}. Refresh the target and recheck the approved base.`
    );
  }
  const parents = completeRevisionList(primaryCheckout, [
    "--max-count=1",
    "--parents",
    head,
  ]);
  if (parents.length !== 1 || parents[0] !== `${head} ${base}`) {
    stop(
      "Preview requires exactly one non-merge commit directly on the pinned target. Review the actual range separately."
    );
  }
};

const checkSource = (
  inventory: RepositoryInventory,
  { claimId, head, worktree }: Selection
) => {
  const { commonGitDirectory } = inventory.repository;
  const path = realpathSync(worktree);
  const source = inventory.worktrees.find((item) => item.path === path);
  if (
    !source ||
    source.isPrimary ||
    !source.branch ||
    source.locked ||
    source.headSha !== head ||
    completeObjectId(path, "HEAD") !== head ||
    !provenCleanWorktree(source)
  ) {
    return stop(
      "The selected linked checkout must be clean, unlocked and on the exact reviewed branch head. Recheck the source."
    );
  }
  assertExactBranch(source.branch, "Selected branch");
  const document =
    readCoordinationDocumentFromCommonDirectory(commonGitDirectory);
  const owners = document.claims.filter(
    (item) =>
      item.state !== "released" &&
      (item.path === path || item.claimId === claimId)
  );
  const [claim] = owners;
  if (
    owners.length !== 1 ||
    claim?.state !== "active" ||
    claim.claimId !== claimId ||
    claim.path !== path ||
    claim.branch !== source.branch ||
    claim.headSha !== head ||
    claim.changeDigest !== source.changeDigest ||
    claim.commonGitDirectory !== commonGitDirectory ||
    claim.repositoryId !== document.repositoryId
  ) {
    return stop(
      "The active claim does not match the selected checkout, branch and reviewed head. Ask the owner to verify it."
    );
  }
  return { claimsDigest: worktreeClaimDocumentDigest(document), source };
};

// A newly tracked path can overwrite ignored work absent from status.
// Check both the leaf and any non-directory ancestor on the primary.
const obstructed = (primary: string, path: string) => {
  const parts = path.split("/");
  for (let i = 1; i <= parts.length; i += 1) {
    const file = checkPath(primary, parts.slice(0, i).join("/"));
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) {
      return false;
    }
    if (!stat.isDirectory() || i === parts.length) {
      return true;
    }
  }
  return false;
};

const committedPaths = ({ base, head }: Selection, source: string) => {
  const flags = [
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
  ];
  const revisions = [base, head, "--"];
  const paths = completeChangedPaths(source, "diff", flags, revisions);
  // Cross-check the modes on both sides, including deleted symlinks and gitlinks.
  const entries = completeListing(
    source,
    ["diff", ...flags, "--raw", "-z", ...revisions],
    "\0",
    false
  ).stdout.split("\0");
  if (!paths.length || entries.length !== paths.length * 2 + 1) {
    stop(
      "No complete, nonempty committed path list. Recheck the selected revisions."
    );
  }
  const additions = new Set<string>();
  for (const [i, path] of paths.entries()) {
    checkPath(source, path);
    if (entries[i * 2 + 1] !== path || !RAW_CHANGE.test(entries[i * 2] ?? "")) {
      stop(
        `Cannot verify a regular-file change for ${JSON.stringify(path)}. Inspect both sides before planning.`
      );
    }
    if (entries[i * 2]?.endsWith(" A")) {
      additions.add(path);
    }
  }
  return { additions, paths };
};

const preservedPaths = (tree: WorktreeInventory) => {
  if (tree.bare || tree.prunable) {
    stop(
      `Cannot inspect ${tree.path}. Verify its registration before planning.`
    );
  }
  assertNoGitOperation(tree.path);
  const paths = new Set<string>();
  for (const change of tree.changes) {
    if (
      change.conflicted ||
      change.symlink ||
      (!change.originalPath && ["C", "R"].includes(change.indexStatus))
    ) {
      stop(
        `Inspect the unresolved or ambiguous change at ${JSON.stringify(change.path)} in ${tree.path}.`
      );
    }
    paths.add(change.path);
    if (change.originalPath) {
      paths.add(change.originalPath);
    }
  }
  for (const path of paths) {
    checkPath(tree.path, path);
  }
  const result = [...paths].sort();
  if (!checkoutIsCleanOutside(tree.path, result)) {
    stop(
      `The full change list in ${tree.path} could not be verified. Check the index and hidden changes.`
    );
  }
  return result;
};

const policyBytes = (root: string, path: string) => {
  const file = checkPath(root, path);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) {
    return null;
  }
  if (!stat.isFile()) {
    stop("The repository policy must be a regular file.");
  }
  return readFileSync(file, "utf8");
};

const formatOnly = (
  inventory: RepositoryInventory,
  source: string,
  path: string
) => {
  // Never excuse a staged edit, deletion, extra trust-bound path or a file
  // whose exact bytes carry consequential authority, even for whitespace.
  const primary = inventory.repository.primaryCheckout;
  const change = inventory.localChanges.find(
    (item) => item.worktreePath === primary && item.path === path
  );
  if (
    path !== ".simple-changes.json" ||
    inventory.policy.trust !== "not-required" ||
    change?.indexStatus !== " " ||
    change.worktreeStatus !== "M"
  ) {
    return false;
  }
  const parsed = (root: string) =>
    JSON.stringify(JSON.parse(policyBytes(root, path) ?? ""));
  return parsed(primary) === parsed(source);
};

const selectedBlockers = (
  inventory: RepositoryInventory,
  policy: string[],
  paths: string[],
  additions: Set<string>,
  source: string
) => {
  const blockers: string[] = [];
  if (inventory.policy.trust === "untrusted") {
    blockers.push(
      "Repository policy is not trusted. Review policy separately."
    );
  }
  const primary = inventory.repository.primaryCheckout;
  const changes = inventory.localChanges.filter(
    (item) => item.worktreePath === primary
  );
  for (const path of policy) {
    if (
      !(
        changes.some((item) => overlaps(item.path, path)) ||
        paths.some((item) => overlaps(item, path))
      ) &&
      policyBytes(primary, path) !== policyBytes(source, path)
    ) {
      blockers.push(
        `Unlisted policy difference at ${path}. Review policy separately before planning.`
      );
    }
  }
  for (const path of paths) {
    if (policy.some((item) => overlaps(item, path))) {
      blockers.push(
        `Selected commit changes policy at ${path}. Review policy separately.`
      );
    }
    if (
      additions.has(path) &&
      !changes.some((item) => overlaps(item.path, path)) &&
      obstructed(primary, path)
    ) {
      blockers.push(
        `Overlap: inspect ignored or unlisted primary content at ${path} before planning.`
      );
    }
  }
  return blockers;
};

const snapshot = (selection: Selection) =>
  withReadOnlyGit(() => {
    const inventory = captureInventory(selection.repo);
    const { primaryCheckout, commonGitDirectory } = inventory.repository;
    checkBase(inventory, selection);
    const { source, claimsDigest } = checkSource(inventory, selection);
    const { paths, additions } = committedPaths(selection, source.path);
    const policy = trustBoundPolicyPaths(primaryCheckout, commonGitDirectory);
    const blockers = selectedBlockers(
      inventory,
      policy,
      paths,
      additions,
      source.path
    );
    const preserved = inventory.worktrees
      .map((tree) => ({ paths: preservedPaths(tree), worktree: tree.path }))
      .filter((item) => item.paths.length);
    for (const item of preserved) {
      for (const path of item.paths) {
        const collision = paths.find((candidate) => overlaps(candidate, path));
        if (collision) {
          blockers.push(
            `Overlap: ${item.worktree}/${path} conflicts with ${collision}. Reconcile with the owner first.`
          );
        }
        if (
          item.worktree === primaryCheckout &&
          policy.some((entry) => overlaps(entry, path)) &&
          !formatOnly(inventory, source.path, path)
        ) {
          blockers.push(
            `Primary policy edit: ${path}. Review policy separately before planning.`
          );
        }
      }
    }
    return {
      baselineDigest: inventory.baselineDigest,
      blockers,
      claimsDigest,
      kind: "committed-preview",
      mutationCount: 0,
      mutationsAllowed: false,
      preserved,
      review: {
        base: selection.base,
        branch: source.branch,
        claimId: selection.claimId,
        head: selection.head,
        paths,
        sourceWorktree: source.path,
        target: selection.target,
      },
      warning:
        "Local path comparison only. Not approval, a shipment plan or a review receipt. Recheck the remote target and all controller gates before shipping.",
    };
  }, true);

export const committedPreview = async (
  selection: Selection,
  settleMs: number
) => {
  if (!(SHA.test(selection.base) && SHA.test(selection.head))) {
    throw new SimpleChangesError(
      "Use full lowercase commit IDs for --base and --head.",
      EXIT_CODES.usage
    );
  }
  const first = snapshot(selection);
  if (settleMs > 0) {
    await sleep(settleMs);
  }
  const last = snapshot(selection);
  if (JSON.stringify(first) !== JSON.stringify(last)) {
    stop(
      "Inventory, policy, claim or approved revisions changed during preview. Recheck and retry."
    );
  }
  return last;
};
