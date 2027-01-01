import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { spawnSync } from "bun";
import { observeGitLabSourceRetention } from "../../../skills/simple-changes/scripts/adapters/gitlab-remote-inventory.ts";
import { publicationCoverage } from "../../../skills/simple-changes/scripts/lib/author-coverage.ts";
import {
  type AuthoringSidecar,
  parseAuthoringRequest,
} from "../../../skills/simple-changes/scripts/lib/authoring.ts";
import {
  captureInventory,
  compareSnapshots,
} from "../../../skills/simple-changes/scripts/lib/inventory.ts";
import { recordShipmentScope } from "../../../skills/simple-changes/scripts/lib/loop-lease.ts";
import { withLoopStateLock } from "../../../skills/simple-changes/scripts/lib/loop-lease-core.ts";
import { withGuardedLoopCommands } from "../../../skills/simple-changes/scripts/lib/loop-lease-mutation.ts";
import { startLoop } from "../../../skills/simple-changes/scripts/lib/loop-lease-start.ts";
import { buildPreviewPlan } from "../../../skills/simple-changes/scripts/lib/planner.ts";
// biome-ignore lint/performance/noNamespaceImport: spyOn needs the namespace for isolated Git answers.
import * as gitProcess from "../../../skills/simple-changes/scripts/lib/process.ts";
import {
  guardProposalPublish,
  prepareProposalPublish,
} from "../../../skills/simple-changes/scripts/lib/proposal-publish-guard.ts";
import {
  emptyReviewLedger,
  headCoverage,
  heldLoopLock,
  readReviewLedger,
  recordProposalAuthors,
  recordReviewAttempt,
  writeReviewLedger,
} from "../../../skills/simple-changes/scripts/lib/review-ledger.ts";
import { evaluateCommand } from "../../merge-gate/exec-guard.ts";
import { resolveTestTimeoutMs } from "../../test-timeout.ts";
import { runWithFakeGit } from "./fake-git.ts";
import { configDefaults } from "./fake-glab.ts";
import { shipRun } from "./gitlab-run-fixture.ts";
import { createTestRepository, git, writeFixture } from "./helpers.ts";

