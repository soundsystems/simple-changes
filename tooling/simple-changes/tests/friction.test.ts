import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { spawnSync } from "bun";
import {
  classifyFriction,
  parseFriction,
} from "../../../skills/simple-changes/scripts/lib/friction.ts";
import { createTestRepository, type TestRepository } from "./helpers.ts";

const LOG_DATA = /fixtureCanary|Users|share|glpat|record-scope|attest|\.git/u;
const FILE_DATA = /fixtureCanary|\.json|glpat|Users/u;
const now = Date.now();
const minute = 60_000;
const event = (condition: string, outcome: string, at = now) => ({
  at: new Date(at).toISOString(),
  condition,
  outcome,
});
const receipt = (events: unknown[], seen: string[] = []) => ({
  events,
  schemaVersion: 1,
  seen,
});
const diagnose = (events: unknown[], seen?: string[]) => {
  const input = parseFriction(receipt(events, seen));
  return classifyFriction(input.observations, now, input.seen);
};

const contradictions = [
  // #65: the same verified evidence on a different machine.
  [
    "verified-transfer-unchanged",
    "completed-checks-restarted",
    "candidate-resume",
  ],
  ["preserve-only", "publish-approval-required", "preservation-gate"],
  ["windows-glab-probed", "resolver-missed", "windows-adapter"],
  ["dirty-primary-excluded", "blocked-as-in-scope", "dirty-scope"],
  ["relay-exact-verified", "adapter-rejected", "approval-adapter"],
  ["run-only-optional-deferred", "saved-ack-required", "guidance-defer"],
] as const;
for (const [condition, outcome, cause] of contradictions) {
  test(`one structured contradiction can suggest ${cause}, never twice`, () => {
    const observation = event(condition, outcome);
    const events = [
      observation,
      observation,
      event(condition, outcome, now - 1),
    ];
    expect(diagnose(events).candidates).toMatchObject([{ cause, episodes: 1 }]);
    expect(diagnose(events, [cause]).candidates).toEqual([]);
  });
}

test("expected safety checks never become defects through repetition", () => {
  const events = [
    event("transfer-mismatch", "transfer-refused"),
    event("transfer-writer-active", "transfer-refused"),
    event("verified-transfer-unchanged", "host-check-required"),
    event("publish", "approval-required"),
    event("preserve-only", "verification-required"),
    event("dirty-primary-excluded", "preserved"),
    event("dirty-primary-overlap", "blocked-as-in-scope"),
    event("relay-unverified", "adapter-rejected"),
    event("run-only-required-answer", "answer-required"),
  ];
  expect(
    diagnose(
      [0, 1, 2, 3].flatMap((age) =>
        events.map(({ condition, outcome }) =>
          event(condition, outcome, now - age * minute)
        )
      )
    )
  ).toEqual({ candidates: [], environment: false });
});

test("permission, missing Windows tools, network and rate limits stay environmental", () => {
  for (const observation of [
    event("windows-glab-missing", "unavailable"),
    event("windows-symlink", "permission-denied"),
    event("provider", "network-timeout"),
    event("provider", "http-429"),
  ]) {
    expect(diagnose([observation])).toEqual({
      candidates: [],
      environment: true,
    });
  }
});

test("time and occurrence boundaries, unsorted retries and independent causes", () => {
  const stall = (age: number) => ({
    at: now - age,
    signal: "lock-stall" as const,
  });
  const report = (...ages: number[]) =>
    classifyFriction(ages.map(stall), now).candidates;
  expect(report(0, minute, 2 * minute)).toMatchObject([
    { cause: "lock-stall", episodes: 3 },
  ]);
  expect(report(0, minute, 2 * minute - 1)).toEqual([]);
  expect(report(0, minute, 30 * minute)).toHaveLength(1);
  expect(report(0, minute, 30 * minute + 1, -1)).toEqual([]);
  expect(report(0, 1, 1, 2, 3, 4, minute)).toEqual([]);
  expect(
    classifyFriction(
      [
        stall(0),
        stall(minute),
        { at: now - 2 * minute, signal: "settings-readback" },
      ],
      now
    ).candidates
  ).toEqual([]);
  expect(report(0, minute, 2 * minute, 3 * minute)).toEqual(
    report(3 * minute, 2 * minute, minute, 0)
  );
});

test("closed schema rejects mixed facts, text, unsupported versions and excess events", () => {
  const valid = event("preserve-only", "publish-approval-required");
  expect(
    parseFriction(receipt(new Array(64).fill(valid))).observations
  ).toHaveLength(64);
  for (const value of [
    receipt(new Array(65).fill(valid)),
    { ...receipt([]), schemaVersion: 2 },
    receipt([{ ...valid, at: "yesterday" }]),
    receipt([event("publish", "adapter-rejected")]),
    receipt([{ ...valid, log: "fixtureCanary" }]),
    receipt([event("constructor", "toString")]),
    receipt([], ["__proto__"]),
    { ...receipt([]), approved: true },
  ]) {
    expect(() => parseFriction(value)).toThrow("bounded version 1");
  }
});

