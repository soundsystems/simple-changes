import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "bun";
import {
  type GitLabGet,
  observeGitLabProtectedTarget,
  observeGitLabSourceRetention,
  verifiedGitLabExecutable,
} from "../../../skills/simple-changes/scripts/adapters/gitlab-remote-inventory.ts";
import { configDefaults } from "./fake-glab.ts";
import { git, writeFixture } from "./helpers.ts";

const target = {
  base: "a".repeat(40),
  branch: "release/stable",
  head: "b".repeat(40),
  hostname: "gitlab.com",
  iid: 5,
  project: "fixture/project",
  workingDirectory: "/",
};

const project = "projects/fixture%2Fproject";
const mr = "projects/17/merge_requests/5";
const branch = "projects/17/repository/branches/release%2Fstable";
const exactMr = {
  diff_refs: {
    base_sha: target.base,
    head_sha: target.head,
    start_sha: target.base,
  },
  iid: 5,
  sha: target.head,
  source_project_id: 17,
  state: "opened",
  target_branch: target.branch,
  target_project_id: 17,
};
const rows = {
  [branch]: {
    commit: { id: target.base },
    name: target.branch,
    protected: true,
  },
  [mr]: exactMr,
  [project]: { id: 17, path_with_namespace: target.project },
  user: { id: 22 },
};

type Row = (endpoint: string) => unknown;
const transport =
  (paths: string[], row: Row): GitLabGet =>
  (endpoint) => {
    paths.push(endpoint);
    const data = row(endpoint);
    return {
      body: new TextEncoder().encode(JSON.stringify(data ?? {})),
      headers: new Map(),
      status: data === undefined ? 404 : 200,
    };
  };

test("protected proof reads the project, exact proposal, separate branch and exact proposal again", () => {
  const paths: string[] = [];
  expect(
    observeGitLabProtectedTarget(
      target,
      transport(paths, (url) => rows[url as keyof typeof rows])
    )
  ).toBe(target.base);
  expect(paths).toEqual(["user", project, mr, branch, mr]);
});

test.each([
  null,
  { ...rows[branch], protected: false },
  { ...rows[branch], name: "another-branch" },
  { ...rows[branch], commit: { id: "c".repeat(40) } },
])("fails closed for independent branch mismatch %#", (state) => {
  expect(
    observeGitLabProtectedTarget(
      target,
      transport([], (url) =>
        url === branch ? (state ?? undefined) : rows[url as keyof typeof rows]
      )
    )
  ).toBeNull();
});

test.each([
  { ...exactMr, source_project_id: 19 },
  { ...exactMr, target_project_id: 19 },
  { ...exactMr, sha: "c".repeat(40) },
  { ...exactMr, target_branch: "elsewhere" },
  {
    ...exactMr,
    diff_refs: { ...exactMr.diff_refs, start_sha: "c".repeat(40) },
  },
])("fails closed for proposal mismatch %#", (state) => {
  expect(
    observeGitLabProtectedTarget(
      target,
      transport([], (url) =>
        url === mr ? state : rows[url as keyof typeof rows]
      )
    )
  ).toBeNull();
});

test("rejects stale answers, drift between reads, and unsupported hosts", () => {
  let reads = 0;
  const normal = (url: string) => rows[url as keyof typeof rows];
  const drifted = transport([], (url) => {
    if (url === mr) {
      reads += 1;
      if (reads === 2) {
        return { ...exactMr, state: "merged" };
      }
    }
    return normal(url);
  });
  expect(observeGitLabProtectedTarget(target, drifted)).toBeNull();
  const stamps = [0, 10_000];
  expect(
    observeGitLabProtectedTarget(
      target,
      transport([], normal),
      () => stamps.shift() ?? 10_000
    )
  ).toBeNull();
  const paths: string[] = [];
  expect(
    observeGitLabProtectedTarget(
      { ...target, hostname: "github.com" },
      transport(paths, normal)
    )
  ).toBeNull();
  expect(paths).toEqual([]);
});

test("does not read project data if GitLab cannot identify an authenticated account", () => {
  const paths: string[] = [];
  expect(
    observeGitLabProtectedTarget(
      target,
      transport(paths, () => undefined)
    )
  ).toBeNull();
  expect(paths).toEqual(["user"]);
});

