import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT_CODES, SimpleChangesError } from "./errors.ts";
import {
  type DecodedText,
  decodeUtf8,
  EXTENSIONS_KEY,
  keptExactly,
  RESPELLED,
  type RecordExtensions,
  unknownKeyMessage,
} from "./extensions.ts";
import {
  currentHarnessSession,
  SESSION_HARNESS_IDS,
} from "./harness-session.ts";
import { resolvePersonalPolicyPath } from "./policy.ts";
import { installSetupFile } from "./setup-transaction.ts";

// Authoring and review preferences: which agent and model should write each
// kind of text, recorded per coding harness in a sidecar beside the policy.
// The sidecar is a preference, never authority or identity. It never joins
// the policy file (whose closed schema older copies enforce), stores no model
// list and no launch mechanics, and names no harness: the harnesses this
// package knows, and how to detect them, are data in agents/harnesses.json.
// Each role may carry an `extensions` object (see extensions.ts): accepted,
// never read, and written exactly as the answer spells it. A sidecar or an
// answer holding extensions in JSON this runtime would respell is refused.

export type AuthoringEffort = "low" | "medium" | "high" | "xhigh" | "max";
// `request`: the current request (`--authoring-request`), applied for one
// invocation and never written.
export type AuthoringLayer = "request" | "repository" | "personal" | "default";
export type AuthoringRoleId = "proposals" | "review";
export type AuthoringQuestionState =
  | "pending"
  | "answered"
  | "repair"
  | "not-applicable";
export type AuthoringSetupStyle =
  | "recommended"
  | "walkthrough"
  | "customize"
  | "run";

export const EFFORT_LEVELS: readonly AuthoringEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
export const DEFAULT_EFFORT: AuthoringEffort = "xhigh";
export const MOST_CAPABLE = "most-capable";
// The fastest model the target agent reports that is still strong at
// reasoning, resolved at run time like `most-capable`; the round-cap decider
// uses it, and the decision records the model ID that actually ran.
export const FAST_CAPABLE = "fast-capable";
// Planning targets the agent resolves at run time; never a model ID.
export const MODEL_SENTINELS: readonly string[] = [MOST_CAPABLE, FAST_CAPABLE];
export const RUNNING_HARNESS = "running";
export const UNKNOWN_HARNESS = "unknown";
export const REPOSITORY_AUTHORING_FILENAME = ".simple-changes-authoring.json";
export const CHANGELOGS_REPOSITORY_AUTHORING_FILENAME =
  ".simple-changelogs-authoring.json";
const PERSONAL_AUTHORING_FILENAME = "authoring.json";
const ROLE_IDS: readonly AuthoringRoleId[] = ["proposals", "review"];
const CHANGELOGS_ROLE_IDS = ["release-notes"] as const;
const HARNESS_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/u;
const MODEL_MAX_LENGTH = 120;
// A relative path: no leading separator or drive letter and no `..` segment.
const HOME_ROOT = /^(?![/\\])(?![A-Za-z]:)(?!(?:.*[/\\])?\.\.(?:[/\\]|$)).+$/u;
const ENVIRONMENT_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/u;
const HARNESS_NAME_MAX_LENGTH = 60;
const ESCALATION_LEVELS = ["high", "xhigh"] as const;
// A canonical model ID: lowercase letters, digits, dots, underscores and
// hyphens, as harnesses report model IDs; display names, effort words and
// notes are not IDs.
const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;
// One provider segment a harness may put in front of the ID.
const MODEL_ID_PROVIDER_PREFIX = /^[a-z0-9][a-z0-9._-]*\//u;

type Environment = Record<string, string | undefined>;

export interface AuthoringHarnessEntry {
  effort?: AuthoringEffort;
  model: string;
}

/** Which review findings move later reviews of a change to the escalation effort. */
export type ReviewEscalationTrigger = "blocking-or-should-fix" | "any";

/**
 * How a review loop escalates and when it stops to ask. Every field is
 * optional in a sidecar, and an absent field is the recommended value, so a
 * setup that keeps the recommendations writes no key a runtime before 0.31.0
 * rejects.
 */
export interface ReviewLoopSettings {
  // Consecutive rounds with blocking or should-fix findings before the
  // controller questions the approach; null turns the check off.
  convergenceRounds?: number | null;
  escalateOn?: ReviewEscalationTrigger;
  // Escalated rounds without a clean result before the controller asks the
  // user how to proceed; null means no cap.
  roundCap?: number | null;
}

export interface ResolvedReviewLoop {
  convergenceRounds: number | null;
  escalateOn: ReviewEscalationTrigger;
  roundCap: number | null;
}

export const REVIEW_LOOP_DEFAULTS: ResolvedReviewLoop = {
  convergenceRounds: 2,
  escalateOn: "blocking-or-should-fix",
  roundCap: 4,
};
const REVIEW_ESCALATION_TRIGGERS: readonly ReviewEscalationTrigger[] = [
  "blocking-or-should-fix",
  "any",
];
const REVIEW_LOOP_KEYS = ["convergenceRounds", "escalateOn", "roundCap"];
const CONVERGENCE_ROUNDS_MAX = 10;
const ROUND_CAP_MAX = 20;

/**
 * Who makes the call when a proposal's review loop reaches its round cap:
 * `ask` (the default) asks the user, as before; `decide` has a fresh agent
 * instance decide by the rubric in references/review-and-merge.md and
 * continue. Recorded as `review.extensions.capDecision`, never in
 * `reviewLoop`, which runtimes before 0.34.0 close: a runtime that ignores
 * it asks the user, which is stricter.
 */
export type CapDecisionSetting = "ask" | "decide";

/** `review.extensions.capDecider`: the agent, model, and effort that decide. */
export interface CapDeciderEntry {
  effort?: AuthoringEffort;
  // A concrete harness id, never `running`.
  harness: string;
  // A model ID or a sentinel (`fast-capable`, `most-capable`).
  model: string;
}

export interface ResolvedCapDecider {
  effort: AuthoringEffort;
  // A concrete harness id, or "unknown" when none can be resolved.
  harness: string;
  model: string;
  // `configured`: the capDecider entry; `recommended`: none is set, so the
  // onboarding recommendation for the recorded agents applies.
  origin: "configured" | "recommended";
  status: "resolved" | "fast-capable" | "most-capable" | "unresolved";
}

export interface ResolvedCapDecision {
  // Null under `ask`.
  decider: ResolvedCapDecider | null;
  // Extension values this runtime could not read; each leaves the stricter
  // reading in force (`ask`, or an unresolved decider).
  problems: string[];
  setting: CapDecisionSetting;
  source: { capDecider: AuthoringLayer; capDecision: AuthoringLayer };
}

export interface AuthoringRoleEntry {
  adversarial?: boolean;
  effort?: AuthoringEffort;
  escalateOnFindings?: "high" | "xhigh" | null;
  /** Members a newer runtime recorded; kept as written and never read. */
  extensions?: RecordExtensions;
  harness: string;
  model?: string;
  reviewLoop?: ReviewLoopSettings;
}

export interface AuthoringSidecar {
  harnesses: Record<string, AuthoringHarnessEntry | null>;
  roles: Record<string, AuthoringRoleEntry>;
  schemaVersion: 1;
}

export interface AuthoringFileState {
  errors: string[];
  path: string;
  state: "absent" | "valid" | "malformed";
  value?: AuthoringSidecar;
}

export interface HarnessDefinition {
  homeRoots: string[];
  id: string;
  name: string;
  sessionEnv: string[];
}

export interface DetectedHarness {
  evidence: string[];
  id: string;
  name: string;
}

export interface ResolvedAuthoringRole {
  effort: AuthoringEffort;
  // A concrete harness id, or "unknown" when the role targets the running
  // harness and it cannot be identified.
  harness: string;
  // A model name or the "most-capable" sentinel, which the agent resolves at
  // run time from what the target harness reports; scripts never rank models.
  model: string;
  status: "resolved" | "most-capable" | "unresolved" | "no-delegation";
}

export interface ResolvedReviewRole extends ResolvedAuthoringRole {
  adversarial: boolean;
  escalateOnFindings: "high" | "xhigh" | null;
  reviewLoop: ResolvedReviewLoop;
}

