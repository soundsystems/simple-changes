import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import {
  hasProviderSelector,
  verifiedGitLabExecutable,
} from "../adapters/gitlab-remote-inventory.ts";
import { publicationCoverage } from "./author-coverage.ts";
import type { AuthoringSidecar } from "./authoring.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import {
  type ConfigEntry,
  completeConfigListing,
  completeObjectId,
  completeRevisionList,
} from "./git-complete.ts";
import { runGit, runGitRemote } from "./process.ts";
import { withReadOnlyGit } from "./read-only-git.ts";
import {
  heldLoopLock,
  isCommitSha,
  proposalWaiverCoversPublication,
  reviewedProposalHeads,
} from "./review-ledger.ts";
import type { RepositoryInventory } from "./types.ts";

const PROVIDER =
  /^(?:(?:https|ssh):\/\/(github\.com|gitlab\.com)\/|git@(github\.com|gitlab\.com):)([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+?)\/?$/u;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u;
const NUMBER = /^[1-9][0-9]*$/u;
const FETCH = 6000;
const EXE = /\.exe$/iu;
const PROPOSAL_ENDPOINT =
  /(?:^|\/)(?:merge_requests|pulls|graphql)(?:[./]|$)/iu;
const GITLAB_NOTE =
  /^\/?projects\/[A-Za-z0-9_.%-]+\/merge_requests\/[1-9]\d*\/(?:notes(?:\/\d+)?|discussions(?:\/[A-Za-z0-9_-]+\/notes(?:\/\d+)?)?)$/u;
const GITHUB_COMMENT =
  /^\/?repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pulls)\/(?:[1-9]\d*\/comments(?:\/\d+)?|comments\/[1-9]\d*)$/u;
const GITHUB_PULL =
  /^\/?repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pulls\/([1-9]\d*)$/u;
const GITHUB_ISSUE =
  /^\/?repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues(?:\/([1-9]\d*))?$/u;
const GITHUB_BRANCH =
  /^\/?repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/git\/refs\/heads\/[A-Za-z0-9_][A-Za-z0-9_./-]*$/u;
