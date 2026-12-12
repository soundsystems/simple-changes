import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { completeObjectId } from "./git-complete.ts";
import { sha256 } from "./hash.ts";
import { runGit } from "./process.ts";

const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const BUILD = /^[1-9]\d*$/u;
const PLATFORMS = ["ios", "android"] as const;
type Platform = (typeof PLATFORMS)[number];
type RecordValue = Record<string, unknown>;
const refuse = (reason: string): never => {
  throw new SimpleChangesError(
    `Paired mobile: ${reason}.`,
    EXIT_CODES.validation,
    { guard: "release-delivery-receipt-invalid" }
  );
};
const object = (data: unknown): RecordValue => {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return refuse("expected a record");
  }
  return data as RecordValue;
};
const string = (data: unknown, name: string): string => {
  if (typeof data !== "string" || data.trim() !== data || !data) {
    return refuse(`expected ${name}`);
  }
  return data;
};
const build = (record: RecordValue, key: Platform): string => {
  const number = string(object(record[key]).build, key);
  if (!BUILD.test(number)) {
    return refuse(`invalid ${key} build`);
  }
  return number;
};

const releaseIdentity = (repo: string, input: unknown) => {
  const head = completeObjectId(repo, "HEAD^{commit}");
  const raw = runGit(repo, ["show", `${head}:.simple-changelogs.json`], true);
  if (raw.exitCode !== 0) {
    return refuse("missing committed Simple Changelogs policy");
  }
  let policy: RecordValue;
  try {
    policy = object(JSON.parse(raw.stdout));
  } catch {
    return refuse("invalid committed Simple Changelogs policy");
  }
  if (
    policy.schemaVersion !== 1 ||
    policy.pairedMobile !== true ||
    policy.crossSurfaceVersioning === "shared" ||
    ![undefined, "mobile", "full"].includes(
      policy.distribution as string | undefined
    )
  ) {
    return refuse("not opted in to paired mobile");
  }
  const sidecar = object(input);
  const mobile = object(sidecar.mobile);
  const version = string(mobile.version, "public mobile version");
  const sourceCommit = string(mobile.sourceCommit, "source commit");
  if (
    sidecar.feature !== "paired-mobile-v1" ||
    sidecar.web !== "independent" ||
    mobile.mode !== "paired" ||
    !VERSION.test(version) ||
    sourceCommit !== head
  ) {
    return refuse("missing, unsupported or stale companion handoff");
  }
  const identity = {
    android: build(mobile, "android"),
    ios: build(mobile, "ios"),
    sourceCommit,
    version,
  };
  return { ...identity, releaseId: sha256(JSON.stringify(identity)) };
};

const states = ["built", "submitted", "approved", "live"] as const;
type State = (typeof states)[number];
type Release = ReturnType<typeof releaseIdentity>;
const platformState = (
  release: Release,
  record: RecordValue,
  platform: Platform
): State => {
  const item = object(record[platform]);
  if (
    item.sourceCommit !== release.sourceCommit ||
    item.version !== release.version ||
    item.build !== release[platform]
  ) {
    return refuse(
      `${platform} evidence is not for this exact build, source and version`
    );
  }
  const state = string(item.status, "store status") as State;
  if (!states.includes(state)) {
    return refuse("unknown store status");
  }
  string(item.receipt, `${platform} evidence reference`);
  return state;
};

const verifyException = (
  release: Release,
  raw: unknown,
  state: Record<Platform, State>
) => {
  const exception = object(raw);
  const { platform } = exception;
  if (
    (platform !== "ios" && platform !== "android") ||
    exception.releaseId !== release.releaseId ||
    exception.urgent !== true ||
    exception.approved !== true
  ) {
    return refuse("expected an explicit urgent exception for this exact pair");
  }
  const other = platform === "ios" ? "android" : "ios";
  if (
    !["approved", "live"].includes(state[platform]) ||
    ["approved", "live"].includes(state[other])
  ) {
    return refuse("exception must identify the only approved or live store");
  }
  return {
    approvedBy: string(exception.approvedBy, "approver"),
    catchUp: string(exception.catchUp, "catch-up plan"),
    outstanding: other,
    platform: platform as Platform,
    reason: string(exception.reason, "exception reason"),
  };
};

// Read-only. The controller still verifies authorization, remote evidence,
// rollback and review before invoking a provider. This is not a store adapter.
export const pairedMobileDecision = (
  repo: string,
  handoff: unknown,
  evidence?: unknown
) => {
  const release = releaseIdentity(repo, handoff);
  const result = { release, web: "independent", writeAuthorized: false };
  if (evidence === undefined) {
    return { ...result, action: "collect-build-evidence", complete: false };
  }
  const records = object(evidence);
  const state = {
    android: platformState(release, records, "android"),
    ios: platformState(release, records, "ios"),
  };
  const statuses = PLATFORMS.map((p) => state[p]);
  const context = { ...result, state };
  if (statuses.every((s) => s === "live")) {
    return { ...context, action: "complete", complete: true };
  }
  if (statuses.every((s) => s === "approved" || s === "live")) {
    return { ...context, action: "release-pair", complete: false };
  }
  if (records.exception !== undefined) {
    const exception = verifyException(release, records.exception, state);
    return {
      ...context,
      action:
        state[exception.platform] === "live" ? "catch-up" : "urgent-split",
      complete: false,
      exception,
    };
  }
  if (statuses.includes("live")) {
    return {
      ...context,
      action: "investigate-unapproved-split",
      complete: false,
    };
  }
  if (statuses.every((s) => s === "built")) {
    return { ...context, action: "submit-pair", complete: false };
  }
  return {
    ...context,
    action: "hold",
    complete: false,
    missingSubmission: PLATFORMS.filter((p) => state[p] === "built"),
  };
};
