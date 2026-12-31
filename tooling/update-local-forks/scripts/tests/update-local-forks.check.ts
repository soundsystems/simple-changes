#!/usr/bin/env bun

import {
  afterEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
// biome-ignore lint/performance/noNamespaceImport: mock.module must stand in for every node:fs export.
import * as fs from "node:fs";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { spawnSync } from "bun";
import {
  applyForkPlan,
  discover,
  type ForkPlan,
  inspectFork,
  inspectSource,
  intentionalOmissions,
  openUpstream,
  type PlanEntry,
  planForkUpdate,
  releaseWindow,
  rewriteLiteral,
} from "../../../../skills/update-local-forks/scripts/update-local-forks.ts";

const skillRoot = resolve(
  import.meta.dir,
  "../../../../skills/update-local-forks"
);
const cliPath = join(skillRoot, "scripts", "update-local-forks.ts");
const decoder = new TextDecoder();
setDefaultTimeout(120_000);
let scratch: string[] = [];

afterEach(() => {
  for (const directory of scratch) {
    rmSync(directory, { force: true, recursive: true });
  }
  scratch = [];
});

const git = (cwd: string, args: string[]): string => {
  const result = spawnSync(["git", "-C", cwd, ...args], {
    stderr: "pipe",
    stdout: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${decoder.decode(result.stderr)}`
    );
  }
  return decoder.decode(result.stdout).trim();
};

const write = (root: string, relativePath: string, contents: string): void => {
  const path = join(root, relativePath);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, contents);
};

interface Fixture {
  base: string;
  fork: string;
  pin: string;
  release: string;
  source: string;
  upstream: string;
}

/** A CLI whose documented and answered command surfaces both list `commands`. */
const cliSource = (commands: string[]): string => {
  const help = commands.map(
    (command) => `  simple-changes ${command} [--json]`
  );
  const cases = commands.map(
    (command) => `    case "${command}":\n      return 0;`
  );
  return [
    "const HELP = `Usage:",
    ...help,
    "`;",
    "",
    "export const executeCommand = (command: string): number => {",
    "  switch (command) {",
    ...cases,
    "    default:",
    "      return 2;",
    "  }",
    "};",
    "",
  ].join("\n");
};

const OMISSION_RECORD = [
  "# Acme fork maintenance",
  "",
  "## Intentional omissions",
  "",
  "- `references/deployments.md`: Acme deploys through its own pipeline.",
  "- `references/signatures.md`: Acme proposals carry no agent signatures.",
  "",
].join("\n");

const PINNED_COMMANDS = ["help", "initialize", "loop", "worktree"];
const RELEASED_COMMANDS = [...PINNED_COMMANDS, "prune"];

/**
 * Build a tiny canonical repository with two commits: the pin the fork was
 * cut from, and a later release. The installed source is the release tree.
 * The fork uses the runtime-directory layout, edits prose, drops one
 * reference, and keeps its own test script pinning upstream literals.
 */
const createFixture = (): Fixture => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "update-local-forks-")));
  scratch.push(base);
  const upstream = join(base, "upstream");
  mkdirSync(upstream);
  git(upstream, ["init", "-q", "-b", "main"]);
  git(upstream, ["config", "user.name", "Fixture"]);
  git(upstream, ["config", "user.email", "fixture@example.invalid"]);
  const skill = "skills/simple-changes";
  write(
    upstream,
    `${skill}/SKILL.md`,
    "---\nname: simple-changes\n---\n\n# Simple Changes\n\nIntro line.\n\n## Rules\n\nRule one.\n"
  );
  write(
    upstream,
    `${skill}/SPEC.md`,
    "# Spec\n\n- guarantee a\n- guarantee b\n"
  );
  write(
    upstream,
    `${skill}/CHANGELOG.md`,
    "# Changelog\n\n## 0.1.0 - 2026-01-01\n\n- first\n"
  );
  write(upstream, `${skill}/references/sync.md`, "# Sync\n\nStep one.\n");
  write(
    upstream,
    `${skill}/references/deployments.md`,
    "# Deployments\n\nDeploy carefully.\n"
  );
  write(upstream, `${skill}/references/obsolete.md`, "# Obsolete\n");
  write(
    upstream,
    `${skill}/scripts/lib/guidance-updates.ts`,
    "export const CURRENT_GUIDANCE_VERSION = 1;\n"
  );
  write(upstream, `${skill}/scripts/lib/core.ts`, "export const core = 1;\n");
  write(
    upstream,
    `${skill}/scripts/simple-changes.ts`,
    cliSource(PINNED_COMMANDS)
  );
  write(
    upstream,
    `${skill}/evals/schemas/policy.schema.json`,
    '{"version":1}\n'
  );
  git(upstream, ["add", "."]);
  git(upstream, [
    "commit",
    "-q",
    "-m",
    "chore(release): Publish Simple Changes 0.1.0",
  ]);
  const pin = git(upstream, ["rev-parse", "HEAD"]);

  // The fork: runtime layout, its own prose, one reference omitted, a
  // fork-only wrapper and test script pinning upstream literals.
  const fork = join(
    base,
    "Developer",
    "project",
    "skills",
    "acme-simple-changes"
  );
  mkdirSync(fork, { recursive: true });
  git(join(base, "Developer", "project"), ["init", "-q", "-b", "main"]);
  write(
    fork,
    "SKILL.md",
    `---\nname: acme-simple-changes\n---\n\n# Acme Simple Changes\n\nForked from \`simple-changes\` @ \`${pin}\`. Acme-specific deltas: GitLab only.\n\nIntro line.\n\n## Rules\n\nRule one.\n\n## Acme rules\n\nAlways sign.\n`
  );
  write(
    fork,
    "SPEC.md",
    "# Spec\n\n- guarantee a\n- guarantee b\n- acme guarantee\n"
  );
  write(fork, "references/sync.md", "# Sync\n\nStep one.\n");
  write(fork, "references/obsolete.md", "# Obsolete\n");
  write(
    fork,
    "runtime/scripts/lib/guidance-updates.ts",
    "export const CURRENT_GUIDANCE_VERSION = 1;\n"
  );
  write(fork, "runtime/scripts/lib/core.ts", "export const core = 1;\n");
  write(fork, "runtime/scripts/simple-changes.ts", cliSource(PINNED_COMMANDS));
  write(fork, "runtime/evals/schemas/policy.schema.json", '{"version":1}\n');
  write(
    fork,
    "scripts/simple-changes-runtime.sh",
    '#!/bin/sh\nexec bun runtime/scripts/simple-changes.ts "$@"\n'
  );
  write(
    fork,
    "scripts/test.sh",
    `#!/bin/sh\ngrep -q 'Forked from \`simple-changes\` @ \`${pin}\`' SKILL.md\ngrep -q 'CURRENT_GUIDANCE_VERSION = 1' runtime/scripts/lib/guidance-updates.ts\ngrep -q 'Simple Changes 0.1.0' notes.md\n`
  );
  write(fork, "notes.md", "Bundled Simple Changes 0.1.0.\n");
  // The fork records why it leaves out two upstream references; without the
  // record, a changed or new upstream reference holds the pin.
  write(fork, "references/fork-maintenance.md", OMISSION_RECORD);

  // The release: prose edited on other lines, spec appended, a runtime file
  // changed, a new runtime file, a reference removed, a new reference, a
  // guidance bump, and a new changelog entry.
  write(
    upstream,
    `${skill}/SKILL.md`,
    "---\nname: simple-changes\n---\n\n# Simple Changes\n\nIntro line, revised.\n\n## Rules\n\nRule one.\n"
  );
  write(
    upstream,
    `${skill}/SPEC.md`,
    "# Spec\n\n- guarantee a\n- guarantee b\n- guarantee c\n"
  );
  write(
    upstream,
    `${skill}/CHANGELOG.md`,
    "# Changelog\n\n## 0.2.0 - 2026-02-01\n\n- second\n\n## 0.1.0 - 2026-01-01\n\n- first\n"
  );
  write(
    upstream,
    `${skill}/references/deployments.md`,
    "# Deployments\n\nDeploy very carefully.\n"
  );
  write(upstream, `${skill}/references/signatures.md`, "# Signatures\n");
  rmSync(join(upstream, skill, "references", "obsolete.md"));
  write(
    upstream,
    `${skill}/scripts/lib/guidance-updates.ts`,
    "export const CURRENT_GUIDANCE_VERSION = 2;\n"
  );
  write(upstream, `${skill}/scripts/lib/core.ts`, "export const core = 2;\n");
  write(
    upstream,
    `${skill}/scripts/simple-changes.ts`,
    cliSource(RELEASED_COMMANDS)
  );
  write(
    upstream,
    `${skill}/scripts/lib/extra.ts`,
    "export const extra = true;\n"
  );
  git(upstream, ["add", "-A"]);
  git(upstream, [
    "commit",
    "-q",
    "-m",
    "chore(release): Publish Simple Changes 0.2.0",
  ]);
  const release = git(upstream, ["rev-parse", "HEAD"]);

  const source = join(base, "global", "skills", "simple-changes");
  mkdirSync(source, { recursive: true });
  cpSync(join(upstream, skill), source, { recursive: true });
  return { base, fork, pin, release, source, upstream };
};

const changelogThrough = (...versions: string[]): string =>
  [
    "# Changelog",
    "",
    ...versions.flatMap((version) => [
      `## ${version} - 2026-01-01`,
      "",
      "- notes",
      "",
    ]),
  ].join("\n");

/** Commit packaged-skill files on the upstream's current branch. */
const commitPackage = (
  upstream: string,
  message: string,
  files: Record<string, string>
): string => {
  for (const [path, contents] of Object.entries(files)) {
    write(upstream, `skills/simple-changes/${path}`, contents);
  }
  git(upstream, ["add", "-A"]);
  git(upstream, ["commit", "-q", "-m", message]);
  return git(upstream, ["rev-parse", "HEAD"]);
};

/** Install the upstream's current packaged tree as a separate source. */
const installSnapshot = (fixture: Fixture, name: string): string => {
  const destination = join(fixture.base, "installs", name, "simple-changes");
  cpSync(join(fixture.upstream, "skills/simple-changes"), destination, {
    recursive: true,
  });
  return destination;
};

/**
 * Run `body` while `directory` also lists one file named by raw `name` bytes,
 * as a filesystem that keeps any name would; APFS refuses names that are not
 * valid UTF-8, so `node:fs` is mocked. Byte listings return the raw name, text
 * listings decode it as Node does, and the raw path reads `contents`.
 */
const withRawName = <T>(
  directory: string,
  name: Buffer,
  contents: string,
  body: () => T
): T => {
  const real = {
    lstatSync: fs.lstatSync,
    readdirSync: fs.readdirSync,
    readFileSync: fs.readFileSync,
    statSync: fs.statSync,
  };
  // Kept outside every tree a plan walks.
  const store = mkdtempSync(join(tmpdir(), "update-local-forks-raw-name-"));
  const backing = join(store, "contents");
  writeFileSync(backing, contents);
  const rawPath = Buffer.concat([
    Buffer.from(`${directory.split(sep).join("/")}/`),
    name,
  ]);
  const resolveRaw = (path: unknown): unknown =>
    path instanceof Uint8Array &&
    Buffer.from(
      path.map((byte) => (sep === "\\" && byte === 92 ? 47 : byte))
    ).equals(rawPath)
      ? backing
      : path;
  const listsDirectory = (path: unknown): boolean =>
    (path instanceof Uint8Array ? Buffer.from(path).toString() : String(path))
      .split(sep)
      .join("/") === directory.split(sep).join("/");
  const redirect =
    (original: (...args: never[]) => unknown) =>
    (path: unknown, ...rest: unknown[]): unknown =>
      (original as (...args: unknown[]) => unknown)(resolveRaw(path), ...rest);
  const listDirectory = (path: unknown, options?: unknown): unknown[] => {
    const entries = (real.readdirSync as (...args: unknown[]) => unknown[])(
      path,
      options
    );
    if (!listsDirectory(path)) {
      return entries;
    }
    const { encoding, withFileTypes } = (options ?? {}) as {
      encoding?: string;
      withFileTypes?: boolean;
    };
    const decoded = new TextDecoder().decode(name);
    if (encoding === "buffer") {
      return [...entries, name];
    }
    return [
      ...entries,
      withFileTypes
        ? {
            isDirectory: () => false,
            isFile: () => true,
            isSymbolicLink: () => false,
            name: decoded,
            parentPath: directory,
          }
        : decoded,
    ];
  };
  mock.module("node:fs", () => ({
    ...fs,
    lstatSync: redirect(real.lstatSync),
    readdirSync: listDirectory,
    readFileSync: redirect(real.readFileSync),
    statSync: redirect(real.statSync),
  }));
  try {
    return body();
  } finally {
    mock.module("node:fs", () => ({ ...fs, ...real }));
    rmSync(store, { force: true, recursive: true });
  }
};

/**
 * Run `body` on a filesystem where writing `from` lands on `to`, as when two
 * names alias one file; `node:fs` is mocked, as in withRawName.
 */
const withWriteAlias = <T>(from: string, to: string, body: () => T): T => {
  const real = fs.writeFileSync;
  mock.module("node:fs", () => ({
    ...fs,
    writeFileSync: (path: unknown, ...rest: unknown[]): unknown =>
      (real as (...args: unknown[]) => unknown)(
        String(path) === from ? to : path,
        ...rest
      ),
  }));
  try {
    return body();
  } finally {
    mock.module("node:fs", () => ({ ...fs, writeFileSync: real }));
  }
};

/**
 * Run `body` on a filesystem where exclusively creating `taken` fails, as when
 * the name aliases a file that already exists; `node:fs` is mocked.
 */
const withTakenName = <T>(taken: string, body: () => T): T => {
  const real = fs.openSync;
  mock.module("node:fs", () => ({
    ...fs,
    openSync: (path: unknown, ...rest: unknown[]): unknown => {
      if (String(path) === taken) {
        throw Object.assign(new Error(`EEXIST: ${taken}`), { code: "EEXIST" });
      }
      return (real as (...args: unknown[]) => unknown)(path, ...rest);
    },
  }));
  try {
    return body();
  } finally {
    mock.module("node:fs", () => ({ ...fs, openSync: real }));
  }
};

/**
 * The 0.25.0 shape: release 0.3.0 is prepared on a side branch, review fixes
 * land after the release-prep commit without touching the changelog, main
 * moves on outside the package, and a merge brings the fixed tree onto main.
 */
const releaseThroughSideBranch = (fixture: Fixture) => {
  const { upstream } = fixture;
  git(upstream, ["checkout", "-q", "-b", "release-0.3.0"]);
  const entry = commitPackage(
    upstream,
    "chore(release): Prepare Simple Changes 0.3.0",
    {
      "CHANGELOG.md": changelogThrough("0.3.0", "0.2.0", "0.1.0"),
      "scripts/lib/core.ts": "export const core = 3;\n",
    }
  );
  const entrySource = installSnapshot(fixture, "entry");
  commitPackage(upstream, "fix(core): Address the first review", {
    "scripts/lib/core.ts": "export const core = 31;\n",
  });
  const sideTip = commitPackage(
    upstream,
    "fix(core): Address the second review",
    {
      "scripts/lib/core.ts": "export const core = 32;\n",
    }
  );
  git(upstream, ["checkout", "-q", "main"]);
  write(upstream, "README.md", "# Upstream\n");
  git(upstream, ["add", "-A"]);
  git(upstream, ["commit", "-q", "-m", "docs: Add a readme"]);
  git(upstream, [
    "merge",
    "-q",
    "--no-ff",
    "-m",
    "Merge branch 'release-0.3.0' into 'main'",
    "release-0.3.0",
  ]);
  const merge = git(upstream, ["rev-parse", "HEAD"]);
  return {
    entry,
    entrySource,
    merge,
    released: installSnapshot(fixture, "released"),
    sideTip,
  };
};

const CARRIED_FILES = {
  "references/focused-units.md": [
    "# Focused units",
    "",
    "Finish, end, or archive a run that",
    "recorded an override only with Simple Changes 0.2.0 or later: an older runtime",
    "still reads its lease but ignores the override file.",
    "",
  ].join("\n"),
  "references/lease.md": [
    "# Lease",
    "",
    "Simple Changes 0.2.0 reads the override file before the lease.",
    "",
  ].join("\n"),
  "scripts/lib/release.ts": 'export const RELEASE = "Simple Changes 0.2.0";\n',
};

/**
 * The 0.25.0 to 0.25.1 re-pin: an in-place fork cut from a 0.2.0 commit that
 * adds the carried references, and a 0.3.0 release that changes only the
 * runtime, so the fork carries those references across the update unchanged.
 */
const repinFixture = (
  forkFiles: (pin: string) => Record<string, string>
): Fixture => {
  const fixture = createFixture();
  const pin = commitPackage(
    fixture.upstream,
    "docs: Add the override notes",
    CARRIED_FILES
  );
  const fork = join(
    fixture.base,
    "Developer",
    "repin",
    "skills",
    "acme-simple-changes"
  );
  cpSync(join(fixture.upstream, "skills/simple-changes"), fork, {
    recursive: true,
  });
  write(
    fork,
    "SKILL.md",
    `---\nname: acme-simple-changes\n---\n\n# Acme Simple Changes\n\nForked from \`simple-changes\` @ \`${pin}\`. Acme-specific deltas: none.\n\nIntro line, revised.\n\n## Rules\n\nRule one.\n`
  );
  for (const [path, contents] of Object.entries(forkFiles(pin))) {
    write(fork, path, contents);
  }
  const release = commitPackage(
    fixture.upstream,
    "chore(release): Publish Simple Changes 0.3.0",
    {
      "CHANGELOG.md": changelogThrough("0.3.0", "0.2.0", "0.1.0"),
      "scripts/lib/core.ts": "export const core = 3;\n",
    }
  );
  return {
    ...fixture,
    fork,
    pin,
    release,
    source: installSnapshot(fixture, "repin"),
  };
};

/** The fixture fork's SKILL.md with `intro` in place of upstream's intro. */
const acmeSkill = (pin: string, intro: string): string =>
  `---\nname: acme-simple-changes\n---\n\n# Acme Simple Changes\n\nForked from \`simple-changes\` @ \`${pin}\`. Acme-specific deltas: GitLab only.\n\n${intro}\n\n## Rules\n\nRule one.\n`;

/**
 * A release whose SKILL.md rewrites the same intro the fork rewrote, so the
 * fork's SKILL.md, which carries the pin, conflicts. SPEC.md conflicts too.
 */
const skillConflictFixture = (): Fixture => {
  const fixture = createFixture();
  writeFileSync(
    join(fixture.fork, "SKILL.md"),
    acmeSkill(fixture.pin, "Fork intro.")
  );
  writeFileSync(
    join(fixture.upstream, "skills/simple-changes/SKILL.md"),
    "---\nname: simple-changes\n---\n\n# Simple Changes\n\nUpstream intro.\n\n## Rules\n\nRule one.\n"
  );
  git(fixture.upstream, ["add", "."]);
  git(fixture.upstream, ["commit", "-q", "-m", "conflicting release"]);
  cpSync(join(fixture.upstream, "skills/simple-changes"), fixture.source, {
    force: true,
    recursive: true,
  });
  return fixture;
};

/** Merge both of skillConflictFixture's sidecars by hand and delete them. */
const mergeSkillConflictByHand = (fixture: Fixture): void => {
  writeFileSync(
    join(fixture.fork, "SKILL.md"),
    acmeSkill(fixture.pin, "Upstream intro.\n\nFork intro.")
  );
  writeFileSync(
    join(fixture.fork, "SPEC.md"),
    "# Spec\n\n- guarantee a\n- guarantee b\n- guarantee c\n- acme guarantee\n"
  );
  rmSync(join(fixture.fork, "SKILL.md.upstream-merge"));
  rmSync(join(fixture.fork, "SPEC.md.upstream-merge"));
};

/** The line numbers an entry lists as version literals to change by hand. */
const listedLines = (entry: PlanEntry | undefined): number[] =>
  [...(entry?.reason ?? "").matchAll(/\bline (\d+): /gu)].map((match) =>
    Number(match[1])
  );