const QUICK_ACTION = /^\s*\//mu;
const URL_SUFFIX = /[?#]/u;
const SHORT_METHOD = /^-X([A-Za-z]+)$/u;
const INLINE_SHORT_VALUE = /^(-[fFHqpt])(.+)$/u;

const API_FIELDS = new Set([
  "-f",
  "-F",
  "--field",
  "--raw-field",
  "--form",
  "--input",
]);
const API_VALUES = new Set([
  ...API_FIELDS,
  "-X",
  "--method",
  "-H",
  "--header",
  "--hostname",
  "--output",
  "--cache",
  "-q",
  "--jq",
  "-p",
  "--preview",
  "-t",
  "--template",
]);
const API_SWITCHES = new Set([
  "-i",
  "--include",
  "-h",
  "--help",
  "--paginate",
  "--silent",
  "--slurp",
  "--verbose",
  "--allow-escape-sequences",
]);

const refuse = (message: string): never => {
  throw new SimpleChangesError(message, EXIT_CODES.unsafe, {
    guard: "author-coverage-incomplete",
  });
};

type Mode = "create" | "ready" | "issue" | "body";
type Forge = "gh" | "glab";
interface Publication {
  cli: Forge;
  id?: string;
  mode: Mode;
  options: Map<string, string>;
}

// Only unambiguous, separate options for each command. Normalize aliases
// before detecting duplicates. In particular -b means body on GitHub.
const REPO = ["--repo", "-R"];
const HEAD = ["--head", "-H"];
const TITLE = ["--title", "-t"];
const LABELS = [
  ["--label", "-l"],
  ["--reviewer"],
  ["--assignee"],
  ["--milestone"],
];
const DESCRIPTION = ["--description", "-d"];
const GITLAB_BRANCHES = [
  ["--source-branch", "-s"],
  ["--target-branch", "-b"],
];
// GitLab's legacy --wip title style does not establish draft status.
const DRAFT = ["--draft"];
const LITERAL_TEXT = new Set([
  "--body",
  "--description",
  "--message",
  "--title",
]);
const MARKDOWN_START = /^(?:-[ \t]|-{3,}(?:[ \t]*\r?\n|$))/u;
const unsupported = (): never =>
  refuse(
    "Use the explicit proposal publication options, with each flag and value separate. No proposal was changed."
  );

const parseOptions = (
  argv: readonly string[],
  values: string[][],
  switches: string[][] = []
) => {
  const options = new Map<string, string>();
  const args = argv.values();
  for (const flag of args) {
    const valued = values.find((group) => group.includes(flag));
    const key = (valued ?? switches.find((group) => group.includes(flag)))?.[0];
    if (!key || options.has(key)) {
      return unsupported();
    }
    if (!valued) {
      options.set(key, "");
      continue;
    }
    const { value } = args.next();
    if (
      !value ||
      (value.startsWith("-") &&
        !(LITERAL_TEXT.has(key) && MARKDOWN_START.test(value)))
    ) {
      return unsupported();
    }
    options.set(key, value);
  }
  return options;
};

// GitLab evaluates slash commands even on a subsequent line. Files, stdin,
// editors and typed fields cannot prove what text the server will see.
const ordinaryText = (body: string | undefined) =>
  !!body?.trim() && body !== "-" && !QUICK_ACTION.test(body);

const readApiOption = (
  arg: string,
  next: string | undefined
): { consumed?: boolean; flag: string; value?: string } | null => {
  if (API_SWITCHES.has(arg)) {
    return { flag: arg };
  }
  const delimiter = arg.indexOf("=");
  if (delimiter > 0) {
    const flag = arg.slice(0, delimiter);
    if (API_VALUES.has(flag)) {
      return { flag, value: arg.slice(delimiter + 1) };
    }
  }
  const method = SHORT_METHOD.exec(arg);
  if (method?.[1]) {
    return { flag: "-X", value: method[1] };
  }
  const inline = INLINE_SHORT_VALUE.exec(arg);
  if (inline?.[1] && inline[2]) {
    return { flag: inline[1], value: inline[2] };
  }
  return API_VALUES.has(arg) && next !== undefined
    ? { consumed: true, flag: arg, value: next }
    : null;
};

const apiRequest = (args: readonly string[]) => {
  const positionals: string[] = [];
  const methods: string[] = [];
  const hosts: string[] = [];
  const fields: string[] = [];
  let opaque = false;
  let bodyOptionsOnly = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (!arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }
    const option = readApiOption(arg, args[index + 1]);
    if (!option) {
      return null;
    }
    bodyOptionsOnly &&= [
      "-X",
      "--method",
      "--hostname",
      "-f",
      "--raw-field",
    ].includes(option.flag);
    if (option.consumed) {
      index += 1;
    }
    const value = option.value ?? "";
    if (["-X", "--method"].includes(option.flag)) {
      methods.push(value.toUpperCase());
    }
    if (option.flag === "--hostname") {
      hosts.push(value);
    }
    if (API_FIELDS.has(option.flag)) {
      fields.push(value);
      opaque ||= !["-f", "--raw-field"].includes(option.flag);
    }
    opaque ||= ["--header", "-H"].includes(option.flag);
  }
  const [endpoint] = positionals;
  const method = methods[0] ?? (fields.length ? "POST" : "GET");
  return endpoint && positionals.length === 1 && methods.length <= 1
    ? { bodyOptionsOnly, endpoint, fields, hosts, method, opaque }
    : null;
};

// GitHub's issue resource also represents pull requests. Only an exact
// issue update can proceed to the authenticated identity check.
const githubMutation = ({
  bodyOptionsOnly,
  endpoint,
  fields,
  hosts,
  method,
}: NonNullable<ReturnType<typeof apiRequest>>): boolean | Publication => {
  if (GITHUB_COMMENT.test(endpoint)) {
    return !["POST", "PATCH", "DELETE"].includes(method);
  }
  if (method === "DELETE" && GITHUB_BRANCH.test(endpoint) && !fields.length) {
    return false;
  }
  const pull = GITHUB_PULL.exec(endpoint);
  const issue = pull ?? GITHUB_ISSUE.exec(endpoint);
  if (!issue?.[1]) {
    return true;
  }
  const [, repo, id] = issue;
  if (!id) {
    return method !== "POST";
  }
  if (
    method !== "PATCH" ||
    !Number.isSafeInteger(Number(id)) ||
    hosts.length > 1 ||
    (hosts.length && hosts[0] !== "github.com") ||
    !fields.length
  ) {
    return true;
  }
  const options = new Map([["--repo", repo]]);
  if (hosts.length) {
    options.set("--hostname", "github.com");
  }
  if (pull) {
    const [field] = fields;
    return bodyOptionsOnly &&
      fields.length === 1 &&
      field?.startsWith("body=") &&
      ordinaryText(field.slice(5))
      ? { cli: "gh", id, mode: "body", options }
      : true;
  }
  for (const field of fields) {
    const split = field.indexOf("=");
    const key = field.slice(0, split);
    const value = field.slice(split + 1);
    if (
      split < 1 ||
      options.has(key) ||
      !["title", "body", "state", "state_reason"].includes(key) ||
      (key === "state" && value !== "open" && value !== "closed") ||
      (key === "state_reason" &&
        !["completed", "not_planned", "reopened"].includes(value))
    ) {
      return true;
    }
    options.set(key, value);
  }
  return { cli: "gh", id, mode: "issue", options };
};