const cli = join(
  import.meta.dir,
  "../../../skills/simple-changes/scripts/simple-changes.ts"
);
const fixtures: TestRepository[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.cleanup();
  }
});
const setup = () => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  const state = join(fixture.root, ".git", "simple-changes");
  mkdirSync(state);
  const file = join(fixture.base, "fixtureCanary evidence.json");
  const invoke = (...args: string[]) => {
    const result = spawnSync(
      [process.execPath, cli, "report", "friction", ...args, "--json"],
      {
        cwd: fixture.root,
        env: { ...process.env, SIMPLE_CHANGES_HOST_RESTRICTION: "read-only" },
        stderr: "pipe",
        stdin: "ignore",
        stdout: "pipe",
      }
    );
    return {
      code: result.exitCode,
      err: result.stderr.toString(),
      out: result.stdout.toString(),
    };
  };
  return { ...fixture, file, invoke, state };
};

const row = (
  age: number,
  guard = "state-lock-wait-ended",
  runId = "run-fixtureCanary"
) =>
  JSON.stringify({
    at: new Date(now - age * minute).toISOString(),
    command:
      guard === "policy-verify-failed"
        ? "setup"
        : ["author attest", "loop record-scope"][age % 2],
    exitCode: guard === "policy-verify-failed" ? 3 : 5,
    guard,
    paths: [
      "C:\\Users\\fixtureCanary\\workspace",
      "/home/fixtureCanary/source",
      "\\\\share\\fixtureCanary",
      "glpat-fixtureCanary",
    ],
    runId,
    schemaVersion: 1,
    version: "fixtureCanary",
  });

test("CLI reads two generations, groups across commands and never exports log data", () => {
  const { state, invoke } = setup();
  const write = (n: number, lines: string[]) =>
    writeFileSync(join(state, `refusals.${n}.jsonl`), lines.join("\n"));
  write(
    1,
    [0, 1, 2].map((age) => row(age, "policy-verify-failed"))
  );
  write(2, [row(2), row(1), "invalid"]);
  write(3, [row(0), row(0), row(0, "state-permission-denied")]);
  const before = readdirSync(state);
  const result = invoke();
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({
    candidates: [{ cause: "lock-stall", episodes: 3 }],
    environment: true,
  });
  expect(JSON.parse(invoke("--run-id", "run-other").out).candidates).toEqual(
    []
  );
  for (const action of ["issue", "fix"]) {
    const draft = invoke(action, "lock-stall");
    expect(draft.code).toBe(0);
    expect(draft.out).not.toMatch(LOG_DATA);
    expect(draft.out).toContain("Acceptance check");
    expect(draft.out).toContain("[friction:lock-stall]");
    expect(draft.out).toContain("open and closed");
  }
  expect(readdirSync(state)).toEqual(before);
});

test("native approval, preservation, dirty, protected verification and busy guards alone stay quiet", () => {
  const { state, invoke } = setup();
  const guards = [
    "primary-dirty",
    "approval-stale",
    "workdir-holds-preservation",
    "reviewer-not-independent",
    "state-lock-busy",
    "unknown",
  ];
  writeFileSync(
    join(state, "refusals.1.jsonl"),
    guards
      .flatMap((guard) => [0, 1, 2].map((age) => row(age, guard)))
      .join("\n")
  );
  expect(JSON.parse(invoke().out).choices).toEqual([]);
  expect(invoke("issue", "approval-adapter").code).toBe(2);
});

test("adapter evidence is diagnostic only, supports separate choices and a write-free decline", () => {
  const { state, file, invoke } = setup();
  const data = JSON.stringify(
    receipt(contradictions.map(([c, o]) => event(c, o)))
  );
  writeFileSync(file, data);
  const read = (...args: string[]) =>
    JSON.parse(invoke(...args, "--receipt", file).out);
  expect(read().candidates).toHaveLength(contradictions.length);
  expect(read("issue", "candidate-resume").draft).toContain(
    "missing host checks blocked"
  );
  expect(read().choices).toEqual([
    "File an issue (less usage)",
    "Fix and file a draft PR (more usage)",
    "Skip",
  ]);
  expect(read("fix", "approval-adapter").text).toContain(
    "independent review of the exact head"
  );
  expect(read("issue", "approval-adapter").text).toContain(
    "confirm filing authority"
  );
  expect(invoke("issue", "unknown", "--receipt", file).code).toBe(2);
  expect(invoke("decline", "--receipt", "missing").code).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(data);
  expect(readdirSync(state)).toEqual([]);
});