export interface AuthoringFieldSource {
  effort: AuthoringLayer;
  harness: AuthoringLayer;
  model: AuthoringLayer;
  // The file of the highest file layer that supplied any of the role's
  // fields, or null when every field is the built-in default or the request.
  path: string | null;
}

// The review role's gate fields can come from a lower layer than the rest of
// the role: a request only tightens them (design 2.3 rule 6).
export interface AuthoringReviewFieldSource extends AuthoringFieldSource {
  adversarial: AuthoringLayer;
  escalateOnFindings: AuthoringLayer;
  reviewLoop: AuthoringLayer;
}

export interface RepositoryAuthoring {
  authoringFiles: {
    personal: AuthoringFileState;
    repository: AuthoringFileState;
  };
  authoringQuestion: {
    models: AuthoringQuestionState;
    review: AuthoringQuestionState;
  };
  // The round-cap decision in force, with the request combined by the
  // stricter value.
  capDecision: ResolvedCapDecision;
  // True when a valid sidecar's review role keeps a round cap and records no
  // capDecision, so the existing-user question is due; until it is
  // answered the setting stays `ask`.
  capDecisionQuestionPending: boolean;
  detectedHarnesses: DetectedHarness[];
  effective: { proposals: ResolvedAuthoringRole; review: ResolvedReviewRole };
  // Set when the harness data file is missing or malformed: detection then
  // reports nothing and sidecar writes are refused.
  harnessDataError: string | null;
  // True when either sidecar exists but is malformed. Fail closed: a review
  // that depends on the review role is never accepted until it is repaired.
  repairRequired: boolean;
  runningHarness: string | null;
  source: {
    proposals: AuthoringFieldSource;
    review: AuthoringReviewFieldSource;
  };
}

// C0 controls (newlines included), DEL, and C1 controls.
const hasControlCharacter = (value: string): boolean =>
  [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isEffort = (value: unknown): value is AuthoringEffort =>
  typeof value === "string" &&
  (EFFORT_LEVELS as readonly string[]).includes(value);

export const isHarnessId = (value: unknown): value is string =>
  typeof value === "string" && HARNESS_ID_PATTERN.test(value);

// Lengths count Unicode characters (code points), as JSON Schema does.
const characterCount = (value: string): number => [...value].length;

export const isModelName = (value: unknown): value is string =>
  typeof value === "string" &&
  characterCount(value) >= 1 &&
  characterCount(value) <= MODEL_MAX_LENGTH &&
  !hasControlCharacter(value);

/**
 * Explicit aliases from one spelling of a model ID to the canonical one.
 * Each entry needs a reason beside it, such as a provider that reports two
 * IDs for one model; an ID not listed is only ever equal to itself. It is
 * empty because no alias has been justified yet.
 */
export const MODEL_ID_ALIASES: Readonly<Record<string, string>> = {};

/**
 * The canonical model ID a reported name stands for, or null when it is not
 * an ID. A harness reports an ID such as `model-5-5`; case and one
 * `provider/` prefix do not change it, and an explicit alias maps it.
 * Anything else, a display name (`Model 5.5`), an effort label
 * (`model-5-5 high`), a note, a blank name, or a planning sentinel
 * (`most-capable`, `fast-capable`), is not an ID, so a check that needs one
 * fails closed.
 */
export const canonicalModelId = (
  value: string | null | undefined
): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const lowered = value.trim().toLowerCase();
  const id = lowered.replace(MODEL_ID_PROVIDER_PREFIX, "");
  // An effort setting on its own is not a model, however it is spelled.
  if (
    !MODEL_ID_PATTERN.test(id) ||
    MODEL_SENTINELS.includes(id) ||
    (EFFORT_LEVELS as readonly string[]).includes(id)
  ) {
    return null;
  }
  return Object.hasOwn(MODEL_ID_ALIASES, id)
    ? (MODEL_ID_ALIASES[id] as string)
    : id;
};

/** The next step when a check needs a model ID and got a name that is not one. */
export const MODEL_ID_REQUIRED =
  "Record the model ID the agent reports, in lowercase with no spaces, such as `model-5-5`, not a display name or an effort label.";

/** The higher of two effort levels on the shared ladder. */
export const higherEffort = (
  left: AuthoringEffort,
  right: AuthoringEffort
): AuthoringEffort =>
  EFFORT_LEVELS.indexOf(left) >= EFFORT_LEVELS.indexOf(right) ? left : right;

// An extensible record also allows `extensions`, and says that an unknown
// key beside it may be one a newer runtime wrote.
const unknownKeys = (
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  extensible = false
): string[] =>
  Object.keys(value)
    .filter(
      (key) =>
        !(allowed.includes(key) || (extensible && key === EXTENSIONS_KEY))
    )
    .map((key) => `${path}.${key} ${unknownKeyMessage(extensible)}`);

const missingKeys = (
  value: Record<string, unknown>,
  required: readonly string[],
  path: string
): string[] =>
  required
    .filter((key) => !Object.hasOwn(value, key))
    .map((key) => `${path}.${key} is required`);

const modelErrors = (value: unknown, path: string): string[] =>
  isModelName(value)
    ? []
    : [
        `${path} must be a model name of 1 to ${MODEL_MAX_LENGTH} characters without control characters`,
      ];

const effortErrors = (value: unknown, path: string): string[] =>
  value === undefined || isEffort(value)
    ? []
    : [`${path} must be one of ${EFFORT_LEVELS.join(", ")}`];

const roleErrors = (
  role: string,
  value: unknown,
  reviewFlags: boolean
): string[] => {
  const path = `roles.${role}`;
  if (!isRecord(value)) {
    return [`${path} must be an object`];
  }
  const review = reviewFlags && role === "review";
  // Only a Simple Changes sidecar's roles are extensible; a Simple
  // Changelogs sidecar keeps that skill's exact keys.
  const extensible = reviewFlags;
  const errors = [
    ...missingKeys(value, ["harness"], path),
    ...unknownKeys(
      value,
      review
        ? [
            "harness",
            "model",
            "effort",
            "adversarial",
            "escalateOnFindings",
            "reviewLoop",
          ]
        : ["harness", "model", "effort"],
      path,
      extensible
    ),
  ];
  if (
    extensible &&
    Object.hasOwn(value, EXTENSIONS_KEY) &&
    !isRecord(value[EXTENSIONS_KEY])
  ) {
    errors.push(`${path}.${EXTENSIONS_KEY} must be an object`);
  }
  const { harness } = value;
  if (
    Object.hasOwn(value, "harness") &&
    !(harness === RUNNING_HARNESS || isHarnessId(harness))
  ) {
    errors.push(`${path}.harness must be "running" or a harness id`);
  }
  if (Object.hasOwn(value, "model")) {
    errors.push(...modelErrors(value.model, `${path}.model`));
    if (harness === RUNNING_HARNESS) {
      errors.push(
        `${path}.model requires a concrete harness id, never "running"`
      );
    }
  }
  errors.push(...effortErrors(value.effort, `${path}.effort`));
  if (
    review &&
    value.adversarial !== undefined &&
    typeof value.adversarial !== "boolean"
  ) {
    errors.push(`${path}.adversarial must be true or false`);
  }
  if (
    review &&
    Object.hasOwn(value, "escalateOnFindings") &&
    value.escalateOnFindings !== null &&
    !(ESCALATION_LEVELS as readonly unknown[]).includes(
      value.escalateOnFindings
    )
  ) {
    errors.push(`${path}.escalateOnFindings must be high, xhigh, or null`);
  }
  if (review && Object.hasOwn(value, "reviewLoop")) {
    errors.push(...reviewLoopErrors(value.reviewLoop, `${path}.reviewLoop`));
  }
  return errors;
};

const roundsError = (value: unknown, max: number, path: string): string[] =>
  value === null ||
  (Number.isInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= max)
    ? []
    : [`${path} must be a whole number from 1 to ${max}, or null`];

