import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sleepSync, spawn, spawnSync } from "bun";
import { EXIT_CODES } from "../../../skills/simple-changes/scripts/lib/errors.ts";
import {
  prepareAgentWorktree,
  withLoopStateLock,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { checkWindowsWorkDirectory } from "../../../skills/simple-changes/scripts/lib/windows-workdir-guard.ts";
import {
  bindRunWorkDirectory,
  createWorkDirectory,
  locateWorkDirectoryRepository,
  PRESERVATION_COPY,
  removeFinishedRunWorkDirectories,
  removeRunWorkDirectories,
  removeWorkDirectory,
  repositoryWorkDirectory,
  runWorkDirectoryBinding,
  sameSession,
  WORK_ROOT_ENVIRONMENT,
  workDirectoryContaining,
} from "../../../skills/simple-changes/scripts/lib/work-directory.ts";
import { createTestRepository, git, type TestRepository } from "./helpers.ts";

const decoder = new TextDecoder();
const cliPath = fileURLToPath(
  new URL(
    "../../../skills/simple-changes/scripts/simple-changes.ts",
    import.meta.url
  )
);

let repositories: TestRepository[] = [];
let scratch: string[] = [];

afterEach(() => {
  for (const fixture of repositories) {
    fixture.cleanup();
  }
  for (const directory of scratch) {
    chmodSync(directory, 0o700);
    rmSync(directory, { force: true, recursive: true });
  }
  repositories = [];
  scratch = [];
});

const workRoot = (): {
  base: string;
  environment: NodeJS.ProcessEnv;
  root: string;
} => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "work-directory-")));
  scratch.push(base);
  const root = join(base, "root");
  return { base, environment: { [WORK_ROOT_ENVIRONMENT]: root }, root };
};

const repository = () => {
  const fixture = createTestRepository();
  repositories.push(fixture);
  return { fixture, location: locateWorkDirectoryRepository(fixture.root) };
};

const mode = (path: string): number => statSync(path).mode % 0o1000;

const byPath = (left: string, right: string): number =>
  left.localeCompare(right);

// These suites exercise POSIX mode bits, binding transfer and cleanup.
// Windows has a separate preservation contract and retains its fixtures.
const posix = describe.skipIf(process.platform === "win32");

test.skipIf(process.platform === "win32")(
  "POSIX cleanup leaves native records untouched",
  () => {
    const { location } = repository();
    const root = join(
      location.commonGitDirectory,
      "simple-changes",
      "windows-work-directories",
      "run-old"
    );
    mkdirSync(root, { recursive: true });
    const { environment } = workRoot();
    const agent = bindRunWorkDirectory(
      location,
      "run-old",
      "agent",
      "codex:fixture",
      null,
      environment
    );
    const files = ["example.json", "example.json.123.tmp"];
    for (const file of files) {
      writeFileSync(join(root, file), "preserve");
    }
    expect(
      removeFinishedRunWorkDirectories(location, "run-current").removed
    ).toEqual([agent]);
    for (const file of files) {
      expect(readFileSync(join(root, file), "utf8")).toBe("preserve");
    }
  }
);

test.skipIf(process.platform !== "win32")(
  "native Windows preserves scratch, private bindings and receipts",
  () => {
    const base = join(
      homedir(),
      `sc-preservation-${crypto.randomUUID()}-fixture`
    );
    checkWindowsWorkDirectory("create", base);
    const repo = join(base, "repo");
    checkWindowsWorkDirectory("create", repo);
    git(repo, ["init", "-b", "main"]);
    const location = locateWorkDirectoryRepository(repo);
    const environment = { [WORK_ROOT_ENVIRONMENT]: join(base, "scratch") };
    const runId = "run-native";
    const opening = createWorkDirectory(location, "opening", environment);
    const receipt = join(opening, "receipt");
    writeFileSync(receipt, "preserve");
    expect(workDirectoryContaining(location, receipt)).toBeNull();
    const bind = (session: string | null) =>
      bindRunWorkDirectory(
        location,
        runId,
        "fixture",
        session,
        opening,
        environment
      );
    const first = bind(null);
    const second = bind(null);
    expect(first).not.toBe(second);
    expect(runWorkDirectoryBinding(location, runId, "fixture")).toBeNull();
    const bound = bind("codex:owner");
    expect([first, second, opening]).not.toContain(bound);
    expect(bind("codex:owner")).toBe(bound);
    expect(() => bind("codex:other")).toThrow("another known session");
    const state = join(location.commonGitDirectory, "simple-changes");
    const records = join(state, "windows-work-directories", runId);
    const names = readdirSync(records);
    expect(names.some((name) => name.endsWith(".tmp"))).toBe(true);
    const saved = names.map((name) =>
      readFileSync(join(records, name), "utf8")
    );
    expect(removeRunWorkDirectories(location, runId).removed).toEqual([]);
    expect(
      removeFinishedRunWorkDirectories(location, "run-new").removed
    ).toEqual([]);
    expect(() => removeWorkDirectory(location, bound, null)).toThrow(
      "cleanup is disabled"
    );
    expect(
      names.map((name) => readFileSync(join(records, name), "utf8"))
    ).toEqual(saved);
    expect(readFileSync(receipt, "utf8")).toBe("preserve");
    const legacy = join(state, "work-directories", runId);
    mkdirSync(legacy, { recursive: true });
    const old = join(
      legacy,
      names.find((name) => name.endsWith(".json")) ?? "missing"
    );
    writeFileSync(old, "unknown");
    expect(() => bind("codex:owner")).toThrow("Legacy Windows binding");
    expect(readFileSync(old, "utf8")).toBe("unknown");
    for (const path of [first, second, opening, bound]) {
      expect(existsSync(path)).toBe(true);
    }
  },
  60_000
);

