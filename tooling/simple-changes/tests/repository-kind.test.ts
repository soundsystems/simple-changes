import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "bun";
import { inspectInitialization } from "../../../skills/simple-changes/scripts/lib/initialization.ts";
import {
  DEFAULT_POLICY,
  loadPersonalPolicy,
  loadPolicy,
  parsePolicyRequest,
  repositoryKindOf,
  withSavedUnaskedSettings,
} from "../../../skills/simple-changes/scripts/lib/policy.ts";
import { validateSchema } from "../../../skills/simple-changes/scripts/lib/schema.ts";
import {
  createTestRepository,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(testDirectory, "../../..");
const cliPath = resolve(
  repositoryRoot,
  "skills/simple-changes/scripts/simple-changes.ts"
);
const decoder = new TextDecoder();

const fixtures: TestRepository[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const fixture of fixtures) {
    fixture.cleanup();
  }
  fixtures.length = 0;
  for (const directory of directories) {
    rmSync(directory, { force: true, recursive: true });
  }
  directories.length = 0;
});

const policyText = (extra: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ ...DEFAULT_POLICY, ...extra }, null, 2)}\n`;

const repositoryWithPolicy = (
  extra: Record<string, unknown> = {}
): TestRepository => {
  const fixture = createTestRepository();
  fixtures.push(fixture);
  writeFixture(fixture.root, ".simple-changes.json", policyText(extra));
  return fixture;
};

const initializeJson = (repository: string): Record<string, unknown> => {
  const result = spawnSync(
    [
      process.execPath,
      cliPath,
      "initialize",
      "--mode",
      "preview",
      "--json",
      "--repo",
      repository,
    ],
    { stderr: "pipe", stdout: "pipe" }
  );
  expect(result.exitCode).toBe(0);
  return JSON.parse(decoder.decode(result.stdout)) as Record<string, unknown>;
};

describe("repository kind", () => {
  test("the policy schema accepts each kind and nothing else", () => {
    for (const repositoryKind of ["application", "skill", "library"]) {
      expect(
        validateSchema("repo-policy", { ...DEFAULT_POLICY, repositoryKind })
      ).toMatchObject({ repositoryKind });
    }
    for (const repositoryKind of ["app", "Skill", "", null, 1]) {
      expect(() =>
        validateSchema("repo-policy", { ...DEFAULT_POLICY, repositoryKind })
      ).toThrow("repo-policy");
    }
  });

  test("a policy without the key keeps today's behavior exactly", () => {
    const fixture = repositoryWithPolicy();
    const loaded = loadPolicy(fixture.root);
    expect(loaded.source).toBe("repository");
    expect("repositoryKind" in loaded.value).toBe(false);
    expect(repositoryKindOf(loaded)).toBeNull();
    expect("repositoryKind" in DEFAULT_POLICY).toBe(false);
    expect(initializeJson(fixture.root).repositoryKind).toBeNull();
  });

  test("initialize reports the kind the repository's own policy names", () => {
    for (const repositoryKind of ["application", "skill", "library"]) {
      const fixture = repositoryWithPolicy({ repositoryKind });
      expect(repositoryKindOf(loadPolicy(fixture.root))).toBe(
        repositoryKind as "skill"
      );
      const report = initializeJson(fixture.root);
      expect(report.repositoryKind).toBe(repositoryKind);
      expect(() => validateSchema("initialization", report)).not.toThrow();
    }
  });

  test("only the repository's own policy names a kind", () => {
    const directory = mkdtempSync(join(tmpdir(), "simple-changes-kind-"));
    directories.push(directory);
    const personalPath = join(directory, "preferences.json");
    writeFixture(
      directory,
      "preferences.json",
      policyText({ repositoryKind: "skill" })
    );
    const personal = loadPersonalPolicy(personalPath);
    expect(personal.source).toBe("user");
    expect(personal.value.repositoryKind).toBe("skill");
    expect(repositoryKindOf(personal)).toBeNull();
    expect(
      inspectInitialization("preview", {
        path: personalPath,
        source: "user",
        value: personal.value,
      }).repositoryKind
    ).toBeNull();
    expect(
      inspectInitialization("preview", {
        path: null,
        source: "default",
        value: DEFAULT_POLICY,
      }).repositoryKind
    ).toBeNull();
    // A run-only request is never saved policy, so it cannot name one.
    expect(() =>
      parsePolicyRequest(
        JSON.stringify({ ...DEFAULT_POLICY, repositoryKind: "skill" })
      )
    ).toThrow("repositoryKind can only be saved repository policy");
  });

  test("a setup rewrite keeps the saved kind and guard", () => {
    const fixture = repositoryWithPolicy({
      execGuard: ["bun", "guard.ts"],
      repositoryKind: "skill",
    });
    const path = join(fixture.root, ".simple-changes.json");
    const rebuilt = withSavedUnaskedSettings(path, {
      ...DEFAULT_POLICY,
      questions: "always",
    });
    expect(rebuilt).toMatchObject({
      execGuard: ["bun", "guard.ts"],
      questions: "always",
      repositoryKind: "skill",
    });
    const plain = repositoryWithPolicy();
    expect(
      "repositoryKind" in
        withSavedUnaskedSettings(
          join(plain.root, ".simple-changes.json"),
          DEFAULT_POLICY
        )
    ).toBe(false);
  });

  test("this repository does not commit the key before its forks read it", () => {
    // Older runtimes refuse an unknown policy key, so the key waits until
    // every fork that reads this repository runs 0.34.0 or later.
    const policy = JSON.parse(
      readFileSync(join(repositoryRoot, ".simple-changes.json"), "utf8")
    ) as Record<string, unknown>;
    expect("repositoryKind" in policy).toBe(false);
  });
});

const normalized = (path: string): string =>
  readFileSync(join(repositoryRoot, path), "utf8").replace(/\s+/gu, " ");

describe("repository kind guidance", () => {
  test("setup and policy defines the key and its rollout rule", () => {
    const setup = normalized(
      "skills/simple-changes/references/setup-and-policy.md"
    );
    for (const rule of [
      "`repositoryKind` is optional. It says what delivery means for the repository:",
      "`library`: reserved. It is accepted and reported, and behaves like `application` for now.",
      "Without `repositoryKind`, the repository keeps today's inferred behavior exactly; no existing policy needs an edit.",
      "Like `execGuard`, it is read only from the repository's `.simple-changes.json`: personal preferences and `--policy-request` never supply one, and setup and `acknowledge-update` keep a saved value unchanged.",
      "`initialize --json` reports it as `repositoryKind`, or `null` when the repository names none.",
      "A run keeps the kind it opened under: `loop start` records it beside the run's state, and finalization applies the stricter of that kind and the current one, so a policy edit during the run, even one the run ships, never removes the `skill` rule.",
      "A run without that record, such as one opened before 0.34.0, uses the policy committed at its opening target.",
      "Only a policy Git shows is absent there, or one without the key, names no kind; a policy or kind that cannot be read, including one whose lookup fails, counts as `skill`.",
      "It never grants push, merge, tag, install, publish, or deploy authority, and it never skips review.",
      "Runtimes older than 0.34.0 reject a policy that names `repositoryKind` as an unknown field, because the policy schema is closed. Commit the key only after every Simple Changes copy that reads the repository, including repository forks, runs 0.34.0 or later.",
    ]) {
      expect(setup).toContain(rule);
    }
  });

  test("deployments defines the skill release install receipt", () => {
    const deployments = normalized(
      "skills/simple-changes/references/deployments.md"
    );
    for (const rule of [
      'except that a repository whose policy names `repositoryKind: "skill"` also needs its [install receipt](#skill-releases).',
      "a run reports delivery `verified` only with a release install receipt for the release that contains everything the run delivered.",
      "Installing a release is an outward step that needs the user's approval, like a merge or a tag. It is never part of `loop finalize`, which finishes without one.",
      "`release-install` writes nothing to the install.",
      "the installed copy holds exactly the files of the tag's `--skill-path` directory, byte for byte, with no file missing or extra, and the `--smoke` command, a JSON argv run in the installed copy, exits 0 and leaves the copy unchanged.",
      "The command runs as given, but the receipt, the output, and any refusal show only its plainly safe arguments: the program, as given apart from any `password=`-style value or URL credentials in it, then bare flags such as `--skill-dir` and plain words or paths such as `check` or `scripts/simple-changes.ts`.",
      "Every other argument shows as `[REDACTED]`, including any with `=`, `:`, a space, or a quote, an option with its value attached (`-pVALUE`), and the argument after a one-letter option or an option whose name suggests a credential, such as `--token`.",
      "So does a bare flag or a plain word or path that may hold a credential: one that the CLI's credential redaction for error messages would change, or one that, split at `/`, `.`, `_`, `-`, `@`, and `+` into runs of letters and digits, has any of these:",
      "- a run of 16 or more, whatever its mix;",
      "- a run of 8 or more that mixes upper case, lower case, and digits, or that switches at least 3 times from a letter to a digit, a digit to a letter, or lower case to upper case;",
      "- at least 8 such switches across all its runs;",
      "- at its start or right after a separator, a known credential prefix: `ghp`, `gho`, `ghu`, `ghs`, `ghr`, `github_pat`, `glpat`, `gldt`, `glrt`, `glptt`, `glcbt`, `xoxa`, `xoxb`, `xoxp`, `xoxr`, or `xoxs` followed by `_` or `-`; `sk`, `pk`, or `rk`, then `live` or `test`, each followed by `_` or `-`; `npm_`, `pypi-`, `hf_`, `AIza`, `ya29.`, or a JWT's `eyJ`; or `AKIA` or `ASIA` followed by a capital letter or digit.",
      "It cannot tell every credential from a word, so give the smoke command any credential it needs through the environment it inherits, never its argv.",
      "The smoke command's output is shown only redacted: it is captured, never passed through, a passing command's is not shown, and a failing command's refusal shows the first and last 8 KiB of each stream, in whole lines, with every redacted argument, URL credentials, and likely credentials replaced by `[REDACTED]`.",
      "`release-install` reads the tag, its tree, and the target's history as Git stores them, ignoring replacement refs and any graft file, and so does finalization, so a `git replace` or graft left from local inspection never stands in for the tagged tree or its ancestry.",
      "The install, followed through any link, must lie outside every worktree of this repository and its Git directory, whose files are the repository's, not an install's; finalization checks that again.",
      "`--approved-by` names who approved the install; it records that approval and grants none.",
      "Forks pinned to an older release are follow-ups, not part of this delivery: each fork ships under its own repository's policy.",
      "A pending fork sync never counts against delivery.",
    ]) {
      expect(deployments).toContain(rule);
    }
  });

  test("CONTRIBUTING states that a release ships under the previous version", () => {
    const contributing = normalized("CONTRIBUTING.md");
    for (const rule of [
      "## A release ships under the previous version",
      "The run that releases a version uses the installed previous version, so:",
      "A change to the loop cannot be used by the run that releases it.",
      "A release that changes a state format must stay readable by the previous CLI, which runs the release and every fork still pinned to it.",
      "Add it to this repository's `.simple-changes.json` only after every copy that reads the repository, including downstream forks, runs a release that accepts it. `repositoryKind` waits for that reason.",
    ]) {
      expect(contributing).toContain(rule);
    }
  });

  test("the README security model lists what release-install touches", () => {
    const readme = normalized("README.md");
    for (const rule of [
      "**Release install receipts.**",
      "`release-install` reads every file of the installed copy named by `--install`, outside every checkout and the Git directory, and runs the `--smoke` argv once in that directory with the CLI's environment",
      "It writes only its receipt under `.git/simple-changes/`, never the install, and records and prints only the smoke argv's plainly safe arguments, redacting every other one.",
      "It captures the command's output and shows it only redacted, when the command fails.",
      "It refuses an install inside any worktree of the repository or its Git directory, runs the smoke command without a shell in its own process group, and records nothing unless the copy matched the tag both before and after the smoke command.",
    ]) {
      expect(readme).toContain(rule);
    }
  });

  test("cleanup and completion reports the install in the finalization receipt", () => {
    const cleanup = normalized(
      "skills/simple-changes/references/cleanup-and-completion.md"
    );
    for (const rule of [
      "the finalization receipt also carries `releaseInstall`.",
      "the current `repositoryKind` and the `openingRepositoryKind` (`unknown` when unreadable)",
      "In a skill repository, `deliveryStatus` is `verified` only when `releaseInstall.status` is `verified`: the tag still names the recorded commit, whose `--skill-path` directory is still the recorded tree, that commit contains the run's shipment outcome and is on the target, and the installed copy still matches the receipt byte for byte.",
      "A missing or stale install never blocks closing and never keeps a delivered source's claim; report it so the user can finish it.",
      "Record the install before finalizing, because a closed run cannot record one.",
      "Each fork in `forkSyncs.pending` is reported by path and pin as a follow-up and never counts against delivery.",
    ]) {
      expect(cleanup).toContain(rule);
    }
  });
});
