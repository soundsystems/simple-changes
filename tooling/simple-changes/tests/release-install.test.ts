import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import { checkoutsHoldingBranches } from "../../../skills/simple-changes/scripts/lib/local-target-sync.ts";
import { startLoop } from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { DEFAULT_POLICY } from "../../../skills/simple-changes/scripts/lib/policy.ts";
import { redactArgv } from "../../../skills/simple-changes/scripts/lib/redact.ts";
import {
  forkSyncFollowUps,
  openingRepositoryKind,
  readReleaseInstallReceipts,
  recordReleaseInstall,
  releaseInstallDelivery,
} from "../../../skills/simple-changes/scripts/lib/release-install.ts";
import { validateSchema } from "../../../skills/simple-changes/scripts/lib/schema.ts";
import { type FakeGitLoss, runWithFakeGit } from "./fake-git.ts";
import {
  commitWithFile,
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

const deliveryLease = (fixture: ReturnType<typeof skillReleaseFixture>) => ({
  ...fixture.lease,
  shipmentOutcome: {
    receipt: {
      additionalPaths: [],
      runId: fixture.lease.runId,
      schemaVersion: 1 as const,
      targetRevision: fixture.release,
      units: [],
    },
    receiptDigest: "0".repeat(64),
    recordedAt: fixture.lease.createdAt,
  },
});

// Synthetic credential-shaped markers, joined here so that no
// credential-shaped literal sits in this file. Each but the 64-character hex
// string escapes a test for one long run of mixed letters and digits, by
// letters alone or by separators.
const CREDENTIAL_MARKERS = [
  // A GitHub token whose payload is letters alone.
  ["ghp", "abcdefghijklmnopqrstuvwxyzabcdefghij"].join("_"),
  ["glpat", "S3gmented", "T0kenPart", "Exampl3"].join("-"),
  ["xoxb", "9081726354", "5463728190", "syntheticslackmarker"].join("-"),
  // An AWS access key ID, 20 characters.
  ["AKIA", "SYNTHETICEXAMPLE"].join(""),
  // An AWS-style secret access key, 40 characters.
  "Synth3ticAwsS3cret/Mark3r+Exampl3Key0123",
  // A JWT.
  [{ alg: "none" }, { sub: "x" }]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .concat("c3ludGhldGlj")
    .join("."),
  ["AIza", "SyntheticGoogleApiKeyMarkerExample"].join(""),
  ["sk", "live", "SyntheticStripeMarker"].join("_"),
  ["npm", "SyntheticNpmTokenMarkerExampleValue"].join("_"),
  "deadbeefcafebabefeedfacedecafbad",
  "5ca1ab1e".repeat(8),
  // A generic base64 string, 40 characters.
  "B4se64Gener1c/Synthet1cMark3r+Val0eXy9Zq",
];

const NOT_LETTERS_OR_DIGITS = /[^A-Za-z0-9]+/u;

/** The markers `text` holds, whole or by a run of 8 letters and digits. */
const leakedMarkers = (text: string, markers = CREDENTIAL_MARKERS) =>
  markers.filter((marker) =>
    [
      marker,
      ...marker.split(NOT_LETTERS_OR_DIGITS).filter((run) => run.length >= 8),
    ].some((part) => text.includes(part))
  );

// Where the smoke command writes the arguments it received: beside the
// install, which it must leave unchanged, by a path no temporary directory
// name decides.
const SMOKE_SEEN = "../smoke-argv.json";

/** A smoke argv that saves its arguments, then exits as told. */
const savingSmoke = (
  credentials: string[],
  exitCode: number,
  program = process.execPath
) => [
  program,
  "-e",
  `require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2))); process.exit(${exitCode})`,
  SMOKE_SEEN,
  ...credentials,
];

/** Records an install from the CLI, printing JSON when asked. */
const recordFromCli = (
  fixture: ReturnType<typeof skillReleaseFixture>,
  smoke: string[],
  json: boolean
) => {
  const run = spawnSync(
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
      JSON.stringify(smoke),
      ...(json ? ["--json"] : []),
      "--repo",
      fixture.root,
    ],
    { stderr: "pipe", stdout: "pipe", timeout: 120_000 }
  );
  return {
    exitCode: run.exitCode,
    stderr: decoder.decode(run.stderr),
    stdout: decoder.decode(run.stdout),
  };
};

/**
 * Records a smoke argv ending in `credentials` everywhere it can be recorded
 * or shown: the refusals of a failing smoke command and of one that cannot
 * start, a passing command's result, receipt, and receipt file, and the CLI's
 * text and JSON output for each.
 */
