import { createHash } from "node:crypto";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import type { RefusalGuardId } from "./refusal-guards.ts";
import {
  matchesRemoteKeepScope,
  type RemoteBranchKeepDecision,
  type RemoteBranchKeepScope,
  remoteBranchKeepScope,
} from "./remote-branch-keep.ts";
import {
  holdReasons,
  mergedHeadDeletionCandidate,
  type RemoteBranchHolds,
} from "./remote-branch-prune.ts";
import {
  coverageDigest,
  remoteInventoryDigest,
  splitRemoteBranchReconciliationInput,
  validateLedgerBranchEntry,
  validateOpeningRemoteInventory,
  validateRemoteBranchReconciliation,
} from "./remote-branch-reconciliation.ts";
import { validateSchema } from "./schema.ts";
import type {
  RemoteBranchAbsence,
  RemoteBranchOpenProposalTarget,
  RemoteBranchOrphanedProposal,
  RemoteBranchReconciliationEntry,
  RemoteBranchReconciliationReceipt,
  RemoteBranchSupersession,
  RemoteInventoryCoverage,
} from "./types.ts";

/**
 * Builds remote-branch-reconciliation receipts from normalized provider pages.
 * This module never calls a provider: a fetcher behind the provider boundary
 * (for GitLab, `scripts/adapters/gitlab-remote-inventory.ts`) writes the
 * pages, and everything here is computed from them and from Git-free data.
 */

type ProposalState = "open" | "merged" | "closed";

export interface RemoteInventoryBranchItem {
  headRevision: string;
  name: string;
  protected: boolean;
}

export interface RemoteInventoryProposalItem {
  headRevision: string | null;
  objectId: string;
  sourceBranch: string;
  state: ProposalState;
}

/** A raw merge request row left out of `proposals`, with why. */
export interface RemoteInventorySetAsideProposal {
  objectId: string;
  reason: "fork" | "source-project-deleted";
  state: ProposalState;
}

/** GitLab's direct 404 for a branch the listing lacks. */
export interface RemoteInventoryAbsenceCheck extends RemoteBranchAbsence {
  name: string;
}

/** What the fetcher checked the listing against. */
export interface RemoteInventoryListing {
  branches: { advertisedTotal: number | null };
  perPage: number;
  projectId?: number;
  proposals: { advertisedTotal: number | null; openCount: number };
}

export interface RemoteInventoryPages {
  absenceChecks?: RemoteInventoryAbsenceCheck[];
  branchPages: Array<{
    branches: RemoteInventoryBranchItem[];
    cursorIn: string | null;
    cursorOut: string | null;
    rawItemCount?: number;
    responseDigest?: string;
  }>;
  evidence?: string[];
  /** The GitLab host this runtime's fetcher read, as `--hostname` named it. */
  hostname?: string;
  listing?: RemoteInventoryListing;
  observedAt: string;
  project: string;
  proposalPages: Array<{
    cursorIn: string | null;
    cursorOut: string | null;
    /** Every open proposal on the raw page, from any project, and its target. */
    openProposalTargets?: RemoteBranchOpenProposalTarget[];
    proposals: RemoteInventoryProposalItem[];
    rawItemCount?: number;
    responseDigest?: string;
    setAside?: RemoteInventorySetAsideProposal[];
  }>;
  provider: string;
  schemaVersion: 1;
  targetBranch: string;
}

/**
 * Owner question A (design "Remaining questions for the owner"): GitLab
 * leaves `X-Total` out of listings over 10,000 items, and then a short last
 * branch page cannot be told from a complete one. 0.34.0 refuses such a
 * branch listing, in the fetcher and in the builder's re-check, for manual
 * and automatic reconciliation alike. Revisit here, and only here.
 */
export const BRANCH_LISTING_REQUIRES_TOTAL = true;

const GITLAB_HOSTNAME =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/u;

/**
 * Whether a host name is one every GitLab call can name with `glab api
 * --hostname`: DNS labels of letters, digits, and inner hyphens, joined by
 * dots. Nothing else is passed, so no value can read as another option.
 */
export const isGitLabHostname = (hostname: string): boolean =>
  GITLAB_HOSTNAME.test(hostname);

/**
 * How every refusal of a target remote that automatic reconciliation does
 * not read ends, so the next step points at the manual path rather than a
 * retry that would refuse the same way.
 */
export const UNSUPPORTED_GITLAB_REMOTE =
  "automatic reconciliation reads only a remote with exactly one URL: https://HOST/GROUP/PROJECT, git@HOST:GROUP/PROJECT, or ssh://git@HOST/GROUP/PROJECT";

/** The GitLab endpoint a target remote names: its host and project path. */
export interface GitLabRemoteIdentity {
  hostname: string;
  project: string;
}

const GITLAB_PROJECT_PATH =
  /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/u;
const URL_SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//u;
const REMOTE_HELPER_ADDRESS = /^[A-Za-z0-9][A-Za-z0-9+.-]*::/u;
const PORT_NUMBER = /^[0-9]{1,5}$/u;

type RemoteUrlKind = "https" | "ssh" | "scp-like";

// A URL's kind, its authority (user, host, port), and its path, as Git
// tells them apart, or the shape that is none of the three read.
const remoteUrlParts = (
  url: string
):
  | { authority: string; kind: RemoteUrlKind; path: string }
  | { shape: string } => {
  const scheme = URL_SCHEME.exec(url)?.[1];
  if (scheme !== undefined) {
    if (scheme !== "https" && scheme !== "ssh") {
      return { shape: `a URL with scheme ${scheme}` };
    }
    const rest = url.slice(scheme.length + 3);
    const slash = rest.indexOf("/");
    return slash === -1
      ? { authority: rest, kind: scheme, path: "" }
      : {
          authority: rest.slice(0, slash),
          kind: scheme,
          path: rest.slice(slash + 1),
        };
  }
  if (REMOTE_HELPER_ADDRESS.test(url)) {
    return { shape: "a remote helper's address" };
  }
  // Git reads `host:path` as an scp-like ssh address only when no slash
  // comes before the colon; anything else is a local path.
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  return colon === -1 || (slash !== -1 && slash < colon)
    ? { shape: "a local path" }
    : {
        authority: url.slice(0, colon),
        kind: "scp-like",
        path: url.slice(colon + 1),
      };
};

// Why an authority's user or port is not the one its kind allows, if so:
// no user for https, `git` for ssh, and no port but the default.
const authorityShape = (
  kind: RemoteUrlKind,
  user: string | null,
  port: string | null
): string | null => {
  const named = kind === "scp-like" ? "an scp-like" : `an ${kind}`;
  if (kind === "https" && user !== null) {
    return "an https URL with user info or credentials";
  }
  if (kind !== "https" && user === null) {
    return `${named} URL without the git user`;
  }
  if (kind !== "https" && user !== "git") {
    return user?.includes(":")
      ? `${named} URL with credentials`
      : `${named} URL whose user is not git`;
  }
  if (port === null || port === (kind === "https" ? "443" : "22")) {
    return null;
  }
  return PORT_NUMBER.test(port)
    ? `${named} URL with port ${port}`
    : `${named} URL with a port that is not a number`;
};

/**
 * The GitLab host and project one remote URL names, for automatic
 * reconciliation, or the shape that keeps it from naming them. Three
 * shapes are read: `https://HOST/GROUP/PROJECT` with no port or port 443
 * and no user, `git@HOST:GROUP/PROJECT`, and `ssh://git@HOST/GROUP/PROJECT`
 * with no port or port 22, each with or without `.git`. Anything else is
 * refused rather than modeled: another scheme, a remote helper, a local
 * path, another port, another user, credentials, or a path that is not a
 * group and project. The host is lowercased, as DNS reads it. A shape never
 * repeats the URL, so a credential in it is never printed.
 */
