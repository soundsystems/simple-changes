#!/usr/bin/env bun

/**
 * Reference GitLab fetcher for `simple-changes remote-inventory build`, and
 * the fetcher `loop finalize` and `loop reconcile-remote-branches --fetch`
 * run in-process. It pages through every project branch and every open,
 * merged, and closed merge request with read-only `glab api` GET calls and
 * writes the normalized pages the core builder reads. It is the only part of
 * the remote inventory that talks to GitLab; nothing in the core calls a
 * provider API.
 *
 * Nobody watches an automatic fetch, so completeness comes from GitLab's own
 * headers and counts rather than from page length: every page is checked
 * against its pagination headers, every listing against its advertised
 * totals, the open merge requests against an independent count, and every
 * raw row's identity fields against the project's own ID before anything
 * filters, counts, or normalizes it. A branch the listing does not show is
 * confirmed gone by a direct read. Each call has a time limit, the whole
 * fetch has a deadline, and nothing can wait for a person.
 */

import { spawnSync as spawnBounded } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { spawnSync, which } from "bun";
import { EXIT_CODES, SimpleChangesError } from "../lib/errors.ts";
import { repositoryDirectories } from "../lib/inventory.ts";
import { redactSecrets } from "../lib/redact.ts";
import {
  // Owner question A: one switch, in remote-inventory.ts.
  BRANCH_LISTING_REQUIRES_TOTAL,
  isGitLabHostname,
  type RemoteInventoryAbsenceCheck,
  type RemoteInventoryPages,
  type RemoteInventorySetAsideProposal,
} from "../lib/remote-inventory.ts";
import { GIT_ENVIRONMENT_REDIRECTS } from "../lib/replacement-lineage.ts";
import { validateSchema } from "../lib/schema.ts";

const PER_PAGE = 100;
const PAGE_LIMIT = 1000;
const STABLE_READ_ATTEMPTS = 4;
const decoder = new TextDecoder();

/** Each `glab api` call's time limit, as `REMOTE_GIT_TIMEOUT_MS` is Git's. */
export const GLAB_CALL_TIMEOUT_MS = 30_000;

/** The whole fetch's deadline, absence checks included. */
export const REMOTE_INVENTORY_FETCH_DEADLINE_MS = 180_000;

const USAGE = `Usage: bun gitlab-remote-inventory.ts --hostname HOST
  --project GROUP/PROJECT --target-branch BRANCH --output PAGES_FILE
  [--raw-dir DIR] [--opening-remote-inventory FILE]

Writes normalized remote-inventory pages for one complete GitLab snapshot.
--hostname and --project are the host and project path from the target remote
URL (gitlab.com included), never a local path or numeric ID: glab is never
left to choose a host from the current directory or its environment. The pages
record the host, and loop finalize uses them only when it is the host the
target remote's one URL names. --raw-dir
keeps every raw API body; each page's responseDigest is the SHA-256 of its
saved bytes. --opening-remote-inventory confirms, with a direct read, that
each opening branch missing from the listing is gone. Then run:
  simple-changes remote-inventory build --pages PAGES_FILE --output FILE
`;

export type RemoteInventoryFetchFailureKind =
  | "incomplete-listing"
  | "provider-unavailable";

/**
 * Why a fetch produced no pages. `provider-unavailable`: GitLab or `glab`
 * did not answer as required (missing, signed out, a status other than the
 * one required, a timeout, or the deadline). `incomplete-listing`: GitLab
 * answered, but the answer cannot be shown complete. The message is already
 * redacted.
 */
export class RemoteInventoryFetchError extends SimpleChangesError {
  readonly kind: RemoteInventoryFetchFailureKind;

  constructor(kind: RemoteInventoryFetchFailureKind, message: string) {
    super(redactSecrets(message), EXIT_CODES.inventory, {
      guard: "gitlab-inventory-failed",
    });
    this.name = "RemoteInventoryFetchError";
    this.kind = kind;
  }
}

/**
 * A check that a listing changing mid-read can fail. Such a read counts as
 * an attempt but never as one of the two matching reads.
 */
class UnsettledRead extends Error {}

const unavailable = (message: string): never => {
  throw new RemoteInventoryFetchError("provider-unavailable", message);
};

const incomplete = (message: string): never => {
  throw new RemoteInventoryFetchError("incomplete-listing", message);
};

const unsettled = (message: string): never => {
  throw new UnsettledRead(message);
};

export interface FetchOptions {
  /** Opening branch names to confirm gone when the listing lacks them. */
  confirmAbsent?: readonly string[];
  /** The glab executable; tests pass a fake one. Defaults to `glab`. */
  glab?: string;
  /** The target remote's GitLab host, gitlab.com included: every call names it. */
  hostname: string;
  limits?: { callTimeoutMs: number; deadlineMs: number };
  output: string;
  project: string;
  rawDirectory?: string;
  targetBranch: string;
  /** Where glab runs: the target's own checkout for a run's fetch. */
  workingDirectory?: string;
}

/** One HTTP response: its status, its headers by lowercase name, its body. */
export interface GitLabResponse {
  body: Uint8Array;
  headers: ReadonlyMap<string, readonly string[]>;
  status: number;
}

/** One GET. Tests inject this; the default runs `glab api --include`. */
export type GitLabGet = (endpoint: string) => GitLabResponse;

const STATUS_LINE = /^HTTP\/[0-9.]+ ([0-9]{3})(?: .*)?$/u;
const CARRIAGE_RETURN = /\r$/u;
const SIGN_IN_STATUS = /\b40[13]\b/u;
const DIGITS = /^[0-9]+$/u;
const HEADER_LINE = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*?)[ \t]*$/u;

/**
 * Parses `glab api --include` output: a status line, header lines, a blank
 * line (CRLF or LF), then the body bytes. Null when it is not one response.
 */
export const parseIncludedResponse = (
  output: Uint8Array
): GitLabResponse | null => {
  let end = -1;
  let bodyStart = -1;
  for (let index = 0; index < output.length; index += 1) {
    if (output[index] !== 10) {
      continue;
    }
    if (output[index + 1] === 10) {
      end = index;
      bodyStart = index + 2;
      break;
    }
    if (output[index + 1] === 13 && output[index + 2] === 10) {
      end = index;
      bodyStart = index + 3;
      break;
    }
  }
  if (end === -1) {
    return null;
  }
  const [statusLine = "", ...headerLines] = decoder
    .decode(output.subarray(0, end))
    .split("\n")
    .map((line) => line.replace(CARRIAGE_RETURN, ""));
  const status = STATUS_LINE.exec(statusLine);
  if (!status) {
    return null;
  }
  const headers = new Map<string, string[]>();
  for (const line of headerLines) {
    const header = HEADER_LINE.exec(line);
    if (!header) {
      return null;
    }
    const name = (header[1] ?? "").toLowerCase();
    headers.set(name, [...(headers.get(name) ?? []), header[2] ?? ""]);
  }
  return {
    body: output.subarray(bodyStart),
    headers,
    status: Number(status[1]),
  };
};

const excerpt = (bytes: Uint8Array): string => {
  const text = decoder.decode(bytes).trim();
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
};

