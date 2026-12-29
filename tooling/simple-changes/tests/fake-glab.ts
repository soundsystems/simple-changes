import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { spawnSync } from "bun";
import type { GitLabResponse } from "../../../skills/simple-changes/scripts/adapters/gitlab-remote-inventory.ts";

/**
 * A fake GitLab for the fetcher: `serve` answers one `glab api --include`
 * endpoint from a state object, in-process for unit tests, and
 * `installFakeGlab` puts a `glab` on PATH that answers from a state file
 * for CLI tests. Nothing here contacts a network. Every call is logged.
 */
export interface FakeGitLabState {
  /** Per absent branch name, another answer than GitLab's 404. */
  absent?: Record<string, { body: unknown; status: number }>;
  branches: unknown[];
  /** Override GitLab's open counts. */
  counts?: { locked?: number; opened?: number };
  /** Rows removed from a page body, keyed `branches:1`; totals unchanged. */
  dropRows?: Record<string, number[]>;
  /** Every answered call exits with this status instead of glab's own. */
  exitCode?: number;
  /** Every call fails this way, before any answer. */
  fail?: { exitCode: number; stderr: string };
  /** Header overrides per page, keyed `branches:1`; null removes one. */
  headers?: Record<string, Record<string, string | string[] | null>>;
  /**
   * Another GitLab's listings, by host. A call reads the host glab would:
   * `--hostname`, else `GITLAB_HOST` or `GL_HOST`, else the host of the
   * current directory's `origin`, else gitlab.com.
   */
  hosts?: Record<string, { branches?: unknown[]; mergeRequests?: unknown[] }>;
  /** The state lock folder; a call made while it exists is logged. */
  lockPath?: string;
  mergeRequests: unknown[];
  /** Totals left out, by listing. */
  omitTotals?: Array<"branches" | "merge-requests" | "counts">;
  /** The project answer's body; defaults to `{ id: 7 }`. */
  project?: unknown;
  /** Replacement listings for the nth read (from 0), counted by project calls. */
  reads?: Array<{ branches?: unknown[]; mergeRequests?: unknown[] }>;
  /** Seconds each call sleeps first. */
  sleepSeconds?: number;
  /** Page bodies cut short, keyed `branches:1`. */
  truncate?: string[];
}

export const configDefaults = `if [ "$1 $2" = "config get" ]; then
  if [ "$FIXTURE_LOST" = "$3" ]; then exit 0; fi
  if [ -n "$FIXTURE_DRIFT" ] && [ "$3" = remote_alias ]; then
    if [ -e "$FIXTURE_DRIFT" ]; then echo different; else : > "$FIXTURE_DRIFT"; fi
    exit 0
  fi
  case "$3" in
    host) echo https://gitlab.com ;;
    api_protocol) echo https ;;
    api_host) if [ "$4" = "--host" ]; then echo "\${FIXTURE_HOST:-gitlab.com}"; fi ;;
    subfolder) if [ "$4" = "--host" ]; then printf '%s' "$FIXTURE_HOST_PATH"; else printf '%s' "$FIXTURE_API_PATH"; fi ;;
    gitlab_subfolder) printf '%s' "$FIXTURE_SUBFOLDER" ;;
    remote_alias|git_remote_url_var) ;;
    *) exit 99 ;;
  esac
  exit 0
fi`;

export const PROJECT_ID = 7;

const encoder = new TextEncoder();
const PAGE_PARAMETER = /[?&]page=([0-9]+)/u;
const PROJECT_PATH = /^projects\/[^/?]+$/u;
const SINGLE_BRANCH = /\/repository\/branches\/([^/]+)$/u;

const page = (endpoint: string): number =>
  Number(PAGE_PARAMETER.exec(endpoint)?.[1] ?? "1");

const headerMap = (
  headers: Record<string, string | string[]>
): Map<string, string[]> =>
  new Map(
    Object.entries(headers).map(([name, value]) => [
      name.toLowerCase(),
      Array.isArray(value) ? value : [value],
    ])
  );

const json = (status: number, body: unknown): GitLabResponse => ({
  body: encoder.encode(JSON.stringify(body)),
  headers: new Map([["content-type", ["application/json"]]]),
  status,
});