export const gitLabIdentityFromRemoteUrl = (
  url: string
): GitLabRemoteIdentity | { shape: string } => {
  const parts = remoteUrlParts(url);
  if ("shape" in parts) {
    return parts;
  }
  const { authority, kind, path } = parts;
  const at = authority.lastIndexOf("@");
  let host = authority.slice(at + 1);
  const portAt = kind === "scp-like" ? -1 : host.lastIndexOf(":");
  const port = portAt === -1 ? null : host.slice(portAt + 1);
  host = (portAt === -1 ? host : host.slice(0, portAt)).toLowerCase();
  const shape = authorityShape(
    kind,
    at === -1 ? null : authority.slice(0, at),
    port
  );
  if (shape) {
    return { shape };
  }
  const named = kind === "scp-like" ? "an scp-like" : `an ${kind}`;
  if (!isGitLabHostname(host)) {
    return { shape: `${named} URL whose host is not a plain host name` };
  }
  const project = path.endsWith(".git") ? path.slice(0, -4) : path;
  return GITLAB_PROJECT_PATH.test(project)
    ? { hostname: host, project }
    : { shape: `${named} URL whose path is not a GitLab group and project` };
};

export interface RemoteInventoryDecisions {
  deletedBranches?: Array<{
    evidence: string[];
    name: string;
    obsoleteProof?: "target-contains-head" | "provider-diff-empty";
    supersession?: {
      approvedBy: string;
      initialHeadRevision: string;
      reason: string;
      replacementRevisions: string[];
    };
  }>;
  keepBranches?: RemoteBranchKeepDecision[];
  schemaVersion: 1;
}

type ProposalRecord = RemoteBranchReconciliationEntry["proposals"][number];

/** A receipt branch entry as `loop reconcile-remote-branches` accepts it. */
export type RemoteInventoryBranchEntry = RemoteBranchReconciliationEntry & {
  /**
   * An opening branch deleted outside the run: no merged proposal or decision
   * proves it obsolete, so the build records it without claiming delivery,
   * merge, or obsolescence. `loop reconcile-remote-branches` keeps it in a
   * sidecar and pins the last head when it is present locally.
   */
  externalDeletion?: { lastHeadRevision: string };
  mergedHeadAncestry?: {
    initialHeadRevision: string;
    mergedHeadRevision: string;
    proposalObjectId: string;
  };
  /**
   * An open merge request that needs this branch, which no inventory still
   * has, with GitLab's direct answer that it is gone. `loop
   * reconcile-remote-branches` keeps it in its own immutable record.
   */
  orphanedProposals?: {
    absence: RemoteBranchAbsence;
    kind: "deleted-branch" | "branchless";
    openProposals: RemoteBranchOrphanedProposal[];
  };
  supersession?: NonNullable<
    NonNullable<
      RemoteInventoryDecisions["deletedBranches"]
    >[number]["supersession"]
  >;
};

export type RemoteInventoryReceipt = Omit<
  RemoteBranchReconciliationReceipt,
  "branches"
> & {
  branches: RemoteInventoryBranchEntry[];
  /** Final receipts only, and only when every proposal page listed them. */
  openProposalTargets?: RemoteBranchOpenProposalTarget[];
};

/**
 * A preserved branch the build proposes deleting. It is only a proposal: each
 * deletion still goes through `loop guard`, an exact provider deletion,
 * `loop verify`, and a fresh final inventory that records it.
 */
export interface RemoteInventoryDeletionProposal {
  basis: "merged-proposal-head" | "decision";
  headRevision: string;
  name: string;
  proof:
    | "merged-proposal-head"
    | "target-contains-head"
    | "provider-diff-empty"
    | "supersession";
  proposalObjectId?: string;
}

export interface RemoteInventoryBuild {
  phase: "opening" | "final";
  receipt: RemoteInventoryReceipt;
  summary: {
    arrivedBranches: string[];
    /**
     * Same-project open merge requests whose source branch is in neither
     * inventory, each with GitLab's direct answer that it is gone.
     */
    branchlessProposals: Array<{
      headRevision: string | null;
      objectId: string;
      sourceBranch: string;
    }>;
    branches: number;
    deletedBranches: string[];
    /**
     * Opening branches deleted while an open merge request comes from or goes
     * into them. Never proven deleted; always pending.
     */
    deletedWithOpenProposal: Array<{
      lastHeadRevision: string;
      name: string;
      openProposals: RemoteBranchOrphanedProposal[];
    }>;
    deletionProposals: RemoteInventoryDeletionProposal[];
    /**
     * Opening branches deleted outside the run, which no merged proposal or
     * decision proves obsolete. Also listed in `deletedBranches`.
     */
    externallyDeletedBranches: Array<{
      lastHeadRevision: string;
      name: string;
    }>;
    /** Merged-proposal heads not proposed, with every reason. */
    heldBranches: Array<{
      headRevision: string;
      name: string;
      reasons: string[];
    }>;
    intentionalKeeps?: RemoteBranchKeepDecision[];
    keepScopes?: RemoteBranchKeepScope[];
    staleKeeps?: string[];
    movedBranches: string[];
    proposals: number;
    targetRevision: string;
  };
}

/**
 * Local holds for the final build, resolved once the target revision is
 * known. It throws when the holds cannot be read, and the build then proposes
 * nothing.
 */
export type RemoteInventoryHoldResolver = (
  targetBranch: string,
  targetRevision: string
) => RemoteBranchHolds;

/** A decision, and whether it was carried from the recorded receipt. */
interface DecisionSet {
  carried: boolean;
  value: RemoteInventoryDecisions;
}

interface Snapshot {
  /** GitLab's direct 404 per branch the listing lacks, by name. */
  absence: Map<string, RemoteInventoryAbsenceCheck>;
  branches: Map<string, RemoteInventoryBranchItem>;
  branchPages: RemoteInventoryPages["branchPages"];
  input: RemoteInventoryPages;
  /** Null when any proposal page omits its open proposal targets. */
  openTargets: RemoteBranchOpenProposalTarget[] | null;
  proposalPages: RemoteInventoryPages["proposalPages"];
  proposalsByBranch: Map<string, ProposalRecord[]>;
  target: RemoteInventoryBranchItem;
}

const fail = (message: string, guard: RefusalGuardId): never => {
  throw new SimpleChangesError(
    `Cannot build the remote inventory: ${message}`,
    EXIT_CODES.validation,
    { guard }
  );
};

/**
 * Pages that cannot be shown complete: they lack the fetcher's checks a
 * caller requires, or their own accounting does not add up. Finalize reports
 * it as `incomplete-listing`; any other refusal is the build's own.
 */
export class RemoteInventoryListingError extends SimpleChangesError {
  constructor(message: string) {
    super(
      `Cannot build the remote inventory: ${message}`,
      EXIT_CODES.validation,
      { guard: "remote-pages-incomplete" }
    );
    this.name = "RemoteInventoryListingError";
  }
}

const incomplete = (message: string): never => {
  throw new RemoteInventoryListingError(message);
};

const digestJson = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const byName = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
};

const assertCursorChain = (
  kind: string,
  pages: ReadonlyArray<{ cursorIn: string | null; cursorOut: string | null }>
): void => {
  if (pages[0]?.cursorIn !== null || pages.at(-1)?.cursorOut !== null) {
    fail(
      `${kind} pages must start at the first page (cursorIn null) and end at the last (cursorOut null)`,
      "remote-pages-incomplete"
    );
  }
  for (let index = 1; index < pages.length; index += 1) {
    const cursor = pages[index]?.cursorIn;
    if (cursor === null || cursor !== pages[index - 1]?.cursorOut) {
      fail(
        `${kind} page ${index + 1} does not continue from the cursor page ${index} returned; only the first page starts and only the last page ends`,
        "remote-pages-incomplete"
      );
    }
  }
};

/**
 * Open proposal targets are known only when every proposal page lists them,
 * and each list must name every open proposal its own page carries, so a
 * fetcher that dropped one cannot hide a target.
 */
const readOpenTargets = (
  input: RemoteInventoryPages
): RemoteBranchOpenProposalTarget[] | null => {
  if (input.proposalPages.some((page) => !page.openProposalTargets)) {
    return null;
  }
  const targets: RemoteBranchOpenProposalTarget[] = [];
  const seen = new Set<string>();
  for (const [index, page] of input.proposalPages.entries()) {
    const listed = page.openProposalTargets ?? [];
    for (const target of listed) {
      if (seen.has(target.objectId)) {
        fail(
          `open proposal ${target.objectId} is listed twice in openProposalTargets; the provider listing shifted during pagination, so fetch it again`,
          "remote-pages-incomplete"
        );
      }
      seen.add(target.objectId);
      targets.push({
        objectId: target.objectId,
        targetBranch: target.targetBranch,
      });
    }
    for (const proposal of page.proposals) {
      if (
        proposal.state === "open" &&
        !listed.some((target) => target.objectId === proposal.objectId)
      ) {
        fail(
          `open proposal ${proposal.objectId} on proposal page ${index + 1} is missing from that page's openProposalTargets`,
          "remote-pages-incomplete"
        );
      }
    }
  }
  return targets.sort((left, right) => byName(left.objectId, right.objectId));
};