test("implicit publication and uninspected text refuse before any lookup", () => {
  const root = mkdtempSync(join(tmpdir(), "publication-grammar-"));
  try {
    git(root, ["init", "-b", "main"]);
    const inventory = captureInventory(root);
    const gate = { cwd: root, projects: ["fixture/site"], targets: ["main"] };
    for (const argv of [
      ["glab", "stack", "sync"],
      ["glab", "stack", "sync", "--draft"],
      ["glab.exe", "stack", "sync"],
      ["glab", "-R", "fixture/site", "stack", "sync"],
      ["glab", "unknown", "action"],
      ["gh", "unknown", "action"],
    ]) {
      expect(evaluateCommand(argv, gate).allow).toBe(false);
      expect(() => guardProposalPublish(argv, inventory, {})).toThrow(
        "explicit proposal"
      );
    }
    for (const argv of [
      ["glab", "mr", "reopen", "42", "--repo", "fixture/site"],
      ["gh", "pr", "reopen", "42", "--repo", "fixture/site"],
      ["glab", "mr", "update", "42", "--fill"],
      ["glab", "mr", "update", "42", "--ready", "-f"],
      ["glab", "mr", "update", "42", "--draft", "--fill"],
      ["glab", "mr", "create", "--draft", "--title", "Title"],
      ["glab", "mr", "create", "--draft", "-t", "Title", "-d", "text\n /ready"],
      ["gh", "pr", "create", "--draft", "--fill"],
      ["gh", "pr", "create", "--draft", "-t", "Title", "--body-file", "file"],
    ]) {
      expect(() => guardProposalPublish(argv, inventory, {})).toThrow(
        "explicit proposal"
      );
    }
    for (const argv of [
      ["gh", "api", "repos/fixture/site/pulls/42/comments", "--input", "-"],
      ["glab", "api", "projects/11/issues/42/notes", "-F", "body=@file"],
    ]) {
      expect(() => guardProposalPublish(argv, inventory, {})).toThrow(
        "controlled proposal"
      );
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("GitLab accepts only the canonical draft switch and preserves ordinary text", () => {
  const fixture = createTestRepository();
  try {
    const inventory = captureInventory(fixture.root);
    const text = ["-t", "Review --wip handling", "-d", "Text"];
    for (const args of [
      ["create", ...text],
      ["new", ...text],
      ["update", "42"],
    ]) {
      const argv = ["glab", "mr", ...args];
      for (const flag of ["--wip", "--wip=true"]) {
        expect(() =>
          prepareProposalPublish([...argv, flag], inventory, {})
        ).toThrow("explicit proposal");
      }
      const draft = [...argv, "--draft"];
      expect(prepareProposalPublish(draft, inventory, {})).toEqual({
        argv: draft,
        verify: undefined,
      });
    }
    for (const flags of [
      ["--label", "one", "--unlabel", "two"],
      ["-l", "one", "-u", "two"],
    ]) {
      const update = ["glab", "mr", "update", "42", ...flags];
      expect(prepareProposalPublish(update, inventory, {}).argv).toEqual(
        update
      );
    }
    const view = ["glab", "mr", "view", "--", "--wip"];
    expect(prepareProposalPublish(view, inventory, {}).argv).toEqual(view);
    for (const [action, flag] of [
      ["note", "-m"],
      ["update", "--description"],
    ] as const) {
      const prefix = ["glab", "mr", action, "42"];
      for (const value of ["- first\n- second", "---\nDetails", "Plain text"]) {
        const argv = [...prefix, flag, value];
        expect(prepareProposalPublish(argv, inventory, {}).argv).toEqual(argv);
      }
      for (const tail of [
        [flag, "-"],
        [flag, "--draft"],
        [flag, "-x"],
        [flag, "- list\n/ready"],
        [`${flag}=body`],
        ["--repo", "- list", flag, "text"],
      ]) {
        expect(() =>
          prepareProposalPublish([...prefix, ...tail], inventory, {})
        ).toThrow();
      }
    }
  } finally {
    fixture.cleanup();
  }
});

// Compile a credential-free executable for Windows path lookup and dispatch.
const nativeGlab = (directory: string, source: string) => {
  const exe = join(directory, "glab.exe");
  writeFixture(directory, "glab.ts", source);
  expect(
    spawnSync([
      process.execPath,
      "build",
      "--compile",
      join(directory, "glab.ts"),
      "--outfile",
      exe,
    ]).exitCode
  ).toBe(0);
  return exe;
};
const dispatchFixture = (root: string) => {
  if (process.platform === "win32") {
    return nativeGlab(join(root, ".git"), "process.exit(99);");
  }
  const fake = join(root, ".git", "glab");
  writeFixture(root, ".git/glab", "#!/bin/sh\nexit 99\n");
  chmodSync(fake, 0o755);
  return fake;
};

test("GitLab inspection and dispatch share a checkout and environment under the run lease", async () => {
  const cleanup: (() => void)[] = [];
  const adapter = await import(
    "../../../skills/simple-changes/scripts/adapters/gitlab-remote-inventory.ts"
  );
  const inspect = spyOn(
    adapter,
    "observeGitLabSourceRetention"
  ).mockReturnValue("retention-observed");
  const dispatch = spyOn(gitProcess, "runInProcessGroup").mockResolvedValue({
    exitCode: 0,
    stderr: "",
    stdout: "",
  });
  try {
    const { root, runId, releaseHead } = await shipRun(
      (fixture) => cleanup.push(fixture.cleanup),
      {
        configure(cwd) {
          git(cwd, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
          git(cwd, [
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
          ]);
        },
        untouched: true,
      }
    );
    const opening = captureInventory(root);
    recordShipmentScope(
      root,
      runId,
      "controller",
      buildPreviewPlan(opening, opening, compareSnapshots(opening, opening))
    );
    const fake = dispatchFixture(root);
    // Match the inherited Windows spelling. Supplying both Path and PATH
    // intentionally prevents resolution of the evidence executable.
    const pathKey =
      process.platform === "win32"
        ? (Object.keys(process.env).find(
            (key) => key.toUpperCase() === "PATH"
          ) ?? "PATH")
        : "PATH";
    const repo = ["--repo", "https://gitlab.com/group/project"];
    const merge = [
      "glab",
      "mr",
      "merge",
      "96",
      ...repo,
      "--sha",
      releaseHead,
      "--auto-merge=false",
      "--remove-source-branch=false",
      "--yes",
    ];
    const labels = [
      "glab",
      "mr",
      "update",
      "96",
      ...repo,
      "--label",
      "one",
      "-u",
      "two",
    ];
    await withGuardedLoopCommands(
      root,
      runId,
      "controller",
      "loop exec",
      async (execute) => {
        await expect(
          execute(merge, {
            environment: { GLAB_HOST: "other.invalid", [pathKey]: root },
          })
        ).rejects.toThrow("No merge was started");
        expect(inspect).not.toHaveBeenCalled();
        expect(dispatch).not.toHaveBeenCalled();
        await execute(merge, {
          environment: { [pathKey]: join(root, ".git") },
        });
        await execute(labels, { environment: { [pathKey]: root } });
      }
    );
    expect(
      dispatch.mock.calls.map(([command, args]) => [command, ...args])
    ).toEqual([[fake, ...merge.slice(1)], labels]);
    expect(inspect).toHaveBeenCalledTimes(2);
    const [child] = dispatch.mock.calls;
    expect(child?.[2]).toBe(root);
    expect(child?.[4].exactEnvironment).toBe(true);
    for (const [request] of inspect.mock.calls) {
      expect(request.workingDirectory).toBe(root);
      expect(request.glab).toBe(fake);
      expect(request.environment).toBe(child?.[4].environment);
      expect(request.environment?.[pathKey]).toBe(join(root, ".git"));
    }
  } finally {
    dispatch.mockRestore();
    inspect.mockRestore();
    for (const dispose of cleanup) {
      dispose();
    }
  }
});

test("publication checks worktree fetch and push bindings before reading a proposal or branches", () => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "publication-binding-"))
  );
  const checkout = join(root, "linked");
  const url = "https://gitlab.com/fixture/site.git";
  const other = "https://gitlab.com/fixture/other.git";
  const transport = spyOn(gitProcess, "runGitRemote").mockReturnValue({
    exitCode: 0,
    stderr: "",
    stdout: "",
  });
  try {
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "extensions.worktreeConfig", "true"]);
    git(root, ["config", "protocol.https.allow", "never"]);
    git(root, ["remote", "add", "origin", url]);
    git(root, ["worktree", "add", "--orphan", "-b", "linked", checkout]);
    const raw = captureInventory(checkout);
    const inventory = {
      ...raw,
      repository: { ...raw.repository, targetRemote: "origin" },
      targetRef: "origin/main",
    };
    const run = (args: string[]) =>
      guardProposalPublish(
        ["glab", "mr", ...args, "--repo", "fixture/site"],
        inventory,
        { GLAB_CONFIG_DIR: root, PATH: root }
      );
    const create = [
      "create",
      "-s",
      "feature",
      "-b",
      "main",
      "-t",
      "Title",
      "-d",
      "Text",
    ];
    for (const [key, value] of [
      [`url.${other}.insteadOf`, url],
      ["remote.origin.pushurl", other],
      ["remote.origin.url", other],
    ] as const) {
      git(checkout, ["config", "--worktree", key, value]);
      expect(() => run(create)).toThrow("publication destination");
      expect(() => run(["update", "42", "--ready"])).toThrow(
        "publication destination"
      );
      git(checkout, ["config", "--worktree", "--unset", key]);
    }
    expect(transport).not.toHaveBeenCalled();
    if (process.platform === "win32") {
      nativeGlab(
        root,
        `import { appendFileSync } from "node:fs";
if (process.cwd() !== ${JSON.stringify(checkout)}) process.exit(99);
const args = process.argv.slice(2);
const [action, verb, key, flag] = args;
if (action === "config" && verb === "get") {
  if (process.env.FIXTURE_LOST === key) process.exit(0);
  switch(key) {
    case "host": console.log("https://gitlab.com"); break;
    case "api_protocol": console.log("https"); break;
    case "api_host": if(flag === "--host") console.log("gitlab.com"); break;
    case "subfolder": case "gitlab_subfolder": case "remote_alias": case "git_remote_url_var": break;
    default: process.exit(99);
  }
} else if(args.join(" ") === "api --hostname gitlab.com --include user"){
  appendFileSync("retention-reads", process.env.FIXTURE_MARKER + "\\n");
  process.exit(99);
} else if(action === "api" && verb === "projects/fixture%2Fsite"){
  console.log('{"id":11,"path_with_namespace":"fixture/site"}');
} else process.exit(99);`
      );
    } else {
      writeFixture(
        root,
        "glab",
        `#!/bin/sh
[ "$PWD" = "${checkout}" ] || exit 99
${configDefaults}
if [ "$*" = "api --hostname gitlab.com --include user" ]; then
  echo "$FIXTURE_MARKER" >> retention-reads
  exit 99
fi
[ "$1 $2" = "api projects/fixture%2Fsite" ] || exit 99
echo '{"id":11,"path_with_namespace":"fixture/site"}'
`
      );
      chmodSync(join(root, "glab"), 0o755);
    }
    const observe = (extra: NodeJS.ProcessEnv) =>
      observeGitLabSourceRetention({
        base: "1".repeat(40),
        branch: "main",
        environment: {
          FIXTURE_MARKER: "linked",
          GLAB_CONFIG_DIR: root,
          PATH: root,
          ...extra,
        },
        head: "2".repeat(40),
        hostname: "gitlab.com",
        iid: 42,
        project: "fixture/site",
        sourceBranch: "feature",
        workingDirectory: checkout,
      });
    const reads = join(checkout, "retention-reads");
    expect(observe({ FIXTURE_LOST: "api_host" })).toBe("unverified");
    expect(observe({ GITLAB_API_URL: "other.invalid" })).toBe("unverified");
    // The CLI returns empty for these optional keys on every read.
    // Only the independently inspected files distinguish absent settings.
    for (const [dir, contents] of [
      [root, "hosts:\n  gitlab.com:\n    subfolder: /other\n"],
      [
        join(raw.repository.gitDirectory, "glab-cli"),
        "remote_alias: secondary\n",
      ],
      [
        join(raw.repository.commonGitDirectory, "glab-cli"),
        "git_remote_url_var: other\n",
      ],
      [root, "api_host: other.invalid\n"],
      [root, "hosts: [\n"],
    ] as const) {
      mkdirSync(dir, { recursive: true });
      writeFixture(dir, "config.yml", contents);
      try {
        expect(observe({})).toBe("unverified");
        expect(() => run(create)).toThrow("CLI configuration");
      } finally {
        rmSync(join(dir, "config.yml"));
      }
    }
    expect(existsSync(reads)).toBe(false);
    writeFixture(
      root,
      "config.yml",
      "hosts:\n  gitlab.com:\n    api_host: gitlab.com\n    subfolder: /\n"
    );
    expect(observe({})).toBe("unverified");
    expect(readFileSync(reads, "utf8")).toBe("linked\n");
    const realGit = gitProcess.runGit;
    for (const cwd of [
      inventory.repository.primaryCheckout,
      inventory.repository.currentCheckout,
    ]) {
      const short = spyOn(gitProcess, "runGit").mockImplementation(
        (dir, args, ...rest) =>
          dir === cwd && args.includes("--list") && args.includes("-z")
            ? { exitCode: 0, stderr: "", stdout: `remote.origin.url\n${url}\0` }
            : realGit(dir, args, ...rest)
      );
      try {
        expect(() => run(create)).toThrow("publication destination");
      } finally {
        short.mockRestore();
      }
    }
    expect(transport).not.toHaveBeenCalled();
    expect(() => run(create)).toThrow("Incomplete live branch evidence");
    expect(transport).toHaveBeenCalledWith(
      inventory.repository.currentCheckout,
      [
        "ls-remote",
        "--refs",
        "--heads",
        "--",
        url,
        "refs/heads/main",
        "refs/heads/feature",
      ],
      6000
    );
  } finally {
    transport.mockRestore();
    rmSync(root, { force: true, recursive: true });
  }
});

