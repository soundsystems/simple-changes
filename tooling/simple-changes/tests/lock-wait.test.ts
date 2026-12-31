import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Subprocess, sleep, spawn } from "bun";
import { EXIT_CODES } from "../../../skills/simple-changes/scripts/lib/errors.ts";
import { locateRepository } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  LoopLockWaitError,
  loopLockPath,
  readLoopLease,
  withLoopStateLockBounded,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { reviewLedgerPath } from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import {
  claimWorktree,
  readWorktreeCoordination,
} from "../../../skills/simple-changes/scripts/lib/worktree-coordination.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

setDefaultTimeout(180_000);

const testDirectory = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(
  testDirectory,
  "../../../skills/simple-changes/scripts/simple-changes.ts"
);
const holderPath = resolve(testDirectory, "fixtures/lock-wait/holder.ts");
const environment = { ...process.env, SIMPLE_CHANGES_SKILL_ROOTS: "" };

let repositories: TestRepository[] = [];
let holders: Subprocess[] = [];

afterEach(() => {
  for (const holder of holders) {
    holder.kill("SIGKILL");
  }
  holders = [];
  for (const fixture of repositories) {
    fixture.cleanup();
  }
  repositories = [];
});

interface CliResult {
  exitCode: number;
  stderr: string;
  stdout: string;
}