/** Page i's cursors when they are page numbers, as the fetcher writes. */
const assertPageNumberCursors = (
  kind: string,
  pages: ReadonlyArray<{ cursorIn: string | null; cursorOut: string | null }>
): void => {
  for (const [index, page] of pages.entries()) {
    const number = index + 1;
    if (
      page.cursorIn !== (number === 1 ? null : String(number)) ||
      page.cursorOut !== (number === pages.length ? null : String(number + 1))
    ) {
      incomplete(
        `${kind} page ${number}'s cursors are not page numbers, as the fetcher's listing checks require`
      );
    }
  }
};

const assertRawCounts = (
  kind: string,
  counts: ReadonlyArray<{ accounted: number; raw: number | undefined }>,
  perPage: number
): number => {
  let total = 0;
  for (const [index, count] of counts.entries()) {
    const where = `${kind} page ${index + 1}`;
    if (count.raw === undefined || count.raw !== count.accounted) {
      incomplete(
        `${where} returned ${count.raw ?? "an unrecorded number of"} raw row(s), but the pages account for ${count.accounted}; a row was lost between GitLab's answer and these pages`
      );
    }
    const raw = count.raw as number;
    const last = index === counts.length - 1;
    if (
      (!last && raw !== perPage) ||
      (last && raw > perPage) ||
      (last && raw === 0 && counts.length > 1)
    ) {
      incomplete(
        `${where} has ${raw} raw row(s), but a page with a next page has exactly ${perPage} and the last has between 1 and ${perPage}`
      );
    }
    total += raw;
  }
  return total;
};

/**
 * Every row a proposal page leaves out of `proposals` is named in
 * `setAside`, each object once across the pages, and each page's open
 * targets name exactly its open proposals and open set-aside rows.
 */
const assertProposalAccounting = (input: RemoteInventoryPages): number => {
  const seen = new Set<string>();
  let openCount = 0;
  for (const [index, page] of input.proposalPages.entries()) {
    const where = `proposal page ${index + 1}`;
    if (!(page.setAside && page.openProposalTargets)) {
      incomplete(
        `${where} lacks setAside or openProposalTargets, which the fetcher's listing checks require`
      );
    }
    const rows = [...page.proposals, ...(page.setAside ?? [])];
    for (const row of rows) {
      if (seen.has(row.objectId)) {
        incomplete(
          `merge request ${row.objectId} is listed twice among the proposals and set-aside rows`
        );
      }
      seen.add(row.objectId);
    }
    const open = rows
      .filter((row) => row.state === "open")
      .map((row) => row.objectId)
      .sort(byName);
    const targets = (page.openProposalTargets ?? [])
      .map((target) => target.objectId)
      .sort(byName);
    if (JSON.stringify(open) !== JSON.stringify(targets)) {
      incomplete(
        `${where}'s open targets (${targets.join(", ") || "none"}) do not name exactly its open merge requests (${open.join(", ") || "none"})`
      );
    }
    openCount += targets.length;
  }
  return openCount;
};

/**
 * With the fetcher's `listing`, the pages' own accounting is checked again:
 * no row was lost between GitLab's raw count and the normalized pages, and
 * every row left out of `proposals` is named with why. These checks read
 * what the fetcher wrote; only the fetcher's raw checks prove that a
 * set-aside row really comes from another project.
 */
const assertListingAccounting = (input: RemoteInventoryPages): void => {
  const { listing } = input;
  if (!listing) {
    return;
  }
  if (
    !(Number.isSafeInteger(listing.projectId) && (listing.projectId ?? 0) > 0)
  ) {
    incomplete("listing.projectId is not the project's positive GitLab ID");
  }
  assertPageNumberCursors("branch", input.branchPages);
  assertPageNumberCursors("proposal", input.proposalPages);
  const branchRows = assertRawCounts(
    "branch",
    input.branchPages.map((page) => ({
      accounted: page.branches.length,
      raw: page.rawItemCount,
    })),
    listing.perPage
  );
  const openCount = assertProposalAccounting(input);
  const proposalRows = assertRawCounts(
    "proposal",
    input.proposalPages.map((page) => ({
      accounted: page.proposals.length + (page.setAside?.length ?? 0),
      raw: page.rawItemCount,
    })),
    listing.perPage
  );
  const branchTotal = listing.branches.advertisedTotal;
  if (branchTotal === null && BRANCH_LISTING_REQUIRES_TOTAL) {
    incomplete(
      "GitLab does not report a total for listings over 10,000 items, so the branch listing cannot be checked for completeness"
    );
  }
  if (branchTotal !== null && branchRows !== branchTotal) {
    incomplete(
      `GitLab advertised ${branchTotal} branch(es), but the pages hold ${branchRows}`
    );
  }
  const proposalTotal = listing.proposals.advertisedTotal;
  if (proposalTotal !== null && proposalRows !== proposalTotal) {
    incomplete(
      `GitLab advertised ${proposalTotal} merge request(s), but the pages hold ${proposalRows}`
    );
  }
  if (openCount !== listing.proposals.openCount) {
    incomplete(
      `GitLab counted ${listing.proposals.openCount} open merge request(s), but the pages name ${openCount}`
    );
  }
};

const readAbsence = (
  input: RemoteInventoryPages,
  branches: ReadonlyMap<string, RemoteInventoryBranchItem>
): Map<string, RemoteInventoryAbsenceCheck> => {
  const absence = new Map<string, RemoteInventoryAbsenceCheck>();
  for (const check of input.absenceChecks ?? []) {
    if (absence.has(check.name) || branches.has(check.name)) {
      incomplete(
        `absence check for ${check.name} is repeated or names a branch the listing has`
      );
    }
    absence.set(check.name, check);
  }
  return absence;
};

const readSnapshot = (value: unknown): Snapshot => {
  const input = validateSchema<RemoteInventoryPages>(
    "remote-inventory-pages",
    value
  );
  assertCursorChain("branch", input.branchPages);
  assertCursorChain("proposal", input.proposalPages);
  assertListingAccounting(input);
  const branches = new Map<string, RemoteInventoryBranchItem>();
  for (const item of input.branchPages.flatMap((page) => page.branches)) {
    if (branches.has(item.name)) {
      fail(
        `branch ${item.name} appears on two pages; the provider listing shifted during pagination, so fetch it again`,
        "remote-pages-incomplete"
      );
    }
    branches.set(item.name, item);
  }
  const target = branches.get(input.targetBranch);
  if (!target) {
    fail(
      `target branch ${input.targetBranch} is not in the branch pages`,
      "remote-pages-incomplete"
    );
  }
  const seenProposals = new Set<string>();
  const proposalsByBranch = new Map<string, ProposalRecord[]>();
  for (const item of input.proposalPages.flatMap((page) => page.proposals)) {
    if (seenProposals.has(item.objectId)) {
      fail(
        `proposal ${item.objectId} appears twice; the provider listing shifted during pagination, so fetch it again`,
        "remote-pages-incomplete"
      );
    }
    seenProposals.add(item.objectId);
    const records = proposalsByBranch.get(item.sourceBranch) ?? [];
    records.push({
      headRevision: item.headRevision,
      objectId: item.objectId,
      state: item.state,
    });
    proposalsByBranch.set(item.sourceBranch, records);
  }
  return {
    absence: readAbsence(input, branches),
    branches,
    branchPages: input.branchPages,
    input,
    openTargets: readOpenTargets(input),
    proposalPages: input.proposalPages,
    proposalsByBranch,
    target: target as RemoteInventoryBranchItem,
  };
};

/**
 * Coverage pages for one snapshot. A branch page accounts every branch on it;
 * a proposal page accounts only the proposals whose source branch is in the
 * ledger, which is the count the receipt validator expects.
 */