const listingPage = (
  state: FakeGitLabState,
  kind: "branches" | "merge-requests",
  rows: unknown[],
  number: number
): GitLabResponse => {
  const perPage = 100;
  const total = rows.length;
  const pages = Math.max(Math.ceil(total / perPage), 1);
  const key = `${kind}:${number}`;
  let body = rows.slice((number - 1) * perPage, number * perPage);
  const dropped = state.dropRows?.[key];
  if (dropped) {
    body = body.filter((_, index) => !dropped.includes(index));
  }
  const headers: Record<string, string | string[]> = {
    "content-type": "application/json",
    "x-next-page": number < pages ? String(number + 1) : "",
    "x-page": String(number),
    "x-per-page": String(perPage),
    "x-prev-page": number > 1 ? String(number - 1) : "",
  };
  if (!state.omitTotals?.includes(kind)) {
    headers["x-total"] = String(total);
    headers["x-total-pages"] = String(Math.ceil(total / perPage));
  }
  for (const [name, value] of Object.entries(state.headers?.[key] ?? {})) {
    if (value === null) {
      delete headers[name];
    } else {
      headers[name] = value;
    }
  }
  const text = JSON.stringify(body);
  return {
    body: encoder.encode(
      state.truncate?.includes(key) ? text.slice(0, text.length - 3) : text
    ),
    headers: headerMap(headers),
    status: 200,
  };
};

const countResponse = (
  state: FakeGitLabState,
  rows: unknown[],
  raw: "opened" | "locked"
): GitLabResponse => {
  const counted =
    state.counts?.[raw] ??
    rows.filter(
      (row) =>
        typeof row === "object" &&
        row !== null &&
        (row as { state?: unknown }).state === raw
    ).length;
  const headers: Record<string, string> = {
    "x-next-page": "",
    "x-page": "1",
    "x-per-page": "1",
    "x-prev-page": "",
  };
  if (!state.omitTotals?.includes("counts")) {
    headers["x-total"] = String(counted);
    headers["x-total-pages"] = String(counted);
  }
  return {
    body: encoder.encode("[]"),
    headers: headerMap(headers),
    status: 200,
  };
};

/** One answer, as GitLab would give it for `glab api --include ENDPOINT`. */
export const serve = (
  state: FakeGitLabState,
  endpoint: string,
  read = 0
): GitLabResponse => {
  const listing = state.reads?.[read] ?? {};
  const branches = listing.branches ?? state.branches;
  const requests = listing.mergeRequests ?? state.mergeRequests;
  const [path = ""] = endpoint.split("?");
  if (PROJECT_PATH.test(path)) {
    return json(200, state.project ?? { id: PROJECT_ID });
  }
  if (path.endsWith("/repository/branches")) {
    return listingPage(state, "branches", branches, page(endpoint));
  }
  const single = SINGLE_BRANCH.exec(path);
  if (single) {
    const name = decodeURIComponent(single[1] ?? "");
    const override = state.absent?.[name];
    if (override) {
      return json(override.status, override.body);
    }
    const found = branches.find(
      (row) => (row as { name?: unknown }).name === name
    );
    return found
      ? json(200, found)
      : json(404, { message: "404 Branch Not Found" });
  }
  if (path.endsWith("/merge_requests")) {
    if (endpoint.includes("state=opened")) {
      return countResponse(state, requests, "opened");
    }
    if (endpoint.includes("state=locked")) {
      return countResponse(state, requests, "locked");
    }
    return listingPage(state, "merge-requests", requests, page(endpoint));
  }
  return json(404, { message: "404 Not Found" });
};

/** `serve` as the fetcher's injected GET, counting reads by project calls. */
export const fakeGet = (
  state: FakeGitLabState,
  calls: string[] = []
): ((endpoint: string) => GitLabResponse) => {
  let reads = -1;
  return (endpoint) => {
    calls.push(endpoint);
    if (PROJECT_PATH.test(endpoint)) {
      reads += 1;
    }
    return serve(state, endpoint, Math.max(reads, 0));
  };
};

