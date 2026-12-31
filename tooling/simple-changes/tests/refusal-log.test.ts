import {
  afterEach,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
// biome-ignore lint/performance/noNamespaceImport: spyOn must patch the named imports used by the log reader.
import * as fs from "node:fs";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "bun";
import {
  EXIT_CODES,
  SimpleChangesError,
} from "../../../skills/simple-changes/scripts/lib/errors.ts";
import {
  blockerKindsByPriority,
  FINALIZATION_BLOCKER_PATTERNS,
  FINALIZE_INCOMPLETE_GUARD,
} from "../../../skills/simple-changes/scripts/lib/finalization-next-step.ts";
import {
  DEFAULT_POLICY,
  parsePolicyRequest,
  withSavedUnaskedSettings,
} from "../../../skills/simple-changes/scripts/lib/policy.ts";
import { redactArgv } from "../../../skills/simple-changes/scripts/lib/redact.ts";
import {
  REFUSAL_COMMANDS,
  refusalCommandLine,
} from "../../../skills/simple-changes/scripts/lib/refusal-commands.ts";
import {
  REFUSAL_GUARD_IDS,
  type RefusalGuardId,
  USAGE_GUARD,
} from "../../../skills/simple-changes/scripts/lib/refusal-guards.ts";
import {
  locateRefusalLog,
  REFUSAL_LOG_GENERATIONS,
  REFUSAL_LOG_ROTATE_BYTES,
  type RefusalEntry,
  type RefusalLogSteps,
  readRefusalLog,
  recordRefusal,
  refusalGuard,
  refusalLogGeneration,
  refusalLogGenerations,
  refusalLogSetting,
} from "../../../skills/simple-changes/scripts/lib/refusal-log.ts";
import { MINTED_RUN_ID_PATTERN } from "../../../skills/simple-changes/scripts/lib/run-id.ts";
import { validateSchema } from "../../../skills/simple-changes/scripts/lib/schema.ts";
import { parseCommandLine } from "../../../skills/simple-changes/scripts/simple-changes.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

setDefaultTimeout(60_000);

const decoder = new TextDecoder();
const testDirectory = dirname(fileURLToPath(import.meta.url));
const scriptsDirectory = resolve(
  testDirectory,
  "../../../skills/simple-changes/scripts"
);
const cliPath = join(scriptsDirectory, "simple-changes.ts");
const refusalLogModule = join(scriptsDirectory, "lib", "refusal-log.ts");
const errorsModule = join(scriptsDirectory, "lib", "errors.ts");
const referencePath = resolve(
  testDirectory,
  "../../../skills/simple-changes/references/setup-and-policy.md"
);

const repositories: TestRepository[] = [];
afterEach(() => {
  for (const repository of repositories.splice(0)) {
    repository.cleanup();
  }
});

/** A repository that already holds Simple Changes state, as a used one does. */
const usedRepository = (): TestRepository & { state: string } => {
  const repository = createTestRepository();
  repositories.push(repository);
  const state = join(repository.root, ".git", "simple-changes");
  mkdirSync(state, { mode: 0o700 });
  return { ...repository, state };
};

const cli = (
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {}
) => {
  const result = spawnSync([process.execPath, cliPath, ...args], {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: {
      ...process.env,
      SIMPLE_CHANGES_SKILL_ROOTS: "",
      ...options.env,
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stderr: decoder.decode(result.stderr),
    stdout: decoder.decode(result.stdout),
  };
};

// Every generation's text, oldest first.
const logText = (state: string): string =>
  refusalLogGenerations(state)
    .map((generation) =>
      readFileSync(join(state, refusalLogGeneration(generation)), "utf8")
    )
    .join("");

const logLines = (state: string): string[] =>
  logText(state).split("\n").filter(Boolean);

const entries = (state: string): RefusalEntry[] =>
  logLines(state).map((line) => JSON.parse(line) as RefusalEntry);

const policyText = (extra: Record<string, unknown>): string =>
  `${JSON.stringify({ ...DEFAULT_POLICY, ...extra }, null, 2)}\n`;

// Whether the command-line filter keeps a value whole as an argument.
const argvKeeps = (value: string): boolean =>
  redactArgv(["refusal-log", value])[1] === value;

// A refusal naming a registered guard, built in this file.
const named = (
  guard: RefusalGuardId,
  exitCode: number = EXIT_CODES.validation
) => new SimpleChangesError("Refused for the test.", exitCode, { guard });

describe("refusal log entries", () => {
  test("a CLI refusal appends one entry with only the documented fields, after the unchanged refusal", () => {
    const repository = usedRepository();
    const refused = cli([
      "loop",
      "finalize",
      "--agent-id",
      "agent-a",
      "--reason",
      "test",
      "--repo",
      repository.root,
    ]);
    expect(refused.exitCode).toBe(EXIT_CODES.usage);
    expect(refused.stderr).toBe(
      "simple-changes: --run-id is required for this command\n"
    );
    const [entry, ...rest] = entries(repository.state);
    expect(rest).toEqual([]);
    expect(Object.keys(entry ?? {}).sort()).toEqual([
      "at",
      "command",
      "exitCode",
      "guard",
      "paths",
      "runId",
      "schemaVersion",
      "version",
    ]);
    expect(entry).toMatchObject({
      command: "loop finalize",
      exitCode: EXIT_CODES.usage,
      guard: USAGE_GUARD,
      paths: [],
      runId: null,
      schemaVersion: 1,
    });
    expect(Date.parse(entry?.at ?? "")).toBeGreaterThan(Date.now() - 60_000);
    expect(cli(["--version"]).stdout.trim()).toBe(entry?.version ?? "");
  });

  test("records no message text, credential, or path outside the checkout, and keeps the run ID", () => {
    const repository = usedRepository();
    writeFixture(repository.root, "docs/guide.md", "# Guide\n");
    const token = "glpat-abcdefghijklmnopqrstuvwx";
    const outcome = recordRefusal({
      command: "loop exec",
      paths: [
        join(repository.root, "docs", "guide.md"),
        join(repository.root, `ghp_${"a1B2c3D4".repeat(3)}`, "file.txt"),
        join(repository.base, "outside.txt"),
        "/etc/passwd",
        repository.root,
      ],
      // A guard ID is registered, so it holds no credential; the log still
      // redacts one, as it does every string it keeps.
      refusal: new SimpleChangesError(
        `Refused with token=${token} at ${repository.base}/private`,
        EXIT_CODES.unsafe,
        { guard: `custom password=${token}` as RefusalGuardId }
      ),
      repository: repository.root,
      runId: "run-abc-123",
      version: "9.9.9",
    });
    expect(outcome).toBe("recorded");
    const text = logText(repository.state);
    expect(text).not.toContain(token);
    expect(text).not.toContain("Refused with");
    expect(text).not.toContain(repository.base);
    expect(text).not.toContain("passwd");
    expect(entries(repository.state)).toEqual([
      expect.objectContaining({
        command: "loop exec",
        guard: "custom [REDACTED]",
        paths: ["docs/guide.md", "."],
        runId: "run-abc-123",
        version: "9.9.9",
      }),
    ]);
  });

  test("records the active loop's run when no --run-id was given, and an unknown command as unknown", () => {
    const repository = usedRepository();
    writeFileSync(
      join(repository.state, "active-loop.json"),
      JSON.stringify({ runId: "run-active-1" })
    );
    const refused = cli(["NOT A COMMAND", "--repo", repository.root]);
    expect(refused.exitCode).toBe(EXIT_CODES.usage);
    expect(entries(repository.state)).toEqual([
      expect.objectContaining({
        command: "unknown",
        runId: "run-active-1",
      }),
    ]);
  });

  test("a run ID shaped like a credential is never kept, from --run-id or from the active loop", () => {
    const repository = usedRepository();
    const lease = join(repository.state, "active-loop.json");
    const shaped = `run-glrt-${"a".repeat(24)}`;
    // Minted by loop start, and random enough that the argument rule
    // refuses it; its exact minted shape is what keeps it.
    const minted = "run-mvtfnvkg-f5fdc679";
    expect(argvKeeps(minted)).toBe(false);
    const finalize = (runId: string) =>
      cli(["loop", "finalize", "--run-id", runId, "--repo", repository.root])
        .exitCode;
    const unknown = (runId: string) => {
      writeFileSync(lease, JSON.stringify({ runId }));
      return cli(["NOT A COMMAND", "--repo", repository.root]).exitCode;
    };
    // No loop is active, so finalize refuses the run as a mismatch; a
    // minted or plainly safe run ID is kept from either source.
    expect(finalize(shaped)).toBe(EXIT_CODES.unsafe);
    expect(finalize(minted)).toBe(EXIT_CODES.unsafe);
    expect(finalize("run-abc-123")).toBe(EXIT_CODES.unsafe);
    expect(unknown(shaped)).toBe(EXIT_CODES.usage);
    expect(unknown(minted)).toBe(EXIT_CODES.usage);
    expect(unknown("run-active-1")).toBe(EXIT_CODES.usage);
    expect(
      entries(repository.state).map((entry) => [entry.command, entry.runId])
    ).toEqual([
      ["loop finalize", null],
      ["loop finalize", minted],
      ["loop finalize", "run-abc-123"],
      ["unknown", null],
      ["unknown", minted],
      ["unknown", "run-active-1"],
    ]);
    expect(logText(repository.state)).not.toContain("glrt");
    // Near misses of the minted shape get no exemption: wrong segment
    // lengths, uppercase, or a known credential prefix.
    for (const runId of [
      "run-mvtfnvkga1-f5fdc679",
      "run-mvtfnvkg-f5fdc679d3",
      "run-MVTFNVKG-F5FDC679",
      "run-glpat-abcdefghijklmnopqrst",
      `run-${"0123456789abcdef".repeat(2)}`,
      "run-a1b2c3d4e5",
    ]) {
      expect(
        recordRefusal({
          command: "loop guard",
          paths: [],
          refusal: named("state-lock-busy"),
          repository: repository.root,
          runId,
          version: "0.0.0",
        })
      ).toBe("recorded");
      expect(entries(repository.state).at(-1)?.runId).toBeNull();
    }
  });

  test("records nothing in a repository that holds no Simple Changes state", () => {
    const repository = createTestRepository();
    repositories.push(repository);
    const refused = cli(["loop", "finalize", "--repo", repository.root]);
    expect(refused.exitCode).toBe(EXIT_CODES.usage);
    expect(existsSync(join(repository.root, ".git", "simple-changes"))).toBe(
      false
    );
  });

  test("a linked worktree logs in the common Git directory, with paths relative to its own checkout", () => {
    const repository = usedRepository();
    const linked = join(repository.base, "linked");
    git(repository.root, ["worktree", "add", "-b", "linked", linked]);
    const location = locateRefusalLog(join(linked, "."));
    expect(location).toEqual({
      checkout: realpathSync(linked),
      commonGitDirectory: realpathSync(join(repository.root, ".git")),
      primaryCheckout: repository.root,
    });
    expect(
      recordRefusal({
        command: "worktree claim",
        paths: [join(linked, "README.md"), join(repository.root, "README.md")],
        refusal: named("state-lock-busy"),
        repository: linked,
        runId: null,
        version: "0.0.0",
      })
    ).toBe("recorded");
    expect(entries(repository.state)).toEqual([
      expect.objectContaining({ paths: ["README.md"] }),
    ]);
    // Git's own discovery limits hold: a ceiling or GIT_DIR stops the search.
    expect(
      locateRefusalLog(join(repository.root, "docs-missing"), {
        GIT_CEILING_DIRECTORIES: repository.base,
      })
    ).toBeNull();
    expect(locateRefusalLog(repository.root, { GIT_DIR: "/elsewhere" })).toBe(
      null
    );
  });

  test("a linked worktree whose primary checkout cannot be located logs nothing, since that policy may turn the log off", () => {
    const repository = createTestRepository();
    repositories.push(repository);
    const store = join(repository.base, "store");
    const primary = join(repository.base, "primary");
    git(repository.base, [
      "init",
      "--quiet",
      `--separate-git-dir=${store}`,
      primary,
    ]);
    git(primary, ["config", "user.name", "Simple Changes Tests"]);
    git(primary, ["config", "user.email", "tests@simple-changes.invalid"]);
    git(primary, ["commit", "--quiet", "--allow-empty", "-m", "Start"]);
    writeFileSync(
      join(primary, ".simple-changes.json"),
      policyText({ refusalLog: "off" })
    );
    const linked = join(repository.base, "separate-linked");
    git(primary, ["worktree", "add", "--quiet", "-b", "linked", linked]);
    mkdirSync(join(store, "simple-changes"));
    expect(locateRefusalLog(primary)?.primaryCheckout).toBe(
      realpathSync(primary)
    );
    expect(locateRefusalLog(linked)).toEqual({
      checkout: realpathSync(linked),
      commonGitDirectory: realpathSync(store),
      primaryCheckout: null,
    });
    expect(refusalLogSetting(null).enabled).toBe(false);
    for (const cwd of [linked, primary]) {
      expect(cli(["loop", "finalize"], { cwd }).exitCode).toBe(
        EXIT_CODES.usage
      );
    }
    expect(readdirSync(join(store, "simple-changes"))).toEqual([]);
  });
});

const GUARD_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const GUARD_ROW_PATTERN = /^\| `([^`]+)` \| (.+) \|$/gmu;
const HELP_USAGE_PATTERN =
  /^ {2}simple-changes ((?:[a-z][a-z-]*)(?: [a-z][a-z-]*){0,2})/gmu;
const DISPATCH_CASE_PATTERN = /^ {4}case "([^"]+)":/gmu;
const CODE_SPAN_PATTERN = /`([^`]+)`/gu;
const WHITESPACE_PATTERN = /\s+/gu;

// The guard table in the reference: each row's ID and rule.
const guardTable = (): [string, string][] => {
  const reference = readFileSync(referencePath, "utf8");
  const section = reference.slice(
    reference.indexOf("## Refusal log"),
    reference.indexOf("## Completed-work handoff checkpoint")
  );
  return [...section.matchAll(GUARD_ROW_PATTERN)].map(([, id, rule]) => [
    id ?? "",
    rule ?? "",
  ]);
};

const scriptSources = (): string[] => {
  const sources: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.name.endsWith(".ts")) {
        sources.push(path);
      }
    }
  };
  walk(scriptsDirectory);
  return sources;
};

