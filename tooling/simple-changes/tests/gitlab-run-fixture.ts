import { expect } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { file, spawnSync, which } from "bun";
import { fetchGitLabRemoteInventory } from "../../../skills/simple-changes/scripts/adapters/gitlab-remote-inventory.ts";
import { captureInventory } from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import {
  executeLoopMutation,
  finalizeLoop,
  type readLoopLease,
  recordShipmentOutcome,
  startLoop,
} from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import type { FinalRemoteInventory } from "../../../skills/simple-changes/scripts/lib/loop-lease-remote.ts";
import { DEFAULT_POLICY } from "../../../skills/simple-changes/scripts/lib/policy.ts";
import {
  buildRemoteInventory,
  type RemoteInventoryPages,
} from "../../../skills/simple-changes/scripts/lib/remote-inventory.ts";
import type { ShipmentOutcomeReceipt } from "../../../skills/simple-changes/scripts/lib/types.ts";
import {
  branchRow,
  type FakeGitLabState,
  fakeGet,
  mergeRequestRow,
} from "./fake-glab.ts";
import {
  createTestRepository,
  git,
  type TestRepository,
  writeFixture,
} from "./helpers.ts";

/**
 * A GitLab Ship run for finalize's remote reconciliation tests, and the
 * commands that drive it: the fake GitLab answers the real fetcher, so the
 * opening and final pages carry every listing check.
 */

const cliPath = fileURLToPath(
  new URL(
    "../../../skills/simple-changes/scripts/simple-changes.ts",
    import.meta.url
  )
);
const decoder = new TextDecoder();

export const fixtureEnvironment = (
  cwd: string,
  env: Record<string, string>
) => {
  const childEnv = { ...process.env };
  if (process.platform === "win32" && env.PATH) {
    for (const key of Object.keys(childEnv)) {
      if (key.toUpperCase() === "PATH") {
        delete childEnv[key];
      }
    }
    if (
      which("glab", { cwd, PATH: env.PATH })?.toLowerCase() !==
      join(env.PATH.split(delimiter)[0] ?? "", "glab.exe").toLowerCase()
    ) {
      throw new Error("Expected the fixture glab executable first on PATH");
    }
  }
  return { ...childEnv, ...env };
};