const retention = { ...target, sourceBranch: "feature/example.v2" };
const sourcePath = "projects/17/repository/branches/feature%2Fexample%2Ev2";
const retainingProposal = {
  ...exactMr,
  draft: false,
  force_remove_source_branch: false,
  should_remove_source_branch: false,
  source_branch: retention.sourceBranch,
};
const retainingRows = {
  ...rows,
  [mr]: retainingProposal,
  [sourcePath]: {
    commit: { id: retention.head },
    name: retention.sourceBranch,
  },
};
const retentionFixture = (url: string) =>
  retainingRows[url as keyof typeof retainingRows];

test.skipIf(process.platform === "win32")(
  "canonical glab files verify retention and protected targets without Bun.YAML",
  () => {
    const runtime = (globalThis as unknown as { Bun: { YAML?: unknown } }).Bun;
    const parser = runtime.YAML;
    const root = mkdtempSync(join(tmpdir(), "glab-config-"));
    const request = {
      ...retention,
      environment: { GLAB_CONFIG_DIR: root, PATH: root },
      workingDirectory: root,
    };
    try {
      runtime.YAML = undefined;
      git(root, ["init", "-b", "main"]);
      writeFixture(
        root,
        "glab",
        [
          "#!/bin/sh",
          ": > called",
          configDefaults,
          '[ "$1 $2 $3 $4" = "api --hostname gitlab.com --include" ] || exit 99',
          'case "$5" in',
          ...Object.entries(retainingRows).map(
            ([endpoint, body]) =>
              `${endpoint}) body='${JSON.stringify(body)}';;`
          ),
          "*) exit 99;;",
          "esac",
          `printf 'HTTP/2 200 OK\\n\\n%s\\n' "$body"`,
        ].join("\n")
      );
      chmodSync(join(root, "glab"), 0o755);
      for (const config of [
        "host: gitlab.com\nhost: gitlab.com",
        "gitlab_api_url: https://other.example",
        "hosts:\n  gitlab.com:\n    api_host: gitlab.com\n    api_host: gitlab.com",
        "hosts:\n  gitlab.com:\n    api_protocol: http",
        "hosts:\n  gitlab.com:\n    subfolder: /other",
        "hosts:\n  gitlab.com:\n    api_host:",
        "hosts:\n  gitlab.com:\n    editor: vim\n   browser: firefox",
        "hosts: {gitlab.com: {}}",
        "hosts:\n\tgitlab.com: {}",
        "hosts:\n  gitlab.com:\n    custom_headers: [unverified]",
        "last_update_check_timestamp: !!str !!str 2026-12-28T12:34:56-06:00",
        "hosts:\n  gitlab.com:\n    api_host: !!str gitlab.com",
        "hosts:\n  gitlab.com:\n    container_registry_domains: a,b:444",
        "hosts:\n  gitlab.com:\n    container_registry_domains: a,b:443:443",
        "hosts:\n  gitlab.com:\n    api_host: !!str gitlab.com",
        "hosts:\n  gitlab.com:\n    token: !!str fixture: extra",
        "hosts:\n  gitlab.com:\n    api_host: !!null fake",
        "hosts:\n  gitlab.com:\n    user: !!null fake: other",
        "editor: |\n  vim",
        "editor: &name vim\nbrowser: *name",
        "git_protocol: ssh\n---\nhost: gitlab.com",
        "editor: vim\ntrailing text",
        "# fixture\n".repeat(8193),
        "#".repeat(8193),
      ]) {
        writeFixture(root, "config.yml", config);
        expect(observeGitLabSourceRetention(request)).toBe("unverified");
      }
      expect(existsSync(join(root, "called"))).toBe(false);
      writeFixture(
        root,
        "config.yml",
        [
          "# Default host and display settings",
          "host: https://gitlab.com",
          "git_protocol: ssh",
          "editor:",
          'browser: ""',
          "check_update: true",
          "remote_alias:",
          "last_update_check_timestamp: 2026-12-28T12:34:56-06:00",
          "aliases: {}",
          "",
          "hosts:",
          "    gitlab.com:",
          "        api_protocol: https",
          "        api_host: 'gitlab.com'",
          '        token: ""',
          "        user: !!null fixture",
          "        subfolder:",
          "        custom_headers: []",
          "        container_registry_domains: example.org,registry.example.org",
          "    other.example:",
          "        api_host: other.example",
        ].join("\r\n")
      );
      expect(observeGitLabSourceRetention(request)).toBe("retention-observed");
      expect(observeGitLabProtectedTarget(request)).toBe(target.base);
      writeFixture(
        root,
        "config.yml",
        [
          "last_update_check_timestamp: !!str 2026-12-28T12:34:56-06:00",
          "host: gitlab.com",
          "hosts:",
          "    gitlab.com:",
          "        api_protocol: https",
          "        api_host: gitlab.com",
          "        subfolder:",
          "        custom_headers: []",
          "        container_registry_domains: example.org,example.org:443",
        ].join("\n")
      );
      // Simulate a slow glab startup without sleeping. The old clock
      // started before the first config read, exhausting both observations.
      const marker = join(root, "called");
      const slowStartup = () =>
        existsSync(marker) ? Date.now() : Date.now() - 12_000;
      rmSync(marker);
      expect(
        observeGitLabSourceRetention(request, undefined, slowStartup)
      ).toBe("retention-observed");
      rmSync(marker);
      expect(
        observeGitLabProtectedTarget(request, undefined, slowStartup)
      ).toBe(target.base);
    } finally {
      runtime.YAML = parser;
      rmSync(root, { force: true, recursive: true });
    }
  }
);