const signInAdvice = (hostname: string): string =>
  `install or sign in to \`glab\` for ${hostname} yourself. Leave authentication to \`glab\`.`;

/** The fetch's limits, which tests may shorten through the environment. */
export const fetchLimits = (): {
  callTimeoutMs: number;
  deadlineMs: number;
} => {
  const testValue = (name: string): number | null => {
    const value = Number(process.env[name]);
    return process.env.NODE_ENV === "test" && Number.isSafeInteger(value)
      ? value
      : null;
  };
  return {
    callTimeoutMs:
      testValue("SIMPLE_CHANGES_TEST_GLAB_CALL_TIMEOUT_MS") ??
      GLAB_CALL_TIMEOUT_MS,
    deadlineMs:
      testValue("SIMPLE_CHANGES_TEST_REMOTE_INVENTORY_DEADLINE_MS") ??
      REMOTE_INVENTORY_FETCH_DEADLINE_MS,
  };
};

/**
 * The only provider call: `glab api --hostname HOST --include ENDPOINT`, a
 * GET, from a fixed argument array, with stdin closed and a time limit. The
 * host is always named, gitlab.com included, and the endpoint names the
 * project, so glab never picks either itself.
 */
export const glabArguments = (
  options: Pick<FetchOptions, "glab" | "hostname">,
  endpoint: string
): string[] => [
  options.glab ?? "glab",
  "api",
  "--hostname",
  options.hostname,
  "--include",
  endpoint,
];

/**
 * Variables glab or the Git it runs would read to choose a host, an API
 * host, a project, or the checkout whose remotes name them. No call needs
 * one, so none is passed on; the credentials glab reads stay the user's.
 */
export const GLAB_SELECTION_VARIABLES: readonly string[] = [
  "GITLAB_HOST",
  "GL_HOST",
  "GITLAB_URI",
  "GITLAB_API_HOST",
  "GITLAB_REPO",
  "REMOTE_ALIAS",
  "GIT_REMOTE_URL_VAR",
  ...GIT_ENVIRONMENT_REDIRECTS,
];

const SELECTORS = new Set([
  ...GLAB_SELECTION_VARIABLES,
  "GIT_REMOTE_ALIAS",
  "API_HOST",
  "API_PROTOCOL",
  "SUBFOLDER",
  "GLAB_REMOTE_ALIAS",
  "GLAB_GIT_REMOTE_URL_VAR",
  "GITLAB_REMOTE_ALIAS",
  "GITLAB_GIT_REMOTE_URL_VAR",
  "GITLAB_API_URL",
  "GLAB_HOST",
  "GLAB_REPO",
  "GLAB_API_HOST",
  "GLAB_API_PROTOCOL",
  "GITLAB_API_PROTOCOL",
  "GITLAB_SUBFOLDER",
  "GLAB_SUBFOLDER",
  "GITLAB_URL",
  "GLAB_ENABLE_CI_AUTOLOGIN",
  "CI_SERVER_HOST",
  "CI_SERVER_URL",
  "CI_API_V4_URL",
  "CI_PROJECT_PATH",
  "CI_PROJECT_ID",
]);

const GITHUB_SELECTORS = new Set([
  "GH_HOST",
  "GH_REPO",
  "GH_ENTERPRISE_HOST",
  ...GIT_ENVIRONMENT_REDIRECTS,
]);

export const hasProviderSelector = (
  env: NodeJS.ProcessEnv,
  cli: "gh" | "glab"
) =>
  Object.keys(env).some(
    (key) =>
      env[key] !== undefined &&
      ((cli === "gh" ? GITHUB_SELECTORS : SELECTORS).has(key.toUpperCase()) ||
        key.toUpperCase().startsWith("GIT_CONFIG"))
  );

// Early Bun 1.2 releases have no YAML reader. Recognize glab's block mappings and
// single-line scalars, with the same grammar on every runtime. Keep all
// values and diagnostics inside this check, including on malformed input.
const CONFIG_NEWLINE = /\r?\n/u;
const CONFIG_COMMENT = /^ *(?:#|$)/u;
const CONFIG_BREAK = /\p{Cc}|[^\S ]/u;
const CONFIG_ENTRY = /^( *)([a-z0-9][a-z0-9_.-]*):(?: (.*))?$/u;
const CONFIG_KEY = /^[a-z][a-z0-9_]*$/u;
const CONFIG_STRING = /^(?:"[^"\\]*"|'[^']*')$/u;
const CONFIG_PLAIN = /^(?:https?:\/\/)?[a-zA-Z0-9_./][a-zA-Z0-9_./@+= -]*$/u;

type ConfigScope = "root" | "hosts" | "selected" | "other" | "aliases";

interface ConfigEntry {
  indent: number;
  key: string;
  raw: string;
}

// A mapping value names the only scope permitted at the next indentation.
const configValue = (
  scope: ConfigScope,
  { key, raw }: ConfigEntry,
  host: string
): ConfigScope | boolean => {
  if (scope === "hosts") {
    if (!isGitLabHostname(key)) {
      return false;
    }
    if (raw) {
      return raw === "{}";
    }
    return key === host ? "selected" : "other";
  }
  if (scope !== "aliases" && !CONFIG_KEY.test(key)) {
    return false;
  }
  if (scope === "root" && (key === "hosts" || key === "aliases")) {
    return raw ? raw === "{}" : key;
  }
  return canonicalScalar(scope, key, raw, host);
};

// glab 1.102 and 1.120 write these preferences verbatim. None selects a destination.
// Scope each exception to a key. No general YAML tags, lists or mappings.
const timestamp =
  /^(?:!!str )?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/u;
const explicitTokenString = /^!!str [a-zA-Z0-9_.-]+$/u;
const nullUser = /^!!null [a-zA-Z0-9_.-]+$/u;
const registryList = /^[a-zA-Z0-9.-]+(?::443)?(?:,[a-zA-Z0-9.-]+(?::443)?)+$/u;
const defaultPreference = (scope: ConfigScope, key: string, raw: string) => {
  if (scope === "root") {
    return key === "last_update_check_timestamp" && timestamp.test(raw);
  }
  if (scope !== "selected" && scope !== "other") {
    return false;
  }
  return (
    (key === "custom_headers" && raw === "[]") ||
    (key === "user" && nullUser.test(raw)) ||
    (key === "token" && explicitTokenString.test(raw)) ||
    (key === "container_registry_domains" && registryList.test(raw))
  );
};
const canonicalScalar = (
  scope: ConfigScope,
  key: string,
  raw: string,
  host: string
) => {
  if (defaultPreference(scope, key, raw)) {
    return true;
  }
  // Only accept blank defaults whose effective values are also checked
  // twice. A blank api_host remains ambiguous and is refused.
  if (
    raw === "" &&
    ((key === "remote_alias" && scope === "root") ||
      (key === "subfolder" && scope === "selected"))
  ) {
    return true;
  }
  const quoted = CONFIG_STRING.test(raw);
  if (raw && !quoted && !CONFIG_PLAIN.test(raw)) {
    return false;
  }
  if (scope === "other" || scope === "aliases") {
    return true;
  }
  // A bare key has a null value, distinct from an explicit empty string.
  const value = quoted ? raw.slice(1, -1) : raw || null;
  switch (key) {
    case "host":
    case "gitlab_host":
      return value === host || value === `https://${host}`;
    case "api_protocol":
    case "gitlab_api_protocol":
      return value === "https";
    case "remote_alias":
    case "git_remote_alias":
    case "git_remote_url_var":
      return value === "";
    case "api_host":
    case "gitlab_api_host":
      return value === "" || value === host;
    case "subfolder":
    case "gitlab_subfolder":
      return value === "" || value === "/";
    default:
      // Never treat another known selector as an unrelated preference.
      return !SELECTORS.has(key.toUpperCase());
  }
};

const canonicalConfig = (content: string, host: string) => {
  const rows: ConfigEntry[] = [];
  const lines = content.split(CONFIG_NEWLINE, 8193);
  if (lines.length > 8192) {
    return false;
  }
  for (const line of lines) {
    if (line.length > 8192 || CONFIG_BREAK.test(line)) {
      return false;
    }
    if (CONFIG_COMMENT.test(line)) {
      continue;
    }
    const match = CONFIG_ENTRY.exec(line);
    if (!match?.[2]) {
      return false;
    }
    rows.push({
      indent: match[1]?.length ?? 0,
      key: match[2],
      raw: (match[3] ?? "").trim(),
    });
  }

  // Only root -> hosts -> host and root -> aliases can nest. Every
  // non-comment line must belong to exactly one mapping at its own indent.
  let cursor = 0;
  function mapping(scope: ConfigScope, indent: number): boolean {
    const keys = new Set<string>();
    while (rows[cursor]?.indent === indent) {
      const row = rows[cursor];
      if (!row || keys.has(row.key)) {
        return false;
      }
      cursor += 1;
      keys.add(row.key);
      const value = configValue(scope, row, host);
      if (value === false) {
        return false;
      }
      if (value !== true) {
        const next = rows[cursor];
        if (!next || next.indent <= indent || !mapping(value, next.indent)) {
          return false;
        }
      }
    }
    return true;
  }
  return mapping("root", 0) && cursor === rows.length;
};

const canonicalConfigFile = (directory: string, host: string): boolean => {
  if (!isAbsolute(directory)) {
    return false;
  }
  const file = join(directory, "config.yml");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) {
    return true;
  }
  if (!stat.isFile() || stat.size > 1024 * 1024) {
    return false;
  }
  const bytes = readFileSync(file);
  if (bytes.length !== stat.size) {
    return false;
  }
  const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return canonicalConfig(content, host);
};