const reviewLoopErrors = (value: unknown, path: string): string[] => {
  if (!isRecord(value)) {
    return [`${path} must be an object`];
  }
  const errors = unknownKeys(value, REVIEW_LOOP_KEYS, path);
  if (
    Object.hasOwn(value, "escalateOn") &&
    !(REVIEW_ESCALATION_TRIGGERS as readonly unknown[]).includes(
      value.escalateOn
    )
  ) {
    errors.push(`${path}.escalateOn must be blocking-or-should-fix or any`);
  }
  if (Object.hasOwn(value, "convergenceRounds")) {
    errors.push(
      ...roundsError(
        value.convergenceRounds,
        CONVERGENCE_ROUNDS_MAX,
        `${path}.convergenceRounds`
      )
    );
  }
  if (Object.hasOwn(value, "roundCap")) {
    errors.push(
      ...roundsError(value.roundCap, ROUND_CAP_MAX, `${path}.roundCap`)
    );
  }
  return errors;
};

/** A review loop's settings with every absent field at its recommended value. */
export const resolveReviewLoop = (
  value: ReviewLoopSettings | undefined
): ResolvedReviewLoop => ({
  convergenceRounds:
    value?.convergenceRounds === undefined
      ? REVIEW_LOOP_DEFAULTS.convergenceRounds
      : value.convergenceRounds,
  escalateOn: value?.escalateOn ?? REVIEW_LOOP_DEFAULTS.escalateOn,
  roundCap:
    value?.roundCap === undefined
      ? REVIEW_LOOP_DEFAULTS.roundCap
      : value.roundCap,
});

// The stricter of two review loops: any finding escalates over severity
// alone, and a smaller threshold stops sooner than a larger one or none.
const stricterRounds = (
  left: number | null,
  right: number | null
): number | null => {
  if (left === null) {
    return right;
  }
  return right === null ? left : Math.min(left, right);
};

const stricterReviewLoop = (
  saved: ResolvedReviewLoop,
  requested: ResolvedReviewLoop
): ResolvedReviewLoop => ({
  convergenceRounds: stricterRounds(
    saved.convergenceRounds,
    requested.convergenceRounds
  ),
  escalateOn:
    saved.escalateOn === "any" || requested.escalateOn === "any"
      ? "any"
      : "blocking-or-should-fix",
  roundCap: stricterRounds(saved.roundCap, requested.roundCap),
});

const sameReviewLoop = (
  left: ResolvedReviewLoop,
  right: ResolvedReviewLoop
): boolean =>
  left.convergenceRounds === right.convergenceRounds &&
  left.escalateOn === right.escalateOn &&
  left.roundCap === right.roundCap;

const harnessEntryErrors = (id: string, value: unknown): string[] => {
  const path = `harnesses.${id}`;
  const errors = isHarnessId(id)
    ? []
    : [`${path} is not a harness id (${HARNESS_ID_PATTERN.source})`];
  if (value === null) {
    return errors;
  }
  if (!isRecord(value)) {
    return [...errors, `${path} must be null or an object`];
  }
  errors.push(
    ...missingKeys(value, ["model"], path),
    ...unknownKeys(value, ["model", "effort"], path)
  );
  if (Object.hasOwn(value, "model")) {
    errors.push(...modelErrors(value.model, `${path}.model`));
  }
  errors.push(...effortErrors(value.effort, `${path}.effort`));
  return errors;
};

const rolesErrors = (
  value: Record<string, unknown>,
  roleIds: readonly string[],
  skill: "simple-changes" | "simple-changelogs"
): string[] => {
  if (!Object.hasOwn(value, "roles")) {
    return [];
  }
  if (!isRecord(value.roles)) {
    return ["sidecar.roles must be an object"];
  }
  return Object.entries(value.roles).flatMap(([role, entry]) =>
    roleIds.includes(role)
      ? roleErrors(role, entry, skill === "simple-changes")
      : [`roles.${role} is not a role of ${skill} (${roleIds.join(", ")})`]
  );
};

const harnessesErrors = (value: Record<string, unknown>): string[] => {
  if (!Object.hasOwn(value, "harnesses")) {
    return [];
  }
  if (!isRecord(value.harnesses)) {
    return ["sidecar.harnesses must be an object"];
  }
  return Object.entries(value.harnesses).flatMap(([id, entry]) =>
    harnessEntryErrors(id, entry)
  );
};

/**
 * Validates one sidecar on its own (section 6.3 of the design): exact keys at
 * every level, closed role ids for the skill, harness ids by pattern, model
 * shape only, the effort enum (an explicitly chosen `max` included), and the
 * review-only flags. A Simple Changes role may also carry `extensions`, an
 * object whose members are never checked. Every error names its path.
 */
export const validateAuthoringSidecar = (
  value: unknown,
  skill: "simple-changes" | "simple-changelogs" = "simple-changes"
): { errors: string[]; value?: AuthoringSidecar } => {
  if (!isRecord(value)) {
    return { errors: ["The authoring sidecar must be a JSON object"] };
  }
  const roleIds: readonly string[] =
    skill === "simple-changes" ? ROLE_IDS : CHANGELOGS_ROLE_IDS;
  const errors = [
    ...missingKeys(value, ["schemaVersion", "roles", "harnesses"], "sidecar"),
    ...unknownKeys(value, ["schemaVersion", "roles", "harnesses"], "sidecar"),
  ];
  if (Object.hasOwn(value, "schemaVersion") && value.schemaVersion !== 1) {
    errors.push("sidecar.schemaVersion must be 1");
  }
  errors.push(...rolesErrors(value, roleIds, skill), ...harnessesErrors(value));
  return errors.length === 0
    ? { errors, value: value as unknown as AuthoringSidecar }
    : { errors };
};

// Whether any role of a parsed sidecar carries `extensions`.
const holdsRoleExtensions = (value: unknown): boolean =>
  isRecord(value) &&
  isRecord(value.roles) &&
  Object.values(value.roles).some(
    (role) => isRecord(role) && Object.hasOwn(role, EXTENSIONS_KEY)
  );

/**
 * Reads and validates one sidecar; a symlink or other non-file is malformed,
 * and so is one holding extensions in JSON that writing its value back would
 * respell, so no parsed value that would change ever reaches a writer.
 */
export const readAuthoringFile = (
  path: string,
  skill: "simple-changes" | "simple-changelogs" = "simple-changes"
): AuthoringFileState => {
  let status: ReturnType<typeof lstatSync>;
  try {
    status = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { errors: [], path, state: "absent" };
    }
    return {
      errors: [`Could not inspect ${path}: ${(error as Error).message}`],
      path,
      state: "malformed",
    };
  }
  if (status.isSymbolicLink() || !status.isFile()) {
    return {
      errors: [`${path} must be a regular file, not a symlink or directory`],
      path,
      state: "malformed",
    };
  }
  try {
    const decoded = decodeUtf8(readFileSync(path));
    const parsed: unknown = JSON.parse(decoded.text);
    const result = validateAuthoringSidecar(parsed, skill);
    if (!result.value) {
      return { errors: result.errors, path, state: "malformed" };
    }
    if (holdsRoleExtensions(parsed) && !keptExactly(decoded, parsed)) {
      return {
        errors: [
          `${path} holds extensions ${RESPELLED}, so they could not be kept exactly; write it as JSON.stringify writes JSON`,
        ],
        path,
        state: "malformed",
      };
    }
    return { errors: [], path, state: "valid", value: result.value };
  } catch (error) {
    return {
      errors: [`Could not parse ${path}: ${(error as Error).message}`],
      path,
      state: "malformed",
    };
  }
};

// True for a regular file in a real directory: neither may be a symbolic
// link, so the fork's copy cannot point outside the fork.
const isUnlinkedFile = (directory: string, file: string): boolean => {
  try {
    return lstatSync(directory).isDirectory() && lstatSync(file).isFile();
  } catch {
    return false;
  }
};

