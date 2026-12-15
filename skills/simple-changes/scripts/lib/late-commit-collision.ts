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
  const diff = runGit(
    lease.primaryCheckout,
    [
      "diff",
      "--no-ext-diff",
      "--name-only",
      "--no-renames",
      "-z",
      target,
      head,
      "--",
    ],
    true
  );
  if (
    diff.exitCode !== 0 ||
    diff.stdout.length > 16_384 ||
    (diff.stdout !== "" && !diff.stdout.endsWith("\0"))
  ) {
    return null;
  }
  const paths = diff.stdout.split("\0").filter(Boolean);
  if (
    paths.length > 64 ||
    paths.some((path) => !safePath(path) || migration.test(path))
  ) {
    return null;
  }
  // No output is allowed only when separate tree evidence establishes that
  // the two commits actually have identical trees.
  if (!paths.length && head !== target) {
    const trees = runGit(
      lease.primaryCheckout,
      ["rev-parse", `${target}^{tree}`, `${head}^{tree}`],
      true
    )
      .stdout.trim()
      .split(LINE_BREAK);
    if (
      trees.length !== 2 ||
      !exactSha.test(trees[0] ?? "") ||
      trees[0] !== trees[1]
    ) {
      return null;
    }
  }
  const normalized = protectedPaths.map((path) => path.toLowerCase());
  if (
    paths.some((path) => {
      const key = path.toLowerCase();
      return normalized.some(
        (p) => key === p || key.startsWith(`${p}/`) || p.startsWith(`${key}/`)
      );
    })
  ) {
    return null;
  }
  return paths;
};
