import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import { ensureStateDirectory } from "./git-location.ts";
import { CURRENT_GUIDANCE_VERSION } from "./guidance-updates.ts";
import { sha256 } from "./hash.ts";
import { assertNoSymlinkAncestors } from "./path-safety.ts";
import { validateSchema } from "./schema.ts";
import { installSetupFile } from "./setup-transaction.ts";
import type { PolicySource, RepoPolicy, RepositoryKind } from "./types.ts";

export const DEFAULT_POLICY: RepoPolicy = {
  changelogHandling: "preserve-and-report",
  concurrentWork: "allow-claimed",
  defaultFinish: "open-change-request",
  gitPushAuthorization: "ask",
  guidance: {
    disposition: "accepted",
    version: CURRENT_GUIDANCE_VERSION,
  },
  handoffTiming: "confirm-ready",
  migrationHandling: "ask-after-review",
  migrationTargets: [],
  productionDeploy: "ask",
  proposalScheduling: "balanced",
  proposalSignatures: "agent-and-version",
  questions: "blocking-only",
  review: "repository-policy",
  schemaVersion: 1,
  shippingMode: "standard",
  uiArtifactVersioning: "repository-convention",
};

/** Worktree archives are kept this long unless the policy says otherwise. */
export const DEFAULT_ARCHIVE_RETENTION_DAYS = 14;
/** Worktree archives together stay under this size unless the policy says otherwise. */
export const DEFAULT_ARCHIVE_TOTAL_BYTES = 2 * 1024 ** 3;
const ARCHIVE_RETENTION_MAX_DAYS = 3650;
const ARCHIVE_TOTAL_MIN_BYTES = 1024 ** 2;
const ARCHIVE_TOTAL_MAX_BYTES = 1024 ** 4;

export interface ArchiveRetentionPolicy {
  days: number;
  /** Which settings were not usable and fell back to the default. */
  fallbacks: string[];
  maxTotalBytes: number;
}

const retentionValue = (
  value: unknown,
  minimum: number,
  maximum: number
): number | null =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= minimum &&
  value <= maximum
    ? value
    : null;

/**
 * The archive retention a policy asks for, with safe fallback: a value that
 * is not a whole number in range (0, a negative number, a fraction, a
 * string) falls back to the default and is named in `fallbacks`, so a
 * mistake in the policy file never shortens retention to nothing.
 */
export const archiveRetentionPolicy = (
  policy: Pick<RepoPolicy, "archiveRetention">
): ArchiveRetentionPolicy => {
  const setting = policy.archiveRetention ?? {};
  const fallbacks: string[] = [];
  const days = retentionValue(setting.days, 1, ARCHIVE_RETENTION_MAX_DAYS);
  if (days === null && setting.days !== undefined) {
    fallbacks.push(
      `archiveRetention.days ${JSON.stringify(setting.days)} is not a whole number from 1 to ${ARCHIVE_RETENTION_MAX_DAYS}; using ${DEFAULT_ARCHIVE_RETENTION_DAYS}`
    );
  }
  const maxTotalBytes = retentionValue(
    setting.maxTotalBytes,
    ARCHIVE_TOTAL_MIN_BYTES,
    ARCHIVE_TOTAL_MAX_BYTES
  );
  if (maxTotalBytes === null && setting.maxTotalBytes !== undefined) {
    fallbacks.push(
      `archiveRetention.maxTotalBytes ${JSON.stringify(setting.maxTotalBytes)} is not a whole number from ${ARCHIVE_TOTAL_MIN_BYTES} to ${ARCHIVE_TOTAL_MAX_BYTES}; using ${DEFAULT_ARCHIVE_TOTAL_BYTES}`
    );
  }
  return {
    days: days ?? DEFAULT_ARCHIVE_RETENTION_DAYS,
    fallbacks,
    maxTotalBytes: maxTotalBytes ?? DEFAULT_ARCHIVE_TOTAL_BYTES,
  };
};

type StoredRepoPolicy = Omit<
  RepoPolicy,
  | "changelogHandling"
  | "guidance"
  | "gitPushAuthorization"
  | "handoffTiming"
  | "migrationHandling"
  | "migrationTargets"
  | "proposalScheduling"
  | "proposalSignatures"
  | "shippingMode"
  | "uiArtifactVersioning"
