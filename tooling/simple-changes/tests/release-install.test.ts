import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import { startLoop } from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { DEFAULT_POLICY } from "../../../skills/simple-changes/scripts/lib/policy.ts";
import { redactArgv } from "../../../skills/simple-changes/scripts/lib/redact.ts";
import {
  forkSyncFollowUps,
  openingRepositoryKind,
  readReleaseInstallReceipts,
  recordReleaseInstall,
} from "../../../skills/simple-changes/scripts/lib/release-install.ts";
import { validateSchema } from "../../../skills/simple-changes/scripts/lib/schema.ts";
import { type FakeGitLoss, runWithFakeGit } from "./fake-git.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

setDefaultTimeout(60_000);
const testDirectory = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(
  testDirectory,
  "../../../skills/simple-changes/scripts/simple-changes.ts"
);
const decoder = new TextDecoder();

const fixtures: TestRepository[] = [];
let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fixture of fixtures) {
    fixture.cleanup();
  }
  fixtures.length = 0;
  for (const cleanup of cleanups.reverse()) {
    cleanup();
  }
  cleanups = [];
});

const releaseInstallModule = fileURLToPath(
  new URL(
    "../../../skills/simple-changes/scripts/lib/release-install.ts",
    import.meta.url
  )
);

const SKILL_FILES: Record<string, string> = {
  "references/guide.md": "# Guide\n",
  "SKILL.md":
    "---\nname: simple-changes\ndescription: Demo skill.\n---\n\n# Demo\n",
  "scripts/tool.ts": "console.log('tool');\n",
};

/** Writes the tagged skill's files into a directory, as an install would. */
const installCopy = (directory: string): void => {
  for (const [path, contents] of Object.entries(SKILL_FILES)) {
    writeFixture(directory, path, contents);
  }
};

/**
 * A skill repository whose policy names `skill`, with its release tagged on
 * `main`, a Ship run open, and an install outside the checkout.
 */
const skillReleaseFixture = (
  repositoryKind = "skill",
  initArguments: string[] = []
) => {
  const fixture = createTestRepository(initArguments);
  fixtures.push(fixture);
  writeFixture(
    fixture.root,
    ".simple-changes.json",
    `${JSON.stringify({ ...DEFAULT_POLICY, repositoryKind }, null, 2)}\n`
  );
  for (const [path, contents] of Object.entries(SKILL_FILES)) {
    writeFixture(fixture.root, `skills/demo/${path}`, contents);
  }
  git(fixture.root, ["add", "."]);
  git(fixture.root, ["commit", "-m", "Release 1.0.0"]);
  git(fixture.root, ["tag", "-a", "v1.0.0", "-m", "Release 1.0.0"]);
  const release = git(fixture.root, ["rev-parse", "HEAD"]);
  const install = join(fixture.base, "global-skills", "simple-changes");
  mkdirSync(install, { recursive: true });
  installCopy(install);
  const lease = startLoop(fixture.root, "controller", "ship");
  return { ...fixture, install, lease, release };
};

const passingSmoke = [process.execPath, "-e", "process.exit(0)"];

const record = (
  fixture: ReturnType<typeof skillReleaseFixture>,
  overrides: Partial<Parameters<typeof recordReleaseInstall>[0]> = {}
) =>
  recordReleaseInstall({
    agentId: "controller",
    approvedBy: "user",
    installPath: fixture.install,
    repositoryPath: fixture.root,
    runId: fixture.lease.runId,
    skillPath: "skills/demo",
    smoke: passingSmoke,
    tag: "v1.0.0",
    ...overrides,
  });

