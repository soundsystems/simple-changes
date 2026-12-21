import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import { GLAB_SELECTION_VARIABLES } from "../adapters/gitlab-remote-inventory.ts";
import { authorCoverage } from "./author-coverage.ts";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { runGit, runGitRemote } from "./process.ts";
import { withReadOnlyGit } from "./read-only-git.ts";
import {
  isCommitSha,
  proposalWaiverCoversPublication,
} from "./review-ledger.ts";
import type { RepositoryInventory } from "./types.ts";

const PROVIDER =
  /^(?:https:\/\/|git@)(github\.com|gitlab\.com)[/:]([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+?)(?:\.git)?\/?$/u;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u;
const NUMBER = /^[1-9][0-9]*$/u;
const FETCH = 6000;
const EXE = /\.exe$/iu;
const LINES = /\r?\n/u;
const PROPOSAL_ENDPOINT = /(?:^|\/)(?:merge_requests|pulls)(?:\/|$)/u;
// Known discussion writes do not create a proposal or change its review state.
const DISCUSSION_ENDPOINT =
  /(?:^|\/)(?:merge_requests\/\d+\/(?:notes(?:\/\d+)?|discussions(?:\/[A-Za-z0-9_-]+(?:\/notes(?:\/\d+)?)?)?)|pulls\/\d+\/comments(?:\/\d+)?)\/?$/u;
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

const switches = new Set([
  "--draft",
  "--wip",
  "--ready",
  "-r",
  "--undo",
  "--yes",
  "-y",
  "--fill",
  "-f",
  "--fill-commit-body",
  "--fill-first",
  "--fill-verbose",
  "--no-editor",
]);
const values = new Set([
  "--repo",
  "-R",
  "--title",
  "-t",
  "--body",
  "--body-file",
  "-F",
  "--description",
  "-d",
  "--description-file",
  "--head",
  "-H",
  "--target-branch",
  "--base",
  "-b",
  "--source-branch",
  "-s",
  "--label",
  "-l",
  "--reviewer",
  "--assignee",
  "--milestone",
  "--add-label",
  "--remove-label",
]);

const parseOptions = (argv: readonly string[]) => {
  const options = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i] ?? "";
    if (switches.has(key) && !options.has(key)) {
      options.set(key, "");
    } else if (values.has(key) && !options.has(key) && i + 1 < argv.length) {
      options.set(key, argv[i + 1] ?? "");
      i += 1;
    } else {
      return refuse(
        "Use the explicit proposal publication options, with each flag and value separate. No proposal was changed."
      );
    }
  }
  return options;
};

const protectedProposalEndpoint = (endpoint: string) => {
  const path = endpoint.split(URL_SUFFIX, 1)[0] ?? "";
  return PROPOSAL_ENDPOINT.test(path) && !DISCUSSION_ENDPOINT.test(path);
};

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
  let fields = false;
  let positionalOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--" && !positionalOnly) {
      positionalOnly = true;
      continue;
    }
    if (positionalOnly || !arg.startsWith("-")) {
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
    fields ||= API_FIELDS.has(option.flag);
  }
  const [endpoint] = positionals;
  return endpoint && positionals.length === 1 && methods.length <= 1
    ? { endpoint, mutates: methods.length ? methods[0] !== "GET" : fields }
    : null;
};

const directApiPublication = (argv: readonly string[]) => {
  if (argv[0] !== "api") {
    return false;
  }
  const args = argv.slice(1);
  const request = apiRequest(args);
  return request
    ? request.mutates && protectedProposalEndpoint(request.endpoint)
    : args.some(protectedProposalEndpoint);
};

const willMarkReady = (cli: Forge, options: Map<string, string>) => {
  if (cli === "gh") {
    return !options.has("--undo");
  }
  if (options.has("--ready") || options.has("-r")) {
    return true;
  }
  if (options.has("--draft") || options.has("--wip")) {
    return false;
  }
  return ["--title", "-t", "--fill", "-f"].some((flag) => options.has(flag));
};

const readyPublication = (cli: Forge, rest: string[]): Publication | null => {
  // The explicit hosted number is the first positional; no implicit current branch.
  const [first, ...tail] = rest;
  const id = first && NUMBER.test(first) ? first : undefined;
  const options = parseOptions(id ? tail : rest);
  if (
    willMarkReady(cli, options) &&
    [
      "--target-branch",
      "--base",
      "-b",
      "--source-branch",
      "--head",
      "-s",
      "-H",
    ].some((flag) => options.has(flag))
  ) {
    return refuse(
      "Change the source or target while the proposal is still a draft, then verify coverage again before marking it ready."
    );
  }
  return willMarkReady(cli, options)
    ? { cli, ...(id ? { id } : {}), mode: "ready", options }
    : null;
};

const creationPublication = (
  cli: Forge,
  rest: string[]
): Publication | null => {
  const options = parseOptions(rest);
  if (
    cli === "glab" &&
    !(options.has("--draft") || options.has("--wip")) &&
    (options.has("--fill") || options.has("-f"))
  ) {
    return refuse(
      "Review-ready GitLab creation requires a previously pushed source and explicit title. --fill can push a different head."
    );
  }
  return options.has("--draft") || (cli === "glab" && options.has("--wip"))
    ? null
    : { cli, mode: "create", options };
};