const directApiPublication = (cli: Forge, args: readonly string[]) => {
  const request = apiRequest(args);
  if (!request) {
    return true;
  }
  const { endpoint, fields, method, opaque } = request;
  let path: string;
  try {
    path = decodeURIComponent(endpoint.split(URL_SUFFIX, 1)[0] ?? "");
  } catch {
    return true;
  }
  if (opaque) {
    return true;
  }
  if (method === "GET" && !path.endsWith("graphql")) {
    return false;
  }
  if (path.includes("%") || path.includes("..") || path.includes("\\")) {
    return true;
  }
  if (cli === "gh") {
    return githubMutation(request);
  }
  if (!PROPOSAL_ENDPOINT.test(path)) {
    return false;
  }
  const [body] = fields;
  return !(
    GITLAB_NOTE.test(endpoint) &&
    (method === "POST" || method === "PUT") &&
    fields.length === 1 &&
    body?.startsWith("body=") &&
    ordinaryText(body.slice(5))
  );
};

const creationPublication = (
  cli: Forge,
  rest: string[]
): Publication | null => {
  const options =
    cli === "gh"
      ? parseOptions(
          rest,
          [REPO, TITLE, ...LABELS, HEAD, ["--base", "-B"], ["--body", "-b"]],
          [DRAFT]
        )
      : parseOptions(
          rest,
          [REPO, TITLE, ...LABELS, DESCRIPTION, ...GITLAB_BRANCHES, HEAD],
          [
            DRAFT,
            ["--yes", "-y"],
            ["--no-editor"],
            ["--fill", "-f"],
            ["--remove-source-branch=false"],
          ]
        );
  if (options.has("--fill")) {
    return refuse(
      "GitLab --fill can push a different head. Use explicit source and target branches."
    );
  }
  // Missing text may invoke a template or editor. Drafts also submit text
  // to the provider and must not carry implicit instructions.
  if (
    !(
      ordinaryText(options.get("--title")) &&
      ordinaryText(options.get(cli === "gh" ? "--body" : "--description"))
    )
  ) {
    return unsupported();
  }
  if (options.has("--draft")) {
    return cli === "glab" && options.has("--head") ? unsupported() : null;
  }
  return { cli, mode: "create", options };
};

const readyPublication = (cli: Forge, rest: string[]): Publication | null => {
  const [id, ...tail] = rest;
  if (!(id && NUMBER.test(id) && Number.isSafeInteger(Number(id)))) {
    return unsupported();
  }
  if (cli === "gh") {
    const options = parseOptions(tail, [REPO], [["--undo"]]);
    return options.has("--undo") ? null : { cli, id, mode: "ready", options };
  }
  const options = parseOptions(
    tail,
    [
      REPO,
      TITLE,
      DESCRIPTION,
      ["--label", "-l", "--add-label"],
      ["--unlabel", "-u", "--remove-label"],
      ...GITLAB_BRANCHES,
    ],
    [DRAFT, ["--ready", "-r"], ["--yes", "-y"]]
  );
  if (options.has("--source-branch") || options.has("--target-branch")) {
    return refuse(
      "Change the source or target while the proposal is still a draft, then verify coverage again before marking it ready."
    );
  }
  if (
    [...options.keys()].every((key) => key === "--repo" || key === "--yes") ||
    (options.has("--title") && !ordinaryText(options.get("--title"))) ||
    (options.has("--description") &&
      !ordinaryText(options.get("--description"))) ||
    (options.has("--draft") &&
      (options.has("--ready") || options.has("--title")))
  ) {
    return unsupported();
  }
  return options.has("--ready") || options.has("--title")
    ? { cli, id, mode: "ready", options }
    : null;
};