posix("agent work directories", () => {
  test("creates a new private directory on every request", () => {
    const { environment, root } = workRoot();
    const { location } = repository();

    const first = createWorkDirectory(location, "claude/opus 5.5", environment);
    const second = createWorkDirectory(
      location,
      "claude/opus 5.5",
      environment
    );
    expect(first).not.toBe(second);
    expect(dirname(first)).toBe(dirname(second));
    expect(dirname(dirname(first))).toBe(root);
    expect(basename(first).startsWith("claude-opus-5-5-")).toBe(true);
    for (const path of [root, dirname(first), first]) {
      expect(mode(path)).toBe(0o700);
    }
  });

  test("names one directory per repository, shared by its worktrees", () => {
    const { environment } = workRoot();
    const { fixture, location } = repository();
    const { location: other } = repository();
    const worktree = join(fixture.base, "linked");
    git(fixture.root, ["worktree", "add", "-q", "-b", "linked", worktree]);

    const here = repositoryWorkDirectory(location, environment);
    expect(
      repositoryWorkDirectory(
        locateWorkDirectoryRepository(worktree),
        environment
      )
    ).toBe(here);
    expect(repositoryWorkDirectory(other, environment)).not.toBe(here);
  });

  test("refuses a root inside the checkout or the Git common directory", () => {
    const { fixture, location } = repository();
    for (const root of [
      join(fixture.root, "nested", "scratch"),
      join(location.commonGitDirectory, "scratch"),
    ]) {
      expect(() =>
        repositoryWorkDirectory(location, { [WORK_ROOT_ENVIRONMENT]: root })
      ).toThrow("Refusing a work directory inside");
      expect(existsSync(root)).toBe(false);
    }
    expect(existsSync(join(fixture.root, "nested"))).toBe(false);
    expect(() =>
      repositoryWorkDirectory(location, {
        [WORK_ROOT_ENVIRONMENT]: "relative/root",
      })
    ).toThrow("must be an absolute path");
  });

  test("refuses a shared, redirected, or replaceable root", () => {
    const { base, environment, root } = workRoot();
    const { location } = repository();
    mkdirSync(root, { mode: 0o700 });
    chmodSync(root, 0o777);
    expect(() => repositoryWorkDirectory(location, environment)).toThrow(
      "writable by others"
    );

    rmSync(root, { force: true, recursive: true });
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, root);
    expect(() => repositoryWorkDirectory(location, environment)).toThrow(
      "is a symlink"
    );
    rmSync(root, { force: true });

    // Another user could rename an ancestor that anyone may write without
    // the sticky bit, and redirect later checks and removals.
    chmodSync(base, 0o777);
    expect(() => repositoryWorkDirectory(location, environment)).toThrow(
      "which another user could replace"
    );
    expect(existsSync(root)).toBe(false);
  });

  test("binds the opening inventory's directory and reuses one binding", () => {
    const { environment } = workRoot();
    const { fixture, location } = repository();
    const opening = createWorkDirectory(location, "controller", environment);
    writeFileSync(join(opening, "opening.json"), "{}\n");

    expect(
      workDirectoryContaining(location, join(opening, "opening.json"))
    ).toBe(opening);
    expect(
      workDirectoryContaining(location, join(fixture.root, "README.md"))
    ).toBe(null);
    expect(
      bindRunWorkDirectory(
        location,
        "run-a",
        "controller",
        null,
        opening,
        environment
      )
    ).toBe(opening);
    expect(
      bindRunWorkDirectory(
        location,
        "run-a",
        "controller",
        null,
        null,
        environment
      )
    ).toBe(opening);
    expect(runWorkDirectoryBinding(location, "run-a", "controller")?.path).toBe(
      opening
    );

    const author = bindRunWorkDirectory(
      location,
      "run-a",
      "author",
      null,
      null,
      environment
    );
    expect(author).not.toBe(opening);
    expect(runWorkDirectoryBinding(location, "run-a", "author")?.path).toBe(
      author
    );
  });

  test("a clean close removes exactly the run's directories", () => {
    const { environment } = workRoot();
    const { location } = repository();
    const controller = bindRunWorkDirectory(
      location,
      "run-a",
      "controller",
      null,
      null,
      environment
    );
    const author = bindRunWorkDirectory(
      location,
      "run-a",
      "author",
      null,
      null,
      environment
    );
    // The same agent ID in another run, or unbound in another session, keeps
    // its own directory.
    const nextRun = bindRunWorkDirectory(
      location,
      "run-b",
      "controller",
      null,
      null,
      environment
    );
    const unbound = createWorkDirectory(location, "controller", environment);

    expect(removeRunWorkDirectories(location, "run-a")).toEqual({
      kept: [],
      removed: [controller, author].sort((left, right) =>
        left.localeCompare(right)
      ),
    });
    for (const path of [controller, author]) {
      expect(existsSync(path)).toBe(false);
    }
    for (const path of [nextRun, unbound]) {
      expect(existsSync(path)).toBe(true);
    }
    expect(removeRunWorkDirectories(location, "run-a")).toEqual({
      kept: [],
      removed: [],
    });
  });

  test("never removes a tampered binding's path", () => {
    const { base, environment } = workRoot();
    const { location } = repository();
    bindRunWorkDirectory(
      location,
      "run-a",
      "controller",
      null,
      null,
      environment
    );
    const outside = join(base, "precious");
    mkdirSync(outside, { mode: 0o700 });
    const bindings = join(
      location.commonGitDirectory,
      "simple-changes",
      "work-directories",
      "run-a"
    );
    writeFileSync(
      join(bindings, "tampered.json"),
      `${JSON.stringify({ agentId: "x", path: outside, schemaVersion: 1 })}\n`
    );

    const removal = removeRunWorkDirectories(location, "run-a");
    expect(removal.removed).toHaveLength(1);
    expect(removal.kept).toEqual([
      {
        path: outside,
        reason: expect.stringContaining("Not a work directory"),
      },
    ]);
    expect(existsSync(outside)).toBe(true);
  });

  test("moves a finished run's directory to the run that reuses it", () => {
    const { environment } = workRoot();
    const { location } = repository();
    const reused = bindRunWorkDirectory(
      location,
      "run-old",
      "controller",
      null,
      null,
      environment
    );
    const abandoned = bindRunWorkDirectory(
      location,
      "run-old",
      "author",
      null,
      null,
      environment
    );
    expect(
      bindRunWorkDirectory(
        location,
        "run-new",
        "controller",
        null,
        reused,
        environment
      )
    ).toBe(reused);

    expect(removeFinishedRunWorkDirectories(location, "run-new")).toEqual({
      kept: [],
      removed: [abandoned],
    });
    expect(existsSync(reused)).toBe(true);
    expect(
      runWorkDirectoryBinding(location, "run-new", "controller")?.path
    ).toBe(reused);
  });

  test("removes one directory on request unless the live run holds it", () => {
    const { environment } = workRoot();
    const { fixture, location } = repository();
    const live = bindRunWorkDirectory(
      location,
      "run-a",
      "controller",
      null,
      null,
      environment
    );
    const loose = createWorkDirectory(location, "controller", environment);

    expect(() => removeWorkDirectory(location, live, "run-a")).toThrow(
      "belongs to active run run-a"
    );
    expect(removeWorkDirectory(location, loose, "run-a")).toBe(loose);
    expect(existsSync(loose)).toBe(false);
    expect(() => removeWorkDirectory(location, fixture.root, null)).toThrow(
      "Not a work directory"
    );
    expect(existsSync(fixture.root)).toBe(true);
  });
});