const coveragePages = (
  snapshot: Snapshot,
  ledgerBranches: ReadonlySet<string>
) => ({
  branches: snapshot.branchPages.map((page) => ({
    cursorIn: page.cursorIn,
    cursorOut: page.cursorOut,
    itemCount: page.branches.length,
    responseDigest: page.responseDigest ?? digestJson(page.branches),
  })),
  proposals: snapshot.proposalPages.map((page) => ({
    cursorIn: page.cursorIn,
    cursorOut: page.cursorOut,
    itemCount: page.proposals.filter((proposal) =>
      ledgerBranches.has(proposal.sourceBranch)
    ).length,
    responseDigest: page.responseDigest ?? digestJson(page.proposals),
  })),
});

/**
 * Fills each coverage proof's `ledgerDigest` from the receipt itself, with the
 * same function the validator uses.
 */
const withLedgerDigests = (
  receipt: RemoteBranchReconciliationReceipt,
  phase: "initial" | "final",
  pages: ReturnType<typeof coveragePages>
): RemoteInventoryCoverage => ({
  branches: {
    ledgerDigest: coverageDigest(
      receipt,
      phase,
      "branches",
      pages.branches.map((page) => page.responseDigest)
    ),
    pages: pages.branches,
  },
  proposalStates: ["closed", "merged", "open"],
  proposals: {
    ledgerDigest: coverageDigest(
      receipt,
      phase,
      "proposals",
      pages.proposals.map((page) => page.responseDigest)
    ),
    pages: pages.proposals,
  },
});

const PLACEHOLDER_COVERAGE: RemoteInventoryCoverage = {
  branches: { ledgerDigest: "", pages: [] },
  proposalStates: ["closed", "merged", "open"],
  proposals: { ledgerDigest: "", pages: [] },
};

const preservedClassification = (
  name: string,
  isProtected: boolean,
  targetBranch: string,
  moved: boolean,
  proposals: readonly ProposalRecord[]
): Pick<RemoteBranchReconciliationEntry, "classification" | "disposition"> => {
  if (name === targetBranch) {
    return {
      classification: "canonical-target",
      disposition: "preserved-target",
    };
  }
  if (isProtected) {
    return { classification: "protected", disposition: "preserved-protected" };
  }
  if (
    !moved &&
    proposals.some(
      (proposal) =>
        proposal.state === "open" && proposal.observedFinally !== false
    )
  ) {
    return {
      classification: "open-proposal",
      disposition: "preserved-open-proposal",
    };
  }
  // Every other preserved branch stays ambiguous: a builder cannot audit it.
  return { classification: "ambiguous", disposition: "preserved-ambiguous" };
};

const inputEvidence = (snapshot: Snapshot): string[] =>
  snapshot.input.evidence ?? [];

type BranchlessProposal =
  RemoteInventoryBuild["summary"]["branchlessProposals"][number];

/**
 * Same-project open merge requests whose source branch no inventory lists:
 * it arrived and went during the run, or was deleted before the opening.
 * Each is accepted only with GitLab's direct answer that the branch is gone;
 * without one the build refuses, as before. Merged and closed proposals of
 * long-deleted branches are history.
 */
const branchlessSources = (
  snapshot: Snapshot,
  ledger: ReadonlySet<string>
): Array<{
  absence: RemoteInventoryAbsenceCheck;
  branch: string;
  proposals: ProposalRecord[];
}> =>
  [...snapshot.proposalsByBranch]
    .filter(
      ([branch, proposals]) =>
        !ledger.has(branch) &&
        proposals.some((proposal) => proposal.state === "open")
    )
    .sort(([left], [right]) => byName(left, right))
    .map(([branch, proposals]) => {
      const absence = snapshot.absence.get(branch);
      const open = proposals.find((proposal) => proposal.state === "open");
      if (!absence) {
        return fail(
          `proposal ${open?.objectId} is open on ${branch}, which no inventory lists, and these pages do not confirm with a direct read that the branch is gone; restore or close it, or fetch the pages with this runtime's fetcher`,
          "remote-open-proposal-unlisted"
        );
      }
      return { absence, branch, proposals };
    });

const branchlessSummary = (
  sources: ReturnType<typeof branchlessSources>
): BranchlessProposal[] =>
  sources.flatMap(({ branch, proposals }) =>
    proposals
      .filter((proposal) => proposal.state === "open")
      .map((proposal) => ({
        headRevision: proposal.headRevision,
        objectId: proposal.objectId,
        sourceBranch: branch,
      }))
  );

const absenceRecord = (
  check: RemoteInventoryAbsenceCheck
): RemoteBranchAbsence => ({
  observedAt: check.observedAt,
  responseDigest: check.responseDigest,
  status: check.status,
});

/**
 * One ledger entry per branchless source branch, appended after the arrived
 * branches: both heads null, an open proposal it preserves, every final
 * same-project merge request from that name marked as not observed
 * initially, and the orphaned-proposal record that is its only proof.
 */
const branchlessEntries = (
  sources: ReturnType<typeof branchlessSources>
): RemoteInventoryBranchEntry[] =>
  sources.map(({ absence, branch, proposals }) => {
    const open = proposals.filter((proposal) => proposal.state === "open");
    return {
      classification: "open-proposal",
      disposition: "preserved-open-proposal",
      evidence: [
        `Open merge request${open.length > 1 ? "s" : ""} ${open.map((proposal) => `!${proposal.objectId}`).join(", ")} name${open.length > 1 ? "" : "s"} source branch ${branch}, which neither inventory lists; GitLab answered 404 for it at ${absence.observedAt}. No branch exists to preserve or delete.`,
      ],
      finalHeadRevision: null,
      initialHeadRevision: null,
      name: branch,
      obsoleteProof: null,
      orphanedProposals: {
        absence: absenceRecord(absence),
        kind: "branchless",
        openProposals: open.map((proposal) => ({
          headRevision: proposal.headRevision,
          objectId: proposal.objectId,
          relation: "source" as const,
        })),
      },
      proposals: proposals.map((proposal) => ({
        ...proposal,
        observedInitially: false,
      })),
      protected: false,
    };
  });

const buildOpening = (snapshot: Snapshot): RemoteInventoryBuild => {
  const names = [...snapshot.branches.keys()].sort(byName);
  // Left out of the opening ledger, as merged and closed proposals of
  // long-gone branches already are, so the opening receipt keeps its shape.
  const branchless = branchlessSummary(
    branchlessSources(snapshot, new Set(names))
  );
  const branches: RemoteInventoryBranchEntry[] = names.map((name) => {
    const branch = snapshot.branches.get(name) as RemoteInventoryBranchItem;
    const proposals = snapshot.proposalsByBranch.get(name) ?? [];
    return {
      ...preservedClassification(
        name,
        branch.protected,
        snapshot.input.targetBranch,
        false,
        proposals
      ),
      evidence: [
        `Complete paginated ${snapshot.input.provider} branch and all-state proposal inventory observed at ${snapshot.input.observedAt}; every branch is preserved at opening.`,
        ...inputEvidence(snapshot),
      ],
      finalHeadRevision: branch.headRevision,
      initialHeadRevision: branch.headRevision,
      name,
      obsoleteProof: null,
      proposals,
      protected: branch.protected,
    };
  });
  const pages = coveragePages(snapshot, new Set(names));
  const draft: RemoteBranchReconciliationReceipt = {
    branches,
    finalBranchCount: branches.length,
    finalCoverage: PLACEHOLDER_COVERAGE,
    finalInventoryComplete: true,
    initialBranchCount: branches.length,
    initialCoverage: PLACEHOLDER_COVERAGE,
    initialInventoryComplete: true,
    observedAt: snapshot.input.observedAt,
    project: snapshot.input.project,
    provider: snapshot.input.provider,
    schemaVersion: 1,
    targetBranch: snapshot.input.targetBranch,
    targetRevision: snapshot.target.headRevision,
  };
  const coverage = withLedgerDigests(draft, "initial", pages);
  const receipt = {
    ...draft,
    finalCoverage: coverage,
    initialCoverage: coverage,
  };
  validateOpeningRemoteInventory(receipt);
  return {
    phase: "opening",
    receipt,
    summary: {
      arrivedBranches: [],
      branches: branches.length,
      branchlessProposals: branchless,
      deletedBranches: [],
      deletedWithOpenProposal: [],
      deletionProposals: [],
      externallyDeletedBranches: [],
      heldBranches: [],
      movedBranches: [],
      proposals: branches.reduce(
        (total, branch) => total + branch.proposals.length,
        0
      ),
      targetRevision: receipt.targetRevision,
    },
  };
};

