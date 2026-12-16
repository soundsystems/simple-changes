import { expect, test } from "bun:test";
import {
  type GitLabGet,
  observeGitLabProtectedTarget,
} from "../../../skills/simple-changes/scripts/adapters/gitlab-remote-inventory.ts";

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