// glab versions differ in whether they derive AppData from USERPROFILE
// or use the shell's directory. A legacy profile can win over either.
// Check every candidate before and after both effective configuration reads.
const windowsConfigDirectories = (env: NodeJS.ProcessEnv) => {
  const directories = new Set<string>();
  const profile = env.USERPROFILE;
  if (!(profile && isAbsolute(profile))) {
    return null;
  }
  directories.add(join(profile, ".config", "glab-cli"));
  directories.add(join(profile, "AppData", "Local", "glab-cli"));
  directories.add(join(profile, "AppData", "Roaming", "glab-cli"));
  for (const root of [env.LOCALAPPDATA, env.APPDATA, env.XDG_CONFIG_HOME]) {
    if (root) {
      directories.add(join(root, "glab-cli"));
    }
  }
  if (env.HOME) {
    directories.add(join(env.HOME, ".config", "glab-cli"));
  }
  return directories;
};

// An empty config-get answer has no terminator. Independently check the
// complete global and local files, including both Git directories for a
// linked checkout. Unknown locations or unreadable files hold the write.
const canonicalConfigFiles = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  host: string
) => {
  const directories = new Set<string>();
  if (env.GLAB_CONFIG_DIR) {
    directories.add(env.GLAB_CONFIG_DIR);
  } else if (process.platform === "win32") {
    const candidates = windowsConfigDirectories(env);
    if (!candidates) {
      return false;
    }
    for (const directory of candidates) {
      directories.add(directory);
    }
  } else {
    if (!(env.HOME && isAbsolute(env.HOME))) {
      return false;
    }
    directories.add(join(env.HOME, ".config", "glab-cli"));
    if (env.XDG_CONFIG_HOME) {
      directories.add(join(env.XDG_CONFIG_HOME, "glab-cli"));
    }
    if (process.platform === "darwin") {
      directories.add(
        join(env.HOME, "Library", "Application Support", "glab-cli")
      );
    }
  }
  const { gitDirectory, commonGitDirectory } = repositoryDirectories(cwd, cwd);
  directories.add(join(gitDirectory, "glab-cli"));
  directories.add(join(commonGitDirectory, "glab-cli"));
  return [...directories].every((dir) => canonicalConfigFile(dir, host));
};

// Spreading a Windows environment loses case-insensitive lookup. Reject
// duplicate spellings so file inspection and child processes cannot disagree.
const configEnvironment = (env: NodeJS.ProcessEnv) => {
  if (process.platform !== "win32") {
    return env;
  }
  const values: NodeJS.ProcessEnv = Object.create(null);
  for (const [name, value] of Object.entries(env)) {
    const key = name.toUpperCase();
    if (Object.hasOwn(values, key)) {
      return null;
    }
    values[key] = value;
  }
  return values;
};

export const gitLabExecutable = (cwd: string, env: NodeJS.ProcessEnv) => {
  const path = configEnvironment(env)?.PATH;
  return path ? which("glab", { cwd, PATH: path }) : null;
};

const gitLabConfigMatches = (
  glab: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  host: string
): boolean => {
  // Bound both inspections together. A cold macOS glab can spend more
  // than six seconds starting the 22 required configuration reads.
  const deadline = Date.now() + GLAB_CALL_TIMEOUT_MS;
  const read = (key: string, flags: string[]) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) {
      return null;
    }
    const result = spawnBounded(glab, ["config", "get", key, ...flags], {
      cwd,
      encoding: "utf8",
      env,
      maxBuffer: 4096,
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
    });
    return result.status === 0 && !result.error && !result.stderr
      ? result.stdout
      : null;
  };
  const answers = new Map<string, string>();
  const matches = (key: string, allowed: string[], ...flags: string[]) => {
    const answer = read(key, flags);
    if (answer === null || !allowed.includes(answer)) {
      return false;
    }
    const name = [key, ...flags].join(" ");
    const previous = answers.get(name);
    answers.set(name, answer);
    return previous === undefined || previous === answer;
  };
  const scoped = ["--host", host];
  const inspect = () =>
    matches("host", [`${host}\n`, `https://${host}\n`]) &&
    matches("remote_alias", [""]) &&
    matches("git_remote_url_var", [""]) &&
    matches("api_host", ["", `${host}\n`]) &&
    matches("api_host", [`${host}\n`], ...scoped) &&
    [[], scoped].every(
      (flags) =>
        matches("subfolder", ["", "/\n"], ...flags) &&
        matches("gitlab_subfolder", ["", "/\n"], ...flags) &&
        matches("api_protocol", ["https\n"], ...flags)
    );
  // Reject unsupported files before invoking glab and retain the independent
  // file check after both sets of effective configuration reads.
  return (
    canonicalConfigFiles(cwd, env, host) &&
    inspect() &&
    inspect() &&
    canonicalConfigFiles(cwd, env, host)
  );
};

