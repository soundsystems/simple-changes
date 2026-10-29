import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { LostGitAnswerError } from "./git-complete.ts";
import { readHeldUnits } from "./held-units.ts";
import {
  LS_TREE_ENTRY_PATTERN,
  OUTCOME_DRAFT_MARKER,
  OUTCOME_DRAFT_REVIEW,
  readLoopLease,
  resolvedCurrentTargetRevision,
  targetDiffPaths,
  targetRenameOriginals,
} from "./loop-lease.ts";
import { runGit } from "./process.ts";
import { withReadOnlyGit } from "./read-only-git.ts";
import type {
  HeldUnitHold,
  LoopLease,
  ShipmentOutcomeReceipt,
} from "./types.ts";

/**
 * Pre-fills a `loop record-outcome` receipt from Git for the active run. It
 * only reads: the lease file and Git objects, with no lock and no write.
 * Every reason, summary, and evidence item is a placeholder carrying
 * `OUTCOME_DRAFT_MARKER`, which `loop record-outcome` refuses, so the draft
 * cannot be recorded until a person or agent has reviewed and replaced each
 * one. Classifications and unit dispositions are suggestions to check.
 */

const COMMIT_CONTEXT_LIMIT = 6;
const MISMATCH_PATH_LIMIT = 5;
const LS_TREE_DIRECTORY_PATTERN = /^\d+\s+tree\s/u;
// A whole `ls-tree` entry is one line ending with a line break.
const ONE_LINE = /^[^\n]*\n$/u;

/**
 * A draft receipt: the outcome plus a `draftReview` field that no runtime's
 * shipment-outcome schema accepts, so even a draft with nothing else to
 * replace cannot be recorded until a reviewer deletes it.
 */
export type ShipmentOutcomeDraftReceipt = {
  draftReview: string;
} & ShipmentOutcomeReceipt;

export interface ShipmentOutcomeDraft {
  draft: ShipmentOutcomeDraftReceipt;
  placeholders: number;
  recordCommand: string;
  summary: {
    additionalPaths: number;
    deletedPaths: string[];
    externalTargetChanges: number;
    /** Units `loop hold-unit` held; the draft never suggests a disposition for them. */
    heldUnits: string[];
    openingTargetRevision: string;
    releaseGenerated: number;
    targetRevision: string;
    units: number;
  };
  warnings: string[];
}

/**
 * Short commit IDs that changed each path between the opening and final
 * target, newest first, from one `git log` call. Merge commits list no paths,
 * so a path reached only through a merge shows the commits it merged.
 */
const commitsByPath = (
  repositoryPath: string,
  openingRevision: string,
  finalRevision: string
): Map<string, string[]> => {
  const commits = new Map<string, string[]>();
  const output = runGit(repositoryPath, [
    "log",
    "--no-show-signature",
    "--format=%x01%h",
    "--name-only",
    "--no-renames",
    "-z",
    `${openingRevision}..${finalRevision}`,
  ]).stdout;
  for (const record of output.split("\u0001")) {
    const [commit, ...paths] = record.split("\0");
    if (!commit) {
      continue;
    }
    for (const raw of paths) {
      const path = raw.startsWith("\n") ? raw.slice(1) : raw;
      if (path) {
        commits.set(path, [...(commits.get(path) ?? []), commit]);
      }
    }
  }
  return commits;
};

const commitContext = (
  commits: ReadonlyMap<string, readonly string[]>,
  paths: readonly string[]
): string => {
  const touched = [
    ...new Set(paths.flatMap((path) => commits.get(path) ?? [])),
  ];
  if (touched.length === 0) {
    return "no commit since loop start changed it";
  }
  const shown = touched.slice(0, COMMIT_CONTEXT_LIMIT).join(", ");
  const more = touched.length - COMMIT_CONTEXT_LIMIT;
  return `commits since loop start: ${shown}${more > 0 ? ` and ${more} more` : ""}`;
};

/**
 * The final-target entry for a path, as `mode:type:object` in the form
 * `loop record-outcome` compares. It is null only when `git ls-tree` succeeds
 * and names no blob or gitlink there (a directory, which the recorder also
 * reads as null, or nothing, which a direct tree lookup's exit code, which a
 * lost answer cannot fake, must confirm). A failed read throws: an
 * unreadable tree must never turn a file that still exists into a drafted
 * deletion. An entry lost or cut short is asked once more and then refused.
 */