const sameProposal = (left: ProposalRecord, right: ProposalRecord): boolean =>
  left.objectId === right.objectId &&
  left.state === right.state &&
  left.headRevision === right.headRevision;

/**
 * The ledger keeps one record for a proposal seen unchanged in both
 * inventories, and two when it changed: the opening record marked
 * `observedFinally: false`, then the final one marked `observedInitially:
 * false`. Opening records keep their opening order so the receipt's initial
 * phase reproduces the opening inventory exactly.
 */
const mergedProposalRecords = (
  opening: readonly ProposalRecord[],
  final: readonly ProposalRecord[]
): ProposalRecord[] => {
  const records: ProposalRecord[] = [];
  const unchanged = new Set<string>();
  for (const proposal of opening) {
    const { headRevision, objectId, state } = proposal;
    const current = final.find((item) => item.objectId === objectId);
    if (current && sameProposal(current, proposal)) {
      unchanged.add(objectId);
      records.push({ headRevision, objectId, state });
    } else {
      records.push({ headRevision, objectId, observedFinally: false, state });
    }
  }
  for (const proposal of final) {
    if (!unchanged.has(proposal.objectId)) {
      records.push({ ...proposal, observedInitially: false });
    }
  }
  return records;
};

type Decision = NonNullable<
  RemoteInventoryDecisions["deletedBranches"]
>[number];

const decisionFor = (
  decisions: DecisionSet | null,
  name: string
): Decision | undefined =>
  decisions?.value.deletedBranches?.find((decision) => decision.name === name);

/**
 * Mechanical deletion proof from provider records alone: a final merged
 * record at the exact opening head, or the one proposal open at the opening
 * head that later merged at another head. `loop reconcile-remote-branches`
 * still checks the second case's ancestry and target containment with Git.
 */
const mergedProof = (
  initialHead: string,
  proposals: readonly ProposalRecord[]
): Pick<
  RemoteInventoryBranchEntry,
  | "classification"
  | "disposition"
  | "evidence"
  | "mergedHeadAncestry"
  | "obsoleteProof"
> | null => {
  const atHead = proposals.find(
    (proposal) =>
      proposal.observedFinally !== false &&
      proposal.state === "merged" &&
      proposal.headRevision === initialHead
  );
  if (atHead) {
    return {
      classification: "merged-obsolete",
      disposition: "deleted-merged",
      evidence: [
        `Proposal ${atHead.objectId} merged at the exact opening head ${initialHead}, and the branch is absent from the final inventory.`,
      ],
      obsoleteProof: "merged-proposal-head",
    };
  }
  const openedAtHead = proposals.filter(
    (proposal) =>
      proposal.state === "open" &&
      proposal.headRevision === initialHead &&
      proposal.observedFinally === false
  );
  const mergedLater = proposals.filter(
    (proposal) =>
      proposal.state === "merged" &&
      proposal.observedInitially === false &&
      openedAtHead.some((open) => open.objectId === proposal.objectId)
  );
  const [merged] = mergedLater;
  if (
    !(
      openedAtHead.length === 1 &&
      mergedLater.length === 1 &&
      merged?.headRevision
    )
  ) {
    return null;
  }
  return {
    classification: "merged-obsolete",
    disposition: "deleted-merged",
    evidence: [
      `Proposal ${merged.objectId} was open at the opening head ${initialHead} and merged at ${merged.headRevision}; loop reconcile-remote-branches verifies with Git that the opening head is that merged head's ancestor and that the target contains it.`,
    ],
    mergedHeadAncestry: {
      initialHeadRevision: initialHead,
      mergedHeadRevision: merged.headRevision,
      proposalObjectId: merged.objectId,
    },
    obsoleteProof: "merged-proposal-head",
  };
};

/** What a deleted branch is judged with besides its own records. */
interface DeletionContext {
  absence: RemoteInventoryAbsenceCheck | undefined;
  decisions: DecisionSet | null;
  openTargets: readonly RemoteBranchOpenProposalTarget[] | null;
}

/**
 * Open merge requests in the final snapshot that still need a branch: from
 * it (`source`, with that merge request's own head) or into it (`target`,
 * from any project). Unknown targets add none, as before.
 */
const openDependents = (
  name: string,
  finalRecords: readonly ProposalRecord[],
  openTargets: readonly RemoteBranchOpenProposalTarget[] | null
): RemoteBranchOrphanedProposal[] =>
  [
    ...finalRecords
      .filter((proposal) => proposal.state === "open")
      .map((proposal) => ({
        headRevision: proposal.headRevision,
        objectId: proposal.objectId,
        relation: "source" as const,
      })),
    ...(openTargets ?? [])
      .filter((target) => target.targetBranch === name)
      .map((target) => ({
        objectId: target.objectId,
        relation: "target" as const,
      })),
  ].sort(
    (left, right) =>
      Number(left.objectId) - Number(right.objectId) ||
      byName(left.relation, right.relation)
  );

const externalDeletionEntry = (
  base: Omit<
    RemoteInventoryBranchEntry,
    "classification" | "disposition" | "evidence" | "obsoleteProof"
  >,
  lastHeadRevision: string,
  evidence: string
): RemoteInventoryBranchEntry => ({
  ...base,
  classification: "ambiguous",
  disposition: "deleted-proven-obsolete",
  evidence: [evidence],
  externalDeletion: { lastHeadRevision },
  obsoleteProof: null,
});

/**
 * A branch deleted while an open merge request still comes from or goes
 * into it is never proven deleted: it takes the external-deletion shape,
 * which claims nothing, keeps every record of the branch, and, with
 * GitLab's direct answer that it is gone, its orphaned-proposal record. An
 * explicit decision for it refuses; a carried one is dropped.
 */
const deletedWithDependents = (
  opening: RemoteBranchReconciliationEntry,
  base: Parameters<typeof externalDeletionEntry>[0],
  dependents: readonly RemoteBranchOrphanedProposal[],
  context: DeletionContext
): RemoteInventoryBranchEntry => {
  const initialHead = opening.initialHeadRevision as string;
  const decision = decisionFor(context.decisions, opening.name);
  const named = dependents.map((item) => `!${item.objectId}`).join(", ");
  if (decision && !context.decisions?.carried) {
    fail(
      `the decision for ${opening.name} cannot record its deletion: merge request ${named} is open from or into it; remove the decision, and the branch is recorded as deleted with an open merge request and kept pending, or restore the branch`,
      "remote-deletion-decision-invalid"
    );
  }
  const source = dependents.filter((item) => item.relation === "source");
  if (source.length > 0 && !context.absence) {
    fail(
      `branch ${opening.name} was deleted while a proposal on it is still open, and these pages do not confirm with a direct read that it is gone; report the branch, its opening head ${initialHead}, and the open proposal to the user, or fetch the pages with this runtime's fetcher`,
      "remote-deletion-decision-invalid"
    );
  }
  const merged = base.proposals.find(
    (proposal) =>
      proposal.observedFinally !== false &&
      proposal.state === "merged" &&
      proposal.headRevision === initialHead
  );
  const entry = externalDeletionEntry(
    base,
    initialHead,
    [
      ...dependents.map(
        (item) =>
          `Deleted while merge request !${item.objectId} ${item.relation === "source" ? "from" : "into"} it was still open.`
      ),
      ...(merged
        ? [
            `Merge request !${merged.objectId} merged its head, but the deletion is not recorded as proven while another open merge request depends on the branch.`,
          ]
        : []),
      ...(decision
        ? [
            "The recorded decision for it was not carried, because an open merge request now needs the branch.",
          ]
        : []),
      `This records no delivery, merge, or obsolescence; its last known head is ${initialHead}.`,
    ].join(" ")
  );
  return context.absence
    ? {
        ...entry,
        orphanedProposals: {
          absence: absenceRecord(context.absence),
          kind: "deleted-branch",
          openProposals: [...dependents],
        },
      }
    : entry;
};

