import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import { GLAB_SELECTION_VARIABLES } from "../adapters/gitlab-remote-inventory.ts";
import { publicationCoverage } from "./author-coverage.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { runGit, runGitRemote } from "./process.ts";
import { withReadOnlyGit } from "./read-only-git.ts";
import {
  isCommitSha,
  proposalWaiverCoversPublication,
} from "./review-ledger.ts";
import type { RepositoryInventory } from "./types.ts";

const PROVIDER =
  /^(?:https:\/\/(github\.com|gitlab\.com)\/|git@(github\.com|gitlab\.com):)([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+?)\/?$/u;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u;
const NUMBER = /^[1-9][0-9]*$/u;
const FETCH = 6000;
const EXE = /\.exe$/iu;
const PROPOSAL_ENDPOINT =
  /(?:^|\/)(?:merge_requests|pulls|graphql)(?:[./]|$)/iu;
const GITLAB_NOTE =
  /^\/?projects\/[A-Za-z0-9_.%-]+\/merge_requests\/[1-9]\d*\/(?:notes(?:\/\d+)?|discussions(?:\/[A-Za-z0-9_-]+\/notes(?:\/\d+)?)?)$/u;
const GITHUB_COMMENT =
  /^\/?repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pulls\/[1-9]\d*\/comments(?:\/\d+)?$/u;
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

type Mode = "create" | "ready";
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
const DRAFT = ["--draft", "--wip"];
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
    if (!value || value.startsWith("-")) {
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
  const fields: string[] = [];
  let opaque = false;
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
    if (option.consumed) {
      index += 1;
    }
    if (option.flag === "-X" || option.flag === "--method") {
      methods.push(option.value?.toUpperCase() ?? "");
    }
    if (API_FIELDS.has(option.flag)) {
      fields.push(option.value ?? "");
      opaque ||= option.flag !== "-f" && option.flag !== "--raw-field";
    }
    opaque ||= ["--header", "-H"].includes(option.flag);
  }
  const [endpoint] = positionals;
  const method = methods[0] ?? (fields.length ? "POST" : "GET");
  return endpoint && positionals.length === 1 && methods.length <= 1
    ? { endpoint, fields, method, opaque }
    : null;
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
  if (!PROPOSAL_ENDPOINT.test(path)) {
    return false;
  }
  if (cli === "gh" && GITHUB_COMMENT.test(endpoint)) {
    return false;
  }
  const [body] = fields;
  return !(
    cli === "glab" &&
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
          [
            REPO,
            TITLE,
            ...LABELS,
            ["--head", "-H"],
            ["--base", "-B"],
            ["--body", "-b"],
          ],
          [["--draft"]]
        )
      : parseOptions(
          rest,
          [REPO, TITLE, ...LABELS, DESCRIPTION, ...GITLAB_BRANCHES],
          [DRAFT, ["--yes", "-y"], ["--no-editor"], ["--fill", "-f"]]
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
  return options.has("--draft") ? null : { cli, mode: "create", options };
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
      ["--add-label"],
      ["--remove-label"],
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

const publication = (argv: readonly string[]): Publication | null => {
  const [bin = "", group = "", operation = "", ...rest] = argv;
  const cli = basename(bin).replace(EXE, "").toLowerCase();
  if (cli !== "gh" && cli !== "glab") {
    return null;
  }
  if (argv.length === 2 && ["--help", "-h", "--version"].includes(group)) {
    return null;
  }
  if (group === "api") {
    if (directApiPublication(cli, argv.slice(2))) {
      return refuse(
        "Use the controlled proposal create or mark-ready command so author coverage can be verified."
      );
    }
    return null;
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
  if (operation === "create" || operation === "new") {
    return creationPublication(cli, rest);
  }
  if (operation === (cli === "gh" ? "ready" : "update")) {
    return readyPublication(cli, rest);
  }
  if (
    cli === "glab" &&
    ["note", "comment", "approve", "revoke", "close", "reopen"].includes(
      operation
    )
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
      ? ["checks", "checkout", "comment", "review", "close", "reopen", "merge"]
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

// Inventory is captured at the primary checkout and strips credentials.
// Require the exact, single effective URL in both checkouts, including any
// worktree-specific rewrites. Never echo raw configuration in a refusal.
const verifyDestination = (target: Target, primary: string) => {
  const { checkout, remote, url } = target;
  for (const cwd of new Set([primary, checkout])) {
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
  }
  // Passing the URL directly avoids resolving the remote name again. Even
  // a literal URL can itself be subject to an insteadOf rewrite.
  const resolved = runGit(
    checkout,
    ["ls-remote", "--get-url", "--", url],
    true
  );
  if (resolved.exitCode !== 0 || resolved.stdout !== `${url}\n`) {
    refuse("Cannot verify the exact publication destination.");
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
  const url =
    bindings.length === 1 &&
    selected?.fetchUrls.length === 1 &&
    selected.pushUrls.length === 1 &&
    selected.fetchUrls[0] === selected.pushUrls[0]
      ? selected.fetchUrls[0]
      : null;
  const matched = url ? PROVIDER.exec(url) : null;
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
    [...GLAB_SELECTION_VARIABLES, "GH_HOST", "GH_REPO"].some(
      (key) => env[key] !== undefined
    )
  ) {
    return refuse(
      "Cannot bind proposal publication to this run's exact canonical target. Keep it a draft."
    );
  }
  const repo = request.options.get("--repo");
  if (repo !== path && repo !== `https://${host}/${path}`) {
    return refuse(
      "Proposal publication requires the run's exact repository with --repo. No proposal was changed."
    );
  }
  return { branch, checkout, host, path, remote, url };
};

const proposalSource = (
  request: Publication,
  target: Target,
  env: NodeJS.ProcessEnv
) => {
  const { id } = request;
  if (!(id && NUMBER.test(id))) {
    return refuse(
      "Marking a proposal ready requires its exact number, not a branch or URL."
    );
  }
  const get = (endpoint: string) => {
    const read = spawnSync(
      request.cli,
      ["api", endpoint, "--hostname", target.host, "--method", "GET"],
      {
        cwd: target.checkout,
        encoding: "utf8",
        env,
        maxBuffer: 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: FETCH,
      }
    );
    if (read.status !== 0 || read.error) {
      return refuse(
        "Cannot verify the exact hosted proposal before marking it ready."
      );
    }
    return readObject(JSON.parse(read.stdout));
  };
  try {
    if (request.cli === "glab") {
      const project = get(`projects/${encodeURIComponent(target.path)}`);
      if (
        !(
          project.path_with_namespace === target.path &&
          typeof project.id === "number" &&
          Number.isSafeInteger(project.id) &&
          project.id > 0
        )
      ) {
        return refuse("Cannot verify project identity.");
      }
      const row = get(`projects/${project.id}/merge_requests/${id}`);
      const refs = readObject(row.diff_refs);
      if (
        row.iid === Number(id) &&
        row.state === "opened" &&
        row.target_branch === target.branch &&
        row.target_project_id === project.id &&
        refs.head_sha === row.sha &&
        refs.base_sha === refs.start_sha &&
        row.target_project_id === row.source_project_id
      ) {
        return {
          base: refs.start_sha,
          head: row.sha,
          proposalId: `gitlab:${target.path}!${id}`,
          source: row.source_branch,
        };
      }
    } else {
      const row = get(`repos/${target.path}/pulls/${id}`);
      const base = readObject(row.base);
      const head = readObject(row.head);
      if (
        row.number === Number(id) &&
        row.state === "open" &&
        base.ref === target.branch &&
        readObject(base.repo).full_name === target.path &&
        readObject(head.repo).full_name === target.path
      ) {
        return {
          base: base.sha,
          head: head.sha,
          proposalId: `github:${target.path}#${id}`,
          source: head.ref,
        };
      }
    }
  } catch {
    // Malformed or incomplete provider evidence leaves the draft unchanged.
  }
  return refuse(
    "Proposal head and target could not be verified in this project's current open proposals."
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

export const guardProposalPublish = (
  argv: readonly string[],
  inventory: RepositoryInventory,
  env: NodeJS.ProcessEnv = process.env,
  lease?: { targetRef: string; targetRevision: string }
): void => {
  const request = publication(argv);
  if (!request) {
    return;
  }
  const target = runTarget(request, inventory, env);
  if (
    argv[0] !== request.cli ||
    (lease && lease.targetRef !== inventory.targetRef)
  ) {
    refuse("The publication command or run target is ambiguous.");
  }
  withReadOnlyGit(() =>
    verifyDestination(target, inventory.repository.primaryCheckout)
  );
  const proposal =
    request.mode === "ready"
      ? proposalSource(request, target, env)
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
      (lease && lease.targetRevision !== range.base) ||
      (request.mode === "ready" && proposal.base !== range.base)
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
          report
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
};