const runCli = async (
  args: string[],
  extra: Record<string, string> = {}
): Promise<CliResult> => {
  const child = spawn([process.execPath, cliPath, ...args], {
    env: { ...environment, ...extra },
    stderr: "pipe",
    stdout: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stderr, stdout };
};

interface Checkout {
  claimId: string;
  commit: string;
  common: string;
  fixture: TestRepository;
  path: string;
}

// A claimed checkout with one commit its author has not attested yet.
const claimedCommit = (): Checkout => {
  const fixture = createTestRepository();
  repositories.push(fixture);
  const path = join(fixture.base, "unit");
  git(fixture.root, ["worktree", "add", "-b", "unit", path, "main"]);
  const { claimId } = claimWorktree(path, "author", path, "test-adapter");
  writeFixture(path, "unit.txt", "unit\n");
  git(path, ["add", "unit.txt"]);
  git(path, ["commit", "-m", "Add unit"]);
  return {
    claimId,
    commit: git(path, ["rev-parse", "HEAD"]),
    common: locateRepository(path).repository.commonGitDirectory,
    fixture,
    path,
  };
};

const ownerFile = (common: string): string =>
  join(loopLockPath(common), "owner.json");

const readOwner = (common: string): Record<string, unknown> | null =>
  existsSync(ownerFile(common))
    ? (JSON.parse(readFileSync(ownerFile(common), "utf8")) as Record<
        string,
        unknown
      >)
    : null;

// Polls by recursion, one check at a time.
const until = async (
  condition: () => boolean,
  what: string,
  deadline = Date.now() + 60_000
): Promise<void> => {
  if (condition()) {
    return;
  }
  if (Date.now() > deadline) {
    throw new Error(`Timed out waiting for ${what}`);
  }
  await sleep(20);
  return until(condition, what, deadline);
};

interface Holder {
  child: Subprocess;
  pid: number;
  release: () => Promise<void>;
  releaseFile: string;
}

// Another live process holding the loop lock until it is released.
const holdLock = async (
  checkout: Checkout,
  operation = "test holder"
): Promise<Holder> => {
  const releaseFile = join(
    checkout.fixture.base,
    `release-${holders.length}.flag`
  );
  const child = spawn(
    [
      process.execPath,
      holderPath,
      checkout.common,
      operation,
      releaseFile,
      "170000",
    ],
    { env: environment, stderr: "inherit", stdout: "ignore" }
  );
  holders.push(child);
  await until(
    () => readOwner(checkout.common)?.pid === child.pid,
    "the holder to take the lock"
  );
  return {
    child,
    pid: child.pid,
    release: async () => {
      writeFileSync(releaseFile, "");
      expect(await child.exited).toBe(0);
    },
    releaseFile,
  };
};

const attestArgs = (checkout: Checkout, ...extra: string[]): string[] => [
  "author",
  "attest",
  "--commit",
  checkout.commit,
  "--agent-id",
  "author",
  "--repo",
  checkout.path,
  "--json",
  ...extra,
];

const ledgerAttestations = (checkout: Checkout): unknown[] => {
  const path = reviewLedgerPath(checkout.common);
  if (!existsSync(path)) {
    return [];
  }
  const ledger = JSON.parse(readFileSync(path, "utf8")) as {
    attestations: Record<string, unknown[]>;
  };
  return ledger.attestations[checkout.commit] ?? [];
};

const NO_PROCESS_LIST = {
  NODE_ENV: "test",
  SIMPLE_CHANGES_TEST_PROCESS_LIST: "unavailable",
};

// `author attest --wait-lock` run by a holder that, like `loop exec`, holds
// the lock while it runs the command through two process wrappers.
const nestedAttest = async (
  checkout: Checkout,
  extra: Record<string, string>
) => {
  const resultFile = join(checkout.fixture.base, "nested.json");
  const holder = spawn(
    [
      process.execPath,
      holderPath,
      checkout.common,
      "loop exec",
      join(checkout.fixture.base, "unused.flag"),
      "0",
      resultFile,
      "--",
      process.execPath,
      cliPath,
      ...attestArgs(checkout, "--wait-lock", "--timeout-ms", "120000"),
    ],
    { env: { ...environment, ...extra }, stderr: "inherit", stdout: "ignore" }
  );
  holders.push(holder);
  expect(await holder.exited).toBe(0);
  const result = JSON.parse(readFileSync(resultFile, "utf8")) as {
    exitCode: number;
    stderr: string;
  };
  return { holderPid: holder.pid, report: errorReport(result), result };
};

interface ErrorReport {
  error: string;
  exitCode: number;
  lockWait?: {
    executed: boolean;
    operation: string;
    outcome: string;
    owner: Record<string, unknown> | null;
    timeoutMs: number;
    waitedMs: number;
  };
  ok: boolean;
}

const errorReport = (result: { stderr: string }): ErrorReport =>
  JSON.parse(result.stderr.trim()) as ErrorReport;

describe("bounded loop-lock waits for metadata writers", () => {
  test("without --wait-lock a held lock still refuses at once and writes nothing", async () => {
    const checkout = claimedCommit();
    const holder = await holdLock(checkout);
    const refused = await runCli(attestArgs(checkout));
    expect(refused.exitCode).toBe(EXIT_CODES.unsafe);
    const report = errorReport(refused);
    expect(report.error).toContain("Active-loop state is busy");
    expect(report).not.toHaveProperty("lockWait");
    expect(ledgerAttestations(checkout)).toEqual([]);
    await holder.release();
    // The same command succeeds once the lock is free.
    expect((await runCli(attestArgs(checkout))).exitCode).toBe(0);
    expect(ledgerAttestations(checkout)).toHaveLength(1);
  });

  test("waits for a live holder, then each waiter runs once and the commit is attested once", async () => {
    const checkout = claimedCommit();
    const holder = await holdLock(checkout);
    let settled = 0;
    const waiters = [0, 1].map(() =>
      runCli(
        attestArgs(checkout, "--wait-lock", "--timeout-ms", "120000")
      ).then((result) => {
        settled += 1;
        return result;
      })
    );
    // Both are still waiting while the holder lives, and nothing is written.
    await sleep(1500);
    expect(settled).toBe(0);
    expect(ledgerAttestations(checkout)).toEqual([]);
    await holder.release();
    const results = await Promise.all(waiters);
    for (const result of results) {
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
    }
    const statuses = results
      .map(
        (result) =>
          (
            JSON.parse(result.stdout) as {
              attestations: Array<{ status: string }>;
            }
          ).attestations[0]?.status
      )
      .sort();
    expect(statuses).toEqual(["recorded", "unchanged"]);
    expect(ledgerAttestations(checkout)).toHaveLength(1);
    expect(existsSync(loopLockPath(checkout.common))).toBe(false);
  });

  test("times out with executed=false and the owner's details, writing nothing and leaving the lock its owner's", async () => {
    const checkout = claimedCommit();
    const holder = await holdLock(checkout);
    const before = readOwner(checkout.common);
    const timedOut = await runCli(
      attestArgs(checkout, "--wait-lock", "--timeout-ms", "800")
    );
    expect(timedOut.exitCode).toBe(EXIT_CODES.unsafe);
    const report = errorReport(timedOut);
    expect(report.error).toContain("Active-loop state is busy");
    expect(report.error).toContain("did not run, and wrote nothing");
    expect(report.error).toContain(
      `Recorded holder: test holder, PID ${holder.pid}`
    );
    expect(report.error).toContain("since recorded acquisition");
    expect(report.error).toContain("Do not extend waits indefinitely");
    expect(report.error).not.toContain(String(before?.token));
    expect(report.lockWait).toMatchObject({
      executed: false,
      operation: "author attest",
      outcome: "timed-out",
      owner: {
        hostname: hostname(),
        operation: "test holder",
        pid: holder.pid,
      },
      timeoutMs: 800,
    });
    expect(report.lockWait?.waitedMs).toBeGreaterThanOrEqual(800);
    expect(report.lockWait?.owner).not.toHaveProperty("token");
    expect(readOwner(checkout.common)).toEqual(before);
    expect(existsSync(reviewLedgerPath(checkout.common))).toBe(false);
    await holder.release();
  });

  test("never recovers a dead owner's lock: the wait ends at once and the stale-lock rules still apply", async () => {
    const checkout = claimedCommit();
    const holder = await holdLock(checkout);
    holder.child.kill("SIGKILL");
    await holder.child.exited;
    const stale = readOwner(checkout.common);
    expect(stale?.pid).toBe(holder.pid);
    const second = join(
      dirname(loopLockPath(checkout.common)),
      "worktree-coordination.lock"
    );
    mkdirSync(second);
    const secondPath = join(second, "owner.json");
    const secondRecord = JSON.stringify({
      ...stale,
      operation: "worktree claim",
      token: "second-only-token",
    });
    writeFileSync(secondPath, secondRecord);
    const busy = errorReport(await runCli(attestArgs(checkout)));
    expect(busy.error).toContain("Preserve both locks");
    expect(busy.error).toContain(
      `Coordination: Recorded holder: worktree claim, PID ${holder.pid}`
    );
    expect(busy.error).toContain("report blocked recovery to the owner");
    expect(busy.error).not.toContain("second-only-token");
    expect(readFileSync(secondPath, "utf8")).toBe(secondRecord);
    expect(busy.error).not.toContain(checkout.common);
    expect(existsSync(second)).toBe(true);
    expect(readOwner(checkout.common)).toEqual(stale);
    const refused = await runCli(
      attestArgs(checkout, "--wait-lock", "--timeout-ms", "120000")
    );
    expect(refused.exitCode).toBe(EXIT_CODES.unsafe);
    const report = errorReport(refused);
    expect(report.lockWait).toMatchObject({
      executed: false,
      outcome: "owner-not-running",
      owner: { pid: holder.pid },
    });
    // It stopped well before its bound instead of waiting on a lock no one
    // will release, and the lock is exactly as the dead owner left it.
    expect(report.lockWait?.waitedMs).toBeLessThan(60_000);
    expect(report.error).toContain("A wait never recovers a lock");
    expect(readOwner(checkout.common)).toEqual(stale);
    expect(ledgerAttestations(checkout)).toEqual([]);
  });

  test("waits out another process's loop exec, which a plain ledger write refuses", async () => {
    const checkout = claimedCommit();
    const holder = await holdLock(checkout, "loop exec");
    const refused = await runCli(attestArgs(checkout));
    expect(refused.exitCode).toBe(EXIT_CODES.unsafe);
    expect(errorReport(refused).error).toContain(
      "cannot be written while loop exec holds the loop lock"
    );
    const waiting = runCli(
      attestArgs(checkout, "--wait-lock", "--timeout-ms", "120000")
    );
    await sleep(1000);
    expect(ledgerAttestations(checkout)).toEqual([]);
    await holder.release();
    expect((await waiting).exitCode).toBe(0);
    expect(ledgerAttestations(checkout)).toHaveLength(1);
  });

  test("refuses at once a wait for an owner the command runs inside, through wrappers", async () => {
    const checkout = claimedCommit();
    const { holderPid, report, result } = await nestedAttest(checkout, {});
    expect(result.exitCode).toBe(EXIT_CODES.unsafe);
    expect(report.lockWait).toMatchObject({
      executed: false,
      // Windows deliberately has no ps ancestry list. The owner still
      // records a live child, requiring immediate refusal without a write.
      outcome:
        process.platform === "win32"
          ? "caller-ancestry-unknown"
          : "caller-inside-owner",
      owner: { operation: "loop exec", pid: holderPid },
    });
    expect(report.lockWait?.waitedMs).toBeLessThan(60_000);
    expect(ledgerAttestations(checkout)).toEqual([]);
  });

  test("without a process list, never waits on an owner running a child it may be part of", async () => {
    const checkout = claimedCommit();
    const { report, result } = await nestedAttest(checkout, NO_PROCESS_LIST);
    expect(result.exitCode).toBe(EXIT_CODES.unsafe);
    expect(report.lockWait).toMatchObject({
      executed: false,
      outcome: "caller-ancestry-unknown",
      owner: { operation: "loop exec" },
    });
    // The writer may read the owner before or after the holder records its
    // child's PID; either phase shows the owner runs a child.
    const owner = report.lockWait?.owner;
    expect(
      owner?.childStarting === true || typeof owner?.childProcessId === "number"
    ).toBe(true);
    expect(report.lockWait?.waitedMs).toBeLessThan(60_000);
    expect(ledgerAttestations(checkout)).toEqual([]);
    // An owner running no child is still waited on without a process list.
    const holder = await holdLock(checkout);
    const waiting = runCli(
      attestArgs(checkout, "--wait-lock", "--timeout-ms", "120000"),
      NO_PROCESS_LIST
    );
    await sleep(1000);
    expect(ledgerAttestations(checkout)).toEqual([]);
    await holder.release();
    expect((await waiting).exitCode).toBe(0);
    expect(ledgerAttestations(checkout)).toHaveLength(1);
  });

  test("proposal record-authors waits the same way and records once", async () => {
    const checkout = claimedCommit();
    expect((await runCli(attestArgs(checkout))).exitCode).toBe(0);
    const base = git(checkout.path, ["rev-parse", "main"]);
    const record = (...extra: string[]) =>
      runCli([
        "proposal",
        "record-authors",
        "--proposal",
        "lock-wait",
        "--base",
        base,
        "--head",
        checkout.commit,
        "--repo",
        checkout.path,
        "--json",
        ...extra,
      ]);
    const holder = await holdLock(checkout);
    expect((await record()).exitCode).toBe(EXIT_CODES.unsafe);
    const timedOut = await record("--wait-lock", "--timeout-ms", "300");
    expect(timedOut.exitCode).toBe(EXIT_CODES.unsafe);
    expect(errorReport(timedOut).lockWait).toMatchObject({
      executed: false,
      operation: "proposal record-authors",
      outcome: "timed-out",
    });
    const waiting = record("--wait-lock");
    await sleep(1000);
    await holder.release();
    const recorded = await waiting;
    expect(recorded.stderr).toBe("");
    expect(recorded.exitCode).toBe(0);
    expect(JSON.parse(recorded.stdout)).toMatchObject({
      proposalId: "lock-wait",
      status: "recorded",
    });
  });

  test("loop record-scope, a controller metadata step, waits for the lock", async () => {
    const fixture = createTestRepository();
    repositories.push(fixture);
    writeFixture(fixture.root, "src/ready.ts", "export const ready = true;\n");
    const preview = await runCli(["preview", "--json", "--repo", fixture.root]);
    const planPath = join(fixture.base, "plan.json");
    writeFileSync(planPath, preview.stdout);
    const started = await runCli([
      "loop",
      "start",
      "--mode",
      "ship",
      "--agent-id",
      "controller",
      "--json",
      "--repo",
      fixture.root,
    ]);
    expect(started.exitCode).toBe(0);
    const runId = readLoopLease(fixture.root)?.runId as string;
    const recordScope = (...extra: string[]) =>
      runCli([
        "loop",
        "record-scope",
        "--run-id",
        runId,
        "--agent-id",
        "controller",
        "--receipt",
        planPath,
        "--repo",
        fixture.root,
        "--json",
        ...extra,
      ]);
    const checkout: Checkout = {
      claimId: "",
      commit: "",
      common: locateRepository(fixture.root).repository.commonGitDirectory,
      fixture,
      path: fixture.root,
    };
    const holder = await holdLock(checkout);
    const refused = await recordScope();
    expect(refused.exitCode).toBe(EXIT_CODES.unsafe);
    expect(errorReport(refused)).not.toHaveProperty("lockWait");
    expect(readLoopLease(fixture.root)?.shipmentScope).toBeFalsy();
    const waiting = recordScope("--wait-lock", "--timeout-ms", "120000");
    await sleep(1000);
    expect(readLoopLease(fixture.root)?.shipmentScope).toBeFalsy();
    await holder.release();
    expect((await waiting).exitCode).toBe(0);
    expect(readLoopLease(fixture.root)?.shipmentScope).toBeTruthy();
  });

  test("worktree release --ready-receipt waits for the lock, then hands off once", async () => {
    const checkout = claimedCommit();
    expect((await runCli(attestArgs(checkout))).exitCode).toBe(0);
    const receiptPath = join(checkout.fixture.base, "ready.json");
    writeFileSync(
      receiptPath,
      JSON.stringify({
        checks: [{ command: "bun test", result: "passed" }],
        releaseImpact: "patch",
        scope: "Adds one unit.",
      })
    );
    const release = (...extra: string[]) =>
      runCli([
        "worktree",
        "release",
        "--agent-id",
        "author",
        "--claim-id",
        checkout.claimId,
        "--ready-receipt",
        receiptPath,
        "--repo",
        checkout.path,
        "--json",
        ...extra,
      ]);
    const claimState = () =>
      readWorktreeCoordination(checkout.path).claims.find(
        (claim) => claim.claimId === checkout.claimId
      )?.state;
    const holder = await holdLock(checkout);
    expect((await release()).exitCode).toBe(EXIT_CODES.unsafe);
    expect(claimState()).toBe("active");
    const waiting = release("--wait-lock", "--timeout-ms", "120000");
    await sleep(1000);
    expect(claimState()).toBe("active");
    await holder.release();
    const released = await waiting;
    expect(released.stderr).toBe("");
    expect(released.exitCode).toBe(0);
    expect(claimState()).toBe("released");
  });

  test("never starts an acquisition after the bound, even when a pause oversleeps it", async () => {
    const checkout = claimedCommit();
    const holder = await holdLock(checkout);
    const lockPath = loopLockPath(checkout.common);
    const realNow = Date.now;
    const realWait = Atomics.wait;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    // The clock stands still except where the first pause oversleeps its
    // 200 ms bound by a second, while the holder releases the lock, so a
    // late attempt would find it free.
    const frozenAt = realNow();
    let skewMs = 0;
    let pauses = 0;
    let calls = 0;
    Date.now = () => frozenAt + skewMs;
    Atomics.wait = ((target: unknown) => {
      if (target !== pause) {
        pauses += 1;
        skewMs += 1000;
        writeFileSync(holder.releaseFile, "");
        while (existsSync(lockPath)) {
          realWait(pause, 0, 0, 20);
        }
      }
      return "timed-out";
    }) as typeof Atomics.wait;
    let thrown: unknown = null;
    try {
      withLoopStateLockBounded(
        checkout.common,
        "late attempt",
        () => {
          calls += 1;
        },
        { timeoutMs: 200 }
      );
    } catch (error) {
      thrown = error;
    } finally {
      Date.now = realNow;
      Atomics.wait = realWait;
      writeFileSync(holder.releaseFile, "");
    }
    expect(pauses).toBe(1);
    expect(await holder.child.exited).toBe(0);
    expect(calls).toBe(0);
    expect(thrown).toBeInstanceOf(LoopLockWaitError);
    expect((thrown as LoopLockWaitError).lockWait).toMatchObject({
      executed: false,
      outcome: "timed-out",
      owner: { pid: holder.pid },
    });
    expect(existsSync(lockPath)).toBe(false);
  });

  test("an operation that fails under the lock runs once and is never retried", () => {
    const checkout = claimedCommit();
    let calls = 0;
    expect(() =>
      withLoopStateLockBounded(
        checkout.common,
        "test failure",
        () => {
          calls += 1;
          throw new Error("partial write");
        },
        { timeoutMs: 5000 }
      )
    ).toThrow("partial write");
    expect(calls).toBe(1);
    expect(existsSync(loopLockPath(checkout.common))).toBe(false);
    // A wait whose owner is this very process never waits on itself.
    const nested = withLoopStateLockBounded(checkout.common, "outer", () => {
      try {
        withLoopStateLockBounded(checkout.common, "inner", () => 1, {
          timeoutMs: 60_000,
        });
      } catch (error) {
        return error;
      }
      return null;
    });
    expect(nested).toBeInstanceOf(LoopLockWaitError);
    expect((nested as LoopLockWaitError).lockWait).toMatchObject({
      executed: false,
      operation: "inner",
      outcome: "caller-inside-owner",
    });
  });

  test("refuses the flags where they cannot apply", async () => {
    const checkout = claimedCommit();
    const refusals = await Promise.all(
      [
        attestArgs(checkout, "--timeout-ms", "100"),
        attestArgs(checkout, "--wait-lock", "--timeout-ms", "600001"),
        attestArgs(checkout, "--wait-lock", "--timeout-ms", "1.5"),
        ["inventory", "--wait-lock", "--repo", checkout.path],
        [
          "worktree",
          "release",
          "--agent-id",
          "author",
          "--claim-id",
          "claim-x",
          "--wait-lock",
          "--repo",
          checkout.path,
        ],
      ].map((args) => runCli(args))
    );
    for (const refused of refusals) {
      expect(refused.exitCode).toBe(EXIT_CODES.usage);
    }
    expect(ledgerAttestations(checkout)).toEqual([]);
  });

  test("initialize --mode preview resolves the reviewer while another process holds the lock", async () => {
    const checkout = claimedCommit();
    const holder = await holdLock(checkout);
    const before = readOwner(checkout.common);
    const preview = await runCli([
      "initialize",
      "--mode",
      "preview",
      "--proposal",
      "lock-wait",
      "--head",
      checkout.commit,
      "--repo",
      checkout.path,
      "--json",
    ]);
    expect(preview.exitCode).toBe(0);
    expect(JSON.parse(preview.stdout)).toHaveProperty("reviewer.status");
    expect(readOwner(checkout.common)).toEqual(before);
    expect(existsSync(reviewLedgerPath(checkout.common))).toBe(false);
    await holder.release();
  });
});

test("coordination contention in CLI names the holder and leaves ownership and checkout intact", async () => {
  const checkout = claimedCommit();
  const second = join(
    dirname(loopLockPath(checkout.common)),
    "worktree-coordination.lock"
  );
  mkdirSync(second);
  const recordPath = join(second, "owner.json");
  const base = {
    createdAt: new Date(Date.now() - 7500).toISOString(),
    hostname: hostname(),
    operation: "worktree claim",
    pid: process.pid,
    token: "holder-private-token",
  };
  const attempt = () =>
    runCli([
      "worktree",
      "claim",
      "--agent-id",
      "author",
      "--adapter",
      "test-adapter",
      "--worktree",
      checkout.path,
      "--repo",
      checkout.path,
      "--json",
    ]);
  const check = async (record: string, next: string) => {
    writeFileSync(recordPath, record);
    const result = await attempt();
    expect(result.exitCode).toBe(EXIT_CODES.unsafe);
    const { error } = errorReport(result);
    expect(error).toContain(next);
    expect(error).not.toContain(base.token);
    expect(readFileSync(recordPath, "utf8")).toBe(record);
    expect(git(checkout.path, ["rev-parse", "HEAD"])).toBe(checkout.commit);
  };
  await check(
    JSON.stringify(base),
    `Recorded holder: worktree claim, PID ${process.pid}, host ${hostname()},`
  );
  await check(
    JSON.stringify({ ...base, hostname: "remote-holder.invalid" }),
    "Check the owning host"
  );
  await check(
    JSON.stringify({ ...base, operation: "token=secret" }),
    "[unavailable]"
  );
  await check("{incomplete", "Recorded holder is missing or unreadable");
  await check(
    JSON.stringify({ ...base, createdAt: "invalid" }),
    "acquisition age unavailable"
  );
  const holder = await holdLock(checkout);
  holder.child.kill("SIGKILL");
  await holder.child.exited;
  await check(
    JSON.stringify({ ...base, pid: holder.pid }),
    "The recorded local PID is absent, not proof the run ended"
  );
  expect(ledgerAttestations(checkout)).toEqual([]);
});