> & {
  changelogHandling?: RepoPolicy["changelogHandling"];
  guidance: {
    disposition?: RepoPolicy["guidance"]["disposition"];
    version: number;
  };
  gitPushAuthorization?: RepoPolicy["gitPushAuthorization"];
  handoffTiming?: RepoPolicy["handoffTiming"];
  migrationHandling?: RepoPolicy["migrationHandling"];
  migrationTargets?: RepoPolicy["migrationTargets"];
  proposalScheduling?: RepoPolicy["proposalScheduling"];
  proposalSignatures?: RepoPolicy["proposalSignatures"];
  shippingMode?: RepoPolicy["shippingMode"];
  uiArtifactVersioning?: RepoPolicy["uiArtifactVersioning"];
};

interface PersonalPolicyPathOptions {
  environment?: Record<string, string | undefined>;
  homeDirectory?: string;
  platform?: NodeJS.Platform;
}

interface LoadPolicyOptions {
  commonGitDirectory?: string;
  personalPolicyPath?: string;
}

export interface LoadedPolicy {
  path: string | null;
  source: PolicySource;
  trust: "not-required" | "trusted" | "untrusted";
  value: RepoPolicy;
}

interface RepositoryPolicyTrustReceipt {
  approvedBy: string;
  createdAt: string;
  policyDigest: string;
  policyPath: string;
  reason: string;
  repository: string;
  schemaVersion: 1;
}

const repositoryPolicyTrustPath = (commonGitDirectory: string): string =>
  assertNoSymlinkAncestors(
    commonGitDirectory,
    "simple-changes/policy-trust.json"
  );

/**
 * Primary-relative paths whose exact bytes carry repository policy: the
 * policy file itself, and any path inside the checkout that the private
 * trust receipt binds by digest. Rewriting one of these undoes approved
 * policy or invalidates its trust receipt, so cleanup that would rewrite
 * primary paths treats them as consequential. A receipt that cannot be
 * read adds nothing; the policy file is always included.
 */
export const trustBoundPolicyPaths = (
  primaryCheckout: string,
  commonGitDirectory: string
): string[] => {
  const paths = new Set([".simple-changes.json"]);
  try {
    const receipt = JSON.parse(
      readFileSync(repositoryPolicyTrustPath(commonGitDirectory), "utf8")
    ) as { policyPath?: unknown };
    if (typeof receipt.policyPath === "string") {
      const bound = relative(realpathSync(primaryCheckout), receipt.policyPath);
      if (
        bound &&
        bound !== ".." &&
        !bound.startsWith(`..${sep}`) &&
        !isAbsolute(bound)
      ) {
        paths.add(bound.split(sep).join("/"));
      }
    }
  } catch {
    // The policy file alone stays consequential.
  }
  return [...paths].sort();
};

const requiresRepositoryTrust = (policy: RepoPolicy): boolean =>
  policy.gitPushAuthorization === "configure-harness" ||
  policy.productionDeploy === "allow" ||
  policy.shippingMode !== "standard" ||
  policy.migrationHandling.startsWith("auto-apply-");

const withoutUntrustedConsequentialAuthority = (
  policy: RepoPolicy
): RepoPolicy => ({
  ...policy,
  gitPushAuthorization:
    policy.gitPushAuthorization === "configure-harness"
      ? "ask"
      : policy.gitPushAuthorization,
  migrationHandling: policy.migrationHandling.startsWith("auto-apply-")
    ? "ask-after-review"
    : policy.migrationHandling,
  migrationTargets: policy.migrationHandling.startsWith("auto-apply-")
    ? []
    : policy.migrationTargets,
  productionDeploy:
    policy.productionDeploy === "allow" ? "ask" : policy.productionDeploy,
  shippingMode: "standard",
});

const assertReadablePolicyFile = (path: string): void => {
  const status = lstatSync(path);
  if (status.isSymbolicLink() || !status.isFile()) {
    throw new SimpleChangesError(
      `Refusing to load a policy that is not a regular file: ${path}`,
      EXIT_CODES.unsafe,
      { guard: "policy-not-regular" }
    );
  }
};