test.each([false, null])(
  "retention observation reads two exact MR records and both live refs with %s preference",
  (preference) => {
    const paths: string[] = [];
    const get = transport(paths, (url) =>
      url === mr
        ? { ...retainingProposal, should_remove_source_branch: preference }
        : retentionFixture(url)
    );
    expect(observeGitLabSourceRetention(retention, get)).toBe(
      "retention-observed"
    );
    expect(paths).toEqual(["user", project, mr, sourcePath, branch, mr]);
  }
);

test.each([false, null])(
  "refuses retention when the %s preference changes between exact MR reads",
  (first) => {
    const preferences = [first, first === false ? null : false];
    const get = transport([], (url) =>
      url === mr
        ? {
            ...retainingProposal,
            should_remove_source_branch: preferences.shift(),
          }
        : retentionFixture(url)
    );
    expect(observeGitLabSourceRetention(retention, get)).toBe("unverified");
    expect(preferences).toEqual([]);
  }
);

test.each([
  { draft: true },
  { force_remove_source_branch: null },
  { force_remove_source_branch: undefined },
])("null preference cannot prove source retention with %o", (changes) => {
  const get = transport([], (url) =>
    url === mr
      ? { ...retainingProposal, should_remove_source_branch: null, ...changes }
      : retentionFixture(url)
  );
  expect(observeGitLabSourceRetention(retention, get)).toBe("unverified");
});

test.each(["force_remove_source_branch", "should_remove_source_branch"])(
  "refuses explicit deletion or missing %s independently",
  (field) => {
    for (const value of [true, undefined]) {
      const get = transport([], (url) =>
        url === mr
          ? { ...retainingProposal, [field]: value }
          : retentionFixture(url)
      );
      expect(observeGitLabSourceRetention(retention, get)).toBe(
        value === true ? "deletion-configured" : "unverified"
      );
    }
  }
);

test("retention observation refuses a fork, source drift, and later preference change", () => {
  expect(
    observeGitLabSourceRetention(
      retention,
      transport([], (url) =>
        url === mr
          ? { ...retainingProposal, source_project_id: 45 }
          : retentionFixture(url)
      )
    )
  ).toBe("unverified");
  expect(
    observeGitLabSourceRetention(
      retention,
      transport([], (url) =>
        url === sourcePath
          ? { ...retainingRows[sourcePath], commit: { id: target.base } }
          : retentionFixture(url)
      )
    )
  ).toBe("unverified");
  let calls = 0;
  expect(
    observeGitLabSourceRetention(
      retention,
      transport([], (url) => {
        if (url === mr) {
          calls += 1;
          if (calls === 2) {
            return { ...retainingProposal, force_remove_source_branch: true };
          }
        }
        return retentionFixture(url);
      })
    )
  ).toBe("deletion-configured");
});

test("retention observation refuses missing authentication and stale results", () => {
  const paths: string[] = [];
  expect(
    observeGitLabSourceRetention(
      retention,
      transport(paths, () => undefined)
    )
  ).toBe("unverified");
  expect(paths).toEqual(["user"]);
  const stamps = [0, 10_000];
  expect(
    observeGitLabSourceRetention(
      retention,
      transport([], retentionFixture),
      () => stamps.shift() ?? 10_000
    )
  ).toBe("unverified");
});