const READ_ACTIONS = new Set(["view", "list", "status", "diff"]);

// Pure classification shared with the tracked gate. A recognized command
// still needs the runtime's destination, coverage and retention checks.
export const classifyProposalCommand = (
  argv: readonly string[]
): Publication | null => {
  const [bin = "", group = "", operation = "", ...rest] = argv;
  const cli = basename(bin).replace(EXE, "").toLowerCase();
  if (cli !== "gh" && cli !== "glab") {
    return null;
  }
  if (argv.length === 2 && ["--help", "-h", "--version"].includes(group)) {
    return null;
  }
  if (group === "api") {
    const mutation = directApiPublication(cli, argv.slice(2));
    if (mutation === true) {
      return refuse(
        "Use the controlled proposal create or mark-ready command so author coverage can be verified."
      );
    }
    return mutation || null;
  }
  const expectedGroup = cli === "gh" ? "pr" : "mr";
  // A persistent selector may precede a read-only command. For writes
  // require the canonical position, where alias duplicates are checked.
  if (
    REPO.includes(group) &&
    operation &&
    !operation.startsWith("-") &&
    rest[0] === expectedGroup &&
    READ_ACTIONS.has(rest[1] ?? "")
  ) {
    return null;
  }
  // Other groups such as stack sync can publish multiple proposals. Never
  // assume an unrecognized group or alias is unrelated to publication.
  return group === expectedGroup
    ? proposalAction(cli, operation, rest)
    : unsupported();
};

const gitLabDiscussion = (operation: string, [id, ...tail]: string[]): null => {
  const note = operation === "note" || operation === "comment";
  const message = ["--message", "-m"];
  const options = note
    ? parseOptions(tail, [REPO, message])
    : parseOptions(tail, [REPO, message, ["--sha"]], [["--yes", "-y"]]);
  if (
    !(id && NUMBER.test(id)) ||
    ((note || options.has("--message")) &&
      !ordinaryText(options.get("--message")))
  ) {
    return unsupported();
  }
  return null;
};

const proposalAction = (
  cli: Forge,
  operation: string,
  rest: string[]
): Publication | null => {
  if (
    REPO.includes(operation) &&
    rest[0] &&
    !rest[0].startsWith("-") &&
    READ_ACTIONS.has(rest[1] ?? "")
  ) {
    return null;
  }
  if (cli === "gh" && operation === "edit") {
    const [id, ...tail] = rest;
    const options = parseOptions(tail, [REPO, ["--body", "-b"]]);
    if (
      !(
        id &&
        NUMBER.test(id) &&
        Number.isSafeInteger(Number(id)) &&
        ordinaryText(options.get("--body"))
      )
    ) {
      return unsupported();
    }
    return { cli, id, mode: "body", options };
  }
  if (operation === "create" || operation === "new") {
    return creationPublication(cli, rest);
  }
  if (operation === (cli === "gh" ? "ready" : "update")) {
    return readyPublication(cli, rest);
  }
  if (
    cli === "glab" &&
    ["note", "comment", "approve", "revoke", "close"].includes(operation)
  ) {
    return gitLabDiscussion(operation, rest);
  }
  if (cli === "glab" && operation === "for") {
    return refuse(
      "Use explicit merge-request create or draft options so the source and target can be verified."
    );
  }
  // Merge authority and source retention are checked separately before
  // dispatch. No raw proposal API merge is exempted here.
  const allowed =
    cli === "gh"
      ? ["checks", "checkout", "comment", "review", "close", "merge"]
      : ["checkout", "merge"];
  return READ_ACTIONS.has(operation) || allowed.includes(operation)
    ? null
    : unsupported();
};

const readObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

interface Target {
  branch: string;
  checkout: string;
  host: string;
  path: string;
  remote: string;
  url: string;
}

const REWRITE = /^url\.(.*)\.(?:push)?insteadof$/su;
const CONTROL = /[\r\n]/u;