// The package root holds agents/harnesses.json. A repository fork keeps this
// runtime under its own runtime/ directory and carries the data file beside
// its SKILL.md, so a runtime/ package without the file looks one level up,
// at an unlinked file only.
export const packagedHarnessDataPath = (
  packageRoot: string = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    ".."
  )
): string => {
  const packaged = join(packageRoot, "agents", "harnesses.json");
  if (existsSync(packaged) || basename(packageRoot) !== "runtime") {
    return packaged;
  }
  const forkAgents = join(dirname(packageRoot), "agents");
  const forkCopy = join(forkAgents, "harnesses.json");
  return isUnlinkedFile(forkAgents, forkCopy) ? forkCopy : packaged;
};

const harnessDefinitionErrors = (id: string, value: unknown): string[] => {
  const path = `harnesses.${id}`;
  if (!isHarnessId(id)) {
    return [`${path} is not a harness id`];
  }
  if (!isRecord(value)) {
    return [`${path} must be an object`];
  }
  const errors = [
    ...missingKeys(value, ["name", "homeRoots", "sessionEnv"], path),
    ...unknownKeys(value, ["name", "homeRoots", "sessionEnv"], path),
  ];
  if (
    !(
      typeof value.name === "string" &&
      characterCount(value.name) >= 1 &&
      characterCount(value.name) <= HARNESS_NAME_MAX_LENGTH &&
      !hasControlCharacter(value.name)
    )
  ) {
    errors.push(
      `${path}.name must be 1 to ${HARNESS_NAME_MAX_LENGTH} characters`
    );
  }
  if (
    !(
      Array.isArray(value.homeRoots) &&
      new Set(value.homeRoots).size === value.homeRoots.length &&
      value.homeRoots.every(
        (root) => typeof root === "string" && HOME_ROOT.test(root)
      )
    )
  ) {
    errors.push(`${path}.homeRoots must be distinct relative paths without ..`);
  }
  if (
    !(
      Array.isArray(value.sessionEnv) &&
      new Set(value.sessionEnv).size === value.sessionEnv.length &&
      value.sessionEnv.every(
        (name) =>
          typeof name === "string" && ENVIRONMENT_NAME_PATTERN.test(name)
      )
    )
  ) {
    errors.push(
      `${path}.sessionEnv must list distinct environment variable names`
    );
  }
  return errors;
};

/**
 * Reads the packaged harness data file. It fails closed: a missing or
 * malformed file throws a clear error instead of returning partial data.
 */
export const loadHarnessDefinitions = (
  path: string = packagedHarnessDataPath()
): HarnessDefinition[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw SimpleChangesError.withCause(
      `The harness data file ${path} is missing or unreadable; reinstall the package.`,
      EXIT_CODES.validation,
      error,
      { guard: "harness-data-invalid" }
    );
  }
  const errors: string[] = [];
  if (
    isRecord(parsed) &&
    parsed.schemaVersion === 1 &&
    isRecord(parsed.harnesses) &&
    Object.keys(parsed).every((key) =>
      ["schemaVersion", "harnesses"].includes(key)
    )
  ) {
    for (const [id, value] of Object.entries(parsed.harnesses)) {
      errors.push(...harnessDefinitionErrors(id, value));
    }
  } else {
    errors.push("it must contain exactly schemaVersion 1 and harnesses");
  }
  if (errors.length > 0 || !isRecord(parsed) || !isRecord(parsed.harnesses)) {
    throw new SimpleChangesError(
      `The harness data file ${path} is malformed: ${errors.join("; ")}`,
      EXIT_CODES.validation,
      { guard: "harness-data-invalid" }
    );
  }
  return Object.entries(parsed.harnesses).map(([id, value]) => {
    const entry = value as Omit<HarnessDefinition, "id">;
    return {
      homeRoots: entry.homeRoots,
      id,
      name: entry.name,
      sessionEnv: entry.sessionEnv,
    };
  });
};

/**
 * The running harness: the session adapter decides for the harnesses it
 * integrates with, and the data file's session variables identify any other.
 * Null when nothing identifies it.
 */
export const runningHarnessFrom = (
  definitions: HarnessDefinition[],
  environment: Environment = process.env
): string | null => {
  const session = currentHarnessSession(environment);
  if (session) {
    return session.harness;
  }
  const other = definitions.find(
    (definition) =>
      !SESSION_HARNESS_IDS.includes(definition.id) &&
      definition.sessionEnv.some((name) => Boolean(environment[name]?.trim()))
  );
  return other?.id ?? null;
};

/**
 * Read-only detection: the running harness from its session variables, then
 * existence of each data-file home root (nothing inside is read). Tests and
 * automation point the home roots elsewhere with SIMPLE_CHANGES_HARNESS_ROOTS.
 * No network, process list, or other tool's configuration is consulted.
 */
export const detectHarnesses = (
  definitions: HarnessDefinition[],
  options: { environment?: Environment; homeDirectory?: string } = {}
): { detected: DetectedHarness[]; running: string | null } => {
  const environment = options.environment ?? process.env;
  const override = environment.SIMPLE_CHANGES_HARNESS_ROOTS?.trim();
  const base = override
    ? resolve(override)
    : (options.homeDirectory ?? homedir());
  const running = runningHarnessFrom(definitions, environment);
  const detected: DetectedHarness[] = [];
  for (const definition of definitions) {
    const evidence: string[] = [];
    if (definition.id === running) {
      const variable = definition.sessionEnv.find((name) =>
        Boolean(environment[name]?.trim())
      );
      evidence.push(
        variable ? `running session (${variable})` : "running session"
      );
    }
    for (const root of definition.homeRoots) {
      if (existsSync(join(base, root))) {
        evidence.push(
          override
            ? `harness root (${join(base, root)})`
            : `home directory (~/${root})`
        );
      }
    }
    if (evidence.length > 0) {
      detected.push({ evidence, id: definition.id, name: definition.name });
    }
  }
  return { detected, running };
};

/** Both sidecar paths: the repository file and the personal file. */
export const authoringPaths = (
  primaryCheckout: string,
  options: {
    environment?: Environment;
    homeDirectory?: string;
    platform?: NodeJS.Platform;
  } = {}
): { personal: string; repository: string } => ({
  personal: join(
    dirname(resolvePersonalPolicyPath(options)),
    PERSONAL_AUTHORING_FILENAME
  ),
  repository: resolve(primaryCheckout, REPOSITORY_AUTHORING_FILENAME),
});

/**
 * The Simple Changelogs personal sidecar, by that skill's own resolver: an
 * override directory holds the file directly; otherwise the platform
 * configuration directory plus `simple-changelogs/authoring.json`.
 */
export const changelogsPersonalAuthoringPath = (
  options: {
    environment?: Environment;
    homeDirectory?: string;
    platform?: NodeJS.Platform;
  } = {}
): string => {
  const environment = options.environment ?? process.env;
  const home = options.homeDirectory ?? homedir();
  const platform = options.platform ?? process.platform;
  const override = environment.SIMPLE_CHANGELOGS_CONFIG_DIR;
  if (override) {
    return join(resolve(override), PERSONAL_AUTHORING_FILENAME);
  }
  if (platform === "darwin") {
    return join(
      home,
      "Library",
      "Application Support",
      "simple-changelogs",
      PERSONAL_AUTHORING_FILENAME
    );
  }
  if (platform === "win32") {
    return join(
      environment.APPDATA ?? join(home, "AppData", "Roaming"),
      "simple-changelogs",
      PERSONAL_AUTHORING_FILENAME
    );
  }
  return join(
    environment.XDG_CONFIG_HOME ?? join(home, ".config"),
    "simple-changelogs",
    PERSONAL_AUTHORING_FILENAME
  );
};

/**
 * The harness list a Simple Changelogs sidecar already records, for the
 * onboarding pre-fill: the repository sidecar first, then the personal one.
 * Optional and read-only; a missing or malformed file counts as absent and
 * imports no authority.
 */
export const changelogsHarnessPrefill = (
  primaryCheckout: string | null,
  options: {
    environment?: Environment;
    homeDirectory?: string;
    platform?: NodeJS.Platform;
  } = {}
): { harnesses: string[]; path: string } | null => {
  const candidates = [
    ...(primaryCheckout
      ? [resolve(primaryCheckout, CHANGELOGS_REPOSITORY_AUTHORING_FILENAME)]
      : []),
    changelogsPersonalAuthoringPath(options),
  ];
  for (const path of candidates) {
    const file = readAuthoringFile(path, "simple-changelogs");
    const harnesses = Object.keys(file.value?.harnesses ?? {});
    if (file.state === "valid" && harnesses.length > 0) {
      return { harnesses, path };
    }
  }
  return null;
};