const finalTreeEntry = (
  repositoryPath: string,
  targetRevision: string,
  path: string
): string | null => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = runGit(
      repositoryPath,
      // A literal pathspec, so a file named like pathspec magic (`:README.md`)
      // reads its own entry, as the recorder does.
      ["--literal-pathspecs", "ls-tree", targetRevision, "--", path],
      true
    );
    if (result.exitCode !== 0) {
      throw new SimpleChangesError(
        `Cannot read ${path} at ${targetRevision}: ${result.stderr.trim() || `git ls-tree exited ${result.exitCode}`}. Restore the missing objects (fetch or repair the repository), then draft again.`,
        EXIT_CODES.unsafe,
        { guard: "target-tree-unreadable" }
      );
    }
    if (result.stdout === "") {
      const lookup = runGit(
        repositoryPath,
        ["rev-parse", "--verify", "--quiet", `${targetRevision}:${path}`],
        true
      );
      if (lookup.exitCode !== 0) {
        return null;
      }
      continue;
    }
    if (ONE_LINE.test(result.stdout)) {
      const match = LS_TREE_ENTRY_PATTERN.exec(result.stdout);
      if (match) {
        return `${match[1]}:${match[2]}:${match[3]}`;
      }
      if (LS_TREE_DIRECTORY_PATTERN.test(result.stdout)) {
        return null;
      }
      throw new SimpleChangesError(
        `Cannot read ${path} at ${targetRevision}: unexpected git ls-tree output.`,
        EXIT_CODES.unsafe,
        { guard: "target-tree-unreadable" }
      );
    }
  }
  throw new LostGitAnswerError(
    `git ls-tree twice gave no whole entry for ${path} at ${targetRevision}, but the path is there, so its answer was lost or cut short.`
  );
};

/**
 * The paths a changelog receipt says release preparation wrote: its
 * `paths[].path` entries. Anything else is not a changelog receipt.
 */
export const releasePathsFromChangelogReceipt = (value: unknown): string[] => {
  const paths = (value as { paths?: unknown } | null)?.paths;
  if (
    !Array.isArray(paths) ||
    paths.some(
      (item) =>
        typeof (item as { path?: unknown } | null)?.path !== "string" ||
        !(item as { path: string }).path
    )
  ) {
    throw new SimpleChangesError(
      "--changelog-receipt must be a changelog receipt whose paths list names each release-prepared file.",
      EXIT_CODES.usage
    );
  }
  return (paths as Array<{ path: string }>).map((item) => item.path);
};

/**
 * The final paths whose target entry differs from the opening source result
 * the scope recorded for the unit's source checkout, the comparison
 * `loop record-outcome` makes. The disposition comes from path movement
 * alone, and an edit to a shared file or an absent path proves neither
 * delivery nor equivalence. Only a reviewed primary result or an approved
 * preserved-source override or handoff lets the recorder accept such an entry.
 */
const sourceMismatches = (
  unit: { sourceWorktree: string },
  finalPaths: ReadonlyArray<{ entry: string | null; path: string }>,
  openingChanges: ReadonlyArray<{
    path: string;
    sourceEntry: string | null;
    worktreePath: string;
  }>
): string[] =>
  finalPaths
    .filter((item) => {
      const sources = openingChanges.filter(
        (change) =>
          change.worktreePath === unit.sourceWorktree &&
          change.path === item.path
      );
      return !(sources.length === 1 && sources[0]?.sourceEntry === item.entry);
    })
    .map((item) => item.path);

/**
 * The warning for a unit whose suggested disposition `loop record-outcome`
 * would refuse as drafted, because some final target entries differ from the
 * opening source result its scope recorded.
 */
const sourceMismatchWarning = (
  unitId: string,
  disposition: "delivered" | "target-equivalent",
  mismatched: readonly string[]
): string | null => {
  if (mismatched.length === 0) {
    return null;
  }
  const shown = mismatched.slice(0, MISMATCH_PATH_LIMIT).join(", ");
  const more = mismatched.length - MISMATCH_PATH_LIMIT;
  return `Unit ${unitId} is suggested as ${disposition}, but the final target entry for ${shown}${more > 0 ? ` and ${more} more path(s)` : ""} differs from the opening source result its scope recorded, so loop record-outcome refuses this disposition unless a reviewed primary-checkout result, an approved preserved-source override, or an approved preserved-source handoff covers it. A changed shared file or an absent path does not show that the unit shipped; check it before recording. If the unit is deliberately held, hold it with loop hold-unit instead of recording a disposition.`;
};

/**
 * The warning for a held unit's path that changed on the target. The change
 * matches the held unit by filename only, so the draft attributes it to the
 * unit that also scopes it, or to the target, never to the held unit.
 */
const heldPathWarning = (
  unitId: string,
  path: string,
  attributedTo: string | null
): string =>
  `Held unit ${unitId} scopes ${path}, which changed on the target. That is a filename match only and does not show the held unit shipped or became equivalent; the draft ${attributedTo ? `attributes the change to unit ${attributedTo}, which also scopes it` : "lists it as an external target change"}, and unit ${unitId} stays held.`;