// A line-oriented get-url answer can end after the first URL. Count raw
// entries independently, and reject conflicting applicable rewrite rules.
const singleDestination = (cwd: string, { remote, url }: Target) => {
  let config: ConfigEntry[];
  try {
    config = completeConfigListing(cwd);
  } catch {
    return false;
  }
  const values = (name: string) =>
    config
      .filter(({ key }) => key === `remote.${remote}.${name}`)
      .map(({ value }) => value);
  const fetch = values("url");
  const push = values("pushurl");
  return (
    fetch.length === 1 &&
    push.length <= 1 &&
    [url, ...fetch, ...push].every((raw) => {
      if (!raw || CONTROL.test(raw)) {
        return false;
      }
      let resolved = raw === url;
      for (const { key, value } of config) {
        const rewrite = REWRITE.exec(key);
        if (!rewrite) {
          continue;
        }
        if (!value) {
          return false;
        }
        if (raw.startsWith(value)) {
          if (rewrite[1] + raw.slice(value.length) !== url) {
            return false;
          }
          resolved = true;
        }
      }
      return resolved;
    })
  );
};

// Inventory is captured at the primary checkout and strips credentials.
// Require the exact, single effective URL in both checkouts, including any
// worktree-specific rewrites. Never echo raw configuration in a refusal.
const verifyDestination = (target: Target, primary: string) => {
  const { checkout, remote, url } = target;
  for (const cwd of new Set([primary, checkout])) {
    if (!singleDestination(cwd, target)) {
      return refuse("Cannot verify one configured publication destination.");
    }
    for (const direction of [[], ["--push"]]) {
      const result = runGit(
        cwd,
        ["remote", "get-url", ...direction, "--all", "--", remote],
        true
      );
      if (result.exitCode !== 0 || result.stdout !== `${url}\n`) {
        refuse(
          "Cannot verify the same publication destination in both checkouts."
        );
      }
    }
    // Passing the URL directly avoids resolving the remote name again. Even
    // a literal URL can itself be subject to an insteadOf rewrite.
    const resolved = runGit(cwd, ["ls-remote", "--get-url", "--", url], true);
    if (resolved.exitCode !== 0 || resolved.stdout !== `${url}\n`) {
      refuse("Cannot verify the exact publication destination.");
    }
  }
};

const runTarget = (
  request: Publication,
  inventory: RepositoryInventory,
  env: NodeJS.ProcessEnv
): Target => {
  const { currentCheckout: checkout, targetRemote: remote } =
    inventory.repository;
  const bindings = inventory.repository.remoteBindings.filter(
    (r) => r.name === remote
  );
  const [selected] = bindings;
  const inventoried =
    bindings.length === 1 &&
    selected?.fetchUrls.length === 1 &&
    selected.pushUrls.length === 1 &&
    selected.fetchUrls[0] === selected.pushUrls[0]
      ? selected.fetchUrls[0]
      : null;
  // Inventory removes URL user info. Only restore the canonical SSH user,
  // then require the exact original URL from Git in both checkouts.
  const matched = inventoried ? PROVIDER.exec(inventoried) : null;
  const url = inventoried?.replace("ssh://", "ssh://git@");
  const host = matched?.[1] ?? matched?.[2];
  const fetchedPath = matched?.[3];
  const path = fetchedPath?.endsWith(".git")
    ? fetchedPath.slice(0, -4)
    : fetchedPath;
  const full = remote && `refs/remotes/${remote}/`;
  const short = remote && `${remote}/`;
  const prefix = [full, short].find(
    (valid) => valid && inventory.targetRef.startsWith(valid)
  );
  const branch = prefix ? inventory.targetRef.slice(prefix.length) : null;
  if (
    !(url && host && path && remote && branch && BRANCH.test(branch)) ||
    path.endsWith(".git") ||
    path.split("/").some((part) => part === "." || part === ".." || !part) ||
    selected?.provider !== (request.cli === "gh" ? "github" : "gitlab") ||
    (request.cli === "gh" && path.split("/").length !== 2) ||
    (request.cli === "gh" ? host !== "github.com" : host !== "gitlab.com") ||
    hasProviderSelector(env, request.cli)
  ) {
    return refuse(
      "Cannot bind proposal publication to this run's exact canonical target. Keep it a draft."
    );
  }
  const matches = (value: string | undefined) =>
    value === path ||
    value === `https://${host}/${path}` ||
    (request.cli === "gh" && value === `${host}/${path}`);
  if (
    !matches(request.options.get("--repo")) ||
    (request.cli === "glab" &&
      request.options.has("--head") &&
      !matches(request.options.get("--head")))
  ) {
    return refuse(
      "Proposal publication requires the run's exact repository with --repo. No proposal was changed."
    );
  }
  return { branch, checkout, host, path, remote, url };
};