interface Layer {
  layer: Exclude<AuthoringLayer, "default">;
  // null for the request layer, which comes from no file.
  path: string | null;
  value: AuthoringSidecar;
}

const validLayers = (
  repository: AuthoringFileState,
  personal: AuthoringFileState
): Layer[] =>
  [
    { file: repository, layer: "repository" as const },
    { file: personal, layer: "personal" as const },
  ].flatMap(({ file, layer }) =>
    file.state === "valid" && file.value
      ? [{ layer, path: file.path, value: file.value }]
      : []
  );

interface SourceRef {
  layer: AuthoringLayer;
  path: string | null;
}

const DEFAULT_SOURCE: SourceRef = { layer: "default", path: null };

const LAYER_RANK: Record<AuthoringLayer, number> = {
  default: 0,
  personal: 1,
  repository: 2,
  request: 3,
};

// The file of the highest file layer among the sources; the request layer
// has no file and never hides the file below it.
const highestPath = (sources: SourceRef[]): string | null =>
  sources.reduce(
    (best, candidate) =>
      candidate.path !== null &&
      LAYER_RANK[candidate.layer] > LAYER_RANK[best.layer]
        ? candidate
        : best,
    DEFAULT_SOURCE
  ).path;

const FLOOR_RANK = { high: 1, null: 0, xhigh: 2 } as const;

const floorRank = (floor: "high" | "xhigh" | null): number =>
  FLOOR_RANK[floor ?? "null"];

/**
 * Section 2.3 resolution. Roles replace whole and harness entries replace
 * whole, per id, at the highest layer that defines them; `running` resolves
 * to the running harness (or `unknown`); the model and effort come from the
 * role, else the target's entry, else `most-capable` at `xhigh`; a `null`
 * entry means no delegation. Every field reports its layer.
 */
export const resolveAuthoringRole = (
  role: AuthoringRoleId,
  layers: Layer[],
  runningHarness: string | null
): { effective: ResolvedReviewRole; source: AuthoringReviewFieldSource } => {
  const roleLayer = layers.find((layer) =>
    Object.hasOwn(layer.value.roles, role)
  );
  const entry: AuthoringRoleEntry = roleLayer?.value.roles[role] ?? {
    harness: RUNNING_HARNESS,
  };
  const roleSource: SourceRef = roleLayer
    ? { layer: roleLayer.layer, path: roleLayer.path }
    : DEFAULT_SOURCE;
  // null when the role targets the running harness and nothing identifies
  // it; a concrete id (even one spelled "unknown") is always looked up.
  const target =
    entry.harness === RUNNING_HARNESS ? runningHarness : entry.harness;
  const harness = target ?? UNKNOWN_HARNESS;
  const harnessLayer =
    target === null
      ? undefined
      : layers.find((layer) => Object.hasOwn(layer.value.harnesses, target));
  // undefined: no layer defines the id; null: "do not guide this harness".
  const harnessEntry =
    target === null ? undefined : harnessLayer?.value.harnesses[target];
  const harnessSource: SourceRef = harnessLayer
    ? { layer: harnessLayer.layer, path: harnessLayer.path }
    : DEFAULT_SOURCE;
  let modelSource = DEFAULT_SOURCE;
  if (entry.model !== undefined) {
    modelSource = roleSource;
  } else if (harnessEntry !== undefined) {
    modelSource = harnessSource;
  }
  let effortSource = DEFAULT_SOURCE;
  if (entry.effort !== undefined) {
    effortSource = roleSource;
  } else if (harnessEntry === null || harnessEntry?.effort !== undefined) {
    effortSource = harnessSource;
  }
  const model = entry.model ?? harnessEntry?.model ?? MOST_CAPABLE;
  let status: ResolvedAuthoringRole["status"] = "resolved";
  if (target === null) {
    status = "unresolved";
  } else if (harnessEntry === null) {
    status = "no-delegation";
  } else if (model === MOST_CAPABLE) {
    status = "most-capable";
  }
  const effective: ResolvedReviewRole = {
    adversarial: entry.adversarial ?? false,
    effort: entry.effort ?? harnessEntry?.effort ?? DEFAULT_EFFORT,
    escalateOnFindings: entry.escalateOnFindings ?? null,
    harness,
    model,
    reviewLoop: resolveReviewLoop(entry.reviewLoop),
    status,
  };
  return {
    effective,
    source: {
      adversarial: roleSource.layer,
      effort: effortSource.layer,
      escalateOnFindings: roleSource.layer,
      harness: roleSource.layer,
      model: modelSource.layer,
      path: highestPath([effortSource, roleSource, modelSource]),
      reviewLoop: entry.reviewLoop === undefined ? "default" : roleSource.layer,
    },
  };
};

/**
 * Resolves one role over the file layers (rules 1 to 4), then applies the
 * request layer (design 2.3 rule 6): the request supplies the role and
 * harness entries like any other layer, except that `adversarial` and
 * `escalateOnFindings` take the stricter of the request's value and the
 * saved resolution's value. A request can therefore tighten the review gate
 * for one invocation and never loosen a saved setting; the provenance of
 * those two fields names the layer whose value is in force.
 */
export const resolveRequestedRole = (
  role: AuthoringRoleId,
  fileLayers: Layer[],
  request: AuthoringSidecar | null,
  runningHarness: string | null
): { effective: ResolvedReviewRole; source: AuthoringReviewFieldSource } => {
  const saved = resolveAuthoringRole(role, fileLayers, runningHarness);
  if (!request) {
    return saved;
  }
  const requested = resolveAuthoringRole(
    role,
    [{ layer: "request", path: null, value: request }, ...fileLayers],
    runningHarness
  );
  const requestRole = Object.hasOwn(request.roles, role)
    ? request.roles[role]
    : undefined;
  const loosensAdversarial =
    saved.effective.adversarial && !requested.effective.adversarial;
  const loosensFloor =
    floorRank(requested.effective.escalateOnFindings) <
    floorRank(saved.effective.escalateOnFindings);
  // A gate field the request leaves out, or would loosen, stays the saved
  // value with the saved layer's provenance.
  const keepsAdversarial =
    loosensAdversarial || requestRole?.adversarial === undefined;
  const keepsFloor =
    loosensFloor || requestRole?.escalateOnFindings === undefined;
  // A request tightens only the loop fields it names; an omitted field, or
  // an omitted loop, leaves the saved value as it is.
  const reviewLoop = stricterReviewLoop(saved.effective.reviewLoop, {
    ...saved.effective.reviewLoop,
    ...requestRole?.reviewLoop,
  } as ResolvedReviewLoop);
  // The request's loop is in force only where it tightened the saved one.
  const keepsReviewLoop =
    requestRole?.reviewLoop === undefined ||
    sameReviewLoop(reviewLoop, saved.effective.reviewLoop);
  const source = {
    ...requested.source,
    adversarial: keepsAdversarial
      ? saved.source.adversarial
      : requested.source.adversarial,
    escalateOnFindings: keepsFloor
      ? saved.source.escalateOnFindings
      : requested.source.escalateOnFindings,
    reviewLoop: keepsReviewLoop
      ? saved.source.reviewLoop
      : requested.source.reviewLoop,
  };
  // The file named is the highest file layer among the fields in force; the
  // gate fields count for the review role only.
  const inForce = [
    source.effort,
    source.harness,
    source.model,
    ...(role === "review"
      ? [source.adversarial, source.escalateOnFindings, source.reviewLoop]
      : []),
  ];
  return {
    effective: {
      ...requested.effective,
      adversarial:
        requested.effective.adversarial || saved.effective.adversarial,
      escalateOnFindings: loosensFloor
        ? saved.effective.escalateOnFindings
        : requested.effective.escalateOnFindings,
      reviewLoop,
    },
    source: { ...source, path: highestFilePath(inForce, fileLayers) },
  };
};