describe("release install receipt", () => {
  test("records an approved install that matches the tag byte for byte", async () => {
    const fixture = skillReleaseFixture();
    const result = await record(fixture);
    expect(result.receipt).toMatchObject({
      approvedBy: "user",
      install: { files: 3, path: fixture.install },
      kind: "release-install",
      repositoryKind: "skill",
      runId: fixture.lease.runId,
      skill: { name: "simple-changes", path: "skills/demo" },
      // `-e`, a one-letter flag, hides its script: it may hold a credential.
      smoke: { command: [process.execPath, "-e", "[REDACTED]"], exitCode: 0 },
      tag: { commit: fixture.release, name: "v1.0.0" },
    });
    expect(result.receipt.skill.tree).toBe(
      git(fixture.root, ["rev-parse", `${fixture.release}:skills/demo`])
    );
    expect(result.receipt.forkSyncs.status).toBe("not-checked");
    expect(existsSync(result.receiptPath)).toBe(true);
    expect(() =>
      validateSchema("release-install-receipt", result.receipt)
    ).not.toThrow();
    expect(readReleaseInstallReceipts(fixture.lease)).toEqual([
      { path: result.receiptPath, receipt: result.receipt },
    ]);
  });

  test("proves the install in a SHA-256 repository", async () => {
    const fixture = skillReleaseFixture("skill", ["--object-format=sha256"]);
    const result = await record(fixture);
    expect(result.receipt.tag.commit).toHaveLength(64);
    expect(result.receipt.skill.tree).toHaveLength(64);
    writeFixture(fixture.install, "SKILL.md", "---\nname: other\n---\n");
    await expect(record(fixture)).rejects.toThrow("changed SKILL.md");
  });

  test("refuses an install that differs by any file, and records nothing", async () => {
    const fixture = skillReleaseFixture();
    writeFixture(fixture.install, "references/guide.md", "# Edited\n");
    await expect(record(fixture)).rejects.toThrow(
      "is not byte for byte the tagged skill tree: changed references/guide.md"
    );
    installCopy(fixture.install);
    writeFixture(fixture.install, "notes.txt", "local\n");
    await expect(record(fixture)).rejects.toThrow("extra notes.txt");
    const missing = skillReleaseFixture();
    rmSync(join(missing.install, "scripts", "tool.ts"));
    await expect(record(missing)).rejects.toThrow("missing scripts/tool.ts");
    expect(readReleaseInstallReceipts(fixture.lease)).toEqual([]);
    expect(readReleaseInstallReceipts(missing.lease)).toEqual([]);
  });

  test("refuses a failing smoke command and one that changes the install", async () => {
    const fixture = skillReleaseFixture();
    await expect(
      record(fixture, { smoke: [process.execPath, "-e", "process.exit(3)"] })
    ).rejects.toThrow("exited 3");
    await expect(
      record(fixture, {
        smoke: [
          process.execPath,
          "-e",
          "require('node:fs').writeFileSync('cache.txt', 'x')",
        ],
      })
    ).rejects.toThrow("changed while its smoke command ran");
    await expect(record(fixture, { smoke: [] })).rejects.toThrow(
      "--smoke must be a non-empty JSON array"
    );
    expect(readReleaseInstallReceipts(fixture.lease)).toEqual([]);
  });

  test("refuses a tag off the target, another agent, and an install inside the checkout", async () => {
    const fixture = skillReleaseFixture();
    git(fixture.root, ["switch", "-q", "-c", "side"]);
    git(fixture.root, ["commit", "--allow-empty", "-m", "Side"]);
    git(fixture.root, ["tag", "-a", "v9.9.9", "-m", "Side release"]);
    git(fixture.root, ["switch", "-q", "main"]);
    await expect(record(fixture, { tag: "v9.9.9" })).rejects.toThrow(
      "is not on"
    );
    await expect(record(fixture, { tag: "v0.0.1" })).rejects.toThrow(
      "No local tag v0.0.1"
    );
    await expect(record(fixture, { agentId: "someone-else" })).rejects.toThrow(
      "Only the controller"
    );
    await expect(
      record(fixture, { installPath: join(fixture.root, "skills", "demo") })
    ).rejects.toThrow("inside this repository's checkout");
    await expect(record(fixture, { skillPath: "../demo" })).rejects.toThrow(
      "--skill-path must be a repository-relative directory"
    );
    await expect(record(fixture, { skillPath: "skills/none" })).rejects.toThrow(
      "has no directory skills/none"
    );
  });

  test("lists forks still pinned to an older release as follow-ups", async () => {
    const fixture = skillReleaseFixture();
    const discovery = {
      forks: [
        {
          name: "site-simple-changes",
          path: "/work/site/.agents/skills/site-simple-changes",
          pin: "0123abc",
          repository: { linkedWorktree: false, root: "/work/site" },
          runtimeLayout: "in-place",
        },
        {
          name: "hash-simple-changes",
          path: "/work/hash/skills/hashi-simple-changes",
          pin: fixture.release.slice(0, 7),
          repository: { linkedWorktree: false, root: "/work/hash" },
          runtimeLayout: "runtime-directory",
        },
        {
          name: "site-simple-changes",
          path: "/work/site-worktree/.agents/skills/site-simple-changes",
          pin: "0123abc",
          repository: { linkedWorktree: true, root: "/work/site-worktree" },
          runtimeLayout: "in-place",
        },
      ],
      roots: [],
      sources: [],
    };
    const result = await record(fixture, { forkDiscovery: discovery });
    expect(result.receipt.forkSyncs).toEqual({
      current: 1,
      pending: [
        {
          name: "site-simple-changes",
          path: "/work/site/.agents/skills/site-simple-changes",
          pin: "0123abc",
          repository: "/work/site",
        },
      ],
      reason:
        "Each pending fork syncs under its own repository's policy with update-local-forks; a pending sync never counts against this release's delivery.",
      skippedLinkedWorktrees: 1,
      status: "listed",
    });
    expect(
      forkSyncFollowUps(discovery, "other-skill", fixture.release).status
    ).toBe("not-applicable");
    expect(() =>
      forkSyncFollowUps({ forks: [{ name: "x" }] }, "simple-changes", "a")
    ).toThrow("--fork-discovery lists a fork");
    expect(() => forkSyncFollowUps([], "simple-changes", "a")).toThrow(
      "--fork-discovery must be the JSON"
    );
  });

  test("records only the plainly safe arguments of a smoke argv", () => {
    const marker = "synthetic-credential-marker";
    // Each form a credential reaches an argv in, after a plain word so that
    // no earlier flag hides it.
    for (const form of [
      [`password=${marker}`],
      ["--token", marker],
      ["--api-key", marker],
      [`https://user:${marker}@example.invalid/repo.git`],
      [`Authorization: Basic ${marker}`],
      [`--credentials=${marker}`],
      [`--passwd=${marker}`],
      [`--header=Authorization: Basic ${marker}`],
      [`-HCookie: session=${marker}`],
      ["-H", `Cookie: session=${marker}`],
      [`-p${marker}`],
      ["-p", marker],
      ["--user", `user:${marker}`],
      [`"${marker}"`],
      ["ghp_syntheticmarker1234567890"],
      ["a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"],
    ]) {
      const recorded = redactArgv(["tool", "plain", ...form]);
      expect(recorded.slice(0, 2)).toEqual(["tool", "plain"]);
      expect(JSON.stringify(recorded)).not.toContain(marker);
      expect(JSON.stringify(recorded)).not.toContain("syntheticmarker");
      expect(JSON.stringify(recorded)).not.toContain("a1b2c3d4");
      expect(recorded).toContain("[REDACTED]");
    }
    // A typical smoke command stays recognizable, argument for argument.
    const typical = [
      "bun",
      "/home/user/skills/simple-changes/scripts/simple-changes.ts",
      "skill",
      "check",
      "--skill-dir",
      "/home/user/.claude/skills/simple-changes",
    ];
    expect(redactArgv(typical)).toEqual(typical);
  });

  test("runs the smoke argv as given but records and prints it redacted", async () => {
    const fixture = skillReleaseFixture();
    // Synthetic markers in the forms a credential reaches an argv.
    const markers = Array.from(
      { length: 10 },
      (_, index) => `synthetic-credential-marker-${index + 1}`
    );
    const credentials = [
      `password=${markers[0]}`,
      "--token",
      markers[1] as string,
      `https://user:${markers[2]}@example.invalid/repo.git`,
      `Authorization: Basic ${markers[3]}`,
      `--credentials=${markers[4]}`,
      `--passwd=${markers[5]}`,
      `--header=Authorization: Basic ${markers[6]}`,
      `-HCookie: session=${markers[7]}`,
      `-p${markers[8]}`,
      "-p",
      markers[9] as string,
    ];
    const seen = join(fixture.base, "smoke-argv.json");
    const smoke = (exitCode: number, program = process.execPath) => [
      program,
      "-e",
      `require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2))); process.exit(${exitCode})`,
      seen,
      ...credentials,
    ];
    const leaked = (text: string) =>
      markers.filter((marker) => text.includes(marker));
    const refusal = (smokeArgv: string[]) =>
      record(fixture, { smoke: smokeArgv }).then(
        () => "",
        (error: Error) => error.message
      );
    // A failing smoke command's refusal names the command redacted.
    const failure = await refusal(smoke(3));
    expect(failure).toContain("exited 3");
    expect(leaked(failure)).toEqual([]);
    // So does a smoke command that cannot start.
    const missing = await refusal(
      smoke(0, join(fixture.base, "missing-program"))
    );
    expect(missing).toContain("could not run");
    expect(leaked(missing)).toEqual([]);
    const result = await record(fixture, { smoke: smoke(0) });
    // The command ran with every original argument.
    expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual(credentials);
    expect(result.receipt.smoke.command).toEqual([
      process.execPath,
      "-e",
      "[REDACTED]",
      seen,
      ...credentials.map((part) => (part === "--token" ? part : "[REDACTED]")),
    ]);
    expect(leaked(JSON.stringify(result))).toEqual([]);
    expect(leaked(readFileSync(result.receiptPath, "utf8"))).toEqual([]);
    // From the CLI: neither the JSON nor the text output carries one, nor
    // does a refusal.
    for (const [json, exitCode] of [
      [true, 0],
      [false, 0],
      [false, 3],
    ] as const) {
      const other = skillReleaseFixture();
      const run = spawnSync(
        [
          process.execPath,
          cliPath,
          "release-install",
          "--run-id",
          other.lease.runId,
          "--agent-id",
          "controller",
          "--tag",
          "v1.0.0",
          "--skill-path",
          "skills/demo",
          "--install",
          other.install,
          "--approved-by",
          "user",
          "--smoke",
          JSON.stringify(smoke(exitCode)),
          ...(json ? ["--json"] : []),
          "--repo",
          other.root,
        ],
        { stderr: "pipe", stdout: "pipe" }
      );
      const output = `${decoder.decode(run.stdout)}${decoder.decode(run.stderr)}`;
      expect(run.exitCode === 0).toBe(exitCode === 0);
      expect(output).toContain("[REDACTED]");
      expect(leaked(output)).toEqual([]);
    }
  });

  test("records a typical smoke command recognizably", async () => {
    const fixture = skillReleaseFixture();
    const smoke = [
      process.execPath,
      join(fixture.install, "scripts/tool.ts"),
      "skill",
      "check",
      "--skill-dir",
      fixture.install,
    ];
    const result = await record(fixture, { smoke });
    expect(result.receipt.smoke.command).toEqual(smoke);
  });

  test("runs from the CLI with a JSON argv smoke command", () => {
    const fixture = skillReleaseFixture();
    const run = (smoke: string) =>
      spawnSync(
        [
          process.execPath,
          cliPath,
          "release-install",
          "--run-id",
          fixture.lease.runId,
          "--agent-id",
          "controller",
          "--tag",
          "v1.0.0",
          "--skill-path",
          "skills/demo",
          "--install",
          fixture.install,
          "--approved-by",
          "user",
          "--smoke",
          smoke,
          "--json",
          "--repo",
          fixture.root,
        ],
        { stderr: "pipe", stdout: "pipe" }
      );
    const shell = run("bun -e 0");
    expect(shell.exitCode).toBe(2);
    expect(decoder.decode(shell.stderr)).toContain(
      "--smoke must be a JSON array of strings, never a shell string"
    );
    const recorded = run(JSON.stringify(passingSmoke));
    expect(recorded.exitCode).toBe(0);
    const output = JSON.parse(decoder.decode(recorded.stdout)) as {
      receipt: { tag: { name: string } };
      receiptPath: string;
    };
    expect(output.receipt.tag.name).toBe("v1.0.0");
    expect(readdirSync(dirname(output.receiptPath))).toContain(
      output.receiptPath.slice(dirname(output.receiptPath).length + 1)
    );
  });
});

