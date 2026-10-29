import {
  type Dirent,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import {
  type FinalizationBlockerKind,
  finalizationBlockerKind,
} from "../../skills/simple-changes/scripts/lib/finalization-next-step.ts";
import { discoverStatusRoots } from "../../skills/simple-changes/scripts/lib/status-all.ts";

/**
 * A read-only usage scan of recorded Simple Changes runs: how many reached
 * finalization, how many ended closed, verified, and complete, and what
 * blocked the rest. It measures #22 ("make runs finish") with the same
 * categories as the 2026-10-22 baseline (40 of 234 finalized runs complete).
 *
 * It finds repositories under the roots `simple-changes status --all` scans
 * and reads only files under each common Git directory's `simple-changes/`
 * folder: no Git command, no lock, no write, no network. Symbolic links in
 * that folder are not followed, and a file it cannot read is listed, never
 * guessed. Run it on each machine that holds runs:
 *
 *   bun tooling/simple-changes/run-scan.ts [--root DIR ...] [--home DIR]
 *     [--since DATE] [--until DATE] [--json]
 */

const STATE_DIRECTORY = "simple-changes";
const HISTORY_DIRECTORY = "history";
const LEASE_FILE = "active-loop.json";
const RUN_PATTERN = /^run-[a-z0-9-]+$/u;
const FINALIZATION_PATTERN = /^finalization-[0-9a-f]{64}\.json$/u;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How a run's latest finalization ended. `complete` is #22's "closed,
 * verified and complete"; the others are its remaining categories.
 */
export type RunEnding =
  | "closed-unverified"
  | "closed-verified-pending"
  | "complete"
  | "open-cleanup-complete"
  | "open-pending"
  | "unrecognized"
  | "unstarted";

const ENDINGS: readonly RunEnding[] = [
  "complete",
  "open-pending",
  "open-cleanup-complete",
  "closed-verified-pending",
  "closed-unverified",
  "unstarted",
  "unrecognized",
];

export interface ScannedFinalization {
  blockers: string[];
  cleanupStatus: string | null;
  deliveryStatus: string | null;
  finalizedAt: string | null;
  nextStepKind: string | null;
  outcomeRecording: string | null;
  path: string;
  shipmentStatus: string | null;
}

export interface ScannedRun {
  /** When the run's loop started, from its recorded lease; null when unknown. */
  createdAt: string | null;
  ending: RunEnding | null;
  finalizations: ScannedFinalization[];
  repository: string;
  runId: string;
}

export interface ScanCounts {
  /** Blocker lines in every finalization record, repeats included, as #22 counted them. */
  blockerLines: Partial<Record<FinalizationBlockerKind, number>>;
  /** Runs whose latest finalization still names each kind. */
  blockerRuns: Partial<Record<FinalizationBlockerKind, number>>;
  /** `complete` over finalized runs, as text such as "40 of 234 (17.1%)". */
  completeRate: string;
  endings: Record<RunEnding, number>;
  finalizationRecords: number;
  finalizedRuns: number;
  /** Latest finalizations by the step they named next (0.34.0 and later). */
  nextSteps: Record<string, number>;
  /** Latest finalizations by what they did about a missing outcome (0.34.0 and later). */
  outcomeRecording: Record<string, number>;
  /** Runs with more than one finalization record: finalize was retried. */
  repeatedFinalization: number;
  runs: number;
  unfinalizedRuns: number;
}

export interface ScanReport extends ScanCounts {
  generatedAt: string;
  readOnly: true;
  repositories: Array<
    { commonGitDirectory: string; path: string } & ScanCounts
  >;
  roots: string[];
  /** Runs outside the window, and runs whose start date is unknown when a window is set. */
  skipped: { outsideWindow: number; undated: number };
  /** Files and folders that could not be read, with the reason. */
  unreadable: Array<{ error: string; path: string }>;
  window: { since: string | null; until: string | null };
}

export interface ScanOptions {
  home?: string;
  roots?: readonly string[];
  since?: string | null;
  until?: string | null;
}

type Unreadable = ScanReport["unreadable"];

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

/** Directory entries, or null with the failure recorded; ENOENT is empty. */
const entriesOf = (
  directory: string,
  unreadable: Unreadable
): Dirent[] | null => {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    unreadable.push({ error: errorText(error), path: directory });
    return null;
  }
};

/** A regular file's JSON, never through a symbolic link. */
const readJson = (path: string, unreadable: Unreadable): unknown => {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) {
      unreadable.push({ error: "not a regular file", path });
      return null;
    }
    if (stat.size > MAX_FILE_BYTES) {
      unreadable.push({ error: `larger than ${MAX_FILE_BYTES} bytes`, path });
      return null;
    }
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    unreadable.push({ error: errorText(error), path });
    return null;
  }
};