// The file of the highest file layer among the given sources; the request
// and the default have no file.
const highestFilePath = (
  sources: readonly AuthoringLayer[],
  layers: readonly Layer[]
): string | null => {
  const [best] = sources
    .filter((layer) => layer === "repository" || layer === "personal")
    .sort((left, right) => LAYER_RANK[right] - LAYER_RANK[left]);
  return best === undefined
    ? null
    : (layers.find((layer) => layer.layer === best)?.path ?? null);
};

// ---------------------------------------------------------------------------
// The round-cap decision: `review.extensions.capDecision` and `capDecider`
//
// Both live in the review role's extensions, where a reader that ignores them
// asks the user at the round cap, which is stricter, so 0.32.0 and 0.33.0
// keep reading a sidecar that holds them. A sidecar read never fails on
// them: a value this runtime cannot read is reported and leaves the stricter
// reading in force. A setup answer or a request holding one is refused.

export const CAP_DECISION_KEY = "capDecision";
export const CAP_DECIDER_KEY = "capDecider";
// The recommended decider effort: the rubric does most of the work.
export const CAP_DECIDER_EFFORT: AuthoringEffort = "medium";
const CAP_DECISION_SETTINGS: readonly CapDecisionSetting[] = ["ask", "decide"];
const CAP_DECIDER_KEYS = ["effort", "harness", "model"];

/** The round-cap decision when nothing sets it: ask the user. */
export const ASK_CAP_DECISION: ResolvedCapDecision = {
  decider: null,
  problems: [],
  setting: "ask",
  source: { capDecider: "default", capDecision: "default" },
};

const capSettingErrors = (value: unknown, path: string): string[] =>
  (CAP_DECISION_SETTINGS as readonly unknown[]).includes(value)
    ? []
    : [`${path} must be ask or decide`];

const capDeciderErrors = (value: unknown, path: string): string[] => {
  if (!isRecord(value)) {
    return [`${path} must be an object`];
  }
  const errors = [
    ...missingKeys(value, ["harness", "model"], path),
    ...unknownKeys(value, CAP_DECIDER_KEYS, path),
  ];
  if (
    Object.hasOwn(value, "harness") &&
    !(isHarnessId(value.harness) && value.harness !== RUNNING_HARNESS)
  ) {
    errors.push(`${path}.harness must be a harness id, never "running"`);
  }
  // A decision records the model ID that ran, so the setting names one, or
  // a sentinel the decider resolves at run time: a display name or an effort
  // label is refused, as setup's model question refuses it.
  if (
    Object.hasOwn(value, "model") &&
    !(
      MODEL_SENTINELS.includes(value.model as string) ||
      (isModelName(value.model) && canonicalModelId(value.model) !== null)
    )
  ) {
    errors.push(
      `${path}.model must be a model ID, such as \`model-5-5\`, or ${MOST_CAPABLE} or ${FAST_CAPABLE}, never a display name or an effort label`
    );
  }
  errors.push(...effortErrors(value.effort, `${path}.effort`));
  return errors;
};

interface CapSettings {
  // Absent: the role names no capDecider; null: it names one this runtime
  // cannot read.
  decider?: CapDeciderEntry | null;
  problems: string[];
  setting?: CapDecisionSetting;
}

// The two members of one review role's extensions, read for this runtime;
// an unreadable capDecision counts as `ask`.
const capSettings = (
  entry: AuthoringRoleEntry | undefined,
  path: string
): CapSettings => {
  const extensions = entry?.extensions;
  if (!isRecord(extensions)) {
    return { problems: [] };
  }
  const settings: CapSettings = { problems: [] };
  if (Object.hasOwn(extensions, CAP_DECISION_KEY)) {
    const errors = capSettingErrors(
      extensions[CAP_DECISION_KEY],
      `${path}.${CAP_DECISION_KEY}`
    );
    settings.problems.push(...errors);
    settings.setting =
      errors.length === 0
        ? (extensions[CAP_DECISION_KEY] as CapDecisionSetting)
        : "ask";
  }
  if (Object.hasOwn(extensions, CAP_DECIDER_KEY)) {
    const errors = capDeciderErrors(
      extensions[CAP_DECIDER_KEY],
      `${path}.${CAP_DECIDER_KEY}`
    );
    settings.problems.push(...errors);
    settings.decider =
      errors.length === 0
        ? (extensions[CAP_DECIDER_KEY] as CapDeciderEntry)
        : null;
  }
  return settings;
};

/**
 * The errors in an answer's or a request's capDecision and capDecider, which
 * this runtime writes and reads: setup refuses an answer holding one, and
 * `--authoring-request` refuses a request.
 */
export const capDecisionErrors = (value: unknown): string[] => {
  if (!(isRecord(value) && isRecord(value.roles))) {
    return [];
  }
  const { review } = value.roles;
  return isRecord(review)
    ? capSettings(
        review as unknown as AuthoringRoleEntry,
        `roles.review.${EXTENSIONS_KEY}`
      ).problems
    : [];
};

const deciderStatus = (
  harness: string | null,
  model: string
): ResolvedCapDecider["status"] => {
  if (harness === null) {
    return "unresolved";
  }
  if (model === FAST_CAPABLE) {
    return "fast-capable";
  }
  return model === MOST_CAPABLE ? "most-capable" : "resolved";
};

/**
 * The decider when none is configured, by the onboarding recommendation:
 * with two or more agents, the first that is not the author's (another
 * vendor's model is least likely to share its blind spots); with one, that
 * agent as a separate instance; at `fast-capable` and `medium`. `agents`
 * are the recorded agents in data-file order, then unknown ids
 * alphabetically, with the running one included.
 */
export const recommendedCapDecider = (
  agents: readonly string[],
  authorHarness: string | null
): ResolvedCapDecider => {
  const unique = [...new Set(agents)];
  const harness =
    unique.length >= 2
      ? (unique.find((id) => id !== authorHarness) ?? null)
      : (unique[0] ?? null);
  return {
    effort: CAP_DECIDER_EFFORT,
    harness: harness ?? UNKNOWN_HARNESS,
    model: FAST_CAPABLE,
    origin: "recommended",
    status: deciderStatus(harness, FAST_CAPABLE),
  };
};

const configuredDecider = (
  entry: CapDeciderEntry | null
): ResolvedCapDecider =>
  entry === null
    ? {
        effort: CAP_DECIDER_EFFORT,
        harness: UNKNOWN_HARNESS,
        model: FAST_CAPABLE,
        origin: "configured",
        status: "unresolved",
      }
    : {
        effort: entry.effort ?? CAP_DECIDER_EFFORT,
        harness: entry.harness,
        model: entry.model,
        origin: "configured",
        status: deciderStatus(entry.harness, entry.model),
      };

/**
 * The round-cap decision in force. The review role at the highest file layer
 * that defines one supplies both members, as roles replace whole. A request
 * combines by the stricter value: its `ask` turns a saved `decide` into
 * `ask`, and its `decide` never turns `ask` (or nothing saved) into
 * `decide`. A request's capDecider replaces the saved one; an omitted one
 * leaves it. With `decide` and no decider set, the recommendation applies;
 * a capDecider this runtime cannot read leaves the decider unresolved, never
 * replaced by the recommendation.
 */