describe("guard IDs", () => {
  test("the ID is the one its refusal site named, never read from the message or the stack", () => {
    expect(
      refusalGuard(
        new SimpleChangesError("decider-is-author: x", 3, {
          guard: "state-lock-busy",
        })
      ).guard
    ).toBe("state-lock-busy");
    expect(
      refusalGuard(new SimpleChangesError("state-lock-busy: x", 2)).guard
    ).toBe(USAGE_GUARD);
    // A message line shaped like a stack frame inside scripts/ names nothing.
    const frame = `    at npm_${"a1B2c3D4".repeat(4)} (${scriptsDirectory}/lib/policy.ts:1:1)`;
    expect(
      refusalGuard(
        new SimpleChangesError(`Refused.\n${frame}`, 5, {
          guard: "path-unsafe",
        })
      )
    ).toEqual({ blockers: [], guard: "path-unsafe" });
    let caught: unknown = null;
    try {
      parsePolicyRequest("{");
    } catch (error) {
      caught = error;
    }
    expect(refusalGuard(caught as SimpleChangesError)).toEqual({
      blockers: [],
      guard: USAGE_GUARD,
    });
  });

  test("a refusal that is not a usage error must name a registered guard to compile", () => {
    const exitCode: number = EXIT_CODES.unsafe;
    const omitted = () => [
      // @ts-expect-error an unsafe refusal names its guard
      new SimpleChangesError("x", EXIT_CODES.unsafe),
      // @ts-expect-error so does one whose exit code is a variable
      new SimpleChangesError("x", exitCode),
      // @ts-expect-error and a caused one
      SimpleChangesError.withCause("x", EXIT_CODES.validation, null),
      // @ts-expect-error a guard is a registered ID
      new SimpleChangesError("x", EXIT_CODES.unsafe, { guard: "made-up" }),
      // A usage error names none.
      new SimpleChangesError("x", EXIT_CODES.usage),
    ];
    expect(omitted).toBeFunction();
  });

  test("a frame-shaped line in a refused command's message never becomes its guard", () => {
    const repository = usedRepository();
    const token = `npm_${"a1B2c3D4".repeat(4)}`;
    const refused = cli([
      "loop",
      "finalize",
      // The frame ends its own line, as a real one does.
      `--x\n    at ${token} (${scriptsDirectory}/lib/policy.ts:9:9)\n`,
      "--repo",
      repository.root,
    ]);
    expect(refused.exitCode).toBe(EXIT_CODES.usage);
    expect(refused.stderr).toContain("Unknown option");
    expect(entries(repository.state)).toEqual([
      expect.objectContaining({ command: "loop finalize", guard: USAGE_GUARD }),
    ]);
    expect(logLines(repository.state).join("\n")).not.toContain(token);
  });

  test("every guard ID has exactly one row in the reference, and every row names a guard", () => {
    const rows = guardTable();
    const ids = rows.map(([id]) => id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual([USAGE_GUARD, ...REFUSAL_GUARD_IDS].sort());
    for (const [id, rule] of rows) {
      expect(id).toMatch(GUARD_ID_PATTERN);
      expect(rule.trim().length).toBeGreaterThan(20);
    }
    expect([...REFUSAL_GUARD_IDS]).toEqual(
      [...new Set(REFUSAL_GUARD_IDS)].sort()
    );
    const registered: readonly string[] = REFUSAL_GUARD_IDS;
    for (const [kind] of FINALIZATION_BLOCKER_PATTERNS) {
      expect(registered).toContain(kind);
    }
    expect(registered).toContain("cleanup-error");
    expect(registered).toContain(FINALIZE_INCOMPLETE_GUARD);
  });

  test("every registered guard ID is named by some refusal site", () => {
    const registry = join(scriptsDirectory, "lib", "refusal-guards.ts");
    const text = scriptSources()
      .filter((source) => source !== registry)
      .map((source) => readFileSync(source, "utf8"))
      .join("\n");
    const unused = REFUSAL_GUARD_IDS.filter((id) => !text.includes(`"${id}"`));
    expect(unused).toEqual([]);
  });
});

describe("finalization blockers", () => {
  test("a cleanup error counts as cleanup-error beside the blockers ahead of it, as the next step classifies it", () => {
    const cleanupError = "Could not remove /tmp/checkout: permission denied.";
    const blockers = [
      "Record the exact reviewed shipment outcome before finalization.",
      cleanupError,
    ];
    expect(blockerKindsByPriority(blockers, [cleanupError])).toEqual([
      "outcome-missing",
      "cleanup-error",
    ]);
    expect(blockerKindsByPriority(blockers)).toEqual([
      "outcome-missing",
      "other",
    ]);
  });
});

describe("real refusal paths", () => {
  const ship = (repository: TestRepository) => {
    const environment = {
      SIMPLE_CHANGES_CONFIG_DIR: join(repository.base, "config"),
      SIMPLE_CHANGES_WORK_ROOT: join(repository.base, "work"),
    };
    const started = cli(
      [
        "loop",
        "start",
        "--mode",
        "ship",
        "--agent-id",
        "controller",
        "--json",
        "--repo",
        repository.root,
      ],
      { env: environment }
    );
    expect(started.exitCode).toBe(0);
    const { lease } = JSON.parse(started.stdout) as {
      lease: { runId: string };
    };
    expect(lease.runId).toMatch(MINTED_RUN_ID_PATTERN);
    return { environment, runId: lease.runId };
  };

  test("a run ID loop start minted is kept from the active loop", () => {
    const repository = createTestRepository();
    repositories.push(repository);
    const { environment, runId } = ship(repository);
    const state = join(repository.root, ".git", "simple-changes");
    const refused = cli(["NOT A COMMAND", "--repo", repository.root], {
      env: environment,
    });
    expect(refused.exitCode).toBe(EXIT_CODES.usage);
    expect(entries(state).at(-1)).toMatchObject({ command: "unknown", runId });
  });

  test("an unfinished loop end and finalize count under their blocker, with every blocker kind", () => {
    const repository = createTestRepository();
    repositories.push(repository);
    const { environment, runId } = ship(repository);
    writeFixture(repository.root, "change.txt", "changed\n");
    git(repository.root, ["add", "change.txt"]);
    git(repository.root, ["commit", "-m", "Move the target"]);
    const state = join(repository.root, ".git", "simple-changes");
    const ended = cli(
      [
        "loop",
        "end",
        "--run-id",
        runId,
        "--agent-id",
        "controller",
        "--repo",
        repository.root,
      ],
      { env: environment }
    );
    expect(ended.exitCode).toBe(EXIT_CODES.unsafe);
    expect(ended.stderr).toStartWith(
      "simple-changes: Record the exact reviewed shipment outcome"
    );
    const finalized = cli(
      [
        "loop",
        "finalize",
        "--run-id",
        runId,
        "--agent-id",
        "controller",
        "--reason",
        "Stop here.",
        "--repo",
        repository.root,
      ],
      { env: environment }
    );
    expect(finalized.exitCode).toBe(EXIT_CODES.unsafe);
    expect(finalized.stderr).toContain(`Relinquished ${runId}`);
    expect(entries(state)).toEqual([
      expect.objectContaining({
        blockers: ["outcome-missing"],
        command: "loop end",
        exitCode: EXIT_CODES.unsafe,
        guard: "outcome-missing",
        runId,
      }),
      expect.objectContaining({
        blockers: ["outcome-missing"],
        command: "loop finalize",
        guard: "outcome-missing",
        runId,
      }),
    ]);
  });

  test("a busy state lock counts as state-lock-busy", () => {
    const repository = createTestRepository();
    repositories.push(repository);
    const { environment, runId } = ship(repository);
    const state = join(repository.root, ".git", "simple-changes");
    mkdirSync(join(state, "active-loop.lock"));
    const refused = cli(
      [
        "loop",
        "guard",
        "--run-id",
        runId,
        "--agent-id",
        "controller",
        "--repo",
        repository.root,
      ],
      { env: environment }
    );
    expect(refused.exitCode).toBe(EXIT_CODES.unsafe);
    expect(refused.stderr).toContain("Active-loop state is busy");
    expect(entries(state).at(-1)).toMatchObject({
      command: "loop guard",
      guard: "state-lock-busy",
      runId,
    });
  });
});

describe("generations", () => {
  const filler = (bytes: number, guard = "old-entry"): string => {
    const line = `${JSON.stringify({
      at: "2026-01-01T00:00:00.000Z",
      command: "loop guard",
      exitCode: 5,
      guard,
      paths: [],
      runId: null,
      schemaVersion: 1,
      version: "0.0.0",
    })}\n`;
    return line.repeat(Math.ceil(bytes / line.length));
  };

  const generationPath = (state: string, generation: number): string =>
    join(state, refusalLogGeneration(generation));

  const record = (
    repository: TestRepository,
    runId: string | null = null,
    steps: RefusalLogSteps = {}
  ) =>
    recordRefusal(
      {
        command: "loop guard",
        paths: [],
        refusal: named("state-lock-busy"),
        repository: repository.root,
        runId,
        version: "0.0.0",
      },
      steps
    );

  // Fills the newest generation to the rotation size, as many entries would.
  const fillNewest = (state: string): void => {
    const newest = refusalLogGenerations(state).at(-1);
    if (newest === undefined) {
      return;
    }
    const path = generationPath(state, newest);
    const { size } = statSync(path);
    if (size < REFUSAL_LOG_ROTATE_BYTES) {
      appendFileSync(path, filler(REFUSAL_LOG_ROTATE_BYTES - size));
    }
  };

  test("a refusal starts the first generation, and a full newest one is followed by the next, removing the one two below", () => {
    const repository = usedRepository();
    expect(record(repository)).toBe("recorded");
    expect(readdirSync(repository.state)).toEqual([refusalLogGeneration(1)]);
    writeFileSync(generationPath(repository.state, 1), filler(1000, "oldest"));
    const full = filler(REFUSAL_LOG_ROTATE_BYTES);
    writeFileSync(generationPath(repository.state, 2), full);
    expect(record(repository)).toBe("recorded");
    expect(readdirSync(repository.state).sort()).toEqual([
      refusalLogGeneration(2),
      refusalLogGeneration(3),
    ]);
    expect(readFileSync(generationPath(repository.state, 2), "utf8")).toBe(
      full
    );
    const {
      entries: all,
      generations,
      skipped,
    } = readRefusalLog(join(repository.root, ".git"));
    expect(generations).toEqual([2, 3]);
    expect(skipped).toBe(0);
    expect(all.filter((entry) => entry.guard === "oldest")).toEqual([]);
    expect(all.at(-1)?.guard).toBe("state-lock-busy");
    // Generations are ordered by number, not by name: 10 follows 9.
    rmSync(generationPath(repository.state, 2));
    rmSync(generationPath(repository.state, 3));
    writeFileSync(generationPath(repository.state, 9), full);
    expect(record(repository, "run-tenth")).toBe("recorded");
    const tenth = readRefusalLog(join(repository.root, ".git"));
    expect(tenth.generations).toEqual([9, 10]);
    expect(tenth.entries.at(-1)?.runId).toBe("run-tenth");
  });

  test("an append never creates a generation, so one removed under a writer stays removed, and a writer overtaken twice gives up", () => {
    const repository = usedRepository();
    const { state } = repository;
    writeFileSync(generationPath(state, 1), filler(1000));
    // Two writers rotate while this one holds after listing generation 1
    // as the newest, and the second removes it.
    let rotated = false;
    const opened: [number, boolean][] = [];
    expect(
      record(repository, "run-a", {
        afterOpen: (generation, created) => opened.push([generation, created]),
        afterScan: () => {
          if (!rotated) {
            rotated = true;
            fillNewest(state);
            expect(record(repository, "run-b")).toBe("recorded");
            fillNewest(state);
            expect(record(repository, "run-c")).toBe("recorded");
          }
        },
      })
    ).toBe("recorded");
    // It never opened generation 1 again, so never made it again.
    expect(opened).toEqual([[3, false]]);
    expect(refusalLogGenerations(state)).toEqual([2, 3]);
    expect(
      readFileSync(generationPath(state, 3), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as RefusalEntry).runId)
    ).toEqual(["run-c", "run-a"]);
    // Overtaken at both listings, it records nothing and makes nothing.
    let listings = 0;
    expect(
      record(repository, "run-d", {
        afterScan: () => {
          listings += 1;
          for (const name of ["e", "f"]) {
            fillNewest(state);
            expect(record(repository, `run-${name}${listings}`)).toBe(
              "recorded"
            );
          }
        },
      })
    ).toBe("overtaken");
    expect(listings).toBe(2);
    expect(refusalLogGenerations(state)).toEqual([6, 7]);
    expect(logText(state)).not.toContain("run-d");
  });

  test("a writer held while three generations followed may create a removed number, but removes it, empty, and writes to the newest", () => {
    const repository = usedRepository();
    const { state } = repository;
    writeFileSync(generationPath(state, 1), filler(REFUSAL_LOG_ROTATE_BYTES));
    const created: Array<{ generation: number; size: number }> = [];
    let held = false;
    expect(
      record(repository, "run-a", {
        afterOpen: (generation, made) => {
          if (made) {
            created.push({
              generation,
              size: statSync(generationPath(state, generation)).size,
            });
          }
        },
        // It found generation 1 full; before it creates 2, three others
        // create 2, 3, and 4, and remove 1 and 2.
        beforeCreate: () => {
          if (!held) {
            held = true;
            for (const name of ["b", "c", "d"]) {
              fillNewest(state);
              expect(record(repository, `run-${name}`)).toBe("recorded");
            }
            expect(refusalLogGenerations(state)).toEqual([3, 4]);
          }
        },
      })
    ).toBe("recorded");
    expect(created).toEqual([{ generation: 2, size: 0 }]);
    expect(refusalLogGenerations(state)).toEqual([3, 4]);
    expect(
      readFileSync(generationPath(state, 4), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as RefusalEntry).runId)
    ).toEqual(["run-d", "run-a"]);
  });

  test("a next generation another writer already filled takes no more entries: the writer goes on to the one after, or records nothing", () => {
    const repository = usedRepository();
    const { state } = repository;
    writeFileSync(generationPath(state, 1), filler(REFUSAL_LOG_ROTATE_BYTES));
    const huge = filler(2 * REFUSAL_LOG_ROTATE_BYTES);
    // Before this writer creates the next number, another fills it, once.
    let filledNext = false;
    expect(
      record(repository, "run-a", {
        beforeCreate: () => {
          if (!filledNext) {
            filledNext = true;
            writeFileSync(generationPath(state, 2), huge);
          }
        },
      })
    ).toBe("recorded");
    expect(refusalLogGenerations(state)).toEqual([2, 3]);
    expect(readFileSync(generationPath(state, 2), "utf8")).toBe(huge);
    expect(logLines(state).at(-1)).toContain('"run-a"');
    // Filled before each create, it has no room after its one restart.
    fillNewest(state);
    expect(
      record(repository, "run-b", {
        beforeCreate: () => {
          const next = (refusalLogGenerations(state).at(-1) ?? 0) + 1;
          writeFileSync(generationPath(state, next), huge);
        },
      })
    ).toBe("full");
    expect(refusalLogGenerations(state)).toEqual([4, 5]);
    expect(readFileSync(generationPath(state, 4), "utf8")).toBe(huge);
    expect(readFileSync(generationPath(state, 5), "utf8")).toBe(huge);
    expect(logText(state)).not.toContain('"run-b"');
  });

  test("writers held after they opened a generation while others filled it and the next never take one past its size", () => {
    // About 3.7 KiB of blocker kinds per entry: a few more held writers than
    // one generation holds took the generation they opened past 1 MiB.
    const blockers = Array.from(
      { length: 55 },
      (_, index) => `kind-${index}-${"x".repeat(52)}`
    );
    const recordLarge = (
      repository: TestRepository,
      runId: string,
      steps: RefusalLogSteps
    ) =>
      recordRefusal(
        {
          command: "loop end",
          paths: [],
          refusal: new SimpleChangesError("blocked", EXIT_CODES.unsafe, {
            blockers,
            guard: "outcome-missing",
          }),
          repository: repository.root,
          runId,
          version: "0.0.0",
        },
        steps
      );
    for (const at of ["afterOpen", "beforeWrite"] as const) {
      const repository = usedRepository();
      const { state } = repository;
      expect(recordLarge(repository, "run-first", {})).toBe("recorded");
      const lineBytes = statSync(generationPath(state, 1)).size;
      const held = Math.ceil(REFUSAL_LOG_ROTATE_BYTES / lineBytes) + 2;
      const filled = new Map<number, number>();
      const outcomes: string[] = [];
      // Writer `index` holds at `at` and starts the next writer there; the
      // last fills generation 1, records the refusal that creates 2, and
      // fills 2. Each then resumes, the last held first.
      const hold = (index: number): void => {
        let started = false;
        const start = (): void => {
          if (started) {
            return;
          }
          started = true;
          if (index + 1 < held) {
            hold(index + 1);
            return;
          }
          fillNewest(state);
          expect(record(repository, "run-rotator")).toBe("recorded");
          fillNewest(state);
          for (const generation of refusalLogGenerations(state)) {
            filled.set(
              generation,
              statSync(generationPath(state, generation)).size
            );
          }
        };
        outcomes.push(
          recordLarge(
            repository,
            `run-held-${index}`,
            at === "afterOpen" ? { afterOpen: start } : { beforeWrite: start }
          )
        );
      };
      hold(0);
      expect([...filled.keys()]).toEqual([1, 2]);
      const generations = refusalLogGenerations(state);
      const grown = generations.flatMap((generation) => {
        const { size } = statSync(generationPath(state, generation));
        return size > REFUSAL_LOG_ROTATE_BYTES &&
          size !== filled.get(generation)
          ? [`${at}: generation ${generation} grew to ${size} bytes`]
          : [];
      });
      expect(grown).toEqual([]);
      expect(outcomes).toEqual(Array.from({ length: held }, () => "recorded"));
      // They went on to new generations, which hold every line they wrote.
      expect(generations).toEqual([3, 4]);
      const lines = logLines(state);
      for (let index = 0; index < held; index += 1) {
        expect(
          lines.filter((line) => line.includes(`"run-held-${index}"`))
        ).toHaveLength(1);
      }
    }
  });

  test("report refusals reads a generation a rotation removes once it is open, and skips one removed before", () => {
    const repository = usedRepository();
    const { state } = repository;
    const facts = join(repository.base, "facts.json");
    const script = join(repository.base, "report.ts");
    // Rotate before inspection, between inspection and open, or only after
    // the descriptor exists. A successful lstat is not an open generation.
    writeFileSync(
      script,
      `import { mock } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
const [repository, when, facts] = process.argv.slice(2);
const real = { ...fs };
const state = join(repository, ".git", "simple-changes");
const first = join(state, "refusals.1.jsonl");
let armed = false;
let rotate = () => undefined;
const onFirst = (name) => (...args) => {
  if (!armed || args[0] !== first || (when !== "before" && name !== "openSync")) {
    return real[name](...args);
  }
  armed = false;
  if (when !== "after") {
    rotate();
  }
  const result = real[name](...args);
  if (when === "after") {
    rotate();
  }
  return result;
};
mock.module("node:fs", () => ({
  ...real,
  ...Object.fromEntries(
    ["accessSync", "existsSync", "lstatSync", "openSync", "readFileSync", "statSync"]
      .map((name) => [name, onFirst(name)])
  ),
}));
const { recordRefusal } = await import(${JSON.stringify(refusalLogModule)});
const { runCli } = await import(${JSON.stringify(cliPath)});
let rotation = "not run";
rotate = () => {
  rotation = recordRefusal({
    command: "loop guard",
    paths: [],
    refusal: { blockers: [], exitCode: 5, guard: "state-lock-busy" },
    repository,
    runId: "run-rotator",
    version: "0.0.0",
  });
};
armed = true;
process.exitCode = await runCli(["report", "refusals", "--json", "--repo", repository]);
real.writeFileSync(facts, JSON.stringify({ kept: real.readdirSync(state).sort(), rotation }));
`
    );
    const retained = filler(1000, "retained");
    const full = filler(REFUSAL_LOG_ROTATE_BYTES, "full");
    const count = (text: string): number => text.split("\n").length - 1;
    for (const [when, read] of [
      ["after", [1, 2]],
      ["at-open", [2]],
      ["before", [2]],
    ] as const) {
      for (const name of readdirSync(state)) {
        rmSync(join(state, name));
      }
      writeFileSync(generationPath(state, 1), retained);
      writeFileSync(generationPath(state, 2), full);
      const result = spawnSync(
        [process.execPath, script, repository.root, when, facts],
        {
          env: { ...process.env, SIMPLE_CHANGES_SKILL_ROOTS: "" },
          stderr: "pipe",
          stdout: "pipe",
        }
      );
      expect({
        exitCode: result.exitCode,
        stderr: decoder.decode(result.stderr),
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(JSON.parse(readFileSync(facts, "utf8"))).toEqual({
        kept: [refusalLogGeneration(2), refusalLogGeneration(3)],
        rotation: "recorded",
      });
      const report = JSON.parse(decoder.decode(result.stdout)) as {
        entries: number;
        generations: number[];
        guards: Array<{ count: number; guard: string }>;
        skipped: number;
      };
      expect(report).toMatchObject({
        entries: (when === "after" ? count(retained) : 0) + count(full),
        generations: read,
        skipped: 0,
      });
      expect(report.guards.map(({ guard }) => guard)).toEqual(
        when === "after" ? ["full", "retained"] : ["full"]
      );
    }
  });

  // Every point a writer can be held at, to run other writers there.
  const POINTS = [
    "afterScan",
    "beforeCreate",
    "afterOpen",
    "beforeWrite",
  ] as const;
  type Point = (typeof POINTS)[number];

  interface Run {
    // Checks the generations; returns those seen again after their removal.
    check: (where: string) => number[];
    outcomes: Map<string, string>;
    problems: string[];
    repository: TestRepository & { state: string };
    // The generation each writer wrote to.
    targets: Map<string, number>;
  }

  interface Program {
    label: string;
    run: (context: Run) => void;
  }

  // A writer recording run-<name>, held once at `hold.at` to run
  // `hold.program`.
  const writer = (
    name: string,
    hold?: { at: Point; program: Program }
  ): Program => ({
    label: hold
      ? `${name} held at ${hold.at} for [${hold.program.label}]`
      : name,
    run: (context) => {
      let held = false;
      const reach = (
        at: Point,
        generation?: number,
        created?: boolean
      ): void => {
        const remade = context.check(`${name} at ${at}`);
        // A removed number is made again only by an exclusive create, which
        // the writer that made it reports first; never by an append.
        if (
          at === "afterOpen" &&
          created === false &&
          generation !== undefined &&
          remade.includes(generation)
        ) {
          context.problems.push(`${name}'s append made ${generation} again`);
        }
        if (at === "beforeWrite" && generation !== undefined) {
          context.targets.set(name, generation);
        }
        if (hold?.at === at && !held) {
          held = true;
          hold.program.run(context);
          context.check(`${name} resumes at ${at}`);
        }
      };
      context.outcomes.set(
        name,
        record(context.repository, `run-${name}`, {
          afterOpen: (generation, created) =>
            reach("afterOpen", generation, created),
          afterScan: () => reach("afterScan"),
          beforeCreate: () => reach("beforeCreate"),
          beforeWrite: (generation) => reach("beforeWrite", generation),
        })
      );
      context.check(`${name} returned`);
    },
  });

  const fill: Program = {
    label: "fill",
    run: (context) => {
      fillNewest(context.repository.state);
      context.check("filled");
    },
  };

  const inTurn = (...programs: Program[]): Program => ({
    label: programs.map((program) => program.label).join(", "),
    run: (context) => {
      for (const program of programs) {
        program.run(context);
      }
    },
  });

  const rotation = (name: string): Program => inTurn(fill, writer(name));

  const STARTS: Record<string, number[]> = {
    empty: [],
    full: [REFUSAL_LOG_ROTATE_BYTES],
    "full and full": [REFUSAL_LOG_ROTATE_BYTES, REFUSAL_LOG_ROTATE_BYTES],
    "full and partial": [REFUSAL_LOG_ROTATE_BYTES, 1000],
    partial: [1000],
  };

  // Each generation's inode, size, and last bytes, checked at every step: a
  // generation is never replaced or cut, is removed only once two newer ones
  // exist, one made again after its removal is empty, and only the test's
  // fill takes one past the rotation size.
  const watch = (state: string) => {
    const known = new Map<
      number,
      { ino: number; size: number; tail: string }
    >();
    const removed = new Set<number>();
    const problems: string[] = [];
    const remade: number[] = [];
    const tailOf = (path: string, size: number): string => {
      const tail = Buffer.alloc(Math.min(256, size));
      const descriptor = openSync(path, "r");
      try {
        readSync(descriptor, tail, 0, tail.length, size - tail.length);
      } finally {
        closeSync(descriptor);
      }
      return tail.toString("latin1");
    };
    const check = (where: string): number[] => {
      const again: number[] = [];
      const present = refusalLogGenerations(state);
      const newest = present.at(-1) ?? 0;
      for (const generation of [...known.keys()]) {
        if (!present.includes(generation)) {
          if (generation >= newest - 1) {
            problems.push(`${where}: ${generation} removed under ${newest}`);
          }
          known.delete(generation);
          removed.add(generation);
        }
      }
      for (const generation of present) {
        const path = generationPath(state, generation);
        const { ino, size } = statSync(path);
        const before = known.get(generation);
        if (before === undefined && removed.has(generation)) {
          again.push(generation);
          remade.push(generation);
          if (size !== 0) {
            problems.push(`${where}: ${generation} made again with entries`);
          }
        }
        if (
          before &&
          (before.ino !== ino ||
            size < before.size ||
            tailOf(path, before.size) !== before.tail)
        ) {
          problems.push(`${where}: ${generation} replaced or cut`);
        }
        if (
          where !== "start" &&
          where !== "filled" &&
          size > (before?.size ?? 0) &&
          size > REFUSAL_LOG_ROTATE_BYTES
        ) {
          problems.push(`${where}: ${generation} grew to ${size} bytes`);
        }
        known.set(generation, { ino, size, tail: tailOf(path, size) });
      }
      return again;
    };
    return { check, problems, remade };
  };

  test("held at every step while others write and rotate, no writer loses a line in the two newest generations or brings one back", () => {
    const repository = usedRepository();
    const { state } = repository;
    const programs: Program[] = [
      writer("b"),
      rotation("b"),
      inTurn(rotation("b"), rotation("c")),
      inTurn(rotation("b"), rotation("c"), rotation("d")),
      ...POINTS.flatMap((at) => [
        writer("b", { at, program: rotation("c") }),
        writer("b", {
          at,
          program: inTurn(rotation("c"), rotation("d"), rotation("e")),
        }),
      ]),
    ];
    const failures: string[] = [];
    let remade = 0;
    const heldAt = new Map<Point, number>();
    for (const [start, sizes] of Object.entries(STARTS)) {
      for (const at of POINTS) {
        for (const program of programs) {
          for (const name of readdirSync(state)) {
            rmSync(join(state, name));
          }
          for (const [index, size] of sizes.entries()) {
            writeFileSync(generationPath(state, index + 1), filler(size));
          }
          const watched = watch(state);
          const context: Run = {
            check: watched.check,
            outcomes: new Map(),
            problems: watched.problems,
            repository,
            targets: new Map(),
          };
          let reached = false;
          const marker: Program = {
            label: program.label,
            run: (inner) => {
              reached = true;
              program.run(inner);
            },
          };
          watched.check("start");
          writer("a", { at, program: marker }).run(context);
          const label = `${start}: a held at ${at} for [${program.label}]`;
          if (reached) {
            heldAt.set(at, (heldAt.get(at) ?? 0) + 1);
          }
          remade += watched.remade.length;
          const generations = refusalLogGenerations(state);
          const newest = generations.at(-1) ?? 0;
          const lines = logLines(state);
          const problems = [...watched.problems];
          if (
            generations.length > 2 ||
            generations.some((generation) => generation < newest - 1)
          ) {
            problems.push(`left ${generations.join(", ")}`);
          }
          for (const generation of watched.remade) {
            if (generations.includes(generation)) {
              problems.push(`kept ${generation}, made again`);
            }
          }
          for (const [name, outcome] of context.outcomes) {
            const target = context.targets.get(name) ?? 0;
            const kept = lines.filter((line) =>
              line.includes(`"run-${name}"`)
            ).length;
            if (outcome !== "recorded") {
              problems.push(`${name} ${outcome}`);
            } else if (kept !== (target >= newest - 1 ? 1 : 0)) {
              problems.push(
                `${name} wrote to ${target} under ${newest}, and ${kept} kept`
              );
            }
          }
          if (problems.length > 0) {
            failures.push(`${label}: ${problems.join("; ")}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
    // Every step was held at, and some writer made a removed number again.
    for (const at of POINTS) {
      expect(heldAt.get(at) ?? 0).toBeGreaterThan(0);
    }
    expect(remade).toBeGreaterThan(0);
  }, 300_000);

  test("concurrent writers never interleave or lose a line in the two newest generations, across several rotations", async () => {
    const repository = usedRepository();
    writeFileSync(
      generationPath(repository.state, 1),
      filler(REFUSAL_LOG_ROTATE_BYTES - 20_000)
    );
    const script = join(repository.base, "writer.ts");
    // Each entry carries about 3.7 KiB of blocker kinds, so a few hundred
    // fill several generations.
    writeFileSync(
      script,
      `import { SimpleChangesError } from ${JSON.stringify(errorsModule)};
import { recordRefusal } from ${JSON.stringify(refusalLogModule)};
const [writer, count, repository] = process.argv.slice(2);
const blockers = Array.from({ length: 55 }, (_, index) => \`kind-\${index}-\${"x".repeat(52)}\`);
for (let index = 0; index < Number(count); index += 1) {
  const runId = \`run-w\${writer}-\${index}\`;
  let generation = 0;
  const outcome = recordRefusal(
    {
      command: "loop guard",
      refusal: new SimpleChangesError("x", 5, { blockers, guard: "outcome-missing" }),
      paths: [],
      repository,
      runId,
      version: "0.0.0",
    },
    { beforeWrite: (target) => { generation = target; } }
  );
  console.log(JSON.stringify({ generation, outcome, runId }));
}
`
    );
    const writers = 12;
    const perWriter = 40;
    const processes = Array.from({ length: writers }, (_, index) =>
      spawn(
        [
          process.execPath,
          script,
          String(index),
          String(perWriter),
          repository.root,
        ],
        { stderr: "pipe", stdout: "pipe" }
      )
    );
    const exits = await Promise.all(processes.map((child) => child.exited));
    expect(exits).toEqual(Array.from({ length: writers }, () => 0));
    const written = (
      await Promise.all(
        processes.map((child) => new Response(child.stdout).text())
      )
    )
      .join("")
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            generation: number;
            outcome: string;
            runId: string;
          }
      );
    expect(written).toHaveLength(writers * perWriter);
    const {
      entries: all,
      generations,
      skipped,
    } = readRefusalLog(join(repository.root, ".git"));
    expect(skipped).toBe(0);
    const newest = generations.at(-1) ?? 0;
    expect(generations).toEqual([newest - 1, newest]);
    expect(newest).toBeGreaterThanOrEqual(4);
    const kept = all.flatMap((entry) =>
      entry.runId === null ? [] : [entry.runId]
    );
    expect(new Set(kept).size).toBe(kept.length);
    const expected = written
      .filter(
        ({ generation, outcome }) =>
          outcome === "recorded" && generation >= newest - 1
      )
      .map(({ runId }) => runId)
      .sort();
    expect([...kept].sort()).toEqual(expected);
    expect(expected.length).toBeGreaterThan(100);
  }, 120_000);
});

describe("opt-out", () => {
  test('"refusalLog": "off" in the repository policy stops the log; absent or "on" keeps it', () => {
    const repository = usedRepository();
    const refuse = () =>
      cli(["loop", "finalize", "--repo", repository.root]).exitCode;
    writeFileSync(
      join(repository.root, ".simple-changes.json"),
      policyText({ refusalLog: "off" })
    );
    expect(refuse()).toBe(EXIT_CODES.usage);
    expect(logLines(repository.state)).toEqual([]);
    writeFileSync(
      join(repository.root, ".simple-changes.json"),
      policyText({ refusalLog: "on" })
    );
    expect(refuse()).toBe(EXIT_CODES.usage);
    expect(logLines(repository.state)).toHaveLength(1);
    writeFileSync(
      join(repository.root, ".simple-changes.json"),
      policyText({})
    );
    expect(refuse()).toBe(EXIT_CODES.usage);
    expect(logLines(repository.state)).toHaveLength(2);
    // A policy that cannot be read might hold the opt-out.
    writeFileSync(join(repository.root, ".simple-changes.json"), "{ not json");
    refuse();
    expect(logLines(repository.state)).toHaveLength(2);
  });

  test("an unreadable opt-out policy cannot append a log entry", () => {
    const repository = usedRepository();
    writeFileSync(
      join(repository.root, ".simple-changes.json"),
      policyText({ refusalLog: "off" })
    );
    const script = join(repository.base, "policy-inspection-fault.ts");
    writeFileSync(
      script,
      `import { mock } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
const [repository, code] = process.argv.slice(2);
const policyPath = join(repository, ".simple-changes.json");
const real = { ...fs };
mock.module("node:fs", () => ({
  ...real,
  lstatSync(path, ...args) {
    if (path === policyPath) {
      throw Object.assign(new Error("mock inspection failure"), { code });
    }
    return real.lstatSync(path, ...args);
  }
}));
const { recordRefusal, refusalLogSetting } = await import(${JSON.stringify(refusalLogModule)});
const setting = refusalLogSetting(repository);
const outcome = recordRefusal({
  command: "loop guard",
  paths: [],
  refusal: { blockers: [], exitCode: 5, guard: "state-lock-busy" },
  repository,
  runId: "run-policy-fault",
  version: "0.0.0",
});
console.log(JSON.stringify({ setting, outcome }));
`
    );
    for (const code of ["EIO", "EACCES"]) {
      const run = spawnSync([process.execPath, script, repository.root, code]);
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(decoder.decode(run.stdout))).toMatchObject({
        outcome: "disabled",
        setting: { enabled: false },
      });
      expect(logLines(repository.state)).toEqual([]);
    }
  });

  test("the policy schema accepts only on and off, setup keeps the saved value, and a run-only request cannot name it", () => {
    const policy = { ...DEFAULT_POLICY, refusalLog: "off" };
    expect(validateSchema("repo-policy", policy)).toMatchObject({
      refusalLog: "off",
    });
    expect(() =>
      validateSchema("repo-policy", { ...DEFAULT_POLICY, refusalLog: "maybe" })
    ).toThrow();
    const repository = createTestRepository();
    repositories.push(repository);
    const path = join(repository.root, ".simple-changes.json");
    writeFileSync(path, policyText({ refusalLog: "off" }));
    expect(withSavedUnaskedSettings(path, DEFAULT_POLICY).refusalLog).toBe(
      "off"
    );
    expect(() => parsePolicyRequest(JSON.stringify(policy))).toThrow(
      "refusalLog can only be saved repository policy"
    );
  });
});

describe("read-only commands", () => {
  test("preview, a dry run, the turn-end hook, and display-only commands refuse without writing the log", () => {
    const repository = usedRepository();
    for (const args of [
      ["preview", "--settle-ms", "never"],
      ["initialize", "--mode", "preview", "--unknown-option"],
      [
        "prune",
        "--dry-run",
        "--target",
        "refs/heads/missing",
        "--repo",
        repository.root,
      ],
      ["reviewer", "room", "--would-author", "no-slash"],
      ["loop", "turn-check", "--unknown-option"],
      // Options before the subcommand, and an option the parser refuses.
      ["loop", "--json", "turn-check", "--unknown-option"],
      ["loop", "--repo", repository.root, "status", "--unknown-option"],
      ["status", "--unknown-option"],
      ["report", "everything"],
      ["worktree", "equivalence"],
      ["branch", "audit"],
      ["validate-changelog-transaction"],
    ]) {
      const refused = cli(args, { cwd: repository.root });
      expect(refused.exitCode).not.toBe(0);
    }
    expect(readdirSync(repository.state)).toEqual([]);
  });

  test("a command that writes still logs with its options reordered, refused, or holding --dry-run as a value", () => {
    const repository = usedRepository();
    for (const args of [
      ["loop", "--json", "finalize", "--unknown-option"],
      ["loop", "--reason", "--dry-run", "end"],
      ["loop", "exec", "--agent-id", "a", "--", "git", "push", "--dry-run"],
      ["loop", "--mode", "turn-check", "start"],
    ]) {
      expect(cli(args, { cwd: repository.root }).exitCode).toBe(
        EXIT_CODES.usage
      );
    }
    expect(entries(repository.state).map((entry) => entry.command)).toEqual([
      "loop finalize",
      "loop end",
      "loop exec",
      "loop start",
    ]);
  });

  test("an empty argument before -- is no word, as the parser reads it, so a read-only command still logs nothing", () => {
    const repository = usedRepository();
    for (const args of [
      // Refused by the parser, and parsed and then refused by the command.
      ["loop", "", "status", "--unknown-option"],
      ["worktree", "", "equivalence"],
    ]) {
      expect(cli(args, { cwd: repository.root }).exitCode).not.toBe(0);
    }
    expect(readdirSync(repository.state)).toEqual([]);
    // A command that writes is still named past one, and after -- an empty
    // argument is a word, as the parser dispatches it.
    for (const args of [
      ["loop", "", "finalize", "--unknown-option"],
      ["loop", "--", "", "status"],
    ]) {
      expect(cli(args, { cwd: repository.root }).exitCode).toBe(
        EXIT_CODES.usage
      );
    }
    expect(entries(repository.state).map((entry) => entry.command)).toEqual([
      "loop finalize",
      "loop unknown",
    ]);
  });

  test("an unregistered command or subcommand word is recorded as unknown, never as typed", () => {
    const repository = usedRepository();
    const word = "abcdefghijklmnopqrstuvwx";
    expect(cli(["loop", word], { cwd: repository.root }).exitCode).toBe(
      EXIT_CODES.usage
    );
    expect(cli([word], { cwd: repository.root }).exitCode).toBe(
      EXIT_CODES.usage
    );
    expect(cli(["loop"], { cwd: repository.root }).exitCode).toBe(
      EXIT_CODES.usage
    );
    expect(entries(repository.state).map((entry) => entry.command)).toEqual([
      "loop unknown",
      "unknown",
      "loop",
    ]);
    expect(logLines(repository.state).join("\n")).not.toContain(word);
  });
});

describe("command classification", () => {
  test("setup recovery inspection never logs, only an explicit write can", () => {
    const command = "setup-recovery";
    expect(refusalCommandLine(command, parseCommandLine([]).options)).toEqual({
      logged: false,
      name: command,
    });
    expect(
      refusalCommandLine(
        command,
        parseCommandLine(["--attempt-id", "test", "--confirm"]).options
      )
    ).toEqual({ logged: true, name: command });
  });
  const helpCommands = (): Set<string> => {
    const help = cli(["help"]).stdout;
    const names = new Set<string>();
    for (const [, words = ""] of help.matchAll(HELP_USAGE_PATTERN)) {
      const parts = words.split(" ");
      // The longest registered prefix of the usage line's words.
      const name = [3, 2, 1]
        .map((length) => parts.slice(0, length).join(" "))
        .find((candidate) => candidate in REFUSAL_COMMANDS);
      names.add(name ?? words);
    }
    return names;
  };

  test("every command help lists, and every command the CLI dispatches, is classified", () => {
    const listed = helpCommands();
    const registered = Object.keys(REFUSAL_COMMANDS);
    const unclassified = [...listed].filter(
      (name) => !registered.includes(name)
    );
    expect(unclassified).toEqual([]);
    const source = readFileSync(cliPath, "utf8");
    const dispatch = source.slice(
      source.indexOf("const dispatchCommand = async"),
      source.indexOf("const executeCommand = async")
    );
    const dispatched = [...dispatch.matchAll(DISPATCH_CASE_PATTERN)].map(
      ([, name]) => name ?? ""
    );
    const topLevel = new Set(registered.map((name) => name.split(" ")[0]));
    expect(dispatched.filter((name) => !topLevel.has(name))).toEqual([]);
    expect(
      [...topLevel].filter((name) => !dispatched.includes(name ?? ""))
    ).toEqual([]);
    // Help omits only the aliases of help and version.
    expect(registered.filter((name) => !listed.has(name)).sort()).toEqual([
      "--help",
      "--version",
      "-h",
      "-v",
      "version",
    ]);
  });

  test("the reference names every command that never logs and every guard check that does", () => {
    const reference = readFileSync(referencePath, "utf8");
    const section = reference.slice(
      reference.indexOf("## Refusal log"),
      reference.indexOf("### Guard IDs")
    );
    const listItem = (label: string): Set<string> => {
      const start = section.indexOf(`- **${label}:**`);
      const item = section.slice(start, section.indexOf("\n- **", start + 1));
      return new Set(
        [...item.matchAll(CODE_SPAN_PATTERN)].map(([, name]) =>
          (name ?? "").replace(WHITESPACE_PATTERN, " ")
        )
      );
    };
    const of = (kind: string) =>
      Object.entries(REFUSAL_COMMANDS)
        .filter(([, value]) => value === kind)
        .map(([name]) => name)
        .sort();
    const never = listItem("Never logged");
    expect(of("read-only").filter((name) => !never.has(name))).toEqual([]);
    const checks = listItem("Guard checks");
    expect([...checks].sort()).toEqual(of("guard-check"));
  });

  // Remote reconciliation adds options, not commands: `loop finalize` and
  // `loop reconcile-remote-branches` keep their classification, and a value
  // that reads like a subcommand stays its option's value.
  test("finalize's and reconcile's remote options never change which command is logged", () => {
    expect(
      refusalCommandLine(
        "loop",
        parseCommandLine([
          "--final-remote-pages",
          "end",
          "finalize",
          "--decisions",
          "reconcile-remote-branches",
          "--no-remote-fetch",
        ]).options
      )
    ).toEqual({ logged: true, name: "loop finalize" });
    expect(
      refusalCommandLine(
        "loop",
        parseCommandLine([
          "--fetch",
          "reconcile-remote-branches",
          "--decisions",
          "finalize",
        ]).options
      )
    ).toEqual({ logged: true, name: "loop reconcile-remote-branches" });
  });

  test("the log names the command from the parser's own options, for a line it accepts or refuses", () => {
    const parsed = parseCommandLine([
      "--reason",
      "--dry-run",
      "end",
      "--run-id",
      "run-a",
      "--",
      "--dry-run",
    ]);
    expect(parsed.refusal).toBeNull();
    expect(parsed.options).toMatchObject({
      dryRun: false,
      positional: ["end", "--dry-run"],
      runId: "run-a",
    });
    expect(
      refusalCommandLine(
        "loop",
        parseCommandLine(["--json", "turn-check"]).options
      )
    ).toEqual({ logged: false, name: "loop turn-check" });
    expect(
      refusalCommandLine("report", parseCommandLine(["anything"]).options)
    ).toEqual({ logged: false, name: "report unknown" });
    expect(
      refusalCommandLine("prune", parseCommandLine(["--dry-run"]).options)
    ).toEqual({ logged: false, name: "prune" });
    // An empty argument is no word before --, and a word after it.
    const refused = parseCommandLine(["", "status", "--unknown-option"]);
    expect(refused.refusal?.message).toBe(
      "Unknown option: --unknown-option. Run 'simple-changes help' for usage."
    );
    expect(refused.options.positional).toEqual(["status"]);
    expect(parseCommandLine(["--", "", "status"]).options.positional).toEqual([
      "",
      "status",
    ]);
  });

  // One piece of a generated command line, and how the parser reads it.
  interface Piece {
    args: string[];
    dryRun?: true;
    end?: true;
    mode?: string;
    refusal?: string;
    words?: string[];
  }

  const PIECES: Piece[] = [
    ...[
      "finalize",
      "status",
      "turn-check",
      "equivalence",
      "room",
      "emergency",
      "record",
      "refusals",
      "coverage",
      "claim",
      "elsewhere",
      "-v",
      "-x",
    ].map((word) => ({ args: [word], words: [word] })),
    { args: [""] },
    { args: ["--json"] },
    { args: ["--help"] },
    { args: ["-h"] },
    { args: ["--dry-run"], dryRun: true },
    { args: ["--run-id", "run-a"] },
    { args: ["--reason", "--dry-run"] },
    { args: ["--agent-id", "--"] },
    { args: ["--agent-id", "status"] },
    { args: ["--mode", "preview"], mode: "preview" },
    { args: ["--mode", "ship"], mode: "ship" },
    {
      args: ["--mode", "bogus"],
      refusal:
        "--mode must be one of handoff, preview, sync, queue, sweep, integrate, ship, reconcile, resume, pause",
    },
    { args: ["--reason", ""], refusal: "--reason requires a value" },
    {
      args: ["--unknown-option"],
      refusal:
        "Unknown option: --unknown-option. Run 'simple-changes help' for usage.",
    },
    { args: ["--"], end: true },
  ];
  // Only last: an option whose value is missing.
  const LAST_PIECE: Piece = {
    args: ["--run-id"],
    refusal: "--run-id requires a value",
  };
  const COMMANDS = [
    "author",
    "branch",
    "hold",
    "initialize",
    "loop",
    "preview",
    "prune",
    "report",
    "status",
    "worktree",
  ];

  // A fixed sequence of pseudo-random numbers in [0, 1) (MINSTD).
  const randomFrom = (seed: number) => {
    let state = seed;
    return (): number => {
      state = (state * 48_271) % 2_147_483_647;
      return state / 2_147_483_647;
    };
  };

  // How the parser reads `pieces`, worked out piece by piece: their words,
  // and those of every argument after `--`; the first refusal before it; a
  // --dry-run or valid --mode anywhere before it, as options the log reads
  // are read even after a refusal.
  const expectedReading = (pieces: readonly Piece[]) => {
    const reading = {
      dryRun: false,
      mode: undefined as string | undefined,
      positional: [] as string[],
      refusal: null as string | null,
    };
    let ended = false;
    for (const piece of pieces) {
      if (ended) {
        reading.positional.push(...piece.args);
        continue;
      }
      ended = piece.end === true;
      reading.positional.push(...(piece.words ?? []));
      reading.dryRun ||= piece.dryRun === true;
      reading.mode = piece.mode ?? reading.mode;
      reading.refusal ??= piece.refusal ?? null;
    }
    return reading;
  };

  test("for thousands of generated command lines, the logged name and decision are those of the parser's reading, accepted or refused", () => {
    const random = randomFrom(23);
    const pick = <T>(items: readonly T[]): T =>
      items[Math.floor(random() * items.length)] as T;
    const mismatches: string[] = [];
    const refusedLines: Array<{ args: string[]; command: string }> = [];
    let logged = 0;
    for (let index = 0; index < 5000; index += 1) {
      const command = pick(COMMANDS);
      const pieces = Array.from({ length: Math.floor(random() * 7) }, () =>
        pick(PIECES)
      );
      if (random() < 0.1) {
        pieces.push(LAST_PIECE);
      }
      const args = pieces.flatMap((piece) => piece.args);
      const expected = expectedReading(pieces);
      const parsed = parseCommandLine(args);
      const line = refusalCommandLine(command, parsed.options);
      const actual = {
        dryRun: parsed.options.dryRun,
        mode: parsed.options.mode,
        positional: parsed.options.positional,
        refusal: parsed.refusal?.message ?? null,
      };
      if (
        JSON.stringify(actual) !== JSON.stringify(expected) ||
        JSON.stringify(line) !==
          JSON.stringify(refusalCommandLine(command, expected))
      ) {
        mismatches.push(
          `${JSON.stringify([command, ...args])}: ${JSON.stringify(actual)}`
        );
      }
      logged += line.logged ? 1 : 0;
      if (expected.refusal !== null && refusedLines.length < 40) {
        refusedLines.push({ args, command });
      }
    }
    expect(mismatches).toEqual([]);
    expect(logged).toBeGreaterThan(500);
    expect(logged).toBeLessThan(4500);

    // Through the CLI, each refused line logs exactly when the parser's
    // reading says so, under the name it gives.
    const repository = usedRepository();
    for (const { args, command } of refusedLines) {
      const line = refusalCommandLine(command, parseCommandLine(args).options);
      const before = logLines(repository.state).length;
      const refused = cli([command, ...args], { cwd: repository.root });
      expect(refused.exitCode).toBe(EXIT_CODES.usage);
      const after = entries(repository.state);
      expect([command, ...args, after.length - before]).toEqual([
        command,
        ...args,
        line.logged ? 1 : 0,
      ]);
      if (line.logged) {
        expect(after.at(-1)).toMatchObject({
          command: line.name,
          guard: USAGE_GUARD,
        });
      }
    }
  }, 120_000);
});

describe("logging never changes the refusal", () => {
  const refusal = (root: string) =>
    cli(["loop", "finalize", "--agent-id", "a", "--json", "--repo", root]);

  test("an unwritable, hard-linked, or replaced log leaves the output and exit code as they were", () => {
    const control = usedRepository();
    const expected = refusal(control.root);
    expect(expected.exitCode).toBe(EXIT_CODES.usage);
    expect(logLines(control.state)).toHaveLength(1);

    // Windows chmod controls the read-only file attribute, not directory ACLs.
    const unwritable = usedRepository();
    if (process.platform === "win32") {
      const name = refusalLogGeneration(1);
      const log = join(unwritable.state, name);
      writeFileSync(log, "original\n", { flag: "wx" });
      chmodSync(log, 0o400);
      try {
        expect(() => appendFileSync(log, "probe")).toThrow();
        expect(refusal(unwritable.root)).toEqual(expected);
        expect(readFileSync(log, "utf8")).toBe("original\n");
        expect(readdirSync(unwritable.state)).toEqual([name]);
      } finally {
        chmodSync(log, 0o600);
      }
    } else {
      chmodSync(unwritable.state, 0o500);
      try {
        expect(refusal(unwritable.root)).toEqual(expected);
      } finally {
        chmodSync(unwritable.state, 0o700);
      }
      expect(readdirSync(unwritable.state)).toEqual([]);
    }
    const linkedState = usedRepository();
    const elsewhere = join(linkedState.base, "elsewhere");
    mkdirSync(elsewhere);
    rmdirSync(linkedState.state);
    symlinkSync(
      elsewhere,
      linkedState.state,
      process.platform === "win32" ? "junction" : "dir"
    );
    expect(refusal(linkedState.root)).toEqual(expected);
    expect(readdirSync(elsewhere)).toEqual([]);

    const hardLinked = usedRepository();
    const other = join(hardLinked.base, "other.txt");
    writeFileSync(other, "");
    linkSync(other, join(hardLinked.state, refusalLogGeneration(1)));
    expect(refusal(hardLinked.root)).toEqual(expected);
    expect(readFileSync(other, "utf8")).toBe("");

    const directoryLog = usedRepository();
    mkdirSync(join(directoryLog.state, refusalLogGeneration(1)));
    expect(refusal(directoryLog.root)).toEqual(expected);
  });

  test("a symbolic link to another log cannot change the refusal or its target", () => {
    const expected = refusal(usedRepository().root);
    expect(expected.exitCode).toBe(EXIT_CODES.usage);
    const linkedLog = usedRepository();
    const target = join(linkedLog.base, "target.txt");
    writeFileSync(target, "");
    symlinkSync(target, join(linkedLog.state, refusalLogGeneration(1)));
    expect(refusal(linkedLog.root)).toEqual(expected);
    expect(readFileSync(target, "utf8")).toBe("");
  });
});

describe("report refusals", () => {
  test("counts by guard, blocker, and command, skips malformed lines, and writes nothing", () => {
    const repository = usedRepository();
    const add = (
      command: string,
      refusal: SimpleChangesError,
      at: string
    ): void => {
      recordRefusal({
        command,
        now: new Date(at),
        paths: [],
        refusal,
        repository: repository.root,
        runId: null,
        version: "0.0.0",
      });
    };
    add("loop guard", named("state-lock-busy"), "2026-10-01T00:00:00.000Z");
    add("loop exec", named("state-lock-busy"), "2026-10-03T00:00:00.000Z");
    add(
      "loop end",
      new SimpleChangesError("blocked", EXIT_CODES.unsafe, {
        blockers: ["outcome-missing", "primary-dirty"],
        guard: "outcome-missing",
      }),
      "2026-10-02T00:00:00.000Z"
    );
    add(
      "proposal record-decision",
      named("decider-is-author"),
      "2026-10-04T00:00:00.000Z"
    );
    const path = join(repository.state, refusalLogGeneration(1));
    writeFileSync(
      path,
      `${readFileSync(path, "utf8")}{"cut":\nnot json\n{"schemaVersion":2}\n`
    );
    const before = readdirSync(repository.state).sort();
    const beforeText = readFileSync(path, "utf8");

    const json = cli([
      "report",
      "refusals",
      "--json",
      "--repo",
      repository.root,
    ]);
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe("");
    const report = JSON.parse(json.stdout) as Record<string, unknown>;
    expect(report).toMatchObject({
      blockers: [
        {
          count: 1,
          kind: "outcome-missing",
          lastAt: "2026-10-02T00:00:00.000Z",
        },
        { count: 1, kind: "primary-dirty" },
      ],
      enabled: true,
      entries: 4,
      firstAt: "2026-10-01T00:00:00.000Z",
      generations: [1],
      guards: [
        {
          count: 2,
          guard: "state-lock-busy",
          lastAt: "2026-10-03T00:00:00.000Z",
        },
        { count: 1, guard: "decider-is-author" },
        { count: 1, guard: "outcome-missing" },
      ],
      lastAt: "2026-10-04T00:00:00.000Z",
      log: join(
        repository.root,
        ".git",
        "simple-changes",
        REFUSAL_LOG_GENERATIONS
      ),
      skipped: 3,
    });

    const text = cli(["report", "refusals", "--repo", repository.root]);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("Logging: on (no repository policy)");
    expect(text.stdout).toContain(
      "Entries: 4, 2026-10-01T00:00:00.000Z to 2026-10-04T00:00:00.000Z"
    );
    expect(text.stdout).toContain("Skipped lines: 3");
    expect(text.stdout).toContain(
      "\nBy guard:\n       2  state-lock-busy  (last 2026-10-03T00:00:00.000Z)\n       1  decider-is-author"
    );
    expect(text.stdout).toContain(
      "Finalization blockers:\n       1  outcome-missing"
    );
    expect(text.stdout).toContain("By command:\n");
    expect(readdirSync(repository.state).sort()).toEqual(before);
    expect(readFileSync(path, "utf8")).toBe(beforeText);
  });

  const loggedRepository = () => {
    const repository = usedRepository();
    recordRefusal({
      command: "loop guard",
      paths: [],
      refusal: named("state-lock-busy"),
      repository: repository.root,
      runId: null,
      version: "0.0.0",
    });
    return repository;
  };
  const expectOnlyFirst = (repository: ReturnType<typeof loggedRepository>) => {
    const { entries: read, generations } = readRefusalLog(
      join(repository.root, ".git")
    );
    expect(generations).toEqual([1]);
    expect(read.map(({ guard }) => guard)).toEqual(["state-lock-busy"]);
  };

  test("an unknown generation file ID never authorizes reading bytes", () => {
    const repository = loggedRepository();
    const path = join(repository.state, refusalLogGeneration(1));
    const directory = fs.lstatSync(repository.state);
    const unknown = fs.lstatSync(path, { bigint: true });
    unknown.ino = 0n;
    const inspected = spyOn(fs, "lstatSync");
    const opened = spyOn(fs, "fstatSync");
    const read = spyOn(fs, "readSync");
    try {
      inspected.mockReturnValueOnce(directory).mockReturnValue(unknown);
      opened.mockReturnValue(unknown);
      const result = readRefusalLog(join(repository.root, ".git"));
      expect(inspected).toHaveBeenCalledWith(path, { bigint: true });
      expect(read).not.toHaveBeenCalled();
      expect(result.generations).toEqual([]);
      expect(result.entries).toEqual([]);
    } finally {
      inspected.mockRestore();
      opened.mockRestore();
      read.mockRestore();
    }
  });

  test("never reads a different file opened after the generation was inspected", () => {
    const repository = loggedRepository();
    const first = join(repository.state, refusalLogGeneration(1));
    const other = join(repository.base, "other.jsonl");
    writeFileSync(other, readFileSync(first));
    const realOpen = openSync;
    const open = spyOn(fs, "openSync");
    const read = spyOn(fs, "readSync");
    let replaced = false;
    try {
      open.mockImplementation((path, flags, mode) => {
        if (path === first) {
          replaced = true;
          return realOpen(other, flags, mode);
        }
        return realOpen(path, flags, mode);
      });
      const result = readRefusalLog(join(repository.root, ".git"));
      expect(replaced).toBe(true);
      expect(read).not.toHaveBeenCalled();
      expect(result.generations).toEqual([]);
      expect(result.entries).toEqual([]);
    } finally {
      open.mockRestore();
      read.mockRestore();
    }
  });

  test("skips a file symlink generation without reading it", () => {
    const repository = loggedRepository();
    const first = join(repository.state, refusalLogGeneration(1));
    const target = join(repository.base, "target.jsonl");
    writeFileSync(target, readFileSync(first, "utf8"));
    symlinkSync(target, join(repository.state, refusalLogGeneration(2)));
    expectOnlyFirst(repository);
  });

  test("skips nonregular generations without waiting on them", () => {
    const repository = loggedRepository();
    mkdirSync(join(repository.state, refusalLogGeneration(3)));
    // Windows named pipes live outside the filesystem. Use a real
    // directory junction as the fourth nonregular entry there.
    if (process.platform === "win32") {
      const directory = join(repository.base, "generation-target");
      mkdirSync(directory);
      symlinkSync(
        directory,
        join(repository.state, refusalLogGeneration(4)),
        "junction"
      );
    } else {
      expect(
        spawnSync(["mkfifo", join(repository.state, refusalLogGeneration(4))])
          .exitCode
      ).toBe(0);
    }
    expectOnlyFirst(repository);
  });

  test("a repository without a log reports nothing and still writes nothing", () => {
    const repository = createTestRepository();
    repositories.push(repository);
    writeFileSync(
      join(repository.root, ".simple-changes.json"),
      policyText({ refusalLog: "off" })
    );
    const report = cli([
      "report",
      "refusals",
      "--json",
      "--repo",
      repository.root,
    ]);
    expect(report.exitCode).toBe(0);
    expect(JSON.parse(report.stdout)).toMatchObject({
      enabled: false,
      entries: 0,
      guards: [],
      reason: 'refusalLog is "off" in .simple-changes.json',
    });
    expect(existsSync(join(repository.root, ".git", "simple-changes"))).toBe(
      false
    );
    const usage = cli(["report", "--repo", repository.root]);
    expect(usage.exitCode).toBe(EXIT_CODES.usage);
    expect(usage.stderr).toBe(
      "simple-changes: report requires refusals or friction\n"
    );
  });
});