/** One scoped unit as the target holds it now, before any text is written. */
export interface ShipmentOutcomeUnitEvidence {
  /** Short IDs of the commits since loop start that touched its paths. */
  commits: string;
  disposition: "delivered" | "target-equivalent";
  finalPaths: Array<{ entry: string | null; path: string }>;
  /**
   * Final paths whose target entry differs from the opening source result
   * the scope recorded; `loop record-outcome` accepts such an entry only with
   * a reviewed primary result or an approved override or handoff.
   */
  mismatchedPaths: string[];
  originalPaths: Array<{ entry: string | null; path: string }>;
  title: string;
  unitId: string;
}

/** A final-target change no scoped unit accounts for. */
export interface ShipmentOutcomePathEvidence {
  commits: string;
  entry: string | null;
  /** The held unit that also scopes this filename, if any. */
  heldBy: string | null;
  path: string;
  /** Whether the changelog receipt names it as release-prepared. */
  released: boolean;
}

/**
 * What Git shows about the run's shipment at the current target, with no
 * reviewed text: the facts `loop draft-outcome` turns into placeholders and
 * `loop finalize` checks before it records a proven outcome itself.
 */
export interface ShipmentOutcomeEvidence {
  additionalPaths: ShipmentOutcomePathEvidence[];
  /** Held paths the target changed, with the unit that also scopes each. */
  heldPathChanges: Array<{
    attributedTo: string | null;
    path: string;
    unitId: string;
  }>;
  holds: HeldUnitHold[];
  openingTargetRevision: string;
  targetRevision: string;
  units: ShipmentOutcomeUnitEvidence[];
}

/**
 * Reads the shipment evidence for `lease` from Git, at its current target.
 * It only reads; a tree it cannot read stops it rather than turning a file
 * into a deletion.
 */
export const shipmentOutcomeEvidence = (
  lease: LoopLease,
  options: { releasePaths?: readonly string[] } = {}
): ShipmentOutcomeEvidence => {
  const root = lease.primaryCheckout;
  const targetRevision = resolvedCurrentTargetRevision(lease);
  if (!targetRevision) {
    throw new SimpleChangesError(
      `Cannot resolve current target ${lease.targetRef}.`,
      EXIT_CODES.unsafe,
      { guard: "target-unresolved" }
    );
  }
  const opening = lease.targetRevision;
  const delta = targetDiffPaths(root, opening, targetRevision);
  const deltaSet = new Set(delta);
  const renameOriginals = targetRenameOriginals(
    root,
    opening,
    targetRevision,
    delta
  );
  const entry = (path: string) => finalTreeEntry(root, targetRevision, path);
  const commits = commitsByPath(root, opening, targetRevision);
  const context = (paths: readonly string[]) => commitContext(commits, paths);
  const openingChanges = lease.shipmentScope?.openingChanges ?? [];
  const holds = readHeldUnits(lease);
  const held = new Set(holds.map((hold) => hold.unit.id));
  const scopedUnits = (lease.shipmentScope?.plan.units ?? []).filter(
    (unit) => !held.has(unit.id)
  );
  const units = scopedUnits.map((unit): ShipmentOutcomeUnitEvidence => {
    const originals = [
      ...new Set(
        unit.paths
          .map((path) => renameOriginals.get(path))
          .filter(
            (path): path is string => path !== undefined && deltaSet.has(path)
          )
      ),
    ].sort((left, right) => left.localeCompare(right));
    const moved = unit.paths.some((path) => deltaSet.has(path));
    const finalPaths = unit.paths.map((path) => ({ entry: entry(path), path }));
    return {
      commits: context(unit.paths),
      // Scoped paths that did not change since loop start were already in
      // the target; changed ones arrived during the run.
      disposition: moved ? "delivered" : "target-equivalent",
      finalPaths,
      mismatchedPaths: sourceMismatches(unit, finalPaths, openingChanges),
      originalPaths: originals.map((path) => ({ entry: entry(path), path })),
      title: unit.title,
      unitId: unit.id,
    };
  });
  const accounted = new Set([
    ...units.flatMap((unit) => unit.finalPaths.map((item) => item.path)),
    ...units.flatMap((unit) => unit.originalPaths.map((item) => item.path)),
  ]);
  const heldPaths = new Map<string, string>();
  const heldPathChanges: ShipmentOutcomeEvidence["heldPathChanges"] = [];
  for (const hold of holds) {
    for (const path of hold.unit.paths) {
      if (!deltaSet.has(path) || heldPaths.has(path)) {
        continue;
      }
      heldPaths.set(path, hold.unit.id);
      const attributedTo =
        units.find((unit) =>
          [...unit.finalPaths, ...unit.originalPaths].some(
            (item) => item.path === path
          )
        )?.unitId ?? null;
      heldPathChanges.push({ attributedTo, path, unitId: hold.unit.id });
    }
  }
  const releasePaths = new Set(options.releasePaths ?? []);
  const additionalPaths = delta
    .filter((path) => !accounted.has(path))
    .map((path) => ({
      commits: context([path]),
      entry: entry(path),
      heldBy: heldPaths.get(path) ?? null,
      path,
      released: releasePaths.has(path),
    }));
  return {
    additionalPaths,
    heldPathChanges,
    holds,
    openingTargetRevision: opening,
    targetRevision,
    units,
  };
};