// Use the same checkout, executable and environment for selector checks,
// provider evidence and dispatch. Never include provider output in errors.
const publicationProvider = (
  cli: Forge,
  target: Target,
  env: NodeJS.ProcessEnv
) => {
  const executable =
    cli === "gh"
      ? cli
      : verifiedGitLabExecutable(target.checkout, env, target.host);
  if (!executable) {
    return refuse(
      "Cannot verify the GitLab publication destination in CLI configuration."
    );
  }
  const read = (...args: string[]) => {
    const result = spawnSync(executable, args, {
      cwd: target.checkout,
      encoding: "utf8",
      env,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: FETCH,
    });
    if (result.status !== 0 || result.error) {
      return refuse("Cannot verify the publication provider.");
    }
    return result.stdout;
  };
  const get = (endpoint: string) => {
    const answer = read(
      "api",
      endpoint,
      "--hostname",
      target.host,
      "--method",
      "GET"
    );
    try {
      return readObject(JSON.parse(answer));
    } catch {
      return refuse("Incomplete publication provider evidence.");
    }
  };
  if (cli === "gh") {
    return {
      executable,
      get,
      prefix: `github:${target.path}#`,
      projectId: null,
    };
  }
  const project = get(`projects/${encodeURIComponent(target.path)}`);
  if (
    project.path_with_namespace !== target.path ||
    typeof project.id !== "number" ||
    !Number.isSafeInteger(project.id) ||
    project.id <= 0
  ) {
    return refuse("Cannot verify project identity.");
  }
  return {
    executable,
    get,
    prefix: `gitlab:${target.path}!`,
    projectId: project.id,
    publication: {
      environment: env,
      glab: executable,
      projectId: project.id,
      targetRef: `refs/remotes/${target.remote}/${target.branch}`,
    },
  };
};

type PublicationProvider = ReturnType<typeof publicationProvider>;

const proposalSource = (
  id: string,
  target: Target,
  { get, projectId, prefix }: PublicationProvider,
  merged = false
) => {
  if (!(NUMBER.test(id) && Number.isSafeInteger(Number(id)))) {
    return unsupported();
  }
  if (projectId === null) {
    const row = get(`repos/${target.path}/pulls/${id}`);
    const base = readObject(row.base);
    const head = readObject(row.head);
    if (
      row.number === Number(id) &&
      (merged
        ? row.state === "closed" && row.merged === true
        : row.state === "open") &&
      base.ref === target.branch &&
      readObject(base.repo).full_name === target.path &&
      readObject(head.repo).full_name === target.path
    ) {
      return {
        base: base.sha,
        head: head.sha,
        merge: row.merge_commit_sha,
        proposalId: prefix + id,
        source: head.ref,
      };
    }
  } else {
    const row = get(`projects/${projectId}/merge_requests/${id}`);
    const refs = readObject(row.diff_refs);
    if (
      row.iid === Number(id) &&
      row.state === (merged ? "merged" : "opened") &&
      row.target_branch === target.branch &&
      row.target_project_id === projectId &&
      refs.head_sha === row.sha &&
      refs.base_sha === refs.start_sha &&
      row.target_project_id === row.source_project_id
    ) {
      return {
        base: refs.start_sha,
        head: row.sha,
        merge: row.merge_commit_sha,
        proposalId: prefix + id,
        source: row.source_branch,
      };
    }
  }
  return refuse(
    "Proposal head and target could not be verified in this project."
  );
};

const creationSource = (request: Publication, target: Target) => {
  const base = request.options.get(
    request.cli === "glab" ? "--target-branch" : "--base"
  );
  const source = request.options.get(
    request.cli === "glab" ? "--source-branch" : "--head"
  );
  if (base !== target.branch || !source || !BRANCH.test(source)) {
    return refuse(
      "Creating a review-ready proposal requires the exact target and source branch flags. To preserve incomplete work, use --draft."
    );
  }
  return { base: null, head: null, proposalId: null, source };
};