const publication = (argv: readonly string[]): Publication | null => {
  const [bin = "", group, operation, ...rest] = argv;
  const cli = basename(bin).replace(EXE, "");
  if (cli !== "gh" && cli !== "glab") {
    return null;
  }
  if (directApiPublication(argv.slice(1))) {
    return refuse(
      "Use the controlled proposal create or mark-ready command so author coverage can be verified."
    );
  }
  const expectedGroup = cli === "gh" ? "pr" : "mr";
  if (group !== expectedGroup) {
    if (
      argv.includes(expectedGroup) &&
      argv.some((arg) =>
        ["create", "new", "for", "ready", "update"].includes(arg)
      )
    ) {
      return refuse(
        "Put the proposal subcommands before repository selector options."
      );
    }
    return null;
  }
  if (cli === "glab" && operation === "for") {
    return refuse(
      "Use explicit merge-request create or draft options so the source and target can be verified."
    );
  }
  if (operation === "create" || (cli === "glab" && operation === "new")) {
    return creationPublication(cli, rest);
  }
  if (operation === (cli === "gh" ? "ready" : "update")) {
    return readyPublication(cli, rest);
  }
  return null;
};

const once = (
  options: Map<string, string>,
  ...names: string[]
): string | null => {
  const present = names.filter((name) => options.has(name));
  const [key] = present;
  return key && present.length === 1 ? (options.get(key) ?? null) : null;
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
}

const runTarget = (
  request: Publication,
  inventory: RepositoryInventory,
  env: NodeJS.ProcessEnv
): Target => {
  const { currentCheckout: checkout, targetRemote: remote } =
    inventory.repository;
  const selected = inventory.repository.remoteBindings.find(
    (r) => r.name === remote
  );
  const matched =
    selected?.fetchUrls.length === 1 &&
    selected.pushUrls.length === 1 &&
    selected.fetchUrls[0] === selected.pushUrls[0]
      ? PROVIDER.exec(selected.fetchUrls[0] ?? "")
      : null;
  const host = matched?.[1];
  const fetchedPath = matched?.[2];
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
    !(host && path && remote && branch && BRANCH.test(branch)) ||
    (request.cli === "gh" ? host !== "github.com" : host !== "gitlab.com") ||
    [...GLAB_SELECTION_VARIABLES, "GH_HOST", "GH_REPO"].some(
      (key) => env[key] !== undefined
    )
  ) {
    return refuse(
      "Cannot bind proposal publication to this run's exact canonical target. Keep it a draft."
    );
  }
  const repo = once(request.options, "--repo", "-R");
  if (repo !== path && repo !== `https://${host}/${path}`) {
    return refuse(
      "Proposal publication requires the run's exact repository with --repo. No proposal was changed."
    );
  }
  return { branch, checkout, host, path, remote };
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
  const endpoint =
    request.cli === "glab"
      ? `projects/${encodeURIComponent(target.path)}/merge_requests/${id}`
      : `repos/${target.path}/pulls/${id}`;
  const read = spawnSync(
    request.cli,
    ["api", endpoint, "--hostname", target.host],
    {
      cwd: target.checkout,
      encoding: "utf8",
      env,
      maxBuffer: 1024 * 1024,
      timeout: FETCH,
    }
  );
  if (read.status !== 0) {
    return refuse(
      "Cannot verify the exact hosted proposal before marking it ready."
    );
  }
  try {
    const row = readObject(JSON.parse(read.stdout));
    if (request.cli === "glab") {
      if (
        row.iid === Number(id) &&
        row.state === "opened" &&
        row.target_branch === target.branch &&
        typeof row.target_project_id === "number" &&
        row.target_project_id === row.source_project_id
      ) {
        return {
          head: row.sha,
          proposalId: `gitlab:${target.path}!${id}`,
          source: row.source_branch,
        };
      }
    } else {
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
  const base = once(
    request.options,
    request.cli === "glab" ? "--target-branch" : "--base",
    "-b"
  );
  const source = once(
    request.options,
    request.cli === "glab" ? "--source-branch" : "--head",
    request.cli === "glab" ? "-s" : "-H"
  );
  if (base !== target.branch || !source || !BRANCH.test(source)) {
    return refuse(
      "Creating a review-ready proposal requires the exact target and source branch flags. To preserve incomplete work, use --draft."
    );
  }
  return { head: null, proposalId: null, source };
};

const readLiveRange = (target: Target, source: string) => {
  const baseRef = `refs/heads/${target.branch}`;
  const headRef = `refs/heads/${source}`;
  const remote = runGitRemote(
    target.checkout,
    ["ls-remote", "--refs", "--heads", "--", target.remote, baseRef, headRef],
    FETCH
  );
  const lines = remote.stdout.trim().split(LINES);
  const read = (ref: string) => {
    const matches = lines
      .map((line) => line.split("\t"))
      .filter(([, name]) => name === ref);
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
      "rev-parse",
      "--verify",
      `refs/remotes/${target.remote}/${target.branch}^{commit}`,
    ],
    true
  );
  if (local.exitCode || local.stdout.trim() !== base) {
    return refuse(
      "The proposal target moved. Fetch the exact target and rerun coverage before publishing."
    );
  }
  return { base, head };
};

export const guardProposalPublish = (
  argv: readonly string[],
  inventory: RepositoryInventory,
  env: NodeJS.ProcessEnv = process.env
): void => {
  const request = publication(argv);
  if (!request) {
    return;
  }
  const target = runTarget(request, inventory, env);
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
    const report = authorCoverage(target.checkout, range.base, range.head);
    if (
      report.status === "covered" ||
      (proposal.proposalId &&
        proposalWaiverCoversPublication(target.checkout, proposal.proposalId, {
          ...report,
          base: range.base,
        }))
    ) {
      return;
    }
    const gaps = report.outstanding
      .map((item) => `${item.sha} (${item.kind})`)
      .join(", ");
    return refuse(
      `Keep this proposal as a draft. Missing author coverage: ${gaps || report.status}. Run author attest on each named commit from its original session, or have the owner record an exact proposal waive-coverage for a historical gap.`
    );
  });
};