export const draftShipmentOutcome = (
  repositoryPath: string,
  runId: string,
  options: { releasePaths?: readonly string[] } = {}
): ShipmentOutcomeDraft =>
  withReadOnlyGit(() => buildDraft(repositoryPath, runId, options));

const buildDraft = (
  repositoryPath: string,
  runId: string,
  options: { releasePaths?: readonly string[] }
): ShipmentOutcomeDraft => {
  const lease = readLoopLease(repositoryPath);
  if (!lease || lease.runId !== runId) {
    throw new SimpleChangesError(
      `Active loop does not match ${runId}.`,
      EXIT_CODES.unsafe,
      { guard: "run-mismatch" }
    );
  }
  const evidence = shipmentOutcomeEvidence(lease, options);
  const { holds, targetRevision } = evidence;
  const warnings: string[] = [];
  if (!lease.shipmentScope) {
    warnings.push(
      "This run has no recorded shipment scope; loop record-outcome refuses an outcome until one is recorded."
    );
  }
  if (lease.shipmentOutcome) {
    warnings.push(
      `This run already recorded an outcome at ${lease.shipmentOutcome.recordedAt}; recording again replaces it.`
    );
  }
  for (const hold of holds) {
    warnings.push(
      `Unit ${hold.unit.id} is held (loop hold-unit at ${hold.recordedAt}), so the draft leaves it out of units; it stays preserved and is never delivered or target-equivalent.`
    );
  }
  const units = evidence.units.map((unit) => {
    const warning = sourceMismatchWarning(
      unit.unitId,
      unit.disposition,
      unit.mismatchedPaths
    );
    if (warning) {
      warnings.push(warning);
    }
    return {
      disposition: unit.disposition,
      evidence: [
        `${OUTCOME_DRAFT_MARKER} replace with the review and verification evidence for this unit (${unit.commits}).`.slice(
          0,
          500
        ),
      ],
      finalPaths: unit.finalPaths,
      originalPaths: unit.originalPaths,
      summary:
        `${OUTCOME_DRAFT_MARKER} replace with what unit ${unit.unitId} delivered: ${unit.title}`.slice(
          0,
          500
        ),
      unitId: unit.unitId,
    };
  });
  for (const change of evidence.heldPathChanges) {
    warnings.push(
      heldPathWarning(change.unitId, change.path, change.attributedTo)
    );
  }
  const additionalPaths = evidence.additionalPaths.map((item) => {
    let reason = item.released
      ? "name the release preparation that wrote this path"
      : "name the reviewed change that brought this path into the target, such as the merged proposal and its exact head";
    if (item.heldBy) {
      reason = `held unit ${item.heldBy} also scopes this path, but a filename match does not show it shipped; ${reason}, not unit ${item.heldBy}`;
    }
    return {
      classification: item.released
        ? ("release-generated" as const)
        : ("external-target-change" as const),
      entry: item.entry,
      path: item.path,
      reason: `${OUTCOME_DRAFT_MARKER} ${reason} (${item.commits}).`.slice(
        0,
        500
      ),
    };
  });
  const draft: ShipmentOutcomeDraftReceipt = {
    additionalPaths,
    draftReview: OUTCOME_DRAFT_REVIEW,
    runId: lease.runId,
    schemaVersion: 1,
    targetRevision,
    units,
  };
  const releaseGenerated = additionalPaths.filter(
    (item) => item.classification === "release-generated"
  ).length;
  return {
    draft,
    placeholders: 1 + units.length * 2 + additionalPaths.length,
    recordCommand: `simple-changes loop record-outcome --run-id ${lease.runId} --agent-id ${lease.ownerAgentId} --receipt <reviewed file>`,
    summary: {
      additionalPaths: additionalPaths.length,
      deletedPaths: [
        ...units.flatMap((unit) => [...unit.finalPaths, ...unit.originalPaths]),
        ...additionalPaths,
      ]
        .filter((item) => item.entry === null)
        .map((item) => item.path),
      externalTargetChanges: additionalPaths.length - releaseGenerated,
      heldUnits: holds.map((hold) => hold.unit.id),
      openingTargetRevision: evidence.openingTargetRevision,
      releaseGenerated,
      targetRevision,
      units: units.length,
    },
    warnings,
  };
};