const finalizationOf = (
  path: string,
  value: unknown,
  unreadable: Unreadable
): { createdAt: string | null; record: ScannedFinalization } | null => {
  const receipt = isRecord(value) ? value.receipt : undefined;
  if (!(isRecord(value) && isRecord(receipt))) {
    unreadable.push({ error: "not a finalization record", path });
    return null;
  }
  const lease = isRecord(value.lease) ? value.lease : {};
  const nextStep = isRecord(receipt.nextStep) ? receipt.nextStep : {};
  const recording = isRecord(receipt.outcomeRecording)
    ? receipt.outcomeRecording
    : {};
  return {
    createdAt: text(lease.createdAt),
    record: {
      blockers: Array.isArray(receipt.blockers)
        ? receipt.blockers.filter(
            (item): item is string => typeof item === "string"
          )
        : [],
      cleanupStatus: text(receipt.cleanupStatus),
      deliveryStatus: text(receipt.deliveryStatus),
      finalizedAt: text(receipt.finalizedAt),
      nextStepKind: text(nextStep.kind),
      outcomeRecording: text(recording.status),
      path,
      shipmentStatus: text(receipt.shipmentStatus),
    },
  };
};

/** How one finalization ended, in #22's categories. */
export const runEnding = (record: ScannedFinalization): RunEnding => {
  const { cleanupStatus, deliveryStatus, shipmentStatus } = record;
  if (shipmentStatus === "unstarted") {
    return "unstarted";
  }
  if (shipmentStatus === "open") {
    if (cleanupStatus === "pending") {
      return "open-pending";
    }
    return cleanupStatus === "complete"
      ? "open-cleanup-complete"
      : "unrecognized";
  }
  if (shipmentStatus === "closed" && deliveryStatus === "unverified") {
    return "closed-unverified";
  }
  if (shipmentStatus === "closed" && deliveryStatus === "verified") {
    if (cleanupStatus === "complete") {
      return "complete";
    }
    return cleanupStatus === "pending"
      ? "closed-verified-pending"
      : "unrecognized";
  }
  return "unrecognized";
};

const byFinalizedAt = (
  left: ScannedFinalization,
  right: ScannedFinalization
): number =>
  (left.finalizedAt ?? "").localeCompare(right.finalizedAt ?? "") ||
  left.path.localeCompare(right.path);

/** One run's history folder: its finalization records, oldest first. */
const scanRunDirectory = (
  directory: string,
  runId: string,
  repository: string,
  unreadable: Unreadable
): ScannedRun => {
  const run: ScannedRun = {
    createdAt: null,
    ending: null,
    finalizations: [],
    repository,
    runId,
  };
  for (const file of entriesOf(directory, unreadable) ?? []) {
    if (!FINALIZATION_PATTERN.test(file.name)) {
      continue;
    }
    const path = join(directory, file.name);
    const value = readJson(path, unreadable);
    const found =
      value === null ? null : finalizationOf(path, value, unreadable);
    if (found) {
      run.createdAt ??= found.createdAt;
      run.finalizations.push(found.record);
    }
  }
  run.finalizations.sort(byFinalizedAt);
  const latest = run.finalizations.at(-1);
  run.ending = latest ? runEnding(latest) : null;
  return run;
};

/** Every run one repository recorded, read from its state folder only. */
export const scanRepositoryRuns = (
  commonGitDirectory: string,
  repository: string,
  unreadable: Unreadable
): ScannedRun[] => {
  const state = join(commonGitDirectory, STATE_DIRECTORY);
  const history = join(state, HISTORY_DIRECTORY);
  const runs = new Map<string, ScannedRun>();
  for (const entry of entriesOf(history, unreadable) ?? []) {
    if (!RUN_PATTERN.test(entry.name)) {
      continue;
    }
    const directory = join(history, entry.name);
    if (entry.isDirectory()) {
      runs.set(
        entry.name,
        scanRunDirectory(directory, entry.name, repository, unreadable)
      );
    } else {
      // A symbolic link is never followed.
      unreadable.push({ error: "not a directory", path: directory });
    }
  }
  // The active run may not have finalized yet.
  const lease = readJson(join(state, LEASE_FILE), unreadable);
  const activeRunId = isRecord(lease) ? text(lease.runId) : null;
  if (isRecord(lease) && activeRunId && RUN_PATTERN.test(activeRunId)) {
    const known = runs.get(activeRunId);
    if (known) {
      known.createdAt ??= text(lease.createdAt);
    } else {
      runs.set(activeRunId, {
        createdAt: text(lease.createdAt),
        ending: null,
        finalizations: [],
        repository,
        runId: activeRunId,
      });
    }
  }
  return [...runs.values()].sort((left, right) =>
    left.runId.localeCompare(right.runId)
  );
};