const smokeEverywhere = async (credentials: string[]) => {
  const fixture = skillReleaseFixture();
  const missingProgram = join(fixture.base, "missing-program");
  const refusal = (smoke: string[]) =>
    record(fixture, { smoke }).then(
      () => "",
      (error: Error) => error.message
    );
  const failure = await refusal(savingSmoke(credentials, 3));
  const missing = await refusal(savingSmoke(credentials, 0, missingProgram));
  const result = await record(fixture, { smoke: savingSmoke(credentials, 0) });
  const received = JSON.parse(
    readFileSync(join(fixture.install, SMOKE_SEEN), "utf8")
  ) as string[];
  const cli = (
    [
      [true, 0],
      [false, 0],
      [true, 3],
      [false, 3],
      [false, "missing"],
    ] as const
  ).map(([json, outcome]) => {
    const smoke =
      outcome === "missing"
        ? savingSmoke(credentials, 0, missingProgram)
        : savingSmoke(credentials, outcome);
    return {
      ...recordFromCli(skillReleaseFixture(), smoke, json),
      json,
      outcome,
    };
  });
  return {
    cli,
    failure,
    missing,
    readBack: readReleaseInstallReceipts(fixture.lease),
    receiptFile: readFileSync(result.receiptPath, "utf8"),
    received,
    result,
  };
};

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
    // A plain word, path, or bare flag that may be a credential.
    for (const argument of [
      ...CREDENTIAL_MARKERS,
      // A credential form's start, first or after a separator.
      "gho_abc",
      "ghu-abc",
      "ghs_abc",
      "ghr_abc",
      "github_pat_abc",
      "gldt-abc",
      "glrt-abc",
      "glptt-abc",
      "glcbt-abc",
      "xoxs-1-2-abc",
      "pk_test_abc",
      "rk-live-abc",
      "npm_abc",
      "pypi-abc",
      "hf_abc",
      "AKIAABC",
      "ASIA123",
      "AIzaabc",
      "ya29.abc",
      "eyJabc",
      "--glpat-abc",
      "/tmp/ghp_abc",
      "user@xoxp-abc",
      // A run of 16 letters or digits, whatever their mix.
      "abcdefghijklmnop",
      "1234567890123456",
      "--abcdefghijklmnop",
      // A run of 8 that mixes cases and digits or switches between them
      // often, or many switches in all.
      "Ab3dEf7h",
      "f00d1e5b",
      "aB3x-Yz9Q-pL2m-Nk8R",
      "0f8e2a4c-6b1d-4e9f-a3c5-7d2b9e1f0a6c",
    ]) {
      expect(redactArgv(["tool", "plain", argument])).toEqual([
        "tool",
        "plain",
        "[REDACTED]",
      ]);
    }
    // Typical smoke commands stay recognizable, argument for argument.
    for (const typical of [
      [
        "bun",
        "/home/u/.agents/skills/simple-changes/scripts/simple-changes.ts",
        "skill",
        "check",
        "--skill-dir",
        "/home/u/.agents/skills/simple-changes",
      ],
      [
        "bun",
        "/home/user/skills/simple-changes/scripts/simple-changes.ts",
        "skill",
        "check",
        "--skill-dir",
        "/home/user/.claude/skills/simple-changes",
      ],
      ["node", "--version"],
      ["simple-changes", "--version"],
      ["bun", "scripts/tool.ts"],
      ["./bin/run"],
      ["bun", "./bin/run", "--json"],
      [
        "bun",
        "test",
        "tooling/simple-changes/tests/skill-release-finalize.test.ts",
      ],
    ]) {
      expect(redactArgv(typical)).toEqual(typical);
    }
  });

  test("runs the smoke argv as given but records and prints it redacted", async () => {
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
    const leaked = (text: string) =>
      markers.filter((marker) => text.includes(marker));
    const seen = await smokeEverywhere(credentials);
    // A failing smoke command's refusal names the command redacted, and so
    // does one for a command that cannot start.
    expect(seen.failure).toContain("exited 3");
    expect(leaked(seen.failure)).toEqual([]);
    expect(seen.missing).toContain("could not run");
    expect(leaked(seen.missing)).toEqual([]);
    // The command ran with every original argument.
    expect(seen.received).toEqual(credentials);
    expect(seen.result.receipt.smoke.command).toEqual([
      process.execPath,
      "-e",
      "[REDACTED]",
      SMOKE_SEEN,
      ...credentials.map((part) => (part === "--token" ? part : "[REDACTED]")),
    ]);
    expect(leaked(JSON.stringify(seen.result))).toEqual([]);
    expect(leaked(seen.receiptFile)).toEqual([]);
    // From the CLI: neither the JSON nor the text output carries one, nor
    // does a refusal.
    for (const run of seen.cli) {
      const output = `${run.stdout}${run.stderr}`;
      expect(run.exitCode === 0).toBe(run.outcome === 0);
      expect(output).toContain("[REDACTED]");
      expect(leaked(output)).toEqual([]);
    }
  });

  test("records and prints no credential-shaped positional argument", async () => {
    const seen = await smokeEverywhere(CREDENTIAL_MARKERS);
    // The command ran with each marker, and each is recorded redacted.
    expect(seen.received).toEqual(CREDENTIAL_MARKERS);
    const { receipt, receiptPath } = seen.result;
    expect(receipt.smoke.command.slice(4)).toEqual(
      CREDENTIAL_MARKERS.map(() => "[REDACTED]")
    );
    // The receipt is named by the digest of that redacted receipt.
    expect(seen.readBack).toEqual([{ path: receiptPath, receipt }]);
    const texts: [string, string][] = [
      ["result", JSON.stringify(seen.result)],
      ["receipt file", seen.receiptFile],
      ["receipt name", receiptPath],
      ["exit-3 refusal", seen.failure],
      ["spawn failure", seen.missing],
    ];
    expect(seen.failure).toContain("exited 3");
    expect(seen.missing).toContain("could not run");
    for (const run of seen.cli) {
      const where = `CLI ${run.json ? "JSON" : "text"}, ${run.outcome}`;
      expect([where, run.exitCode === 0]).toEqual([where, run.outcome === 0]);
      texts.push(
        [`${where}, stdout`, run.stdout],
        [`${where}, stderr`, run.stderr]
      );
      if (run.json && run.outcome === 0) {
        texts.push([where, JSON.stringify(JSON.parse(run.stdout))]);
      }
    }
    for (const [where, text] of texts) {
      expect([where, leakedMarkers(text)]).toEqual([where, []]);
    }
  });

  test("records a typical smoke command recognizably", async () => {
    const fixture = skillReleaseFixture();
    const check = [
      process.execPath,
      "./scripts/tool.ts",
      "skill",
      "check",
      "--skill-dir",
      "/home/u/.agents/skills/simple-changes",
    ];
    const recorded = await record(fixture, { smoke: check });
    expect(recorded.receipt.smoke.command).toEqual(check);
    const version = [process.execPath, "--version"];
    const versioned = await record(fixture, { smoke: version });
    expect(versioned.receipt.smoke.command).toEqual(version);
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

describe("smoke command output", () => {
  // Credentials a smoke command can print from its environment or files,
  // never its argv, joined here as above: URL credentials, `token=`, a
  // bearer token on the line after its header, a marker in no form any
  // redaction knows, and known token prefixes.
  const PRINTED_SECRETS = [
    "Pr1ntedUrlS3cretValue",
    "Pr1ntedT0kenValueAbc",
    "Pr1ntedBearerValue99",
    "Pr1ntedPlainMarkerQx7Zw",
    ["ghp", "Pr1ntedGitHubTokenValueXyz0123"].join("_"),
    ["glpat", "Pr1ntedGitLabTokenValue"].join("-"),
  ];
  const PRINTED = [
    `https://user:${PRINTED_SECRETS[0]}@example.invalid/repo.git`,
    `token=${PRINTED_SECRETS[1]}`,
    `Authorization: Bearer\n${PRINTED_SECRETS[2]}`,
    PRINTED_SECRETS[3] as string,
    PRINTED_SECRETS[4] as string,
    PRINTED_SECRETS[5] as string,
  ];
  const MARKERS = [...CREDENTIAL_MARKERS, ...PRINTED_SECRETS];
  // Beside the install, like SMOKE_SEEN.
  const SMOKE_PRINTS = "../smoke-prints.json";
  // What printingSmoke's output starts and ends with.
  const OUTPUT_MARK = "smoke-output";

  const outputFixture = () => {
    const fixture = skillReleaseFixture();
    writeFixture(fixture.install, SMOKE_PRINTS, JSON.stringify(PRINTED));
    return fixture;
  };

  /**
   * A smoke argv that prints its arguments and PRINTED on stdout and on
   * stderr, the last of them split across two writes that arrive apart,
   * then exits as told.
   */
  const printingSmoke = (exitCode: number) => [
    process.execPath,
    "-e",
    `const printed = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(SMOKE_PRINTS)}, "utf8"));
const line = [${JSON.stringify(OUTPUT_MARK)}, ...process.argv.slice(1), ...printed].join(" ");
const split = printed.at(-1);
(async () => {
  for (const stream of [process.stdout, process.stderr]) {
    stream.write(line + "\\n");
    stream.write(split.slice(0, 9));
    await Bun.sleep(50);
    stream.write(split.slice(9) + " ${OUTPUT_MARK}-end\\n");
  }
  process.exitCode = ${exitCode};
})();`,
    ...CREDENTIAL_MARKERS,
  ];

  /** The refusal of `smoke` exiting `exitCode` in `fixture`'s install. */
  const exitRefusal = (
    fixture: ReturnType<typeof skillReleaseFixture>,
    smoke: string[],
    exitCode: number
  ) => {
    const installed = realpathSync(fixture.install);
    return `The smoke command ${JSON.stringify(redactArgv(smoke))} exited ${exitCode} in ${installed}; no install receipt was recorded. Its output is never shown or kept; to inspect it, ask the user to run the smoke command they approved in ${installed}.`;
  };

  /** The one line the CLI prints for `refusal`, on stderr. */
  const cliRefusal = (refusal: string, json: boolean) =>
    json
      ? `${JSON.stringify({ error: refusal, exitCode: 5, ok: false })}\n`
      : `simple-changes: ${refusal}\n`;

  test("never shows or keeps a smoke command's output, and refuses a failing one", async () => {
    const fixture = outputFixture();
    const failing = printingSmoke(3);
    const failure = await record(fixture, { smoke: failing }).then(
      () => "",
      (error: Error) => error.message
    );
    // The refusal names the exit code, the install, the command redacted,
    // that nothing was recorded, and how to see the output.
    expect(failure).toBe(exitRefusal(fixture, failing, 3));
    expect(readReleaseInstallReceipts(fixture.lease)).toEqual([]);
    // A passing command still records its receipt.
    const result = await record(fixture, { smoke: printingSmoke(0) });
    expect(readReleaseInstallReceipts(fixture.lease)).toEqual([
      { path: result.receiptPath, receipt: result.receipt },
    ]);
    const texts: [string, string][] = [
      ["exit-3 refusal", failure],
      ["result", JSON.stringify(result)],
      ["receipt file", readFileSync(result.receiptPath, "utf8")],
    ];
    for (const [json, exitCode] of [
      [true, 0],
      [false, 0],
      [true, 3],
      [false, 3],
    ] as const) {
      const cliFixture = outputFixture();
      const smoke = printingSmoke(exitCode);
      const run = recordFromCli(cliFixture, smoke, json);
      const where = `CLI ${json ? "JSON" : "text"}, exit ${exitCode}`;
      texts.push(
        [`${where}, stdout`, run.stdout],
        [`${where}, stderr`, run.stderr]
      );
      expect([where, run.exitCode]).toEqual([where, exitCode === 0 ? 0 : 5]);
      if (exitCode === 0) {
        expect([where, run.stderr]).toEqual([where, ""]);
      } else {
        expect([where, run.stdout, run.stderr]).toEqual([
          where,
          "",
          cliRefusal(exitRefusal(cliFixture, smoke, 3), json),
        ]);
        expect(readReleaseInstallReceipts(cliFixture.lease)).toEqual([]);
      }
    }
    for (const [where, text] of texts) {
      expect([
        where,
        leakedMarkers(text, MARKERS),
        text.includes(OUTPUT_MARK),
      ]).toEqual([where, [], false]);
    }
  });

  test("shows neither round-5 payload, from either stream, in text or JSON", () => {
    const marker = "5ca1ab1e".repeat(8);
    // Beside the install, so the second payload's marker is in no argv.
    const SMOKE_MARKER = "../smoke-marker.txt";
    // The first payload wraps an argument the argv redaction replaces in
    // blank lines; the second puts a credential on the line after `Bearer`.
    const payloadSmoke = (stream: string, payload: number) => [
      process.execPath,
      "-e",
      `const [stream, payload, argument] = process.argv.slice(1);
const marker = require("node:fs").readFileSync(${JSON.stringify(SMOKE_MARKER)}, "utf8");
process[stream].write(
  payload === "1"
    ? "p\\n".repeat(10000) + argument + "s".repeat(8125)
    : "p\\n".repeat(10000) + "Bearer\\n" + marker + "\\n" + "s".repeat(8126)
);
process.exitCode = 3;`,
      stream,
      String(payload),
      ...(payload === 1 ? [`\n\n${marker}\n\n`] : []),
    ];
    for (const payload of [1, 2]) {
      for (const stream of ["stdout", "stderr"]) {
        for (const json of [true, false]) {
          const fixture = skillReleaseFixture();
          writeFixture(fixture.install, SMOKE_MARKER, marker);
          const smoke = payloadSmoke(stream, payload);
          const run = recordFromCli(fixture, smoke, json);
          const where = `payload ${payload}, ${stream}, ${json ? "JSON" : "text"}`;
          expect([where, run.exitCode]).toEqual([where, 5]);
          expect([where, run.stdout, run.stderr]).toEqual([
            where,
            "",
            cliRefusal(exitRefusal(fixture, smoke, 3), json),
          ]);
          expect([
            where,
            `${run.stdout}${run.stderr}`.includes(marker.slice(0, 8)),
          ]).toEqual([where, false]);
        }
      }
    }
  });

  test("never shows a program's own diagnostic about a credential argument", () => {
    // A credential in Bun's script position, which Bun reports as a script
    // it could not find before it exits 1: a GitHub token's form, and one
    // only the argv redaction knows.
    for (const credential of [CREDENTIAL_MARKERS[0], "5ca1ab1e".repeat(8)]) {
      for (const json of [true, false]) {
        const fixture = skillReleaseFixture();
        const smoke = [process.execPath, credential as string];
        const run = recordFromCli(fixture, smoke, json);
        const where = `${credential?.slice(0, 4)}, ${json ? "JSON" : "text"}`;
        expect([
          where,
          leakedMarkers(`${run.stdout}${run.stderr}`, [credential as string]),
        ]).toEqual([where, []]);
        expect([where, run.exitCode]).toEqual([where, 5]);
        expect([where, run.stdout, run.stderr]).toEqual([
          where,
          "",
          cliRefusal(exitRefusal(fixture, smoke, 1), json),
        ]);
      }
    }
  });

  test("a flood of output neither stalls the command nor is shown", () => {
    const marker = "Zq9Xw7Vb3Nm5Lk1Jh8Gf2Ds4";
    // Every 8 characters of the marker in a row, so a part of it counts as
    // a leak too.
    const parts = Array.from({ length: marker.length - 7 }, (_, index) =>
      marker.slice(index, index + 8)
    );
    // About 4 MiB on each stream, of lines made of the marker alone.
    const flooding = (exitCode: number) => [
      process.execPath,
      "-e",
      `const marker = process.argv[1];
const words = Array(40).fill(marker).join(" ");
for (let index = 0; index < 4000; index += 1) {
  process.stdout.write("o" + words + "\\n");
  process.stderr.write("e: " + words + "\\n");
}
process.exitCode = ${exitCode};`,
      marker,
    ];
    for (const exitCode of [0, 3]) {
      const fixture = outputFixture();
      const smoke = flooding(exitCode);
      const run = recordFromCli(fixture, smoke, false);
      const where = `exit ${exitCode}`;
      expect([where, run.exitCode]).toEqual([where, exitCode === 0 ? 0 : 5]);
      const output = `${run.stdout}${run.stderr}`;
      expect([where, parts.filter((part) => output.includes(part))]).toEqual([
        where,
        [],
      ]);
      if (exitCode === 0) {
        expect([where, run.stderr]).toEqual([where, ""]);
      } else {
        expect([where, run.stdout, run.stderr]).toEqual([
          where,
          "",
          cliRefusal(exitRefusal(fixture, smoke, 3), false),
        ]);
      }
    }
  });

  test.skipIf(process.platform === "win32")(
    "a smoke command that leaves a process behind is refused, and the process ends",
    async () => {
      const fixture = outputFixture();
      const pidFile = join(fixture.base, "background.pid");
      // The background process holds the command's output open.
      await expect(
        record(fixture, {
          smoke: [
            "sh",
            "-c",
            `sleep 30 & echo $! > "${pidFile}"; echo started`,
          ],
        })
      ).rejects.toThrow("left background processes");
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(() => process.kill(pid, 0)).toThrow();
      expect(readReleaseInstallReceipts(fixture.lease)).toEqual([]);
    }
  );

  test.skipIf(process.platform === "win32")(
    "a smoke command's execution error shows its arguments only redacted",
    async () => {
      // A script named by a marker only the argv redaction knows, which the
      // error for a left-behind process names.
      const marker = "5ca1ab1e".repeat(8);
      const script = `../${marker}.sh`;
      const lingering = (target: ReturnType<typeof skillReleaseFixture>) => {
        writeFixture(
          target.install,
          script,
          "sleep 30 &\necho $! > ../background.pid\n"
        );
        return ["sh", script];
      };
      const fixture = skillReleaseFixture();
      const failure = await record(fixture, {
        smoke: lingering(fixture),
      }).then(
        () => "",
        (error: Error) => error.message
      );
      expect(failure).toContain(
        `The smoke command ["sh","[REDACTED]"] could not run in ${realpathSync(fixture.install)}: sh [REDACTED] left background processes`
      );
      const texts: [string, string][] = [["refusal", failure]];
      for (const json of [true, false]) {
        const cliFixture = skillReleaseFixture();
        const run = recordFromCli(cliFixture, lingering(cliFixture), json);
        const where = `CLI ${json ? "JSON" : "text"}`;
        expect([where, run.exitCode]).toEqual([where, 5]);
        expect(run.stderr).toContain("sh [REDACTED] left background processes");
        texts.push([where, `${run.stdout}${run.stderr}`]);
      }
      for (const [where, text] of texts) {
        expect([where, text.includes(marker.slice(0, 8))]).toEqual([
          where,
          false,
        ]);
      }
    }
  );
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
    symlinkSync(
      join(sibling, "skills"),
      via,
      process.platform === "win32" ? "junction" : "dir"
    );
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

  test("a truncated worktree list plus an inspection error cannot certify a sibling install", async () => {
    const fixture = skillReleaseFixture();
    const sibling = join(fixture.base, "sibling");
    const installPath = join(sibling, "skills", "demo");
    installCopy(installPath);
    await record(fixture, { installPath });
    // The same bytes at the same path now belong to a checkout.
    renameSync(sibling, join(fixture.base, "former-install"));
    git(fixture.root, ["worktree", "add", "-q", "-b", "sibling", sibling]);
    const records = join(fixture.lease.commonGitDirectory, "worktrees");
    const backlink = join(records, "sibling", "gitdir");
    const input = {
      agentId: "controller",
      approvedBy: "user",
      installPath,
      repositoryPath: fixture.root,
      runId: fixture.lease.runId,
      skillPath: "skills/demo",
      smoke: passingSmoke,
      tag: "v1.0.0",
    };
    for (const [target, method] of [
      [records, "lstatSync"],
      [backlink, "lstatSync"],
      [records, "readdirSync"],
      [backlink, "readFileSync"],
      [sibling, "realpathSync"],
    ]) {
      const result = runWithFakeGit(
        {
          body: `
const fs = require("node:fs");
const method = ${JSON.stringify(method)};
const target = ${JSON.stringify(target)};
let hits=0;
for (const fn of ["existsSync",method]) {
 const original=fs[fn];
 fs[fn]=(path,...args)=>{
  if (String(path)===target) {
   hits++;
   if(fn==="existsSync") return false;
   throw Object.assign(new Error("simulated inspection failure"),{code:"EIO"});
  }
  return original(path,...args);
 };
}
const install = await import(${JSON.stringify(releaseInstallModule)});
const record=await install.recordReleaseInstall(${JSON.stringify(input)}).then(()=>"recorded",error=>error.message);
const delivery=install.releaseInstallDelivery(${JSON.stringify(deliveryLease(fixture))}, {source:"repository",value:{repositoryKind:"skill"}}, true);
console.log(JSON.stringify({hits,record,status:delivery.deliveryStatus}));
`,
          flag: "list --porcelain",
          lost: 20,
          mode: "lines:4",
        },
        (cleanup) => cleanups.push(cleanup)
      );
      expect(result.remaining).toBeLessThan(20);
      expect(result.reply).toMatchObject({
        record: expect.stringContaining("checkout metadata"),
        status: "unverified",
      });
      expect((result.reply as { hits: number }).hits).toBeGreaterThanOrEqual(2);
    }
    expect(readReleaseInstallReceipts(fixture.lease)).toHaveLength(1);
  });

  test("an incomplete worktree created during smoke prevents recording", async () => {
    const fixture = skillReleaseFixture();
    const incomplete = join(
      fixture.lease.commonGitDirectory,
      "worktrees",
      "in-progress"
    );
    await expect(
      record(fixture, {
        smoke: [
          process.execPath,
          "-e",
          'require("node:fs").mkdirSync(process.argv[1], {recursive:true})',
          incomplete,
        ],
      })
    ).rejects.toThrow("checkout metadata");
    expect(existsSync(incomplete)).toBe(true);
    expect(readReleaseInstallReceipts(fixture.lease)).toEqual([]);
  });

  test("only genuine absence of linked records permits skipping metadata checks", async () => {
    const fixture = skillReleaseFixture();
    await record(fixture);
    const sibling = join(fixture.base, "sibling");
    git(fixture.root, ["worktree", "add", "-q", "-b", "sibling", sibling]);
    const dir = join(fixture.lease.commonGitDirectory, "worktrees", "sibling");
    const file = join(dir, "gitdir");
    const previous = readFileSync(file, "utf8");
    const verify = () =>
      releaseInstallDelivery(
        deliveryLease(fixture),
        {
          source: "repository",
          value: { ...DEFAULT_POLICY, repositoryKind: "skill" },
        },
        true
      ).deliveryStatus;
    const holders = () =>
      checkoutsHoldingBranches(fixture.root, fixture.lease.commonGitDirectory, [
        "sibling",
      ]);
    const uncertain = async () => {
      expect(holders).toThrow();
      expect(verify()).toBe("unverified");
      await expect(record(fixture)).rejects.toThrow();
    };
    renameSync(file, join(dir, "original"));
    await uncertain();
    symlinkSync(join(dir, "missing"), file);
    await uncertain();
    renameSync(file, join(dir, "dangling"));
    writeFixture(dir, "gitdir", "corrupted\n");
    await uncertain();
    writeFixture(dir, "gitdir", previous);
    expect(verify()).toBe("verified");
    expect(holders().get("sibling")?.[0]?.checkout).toBe(sibling);
    writeFixture(dir, "gitdir", `${relative(dir, join(sibling, ".git"))}\n`);
    expect(holders().get("sibling")?.[0]?.checkout).toBe(sibling);
    expect(verify()).toBe("verified");
    expect(readReleaseInstallReceipts(fixture.lease)).toHaveLength(1);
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

  test("unreadable opening record cannot waive a required install", () => {
    const fixture = skillReleaseFixture();
    writeFixture(
      fixture.root,
      ".simple-changes.json",
      JSON.stringify(DEFAULT_POLICY)
    );
    git(fixture.root, ["commit", "-am", "Keyless target"]);
    // The opening policy differs from the pinned target policy. Fallback to
    // the latter can never replace evidence we know existed but cannot read.
    const lease = {
      ...fixture.lease,
      targetRevision: git(fixture.root, ["rev-parse", "HEAD"]),
    };
    const child = spawnSync(
      [
        process.execPath,
        "-e",
        `
const fs = require("node:fs");
const open = fs.openSync;
let hits = 0;
fs.openSync = (path, ...args) => {
  if (String(path).split(require("node:path").sep).join("/").endsWith("/opening-repository-kind/${lease.runId}.json")) {
    hits++;
    throw Object.assign(new Error("simulated read failure"), {code:"EIO"});
  }
  return open(path, ...args);
};
const install = await import(${JSON.stringify(releaseInstallModule)});
const result = install.releaseInstallDelivery(${JSON.stringify(lease)}, {source:"repository", value:{}}, true);
console.log(JSON.stringify({hits, result}));
`,
      ],
      { stderr: "pipe", stdout: "pipe" }
    );
    expect(child.exitCode).toBe(0);
    const { hits, result } = JSON.parse(child.stdout.toString());
    expect(hits).toBeGreaterThan(0);
    expect(result.deliveryStatus).toBe("unverified");
    expect(result.field.releaseInstall.openingRepositoryKind).toBe("unknown");
  });

  test("a failed policy lookup and lost listing cannot prove absence", () => {
    const fixture = skillReleaseFixture();
    const lease = {
      ...fixture.lease,
      runId: "run-without-record",
      targetRevision: fixture.release,
    };
    const check = runWithFakeGit(
      {
        body: `import * as install from ${JSON.stringify(releaseInstallModule)};
console.log(JSON.stringify(install.releaseInstallDelivery(${JSON.stringify(lease)}, {source:"repository", value:{}}, true)));`,
        failFlag: `${fixture.release}:.simple-changes.json`,
        failure: { exitCode: 1, stderr: "error: simulated failure" },
        flag: "ls-tree",
        lost: 2,
        mode: "empty",
      },
      (cleanup) => cleanups.push(cleanup)
    );
    expect(check.reply).toMatchObject({
      deliveryStatus: "unverified",
      field: { releaseInstall: { openingRepositoryKind: "unknown" } },
    });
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
    expect(kindAt(absent, "cat-file")).toEqual({ value: "unknown" });
    const legacyLease = {
      ...fixture.lease,
      runId: "run-without-record",
      targetRevision: absent,
    };
    const delivery = `install.releaseInstallDelivery(${JSON.stringify(legacyLease)}, {source:"repository", value:{}}, true).deliveryStatus`;
    const proof = "cat-file --batch-check=%(objectname)";
    expect(inChild(delivery, proof, 0).reply).toEqual({ value: "verified" });
    expect(inChild(delivery, proof, 1, "first-line")).toEqual({
      remaining: 0,
      reply: { value: "unverified" },
    });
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

describe("release install proofs read real history", () => {
  // Git with replacement refs and grafts ignored, as the merge gate reads.
  const realGit = (cwd: string, args: string[]) =>
    decoder
      .decode(
        spawnSync(["git", "-C", cwd, ...args], {
          env: {
            ...process.env,
            GIT_GRAFT_FILE: "/dev/null/no-grafts",
            GIT_NO_REPLACE_OBJECTS: "1",
          },
          stderr: "pipe",
          stdout: "pipe",
        }).stdout
      )
      .trim();
  const REPLACED_GUIDE = "# Replaced guide\n";

  test("a replace ref never records another commit's tree as the tag's", async () => {
    const fixture = skillReleaseFixture();
    const taggedTree = git(fixture.root, [
      "rev-parse",
      `${fixture.release}:skills/demo`,
    ]);
    const standIn = commitWithFile(
      fixture.root,
      fixture.base,
      fixture.release,
      "skills/demo/references/guide.md",
      REPLACED_GUIDE,
      [`${fixture.release}^`]
    );
    git(fixture.root, ["replace", fixture.release, standIn]);
    // An install of the stand-in's bytes is not the tagged release.
    writeFixture(fixture.install, "references/guide.md", REPLACED_GUIDE);
    await expect(record(fixture)).rejects.toThrow(
      "is not byte for byte the tagged skill tree: changed references/guide.md"
    );
    expect(readReleaseInstallReceipts(fixture.lease)).toEqual([]);
    // The tagged bytes record the tagged tree, the replace ref still there.
    installCopy(fixture.install);
    const { receipt } = await record(fixture);
    expect(receipt.tag.commit).toBe(fixture.release);
    expect(receipt.skill.tree).toBe(taggedTree);
    expect(
      realGit(fixture.root, ["rev-parse", `${standIn}:skills/demo`])
    ).not.toBe(taggedTree);
  });

  test("a graft never puts a tag off the target on it", async () => {
    const fixture = skillReleaseFixture();
    // A release commit beside `main`, tagged, whose skill bytes differ.
    const side = commitWithFile(
      fixture.root,
      fixture.base,
      fixture.release,
      "skills/demo/references/guide.md",
      REPLACED_GUIDE,
      [`${fixture.release}^`]
    );
    git(fixture.root, ["tag", "v2.0.0", side]);
    const parent = git(fixture.root, ["rev-parse", `${fixture.release}^`]);
    writeFixture(
      fixture.lease.commonGitDirectory,
      "info/grafts",
      `${fixture.release} ${parent} ${side}\n`
    );
    writeFixture(fixture.install, "references/guide.md", REPLACED_GUIDE);
    await expect(record(fixture, { tag: "v2.0.0" })).rejects.toThrow(
      `Tag v2.0.0 (${side}) is not on`
    );
    expect(readReleaseInstallReceipts(fixture.lease)).toEqual([]);
    // The tagged release on `main` still records, the graft still there.
    installCopy(fixture.install);
    const { receipt } = await record(fixture);
    expect(receipt.tag.commit).toBe(fixture.release);
  });

  test("a replace ref never changes the kind a committed opening policy names", () => {
    const fixture = skillReleaseFixture();
    const keyless = `${JSON.stringify(DEFAULT_POLICY, null, 2)}\n`;
    const kind = () =>
      openingRepositoryKind({
        commonGitDirectory: fixture.lease.commonGitDirectory,
        primaryCheckout: fixture.root,
        runId: "run-without-record",
        targetRevision: fixture.release,
      });
    // A stand-in that drops the key, shown in the opening target's place.
    const replaced = commitWithFile(
      fixture.root,
      fixture.base,
      fixture.release,
      ".simple-changes.json",
      keyless,
      [`${fixture.release}^`]
    );
    git(fixture.root, ["replace", fixture.release, replaced]);
    expect(kind()).toBe("skill");
    git(fixture.root, ["replace", "-d", fixture.release]);
    expect(kind()).toBe("skill");
  });
});

test("a moved linked checkout is not a release install even with a stale gitdir backlink", async () => {
  const fixture = skillReleaseFixture();
  const original = join(fixture.base, "registered");
  const moved = join(fixture.base, "moved");
  const installPath = join(moved, "skills", "demo");
  installCopy(installPath);
  await record(fixture, { installPath });
  const status = () =>
    releaseInstallDelivery(
      deliveryLease(fixture),
      {
        source: "repository",
        value: { ...DEFAULT_POLICY, repositoryKind: "skill" },
      },
      true
    ).deliveryStatus;
  expect(status()).toBe("verified");
  renameSync(moved, join(fixture.base, "former-install"));
  git(fixture.root, ["worktree", "add", "-q", "--detach", original, "v1.0.0"]);
  renameSync(original, moved);
  expect(resolve(moved, git(moved, ["rev-parse", "--git-common-dir"]))).toBe(
    fixture.lease.commonGitDirectory
  );
  const attempt = await record(fixture, { installPath }).then(
    () => "recorded",
    () => "refused"
  );
  expect({ attempt, delivery: status() }).toEqual({
    attempt: "refused",
    delivery: "unverified",
  });
  expect(readReleaseInstallReceipts(fixture.lease)).toHaveLength(1);
});

test("a separate repository holding a real install remains eligible; unreadable identity does not", async () => {
  const fixture = skillReleaseFixture();
  const other = join(fixture.base, "another-repo");
  const installPath = join(other, "skills", "demo");
  git(fixture.root, ["init", "-q", other]);
  installCopy(installPath);
  await record(fixture, { installPath });
  const verify = () =>
    releaseInstallDelivery(
      deliveryLease(fixture),
      {
        source: "repository",
        value: { ...DEFAULT_POLICY, repositoryKind: "skill" },
      },
      true
    ).deliveryStatus;
  expect(verify()).toBe("verified");
  renameSync(join(other, ".git"), join(other, "former-git"));
  writeFixture(other, ".git", "gitdir: missing\n");
  expect(verify()).toBe("unverified");
  await expect(record(fixture, { installPath })).rejects.toThrow();
  expect(readReleaseInstallReceipts(fixture.lease)).toHaveLength(1);
});

test("a stalled smoke check stops without revealing output or recording an install", async () => {
  const fixture = skillReleaseFixture();
  const started = Date.now();
  let failure = "";
  try {
    await record(fixture, {
      smoke: [
        process.execPath,
        "-e",
        "console.log('unpublished-marker');setTimeout(()=>{},60_000)",
      ],
      smokeTimeoutMs: 1000,
    });
  } catch (error) {
    failure = (error as Error).message;
  }
  expect(Date.now() - started).toBeLessThan(30_000);
  expect(failure).toContain(
    process.platform === "win32"
      ? "could not run"
      : "did not finish within 1000 ms"
  );
  expect(failure).not.toContain("unpublished-marker");
  expect(readReleaseInstallReceipts(fixture.lease)).toEqual([]);
});
test("a caller cannot extend the release smoke deadline", async () => {
  const fixture = skillReleaseFixture();
  await expect(record(fixture, { smokeTimeoutMs: 600_001 })).rejects.toThrow(
    "Invalid release smoke deadline"
  );
  expect(readReleaseInstallReceipts(fixture.lease)).toEqual([]);
});