export const runCli = (
  cwd: string,
  args: string[],
  env: Record<string, string> = {}
) => {
  const result = spawnSync([process.execPath, cliPath, ...args], {
    cwd,
    env: fixtureEnvironment(cwd, { SIMPLE_CHANGES_SKILL_ROOTS: "", ...env }),
    stderr: "pipe",
    stdout: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stderr: decoder.decode(result.stderr),
    stdout: decoder.decode(result.stdout),
  };
};

/** Pages from the real fetcher over a fake GitLab, in-process. */
export const pagesFrom = (
  state: FakeGitLabState,
  confirmAbsent: readonly string[] = []
): RemoteInventoryPages =>
  fetchGitLabRemoteInventory(
    {
      confirmAbsent,
      hostname: "gitlab.com",
      output: "unused.json",
      project: "group/project",
      targetBranch: "main",
    },
    fakeGet(state)
  );

export const treeEntry = (
  root: string,
  revision: string,
  path: string
): string => {
  const [mode, type, object] = git(root, ["ls-tree", revision, "--", path])
    .split("\t")[0]
    ?.split(" ") ?? ["", "", ""];
  return `${mode}:${type}:${object}`;
};

/** A commit outside the target, reachable from no branch afterward. */
export const danglingCommit = (root: string, name: string): string => {
  git(root, ["switch", "-q", "-c", name]);
  writeFixture(root, `${name.replaceAll("/", "-")}.txt`, `${name}\n`);
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", `Work on ${name}`]);
  const head = git(root, ["rev-parse", "HEAD"]);
  git(root, ["switch", "-q", "main"]);
  git(root, ["branch", "-q", "-D", name]);
  return head;
};

export interface ShipRun {
  base: string;
  /** The final GitLab state after the merge, with overrides. */
  finalState: (overrides?: Partial<FakeGitLabState>) => FakeGitLabState;
  /** The main head before the merge. */
  openingHead: string;
  /** The opening branch names, which finalize confirms gone. */
  openingNames: string[];
  pages: (state: FakeGitLabState) => RemoteInventoryPages;
  releaseHead: string;
  root: string;
  runId: string;
  target: string;
}

/**
 * A GitLab Ship run that merges release/1 through MR !96 into main. The
 * opening inventory comes from the real fetcher over a fake GitLab, so it
 * carries the listing checks. By default the final state has GitLab
 * deleting release/1 after the merge.
 */
export const shipRun = async (
  register: (fixture: TestRepository) => void,
  options: {
    /** Changes the remote's configuration after `origin`, before the run. */
    configure?: (root: string) => void;
    /** Extra opening branch rows, made in the repository first. */
    extra?: (root: string) => Record<string, unknown>[];
    /** Extra opening merge request rows. */
    extraRequests?: (root: string) => Record<string, unknown>[];
    policy?: Record<string, unknown>;
    remoteUrl?: string;
    /** Stop after loop start, before any mutation. */
    untouched?: boolean;
  } = {}
): Promise<ShipRun> => {
  const fixture = createTestRepository();
  register(fixture);
  const { base, root } = fixture;
  if (options.policy) {
    writeFixture(
      root,
      ".simple-changes.json",
      `${JSON.stringify({ ...DEFAULT_POLICY, ...options.policy }, null, 2)}\n`
    );
    git(root, ["add", ".simple-changes.json"]);
    git(root, ["commit", "-q", "-m", "Set the policy"]);
  }
  git(root, [
    "remote",
    "add",
    "origin",
    options.remoteUrl ?? "git@gitlab.com:group/project.git",
  ]);
  options.configure?.(root);
  const openingHead = git(root, ["rev-parse", "HEAD"]);
  git(root, ["switch", "-q", "-c", "release/1"]);
  writeFixture(root, "release.txt", "release\n");
  git(root, ["add", "release.txt"]);
  git(root, ["commit", "-q", "-m", "Release"]);
  const releaseHead = git(root, ["rev-parse", "HEAD"]);
  git(root, ["switch", "-q", "main"]);
  const extra = options.extra?.(root) ?? [];
  const extraRequests = options.extraRequests?.(root) ?? [];
  const openingState: FakeGitLabState = {
    branches: [
      branchRow("main", openingHead, true),
      branchRow("release/1", releaseHead),
      ...extra,
    ],
    mergeRequests: [
      mergeRequestRow(96, "release/1", "opened", releaseHead),
      ...extraRequests,
    ],
  };
  const opening = buildRemoteInventory(pagesFrom(openingState)).receipt;
  if (options.untouched) {
    // A Ship run that starts dirty owes a scope it has not recorded yet.
    writeFixture(root, "contact.ts", "export const email = 1;\n");
  }
  const lease = startLoop(root, "controller", "ship", opening);
  const openingNames = opening.branches.map((branch) => branch.name);
  if (options.untouched) {
    return {
      base,
      finalState: () => openingState,
      openingHead,
      openingNames,
      pages: (state) => pagesFrom(state, openingNames),
      releaseHead,
      root,
      runId: lease.runId,
      target: openingHead,
    };
  }
  const merged = await executeLoopMutation(root, lease.runId, "controller", [
    "git",
    "merge",
    "--no-ff",
    "-m",
    "Merge release/1 (!96)",
    "release/1",
  ]);
  expect(merged.result.exitCode).toBe(0);
  const target = git(root, ["rev-parse", "main"]);
  const outcome: ShipmentOutcomeReceipt = {
    additionalPaths: [
      {
        classification: "external-target-change",
        entry: treeEntry(root, target, "release.txt"),
        path: "release.txt",
        reason: "MR !96 merged the reviewed release branch.",
      },
    ],
    runId: lease.runId,
    schemaVersion: 1,
    targetRevision: target,
    units: [],
  };
  recordShipmentOutcome(root, lease.runId, "controller", outcome);
  return {
    base,
    finalState: (overrides = {}) => ({
      branches: [
        branchRow("main", target, true),
        ...extra.filter(
          (row) => !String((row as { name?: unknown }).name).startsWith("gone/")
        ),
      ],
      mergeRequests: [
        mergeRequestRow(96, "release/1", "merged", releaseHead),
        ...extraRequests,
      ],
      ...overrides,
    }),
    openingHead,
    openingNames,
    pages: (state) => pagesFrom(state, openingNames),
    releaseHead,
    root,
    runId: lease.runId,
    target,
  };
};

export const supplied = (
  pages: unknown,
  decisions?: unknown
): FinalRemoteInventory => ({
  ...(decisions === undefined ? {} : { decisions }),
  kind: "pages",
  pages,
  source: "supplied",
});

export const finalize = (
  run: Pick<ShipRun, "root" | "runId">,
  remoteInventory?: FinalRemoteInventory
) =>
  finalizeLoop(run.root, run.runId, "controller", "Shipped release/1.", {
    ...(remoteInventory ? { remoteInventory } : {}),
  });

export const commonDirectory = (root: string): string =>
  captureInventory(root, { skipWorktreeStatus: true }).repository
    .commonGitDirectory;

/** Every file under the run's remote-branch sidecar folders. */
export const sidecarFiles = (root: string): string[] => {
  const state = join(commonDirectory(root), "simple-changes");
  const files: string[] = [];
  for (const folder of [
    "remote-branch-ancestry",
    "remote-branch-supersession",
    "remote-branch-open-targets",
    "remote-branch-external-deletions",
    "remote-branch-orphaned-proposals",
  ]) {
    const path = join(state, folder);
    if (!existsSync(path)) {
      continue;
    }
    for (const entry of readdirSync(path, { recursive: true })) {
      files.push(join(folder, String(entry)));
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
};

export const pinRefs = (root: string): string[] =>
  git(root, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    "refs/simple-changes/external/",
  ])
    .split("\n")
    .filter(Boolean);

/** The newest finalization record of a run: its lease and receipt. */
export const finalizationRecord = (root: string, runId: string) => {
  const folder = join(
    commonDirectory(root),
    "simple-changes",
    "history",
    runId
  );
  const [newest] = readdirSync(folder)
    .filter((name) => name.startsWith("finalization-"))
    .map((name) => join(folder, name))
    .sort((left, right) => file(right).lastModified - file(left).lastModified);
  const text = readFileSync(newest ?? "", "utf8");
  return {
    text,
    value: JSON.parse(text) as {
      lease: NonNullable<ReturnType<typeof readLoopLease>>;
      receipt: ReturnType<typeof finalizeLoop>["receipt"];
    },
  };
};

export const cliFinalize = (
  run: Pick<ShipRun, "root" | "runId">,
  bin: string | null,
  extra: string[] = [],
  env: Record<string, string> = {}
) =>
  runCli(
    run.root,
    [
      "loop",
      "finalize",
      "--run-id",
      run.runId,
      "--agent-id",
      "controller",
      "--reason",
      "Shipped release/1.",
      "--json",
      ...extra,
    ],
    {
      ...(bin ? { PATH: `${bin}${delimiter}${process.env.PATH}` } : {}),
      ...env,
    }
  );
