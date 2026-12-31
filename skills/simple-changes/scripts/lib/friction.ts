import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import {
  locateRefusalLog,
  type RefusalEntry,
  readRefusalLog,
  refusalLogSetting,
} from "./refusal-log.ts";

const MINUTE = 60_000;
const WINDOW = 30 * MINUTE;
const MAX_BYTES = 16 * 1024;
const MAX_EVENTS = 64;

// Only these literals and episode counts can cross into a draft. In
// particular a refusal, however frequent, cannot establish a contradiction.
const causes = {
  "approval-adapter": [
    "The adapter rejected an independently verified exact cross-chat approval.",
    "Recognize matching evidence or explain the unsupported route. Keep stale, unverifiable and out-of-scope actions blocked.",
  ],
  "candidate-resume": [
    "A verified, unchanged candidate was asked to restart completed checks on another host.",
    "Show remaining gates separately. Keep mismatched evidence, active writers and missing host checks blocked.",
  ],
  "dirty-scope": [
    "A disjoint dirty checkout blocked work already scoped away from it.",
    "Leave excluded changes untouched and keep overlapping or uncertain work blocked.",
  ],
  "guidance-defer": [
    "Run-only guidance asked for a saved acknowledgement after a valid deferral.",
    "Honor an optional deferral for this run without saving settings or skipping required questions.",
  ],
  "lock-stall": [
    "Repeated bounded waits ended without the state lock.",
    "Explain why progress stopped and show a safe next step without stealing a lock or retrying a mutation.",
  ],
  "preservation-gate": [
    "A preservation-only action required publication approval.",
    "Allow safe preservation without granting publication or relaxing verification.",
  ],
  "settings-readback": [
    "Saved settings repeatedly failed their read-back check.",
    "Make supported writes round-trip and still refuse unexpected changes.",
  ],
  "windows-adapter": [
    "Windows tool discovery rejected a working provider executable.",
    "Resolve a verified native executable without requiring symlinks or elevated privileges.",
  ],
} as const;

type Cause = keyof typeof causes;
type Signal = Cause | "environment" | "expected";
type Rule = readonly [string, string, Signal];

// Facts supplied together by an adapter for ONE action, never inferred
// from error prose, an approval string or separate commands.
const rules: Rule[] = [
  [
    "verified-transfer-unchanged",
    "completed-checks-restarted",
    "candidate-resume",
  ],
  ["transfer-mismatch", "transfer-refused", "expected"],
  ["transfer-writer-active", "transfer-refused", "expected"],
  ["verified-transfer-unchanged", "host-check-required", "expected"],
  ["preserve-only", "publish-approval-required", "preservation-gate"],
  ["preserve-only", "verification-required", "expected"],
  ["publish", "approval-required", "expected"],
  ["windows-glab-probed", "resolver-missed", "windows-adapter"],
  ["windows-glab-missing", "unavailable", "environment"],
  ["windows-symlink", "permission-denied", "environment"],
  ["provider", "http-429", "environment"],
  ["provider", "network-timeout", "environment"],
  ["dirty-primary-excluded", "blocked-as-in-scope", "dirty-scope"],
  ["dirty-primary-excluded", "preserved", "expected"],
  ["dirty-primary-overlap", "blocked-as-in-scope", "expected"],
  ["relay-exact-verified", "adapter-rejected", "approval-adapter"],
  ["relay-unverified", "adapter-rejected", "expected"],
  ["run-only-optional-deferred", "saved-ack-required", "guidance-defer"],
  ["run-only-required-answer", "answer-required", "expected"],
];

interface Observation {
  at: number;
  run?: string | null;
  signal: Signal;
}

const invalid = (): never => {
  throw new SimpleChangesError(
    "Expected a bounded version 1 friction receipt with known observations.",
    EXIT_CODES.usage
  );
};

const object = (value: unknown, keys: string[]): Record<string, unknown> => {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  ) {
    return invalid();
  }
  return value as Record<string, unknown>;
};

const timestamp = (value: unknown): number => {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) && new Date(at).toISOString() === value
    ? at
    : Number.NaN;
};