describe("the repository kind a run opened under", () => {
  test("loop start records it beside the lease", () => {
    for (const kind of ["skill", "application"] as const) {
      const fixture = skillReleaseFixture(kind);
      expect(
        existsSync(
          join(
            fixture.lease.commonGitDirectory,
            "simple-changes",
            "opening-repository-kind",
            `${fixture.lease.runId}.json`
          )
        )
      ).toBe(true);
      expect(openingRepositoryKind(fixture.lease)).toBe(kind);
    }
  });
});

describe("release install Git answers lost or cut short", () => {
  // `lost` answers are cut short (by default to their first twelve bytes),
  // as seen under heavy load, then Git answers truthfully.
  const inChild = (
    body: string,
    flag: string,
    lost: number,
    mode: FakeGitLoss = "bytes:12"
  ) =>
    runWithFakeGit(
      {
        body: `import * as install from ${JSON.stringify(releaseInstallModule)};
try {
  console.log(JSON.stringify({ value: await (${body}) }));
} catch (error) {
  console.log(JSON.stringify({ error: error.message, exitCode: error.exitCode }));
}
`,
        flag,
        lost,
        mode,
      },
      (cleanup) => cleanups.push(cleanup)
    );

  test("a tag's commit cut short is asked again, then refused", () => {
    const fixture = skillReleaseFixture();
    const tag = `install.releaseTagCommit(${JSON.stringify(fixture.root)}, "v1.0.0")`;
    const once = inChild(tag, "refs/tags/v1.0.0^{commit}", 1);
    expect(once).toEqual({ remaining: 0, reply: { value: fixture.release } });
    const twice = inChild(tag, "refs/tags/v1.0.0^{commit}", 2);
    expect(twice.remaining).toBe(0);
    expect(twice.reply).toMatchObject({
      error: expect.stringContaining("Refusing to act on a partial answer"),
      exitCode: 4,
    });
  });

  test("a recorded install reads the skill tree and the target whole", () => {
    const fixture = skillReleaseFixture();
    const call = `install.recordReleaseInstall(${JSON.stringify({
      agentId: "controller",
      approvedBy: "user",
      installPath: fixture.install,
      repositoryPath: fixture.root,
      runId: fixture.lease.runId,
      skillPath: "skills/demo",
      smoke: passingSmoke,
      tag: "v1.0.0",
    })}).then((result) => ({ commit: result.receipt.tag.commit, tree: result.receipt.skill.tree }))`;
    const tree = git(fixture.root, [
      "rev-parse",
      `${fixture.release}:skills/demo`,
    ]);
    for (const flag of [
      `--quiet ${fixture.release}:skills/demo`,
      "--quiet refs/heads/main^{commit}",
      "--quiet refs/tags/v1.0.0^{commit}",
    ]) {
      expect(inChild(call, flag, 1)).toEqual({
        remaining: 0,
        reply: { value: { commit: fixture.release, tree } },
      });
    }
  });

  test("an install inside another worktree or the Git directory is refused", () => {
    const fixture = skillReleaseFixture();
    const sibling = join(fixture.base, "sibling");
    git(fixture.root, ["worktree", "add", "-q", "-b", "sibling", sibling]);
    const inSibling = join(sibling, "skills", "demo");
    // A path through a link that resolves into the worktree.
    const via = join(fixture.base, "via");
    symlinkSync(join(sibling, "skills"), via);
    const linked = join(via, "demo");
    const refusal = `is inside this repository's checkout or Git directory at ${sibling}`;
    const attempt = (installPath: string, lost = 0) =>
      inChild(
        `install.recordReleaseInstall(${JSON.stringify({
          agentId: "controller",
          approvedBy: "user",
          installPath,
          repositoryPath: fixture.root,
          runId: fixture.lease.runId,
          skillPath: "skills/demo",
          smoke: passingSmoke,
          tag: "v1.0.0",
        })}).then(() => "recorded")`,
        "list --porcelain",
        lost,
        "lines:4"
      ).reply;
    expect(attempt(inSibling)).toMatchObject({
      error: expect.stringContaining(refusal),
    });
    expect(attempt(linked)).toMatchObject({
      error: expect.stringContaining(refusal),
    });
    // Git's listing cut after the primary checkout's record still parses
    // as whole; the worktree's own record under the Git directory names it.
    expect(attempt(inSibling, 20)).toMatchObject({
      error: expect.stringContaining(refusal),
    });
    expect(readReleaseInstallReceipts(fixture.lease)).toEqual([]);
  });

  test("an install inside a bare common Git directory is refused", async () => {
    const fixture = skillReleaseFixture();
    const bare = join(fixture.base, "bare.git");
    git(fixture.base, ["clone", "-q", "--bare", fixture.root, bare]);
    const checkout = join(fixture.base, "checkout");
    git(bare, ["worktree", "add", "-q", checkout, "main"]);
    const lease = startLoop(checkout, "controller", "ship");
    const copy = join(bare, "copy");
    installCopy(copy);
    await expect(
      record(fixture, {
        installPath: copy,
        repositoryPath: checkout,
        runId: lease.runId,
      })
    ).rejects.toThrow(
      `is inside this repository's checkout or Git directory at ${bare}`
    );
  });

  test("a committed opening policy names no kind only when proven absent or without the key", () => {
    const fixture = skillReleaseFixture();
    const skill = fixture.release;
    writeFixture(
      fixture.root,
      ".simple-changes.json",
      `${JSON.stringify(DEFAULT_POLICY, null, 2)}\n`
    );
    git(fixture.root, ["commit", "-am", "Drop the kind"]);
    const keyless = git(fixture.root, ["rev-parse", "HEAD"]);
    git(fixture.root, ["rm", "-q", ".simple-changes.json"]);
    git(fixture.root, ["commit", "-m", "Drop the policy"]);
    const absent = git(fixture.root, ["rev-parse", "HEAD"]);
    // The kind a run without an opening record reads, while Git fails every
    // call naming `failFlag` with `exitCode`.
    const kindAt = (targetRevision: string, failFlag = "", exitCode = 3) =>
      runWithFakeGit(
        {
          body: `import * as install from ${JSON.stringify(releaseInstallModule)};
console.log(JSON.stringify({ value: install.openingRepositoryKind(${JSON.stringify(
            {
              commonGitDirectory: fixture.lease.commonGitDirectory,
              primaryCheckout: fixture.root,
              runId: "run-without-record",
              targetRevision,
            }
          )}) }));
`,
          failFlag,
          failure: { exitCode, stderr: "error: simulated failure" },
          flag: "no-such-flag",
          lost: 0,
        },
        (cleanup) => cleanups.push(cleanup)
      ).reply;
    expect(kindAt(skill)).toEqual({ value: "skill" });
    expect(kindAt(keyless)).toEqual({ value: null });
    expect(kindAt(absent)).toEqual({ value: null });
    // A failed lookup never reads as no kind, whatever the policy holds.
    for (const revision of [skill, keyless, absent]) {
      expect(kindAt(revision, `${revision}:.simple-changes.json`)).toEqual({
        value: "unknown",
      });
    }
    // Exit 1 alone is not absence: the tree must also list no policy.
    expect(kindAt(skill, `${skill}:.simple-changes.json`, 1)).toEqual({
      value: "unknown",
    });
    expect(kindAt(absent, "ls-tree")).toEqual({ value: "unknown" });
  });

  test("the committed opening policy is read whole, or the kind is unknown", () => {
    const fixture = skillReleaseFixture();
    // A run with no opening record falls back to the committed policy.
    const kind = `install.openingRepositoryKind(${JSON.stringify({
      commonGitDirectory: fixture.lease.commonGitDirectory,
      primaryCheckout: fixture.root,
      runId: "run-without-record",
      targetRevision: fixture.release,
    })})`;
    expect(inChild(kind, "cat-file blob", 1)).toEqual({
      remaining: 0,
      reply: { value: "skill" },
    });
    expect(inChild(kind, "cat-file blob", 2)).toEqual({
      remaining: 0,
      reply: { value: "unknown" },
    });
  });
});
