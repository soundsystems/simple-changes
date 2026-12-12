import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import {
  finalizeLoop,
  startLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { parseScanArguments, renderScan, scanRuns } from "../run-scan.ts";
import { createTestRepository, git, writeFixture } from "./helpers.ts";

const scanPath = fileURLToPath(new URL("../run-scan.ts", import.meta.url));

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups) {
    cleanup();
  }
  cleanups = [];
});

const temporary = (): string => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "run-scan-")));
  cleanups.push(() => rmSync(directory, { force: true, recursive: true }));
  return directory;
};

const hex = (value: number): string =>
  value.toString(16).padStart(2, "0").repeat(32);

interface Finalization {
  blockers?: string[];
  cleanupStatus: "complete" | "pending";
  deliveryStatus: "unverified" | "verified";
  finalizedAt: string;
  nextStep?: { command: string | null; kind: string; summary: string };
  outcomeRecording?: { status: string };
  shipmentStatus: "closed" | "open" | "unstarted";
}

let seed = 0;

/** Writes one finalization record as the runtime does: `{ lease, receipt }`. */
const recordFinalization = (
  common: string,
  runId: string,
  createdAt: string,
  receipt: Finalization
): void => {
  const directory = join(common, "simple-changes", "history", runId);
  mkdirSync(directory, { recursive: true });
  seed += 1;
  writeFileSync(
    join(directory, `finalization-${hex(seed)}.json`),
    JSON.stringify({
      lease: { createdAt, runId },
      receipt: {
        blockers: [],
        kind: "loop-finalization",
        runId,
        schemaVersion: 1,
        ...receipt,
      },
    })
  );
};

/** A repository folder whose `.git` holds only Simple Changes state. */
const repositoryAt = (root: string, name: string): string => {
  const common = join(root, name, ".git");
  mkdirSync(join(common, "simple-changes"), { recursive: true });
  return common;
};

const OUTCOME_MISSING =
  "Record the exact reviewed shipment outcome before completion; every scoped unit and final target delta must be accounted for.";
const REMOTE_MISSING =
  "Cannot end a GitLab integration loop before recording a complete remote-branch reconciliation receipt.";
const RUN_CREATED =
  "Remove run-created worktrees before ending the loop: /work/author";

/** Every file under a folder with its bytes and modification time. */
const snapshot = (directory: string): Record<string, string> =>
  Object.fromEntries(
    (readdirSync(directory, { recursive: true }) as string[])
      .map((name) => join(directory, name))
      .sort((left, right) => left.localeCompare(right))
      .map((path) => {
        const stat = statSync(path);
        return [
          relative(directory, path),
          stat.isFile()
            ? `${stat.mtimeMs}:${readFileSync(path, "base64")}`
            : `${stat.mtimeMs}:dir`,
        ];
      })
  );