const increment = <K extends string>(
  counts: Partial<Record<K, number>>,
  key: K
): void => {
  counts[key] = (counts[key] ?? 0) + 1;
};

const percent = (part: number, whole: number): string =>
  whole === 0 ? "n/a" : `${((part / whole) * 100).toFixed(1)}%`;

/** The totals for a set of runs. */
export const countRuns = (runs: readonly ScannedRun[]): ScanCounts => {
  const endings = Object.fromEntries(
    ENDINGS.map((ending) => [ending, 0])
  ) as Record<RunEnding, number>;
  const blockerLines: ScanCounts["blockerLines"] = {};
  const blockerRuns: ScanCounts["blockerRuns"] = {};
  const nextSteps: Record<string, number> = {};
  const outcomeRecording: Record<string, number> = {};
  let finalizationRecords = 0;
  let repeatedFinalization = 0;
  for (const run of runs) {
    finalizationRecords += run.finalizations.length;
    if (run.finalizations.length > 1) {
      repeatedFinalization += 1;
    }
    for (const record of run.finalizations) {
      for (const blocker of record.blockers) {
        increment(blockerLines, finalizationBlockerKind(blocker));
      }
    }
    const latest = run.finalizations.at(-1);
    if (!(latest && run.ending)) {
      continue;
    }
    endings[run.ending] += 1;
    for (const kind of new Set(latest.blockers.map(finalizationBlockerKind))) {
      increment(blockerRuns, kind);
    }
    if (latest.nextStepKind) {
      increment(nextSteps, latest.nextStepKind);
    }
    if (latest.outcomeRecording) {
      increment(outcomeRecording, latest.outcomeRecording);
    }
  }
  const finalizedRuns = runs.filter((run) => run.ending !== null).length;
  return {
    blockerLines,
    blockerRuns,
    completeRate: `${endings.complete} of ${finalizedRuns} (${percent(endings.complete, finalizedRuns)})`,
    endings,
    finalizationRecords,
    finalizedRuns,
    nextSteps,
    outcomeRecording,
    repeatedFinalization,
    runs: runs.length,
    unfinalizedRuns: runs.length - finalizedRuns,
  };
};

const dateBound = (value: string | null | undefined): number | null => {
  if (!value) {
    return null;
  }
  const time = Date.parse(value);
  if (Number.isNaN(time)) {
    throw new Error(`Not a date: ${value}`);
  }
  return time;
};

/**
 * Scans every repository under the roots. With `since` or `until`, only runs
 * that started inside the window count; `until` is inclusive of its whole
 * day when it names only a date.
 */
export const scanRuns = (options: ScanOptions = {}): ScanReport => {
  const since = dateBound(options.since);
  const untilValue = options.until ?? null;
  const untilBound = dateBound(untilValue);
  const until =
    untilBound !== null && untilValue && DATE_ONLY_PATTERN.test(untilValue)
      ? untilBound + DAY_MS - 1
      : untilBound;
  const discovered = discoverStatusRoots({
    ...(options.home ? { home: options.home } : {}),
    roots: options.roots ?? [],
  });
  const unreadable: Unreadable = [];
  const skipped = { outsideWindow: 0, undated: 0 };
  const windowed = (run: ScannedRun): boolean => {
    if (since === null && until === null) {
      return true;
    }
    const started = run.createdAt ? Date.parse(run.createdAt) : Number.NaN;
    if (Number.isNaN(started)) {
      skipped.undated += 1;
      return false;
    }
    if (
      (since !== null && started < since) ||
      (until !== null && started > until)
    ) {
      skipped.outsideWindow += 1;
      return false;
    }
    return true;
  };
  const seen = new Set<string>();
  const repositories: ScanReport["repositories"] = [];
  const allRuns: ScannedRun[] = [];
  for (const { commonGitDirectory, path } of discovered.repositories) {
    let common = commonGitDirectory;
    try {
      common = realpathSync(commonGitDirectory);
    } catch {
      // Discovery already resolved it; keep its spelling.
    }
    if (seen.has(common)) {
      continue;
    }
    seen.add(common);
    const runs = scanRepositoryRuns(common, path, unreadable).filter(windowed);
    allRuns.push(...runs);
    repositories.push({ commonGitDirectory: common, path, ...countRuns(runs) });
  }
  repositories.sort((left, right) => left.path.localeCompare(right.path));
  return {
    ...countRuns(allRuns),
    generatedAt: new Date().toISOString(),
    readOnly: true,
    repositories,
    roots: discovered.roots,
    skipped,
    unreadable,
    window: { since: options.since ?? null, until: untilValue },
  };
};