test("publication requires affirmative non-shallow history before reading the range", () => {
  const root = mkdtempSync(join(tmpdir(), "publication-history-"));
  const base = "1".repeat(40);
  const head = "2".repeat(40);
  try {
    git(root, ["init", "-b", "main"]);
    writeFixture(root, ".git/shallow", `${base}\n`);
    expect(() => publicationCoverage(root, base, head)).toThrow("non-shallow");
    for (const stdout of ["", "fals", "false\ntrue", "true", "unknown"]) {
      const answer = spyOn(gitProcess, "runGit").mockReturnValue({
        exitCode: 0,
        stderr: "",
        stdout,
      });
      try {
        expect(() => publicationCoverage(root, base, head)).toThrow(
          "non-shallow"
        );
        expect(answer).toHaveBeenCalledTimes(1);
      } finally {
        answer.mockRestore();
      }
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test.skipIf(process.platform === "win32")(
  "guarded proposal publication requires exact coverage; drafts stay available",
  async () => {
    const fixture = createTestRepository();
    const { root, base } = fixture;
    const transport = spyOn(gitProcess, "runGitRemote");
    try {
      const gitlabUrl = "https://gitlab.com/fixture/site.git";
      const githubUrl = "https://github.com/fixture/site.git";
      git(root, ["config", "protocol.https.allow", "never"]);
      git(root, ["remote", "add", "origin", gitlabUrl]);
      git(root, ["switch", "-c", "feature"]);
      git(root, ["commit", "--allow-empty", "-m", "Exact new change"]);
      const head = git(root, ["rev-parse", "HEAD"]);
      const target = git(root, ["rev-parse", "main"]);
      git(root, ["update-ref", "refs/remotes/origin/main", target]);
      const answer = {
        exitCode: 0,
        stderr: "",
        stdout: `${target}\trefs/heads/main\n${head}\trefs/heads/feature\n`,
      };
      let destination = gitlabUrl;
      transport.mockImplementation((cwd, args) => {
        expect(cwd).toBe(root);
        expect(args).toEqual([
          "ls-remote",
          "--refs",
          "--heads",
          "--",
          destination,
          "refs/heads/main",
          "refs/heads/feature",
        ]);
        return answer;
      });
      const raw = captureInventory(root);
      const inventory = {
        ...raw,
        repository: {
          ...raw.repository,
          remoteBindings: [
            {
              fetchUrls: [gitlabUrl],
              name: "origin",
              provider: "gitlab",
              pushUrls: [gitlabUrl],
            },
          ],
          targetRemote: "origin",
        },
        targetRef: "origin/main",
      };
      const api = {
        diff_refs: { base_sha: target, head_sha: head, start_sha: target },
        iid: 42,
        sha: head,
        source_branch: "feature",
        source_project_id: 11,
        state: "opened",
        target_branch: "main",
        target_project_id: 11,
      };
      const gh = {
        base: { ref: "main", repo: { full_name: "fixture/site" }, sha: target },
        head: {
          ref: "feature",
          repo: { full_name: "fixture/site" },
          sha: head,
        },
        number: 42,
        state: "open",
      };
      const bin = join(base, "bin");
      const issue = (number: number) => ({
        html_url: `https://github.com/fixture/site/issues/${number}`,
        number,
        repository_url: "https://api.github.com/repos/fixture/site",
        state: "closed",
      });
      const env = {
        GLAB_CONFIG_DIR: bin,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      };
      const forbidden = join(bin, "forbidden");
      const log = join(bin, "calls");
      const stub = (
        row: typeof api & { merge_commit_sha?: string },
        pull = gh,
        project = "fixture/site",
        secondPull?: typeof gh
      ) => {
        for (const cli of ["glab", "gh"]) {
          const host = cli === "glab" ? "gitlab.com" : "github.com";
          const routes =
            cli === "glab"
              ? ([
                  [
                    "projects/fixture%2Fsite",
                    { id: 11, path_with_namespace: project },
                  ],
                  ["projects/11/merge_requests/42", row],
                ] as const)
              : ([
                  ["repos/fixture/site/pulls/42", pull],
                  ["repos/fixture/site/pulls/43", secondPull],
                  ["repos/fixture/site/issues/7", issue(7)],
                  [
                    "repos/fixture/site/issues/8",
                    { ...issue(8), pull_request: {} },
                  ],
                  ["repos/fixture/site/issues/9", issue(7)],
                  ["repos/fixture/site/issues/10", { number: 10 }],
                ] as const);
          const cases = routes.map(([endpoint, response]) => {
            const args = [
              "api",
              endpoint,
              "--hostname",
              host,
              "--method",
              "GET",
            ];
            const exact = args
              .map((arg, i) => `[ "$${i + 1}" = '${arg}' ]`)
              .join(" && ");
            return `if [ "$#" = 6 ] && ${exact}; then
  echo '${cli} ${endpoint}' >> '${log}'
  echo '${JSON.stringify(response)}'
  exit 0
fi`;
          });
          writeFixture(
            base,
            `bin/${cli}`,
            `#!/bin/sh
${cli === "glab" ? configDefaults : ""}
${cases.join("\n")}
echo denied >> '${forbidden}'
exit 98
`
          );
          chmodSync(join(bin, cli), 0o755);
        }
      };
      stub(api);
      const github = {
        ...inventory,
        repository: {
          ...inventory.repository,
          remoteBindings: [
            {
              fetchUrls: [githubUrl],
              name: "origin",
              provider: "github",
              pushUrls: [githubUrl],
            },
          ],
        },
      };
      const ghRun = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
        git(root, ["remote", "set-url", "origin", githubUrl]);
        destination = githubUrl;
        try {
          return guardProposalPublish(["gh", ...args], github, {
            ...env,
            ...extra,
          });
        } finally {
          destination = gitlabUrl;
          git(root, ["remote", "set-url", "origin", gitlabUrl]);
        }
      };
      const ghCreate = [
        "pr",
        "new",
        "-R",
        "fixture/site",
        "-H",
        "feature",
        "-B",
        "main",
        "-b",
        "body",
        "--title",
        "Change",
      ];
      const ghEdit = [
        "pr",
        "edit",
        "42",
        "-R",
        "fixture/site",
        "--body",
        "- Reviewed\n- Details",
      ];
      const ghPatch = [
        "api",
        "repos/fixture/site/pulls/42",
        "-X",
        "PATCH",
        "-f",
        "body=Reviewed\nDetails",
      ];
      const ghReady = ["pr", "ready", "42", "-R", "fixture/site"];
      const run = (args: string[]) =>
        guardProposalPublish(["glab", ...args], inventory, env);
      const repo = ["--repo", "https://gitlab.com/fixture/site"] as const;
      const create = [
        "mr",
        "create",
        ...repo,
        "--target-branch",
        "main",
        "--source-branch",
        "feature",
        "--title",
        "Change",
        "--description",
        "Reviewed text",
      ];
      const ready = ["mr", "update", "42", ...repo, "--ready"];
      for (const argv of [
        ["gh", "pr", "-R", "fixture/site", "ready", "42"],
        ["gh", "--repo=fixture/site", "pr", "new"],
        ["glab", "mr", "--repo", "fixture/site", "update", "42", "--ready"],
        ["glab", "-R", "fixture/site", "mr", "create"],
        [
          "glab",
          "--repo",
          "fixture/site",
          "api",
          "projects/11/merge_requests/42",
          "-X",
          "PUT",
        ],
        ["glab", "mr", "note", "42", "-m", "hello\n /ready"],
        ["glab", "mr", "comment", "42", "--message", "/ready"],
        ["glab", "mr", "note", "42", "-m", "-"],
        ["glab", "mr", "update", "42", "--description", "/ready"],
        [
          "glab",
          "api",
          "projects/11/merge_requests/42/merge",
          "-X",
          "PUT",
          "-f",
          `sha=${head}`,
        ],
        [
          "gh",
          "api",
          "repos/fixture/site/pulls/42",
          "-X",
          "PATCH",
          "-f",
          "draft=false",
        ],
        ["gh", "api", "graphql", "-f", "query=mutation"],
        ...[
          ["-f", "body=/ready"],
          ["--raw-field", "body=note\r\n/ready"],
          ["--input", "-"],
          ["-F", "body=@text"],
          ["-f", "body=ok", "-f", "body=/ready"],
        ].map((fields) => [
          "glab",
          "api",
          "projects/11/merge_requests/42/notes",
          ...fields,
        ]),
      ]) {
        expect(() => guardProposalPublish(argv, inventory, env)).toThrow();
      }
      expect(() =>
        run(["mr", "--repo", "fixture/site", "view", "42"])
      ).not.toThrow();
      expect(() =>
        ghRun(["-R", "fixture/site", "pr", "view", "42"])
      ).not.toThrow();
      expect(() => run(["mr", "update", "42", ...repo])).toThrow();
      expect(() => run(["mr", "note", "42", "-m", "Reviewed."])).not.toThrow();
      expect(() =>
        ghRun(["pr", "comment", "42", "-b", "Reviewed."])
      ).not.toThrow();
      expect(() => ghRun(ghCreate)).toThrow(head);
      expect(() => ghRun([...ghCreate, "--draft"])).not.toThrow();
      expect(existsSync(log)).toBe(false);
      expect(() => ghRun(ghReady)).toThrow(head);
      expect(() => run(ready)).toThrow(head);
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
        "gh repos/fixture/site/pulls/42",
        "glab projects/fixture%2Fsite",
        "glab projects/11/merge_requests/42",
      ]);
      expect(() => run([...create, "--draft"])).not.toThrow();
      // Description maintenance verifies the live proposal without
      // publishing a draft or changing either side of its range.
      expect(ghRun(ghEdit)).toContain("github.com/fixture/site");
      expect(ghRun(ghEdit, { GITLAB_HOST: "other.invalid" })).toContain(
        "github.com/fixture/site"
      );
      expect(() => ghRun(ghEdit, { GIT_DIR: "other" })).toThrow(
        "canonical target"
      );
      expect(() => ghRun(ghEdit, { GIT_CONFIG_COUNT: "1" })).toThrow(
        "canonical target"
      );
      const pinned = ghRun(ghPatch);
      expect(pinned).toEqual(["gh", ...ghPatch, "--hostname", "github.com"]);
      const gate = { cwd: root, projects: ["fixture/site"], targets: ["main"] };
      expect(evaluateCommand(pinned, gate).allow).toBe(true);
      expect(
        evaluateCommand(pinned, { ...gate, projects: ["other/site"] }).allow
      ).toBe(false);
      for (const args of [
        [...pinned, "-f", "base=other"],
        [...pinned, "--hostname", "github.com"],
        [...pinned.slice(0, -1), "other.invalid"],
      ]) {
        expect(evaluateCommand(args, gate).allow).toBe(false);
      }
      for (const args of [
        [...ghEdit.slice(0, -1), "--base"],
        [...ghEdit.slice(0, -1), "-"],
        [...ghEdit.slice(0, -2), "--body=literal"],
        [...ghEdit, "--base", "other"],
        [...ghEdit, "--body-file", "file"],
        [...ghEdit, "--repo", "other/site"],
        ghEdit.filter((arg) => arg !== "42"),
        ghEdit.map((arg) => (arg === "fixture/site" ? "other/site" : arg)),
        [...ghPatch, "-f", "base=other"],
        [...ghPatch, "-f", "body=duplicate"],
        [...ghPatch, "--input", "file"],
        [...ghPatch, "--hostname", "other.invalid"],
        ghPatch.map((arg) => (arg === "-f" ? "-F" : arg)),
      ]) {
        expect(() =>
          prepareProposalPublish(["gh", ...args], github, env)
        ).toThrow();
      }
      const issueUpdate = (id: number) => [
        "api",
        `repos/fixture/site/issues/${id}`,
        "-X",
        "PATCH",
        "-f",
        "state=open",
      ];
      expect(ghRun(issueUpdate(7))).toEqual([
        "gh",
        ...issueUpdate(7),
        "--hostname",
        "github.com",
      ]);
      for (const id of [8, 9, 10]) {
        expect(() => ghRun(issueUpdate(id))).toThrow(
          "distinct from a pull request"
        );
      }
      for (const extra of [
        ["-f", "state=closed"],
        ["-f", "unknown=value"],
        ["--hostname", "other.invalid"],
      ]) {
        expect(() => ghRun([...issueUpdate(7), ...extra])).toThrow(
          "controlled proposal"
        );
      }
      expect(() => ghRun(["api", "repos/fixture/site/issues/7"])).not.toThrow();
      expect(() =>
        ghRun([
          "api",
          "repos/fixture/site/issues/7/comments",
          "-f",
          "body=Thanks",
        ])
      ).not.toThrow();
      expect(() => run(create)).toThrow(head);
      expect(() => run(["mr", "new", ...create.slice(2)])).toThrow(head);
      expect(() => run(["mr", "for", "59", ...repo])).toThrow(
        "explicit merge-request create or draft"
      );
      expect(() => run(["mr", "update", "42", ...repo, "--fill"])).toThrow(
        "explicit proposal"
      );
      expect(() => run(ready)).toThrow(head);
      expect(() =>
        run([
          "api",
          "projects/11/merge_requests/42",
          "-X",
          "PUT",
          "-f",
          "title=Ready",
        ])
      ).toThrow("controlled proposal");
      expect(() =>
        run(["api", "projects/11/merge_requests/42/?x=y", "--method=PATCH"])
      ).toThrow("controlled proposal");
      expect(() =>
        run(["api", "projects/11/merge_requests/42/notes", "-f", "body=Hello"])
      ).not.toThrow();
      expect(() =>
        run(["api", "projects/11/merge_requests/42/unknown", "-X", "POST"])
      ).toThrow("controlled proposal");
      expect(() =>
        run([
          "api",
          "projects/11/merge_requests/42/notes",
          "--raw-field",
          "body=https://gitlab.com/fixture/site/-/merge_requests/41",
        ])
      ).not.toThrow();
      expect(() =>
        run([
          "api",
          "-X",
          "GET",
          "-f",
          "page=2",
          "projects/11/merge_requests/42",
        ])
      ).not.toThrow();
      expect(() =>
        run(["api", "projects/11/merge_requests/42", "-XGET", "-fpage=2"])
      ).not.toThrow();
      expect(() =>
        run([
          "api",
          "projects/11/merge_requests/42/discussions/001abc/notes",
          "-f",
          "body=Reviewed 42",
        ])
      ).not.toThrow();
      expect(() =>
        run([
          "api",
          "--hostname",
          "gitlab.com",
          "-XPATCH",
          "projects/11/merge_requests/42",
          "-ftitle=Draft: update",
        ])
      ).toThrow("controlled proposal");

      expect(() =>
        run([...create, "--repo=https://gitlab.com/elsewhere/site"])
      ).toThrow("explicit proposal");
      expect(() =>
        run(["mr", "update", "42", ...repo, "--title", "No longer draft"])
      ).toThrow(head);
      // Existing authorship comes from the test fixture ledger, not a
      // fabricated live harness environment.
      const ledger = emptyReviewLedger();
      const common = raw.repository.commonGitDirectory;
      const save = () =>
        withLoopStateLock(common, "fixture author", () =>
          writeReviewLedger(heldLoopLock(common, "fixture author"), ledger)
        );
      const { authorsDigest, gaps, unattributed } = headCoverage(ledger, [
        head,
      ]);
      const waiver = {
        approvedBy: "fixture-owner",
        authorsDigest,
        gaps,
        reason: "Fixture gap",
        recordedAt: "2026-01-01T00:00:00.000Z",
        unattributed,
        waiverId: crypto.randomUUID(),
      };
      const record = {
        authorsDigest,
        base: target,
        commits: [head],
        copyAuthors: [],
        gaps,
        unattributed,
        waivers: [waiver],
      };
      for (const proposal of [
        "gitlab:fixture/site!42",
        "github:fixture/site#42",
      ]) {
        ledger.proposals[proposal] = {
          attempts: [],
          heads: { [head]: record },
        };
      }
      save();
      expect(() => run(ready)).not.toThrow();
      expect(() => ghRun(ghReady)).not.toThrow();
      expect(() => run(create)).toThrow(head);
      expect(() => ghRun(ghCreate)).toThrow(head);
      record.base = "a".repeat(40);
      save();
      expect(() => run(ready)).toThrow(head);
      expect(() => ghRun(ghReady)).toThrow(head);
      record.base = target;
      record.authorsDigest = "f".repeat(64);
      save();
      expect(() => run(ready)).toThrow(head);
      expect(() => ghRun(ghReady)).toThrow(head);
      record.authorsDigest = authorsDigest;
      waiver.authorsDigest = "f".repeat(64);
      save();
      expect(() => run(ready)).toThrow(head);
      expect(() => ghRun(ghReady)).toThrow(head);
      ledger.proposals = {};
      ledger.attestations[head] = [
        {
          agent: "fixture-model",
          harness: "codex",
          instance: "fixture-author",
          logicalId: "fixture",
          recordedAt: "2026-01-01T00:00:00.000Z",
          session: "fixture-author-session",
        },
      ];
      save();
      expect(() => ghRun(ghCreate)).not.toThrow();
      expect(() => ghRun(ghReady)).not.toThrow();
      expect(() =>
        ghRun([
          "pr",
          "create",
          ...ghCreate.slice(2, 6),
          "-b",
          "main",
          "-t",
          "Title",
        ])
      ).toThrow();
      for (const flag of ["--head", "-H", "--repo", "-R", "-s", "-b"]) {
        expect(() => run([...create, flag, "other"])).toThrow();
      }
      expect(() =>
        guardProposalPublish(["glab", ...create], inventory, env, {
          targetRef: "origin/main",
          targetRevision: "1".repeat(40),
        })
      ).toThrow("target moved");
      expect(() =>
        guardProposalPublish(["gh", ...ghReady], github, {
          ...env,
          GH_HOST: "foreign",
        })
      ).toThrow("canonical target");
      stub(api, {
        ...gh,
        head: { ...gh.head, repo: { full_name: "fork/site" } },
      });
      expect(() => ghRun(ghReady)).toThrow("head and target");
      expect(() => ghRun(ghEdit)).toThrow("head and target");
      expect(() => ghRun(ghPatch)).toThrow("head and target");
      stub(api, { ...gh, base: { ...gh.base, sha: "1".repeat(40) } });
      expect(() => ghRun(ghReady)).toThrow("target moved");
      for (const mode of ["empty", "bytes:12"] as const) {
        const cleanup: (() => void)[] = [];
        try {
          const guard = resolve(
            import.meta.dir,
            "../../../skills/simple-changes/scripts/lib/proposal-publish-guard.ts"
          );
          const result = runWithFakeGit(
            {
              body: `import { guardProposalPublish } from ${JSON.stringify(guard)};
              import { spyOn } from "bun:test";
              import * as commands from ${JSON.stringify(resolve(import.meta.dir, "../../../skills/simple-changes/scripts/lib/process.ts"))};
              spyOn(commands, "runGitRemote").mockReturnValue(${JSON.stringify(answer)});
              try {
                guardProposalPublish(${JSON.stringify(["glab", ...create])},${JSON.stringify(inventory)}, {GLAB_CONFIG_DIR:${JSON.stringify(bin)}, PATH:${JSON.stringify(bin)}});
                console.log(false);
              } catch(error) { console.log(JSON.stringify(error.message)); }`,
              flag: "rev-list --reverse --topo-order",
              lost: 2,
              mode,
            },
            (fn) => cleanup.push(fn)
          );
          expect(result.remaining).toBe(0);
          expect(result.reply).toContain("listing that did not match");
        } finally {
          for (const fn of cleanup) {
            fn();
          }
        }
      }
      expect(run(create)).toEqual(["glab", ...create, "--head", repo[1]]);
      const retained = [...create, "--remove-source-branch=false"];
      expect(run(retained)).toEqual(["glab", ...retained, "--head", repo[1]]);
      expect(() =>
        guardProposalPublish(["glab", ...create], inventory, {
          ...env,
          GH_HOST: "other.invalid",
        })
      ).not.toThrow();
      expect(run([...create, "-H", "fixture/site"])).toEqual([
        "glab",
        ...create,
        "-H",
        repo[1],
      ]);
      for (const extra of [
        { GLAB_HOST: "other.invalid" },
        { GIT_CONFIG_COUNT: "1" },
        { FIXTURE_HOST: "other.invalid" },
        { FIXTURE_LOST: "host" },
        { FIXTURE_LOST: "api_host" },
        { FIXTURE_LOST: "api_protocol" },
        { FIXTURE_DRIFT: join(bin, "changed") },
        { GITLAB_SUBFOLDER: "other" },
        { FIXTURE_HOST_PATH: "/other\n" },
        { FIXTURE_API_PATH: "/other\n" },
        { FIXTURE_SUBFOLDER: "other\n" },
      ]) {
        expect(() =>
          guardProposalPublish(["glab", ...create], inventory, {
            ...env,
            ...extra,
          })
        ).toThrow();
      }
      const ssh = "ssh://git@gitlab.com/fixture/site.git";
      git(root, ["remote", "set-url", "origin", ssh]);
      destination = ssh;
      try {
        const local = captureInventory(root);
        expect(() =>
          guardProposalPublish(
            ["glab", ...create],
            {
              ...inventory,
              repository: {
                ...inventory.repository,
                remoteBindings: local.repository.remoteBindings,
              },
            },
            env
          )
        ).not.toThrow();
      } finally {
        git(root, ["remote", "set-url", "origin", gitlabUrl]);
        destination = gitlabUrl;
      }
      stub(api, gh, "other/site");
      expect(() => run(create)).toThrow("project identity");
      stub(api);
      expect(() => run(ready)).not.toThrow();
      expect(() => run([...ready, "--target-branch", "other"])).toThrow(
        "while the proposal is still a draft"
      );
      for (const flag of ["--fill", "-f"]) {
        expect(() => run([...ready, flag])).toThrow("explicit proposal");
        expect(() =>
          run(["mr", "update", "42", ...repo, flag, "-b", "other"])
        ).toThrow("explicit proposal");
      }
      expect(() => run([...create, "--fill"])).toThrow(
        "can push a different head"
      );

      stub({
        ...api,
        diff_refs: { ...api.diff_refs, head_sha: "a".repeat(40) },
        sha: "a".repeat(40),
      });
      expect(() => run(ready)).toThrow("source moved");
      stub({ ...api, source_project_id: 12 });
      expect(() => run(ready)).toThrow("head and target");
      stub({ ...api, source_project_id: 12, target_project_id: 12 });
      expect(() => run(ready)).toThrow("head and target");
      const author = ledger.attestations[head]?.[0];
      if (!author) {
        throw new Error("missing fixture author");
      }
      const opening = Object.freeze({
        targetRef: inventory.targetRef,
        targetRevision: target,
      });
      const saved = parseAuthoringRequest(
        JSON.stringify({ harnesses: {}, roles: {}, schemaVersion: 1 })
      );
      const strict = parseAuthoringRequest(
        JSON.stringify({
          ...saved,
          roles: { review: { adversarial: true, harness: "running" } },
        })
      );
      const publishNext = (request?: AuthoringSidecar) =>
        withLoopStateLock(common, "publication", () =>
          guardProposalPublish(
            ["glab", ...create],
            inventory,
            env,
            opening,
            request
          )
        );
      const prior = {
        base: target,
        head,
        proposalId: "gitlab:fixture/site!42",
        repositoryPath: root,
      };
      recordProposalAuthors(prior);
      const review = (model: string, range = prior) => {
        const result = recordReviewAttempt({
          ...range,
          attemptId: crypto.randomUUID(),
          receipt: {
            effort: "xhigh",
            effortSource: "configured",
            findingsCount: 0,
            requested: { effort: "xhigh", harness: "codex", model },
            verdict: "clean",
            verified: {
              agent: model,
              harness: "codex",
              instance: "fixture-reviewer",
              session: "fixture-review-session",
            },
          },
        });
        expect(result.attempt.accepted).toBe(true);
        ledger.proposals = readReviewLedger(common).ledger.proposals;
      };
      const commit = (...parents: string[]) =>
        git(root, [
          "commit-tree",
          "HEAD^{tree}",
          ...parents.flatMap((parent) => ["-p", parent]),
          "-m",
          "fixture",
        ]);
      const observed = answer.stdout;
      try {
        for (const tip of [head, commit(target, head)]) {
          const next = commit(tip);
          answer.stdout = `${tip}\trefs/heads/main\n${next}\trefs/heads/feature\n`;
          git(root, ["update-ref", "refs/remotes/origin/main", tip]);
          const merged = { ...api, merge_commit_sha: tip, state: "merged" };
          stub(merged);
          if (tip === head) {
            expect(publishNext).toThrow("target moved");
            review("fixture-model");
            expect(() => publishNext(strict)).toThrow("target moved");
            expect(() => publishNext(saved)).toThrow("target moved");
            expect(publishNext).toThrow("target moved");
            review("independent-model");
          }
          expect(() => publishNext(saved)).toThrow(next);
          ledger.attestations[next] = [author];
          save();
          expect(() => publishNext(saved)).not.toThrow();
          expect(publishNext).not.toThrow();
          expect(() => publishNext(strict)).not.toThrow();
          stub({ ...merged, state: "opened" });
          expect(publishNext).toThrow("head and target");
          stub({ ...merged, merge_commit_sha: target });
          expect(publishNext).toThrow("target moved");
        }
      } finally {
        git(root, ["update-ref", "refs/remotes/origin/main", target]);
        answer.stdout = observed;
      }
      // Observe the real dispatch boundary without running a provider.
      destination = githubUrl;
      git(root, ["remote", "set-url", "origin", githubUrl]);
      git(root, [
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/main",
      ]);
      const lease = startLoop(root, "fixture", "integrate");
      const dispatch = spyOn(gitProcess, "runInProcessGroup").mockResolvedValue(
        { exitCode: 0, stderr: "", stdout: "" }
      );
      try {
        await withGuardedLoopCommands(
          root,
          lease.runId,
          "fixture",
          "loop exec",
          async (execute) => {
            await expect(
              execute(["gh", ...issueUpdate(8)], { environment: env })
            ).rejects.toThrow("distinct from a pull request");
            expect(dispatch).not.toHaveBeenCalled();
            await execute(["gh", ...ghCreate], { environment: env });
            await execute(["gh", ...ghReady], { environment: env });
            await execute(["gh", ...ghEdit], { environment: env });
            await execute(["gh", ...ghPatch], { environment: env });
          }
        );
        expect(dispatch.mock.calls.map(([, args]) => args)).toEqual(
          [
            ghCreate,
            ghReady,
            ghEdit,
            [...ghPatch, "--hostname", "github.com"],
          ].map((args) =>
            args.map((word) =>
              word === "fixture/site" ? "github.com/fixture/site" : word
            )
          )
        );

        // A stale empty request cannot relax the older review on this lease.
        const first = commit(head);
        const second = commit(first);
        const next = commit(second);
        const earlier = {
          ...prior,
          head: first,
          proposalId: "github:fixture/site#42",
        };
        const later = {
          ...prior,
          base: first,
          head: second,
          proposalId: "github:fixture/site#43",
        };
        for (const sha of [first, second, next]) {
          ledger.attestations[sha] = [author];
        }
        save();
        const mergedPull = (number: number, baseSha: string, sha: string) => ({
          base: { ...gh.base, sha: baseSha },
          head: { ...gh.head, sha },
          merge_commit_sha: sha,
          merged: true,
          number,
          state: "closed",
        });
        stub(
          api,
          mergedPull(42, target, first),
          "fixture/site",
          mergedPull(43, first, second)
        );
        recordProposalAuthors(earlier);
        review("fixture-model", earlier);
        recordProposalAuthors(later);
        review("independent-model", later);
        git(root, ["update-ref", "refs/remotes/origin/main", second]);
        answer.stdout = `${second}\trefs/heads/main\n${next}\trefs/heads/feature\n`;
        const advance = (authoringRequest?: AuthoringSidecar) =>
          withGuardedLoopCommands(
            root,
            lease.runId,
            "fixture",
            "loop exec",
            (execute) => execute(["gh", ...ghCreate], { environment: env }),
            authoringRequest === undefined ? {} : { authoringRequest }
          );
        dispatch.mockClear();
        await expect(advance()).rejects.toThrow("target moved");
        await expect(advance(strict)).rejects.toThrow("target moved");
        await expect(advance(saved)).rejects.toThrow("target moved");
        expect(dispatch).not.toHaveBeenCalled();
        review("independent-model", earlier);
        await advance(saved);
        await advance();
        expect(dispatch).toHaveBeenCalledTimes(2);

        const realGit = gitProcess.runGit;
        const partial = spyOn(gitProcess, "runGit").mockImplementation(
          (cwd, args, ...rest) =>
            args.includes("--reverse") && args.includes(`${target}..${first}`)
              ? { exitCode: 0, stderr: "", stdout: `${head}\n` }
              : realGit(cwd, args, ...rest)
        );
        try {
          await expect(advance()).rejects.toThrow("listing that did not match");
        } finally {
          partial.mockRestore();
        }
        writeFixture(root, ".git/shallow", `${head}\n`);
        try {
          await expect(advance()).rejects.toThrow("non-shallow");
        } finally {
          rmSync(join(root, ".git/shallow"));
        }

        // A consistent ledger digest for a partial range cannot establish
        // what the oldest review covered. Order also has to match Git.
        const proposal = ledger.proposals[earlier.proposalId];
        const recorded = proposal?.heads[first];
        const attempt = proposal?.attempts.at(-1);
        if (!(recorded && attempt)) {
          throw new Error("missing fixture review");
        }
        expect(recorded.commits).toEqual([head, first]);
        recorded.authorsDigest = "f".repeat(64);
        save();
        await expect(advance(strict)).rejects.toThrow("target moved");
        const saveInventory = (commits: string[]) => {
          recorded.commits = commits;
          recorded.authorsDigest = headCoverage(ledger, commits).authorsDigest;
          attempt.authorsDigest = recorded.authorsDigest;
          save();
        };
        saveInventory([first]);
        await expect(advance(strict)).rejects.toThrow("target moved");
        saveInventory([first, head]);
        await expect(advance(strict)).rejects.toThrow("target moved");
        expect(dispatch).toHaveBeenCalledTimes(2);
      } finally {
        dispatch.mockRestore();
        git(root, ["update-ref", "refs/remotes/origin/main", target]);
        answer.stdout = observed;
        destination = gitlabUrl;
        git(root, ["remote", "set-url", "origin", gitlabUrl]);
      }
      author.session = null;
      save();
      expect(() => run(create)).toThrow("exact harness session");
      expect(() => ghRun(ghCreate)).toThrow("exact harness session");
      expect(existsSync(forbidden)).toBe(false);
    } finally {
      transport.mockRestore();
      fixture.cleanup();
    }
  },
  resolveTestTimeoutMs()
);

test.each(["sha1", "sha256"])(
  "preflight checks the exact %s object without peeling",
  (format) => {
    const fixture = createTestRepository([`--object-format=${format}`]);
    const { root } = fixture;
    try {
      const target = git(root, ["rev-parse", "HEAD"]);
      git(root, ["commit", "--allow-empty", "-m", "proposal"]);
      const head = git(root, ["rev-parse", "HEAD"]);
      const cli = resolve(
        import.meta.dir,
        "../../../skills/simple-changes/scripts/simple-changes.ts"
      );
      const preflight = (sha: string) =>
        spawnSync(
          [
            process.execPath,
            cli,
            "proposal",
            "preflight-publish",
            "--dry-run",
            "--json",
            "--repo",
            root,
            "--base",
            target,
            "--head",
            sha,
          ],
          { env: process.env }
        );
      const report = preflight(head);
      expect(report.exitCode).toBe(3);
      expect(JSON.parse(report.stdout.toString())).toMatchObject({
        commits: [head],
        head,
        status: "incomplete",
      });
      const tag = spawnSync(
        ["git", "-C", root, "hash-object", "-w", "-t", "tag", "--stdin"],
        {
          stdin: Buffer.from(
            `object ${head}\ntype commit\ntag fixture\ntagger Test <test@example.invalid> 1700000000 +0000\n\nfixture\n`
          ),
        }
      );
      expect(tag.exitCode).toBe(0);
      for (const invalid of [
        tag.stdout.toString().trim(),
        git(root, ["rev-parse", "HEAD^{tree}"]),
        git(root, ["rev-parse", "HEAD:README.md"]),
        head.slice(0, format === "sha1" ? 12 : 40),
        "HEAD",
      ]) {
        const rejected = preflight(invalid);
        expect(rejected.exitCode).toBe(2);
        expect(rejected.stdout.toString()).not.toContain('"commits"');
      }
      const cleanup: (() => void)[] = [];
      try {
        const result = runWithFakeGit(
          {
            body: `import {spawnSync} from "bun";
        const result=spawnSync([process.execPath,${JSON.stringify(cli)},"proposal","preflight-publish","--dry-run","--json","--repo",${JSON.stringify(root)},"--base","${target}","--head","${head}"],{env:process.env});
        console.log(JSON.stringify({code:result.exitCode,stderr:result.stderr.toString()}));`,
            flag: "rev-list --reverse --topo-order",
            lost: 2,
          },
          (fn) => cleanup.push(fn)
        );
        expect(result.remaining).toBe(0);
        expect(result.reply).toMatchObject({
          code: 4,
          stderr: expect.stringContaining("listing that did not match"),
        });
      } finally {
        for (const fn of cleanup) {
          fn();
        }
      }
    } finally {
      fixture.cleanup();
    }
  }
);

test.skipIf(process.platform === "win32")(
  "loop execution refuses unsafe arguments before starting either provider",
  async () => {
    const fixture = createTestRepository();
    const { root, base } = fixture;
    try {
      const marker = join(base, "started");
      const environment = {
        PATH: `${join(base, "bin")}${delimiter}${process.env.PATH ?? ""}`,
      };
      for (const name of ["gh", "glab"]) {
        writeFixture(
          base,
          `bin/${name}`,
          `#!/bin/sh
echo started >> '${marker}'
exit 99
`
        );
        chmodSync(join(base, "bin", name), 0o755);
      }
      const lease = startLoop(root, "fixture", "integrate");
      await withGuardedLoopCommands(
        root,
        lease.runId,
        "fixture",
        "loop exec",
        async (run) => {
          const commands = [
            ["glab", "stack", "sync"],
            ["glab", "mr", "update", "42", "--fill"],
            ["glab", "mr", "update", "42", "--ready", "-f"],
            [
              "gh",
              "pr",
              "new",
              "--base",
              "main",
              "--head",
              "source",
              "--repo",
              "fixture/site",
              "--title",
              "Title",
              "--body",
              "Text",
            ],
            ["gh", "pr", "-R", "fixture/site", "ready", "42"],
            ["glab", "mr", "--repo", "fixture/site", "update", "42", "--ready"],
            ["glab", "mr", "approve", "42", "--message", "/ready"],
            ["glab", "mr", "note", "42", "-m", "/ready"],
            [
              "glab",
              "api",
              "projects/11/merge_requests/42/notes",
              "-f",
              "body=/ready",
            ],
            [
              "glab",
              "api",
              "projects/11/merge_requests/42/merge",
              "-X",
              "PUT",
              "-f",
              `sha=${"1".repeat(40)}`,
            ],
          ];
          await Promise.all(
            commands.map((command) =>
              expect(run(command, { environment })).rejects.toThrow()
            )
          );
        }
      );
      expect(existsSync(marker)).toBe(false);
    } finally {
      fixture.cleanup();
    }
  }
);