describe("run scan", () => {
  test("counts runs, endings, repeats, and blockers in #22's categories", () => {
    const root = temporary();
    const home = temporary();
    const alpha = repositoryAt(root, "alpha");
    const beta = repositoryAt(root, "beta");
    // Complete on the second try.
    recordFinalization(alpha, "run-a1", "2026-09-01T00:00:00Z", {
      blockers: [OUTCOME_MISSING, REMOTE_MISSING],
      cleanupStatus: "pending",
      deliveryStatus: "unverified",
      finalizedAt: "2026-09-01T01:00:00Z",
      shipmentStatus: "open",
    });
    recordFinalization(alpha, "run-a1", "2026-09-01T00:00:00Z", {
      cleanupStatus: "complete",
      deliveryStatus: "verified",
      finalizedAt: "2026-09-01T02:00:00Z",
      outcomeRecording: { status: "recorded" },
      shipmentStatus: "closed",
    });
    // Still open, retried with the same blockers.
    for (const finalizedAt of [
      "2026-09-02T01:00:00Z",
      "2026-09-02T02:00:00Z",
    ]) {
      recordFinalization(alpha, "run-a2", "2026-09-02T00:00:00Z", {
        blockers: [REMOTE_MISSING, RUN_CREATED, "Something new."],
        cleanupStatus: "pending",
        deliveryStatus: "unverified",
        finalizedAt,
        nextStep: {
          command: "simple-changes loop reconcile-remote-branches",
          kind: "remote-reconciliation-missing",
          summary: "Reconcile.",
        },
        shipmentStatus: "open",
      });
    }
    recordFinalization(beta, "run-b1", "2026-09-03T00:00:00Z", {
      cleanupStatus: "pending",
      deliveryStatus: "verified",
      finalizedAt: "2026-09-03T01:00:00Z",
      shipmentStatus: "closed",
    });
    recordFinalization(beta, "run-b2", "2026-09-04T00:00:00Z", {
      cleanupStatus: "complete",
      deliveryStatus: "unverified",
      finalizedAt: "2026-09-04T01:00:00Z",
      shipmentStatus: "closed",
    });
    recordFinalization(beta, "run-b3", "2026-09-05T00:00:00Z", {
      cleanupStatus: "pending",
      deliveryStatus: "unverified",
      finalizedAt: "2026-09-05T01:00:00Z",
      shipmentStatus: "unstarted",
    });
    // An active run that has not finalized yet.
    writeFileSync(
      join(beta, "simple-changes", "active-loop.json"),
      JSON.stringify({ createdAt: "2026-09-06T00:00:00Z", runId: "run-b4" })
    );

    const report = scanRuns({ home, roots: [root] });

    expect(report.readOnly).toBe(true);
    expect(report.repositories.map((item) => item.path)).toEqual([
      join(root, "alpha"),
      join(root, "beta"),
    ]);
    expect(report).toMatchObject({
      blockerLines: {
        other: 2,
        "outcome-missing": 1,
        "remote-reconciliation-missing": 3,
        "run-created-worktrees": 2,
      },
      blockerRuns: {
        other: 1,
        "remote-reconciliation-missing": 1,
        "run-created-worktrees": 1,
      },
      completeRate: "1 of 5 (20.0%)",
      endings: {
        "closed-unverified": 1,
        "closed-verified-pending": 1,
        complete: 1,
        "open-pending": 1,
        unstarted: 1,
      },
      finalizationRecords: 7,
      finalizedRuns: 5,
      nextSteps: { "remote-reconciliation-missing": 1 },
      outcomeRecording: { recorded: 1 },
      repeatedFinalization: 2,
      runs: 6,
      unfinalizedRuns: 1,
    });
    expect(report.unreadable).toEqual([]);
    const textReport = renderScan(report);
    expect(textReport).toContain(
      "Complete (closed, verified and complete): 1 of 5 (20.0%)"
    );
    expect(textReport).toContain("open and pending");
    expect(textReport).toContain("remote-reconciliation-missing");
  });

  test("counts only runs that started inside a window", () => {
    const root = temporary();
    const common = repositoryAt(root, "repo");
    for (const [runId, createdAt] of [
      ["run-early", "2026-08-14T23:59:59Z"],
      ["run-first", "2026-08-15T00:00:00Z"],
      ["run-last", "2026-10-21T23:00:00Z"],
      ["run-late", "2026-10-22T00:00:01Z"],
    ] as const) {
      recordFinalization(common, runId, createdAt, {
        cleanupStatus: "complete",
        deliveryStatus: "verified",
        finalizedAt: createdAt,
        shipmentStatus: "closed",
      });
    }
    mkdirSync(join(common, "simple-changes", "history", "run-undated"));

    const report = scanRuns({
      home: temporary(),
      roots: [root],
      since: "2026-08-15",
      until: "2026-10-21",
    });

    expect(report.runs).toBe(2);
    expect(report.skipped).toEqual({ outsideWindow: 2, undated: 1 });
    expect(() => scanRuns({ roots: [root], since: "someday" })).toThrow(
      "Not a date"
    );
  });

  test("lists one repository once across linked worktrees", () => {
    const root = temporary();
    const common = repositoryAt(root, "primary");
    const linked = join(root, "linked");
    const gitDirectory = join(common, "worktrees", "linked");
    mkdirSync(gitDirectory, { recursive: true });
    writeFileSync(join(gitDirectory, "commondir"), "../..\n");
    mkdirSync(linked);
    writeFileSync(join(linked, ".git"), `gitdir: ${gitDirectory}\n`);
    recordFinalization(common, "run-one", "2026-09-01T00:00:00Z", {
      cleanupStatus: "complete",
      deliveryStatus: "verified",
      finalizedAt: "2026-09-01T00:00:00Z",
      shipmentStatus: "closed",
    });

    const report = scanRuns({ home: temporary(), roots: [root] });

    expect(report.repositories).toHaveLength(1);
    expect(report.repositories[0]?.path).toBe(join(root, "primary"));
    expect(report.runs).toBe(1);
  });

  test("reports what it cannot read and never follows a symbolic link", () => {
    const root = temporary();
    const outside = temporary();
    const common = repositoryAt(root, "repo");
    const history = join(common, "simple-changes", "history");
    mkdirSync(join(history, "run-broken"), { recursive: true });
    writeFileSync(
      join(history, "run-broken", `finalization-${hex(200)}.json`),
      "{ not json"
    );
    writeFileSync(
      join(history, "run-broken", `finalization-${hex(201)}.json`),
      JSON.stringify({ lease: {}, note: "no receipt" })
    );
    const elsewhere = join(outside, "run-elsewhere");
    mkdirSync(elsewhere);
    recordFinalization(outside, "run-elsewhere", "2026-09-01T00:00:00Z", {
      cleanupStatus: "complete",
      deliveryStatus: "verified",
      finalizedAt: "2026-09-01T00:00:00Z",
      shipmentStatus: "closed",
    });
    symlinkSync(
      join(outside, "simple-changes", "history", "run-elsewhere"),
      join(history, "run-linked")
    );

    const report = scanRuns({ home: temporary(), roots: [root] });

    expect(report.runs).toBe(1);
    expect(report.finalizedRuns).toBe(0);
    expect(
      report.unreadable
        .map((item) => item.path)
        .sort((left, right) => left.localeCompare(right))
    ).toEqual(
      [
        join(history, "run-broken", `finalization-${hex(200)}.json`),
        join(history, "run-broken", `finalization-${hex(201)}.json`),
        join(history, "run-linked"),
      ].sort()
    );
  });

  test("reads a real finalization record without writing anything or running Git", () => {
    const fixture = createTestRepository();
    cleanups.push(fixture.cleanup);
    const lease = startLoop(fixture.root, "first", "ship");
    writeFixture(fixture.root, "unfinished.txt", "unfinished\n");
    const finalized = finalizeLoop(
      fixture.root,
      lease.runId,
      "first",
      "Work remains."
    );
    expect(finalized.outcome).toBe("relinquished");
    const before = snapshot(fixture.base);

    // An empty PATH: the scan can run no program, Git included.
    const result = spawnSync(
      [
        process.execPath,
        scanPath,
        "--home",
        fixture.base,
        "--root",
        fixture.base,
        "--json",
      ],
      { env: { PATH: "" }, stderr: "pipe", stdout: "pipe" }
    );

    expect(new TextDecoder().decode(result.stderr)).toBe("");
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(new TextDecoder().decode(result.stdout));
    expect(report).toMatchObject({
      endings: { "open-pending": 1 },
      finalizedRuns: 1,
      runs: 1,
    });
    // A clean Ship start records its empty scope itself, so the new file
    // leaves the outcome and the primary checkout open.
    expect(report.blockerRuns).toEqual({
      "outcome-missing": 1,
      "primary-dirty": 1,
    });
    expect(report.nextSteps).toEqual({ "outcome-missing": 1 });
    expect(snapshot(fixture.base)).toEqual(before);
    expect(git(fixture.root, ["status", "--porcelain"])).toContain(
      "unfinished.txt"
    );
  });

  test("parses its arguments and refuses unknown ones", () => {
    expect(
      parseScanArguments([
        "--root",
        "/a",
        "--root",
        "/b",
        "--since",
        "2026-08-15",
        "--json",
      ])
    ).toEqual({ json: true, roots: ["/a", "/b"], since: "2026-08-15" });
    expect(() => parseScanArguments(["--write"])).toThrow("Unknown");
    expect(() => parseScanArguments(["--root"])).toThrow("incomplete");
  });
});