const serverSource = (stateFile: string) => `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { serve } from ${JSON.stringify(join(import.meta.dir, "fake-glab.ts"))};
const stateFile = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2);
const stored = JSON.parse(readFileSync(stateFile, "utf8"));
const endpoint = args.at(-1) ?? "";
const locked = stored.lockPath && existsSync(stored.lockPath);
// The host glab would read: the flag, then its environment, then the
// current checkout's origin, then gitlab.com.
const hostEnvironment = process.env.GITLAB_HOST || process.env.GL_HOST || "";
const flagAt = args.indexOf("--hostname");
const originHost = () => {
  const url = new TextDecoder()
    .decode(Bun.spawnSync(["git", "remote", "get-url", "origin"], { stderr: "ignore" }).stdout)
    .trim();
  const scp = /^[^@/\\s]+@([^:/\\s]+):/u.exec(url);
  if (scp) {
    return scp[1];
  }
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};
const host =
  (flagAt === -1 ? "" : args[flagAt + 1]) || hostEnvironment || originHost() || "gitlab.com";
const state = { ...stored, ...(stored.hosts?.[host] ?? {}) };
appendFileSync(
  stateFile + ".log",
  JSON.stringify({ args, cwd: process.cwd(), host, hostEnvironment, locked }) + "\\n"
);
if (state.sleepSeconds) {
  Bun.sleepSync(state.sleepSeconds * 1000);
}
if (state.fail) {
  process.stderr.write(state.fail.stderr + "\\n");
  process.exit(state.fail.exitCode);
}
const counter = stateFile + ".reads";
let read = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : -1;
if (/^projects\\/[^/?]+$/u.test(endpoint)) {
  read += 1;
  writeFileSync(counter, String(read));
}
const response = serve(state, endpoint, Math.max(read, 0));
const reasons = { 200: "OK", 401: "Unauthorized", 404: "Not Found", 500: "Internal Server Error" };
let head = "HTTP/2.0 " + response.status + " " + (reasons[response.status] ?? "Status") + "\\r\\n";
for (const [name, values] of response.headers) {
  for (const value of values) {
    head += name + ": " + value + "\\r\\n";
  }
}
process.stdout.write(head + "\\r\\n");
process.stdout.write(response.body);
process.exit(state.exitCode ?? (response.status >= 400 ? 1 : 0));
`;

export interface FakeGlabCall {
  args: string[];
  cwd: string;
  host: string;
  hostEnvironment: string;
  locked: boolean;
}

export interface FakeGlab {
  /** The folder to put first on PATH. */
  bin: string;
  /**
   * Every call: its arguments, its directory, the host it read, any
   * `GITLAB_HOST` or `GL_HOST` it saw, and whether the state lock existed.
   */
  calls: () => FakeGlabCall[];
  /** The executable. */
  glab: string;
  /** Replaces the state for the next calls and resets the read count. */
  update: (state: FakeGitLabState) => void;
}

/** A `glab` in `directory/bin` that answers from `state`. */
export const installFakeGlab = (
  directory: string,
  state: FakeGitLabState
): FakeGlab => {
  const bin = join(directory, "bin");
  mkdirSync(bin, { recursive: true });
  const stateFile = join(directory, "fake-gitlab.json");
  const server = join(directory, "fake-glab-server.ts");
  const glab = join(bin, process.platform === "win32" ? "glab.exe" : "glab");
  writeFileSync(server, serverSource(stateFile));
  if (process.platform === "win32") {
    const result = spawnSync(
      [process.execPath, "build", "--compile", server, "--outfile", glab],
      { stderr: "pipe" }
    );
    if (result.exitCode !== 0 || !existsSync(glab)) {
      throw new Error(new TextDecoder().decode(result.stderr));
    }
  } else {
    writeFileSync(
      glab,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(server)} "$@"\n`
    );
    chmodSync(glab, 0o755);
  }
  const update = (next: FakeGitLabState): void => {
    writeFileSync(stateFile, JSON.stringify(next));
    writeFileSync(`${stateFile}.reads`, "-1");
  };
  update(state);
  return {
    bin,
    calls: () =>
      existsSync(`${stateFile}.log`)
        ? readFileSync(`${stateFile}.log`, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as FakeGlabCall)
        : [],
    glab,
    update,
  };
};

/** A raw GitLab branch row. */
export const branchRow = (
  name: string,
  head: string,
  isProtected = false
): Record<string, unknown> => ({
  commit: { id: head },
  name,
  protected: isProtected,
});

/** A raw same-project GitLab merge request row. */
export const mergeRequestRow = (
  iid: number,
  sourceBranch: string,
  state: "opened" | "locked" | "merged" | "closed",
  sha: string | null,
  targetBranch = "main",
  sourceProjectId: number | null = PROJECT_ID
): Record<string, unknown> => ({
  iid,
  sha,
  source_branch: sourceBranch,
  source_project_id: sourceProjectId,
  state,
  target_branch: targetBranch,
  target_project_id: PROJECT_ID,
});