const parsePolicyText = (text: string): RepoPolicy => {
  const parsed = JSON.parse(text) as unknown;
  const validated = validateSchema<StoredRepoPolicy>("repo-policy", parsed);
  return {
    ...validated,
    changelogHandling:
      validated.changelogHandling ?? DEFAULT_POLICY.changelogHandling,
    gitPushAuthorization:
      validated.gitPushAuthorization ?? DEFAULT_POLICY.gitPushAuthorization,
    guidance: {
      disposition: validated.guidance.disposition ?? "accepted",
      version: validated.guidance.version,
    },
    handoffTiming: validated.handoffTiming ?? DEFAULT_POLICY.handoffTiming,
    migrationHandling:
      validated.migrationHandling ?? DEFAULT_POLICY.migrationHandling,
    migrationTargets:
      validated.migrationTargets ?? DEFAULT_POLICY.migrationTargets,
    proposalScheduling:
      validated.proposalScheduling ?? DEFAULT_POLICY.proposalScheduling,
    proposalSignatures:
      validated.proposalSignatures ?? DEFAULT_POLICY.proposalSignatures,
    shippingMode: validated.shippingMode ?? DEFAULT_POLICY.shippingMode,
    uiArtifactVersioning:
      validated.uiArtifactVersioning ?? DEFAULT_POLICY.uiArtifactVersioning,
  };
};

const parsePolicyFile = (path: string): RepoPolicy => {
  assertReadablePolicyFile(path);
  return parsePolicyText(readFileSync(path, "utf8"));
};

export const resolvePersonalPolicyPath = (
  options: PersonalPolicyPathOptions = {}
): string => {
  const environment = options.environment ?? process.env;
  const homeDirectory = options.homeDirectory ?? homedir();
  const platform = options.platform ?? process.platform;
  const configuredDirectory =
    environment.SIMPLE_CHANGES_CONFIG_DIR?.trim() ||
    environment.XDG_CONFIG_HOME?.trim();
  if (configuredDirectory) {
    return resolve(configuredDirectory, "simple-changes", "preferences.json");
  }
  if (platform === "win32" && environment.APPDATA?.trim()) {
    return resolve(environment.APPDATA, "simple-changes", "preferences.json");
  }
  const configurationDirectory =
    platform === "darwin"
      ? resolve(homeDirectory, "Library", "Application Support")
      : resolve(homeDirectory, ".config");
  return resolve(configurationDirectory, "simple-changes", "preferences.json");
};

const assertWritablePolicyPath = (path: string): void => {
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new SimpleChangesError(
      `Refusing to replace a policy symlink: ${path}`,
      EXIT_CODES.unsafe,
      { guard: "policy-not-regular" }
    );
  }
};

const replacePolicyFileText = (
  path: string,
  text: string,
  privateFile: boolean
): void => {
  assertWritablePolicyPath(path);
  const directory = dirname(path);
  mkdirSync(directory, {
    mode: privateFile ? 0o700 : 0o755,
    recursive: true,
  });
  const temporaryPath = resolve(
    directory,
    `.${randomUUID()}.simple-changes.tmp`
  );
  writeFileSync(temporaryPath, text, {
    encoding: "utf8",
    flag: "wx",
    mode: privateFile ? 0o600 : 0o644,
  });
  try {
    installSetupFile(temporaryPath, path);
  } catch (error) {
    if (existsSync(temporaryPath)) {
      unlinkSync(temporaryPath);
    }
    throw error;
  }
};

export const writePolicyFile = (
  path: string,
  policy: RepoPolicy,
  privateFile = false
): void => {
  const validated = validateSchema<RepoPolicy>("repo-policy", policy);
  replacePolicyFileText(
    path,
    `${JSON.stringify(validated, null, 2)}\n`,
    privateFile
  );
  const persisted = validateSchema<RepoPolicy>(
    "repo-policy",
    JSON.parse(readFileSync(path, "utf8")) as unknown
  );
  if (JSON.stringify(persisted) !== JSON.stringify(validated)) {
    throw new SimpleChangesError(
      `Policy verification failed after writing: ${path}`,
      EXIT_CODES.validation,
      { guard: "policy-verify-failed" }
    );
  }
};

/**
 * Setup rebuilds a policy from its answers and never asks about `execGuard`,
 * `refusalLog`, or `repositoryKind`, so a rewrite keeps the values already
 * saved in that same file, unchanged.
 */