test("successful command is corroborated with a merged MR and the exact still-present source", () => {
  const postMerge = (url: string) =>
    url === mr
      ? {
          ...retainingProposal,
          should_remove_source_branch: null,
          state: "merged",
        }
      : retentionFixture(url);
  const paths: string[] = [];
  expect(
    observeGitLabSourceRetention(
      retention,
      transport(paths, postMerge),
      Date.now,
      "after-merge"
    )
  ).toBe("retention-observed");
  expect(paths).toEqual(["user", project, mr, sourcePath, mr]);
  expect(
    observeGitLabSourceRetention(
      retention,
      transport([], (url) => (url === sourcePath ? undefined : postMerge(url))),
      Date.now,
      "after-merge"
    )
  ).toBe("unverified");
  expect(
    observeGitLabSourceRetention(
      retention,
      transport([], (url) =>
        url === sourcePath
          ? { ...retainingRows[sourcePath], commit: { id: target.base } }
          : postMerge(url)
      ),
      Date.now,
      "after-merge"
    )
  ).toBe("unverified");
  expect(
    observeGitLabSourceRetention(
      retention,
      transport([], retentionFixture),
      Date.now,
      "after-merge"
    )
  ).toBe("unverified");
});

// Exercise the native environment copy and the independent file check with
// a fixture that always reports safe effective values, never a real account.
test.skipIf(process.platform !== "win32")(
  "Windows glab checks legacy and current profiles and both linked Git directories",
  () => {
    const root = mkdtempSync(join(tmpdir(), "glab-windows-"));
    try {
      const main = join(root, "primary");
      const linked = join(root, "linked");
      git(root, ["init", "-b", "main", main]);
      git(main, [
        "-c",
        "user.name=fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "fixture",
      ]);
      git(main, ["worktree", "add", "--detach", linked]);
      const script = join(root, "glab.ts");
      writeFixture(
        root,
        "glab.ts",
        [
          "const [action, verb, key] = process.argv.slice(2);",
          'if (action !== "config" || verb !== "get") process.exit(2);',
          'if (key === "host" || key === "api_host") console.log("gitlab.com");',
          'if (key === "api_protocol") console.log("https");',
        ].join("\n")
      );
      const exe = join(root, "glab.exe");
      expect(
        spawnSync([
          process.execPath,
          "build",
          "--compile",
          script,
          "--outfile",
          exe,
        ]).exitCode
      ).toBe(0);
      const profile = join(root, "profile");
      const local = join(root, "local");
      const legacy = join(profile, ".config", "glab-cli");
      const explicit = join(root, "explicit");
      const environment = {
        LOCALAPPDATA: local,
        Path: root,
        SYSTEMROOT: process.env.SYSTEMROOT,
        USERPROFILE: profile,
      };
      const verify = (extra: NodeJS.ProcessEnv = {}) =>
        verifiedGitLabExecutable(
          linked,
          { ...environment, ...extra },
          "gitlab.com"
        );
      const safe =
        "hosts:\r\n  gitlab.com:\r\n    token: !!str fixture-only\r\n";
      const unsafe = "hosts:\n  gitlab.com:\n    api_host: other.invalid\n";
      const current = join(local, "glab-cli");
      mkdirSync(current, { recursive: true });
      writeFixture(current, "config.yml", safe);
      expect(verify()).toBe(exe);
      expect(verify({ PATH: root })).toBeNull();
      writeFixture(current, "config.yml", unsafe);
      expect(verify()).toBeNull();
      mkdirSync(current, { recursive: true });
      writeFixture(current, "config.yml", safe);
      mkdirSync(legacy, { recursive: true });
      writeFixture(legacy, "config.yml", unsafe);
      expect(verify()).toBeNull();
      const override = { GLAB_CONFIG_DIR: explicit };
      mkdirSync(explicit, { recursive: true });
      writeFixture(explicit, "config.yml", safe);
      expect(verify(override)).toBe(exe);
      for (const directory of [
        join(main, ".git"),
        git(linked, ["rev-parse", "--absolute-git-dir"]),
      ]) {
        const config = join(directory, "glab-cli");
        mkdirSync(config, { recursive: true });
        writeFixture(config, "config.yml", unsafe);
        expect(verify(override)).toBeNull();
        rmSync(join(config, "config.yml"));
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
  60_000
);