export const parseFriction = (value: unknown) => {
  const {
    schemaVersion,
    events,
    seen = [],
  } = object(value, ["schemaVersion", "events", "seen"]);
  if (
    schemaVersion !== 1 ||
    !Array.isArray(events) ||
    events.length > MAX_EVENTS ||
    !Array.isArray(seen) ||
    seen.length > Object.keys(causes).length ||
    seen.some((id) => typeof id !== "string" || !Object.hasOwn(causes, id))
  ) {
    return invalid();
  }
  const observations = events.map((event: unknown): Observation => {
    const row = object(event, ["condition", "outcome", "at"]);
    const rule = rules.find(
      ([condition, outcome]) =>
        condition === row.condition && outcome === row.outcome
    );
    const at = timestamp(row.at);
    if (!(rule && Number.isFinite(at))) {
      return invalid();
    }
    return { at, signal: rule[2] };
  });
  return { observations, seen: new Set<string>(seen) };
};

const readReceipt = (path: string) => {
  try {
    if (!lstatSync(path).isFile()) {
      return invalid();
    }
    const fd = openSync(path, "r");
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.size > MAX_BYTES) {
        return invalid();
      }
      const bytes = Buffer.alloc(file.size);
      if (readSync(fd, bytes, 0, file.size, 0) !== file.size) {
        return invalid();
      }
      return parseFriction(JSON.parse(bytes.toString("utf8")));
    } finally {
      closeSync(fd);
    }
  } catch {
    // Neither filesystem errors nor JSON parser excerpts are public evidence.
    return invalid();
  }
};

const fromRefusals = (
  entries: RefusalEntry[],
  runId?: string | null
): Observation[] => {
  const observations: Observation[] = [];
  for (const entry of entries) {
    if (runId !== undefined && entry.runId !== runId) {
      continue;
    }
    const at = timestamp(entry.at);
    if (!Number.isFinite(at)) {
      continue;
    }
    if (
      entry.guard === "policy-verify-failed" &&
      entry.exitCode === EXIT_CODES.validation
    ) {
      observations.push({ at, run: entry.runId, signal: "settings-readback" });
    } else if (
      entry.guard === "state-lock-wait-ended" &&
      entry.exitCode === EXIT_CODES.unsafe
    ) {
      observations.push({ at, run: entry.runId, signal: "lock-stall" });
    } else if (entry.guard === "state-permission-denied") {
      observations.push({ at, run: entry.runId, signal: "environment" });
    }
  }
  return observations;
};

const choices = [
  "File an issue (less usage)",
  "Fix and file a draft PR (more usage)",
  "Skip",
];

const next = {
  fix: "Use an authorized isolated checkout and author claim. Reproduce, add a regression test, fix, run normal checks and obtain independent review of the exact head. Get required approvals before pushing or opening a draft PR.",
  issue:
    "Review the minimal draft for privacy and confirm filing authority before posting.",
};

const isCause = (value: Signal): value is Cause => Object.hasOwn(causes, value);

export const classifyFriction = (
  observations: Observation[],
  now: number,
  seen = new Set<string>()
) => {
  const episodes = new Map<Cause, Map<string | null, number[]>>();
  let environment = false;
  for (const { at, signal, run = null } of [...observations].sort(
    (a, b) => a.at - b.at
  )) {
    if (!(at >= now - WINDOW && at <= now) || seen.has(signal)) {
      continue;
    }
    if (signal === "environment") {
      environment = true;
    } else if (isCause(signal)) {
      const runs = episodes.get(signal) ?? new Map<string | null, number[]>();
      const times = runs.get(run) ?? [];
      if (at - (times.at(-1) ?? Number.NEGATIVE_INFINITY) >= MINUTE) {
        times.push(at);
        runs.set(run, times);
        episodes.set(signal, runs);
      }
    }
  }
  const candidates: Array<{
    acceptance: string;
    cause: Cause;
    episodes: number;
    summary: string;
  }> = [];
  for (const [cause, runs] of episodes) {
    const count = Math.max(
      ...Array.from(runs.values(), (times) => times.length)
    );
    const repeated = cause === "lock-stall" || cause === "settings-readback";
    if (repeated && count < 3) {
      continue;
    }
    const [summary, acceptance] = causes[cause];
    candidates.push({ acceptance, cause, episodes: count, summary });
  }
  return { candidates, environment };
};