export const withSavedUnaskedSettings = (
  path: string,
  policy: RepoPolicy
): RepoPolicy => {
  if (!existsSync(path)) {
    return policy;
  }
  const { execGuard, refusalLog, repositoryKind } = parsePolicyFile(path);
  return {
    ...policy,
    ...(execGuard ? { execGuard } : {}),
    ...(refusalLog ? { refusalLog } : {}),
    ...(repositoryKind ? { repositoryKind } : {}),
  };
};

/**
 * The repository kind the repository's own `.simple-changes.json` names, or
 * null when it names none or the policy came from anywhere else. Null keeps
 * today's inferred behavior.
 */
export const repositoryKindOf = (
  policy: Pick<LoadedPolicy, "source" | "value">
): RepositoryKind | null =>
  policy.source === "repository" ? (policy.value.repositoryKind ?? null) : null;

const JSON_WHITESPACE = new Set([" ", "\t", "\n", "\r"]);
const JSON_SCALAR_DELIMITERS = new Set([",", "}", "]", ...JSON_WHITESPACE]);

interface JsonMemberSpan {
  key: string;
  keyEnd: number;
  keyStart: number;
  valueEnd: number;
  valueStart: number;
}

interface TextEdit {
  end: number;
  start: number;
  text: string;
}

const unlocatedGuidance = (): SimpleChangesError =>
  new SimpleChangesError(
    "Cannot locate the guidance fields in the saved policy text; nothing was written.",
    EXIT_CODES.validation,
    { guard: "policy-text-unparsed" }
  );

const skipJsonWhitespace = (text: string, start: number): number => {
  let cursor = start;
  while (JSON_WHITESPACE.has(text.charAt(cursor))) {
    cursor += 1;
  }
  return cursor;
};

const jsonStringEnd = (text: string, start: number): number => {
  if (text.charAt(start) !== '"') {
    throw unlocatedGuidance();
  }
  let cursor = start + 1;
  while (cursor < text.length) {
    const character = text.charAt(cursor);
    if (character === '"') {
      return cursor + 1;
    }
    cursor += character === "\\" ? 2 : 1;
  }
  throw unlocatedGuidance();
};

const jsonContainerEnd = (text: string, start: number): number => {
  let depth = 0;
  let cursor = start;
  while (cursor < text.length) {
    const character = text.charAt(cursor);
    if (character === '"') {
      cursor = jsonStringEnd(text, cursor);
      continue;
    }
    if (character === "{" || character === "[") {
      depth += 1;
    } else if (character === "}" || character === "]") {
      depth -= 1;
      if (depth === 0) {
        return cursor + 1;
      }
    }
    cursor += 1;
  }
  throw unlocatedGuidance();
};

const jsonValueEnd = (text: string, start: number): number => {
  const opening = text.charAt(start);
  if (opening === '"') {
    return jsonStringEnd(text, start);
  }
  if (opening === "{" || opening === "[") {
    return jsonContainerEnd(text, start);
  }
  let cursor = start;
  while (
    cursor < text.length &&
    !JSON_SCALAR_DELIMITERS.has(text.charAt(cursor))
  ) {
    cursor += 1;
  }
  if (cursor === start) {
    throw unlocatedGuidance();
  }
  return cursor;
};

/** Source spans of each member of the JSON object that opens at `start`. */
const jsonObjectMembers = (text: string, start: number): JsonMemberSpan[] => {
  if (text.charAt(start) !== "{") {
    throw unlocatedGuidance();
  }
  const members: JsonMemberSpan[] = [];
  let cursor = skipJsonWhitespace(text, start + 1);
  if (text.charAt(cursor) === "}") {
    return members;
  }
  while (cursor < text.length) {
    const keyStart = cursor;
    const keyEnd = jsonStringEnd(text, keyStart);
    const colon = skipJsonWhitespace(text, keyEnd);
    if (text.charAt(colon) !== ":") {
      throw unlocatedGuidance();
    }
    const valueStart = skipJsonWhitespace(text, colon + 1);
    const valueEnd = jsonValueEnd(text, valueStart);
    members.push({
      key: JSON.parse(text.slice(keyStart, keyEnd)) as string,
      keyEnd,
      keyStart,
      valueEnd,
      valueStart,
    });
    const separator = skipJsonWhitespace(text, valueEnd);
    if (text.charAt(separator) === "}") {
      return members;
    }
    if (text.charAt(separator) !== ",") {
      throw unlocatedGuidance();
    }
    cursor = skipJsonWhitespace(text, separator + 1);
  }
  throw unlocatedGuidance();
};