export const verifiedGitLabExecutable = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  host: string,
  expected?: string
) => {
  try {
    const config = configEnvironment(env);
    if (!config) {
      return null;
    }
    const glab = gitLabExecutable(cwd, config);
    return glab &&
      (expected === undefined || expected === glab) &&
      !hasProviderSelector(env, "glab") &&
      gitLabConfigMatches(glab, cwd, config, host)
      ? glab
      : null;
  } catch {
    return null;
  }
};

const glabEnvironment = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !GLAB_SELECTION_VARIABLES.includes(entry[0])
    )
  );

const glabGet =
  (
    options: Pick<FetchOptions, "glab" | "hostname" | "workingDirectory"> & {
      environment?: NodeJS.ProcessEnv;
    },
    deadline: number,
    callTimeoutMs: number
  ): GitLabGet =>
  (endpoint) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      unavailable(
        `the GitLab fetch did not finish within its ${Math.round(REMOTE_INVENTORY_FETCH_DEADLINE_MS / 1000)}-second deadline`
      );
    }
    let result: ReturnType<typeof spawnSync>;
    try {
      result = spawnSync(glabArguments(options, endpoint), {
        ...(options.workingDirectory ? { cwd: options.workingDirectory } : {}),
        env: options.environment ?? glabEnvironment(),
        stderr: "pipe",
        stdin: "ignore",
        stdout: "pipe",
        timeout: Math.min(callTimeoutMs, remaining),
      });
    } catch (error) {
      return unavailable(
        `glab could not run (${error instanceof Error ? error.message : String(error)}); ${signInAdvice(options.hostname)}`
      );
    }
    if (result.exitedDueToTimeout) {
      return unavailable(
        `glab api ${endpoint} did not answer within ${Math.round(Math.min(callTimeoutMs, remaining) / 1000)} seconds`
      );
    }
    const parsed = parseIncludedResponse(result.stdout ?? new Uint8Array());
    if (result.exitCode === 0 && !parsed) {
      return unsettled(
        `glab api ${endpoint} printed no complete HTTP response`
      );
    }
    if (parsed && exitAgrees(result.exitCode, parsed.status)) {
      return parsed;
    }
    return unavailable(glabFailure(options, endpoint, result, parsed));
  };

// Why a glab call is refused, with sign-in advice when glab asks for it.
const glabFailure = (
  options: Pick<FetchOptions, "hostname">,
  endpoint: string,
  result: ReturnType<typeof spawnSync>,
  parsed: GitLabResponse | null
): string => {
  const stderr = decoder.decode(result.stderr ?? new Uint8Array()).trim();
  return `glab api ${endpoint} failed: ${stderr || `exit ${result.exitCode}`}${parsed ? ` (GitLab answered ${parsed.status}, and glab exited ${result.exitCode})` : ""}${SIGN_IN_STATUS.test(stderr) ? `; ${signInAdvice(options.hostname)}` : ""}`;
};

// glab exits 0 for a success and 1 for a 4xx or 5xx answer. Only a 404
// passes at exit 1, because only an absence check accepts one; any other
// failure, or an exit that disagrees with the status, refuses.
const exitAgrees = (exitCode: number | null, status: number): boolean =>
  (exitCode === 0 && status < 400) || (exitCode === 1 && status === 404);

const requireStatus = (
  response: GitLabResponse,
  endpoint: string,
  status: number
): void => {
  if (response.status !== status) {
    unavailable(
      `GitLab answered ${response.status} for ${endpoint}, not ${status}${response.body.length > 0 ? `: ${excerpt(response.body)}` : ""}`
    );
  }
};