posix("work directory identity and paths", () => {
  test("a binding follows its agent to a new session", () => {
    const { environment } = workRoot();
    const { location } = repository();
    const path = bindRunWorkDirectory(
      location,
      "run-a",
      "controller",
      "claude-code:first",
      null,
      environment
    );
    expect(runWorkDirectoryBinding(location, "run-a", "controller")).toEqual({
      path,
      session: "claude-code:first",
    });
    // A resume or takeover proves the new session holds the run.
    expect(
      bindRunWorkDirectory(
        location,
        "run-a",
        "controller",
        "codex:second",
        null,
        environment
      )
    ).toBe(path);
    expect(runWorkDirectoryBinding(location, "run-a", "controller")).toEqual({
      path,
      session: "codex:second",
    });
    expect(sameSession("codex:second", "codex:second")).toBe(true);
    expect(sameSession("codex:second", null)).toBe(true);
    expect(sameSession("codex:second", "claude-code:first")).toBe(false);
  });

  test("never removes a binding that leaves the repository directory", () => {
    const { environment, root } = workRoot();
    const { location } = repository();
    const own = bindRunWorkDirectory(
      location,
      "run-a",
      "controller",
      null,
      null,
      environment
    );
    const repositoryDirectory = dirname(own);
    const other = createWorkDirectory(location, "other", environment);
    const bindings = join(
      location.commonGitDirectory,
      "simple-changes",
      "work-directories",
      "run-a"
    );
    for (const [name, path] of [
      ["dots", `${repositoryDirectory}/..`],
      ["trailing", `${other}/`],
      ["inner", `${repositoryDirectory}/../${basename(repositoryDirectory)}`],
    ] as const) {
      writeFileSync(
        join(bindings, `${name}.json`),
        `${JSON.stringify({ agentId: name, path, schemaVersion: 1 })}\n`
      );
    }

    const removal = removeRunWorkDirectories(location, "run-a");
    expect(removal.removed).toEqual([own]);
    expect(removal.kept.map((entry) => entry.path).sort(byPath)).toEqual(
      [
        `${repositoryDirectory}/..`,
        `${other}/`,
        `${repositoryDirectory}/../${basename(repositoryDirectory)}`,
      ].sort(byPath)
    );
    for (const path of [root, repositoryDirectory, other]) {
      expect(existsSync(path)).toBe(true);
    }
  });

  test("refuses a dot-only or malformed run ID before touching any binding", () => {
    const { environment } = workRoot();
    const { location } = repository();
    const own = bindRunWorkDirectory(
      location,
      "run-a",
      "controller",
      null,
      null,
      environment
    );
    const state = join(location.commonGitDirectory, "simple-changes");
    const sentinel = join(state, "sentinel.json");
    writeFileSync(sentinel, "{}\n");

    // `..` would name the state directory itself and `.` every run's
    // bindings, so a close bound to either would remove far more than one
    // run's files.
    for (const runId of [".", "..", "...", "run.a", "run_a", "RUN-A", ""]) {
      expect(() =>
        bindRunWorkDirectory(
          location,
          runId,
          "controller",
          null,
          null,
          environment
        )
      ).toThrow("Invalid run ID");
      expect(() =>
        runWorkDirectoryBinding(location, runId, "controller")
      ).toThrow("Invalid run ID");
      expect(() => removeRunWorkDirectories(location, runId)).toThrow(
        "Invalid run ID"
      );
    }
    expect(existsSync(sentinel)).toBe(true);
    expect(readdirSync(join(state, "work-directories"))).toEqual(["run-a"]);
    expect(readdirSync(dirname(own))).toEqual([basename(own)]);

    // An ordinary run ID binds and removes as before.
    expect(runWorkDirectoryBinding(location, "run-a", "controller")?.path).toBe(
      own
    );
    expect(removeRunWorkDirectories(location, "run-a")).toEqual({
      kept: [],
      removed: [own],
    });
  });

  test("a sweep of finished runs skips entries that are not run IDs", () => {
    const { environment } = workRoot();
    const { location } = repository();
    const finished = bindRunWorkDirectory(
      location,
      "run-old",
      "controller",
      null,
      null,
      environment
    );
    const bindings = join(
      location.commonGitDirectory,
      "simple-changes",
      "work-directories"
    );
    // Distinct from `run-old` even on a case-insensitive file system.
    const strays = ["...", "....", "run.old", "run_old", "RUN-STRAY"].map(
      (name) => {
        const path = createWorkDirectory(location, "stray", environment);
        mkdirSync(join(bindings, name), { mode: 0o700 });
        writeFileSync(
          join(bindings, name, "stray.json"),
          `${JSON.stringify({ agentId: "stray", path, schemaVersion: 1 })}\n`
        );
        return { binding: join(bindings, name, "stray.json"), path };
      }
    );

    expect(removeFinishedRunWorkDirectories(location, "run-live")).toEqual({
      kept: [],
      removed: [finished],
    });
    for (const { binding, path } of strays) {
      expect(existsSync(path)).toBe(true);
      expect(existsSync(binding)).toBe(true);
    }
  });

  test("refuses a root inside any registered worktree", () => {
    const { fixture, location } = repository();
    const worktree = join(fixture.base, "linked");
    git(fixture.root, ["worktree", "add", "-q", "-b", "linked", worktree]);
    const fromPrimary = locateWorkDirectoryRepository(fixture.root);
    expect(fromPrimary.checkouts).toContain(realpathSync(worktree));
    const root = join(worktree, "scratch");
    expect(() =>
      repositoryWorkDirectory(fromPrimary, { [WORK_ROOT_ENVIRONMENT]: root })
    ).toThrow("Refusing a work directory inside");
    expect(existsSync(root)).toBe(false);
    expect(location.checkouts).toContain(fixture.root);
  });
});