/** An audited deletion under a decision, judged by the final records. */
const auditedEntry = (
  opening: RemoteBranchReconciliationEntry,
  base: Parameters<typeof externalDeletionEntry>[0],
  finalRecords: readonly ProposalRecord[],
  decision: Decision
): RemoteInventoryBranchEntry => {
  const states = new Set(finalRecords.map((proposal) => proposal.state));
  let classification: "closed-unmerged" | "no-proposal";
  if (states.size === 0) {
    classification = "no-proposal";
  } else if (states.has("closed") && !states.has("merged")) {
    classification = "closed-unmerged";
  } else {
    return fail(
      `branch ${opening.name} has a merged proposal record that does not prove its deletion, so no decision can record it; report it to the user`,
      "remote-deletion-decision-invalid"
    );
  }
  if (Boolean(decision.obsoleteProof) === Boolean(decision.supersession)) {
    fail(
      `the decision for ${opening.name} must name exactly one of obsoleteProof or supersession`,
      "remote-deletion-decision-invalid"
    );
  }
  return {
    ...base,
    classification,
    disposition: "deleted-proven-obsolete",
    evidence: [...decision.evidence],
    obsoleteProof: decision.obsoleteProof ?? null,
    ...(decision.supersession
      ? { supersession: { ...decision.supersession } }
      : {}),
  };
};

const deletedEntry = (
  opening: RemoteBranchReconciliationEntry,
  proposals: ProposalRecord[],
  context: DeletionContext
): RemoteInventoryBranchEntry => {
  const initialHead = opening.initialHeadRevision as string;
  const base = {
    finalHeadRevision: null,
    initialHeadRevision: initialHead,
    name: opening.name,
    proposals,
    protected: opening.protected,
  };
  const finalRecords = proposals.filter(
    (proposal) => proposal.observedFinally !== false
  );
  // Open dependents come before any proof: a branch an open merge request
  // still needs is never recorded as proven deleted.
  const dependents = openDependents(
    opening.name,
    finalRecords,
    context.openTargets
  );
  if (dependents.length > 0) {
    return deletedWithDependents(opening, base, dependents, context);
  }
  const decision = decisionFor(context.decisions, opening.name);
  const carried = context.decisions?.carried === true;
  const merged = mergedProof(initialHead, proposals);
  if (merged && decision && !carried) {
    fail(
      `branch ${opening.name} is already proven obsolete by its merged proposal; remove its decision`,
      "remote-deletion-decision-invalid"
    );
  }
  if (merged) {
    return { ...base, ...merged };
  }
  let notCarried = "";
  if (decision && !carried) {
    return auditedEntry(opening, base, finalRecords, decision);
  }
  if (decision) {
    // A carried decision never refuses the build: what it can no longer
    // record is treated as deleted outside the run, which keeps it pending.
    try {
      return auditedEntry(opening, base, finalRecords, decision);
    } catch (error) {
      if (!(error instanceof SimpleChangesError)) {
        throw error;
      }
      notCarried = ` The recorded decision for it was not carried: ${error.message.replace("Cannot build the remote inventory: ", "")}.`;
    }
  }
  // Nothing proves the work obsolete and this run never proposed or
  // approved deleting it, so it was deleted outside the run. Record that
  // truthfully: ambiguous, with no proof, and never delivered or obsolete.
  return externalDeletionEntry(
    base,
    initialHead,
    `Deleted outside this run: present at ${initialHead} in the opening inventory and absent from the final inventory, with no merged proposal or decision that proves it obsolete. This records no delivery, merge, or obsolescence; its last known head is ${initialHead}.${notCarried}`
  );
};

const presentEntry = (
  opening: RemoteBranchReconciliationEntry | undefined,
  current: RemoteInventoryBranchItem,
  proposals: ProposalRecord[],
  targetBranch: string
): RemoteInventoryBranchEntry => {
  const initialHead = opening?.initialHeadRevision ?? null;
  const moved = initialHead !== null && initialHead !== current.headRevision;
  let evidence: string;
  if (!opening) {
    evidence = `Arrived after the opening inventory at ${current.headRevision}; preserved.`;
  } else if (moved) {
    evidence = `Moved from ${initialHead} to ${current.headRevision} after the opening inventory; preserved.`;
  } else {
    evidence = `Present at ${current.headRevision} in the opening and final inventories; preserved.`;
  }
  return {
    ...preservedClassification(
      current.name,
      current.protected,
      targetBranch,
      opening === undefined || moved,
      proposals
    ),
    evidence: [evidence],
    finalHeadRevision: current.headRevision,
    initialHeadRevision: initialHead,
    name: current.name,
    obsoleteProof: null,
    proposals,
    protected: current.protected,
  };
};

const assertDecisionsUsed = (
  decisions: DecisionSet | null,
  used: ReadonlySet<string>
): void => {
  // A carried decision is dropped where it no longer applies.
  if (decisions?.carried) {
    return;
  }
  const names = (decisions?.value.deletedBranches ?? []).map(
    (decision) => decision.name
  );
  if (new Set(names).size !== names.length) {
    fail(
      "each deleted branch may have only one decision",
      "remote-deletion-decision-invalid"
    );
  }
  const unused = names.filter((name) => !used.has(name));
  if (unused.length > 0) {
    fail(
      `decisions name branches that were neither deleted during the run nor present in both inventories: ${unused.join(", ")}`,
      "remote-deletion-decision-invalid"
    );
  }
};

/** Why the build cannot propose deleting a branch at a head, if anything. */
type DeletionBlockers = (name: string, headRevision: string) => string[];

const deletionBlockers = (
  snapshot: Snapshot,
  resolveHolds: RemoteInventoryHoldResolver | undefined
): DeletionBlockers => {
  const general: string[] = [];
  let holds: RemoteBranchHolds | null = null;
  if (resolveHolds) {
    try {
      holds = resolveHolds(
        snapshot.input.targetBranch,
        snapshot.target.headRevision
      );
    } catch (error) {
      general.push(
        `live worktrees and claims could not be checked (${error instanceof Error ? error.message : String(error)})`
      );
    }
  } else {
    general.push(
      "no repository was available to check live worktrees and claims"
    );
  }
  if (snapshot.openTargets === null) {
    general.push(
      "the proposal pages do not list open proposal targets, so an open proposal targeting the branch cannot be ruled out"
    );
  }
  return (name, headRevision) => [
    ...general,
    ...(holds
      ? holdReasons(name, headRevision, holds, snapshot.openTargets)
      : []),
  ];
};

/**
 * A decision for a branch still present approves deleting it: the build
 * proposes the deletion, and once the branch is gone the same decision
 * records it. Rather than restating the receipt's rules, it builds the entry
 * exactly as the later build will and judges it with the receipt's own
 * per-branch validator, so a proposal is made only when the identical
 * decision will record the deletion. On top of that it refuses what the
 * receipt cannot see: a head that moved during the run (the receipt would
 * check the opening head, not the deleted one), an open proposal into the
 * branch, and a live worktree or claim.
 */
const presentDecisionProposal = (
  opening: RemoteBranchReconciliationEntry,
  current: RemoteInventoryBranchItem,
  proposals: ProposalRecord[],
  decisions: DecisionSet,
  target: { targetBranch: string; targetRevision: string },
  blockers: DeletionBlockers,
  openTargets: readonly RemoteBranchOpenProposalTarget[] | null
): RemoteInventoryDeletionProposal => {
  const { name } = current;
  const head = current.headRevision;
  const refuse = (why: string): never =>
    fail(
      `the decision for ${name} cannot approve deleting it: ${why}`,
      "remote-deletion-decision-invalid"
    );
  const reason = (error: unknown): string =>
    (error instanceof Error ? error.message : String(error)).replace(
      "Cannot build the remote inventory: ",
      ""
    );
  if (name === target.targetBranch || current.protected) {
    refuse("it is the canonical target or a protected branch");
  }
  if (opening.initialHeadRevision !== head) {
    refuse(
      `its head moved from ${opening.initialHeadRevision} to ${head} during the run; decide it from the next run's opening inventory`
    );
  }
  let deleted: RemoteInventoryBranchEntry;
  try {
    deleted = deletedEntry(opening, proposals, {
      absence: undefined,
      decisions,
      openTargets,
    });
  } catch (error) {
    return refuse(
      `once it is deleted, the build would refuse it (${reason(error)})`
    );
  }
  const {
    externalDeletion,
    mergedHeadAncestry,
    orphanedProposals: _orphaned,
    supersession,
    ...entry
  } = deleted;
  if (externalDeletion) {
    return refuse("it has no decision to record its deletion");
  }
  if (mergedHeadAncestry || entry.disposition === "deleted-merged") {
    return refuse("its merged proposal already proves it; remove its decision");
  }
  try {
    validateLedgerBranchEntry(
      entry,
      target,
      supersession ? { ...supersession, branch: name } : undefined
    );
  } catch (error) {
    refuse(
      `once it is deleted, the receipt would refuse it (${reason(error)})`
    );
  }
  const reasons = blockers(name, head);
  if (reasons.length > 0) {
    refuse(reasons.join("; "));
  }
  return {
    basis: "decision",
    headRevision: head,
    name,
    proof: entry.obsoleteProof ?? "supersession",
  };
};