// JSON.parse keeps the last duplicate, so edit the member it actually reads.
const lastJsonMember = (
  members: JsonMemberSpan[],
  key: string
): JsonMemberSpan | undefined =>
  members.filter((member) => member.key === key).at(-1);

const applyTextEdits = (text: string, edits: TextEdit[]): string =>
  [...edits]
    .sort((left, right) => right.start - left.start)
    .reduce(
      (current, edit) =>
        `${current.slice(0, edit.start)}${edit.text}${current.slice(edit.end)}`,
      text
    );

// A missing `disposition` goes before the first guidance member in the
// object's own spacing: its line break and indent when it spans lines,
// otherwise the space style of its `key: value` separator.
const dispositionInsertion = (
  text: string,
  guidanceStart: number,
  firstMember: JsonMemberSpan,
  version: JsonMemberSpan,
  dispositionText: string
): TextEdit => {
  const keySeparator = text.slice(version.keyEnd, version.valueStart);
  const leading = text.slice(guidanceStart + 1, firstMember.keyStart);
  const memberSeparator = leading || (keySeparator.endsWith(" ") ? " " : "");
  return {
    end: firstMember.keyStart,
    start: firstMember.keyStart,
    text: `"disposition"${keySeparator}${dispositionText},${memberSeparator}`,
  };
};

const expectedAcknowledgedPolicy = (
  saved: Record<string, unknown>,
  guidance: RepoPolicy["guidance"]
): Record<string, unknown> => {
  const savedGuidance = saved.guidance as Record<string, unknown>;
  return {
    ...saved,
    guidance: Object.hasOwn(savedGuidance, "disposition")
      ? { ...savedGuidance, ...guidance }
      : {
          disposition: guidance.disposition,
          ...savedGuidance,
          version: guidance.version,
        },
  };
};

/**
 * Returns saved policy `text` with only the `guidance` member's `disposition`
 * and `version` values replaced, the bytes a careful hand edit would produce.
 * Every other byte is kept, including key order, formatting, and settings an
 * untrusted repository policy cannot exercise on this clone. It throws unless
 * the result parses to the saved object with only those two values changed.
 */
export const withAcknowledgedGuidanceText = (
  text: string,
  guidance: RepoPolicy["guidance"]
): string => {
  const saved = JSON.parse(text) as Record<string, unknown>;
  const guidanceMember = lastJsonMember(
    jsonObjectMembers(text, skipJsonWhitespace(text, 0)),
    "guidance"
  );
  if (!guidanceMember) {
    throw unlocatedGuidance();
  }
  const guidanceMembers = jsonObjectMembers(text, guidanceMember.valueStart);
  const version = lastJsonMember(guidanceMembers, "version");
  const disposition = lastJsonMember(guidanceMembers, "disposition");
  const [firstMember] = guidanceMembers;
  if (!(version && firstMember)) {
    throw unlocatedGuidance();
  }
  const dispositionText = JSON.stringify(guidance.disposition);
  const edits: TextEdit[] = [
    {
      end: version.valueEnd,
      start: version.valueStart,
      text: String(guidance.version),
    },
    disposition
      ? {
          end: disposition.valueEnd,
          start: disposition.valueStart,
          text: dispositionText,
        }
      : dispositionInsertion(
          text,
          guidanceMember.valueStart,
          firstMember,
          version,
          dispositionText
        ),
  ];
  const edited = applyTextEdits(text, edits);
  if (
    JSON.stringify(JSON.parse(edited)) !==
    JSON.stringify(expectedAcknowledgedPolicy(saved, guidance))
  ) {
    throw unlocatedGuidance();
  }
  return edited;
};

export const loadPersonalPolicy = (
  personalPolicyPath = resolvePersonalPolicyPath()
): LoadedPolicy => {
  if (existsSync(personalPolicyPath)) {
    return {
      path: personalPolicyPath,
      source: "user",
      trust: "not-required",
      value: parsePolicyFile(personalPolicyPath),
    };
  }
  return {
    path: null,
    source: "default",
    trust: "not-required",
    value: DEFAULT_POLICY,
  };
};