export const resolveCapDecision = (input: {
  agents: readonly string[];
  authorHarness: string | null;
  fileLayers: readonly Layer[];
  request: AuthoringSidecar | null;
}): ResolvedCapDecision => {
  const savedLayer = input.fileLayers.find((layer) =>
    Object.hasOwn(layer.value.roles, "review")
  );
  const saved = capSettings(
    savedLayer?.value.roles.review,
    `roles.review.${EXTENSIONS_KEY}`
  );
  const savedSource: AuthoringLayer = savedLayer?.layer ?? "default";
  const requestRole =
    input.request && Object.hasOwn(input.request.roles, "review")
      ? input.request.roles.review
      : undefined;
  const requested = capSettings(
    requestRole,
    `request roles.review.${EXTENSIONS_KEY}`
  );
  const problems = [...saved.problems, ...requested.problems];
  const savedSetting = saved.setting ?? "ask";
  const settingSource: AuthoringLayer =
    saved.setting === undefined ? "default" : savedSource;
  if (savedSetting === "ask" || requested.setting === "ask") {
    const tightened = savedSetting === "decide";
    return {
      decider: null,
      problems,
      setting: "ask",
      source: {
        capDecider: "default",
        capDecision: tightened ? "request" : settingSource,
      },
    };
  }
  let decider: ResolvedCapDecider;
  let deciderSource: AuthoringLayer = "default";
  if (requested.decider) {
    decider = configuredDecider(requested.decider);
    deciderSource = "request";
  } else if (saved.decider === undefined) {
    decider = recommendedCapDecider(input.agents, input.authorHarness);
  } else {
    decider = configuredDecider(saved.decider);
    deciderSource = savedSource;
  }
  return {
    decider,
    problems,
    setting: "decide",
    source: { capDecider: deciderSource, capDecision: settingSource },
  };
};

/**
 * Whether the existing-user question is due: the files are valid, the
 * review role in force keeps a round cap, and it records no capDecision.
 */
const capDecisionPending = (
  fileLayers: readonly Layer[],
  repairRequired: boolean
): boolean => {
  if (repairRequired) {
    return false;
  }
  const review = fileLayers.find((layer) =>
    Object.hasOwn(layer.value.roles, "review")
  )?.value.roles.review;
  if (!review || resolveReviewLoop(review.reviewLoop).roundCap === null) {
    return false;
  }
  return !(
    isRecord(review.extensions) &&
    Object.hasOwn(review.extensions, CAP_DECISION_KEY)
  );
};

// Known ids in data-file order, then unknown ids alphabetically.
const orderedAgents = (
  ids: Iterable<string>,
  definitions: readonly HarnessDefinition[]
): string[] => {
  const unique = new Set(ids);
  const known = definitions
    .map((definition) => definition.id)
    .filter((id) => unique.has(id));
  return [
    ...known,
    ...[...unique]
      .filter((id) => !known.includes(id))
      .sort((left, right) => left.localeCompare(right)),
  ];
};

/**
 * The 5.1.4 truth table, from validated sidecar contents and current
 * detection only, never from the guidance acknowledgement. Read-only and
 * preservation-only requests are not applicable. The review question follows
 * its own trigger: always pending with two or more detected harnesses, and
 * otherwise only in Customize and the walkthrough.
 */
export const authoringQuestionState = (input: {
  detectedCount: number;
  personal: AuthoringFileState;
  repository: AuthoringFileState;
  setupStyle?: AuthoringSetupStyle;
  writeCapable: boolean;
}): { models: AuthoringQuestionState; review: AuthoringQuestionState } => {
  if (!input.writeCapable) {
    return { models: "not-applicable", review: "not-applicable" };
  }
  const files = [input.repository, input.personal];
  if (files.some((file) => file.state === "malformed")) {
    return { models: "repair", review: "repair" };
  }
  const valid = files.filter((file) => file.state === "valid");
  const models = valid.length > 0 ? "answered" : "pending";
  if (
    valid.some(
      (file) => file.value && Object.hasOwn(file.value.roles, "review")
    )
  ) {
    return { models, review: "answered" };
  }
  const asksInStyle =
    input.setupStyle === "customize" || input.setupStyle === "walkthrough";
  return {
    models,
    review:
      input.detectedCount >= 2 || asksInStyle ? "pending" : "not-applicable",
  };
};

/**
 * Everything initialization reports about authoring for one repository: the
 * detected harnesses, both sidecar states, the effective roles with
 * provenance, and the question state. Pass the primary checkout.
 */