const readLiveRange = (target: Target, source: string) => {
  const baseRef = `refs/heads/${target.branch}`;
  const headRef = `refs/heads/${source}`;
  const remote = runGitRemote(
    target.checkout,
    ["ls-remote", "--refs", "--heads", "--", target.url, baseRef, headRef],
    FETCH
  );
  const lines = remote.stdout.split("\n");
  if (lines.pop() !== "" || lines.length !== 2) {
    return refuse("Incomplete live branch evidence.");
  }
  const read = (ref: string) => {
    const matches = lines
      .map((line) => line.split("\t"))
      .filter((fields) => fields.length === 2 && fields[1] === ref);
    const [match] = matches;
    const sha = matches.length === 1 && match ? match[0] : undefined;
    return typeof sha === "string" && isCommitSha(sha) ? sha : null;
  };
  const base = read(baseRef);
  const head = read(headRef);
  if (remote.exitCode || !base || !head || base === head) {
    return refuse(
      "Live target and source branches do not prove a distinct exact coverage range."
    );
  }
  const local = runGit(
    target.checkout,
    [
      "show-ref",
      "--verify",
      "--hash",
      `refs/remotes/${target.remote}/${target.branch}`,
    ],
    true
  );
  if (local.exitCode || local.stdout !== `${base}\n`) {
    return refuse(
      "The proposal target moved. Fetch the exact target and rerun coverage before publishing."
    );
  }
  return { base, head };
};

const keepsReviewedTree = (cwd: string, tip: string, head: string) => {
  if (tip === head) {
    return true;
  }
  const tree = completeObjectId(cwd, `${tip}^{tree}`);
  return !!tree && tree === completeObjectId(cwd, `${head}^{tree}`);
};

// Walk back to the immutable opening target. Each step needs a durable,
// still-valid review and the provider's exact merged proposal. Accept only
// a fast-forward or a two-parent merge that kept the reviewed tree.
const verifiedAdvance = (
  inventory: RepositoryInventory,
  target: Target,
  provider: PublicationProvider,
  opening: string,
  current: string,
  authoringRequest?: AuthoringSidecar
) => {
  const { commonGitDirectory, primaryCheckout } = inventory.repository;
  if (
    !isCommitSha(opening) ||
    completeObjectId(primaryCheckout, `${opening}^{commit}`) !== opening
  ) {
    return false;
  }
  const { heads } = reviewedProposalHeads(
    heldLoopLock(commonGitDirectory, "proposal publication"),
    primaryCheckout,
    {
      historicalProviderReads: "disabled",
      // An invocation-local sidecar cannot prove what resume enforced.
      // Only carry a tightening request. Otherwise require the ledger's
      // strict fallback for every predecessor of a moved target.
      ...(authoringRequest?.roles.review?.adversarial
        ? { request: authoringRequest }
        : {}),
    }
  );
  let tip = current;
  while (tip !== opening) {
    const parents = completeRevisionList(primaryCheckout, [
      "--parents",
      "-1",
      tip,
    ]);
    const [line] = parents;
    if (parents.length !== 1 || !line?.startsWith(`${tip} `)) {
      return false;
    }
    const matches = heads.filter(
      ({ base, head, proposalId }) =>
        proposalId.startsWith(provider.prefix) &&
        (head === tip || line === `${tip} ${base} ${head}`)
    );
    const [review] = matches;
    if (!review || matches.length !== 1 || review.base === review.head) {
      return false;
    }
    // Revalidation checked the reviewer and any waiver against the recorded
    // commits. Bind that decision to the full range Git actually reports.
    const range = publicationCoverage(
      primaryCheckout,
      review.base,
      review.head
    );
    if (
      range.ledger.state !== "valid" ||
      range.authorsDigest !== review.authorsDigest ||
      JSON.stringify(range.commits) !== JSON.stringify(review.commits)
    ) {
      return false;
    }
    if (!keepsReviewedTree(primaryCheckout, tip, review.head)) {
      return false;
    }
    const merged = proposalSource(
      review.proposalId.slice(provider.prefix.length),
      target,
      provider,
      true
    );
    if (
      typeof merged.source !== "string" ||
      !BRANCH.test(merged.source) ||
      merged.source === target.branch ||
      merged.head !== review.head ||
      merged.base !== review.base ||
      merged.merge !== tip
    ) {
      return false;
    }
    tip = review.base;
  }
  return true;
};

interface PublicationLease {
  targetRef: string;
  targetRevision: string;
}