describe("update-local-forks", () => {
  test("discovers installed sources and forks, flagging linked worktrees", () => {
    const fixture = createFixture();
    const project = join(fixture.base, "Developer", "project");
    git(project, ["config", "user.name", "Fixture"]);
    git(project, ["config", "user.email", "f@example.invalid"]);
    git(project, ["add", "."]);
    git(project, ["commit", "-q", "-m", "fork"]);
    const linked = join(fixture.base, "linked");
    git(project, ["worktree", "add", "-q", linked]);

    const result = discover({ home: fixture.base, roots: [fixture.base] });
    const defaults = discover({ home: fixture.base, roots: [] });

    const sourcePaths = result.sources.map((source) => source.path);
    expect(sourcePaths).toContain(realpathSync(fixture.source));
    expect(
      result.sources.find(
        (source) => source.path === realpathSync(fixture.source)
      )
    ).toMatchObject({
      guidanceVersion: 2,
      version: "0.2.0",
    });
    const forks = result.forks.map((fork) => ({
      linked: fork.repository?.linkedWorktree ?? null,
      name: fork.name,
      path: fork.path,
    }));
    expect(forks).toContainEqual({
      linked: false,
      name: "acme-simple-changes",
      path: realpathSync(fixture.fork),
    });
    expect(forks).toContainEqual({
      linked: true,
      name: "acme-simple-changes",
      path: realpathSync(join(linked, "skills", "acme-simple-changes")),
    });
    expect(inspectFork(fixture.source)).toBeNull();
    expect(defaults.forks.map((fork) => fork.path)).toContain(
      realpathSync(fixture.fork)
    );
  });

  test("reports a fork-owned command gate that a new upstream command escapes", () => {
    const fixture = createFixture();
    // The shape that shipped broken: the wrapper refuses anything outside its
    // own allowlist, and the allowlist was written against the pinned surface.
    write(
      fixture.fork,
      "scripts/simple-changes-runtime.sh",
      [
        "#!/bin/sh",
        "# Bundled Simple Changes 0.1.0",
        'case "$1" in',
        "  help | initialize | loop | worktree) ;;",
        "  *)",
        "    echo 'error: this fork permits only initialize, loop and worktree' >&2",
        "    exit 64",
        "    ;;",
        "esac",
        'exec bun runtime/scripts/simple-changes.ts "$@"',
        "",
      ].join("\n")
    );

    const skillPath = join(fixture.fork, "SKILL.md");
    writeFileSync(
      skillPath,
      `${readFileSync(skillPath, "utf8")}\nBundled Simple Changes 0.1.0.\n`
    );

    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    const gate = plan.entries.find(
      (entry) => entry.forkPath === "scripts/simple-changes-runtime.sh"
    );

    expect(gate?.action).toBe("review");
    expect(gate?.reason).toContain("prune");
    // The vendored runtime still updates cleanly; only the gate is reported.
    expect(
      plan.entries.find(
        (entry) => entry.forkPath === "runtime/scripts/simple-changes.ts"
      )?.action
    ).toBe("update");
    const gateBefore = readFileSync(
      join(fixture.fork, "scripts/simple-changes-runtime.sh"),
      "utf8"
    );
    const skillBefore = readFileSync(join(fixture.fork, "SKILL.md"), "utf8");
    expect(applyForkPlan(plan).review).toContain(
      "scripts/simple-changes-runtime.sh"
    );
    expect(readFileSync(join(fixture.fork, "SKILL.md"), "utf8")).toBe(
      skillBefore
    );
    expect(
      readFileSync(
        join(fixture.fork, "runtime/scripts/simple-changes.ts"),
        "utf8"
      )
    ).toBe(cliSource(RELEASED_COMMANDS));
    expect(
      readFileSync(
        join(fixture.fork, "scripts/simple-changes-runtime.sh"),
        "utf8"
      )
    ).toBe(gateBefore);
    // A review entry is never written, so the gate keeps its own contents.
    expect(
      readFileSync(
        join(fixture.fork, "scripts/simple-changes-runtime.sh"),
        "utf8"
      )
    ).toContain("exit 64");
    expect(plan.pinUpdate.to).toBeNull();
    expect(plan.pinUpdate.reason).toContain("gate review");
    const repeated = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(repeated.pinUpdate.from).toBe(fixture.pin);
    expect(repeated.pinUpdate.to).toBeNull();
    expect(
      repeated.entries.find(
        (entry) => entry.forkPath === "scripts/simple-changes-runtime.sh"
      )?.action
    ).toBe("review");

    const gatePath = join(fixture.fork, "scripts/simple-changes-runtime.sh");
    writeFileSync(
      gatePath,
      readFileSync(gatePath, "utf8").replace(
        "loop | worktree)",
        "loop | worktree | prune)"
      )
    );
    const resolved = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(resolved.pinUpdate.to).toBe(fixture.release);
    // Only its version comment remains, listed for a maintainer.
    const resolvedGate = resolved.entries.find(
      (entry) => entry.forkPath === "scripts/simple-changes-runtime.sh"
    );
    expect(resolvedGate?.action).toBe("review");
    expect(resolvedGate?.reason).not.toContain("prune");
    expect(listedLines(resolvedGate)).toEqual([2]);
    applyForkPlan(resolved);
    expect(
      planForkUpdate({
        fork: fixture.fork,
        source: fixture.source,
        upstream: fixture.upstream,
      }).pinUpdate.from
    ).toBe(fixture.release);
  });

  test("does not mistake scattered command prose for a command gate", () => {
    const fixture = createFixture();
    // An eval suite names as many commands as an allowlist does, one per case.
    // Density, not the total, is what separates it from a gate.
    write(
      fixture.fork,
      "evals/evals.json",
      JSON.stringify(
        {
          cases: PINNED_COMMANDS.map((command) => ({
            expected: [`Holds the lease for the whole ${command} run.`],
            prompt: `Walk an agent through ${command} without inferring authority it was never granted.`,
          })),
        },
        null,
        2
      )
    );

    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    const byPath = Object.fromEntries(
      plan.entries.map((entry) => [entry.forkPath, entry.action])
    );

    expect(byPath["evals/evals.json"]).toBe("keep-fork-only");
    // The stock wrapper execs the runtime without enumerating any command, so
    // it gates nothing and the new upstream command is not its problem.
    expect(byPath["scripts/simple-changes-runtime.sh"]).toBe("keep-fork-only");
    // The note is listed only for its version literal, never as a gate.
    expect(byPath["notes.md"]).toBe("review");
  });

  test("plans and applies an update that keeps every fork delta", () => {
    const fixture = createFixture();
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });

    const byPath = Object.fromEntries(
      plan.entries.map((entry) => [entry.forkPath, entry.action])
    );
    expect(plan.source).toMatchObject({
      commit: fixture.release,
      commitVerified: true,
      version: "0.2.0",
    });
    expect(plan.pinUpdate).toMatchObject({
      from: fixture.pin,
      to: fixture.release,
    });
    expect(byPath).toMatchObject({
      "notes.md": "review",
      "references/deployments.md": "review",
      "references/obsolete.md": "delete",
      "references/signatures.md": "review",
      "references/sync.md": "current",
      "runtime/evals/schemas/policy.schema.json": "current",
      "runtime/scripts/lib/core.ts": "update",
      "runtime/scripts/lib/extra.ts": "add",
      "runtime/scripts/lib/guidance-updates.ts": "update",
      "SKILL.md": "merge",
      "SPEC.md": "conflict",
      "scripts/simple-changes-runtime.sh": "keep-fork-only",
      "scripts/test.sh": "review",
    });
    expect(
      plan.entries.find((entry) => entry.upstreamPath === "CHANGELOG.md")
        ?.action
    ).toBe("skip");
    // Only the pin moves; each version literal is listed with a suggestion.
    expect(plan.literalRewrites).toEqual([
      expect.objectContaining({
        forkPath: "scripts/test.sh",
        from: fixture.pin,
        to: fixture.release,
      }),
    ]);
    const entryAt = (path: string) =>
      plan.entries.find((candidate) => candidate.forkPath === path);
    expect(entryAt("scripts/test.sh")?.reason).toBe(
      "Update by hand each version literal that states the fork's current version, and keep a minimum or a past release as written: line 3: `grep -q 'CURRENT_GUIDANCE_VERSION = 1' runtime/scripts/lib/guidance-updates.ts` -> `grep -q 'CURRENT_GUIDANCE_VERSION = 2' runtime/scripts/lib/guidance-updates.ts`; line 4: `grep -q 'Simple Changes 0.1.0' notes.md` -> `grep -q 'Simple Changes 0.2.0' notes.md`. The plan still moves the pin in this file."
    );
    expect(entryAt("notes.md")?.reason).toBe(
      "Update by hand each version literal that states the fork's current version, and keep a minimum or a past release as written: line 1: `Bundled Simple Changes 0.1.0.` -> `Bundled Simple Changes 0.2.0.`."
    );

    const receipt = applyForkPlan(plan);

    expect(receipt.conflicts).toEqual(["SPEC.md"]);
    expect(receipt.deleted).toEqual(["references/obsolete.md"]);
    expect([...receipt.review].sort((a, b) => a.localeCompare(b))).toEqual([
      "notes.md",
      "references/deployments.md",
      "references/signatures.md",
      "scripts/test.sh",
    ]);
    const skill = readFileSync(join(fixture.fork, "SKILL.md"), "utf8");
    expect(skill).toContain(
      `Forked from \`simple-changes\` @ \`${fixture.release}\``
    );
    const sidecar = readFileSync(
      join(fixture.fork, "SPEC.md.upstream-merge"),
      "utf8"
    );
    expect(sidecar).toContain("<<<<<<< fork");
    expect(sidecar).toContain(">>>>>>> installed upstream");
    expect(skill).toContain("Intro line, revised.");
    expect(skill).toContain("## Acme rules");
    const spec = readFileSync(join(fixture.fork, "SPEC.md"), "utf8");
    expect(spec).toContain("acme guarantee");
    expect(spec).not.toContain("guarantee c");
    expect(
      readFileSync(join(fixture.fork, "runtime/scripts/lib/core.ts"), "utf8")
    ).toBe("export const core = 2;\n");
    expect(existsSync(join(fixture.fork, "runtime/scripts/lib/extra.ts"))).toBe(
      true
    );
    expect(existsSync(join(fixture.fork, "references/obsolete.md"))).toBe(
      false
    );
    expect(existsSync(join(fixture.fork, "references/signatures.md"))).toBe(
      false
    );
    const testScript = readFileSync(
      join(fixture.fork, "scripts/test.sh"),
      "utf8"
    );
    expect(testScript).toContain(fixture.release);
    expect(testScript).not.toContain(fixture.pin);
    expect(testScript).toContain("CURRENT_GUIDANCE_VERSION = 1");
    expect(testScript).toContain("'Simple Changes 0.1.0'");
    expect(readFileSync(join(fixture.fork, "notes.md"), "utf8")).toBe(
      "Bundled Simple Changes 0.1.0.\n"
    );

    // Until the sidecar is merged and deleted, the file stays a review item;
    // afterwards the plan is a no-op.
    const pending = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(pending.summary).toMatchObject({ conflict: 0, merge: 0, update: 0 });
    expect(
      pending.entries.find((entry) => entry.forkPath === "SPEC.md")
    ).toMatchObject({ action: "review" });
    expect(
      pending.entries.some((entry) =>
        entry.forkPath.endsWith(".upstream-merge")
      )
    ).toBe(false);
    writeFileSync(
      join(fixture.fork, "SPEC.md"),
      "# Spec\n\n- guarantee a\n- guarantee b\n- guarantee c\n- acme guarantee\n"
    );
    rmSync(join(fixture.fork, "SPEC.md.upstream-merge"));
    const settled = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(settled.summary).toMatchObject({
      add: 0,
      conflict: 0,
      delete: 0,
      merge: 0,
      omitted: 2,
      review: 0,
      update: 0,
    });
    expect(
      settled.entries.find((entry) => entry.forkPath === "SPEC.md")
    ).toMatchObject({ action: "keep-fork-delta" });
    expect(settled.literalRewrites).toEqual([]);
    expect(settled.pinUpdate.to).toBe(fixture.release);
    expect(settled.pinUpdate.reason).not.toContain("conflicts");
    expect(applyForkPlan(settled)).toMatchObject({
      pin: { from: fixture.release, to: fixture.release },
      written: [],
    });
  });

  test("holds the pin on a changed or new upstream reference the fork neither carries nor records", () => {
    const fixture = createFixture();
    rmSync(join(fixture.fork, "references/fork-maintenance.md"));
    // Without the SPEC.md conflict, the omissions alone block the update.
    write(fixture.fork, "SPEC.md", "# Spec\n\n- guarantee a\n- guarantee b\n");
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    const entry = (path: string) =>
      plan.entries.find((candidate) => candidate.forkPath === path);

    expect(entry("references/deployments.md")).toMatchObject({
      action: "unrecorded-omission",
    });
    expect(entry("references/deployments.md")?.reason).toStartWith(
      "Changed upstream, and the fork neither carries this reference"
    );
    expect(entry("references/signatures.md")?.reason).toStartWith(
      "New upstream, and the fork neither carries this reference"
    );
    expect(plan.summary["unrecorded-omission"]).toBe(2);
    expect(plan.summary.conflict).toBe(0);
    expect(plan.pinUpdate.to).toBeNull();
    expect(plan.pinUpdate.reason).toContain(
      "neither carries nor lists under Intentional omissions in references/fork-maintenance.md"
    );
    expect(entry("SKILL.md")).toMatchObject({ action: "review" });
    expect(entry("SKILL.md")?.reason).toContain(
      "every unrecorded reference omission"
    );
    // Runtime updates still apply while the pin waits.
    expect(entry("runtime/scripts/lib/core.ts")?.action).toBe("update");

    const planPath = join(fixture.base, "plan.json");
    const planned = spawnSync(
      [
        process.execPath,
        cliPath,
        "plan",
        "--fork",
        fixture.fork,
        "--source",
        fixture.source,
        "--upstream",
        fixture.upstream,
        "--json",
      ],
      { stderr: "pipe", stdout: "pipe" }
    );
    expect(planned.exitCode).toBe(3);
    writeFileSync(planPath, decoder.decode(planned.stdout));
    const skillBefore = readFileSync(join(fixture.fork, "SKILL.md"), "utf8");
    const applied = spawnSync(
      [process.execPath, cliPath, "apply", "--plan", planPath, "--json"],
      { stderr: "pipe", stdout: "pipe" }
    );
    expect(applied.exitCode).toBe(3);
    expect(JSON.parse(decoder.decode(applied.stdout))).toMatchObject({
      pin: { from: fixture.pin, to: null },
      unrecordedOmissions: [
        "references/deployments.md",
        "references/signatures.md",
      ],
    });
    expect(readFileSync(join(fixture.fork, "SKILL.md"), "utf8")).toBe(
      skillBefore
    );
    expect(existsSync(join(fixture.fork, "references/signatures.md"))).toBe(
      false
    );

    // Carry one reference and record the other: the pin advances.
    cpSync(
      join(fixture.source, "references/signatures.md"),
      join(fixture.fork, "references/signatures.md")
    );
    write(
      fixture.fork,
      "references/fork-maintenance.md",
      "## Intentional omissions\n\n- `references/deployments.md`: Acme deploys through its own pipeline.\n"
    );
    const resolved = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    const settled = (path: string) =>
      resolved.entries.find((candidate) => candidate.forkPath === path);
    expect(settled("references/signatures.md")?.action).toBe("current");
    expect(settled("references/deployments.md")).toMatchObject({
      action: "review",
    });
    expect(settled("references/deployments.md")?.reason).toContain(
      "records it as an intentional omission (Acme deploys through its own pipeline.)"
    );
    expect(resolved.summary["unrecorded-omission"]).toBe(0);
    expect(resolved.pinUpdate.to).toBe(fixture.release);
    expect(applyForkPlan(resolved)).toMatchObject({
      pin: { from: fixture.pin, to: fixture.release },
      unrecordedOmissions: [],
    });
  });

  test("reads omission records only from their section, outside code", () => {
    const fixture = createFixture();
    write(
      fixture.fork,
      "references/fork-maintenance.md",
      [
        "# Acme fork maintenance",
        "",
        "- `references/sync.md`: outside the section, so not a record.",
        "",
        "## Intentional omissions",
        "",
        "Record each omitted file like this:",
        "",
        "```md",
        "- `references/example.md`: an example inside a fence.",
        "```",
        "",
        "- `references/deployments.md`: Acme deploys through its own pipeline.",
        "- `references/providers/radicle.md` with no colon is not a record.",
        "- `references/empty.md`:",
        "",
        "### Notes",
        "",
        "* `references/nested.md`: a subsection still belongs to the section.",
        "",
        "## Sync history",
        "",
        "- `references/later.md`: after the section, so not a record.",
        "",
      ].join("\n")
    );
    expect([...intentionalOmissions(fixture.fork)]).toEqual([
      ["references/deployments.md", "Acme deploys through its own pipeline."],
      ["references/nested.md", "a subsection still belongs to the section."],
    ]);
    rmSync(join(fixture.fork, "references/fork-maintenance.md"));
    expect(intentionalOmissions(fixture.fork).size).toBe(0);
  });

  test("refuses to apply a plan after the fork changed and refuses an unverified pin", () => {
    const fixture = createFixture();
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    writeFileSync(
      join(fixture.fork, "runtime/scripts/lib/core.ts"),
      "export const core = 99;\n"
    );
    expect(() => applyForkPlan(plan)).toThrow(
      "changed after the plan was made"
    );

    // Drift the installed source away from the release tree: the pin stays.
    writeFileSync(
      join(fixture.source, "SPEC.md"),
      "# Spec\n\n- edited locally\n"
    );
    const drifted = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(drifted.pinUpdate.to).toBeNull();
    expect(drifted.source.commitVerified).toBe(false);
    expect(
      drifted.literalRewrites.some((rewrite) => rewrite.to === fixture.release)
    ).toBe(false);
  });

  test("pins the merge that brought review fixes after the release entry onto main", () => {
    const fixture = createFixture();
    const { entry, entrySource, merge, released, sideTip } =
      releaseThroughSideBranch(fixture);
    // The side-branch tip and the merge carry the same packaged tree; only
    // the merge is on main's first-parent history.
    expect(
      git(fixture.upstream, ["rev-parse", `${sideTip}:skills/simple-changes`])
    ).toBe(
      git(fixture.upstream, ["rev-parse", `${merge}:skills/simple-changes`])
    );

    const plan = planForkUpdate({
      fork: fixture.fork,
      source: released,
      upstream: fixture.upstream,
    });
    expect(plan.source).toMatchObject({
      commit: merge,
      commitVerified: true,
      version: "0.3.0",
    });
    expect(plan.pinUpdate).toMatchObject({ from: fixture.pin, to: merge });
    expect(plan.pinUpdate.reason).toBe(
      `byte-identical tree at ${merge.slice(0, 12)}, after the 0.3.0 release entry ${entry.slice(0, 12)} on main`
    );
    expect(plan.literalRewrites.some((rewrite) => rewrite.to === merge)).toBe(
      true
    );

    // A tree that only the side branch carries still pins, to that commit,
    // which main reaches through the merge.
    const atEntry = planForkUpdate({
      fork: fixture.fork,
      source: entrySource,
      upstream: fixture.upstream,
    });
    expect(atEntry.source).toMatchObject({
      commit: entry,
      commitVerified: true,
    });
    expect(atEntry.pinUpdate.to).toBe(entry);
    expect(atEntry.pinUpdate.reason).toContain(
      "on a branch merged into main; no first-parent commit of main carries that tree"
    );

    expect(applyForkPlan(plan).pin).toEqual({ from: fixture.pin, to: merge });
    expect(readFileSync(join(fixture.fork, "SKILL.md"), "utf8")).toContain(
      `Forked from \`simple-changes\` @ \`${merge}\``
    );
  });

  test("keeps pinning the release entry itself when the installed source matches it", () => {
    const fixture = createFixture();
    const entry = commitPackage(
      fixture.upstream,
      "chore(release): Prepare Simple Changes 0.3.0",
      {
        "CHANGELOG.md": changelogThrough("0.3.0", "0.2.0", "0.1.0"),
        "scripts/lib/core.ts": "export const core = 3;\n",
      }
    );
    const atEntry = installSnapshot(fixture, "entry");
    commitPackage(fixture.upstream, "fix(core): Address review", {
      "scripts/lib/core.ts": "export const core = 31;\n",
    });

    const plan = planForkUpdate({
      fork: fixture.fork,
      source: atEntry,
      upstream: fixture.upstream,
    });
    expect(plan.source).toMatchObject({
      commit: entry,
      commitVerified: true,
      version: "0.3.0",
    });
    expect(plan.pinUpdate).toEqual({
      from: fixture.pin,
      reason: "byte-identical tree",
      to: entry,
    });
  });

  test("finds a release the packaged changelog later trimmed out of its window", () => {
    const fixture = createFixture();
    // Later releases package only their recent window, so 0.2.0's heading
    // leaves the packaged changelog; the release tree itself never changes.
    const trim = commitPackage(
      fixture.upstream,
      "chore(release): Prepare Simple Changes 0.3.0",
      {
        "CHANGELOG.md": changelogThrough("0.3.0"),
        "scripts/lib/core.ts": "export const core = 3;\n",
      }
    );
    commitPackage(
      fixture.upstream,
      "chore(release): Prepare Simple Changes 0.4.0",
      {
        "CHANGELOG.md": changelogThrough("0.4.0"),
        "scripts/lib/core.ts": "export const core = 4;\n",
      }
    );
    expect(
      git(fixture.upstream, [
        "log",
        "--format=%H",
        "-S## 0.2.0 ",
        "main",
        "--",
        "skills/simple-changes/CHANGELOG.md",
      ]).split("\n")
    ).toEqual([trim, fixture.release]);

    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(plan.source).toMatchObject({
      commit: fixture.release,
      commitVerified: true,
      version: "0.2.0",
    });
    expect(plan.pinUpdate).toEqual({
      from: fixture.pin,
      reason: "byte-identical tree",
      to: fixture.release,
    });

    // An unverified search still names the release entry, never the trim.
    writeFileSync(
      join(fixture.source, "scripts/lib/core.ts"),
      "export const core = 99;\n"
    );
    const unverified = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(unverified.source).toMatchObject({
      commit: fixture.release,
      commitVerified: false,
    });
    expect(unverified.pinUpdate.to).toBeNull();
  });

  test("never bumps the pin when no commit after the release entry matches", () => {
    const fixture = createFixture();
    const { entry, merge, released } = releaseThroughSideBranch(fixture);
    writeFileSync(
      join(released, "scripts/lib/core.ts"),
      "export const core = 99;\n"
    );

    const plan = planForkUpdate({
      fork: fixture.fork,
      source: released,
      upstream: fixture.upstream,
    });
    expect(plan.source).toMatchObject({
      commit: entry,
      commitVerified: false,
      version: "0.3.0",
    });
    expect(plan.pinUpdate.to).toBeNull();
    // The entry, both review fixes, and the merge; main's own readme commit
    // does not descend from the entry.
    expect(plan.pinUpdate.reason).toBe(
      "The installed source is not byte-identical to any of the 4 commit(s) on main from the 0.3.0 release entry up to the next release entry; the pin will not be bumped."
    );
    expect(
      plan.literalRewrites.some(
        (rewrite) => rewrite.to === merge || rewrite.to === entry
      )
    ).toBe(false);
  });

  test("stops reading commits at the next release entry", () => {
    const fixture = createFixture();
    const { upstream } = fixture;
    const entry = commitPackage(
      upstream,
      "chore(release): Prepare Simple Changes 0.3.0",
      {
        "CHANGELOG.md": changelogThrough("0.3.0", "0.2.0", "0.1.0"),
        "scripts/lib/core.ts": "export const core = 3;\n",
      }
    );
    const fix = commitPackage(upstream, "fix(core): Address review", {
      "scripts/lib/core.ts": "export const core = 31;\n",
    });
    commitPackage(upstream, "chore(release): Prepare Simple Changes 0.4.0", {
      "CHANGELOG.md": changelogThrough("0.4.0", "0.3.0", "0.2.0", "0.1.0"),
    });
    for (let index = 0; index < 20; index += 1) {
      commitPackage(upstream, `fix(core): Follow up ${index}`, {
        "scripts/lib/core.ts": `export const core = ${40 + index};\n`,
      });
    }
    const handle = openUpstream({ upstream });

    const bounded = releaseWindow(handle, entry, "main", "0.3.0");
    expect(bounded.commits).toEqual([entry, fix]);
    // The entry, the fix, and the 0.4.0 entry that bounds them; none of the
    // twenty commits after it is read.
    expect(bounded.examined).toBe(3);

    // A branch cut from the window and merged after the next release entry
    // still joins it: the walk stays open while any child is undecided.
    git(upstream, ["checkout", "-q", "-b", "late", fix]);
    const late = commitPackage(upstream, "fix(core): Land a late fix", {
      "scripts/lib/late.ts": "export const late = true;\n",
    });
    git(upstream, ["checkout", "-q", "main"]);
    git(upstream, ["merge", "-q", "--no-ff", "-m", "Merge late", "late"]);
    const open = releaseWindow(handle, entry, "main", "0.3.0");
    expect([...open.commits].sort()).toEqual([entry, fix, late].sort());
  });

  test("proves byte identity on raw bytes, never decoded text", () => {
    const fixture = createFixture();
    const { upstream } = fixture;
    const path = "scripts/lib/bytes.txt";
    // A truncated four-byte sequence is invalid UTF-8 that decodes to one
    // replacement character, whose own encoding is just as long: the two
    // files have the same size and decode alike, but differ byte for byte.
    const released = Buffer.from([0x61, 0xf0, 0x9f, 0x92, 0x0a]);
    const lookalike = Buffer.from([0x61, 0xef, 0xbf, 0xbd, 0x0a]);
    expect(new TextDecoder().decode(released)).toBe(
      new TextDecoder().decode(lookalike)
    );
    writeFileSync(join(upstream, "skills/simple-changes", path), released);
    git(upstream, ["add", "-A"]);
    git(upstream, ["commit", "-q", "-m", "fix(core): Ship a byte fixture"]);
    const fix = git(upstream, ["rev-parse", "HEAD"]);
    const exact = installSnapshot(fixture, "exact");
    const lookalikeSource = installSnapshot(fixture, "lookalike");
    writeFileSync(join(lookalikeSource, path), lookalike);

    const plan = planForkUpdate({
      fork: fixture.fork,
      source: lookalikeSource,
      upstream,
    });
    expect(plan.source).toMatchObject({
      commit: fixture.release,
      commitVerified: false,
    });
    expect(plan.pinUpdate.to).toBeNull();
    // The release's own bytes, invalid UTF-8 included, still prove it.
    expect(
      planForkUpdate({ fork: fixture.fork, source: exact, upstream }).source
    ).toMatchObject({ commit: fix, commitVerified: true });
  });

  test("applies invalid UTF-8 byte for byte and moves only the pin", () => {
    const fixture = createFixture();
    const { upstream } = fixture;
    const skill = join(upstream, "skills/simple-changes");
    const truncated = Buffer.from([0xf0, 0x9f, 0x92]);
    const bytes = (...parts: (string | Buffer)[]): Buffer =>
      Buffer.concat(
        parts.map((part) =>
          typeof part === "string" ? Buffer.from(part) : part
        )
      );
    // A new runtime file (add), a runtime file the fork left alone (update),
    // and a SKILL.md line the fork's own edits surround (merge).
    const added = bytes("a", truncated, "\n");
    const updated = bytes("export const core = 3; // ", truncated, "\n");
    writeFileSync(join(skill, "scripts/lib/bytes.txt"), added);
    writeFileSync(join(skill, "scripts/lib/core.ts"), updated);
    const [before, after] = readFileSync(join(skill, "SKILL.md"), "utf8").split(
      "Intro line, revised."
    );
    const revised = bytes("Intro line, revised ", truncated, ".");
    writeFileSync(
      join(skill, "SKILL.md"),
      bytes(before ?? "", revised, after ?? "")
    );
    git(upstream, ["add", "-A"]);
    git(upstream, ["commit", "-q", "-m", "fix(core): Ship raw bytes"]);
    const shipped = git(upstream, ["rev-parse", "HEAD"]);
    const source = installSnapshot(fixture, "shipped");
    // A fork-owned note that names the old pin and release beside invalid UTF-8.
    const note = (pinned: string): Buffer =>
      bytes(
        `Built on ${pinned} `,
        truncated,
        ".\nBundled Simple Changes 0.1.0 ",
        truncated,
        ".\n"
      );
    writeFileSync(join(fixture.fork, "notes.md"), note(fixture.pin));

    const plan = planForkUpdate({ fork: fixture.fork, source, upstream });
    expect(plan.pinUpdate.to).toBe(shipped);
    // Apply a saved plan, as the CLI does.
    applyForkPlan(JSON.parse(JSON.stringify(plan)));

    const forkFile = (path: string): Buffer =>
      readFileSync(join(fixture.fork, path));
    expect(forkFile("runtime/scripts/lib/bytes.txt").toString("hex")).toBe(
      added.toString("hex")
    );
    expect(forkFile("runtime/scripts/lib/core.ts").toString("hex")).toBe(
      updated.toString("hex")
    );
    const forkSkill = forkFile("SKILL.md");
    expect(forkSkill.includes(revised)).toBe(true);
    expect(forkSkill.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
    expect(forkSkill.toString("latin1")).toContain(
      `Forked from \`simple-changes\` @ \`${shipped}\``
    );
    expect(forkSkill.toString("latin1")).toContain("## Acme rules");
    expect(forkFile("notes.md").toString("hex")).toBe(
      note(shipped).toString("hex")
    );
    // The saved plan carries those bytes as base64, never as decoded text.
    const entry = (path: string) =>
      plan.entries.find((candidate) => candidate.forkPath === path);
    expect(entry("runtime/scripts/lib/bytes.txt")).toMatchObject({
      action: "add",
      contentBase64: added.toString("base64"),
    });
    expect(entry("runtime/scripts/lib/core.ts")).toMatchObject({
      action: "update",
      contentBase64: updated.toString("base64"),
    });
    expect(entry("SKILL.md")?.action).toBe("merge");
    expect(entry("SKILL.md")?.content).toBeUndefined();
    // The listed line shows the text those bytes hold.
    expect(entry("notes.md")?.reason).toContain(
      "line 2: `Bundled Simple Changes 0.1.0 \uFFFD.` -> `Bundled Simple Changes 0.2.0 \uFFFD.`"
    );
  });

  test("never verifies a release tree that names a path that is not valid UTF-8", () => {
    const fixture = createFixture();
    const { upstream } = fixture;
    const skill = "skills/simple-changes";
    // A valid non-ASCII name verifies exactly as before.
    write(upstream, `${skill}/scripts/lib/café.txt`, "same\n");
    git(upstream, ["add", "-A"]);
    git(upstream, ["commit", "-q", "-m", "fix(core): Ship a named fixture"]);
    const named = git(upstream, ["rev-parse", "HEAD"]);
    const exact = installSnapshot(fixture, "exact");
    // The same name spelled with a combining accent is a different path.
    const decomposed = installSnapshot(fixture, "decomposed");
    rmSync(join(decomposed, "scripts/lib/café.txt"));
    writeFileSync(join(decomposed, "scripts/lib/cafe\u0301.txt"), "same\n");
    expect(
      readdirSync(join(decomposed, "scripts/lib"), { encoding: "buffer" }).map(
        (raw) => Buffer.from(raw).toString("hex")
      )
    ).toContain(Buffer.from("cafe\u0301.txt").toString("hex"));
    // Git keeps any filename bytes. F0 9F 92 is a truncated sequence that
    // decodes to the replacement character, whose own encoding EF BF BD
    // names a different file; macOS cannot create the first, so it goes
    // straight into the index.
    const truncated = Buffer.from([0xf0, 0x9f, 0x92]);
    const blob = git(upstream, [
      "hash-object",
      "-w",
      join(upstream, skill, "scripts/lib/café.txt"),
    ]);
    const indexed = spawnSync(
      ["git", "-C", upstream, "update-index", "--add", "-z", "--index-info"],
      {
        stderr: "pipe",
        stdin: Buffer.concat([
          Buffer.from(`100644 ${blob}\t${skill}/scripts/lib/`),
          truncated,
          Buffer.from(".txt\0"),
        ]),
        stdout: "pipe",
      }
    );
    expect(indexed.exitCode).toBe(0);
    git(upstream, [
      "commit",
      "-q",
      "-m",
      "fix(core): Ship a raw-named fixture",
    ]);
    const rawNamed = git(upstream, ["rev-parse", "HEAD"]);
    const lookalike = installSnapshot(fixture, "lookalike");
    writeFileSync(
      join(lookalike, `scripts/lib/${new TextDecoder().decode(truncated)}.txt`),
      "same\n"
    );
    const hex = Buffer.concat([
      Buffer.from("scripts/lib/"),
      truncated,
      Buffer.from(".txt"),
    ]).toString("hex");

    const plan = planForkUpdate({
      fork: fixture.fork,
      source: lookalike,
      upstream,
    });
    expect(plan.source).toMatchObject({
      commit: fixture.release,
      commitVerified: false,
    });
    expect(plan.pinUpdate.to).toBeNull();
    expect(plan.pinUpdate.reason).toContain(
      `A path that is not valid UTF-8 is never verified, and ${rawNamed.slice(0, 12)} names path bytes ${hex}.`
    );
    expect(
      planForkUpdate({ fork: fixture.fork, source: decomposed, upstream })
        .source.commitVerified
    ).toBe(false);
    expect(
      planForkUpdate({ fork: fixture.fork, source: exact, upstream }).source
    ).toMatchObject({ commit: named, commitVerified: true });
  });

  test("refuses to plan a source or fork that holds a path that is not valid UTF-8", () => {
    const fixture = createFixture();
    const { upstream } = fixture;
    const name = Buffer.concat([
      Buffer.from([0xf0, 0x9f, 0x92]),
      Buffer.from(".txt"),
    ]);
    const hex = Buffer.concat([Buffer.from("scripts/"), name]).toString("hex");
    // The release ships scripts/<F0 9F 92>.txt, straight into the index.
    const contents = join(fixture.base, "contents.txt");
    writeFileSync(contents, "same\n");
    const blob = git(upstream, ["hash-object", "-w", contents]);
    const indexed = spawnSync(
      ["git", "-C", upstream, "update-index", "--add", "-z", "--index-info"],
      {
        stderr: "pipe",
        stdin: Buffer.concat([
          Buffer.from(`100644 ${blob}\tskills/simple-changes/scripts/`),
          name,
          Buffer.from("\0"),
        ]),
        stdout: "pipe",
      }
    );
    expect(indexed.exitCode).toBe(0);
    git(upstream, ["commit", "-q", "-m", "fix(core): Ship a raw-named file"]);
    // An exact install of that release, on a filesystem that keeps the name.
    const exact = installSnapshot(fixture, "exact");
    const skillBefore = readFileSync(join(fixture.fork, "SKILL.md"), "utf8");

    withRawName(join(exact, "scripts"), name, "same\n", () => {
      expect(() =>
        planForkUpdate({ fork: fixture.fork, source: exact, upstream })
      ).toThrow(
        `The installed source at ${realpathSync(exact)} holds path bytes that are not valid UTF-8 (hex ${hex}); planning cannot carry such a file, so it refuses.`
      );
    });
    withRawName(join(fixture.fork, "scripts"), name, "fork\n", () => {
      expect(() =>
        planForkUpdate({
          fork: fixture.fork,
          source: fixture.source,
          upstream,
        })
      ).toThrow(
        `The fork at ${realpathSync(fixture.fork)} holds path bytes that are not valid UTF-8 (hex ${hex})`
      );
    });
    // No plan, so no pin moved and nothing was written or left out silently.
    expect(readFileSync(join(fixture.fork, "SKILL.md"), "utf8")).toBe(
      skillBefore
    );
    expect(
      planForkUpdate({ fork: fixture.fork, source: fixture.source, upstream })
        .pinUpdate.to
    ).toBe(fixture.release);
  });

  test("bounds the search at the next release entry", () => {
    const fixture = createFixture();
    const { upstream } = fixture;
    const entry = commitPackage(
      upstream,
      "chore(release): Prepare Simple Changes 0.3.0",
      {
        "CHANGELOG.md": changelogThrough("0.3.0", "0.2.0", "0.1.0"),
        "scripts/lib/core.ts": "export const core = 3;\n",
      }
    );
    const fix = commitPackage(upstream, "fix(core): Address review", {
      "scripts/lib/core.ts": "export const core = 31;\n",
    });
    const fixed = installSnapshot(fixture, "fixed");
    commitPackage(upstream, "chore(release): Prepare Simple Changes 0.4.0", {
      "CHANGELOG.md": changelogThrough("0.4.0", "0.3.0", "0.2.0", "0.1.0"),
      "scripts/lib/core.ts": "export const core = 4;\n",
    });
    // Backing out the 0.4.0 entry restores the 0.3.0 changelog but keeps
    // 0.4.0 work: a tree no 0.3.0 release ever shipped.
    const backedOut = commitPackage(
      upstream,
      "revert: Back out the 0.4.0 entry",
      { "CHANGELOG.md": changelogThrough("0.3.0", "0.2.0", "0.1.0") }
    );
    const hybrid = installSnapshot(fixture, "hybrid");

    const beforeNext = planForkUpdate({
      fork: fixture.fork,
      source: fixed,
      upstream,
    });
    expect(beforeNext.source).toMatchObject({
      commit: fix,
      commitVerified: true,
    });
    expect(beforeNext.pinUpdate.reason).toContain(
      `after the 0.3.0 release entry ${entry.slice(0, 12)} on main`
    );

    const pastNext = planForkUpdate({
      fork: fixture.fork,
      source: hybrid,
      upstream,
    });
    expect(pastNext.source).toMatchObject({
      commit: entry,
      commitVerified: false,
      version: "0.3.0",
    });
    expect(pastNext.source.commit).not.toBe(backedOut);
    expect(pastNext.pinUpdate.to).toBeNull();
    expect(pastNext.pinUpdate.reason).toContain(
      "any of the 2 commit(s) on main from the 0.3.0 release entry up to the next release entry"
    );
  });

  test("applies an earlier plan's text digests to valid UTF-8 and refuses them otherwise", () => {
    // Earlier releases hashed each fork file's decoded text, not its bytes.
    const textDigest = (path: string): string =>
      createHash("sha256").update(readFileSync(path, "utf8")).digest("hex");
    const savedEarlier = (fork: string, plan: ForkPlan): ForkPlan => {
      const saved = structuredClone(plan);
      for (const entry of saved.entries) {
        if (entry.forkDigest !== null) {
          entry.forkDigest = textDigest(join(fork, entry.forkPath));
        }
      }
      for (const rewrite of saved.literalRewrites) {
        rewrite.forkDigest = textDigest(join(fork, rewrite.forkPath));
      }
      return saved;
    };

    // Every file valid UTF-8: the earlier digests are the same, so it applies.
    const valid = createFixture();
    const validPlan = planForkUpdate({
      fork: valid.fork,
      source: valid.source,
      upstream: valid.upstream,
    });
    const earlier = savedEarlier(valid.fork, validPlan);
    expect(earlier).toEqual(validPlan);
    expect(applyForkPlan(earlier).pin).toEqual({
      from: valid.pin,
      to: valid.release,
    });

    // A fork note that is not valid UTF-8: the text digest no longer matches
    // its bytes, so apply refuses the plan as stale instead of writing.
    const invalid = createFixture();
    const notePath = join(invalid.fork, "notes.md");
    const note = Buffer.concat([
      Buffer.from(`Built on ${invalid.pin} `),
      Buffer.from([0xf0, 0x9f, 0x92]),
      Buffer.from(".\n"),
    ]);
    writeFileSync(notePath, note);
    const invalidPlan = planForkUpdate({
      fork: invalid.fork,
      source: invalid.source,
      upstream: invalid.upstream,
    });
    expect(
      invalidPlan.literalRewrites.some(
        (rewrite) => rewrite.forkPath === "notes.md"
      )
    ).toBe(true);
    expect(() =>
      applyForkPlan(savedEarlier(invalid.fork, invalidPlan))
    ).toThrow("notes.md changed after the plan was made; re-run plan.");
    expect(readFileSync(notePath).toString("hex")).toBe(note.toString("hex"));
    // Planning again gives a plan that applies.
    applyForkPlan(invalidPlan);
    expect(readFileSync(notePath).toString("hex")).toBe(
      Buffer.concat([
        Buffer.from(`Built on ${invalid.release} `),
        Buffer.from([0xf0, 0x9f, 0x92]),
        Buffer.from(".\n"),
      ]).toString("hex")
    );
  });

  test("updates and then deletes a non-ASCII-named file after it became the pin", () => {
    const fixture = createFixture();
    const { upstream } = fixture;
    const release = (version: string, files: Record<string, string>) => {
      const commit = commitPackage(
        upstream,
        `chore(release): Publish Simple Changes ${version}`,
        {
          "CHANGELOG.md": changelogThrough(
            ...["0.5.0", "0.4.0", "0.3.0", "0.2.0", "0.1.0"].filter(
              (candidate) => candidate <= version
            )
          ),
          ...files,
        }
      );
      return { commit, source: installSnapshot(fixture, version) };
    };
    const updateTo = (source: string) => {
      const plan = planForkUpdate({ fork: fixture.fork, source, upstream });
      return { plan, receipt: applyForkPlan(JSON.parse(JSON.stringify(plan))) };
    };
    const named = join(fixture.fork, "runtime/scripts/lib/café.txt");

    // 0.3.0 ships the file; updating to it makes 0.3.0 the pin.
    const first = release("0.3.0", { "scripts/lib/café.txt": "one\n" });
    expect(updateTo(first.source).receipt.pin.to).toBe(first.commit);
    expect(readFileSync(named, "utf8")).toBe("one\n");

    // Its pinned tree now names the file: 0.4.0 changes it.
    const second = release("0.4.0", { "scripts/lib/café.txt": "two\n" });
    const changed = updateTo(second.source);
    expect(
      changed.plan.entries.find(
        (entry) => entry.upstreamPath === "scripts/lib/café.txt"
      )
    ).toMatchObject({
      action: "update",
      forkPath: "runtime/scripts/lib/café.txt",
    });
    expect(changed.receipt.pin.to).toBe(second.commit);
    expect(readFileSync(named, "utf8")).toBe("two\n");

    // 0.5.0 removes it, and the fork's unchanged copy goes too.
    rmSync(join(upstream, "skills/simple-changes/scripts/lib/café.txt"));
    const third = release("0.5.0", {});
    const removed = updateTo(third.source);
    expect(removed.receipt.deleted).toEqual(["runtime/scripts/lib/café.txt"]);
    expect(removed.receipt.pin.to).toBe(third.commit);
    expect(existsSync(named)).toBe(false);
  });

  test("rejects a saved plan whose base64 content is not strict base64", () => {
    const fixture = createFixture();
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    const corePath = join(fixture.fork, "runtime/scripts/lib/core.ts");
    const coreBefore = readFileSync(corePath, "utf8");
    const withBase64 = (value: string) => {
      const edited = structuredClone(plan);
      const entry = edited.entries.find(
        (candidate) => candidate.forkPath === "runtime/scripts/lib/core.ts"
      );
      if (!entry) {
        throw new Error("fixture plan lost its core.ts update");
      }
      Reflect.deleteProperty(entry, "content");
      entry.contentBase64 = value;
      return edited;
    };
    // "A" decodes to nothing; the rest are short, misplaced, or mis-padded,
    // or encode bytes in a form Buffer would not produce.
    for (const value of [
      "A",
      "AB",
      "ABC",
      "AB=",
      "A===",
      "Zm9v=",
      "Zm9vYg",
      "Zm9vYg=",
      "QR==",
      "Zm9=",
      "=Zm9",
      "Zm 9v",
      "Zm9v\n",
    ]) {
      expect({
        thrown: (() => {
          try {
            applyForkPlan(withBase64(value));
            return "applied";
          } catch (error) {
            return (error as Error).message;
          }
        })(),
        value,
      }).toEqual({ thrown: "The plan carries an invalid file entry.", value });
    }
    expect(readFileSync(corePath, "utf8")).toBe(coreBefore);

    const exact = Buffer.from("export const core = 2;\n");
    applyForkPlan(withBase64(exact.toString("base64")));
    expect(readFileSync(corePath).toString("hex")).toBe(exact.toString("hex"));
  });

  test("rejects hostile saved paths before writing outside the fork", () => {
    const fixture = createFixture();
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    const outside = join(fixture.base, "outside.txt");
    const hostile = structuredClone(plan);
    const [firstEntry] = hostile.entries;
    if (!firstEntry) {
      throw new Error("fixture plan unexpectedly has no entries");
    }
    firstEntry.forkPath = "../../../../outside.txt";
    firstEntry.content = "owned\n";

    expect(() => applyForkPlan(hostile)).toThrow("invalid file entry");
    expect(existsSync(outside)).toBe(false);

    const moved = structuredClone(plan);
    moved.fork.path = join(fixture.base, "Developer", "project");
    expect(() => applyForkPlan(moved)).toThrow("fork identity changed");
  });

  test("moves the pin and lists the release outside the fork's own records", () => {
    const fixture = createFixture();
    const { pin, release } = fixture;
    const recordPath = join(fixture.fork, "references/fork-maintenance.md");
    const rangeHeading = `## Sync 0.0.9 to 0.1.0 (\`aaaaaaa..${pin}\`)`;
    writeFileSync(
      recordPath,
      [
        readFileSync(recordPath, "utf8"),
        "## Current pin",
        "",
        `Pinned at \`${pin}\`, bundling Simple Changes 0.1.0.`,
        "",
        "```sh",
        `# History is not a heading inside a fence: ${pin}`,
        "```",
        "",
        "## History",
        "",
        "### Upstream 0.1.0",
        "",
        `- Pinned to \`${pin}\` with Simple Changes 0.1.0.`,
        "",
        rangeHeading,
        "",
        `- Adopted the runtime from \`${pin}\`.`,
        "",
      ].join("\n")
    );
    // A fork changelog is history even under an undated version heading.
    const forkChangelog =
      "# Changelog\n\n## 0.0.9\n\n- Bundled Simple Changes 0.1.0.\n";
    writeFileSync(join(fixture.fork, "CHANGELOG.md"), forkChangelog);
    const testScript = join(fixture.fork, "scripts/test.sh");
    writeFileSync(
      testScript,
      `${readFileSync(testScript, "utf8")}grep -Fq '${rangeHeading}' references/fork-maintenance.md\n`
    );

    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(
      plan.literalRewrites
        .filter(
          (rewrite) => rewrite.forkPath === "references/fork-maintenance.md"
        )
        .map((rewrite) => rewrite.to)
    ).toEqual([release]);
    expect(
      plan.literalRewrites.some(
        (rewrite) => rewrite.forkPath === "CHANGELOG.md"
      )
    ).toBe(false);
    // Only the current line is listed; the history and changelog are not.
    const noteLines = readFileSync(recordPath, "utf8").split("\n");
    expect(
      listedLines(
        plan.entries.find(
          (entry) => entry.forkPath === "references/fork-maintenance.md"
        )
      )
    ).toEqual([
      noteLines.indexOf(
        `Pinned at \`${pin}\`, bundling Simple Changes 0.1.0.`
      ) + 1,
    ]);
    expect(
      listedLines(
        plan.entries.find((entry) => entry.forkPath === "CHANGELOG.md")
      )
    ).toEqual([]);
    applyForkPlan(plan);
    expect(readFileSync(join(fixture.fork, "CHANGELOG.md"), "utf8")).toBe(
      forkChangelog
    );

    const record = readFileSync(recordPath, "utf8");
    expect(record).toContain(
      `Pinned at \`${release}\`, bundling Simple Changes 0.1.0.`
    );
    expect(record).toContain(
      `# History is not a heading inside a fence: ${release}`
    );
    expect(record).toContain(
      `- Pinned to \`${pin}\` with Simple Changes 0.1.0.`
    );
    expect(record).toContain(rangeHeading);
    expect(record).toContain(`- Adopted the runtime from \`${pin}\`.`);
    const script = readFileSync(testScript, "utf8");
    expect(script).toContain(`grep -Fq '${rangeHeading}'`);
    expect(script).toContain(`@ \`${release}\``);
  });

  test("keeps past release entries as written in every fork's history style", () => {
    const omissions = [
      "## Intentional omissions",
      "",
      "- `references/deployments.md`: Acme deploys through its own pipeline.",
      "- `references/signatures.md`: Acme proposals carry no agent signatures.",
      "",
    ];
    // Each note's `current` part states the pin and bundled release; its
    // `history` part records past updates and must survive the bump intact.
    const styles = (pin: string) => {
      const short = pin.slice(0, 7);
      return {
        // Top-level entries after an updating guide, as in Hashi's note.
        hashi: {
          current: [
            "# Fork maintenance",
            "",
            "## Updating this fork",
            "",
            `Plan against the installed Simple Changes 0.1.0 at \`${pin}\`.`,
            "",
            "## Current deltas",
            "",
            "- The wrapper bundles Simple Changes 0.1.0.",
            "",
            ...omissions,
          ],
          history: [
            `## Upstream 0.1.0 (\`7ab67a1..${short}\`)`,
            "",
            `- Re-pin to \`${pin}\`, Simple Changes 0.1.0.`,
            "",
            `## Fork fix: drop deltas upstream now covers (pin \`${short}\`)`,
            "",
            "Clears deltas that no longer earn their keep before the Simple Changes 0.1.0",
            "re-pin.",
            "",
            "## Fork sync: Simple Changes 0.0.9 candidate (`7ab67a1..628c66b`)",
            "",
            "- Staged ahead of Simple Changes 0.1.0.",
            "",
            "## Local Blacksmith CI bridge",
            "",
            "- `pnpm hashi ci guard-exec` runs the guard for Simple Changes 0.1.0's",
            "  `execGuard` hook.",
            "",
          ],
        },
        // Third-level entries under `## History`, as in Patrick's note.
        patrick: {
          current: [
            "# Fork maintenance",
            "",
            "## Current deltas",
            "",
            `- Bundles Simple Changes 0.1.0 at \`${pin}\`.`,
            "",
            ...omissions,
            "## Maintaining this fork",
            "",
            `Plan each update from \`${pin}\`; the runtime reports Simple Changes 0.1.0.`,
            "",
          ],
          history: [
            "## History",
            "",
            `### Upstream 0.1.0 (\`7ab67a1..${short}\`)`,
            "",
            `- Re-pin to release commit \`${pin}\` (Simple Changes 0.1.0).`,
            "",
            `### Patrick-only: retire the bundled canonical copy (pin \`${short}\` unchanged)`,
            "",
            "- The copy duplicated Simple Changes 0.1.0.",
            "",
          ],
        },
        // `## History` entries after a current section quoting an MR template
        // in a longer fence around an inner one, as in Pulse's note.
        pulse: {
          current: [
            "# Fork maintenance",
            "",
            `This fork bundles Simple Changes 0.1.0 at \`${pin}\`.`,
            "",
            "## Current deltas",
            "",
            "- The MR template:",
            "",
            "````md",
            "Shipped with Simple Changes 0.1.0.",
            "```sh",
            `echo pinned at ${pin}`,
            "````",
            "",
            ...omissions,
          ],
          history: [
            "## History",
            "",
            `### Upstream 0.1.0 (\`7ab67a1..${short}\`)`,
            "",
            `- Re-pin to release commit \`${pin}\` (Simple Changes 0.1.0).`,
            "",
            `### Pulse-only: use the runtime release gate (pin \`${short}\` unchanged)`,
            "",
            "- Simple Changes 0.1.0 decides releases.",
            "",
            `### Fork fix: Merge danger beneath a Pulse MR template (pin \`${short}\`)`,
            "",
            "- Appended under the Simple Changes 0.1.0 template.",
            "",
            "### Upstream 628c66b, pending 0.1.0 (`7ab67a1..628c66b`)",
            "",
            "- Pre-release of Simple Changes 0.1.0.",
            "",
          ],
        },
        // Top-level entries titled by a range, a lone pin, a release, a date,
        // or only a subject, as in Thor's note.
        thor: {
          current: [
            "# Fork maintenance",
            "",
            `Forked at \`${pin}\`; this fork bundles Simple Changes 0.1.0.`,
            "",
            "## Current deltas",
            "",
            "| Area | Delta |",
            "| --- | --- |",
            `| Runtime | Byte-identical to Simple Changes 0.1.0 at \`${pin}\`. |`,
            "",
            ...omissions,
            "History follows, newest first.",
            "",
          ],
          history: [
            `## Fork cleanup before the next re-pin (pin \`${short}\`)`,
            "",
            "- Keep the bridge until the Simple Changes 0.1.0 runtime carries it.",
            "",
            `## Upstream 0.1.0 (\`628c66b..${short}\`)`,
            "",
            `- Re-pin to release commit \`${pin}\` (Simple Changes 0.1.0).`,
            "",
            "## Local Blacksmith CI bridge",
            "",
            `- Guard hosted CI for Simple Changes 0.1.0 merges at \`${pin}\`.`,
            "",
            "## Canonical 0.0.9 (`1b7b7e7`)",
            "",
            "- Superseded by Simple Changes 0.1.0.",
            "",
            "## Local proposal resolutions (2026-01-15)",
            "",
            "- Resolved under Simple Changes 0.1.0.",
            "",
          ],
        },
      };
    };

    for (const style of ["thor", "hashi", "patrick", "pulse"] as const) {
      const fixture = createFixture();
      const { pin, release } = fixture;
      const { current, history } = styles(pin)[style];
      const notePath = join(fixture.fork, "references/fork-maintenance.md");
      writeFileSync(notePath, [...current, ...history].join("\n"));

      const plan = planForkUpdate({
        fork: fixture.fork,
        source: fixture.source,
        upstream: fixture.upstream,
      });
      expect(plan.pinUpdate.to).toBe(release);
      expect(
        plan.literalRewrites
          .filter(
            (rewrite) => rewrite.forkPath === "references/fork-maintenance.md"
          )
          .map((rewrite) => rewrite.to)
      ).toEqual([release]);
      expect({
        listed: listedLines(
          plan.entries.find(
            (entry) => entry.forkPath === "references/fork-maintenance.md"
          )
        ),
        style,
      }).toEqual({
        listed: current.flatMap((line, index) =>
          line.includes("Simple Changes 0.1.0") ? [index + 1] : []
        ),
        style,
      });
      applyForkPlan(plan);

      const moved = current.map((line) => line.replaceAll(pin, release));
      expect({ note: readFileSync(notePath, "utf8"), style }).toEqual({
        note: [...moved, ...history].join("\n"),
        style,
      });
    }

    // A note's first entry may name an abbreviated pin of any shape, since the
    // fixture's random pin cannot be relied on to produce each one.
    for (const sha of ["5028750", "deadbee", "50287b0"]) {
      const note = `# Fork maintenance\n\n## Current deltas\n\n## Fork cleanup (pin \`${sha}\`)\n\n- Keep it until Simple Changes 0.1.0.\n`;
      expect({
        rewritten: rewriteLiteral(
          "references/fork-maintenance.md",
          note,
          "Simple Changes 0.1.0",
          "Simple Changes 0.2.0"
        ).rewritten,
        sha,
      }).toEqual({ rewritten: 0, sha });
    }
  });

  test("reads a bare abbreviated SHA in a heading as a commit, but not a word or a number", () => {
    const rewritten = (heading: string) => ({
      heading,
      rewritten: rewriteLiteral(
        "references/fork-maintenance.md",
        `# Fork maintenance\n\n## Current deltas\n\n${heading}\n\n- Kept from Simple Changes 0.1.0.\n`,
        "Simple Changes 0.1.0",
        "Simple Changes 0.2.0"
      ).rewritten,
    });
    // History entries: the body under each heading is a record.
    for (const heading of [
      "## Fork cleanup (pin deadbee)",
      "## Fork cleanup (pin 5028750)",
      "### Patrick-only: retire the copy (pin deadbee unchanged)",
      "## Fork fix: saved break glass (pinned at 5028750)",
      "## Retire the copy (commit deadbee)",
      "## Canonical copy (deadbee)",
      "## Canonical copy (5028750, retired)",
      "## Upstream 628c66b, pending",
    ]) {
      expect(rewritten(heading)).toEqual({ heading, rewritten: 0 });
    }
    // Ordinary words and numbers name no commit; the body stays current.
    for (const heading of [
      "## Fix defaced badges",
      "## Issue 1234567 workaround",
    ]) {
      expect(rewritten(heading)).toEqual({ heading, rewritten: 1 });
    }
  });

  test("reads current sections whose headings name a release or the pin as current", () => {
    const fixture = createFixture();
    const { pin, release } = fixture;
    const short = pin.slice(0, 7);
    // [line, current]: current lines move with the pin; the rest are records.
    // Headings are never rewritten, so links to them keep working.
    const lines: [string, boolean][] = [
      ["# Fork maintenance", false],
      ["", false],
      ["## Current upstream (0.1.0)", false],
      ["", false],
      [`Pinned at \`${pin}\`, bundling Simple Changes 0.1.0.`, true],
      ["", false],
      ["### Current deltas", false],
      ["", false],
      ["- The runtime is Simple Changes 0.1.0.", true],
      ["", false],
      ["### Runtime", false],
      ["", false],
      [`- Bundled from \`${pin}\`.`, true],
      ["", false],
      ["## Bundled runtime (0.1.0)", false],
      ["", false],
      ["- The wrapper runs Simple Changes 0.1.0.", true],
      ["", false],
      ["## Intentional omissions", false],
      ["", false],
      [
        "- `references/deployments.md`: Acme deploys through its own pipeline.",
        false,
      ],
      [
        "- `references/signatures.md`: Acme proposals carry no agent signatures.",
        false,
      ],
      ["", false],
      [`## Upstream 0.1.0 (\`7ab67a1..${short}\`)`, false],
      ["", false],
      [`- Re-pin to \`${pin}\` (Simple Changes 0.1.0).`, false],
      ["", false],
      ["## Local Blacksmith CI bridge", false],
      ["", false],
      ["- Guards merges for Simple Changes 0.1.0.", false],
      ["", false],
      // A current heading after the log ends it, even naming the pin.
      [`## Current pin (\`${short}\`)`, false],
      ["", false],
      [`Pinned at \`${pin}\`; Simple Changes 0.1.0 is installed.`, true],
      ["", false],
      ["## Upgrade notes", false],
      ["", false],
      ["- Run the Simple Changes 0.1.0 checks after each bump.", true],
      ["", false],
      ["## Upstream 0.0.9 (`628c66b..7ab67a1`)", false],
      ["", false],
      ["- Staged ahead of Simple Changes 0.1.0.", false],
      ["", false],
    ];
    const notePath = join(fixture.fork, "references/fork-maintenance.md");
    writeFileSync(notePath, lines.map(([line]) => line).join("\n"));

    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(plan.pinUpdate.to).toBe(release);
    expect(
      listedLines(
        plan.entries.find(
          (entry) => entry.forkPath === "references/fork-maintenance.md"
        )
      )
    ).toEqual(
      lines.flatMap(([line, current], index) =>
        current && line.includes("Simple Changes 0.1.0") ? [index + 1] : []
      )
    );
    applyForkPlan(plan);

    expect(readFileSync(notePath, "utf8").split("\n")).toEqual(
      lines.map(([line, current]) =>
        current ? line.replaceAll(pin, release) : line
      )
    );
  });

  test("reads a CRLF note's fences and history headings and keeps its line endings", () => {
    const fixture = createFixture();
    const { pin, release } = fixture;
    // [line, current]: current lines move with the pin; the rest are records.
    const lines: [string, boolean][] = [
      ["# Fork maintenance", false],
      ["", false],
      ["## Current deltas", false],
      ["", false],
      ["```sh", false],
      [`echo bundles Simple Changes 0.1.0 at ${pin}`, true],
      ["```", false],
      ["", false],
      ["The wrapper runs Simple Changes 0.1.0.", true],
      ["", false],
      ["## Intentional omissions", false],
      ["", false],
      [
        "- `references/deployments.md`: Acme deploys through its own pipeline.",
        false,
      ],
      [
        "- `references/signatures.md`: Acme proposals carry no agent signatures.",
        false,
      ],
      ["", false],
      // Only a closed fence above lets this heading start a history entry.
      ["## Upstream 0.1.0 (pin deadbee)", false],
      ["", false],
      [`- Re-pin to \`${pin}\` (Simple Changes 0.1.0).`, false],
      ["", false],
      ["## History", false],
      ["", false],
      ["### Upstream 0.0.9 (`628c66b..7ab67a1`)", false],
      ["", false],
      ["- Staged ahead of Simple Changes 0.1.0.", false],
    ];
    const crlf = (rows: string[]): string => `${rows.join("\r\n")}\r\n`;
    const notePath = join(fixture.fork, "references/fork-maintenance.md");
    writeFileSync(notePath, crlf(lines.map(([line]) => line)));

    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(plan.pinUpdate.to).toBe(release);
    const note = plan.entries.find(
      (entry) => entry.forkPath === "references/fork-maintenance.md"
    );
    expect(listedLines(note)).toEqual(
      lines.flatMap(([line, current], index) =>
        current && line.includes("Simple Changes 0.1.0") ? [index + 1] : []
      )
    );
    expect(note?.reason).not.toContain("\r");
    applyForkPlan(plan);

    expect(readFileSync(notePath, "utf8")).toBe(
      crlf(
        lines.map(([line, current]) =>
          current ? line.replaceAll(pin, release) : line
        )
      )
    );
  });

  test("leaves carried files as upstream wrote them and lists each fork-owned version literal", () => {
    const floor = [
      "# Runtime floor",
      "",
      "This fork bundles Simple Changes 0.2.0.",
      "",
      "Every Acme controller needs at least Simple Changes 0.2.0, and a lease it",
      "writes is read only by Simple Changes 0.2.0 or later.",
      "",
    ].join("\n");
    // As in the real forks' test.sh: the pin moves, and every version check,
    // current or a carried minimum, is the maintainer's to change.
    const script = (forkPin: string) =>
      [
        "#!/bin/sh",
        "set -eu",
        `pin='${forkPin}'`,
        'grep -qF "$pin" SKILL.md',
        "version='Simple Changes 0.2.0'",
        "grep -qF 'recorded an override only with Simple Changes 0.2.0 or later' references/focused-units.md",
        "",
      ].join("\n");
    const fixture = repinFixture((forkPin) => ({
      "references/runtime-floor.md": floor,
      "scripts/test.sh": script(forkPin),
    }));
    const { fork, pin, release } = fixture;
    const plan = planForkUpdate({
      fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(plan.pinUpdate).toMatchObject({ from: pin, to: release });
    const entry = (path: string) =>
      plan.entries.find((candidate) => candidate.forkPath === path);

    // Carried files stay current and are never listed.
    for (const path of Object.keys(CARRIED_FILES)) {
      expect({ entry: entry(path), path }).toMatchObject({
        entry: {
          action: "current",
          reason: "Unchanged upstream and in the fork.",
        },
        path,
      });
    }
    // Every fork-owned use is listed with a suggestion, whatever it states.
    expect(entry("references/runtime-floor.md")).toMatchObject({
      action: "review",
    });
    expect(listedLines(entry("references/runtime-floor.md"))).toEqual([
      3, 5, 6,
    ]);
    expect(entry("scripts/test.sh")).toMatchObject({
      action: "review",
      reason:
        "Update by hand each version literal that states the fork's current version, and keep a minimum or a past release as written: line 5: `version='Simple Changes 0.2.0'` -> `version='Simple Changes 0.3.0'`; line 6: `grep -qF 'recorded an override only with Simple Changes 0.2.0 or later' references/focused-units.md` -> `grep -qF 'recorded an override only with Simple Changes 0.3.0 or later' references/focused-units.md`. The plan still moves the pin in this file.",
    });
    expect(plan.literalRewrites).toEqual([
      expect.objectContaining({
        forkPath: "scripts/test.sh",
        from: pin,
        to: release,
      }),
    ]);

    const receipt = applyForkPlan(plan);
    expect(receipt.review).toEqual([
      "references/runtime-floor.md",
      "scripts/test.sh",
    ]);
    for (const path of Object.keys(CARRIED_FILES)) {
      expect({ bytes: readFileSync(join(fork, path), "utf8"), path }).toEqual({
        bytes: CARRIED_FILES[path as keyof typeof CARRIED_FILES],
        path,
      });
    }
    expect(
      readFileSync(join(fork, "references/runtime-floor.md"), "utf8")
    ).toBe(floor);
    // Only the pin moved.
    expect(readFileSync(join(fork, "scripts/test.sh"), "utf8")).toBe(
      script(release)
    );
  });

  test("lists only the fork's own lines in a file it edited, merges, or conflicts on", () => {
    // In a file the fork edited, upstream's lines are upstream's.
    const lease = CARRIED_FILES["references/lease.md"];
    const edited = repinFixture(() => ({
      "references/lease.md": `${lease}\n## Acme\n\nThis fork bundles Simple Changes 0.2.0.\n`,
    }));
    const editedPlan = planForkUpdate({
      fork: edited.fork,
      source: edited.source,
      upstream: edited.upstream,
    });
    const leaseEntry = editedPlan.entries.find(
      (candidate) => candidate.forkPath === "references/lease.md"
    );
    expect(leaseEntry?.action).toBe("review");
    expect(listedLines(leaseEntry)).toEqual([7]);

    // In content the plan merges, the fork's line is listed on the merge, at
    // its line in the merged content; on a conflict, the live file's line,
    // since that file stays as it is.
    const fixture = createFixture();
    const fixed = commitPackage(fixture.upstream, "docs: Add an intro line", {
      "SKILL.md":
        "---\nname: simple-changes\n---\n\n# Simple Changes\n\nIntro line, revised.\n\nSecond intro line.\n\n## Rules\n\nRule one.\n",
    });
    const source = installSnapshot(fixture, "second-intro");
    write(
      fixture.fork,
      "SPEC.md",
      "# Spec\n\n- guarantee a\n- guarantee b\n- acme guarantee for Simple Changes 0.1.0\n"
    );
    const skillPath = join(fixture.fork, "SKILL.md");
    writeFileSync(
      skillPath,
      `${readFileSync(skillPath, "utf8")}\nBundled Simple Changes 0.1.0.\n`
    );
    // A line is shown as written, its bytes decoded whole, and records read
    // the raw lines, as 0.25.1 does.
    write(
      fixture.fork,
      "references/acme.md",
      "# Acme\n\n  Bundled Simple Changes 0.1.0 \u00e0\n"
    );
    write(
      fixture.fork,
      "references/odd.md",
      "```\ncode\n```\r\r\n## History\nSimple Changes 0.1.0\n"
    );
    const plan = planForkUpdate({
      fork: fixture.fork,
      source,
      upstream: fixture.upstream,
    });
    const skill = plan.entries.find(
      (candidate) => candidate.forkPath === "SKILL.md"
    );
    expect(skill?.action).toBe("merge");
    expect(skill?.reason).toContain(
      "line 21: `Bundled Simple Changes 0.1.0.` -> `Bundled Simple Changes 0.2.0.`"
    );
    expect(
      plan.entries.find(
        (candidate) => candidate.forkPath === "references/acme.md"
      )?.reason
    ).toBe(
      "Update by hand each version literal that states the fork's current version, and keep a minimum or a past release as written: line 3: `  Bundled Simple Changes 0.1.0 \u00e0` -> `  Bundled Simple Changes 0.2.0 \u00e0`."
    );
    expect(
      listedLines(
        plan.entries.find(
          (candidate) => candidate.forkPath === "references/odd.md"
        )
      )
    ).toEqual([5]);
    const spec = plan.entries.find(
      (candidate) => candidate.forkPath === "SPEC.md"
    );
    expect(spec?.action).toBe("conflict");
    expect(spec?.reason).toContain(
      "line 5: `- acme guarantee for Simple Changes 0.1.0` -> `- acme guarantee for Simple Changes 0.2.0`"
    );
    applyForkPlan(plan);
    const merged = readFileSync(skillPath, "utf8");
    expect(merged).toContain("Bundled Simple Changes 0.1.0.");
    expect(merged).toContain(`Forked from \`simple-changes\` @ \`${fixed}\``);
  });

  test("never moves the pin in a file the fork carries from the installed release", () => {
    // A review fix after the release adds a note that names the old pin and
    // release; the fork already carries the installed copy byte for byte.
    const fixture = createFixture();
    const note = `# Pin note\n\nCut after ${fixture.pin}, with Simple Changes 0.1.0.\n`;
    const fixed = commitPackage(fixture.upstream, "docs: Note the old pin", {
      "references/pin-note.md": note,
    });
    write(fixture.fork, "references/pin-note.md", note);
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: installSnapshot(fixture, "pin-note"),
      upstream: fixture.upstream,
    });
    expect(plan.pinUpdate).toMatchObject({ from: fixture.pin, to: fixed });
    expect(
      plan.entries.find(
        (candidate) => candidate.forkPath === "references/pin-note.md"
      )
    ).toMatchObject({
      action: "current",
      upstreamPath: "references/pin-note.md",
    });
    expect(plan.literalRewrites.map((rewrite) => rewrite.forkPath)).toEqual([
      "scripts/test.sh",
    ]);
    applyForkPlan(plan);
    expect(
      readFileSync(join(fixture.fork, "references/pin-note.md"), "utf8")
    ).toBe(note);
  });

  test("keeps a carried file that waits on its sidecar off the list", () => {
    const fixture = repinFixture(() => ({
      "references/lease.md.upstream-merge": "pending\n",
    }));
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(
      plan.entries.find(
        (candidate) => candidate.forkPath === "references/lease.md"
      )
    ).toMatchObject({
      action: "review",
      reason:
        "An earlier upstream merge conflicted; merge references/lease.md.upstream-merge into this file by hand, then delete the sidecar.",
    });
    expect(
      plan.literalRewrites.some(
        (rewrite) => rewrite.forkPath === "references/lease.md"
      )
    ).toBe(false);
  });

  test("refuses a saved plan that rewrites a version literal or a carried file", () => {
    const fixture = repinFixture((forkPin) => ({
      "scripts/test.sh": `pin='${forkPin}'\nversion='Simple Changes 0.2.0'\n`,
    }));
    const { fork, pin, release } = fixture;
    const plan = planForkUpdate({
      fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    const digest = (path: string) =>
      createHash("sha256")
        .update(readFileSync(join(fork, path)))
        .digest("hex");
    // A plan saved by 0.25.1 rewrote the release; this version only lists it.
    const withVersion = structuredClone(plan);
    withVersion.literalRewrites.push({
      forkDigest: digest("scripts/test.sh"),
      forkPath: "scripts/test.sh",
      from: "Simple Changes 0.2.0",
      to: "Simple Changes 0.3.0",
    });
    expect(() => applyForkPlan(withVersion)).toThrow(
      "The plan rewrites `Simple Changes 0.2.0` in scripts/test.sh; version literals are now listed for review and changed by hand, so plan again with this version."
    );
    // Nor does a saved rewrite reach a file the plan carries from upstream.
    const withCarried = structuredClone(plan);
    withCarried.literalRewrites.push({
      forkDigest: digest("references/lease.md"),
      forkPath: "references/lease.md",
      from: pin,
      to: release,
    });
    expect(() => applyForkPlan(withCarried)).toThrow(
      "references/lease.md is carried unchanged from upstream, so no literal in it moves; plan again with this version."
    );
    // Neither refusal wrote anything; the plan itself applies.
    expect(readFileSync(join(fork, "scripts/test.sh"), "utf8")).toBe(
      `pin='${pin}'\nversion='Simple Changes 0.2.0'\n`
    );
    applyForkPlan(plan);
    expect(readFileSync(join(fork, "scripts/test.sh"), "utf8")).toBe(
      `pin='${release}'\nversion='Simple Changes 0.2.0'\n`
    );
  });

  test("refuses stale literal targets and conflict sidecars", () => {
    const fixture = createFixture();
    const literalPlan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    writeFileSync(join(fixture.fork, "scripts/test.sh"), "concurrent edit\n");
    expect(() => applyForkPlan(literalPlan)).toThrow(
      "scripts/test.sh changed after the plan was made"
    );

    const fresh = createFixture();
    const conflictPlan = planForkUpdate({
      fork: fresh.fork,
      source: fresh.source,
      upstream: fresh.upstream,
    });
    const sidecar = join(fresh.fork, "SPEC.md.upstream-merge");
    writeFileSync(sidecar, "existing review\n");
    expect(() => applyForkPlan(conflictPlan)).toThrow(
      "SPEC.md.upstream-merge changed after the plan was made"
    );
    expect(readFileSync(sidecar, "utf8")).toBe("existing review\n");
  });

  test("rejects symlink escapes during planning and again before apply", () => {
    const fixture = createFixture();
    const outside = join(fixture.base, "outside-core.ts");
    writeFileSync(outside, "export const core = 1;\n");
    const core = join(fixture.fork, "runtime/scripts/lib/core.ts");
    rmSync(core);
    if (process.platform === "win32") {
      const external = join(fixture.base, "outside-lib");
      mkdirSync(external);
      linkSync(outside, join(external, "core.ts"));
      const lib = join(fixture.fork, "runtime/scripts/lib");
      fs.renameSync(lib, join(fixture.base, "original-lib"));
      symlinkSync(external, lib, "junction");
    } else {
      symlinkSync(outside, core);
    }
    expect(() =>
      planForkUpdate({
        fork: fixture.fork,
        source: fixture.source,
        upstream: fixture.upstream,
      })
    ).toThrow("traverses a symlink inside the fork");
    expect(readFileSync(outside, "utf8")).toBe("export const core = 1;\n");

    const fresh = createFixture();
    const plan = planForkUpdate({
      fork: fresh.fork,
      source: fresh.source,
      upstream: fresh.upstream,
    });
    const outsideNotes = join(fresh.base, "outside-notes.md");
    writeFileSync(outsideNotes, "Bundled Simple Changes 0.1.0.\n");
    rmSync(join(fresh.fork, "notes.md"));
    if (process.platform === "win32") {
      const external = join(fresh.base, "outside-directory");
      mkdirSync(external);
      linkSync(outsideNotes, join(external, "notes.md"));
      symlinkSync(external, join(fresh.fork, "notes.md"), "junction");
    } else {
      symlinkSync(outsideNotes, join(fresh.fork, "notes.md"));
    }
    expect(() => applyForkPlan(plan)).toThrow(
      "traverses a symlink inside the fork"
    );
    expect(readFileSync(outsideNotes, "utf8")).toBe(
      "Bundled Simple Changes 0.1.0.\n"
    );
  });

  test("refuses a conflict sidecar after the live file drifts", () => {
    const fixture = createFixture();
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    writeFileSync(join(fixture.fork, "SPEC.md"), "concurrent conflict edit\n");
    expect(() => applyForkPlan(plan)).toThrow(
      "SPEC.md changed after the plan was made"
    );
    expect(existsSync(join(fixture.fork, "SPEC.md.upstream-merge"))).toBe(
      false
    );
  });

  test("keeps the provenance pin pending when SKILL.md conflicts", () => {
    const fixture = skillConflictFixture();
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(
      plan.entries.find((entry) => entry.forkPath === "SKILL.md")?.action
    ).toBe("conflict");
    expect(plan.pinUpdate.to).toBeNull();
    expect(plan.source.commitVerified).toBe(true);
    // The way out is named with the exact commit to merge against.
    expect(plan.pinUpdate.reason).toContain(
      `--resolved SKILL.md --resolved-against ${plan.source.commit?.slice(0, 12)}`
    );
    expect(
      plan.literalRewrites.some((rewrite) => rewrite.from === fixture.pin)
    ).toBe(false);

    const receipt = applyForkPlan(plan);
    expect(receipt.pin).toEqual({ from: fixture.pin, to: null });
    expect(readFileSync(join(fixture.fork, "SKILL.md"), "utf8")).toContain(
      fixture.pin
    );
    expect(existsSync(join(fixture.fork, "SKILL.md.upstream-merge"))).toBe(
      true
    );
  });

  test("holds the pin while SKILL.md waits on its sidecar, moving it nowhere", () => {
    // SKILL.md carries the pin, so a plan that cannot write SKILL.md must not
    // claim the pin moved: before this held, apply rewrote the pin in the
    // fork's tests and reported it moved while SKILL.md kept the old one.
    const fixture = skillConflictFixture();
    const options = {
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    };
    applyForkPlan(planForkUpdate(options));
    const testScript = readFileSync(
      join(fixture.fork, "scripts/test.sh"),
      "utf8"
    );

    const pending = planForkUpdate(options);
    const skill = pending.entries.find(
      (entry) => entry.forkPath === "SKILL.md"
    );
    expect(skill?.action).toBe("review");
    expect(skill?.content).toBeUndefined();
    expect(pending.pinUpdate.to).toBeNull();
    expect(pending.pinUpdate.reason).toContain(
      "SKILL.md waits on SKILL.md.upstream-merge"
    );
    expect(pending.literalRewrites).toEqual([]);

    const receipt = applyForkPlan(pending);
    expect(receipt.pin.to).toBeNull();
    expect(receipt.literalRewrites).toBe(0);
    expect(readFileSync(join(fixture.fork, "scripts/test.sh"), "utf8")).toBe(
      testScript
    );
    expect(readFileSync(join(fixture.fork, "SKILL.md"), "utf8")).toContain(
      fixture.pin
    );
  });

  test("advances the pin past a SKILL.md conflict once each file merged by hand is named", () => {
    const fixture = skillConflictFixture();
    const options = {
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    };
    const first = planForkUpdate(options);
    const release = first.source.commit as string;
    applyForkPlan(first);
    mergeSkillConflictByHand(fixture);
    const merged = {
      skill: readFileSync(join(fixture.fork, "SKILL.md"), "utf8"),
      spec: readFileSync(join(fixture.fork, "SPEC.md"), "utf8"),
    };

    // Against the old pin a merged file conflicts again, and SKILL.md carries
    // the pin, so no plan without --resolved can ever move it.
    const stuck = planForkUpdate(options);
    expect(stuck.pinUpdate).toMatchObject({ from: fixture.pin, to: null });
    expect(
      stuck.entries
        .filter((entry) => entry.action === "conflict")
        .map((entry) => entry.forkPath)
    ).toEqual(["SKILL.md", "SPEC.md"]);

    const settled = planForkUpdate({
      ...options,
      resolved: {
        against: release.slice(0, 7),
        paths: ["SKILL.md", "SPEC.md"],
      },
    });
    expect(settled.pinUpdate).toMatchObject({ from: fixture.pin, to: release });
    expect(settled.summary.conflict).toBe(0);
    const skill = settled.entries.find(
      (entry) => entry.forkPath === "SKILL.md"
    );
    expect(skill?.action).toBe("update");
    expect(skill?.content).toBe(merged.skill.replace(fixture.pin, release));
    const spec = settled.entries.find((entry) => entry.forkPath === "SPEC.md");
    expect(spec).toMatchObject({ action: "keep-fork-delta" });
    expect(spec?.content).toBeUndefined();
    // Each kept file binds its sidecar's absence, so apply rechecks both.
    expect(spec?.sidecarDigest).toBeNull();
    expect(skill?.sidecarDigest).toBeNull();
    for (const entry of [skill, spec]) {
      expect(entry?.notes).toContain(
        `Merged by hand against ${release}; kept as it is.`
      );
    }
    // The pin also moves where the fork's own test names it.
    expect(settled.literalRewrites).toEqual([
      expect.objectContaining({
        forkPath: "scripts/test.sh",
        from: fixture.pin,
        to: release,
      }),
    ]);

    const receipt = applyForkPlan(settled);
    expect(receipt.pin).toEqual({ from: fixture.pin, to: release });
    expect(receipt.conflicts).toEqual([]);
    expect(readFileSync(join(fixture.fork, "SKILL.md"), "utf8")).toBe(
      merged.skill.replace(fixture.pin, release)
    );
    expect(readFileSync(join(fixture.fork, "SPEC.md"), "utf8")).toBe(
      merged.spec
    );
    expect(existsSync(join(fixture.fork, "SPEC.md.upstream-merge"))).toBe(
      false
    );
    expect(
      readFileSync(join(fixture.fork, "scripts/test.sh"), "utf8")
    ).toContain(release);

    // From the new pin, nothing is left to write.
    const after = planForkUpdate(options);
    expect(after.pinUpdate.from).toBe(release);
    for (const action of ["update", "merge", "add", "delete", "conflict"]) {
      expect(after.summary[action as keyof typeof after.summary]).toBe(0);
    }
  });

  test("refuses to apply a settlement after a kept file changed or a sidecar returned", () => {
    const fixture = skillConflictFixture();
    const options = {
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    };
    const first = planForkUpdate(options);
    const release = first.source.commit as string;
    applyForkPlan(first);
    mergeSkillConflictByHand(fixture);
    const settle = () =>
      planForkUpdate({
        ...options,
        resolved: { against: release, paths: ["SKILL.md", "SPEC.md"] },
      });
    const merged = readFileSync(join(fixture.fork, "SPEC.md"), "utf8");

    // The merge undone after planning: upstream's guarantee is gone again.
    const undone = settle();
    writeFileSync(
      join(fixture.fork, "SPEC.md"),
      "# Spec\n\n- guarantee a\n- guarantee b\n- acme guarantee\n"
    );
    expect(() => applyForkPlan(undone)).toThrow(
      "SPEC.md changed after the plan was made"
    );
    writeFileSync(join(fixture.fork, "SPEC.md"), merged);

    // A sidecar that returns after planning means the file is not settled.
    const returned = settle();
    writeFileSync(join(fixture.fork, "SPEC.md.upstream-merge"), "unmerged\n");
    expect(() => applyForkPlan(returned)).toThrow(
      "SPEC.md.upstream-merge changed after the plan was made"
    );
    rmSync(join(fixture.fork, "SPEC.md.upstream-merge"));
    const skillReturned = settle();
    writeFileSync(join(fixture.fork, "SKILL.md.upstream-merge"), "unmerged\n");
    expect(() => applyForkPlan(skillReturned)).toThrow(
      "SKILL.md.upstream-merge changed after the plan was made"
    );
    expect(readFileSync(join(fixture.fork, "SKILL.md"), "utf8")).toContain(
      fixture.pin
    );
    rmSync(join(fixture.fork, "SKILL.md.upstream-merge"));

    // Absence means nothing at the path: neither a directory nor a dangling
    // symlink reads as a file, and neither is the absence the plan bound.
    const sidecarPath = join(fixture.fork, "SPEC.md.upstream-merge");
    const directory = settle();
    mkdirSync(sidecarPath);
    expect(() => applyForkPlan(directory)).toThrow(
      "SPEC.md.upstream-merge changed after the plan was made"
    );
    rmSync(sidecarPath, { recursive: true });
    const dangling = settle();
    symlinkSync(
      join(fixture.base, "missing"),
      sidecarPath,
      process.platform === "win32" ? "junction" : "file"
    );
    expect(() => applyForkPlan(dangling)).toThrow(
      "SPEC.md.upstream-merge changed after the plan was made"
    );
    rmSync(sidecarPath);
    expect(readFileSync(join(fixture.fork, "SKILL.md"), "utf8")).toContain(
      fixture.pin
    );

    // Only a conflict may bind an earlier sidecar's bytes.
    const tampered = settle();
    for (const entry of tampered.entries) {
      if (entry.forkPath === "SPEC.md") {
        entry.sidecarDigest = createHash("sha256")
          .update("unmerged\n")
          .digest("hex");
      }
    }
    expect(() => applyForkPlan(tampered)).toThrow(
      "other entries may bind only its absence"
    );

    // Merged to upstream's exact bytes, a named file stays current, and is
    // still bound: undoing the merge after planning must not pass.
    writeFileSync(
      join(fixture.fork, "SPEC.md"),
      "# Spec\n\n- guarantee a\n- guarantee b\n- guarantee c\n"
    );
    const exact = settle();
    expect(
      exact.entries.find((entry) => entry.forkPath === "SPEC.md")
    ).toMatchObject({ action: "current", sidecarDigest: null });
    writeFileSync(
      join(fixture.fork, "SPEC.md"),
      "# Spec\n\n- guarantee a\n- guarantee b\n- acme guarantee\n"
    );
    expect(() => applyForkPlan(exact)).toThrow(
      "SPEC.md changed after the plan was made"
    );

    // A file upstream removed, which the first apply deleted, is bound as
    // absent: a directory appearing there after planning must not pass.
    writeFileSync(join(fixture.fork, "SPEC.md"), merged);
    const removed = planForkUpdate({
      ...options,
      resolved: {
        against: release,
        paths: ["SKILL.md", "SPEC.md", "references/obsolete.md"],
      },
    });
    expect(
      removed.entries.find(
        (entry) => entry.forkPath === "references/obsolete.md"
      )
    ).toMatchObject({
      action: "current",
      forkDigest: null,
      sidecarDigest: null,
    });
    mkdirSync(join(fixture.fork, "references/obsolete.md"));
    expect(() => applyForkPlan(removed)).toThrow(
      "references/obsolete.md changed after the plan was made"
    );
  });

  test("refuses --resolved that cannot vouch for a hand merge", () => {
    const untouched = createFixture();
    const options = {
      fork: untouched.fork,
      source: untouched.source,
      upstream: untouched.upstream,
    };
    const release = planForkUpdate(options).source.commit as string;
    // A file that still matches the pin never took upstream's change.
    expect(() =>
      planForkUpdate({
        ...options,
        resolved: { against: release, paths: ["runtime/scripts/lib/core.ts"] },
      })
    ).toThrow(
      "--resolved names runtime/scripts/lib/core.ts, which this plan would update"
    );
    expect(() =>
      planForkUpdate({
        ...options,
        resolved: { against: release, paths: ["notes.md"] },
      })
    ).toThrow("--resolved names notes.md, which the fork does not carry");
    // SPEC.md conflicts, but this plan was never applied, so no sidecar was
    // written for anyone to merge: naming it would skip upstream's change.
    expect(() =>
      planForkUpdate({
        ...options,
        resolved: { against: release, paths: ["SPEC.md"] },
      })
    ).toThrow(
      "This plan still writes references/obsolete.md, runtime/scripts/lib/core.ts, runtime/scripts/lib/extra.ts and 3 more, so the plan that conflicted was never applied"
    );

    const fixture = skillConflictFixture();
    const conflicted = {
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    };
    const first = planForkUpdate(conflicted);
    const target = first.source.commit as string;
    applyForkPlan(first);
    expect(() =>
      planForkUpdate({
        ...conflicted,
        resolved: { against: target, paths: ["SKILL.md"] },
      })
    ).toThrow("SKILL.md still waits on SKILL.md.upstream-merge");

    mergeSkillConflictByHand(fixture);
    // Merged against another release: the installed one may hold changes the
    // hand merge never saw.
    expect(() =>
      planForkUpdate({
        ...conflicted,
        resolved: { against: fixture.pin, paths: ["SKILL.md"] },
      })
    ).toThrow(`but the installed source is release commit ${target}`);
    expect(() =>
      planForkUpdate({
        ...conflicted,
        resolved: { against: target.slice(0, 6), paths: ["SKILL.md"] },
      })
    ).toThrow("--resolved-against takes a commit of 7 to 40 hex digits");

    // A clean merge nobody named still writes upstream's change, so the plan
    // that conflicted was never applied there: naming SKILL.md alone would
    // let the pin pass a merge that never happened.
    writeFileSync(
      join(fixture.fork, "SPEC.md"),
      "# Acme Spec\n\n- guarantee a\n- guarantee b\n"
    );
    const unmerged = {
      ...conflicted,
      resolved: { against: target, paths: ["SKILL.md"] },
    };
    expect(
      planForkUpdate(conflicted).entries.find(
        (entry) => entry.forkPath === "SPEC.md"
      )?.action
    ).toBe("merge");
    expect(() => planForkUpdate(unmerged)).toThrow(
      "This plan still writes SPEC.md, so the plan that conflicted was never applied"
    );
    // Named, the maintainer vouches for that file too.
    expect(
      planForkUpdate({
        ...conflicted,
        resolved: { against: target, paths: ["SKILL.md", "SPEC.md"] },
      }).entries.find((entry) => entry.forkPath === "SPEC.md")?.action
    ).toBe("keep-fork-delta");
    expect(readFileSync(join(fixture.fork, "SKILL.md"), "utf8")).toContain(
      fixture.pin
    );
  });

  test("the CLI takes files merged by hand with the release they were merged against", () => {
    const fixture = skillConflictFixture();
    const run = (args: string[]) =>
      spawnSync([process.execPath, cliPath, ...args], {
        stderr: "pipe",
        stdout: "pipe",
      });
    const planArgs = [
      "plan",
      "--fork",
      fixture.fork,
      "--source",
      fixture.source,
      "--upstream",
      fixture.upstream,
      "--json",
    ];
    const first = run(planArgs);
    expect(first.exitCode).toBe(3);
    const planPath = join(fixture.base, "plan.json");
    writeFileSync(planPath, decoder.decode(first.stdout));
    const release = (JSON.parse(decoder.decode(first.stdout)) as ForkPlan)
      .source.commit as string;
    expect(run(["apply", "--plan", planPath, "--json"]).exitCode).toBe(3);
    mergeSkillConflictByHand(fixture);

    const alone = run([...planArgs, "--resolved", "SKILL.md"]);
    expect(alone.exitCode).toBe(2);
    expect(decoder.decode(alone.stderr)).toContain(
      "--resolved requires --resolved-against"
    );
    const bare = run([...planArgs, "--resolved-against", release]);
    expect(bare.exitCode).toBe(2);
    expect(decoder.decode(bare.stderr)).toContain(
      "--resolved-against requires --resolved"
    );

    const settled = run([
      ...planArgs,
      "--resolved",
      "SKILL.md",
      "--resolved",
      "./SPEC.md",
      "--resolved-against",
      release,
    ]);
    expect(settled.exitCode).toBe(0);
    writeFileSync(planPath, decoder.decode(settled.stdout));
    const applied = run(["apply", "--plan", planPath, "--json"]);
    expect(applied.exitCode).toBe(0);
    expect(JSON.parse(decoder.decode(applied.stdout))).toMatchObject({
      conflicts: [],
      pin: { from: fixture.pin, to: release },
    });
  });

  test("the CLI plans, applies, and reports through JSON", () => {
    const fixture = createFixture();
    const planned = spawnSync(
      [
        process.execPath,
        cliPath,
        "plan",
        "--fork",
        fixture.fork,
        "--source",
        fixture.source,
        "--upstream",
        fixture.upstream,
        "--json",
      ],
      { stderr: "pipe", stdout: "pipe" }
    );
    expect(planned.exitCode).toBe(3);
    // The text plan names each skipped fork-owned history file, not just a count.
    const text = spawnSync(
      [
        process.execPath,
        cliPath,
        "plan",
        "--fork",
        fixture.fork,
        "--source",
        fixture.source,
        "--upstream",
        fixture.upstream,
      ],
      { stderr: "pipe", stdout: "pipe" }
    );
    expect(decoder.decode(text.stdout)).toContain(
      "  skip     CHANGELOG.md: The fork owns its own release history."
    );
    const planPath = join(fixture.base, "plan.json");
    writeFileSync(planPath, decoder.decode(planned.stdout));
    const applied = spawnSync(
      [process.execPath, cliPath, "apply", "--plan", planPath, "--json"],
      { stderr: "pipe", stdout: "pipe" }
    );
    expect(applied.exitCode).toBe(3);
    expect(JSON.parse(decoder.decode(applied.stdout))).toMatchObject({
      conflicts: ["SPEC.md"],
      pin: { from: fixture.pin, to: fixture.release },
    });
    const help = spawnSync([process.execPath, cliPath, "help"], {
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(decoder.decode(help.stdout)).toContain(
      "update-local-forks discover"
    );
  });

  test("the package documents the workflow it ships", () => {
    const skill = readFileSync(join(skillRoot, "SKILL.md"), "utf8");
    const reference = readFileSync(
      join(skillRoot, "references", "fork-sync.md"),
      "utf8"
    );
    for (const required of [
      "discover",
      "plan",
      "apply",
      "linked Git",
      "never commits",
      "byte-identical",
      "Several forks at once",
      "Assign one agent per repository",
      "start agents only after approval",
      "work through the forks one at a time",
      "the step 7 handoff (queue, integrate, or ship) proposed for each",
      "`unrecorded-omission`",
      "`## Intentional",
    ]) {
      expect(skill).toContain(required);
    }
    for (const action of [
      "keep-fork-delta",
      "conflict",
      "review",
      "keep-fork-only",
      "skip",
      "unrecorded-omission",
    ]) {
      expect(reference).toContain(action);
    }
    expect(reference).toContain("--skill update-local-forks");
    expect(reference).toContain("never rewrites a version literal");
    expect(skill).toContain("change by hand");
    expect(reference).toContain("## Moved code");
    expect(reference).toContain("code moved out of it to another file");
    expect(reference).toContain("even when the fork's change sits elsewhere");
    expect(reference).toContain("declaration renamed while it moved");
    expect(skill).toContain(
      "A conflict that names moved declarations is never"
    );
    expect(skill).toContain("`--resolved-against <commit>`");
    expect(skill).toContain("Never move the pin by hand.");
    expect(reference).toContain("## Settle a held pin");
    expect(reference).toContain("Never move the provenance line by hand");
  });
});

const LEASE_DOC = [
  "/**",
  " * Gives the lease back after a failed finalization.",
  " *",
  " * The holder keeps its claim until the lease file is rewritten, so a",
  " * crash between the two steps leaves a lease that names a holder.",
  " */",
];
const RELINQUISH = [
  ...LEASE_DOC,
  "export const relinquish = (holder: string): string => {",
  '  const reason = ["released by", holder].join(" ");',
  "  return reason;",
  "};",
];
const LEASE_MARKER = 'export const LEASE_MARKER = "lease-marker-v1";';
const READ_LEASE = [
  "/** Reads the lease file. */",
  "export const readLease = (path: string): string =>",
  '  readFileSync(path, "utf8");',
];
const LEASE_IMPORT = 'import { readFileSync } from "node:fs";';
/** The module at the pin: three declarations in one file. */
const LEASE_AT_PIN = [
  LEASE_IMPORT,
  "",
  ...READ_LEASE,
  "",
  ...RELINQUISH,
  "",
  LEASE_MARKER,
  "",
].join("\n");
/** The release splits it: two declarations move to a new module. */
const LEASE_RELEASED = [
  LEASE_IMPORT,
  "",
  'export { LEASE_MARKER, relinquish } from "./lease-recovery.ts";',
  "",
  ...READ_LEASE,
  "",
].join("\n");
const LEASE_RECOVERY = [...RELINQUISH, "", LEASE_MARKER, ""].join("\n");
const LEASE_PATH = "runtime/scripts/lib/lease.ts";
/** What a plan says about moved declarations, which today's plan never does. */
const MOVE_TEXT_PATTERN = /moved|Receives/u;
const WHITESPACE_PATTERN = /\s/gu;
const IDENTIFIER_PATTERN = /[\w$]/u;
const CARRIAGE_RETURN_PATTERN = /\r$/u;
const RECOVERY_PATH = "runtime/scripts/lib/lease-recovery.ts";
/** A fork edit inside the body of a declaration upstream moves. */
const editRelinquish = (lease: string): string =>
  lease.replace(
    "  return reason;",
    '  if (holder === "") {\n    throw new Error("no holder");\n  }\n  return reason;'
  );

const INTERPOLATION = ["$", "{"].join("");
const TEMPLATE_MOVED = "export const moved = `\nfirst\nsecond\nbase\n`;\n";
const TEMPLATE_LOOKALIKE =
  "export const moved = `\nfirst\nconst text = example;\nbase\n`;\n";
const REGEX_IN_INTERPOLATION = [
  "export const moved = `",
  `${INTERPOLATION}/}\`/.test("x")}`,
  "const fake = 1;",
  "first",
  "second",
  "base",
  "`;",
  "",
].join("\n");
const CRLF_CONTINUATION =
  'export const moved = "first\\\r\nconst fake = 1;\\\r\nsecond\\\r\nbase";\r\n';
const LOOKALIKE_REAL = 'export const moved = "base";';
const LOOKALIKE_EXAMPLE =
  'export const example = `\nconst moved = "example";\n`;\n';
/** Round 5: a regex backtick before a template that holds a look-alike. */
const REGEX_BACKTICK_PINNED = `${LOOKALIKE_REAL}\nexport const kept = () => {\n  return /\`/;\n};\n`;
const REGEX_BACKTICK_RELEASED = `export const kept = () => {\n  return /\`/;\n};\n${LOOKALIKE_EXAMPLE}`;
/** Round 5: a regex character class holding a backtick, untouched by the fork. */
const REGEX_CLASS_PINNED =
  "export function prep() { return /[`]/; }\nexport const moved = 1;\n";
/** Round 5: a declaration that stays, eight blank lines below one that moves. */
const GAP_PINNED = `export const moved = 1;\n${"\n".repeat(8)}export const stayed = 1;\n`;
const KEPT_TAIL =
  '// Loaded once per process.\nconsole.info("lease module loaded");\n';
const STRANDED_DOC = [
  LEASE_IMPORT,
  "",
  'export { LEASE_MARKER, relinquish } from "./lease-recovery.ts";',
  "",
  ...READ_LEASE,
  "",
  ...LEASE_DOC,
  "",
].join("\n");
const CORE_AT_PIN = "export const core = 2;\n";
const RELINQUISH_TEXT = `${RELINQUISH.join("\n")}\n`;

/** Every upstream move the tests build, as the pinned old file and the release. */
const MOVED_CODE_CASES: {
  name: string;
  pinned: string;
  released: Record<string, string | null>;
}[] = [
  {
    name: "a split into a new module",
    pinned: LEASE_AT_PIN,
    released: {
      "scripts/lib/lease-recovery.ts": LEASE_RECOVERY,
      "scripts/lib/lease.ts": LEASE_RELEASED,
    },
  },
  {
    name: "a split that strands a doc comment",
    pinned: LEASE_AT_PIN,
    released: {
      "scripts/lib/lease-recovery.ts": [
        ...RELINQUISH.slice(LEASE_DOC.length),
        "",
        LEASE_MARKER,
        "",
      ].join("\n"),
      "scripts/lib/lease.ts": STRANDED_DOC,
    },
  },
  {
    name: "a split that keeps a statement",
    pinned: `${LEASE_AT_PIN}\n${KEPT_TAIL}`,
    released: {
      "scripts/lib/lease-recovery.ts": LEASE_RECOVERY,
      "scripts/lib/lease.ts": `${LEASE_RELEASED}\n${KEPT_TAIL}`,
    },
  },
  {
    name: "a move into a file that existed at the pin",
    pinned: LEASE_AT_PIN,
    released: {
      "scripts/lib/core.ts": `${CORE_AT_PIN}\n${RELINQUISH_TEXT}`,
      "scripts/lib/lease.ts": LEASE_AT_PIN.replace(`${RELINQUISH_TEXT}\n`, ""),
    },
  },
  {
    name: "a rename away",
    pinned: LEASE_AT_PIN,
    released: {
      "scripts/lib/lease-core.ts": LEASE_AT_PIN,
      "scripts/lib/lease.ts": null,
    },
  },
  ...[
    TEMPLATE_MOVED,
    TEMPLATE_LOOKALIKE,
    REGEX_IN_INTERPOLATION,
    CRLF_CONTINUATION,
  ].map((pinned, index) => ({
    name: `an in-place rename that copies a literal-heavy declaration (${index + 1})`,
    pinned,
    released: {
      "scripts/lib/lease-recovery.ts": pinned,
      "scripts/lib/lease.ts": pinned.replace("const moved", "const retained"),
    },
  })),
  {
    name: "a move behind a template look-alike",
    pinned: `${LOOKALIKE_REAL}\n${LOOKALIKE_EXAMPLE}`,
    released: {
      "scripts/lib/lease-recovery.ts": `${LOOKALIKE_REAL}\n`,
      "scripts/lib/lease.ts": LOOKALIKE_EXAMPLE,
    },
  },
  {
    name: "a move behind a regex backtick",
    pinned: REGEX_BACKTICK_PINNED,
    released: {
      "scripts/lib/lease-recovery.ts": `${LOOKALIKE_REAL}\n`,
      "scripts/lib/lease.ts": REGEX_BACKTICK_RELEASED,
    },
  },
  {
    name: "a move beside a regex character class",
    pinned: REGEX_CLASS_PINNED,
    released: {
      "scripts/lib/lease-recovery.ts": "export const moved = 1;\n",
      "scripts/lib/lease.ts": "export function prep() { return /[`]/; }\n",
    },
  },
  {
    name: "a move that copies the whole old file",
    pinned: GAP_PINNED,
    released: {
      "scripts/lib/lease-recovery.ts": GAP_PINNED,
      "scripts/lib/lease.ts": GAP_PINNED.replace(
        "export const moved = 1;\n",
        ""
      ),
    },
  },
];

/** The safety rule's significant line: an identifier character and eight non-blank characters. */
const isSignificant = (line: string): boolean =>
  line.replace(WHITESPACE_PATTERN, "").length >= 8 &&
  IDENTIFIER_PATTERN.test(line);

/**
 * A runtime-layout fork cut from a pin that holds the lease module, and a
 * 0.3.0 release whose packaged files are `released` (by default the split
 * that moves `relinquish` and `LEASE_MARKER` into lease-recovery.ts).
 */
// Windows cannot materialize a literal "<path bytes ...>" filename.
// Keep it in the fixture's pinned Git tree only. The released tree drops
// this path, and the fork copies only scripts, evals, references and SPEC.
const pinDisplayLabel = (upstream: string, pin: string, label: string) => {
  const object = (args: string[], input: string) => {
    const result = spawnSync(["git", "-C", upstream, ...args], {
      stderr: "pipe",
      stdin: Buffer.from(input),
      stdout: "pipe",
    });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  const blob = object(["hash-object", "-w", "--stdin"], "");
  let entry = `100644 blob ${blob}\t${label}`;
  for (const [tree, name, replacing] of [
    ["HEAD:skills/simple-changes", "simple-changes", label],
    ["HEAD:skills", "skills", "simple-changes"],
    ["HEAD", "", "skills"],
  ] as const) {
    const entries = git(upstream, ["ls-tree", tree])
      .split("\n")
      .filter((row) => !row.endsWith(`\t${replacing}`));
    const id = object(["mktree"], [...entries, entry, ""].join("\n"));
    if (!name) {
      const commit = object(
        ["commit-tree", id, "-p", pin],
        "Add pinned label\n"
      );
      git(upstream, ["update-ref", "HEAD", commit, pin]);
      expect(
        git(upstream, [
          "ls-tree",
          "--name-only",
          "HEAD:skills/simple-changes",
        ]).split("\n")
      ).toContain(label);
      return commit;
    }
    entry = `040000 tree ${id}\t${name}`;
  }
  throw new Error("missing fixture root tree");
};

const movedFixture = (
  options: {
    forkFiles?: Record<string, string>;
    forkLease?: (pinned: string) => string | null;
    pinned?: string;
    /** Other packaged files the pin adds, which the fork copies too. */
    pinnedExtra?: Record<string, string>;
    pinnedLabel?: string;
    released?: Record<string, string | null>;
  } = {}
): Fixture => {
  const fixture = createFixture();
  const pinnedLease = options.pinned ?? LEASE_AT_PIN;
  const basePin = commitPackage(
    fixture.upstream,
    "feat(lease): Add the lease module",
    { ...options.pinnedExtra, "scripts/lib/lease.ts": pinnedLease }
  );
  const pin = options.pinnedLabel
    ? pinDisplayLabel(fixture.upstream, basePin, options.pinnedLabel)
    : basePin;
  const fork = join(
    fixture.base,
    "Developer",
    "moved",
    "skills",
    "acme-simple-changes"
  );
  const packaged = join(fixture.upstream, "skills/simple-changes");
  for (const directory of ["scripts", "evals"]) {
    cpSync(join(packaged, directory), join(fork, "runtime", directory), {
      recursive: true,
    });
  }
  cpSync(join(packaged, "references"), join(fork, "references"), {
    recursive: true,
  });
  write(fork, "SPEC.md", readFileSync(join(packaged, "SPEC.md"), "utf8"));
  write(
    fork,
    "SKILL.md",
    `---\nname: acme-simple-changes\n---\n\n# Acme Simple Changes\n\nForked from \`simple-changes\` @ \`${pin}\`. Acme-specific deltas: none.\n\nIntro line, revised.\n\n## Rules\n\nRule one.\n`
  );
  const forkLease = options.forkLease?.(pinnedLease);
  if (forkLease === null) {
    rmSync(join(fork, LEASE_PATH));
  } else if (forkLease !== undefined) {
    write(fork, LEASE_PATH, forkLease);
  }
  for (const [path, contents] of Object.entries(options.forkFiles ?? {})) {
    write(fork, path, contents);
  }
  const released = options.released ?? {
    "scripts/lib/lease-recovery.ts": LEASE_RECOVERY,
    "scripts/lib/lease.ts": LEASE_RELEASED,
  };
  for (const [path, contents] of Object.entries(released)) {
    if (contents === null) {
      rmSync(join(packaged, path));
    }
  }
  const release = commitPackage(
    fixture.upstream,
    "chore(release): Publish Simple Changes 0.3.0",
    {
      "CHANGELOG.md": changelogThrough("0.3.0", "0.2.0", "0.1.0"),
      ...Object.fromEntries(
        Object.entries(released).filter(
          (pair): pair is [string, string] => pair[1] !== null
        )
      ),
    }
  );
  return {
    ...fixture,
    fork,
    pin,
    release,
    source: installSnapshot(fixture, "moved"),
  };
};

const planMoved = (fixture: Fixture): ForkPlan =>
  planForkUpdate({
    fork: fixture.fork,
    source: fixture.source,
    upstream: fixture.upstream,
  });

const entryOf = (plan: ForkPlan, forkPath: string): PlanEntry | undefined =>
  plan.entries.find((entry) => entry.forkPath === forkPath);

/** Whether `git merge-file` merges the three versions without a conflict. */
const mergesCleanly = (ours: string, base: string, theirs: string): boolean => {
  const directory = mkdtempSync(join(tmpdir(), "update-local-forks-merge-"));
  scratch.push(directory);
  for (const [name, contents] of Object.entries({ base, ours, theirs })) {
    writeFileSync(join(directory, name), contents);
  }
  return (
    spawnSync(
      [
        "git",
        "merge-file",
        "-p",
        join(directory, "ours"),
        join(directory, "base"),
        join(directory, "theirs"),
      ],
      { stderr: "pipe", stdout: "pipe" }
    ).exitCode === 0
  );
};

describe("update-local-forks moved declarations", () => {
  test("conflicts a file whose moved declaration the fork edited and still writes its new home", () => {
    const fixture = movedFixture({ forkLease: editRelinquish });
    const plan = planMoved(fixture);
    const lease = entryOf(plan, LEASE_PATH);
    const recovery = entryOf(plan, RECOVERY_PATH);

    expect(lease).toMatchObject({ action: "conflict", sidecarDigest: null });
    expect(lease?.reason).toBe(
      `Upstream moved 2 declarations out of this file, and the fork changed 1: \`relinquish\` (edited) -> ${RECOVERY_PATH}. Each arrives in its new file without the fork's change, so this file conflicts even where its lines merge. Take the installed upstream version of this file, re-apply each change where its code lives now (in its new file, or in this file for a statement that stays here; for a removed declaration, remove it there; the sidecar header lists the diffs), then delete ${LEASE_PATH}.upstream-merge.`
    );
    expect(lease?.content).toStartWith(
      [
        "== update-local-forks: moved declarations ==",
        `Upstream moved these declarations out of ${LEASE_PATH}, and the fork changed them; each arrives in its new file without the fork's change:`,
        `- \`relinquish\` (edited) -> ${RECOVERY_PATH}`,
      ].join("\n")
    );
    expect(lease?.content).toContain(
      "`relinquish`, pinned upstream -> fork:\n--- pinned upstream\n+++ fork\n@@"
    );
    expect(lease?.content).toContain('+  if (holder === "") {');
    expect(lease?.content).toContain(
      "== end of moved declarations; the merge of this file follows ==\n"
    );
    // The new home is still written, as upstream has it, and points back.
    expect(recovery).toMatchObject({ action: "add", content: LEASE_RECOVERY });
    expect(recovery?.reason).toBe(
      `New upstream runtime file. Receives \`relinquish\` moved from ${LEASE_PATH} without the fork's change; re-apply it here (see ${LEASE_PATH}).`
    );
    expect(plan.pinUpdate.to).toBe(fixture.release);

    const before = readFileSync(join(fixture.fork, LEASE_PATH), "utf8");
    const receipt = applyForkPlan(plan);
    expect(receipt.conflicts).toEqual([LEASE_PATH]);
    expect(receipt.written).toContain(`${LEASE_PATH}.upstream-merge`);
    expect(receipt.written).toContain(RECOVERY_PATH);
    expect(receipt.pin.to).toBe(fixture.release);
    expect(readFileSync(join(fixture.fork, LEASE_PATH), "utf8")).toBe(before);
    expect(readFileSync(join(fixture.fork, RECOVERY_PATH), "utf8")).toBe(
      LEASE_RECOVERY
    );
    const sidecar = readFileSync(
      join(fixture.fork, `${LEASE_PATH}.upstream-merge`),
      "utf8"
    );
    expect(sidecar).toStartWith("== update-local-forks: moved declarations ==");

    // Once the pin moved, the sidecar is the record: the file stays in review.
    const pending = planMoved(fixture);
    expect(pending.pinUpdate.from).toBe(fixture.release);
    expect(entryOf(pending, LEASE_PATH)).toMatchObject({
      action: "review",
      reason: `Upstream moved declarations the fork changed out of this file; ${LEASE_PATH}.upstream-merge lists each one, its new file, and the fork's diff. Re-apply each change where its code lives now, settle this file as the sidecar says, then delete the sidecar.`,
    });
  });

  test("never tells a fork that also changed the old file elsewhere to take upstream's version", () => {
    const acme = "export const acmeOnly = true;";
    const fixture = movedFixture({
      forkLease: (pinned) => `${editRelinquish(pinned)}\n${acme}\n`,
    });
    const lease = entryOf(planMoved(fixture), LEASE_PATH);

    expect(lease?.action).toBe("conflict");
    expect(lease?.reason).toContain(
      "Settle this file from the merge below the sidecar header, taking upstream's side wherever it took moved code out,"
    );
    expect(lease?.reason).not.toContain("Take the installed upstream version");
    expect(lease?.content).toContain(acme);
  });

  test("fails closed, losing nothing, when the fork changed a statement that follows a moved declaration", () => {
    // A declaration's chunk runs to the next top-level declaration, so a
    // statement right after it counts as part of it. Upstream kept this one
    // in the old file; the per-file merge is clean, but the plan cannot tell
    // the statement from the declaration, so it conflicts rather than guess.
    const loaded = 'console.info("lease module loaded");';
    const acme = 'console.info("acme lease module loaded");';
    const tail = `// Loaded once per process.\n${loaded}\n`;
    const pinned = `${LEASE_AT_PIN}\n${tail}`;
    const released = `${LEASE_RELEASED}\n${tail}`;
    const forkLease = (source: string): string => source.replace(loaded, acme);
    expect(mergesCleanly(forkLease(pinned), pinned, released)).toBe(true);
    const fixture = movedFixture({
      forkLease,
      pinned,
      released: {
        "scripts/lib/lease-recovery.ts": LEASE_RECOVERY,
        "scripts/lib/lease.ts": released,
      },
    });
    const plan = planMoved(fixture);
    const lease = entryOf(plan, LEASE_PATH);

    expect(lease?.action).toBe("conflict");
    expect(lease?.reason).toContain(
      `the fork changed 1: \`LEASE_MARKER\` (edited) -> ${RECOVERY_PATH}.`
    );
    // The resolution keeps a change to a statement that stays in this file,
    // and the merge behind the header still carries it.
    expect(lease?.reason).toContain(
      "or in this file for a statement that stays here"
    );
    expect(lease?.content).toContain(`+${acme}`);
    expect(
      lease?.content?.split(
        "== end of moved declarations; the merge of this file follows ==\n"
      )[1]
    ).toContain(acme);
    expect(entryOf(plan, RECOVERY_PATH)?.action).toBe("add");
    expect(plan.pinUpdate.to).toBe(fixture.release);
  });

  test("conflicts an edit inside a moved template literal even when upstream keeps its text in the old file", () => {
    // Upstream renamed the declaration in the old file and moved the original
    // name to a new file: Git sees only the header line change, and the
    // fork's edit to the template text merges cleanly into the renamed copy.
    // A column-0 line inside the template that reads as a declaration ends
    // the named chunk early, so naming cannot tell; the file rule still
    // conflicts, and the reason falls back to naming the move only.
    const named = `the fork changed 1: \`moved\` (edited) -> ${RECOVERY_PATH}.`;
    const unnamed = `Upstream moved code out of this file to ${RECOVERY_PATH}, and the fork changed this file;`;
    for (const [body, said] of [
      ["first\nsecond", named],
      ["first\nconst text = example;", unnamed],
    ] as const) {
      const moved = `export const moved = \`\n${body}\nbase\n\`;\n`;
      const retained = moved.replace("const moved", "const retained");
      const forkLease = (source: string): string =>
        source.replace("\nbase\n", "\nfork edit\n");
      expect(mergesCleanly(forkLease(moved), moved, retained)).toBe(true);
      const fixture = movedFixture({
        forkLease,
        pinned: moved,
        released: {
          "scripts/lib/lease-recovery.ts": moved,
          "scripts/lib/lease.ts": retained,
        },
      });
      const lease = entryOf(planMoved(fixture), LEASE_PATH);

      expect(lease?.action).toBe("conflict");
      expect(lease?.reason).toContain(said);
    }
  });

  test("conflicts an edit to a moved declaration whose literal text could mislead the reader", () => {
    // Each pinned declaration is valid JavaScript whose text a parser-free
    // reader could misjudge: a regex inside `${}` holding a brace and a
    // backtick, and a CRLF string continuation. Upstream renamed it in place
    // and copied the original into a new file, so the per-file merge is clean.
    const interpolation = ["$", "{"].join("");
    const cases = [
      [
        "export const moved = `",
        `${interpolation}/}\`/.test("x")}`,
        "const fake = 1;",
        "first",
        "second",
        "base",
        "`;",
        "",
      ].join("\n"),
      'export const moved = "first\\\r\nconst fake = 1;\\\r\nsecond\\\r\nbase";\r\n',
    ];
    for (const moved of cases) {
      const retained = moved.replace("const moved", "const retained");
      const forkLease = (source: string): string =>
        source.replace("base", "fork edit");
      expect(mergesCleanly(forkLease(moved), moved, retained)).toBe(true);
      const fixture = movedFixture({
        forkLease,
        pinned: moved,
        released: {
          "scripts/lib/lease-recovery.ts": moved,
          "scripts/lib/lease.ts": retained,
        },
      });
      const lease = entryOf(planMoved(fixture), LEASE_PATH);

      // The safety rule reads whole files, so no literal can mislead it.
      expect(lease?.action).toBe("conflict");
      expect(lease?.reason).toContain(
        `Upstream moved code out of this file to ${RECOVERY_PATH}, and the fork changed this file;`
      );
      expect(lease?.content).toContain("+fork edit");
    }
  });

  test("conflicts a removal that a look-alike inside a template literal would otherwise mask", () => {
    const real = 'export const moved = "base";';
    const example = 'export const example = `\nconst moved = "example";\n`;\n';
    const pinned = `${real}\n${example}`;
    const fixture = movedFixture({
      forkLease: () => example,
      pinned,
      released: {
        "scripts/lib/lease-recovery.ts": `${real}\n`,
        "scripts/lib/lease.ts": example,
      },
    });
    const plan = planMoved(fixture);

    expect(entryOf(plan, LEASE_PATH)?.action).toBe("conflict");
    expect(entryOf(plan, LEASE_PATH)?.reason).toContain(
      `Upstream moved code out of this file to ${RECOVERY_PATH}, and the fork changed this file;`
    );
    expect(entryOf(plan, RECOVERY_PATH)?.action).toBe("add");
  });

  test("conflicts a removal that a regex backtick could hide behind a template look-alike", () => {
    // Round 5: the fork took the declaration out of the old file, just as
    // upstream did, and the old file now holds a look-alike in a template
    // after a regex with a backtick. Only the new file brings it back.
    const fixture = movedFixture({
      forkLease: () => REGEX_BACKTICK_RELEASED,
      pinned: REGEX_BACKTICK_PINNED,
      released: {
        "scripts/lib/lease-recovery.ts": `${LOOKALIKE_REAL}\n`,
        "scripts/lib/lease.ts": REGEX_BACKTICK_RELEASED,
      },
    });
    const plan = planMoved(fixture);

    expect(entryOf(plan, LEASE_PATH)?.action).toBe("conflict");
    expect(entryOf(plan, LEASE_PATH)?.reason).toContain(
      `out of this file to ${RECOVERY_PATH}`
    );
    expect(entryOf(plan, RECOVERY_PATH)?.action).toBe("add");
  });

  test("keeps today's plan for an untouched fork whatever its literals hold", () => {
    // Round 5: a regex character class holding a backtick. The fork's old
    // file equals the pin, so the plan is exactly what it was before moves
    // were read.
    const fixture = movedFixture({
      pinned: REGEX_CLASS_PINNED,
      released: {
        "scripts/lib/lease-recovery.ts": "export const moved = 1;\n",
        "scripts/lib/lease.ts": "export function prep() { return /[`]/; }\n",
      },
    });
    const plan = planMoved(fixture);

    expect(entryOf(plan, LEASE_PATH)).toMatchObject({
      action: "update",
      reason: "Changed upstream only; apply the upstream version.",
    });
    expect(entryOf(plan, RECOVERY_PATH)).toMatchObject({
      action: "add",
      reason: "New upstream runtime file.",
    });
    for (const entry of plan.entries) {
      expect(entry.reason).not.toMatch(MOVE_TEXT_PATTERN);
      expect(entry.notes).toBeUndefined();
    }
  });

  test("conflicts by design when the fork changed a declaration that stays beside one that moved", () => {
    // Round 5: the new file copies the whole old file, so the moved
    // declaration's lines and the one that stays read alike; any fork change
    // to a file code moved out of conflicts, and the merge keeps the change.
    const forkLease = (source: string): string =>
      source.replace("const stayed = 1;", "const stayed = 2;");
    const released = GAP_PINNED.replace("export const moved = 1;\n", "");
    expect(mergesCleanly(forkLease(GAP_PINNED), GAP_PINNED, released)).toBe(
      true
    );
    const fixture = movedFixture({
      forkLease,
      pinned: GAP_PINNED,
      released: {
        "scripts/lib/lease-recovery.ts": GAP_PINNED,
        "scripts/lib/lease.ts": released,
      },
    });
    const lease = entryOf(planMoved(fixture), LEASE_PATH);

    expect(lease?.action).toBe("conflict");
    expect(
      lease?.content?.split(
        "== end of moved declarations; the merge of this file follows ==\n"
      )[1]
    ).toContain("export const stayed = 2;");
  });

  test("conflicts a removal that a changed file newly declaring the name would undo, whatever else the fork carries", () => {
    // Upstream moves `relinquish` into core.ts, which existed at the pin, and
    // into a new file the fork already carries with content of its own. The
    // new file is never written over, but core.ts updates and brings the
    // declaration the fork removed back.
    const relinquish = `${RELINQUISH.join("\n")}\n`;
    const core = "export const core = 2;\n";
    const withoutRelinquish = (source: string): string =>
      source.replace(`${relinquish}\n`, "");
    const fixture = movedFixture({
      forkFiles: { [RECOVERY_PATH]: "export const other = true;\n" },
      forkLease: withoutRelinquish,
      released: {
        "scripts/lib/core.ts": `${core}\n${relinquish}`,
        "scripts/lib/lease-recovery.ts": relinquish,
        "scripts/lib/lease.ts": withoutRelinquish(LEASE_AT_PIN),
      },
    });
    const plan = planMoved(fixture);

    expect(entryOf(plan, LEASE_PATH)?.action).toBe("conflict");
    expect(entryOf(plan, LEASE_PATH)?.reason).toContain(
      `\`relinquish\` (removed) -> runtime/scripts/lib/core.ts or ${RECOVERY_PATH}`
    );
    expect(entryOf(plan, "runtime/scripts/lib/core.ts")?.action).toBe("update");
    expect(entryOf(plan, RECOVERY_PATH)?.action).toBe("conflict");
  });

  test("conflicts a fork copy of a moved declaration in a file that existed at the pin", () => {
    // The fork moved the declaration itself, with an edit, into a file upstream
    // also moves it to; that file merges, so the copy is compared, not trusted.
    const relinquish = `${RELINQUISH.join("\n")}\n`;
    const core = "export const core = 2;\n";
    const fixture = movedFixture({
      forkFiles: {
        "runtime/scripts/lib/core.ts": `${core}\n${editRelinquish(relinquish)}`,
      },
      forkLease: (source) => source.replace(`${RELINQUISH.join("\n")}\n\n`, ""),
      released: {
        "scripts/lib/core.ts": `${core}\n${relinquish}`,
        "scripts/lib/lease.ts": LEASE_AT_PIN.replace(
          `${RELINQUISH.join("\n")}\n\n`,
          ""
        ),
      },
    });
    const lease = entryOf(planMoved(fixture), LEASE_PATH);

    expect(lease?.action).toBe("conflict");
    expect(lease?.reason).toContain(
      "`relinquish` (edited) -> runtime/scripts/lib/core.ts"
    );
  });

  test("leaves a fork that kept every moved declaration with today's plan", () => {
    const fixture = movedFixture();
    const plan = planMoved(fixture);
    const byPath = Object.fromEntries(
      plan.entries.map((entry) => [entry.forkPath, entry.action])
    );

    expect(byPath).toMatchObject({
      "CHANGELOG.md": "skip",
      [LEASE_PATH]: "update",
      [RECOVERY_PATH]: "add",
      "SKILL.md": "update",
    });
    expect(entryOf(plan, LEASE_PATH)).toEqual({
      action: "update",
      content: LEASE_RELEASED,
      forkDigest: createHash("sha256").update(LEASE_AT_PIN).digest("hex"),
      forkPath: LEASE_PATH,
      reason: "Changed upstream only; apply the upstream version.",
      upstreamPath: "scripts/lib/lease.ts",
    });
    expect(entryOf(plan, RECOVERY_PATH)).toEqual({
      action: "add",
      content: LEASE_RECOVERY,
      forkDigest: null,
      forkPath: RECOVERY_PATH,
      reason: "New upstream runtime file.",
      upstreamPath: "scripts/lib/lease-recovery.ts",
    });
    expect(plan.summary).toMatchObject({
      add: 1,
      conflict: 0,
      merge: 0,
      review: 0,
      update: 2,
    });
    for (const entry of plan.entries) {
      expect(entry.reason).not.toMatch(MOVE_TEXT_PATTERN);
      expect(entry.notes).toBeUndefined();
    }
    expect(plan.pinUpdate.to).toBe(fixture.release);
  });

  test("conflicts a file whose moved declaration the fork removed, even where it matches upstream", () => {
    // The fork dropped both declarations upstream moves; its file now equals
    // upstream's but for the re-export, so the per-file merge is clean and
    // the new file would bring both back without a word.
    const removed = (pinned: string): string =>
      pinned
        .replace(`${RELINQUISH.join("\n")}\n\n`, "")
        .replace(`\n${LEASE_MARKER}\n`, "");
    expect(
      mergesCleanly(removed(LEASE_AT_PIN), LEASE_AT_PIN, LEASE_RELEASED)
    ).toBe(true);
    const fixture = movedFixture({ forkLease: removed });
    const plan = planMoved(fixture);
    const lease = entryOf(plan, LEASE_PATH);

    expect(lease).toMatchObject({ action: "conflict", sidecarDigest: null });
    expect(lease?.reason).toContain(
      `the fork changed 2: \`relinquish\` (removed) -> ${RECOVERY_PATH}; \`LEASE_MARKER\` (removed) -> ${RECOVERY_PATH}.`
    );
    expect(lease?.content).toContain(
      `- \`LEASE_MARKER\` (removed) -> ${RECOVERY_PATH}`
    );
    expect(lease?.content).toContain(`-${LEASE_MARKER}`);
    expect(entryOf(plan, RECOVERY_PATH)?.reason).toContain(
      `Receives \`relinquish\`, \`LEASE_MARKER\` moved from ${LEASE_PATH}`
    );
    expect(plan.pinUpdate.to).toBe(fixture.release);
  });

  test("conflicts a fork edit to a moved declaration that sits far from upstream's change", () => {
    // A mechanical split that cuts at the declaration line leaves its doc
    // comment behind. The fork edited that comment, four lines from what
    // upstream removed, so the per-file merge is clean and would leave the
    // edit stranded above nothing while the code arrives in the new file.
    const strandedDoc = [
      LEASE_IMPORT,
      "",
      'export { LEASE_MARKER, relinquish } from "./lease-recovery.ts";',
      "",
      ...READ_LEASE,
      "",
      ...LEASE_DOC,
      "",
    ].join("\n");
    const recovery = [
      ...RELINQUISH.slice(LEASE_DOC.length),
      "",
      LEASE_MARKER,
      "",
    ].join("\n");
    const editDoc = (pinned: string): string =>
      pinned.replace(
        " * Gives the lease back after a failed finalization.",
        " * Gives the lease back after a failed or aborted finalization."
      );
    expect(
      mergesCleanly(editDoc(LEASE_AT_PIN), LEASE_AT_PIN, strandedDoc)
    ).toBe(true);
    const fixture = movedFixture({
      forkLease: editDoc,
      released: {
        "scripts/lib/lease-recovery.ts": recovery,
        "scripts/lib/lease.ts": strandedDoc,
      },
    });
    const plan = planMoved(fixture);
    const lease = entryOf(plan, LEASE_PATH);

    expect(lease).toMatchObject({ action: "conflict", sidecarDigest: null });
    expect(lease?.reason).toContain(
      `the fork changed 1: \`relinquish\` (edited) -> ${RECOVERY_PATH}.`
    );
    // The clean merge follows the header, so nothing of it is lost either.
    expect(lease?.content).toContain(
      "== end of moved declarations; the merge of this file follows ==\n"
    );
    expect(lease?.content).toContain(
      "+ * Gives the lease back after a failed or aborted finalization."
    );
    expect(entryOf(plan, RECOVERY_PATH)?.action).toBe("add");
    expect(plan.pinUpdate.to).toBe(fixture.release);
  });

  test("notes fork-owned probes that read moved text from the old file, without blocking", () => {
    const testScript = [
      "#!/bin/sh",
      "set -eu",
      `grep -q 'readLease' ${LEASE_PATH}`,
      `grep -q 'lease-marker-v1' "$skill_dir/${LEASE_PATH}"`,
      "grep -q 'released by' \\",
      `  ${LEASE_PATH}`,
      "grep -q 'lease-marker-v1' runtime/scripts/lib/other.ts",
      "",
    ].join("\n");
    const fixture = movedFixture({
      forkFiles: { "scripts/test.sh": testScript },
    });
    const plan = planMoved(fixture);
    const probe = entryOf(plan, "scripts/test.sh");

    expect(probe).toMatchObject({
      action: "keep-fork-only",
      reason: "Fork-owned file with no upstream counterpart.",
    });
    expect(probe?.notes).toEqual([
      `Advisory: these lines read text that upstream moved out of the file they name, so a check reading that file no longer finds it; point each at the file that holds the text now: line 4: \`lease-marker-v1\` left ${LEASE_PATH} for ${RECOVERY_PATH}; lines 5-6: \`released by\` left ${LEASE_PATH} for ${RECOVERY_PATH}.`,
    ]);
    // Advisory only: nothing else in the plan changes and the pin moves.
    expect(entryOf(plan, LEASE_PATH)?.action).toBe("update");
    expect(plan.summary.conflict).toBe(0);
    expect(plan.pinUpdate.to).toBe(fixture.release);

    const text = spawnSync(
      [
        process.execPath,
        cliPath,
        "plan",
        "--fork",
        fixture.fork,
        "--source",
        fixture.source,
        "--upstream",
        fixture.upstream,
      ],
      { stderr: "pipe", stdout: "pipe" }
    );
    expect(text.exitCode).toBe(0);
    expect(decoder.decode(text.stdout)).toContain(
      "  note     scripts/test.sh: Advisory: these lines read text"
    );
    // A saved plan carrying notes validates and applies.
    const planPath = join(fixture.base, "moved-plan.json");
    writeFileSync(planPath, JSON.stringify(plan));
    const applied = spawnSync(
      [process.execPath, cliPath, "apply", "--plan", planPath, "--json"],
      { stderr: "pipe", stdout: "pipe" }
    );
    expect(applied.exitCode).toBe(0);
    expect(JSON.parse(decoder.decode(applied.stdout))).toMatchObject({
      conflicts: [],
      pin: { from: fixture.pin, to: fixture.release },
    });
    expect(readFileSync(join(fixture.fork, "scripts/test.sh"), "utf8")).toBe(
      testScript
    );
  });

  test("conflicts a file upstream renamed away after the fork edited a declaration in it", () => {
    const fixture = movedFixture({
      forkLease: editRelinquish,
      released: {
        "scripts/lib/lease-core.ts": LEASE_AT_PIN,
        "scripts/lib/lease.ts": null,
      },
    });
    const plan = planMoved(fixture);
    const lease = entryOf(plan, LEASE_PATH);
    const core = "runtime/scripts/lib/lease-core.ts";

    expect(lease).toMatchObject({ action: "conflict", sidecarDigest: null });
    expect(lease?.reason).toContain(
      `Upstream moved 3 declarations out of this file, and the fork changed 1: \`relinquish\` (edited) -> ${core}.`
    );
    expect(lease?.reason).toContain("Delete this file as upstream did");
    expect(lease?.content).toEndWith(
      "== end of moved declarations; upstream removed this file ==\n"
    );
    expect(entryOf(plan, core)?.action).toBe("add");

    const receipt = applyForkPlan(plan);
    expect(receipt.conflicts).toEqual([LEASE_PATH]);
    expect(existsSync(join(fixture.fork, LEASE_PATH))).toBe(true);
    // The old file now has no upstream counterpart; its sidecar keeps it in
    // review until it is settled, then it is the fork's own file.
    expect(entryOf(planMoved(fixture), LEASE_PATH)?.action).toBe("review");
    rmSync(join(fixture.fork, `${LEASE_PATH}.upstream-merge`));
    expect(entryOf(planMoved(fixture), LEASE_PATH)?.action).toBe(
      "keep-fork-only"
    );
  });

  test("holds the pin while an earlier sidecar waits on a file that lost a fork-edited declaration", () => {
    const earlier = "earlier merge\n";
    const fixture = movedFixture({
      forkFiles: { [`${LEASE_PATH}.upstream-merge`]: earlier },
      forkLease: editRelinquish,
    });
    const plan = planMoved(fixture);
    const lease = entryOf(plan, LEASE_PATH);
    const forkLease = readFileSync(join(fixture.fork, LEASE_PATH), "utf8");

    // A new sidecar would overwrite the earlier one, and a moved pin would
    // hide the moves from every later plan: bind the sidecar, hold the pin.
    expect(lease).toMatchObject({
      action: "conflict",
      forkDigest: createHash("sha256").update(forkLease).digest("hex"),
      sidecarDigest: createHash("sha256").update(earlier).digest("hex"),
    });
    expect(lease?.content).toBeUndefined();
    expect(lease?.reason).toContain(
      `This file still waits on ${LEASE_PATH}.upstream-merge; settle that sidecar and delete it, then plan again so the move is planned.`
    );
    expect(plan.pinUpdate.to).toBeNull();
    expect(plan.pinUpdate.reason).toContain(
      "still waits on an earlier sidecar"
    );
    expect(entryOf(plan, "SKILL.md")?.action).toBe("review");
    expect(entryOf(plan, RECOVERY_PATH)?.action).toBe("add");

    const receipt = applyForkPlan(plan);
    expect(receipt.conflicts).toEqual([LEASE_PATH]);
    expect(receipt.pin.to).toBeNull();
    expect(
      readFileSync(join(fixture.fork, `${LEASE_PATH}.upstream-merge`), "utf8")
    ).toBe(earlier);

    rmSync(join(fixture.fork, `${LEASE_PATH}.upstream-merge`));
    const settled = planMoved(fixture);
    expect(entryOf(settled, LEASE_PATH)?.content).toStartWith(
      "== update-local-forks: moved declarations =="
    );
    expect(settled.pinUpdate.to).toBe(fixture.release);
  });

  test("raises a held move again until the pin advances, never writing over the carried change", () => {
    // A new reference the fork does not record holds the pin, so the next
    // plan still compares against the old base. The fork's old file still
    // differs from the pin, so it conflicts again; the new file, which the
    // fork now carries with its change, is never written over.
    const fixture = movedFixture({
      forkLease: editRelinquish,
      released: {
        "references/fresh.md": "# Fresh\n",
        "scripts/lib/lease-recovery.ts": LEASE_RECOVERY,
        "scripts/lib/lease.ts": LEASE_RELEASED,
      },
    });
    const plan = planMoved(fixture);
    expect(entryOf(plan, LEASE_PATH)?.action).toBe("conflict");
    expect(plan.pinUpdate.to).toBeNull();
    applyForkPlan(plan);

    // Resolved as the sidecar says: the change re-applied in its new file,
    // upstream's old file taken, the sidecar deleted.
    const carried = editRelinquish(LEASE_RECOVERY);
    write(fixture.fork, RECOVERY_PATH, carried);
    write(fixture.fork, LEASE_PATH, LEASE_RELEASED);
    rmSync(join(fixture.fork, `${LEASE_PATH}.upstream-merge`));
    const next = planMoved(fixture);
    expect(next.pinUpdate.from).toBe(fixture.pin);
    expect(entryOf(next, LEASE_PATH)?.action).toBe("conflict");
    expect(entryOf(next, RECOVERY_PATH)?.action).toBe("conflict");
    applyForkPlan(next);
    expect(readFileSync(join(fixture.fork, RECOVERY_PATH), "utf8")).toBe(
      carried
    );
  });

  test("settles a held move once both files are named as merged by hand", () => {
    const fixture = movedFixture({
      forkLease: editRelinquish,
      released: {
        "references/fresh.md": "# Fresh\n",
        "scripts/lib/lease-recovery.ts": LEASE_RECOVERY,
        "scripts/lib/lease.ts": LEASE_RELEASED,
      },
    });
    applyForkPlan(planMoved(fixture));
    const carried = editRelinquish(LEASE_RECOVERY);
    write(fixture.fork, RECOVERY_PATH, carried);
    write(fixture.fork, LEASE_PATH, LEASE_RELEASED);
    rmSync(join(fixture.fork, `${LEASE_PATH}.upstream-merge`));
    write(
      fixture.fork,
      "references/fork-maintenance.md",
      "# Acme fork maintenance\n\n## Intentional omissions\n\n- `references/fresh.md`: Acme keeps no fresh notes.\n"
    );

    const settled = planForkUpdate({
      fork: fixture.fork,
      resolved: {
        against: fixture.release,
        paths: [LEASE_PATH, RECOVERY_PATH],
      },
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(entryOf(settled, LEASE_PATH)?.action).toBe("keep-fork-delta");
    expect(entryOf(settled, RECOVERY_PATH)?.action).toBe("keep-fork-delta");
    expect(settled.pinUpdate.to).toBe(fixture.release);

    const receipt = applyForkPlan(settled);
    expect(receipt.conflicts).toEqual([]);
    expect(readFileSync(join(fixture.fork, RECOVERY_PATH), "utf8")).toBe(
      carried
    );
    expect(existsSync(join(fixture.fork, `${LEASE_PATH}.upstream-merge`))).toBe(
      false
    );
    expect(planMoved(fixture).summary.conflict).toBe(0);
  });

  test("still reviews a fork-owned command gate that waits on a moved-code sidecar", () => {
    // Round 6: a fork-only file whose sidecar records moved code is a review
    // item, and it must still be weighed as a gate when upstream adds a
    // command, so the pin holds for the gate as it does without the sidecar.
    const gate = "scripts/simple-changes-runtime.sh";
    const fixture = movedFixture({
      forkFiles: {
        [gate]: [
          "#!/bin/sh",
          'case "$1" in',
          "  help | initialize | loop | worktree | prune) ;;",
          "  *) exit 64 ;;",
          "esac",
          "",
        ].join("\n"),
        [`${gate}.upstream-merge`]:
          "== update-local-forks: moved declarations ==\nearlier move\n",
      },
      released: {
        "scripts/lib/lease-recovery.ts": LEASE_RECOVERY,
        "scripts/lib/lease.ts": LEASE_RELEASED,
        "scripts/simple-changes.ts": cliSource([...RELEASED_COMMANDS, "ship"]),
      },
    });
    const plan = planMoved(fixture);
    const entry = entryOf(plan, gate);

    expect(entry?.action).toBe("review");
    expect(entry?.reason).toContain(`${gate}.upstream-merge lists each one`);
    expect(entry?.reason).toContain("Upstream added ship");
    expect(plan.pinUpdate.to).toBeNull();
    expect(plan.pinUpdate.reason).toContain("gate review");
  });

  test("conflicts when code moved out only into the packaged changelog", () => {
    // Round 7: the changelog is the fork's own history and never planned, but
    // a line moved there still counts as moved code.
    const pinned = "export const moved = 1;\nexport const kept = 2;\n";
    const released = "export const kept = 2;\n";
    const fixture = movedFixture({
      forkLease: () => released,
      pinned,
      released: {
        "CHANGELOG.md": `${changelogThrough("0.3.0", "0.2.0", "0.1.0")}\n\`\`\`ts\nexport const moved = 1;\n\`\`\`\n`,
        "scripts/lib/lease.ts": released,
      },
    });
    const plan = planMoved(fixture);

    expect(entryOf(plan, LEASE_PATH)?.action).toBe("conflict");
    expect(entryOf(plan, LEASE_PATH)?.reason).toContain("-> CHANGELOG.md");
  });

  test("conflicts when code moved out into a directory the plan never carries", () => {
    // Round 8: installed files under `dist` or `coverage` are never planned,
    // but a line moved there still counts as moved code.
    const pinned = "export const moved = 1;\nexport const kept = 2;\n";
    const released = "export const kept = 2;\n";
    for (const destination of ["scripts/dist/m.ts", "scripts/coverage/m.ts"]) {
      const fixture = movedFixture({
        forkLease: () => released,
        pinned,
        released: {
          [destination]: "export const moved = 1;\n",
          "scripts/lib/lease.ts": released,
        },
      });
      const plan = planMoved(fixture);

      expect(entryOf(plan, LEASE_PATH)?.action).toBe("conflict");
      expect(entryOf(plan, LEASE_PATH)?.reason).toContain(`-> ${destination}`);
    }
  });

  test("conflicts when the moved line carries a byte-order mark at the pin", () => {
    // Round 9: lines are read as UTF-8 before trimming, so an encoded BOM
    // never keeps a moved line from matching.
    const fixture = movedFixture({
      forkLease: () => "",
      pinned: "﻿export const moved = 1;\n",
      released: {
        "scripts/lib/lease-recovery.ts": "export const moved = 1;\n",
        "scripts/lib/lease.ts": "",
      },
    });

    expect(entryOf(planMoved(fixture), LEASE_PATH)?.action).toBe("conflict");
  });

  test("conflicts when code moved into a file whose name is not valid UTF-8", () => {
    // Round 9: a destination under a directory the plan never carries is read
    // by its raw path bytes, so a name that does not decode still counts.
    const pinned = "export const moved = 1;\nexport const kept = 2;\n";
    const released = "export const kept = 2;\n";
    const fixture = movedFixture({
      forkLease: () => released,
      pinned,
      released: { "scripts/lib/lease.ts": released },
    });
    const dist = join(fixture.source, "scripts", "dist");
    mkdirSync(dist, { recursive: true });
    const plan = withRawName(
      dist,
      Buffer.from([0xff, 0x2e, 0x74, 0x73]),
      "export const moved = 1;\n",
      () => planMoved(fixture)
    );

    expect(entryOf(plan, LEASE_PATH)?.action).toBe("conflict");
    expect(entryOf(plan, LEASE_PATH)?.reason).toContain("<path bytes ");
  });

  test("conflicts when the old file ends its lines with CR or a Unicode line separator", () => {
    // Round 10: lines split at every line terminator, not only LF.
    for (const end of ["\r", " ", " "]) {
      const released = `export const kept = 2;${end}`;
      const fixture = movedFixture({
        forkLease: () => released,
        pinned: `export const moved = 1;${end}export const kept = 2;${end}`,
        released: {
          "scripts/lib/lease-recovery.ts": `export const moved = 1;${end}`,
          "scripts/lib/lease.ts": released,
        },
      });

      expect(entryOf(planMoved(fixture), LEASE_PATH)?.action).toBe("conflict");
    }
  });

  test("conflicts when a raw-named destination reads like a path upstream removed", () => {
    // Round 10: a name that is not valid UTF-8 is labeled by its bytes, so it
    // never passes for the pinned `dist/ÿ.ts` and is never skipped as carried.
    const pinned = "export const moved = 1;\nexport const kept = 2;\n";
    const released = "export const kept = 2;\n";
    const fixture = movedFixture({
      forkLease: () => released,
      pinned,
      pinnedExtra: { "scripts/dist/ÿ.ts": "" },
      released: {
        "scripts/dist/ÿ.ts": null,
        "scripts/lib/lease.ts": released,
      },
    });
    const dist = join(fixture.source, "scripts", "dist");
    mkdirSync(dist, { recursive: true });
    const plan = withRawName(
      dist,
      Buffer.from([0xff, 0x2e, 0x74, 0x73]),
      "export const moved = 1;\n",
      () => planMoved(fixture)
    );

    expect(entryOf(plan, LEASE_PATH)?.action).toBe("conflict");
    expect(entryOf(plan, LEASE_PATH)?.reason).toContain("<path bytes ");
  });

  test("counts a raw-named destination even when a pinned path reads like its label", () => {
    // Round 11: labels are for display only; a name that is not valid UTF-8
    // always counts as a destination.
    const label = `<path bytes ${Buffer.from("scripts/dist/\xff", "latin1").toString("hex")}>`;
    const pinned = "export const moved = 1;\nexport const kept = 2;\n";
    const released = "export const kept = 2;\n";
    const fixture = movedFixture({
      forkLease: () => released,
      pinned,
      pinnedLabel: label,
      released: { "scripts/lib/lease.ts": released },
    });
    const dist = join(fixture.source, "scripts", "dist");
    mkdirSync(dist, { recursive: true });
    const plan = withRawName(
      dist,
      Buffer.from([0xff]),
      "export const moved = 1;\n",
      () => planMoved(fixture)
    );

    expect(entryOf(plan, LEASE_PATH)?.action).toBe("conflict");
  });

  test("refuses a sidecar alias under Unicode case folding, and keeps the record if one slips through", () => {
    // Round 12: casefolded filesystems alias σ and ς, or ß and ss; the check
    // folds further than any of them.
    for (const [old, alias] of [
      ["σ", "ς"],
      ["straße", "strasse"],
    ] as const) {
      const fixture = movedFixture({
        forkFiles: {
          [`runtime/scripts/lib/${old}.ts`]: "export const kept = 2;\n",
        },
        pinnedExtra: {
          [`scripts/lib/${old}.ts`]:
            "export const moved = 1;\nexport const kept = 2;\n",
        },
        released: {
          "scripts/lib/lease-recovery.ts": LEASE_RECOVERY,
          "scripts/lib/lease.ts": LEASE_RELEASED,
          [`scripts/lib/${alias}.ts.upstream-merge`]:
            "export const moved = 1;\n",
          [`scripts/lib/${old}.ts`]: "export const kept = 2;\n",
        },
      });
      expect(() => planMoved(fixture)).toThrow(
        `its sidecar goes at runtime/scripts/lib/${old}.ts.upstream-merge`
      );
    }

    // Should a filesystem alias two paths the check cannot see, the sidecar
    // is written last and survives, and apply fails loudly.
    const fixture = movedFixture({ forkLease: editRelinquish });
    const plan = planMoved(fixture);
    const sidecar = join(fixture.fork, `${LEASE_PATH}.upstream-merge`);
    expect(() =>
      withWriteAlias(join(fixture.fork, RECOVERY_PATH), sidecar, () =>
        applyForkPlan(plan)
      )
    ).toThrow("no longer holds what apply wrote");
    expect(readFileSync(sidecar, "utf8")).toStartWith(
      "== update-local-forks: moved declarations =="
    );
  });

  test("refuses before writing when a file apply updates is the held sidecar under another name", () => {
    // Round 13: the fork's earlier sidecar is a hard link to a file the plan
    // updates; writing that file would rewrite the sidecar the conflict binds.
    const pinned = "export const moved = 1;\nexport const kept = 2;\n";
    const released = "export const kept = 2;\n";
    const fixture = movedFixture({
      forkLease: () => released,
      pinned,
      pinnedExtra: { "scripts/lib/q.ts": "export const earlier = 1;\n" },
      released: {
        "scripts/lib/lease-recovery.ts": "export const moved = 1;\n",
        "scripts/lib/lease.ts": released,
        "scripts/lib/q.ts": "export const replacement = 1;\n",
      },
    });
    const sidecar = join(fixture.fork, `${LEASE_PATH}.upstream-merge`);
    linkSync(join(fixture.fork, "runtime/scripts/lib/q.ts"), sidecar);
    const plan = planMoved(fixture);
    expect(entryOf(plan, LEASE_PATH)?.action).toBe("conflict");
    expect(entryOf(plan, "runtime/scripts/lib/q.ts")?.action).toBe("update");

    expect(() => applyForkPlan(plan)).toThrow("are the same file");
    expect(readFileSync(sidecar, "utf8")).toBe("export const earlier = 1;\n");
    expect(existsSync(join(fixture.fork, RECOVERY_PATH))).toBe(false);
  });

  test("refuses two conflicts whose sidecars would alias each other", () => {
    // Round 13: sidecars are checked against each other, not only against
    // planned files. APFS keeps café and cafe apart, but the check folds
    // further than any filesystem, combining marks included.
    const fixture = movedFixture({
      forkFiles: {
        "runtime/scripts/lib/cafe.ts": "export const keepB = 2;\n",
        "runtime/scripts/lib/café.ts": "export const keepA = 1;\n",
      },
      pinnedExtra: {
        "scripts/lib/cafe.ts":
          "export const beta = 2;\nexport const keepB = 2;\n",
        "scripts/lib/café.ts":
          "export const alpha = 1;\nexport const keepA = 1;\n",
      },
      released: {
        "scripts/lib/cafe.ts": "export const keepB = 2;\n",
        "scripts/lib/café.ts": "export const keepA = 1;\n",
        "scripts/lib/lease-recovery.ts": LEASE_RECOVERY,
        "scripts/lib/lease.ts": LEASE_RELEASED,
        "scripts/lib/m.ts": "export const alpha = 1;\nexport const beta = 2;\n",
      },
    });

    expect(() => planMoved(fixture)).toThrow("its sidecar goes at");
  });

  test("reserves every new path before writing, so an alias writes nothing at all", () => {
    // A name the filesystem aliases, which no check can foresee, fails its
    // exclusive reservation; every reservation is removed and nothing is
    // written, the pin included.
    const fixture = movedFixture({ forkLease: editRelinquish });
    const plan = planMoved(fixture);
    const sidecar = join(fixture.fork, `${LEASE_PATH}.upstream-merge`);
    const skill = readFileSync(join(fixture.fork, "SKILL.md"), "utf8");

    expect(() => withTakenName(sidecar, () => applyForkPlan(plan))).toThrow(
      "could not be created on its own"
    );
    expect(existsSync(sidecar)).toBe(false);
    expect(existsSync(join(fixture.fork, RECOVERY_PATH))).toBe(false);
    expect(readFileSync(join(fixture.fork, "SKILL.md"), "utf8")).toBe(skill);
  });

  test("keeps the moved-code record when a later write fails partway through apply", () => {
    // Round 14: sidecars are written before any other file, so a write that
    // fails after the pin moved never leaves a conflict without its record.
    const fixture = movedFixture({
      forkLease: editRelinquish,
      released: {
        "scripts/lib/core.ts": "export const core = 3;\n",
        "scripts/lib/lease-recovery.ts": LEASE_RECOVERY,
        "scripts/lib/lease.ts": LEASE_RELEASED,
      },
    });
    const plan = planMoved(fixture);
    const core = join(fixture.fork, "runtime/scripts/lib/core.ts");
    expect(entryOf(plan, "runtime/scripts/lib/core.ts")?.action).toBe("update");
    chmodSync(core, 0o444);
    try {
      expect(() => applyForkPlan(plan)).toThrow();
    } finally {
      chmodSync(core, 0o644);
    }
    const sidecar = readFileSync(
      join(fixture.fork, `${LEASE_PATH}.upstream-merge`),
      "utf8"
    );
    expect(sidecar).toBe(entryOf(plan, LEASE_PATH)?.content ?? "");
    expect(sidecar).toStartWith("== update-local-forks: moved declarations ==");
  });

  test("refuses before writing when a file apply leaves as it is is hard-linked to one it updates", () => {
    // Round 14: a review file hard-linked to a file the plan updates would
    // change with it while apply reported success.
    const shared = "export const shared = 1;\n";
    const fixture = movedFixture({
      forkFiles: {
        "runtime/scripts/lib/x.ts.upstream-merge": "earlier merge\n",
      },
      pinnedExtra: { "scripts/lib/x.ts": shared, "scripts/lib/y.ts": shared },
      released: {
        "scripts/lib/lease-recovery.ts": LEASE_RECOVERY,
        "scripts/lib/lease.ts": LEASE_RELEASED,
        "scripts/lib/y.ts": "export const shared = 2;\n",
      },
    });
    const x = join(fixture.fork, "runtime/scripts/lib/x.ts");
    const y = join(fixture.fork, "runtime/scripts/lib/y.ts");
    rmSync(x);
    linkSync(y, x);
    const plan = planMoved(fixture);
    expect(entryOf(plan, "runtime/scripts/lib/x.ts")?.action).toBe("review");
    expect(entryOf(plan, "runtime/scripts/lib/y.ts")?.action).toBe("update");

    expect(() => applyForkPlan(plan)).toThrow("are the same file");
    expect(readFileSync(x, "utf8")).toBe(shared);
    expect(existsSync(join(fixture.fork, RECOVERY_PATH))).toBe(false);
  });

  test("refuses before writing when a pending review sidecar is hard-linked to a file apply updates", () => {
    // Release review: the saved merge waiting beside a review file is kept
    // too, whether or not the plan binds its digest.
    const shared = "export const shared = 1;\n";
    const fixture = movedFixture({
      forkFiles: {
        "runtime/scripts/lib/x.ts.upstream-merge": "earlier merge\n",
      },
      pinnedExtra: { "scripts/lib/x.ts": shared, "scripts/lib/y.ts": shared },
      released: {
        "scripts/lib/lease-recovery.ts": LEASE_RECOVERY,
        "scripts/lib/lease.ts": LEASE_RELEASED,
        "scripts/lib/y.ts": "export const shared = 2;\n",
      },
    });
    const sidecar = join(
      fixture.fork,
      "runtime/scripts/lib/x.ts.upstream-merge"
    );
    const y = join(fixture.fork, "runtime/scripts/lib/y.ts");
    rmSync(sidecar);
    linkSync(y, sidecar);
    const plan = planMoved(fixture);
    expect(entryOf(plan, "runtime/scripts/lib/x.ts")?.action).toBe("review");
    expect(entryOf(plan, "runtime/scripts/lib/y.ts")?.action).toBe("update");

    expect(() => applyForkPlan(plan)).toThrow("are the same file");
    expect(readFileSync(sidecar, "utf8")).toBe(shared);
    expect(existsSync(join(fixture.fork, RECOVERY_PATH))).toBe(false);
  });

  test("refuses a plan that carries a file where a moved-code sidecar goes", () => {
    // Round 7: upstream adds a file at the conflicting file's sidecar path,
    // or under it; writing both would overwrite the sidecar or fail midway.
    const pinned = "export const moved = 1;\nexport const kept = 2;\n";
    const released = "export const kept = 2;\n";
    for (const collision of [
      "scripts/lib/lease.ts.upstream-merge",
      "scripts/lib/lease.ts.upstream-merge/m.ts",
      // Round 8: a case alias names the same file on most macOS volumes.
      "scripts/lib/lease.ts.UPSTREAM-MERGE",
    ]) {
      const fixture = movedFixture({
        forkLease: () => released,
        pinned,
        released: {
          [collision]: "export const moved = 1;\n",
          "scripts/lib/lease.ts": released,
        },
      });
      expect(() => planMoved(fixture)).toThrow(
        `its sidecar goes at ${LEASE_PATH}.upstream-merge`
      );
    }

    // Round 9: an upstream update to the earlier sidecar a held conflict
    // binds would destroy it.
    const held = movedFixture({
      forkLease: () => released,
      pinned,
      pinnedExtra: { "scripts/lib/lease.ts.upstream-merge": "earlier merge\n" },
      released: {
        "scripts/lib/lease-recovery.ts": "export const moved = 1;\n",
        "scripts/lib/lease.ts": released,
        "scripts/lib/lease.ts.upstream-merge": "upstream replacement\n",
      },
    });
    expect(() => planMoved(held)).toThrow(
      `its sidecar goes at ${LEASE_PATH}.upstream-merge`
    );

    // A saved plan edited to carry one is refused before anything is written.
    const fixture = movedFixture({ forkLease: editRelinquish });
    const plan = planMoved(fixture);
    const sneaked: ForkPlan = {
      ...plan,
      entries: [
        ...plan.entries,
        {
          action: "add",
          content: "export const sneaked = true;\n",
          forkDigest: null,
          forkPath: `${LEASE_PATH}.upstream-merge`,
          reason: "New upstream runtime file.",
          upstreamPath: "scripts/lib/lease.ts.upstream-merge",
        },
      ],
    };
    expect(() => applyForkPlan(sneaked)).toThrow("its sidecar goes at");
    expect(existsSync(join(fixture.fork, `${LEASE_PATH}.upstream-merge`))).toBe(
      false
    );
    expect(existsSync(join(fixture.fork, RECOVERY_PATH))).toBe(false);
  });

  test("conflicts without a sidecar when the fork omits the file declarations left", () => {
    const fixture = movedFixture({ forkLease: () => null });
    const plan = planMoved(fixture);
    const lease = entryOf(plan, LEASE_PATH);

    expect(lease).toMatchObject({
      action: "conflict",
      forkDigest: null,
      sidecarDigest: null,
    });
    expect(lease?.content).toBeUndefined();
    expect(lease?.reason).toContain(
      "Upstream moved 2 declarations out of this file, which the fork omits:"
    );
    const receipt = applyForkPlan(plan);
    expect(receipt.conflicts).toEqual([LEASE_PATH]);
    expect(existsSync(join(fixture.fork, `${LEASE_PATH}.upstream-merge`))).toBe(
      false
    );
    expect(readFileSync(join(fixture.fork, RECOVERY_PATH), "utf8")).toBe(
      LEASE_RECOVERY
    );
  });
});

describe("update-local-forks moved code, any fork change", () => {
  // The safety property, line by line: for every move the tests build, a
  // fork that changes any one significant line of the old file conflicts.
  for (const { name, pinned, released } of MOVED_CODE_CASES) {
    test(`conflicts every single-line fork change in ${name}`, () => {
      const fixture = movedFixture({ pinned, released });
      const lines = pinned.split("\n");
      let checked = 0;
      for (const [index, line] of lines.entries()) {
        if (!isSignificant(line)) {
          continue;
        }
        const mutated = [...lines];
        mutated[index] = line
          .replace(CARRIAGE_RETURN_PATTERN, "")
          .concat(" // fork mutation", line.endsWith("\r") ? "\r" : "");
        write(fixture.fork, LEASE_PATH, mutated.join("\n"));
        const entry = entryOf(planMoved(fixture), LEASE_PATH);
        expect({ action: entry?.action, line: index + 1 }).toEqual({
          action: "conflict",
          line: index + 1,
        });
        checked += 1;
      }
      expect(checked).toBeGreaterThan(0);
    });
  }
});

describe("update-local-forks version identity", () => {
  const withMetadataVersion = (skill: string, version: string): string =>
    skill.replace(
      "name: simple-changes\n",
      `name: simple-changes\nmetadata:\n  version: "${version}"\n`
    );

  test("reads the installed version from SKILL.md metadata.version first", () => {
    const fixture = createFixture();
    const skillPath = join(fixture.source, "SKILL.md");
    // Without the field, the packaged changelog's top release is the version.
    expect(inspectSource(fixture.source)?.version).toBe("0.2.0");
    writeFileSync(
      skillPath,
      withMetadataVersion(readFileSync(skillPath, "utf8"), "0.3.0")
    );
    expect(inspectSource(fixture.source)?.version).toBe("0.3.0");
    // No YAML parser is needed to read it.
    const runtime = (globalThis as unknown as { Bun: { YAML?: unknown } }).Bun;
    const parser = runtime.YAML;
    try {
      runtime.YAML = undefined;
      expect(inspectSource(fixture.source)?.version).toBe("0.3.0");
    } finally {
      runtime.YAML = parser;
    }
    // Only the metadata mapping's own entry counts, not a nested one.
    writeFileSync(
      skillPath,
      readFileSync(
        join(fixture.upstream, "skills/simple-changes/SKILL.md"),
        "utf8"
      ).replace(
        "name: simple-changes\n",
        'name: simple-changes\nmetadata:\n  release:\n    version: "9.9.9"\n'
      )
    );
    expect(inspectSource(fixture.source)?.version).toBe("0.2.0");
    // A field that is not a plain release version falls back too.
    writeFileSync(
      skillPath,
      withMetadataVersion(
        readFileSync(
          join(fixture.upstream, "skills/simple-changes/SKILL.md"),
          "utf8"
        ),
        "next"
      )
    );
    expect(inspectSource(fixture.source)?.version).toBe("0.2.0");
  });

  test("plans a source that states metadata.version exactly as one that does not", () => {
    const fixture = createFixture();
    const released = commitPackage(
      fixture.upstream,
      "chore(release): Publish Simple Changes 0.3.0",
      {
        "CHANGELOG.md": changelogThrough("0.3.0", "0.2.0", "0.1.0"),
        "SKILL.md": withMetadataVersion(
          readFileSync(
            join(fixture.upstream, "skills/simple-changes/SKILL.md"),
            "utf8"
          ),
          "0.3.0"
        ),
      }
    );
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: installSnapshot(fixture, "with-metadata"),
      upstream: fixture.upstream,
    });
    expect(plan.source).toMatchObject({
      commit: released,
      commitVerified: true,
      version: "0.3.0",
    });
  });

  // The fork's notes name the pinned release, so the plan lists that literal
  // only when it knows the pinned version.
  const notesReason = (plan: ForkPlan): string | undefined =>
    plan.entries.find((entry) => entry.forkPath === "notes.md")?.reason;

  test("an old pin without metadata.version reads its changelog", () => {
    const fixture = createFixture();
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(notesReason(plan)).toContain(
      "`Bundled Simple Changes 0.1.0.` -> `Bundled Simple Changes 0.2.0.`"
    );
  });

  test("a new pin reads metadata.version before its changelog", () => {
    const fixture = createFixture();
    // A pin whose SKILL.md states 0.1.0 while its changelog's top heading
    // says otherwise: only metadata.version names the fork's 0.1.0 literal.
    git(fixture.upstream, [
      "checkout",
      "-q",
      "-b",
      "metadata-pin",
      fixture.pin,
    ]);
    const pinned = commitPackage(fixture.upstream, "chore: State the version", {
      "CHANGELOG.md": changelogThrough("0.0.9"),
      "SKILL.md": withMetadataVersion(
        readFileSync(
          join(fixture.upstream, "skills/simple-changes/SKILL.md"),
          "utf8"
        ),
        "0.1.0"
      ),
    });
    git(fixture.upstream, ["checkout", "-q", "main"]);
    for (const path of ["SKILL.md", "scripts/test.sh"]) {
      const location = join(fixture.fork, path);
      writeFileSync(
        location,
        readFileSync(location, "utf8").replaceAll(fixture.pin, pinned)
      );
    }
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: fixture.source,
      upstream: fixture.upstream,
    });
    expect(plan.pinUpdate.from).toBe(pinned);
    expect(notesReason(plan)).toContain(
      "`Bundled Simple Changes 0.1.0.` -> `Bundled Simple Changes 0.2.0.`"
    );
  });
});

describe("update-local-forks release-tag shortcut", () => {
  test("pins the tagged commit when its tree is byte-identical", () => {
    const fixture = createFixture();
    const { merge, released } = releaseThroughSideBranch(fixture);
    git(fixture.upstream, [
      "tag",
      "-a",
      "v0.3.0",
      "-m",
      "Simple Changes 0.3.0",
      merge,
    ]);
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: released,
      upstream: fixture.upstream,
    });
    expect(plan.source).toMatchObject({ commit: merge, commitVerified: true });
    expect(plan.pinUpdate).toEqual({
      from: fixture.pin,
      reason: `byte-identical tree at tag v0.3.0 (${merge.slice(0, 12)})`,
      to: merge,
    });
  });

  test("accepts a lightweight tag only on the same proof", () => {
    const fixture = createFixture();
    const { merge, released } = releaseThroughSideBranch(fixture);
    git(fixture.upstream, ["tag", "v0.3.0", merge]);
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: released,
      upstream: fixture.upstream,
    });
    expect(plan.pinUpdate.reason).toBe(
      `byte-identical tree at tag v0.3.0 (${merge.slice(0, 12)})`
    );
  });

  test("falls back to the search when the tag names another tree", () => {
    const fixture = createFixture();
    const { entry, merge, released } = releaseThroughSideBranch(fixture);
    // main's own commit before the merge is first-parent history but still
    // carries the 0.2.0 tree.
    const before = git(fixture.upstream, ["rev-parse", `${merge}^1`]);
    git(fixture.upstream, ["tag", "-a", "v0.3.0", "-m", "Wrong tree", before]);
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: released,
      upstream: fixture.upstream,
    });
    expect(plan.source).toMatchObject({ commit: merge, commitVerified: true });
    expect(plan.pinUpdate.to).toBe(merge);
    expect(plan.pinUpdate.reason).toBe(
      `byte-identical tree at ${merge.slice(0, 12)}, after the 0.3.0 release entry ${entry.slice(0, 12)} on main (the packaged tree at tag v0.3.0 (${before.slice(0, 12)}) is not byte-identical to the installed source, so the release history was searched instead)`
    );
  });

  test("falls back to the search when the tag is off the branch's first-parent history", () => {
    const fixture = createFixture();
    const { entry, merge, released, sideTip } =
      releaseThroughSideBranch(fixture);
    // The side-branch tip carries the released tree but only reaches main
    // through the merge.
    git(fixture.upstream, ["tag", "-a", "v0.3.0", "-m", "Side tip", sideTip]);
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: released,
      upstream: fixture.upstream,
    });
    expect(plan.pinUpdate.to).toBe(merge);
    expect(plan.pinUpdate.reason).toBe(
      `byte-identical tree at ${merge.slice(0, 12)}, after the 0.3.0 release entry ${entry.slice(0, 12)} on main (tag v0.3.0 (${sideTip.slice(0, 12)}) is not on the first-parent history of the searched branch, so the release history was searched instead)`
    );
  });

  test("says why a tag that names no commit was not used", () => {
    const fixture = createFixture();
    const { entry, merge, released } = releaseThroughSideBranch(fixture);
    const tree = git(fixture.upstream, ["rev-parse", `${merge}^{tree}`]);
    git(fixture.upstream, ["tag", "v0.3.0", tree]);
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: released,
      upstream: fixture.upstream,
    });
    expect(plan.pinUpdate.to).toBe(merge);
    expect(plan.pinUpdate.reason).toBe(
      `byte-identical tree at ${merge.slice(0, 12)}, after the 0.3.0 release entry ${entry.slice(0, 12)} on main (tag v0.3.0 does not point to a commit, so the release history was searched instead)`
    );
  });

  test("never pins an unverified tagged commit when the search finds nothing", () => {
    const fixture = createFixture();
    const { merge, released } = releaseThroughSideBranch(fixture);
    git(fixture.upstream, ["tag", "-a", "v0.3.0", "-m", "Release", merge]);
    writeFileSync(
      join(released, "scripts/lib/core.ts"),
      "export const core = 99;\n"
    );
    const plan = planForkUpdate({
      fork: fixture.fork,
      source: released,
      upstream: fixture.upstream,
    });
    expect(plan.source.commitVerified).toBe(false);
    expect(plan.pinUpdate.to).toBeNull();
    expect(plan.pinUpdate.reason).toContain(
      "the pin will not be bumped. (the packaged tree at tag v0.3.0"
    );
  });

  test("fetches only the release tag into the cache, never other tags", () => {
    const fixture = createFixture();
    const { merge, released } = releaseThroughSideBranch(fixture);
    git(fixture.upstream, ["tag", "-a", "v0.3.0", "-m", "Release", merge]);
    git(fixture.upstream, [
      "tag",
      "-a",
      "v0.2.0",
      "-m",
      "Older",
      fixture.release,
    ]);
    git(fixture.upstream, ["tag", "unrelated", fixture.pin]);
    const cache = join(fixture.base, "cache", "upstream.git");
    const plan = planForkUpdate({
      cache,
      fork: fixture.fork,
      source: released,
      url: fixture.upstream,
    });
    expect(plan.pinUpdate).toMatchObject({
      reason: `byte-identical tree at tag v0.3.0 (${merge.slice(0, 12)})`,
      to: merge,
    });
    expect(
      git(cache, ["for-each-ref", "--format=%(refname)", "refs/tags"])
    ).toBe("");
    expect(
      git(cache, ["for-each-ref", "--format=%(refname)", "refs/upstream-tags"])
    ).toBe("refs/upstream-tags/v0.3.0");
  });

  test("falls back silently when the cache cannot fetch the tag", () => {
    const fixture = createFixture();
    const { entry, merge, released } = releaseThroughSideBranch(fixture);
    const cache = join(fixture.base, "cache", "upstream.git");
    const plan = planForkUpdate({
      cache,
      fork: fixture.fork,
      source: released,
      url: fixture.upstream,
    });
    expect(plan.pinUpdate).toMatchObject({
      reason: `byte-identical tree at ${merge.slice(0, 12)}, after the 0.3.0 release entry ${entry.slice(0, 12)} on main`,
      to: merge,
    });
    expect(
      git(cache, ["for-each-ref", "--format=%(refname)", "refs/tags"])
    ).toBe("");
  });
});