const ENDING_LABELS: Record<RunEnding, string> = {
  "closed-unverified": "closed and unverified",
  "closed-verified-pending": "closed and verified, cleanup pending",
  complete: "closed, verified and complete",
  "open-cleanup-complete": "open, cleanup complete",
  "open-pending": "open and pending",
  unrecognized: "unrecognized receipt",
  unstarted: "closed without changes (unstarted)",
};

const sortedCounts = (counts: Record<string, number | undefined>): string[] =>
  Object.entries(counts)
    .filter((entry): entry is [string, number] => (entry[1] ?? 0) > 0)
    .sort(
      (left, right) => right[1] - left[1] || left[0].localeCompare(right[0])
    )
    .map(([key, count]) => `  ${String(count).padStart(5)}  ${key}`);

/** The report in plain text. */
export const renderScan = (report: ScanReport): string => {
  const lines = [
    `Simple Changes run scan (read-only), ${report.generatedAt}`,
    `Roots: ${report.roots.join(", ") || "none found"}`,
    ...(report.window.since || report.window.until
      ? [
          `Window: runs started ${report.window.since ?? "any time"} to ${report.window.until ?? "now"} (skipped ${report.skipped.outsideWindow} outside it, ${report.skipped.undated} undated)`,
        ]
      : []),
    `Repositories: ${report.repositories.length}`,
    ...report.repositories.map(
      (repository) =>
        `  ${repository.path}: ${repository.runs} run(s), ${repository.finalizedRuns} finalized, ${repository.completeRate} complete`
    ),
    "",
    `Runs: ${report.runs}; finalized: ${report.finalizedRuns}; not finalized: ${report.unfinalizedRuns}`,
    `Complete (closed, verified and complete): ${report.completeRate}`,
    ...ENDINGS.filter((ending) => report.endings[ending] > 0).map(
      (ending) =>
        `  ${String(report.endings[ending]).padStart(5)}  ${ENDING_LABELS[ending]}`
    ),
    `Runs with more than one finalization record: ${report.repeatedFinalization} (${report.finalizationRecords} records in all)`,
    "",
    "Blocker lines in every finalization record (repeats included):",
    ...sortedCounts(report.blockerLines),
    "Runs whose latest finalization still names each blocker:",
    ...sortedCounts(report.blockerRuns),
    ...(Object.keys(report.outcomeRecording).length > 0
      ? [
          "Automatic outcome recording in latest finalizations:",
          ...sortedCounts(report.outcomeRecording),
        ]
      : []),
    ...(Object.keys(report.nextSteps).length > 0
      ? [
          "Next steps named by latest finalizations:",
          ...sortedCounts(report.nextSteps),
        ]
      : []),
    ...(report.unreadable.length > 0
      ? [
          `Could not read ${report.unreadable.length} item(s):`,
          ...report.unreadable.map((item) => `  ${item.path}: ${item.error}`),
        ]
      : []),
  ];
  return `${lines.join("\n")}\n`;
};

const USAGE =
  "Usage: bun tooling/simple-changes/run-scan.ts [--root DIR ...] [--home DIR] [--since DATE] [--until DATE] [--json]\n";

export const parseScanArguments = (
  args: readonly string[]
): ScanOptions & { json: boolean } => {
  const options: ScanOptions & { json: boolean; roots: string[] } = {
    json: false,
    roots: [],
  };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--json") {
      options.json = true;
      continue;
    }
    const value = args[index + 1];
    if (
      !(
        flag &&
        ["--home", "--root", "--since", "--until"].includes(flag) &&
        value !== undefined
      )
    ) {
      throw new Error(`Unknown or incomplete option: ${flag ?? ""}\n${USAGE}`);
    }
    index += 1;
    if (flag === "--root") {
      options.roots.push(value);
    } else if (flag === "--home") {
      options.home = value;
    } else if (flag === "--since") {
      options.since = value;
    } else {
      options.until = value;
    }
  }
  return options;
};

if (import.meta.main) {
  try {
    const { json, ...options } = parseScanArguments(process.argv.slice(2));
    const report = scanRuns(options);
    process.stdout.write(
      json ? `${JSON.stringify(report, null, 2)}\n` : renderScan(report)
    );
  } catch (error) {
    process.stderr.write(`run-scan: ${errorText(error)}\n`);
    process.exitCode = 2;
  }
}