// The existing log is the only history. Match this write and its run, and
// emit a passive hint only as this cause first crosses the threshold.
export const frictionHint = (repo: string, guard: string, now: Date) => {
  const location = locateRefusalLog(repo);
  if (!location) {
    return null;
  }
  const { entries } = readRefusalLog(location.commonGitDirectory, 2);
  const current = entries.at(-1);
  if (current?.at !== now.toISOString() || current.guard !== guard) {
    return null;
  }
  const prior = fromRefusals(
    entries.slice(0, -1).filter((entry) => entry.guard === guard),
    current.runId
  );
  const time = now.getTime();
  if (classifyFriction(prior, time).candidates.length) {
    return null;
  }
  const [candidate] = classifyFriction(
    [...prior, ...fromRefusals([current])],
    time
  ).candidates;
  return candidate
    ? `Possible friction [${candidate.cause}]. Run simple-changes report friction for local options. All safeguards still apply.\n`
    : null;
};

interface Options {
  positional: string[];
  receiptPath?: string;
  repo: string;
  runId?: string;
}

const localObservations = ({ repo, receiptPath, runId }: Options) => {
  if (receiptPath !== undefined) {
    if (runId !== undefined) {
      return invalid();
    }
    return readReceipt(receiptPath);
  }
  try {
    const location = locateRefusalLog(repo);
    if (location && refusalLogSetting(location.primaryCheckout).enabled) {
      const log = readRefusalLog(location.commonGitDirectory, 2);
      return {
        observations: fromRefusals(log.entries, runId),
        seen: new Set<string>(),
      };
    }
  } catch {
    // A diagnostic must not disclose a local path or retry.
  }
  throw new SimpleChangesError(
    "Local friction evidence unavailable or disabled.",
    EXIT_CODES.usage
  );
};

export const frictionReport = (options: Options) => {
  const [, action, requested] = options.positional;
  if (action === "decline" && options.positional.length === 2) {
    return {
      declined: true,
      schemaVersion: 1,
      text: "Skipped. Nothing changed.",
    };
  }
  const { observations, seen } = localObservations(options);
  // Previously shown causes suppress repeated offers, not explicit choices.
  // Selecting a cause still requires current, valid evidence.
  const { candidates, environment } = classifyFriction(
    observations,
    Date.now(),
    action === undefined ? seen : new Set<string>()
  );
  const boundary =
    "Diagnostic only. Keep all safeguards in place. Nothing was sent or changed.";
  if (action === undefined) {
    const text = [
      boundary,
      ...(environment
        ? [
            "Check host permissions, tool availability or provider connectivity.",
          ]
        : []),
      ...candidates.map(
        ({ cause, summary }) => `Possible friction [${cause}] ${summary}`
      ),
      ...(candidates.length ? choices : ["No actionable pattern detected."]),
    ].join("\n");
    return {
      candidates,
      choices: candidates.length ? choices : [],
      environment,
      schemaVersion: 1,
      text,
    };
  }
  const item = candidates.find(({ cause }) => cause === requested);
  if (
    !item ||
    options.positional.length !== 3 ||
    (action !== "issue" && action !== "fix")
  ) {
    throw new SimpleChangesError(
      "Choose issue or fix with one current cause, or decline.",
      EXIT_CODES.usage
    );
  }
  const search = `[friction:${item.cause}]`;
  const draft = `${search} ${item.summary}\n\nLocal episodes observed: ${item.episodes}.\n\nAcceptance check\n${item.acceptance}`;
  const text = [
    boundary,
    draft,
    `Search open and closed issues and proposals for ${search} and the symptom first. Reuse any match. Keep security concerns private.`,
    next[action],
  ].join("\n\n");
  return { action, draft, schemaVersion: 1, search, text };
};