const parseJson = (body: Uint8Array, what: string): unknown => {
  try {
    return JSON.parse(decoder.decode(body)) as unknown;
  } catch {
    return unsettled(`GitLab returned ${what} that is not complete JSON`);
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPositiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const HEAD_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** `GET projects/<project>`: the project's own ID, P. */
const readProjectId = (get: GitLabGet, project: string): number => {
  const endpoint = `projects/${project}`;
  const response = get(endpoint);
  requireStatus(response, endpoint, 200);
  const value = parseJson(response.body, "a project");
  if (!(isRecord(value) && isPositiveId(value.id))) {
    incomplete(
      "GitLab returned the project without a positive integer `id`, so no merge request can be shown to come from this project"
    );
  }
  return (value as { id: number }).id;
};

interface CheckedBranch {
  headRevision: string;
  name: string;
  protected: boolean;
}

/** A raw branch row, field by field, before anything reads it. */
export const checkBranchRow = (row: unknown, page: number): CheckedBranch => {
  const name =
    isRecord(row) && typeof row.name === "string" && row.name.length > 0
      ? row.name
      : null;
  const where = `on branch page ${page}`;
  if (!(isRecord(row) && name)) {
    return incomplete(
      `GitLab returned a branch ${where} without a non-empty \`name\`, so it cannot be accounted`
    );
  }
  const commit = isRecord(row.commit) ? row.commit.id : undefined;
  if (typeof commit !== "string" || !HEAD_PATTERN.test(commit)) {
    return incomplete(
      `GitLab returned branch ${name} ${where} without a full \`commit.id\`, so its head cannot be proven`
    );
  }
  if (typeof row.protected !== "boolean") {
    return incomplete(
      `GitLab returned branch ${name} ${where} without a boolean \`protected\`, so its protection cannot be preserved`
    );
  }
  return { headRevision: commit, name, protected: row.protected };
};

const PROPOSAL_STATES = {
  closed: "closed",
  // A locked merge request is mid-merge: count it as open, which preserves
  // its branch, until a later inventory sees it merged.
  locked: "open",
  merged: "merged",
  opened: "open",
} as const;

type RawState = keyof typeof PROPOSAL_STATES;

export type ClassifiedMergeRequest =
  | {
      class: "same-project";
      headRevision: string | null;
      objectId: string;
      rawState: RawState;
      sourceBranch: string;
      state: "open" | "merged" | "closed";
      targetBranch: string | null;
    }
  | {
      class: "fork" | "source-project-deleted";
      objectId: string;
      rawState: RawState;
      state: "open" | "merged" | "closed";
      targetBranch: string | null;
    };

/**
 * A raw merge request row, forks included, checked in the order its fields
 * decide anything: `iid`, `state`, `target_project_id` (exactly P),
 * `source_project_id` (a positive integer, or `null` for a deleted source
 * project), then `target_branch` on open rows and `source_branch` and `sha`
 * on same-project rows. A missing key differs from `null`. A row that fails
 * refuses the whole fetch at once.
 */
export const classifyMergeRequestRow = (
  row: unknown,
  projectId: number,
  page: number
): ClassifiedMergeRequest => {
  const record = isRecord(row) ? row : {};
  const where = `on merge request page ${page}`;
  if (!isPositiveId(record.iid)) {
    return incomplete(
      `GitLab returned a merge request ${where} without a positive integer \`iid\`, so it cannot be told apart from another`
    );
  }
  const name = `merge request !${record.iid}`;
  const refuse = (field: string, why: string): never =>
    incomplete(`GitLab returned ${name} ${where} without ${field}, so ${why}`);
  const rawState = record.state;
  if (
    typeof rawState !== "string" ||
    !Object.hasOwn(PROPOSAL_STATES, rawState)
  ) {
    return refuse(
      "a known `state`",
      "finalize cannot tell whether it is open, and an open merge request keeps the branches it names"
    );
  }
  if (record.target_project_id !== projectId) {
    return refuse(
      `\`target_project_id\` ${projectId}`,
      "finalize cannot tell that it goes into this project, so its target may not be one of this project's branches"
    );
  }
  const source = record.source_project_id;
  if (!(source === null || isPositiveId(source))) {
    return refuse(
      "`source_project_id`",
      "finalize cannot tell whether it comes from this project, and that decides whether a branch here is still needed"
    );
  }
  const state = PROPOSAL_STATES[rawState as RawState];
  const targetBranch =
    typeof record.target_branch === "string" && record.target_branch.length > 0
      ? record.target_branch
      : null;
  if (state === "open" && targetBranch === null) {
    return refuse(
      "a non-empty `target_branch`",
      "the branch it needs cannot be kept"
    );
  }
  const base = {
    objectId: String(record.iid),
    rawState: rawState as RawState,
    state,
    targetBranch,
  };
  if (source !== projectId) {
    return {
      ...base,
      class: source === null ? "source-project-deleted" : "fork",
    };
  }
  if (
    typeof record.source_branch !== "string" ||
    record.source_branch.length === 0
  ) {
    return refuse(
      "a non-empty `source_branch`",
      "the branch it comes from cannot be accounted"
    );
  }
  const { sha } = record;
  if (!(sha === null || (typeof sha === "string" && HEAD_PATTERN.test(sha)))) {
    return refuse(
      "a full `sha` or `null`",
      "its head can neither prove nor rule out a merge"
    );
  }
  return {
    ...base,
    class: "same-project",
    headRevision: sha,
    sourceBranch: record.source_branch,
  };
};

interface RawPage<T> {
  body: Uint8Array;
  page: number;
  rawItemCount: number;
  responseDigest: string;
  rows: T[];
}

interface ListingRead<T> {
  advertisedTotal: number | null;
  pages: RawPage<T>[];
}

/** One header that must appear exactly once; empty counts as present. */
const singleHeader = (
  response: GitLabResponse,
  name: string,
  where: string,
  required: boolean
): string | undefined => {
  const values = response.headers.get(name);
  if (values && values.length > 1) {
    return unsettled(`GitLab repeated the ${name} header on ${where}`);
  }
  if (required && !values) {
    return unsettled(`GitLab left the ${name} header out of ${where}`);
  }
  return values?.[0];
};

const totalsOf = (
  response: GitLabResponse,
  where: string
): { pages: number; total: number } | null => {
  const total = singleHeader(response, "x-total", where, false);
  const pages = singleHeader(response, "x-total-pages", where, false);
  if (total === undefined && pages === undefined) {
    return null;
  }
  if (!(total && pages && DIGITS.test(total) && DIGITS.test(pages))) {
    return unsettled(
      `GitLab sent unreadable or partial totals (x-total ${total}, x-total-pages ${pages}) on ${where}`
    );
  }
  return { pages: Number(pages), total: Number(total) };
};

/** The page checks: headers, row counts, and where the listing ends. */
const checkPage = (
  response: GitLabResponse,
  page: number,
  rowCount: number,
  where: string
): { last: boolean; totals: { pages: number; total: number } | null } => {
  const header = (name: string) =>
    singleHeader(response, name, where, true) as string;
  if (header("x-page") !== String(page)) {
    unsettled(`GitLab's x-page header on ${where} is not ${page}`);
  }
  if (header("x-per-page") !== String(PER_PAGE)) {
    unsettled(`GitLab's x-per-page header on ${where} is not ${PER_PAGE}`);
  }
  if (header("x-prev-page") !== (page === 1 ? "" : String(page - 1))) {
    unsettled(`GitLab's x-prev-page header on ${where} does not lead back`);
  }
  const next = header("x-next-page");
  if (!(next === "" || next === String(page + 1))) {
    unsettled(`GitLab's x-next-page header on ${where} skips a page`);
  }
  const last = next === "";
  if (rowCount > PER_PAGE || (!last && rowCount !== PER_PAGE)) {
    unsettled(
      `${where} has ${rowCount} rows, but a page with a next page has exactly ${PER_PAGE}`
    );
  }
  if (last && page > 1 && rowCount === 0) {
    unsettled(`${where} is empty, so the listing shrank while it was read`);
  }
  return { last, totals: totalsOf(response, where) };
};

/** The listing checks: totals on every page or none, and they add up. */
const checkTotals = (
  kind: string,
  pages: ReadonlyArray<{ rawItemCount: number }>,
  totals: ReadonlyArray<{ pages: number; total: number } | null>
): number | null => {
  const [first] = totals;
  if (
    totals.some(
      (each) =>
        (each === null) !== (first === null) ||
        (each &&
          first &&
          (each.total !== first.total || each.pages !== first.pages))
    )
  ) {
    unsettled(`GitLab's ${kind} totals differ between pages of one read`);
  }
  if (!first) {
    return null;
  }
  const lastPage = pages.length;
  const rows = pages.reduce((sum, page) => sum + page.rawItemCount, 0);
  const expectedPages = Math.ceil(first.total / PER_PAGE);
  if (
    !(
      first.pages === expectedPages ||
      (first.total === 0 && first.pages <= 1)
    ) ||
    lastPage !== Math.max(first.pages, 1) ||
    rows !== first.total
  ) {
    unsettled(
      `GitLab advertised ${first.total} ${kind} on ${first.pages} page(s), but the listing returned ${rows} on ${lastPage}`
    );
  }
  return first.total;
};

const readListing = <T>(
  get: GitLabGet,
  kind: "branches" | "merge requests",
  endpoint: (page: number) => string,
  check: (row: unknown, page: number) => T
): ListingRead<T> => {
  const pages: RawPage<T>[] = [];
  const totals: Array<{ pages: number; total: number } | null> = [];
  for (let page = 1; page <= PAGE_LIMIT; page += 1) {
    const where = `${kind} page ${page}`;
    const path = endpoint(page);
    const response = get(path);
    requireStatus(response, path, 200);
    const rows = parseJson(response.body, `a ${where}`);
    if (!Array.isArray(rows)) {
      unsettled(`GitLab returned a non-list ${where}`);
    }
    // Every raw row is checked before anything counts or filters it.
    const checked = (rows as unknown[]).map((row) => check(row, page));
    const result = checkPage(response, page, checked.length, where);
    totals.push(result.totals);
    pages.push({
      body: response.body,
      page,
      rawItemCount: checked.length,
      responseDigest: createHash("sha256").update(response.body).digest("hex"),
      rows: checked,
    });
    if (result.last) {
      return { advertisedTotal: checkTotals(kind, pages, totals), pages };
    }
  }
  return unsettled(
    `GitLab ${kind} pagination did not end within ${PAGE_LIMIT} pages`
  );
};

/**
 * GitLab's own count of open merge requests: `opened` plus `locked`. Each
 * count call needs `X-Total`. Without GitLab's source to show that `opened`
 * already includes `locked`, both are asked; a double count can only refuse.
 */
const openCount = (get: GitLabGet, project: string): number =>
  (["opened", "locked"] as const).reduce((sum, state) => {
    const endpoint = `projects/${project}/merge_requests?state=${state}&scope=all&per_page=1&page=1`;
    const response = get(endpoint);
    requireStatus(response, endpoint, 200);
    const total = singleHeaderOrIncomplete(response, endpoint);
    return sum + total;
  }, 0);

const singleHeaderOrIncomplete = (
  response: GitLabResponse,
  endpoint: string
): number => {
  const values = response.headers.get("x-total");
  if (!(values && values.length === 1 && DIGITS.test(values[0] ?? ""))) {
    return incomplete(
      `GitLab did not report one x-total for ${endpoint}; it leaves totals out over 10,000 items, so the open merge requests cannot be counted`
    );
  }
  return Number(values[0]);
};

interface Snapshot {
  branches: ListingRead<CheckedBranch>;
  normalized: Pick<
    RemoteInventoryPages,
    "branchPages" | "listing" | "proposalPages"
  >;
  requests: ListingRead<ClassifiedMergeRequest>;
}

const normalizeRequests = (pages: RawPage<ClassifiedMergeRequest>[]) =>
  pages.map((page) => ({
    cursorIn: page.page === 1 ? null : String(page.page),
    cursorOut: null as string | null,
    // Every open merge request on the raw page, forks included: the
    // project listing returns merge requests into this project, so each
    // target names one of this project's branches.
    openProposalTargets: page.rows
      .filter((row) => row.state === "open")
      .map((row) => ({
        objectId: row.objectId,
        targetBranch: row.targetBranch as string,
      })),
    proposals: page.rows.flatMap((row) =>
      row.class === "same-project"
        ? [
            {
              headRevision: row.headRevision,
              objectId: row.objectId,
              sourceBranch: row.sourceBranch,
              state: row.state,
            },
          ]
        : []
    ),
    rawItemCount: page.rawItemCount,
    responseDigest: page.responseDigest,
    // Rows left out of `proposals`, each named with why.
    setAside: page.rows.flatMap((row): RemoteInventorySetAsideProposal[] =>
      row.class === "same-project"
        ? []
        : [{ objectId: row.objectId, reason: row.class, state: row.state }]
    ),
  }));

const withCursors = <
  T extends { cursorIn: string | null; cursorOut: string | null },
>(
  pages: T[]
): T[] =>
  pages.map((page, index) => ({
    ...page,
    cursorOut: index === pages.length - 1 ? null : String(index + 2),
  }));

const readSnapshot = (get: GitLabGet, project: string): Snapshot => {
  const projectId = readProjectId(get, project);
  const branches = readListing(
    get,
    "branches",
    (page) =>
      `projects/${project}/repository/branches?per_page=${PER_PAGE}&page=${page}`,
    checkBranchRow
  );
  if (branches.advertisedTotal === null && BRANCH_LISTING_REQUIRES_TOTAL) {
    incomplete(
      "GitLab does not report a total for listings over 10,000 items, so the branch listing cannot be checked for completeness"
    );
  }
  // Oldest first, so a merge request opened mid-listing lands on a later page
  // instead of shifting the pages already read.
  const requests = readListing(
    get,
    "merge requests",
    (page) =>
      `projects/${project}/merge_requests?state=all&scope=all&order_by=created_at&sort=asc&per_page=${PER_PAGE}&page=${page}`,
    (row, page) => classifyMergeRequestRow(row, projectId, page)
  );
  const counted = openCount(get, project);
  const open = requests.pages.reduce(
    (sum, page) =>
      sum +
      page.rows.filter(
        (row) => row.rawState === "opened" || row.rawState === "locked"
      ).length,
    0
  );
  if (counted !== open) {
    unsettled(
      `GitLab counts ${counted} open merge request(s), but the listing returned ${open}`
    );
  }
  return {
    branches,
    normalized: {
      branchPages: withCursors(
        branches.pages.map((page) => ({
          branches: page.rows,
          cursorIn: page.page === 1 ? null : String(page.page),
          cursorOut: null as string | null,
          rawItemCount: page.rawItemCount,
          responseDigest: page.responseDigest,
        }))
      ),
      listing: {
        branches: { advertisedTotal: branches.advertisedTotal as number },
        perPage: PER_PAGE,
        projectId,
        proposals: {
          advertisedTotal: requests.advertisedTotal,
          openCount: open,
        },
      },
      proposalPages: withCursors(normalizeRequests(requests.pages)),
    },
    requests,
  };
};

/** Normalized content only: raw bytes also change when a comment lands. */
const snapshotContent = (snapshot: Snapshot): string =>
  JSON.stringify({
    branches: snapshot.normalized.branchPages.map((page) => page.branches),
    projectId: snapshot.normalized.listing?.projectId,
    proposals: snapshot.normalized.proposalPages.map((page) => page.proposals),
    setAside: snapshot.normalized.proposalPages.map((page) => page.setAside),
    targets: snapshot.normalized.proposalPages.map(
      (page) => page.openProposalTargets
    ),
  });

/**
 * Offset pagination can skip or repeat an item when the listing changes
 * mid-read, so the fetcher reads until two consecutive reads pass every
 * check and normalize identically, and refuses after four. A read that
 * fails a page or listing check counts as an attempt, never as a match.
 * Transport, status, and raw-row failures refuse at once.
 */
const stableSnapshot = (get: GitLabGet, project: string): Snapshot => {
  let previous: Snapshot | null = null;
  let lastFailure: string | null = null;
  for (let attempt = 1; attempt <= STABLE_READ_ATTEMPTS; attempt += 1) {
    let current: Snapshot;
    try {
      current = readSnapshot(get, project);
    } catch (error) {
      if (!(error instanceof UnsettledRead)) {
        throw error;
      }
      lastFailure = error.message;
      previous = null;
      continue;
    }
    if (previous && snapshotContent(current) === snapshotContent(previous)) {
      return current;
    }
    lastFailure = null;
    previous = current;
  }
  return incomplete(
    lastFailure
      ? `${lastFailure}, on the last of ${STABLE_READ_ATTEMPTS} reads; fetch again once GitLab's listing settles`
      : `the GitLab branch or merge request listing changed between every one of ${STABLE_READ_ATTEMPTS} reads; wait for it to settle and fetch again.`
  );
};

/**
 * A branch name in one path segment: Git's own name rules first, then
 * `encodeURIComponent` with every `.` as `%2E`, so no segment is `.` or `..`.
 */
export const encodeBranchSegment = (name: string): string => {
  const valid = spawnSync(["git", "check-ref-format", `refs/heads/${name}`], {
    stderr: "ignore",
    stdin: "ignore",
    stdout: "ignore",
  });
  if (valid.exitCode !== 0) {
    return incomplete(
      `GitLab named branch ${JSON.stringify(name)}, which Git rejects as a branch name, so it is not read`
    );
  }
  return encodeURIComponent(name).replaceAll(".", "%2E");
};

const BRANCH_NOT_FOUND = "404 Branch Not Found";

const confirmAbsent = (
  get: GitLabGet,
  project: string,
  name: string
): RemoteInventoryAbsenceCheck => {
  const endpoint = `projects/${project}/repository/branches/${encodeBranchSegment(name)}`;
  const response = get(endpoint);
  if (response.status === 200) {
    return incomplete(
      `the listing skipped branch ${name}, or it was just created; fetch again`
    );
  }
  let message: unknown;
  try {
    const value = JSON.parse(decoder.decode(response.body)) as unknown;
    message = isRecord(value) ? value.message : undefined;
  } catch {
    message = undefined;
  }
  if (!(response.status === 404 && message === BRANCH_NOT_FOUND)) {
    return incomplete(
      `GitLab answered ${response.status}${typeof message === "string" ? ` (${message})` : ""} when asked for branch ${name}, not ${BRANCH_NOT_FOUND}, so its absence is not confirmed`
    );
  }
  return {
    name,
    observedAt: new Date().toISOString(),
    responseDigest: createHash("sha256").update(response.body).digest("hex"),
    status: 404,
  };
};

/**
 * The names to confirm gone with a direct read: same-project open merge
 * request sources and open merge request targets the listing lacks, and the
 * requested opening branches it lacks.
 */
const absenceNames = (
  snapshot: Snapshot,
  requested: readonly string[]
): string[] => {
  const listed = new Set(
    snapshot.branches.pages.flatMap((page) => page.rows.map((row) => row.name))
  );
  const names = new Set<string>();
  for (const row of snapshot.requests.pages.flatMap((page) => page.rows)) {
    if (row.state !== "open") {
      continue;
    }
    if (row.class === "same-project") {
      names.add(row.sourceBranch);
    }
    names.add(row.targetBranch as string);
  }
  for (const name of requested) {
    names.add(name);
  }
  return [...names]
    .filter((name) => !listed.has(name))
    .sort((left, right) => (left < right ? -1 : Number(left > right)));
};

export const fetchGitLabRemoteInventory = (
  options: FetchOptions,
  injected?: GitLabGet
): RemoteInventoryPages => {
  if (!isGitLabHostname(options.hostname)) {
    unavailable(
      `${JSON.stringify(options.hostname)} is not a GitLab host name, so no GitLab call was made`
    );
  }
  const limits = options.limits ?? fetchLimits();
  const get =
    injected ??
    glabGet(options, Date.now() + limits.deadlineMs, limits.callTimeoutMs);
  const project = encodeURIComponent(options.project);
  const snapshot = stableSnapshot(get, project);
  const absenceChecks = absenceNames(snapshot, options.confirmAbsent ?? []).map(
    (name) => confirmAbsent(get, project, name)
  );
  if (options.rawDirectory) {
    mkdirSync(options.rawDirectory, { recursive: true });
    for (const [kind, pages] of [
      ["branches", snapshot.branches.pages],
      ["merge-requests", snapshot.requests.pages],
    ] as const) {
      for (const page of pages) {
        writeFileSync(
          join(options.rawDirectory, `${kind}-${page.page}.json`),
          page.body
        );
      }
    }
  }
  const pages: RemoteInventoryPages = {
    ...(absenceChecks.length > 0 ? { absenceChecks } : {}),
    ...snapshot.normalized,
    ...(options.rawDirectory
      ? {
          evidence: [
            `Raw GitLab pages are saved in ${options.rawDirectory}; each page's responseDigest is the SHA-256 of its saved bytes.`,
          ],
        }
      : {}),
    hostname: options.hostname,
    observedAt: new Date().toISOString(),
    project: options.project,
    provider: "gitlab",
    schemaVersion: 1,
    targetBranch: options.targetBranch,
  };
  return validateSchema<RemoteInventoryPages>("remote-inventory-pages", pages);
};

export interface GitLabProtectedTargetRequest {
  base: string;
  branch: string;
  environment?: NodeJS.ProcessEnv;
  glab?: string;
  head: string;
  hostname: string;
  iid: number;
  project: string;
  projectId?: number;
  workingDirectory: string;
}

const PROTECTED_TARGET_TIMEOUT_MS = 10_000;

const verifiedGitLabGet = (
  request: GitLabProtectedTargetRequest,
  injected: GitLabGet | undefined,
  now: () => number
) => {
  const environment = request.environment ?? { ...process.env };
  const glab = injected
    ? null
    : verifiedGitLabExecutable(
        request.workingDirectory,
        environment,
        request.hostname,
        request.glab
      );
  // Configuration is bounded separately. Start the strict evidence window
  // only once both destination checks have succeeded.
  const started = now();
  const deadline = started + PROTECTED_TARGET_TIMEOUT_MS;
  const get =
    injected ??
    (glab
      ? glabGet(
          { ...request, environment, glab },
          deadline,
          PROTECTED_TARGET_TIMEOUT_MS
        )
      : null);
  return { deadline, get, started };
};

const protectedTargetRow = (get: GitLabGet, endpoint: string) => {
  const response = get(endpoint);
  requireStatus(response, endpoint, 200);
  if (response.body.byteLength > 1_048_576) {
    return null;
  }
  const body = parseJson(response.body, "protected target evidence");
  return isRecord(body) ? body : null;
};

export interface GitLabSourceRetentionRequest
  extends GitLabProtectedTargetRequest {
  sourceBranch: string;
}

export type GitLabSourceRetentionObservation =
  | "retention-observed"
  | "deletion-configured"
  | "unverified";

/** A bounded authenticated observation, not atomic authority to merge. */
export const observeGitLabSourceRetention = (
  request: GitLabSourceRetentionRequest,
  injected?: GitLabGet,
  now: () => number = Date.now,
  phase: "before-merge" | "after-merge" = "before-merge"
): GitLabSourceRetentionObservation => {
  if (
    request.hostname !== "gitlab.com" ||
    !isPositiveId(request.iid) ||
    !HEAD_PATTERN.test(request.head) ||
    !HEAD_PATTERN.test(request.base) ||
    request.base === request.head ||
    request.sourceBranch === request.branch ||
    !request.sourceBranch ||
    !request.branch
  ) {
    return "unverified";
  }
  try {
    const { get, started, deadline } = verifiedGitLabGet(
      request,
      injected,
      now
    );
    if (!get) {
      return "unverified";
    }
    const viewer = protectedTargetRow(get, "user");
    if (!(viewer && isPositiveId(viewer.id))) {
      return "unverified";
    }
    const project = protectedTargetRow(
      get,
      `projects/${encodeURIComponent(request.project)}`
    );
    if (
      !(project && isPositiveId(project.id)) ||
      project.path_with_namespace !== request.project
    ) {
      return "unverified";
    }
    const projectId = project.id;
    const endpoint = `projects/${projectId}/merge_requests/${request.iid}`;
    let observedPreference: false | null | undefined;
    const readProposal = () => {
      const row = protectedTargetRow(get, endpoint);
      if (
        !(
          row &&
          matchesExactTargetProposal(
            row,
            request,
            projectId,
            phase === "after-merge" ? "merged" : "opened"
          )
        ) ||
        row.source_branch !== request.sourceBranch ||
        row.draft !== false
      ) {
        return "unverified";
      }
      if (phase === "after-merge") {
        return "retention-observed";
      }
      if (
        row.force_remove_source_branch === true ||
        row.should_remove_source_branch === true
      ) {
        return "deletion-configured";
      }
      // Open GitLab proposals can leave the merge-time preference null.
      // Explicit no-delete on the proposal is still required, and the
      // after-merge path separately proves the exact source ref survived.
      const preference = row.should_remove_source_branch;
      if (
        row.force_remove_source_branch !== false ||
        (preference !== false && preference !== null) ||
        (observedPreference !== undefined && preference !== observedPreference)
      ) {
        return "unverified";
      }
      observedPreference = preference;
      return "retention-observed";
    };
    const first = readProposal();
    if (first !== "retention-observed") {
      return first;
    }
    const matchesBranch = (name: string, head: string) => {
      const encoded = encodeURIComponent(name).replaceAll(".", "%2E");
      const row = protectedTargetRow(
        get,
        `projects/${project.id}/repository/branches/${encoded}`
      );
      return (
        row?.name === name && isRecord(row.commit) && row.commit.id === head
      );
    };
    if (
      !(
        matchesBranch(request.sourceBranch, request.head) &&
        (phase === "after-merge" || matchesBranch(request.branch, request.base))
      )
    ) {
      return "unverified";
    }
    const second = readProposal();
    const ended = now();
    return ended >= started && ended < deadline ? second : "unverified";
  } catch {
    return "unverified";
  }
};

const matchesExactTargetProposal = (
  row: Record<string, unknown> | null,
  request: GitLabProtectedTargetRequest,
  projectId: number,
  state: "opened" | "merged" = "opened"
): boolean => {
  if (!(row && isRecord(row.diff_refs))) {
    return false;
  }
  const refs = row.diff_refs;
  return (
    row.iid === request.iid &&
    row.state === state &&
    row.source_project_id === projectId &&
    row.target_project_id === projectId &&
    row.target_branch === request.branch &&
    row.sha === request.head &&
    refs.head_sha === request.head &&
    refs.base_sha === request.base &&
    refs.start_sha === request.base
  );
};

/** Only GitLab.com and same-project proposals are supported. Production uses
 * the fixed authenticated GET transport; tests may inject response rows. */
export const observeGitLabProtectedTarget = (
  request: GitLabProtectedTargetRequest,
  injected?: GitLabGet,
  now: () => number = Date.now
): string | null => {
  if (
    request.hostname !== "gitlab.com" ||
    !isPositiveId(request.iid) ||
    !HEAD_PATTERN.test(request.head) ||
    !HEAD_PATTERN.test(request.base) ||
    request.base === request.head
  ) {
    return null;
  }
  try {
    const { get, started, deadline } = verifiedGitLabGet(
      request,
      injected,
      now
    );
    if (!get) {
      return null;
    }
    const viewer = protectedTargetRow(get, "user");
    if (!(viewer && isPositiveId(viewer.id))) {
      return null;
    }
    const project = protectedTargetRow(
      get,
      `projects/${encodeURIComponent(request.project)}`
    );
    if (
      !(project && isPositiveId(project.id)) ||
      (request.projectId !== undefined && request.projectId !== project.id) ||
      project.path_with_namespace !== request.project
    ) {
      return null;
    }
    const endpoint = `projects/${project.id}/merge_requests/${request.iid}`;
    if (
      !matchesExactTargetProposal(
        protectedTargetRow(get, endpoint),
        request,
        project.id
      )
    ) {
      return null;
    }
    const row = protectedTargetRow(
      get,
      `projects/${project.id}/repository/branches/${encodeURIComponent(request.branch)}`
    );
    if (
      !row ||
      row.name !== request.branch ||
      row.protected !== true ||
      !isRecord(row.commit) ||
      row.commit.id !== request.base
    ) {
      return null;
    }
    if (
      !matchesExactTargetProposal(
        protectedTargetRow(get, endpoint),
        request,
        project.id
      )
    ) {
      return null;
    }
    const ended = now();
    return ended >= started && ended < deadline ? row.commit.id : null;
  } catch {
    // Do not carry raw provider payloads, credentials or configuration into
    // the review ledger. Every missing or failed read stays unavailable.
    return null;
  }
};

const VALUED_FLAGS = [
  "--project",
  "--target-branch",
  "--output",
  "--raw-dir",
  "--hostname",
  "--opening-remote-inventory",
];

const parseArguments = (args: readonly string[]): FetchOptions | null => {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index] ?? "";
    if (flag === "--help" || flag === "-h") {
      return null;
    }
    const value = args[index + 1];
    if (!VALUED_FLAGS.includes(flag) || value === undefined) {
      throw new SimpleChangesError(
        `Unknown or incomplete option ${flag}.\n${USAGE}`,
        EXIT_CODES.usage
      );
    }
    values.set(flag, value);
    index += 1;
  }
  const required = (flag: string): string =>
    values.get(flag) ??
    (() => {
      throw new SimpleChangesError(
        `${flag} is required.\n${USAGE}`,
        EXIT_CODES.usage
      );
    })();
  const hostname = required("--hostname");
  if (!isGitLabHostname(hostname)) {
    throw new SimpleChangesError(
      `--hostname ${JSON.stringify(hostname)} is not a GitLab host name; pass the host from the target remote URL, such as gitlab.com.\n${USAGE}`,
      EXIT_CODES.usage
    );
  }
  const rawDirectory = values.get("--raw-dir");
  const openingPath = values.get("--opening-remote-inventory");
  return {
    ...(openingPath ? { confirmAbsent: openingBranchNames(openingPath) } : {}),
    hostname,
    output: resolve(required("--output")),
    project: required("--project"),
    ...(rawDirectory ? { rawDirectory: resolve(rawDirectory) } : {}),
    targetBranch: required("--target-branch"),
  };
};