posix("work directory safety", () => {
  test("creates each missing parent privately", () => {
    const { base } = workRoot();
    const { location } = repository();
    const root = join(base, "a", "b", "root");
    repositoryWorkDirectory(location, { [WORK_ROOT_ENVIRONMENT]: root });
    for (const path of [join(base, "a"), join(base, "a", "b"), root]) {
      expect(mode(path)).toBe(0o700);
    }
  });

  test("keeps a directory that holds a preservation copy until removed on request", () => {
    const { base, environment } = workRoot();
    const { location } = repository();
    const bind = (agentId: string): string =>
      bindRunWorkDirectory(location, "run-a", agentId, null, null, environment);
    const preserving = bind("preserving");
    const linked = bind("linked");
    const ordinary = bind("ordinary");
    const copy = join(preserving, PRESERVATION_COPY);
    mkdirSync(copy);
    writeFileSync(join(copy, "manifest.json"), "{}\n");
    writeFileSync(join(copy, "feature.patch"), "diff\n");
    // Even a dangling link with the copy's name keeps its directory.
    symlinkSync(join(base, "missing"), join(linked, PRESERVATION_COPY));
    // Any other name is ordinary scratch.
    mkdirSync(join(ordinary, "preserved"));

    const removal = removeRunWorkDirectories(location, "run-a");

    expect(removal.removed).toEqual([ordinary]);
    expect(
      [...removal.kept].sort((left, right) =>
        left.path.localeCompare(right.path)
      )
    ).toEqual(
      [linked, preserving]
        .sort((left, right) => left.localeCompare(right))
        .map((path) => ({
          path,
          reason: expect.stringContaining(
            `It holds ${PRESERVATION_COPY}, so it may hold the only copy of uncommitted work`
          ),
        }))
    );
    expect(readFileSync(join(copy, "feature.patch"), "utf8")).toBe("diff\n");
    expect(removeWorkDirectory(location, preserving, null)).toBe(preserving);
    expect(existsSync(preserving)).toBe(false);
  });

  test("quotes the paths in the commands a kept preservation copy names", () => {
    const { base } = workRoot();
    const { location } = repository();
    const root = join(base, "it's a $(root)");
    const directory = bindRunWorkDirectory(
      location,
      "run-a",
      "preserving",
      null,
      null,
      {
        [WORK_ROOT_ENVIRONMENT]: root,
      }
    );
    const copy = join(directory, PRESERVATION_COPY);
    mkdirSync(copy);
    const quote = (value: string): string =>
      `'${value.replaceAll("'", "'\\''")}'`;

    const [kept] = removeRunWorkDirectories(location, "run-a").kept;

    expect(kept?.reason).toContain(
      `run \`chmod -R u+w ${quote(copy)}\` and \`simple-changes workdir remove ${quote(directory)}\``
    );
    expect(existsSync(copy)).toBe(true);
  });

  test.skipIf(process.getuid?.() === 0)(
    "a read-only preservation copy survives a recursive delete",
    () => {
      const { environment } = workRoot();
      const { location } = repository();
      const directory = bindRunWorkDirectory(
        location,
        "run-a",
        "preserving",
        null,
        null,
        environment
      );
      const copy = join(directory, PRESERVATION_COPY);
      mkdirSync(copy);
      writeFileSync(join(copy, "feature.patch"), "diff\n");
      chmodSync(copy, 0o500);
      try {
        // What a runtime without the check does at a clean close.
        expect(() =>
          rmSync(directory, { force: true, recursive: true })
        ).toThrow();
        expect(readFileSync(join(copy, "feature.patch"), "utf8")).toBe(
          "diff\n"
        );
      } finally {
        chmodSync(copy, 0o700);
      }
    }
  );

  test("never removes a directory that holds a registered checkout", () => {
    const { environment } = workRoot();
    const { fixture, location } = repository();
    const directory = bindRunWorkDirectory(
      location,
      "run-a",
      "controller",
      null,
      null,
      environment
    );
    const nested = join(directory, "author");
    git(fixture.root, ["worktree", "add", "-q", "-b", "nested", nested]);

    const removal = removeRunWorkDirectories(
      locateWorkDirectoryRepository(fixture.root),
      "run-a"
    );
    expect(removal.removed).toEqual([]);
    expect(removal.kept).toEqual([
      { path: directory, reason: expect.stringContaining("which holds") },
    ]);
    expect(existsSync(join(nested, "README.md"))).toBe(true);
  });
});