/**
 * Merged-proposal heads the provider proves finished, split into deletion
 * proposals and branches held back with every reason.
 */
const mergedHeadProposals = (
  branches: readonly RemoteInventoryBranchEntry[],
  targetBranch: string,
  decided: ReadonlySet<string>,
  blockers: DeletionBlockers
): Pick<
  RemoteInventoryBuild["summary"],
  "deletionProposals" | "heldBranches"
> => {
  const deletionProposals: RemoteInventoryDeletionProposal[] = [];
  const heldBranches: RemoteInventoryBuild["summary"]["heldBranches"] = [];
  for (const branch of branches) {
    const candidate = decided.has(branch.name)
      ? null
      : mergedHeadDeletionCandidate(branch, targetBranch);
    if (!candidate) {
      continue;
    }
    const reasons = blockers(branch.name, candidate.headRevision);
    if (reasons.length > 0) {
      heldBranches.push({
        headRevision: candidate.headRevision,
        name: branch.name,
        reasons,
      });
      continue;
    }
    deletionProposals.push({
      basis: "merged-proposal-head",
      headRevision: candidate.headRevision,
      name: branch.name,
      proof: "merged-proposal-head",
      proposalObjectId: candidate.proposalObjectId,
    });
  }
  return { deletionProposals, heldBranches };
};

/** What a caller requires of the pages beyond what the builder checks. */
export interface RemoteInventoryRequirements {
  /** Every opening branch missing from the listing needs a direct 404. */
  requireAbsenceChecks?: boolean;
  /** The pages must carry the fetcher's `listing` checks. */
  requireListingChecks?: boolean;
  /** Every proposal page must list its open proposal targets. */
  requireOpenProposalTargets?: boolean;
}

const assertRequirements = (
  snapshot: Snapshot,
  requirements: RemoteInventoryRequirements
): void => {
  if (requirements.requireListingChecks && !snapshot.input.listing) {
    incomplete(
      "these pages do not carry the fetcher's listing checks; fetch them with this runtime's fetcher"
    );
  }
  if (
    requirements.requireOpenProposalTargets &&
    snapshot.openTargets === null
  ) {
    incomplete(
      "these pages do not list open proposal targets, so a deleted branch cannot be shown free of an open merge request into it; fetch them with this runtime's fetcher"
    );
  }
};

const deletedOpeningEntry = (
  openingBranch: RemoteBranchReconciliationEntry,
  proposals: ProposalRecord[],
  snapshot: Snapshot,
  decisions: DecisionSet | null,
  requirements: RemoteInventoryRequirements
): RemoteInventoryBranchEntry => {
  const { input } = snapshot;
  if (openingBranch.name === input.targetBranch || openingBranch.protected) {
    fail(
      `${openingBranch.protected ? "protected branch" : "the canonical target"} ${openingBranch.name} is missing from the final inventory`,
      "remote-branch-changed"
    );
  }
  const absence = snapshot.absence.get(openingBranch.name);
  // A listing item skipped cannot pose as a deletion and make what remains
  // read as clean: every missing opening branch is confirmed gone.
  if (requirements.requireAbsenceChecks && !absence) {
    incomplete(
      `GitLab's listing lacks opening branch ${openingBranch.name}, and these pages do not confirm with a direct read that it is gone`
    );
  }
  return deletedEntry(openingBranch, proposals, {
    absence,
    decisions,
    openTargets: snapshot.openTargets,
  });
};

const explicitKeepDecisions = (
  decisions: DecisionSet | null
): RemoteBranchKeepDecision[] => {
  // Do not carry a past approval from a receipt or arbitrary proposal prose.
  const keeps = decisions?.carried ? [] : (decisions?.value.keepBranches ?? []);
  const names = new Set(
    (decisions?.value.deletedBranches ?? []).map(({ name }) => name)
  );
  for (const keep of keeps) {
    if (
      names.has(keep.name) ||
      !(keep.approvedBy.trim() && keep.reason.trim())
    ) {
      fail(
        `conflicting or incomplete remote keep decision for ${keep.name}`,
        "remote-deletion-decision-invalid"
      );
    }
    names.add(keep.name);
  }
  return keeps;
};