const trustedRepositoryPolicy = (
  primaryCheckout: string,
  policyPath: string,
  commonGitDirectory: string | undefined
): boolean => {
  if (!commonGitDirectory) {
    return false;
  }
  const receiptPath = repositoryPolicyTrustPath(commonGitDirectory);
  if (!existsSync(receiptPath)) {
    return false;
  }
  try {
    assertReadablePolicyFile(receiptPath);
    if (process.platform !== "win32" && statSync(receiptPath).mode % 64 !== 0) {
      return false;
    }
    const receipt = JSON.parse(
      readFileSync(receiptPath, "utf8")
    ) as RepositoryPolicyTrustReceipt;
    return (
      receipt.schemaVersion === 1 &&
      Boolean(receipt.approvedBy.trim()) &&
      Boolean(receipt.reason.trim()) &&
      receipt.repository === realpathSync(primaryCheckout) &&
      receipt.policyPath === realpathSync(policyPath) &&
      receipt.policyDigest === sha256(readFileSync(policyPath, "utf8"))
    );
  } catch {
    return false;
  }
};

export const writeRepositoryPolicyTrustReceipt = (
  primaryCheckout: string,
  commonGitDirectory: string,
  approvedBy: string,
  reason: string
): string => {
  const policyPath = resolve(primaryCheckout, ".simple-changes.json");
  if (!(approvedBy.trim() && reason.trim())) {
    throw new SimpleChangesError(
      "Repository policy trust requires an approver and reason.",
      EXIT_CODES.usage
    );
  }
  if (!existsSync(policyPath)) {
    throw new SimpleChangesError(
      `Repository policy does not exist: ${policyPath}`,
      EXIT_CODES.validation,
      { guard: "policy-missing" }
    );
  }
  assertReadablePolicyFile(policyPath);
  const receipt: RepositoryPolicyTrustReceipt = {
    approvedBy: approvedBy.trim(),
    createdAt: new Date().toISOString(),
    policyDigest: sha256(readFileSync(policyPath, "utf8")),
    policyPath: realpathSync(policyPath),
    reason: reason.trim(),
    repository: realpathSync(primaryCheckout),
    schemaVersion: 1,
  };
  const receiptPath = repositoryPolicyTrustPath(commonGitDirectory);
  ensureStateDirectory(commonGitDirectory, dirname(receiptPath));
  if (existsSync(receiptPath)) {
    const status = lstatSync(receiptPath);
    if (status.isSymbolicLink() || !status.isFile()) {
      throw new SimpleChangesError(
        `Refusing to replace a policy trust receipt that is not a regular file: ${receiptPath}`,
        EXIT_CODES.unsafe,
        { guard: "policy-not-regular" }
      );
    }
  }
  const temporaryPath = resolve(
    dirname(receiptPath),
    `.${randomUUID()}.policy-trust.tmp`
  );
  writeFileSync(temporaryPath, `${JSON.stringify(receipt, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  try {
    installSetupFile(temporaryPath, receiptPath);
  } catch (error) {
    if (existsSync(temporaryPath)) {
      unlinkSync(temporaryPath);
    }
    throw error;
  }
  return receiptPath;
};

/** Where an acknowledgement is saved, and where a repository's receipt lives. */
export type GuidanceAcknowledgementTarget =
  | { source: "user" }
  | {
      commonGitDirectory: string;
      primaryCheckout: string;
      source: "repository";
    };

/** A repository acknowledgement target, which carries its receipt location. */
export type RepositoryAcknowledgementTarget = Extract<
  GuidanceAcknowledgementTarget,
  { source: "repository" }
>;

const isMissingFile = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

// Whether the receipt names these exact bytes. It reads only the receipt, so
// nothing that happens to the policy path can hide a match, and a receipt that
// exists but cannot be read counts as a match: a failure only ever refuses.
const trustReceiptMayBind = (
  commonGitDirectory: string,
  policyText: string
): boolean => {
  const receiptPath = repositoryPolicyTrustPath(commonGitDirectory);
  try {
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as {
      policyDigest?: unknown;
    };
    return receipt.policyDigest === sha256(policyText);
  } catch (error) {
    return !isMissingFile(error);
  }
};

/**
 * Whether writing `edited` could leave the repository policy trusted: it
 * requests consequential authority and the receipt may bind exactly those
 * bytes. Only setup may lift reduced authority, so the writer never writes
 * such bytes. That holds whatever the write replaces, including bytes changed
 * concurrently since they were read, and a check that cannot complete counts
 * against the write, never for it.
 */
export const acknowledgementCouldRestoreTrust = (
  edited: string,
  target: RepositoryAcknowledgementTarget
): boolean =>
  requiresRepositoryTrust(parsePolicyText(edited)) &&
  trustReceiptMayBind(target.commonGitDirectory, edited);

// Refuses rather than replace policy bytes that changed after they were read,
// including a policy removed meanwhile, which the rename would recreate.
const assertPolicyUnchanged = (path: string, saved: Buffer): void => {
  let current: Buffer | null = null;
  try {
    assertReadablePolicyFile(path);
    current = readFileSync(path);
  } catch {
    current = null;
  }
  if (!current?.equals(saved)) {
    throw new SimpleChangesError(
      `The policy changed while the guidance acknowledgement was being recorded; nothing was written: ${path}`,
      EXIT_CODES.validation,
      { guard: "policy-changed" }
    );
  }
};

/**
 * Records a guidance acknowledgement in the saved policy file itself. The
 * loaded policy is default-filled and, for an unconfirmed repository policy,
 * trust-reduced, so it is never written back: only the guidance values change.
 * This neither creates nor renews a repository trust receipt; changing the
 * bytes leaves an existing receipt unmatched, exactly as any other edit does.
 * An edit that would instead make a stale receipt match again, raising an
 * unconfirmed repository policy to trusted, is refused with nothing written,
 * and an acknowledgement already recorded writes nothing at all.
 */
export const writeGuidanceAcknowledgement = (
  path: string,
  guidance: RepoPolicy["guidance"],
  target: GuidanceAcknowledgementTarget
): boolean => {
  assertReadablePolicyFile(path);
  const saved = readFileSync(path);
  const text = saved.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(saved)) {
    throw new SimpleChangesError(
      `Refusing to rewrite a policy that is not valid UTF-8: ${path}`,
      EXIT_CODES.validation,
      { guard: "policy-not-utf8" }
    );
  }
  const edited = withAcknowledgedGuidanceText(text, guidance);
  parsePolicyText(edited);
  // Already recorded: replacing the file could only undo a concurrent edit.
  if (edited === text) {
    return false;
  }
  if (
    target.source === "repository" &&
    acknowledgementCouldRestoreTrust(edited, target)
  ) {
    throw new SimpleChangesError(
      `Refusing to acknowledge the guidance update in ${path}: the trust receipt for an earlier copy of this policy matches the result or cannot be read, so writing it could re-enable consequential settings without confirmation. Nothing was written. Run \`simple-changes setup\` to confirm this repository policy; setup also records the current guidance.`,
      EXIT_CODES.unsafe,
      { guard: "policy-trust-unsafe" }
    );
  }
  assertPolicyUnchanged(path, saved);
  replacePolicyFileText(path, edited, target.source === "user");
  if (readFileSync(path, "utf8") !== edited) {
    throw new SimpleChangesError(
      `Policy verification failed after writing: ${path}`,
      EXIT_CODES.validation,
      { guard: "policy-verify-failed" }
    );
  }
  return true;
};