const verifyPublication = (
  request: Publication,
  target: Target,
  inventory: RepositoryInventory,
  env: NodeJS.ProcessEnv,
  lease?: PublicationLease,
  authoringRequest?: AuthoringSidecar
) => {
  withReadOnlyGit(() =>
    verifyDestination(target, inventory.repository.primaryCheckout)
  );
  const provider = publicationProvider(
    request.cli,
    target,
    env === process.env ? { ...env } : env
  );
  if (request.mode === "issue") {
    const issue = provider.get(`repos/${target.path}/issues/${request.id}`);
    if (
      Object.hasOwn(issue, "pull_request") ||
      issue.number !== Number(request.id) ||
      issue.repository_url !== `https://api.github.com/repos/${target.path}` ||
      issue.html_url !==
        `https://github.com/${target.path}/issues/${request.id}` ||
      (issue.state !== "open" && issue.state !== "closed")
    ) {
      refuse(
        "Cannot verify a GitHub issue distinct from a pull request. No state was changed."
      );
    }
    return;
  }
  if (request.mode === "body") {
    proposalSource(request.id ?? "", target, provider);
    return;
  }
  const proposal =
    request.mode === "ready"
      ? proposalSource(request.id ?? "", target, provider)
      : creationSource(request, target);
  if (typeof proposal.source !== "string" || !BRANCH.test(proposal.source)) {
    refuse("The guarded publication needs one verified source branch.");
  }
  const source = proposal.source as string;
  withReadOnlyGit(() => {
    const range = readLiveRange(target, source);
    if (request.mode === "ready" && proposal.head !== range.head) {
      return refuse(
        "The proposal's published source moved. Re-read the exact head before marking it ready."
      );
    }
    if (
      (request.mode === "ready" && proposal.base !== range.base) ||
      (lease &&
        lease.targetRevision !== range.base &&
        !verifiedAdvance(
          inventory,
          target,
          provider,
          lease.targetRevision,
          range.base,
          authoringRequest
        ))
    ) {
      return refuse(
        "The proposal target moved. Verify the exact target before publication."
      );
    }
    const report = publicationCoverage(target.checkout, range.base, range.head);
    if (
      report.status === "covered" ||
      (report.status === "incomplete" &&
        proposal.proposalId &&
        proposalWaiverCoversPublication(
          target.checkout,
          proposal.proposalId,
          report,
          provider.publication
        ))
    ) {
      return;
    }
    const gaps = report.outstanding
      .map((item) => `${item.sha} (${item.kind})`)
      .join(", ");
    return refuse(
      `Keep this proposal as a draft. Missing author coverage: ${gaps || report.status}. Run author attest on each named commit from its original session, or have the owner record an exact proposal waive-coverage for a historical gap.`
    );
  }, true);
  return provider.executable;
};

// Bind before the repository guard sees argv. Delay all provider reads
// until that guard allows the very same command that will be dispatched.
export const prepareProposalPublish = (
  argv: readonly string[],
  inventory: RepositoryInventory,
  env: NodeJS.ProcessEnv,
  lease?: PublicationLease,
  authoringRequest?: AuthoringSidecar
) => {
  const request = classifyProposalCommand(argv);
  if (!request) {
    return { argv, verify: undefined };
  }
  const target = runTarget(request, inventory, env);
  if (
    argv[0] !== request.cli ||
    (lease && lease.targetRef !== inventory.targetRef)
  ) {
    refuse("The publication command or run target is ambiguous.");
  }
  const qualified = `${target.host}/${target.path}`;
  const repo = request.cli === "gh" ? qualified : `https://${qualified}`;
  const bound = [...argv];
  if (request.mode === "issue" || argv[1] === "api") {
    if (!request.options.has("--hostname")) {
      bound.push("--hostname", target.host);
    }
  } else {
    bound[bound.findIndex((arg) => REPO.includes(arg)) + 1] = repo;
  }
  if (request.cli === "glab" && request.mode === "create") {
    const index = bound.findIndex((arg) => HEAD.includes(arg));
    if (index === -1) {
      bound.push("--head", repo);
    } else {
      bound[index + 1] = repo;
    }
  }
  return {
    argv: bound,
    verify: () =>
      verifyPublication(
        request,
        target,
        inventory,
        env,
        lease,
        authoringRequest
      ),
  };
};

export const guardProposalPublish = (
  argv: readonly string[],
  inventory: RepositoryInventory,
  env: NodeJS.ProcessEnv = process.env,
  lease?: PublicationLease,
  authoringRequest?: AuthoringSidecar
) => {
  const prepared = prepareProposalPublish(
    argv,
    inventory,
    env,
    lease,
    authoringRequest
  );
  prepared.verify?.();
  return prepared.argv;
};