const openingBranchNames = (path: string): string[] => {
  const value = JSON.parse(readFileSync(resolve(path), "utf8")) as unknown;
  if (!(isRecord(value) && Array.isArray(value.branches))) {
    throw new SimpleChangesError(
      `${path} is not an opening remote inventory receipt.`,
      EXIT_CODES.usage
    );
  }
  return value.branches.flatMap((branch: unknown) =>
    isRecord(branch) && typeof branch.name === "string" ? [branch.name] : []
  );
};

if (import.meta.main) {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options) {
      const pages = fetchGitLabRemoteInventory(options);
      writeFileSync(options.output, `${JSON.stringify(pages, null, 2)}\n`);
      process.stdout.write(
        `Fetched ${pages.branchPages.reduce((total, page) => total + page.branches.length, 0)} branch(es) and ${pages.proposalPages.reduce((total, page) => total + page.proposals.length, 0)} merge request(s) from ${options.project}; wrote ${options.output}.\n`
      );
    } else {
      process.stdout.write(USAGE);
    }
  } catch (error) {
    const exitCode =
      error instanceof SimpleChangesError
        ? error.exitCode
        : EXIT_CODES.inventory;
    process.stderr.write(
      `gitlab-remote-inventory: ${redactSecrets(error instanceof Error ? error.message : String(error))}\n`
    );
    process.exitCode = exitCode;
  }
}