export const loadPolicy = (
  primaryCheckout: string,
  options: LoadPolicyOptions = {}
): LoadedPolicy => {
  const policyPath = resolve(primaryCheckout, ".simple-changes.json");
  if (existsSync(policyPath)) {
    const value = parsePolicyFile(policyPath);
    const consequential = requiresRepositoryTrust(value);
    const trusted =
      !consequential ||
      trustedRepositoryPolicy(
        primaryCheckout,
        policyPath,
        options.commonGitDirectory
      );
    let trust: LoadedPolicy["trust"] = "not-required";
    if (consequential) {
      trust = trusted ? "trusted" : "untrusted";
    }
    return {
      path: policyPath,
      source: "repository",
      trust,
      value: trusted ? value : withoutUntrustedConsequentialAuthority(value),
    };
  }
  const personalPolicyPath =
    options.personalPolicyPath ?? resolvePersonalPolicyPath();
  return loadPersonalPolicy(personalPolicyPath);
};

/** What became of this invocation's `--policy-request`. */
export interface PolicyRequestReport {
  reason: string;
  /** `applied` only when no repository or personal policy is saved. */
  status: "applied" | "ignored";
}

const POLICY_REQUEST_KEYS = Object.keys(DEFAULT_POLICY);

const policyRequestError = (detail: string): SimpleChangesError =>
  new SimpleChangesError(
    `--policy-request is invalid: ${detail}. Pass the \`policy\` object that run-only \`setup\` printed, unchanged.`,
    EXIT_CODES.usage
  );