const buildFinal = (
  snapshot: Snapshot,
  openingValue: unknown,
  decisions: DecisionSet | null,
  resolveHolds: RemoteInventoryHoldResolver | undefined,
  requirements: RemoteInventoryRequirements
): RemoteInventoryBuild => {
  const opening = validateOpeningRemoteInventory(openingValue);
  const { input } = snapshot;
  if (
    opening.provider !== input.provider ||
    opening.project !== input.project ||
    opening.targetBranch !== input.targetBranch
  ) {
    fail(
      `the final pages describe ${input.provider} ${input.project} ${input.targetBranch}, but the opening inventory describes ${opening.provider} ${opening.project} ${opening.targetBranch}`,
      "remote-reconciliation-mismatch"
    );
  }
  assertRequirements(snapshot, requirements);
  const keepDecisions = explicitKeepDecisions(decisions);
  const openingNames = new Set(opening.branches.map((branch) => branch.name));
  const deleted = new Set<string>();
  const moved: string[] = [];
  const blockers = deletionBlockers(snapshot, resolveHolds);
  const approved: RemoteInventoryDeletionProposal[] = [];
  const branches: RemoteInventoryBranchEntry[] = opening.branches.map(
    (openingBranch) => {
      const current = snapshot.branches.get(openingBranch.name);
      const proposals = mergedProposalRecords(
        openingBranch.proposals,
        snapshot.proposalsByBranch.get(openingBranch.name) ?? []
      );
      if (!current) {
        deleted.add(openingBranch.name);
        return deletedOpeningEntry(
          openingBranch,
          proposals,
          snapshot,
          decisions,
          requirements
        );
      }
      if (current.protected !== openingBranch.protected) {
        fail(
          `branch ${current.name} changed protection during the run; a receipt cannot record both states, so report it and take a fresh opening inventory on the next run`,
          "remote-branch-changed"
        );
      }
      if (
        current.headRevision !== openingBranch.initialHeadRevision &&
        current.name !== input.targetBranch
      ) {
        moved.push(current.name);
      }
      // A carried decision never becomes approval to delete a branch that
      // is present again.
      if (
        decisions &&
        !decisions.carried &&
        decisionFor(decisions, current.name) !== undefined
      ) {
        approved.push(
          presentDecisionProposal(
            openingBranch,
            current,
            proposals,
            decisions,
            {
              targetBranch: input.targetBranch,
              targetRevision: snapshot.target.headRevision,
            },
            blockers,
            snapshot.openTargets
          )
        );
      }
      return presentEntry(
        openingBranch,
        current,
        proposals,
        input.targetBranch
      );
    }
  );
  const decided = new Set(approved.map((proposal) => proposal.name));
  assertDecisionsUsed(decisions, new Set([...deleted, ...decided]));
  const arrived = [...snapshot.branches.keys()]
    .filter((name) => !openingNames.has(name))
    .sort(byName);
  for (const name of arrived) {
    branches.push(
      presentEntry(
        undefined,
        snapshot.branches.get(name) as RemoteInventoryBranchItem,
        (snapshot.proposalsByBranch.get(name) ?? []).map((proposal) => ({
          ...proposal,
          observedInitially: false,
        })),
        input.targetBranch
      )
    );
  }
  // Appended before the ledger names are taken, so their proposals count in
  // the final coverage; neither branch count includes them.
  const branchless = branchlessSources(
    snapshot,
    new Set(branches.map((branch) => branch.name))
  );
  branches.push(...branchlessEntries(branchless));
  for (const branch of branches) {
    branch.evidence.push(...inputEvidence(snapshot));
  }
  const ledgerNames = new Set(branches.map((branch) => branch.name));
  const draft: RemoteBranchReconciliationReceipt = {
    branches,
    finalBranchCount: snapshot.branches.size,
    finalCoverage: PLACEHOLDER_COVERAGE,
    finalInventoryComplete: true,
    initialBranchCount: opening.initialBranchCount,
    initialCoverage: opening.initialCoverage,
    initialInventoryComplete: true,
    observedAt: input.observedAt,
    project: input.project,
    provider: input.provider,
    schemaVersion: 1,
    targetBranch: input.targetBranch,
    targetRevision: snapshot.target.headRevision,
  };
  const receipt: RemoteInventoryReceipt = {
    ...draft,
    branches,
    finalCoverage: withLedgerDigests(
      draft,
      "final",
      coveragePages(snapshot, ledgerNames)
    ),
    ...(snapshot.openTargets
      ? { openProposalTargets: snapshot.openTargets }
      : {}),
  };
  const split = splitRemoteBranchReconciliationInput(receipt);
  const validated = validateRemoteBranchReconciliation(
    split.receipt,
    split.ancestryProofs,
    split.supersessions,
    split.externalDeletions,
    {
      openProposalTargets: split.openProposalTargets,
      orphanedProposals: split.orphanedProposals,
    }
  );
  if (
    remoteInventoryDigest(opening, "final") !==
    remoteInventoryDigest(validated, "initial")
  ) {
    fail(
      "the final receipt does not begin from the exact opening inventory",
      "remote-reconciliation-mismatch"
    );
  }
  const merged = mergedHeadProposals(
    branches,
    input.targetBranch,
    decided,
    blockers
  );
  const consideredNames = new Set([
    ...merged.deletionProposals.map(({ name }) => name),
    ...merged.heldBranches.map(({ name }) => name),
    ...keepDecisions.map(({ name }) => name),
  ]);
  const keepScopes = branches.flatMap((branch) => {
    if (
      !consideredNames.has(branch.name) ||
      branch.name === input.targetBranch
    ) {
      return [];
    }
    const scope = remoteBranchKeepScope(branch, receipt, snapshot.openTargets);
    return scope ? [scope] : [];
  });
  const intentionalKeeps = keepDecisions.filter((keep) =>
    matchesRemoteKeepScope(
      keepScopes.find((scope) => scope.name === keep.name) ?? null,
      keep
    )
  );
  const keptNames = new Set(intentionalKeeps.map(({ name }) => name));
  const staleKeeps = keepDecisions
    .filter(({ name }) => !keptNames.has(name))
    .map(({ name }) => name);
  const dependentNames = new Set(
    split.orphanedProposals.map((entry) => entry.branch)
  );
  const deletedWithOpenProposal = branches.flatMap((branch) => {
    const dependents =
      branch.externalDeletion && branch.initialHeadRevision
        ? (branch.orphanedProposals?.openProposals ??
          openDependents(
            branch.name,
            branch.proposals.filter(
              (proposal) => proposal.observedFinally !== false
            ),
            snapshot.openTargets
          ))
        : [];
    return dependents.length > 0
      ? [
          {
            lastHeadRevision: branch.initialHeadRevision as string,
            name: branch.name,
            openProposals: dependents,
          },
        ]
      : [];
  });
  for (const item of deletedWithOpenProposal) {
    dependentNames.add(item.name);
  }
  return {
    phase: "final",
    receipt,
    summary: {
      arrivedBranches: arrived,
      branches: snapshot.branches.size,
      branchlessProposals: branchlessSummary(branchless),
      deletedBranches: [...deleted],
      deletedWithOpenProposal,
      deletionProposals: [
        ...merged.deletionProposals.filter(({ name }) => !keptNames.has(name)),
        ...approved,
      ],
      ...(intentionalKeeps.length > 0 ? { intentionalKeeps } : {}),
      ...(keepScopes.length > 0 ? { keepScopes } : {}),
      ...(staleKeeps.length > 0 ? { staleKeeps } : {}),
      externallyDeletedBranches: split.externalDeletions
        .filter((deletion) => !dependentNames.has(deletion.branch))
        .map((deletion) => ({
          lastHeadRevision: deletion.lastHeadRevision,
          name: deletion.branch,
        })),
      heldBranches: merged.heldBranches,
      movedBranches: moved,
      proposals: branches.reduce(
        (total, branch) =>
          total +
          branch.proposals.filter(
            (proposal) => proposal.observedFinally !== false
          ).length,
        0
      ),
      targetRevision: receipt.targetRevision,
    },
  };
};

/**
 * The decisions a recorded receipt already proves, to refresh it without
 * the decisions file: each deletion recorded with `target-contains-head` or
 * `provider-diff-empty`, and each recorded supersession, re-joined by the
 * caller from its sidecar. A carried decision applies only to a branch still
 * absent and still free of open merge requests, is dropped wherever it no
 * longer applies, and never refuses the build; recording re-checks it with
 * Git. A decision for a branch that is still present is never recorded, so
 * nothing carries it.
 */
export const carriedRemoteInventoryDecisions = (
  receipt: RemoteBranchReconciliationReceipt,
  supersessions: readonly RemoteBranchSupersession[]
): RemoteInventoryDecisions | null => {
  const evidence = (name: string): string[] => {
    const entry = receipt.branches.find((branch) => branch.name === name);
    const recorded = [...new Set(entry?.evidence ?? [])];
    return recorded.length > 0
      ? recorded
      : [`Carried from the recorded reconciliation of ${name}.`];
  };
  const deletedBranches: NonNullable<
    RemoteInventoryDecisions["deletedBranches"]
  > = [
    ...receipt.branches.flatMap((branch) =>
      branch.disposition === "deleted-proven-obsolete" &&
      (branch.obsoleteProof === "target-contains-head" ||
        branch.obsoleteProof === "provider-diff-empty")
        ? [
            {
              evidence: evidence(branch.name),
              name: branch.name,
              obsoleteProof: branch.obsoleteProof,
            },
          ]
        : []
    ),
    ...supersessions.map((supersession) => ({
      evidence: evidence(supersession.branch),
      name: supersession.branch,
      supersession: {
        approvedBy: supersession.approvedBy,
        initialHeadRevision: supersession.initialHeadRevision,
        reason: supersession.reason,
        replacementRevisions: [...supersession.replacementRevisions],
      },
    })),
  ];
  return deletedBranches.length === 0
    ? null
    : validateSchema<RemoteInventoryDecisions>("remote-inventory-decisions", {
        deletedBranches,
        schemaVersion: 1,
      });
};

/**
 * Builds the opening receipt from one snapshot, or, given the exact opening
 * receipt the run started with, the final reconciliation receipt over the
 * union of both inventories. Either result is validated with the runtime's
 * own receipt validator before it is returned. `carriedDecisions` are the
 * recorded receipt's own proven deletions; a decisions file replaces them.
 */
export const buildRemoteInventory = (
  pages: unknown,
  options: RemoteInventoryRequirements & {
    carriedDecisions?: RemoteInventoryDecisions | null;
    decisions?: unknown;
    opening?: unknown;
    resolveHolds?: RemoteInventoryHoldResolver;
  } = {}
): RemoteInventoryBuild => {
  const snapshot = readSnapshot(pages);
  if (options.opening === undefined) {
    if (options.decisions !== undefined) {
      fail(
        "remote inventory decisions apply only to a final inventory",
        "remote-deletion-decision-invalid"
      );
    }
    return buildOpening(snapshot);
  }
  let decisions: DecisionSet | null = null;
  if (options.decisions !== undefined) {
    decisions = {
      carried: false,
      value: validateSchema<RemoteInventoryDecisions>(
        "remote-inventory-decisions",
        options.decisions
      ),
    };
  } else if (options.carriedDecisions) {
    decisions = { carried: true, value: options.carriedDecisions };
  }
  return buildFinal(
    snapshot,
    options.opening,
    decisions,
    options.resolveHolds,
    options
  );
};