posix("work directories through the CLI", () => {
  const run = (
    args: string[],
    repositoryPath: string,
    environment: Record<string, string> = {}
  ) => {
    const result = spawnSync(
      [process.execPath, cliPath, ...args, "--repo", repositoryPath],
      {
        env: {
          ...process.env,
          SIMPLE_CHANGES_SKILL_ROOTS: "",
          ...environment,
        },
        stderr: "pipe",
        stdout: "pipe",
      }
    );
    return {
      exitCode: result.exitCode,
      stderr: decoder.decode(result.stderr),
      stdout: decoder.decode(result.stdout),
    };
  };

  test("prints a new bare path before any loop and removes it on request", () => {
    const { fixture } = repository();
    const created = run(["workdir", "--agent-id", "controller"], fixture.root);
    expect(created.exitCode).toBe(0);
    const path = created.stdout.trim();
    expect(
      path.startsWith(realpathSync(process.env[WORK_ROOT_ENVIRONMENT] ?? "/"))
    ).toBe(true);
    expect(
      run(["workdir", "--agent-id", "controller"], fixture.root).stdout.trim()
    ).not.toBe(path);

    const removed = run(["workdir", "remove", path, "--json"], fixture.root);
    expect(JSON.parse(removed.stdout)).toEqual({
      removed: true,
      workDir: path,
    });
    expect(existsSync(path)).toBe(false);
    expect(run(["workdir", "tidy"], fixture.root).exitCode).not.toBe(0);
  });

  test("loop start binds a directory that workdir returns and finalize removes", () => {
    const { fixture } = repository();
    const started = run(
      [
        "loop",
        "start",
        "--mode",
        "queue",
        "--agent-id",
        "controller",
        "--json",
      ],
      fixture.root
    );
    expect(started.exitCode).toBe(0);
    const { lease, workDir } = JSON.parse(started.stdout) as {
      lease: { runId: string };
      workDir: string;
    };
    expect(existsSync(workDir)).toBe(true);
    expect(
      run(["workdir", "--agent-id", "controller"], fixture.root).stdout.trim()
    ).toBe(workDir);
    writeFileSync(join(workDir, "final.json"), "{}\n");

    const finalized = run(
      [
        "loop",
        "finalize",
        "--run-id",
        lease.runId,
        "--agent-id",
        "controller",
        "--reason",
        "Nothing was ready to queue.",
        "--json",
      ],
      fixture.root
    );
    expect(finalized.exitCode).toBe(0);
    expect(JSON.parse(finalized.stdout)).toMatchObject({
      outcome: "completed",
      removedWorkDirectories: [workDir],
    });
    expect(existsSync(workDir)).toBe(false);
  });

  test("workdir binds any other agent of the live run, and finalize removes it", () => {
    const { fixture } = repository();
    const started = run(
      [
        "loop",
        "start",
        "--mode",
        "queue",
        "--agent-id",
        "controller",
        "--json",
      ],
      fixture.root
    );
    expect(started.exitCode).toBe(0);
    const { lease, workDir } = JSON.parse(started.stdout) as {
      lease: { runId: string };
      workDir: string;
    };

    // A reviewer or check runner the run never prepared still gets a
    // directory bound to the run, kept across calls in the same session.
    const helper = run(
      ["workdir", "--agent-id", "reviewer", "--json"],
      fixture.root
    );
    expect(helper.exitCode).toBe(0);
    const bound = JSON.parse(helper.stdout) as {
      bound: boolean;
      workDir: string;
    };
    expect(bound.bound).toBe(true);
    expect(bound.workDir).not.toBe(workDir);
    expect(existsSync(bound.workDir)).toBe(true);
    expect(
      run(["workdir", "--agent-id", "reviewer"], fixture.root).stdout.trim()
    ).toBe(bound.workDir);

    const finalized = run(
      [
        "loop",
        "finalize",
        "--run-id",
        lease.runId,
        "--agent-id",
        "controller",
        "--reason",
        "Nothing was ready to queue.",
        "--json",
      ],
      fixture.root
    );
    expect(finalized.exitCode).toBe(0);
    expect(JSON.parse(finalized.stdout)).toMatchObject({
      outcome: "completed",
      removedWorkDirectories: [bound.workDir, workDir].sort((left, right) =>
        left.localeCompare(right)
      ),
    });
    expect(existsSync(bound.workDir)).toBe(false);
    expect(existsSync(workDir)).toBe(false);
  });

  const startQueueRun = (repositoryPath: string) => {
    const started = run(
      [
        "loop",
        "start",
        "--mode",
        "queue",
        "--agent-id",
        "controller",
        "--json",
      ],
      repositoryPath
    );
    expect(started.exitCode).toBe(0);
    return JSON.parse(started.stdout) as {
      lease: { runId: string };
      workDir: string;
    };
  };

  const finalizeQueueRun = (repositoryPath: string, runId: string) => {
    const finalized = run(
      [
        "loop",
        "finalize",
        "--run-id",
        runId,
        "--agent-id",
        "controller",
        "--reason",
        "Nothing was ready to queue.",
        "--json",
      ],
      repositoryPath
    );
    expect(finalized.exitCode).toBe(0);
    return JSON.parse(finalized.stdout) as {
      outcome: string;
      removedWorkDirectories: string[];
    };
  };

  const sessionEnvironment = () => {
    const config = realpathSync(
      mkdtempSync(join(tmpdir(), "work-directory-config-"))
    );
    scratch.push(config);
    return (id: string) => ({
      CLAUDE_CODE_SESSION_ID: id,
      SIMPLE_CHANGES_CONFIG_DIR: config,
    });
  };

  test("the first known session claims a helper binding made without one", () => {
    const { fixture } = repository();
    const { lease, workDir } = startQueueRun(fixture.root);
    const session = sessionEnvironment();
    const ask = (environment: Record<string, string> = {}) =>
      JSON.parse(
        run(
          ["workdir", "--agent-id", "reviewer", "--json"],
          fixture.root,
          environment
        ).stdout
      ) as { agentId: string; bound: boolean; workDir: string };

    // No session is detected, so the reviewer's new binding is unclaimed.
    const created = ask();
    expect(created.bound).toBe(true);

    // The first known session claims it; a second session gets a separate
    // directory the run does not hold, never the first session's.
    expect(ask(session("reviewer-one"))).toEqual({
      agentId: "reviewer",
      bound: true,
      workDir: created.workDir,
    });
    const other = ask(session("reviewer-two"));
    expect(other.bound).toBe(false);
    expect(other.workDir).not.toBe(created.workDir);
    expect(ask(session("reviewer-one")).workDir).toBe(created.workDir);

    expect(finalizeQueueRun(fixture.root, lease.runId)).toMatchObject({
      outcome: "completed",
      removedWorkDirectories: [created.workDir, workDir].sort(byPath),
    });
    expect(existsSync(created.workDir)).toBe(false);
    // The unbound directory is its session's own to remove.
    expect(existsSync(other.workDir)).toBe(true);
    expect(
      run(["workdir", "remove", other.workDir], fixture.root).exitCode
    ).toBe(0);
  }, 60_000);

  test("workdir binds and claims under the loop state lock, and reads without it", () => {
    const { fixture, location } = repository();
    const { lease, workDir } = startQueueRun(fixture.root);
    const session = sessionEnvironment();
    const ask = (agentId: string, environment: Record<string, string> = {}) =>
      run(
        ["workdir", "--agent-id", agentId, "--json"],
        fixture.root,
        environment
      );
    const reviewer = (JSON.parse(ask("reviewer").stdout) as { workDir: string })
      .workDir;

    withLoopStateLock(location.commonGitDirectory, "test holder", () => {
      // Binding a new directory and claiming an unclaimed one both wait for
      // the lock, here for a shortened bound, and then report it busy and
      // change nothing.
      const shortWait = { SIMPLE_CHANGES_TEST_WORKDIR_LOCK_WAIT_MS: "400" };
      for (const refused of [
        ask("checker", shortWait),
        ask("reviewer", { ...session("reviewer-session"), ...shortWait }),
      ]) {
        expect(refused.exitCode).toBe(EXIT_CODES.unsafe);
        expect(refused.stderr).toContain("waiting up to 0.4s");
        expect(refused.stderr).toContain("Active-loop state is busy at");
      }
      // A directory the caller already holds needs no lock.
      const reused = ask("reviewer");
      expect(reused.exitCode).toBe(0);
      expect(JSON.parse(reused.stdout)).toMatchObject({
        bound: true,
        workDir: reviewer,
      });
    });
    expect(
      runWorkDirectoryBinding(location, lease.runId, "checker")
    ).toBeNull();
    expect(runWorkDirectoryBinding(location, lease.runId, "reviewer")).toEqual({
      path: reviewer,
      session: null,
    });
    expect(readdirSync(dirname(workDir)).sort()).toEqual(
      [basename(workDir), basename(reviewer)].sort()
    );

    // Once the lock is free, the second request sees the first's binding.
    const first = JSON.parse(ask("checker").stdout) as {
      bound: boolean;
      workDir: string;
    };
    expect(first.bound).toBe(true);
    expect(JSON.parse(ask("checker").stdout)).toMatchObject({
      bound: true,
      workDir: first.workDir,
    });
  }, 60_000);

  test("workdir waits out a busy lock that is released within its bound", async () => {
    const { fixture, location } = repository();
    const { lease } = startQueueRun(fixture.root);
    const logs = realpathSync(
      mkdtempSync(join(tmpdir(), "work-directory-log-"))
    );
    scratch.push(logs);
    const stderrPath = join(logs, "stderr.txt");
    const stderr = openSync(stderrPath, "w");
    const children: ReturnType<typeof spawn>[] = [];
    try {
      // Hold the lock, as a controller's `loop exec` does, until the
      // request reports that it is waiting, then release it.
      withLoopStateLock(location.commonGitDirectory, "test holder", () => {
        const child = spawn(
          [
            process.execPath,
            cliPath,
            "workdir",
            "--agent-id",
            "checker",
            "--json",
            "--repo",
            fixture.root,
          ],
          {
            env: { ...process.env, SIMPLE_CHANGES_SKILL_ROOTS: "" },
            stderr,
            stdout: "pipe",
          }
        );
        children.push(child);
        const deadline = Date.now() + 50_000;
        while (
          !readFileSync(stderrPath, "utf8").includes("waiting up to 30s")
        ) {
          if (Date.now() > deadline) {
            throw new Error("workdir never reported waiting for the lock");
          }
          sleepSync(50);
        }
      });
      const [child] = children;
      if (!child) {
        throw new Error("Expected the workdir request to start.");
      }
      const [exitCode, stdout] = await Promise.all([
        child.exited,
        new Response(child.stdout as ReadableStream).text(),
      ]);
      expect(exitCode).toBe(0);
      const waited = JSON.parse(stdout) as { bound: boolean; workDir: string };
      expect(waited.bound).toBe(true);
      expect(runWorkDirectoryBinding(location, lease.runId, "checker")).toEqual(
        { path: waited.workDir, session: null }
      );
    } finally {
      await Promise.all(children.map((child) => child.exited));
      closeSync(stderr);
    }
  }, 60_000);

  test("concurrent first requests for one agent ID never lose a binding", async () => {
    const { fixture } = repository();
    const { lease, workDir } = startQueueRun(fixture.root);
    const request = async () => {
      const child = spawn(
        [
          process.execPath,
          cliPath,
          "workdir",
          "--agent-id",
          "reviewer",
          "--json",
          "--repo",
          fixture.root,
        ],
        {
          env: { ...process.env, SIMPLE_CHANGES_SKILL_ROOTS: "" },
          stderr: "pipe",
          stdout: "pipe",
        }
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stderr, stdout };
    };

    const results = await Promise.all([
      request(),
      request(),
      request(),
      request(),
    ]);
    const reported = new Set<string>();
    for (const result of results) {
      if (result.exitCode === 0) {
        const parsed = JSON.parse(result.stdout) as {
          bound: boolean;
          workDir: string;
        };
        expect(parsed.bound).toBe(true);
        reported.add(parsed.workDir);
      } else {
        // A request waits out another's lock; past its bound it is asked to
        // retry.
        expect(result.exitCode).toBe(EXIT_CODES.unsafe);
        expect(result.stderr).toContain("Active-loop state is busy");
      }
    }
    expect(reported.size).toBeGreaterThan(0);
    const retried = (
      JSON.parse(
        run(["workdir", "--agent-id", "reviewer", "--json"], fixture.root)
          .stdout
      ) as { workDir: string }
    ).workDir;
    expect([...reported]).toEqual([retried]);
    // No request left a directory behind that the run does not hold.
    expect(readdirSync(dirname(workDir)).sort()).toEqual(
      [basename(workDir), basename(retried)].sort()
    );
    expect(finalizeQueueRun(fixture.root, lease.runId)).toMatchObject({
      outcome: "completed",
      removedWorkDirectories: [retried, workDir].sort(byPath),
    });
    expect(readdirSync(dirname(workDir))).toEqual([]);
  }, 60_000);

  test("another session reusing the controller's agent ID gets its own directory", () => {
    const { fixture, location } = repository();
    // A session-bound start records the controller's session; keep that
    // record out of the developer's configuration.
    const config = realpathSync(
      mkdtempSync(join(tmpdir(), "work-directory-config-"))
    );
    scratch.push(config);
    const session = (id: string) => ({
      CLAUDE_CODE_SESSION_ID: id,
      SIMPLE_CHANGES_CONFIG_DIR: config,
    });
    const started = run(
      [
        "loop",
        "start",
        "--mode",
        "queue",
        "--agent-id",
        "controller",
        "--json",
      ],
      fixture.root,
      session("session-one")
    );
    expect(started.exitCode).toBe(0);
    const { lease, workDir } = JSON.parse(started.stdout) as {
      lease: { runId: string };
      workDir: string;
    };
    const ask = (id: string) =>
      JSON.parse(
        run(
          ["workdir", "--agent-id", "controller", "--json"],
          fixture.root,
          session(id)
        ).stdout
      ) as { agentId: string; bound: boolean; workDir: string };

    expect(ask("session-one")).toEqual({
      agentId: "controller",
      bound: true,
      workDir,
    });
    const intruder = ask("session-two");
    expect(intruder.bound).toBe(false);
    expect(intruder.workDir).not.toBe(workDir);

    // A controller whose binding is gone, as after a takeover, is bound again.
    rmSync(
      join(
        location.commonGitDirectory,
        "simple-changes",
        "work-directories",
        lease.runId
      ),
      { force: true, recursive: true }
    );
    const rebound = ask("session-one");
    expect(rebound.bound).toBe(true);
    expect(ask("session-one").workDir).toBe(rebound.workDir);
    expect(ask("session-two").bound).toBe(false);
  });

  test("another session on the controller's agent ID never takes a missing or unclaimed binding", () => {
    const { fixture, location } = repository();
    const session = sessionEnvironment();
    const started = run(
      [
        "loop",
        "start",
        "--mode",
        "queue",
        "--agent-id",
        "controller",
        "--json",
      ],
      fixture.root,
      session("session-one")
    );
    expect(started.exitCode).toBe(0);
    const { lease } = JSON.parse(started.stdout) as {
      lease: { runId: string };
    };
    const bindings = join(
      location.commonGitDirectory,
      "simple-changes",
      "work-directories",
      lease.runId
    );
    const ask = (id: string) =>
      JSON.parse(
        run(
          ["workdir", "--agent-id", "controller", "--json"],
          fixture.root,
          session(id)
        ).stdout
      ) as { bound: boolean; workDir: string };

    // The controller's binding is gone, as after a takeover: the other
    // session asks first, and must not create the binding the controller
    // would then rebind and share.
    rmSync(bindings, { force: true, recursive: true });
    const foreign = ask("session-two");
    expect(foreign.bound).toBe(false);
    expect(
      runWorkDirectoryBinding(location, lease.runId, "controller")
    ).toBeNull();
    const rebound = ask("session-one");
    expect(rebound).toMatchObject({ bound: true });
    expect(rebound.workDir).not.toBe(foreign.workDir);

    // Nor may it use or claim a binding no session has claimed yet.
    rmSync(bindings, { force: true, recursive: true });
    const unclaimed = bindRunWorkDirectory(
      location,
      lease.runId,
      "controller",
      null,
      null
    );
    const refused = ask("session-two");
    expect(refused.bound).toBe(false);
    expect(refused.workDir).not.toBe(unclaimed);
    expect(
      runWorkDirectoryBinding(location, lease.runId, "controller")
    ).toEqual({ path: unclaimed, session: null });
    expect(ask("session-one")).toMatchObject({
      bound: true,
      workDir: unclaimed,
    });
    expect(
      runWorkDirectoryBinding(location, lease.runId, "controller")?.session
    ).toBe("claude-code:session-one");
  }, 60_000);

  test("loop start removes the directories of runs that ended without a close", () => {
    const { fixture, location } = repository();
    const abandoned = bindRunWorkDirectory(
      location,
      "run-abandoned",
      "controller",
      null,
      null
    );
    const started = run(
      [
        "loop",
        "start",
        "--mode",
        "queue",
        "--agent-id",
        "controller",
        "--json",
      ],
      fixture.root
    );
    expect(started.exitCode).toBe(0);
    expect(JSON.parse(started.stdout)).toMatchObject({
      removedWorkDirectories: [abandoned],
    });
    expect(existsSync(abandoned)).toBe(false);
  });

  test("prepare-agent binds under its own state lock, for a new or a reused preparation", () => {
    const { fixture, location } = repository();
    const { lease } = startQueueRun(fixture.root);
    const bound: string[] = [];
    const bindUnderLock = (agent: { agentId: string; runId: string }) => {
      // Preparation still holds the lock, so no `workdir` request can bind
      // a second directory for this agent in between.
      expect(() =>
        withLoopStateLock(location.commonGitDirectory, "probe", () => null)
      ).toThrow("Active-loop state is busy");
      bound.push(
        bindRunWorkDirectory(location, agent.runId, agent.agentId, null, null)
      );
    };
    const created = prepareAgentWorktree(
      fixture.root,
      lease.runId,
      "author",
      "unit",
      bindUnderLock
    );
    const reused = prepareAgentWorktree(
      fixture.root,
      lease.runId,
      "author",
      "unit",
      bindUnderLock
    );
    expect([created.created, reused.created]).toEqual([true, false]);
    expect(bound).toHaveLength(2);
    expect(bound[1]).toBe(bound[0]);

    // The CLI reports that same binding as the author's work directory.
    const prepared = run(
      [
        "prepare-agent",
        "--run-id",
        lease.runId,
        "--agent-id",
        "author",
        "--purpose",
        "unit",
        "--json",
      ],
      fixture.root
    );
    expect(prepared.exitCode).toBe(0);
    expect(JSON.parse(prepared.stdout)).toMatchObject({
      created: false,
      workDir: bound[0],
    });
  }, 60_000);

  test("a prepared author's own session claims its directory", () => {
    const { fixture } = repository();
    const config = realpathSync(
      mkdtempSync(join(tmpdir(), "work-directory-config-"))
    );
    scratch.push(config);
    const session = (id: string) => ({
      CLAUDE_CODE_SESSION_ID: id,
      SIMPLE_CHANGES_CONFIG_DIR: config,
    });
    const started = run(
      [
        "loop",
        "start",
        "--mode",
        "queue",
        "--agent-id",
        "controller",
        "--json",
      ],
      fixture.root,
      session("controller-session")
    );
    const { lease } = JSON.parse(started.stdout) as {
      lease: { runId: string };
    };
    const prepared = run(
      [
        "prepare-agent",
        "--run-id",
        lease.runId,
        "--agent-id",
        "author",
        "--purpose",
        "unit",
        "--json",
      ],
      fixture.root,
      session("controller-session")
    );
    expect(prepared.exitCode).toBe(0);
    const { workDir } = JSON.parse(prepared.stdout) as { workDir: string };
    const ask = (id: string) =>
      JSON.parse(
        run(
          ["workdir", "--agent-id", "author", "--json"],
          fixture.root,
          session(id)
        ).stdout
      ) as { bound: boolean; workDir: string };

    expect(ask("author-session")).toMatchObject({ bound: true, workDir });
    expect(ask("author-session")).toMatchObject({ bound: true, workDir });
    expect(ask("other-session").bound).toBe(false);
  });
});