/**
 * Parses and validates `--policy-request`: the complete `policy` object a
 * run-only `setup` printed, as JSON or @path. It is checked against the
 * repository policy schema and the current guidance version before any other
 * input is read, so an invalid or stale request is a usage error that changes
 * nothing. A valid one is the policy layer for one invocation and is never
 * written.
 */
export const parsePolicyRequest = (text: string): RepoPolicy => {
  let parsed: unknown;
  try {
    const source = text.startsWith("@")
      ? new TextDecoder("utf-8", { fatal: true }).decode(
          readFileSync(resolve(text.slice(1)))
        )
      : text;
    parsed = JSON.parse(source) as unknown;
  } catch (error) {
    throw SimpleChangesError.withCause(
      `--policy-request must be JSON or @path to a JSON file: ${(error as Error).message}`,
      EXIT_CODES.usage,
      error
    );
  }
  let validated: StoredRepoPolicy &
    Pick<RepoPolicy, "execGuard" | "refusalLog" | "repositoryKind">;
  try {
    validated = validateSchema<StoredRepoPolicy>("repo-policy", parsed);
  } catch (error) {
    throw policyRequestError((error as Error).message);
  }
  // Only a complete object is setup's own output; a partial one would be
  // filled from defaults the user never confirmed.
  const missing = POLICY_REQUEST_KEYS.filter((key) => !(key in validated));
  if (missing.length > 0 || validated.guidance.disposition === undefined) {
    throw policyRequestError(
      `it lacks ${[...missing, ...(validated.guidance.disposition === undefined ? ["guidance.disposition"] : [])].join(", ")}`
    );
  }
  // The command guard belongs to a saved repository policy only.
  if (validated.execGuard !== undefined) {
    throw policyRequestError("execGuard can only be saved repository policy");
  }
  if (validated.repositoryKind !== undefined) {
    throw policyRequestError(
      "repositoryKind can only be saved repository policy"
    );
  }
  if (validated.refusalLog !== undefined) {
    throw policyRequestError("refusalLog can only be saved repository policy");
  }
  if (validated.guidance.version !== CURRENT_GUIDANCE_VERSION) {
    throw policyRequestError(
      `it records guidance ${validated.guidance.version}, not the current ${CURRENT_GUIDANCE_VERSION}; run setup again`
    );
  }
  return validated as RepoPolicy;
};

/**
 * Layers a validated `--policy-request` under the saved policies. A saved
 * repository or personal policy always wins and the request is reported as
 * ignored. Otherwise the request applies with source `request`, and like an
 * unconfirmed repository policy it is never trusted with consequential
 * authority: push configuration, production deploy, shipping mode, and
 * automatic migration apply fall back to their safe values.
 */
export const applyPolicyRequest = (
  loaded: LoadedPolicy,
  request: RepoPolicy | null
): { policy: LoadedPolicy; report: PolicyRequestReport | null } => {
  if (request === null) {
    return { policy: loaded, report: null };
  }
  if (loaded.source !== "default") {
    return {
      policy: loaded,
      report: {
        reason: `The saved ${loaded.source === "repository" ? "repository" : "personal"} policy at ${loaded.path} applies; the run-only request was ignored and cannot override or loosen it.`,
        status: "ignored",
      },
    };
  }
  const consequential = requiresRepositoryTrust(request);
  return {
    policy: {
      path: null,
      source: "request",
      trust: consequential ? "untrusted" : "not-required",
      value: consequential
        ? withoutUntrustedConsequentialAuthority(request)
        : request,
    },
    report: {
      reason: consequential
        ? "This run's setup answers apply for this invocation only and nothing was saved. A run-only request is never trusted with consequential authority, so automatic push configuration, production deploy, non-standard shipping, and automatic migration apply use their safe values."
        : "This run's setup answers apply for this invocation only and nothing was saved.",
      status: "applied",
    },
  };
};