test("shown offers stay quiet but explicit draft choices revalidate current evidence", () => {
  const { state, file, invoke } = setup();
  const cause = "candidate-resume";
  const condition = "verified-transfer-unchanged";
  const outcome = "completed-checks-restarted";
  const read = (...args: string[]) => invoke(...args, "--receipt", file);
  const shown = JSON.stringify(receipt([event(condition, outcome)], [cause]));
  writeFileSync(file, shown);
  expect(JSON.parse(read().out).choices).toEqual([]);
  for (const action of ["issue", "fix"]) {
    const result = read(action, cause);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({
      action,
      search: "[friction:candidate-resume]",
    });
  }
  expect(readFileSync(file, "utf8")).toBe(shown);
  for (const evidence of [
    receipt([event(condition, outcome, now - 31 * minute)], [cause]),
    receipt([], [cause]),
    receipt([event(condition, "host-check-required")], [cause]),
    receipt([event(condition, "invalid")], [cause]),
  ]) {
    const data = JSON.stringify(evidence);
    writeFileSync(file, data);
    for (const action of ["issue", "fix"]) {
      const result = read(action, cause);
      expect(result.code).toBe(2);
      expect(result.out).toBe("");
    }
    expect(readFileSync(file, "utf8")).toBe(data);
  }
  expect(readdirSync(state)).toEqual([]);
});

test("unreadable, oversized, symlinked and invalid evidence never echoes paths or parser excerpts", () => {
  const { state, file, invoke } = setup();
  const check = (path: string) => {
    const result = invoke("--receipt", path);
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(result.err).not.toMatch(FILE_DATA);
  };
  check(file);
  check(state);
  writeFileSync(file, "glpat-fixtureCanary");
  check(file);
  writeFileSync(file, JSON.stringify(receipt([])).padEnd(16 * 1024 + 1));
  check(file);
  writeFileSync(file, JSON.stringify(receipt([])).padEnd(16 * 1024));
  expect(invoke("--receipt", file).code).toBe(0);
  if (process.platform !== "win32") {
    symlinkSync(file, `${file}.link`);
    check(`${file}.link`);
  }
  expect(readdirSync(state)).toEqual([]);
});

test("opt-out stops historical log analysis and normal settings readback groups episodes", () => {
  const { state, root, invoke } = setup();
  writeFileSync(
    join(state, "refusals.1.jsonl"),
    [0, 1, 2].map((age) => row(age, "policy-verify-failed")).join("\n")
  );
  expect(JSON.parse(invoke().out).candidates[0].cause).toBe(
    "settings-readback"
  );
  writeFileSync(join(root, ".simple-changes.json"), '{"refusalLog":"off"}');
  expect(invoke().code).toBe(2);
  expect(invoke("decline").code).toBe(0);
});

test("opt-in hint crosses once on a real CLI timeout without changing JSON, exit or lock", () => {
  const { root, state } = setup();
  const lock = join(state, "active-loop.lock");
  mkdirSync(lock);
  const log = join(state, "refusals.1.jsonl");
  const seed = (runId: string | null) => {
    const lines = [3, 2].map((age) =>
      JSON.stringify({ ...JSON.parse(row(age)), runId })
    );
    writeFileSync(log, `${lines.join("\n")}\n`);
  };
  const refuse = (enabled: string, ...args: string[]) => {
    const result = spawnSync(
      [
        process.execPath,
        cli,
        "author",
        "attest",
        "--agent-id",
        "fixture",
        "--commit",
        "1".repeat(40),
        "--wait-lock",
        "--timeout-ms",
        "1",
        ...args,
      ],
      {
        cwd: root,
        env: { ...process.env, SIMPLE_CHANGES_FRICTION: enabled },
        stderr: "pipe",
        stdin: "ignore",
        stdout: "pipe",
      }
    );
    expect(result.exitCode).toBe(5);
    expect(readdirSync(lock)).toEqual([]);
    return result.stderr.toString();
  };
  seed("run-other");
  expect(refuse("1")).not.toContain("Possible friction");
  const report = spawnSync(
    [process.execPath, cli, "report", "friction", "--json"],
    { cwd: root }
  );
  expect(JSON.parse(report.stdout.toString()).candidates).toEqual([]);
  seed(null);
  expect(refuse("0")).not.toContain("Possible friction");
  seed(null);
  expect(JSON.parse(refuse("1", "--json")).lockWait.executed).toBe(false);
  seed(null);
  expect(refuse("1")).toContain("Possible friction [lock-stall]");
  expect(refuse("1")).not.toContain("Possible friction");
});
