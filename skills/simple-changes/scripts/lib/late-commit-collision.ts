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

const pathRefusal = (path: string): string | null => {
  if (!safePath(path)) {
    return "A changed path has ambiguous spelling; independence is unproven.";
  }
  return migration.test(path)
    ? `Potential migration ordering overlap at ${path}.`
    : null;
};

const readEdgePaths = (
  checkout: string,
  revisions: readonly string[],
  targetIndex: number,
  refuse: (reason: string) => null
): Set<string> | null => {
  const paths = new Set<string>();
  let bytes = 0;
  // The end-to-end diff can hide a protected change reverted by a later
  // commit. Read each first-parent edge and bound the accumulated evidence.
  for (let i = 0; i < targetIndex; i += 1) {
    const revision = revisions[i];
    const parent = revisions[i + 1];
    if (!(revision && parent && singleParentEdge(checkout, revision, parent))) {
      return refuse(
        "First-parent history is incomplete or includes a merge; exact commit paths are not proven."
      );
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
      return refuse(
        "Changed-path evidence was unavailable or exceeded the bounded scan; independence is unproven."
      );
    }
    for (const path of diff.stdout.split("\0").filter(Boolean)) {
      const failure = pathRefusal(path);
      if (failure) {
        return refuse(failure);
      }
      paths.add(path);
      if (paths.size > 64) {
        return refuse(
          "More than 64 changed paths; bounded scan cannot prove independence."
        );
      }
    }
    if (!(diff.stdout || identicalTrees(checkout, parent, revision))) {
      return refuse(
        "An empty path list could not be confirmed against the commit trees."
      );
    }
  }
  return paths;
};

export const boundedLateCommitPaths = (
  lease: LoopLease,
  candidate: WorktreeInventory,
  target: string | null,
  onRefusal: (reason: string) => void = () => undefined
): string[] | null => {
  const refuse = (reason: string): null => {
    onRefusal(reason);
    return null;
  };
  const scope = lease.shipmentScope;
  const head = candidate.headSha;
  if (
    !(
      target !== null &&
      head &&
      scope &&
      exactSha.test(target) &&
      exactSha.test(head)
    )
  ) {
    return refuse(
      "No exact frozen target, candidate HEAD, or shipment scope to compare."
    );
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
    return refuse("Frozen path list is ambiguous or exceeds the bounded scan.");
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
    return refuse(
      "The exact target is not proven within 16 first-parent steps."
    );
  }
  const paths = readEdgePaths(
    lease.primaryCheckout,
    revisions,
    revisions.indexOf(target),
    refuse
  );
  if (!paths) {
    return null;
  }
  for (const path of paths) {
    const key = path.toLowerCase();
    const collision = protectedPaths.find((protectedPath) => {
      const p = protectedPath.toLowerCase();
      return key === p || key.startsWith(`${p}/`) || p.startsWith(`${key}/`);
    });
    if (collision) {
      return refuse(`Path overlap: ${path} touches frozen path ${collision}.`);
    }
  }
  return [...paths];
};
