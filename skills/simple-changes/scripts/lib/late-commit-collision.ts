import { runGit } from "./process.ts";
import type { LoopLease, WorktreeInventory } from "./types.ts";

const TRAILING_DOT_OR_SPACE = /[. ]$/;
const LINE_BREAK = /\r?\n/;
const exactSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const ordinary = /^[A-Za-z0-9_.@()+ /-]+$/;
const migration =
  /(^|[/. _-])(?:migration|migrations|schema|supabase|drizzle|prisma)(?:[/. _-]|$)|\.sql$/i;

// Use a restrictive syntax before normalizing: unrecognized or lossy paths
// cannot prove independence. Check prefixes as file/directory collisions.
const safePath = (value: string): boolean =>
  ordinary.test(value) &&
  !value
    .split("/")
    .some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        TRAILING_DOT_OR_SPACE.test(segment)
    );

const identicalTrees = (checkout: string, left: string, right: string) => {
  const proof = runGit(
    checkout,
    ["rev-parse", `${left}^{tree}`, `${right}^{tree}`],
    true
  );
  const [first, second, ...extra] = proof.stdout.trim().split(LINE_BREAK);
  return (
    proof.exitCode === 0 &&
    Boolean(first && exactSha.test(first)) &&
    first === second &&
    extra.length === 0
  );
};

// The first-parent walk cannot verify a merge's side-history paths.
const singleParentEdge = (
  checkout: string,
  revision: string | undefined,
  parent: string | undefined
): boolean => {
  if (!(revision && parent)) {
    return false;
  }
  const result = runGit(
    checkout,
    ["rev-list", "--parents", "--max-count=1", revision],
    true
  );
  return (
    result.exitCode === 0 && result.stdout.trim() === `${revision} ${parent}`
  );
};

const readEdgePaths = (
  checkout: string,
  revisions: readonly string[],
  targetIndex: number
): Set<string> | null => {
  const paths = new Set<string>();
  let bytes = 0;
  // The end-to-end diff can hide a protected change reverted by a later
  // commit. Read each first-parent edge and bound the accumulated evidence.
  for (let i = 0; i < targetIndex; i += 1) {
    const revision = revisions[i];
    const parent = revisions[i + 1];
    if (!(revision && parent && singleParentEdge(checkout, revision, parent))) {
      return null;
    }
    const diff = runGit(
      checkout,
      [
        "diff",
        "--no-ext-diff",
        "--name-only",
        "--no-renames",
        "--ignore-submodules=none",
        "-z",
        parent,
        revision,
        "--",
      ],
      true
    );
    bytes += Buffer.byteLength(diff.stdout);
    if (
      diff.exitCode !== 0 ||
      bytes > 16_384 ||
      (diff.stdout !== "" && !diff.stdout.endsWith("\0"))
    ) {
      return null;
    }
    for (const path of diff.stdout.split("\0").filter(Boolean)) {
      if (!safePath(path) || migration.test(path)) {
        return null;
      }
      paths.add(path);
      if (paths.size > 64) {
        return null;
      }
    }
    if (!(diff.stdout || identicalTrees(checkout, parent, revision))) {
      return null;
    }
  }
  return paths;
};

export const boundedLateCommitPaths = (
  lease: LoopLease,
  candidate: WorktreeInventory,
  target: string | null
): string[] | null => {
  const scope = lease.shipmentScope;
  const head = candidate.headSha;
  if (
    !(target && head && scope && exactSha.test(target) && exactSha.test(head))
  ) {
    return null;
  }
  const protectedPaths = [
    ...scope.plan.units.flatMap((unit) => unit.paths),
    ...scope.openingChanges.flatMap((entry) =>
      entry.originalPath ? [entry.path, entry.originalPath] : [entry.path]
    ),
  ];
  if (
    protectedPaths.length > 2000 ||
    protectedPaths.some((path) => !safePath(path))
  ) {
    return null;
  }
  // Check at most 16 first-parent steps and require the exact target on
  // that path. Do not search the whole graph for a possible merge base.
  const history = runGit(
    lease.primaryCheckout,
    ["rev-list", "--first-parent", "--max-count=17", head],
    true
  );
  const revisions = history.stdout.split(LINE_BREAK).filter(Boolean);
  if (
    history.exitCode !== 0 ||
    revisions[0] !== head ||
    revisions.some((revision) => !exactSha.test(revision)) ||
    !revisions.includes(target)
  ) {
    return null;
  }
  const paths = readEdgePaths(
    lease.primaryCheckout,
    revisions,
    revisions.indexOf(target)
  );
  if (!paths) {
    return null;
  }
  const normalized = protectedPaths.map((path) => path.toLowerCase());
  if (
    [...paths].some((path) => {
      const key = path.toLowerCase();
      return normalized.some(
        (p) => key === p || key.startsWith(`${p}/`) || p.startsWith(`${key}/`)
      );
    })
  ) {
    return null;
  }
  return [...paths];
};