export const resolveRepositoryAuthoring = (
  primaryCheckout: string,
  options: {
    environment?: Environment;
    harnessDataPath?: string;
    homeDirectory?: string;
    platform?: NodeJS.Platform;
    // The current request's validated sidecar object (`--authoring-request`):
    // the top layer for this resolution only. It never answers a question.
    request?: AuthoringSidecar | null;
    setupStyle?: AuthoringSetupStyle;
    writeCapable?: boolean;
  } = {}
): RepositoryAuthoring => {
  const environment = options.environment ?? process.env;
  let definitions: HarnessDefinition[] = [];
  let harnessDataError: string | null = null;
  try {
    definitions = loadHarnessDefinitions(options.harnessDataPath);
  } catch (error) {
    harnessDataError = (error as Error).message;
  }
  const location = {
    environment,
    ...(options.homeDirectory === undefined
      ? {}
      : { homeDirectory: options.homeDirectory }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
  };
  const { detected, running } = detectHarnesses(definitions, location);
  const runningHarness = harnessDataError
    ? (currentHarnessSession(environment)?.harness ?? null)
    : running;
  const paths = authoringPaths(primaryCheckout, location);
  const repository = readAuthoringFile(paths.repository);
  const personal = readAuthoringFile(paths.personal);
  const layers = validLayers(repository, personal);
  const request = options.request ?? null;
  const proposals = resolveRequestedRole(
    "proposals",
    layers,
    request,
    runningHarness
  );
  const review = resolveRequestedRole(
    "review",
    layers,
    request,
    runningHarness
  );
  const proposalsRole: ResolvedAuthoringRole = {
    effort: proposals.effective.effort,
    harness: proposals.effective.harness,
    model: proposals.effective.model,
    status: proposals.effective.status,
  };
  const proposalsSource: AuthoringFieldSource = {
    effort: proposals.source.effort,
    harness: proposals.source.harness,
    model: proposals.source.model,
    path: proposals.source.path,
  };
  const repairRequired = [repository, personal].some(
    (file) => file.state === "malformed"
  );
  const capDecision = resolveCapDecision({
    agents: orderedAgents(
      [
        ...layers.flatMap((layer) => Object.keys(layer.value.harnesses)),
        ...Object.keys(request?.harnesses ?? {}),
        ...(runningHarness ? [runningHarness] : []),
      ],
      definitions
    ),
    authorHarness:
      proposals.effective.status === "unresolved"
        ? null
        : proposals.effective.harness,
    fileLayers: layers,
    request,
  });
  return {
    authoringFiles: { personal, repository },
    authoringQuestion: authoringQuestionState({
      detectedCount: detected.length,
      personal,
      repository,
      ...(options.setupStyle === undefined
        ? {}
        : { setupStyle: options.setupStyle }),
      writeCapable: options.writeCapable ?? true,
    }),
    capDecision,
    capDecisionQuestionPending:
      (options.writeCapable ?? true) &&
      capDecisionPending(layers, repairRequired),
    detectedHarnesses: detected,
    effective: { proposals: proposalsRole, review: review.effective },
    harnessDataError,
    repairRequired,
    runningHarness,
    source: { proposals: proposalsSource, review: review.source },
  };
};

// What a sidecar path holds right now, compared before the rename so a change
// made after the writer looked (by any process) is refused, never replaced.
// The file's exact bytes (base64, never decoded text: invalid UTF-8 decodes
// to the same replacement character as a literal one, and the comparison
// must see that difference).
const sidecarSnapshot = (path: string): string => {
  try {
    const status = lstatSync(path);
    return status.isFile()
      ? `file:${readFileSync(path).toString("base64")}`
      : `other:${status.mode}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "absent";
    }
    throw error;
  }
};

interface SidecarLockOwner {
  hostname?: unknown;
  pid?: unknown;
  token?: unknown;
}

const sidecarLockOwner = (lockPath: string): SidecarLockOwner | null => {
  try {
    return JSON.parse(readFileSync(lockPath, "utf8")) as SidecarLockOwner;
  } catch {
    return null;
  }
};

const createSidecarLock = (lockPath: string, body: string): boolean => {
  try {
    writeFileSync(lockPath, body, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw error;
  }
};

const describeLockOwner = (owner: SidecarLockOwner | null): string =>
  typeof owner?.pid === "number" && typeof owner.hostname === "string"
    ? ` (PID ${owner.pid} on ${owner.hostname})`
    : "";

/**
 * Serializes writers of one sidecar path, whichever repository or scope they
 * write from: a personal sidecar is shared by every repository, so the
 * repository locks callers hold do not order its writers. A lock is never
 * recovered automatically: no check of its owner can be made atomic with
 * taking it over, so a lock left by an exited writer is removed by the owner.
 */
const acquireSidecarLock = (path: string): (() => void) => {
  const lockPath = `${path}.lock`;
  const token = randomUUID();
  const body = `${JSON.stringify({ hostname: hostname(), pid: process.pid, token })}\n`;
  if (!createSidecarLock(lockPath, body)) {
    throw new SimpleChangesError(
      `Another authoring write holds ${lockPath}${describeLockOwner(sidecarLockOwner(lockPath))}. Retry after it finishes; if that process has exited, remove the file and retry.`,
      EXIT_CODES.unsafe,
      { guard: "authoring-lock-busy" }
    );
  }
  return () => {
    if (sidecarLockOwner(lockPath)?.token === token) {
      rmSync(lockPath, { force: true });
    }
  };
};

const writeLockedSidecar = (
  path: string,
  text: string,
  privateFile: boolean
): { path: string; written: boolean } => {
  const snapshot = sidecarSnapshot(path);
  const current = readAuthoringFile(path);
  if (current.state === "malformed") {
    throw new SimpleChangesError(
      `Refusing to overwrite ${path}: ${current.errors.join("; ")} Repair or remove it first.`,
      EXIT_CODES.unsafe,
      { guard: "authoring-sidecar-invalid" }
    );
  }
  if (
    current.state === "valid" &&
    snapshot === `file:${Buffer.from(text, "utf8").toString("base64")}`
  ) {
    return { path, written: false };
  }
  const temporaryPath = resolve(
    dirname(path),
    `.${randomUUID()}.simple-changes-authoring.tmp`
  );
  // Everything fallible happens on the staged file; the rename is the last
  // step, so a failure leaves the existing sidecar untouched.
  try {
    writeFileSync(temporaryPath, text, {
      encoding: "utf8",
      flag: "wx",
      mode: privateFile ? 0o600 : 0o644,
    });
    chmodSync(temporaryPath, privateFile ? 0o600 : 0o644);
    if (readAuthoringFile(temporaryPath).state !== "valid") {
      throw new SimpleChangesError(
        `The staged authoring sidecar did not validate: ${temporaryPath}`,
        EXIT_CODES.validation,
        { guard: "authoring-sidecar-invalid" }
      );
    }
    // Cooperating writers hold the lock; this compare also refuses any other
    // edit that lands before the rename, short of the instant between the
    // compare and the rename itself, which no rename-based write can close.
    if (sidecarSnapshot(path) !== snapshot) {
      throw new SimpleChangesError(
        `${path} changed while this answer was being written; nothing was replaced. Inspect it and retry.`,
        EXIT_CODES.unsafe,
        { guard: "authoring-sidecar-changed" }
      );
    }
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
      throw new SimpleChangesError(
        `Refusing to replace a symlink: ${path}`,
        EXIT_CODES.unsafe,
        { guard: "authoring-sidecar-changed" }
      );
    }
    installSetupFile(temporaryPath, path);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
  return { path, written: true };
};

/**
 * Writes one sidecar as a standalone transaction: validated first, never over
 * a malformed file (the owner repairs or removes it), never through a symlink,
 * through a temporary file renamed into place, and never over a file that
 * changed after the writer read it. Writers of one path are serialized by a
 * lock beside it. A failed write leaves the existing file untouched. The text
 * is the answer exactly as validated, so every `extensions` member in it is
 * written as given; `parseAuthoringAnswer` refuses one it would respell.
 */
export const writeAuthoringSidecar = (
  path: string,
  value: unknown,
  privateFile: boolean
): { path: string; written: boolean } => {
  const validation = validateAuthoringSidecar(value);
  // The two members this runtime owns are checked too, so it never writes a
  // round-cap setting it would itself read as `ask`.
  const errors = validation.value
    ? capDecisionErrors(validation.value)
    : validation.errors;
  if (!validation.value || errors.length > 0) {
    throw new SimpleChangesError(
      `The authoring answer is invalid: ${errors.join("; ")}`,
      EXIT_CODES.validation,
      { guard: "authoring-answer-invalid" }
    );
  }
  const text = `${JSON.stringify(validation.value, null, 2)}\n`;
  mkdirSync(dirname(path), {
    mode: privateFile ? 0o700 : 0o755,
    recursive: true,
  });
  const release = acquireSidecarLock(path);
  try {
    return writeLockedSidecar(path, text, privateFile);
  } finally {
    release();
  }
};

// The guidance checkpoint that introduced authoring preferences; Simple
// Changes versions as 0.<guidance>.<patch>, so 0.28.0 is the first release
// that honors the sidecar.
export const AUTHORING_GUIDANCE = 28;

/**
 * Parses `setup --authoring`: JSON text, or `@path` to a JSON file. The
 * sidecar is written from the parsed value, so an answer holding extensions
 * must spell its JSON as JSON.stringify does, apart from whitespace, in
 * valid UTF-8; any other spelling (an integer past 2^53, `1e400`, `1.0`, an
 * optional escape, integer-like keys out of order, a repeated key, a byte
 * that is not UTF-8) would change on the way to the file and is refused.
 */
export const parseAuthoringAnswer = (
  text: string,
  option = "--authoring"
): unknown => {
  // Command-line text is already a string; only a file's bytes can be
  // invalid UTF-8.
  let source: DecodedText;
  let parsed: unknown;
  try {
    source = text.startsWith("@")
      ? decodeUtf8(readFileSync(resolve(text.slice(1))))
      : { exact: true, text };
    parsed = JSON.parse(source.text) as unknown;
  } catch (error) {
    throw SimpleChangesError.withCause(
      `${option} must be JSON or @path to a JSON file: ${(error as Error).message}`,
      EXIT_CODES.usage,
      error
    );
  }
  if (holdsRoleExtensions(parsed) && !keptExactly(source, parsed)) {
    throw new SimpleChangesError(
      `${option} holds extensions ${RESPELLED}, so they would not be kept exactly. Spell the answer as JSON.stringify writes it.`,
      EXIT_CODES.usage
    );
  }
  return parsed;
};

/**
 * Parses and validates `--authoring-request`: a complete sidecar object
 * checked exactly as a file would be (design 6.3). An invalid request is a
 * usage error raised before any other input is acted on; a valid one is the
 * request layer for one invocation and is never written.
 */
export const parseAuthoringRequest = (text: string): AuthoringSidecar => {
  const validation = validateAuthoringSidecar(
    parseAuthoringAnswer(text, "--authoring-request")
  );
  const errors = validation.value
    ? capDecisionErrors(validation.value)
    : validation.errors;
  if (!validation.value || errors.length > 0) {
    throw new SimpleChangesError(
      `--authoring-request is invalid: ${errors.join("; ")}`,
      EXIT_CODES.usage
    );
  }
  return validation.value;
};

/**
 * `setup --authoring --scope <repository|personal> --confirm`: a standalone
 * transaction that writes only the chosen sidecar. It refuses while the
 * harness data file is broken (fail closed) and never overwrites a malformed
 * sidecar. The caller holds the loop state lock.
 */
export const recordAuthoringAnswer = (input: {
  answer: unknown;
  environment?: Environment;
  harnessDataPath?: string;
  primaryCheckout: string;
  scope: "personal" | "repository";
}): { path: string; summary: string; written: boolean } => {
  loadHarnessDefinitions(input.harnessDataPath);
  const paths = authoringPaths(
    input.primaryCheckout,
    input.environment ? { environment: input.environment } : {}
  );
  const repository = input.scope === "repository";
  const result = writeAuthoringSidecar(
    repository ? paths.repository : paths.personal,
    input.answer,
    !repository
  );
  const commit = repository ? " Commit this file with your policy." : "";
  return {
    ...result,
    summary: result.written
      ? `Saved authoring preferences to ${result.path}.${commit} Simple Changes 0.${AUTHORING_GUIDANCE}.0 or later honors them; older copies write with the running model.`
      : `Authoring preferences in ${result.path} already match; nothing was written.`,
  };
};
